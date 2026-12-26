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
}
