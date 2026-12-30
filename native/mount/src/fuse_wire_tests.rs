//! Drives `DriveFs` through real FUSE messages on a socket pair, the way the
//! kernel does, against a stateful model of the cloud bridge. Directed tests
//! come first; the seeded operation-sequence fuzz tests are at the end.
use super::*;
use std::collections::BTreeSet;
use std::io::Read;
use std::os::fd::{FromRawFd, OwnedFd};

const LOOKUP: u32 = 1;
const FORGET: u32 = 2;
const GETATTR: u32 = 3;
const SETATTR: u32 = 4;
const MKDIR: u32 = 9;
const UNLINK: u32 = 10;
const RMDIR: u32 = 11;
const RENAME: u32 = 12;
const OPEN: u32 = 14;
const READ: u32 = 15;
const WRITE: u32 = 16;
const RELEASE: u32 = 18;
const FSYNC: u32 = 20;
const FLUSH: u32 = 25;
const INIT: u32 = 26;
const OPENDIR: u32 = 27;
const READDIR: u32 = 28;
const RELEASEDIR: u32 = 29;
const CREATE: u32 = 35;

const DIR: u32 = libc::S_IFDIR as u32;
const FILE: u32 = libc::S_IFREG as u32;
const RDONLY: i32 = libc::O_RDONLY;
const RDWR: i32 = libc::O_RDWR;

#[derive(Clone)]
struct Session {
    path: String,
    base: Option<String>,
    data: Vec<u8>,
    dirty: bool,
    unacknowledged: bool,
    detached: bool,
}
#[derive(Clone, Copy, PartialEq)]
enum Fault {
    /// The request fails and changes nothing.
    Refused,
    /// The request takes effect but its reply says it failed.
    LostReply,
}
/// The drive and the write sessions of `createMountBridge`.
#[derive(Default)]
struct Cloud {
    files: BTreeMap<String, String>,
    versions: HashMap<String, Vec<u8>>,
    dirs: BTreeSet<String>,
    sessions: BTreeMap<String, Session>,
    /// Versions published by finished sessions, by session id.
    tokens: HashMap<String, (String, String)>,
    next: u64,
    fault: Option<Fault>,
    partial: Vec<u8>,
    responses: Vec<u8>,
}
type Answer = Result<serde_json::Value, &'static str>;
fn parent_of(path: &str) -> &str {
    match path.rsplit_once('/') {
        Some(("", _)) | None => "/",
        Some((parent, _)) => parent,
    }
}
fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap()
}
impl Cloud {
    fn put(&mut self, path: &str, data: &[u8]) -> String {
        self.next += 1;
        let version = format!("v{}", self.next);
        self.versions.insert(version.clone(), data.to_vec());
        self.files.insert(path.into(), version.clone());
        self.keep_parents(path);
        version
    }
    fn keep_parents(&mut self, path: &str) {
        let mut parent = parent_of(path);
        while parent != "/" {
            self.dirs.insert(parent.into());
            parent = parent_of(parent);
        }
    }
    fn commit(&mut self, id: &str) -> Result<String, &'static str> {
        let session = self.sessions.get(id).cloned().ok_or("EBADF")?;
        if session.detached {
            return Err("EIO");
        }
        let version = if session.dirty {
            if session.unacknowledged {
                return Err("EINPROGRESS");
            }
            if self.files.get(&session.path) != session.base.as_ref()
                || self.dirs.contains(&session.path)
            {
                return Err("ESTALE");
            }
            self.put(&session.path, &session.data)
        } else {
            session.base.clone().unwrap()
        };
        let live = self.sessions.get_mut(id).unwrap();
        live.dirty = false;
        live.base = Some(version.clone());
        self.tokens.insert(id.into(), (session.path, version.clone()));
        Ok(version)
    }
    /// The staged session the mount shows at `path`.
    fn staged(&self, path: &str) -> Option<(&String, &Session)> {
        self.sessions
            .iter()
            .find(|(_, session)| session.path == path && session.dirty && !session.detached)
    }
    fn entry(&self, path: &str) -> Option<serde_json::Value> {
        let name = name_of(path);
        if self.dirs.contains(path) {
            return Some(
                serde_json::json!({"name": name, "kind": "directory", "size": 0, "mtimeMs": 5000}),
            );
        }
        let (version, size) = match (self.staged(path), self.files.get(path)) {
            (Some((id, session)), current) if session.base.as_ref() == current => {
                (format!("staged:{id}"), session.data.len())
            }
            (_, Some(version)) => (version.clone(), self.versions[version].len()),
            (Some((id, session)), None) => (format!("staged:{id}"), session.data.len()),
            (None, None) => return None,
        };
        // Edits made through the mount are recent, remote files are old.
        let local = version.starts_with("staged:")
            || self.tokens.values().any(|(_, published)| *published == version);
        let mtime = if local { now_ms() } else { 5000 };
        Some(serde_json::json!({
            "name": name, "kind": "file", "size": size, "mtimeMs": mtime, "versionId": version
        }))
    }
    /// What the mount must show at `path`: a directory, or a file's bytes.
    fn visible(&self, path: &str) -> Option<Option<Vec<u8>>> {
        let entry = self.entry(path)?;
        if entry["kind"] == "directory" {
            return Some(None);
        }
        let version = entry["versionId"].as_str().unwrap();
        Some(Some(match version.strip_prefix("staged:") {
            Some(id) => self.sessions[id].data.clone(),
            None => self.versions[version].clone(),
        }))
    }
    fn children(&self, dir: &str) -> Vec<String> {
        let staged = self
            .sessions
            .values()
            .filter(|session| session.dirty && !session.detached)
            .map(|session| &session.path);
        let mut children: Vec<String> = self
            .files
            .keys()
            .chain(self.dirs.iter())
            .chain(staged)
            .filter(|path| parent_of(path) == dir)
            .cloned()
            .collect();
        // The server's order: a directory sorts as its name plus a slash.
        children.sort_by_key(|path| {
            if self.dirs.contains(path) { format!("{path}/") } else { path.clone() }
        });
        children.dedup();
        children
    }
    fn resolve_guard(&mut self, path: &str, guard: &str) -> Result<String, &'static str> {
        let version = match guard.strip_prefix("staged:") {
            Some(id) if self.sessions.contains_key(id) => self.commit(id)?,
            Some(id) => self.tokens.get(id).ok_or("ESTALE")?.1.clone(),
            None => guard.to_owned(),
        };
        if self.files.get(path) == Some(&version) { Ok(version) } else { Err("ESTALE") }
    }
    fn apply(&mut self, request: &serde_json::Value) -> Answer {
        use serde_json::json;
        let text = |key: &str| request[key].as_str().unwrap_or("").to_owned();
        let (path, id) = (text("path"), text("handleId"));
        let slice = |data: &[u8]| {
            let start = (request["offset"].as_u64().unwrap() as usize).min(data.len());
            let end = (start + request["size"].as_u64().unwrap() as usize).min(data.len());
            (STANDARD.encode(&data[start..end]), end == data.len())
        };
        match request["op"].as_str().unwrap() {
            "list" => {
                const PAGE: usize = 3;
                let after = request["cursor"].as_str().map(|cursor| {
                    decode_listing_cursor(cursor).expect("a contract cursor").key
                });
                let key = |child: &String| {
                    if self.dirs.contains(child) { format!("{child}/") } else { child.clone() }
                };
                let rest: Vec<String> = self
                    .children(&path)
                    .into_iter()
                    .filter(|child| after.as_ref().is_none_or(|after| key(child) > *after))
                    .collect();
                let page = &rest[..rest.len().min(PAGE)];
                let next = (rest.len() > PAGE).then(|| {
                    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
                        json!({"k": key(&page[PAGE - 1]), "b": "0123456789abcdef"}).to_string(),
                    )
                });
                let entries: Vec<_> = page.iter().filter_map(|child| self.entry(child)).collect();
                Ok(json!({"entries": entries, "nextCursor": next}))
            }
            "stat" => Ok(json!({"entry": self.entry(&path).ok_or("ENOENT")?})),
            "read" => {
                let version = text("versionId");
                let data = match version.strip_prefix("staged:") {
                    Some(id) => match (self.sessions.get(id), self.tokens.get(id)) {
                        (Some(session), _) if session.path != path => return Err("EINVAL"),
                        (Some(session), _) => &session.data,
                        (None, Some((at, version))) if *at == path => &self.versions[version],
                        _ => return Err("ESTALE"),
                    },
                    None => self.versions.get(&version).ok_or("ENOENT")?,
                };
                Ok(json!({"data": slice(data).0}))
            }
            "openWrite" => {
                let base = request["baseVersionId"].as_str().map(str::to_owned);
                if base.as_ref().is_some_and(|base| base.starts_with("staged:")) {
                    return Err("EINVAL");
                }
                if self.sessions.values().any(|open| open.path == path && !open.detached) {
                    return Err("EBUSY");
                }
                let data = match &base {
                    Some(base) => self.versions.get(base).ok_or("ENOENT")?.clone(),
                    None => Vec::new(),
                };
                self.next += 1;
                let id = format!("h{}", self.next);
                let size = data.len();
                let dirty = base.is_none();
                self.sessions.insert(
                    id.clone(),
                    Session { path, base, data, dirty, unacknowledged: dirty, detached: false },
                );
                Ok(json!({"handleId": id, "size": size}))
            }
            "write" => {
                let session = self.sessions.get_mut(&id).ok_or("EBADF")?;
                let data = STANDARD.decode(text("data")).unwrap();
                let start = request["offset"].as_u64().unwrap() as usize;
                let end = start + data.len();
                session.data.resize(session.data.len().max(end), 0);
                session.data[start..end].copy_from_slice(&data);
                (session.dirty, session.unacknowledged) = (true, true);
                Ok(json!({"bytesWritten": data.len()}))
            }
            "truncate" => {
                let session = self.sessions.get_mut(&id).ok_or("EBADF")?;
                session.data.resize(request["size"].as_u64().unwrap() as usize, 0);
                (session.dirty, session.unacknowledged) = (true, true);
                Ok(json!({"size": request["size"]}))
            }
            "readStaged" => {
                let (data, eof) = slice(&self.sessions.get(&id).ok_or("EBADF")?.data);
                Ok(json!({"data": data, "eof": eof}))
            }
            "ackWrite" => {
                if let Some(session) = self.sessions.get_mut(&id) {
                    session.unacknowledged = false;
                }
                Ok(json!({}))
            }
            "flush" => {
                let version = self.commit(&id)?;
                Ok(json!({"version": {"id": version, "path": self.sessions[&id].path}}))
            }
            "release" => {
                let result = self.commit(&id);
                self.sessions.remove(&id).ok_or("EBADF")?;
                result.map(|_| json!({}))
            }
            "closeWrite" => {
                let kept = self.sessions.remove(&id).is_some_and(|open| open.dirty);
                Ok(json!({"recoveryPath": kept.then_some("/recovery/stage")}))
            }
            "mkdir" => {
                if self.files.contains_key(&path) || !self.dirs.insert(path.clone()) {
                    return Err("ESTALE");
                }
                self.keep_parents(&path);
                Ok(json!({}))
            }
            "rmdir" => {
                let inside = format!("{path}/");
                if self.files.keys().chain(&self.dirs).any(|child| child.starts_with(&inside)) {
                    return Err("ESTALE");
                }
                if self.dirs.remove(&path) { Ok(json!({})) } else { Err("ENOENT") }
            }
            "unlink" => {
                let guard = text("ifVersionId");
                // An earlier attempt deleted the file but lost its reply.
                let stage = guard.strip_prefix("staged:").and_then(|id| self.sessions.get(id));
                if stage.is_some_and(|open| open.detached) {
                    return Ok(json!({}));
                }
                self.resolve_guard(&path, &guard)?;
                self.files.remove(&path);
                self.keep_parents(&path);
                if let Some(session) =
                    guard.strip_prefix("staged:").and_then(|id| self.sessions.get_mut(id))
                {
                    session.detached = true;
                }
                Ok(json!({}))
            }
            "rename" => {
                let to = text("destinationPath");
                if self
                    .sessions
                    .values()
                    .any(|open| !open.detached && (open.path == path || open.path == to))
                {
                    return Err("EBUSY");
                }
                let source = self.resolve_guard(&path, &text("ifSourceVersionId"))?;
                match request["ifDestinationVersionId"].as_str() {
                    Some(guard) => drop(self.resolve_guard(&to, guard)?),
                    None if self.entry(&to).is_some() => return Err("ESTALE"),
                    None => {}
                }
                self.files.remove(&path);
                self.keep_parents(&path);
                let data = self.versions[&source].clone();
                let version = self.put(&to, &data);
                Ok(json!({"entry": {"path": to, "versionId": version}}))
            }
            op => panic!("unexpected op {op}"),
        }
    }
    fn answer(&mut self, line: &[u8]) {
        let request: serde_json::Value = serde_json::from_slice(line).unwrap();
        let fault = self.fault.take();
        let result = match fault {
            // The bridge retires a session whatever its close reports, and
            // an open that failed left no session.
            Some(fault) => match request["op"].as_str().unwrap() {
                "release" | "closeWrite" => self.apply(&request).and(Err("EIO")),
                "openWrite" => Err("EIO"),
                // The stage is published before the delete is refused.
                "unlink" if fault == Fault::Refused => {
                    let text = |key: &str| request[key].as_str().unwrap().to_owned();
                    let _ = self.resolve_guard(&text("path"), &text("ifVersionId"));
                    Err("EIO")
                }
                _ if fault == Fault::Refused => Err("EIO"),
                _ => self.apply(&request).and(Err("EIO")),
            },
            None => self.apply(&request),
        };
        let mut response = match result {
            Ok(mut body) => {
                body["ok"] = true.into();
                body
            }
            Err(errno) => serde_json::json!({"ok": false, "errno": errno}),
        };
        response["id"] = request["id"].clone();
        self.responses.extend(format!("{response}\n").bytes());
    }
}
#[derive(Clone, Default)]
struct Wire(Arc<Mutex<Cloud>>);
impl Write for Wire {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let mut cloud = self.0.lock().unwrap();
        cloud.partial.extend_from_slice(buf);
        while let Some(end) = cloud.partial.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = cloud.partial.drain(..=end).collect();
            cloud.answer(&line);
        }
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
impl Read for Wire {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let mut cloud = self.0.lock().unwrap();
        let count = cloud.responses.len().min(out.len());
        out[..count].copy_from_slice(&cloud.responses[..count]);
        cloud.responses.drain(..count);
        Ok(count)
    }
}

type Fs = DriveFs<std::io::BufReader<Wire>, Wire>;
#[derive(Clone, Copy, Debug)]
struct Attr {
    ino: u64,
    size: u64,
    mtime: u64,
    mode: u32,
}
/// The kernel side of one mounted filesystem.
struct Kernel {
    socket: std::fs::File,
    fs: Fs,
    cloud: Arc<Mutex<Cloud>>,
    unique: u64,
}
fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap())
}
fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}
fn words(parts: &[u64]) -> Vec<u8> {
    parts.iter().flat_map(|part| part.to_le_bytes()).collect()
}
fn halves(parts: &[u32]) -> Vec<u8> {
    parts.iter().flat_map(|part| part.to_le_bytes()).collect()
}
fn attr_at(bytes: &[u8]) -> Attr {
    Attr {
        ino: u64_at(bytes, 0),
        size: u64_at(bytes, 8),
        mtime: u64_at(bytes, 32),
        mode: u32_at(bytes, 60),
    }
}
impl Kernel {
    fn mount() -> Self {
        let wire = Wire::default();
        let ops = [
            "capabilities", "stat", "list", "read", "openWrite", "write", "truncate",
            "readStaged", "mkdir", "rename", "flush", "release", "closeWrite", "ackWrite",
            "unlink", "rmdir",
        ];
        let capabilities = serde_json::from_value(serde_json::json!({
            "readOnly": false, "write": true, "delete": true, "writePaths": [],
            "maxReadBytes": MAX_READ, "maxWriteBytes": MAX_WRITE, "ops": ops,
        }))
        .unwrap();
        let bridge = Bridge::new(std::io::BufReader::new(wire.clone()), wire.clone());
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let mut fds = [0; 2];
        assert_eq!(
            unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_SEQPACKET, 0, fds.as_mut_ptr()) },
            0
        );
        let [ours, theirs] = fds.map(|fd| unsafe { OwnedFd::from_raw_fd(fd) });
        // A handler that never replies is a hang; fail instead of waiting.
        let limit = libc::timeval { tv_sec: 10, tv_usec: 0 };
        assert_eq!(
            unsafe {
                libc::setsockopt(
                    fds[0],
                    libc::SOL_SOCKET,
                    libc::SO_RCVTIMEO,
                    (&raw const limit).cast(),
                    size_of::<libc::timeval>() as u32,
                )
            },
            0
        );
        let mounted = fs.clone();
        std::thread::spawn(move || {
            let config = fuser::Config::default();
            let acl = fuser::SessionACL::Owner;
            // Ends with an error once the test closes its side.
            let _ = fuser::Session::from_fd(mounted, theirs, acl, config).map(|s| s.run());
        });
        let mut kernel =
            Self { socket: std::fs::File::from(ours), fs, cloud: wire.0.clone(), unique: 0 };
        let mut init = halves(&[7, 31, 65536, 0]);
        init.resize(64, 0);
        kernel.call(INIT, 0, &init).unwrap();
        kernel
    }
    fn send(&mut self, opcode: u32, ino: u64, body: &[u8]) {
        self.unique += 2;
        let mut message = halves(&[40 + body.len() as u32, opcode]);
        message.extend(words(&[self.unique, ino]));
        message.extend(halves(&[unsafe { libc::geteuid() }, unsafe { libc::getegid() }, 1, 0]));
        message.extend_from_slice(body);
        assert_eq!(self.socket.write(&message).unwrap(), message.len());
    }
    fn call(&mut self, opcode: u32, ino: u64, body: &[u8]) -> Result<Vec<u8>, i32> {
        self.send(opcode, ino, body);
        let mut reply = vec![0; 1 << 17];
        let size = self.socket.read(&mut reply).expect("the filesystem replies in time");
        reply.truncate(size);
        assert_eq!(u64_at(&reply, 8), self.unique, "opcode {opcode}");
        match u32_at(&reply, 4) as i32 {
            0 => Ok(reply.split_off(16)),
            error => Err(-error),
        }
    }
    fn named(&mut self, op: u32, ino: u64, head: &[u8], names: &[&str]) -> Result<Vec<u8>, i32> {
        let mut body = head.to_vec();
        for name in names {
            body.extend(name.bytes());
            body.push(0);
        }
        self.call(op, ino, &body)
    }
    fn lookup(&mut self, parent: u64, name: &str) -> Result<Attr, i32> {
        self.named(LOOKUP, parent, &[], &[name]).map(|reply| attr_at(&reply[40..]))
    }
    fn forget(&mut self, ino: u64) {
        if ino != ROOT_INO {
            self.send(FORGET, ino, &words(&[1]));
        }
    }
    /// Resolve a path, keeping only the last component's lookup reference.
    fn resolve(&mut self, path: &str) -> Result<Attr, i32> {
        let mut at = Attr { ino: ROOT_INO, size: 0, mtime: 0, mode: DIR };
        for name in path.split('/').filter(|part| !part.is_empty()) {
            if at.mode & 0o170000 != DIR {
                self.forget(at.ino);
                return Err(libc::ENOENT);
            }
            let next = self.lookup(at.ino, name);
            self.forget(at.ino);
            at = next?;
        }
        Ok(at)
    }
    /// Run `f` on the parent of `path`, as the kernel does for name changes.
    fn in_parent<T>(
        &mut self,
        path: &str,
        f: impl FnOnce(&mut Self, u64, &str) -> Result<T, i32>,
    ) -> Result<T, i32> {
        let parent = self.resolve(parent_of(path))?;
        let result = match parent.mode & 0o170000 {
            DIR => f(self, parent.ino, name_of(path)),
            _ => Err(libc::ENOENT),
        };
        self.forget(parent.ino);
        result
    }
    fn create(&mut self, path: &str, flags: i32) -> Result<(u64, u64), i32> {
        self.in_parent(path, |kernel, parent, name| {
            let head = halves(&[(flags | libc::O_CREAT) as u32, 0o100600, 0o022, 0]);
            let reply = kernel.named(CREATE, parent, &head, &[name])?;
            Ok((u64_at(&reply, 0), u64_at(&reply, 128)))
        })
    }
    fn open_ino(&mut self, ino: u64, flags: i32) -> Result<u64, i32> {
        self.call(OPEN, ino, &halves(&[flags as u32, 0])).map(|reply| u64_at(&reply, 0))
    }
    /// Open an existing file. The caller owns the inode's lookup reference.
    /// Like the kernel, look the path up once more after ESTALE.
    fn open(&mut self, path: &str, flags: i32) -> Result<(u64, u64), i32> {
        match self.open_once(path, flags) {
            Err(libc::ESTALE) => self.open_once(path, flags),
            result => result,
        }
    }
    fn open_once(&mut self, path: &str, flags: i32) -> Result<(u64, u64), i32> {
        let ino = self.resolve(path)?.ino;
        match self.open_ino(ino, flags) {
            Ok(fh) => Ok((ino, fh)),
            Err(error) => {
                self.forget(ino);
                Err(error)
            }
        }
    }
    fn read(&mut self, (ino, fh): (u64, u64), offset: u64, size: u32) -> Result<Vec<u8>, i32> {
        let mut body = words(&[fh, offset]);
        body.extend(halves(&[size, 0, 0, 0, 0, 0]));
        self.call(READ, ino, &body)
    }
    fn write(
        &mut self,
        (ino, fh): (u64, u64),
        offset: u64,
        data: &[u8],
        flags: i32,
    ) -> Result<u32, i32> {
        let mut body = words(&[fh, offset]);
        body.extend(halves(&[data.len() as u32, 0, 0, 0, flags as u32, 0]));
        body.extend_from_slice(data);
        self.call(WRITE, ino, &body).map(|reply| u32_at(&reply, 0))
    }
    fn truncate(&mut self, ino: u64, fh: Option<u64>, size: u64) -> Result<Attr, i32> {
        let mut body = halves(&[1 << 3 | u32::from(fh.is_some()) << 6, 0]);
        body.extend(words(&[fh.unwrap_or(0), size]));
        body.resize(88, 0);
        self.call(SETATTR, ino, &body).map(|reply| attr_at(&reply[16..]))
    }
    fn getattr(&mut self, ino: u64) -> Result<Attr, i32> {
        self.call(GETATTR, ino, &words(&[0, 0])).map(|reply| attr_at(&reply[16..]))
    }
    /// Attributes asked through a descriptor, as for `lseek(SEEK_END)`.
    fn getattr_open(&mut self, (ino, fh): (u64, u64)) -> Result<Attr, i32> {
        self.call(GETATTR, ino, &words(&[1, fh])).map(|reply| attr_at(&reply[16..]))
    }
    fn fsync(&mut self, (ino, fh): (u64, u64)) -> Result<(), i32> {
        self.call(FSYNC, ino, &words(&[fh, 0])).map(drop)
    }
    /// What `close(2)` sends: flush, release, and the inode's forget.
    fn close(&mut self, (ino, fh): (u64, u64)) -> Result<(), i32> {
        let flushed = self.call(FLUSH, ino, &words(&[fh, 0, 0]));
        let _ = self.call(RELEASE, ino, &words(&[fh, 0, 0]));
        self.forget(ino);
        flushed.map(drop)
    }
    fn mkdir(&mut self, path: &str) -> Result<Attr, i32> {
        self.in_parent(path, |kernel, parent, name| {
            let reply = kernel.named(MKDIR, parent, &halves(&[0o755, 0o022]), &[name])?;
            let attr = attr_at(&reply[40..]);
            kernel.forget(attr.ino);
            Ok(attr)
        })
    }
    fn remove(&mut self, opcode: u32, path: &str) -> Result<(), i32> {
        self.in_parent(path, |kernel, parent, name| {
            kernel.named(opcode, parent, &[], &[name]).map(drop)
        })
    }
    fn rename(&mut self, from: &str, to: &str) -> Result<(), i32> {
        let to_parent = self.resolve(parent_of(to))?.ino;
        let result = self.in_parent(from, |kernel, parent, name| {
            kernel.named(RENAME, parent, &words(&[to_parent]), &[name, name_of(to)]).map(drop)
        });
        self.forget(to_parent);
        result
    }
    fn opendir(&mut self, path: &str) -> Result<(u64, u64), i32> {
        let Attr { ino, mode, .. } = self.resolve(path)?;
        if mode & 0o170000 != DIR {
            self.forget(ino);
            return Err(libc::ENOTDIR);
        }
        self.call(OPENDIR, ino, &words(&[0])).map(|reply| (ino, u64_at(&reply, 0)))
    }
    /// Entries from `offset` to the end, `size` reply bytes at a time.
    fn readdir(&mut self, dir: (u64, u64), size: u32) -> Result<Vec<String>, i32> {
        let (mut names, mut offset) = (Vec::new(), 0);
        loop {
            let reply = self.readdir_at(dir, offset, size)?;
            let Some((_, last)) = reply.last() else {
                return Ok(names);
            };
            offset = *last;
            names.extend(
                reply.into_iter().map(|(name, _)| name).filter(|name| name != "." && name != ".."),
            );
        }
    }
    fn readdir_at(
        &mut self,
        (ino, fh): (u64, u64),
        offset: u64,
        size: u32,
    ) -> Result<Vec<(String, u64)>, i32> {
        let mut body = words(&[fh, offset]);
        body.extend(halves(&[size, 0, 0, 0, 0, 0]));
        let reply = self.call(READDIR, ino, &body)?;
        let (mut at, mut entries) = (0, Vec::new());
        while at < reply.len() {
            let length = u32_at(&reply, at + 16) as usize;
            let name = String::from_utf8(reply[at + 24..at + 24 + length].to_vec()).unwrap();
            entries.push((name, u64_at(&reply, at + 8)));
            at += (24 + length).next_multiple_of(8);
        }
        Ok(entries)
    }
    fn closedir(&mut self, (ino, fh): (u64, u64)) {
        self.call(RELEASEDIR, ino, &words(&[fh, 0, 0])).unwrap();
        self.forget(ino);
    }
    fn names(&mut self, path: &str) -> Result<Vec<String>, i32> {
        let dir = self.opendir(path)?;
        let names = self.readdir(dir, 160);
        self.closedir(dir);
        names
    }
    fn contents(&mut self, path: &str) -> Result<Vec<u8>, i32> {
        let file = self.open(path, RDONLY)?;
        let data = self.read(file, 0, 65536);
        self.close(file).unwrap();
        data
    }
    fn save(&mut self, path: &str, data: &[u8]) {
        let file = self.create(path, RDWR).unwrap();
        self.write(file, 0, data, RDWR).unwrap();
        self.close(file).unwrap();
    }
    /// Let the one-second metadata caches run out.
    fn expire(&self) {
        let ago = Duration::from_secs(2);
        let mut state = self.fs.state.write().unwrap();
        for node in state.nodes.values_mut() {
            node.observed_at -= ago;
        }
        for cache in state.dirs.values_mut() {
            cache.started_at -= ago;
            cache.fetched_at -= ago;
        }
    }
    fn cloud(&self) -> std::sync::MutexGuard<'_, Cloud> {
        self.cloud.lock().unwrap()
    }
    /// With every file closed and every inode forgotten, nothing remains.
    fn assert_nothing_left(&mut self, context: &str) {
        // A forget has no reply; a request after it proves it was handled.
        self.getattr(ROOT_INO).unwrap();
        assert!(self.fs.ack_locks.lock().unwrap().is_empty(), "{context}: ack locks");
        let state = self.fs.state.read().unwrap();
        assert!(state.handles.is_empty(), "{context}: handles");
        assert!(state.directory_handles.is_empty(), "{context}: directory handles");
        assert!(state.committed_attrs.is_empty(), "{context}: committed attributes");
        assert!(state.lookup_refs.is_empty(), "{context}: lookups {:?}", state.lookup_refs);
        drop(state);
        assert!(self.cloud().sessions.is_empty(), "{context}: bridge sessions");
    }
}

/// `f = open("log", "w"); f.write(..)` and then `open("log")` elsewhere.
#[test]
fn a_new_file_opens_for_reading_while_its_writer_is_open() {
    let mut kernel = Kernel::mount();
    let writer = kernel.create("/log", RDWR).unwrap();
    kernel.write(writer, 0, b"hello", RDWR).unwrap();
    assert_eq!(kernel.contents("/log"), Ok(b"hello".to_vec()));
    kernel.close(writer).unwrap();
}
#[test]
fn a_new_reader_sees_bytes_already_written_by_an_open_writer() {
    let mut kernel = Kernel::mount();
    kernel.save("/log", b"old");
    let writer = kernel.open("/log", RDWR).unwrap();
    kernel.write(writer, 0, b"NEW", RDWR).unwrap();
    assert_eq!(kernel.contents("/log"), Ok(b"NEW".to_vec()));
    kernel.close(writer).unwrap();
}
#[test]
fn a_reader_of_unpublished_edits_survives_the_writers_close_and_a_rename() {
    let mut kernel = Kernel::mount();
    let writer = kernel.create("/part", RDWR).unwrap();
    kernel.write(writer, 0, b"hello", RDWR).unwrap();
    kernel.expire();
    let reader = kernel.open("/part", RDONLY).unwrap();
    assert_eq!(kernel.read(reader, 0, 9), Ok(b"hello".to_vec()));
    kernel.close(writer).unwrap();
    kernel.rename("/part", "/done").unwrap();
    assert_eq!(kernel.read(reader, 0, 9), Ok(b"hello".to_vec()));
    kernel.close(reader).unwrap();
}
/// A reader that sizes its reads by its descriptor must not miss bytes.
#[test]
fn a_reader_of_unpublished_edits_reports_the_size_it_can_read() {
    let now = now_ms() as u64 / 1000;
    let check = |kernel: &mut Kernel, reader, want: &[u8]| {
        assert_eq!(kernel.read(reader, 0, 99), Ok(want.to_vec()));
        let attr = kernel.getattr_open(reader).unwrap();
        assert_eq!(attr.size, want.len() as u64);
        assert!(attr.mtime >= now);
    };
    let start = |path: &str| {
        let mut kernel = Kernel::mount();
        let writer = kernel.create(path, RDWR).unwrap();
        kernel.write(writer, 0, b"abc", RDWR).unwrap();
        kernel.expire();
        (kernel, writer)
    };
    let (mut kernel, writer) = start("/published");
    let reader = kernel.open("/published", RDONLY).unwrap();
    check(&mut kernel, reader, b"abc");
    kernel.write(writer, 3, b"def", RDWR).unwrap();
    check(&mut kernel, reader, b"abcdef");
    kernel.close(writer).unwrap();
    check(&mut kernel, reader, b"abcdef");

    let (mut kernel, writer) = start("/removed");
    let reader = kernel.open("/removed", RDONLY).unwrap();
    kernel.write(writer, 3, b"def", RDWR).unwrap();
    check(&mut kernel, reader, b"abcdef");
    // A failed fsync leaves the unlink to publish these bytes.
    kernel.cloud().fault = Some(Fault::Refused);
    assert_eq!(kernel.fsync(writer), Err(libc::EIO));
    kernel.remove(UNLINK, "/removed").unwrap();
    kernel.write(writer, 6, b"ghi", RDWR).unwrap();
    check(&mut kernel, reader, b"abcdefghi");
    kernel.close(writer).unwrap();
    check(&mut kernel, reader, b"abcdef");

    // The last edits are refused, so the reader is left with the fsync.
    let (mut kernel, writer) = start("/refused");
    kernel.fsync(writer).unwrap();
    kernel.write(writer, 3, b"def", RDWR).unwrap();
    let reader = kernel.open("/refused", RDONLY).unwrap();
    check(&mut kernel, reader, b"abcdef");
    kernel.cloud().put("/refused", b"remote");
    assert_eq!(kernel.close(writer), Err(libc::ESTALE));
    check(&mut kernel, reader, b"abc");

    // The flush of the last close fails, then the bridge's release publishes.
    let (mut kernel, writer) = start("/retried");
    kernel.fsync(writer).unwrap();
    kernel.write(writer, 3, b"def", RDWR).unwrap();
    let reader = kernel.open("/retried", RDONLY).unwrap();
    kernel.cloud().fault = Some(Fault::Refused);
    let _ = kernel.call(RELEASE, writer.0, &words(&[writer.1, 0, 0]));
    assert_eq!(kernel.cloud().visible("/retried"), Some(Some(b"abcdef".to_vec())));
    check(&mut kernel, reader, b"abcdef");
}
/// The bridge publishes a stage before it deletes the file, and a failed
/// reply does not say so. Later edits do not reach the reader.
#[test]
fn a_reader_keeps_its_size_after_an_unlink_with_an_unknown_outcome() {
    for fault in [Fault::Refused, Fault::LostReply] {
        let mut kernel = Kernel::mount();
        let writer = kernel.create("/kept", RDWR).unwrap();
        kernel.write(writer, 0, b"abc", RDWR).unwrap();
        let reader = kernel.open("/kept", RDONLY).unwrap();
        kernel.cloud().fault = Some(fault);
        assert_eq!(kernel.remove(UNLINK, "/kept"), Err(libc::EIO));
        kernel.write(writer, 3, b"def", RDWR).unwrap();
        assert_eq!(kernel.getattr_open(reader).unwrap().size, 6);
        if fault == Fault::Refused {
            kernel.cloud().put("/kept", b"remote");
        } else {
            let _ = kernel.remove(UNLINK, "/kept");
        }
        let _ = kernel.close(writer);
        assert_eq!(kernel.read(reader, 0, 99), Ok(b"abc".to_vec()));
        assert_eq!(kernel.getattr_open(reader).unwrap().size, 3);
    }
}
/// A write descriptor opened with `O_APPEND` after another machine grew the
/// file: the kernel still computes offsets from the size it cached.
#[test]
fn an_append_lands_at_the_end_when_the_kernel_size_is_stale() {
    let mut kernel = Kernel::mount();
    kernel.save("/log", b"abc");
    let ino = kernel.resolve("/log").unwrap().ino;
    kernel.cloud().put("/log", b"abcdef");
    kernel.expire();
    let flags = libc::O_WRONLY | libc::O_APPEND;
    let fh = kernel.open_ino(ino, flags).unwrap();
    assert_eq!(kernel.write((ino, fh), 3, b"X", flags), Ok(1));
    assert_eq!(kernel.write((ino, fh), 4, b"Y", flags), Ok(1));
    kernel.close((ino, fh)).unwrap();
    assert_eq!(kernel.contents("/log"), Ok(b"abcdefXY".to_vec()));
}
/// `open("/proc/self/fd/N")` of a file whose name now belongs to another.
#[test]
fn an_inode_whose_name_was_taken_never_opens_the_other_file() {
    let mut kernel = Kernel::mount();
    kernel.save("/doc", b"old");
    kernel.save("/new", b"another file");
    let old = kernel.open("/doc", RDONLY).unwrap();
    kernel.rename("/new", "/doc").unwrap();
    for flags in [RDONLY, RDWR] {
        assert_eq!(kernel.open_ino(old.0, flags), Err(libc::ESTALE));
    }
    assert_eq!(kernel.truncate(old.0, None, 0).map(|attr| attr.size), Err(libc::ESTALE));
    assert_eq!(kernel.read(old, 0, 9), Ok(b"old".to_vec()));
    assert_eq!(kernel.contents("/doc"), Ok(b"another file".to_vec()));
    kernel.close(old).unwrap();
}
#[test]
fn rewinding_a_directory_lists_its_current_entries() {
    let mut kernel = Kernel::mount();
    let dir = kernel.opendir("/").unwrap();
    assert_eq!(kernel.readdir(dir, 4096), Ok(vec![]));
    kernel.save("/a", b"");
    assert_eq!(kernel.readdir(dir, 4096), Ok(vec!["a".into()]));
    kernel.remove(UNLINK, "/a").unwrap();
    assert_eq!(kernel.readdir(dir, 4096), Ok(vec![]));
    kernel.closedir(dir);
}
#[test]
fn new_and_edited_entries_carry_the_current_time() {
    let mut kernel = Kernel::mount();
    let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
    assert!(kernel.mkdir("/dir").unwrap().mtime >= now);
    let file = kernel.create("/file", RDWR).unwrap();
    assert!(kernel.getattr(file.0).unwrap().mtime >= now);
    kernel.close(file).unwrap();
    assert!(kernel.resolve("/file").unwrap().mtime >= now);
    // The listing's time is long past; a write moves it to the present.
    kernel.cloud().put("/listed", b"x");
    kernel.expire();
    let file = kernel.open("/listed", RDWR).unwrap();
    assert!(kernel.getattr(file.0).unwrap().mtime < now);
    kernel.write(file, 0, b"y", RDWR).unwrap();
    assert!(kernel.getattr(file.0).unwrap().mtime >= now);
    kernel.close(file).unwrap();
}
#[test]
fn a_file_created_read_only_can_still_be_truncated_by_path() {
    let mut kernel = Kernel::mount();
    let lock = kernel.create("/lock", RDONLY).unwrap();
    assert_eq!(kernel.truncate(lock.0, None, 5).map(|attr| attr.size), Ok(5));
    kernel.close(lock).unwrap();
    assert_eq!(kernel.contents("/lock"), Ok(vec![0; 5]));
}
#[test]
fn a_directory_holding_an_open_new_file_is_not_empty() {
    let mut kernel = Kernel::mount();
    kernel.mkdir("/dir").unwrap();
    let file = kernel.create("/dir/new", RDWR).unwrap();
    assert_eq!(kernel.remove(RMDIR, "/dir"), Err(libc::ENOTEMPTY));
    kernel.remove(UNLINK, "/dir/new").unwrap();
    kernel.remove(RMDIR, "/dir").unwrap();
    kernel.close(file).unwrap();
    assert_eq!(kernel.resolve("/dir").map(|attr| attr.size), Err(libc::ENOENT));
}
/// Another machine deleted the last file while it is open here, unedited.
#[test]
fn a_clean_writer_does_not_keep_its_removed_directory() {
    let open_then_delete_remotely = |edited: bool| {
        let mut kernel = Kernel::mount();
        kernel.mkdir("/dir").unwrap();
        kernel.save("/dir/file", b"abc");
        let writer = kernel.open("/dir/file", RDWR).unwrap();
        if edited {
            kernel.write(writer, 0, b"x", RDWR).unwrap();
        }
        kernel.cloud().files.remove("/dir/file");
        kernel.expire();
        (kernel, writer)
    };
    let (mut kernel, writer) = open_then_delete_remotely(true);
    assert_eq!(kernel.remove(RMDIR, "/dir"), Err(libc::ENOTEMPTY));
    assert_eq!(kernel.close(writer), Err(libc::ESTALE));

    let (mut kernel, writer) = open_then_delete_remotely(false);
    kernel.remove(RMDIR, "/dir").unwrap();
    // A later edit has no file to update and must not bring the path back.
    kernel.write(writer, 0, b"x", RDWR).unwrap();
    assert_eq!(kernel.close(writer), Err(libc::ESTALE));
    kernel.expire();
    assert_eq!(kernel.resolve("/dir").map(|attr| attr.size), Err(libc::ENOENT));
}

struct Random(u64);
impl Random {
    fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as usize % limit
    }
    fn pick<T: Copy>(&mut self, values: &[T]) -> T {
        values[self.below(values.len())]
    }
}
/// A descriptor a program holds, with what the bridge must know about it.
struct Held {
    file: (u64, u64),
    path: String,
    /// The bridge session a writer owns or a reader follows.
    session: Option<String>,
    writer: bool,
    /// False for a file created through a read-only descriptor.
    writable: bool,
    /// What a reader must see once no session backs it.
    pinned: Vec<u8>,
    /// Its name was removed or taken over through this mount.
    unnamed: bool,
}
/// One directory read in pieces while other operations change it.
struct Listing {
    dir: (u64, u64),
    path: &'static str,
    offset: u64,
    seen: Vec<String>,
    /// Names present the whole time, which must all be listed.
    stable: BTreeSet<String>,
}
const DIRS: [&str; 4] = ["/", "/d", "/d/a", "/e"];
const NAMES: [&str; 7] = ["a", "a.", "a-", "b", "B", "é", "c d"];
struct Fuzz {
    kernel: Kernel,
    random: Random,
    held: Vec<Held>,
    listing: Option<Listing>,
    faults: bool,
    /// The last operation met an injected failure, so it may fail.
    faulted: bool,
    log: Vec<String>,
}
impl Fuzz {
    fn path(&mut self) -> String {
        let depth = 1 + self.random.below(DIRS.len());
        let dir = DIRS[self.random.below(depth)];
        format!("{}/{}", dir.trim_end_matches('/'), self.random.pick(&NAMES))
    }
    fn visible(&self, path: &str) -> Option<Option<Vec<u8>>> {
        self.kernel.cloud().visible(path)
    }
    fn writer_open(&self, path: &str) -> bool {
        self.kernel.cloud().sessions.values().any(|open| open.path == path && !open.detached)
    }
    /// A published version other than the one this session started from.
    fn conflicts(&self, session: &str) -> bool {
        let cloud = self.kernel.cloud();
        cloud.sessions.get(session).is_none_or(|open| {
            cloud.files.get(&open.path) != open.base.as_ref() || cloud.dirs.contains(&open.path)
        })
    }
    fn alive(&self, held: &Held) -> bool {
        self.kernel.fs.state.read().unwrap().handles.contains_key(&held.file.1)
    }
    fn newest_session(&self) -> String {
        let cloud = self.kernel.cloud();
        cloud.sessions.keys().max_by_key(|id| id[1..].parse::<u64>().unwrap()).unwrap().clone()
    }
    #[track_caller]
    fn expect<T>(&mut self, result: Result<T, i32>, excuses: &[(bool, i32)]) {
        let outcome = result.as_ref().map(|_| "ok");
        self.log.push(format!("  {outcome:?}{}", if self.faulted { " (fault)" } else { "" }));
        if let Err(error) = result {
            assert!(
                self.faulted || excuses.iter().any(|(holds, errno)| *holds && *errno == error),
                "unexpected errno {error}"
            );
        } else {
            assert!(self.faulted || !excuses.iter().any(|excuse| excuse.0), "expected {excuses:?}");
        }
    }
    fn hold(&mut self, file: (u64, u64), path: String, writer: bool, seen: Option<Vec<u8>>) {
        let session = if writer {
            Some(self.newest_session())
        } else {
            let cloud = self.kernel.cloud();
            let version = cloud.entry(&path).map(|entry| entry["versionId"].clone());
            version.and_then(|id| Some(id.as_str()?.strip_prefix("staged:")?.to_owned()))
        };
        let pinned = seen.unwrap_or_default();
        self.held.push(Held { file, path, session, writer, writable: writer, pinned, unnamed: false });
    }
    fn open(&mut self, path: String) {
        self.log.push(format!("open {path}"));
        let before = self.visible(&path);
        let writer = self.random.below(2) == 0;
        let missing_parent = !matches!(self.visible(parent_of(&path)), Some(None))
            && parent_of(&path) != "/";
        let Some(kind) = before else {
            let flags = self.random.pick(&[RDONLY, RDWR, RDWR | libc::O_EXCL]);
            let created = self.kernel.create(&path, flags);
            let busy = self.writer_open(&path);
            self.expect(created, &[(missing_parent, libc::ENOENT), (busy && created.is_err(), libc::EBUSY)]);
            if let Ok(file) = created {
                self.hold(file, path, true, None);
                self.held.last_mut().unwrap().writable = flags != RDONLY;
            }
            return;
        };
        let directory = kind.is_none();
        let busy = writer && self.writer_open(&path);
        let opened = self.kernel.open(&path, if writer { RDWR } else { RDONLY });
        // A second writer is refused with whichever errno describes the
        // version it saw; only success would be wrong.
        let refused = opened.err().filter(|_| busy).unwrap_or(0);
        self.expect(opened, &[(directory, libc::EISDIR), (busy && !directory, refused)]);
        // A reader may see either side of an unresolved conflict.
        let staged = self.kernel.cloud().staged(&path).map(|(id, _)| id.clone());
        if let (Ok(file), true) = (opened, staged.is_some_and(|id| self.conflicts(&id))) {
            self.kernel.close(file).unwrap();
        } else if let Ok(file) = opened {
            self.hold(file, path, writer, kind);
        }
    }
    fn change(&mut self, at: usize) {
        self.log.push(format!("change {} {:?}", self.held[at].path, self.held[at].file));
        let held = &self.held[at];
        if !held.writable || !self.alive(held) {
            return;
        }
        let (file, session) = (held.file, held.session.clone().unwrap());
        let mut want = self.kernel.cloud().sessions[&session].data.clone();
        let byte = b'a' + self.random.below(26) as u8;
        let size = self.random.pick(&[0, 1, 5, 300, 9000]);
        if self.random.below(4) == 0 {
            let result = self.kernel.truncate(file.0, Some(file.1), size as u64);
            want.resize(size, 0);
            assert!(result.is_err() || result.unwrap().size == size as u64);
            self.expect(result, &[]);
        } else {
            let append = self.random.below(3) == 0;
            // An appending kernel may still hold an outdated file size.
            let offset = self.random.pick(&[0, want.len(), want.len() / 2, 400]);
            let start = if append { want.len() } else { offset };
            let flags = if append { RDWR | libc::O_APPEND } else { RDWR };
            let data = vec![byte; size.max(1)];
            let result = self.kernel.write(file, offset as u64, &data, flags);
            want.resize(want.len().max(start + data.len()), 0);
            want[start..start + data.len()].copy_from_slice(&data);
            self.expect(result, &[]);
        }
        self.kernel.getattr(ROOT_INO).unwrap();
        if !self.faulted {
            assert_eq!(self.kernel.cloud().sessions[&session].data, want);
        }
    }
    fn check_read(&mut self, at: usize) {
        self.log.push(format!("read {} {:?}", self.held[at].path, self.held[at].file));
        let held = &self.held[at];
        let want = match held.session.as_ref().and_then(|id| {
            self.kernel.cloud().sessions.get(id).map(|session| session.data.clone())
        }) {
            Some(live) => live,
            None if held.writer => return,
            None => held.pinned.clone(),
        };
        let (file, alive) = (held.file, self.alive(held));
        let offset = self.random.pick(&[0, 1, want.len(), want.len() / 2, want.len() + 9]);
        let size = self.random.pick(&[1, 10, 65536]);
        let end = (offset + size).min(want.len());
        let got = self.kernel.read(file, offset as u64, size as u32);
        self.expect(got.as_ref().map_err(|error| *error), &[(!alive, libc::EBADF)]);
        if let Ok(got) = got {
            assert_eq!(got, want[offset.min(end)..end], "read of {}", self.held[at].path);
            // After a failure the mount may not know what a closed writer
            // published last.
            let session = self.held[at].session.as_ref();
            let live = session.is_some_and(|id| self.kernel.cloud().sessions.contains_key(id));
            if live || !self.faults {
                let size = self.kernel.getattr_open(file).unwrap().size;
                assert_eq!(size, want.len() as u64, "size of {}", self.held[at].path);
            }
        }
    }
    fn close(&mut self, at: usize) {
        self.log.push(format!("close {} {:?}", self.held[at].path, self.held[at].file));
        let held = self.held.swap_remove(at);
        let mut conflict = false;
        let mut published = None;
        if let Some(id) = held.session.as_ref().filter(|_| held.writer) {
            let cloud = self.kernel.cloud();
            if let Some(session) = cloud.sessions.get(id).cloned() {
                published = Some(match cloud.tokens.get(id).filter(|_| session.detached) {
                    Some((_, version)) => cloud.versions[version].clone(),
                    None => session.data,
                });
                drop(cloud);
                conflict = session.dirty && !session.detached && self.conflicts(id);
            }
        }
        let alive = self.alive(&held);
        let closed = self.kernel.close(held.file);
        self.expect(closed, &[(!alive, libc::EBADF), (conflict, libc::ESTALE)]);
        self.kernel.getattr(ROOT_INO).unwrap();
        if held.writer {
            let lost = conflict || !alive || self.faulted;
            // Followers of edits that stayed local have nothing to read.
            let (mut keep, mut drop_now) = (Vec::new(), Vec::new());
            for mut reader in self.held.drain(..) {
                if !reader.writer && reader.session == held.session {
                    reader.session = None;
                    reader.pinned = published.clone().unwrap_or_default();
                    if lost { drop_now.push(reader) } else { keep.push(reader) }
                } else {
                    keep.push(reader);
                }
            }
            self.held = keep;
            for reader in drop_now {
                self.kernel.close(reader.file).unwrap();
            }
        }
    }
    fn unlink(&mut self, path: &str) {
        self.log.push(format!("unlink {path}"));
        let before = self.visible(path);
        let staged = self.kernel.cloud().staged(path).map(|(id, _)| id.clone());
        let conflict = staged.is_some_and(|id| self.conflicts(&id));
        let result = self.kernel.remove(UNLINK, path);
        self.expect(
            result,
            &[
                (before.is_none(), libc::ENOENT),
                (matches!(before, Some(None)), libc::EISDIR),
                (conflict && result.is_err(), libc::ESTALE),
            ],
        );
        if result.is_ok() {
            self.unname(path);
        }
    }
    fn unname(&mut self, path: &str) {
        for held in self.held.iter_mut().filter(|held| held.path == path) {
            held.unnamed = true;
        }
    }
    fn rename(&mut self, from: &str, to: &str) {
        self.log.push(format!("rename {from} {to}"));
        let (source, target) = (self.visible(from), self.visible(to));
        let orphan = |path| {
            let parent = parent_of(path);
            parent != "/" && self.visible(parent) != Some(None)
        };
        let missing = source.is_none() || orphan(from) || orphan(to);
        let directory = matches!(source, Some(None)) || matches!(target, Some(None));
        let busy = self.writer_open(from) || self.writer_open(to);
        let result = self.kernel.rename(from, to);
        let plain = !missing && !directory && from != to;
        self.expect(
            result,
            &[
                (missing, libc::ENOENT),
                (missing && result.is_err(), libc::ENOTDIR),
                (!missing && directory && from != to, libc::EISDIR),
                (plain && busy, libc::EBUSY),
            ],
        );
        if result.is_ok() && from != to {
            self.unname(to);
            for held in self.held.iter_mut().filter(|held| held.path == from && !held.unnamed) {
                held.path = to.into();
            }
        }
    }
    fn remote_change(&mut self, path: &str) {
        self.log.push(format!("remote change {path}"));
        let mut cloud = self.kernel.cloud();
        let inside = format!("{path}/");
        match self.random.below(4) {
            0 => drop(cloud.files.remove(path)),
            1 => {
                cloud.files.remove(path);
                cloud.dirs.insert(path.into());
                cloud.keep_parents(path);
            }
            _ => {
                cloud.files.retain(|file, _| !file.starts_with(&inside));
                cloud.dirs.retain(|dir| dir != path && !dir.starts_with(&inside));
                cloud.put(path, format!("remote {path}").as_bytes());
            }
        }
        // A file above this path cannot hold it.
        let mut parent = parent_of(path);
        while parent != "/" {
            cloud.files.remove(parent);
            parent = parent_of(parent);
        }
        drop(cloud);
        self.kernel.expire();
    }
    /// Read one more piece of a directory that changes between the pieces.
    fn list_on(&mut self) {
        let Some(mut listing) = self.listing.take() else {
            let path = self.random.pick(&DIRS);
            if let Ok(dir) = self.kernel.opendir(path) {
                let stable = self.stable_names(path);
                self.listing = Some(Listing { dir, path, offset: 0, seen: Vec::new(), stable });
            }
            return;
        };
        let size = self.random.pick(&[64, 100, 4096]);
        match self.kernel.readdir_at(listing.dir, listing.offset, size) {
            Ok(entries) if entries.is_empty() => {
                self.kernel.closedir(listing.dir);
                for name in &listing.stable {
                    let name = name.trim_end_matches('/');
                    let times = listing.seen.iter().filter(|seen| *seen == name).count();
                    assert_eq!(times, 1, "{name} of {} in {:?}", listing.path, listing.seen);
                }
            }
            Ok(entries) => {
                listing.offset = entries.last().unwrap().1;
                let names = entries.into_iter().map(|entry| entry.0);
                listing.seen.extend(names.filter(|name| name != "." && name != ".."));
                self.listing = Some(listing);
            }
            Err(error) => {
                assert!(self.faulted, "readdir errno {error}");
                self.kernel.closedir(listing.dir);
            }
        }
    }
    /// Names in a directory, where a file and a directory are different.
    fn stable_names(&self, path: &str) -> BTreeSet<String> {
        let slash = path.trim_end_matches('/');
        let directory = |name: &str| self.visible(&format!("{slash}/{name}")) == Some(None);
        let names = self.children(path).into_iter();
        names.map(|name| if directory(&name) { name + "/" } else { name }).collect()
    }
    fn children(&self, path: &str) -> BTreeSet<String> {
        self.kernel.cloud().children(path).iter().map(|child| name_of(child).into()).collect()
    }
    fn step(&mut self) {
        let path = self.path();
        self.faulted = self.faults && self.random.below(8) == 0;
        if self.faulted {
            let fault = self.random.pick(&[Fault::Refused, Fault::LostReply]);
            self.kernel.cloud().fault = Some(fault);
        }
        let at = self.random.below(self.held.len().max(1));
        match self.random.below(28) {
            0..=4 if self.held.len() < 6 => self.open(path),
            5..=9 if !self.held.is_empty() => self.change(at),
            10..=12 if !self.held.is_empty() => self.check_read(at),
            13..=14 if !self.held.is_empty() => self.close(at),
            15 if !self.held.is_empty() && self.held[at].writer => {
                let held = &self.held[at];
                let (file, alive) = (held.file, self.alive(held));
                let id = held.session.clone().unwrap();
                let live = self.kernel.cloud().sessions.get(&id).cloned();
                let conflict = live.is_some_and(|open| open.dirty && !open.detached)
                    && self.conflicts(&id);
                let result = self.kernel.fsync(file);
                self.expect(result, &[(!alive, libc::EBADF), (conflict, libc::ESTALE)]);
            }
            16..=17 => self.unlink(&path),
            18..=20 => {
                let to = self.path();
                self.rename(&path, &to);
            }
            21 => {
                let path = self.random.pick(&DIRS[1..]);
                self.log.push(format!("mkdir {path}"));
                let exists = self.visible(path).is_some();
                let orphan = parent_of(path) != "/"
                    && !matches!(self.visible(parent_of(path)), Some(None));
                let result = self.kernel.mkdir(path);
                let (missing, file) = (orphan && result.is_err(), orphan && result.is_err());
                self.expect(
                    result.map(drop),
                    &[(exists, libc::EEXIST), (missing, libc::ENOENT), (file, libc::ENOTDIR)],
                );
            }
            22 => {
                let path = self.random.pick(&DIRS[1..]);
                self.log.push(format!("rmdir {path}"));
                let before = self.visible(path);
                let filled = !self.children(path).is_empty() || {
                    let cloud = self.kernel.cloud();
                    let inside = format!("{path}/");
                    let mut unpublished = cloud.sessions.values().filter(|s| s.dirty && !s.detached);
                    unpublished.any(|session| session.path.starts_with(&inside))
                };
                let result = self.kernel.remove(RMDIR, path);
                // The bridge reports the server's refusal as ESTALE.
                let errno = result.err().unwrap_or(0);
                self.expect(
                    result,
                    &[
                        (before.is_none(), errno),
                        (matches!(before, Some(Some(_))), libc::ENOTDIR),
                        (matches!(before, Some(None)) && filled, errno),
                    ],
                );
            }
            23 => {
                self.log.push(format!("truncate {path}"));
                let size = self.random.pick(&[0, 3, 700]);
                let before = self.visible(&path);
                let file = matches!(before, Some(Some(_))).then(|| self.kernel.resolve(&path));
                if let Some(Ok(attr)) = file {
                    let result = self.kernel.truncate(attr.ino, None, size);
                    self.kernel.forget(attr.ino);
                    let conflict = self.writer_open(&path);
                    let refused = result.map(drop).err().filter(|_| conflict).unwrap_or(0);
                    self.kernel.getattr(ROOT_INO).unwrap();
                    self.expect(result.map(drop), &[(refused != 0, refused)]);
                    if result.is_ok() && !self.faulted && !conflict {
                        assert_eq!(self.visible(&path).unwrap().unwrap().len() as u64, size);
                    }
                }
            }
            24 if !self.faulted => self.remote_change(&path),
            25..=27 => self.list_on(),
            _ => {}
        }
        self.kernel.getattr(ROOT_INO).unwrap();
        self.kernel.cloud().fault = None;
        if self.faulted {
            self.kernel.expire();
        }
        self.faulted = false;
        // A failed write retired its writer. The unpublished edits its
        // readers followed are only in the recovery copy now.
        while let Some(at) = self.held.iter().position(|held| {
            let live = |id| self.kernel.cloud().sessions.contains_key(id);
            !held.writer && held.session.as_ref().is_some_and(|id| !live(id))
        }) {
            let reader = self.held.swap_remove(at);
            self.kernel.close(reader.file).unwrap();
        }
        if let Some(path) = self.listing.as_ref().map(|listing| listing.path) {
            let now = self.stable_names(path);
            self.listing.as_mut().unwrap().stable.retain(|name| now.contains(name));
        }
    }
    /// The mount and the drive agree about every path.
    fn check_namespace(&mut self, contents: bool) {
        let mut inodes = HashMap::new();
        for dir in DIRS {
            if dir != "/" && !matches!(self.visible(dir), Some(None)) {
                continue;
            }
            let mut listed = self.kernel.names(dir).unwrap();
            listed.sort();
            let want: Vec<String> = self.children(dir).into_iter().collect();
            assert_eq!(listed, want, "listing of {dir}");
            for name in NAMES.iter().chain(&["d", "e"]) {
                let path = format!("{}/{name}", dir.trim_end_matches('/'));
                let mut found = self.kernel.resolve(&path);
                let mut want = self.visible(&path);
                // While a local writer holds edits to a file that also changed
                // remotely, the mount may show either side.
                let staged = self.kernel.cloud().staged(&path).map(|(id, _)| id.clone());
                if staged.is_some_and(|id| self.conflicts(&id)) {
                    if let Ok(attr) = found {
                        self.kernel.forget(attr.ino);
                    }
                    (found, want) = (Err(libc::ENOENT), None);
                }
                match (&want, &found) {
                    (None, Err(libc::ENOENT)) => continue,
                    (Some(None), Ok(attr)) if attr.mode & 0o170000 == DIR => {}
                    (Some(Some(data)), Ok(attr))
                        if attr.mode & 0o170000 == FILE && attr.size == data.len() as u64 => {}
                    _ => panic!("{path}: drive {want:?}, mount {found:?}"),
                }
                let ino = found.unwrap().ino;
                self.kernel.forget(ino);
                assert_eq!(inodes.insert(ino, path.clone()), None, "shared inode of {path}");
                if let Some(old) = self.held.iter().find(|held| held.unnamed && held.file.0 == ino) {
                    panic!("{path} reuses the inode of the removed {}", old.path);
                }
                if let (true, Some(Some(data))) = (contents, want) {
                    assert_eq!(self.kernel.contents(&path), Ok(data), "contents of {path}");
                }
            }
        }
    }
}
fn fuzz_sequence(seed: u64, steps: usize, faults: bool, kernel: Kernel) {
    let random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1);
    let mut fuzz =
        Fuzz { kernel, random, held: Vec::new(), listing: None, faults, faulted: false, log: Vec::new() };
    let run = std::panic::AssertUnwindSafe(|| {
        for step in 0..steps {
            fuzz.step();
            if step % 6 == 0 {
                fuzz.check_namespace(step % 4 == 0);
            }
        }
        while !fuzz.held.is_empty() {
            fuzz.close(0);
        }
        if let Some(listing) = fuzz.listing.take() {
            fuzz.kernel.closedir(listing.dir);
        }
        fuzz.check_namespace(true);
        fuzz.kernel.assert_nothing_left("end of sequence");
    });
    if let Err(panic) = std::panic::catch_unwind(run) {
        let recent = fuzz.log.len().saturating_sub(std::env::var("MOUNT_FUZZ_LOG").map_or(24, |lines| lines.parse().unwrap()));
        eprintln!("mount fuzz seed {seed} (faults: {faults}):\n{}", fuzz.log[recent..].join("\n"));
        std::panic::resume_unwind(panic);
    }
}
fn seeds(count: u64) -> std::ops::Range<u64> {
    // MOUNT_FUZZ_SEEDS=from..to replaces the fixed seeds for a longer run.
    std::env::var("MOUNT_FUZZ_SEEDS")
        .ok()
        .and_then(|range| {
            let (from, to) = range.split_once("..")?;
            Some(from.parse().ok()?..to.parse().ok()?)
        })
        .unwrap_or(1..count + 1)
}
#[test]
fn fuzz_operation_sequences_match_the_drive() {
    for seed in seeds(25) {
        fuzz_sequence(seed, 120, false, Kernel::mount());
    }
}
#[test]
fn fuzz_operation_sequences_survive_bridge_failures() {
    for seed in seeds(25) {
        fuzz_sequence(seed, 120, true, Kernel::mount());
    }
}
/// The status socket publishes and inspects from its own threads.
#[test]
fn fuzz_operations_race_with_status_and_publishing() {
    for seed in seeds(6) {
        let kernel = Kernel::mount();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let threads: Vec<_> = (0..2)
            .map(|publisher| {
                let (fs, stop) = (kernel.fs.clone(), stop.clone());
                std::thread::spawn(move || {
                    while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                        if publisher == 0 { fs.flush_all() } else { fs.status() };
                    }
                })
            })
            .collect();
        fuzz_sequence(seed, 80, false, kernel);
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        for thread in threads {
            thread.join().unwrap();
        }
    }
}
