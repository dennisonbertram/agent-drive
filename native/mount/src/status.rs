//! The `--status-socket` server: newline-delimited JSON requests over a UNIX
//! socket only the mounting user (root in a sandbox) can open.

use crate::DriveFs;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, BufRead, BufReader, ErrorKind, Read, Write},
    os::unix::{
        fs::{FileTypeExt, MetadataExt, PermissionsExt},
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};

const MAX_REQUEST_BYTES: u64 = 4096;
const MAX_CLIENTS: usize = 8;
/// How long a client may take to send a request or to accept a reply.
const CLIENT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MountStatus {
    /// `mounted`, or `degraded` once the bridge can no longer serve requests.
    pub mount_health: &'static str,
    /// Files with edits not uploaded yet, excluding `conflicts`.
    pub pending_uploads: usize,
    /// Drive paths whose local edits were kept back by a remote change.
    pub conflicts: Vec<String>,
}

#[derive(Deserialize)]
struct Request {
    cmd: String,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Reply {
    Status {
        ok: bool,
        #[serde(flatten)]
        status: MountStatus,
    },
    Error {
        ok: bool,
        error: &'static str,
    },
}

/// The bound socket's file, removed on drop.
#[derive(Debug)]
pub struct StatusSocketFile {
    path: PathBuf,
    id: (u64, u64),
}
impl StatusSocketFile {
    /// Remove the file unless another process has replaced it.
    pub fn remove(&self) {
        if fs::symlink_metadata(&self.path).is_ok_and(|meta| (meta.dev(), meta.ino()) == self.id) {
            let _ = fs::remove_file(&self.path);
        }
    }
}
impl Drop for StatusSocketFile {
    fn drop(&mut self) {
        self.remove();
    }
}

/// Bind `path` with mode 0600. A socket left by a helper that is gone is
/// replaced; a live socket or any other kind of file is an error.
pub fn bind_status_socket(path: &Path) -> io::Result<(UnixListener, StatusSocketFile)> {
    let refuse = |kind, message: &str| Err(io::Error::new(kind, message));
    let uid = unsafe { libc::geteuid() };
    let Some(parent) = path.parent().filter(|_| path.is_absolute()) else {
        return refuse(ErrorKind::InvalidInput, "the status socket path must be absolute");
    };
    // Nobody else may be able to swap the file between the steps below.
    let directory = fs::metadata(parent)?;
    if directory.mode() & 0o022 != 0 || ![0, uid].contains(&directory.uid()) {
        return refuse(
            ErrorKind::PermissionDenied,
            "the status socket directory must be writable only by the mounting user",
        );
    }
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
        Ok(existing) if !existing.file_type().is_socket() || existing.uid() != uid => {
            return refuse(
                ErrorKind::AlreadyExists,
                "the status socket path exists and is not this user's socket",
            );
        }
        Ok(_) => match UnixStream::connect(path) {
            Ok(_) => return refuse(ErrorKind::AddrInUse, "the status socket is already in use"),
            Err(error) if error.kind() == ErrorKind::ConnectionRefused => fs::remove_file(path)?,
            Err(error) => return Err(error),
        },
    }
    let listener = UnixListener::bind(path)?;
    let meta = fs::symlink_metadata(path)?;
    let file = StatusSocketFile {
        path: path.to_owned(),
        id: (meta.dev(), meta.ino()),
    };
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok((listener, file))
}

/// One of the `MAX_CLIENTS` places, given back on drop.
struct ClientSlot(Arc<AtomicUsize>);
impl ClientSlot {
    fn claim(active: &Arc<AtomicUsize>) -> Option<Self> {
        active
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                (count < MAX_CLIENTS).then_some(count + 1)
            })
            .ok()
            .map(|_| Self(active.clone()))
    }
}
impl Drop for ClientSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Answer clients in the background for the rest of the process. Each client
/// has its own thread, so `status` still answers while a `flush` is waiting.
/// Clients beyond `MAX_CLIENTS` get an error and are disconnected.
pub fn serve_status<R, W>(listener: UnixListener, fs: DriveFs<R, W>) -> io::Result<()>
where
    R: BufRead + Send + 'static,
    W: Write + Send + 'static,
{
    thread::Builder::new()
        .name("agent-drive-status".into())
        .spawn(move || {
            let active = Arc::new(AtomicUsize::new(0));
            for stream in listener.incoming() {
                let client = stream.and_then(|mut stream| {
                    stream.set_read_timeout(Some(CLIENT_TIMEOUT))?;
                    stream.set_write_timeout(Some(CLIENT_TIMEOUT))?;
                    let Some(slot) = ClientSlot::claim(&active) else {
                        // The client may be gone already; that is not an error here.
                        let _ = send_reply(
                            &mut stream,
                            &Reply::Error {
                                ok: false,
                                error: "too many clients",
                            },
                        );
                        return Ok(());
                    };
                    let fs = fs.clone();
                    thread::Builder::new()
                        .name("agent-drive-status-client".into())
                        .spawn(move || {
                            let _slot = slot;
                            // A client that disconnects needs no answer.
                            let _ = serve_client(stream, &fs);
                        })
                        .map(drop)
                });
                if let Err(error) = client {
                    eprintln!("agent-drive-mount: status socket: {error}");
                    // Out of descriptors or threads: do not spin.
                    thread::sleep(Duration::from_millis(100));
                }
            }
        })?;
    Ok(())
}

fn send_reply(stream: &mut UnixStream, reply: &Reply) -> io::Result<()> {
    let mut line = serde_json::to_vec(reply)?;
    line.push(b'\n');
    stream.write_all(&line)
}

fn serve_client<R: BufRead + Send, W: Write + Send>(
    mut stream: UnixStream,
    fs: &DriveFs<R, W>,
) -> io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    loop {
        let mut line = Vec::new();
        let read = (&mut reader)
            .take(MAX_REQUEST_BYTES)
            .read_until(b'\n', &mut line)?;
        if read == 0 {
            return Ok(());
        }
        // Either oversized or cut off by the client: no later line can be
        // trusted, so answer and hang up.
        let complete = line.ends_with(b"\n");
        let reply = if complete {
            answer(&line, fs)
        } else {
            Reply::Error {
                ok: false,
                error: "incomplete or oversized request",
            }
        };
        send_reply(&mut stream, &reply)?;
        if !complete {
            return Ok(());
        }
    }
}

fn answer<R: BufRead + Send, W: Write + Send>(line: &[u8], fs: &DriveFs<R, W>) -> Reply {
    let error = |error| Reply::Error { ok: false, error };
    let Ok(request) = serde_json::from_slice::<Request>(line) else {
        return error("invalid request");
    };
    let status = match request.cmd.as_str() {
        "status" => fs.status(),
        "flush" => fs.flush_all(),
        _ => return error("unknown command"),
    };
    Reply::Status { ok: true, status }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Bridge;
    use serde_json::{Value, json};

    fn socket_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    #[test]
    fn socket_answers_status_and_flush_and_is_removed_on_drop() {
        let dir = socket_dir();
        let path = dir.path().join("status.sock");
        let (listener, file) = bind_status_socket(&path).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        let bridge = Bridge::new(io::Cursor::new(Vec::new()), Vec::new());
        serve_status(listener, DriveFs::new(bridge, 1000, 1000)).unwrap();

        let mut client = UnixStream::connect(&path).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let mut replies = BufReader::new(client.try_clone().unwrap());
        let mut ask = |request: &str| -> Value {
            client.write_all(request.as_bytes()).unwrap();
            let mut line = String::new();
            replies.read_line(&mut line).unwrap();
            serde_json::from_str(&line).unwrap()
        };
        let healthy =
            json!({"ok": true, "mountHealth": "mounted", "pendingUploads": 0, "conflicts": []});
        assert_eq!(ask("{\"cmd\":\"status\"}\n"), healthy);
        assert_eq!(ask("{\"cmd\":\"flush\"}\n"), healthy);
        assert_eq!(ask("{\"cmd\":\"stop\"}\n")["ok"], false);
        assert_eq!(ask("not json\n")["ok"], false);
        assert_eq!(ask("{\"cmd\":\"status\"}\n"), healthy);
        assert_eq!(ask(&"x".repeat(MAX_REQUEST_BYTES as usize))["ok"], false);

        drop(file);
        assert!(!path.exists());
    }

    #[test]
    fn socket_refuses_clients_beyond_the_limit_until_one_leaves() {
        let dir = socket_dir();
        let path = dir.path().join("status.sock");
        let (listener, _file) = bind_status_socket(&path).unwrap();
        let bridge = Bridge::new(io::Cursor::new(Vec::new()), Vec::new());
        serve_status(listener, DriveFs::new(bridge, 1000, 1000)).unwrap();
        let connect = || {
            let mut client = UnixStream::connect(&path).unwrap();
            client.set_read_timeout(Some(CLIENT_TIMEOUT)).unwrap();
            // A refused client may be disconnected before it has sent anything.
            let _ = client.write_all(b"{\"cmd\":\"status\"}\n");
            let mut line = String::new();
            BufReader::new(client.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            (client, serde_json::from_str::<Value>(&line).unwrap())
        };
        let mut clients: Vec<_> = (0..MAX_CLIENTS).map(|_| connect()).collect();
        assert!(clients.iter().all(|(_, reply)| reply["ok"] == true));
        let (_, refused) = connect();
        assert_eq!(refused, json!({"ok": false, "error": "too many clients"}));

        clients.pop();
        // The server notices the disconnect a moment later.
        let admitted = (0..100).any(|_| {
            thread::sleep(Duration::from_millis(20));
            connect().1["ok"] == true
        });
        assert!(admitted);
    }

    #[test]
    fn bind_replaces_only_a_stale_socket() {
        let dir = socket_dir();
        let path = dir.path().join("status.sock");
        drop(UnixListener::bind(&path).unwrap());
        assert!(path.exists());
        let (_listener, _file) = bind_status_socket(&path).unwrap();
        assert_eq!(
            bind_status_socket(&path).unwrap_err().kind(),
            ErrorKind::AddrInUse
        );

        let regular = dir.path().join("regular");
        fs::write(&regular, "keep").unwrap();
        assert!(bind_status_socket(&regular).is_err());
        assert_eq!(fs::read_to_string(&regular).unwrap(), "keep");
    }

    #[test]
    fn bind_refuses_a_directory_other_users_can_write() {
        let dir = socket_dir();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(
            bind_status_socket(&dir.path().join("status.sock"))
                .unwrap_err()
                .kind(),
            ErrorKind::PermissionDenied
        );
        assert!(bind_status_socket(Path::new("status.sock")).is_err());
    }

    // ---- Adversarial clients. Every random value comes from a seeded generator. ----

    /// xorshift64*
    struct Random(u64);
    impl Random {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
        }
        /// From 0 to `max` - 1.
        fn below(&mut self, max: usize) -> usize {
            (self.next() >> 33) as usize % max
        }
        fn bytes(&mut self, length: usize) -> Vec<u8> {
            (0..length).map(|_| self.below(256) as u8).collect()
        }
    }

    const STATUS: &[u8] = b"{\"cmd\":\"status\"}\n";

    fn error_reply(error: &str) -> Value {
        json!({"ok": false, "error": error})
    }

    /// Serves a healthy, empty mount. The directory must outlive the test.
    fn fuzz_server() -> (tempfile::TempDir, PathBuf, StatusSocketFile) {
        let dir = socket_dir();
        let path = dir.path().join("status.sock");
        let (listener, file) = bind_status_socket(&path).unwrap();
        let bridge = Bridge::new(io::Cursor::new(Vec::new()), Vec::new());
        serve_status(listener, DriveFs::new(bridge, 1000, 1000)).unwrap();
        (dir, path, file)
    }

    fn fuzz_client(path: &Path) -> UnixStream {
        let client = UnixStream::connect(path).unwrap();
        client.set_read_timeout(Some(CLIENT_TIMEOUT)).unwrap();
        client.set_write_timeout(Some(CLIENT_TIMEOUT)).unwrap();
        client
    }

    /// Sends everything, ends the input, and returns the replies until the server hangs up.
    fn exchange(path: &Path, payload: &[u8]) -> Vec<Value> {
        let mut client = fuzz_client(path);
        // The server may hang up before it has read everything, so writes and the end of the
        // replies can fail. The replies received before that are kept.
        let _ = client.write_all(payload);
        let _ = client.shutdown(std::net::Shutdown::Write);
        let mut replies = Vec::new();
        if let Err(error) = client.read_to_end(&mut replies) {
            assert!(
                !matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut),
                "the server neither answered nor hung up"
            );
        }
        assert!(replies.is_empty() || replies.ends_with(b"\n"));
        replies
            .split_inclusive(|byte| *byte == b'\n')
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect()
    }

    /// `exchange` once the server has noticed that earlier clients left.
    fn exchange_admitted(path: &Path, payload: &[u8]) -> Vec<Value> {
        for _ in 0..500 {
            let replies = exchange(path, payload);
            if replies != [error_reply("too many clients")] {
                return replies;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("the server never gave a client slot back");
    }

    /// Holds all the client slots at once, each with a healthy `status` reply. This fails when an
    /// earlier client leaked a slot, broke the mount state or stopped the server.
    fn claim_every_slot(path: &Path) -> Vec<UnixStream> {
        let healthy =
            json!({"ok": true, "mountHealth": "mounted", "pendingUploads": 0, "conflicts": []});
        let mut held = Vec::new();
        for _ in 0..500 {
            let mut client = fuzz_client(path);
            let _ = client.write_all(STATUS);
            let mut line = String::new();
            BufReader::new(client.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            let reply: Value = serde_json::from_str(&line).unwrap();
            if reply == healthy {
                held.push(client);
                if held.len() == MAX_CLIENTS {
                    return held;
                }
            } else {
                assert_eq!(reply, error_reply("too many clients"));
                thread::sleep(Duration::from_millis(10));
            }
        }
        panic!("only {} of {MAX_CLIENTS} client slots are free", held.len());
    }

    #[test]
    fn fuzz_malformed_lines_get_one_error_each_and_keep_the_connection() {
        let (_dir, path, _file) = fuzz_server();
        let nested = format!("{{\"cmd\":{}", "[".repeat(3000));
        let invalid: Vec<&[u8]> = vec![
            b"",
            b" ",
            b"\0",
            b"\0\0\0\0",
            b"null",
            b"0",
            b"\"status\"",
            b"status",
            b"{",
            b"}",
            b"{}",
            b"[]",
            b"{\"cmd\"}",
            b"{\"cmd\":}",
            b"{\"cmd\":null}",
            b"{\"cmd\":1}",
            b"{\"cmd\":true}",
            b"{\"cmd\":[\"status\"]}",
            b"{\"cmd\":{\"cmd\":\"status\"}}",
            b"{\"CMD\":\"status\"}",
            b"{'cmd':'status'}",
            b"{\"cmd\":\"status\"",
            b"{\"cmd\":\"status\"}x",
            b"{\"cmd\":\"status\"}{\"cmd\":\"flush\"}",
            b"{\"cmd\":\"status\",}",
            b"{\"cmd\":\"status\",\"cmd\":\"flush\"}",
            b"{\"cmd\":\"status\"}\0",
            b"\0{\"cmd\":\"status\"}",
            b"{\"cmd\":\"sta\0tus\"}",
            b"\xef\xbb\xbf{\"cmd\":\"status\"}",
            b"{\"cmd\":\"\xff\xfe\"}",
            b"{\"cmd\":\"status\xc3\"}",
            b"{\"cmd\":\"\xed\xa0\x80\"}",
            b"{\"cmd\":\"\xc0\xaf\"}",
            b"{\"cmd\":\"\\ud800\"}",
            b"{\"cmd\":\"\\x73tatus\"}",
            b"\xff\xff\xff\xff",
            b"GET / HTTP/1.1\r",
            nested.as_bytes(),
        ];
        let unknown: Vec<&[u8]> = vec![
            b"{\"cmd\":\"\"}",
            b"{\"cmd\":\"STATUS\"}",
            b"{\"cmd\":\" status\"}",
            b"{\"cmd\":\"status \"}",
            b"{\"cmd\":\"status\\n\"}",
            b"{\"cmd\":\"status\\u0000\"}",
            b"{\"cmd\":\"flush;status\"}",
            b"{\"cmd\":\"stop\"}",
            b"{\"cmd\":\"unmount\"}",
            b"{\"cmd\":\"../status\"}",
            b"{\"cmd\":\"\xf0\x9f\x94\x91\"}",
        ];
        let valid: Vec<&[u8]> = vec![
            b"{\"cmd\":\"status\"}\r",
            b" \t{ \"cmd\" : \"status\" } ",
            b"{\"cmd\":\"\\u0073tatus\"}",
            b"{\"cmd\":\"status\",\"extra\":[null,{\"cmd\":\"x\"}]}",
            b"{\"cmd\":\"flush\"}",
        ];
        // All on one connection: no line may affect the ones after it.
        let mut payload = Vec::new();
        for line in invalid.iter().chain(&unknown).chain(&valid) {
            payload.extend_from_slice(line);
            payload.push(b'\n');
            payload.extend_from_slice(STATUS);
        }
        let replies = exchange_admitted(&path, &payload);
        assert_eq!(replies.len(), 2 * (invalid.len() + unknown.len() + valid.len()));
        for (index, pair) in replies.chunks(2).enumerate() {
            if index < invalid.len() {
                assert_eq!(pair[0], error_reply("invalid request"), "invalid {index}");
            } else if index < invalid.len() + unknown.len() {
                assert_eq!(pair[0], error_reply("unknown command"), "unknown {index}");
            } else {
                assert_eq!(pair[0]["ok"], true, "valid {index}");
            }
            assert_eq!(pair[1]["ok"], true, "status after line {index}");
        }
        claim_every_slot(&path);
    }

    #[test]
    fn fuzz_random_and_mutated_bytes_get_one_reply_per_line() {
        let (_dir, path, _file) = fuzz_server();
        let mut random = Random(0x5eed_0001);
        for round in 0..200 {
            let mut payload = if round % 2 == 0 {
                let length = 1 + random.below(600);
                random.bytes(length)
            } else {
                STATUS.repeat(1 + random.below(4))
            };
            for _ in 0..random.below(4) {
                let at = random.below(payload.len());
                match random.below(3) {
                    0 => payload[at] = random.below(256) as u8,
                    1 => payload.insert(at, [0, b'\n', b'"', 0xff][random.below(4)]),
                    _ => payload.truncate(at + 1),
                }
            }
            let lines: Vec<&[u8]> = payload.split_inclusive(|byte| *byte == b'\n').collect();
            let replies = exchange_admitted(&path, &payload);
            assert_eq!(replies.len(), lines.len(), "round {round}: {payload:?}");
            for (line, reply) in lines.iter().zip(&replies) {
                if !line.ends_with(b"\n") {
                    assert_eq!(*reply, error_reply("incomplete or oversized request"));
                } else if reply["ok"] == true {
                    // Only a line that really asks for a known command is obeyed.
                    let request: Value = serde_json::from_slice(line).unwrap();
                    assert!(["status", "flush"].map(Value::from).contains(&request["cmd"]));
                } else {
                    assert!(
                        ["invalid request", "unknown command"]
                            .map(error_reply)
                            .contains(reply),
                        "round {round}: {reply}"
                    );
                }
            }
        }
        claim_every_slot(&path);
    }

    #[test]
    fn fuzz_oversized_lines_are_refused_once_at_the_exact_limit() {
        let (_dir, path, _file) = fuzz_server();
        let limit = MAX_REQUEST_BYTES as usize;
        // `status`, padded so the line has this many bytes with its newline.
        let padded = |length: usize| {
            let mut line = STATUS[..STATUS.len() - 1].to_vec();
            line.resize(length - 1, b' ');
            line.push(b'\n');
            line
        };
        for length in [limit - 2, limit - 1, limit, limit + 1, limit + 2, 2 * limit, 65_536] {
            // A request behind the refused line must not be read as a request of its own.
            let payload = [padded(length), STATUS.to_vec()].concat();
            let replies = exchange_admitted(&path, &payload);
            if length <= limit {
                assert_eq!(replies.len(), 2, "{length} bytes");
                assert!(replies.iter().all(|reply| reply["ok"] == true));
            } else {
                assert_eq!(
                    replies,
                    [error_reply("incomplete or oversized request")],
                    "{length} bytes"
                );
            }
        }
        // More of them than there are slots, so a leaked slot would lock everyone out.
        let mut random = Random(0x5eed_0002);
        for _ in 0..4 * MAX_CLIENTS {
            let length = limit + 1 + random.below(200_000);
            let fill = [b'x', b' ', b'[', b'"', 0, 0xff][random.below(6)];
            assert_eq!(
                exchange_admitted(&path, &vec![fill; length]),
                [error_reply("incomplete or oversized request")]
            );
        }
        claim_every_slot(&path);
    }

    #[test]
    fn fuzz_truncated_and_abandoned_connections_give_their_slot_back() {
        let (_dir, path, _file) = fuzz_server();
        for length in 1..STATUS.len() {
            assert_eq!(
                exchange_admitted(&path, &STATUS[..length]),
                [error_reply("incomplete or oversized request")],
                "{length} bytes"
            );
        }
        assert!(exchange_admitted(&path, b"").is_empty());
        let mut random = Random(0x5eed_0003);
        for _ in 0..200 {
            // Gone without reading a reply: after nothing, part of a line, or many requests.
            let mut client = fuzz_client(&path);
            let payload = match random.below(4) {
                0 => Vec::new(),
                1 => STATUS[..random.below(STATUS.len())].to_vec(),
                2 => STATUS.repeat(1 + random.below(50)),
                _ => {
                    let length = 1 + random.below(10_000);
                    random.bytes(length)
                }
            };
            let _ = client.write_all(&payload);
        }
        claim_every_slot(&path);
    }

    #[test]
    fn fuzz_client_storms_never_exceed_or_leak_the_slots() {
        let (_dir, path, _file) = fuzz_server();
        for round in 0..5u64 {
            // While every slot is held, each of many simultaneous clients is refused at once.
            let mut held = claim_every_slot(&path);
            thread::scope(|scope| {
                for _ in 0..3 * MAX_CLIENTS {
                    scope.spawn(|| {
                        assert_eq!(exchange(&path, STATUS), [error_reply("too many clients")]);
                    });
                }
            });
            // The clients that were there first are still served.
            for client in &mut held {
                client.write_all(STATUS).unwrap();
                let mut line = String::new();
                BufReader::new(client).read_line(&mut line).unwrap();
                assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["ok"], true);
            }
            drop(held);

            // Then a storm of clients that each misbehave in their own way.
            let start = std::sync::Barrier::new(4 * MAX_CLIENTS);
            thread::scope(|scope| {
                for client in 0..4 * MAX_CLIENTS as u64 {
                    let (path, start) = (&path, &start);
                    scope.spawn(move || {
                        let mut random = Random(0x5eed_0004 + 1000 * round + client);
                        start.wait();
                        for _ in 0..5 {
                            let payload = match random.below(5) {
                                0 => STATUS.to_vec(),
                                1 => b"{\"cmd\":\"flush\"}\n".to_vec(),
                                2 => vec![b'x'; 5000],
                                3 => STATUS[..5].to_vec(),
                                _ => {
                                    let length = 1 + random.below(300);
                                    random.bytes(length)
                                }
                            };
                            if random.below(4) == 0 {
                                let _ = fuzz_client(path).write_all(&payload);
                            } else {
                                // Admitted or refused, a client that stays gets an answer.
                                assert!(!exchange(path, &payload).is_empty());
                            }
                        }
                    });
                }
            });
        }
        claim_every_slot(&path);
    }
}
