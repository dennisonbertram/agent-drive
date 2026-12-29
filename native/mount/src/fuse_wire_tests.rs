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
    ops: Vec<String>,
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
        Some(serde_json::json!({
            "name": name, "kind": "file", "size": size, "mtimeMs": 5000, "versionId": version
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
        self.ops.push(request["op"].as_str().unwrap().into());
        let fault = self.fault.take();
        let result = match fault {
            Some(Fault::Refused) => Err("EIO"),
            Some(Fault::LostReply) => self.apply(&request).and(Err("EIO")),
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
        let result = f(self, parent.ino, name_of(path));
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
    fn open(&mut self, path: &str, flags: i32) -> Result<(u64, u64), i32> {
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
        let ino = self.resolve(path)?.ino;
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
