use base64::{Engine as _, engine::general_purpose::STANDARD};
use fuser::{
    Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, KernelConfig,
    LockOwner, OpenAccMode, OpenFlags, Owner, RenameFlags, ReplyAttr, ReplyCreate, ReplyData,
    ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyWrite, Request, TimeOrNow, WriteFlags,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, Write},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant, UNIX_EPOCH},
};

const TTL: Duration = Duration::from_secs(1);
pub const MAX_READ: usize = 1024 * 1024;
pub const MAX_WRITE: usize = 1024 * 1024;
const MAX_CONTROL_LINE_BYTES: usize = 64 * 1024;
const MAX_DATA_LINE_BYTES: usize = 1536 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const ROOT_INO: u64 = 1;
// Largest single FUSE read reply assembled from bridge chunks.
const MAX_READ_REPLY: usize = 16 * 1024 * 1024;
// KernelConfig bounds enforced by fuser's set_max_write (pub(crate) there).
const FUSE_MIN_WRITE: usize = 4096;
const FUSE_MAX_WRITE: usize = 16 * 1024 * 1024;
// Bound on cached per-directory listing cursors in `state.dirs`.
const MAX_DIR_CACHE_ENTRIES: usize = 1024;
// Bound on directory names one listing scan epoch remembers for
// file-vs-directory precedence. Far beyond any realistic directory; past
// it the scan fails closed for new file claims rather than risk a
// wrong-kind authoritative mapping.
const MAX_SCAN_DIR_NAMES: usize = 16_384;

/// Local `write` request validation applied before anything is
/// transmitted: the payload must fit one bridge write and the end offset
/// must stay within the safe-integer range. `Bridge::write` and the FUSE
/// write path share this so a provably unsent chunk is never mistaken for
/// an ambiguous post-send failure.
fn write_request_valid(offset: u64, len: usize) -> bool {
    len <= MAX_WRITE
        && offset
            .checked_add(len as u64)
            .is_some_and(|end| end <= MAX_SAFE_INTEGER)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub mtime_ms: i64,
    #[serde(default)]
    pub version_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub read_only: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListResponse {
    pub entries: Vec<Entry>,
    pub next_cursor: Option<String>,
}
#[derive(Debug, Deserialize)]
struct ReadResponse {
    data: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MountCapabilities {
    pub read_only: bool,
    pub write: bool,
    pub delete: bool,
    pub write_paths: Vec<String>,
    pub max_read_bytes: usize,
    pub max_write_bytes: usize,
    pub ops: Vec<String>,
}
impl MountCapabilities {
    fn read_only() -> Self {
        Self {
            read_only: true,
            write: false,
            delete: false,
            write_paths: Vec::new(),
            max_read_bytes: MAX_READ,
            max_write_bytes: MAX_WRITE,
            ops: vec![
                "stat".into(),
                "list".into(),
                "read".into(),
                "capabilities".into(),
            ],
        }
    }
    pub fn supports(&self, op: &str) -> bool {
        self.ops.iter().any(|supported| supported == op)
    }
    fn can_write_path(&self, path: &str) -> bool {
        self.write
            && !self.read_only
            && (self.write_paths.is_empty()
                || self.write_paths.iter().any(|base| path_within(path, base)))
    }
    fn can_change_directory(&self, path: &str) -> bool {
        self.write
            && !self.read_only
            && (self.write_paths.is_empty()
                || self
                    .write_paths
                    .iter()
                    .any(|base| path_within(path, base) || path_within(base, path)))
    }
}

fn path_within(path: &str, base: &str) -> bool {
    base == "/"
        || path == base
        || path
            .strip_prefix(base)
            .is_some_and(|tail| tail.starts_with('/'))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CapabilitiesResponse {
    capabilities: MountCapabilities,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWriteResponse {
    pub handle_id: String,
    pub recovery_path: Option<String>,
    pub size: u64,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BytesWrittenResponse {
    bytes_written: usize,
}
#[derive(Debug, Deserialize)]
struct SizeResponse {
    size: u64,
}
#[derive(Debug, Deserialize)]
struct StagedReadResponse {
    data: String,
    eof: bool,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommittedVersion {
    pub id: String,
    pub path: String,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatEntry {
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub mtime_ms: i64,
    #[serde(default)]
    pub version_id: Option<String>,
}
#[derive(Debug, Deserialize)]
struct FlushResponse {
    version: CommittedVersion,
}
#[derive(Debug, Deserialize)]
struct MutationResponse {
    #[serde(default)]
    entry: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    id: u64,
    ok: bool,
    #[serde(default)]
    errno: Option<String>,
    #[serde(default)]
    recovery_path: Option<String>,
    #[serde(default)]
    current_version_id: Option<String>,
    #[serde(flatten)]
    body: serde_json::Value,
}
#[derive(Debug, Serialize)]
struct RequestMessage<'a, T> {
    id: u64,
    op: &'a str,
    #[serde(flatten)]
    args: T,
}

#[derive(Debug, thiserror::Error)]
pub enum MountError {
    #[error("bridge I/O failed")]
    Io(#[from] std::io::Error),
    #[error("bridge returned invalid JSON")]
    Json(#[from] serde_json::Error),
    #[error("bridge request failed: {errno}")]
    Remote {
        errno: String,
        recovery_path: Option<String>,
        current_version_id: Option<String>,
    },
    #[error("bridge returned an unexpected response")]
    InvalidResponse,
    #[error("bridge protocol state is unrecoverable")]
    Poisoned,
    #[error("invalid canonical drive path")]
    InvalidPath,
}

pub struct Bridge<R: BufRead, W: Write> {
    reader: R,
    writer: W,
    next_id: u64,
    poisoned: bool,
}
impl<R: BufRead, W: Write> Bridge<R, W> {
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            reader,
            writer,
            next_id: 1,
            poisoned: false,
        }
    }
    fn request<T: Serialize>(&mut self, op: &str, args: T) -> Result<Response, MountError> {
        if self.poisoned {
            return Err(MountError::Poisoned);
        }
        let id = self.next_id;
        if id > MAX_SAFE_INTEGER {
            return Err(MountError::InvalidResponse);
        }
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or(MountError::InvalidResponse)?;
        let mut request = serde_json::to_vec(&RequestMessage { id, op, args })?;
        request.push(b'\n');
        let request_limit = if op == "write" {
            MAX_DATA_LINE_BYTES
        } else {
            MAX_CONTROL_LINE_BYTES
        };
        if request.len() > request_limit {
            return Err(MountError::InvalidResponse);
        }
        if let Err(error) = self.writer.write_all(&request) {
            self.poisoned = true;
            return Err(MountError::Io(error));
        }
        if let Err(error) = self.writer.flush() {
            self.poisoned = true;
            return Err(MountError::Io(error));
        }
        let mut line = Vec::new();
        loop {
            let available = match self.reader.fill_buf() {
                Ok(available) => available,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    self.poisoned = true;
                    return Err(MountError::Io(error));
                }
            };
            if available.is_empty() {
                if line.is_empty() {
                    return Err(MountError::Io(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "bridge closed",
                    )));
                }
                // EOF before the response's newline: a partial frame was
                // consumed, so the stream can never be trusted again.
                self.poisoned = true;
                return Err(MountError::InvalidResponse);
            }
            let count = available
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(available.len(), |index| index + 1);
            let complete = available.get(count.wrapping_sub(1)) == Some(&b'\n');
            let response_limit = if matches!(op, "read" | "readStaged") {
                MAX_DATA_LINE_BYTES
            } else {
                MAX_CONTROL_LINE_BYTES
            };
            if line.len().saturating_add(count) > response_limit {
                if complete {
                    // The oversized frame's newline is already in this slice;
                    // consume through it so the stream is back on a response
                    // boundary for the next reply.
                    self.reader.consume(count);
                } else {
                    // The frame's end is not visible in the buffered slice and
                    // waiting for it could block forever, so the stream can
                    // never be trusted again.
                    self.poisoned = true;
                }
                return Err(MountError::InvalidResponse);
            }
            if !complete && line.len().saturating_add(count) == response_limit {
                // The accumulated bytes reached the limit with no terminator
                // in view, so the frame is already oversized and waiting for
                // more input could block forever.
                self.poisoned = true;
                return Err(MountError::InvalidResponse);
            }
            line.extend_from_slice(&available[..count]);
            self.reader.consume(count);
            if complete {
                break;
            }
        }
        let response: Response = serde_json::from_slice(&line)?;
        if response.id != id {
            // A complete response for a different request means the
            // request/response pairing is permanently misaligned; every
            // later reply would be matched against the wrong request.
            self.poisoned = true;
            return Err(MountError::InvalidResponse);
        }
        if !response.ok {
            return Err(MountError::Remote {
                errno: response.errno.unwrap_or_else(|| "EIO".into()),
                recovery_path: response.recovery_path,
                current_version_id: response.current_version_id,
            });
        }
        Ok(response)
    }
    pub fn list(&mut self, path: &str, cursor: Option<&str>) -> Result<ListResponse, MountError> {
        #[derive(Serialize)]
        struct Args<'a> {
            path: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            cursor: Option<&'a str>,
        }
        let response = self.request("list", Args { path, cursor })?;
        Ok(serde_json::from_value(response.body)?)
    }
    pub fn read(
        &mut self,
        path: &str,
        version_id: &str,
        offset: u64,
        size: usize,
    ) -> Result<Vec<u8>, MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            path: &'a str,
            version_id: &'a str,
            offset: u64,
            size: usize,
        }
        if size > MAX_READ
            || offset
                .checked_add(size as u64)
                .is_none_or(|end| end > MAX_SAFE_INTEGER)
        {
            return Err(MountError::InvalidResponse);
        }
        let response = self.request(
            "read",
            Args {
                path,
                version_id,
                offset,
                size,
            },
        )?;
        let data: ReadResponse = serde_json::from_value(response.body)?;
        let bytes = STANDARD
            .decode(data.data)
            .map_err(|_| MountError::InvalidResponse)?;
        if bytes.len() > size {
            return Err(MountError::InvalidResponse);
        }
        Ok(bytes)
    }

    pub fn capabilities(&mut self) -> Result<MountCapabilities, MountError> {
        let response = self.request("capabilities", serde_json::Value::Null)?;
        let capabilities =
            serde_json::from_value::<CapabilitiesResponse>(response.body)?.capabilities;
        if capabilities.max_read_bytes == 0
            || (capabilities.write && capabilities.max_write_bytes == 0)
        {
            return Err(MountError::InvalidResponse);
        }
        Ok(capabilities)
    }

    pub fn open_write(
        &mut self,
        path: &str,
        base_version_id: Option<&str>,
    ) -> Result<OpenWriteResponse, MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            path: &'a str,
            base_version_id: Option<&'a str>,
        }
        let response = self.request(
            "openWrite",
            Args {
                path,
                base_version_id,
            },
        )?;
        let mut opened: OpenWriteResponse = serde_json::from_value(response.body)?;
        if response.recovery_path.is_some() {
            opened.recovery_path = response.recovery_path;
        }
        if opened.handle_id.is_empty()
            || opened.handle_id.len() > 256
            || opened
                .recovery_path
                .as_ref()
                .is_some_and(|path| path.len() > 4096)
            || opened.size > MAX_SAFE_INTEGER
        {
            return Err(MountError::InvalidResponse);
        }
        Ok(opened)
    }

    pub fn write(
        &mut self,
        handle_id: &str,
        offset: u64,
        data: &[u8],
    ) -> Result<usize, MountError> {
        if !write_request_valid(offset, data.len()) {
            return Err(MountError::InvalidResponse);
        }
        if data.is_empty() {
            return Ok(0);
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            handle_id: &'a str,
            offset: u64,
            data: String,
        }
        let response = self.request(
            "write",
            Args {
                handle_id,
                offset,
                data: STANDARD.encode(data),
            },
        )?;
        let written: BytesWrittenResponse = serde_json::from_value(response.body)?;
        if written.bytes_written > data.len() {
            return Err(MountError::InvalidResponse);
        }
        Ok(written.bytes_written)
    }

    pub fn truncate(&mut self, handle_id: &str, size: u64) -> Result<u64, MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            handle_id: &'a str,
            size: u64,
        }
        let response = self.request("truncate", Args { handle_id, size })?;
        let result: SizeResponse = serde_json::from_value(response.body)?;
        Ok(result.size)
    }

    pub fn read_staged(
        &mut self,
        handle_id: &str,
        offset: u64,
        size: usize,
    ) -> Result<(Vec<u8>, bool), MountError> {
        if size > MAX_READ
            || offset
                .checked_add(size as u64)
                .is_none_or(|end| end > MAX_SAFE_INTEGER)
        {
            return Err(MountError::InvalidResponse);
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            handle_id: &'a str,
            offset: u64,
            size: usize,
        }
        let response = self.request(
            "readStaged",
            Args {
                handle_id,
                offset,
                size,
            },
        )?;
        let staged: StagedReadResponse = serde_json::from_value(response.body)?;
        let bytes = STANDARD
            .decode(staged.data)
            .map_err(|_| MountError::InvalidResponse)?;
        if bytes.len() > size {
            return Err(MountError::InvalidResponse);
        }
        Ok((bytes, staged.eof))
    }

    pub fn flush(&mut self, handle_id: &str) -> Result<CommittedVersion, MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            handle_id: &'a str,
        }
        let response = self.request("flush", Args { handle_id })?;
        Ok(serde_json::from_value::<FlushResponse>(response.body)?.version)
    }

    pub fn release(&mut self, handle_id: &str) -> Result<(), MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            handle_id: &'a str,
        }
        let _ = self.request("release", Args { handle_id })?;
        Ok(())
    }

    /// Durable write acknowledgement: tells the writeback journal that the
    /// mount replied to the kernel for the staged handle's mutations, so
    /// recovery may publish them again. Best-effort — callers ignore the
    /// result; a lost acknowledgement only leaves the record conservative.
    pub fn ack_write(&mut self, handle_id: &str) -> Result<(), MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            handle_id: &'a str,
        }
        let _ = self.request("ackWrite", Args { handle_id })?;
        Ok(())
    }

    /// Stat a canonical path through the bridge. The mount-side stat
    /// consults the staged-write overlay before the committed listing, so
    /// it is the authoritative answer for names an ordered listing scan
    /// may never have reached. `Ok(None)` means the path does not exist.
    pub fn stat(&mut self, path: &str) -> Result<Option<StatEntry>, MountError> {
        #[derive(Serialize)]
        struct Args<'a> {
            path: &'a str,
        }
        #[derive(Debug, Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct StatResponse {
            entry: StatEntry,
        }
        match self.request("stat", Args { path }) {
            Ok(response) => Ok(Some(serde_json::from_value::<StatResponse>(response.body)?.entry)),
            Err(MountError::Remote { ref errno, .. }) if errno == "ENOENT" => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Close a staged write handle without flushing or publishing its staged
    /// mutation. Returns the remote recovery path when one is reported.
    pub fn close_write(&mut self, handle_id: &str) -> Result<Option<String>, MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            handle_id: &'a str,
        }
        let response = self.request("closeWrite", Args { handle_id })?;
        Ok(response.recovery_path)
    }

    pub fn mkdir(&mut self, path: &str) -> Result<(), MountError> {
        #[derive(Serialize)]
        struct Args<'a> {
            path: &'a str,
        }
        let _ =
            serde_json::from_value::<MutationResponse>(self.request("mkdir", Args { path })?.body)?;
        Ok(())
    }

    pub fn rmdir(&mut self, path: &str) -> Result<(), MountError> {
        #[derive(Serialize)]
        struct Args<'a> {
            path: &'a str,
        }
        let _ =
            serde_json::from_value::<MutationResponse>(self.request("rmdir", Args { path })?.body)?;
        Ok(())
    }

    pub fn unlink(&mut self, path: &str, if_version_id: &str) -> Result<(), MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            path: &'a str,
            if_version_id: &'a str,
        }
        let _ = serde_json::from_value::<MutationResponse>(
            self.request(
                "unlink",
                Args {
                    path,
                    if_version_id,
                },
            )?
            .body,
        )?;
        Ok(())
    }

    pub fn rename(
        &mut self,
        path: &str,
        destination_path: &str,
        if_source_version_id: &str,
        if_destination_version_id: Option<&str>,
        operation_id: &str,
    ) -> Result<Option<serde_json::Value>, MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            path: &'a str,
            destination_path: &'a str,
            if_source_version_id: &'a str,
            if_destination_version_id: Option<&'a str>,
            operation_id: &'a str,
        }
        let response = serde_json::from_value::<MutationResponse>(
            self.request(
                "rename",
                Args {
                    path,
                    destination_path,
                    if_source_version_id,
                    if_destination_version_id,
                    operation_id,
                },
            )?
            .body,
        )?;
        Ok(response.entry)
    }
}

#[derive(Clone, Debug)]
struct Node {
    ino: u64,
    path: String,
    name: String,
    kind: FileType,
    size: u64,
    mtime_ms: i64,
    version_id: Option<String>,
    read_only: bool,
    observed_at: Instant,
    mode: u16,
    uid: u32,
    gid: u32,
}
/// Version id prefix the mount bridge mints for staged (not yet committed)
/// files; a staged version is newer than any committed listing version.
const STAGED_VERSION_PREFIX: &str = "staged:";
/// Bound on listing pages one directory scan or handle may fetch. At the
/// bridge's 50–100 entries per page this allows hundreds of thousands of
/// children — far beyond any realistic directory — while keeping the
/// mount-wide list lock's worst-case hold bounded.
const MAX_LIST_PAGES: u32 = 4_096;
/// Number of recent cursor digests retained per scan or handle for cycle
/// detection. Cursors longer than this window can still cycle, but the
/// page cap above bounds the damage; contract cursors can never cycle at
/// all because the server guarantees strict forward progress.
const CURSOR_RING_LEN: usize = 32;
/// Best-effort decode of the mount bridge's child-listing cursor:
/// `base64url({"k": sortKey, "b": bind})`, plus `"t"` for the modified
/// sort. The server guarantees each page's key advances strictly in
/// COLLATE "C" order — byte order for UTF-8, the same order `str`
/// compares in. Cursors that do not match this shape are opaque and get
/// identity checks only.
struct ListingCursorKey {
    key: String,
    time: Option<String>,
    bind: String,
}
fn decode_listing_cursor(cursor: &str) -> Option<ListingCursorKey> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cursor)
        .ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let object = value.as_object()?;
    let timed = object.contains_key("t");
    if object.len() != if timed { 3 } else { 2 } {
        return None;
    }
    let key = object.get("k")?.as_str()?;
    let bind = object.get("b")?.as_str()?;
    let time = if timed {
        Some(object.get("t")?.as_str()?.to_owned())
    } else {
        None
    };
    if !key.starts_with('/')
        || key.len() > 1025
        || key.contains('\0')
        || bind.len() != 16
        || !bind
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    Some(ListingCursorKey {
        key: key.to_owned(),
        time,
        bind: bind.to_owned(),
    })
}
/// Contract cursors must move strictly forward within one listing: same
/// bind and a greater sort key (or an earlier timestamp with a greater key
/// for the modified sort). Undecodable cursors carry no ordering
/// guarantee, so they pass and rely on the identity checks alone.
fn listing_cursor_progresses(request: Option<&str>, next: &str) -> bool {
    let (Some(request), Some(next_cursor)) = (
        request.and_then(decode_listing_cursor),
        decode_listing_cursor(next),
    ) else {
        return true;
    };
    if request.bind != next_cursor.bind {
        return false;
    }
    match (request.time.as_deref(), next_cursor.time.as_deref()) {
        (None, None) => next_cursor.key > request.key,
        (Some(then), Some(now)) => now < then || (now == then && next_cursor.key > request.key),
        _ => false,
    }
}
/// Fixed-size ring of digests for the most recently offered listing
/// cursors. Only hashes are retained — never cursor values — so memory and
/// clone cost stay constant regardless of listing length.
#[derive(Clone)]
struct CursorRing {
    slots: [u64; CURSOR_RING_LEN],
    head: usize,
}
impl CursorRing {
    fn new() -> Self {
        Self {
            slots: [0; CURSOR_RING_LEN],
            head: 0,
        }
    }
    fn contains(&self, cursor: &str) -> bool {
        self.slots.contains(&cursor_digest(cursor))
    }
    fn insert(&mut self, cursor: &str) {
        self.slots[self.head] = cursor_digest(cursor);
        self.head = (self.head + 1) % CURSOR_RING_LEN;
    }
}
fn cursor_digest(cursor: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    // DefaultHasher::new() uses fixed keys, so digests are stable across
    // calls. `| 1` keeps the digest nonzero so empty ring slots never match.
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    cursor.hash(&mut hasher);
    hasher.finish() | 1
}
struct DirCache {
    cursor: Option<String>,
    cursors: CursorRing,
    pages: u32,
    exhausted: bool,
    started_at: Instant,
    fetched_at: Instant,
    /// Names interned as directories during the current scan epoch. The
    /// authoritative directory-first precedence must survive eviction of
    /// the directory's own inode from the bounded node cache, so it is
    /// tracked by name for exactly as long as `started_at` marks the
    /// epoch. `scan_dirs_saturated` records that the name bound was
    /// exceeded: new file claims then fail closed because precedence can
    /// no longer be proven for unrecorded names.
    scan_dirs: HashSet<String>,
    scan_dirs_saturated: bool,
}
impl DirCache {
    /// Remember a directory name observed during this scan epoch. Past the
    /// name bound the epoch fails closed for new file claims rather than
    /// lose the precedence proof for unrecorded names.
    fn record_scan_dir(&mut self, name: &str) {
        if self.scan_dirs.len() >= MAX_SCAN_DIR_NAMES && !self.scan_dirs.contains(name) {
            self.scan_dirs_saturated = true;
        } else {
            self.scan_dirs.insert(name.to_owned());
        }
    }
}
#[derive(Clone)]
struct DirectoryItem {
    name: String,
    ino: u64,
    kind: FileType,
}
#[derive(Clone)]
struct DirectoryHandleState {
    ino: u64,
    path: String,
    page_start: usize,
    page: Vec<DirectoryItem>,
    next_cursor: Option<String>,
    cursors: CursorRing,
    pages: u32,
    exhausted: bool,
    started: bool,
}
#[derive(Clone)]
struct FileHandleState {
    node: Node,
    writable: bool,
    readable: bool,
    staged: Option<StagedFile>,
}
#[derive(Clone)]
struct StagedFile {
    handle_id: String,
    recovery_path: Option<String>,
    current_version_id: Option<String>,
    dirty: bool,
}
struct State {
    nodes: HashMap<u64, Node>,
    paths: HashMap<String, u64>,
    dirs: HashMap<String, DirCache>,
    next_ino: u64,
    handles: HashMap<u64, FileHandleState>,
    directory_handles: HashMap<u64, DirectoryHandleState>,
    lookup_refs: HashMap<u64, u64>,
    next_handle: u64,
}
#[derive(Clone)]
pub struct MountActivity {
    state: Arc<RwLock<State>>,
}
impl MountActivity {
    pub fn is_idle(&self) -> bool {
        let (files, directories) = self.open_handle_counts();
        files == 0 && directories == 0
    }
    pub fn open_handle_counts(&self) -> (usize, usize) {
        let state = self.state.read().unwrap();
        (state.handles.len(), state.directory_handles.len())
    }
}
pub struct DriveFs<R: BufRead + Send, W: Write + Send> {
    bridge: Arc<Mutex<Bridge<R, W>>>,
    state: Arc<RwLock<State>>,
    list_lock: Mutex<()>,
    /// Per-file-handle locks serializing staged writes against their
    /// durable acknowledgement, so an `ackWrite` can never overtake the
    /// write it confirms on the bridge wire. Entries are dropped with
    /// their handle in `remove_handle`.
    ack_locks: Mutex<HashMap<u64, Arc<Mutex<()>>>>,
    capabilities: MountCapabilities,
    read_write: bool,
    uid: u32,
    gid: u32,
}
impl<R: BufRead + Send, W: Write + Send> DriveFs<R, W> {
    pub fn mount_activity(&self) -> MountActivity {
        MountActivity {
            state: self.state.clone(),
        }
    }
    pub fn new(bridge: Bridge<R, W>, uid: u32, gid: u32) -> Self {
        Self::with_capabilities(bridge, uid, gid, MountCapabilities::read_only(), false)
    }

    pub fn with_capabilities(
        bridge: Bridge<R, W>,
        uid: u32,
        gid: u32,
        capabilities: MountCapabilities,
        read_write: bool,
    ) -> Self {
        let root_mode = if read_write && capabilities.write && !capabilities.read_only {
            0o700
        } else {
            0o500
        };
        let root = Node {
            ino: ROOT_INO,
            path: "/".into(),
            name: "/".into(),
            kind: FileType::Directory,
            size: 0,
            mtime_ms: 0,
            version_id: None,
            read_only: false,
            observed_at: Instant::now(),
            mode: root_mode,
            uid,
            gid,
        };
        let mut nodes = HashMap::new();
        nodes.insert(ROOT_INO, root);
        let mut paths = HashMap::new();
        paths.insert("/".into(), ROOT_INO);
        Self {
            bridge: Arc::new(Mutex::new(bridge)),
            state: Arc::new(RwLock::new(State {
                nodes,
                paths,
                dirs: HashMap::new(),
                next_ino: 2,
                handles: HashMap::new(),
                directory_handles: HashMap::new(),
                lookup_refs: HashMap::new(),
                next_handle: 1,
            })),
            list_lock: Mutex::new(()),
            ack_locks: Mutex::new(HashMap::new()),
            capabilities,
            read_write,
            uid,
            gid,
        }
    }
    /// The acknowledgement lock for a file handle, created on first use.
    /// `write_data` holds it across every bridge mutation for the handle;
    /// `acknowledge_stage_write` takes the same lock before sending
    /// `ackWrite`, which orders the acknowledgement after the write it
    /// confirms on the single bridge stream.
    fn ack_lock(&self, fh: u64) -> Arc<Mutex<()>> {
        self.ack_locks
            .lock()
            .unwrap()
            .entry(fh)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
    fn errno(error: MountError) -> i32 {
        match error {
            MountError::Remote { ref errno, .. } => match errno.as_str() {
                "ENOENT" => libc::ENOENT,
                "EACCES" => libc::EACCES,
                "ESTALE" => libc::ESTALE,
                "EROFS" => libc::EROFS,
                "EINVAL" => libc::EINVAL,
                "EEXIST" => libc::EEXIST,
                "ENOTEMPTY" => libc::ENOTEMPTY,
                "ENOSPC" => libc::ENOSPC,
                "EPERM" => libc::EPERM,
                "ENOTDIR" => libc::ENOTDIR,
                "EISDIR" => libc::EISDIR,
                "EBUSY" => libc::EBUSY,
                "EDQUOT" => libc::EDQUOT,
                "EFBIG" => libc::EFBIG,
                _ => libc::EIO,
            },
            MountError::InvalidPath => libc::EINVAL,
            _ => libc::EIO,
        }
    }
    fn valid_path(path: &str) -> bool {
        path == "/"
            || (path.starts_with('/')
                && path.len() <= 1024
                && !path.ends_with('/')
                && !path.contains("//")
                && !path.contains('\\')
                && path
                    .split('/')
                    .skip(1)
                    .all(|part| !part.is_empty() && part != "." && part != ".."))
    }
    fn can_write_path(&self, path: &str) -> bool {
        self.read_write && self.capabilities.can_write_path(path)
    }
    fn can_change_directory(&self, path: &str) -> bool {
        self.read_write && self.capabilities.can_change_directory(path)
    }
    fn entry_mode(&self, path: &str, kind: FileType, read_only: bool) -> u16 {
        match kind {
            FileType::Directory if self.can_change_directory(path) => 0o700,
            FileType::Directory => 0o500,
            FileType::RegularFile if !read_only && self.can_write_path(path) => 0o600,
            FileType::RegularFile => 0o400,
            _ => 0,
        }
    }
    fn ensure_child(&self, path: &str, name: &str) -> Result<Option<Node>, i32> {
        if !Self::valid_path(path) {
            return Err(libc::EINVAL);
        }
        let full_path = if path == "/" {
            format!("/{name}")
        } else {
            format!("{path}/{name}")
        };
        let _listing = self.list_lock.lock().unwrap();
        let mut fresh_scan = false;
        {
            let mut state = self.state.write().unwrap();
            let stale = state
                .dirs
                .get(path)
                .is_none_or(|cache| cache.fetched_at.elapsed() >= TTL);
            if stale {
                let now = Instant::now();
                state.dirs.insert(
                    path.to_owned(),
                    DirCache {
                        cursor: None,
                        cursors: CursorRing::new(),
                        pages: 0,
                        exhausted: false,
                        started_at: now,
                        fetched_at: now,
                        scan_dirs: HashSet::new(),
                        scan_dirs_saturated: false,
                    },
                );
                Self::bound_dir_cache(&mut state, path);
                fresh_scan = true;
            }
        }
        // A file match is provisional until every listing page has been
        // scanned: a legacy duplicate directory entry on a later page must
        // still win, matching the deterministic within-page ordering. The
        // node's own observation must also be fresh: scan progress
        // (fetched_at) says nothing about whether an earlier page's entry
        // still exists.
        let mut file_fallback: Option<Node> = None;
        // Whether every listing page before the next fetch has been scanned
        // for this name. A shared scan's cursor proves coverage only when
        // its sort key sits below the name's slot; anything else restarts
        // the scan from the first page so coverage stays coherent.
        let mut prefix_covered = false;
        // Child sort keys share the "{path}/" prefix, which cancels out of
        // every comparison against the cursor's decoded key tail.
        let key_prefix = if path == "/" {
            "/".to_owned()
        } else {
            format!("{path}/")
        };
        loop {
            let (cached, cursor, cursors, pages, exhausted) = {
                let state = self.state.read().unwrap();
                let cache = state.dirs.get(path).expect("directory cache initialized");
                (
                    state
                        .paths
                        .get(&full_path)
                        .and_then(|ino| state.nodes.get(ino))
                        .filter(|node| {
                            node.observed_at >= cache.started_at
                                && node.observed_at.elapsed() < TTL
                        })
                        .cloned(),
                    cache.cursor.clone(),
                    cache.cursors.clone(),
                    cache.pages,
                    cache.exhausted,
                )
            };
            match cached {
                // A directory always wins over a same-named file, and a fully
                // scanned listing has already proven no directory duplicate.
                Some(node) if node.kind == FileType::Directory || exhausted => {
                    return Ok(Some(node));
                }
                Some(node) => file_fallback = Some(node),
                None => {}
            }
            if exhausted {
                if fresh_scan {
                    return self.resolve_lookup_result(name, &full_path, file_fallback);
                }
                let mut state = self.state.write().unwrap();
                let now = Instant::now();
                state.dirs.insert(
                    path.to_owned(),
                    DirCache {
                        cursor: None,
                        cursors: CursorRing::new(),
                        pages: 0,
                        exhausted: false,
                        started_at: now,
                        fetched_at: now,
                        scan_dirs: HashSet::new(),
                        scan_dirs_saturated: false,
                    },
                );
                Self::bound_dir_cache(&mut state, path);
                fresh_scan = true;
                continue;
            }
            if pages >= MAX_LIST_PAGES {
                return Err(libc::EIO);
            }
            if let Some(request_cursor) = cursor.clone() {
                // The shared scan may have skipped pages another lookup
                // fetched without interning this name. Its cursor's sort
                // key bounds what those pages covered: a key below the
                // name's slot proves the target is not back there, while a
                // key at or past it — or an opaque cursor — means the only
                // safe continuation is a fresh scan from page one.
                let covered = decode_listing_cursor(&request_cursor)
                    .filter(|decoded| decoded.time.is_none())
                    .and_then(|decoded| {
                        decoded
                            .key
                            .strip_prefix(key_prefix.as_str())
                            .map(str::to_owned)
                    })
                    .is_some_and(|tail| tail.as_str() < name);
                if covered {
                    prefix_covered = true;
                } else if !fresh_scan {
                    let mut state = self.state.write().unwrap();
                    let now = Instant::now();
                    state.dirs.insert(
                        path.to_owned(),
                        DirCache {
                            cursor: None,
                            cursors: CursorRing::new(),
                            pages: 0,
                            exhausted: false,
                            started_at: now,
                            fetched_at: now,
                            scan_dirs: HashSet::new(),
                            scan_dirs_saturated: false,
                        },
                    );
                    Self::bound_dir_cache(&mut state, path);
                    fresh_scan = true;
                    continue;
                }
            } else {
                // This fetch starts at the first page, so every page before
                // the next one is covered by this scan.
                prefix_covered = true;
            }
            let page = self
                .bridge
                .lock()
                .unwrap()
                .list(path, cursor.as_deref())
                .map_err(Self::errno)?;
            if let Some(next) = page.next_cursor.as_ref() {
                if cursor.as_deref() == Some(next.as_str())
                    || cursors.contains(next)
                    || !listing_cursor_progresses(cursor.as_deref(), next)
                {
                    return Err(libc::EIO);
                }
            }
            // The path-sorted listing keys files as "{path}/{name}" and
            // directories as "{path}/{name}/". An entry whose key sorts
            // past "{path}/{name}/" proves the same-named directory slot
            // has already passed, so no later page can still hold it; the
            // shared "{path}/" prefix cancels out of the comparison.
            let directory_bound = format!("{name}/");
            let past_target = page.entries.iter().any(|entry| {
                let mut tail = entry.name.clone();
                if entry.kind == "directory" {
                    tail.push('/');
                }
                tail > directory_bound
            });
            // Intern only entries that can satisfy this lookup; retaining every
            // entry from every scanned page would grow state without bound.
            // Directory precedence, however, is a property of the whole
            // page: record every directory name before the entries are
            // filtered so a same-named file on a later page cannot claim a
            // path this scan already saw as a directory.
            let scan_dir_names: Vec<String> = page
                .entries
                .iter()
                .filter(|entry| entry.kind == "directory")
                .map(|entry| entry.name.clone())
                .collect();
            let matching: Vec<Entry> = page
                .entries
                .into_iter()
                .filter(|entry| entry.name == name)
                .collect();
            let (nodes, _) =
                self.intern_entries(path, matching, cursor.as_deref(), true);
            let found = nodes.into_iter().find(|node| node.name == name);
            {
                let mut state = self.state.write().unwrap();
                let cache = state
                    .dirs
                    .get_mut(path)
                    .expect("directory cache initialized");
                for dir_name in &scan_dir_names {
                    cache.record_scan_dir(dir_name);
                }
                if let Some(next) = page.next_cursor.as_ref() {
                    cache.cursors.insert(next);
                }
                cache.cursor = page.next_cursor.clone();
                cache.pages = cache.pages.saturating_add(1);
                cache.exhausted = page.next_cursor.is_none();
                cache.fetched_at = Instant::now();
            }
            match found {
                Some(node) if node.kind == FileType::Directory => return Ok(Some(node)),
                Some(node) => file_fallback = Some(node),
                None => {}
            }
            // Once the scan has covered every earlier page and this page
            // reaches past the directory slot, the file match is proven:
            // no later page can still hold a same-named directory.
            if prefix_covered && past_target {
                return self.resolve_lookup_result(name, &full_path, file_fallback);
            }
        }
    }
    /// Settle a lookup whose listing scan found no authoritative child.
    /// Staged-only files are appended to listings only on the final page,
    /// so a scan that stopped early — on the sort bound or a proven-safe
    /// resume — never saw them. On a writable mount the bridge `stat`
    /// consults the staged overlay (where a same-named directory still
    /// wins) before answering ENOENT.
    fn resolve_lookup_result(
        &self,
        name: &str,
        full_path: &str,
        found: Option<Node>,
    ) -> Result<Option<Node>, i32> {
        if found.is_some() || !self.read_write || !self.capabilities.supports("stat") {
            return Ok(found);
        }
        let entry = match self
            .bridge
            .lock()
            .unwrap()
            .stat(full_path)
            .map_err(Self::errno)?
        {
            Some(entry) => entry,
            None => return Ok(None),
        };
        let kind = match entry.kind.as_str() {
            "directory" => FileType::Directory,
            "file" if entry.version_id.is_some() => FileType::RegularFile,
            _ => return Ok(None),
        };
        let read_only = kind == FileType::Directory || !self.can_write_path(full_path);
        let node = Node {
            ino: 0,
            path: full_path.to_owned(),
            name: name.to_owned(),
            kind,
            size: entry.size,
            mtime_ms: entry.mtime_ms,
            version_id: entry.version_id,
            read_only,
            observed_at: Instant::now(),
            mode: self.entry_mode(full_path, kind, read_only),
            uid: self.uid,
            gid: self.gid,
        };
        Ok(Some(self.insert_node(node)))
    }
    /// Bound the per-directory scan cache, evicting the oldest scans but never
    /// the directory currently being scanned or interned.
    fn bound_dir_cache(state: &mut State, protect: &str) {
        if state.dirs.len() <= MAX_DIR_CACHE_ENTRIES {
            return;
        }
        let mut by_age: Vec<(String, Instant)> = state
            .dirs
            .iter()
            .filter(|(key, _)| key.as_str() != protect)
            .map(|(key, cache)| (key.clone(), cache.fetched_at))
            .collect();
        by_age.sort_by_key(|(_, fetched_at)| *fetched_at);
        let excess = state.dirs.len() - MAX_DIR_CACHE_ENTRIES;
        for (key, _) in by_age.into_iter().take(excess) {
            state.dirs.remove(&key);
        }
    }
    /// Whether a fetch requesting `request_cursor` continues the shared
    /// scan for `path`: the scan must be unfinished, fresh, and positioned
    /// at that cursor. An absent cache behaves like the phantom scan
    /// intern_entries creates — compatible only with a cursorless
    /// first-page fetch.
    fn scan_compatible(cache: Option<&DirCache>, request_cursor: Option<&str>) -> bool {
        match cache {
            None => request_cursor.is_none(),
            Some(cache) => {
                !cache.exhausted
                    && cache.fetched_at.elapsed() < TTL
                    && cache.cursor.as_deref() == request_cursor
            }
        }
    }
    /// Whether a `staged:<handleId>` version still names a live staged
    /// write handle in `state.handles`. Once the handle is released,
    /// retired, or torn down the overlay is inaccessible, so committed
    /// listing metadata must be allowed to replace it.
    fn staged_version_live(
        handles: &HashMap<u64, FileHandleState>,
        version: &Option<String>,
    ) -> bool {
        version
            .as_deref()
            .and_then(|id| id.strip_prefix(STAGED_VERSION_PREFIX))
            .is_some_and(|handle_id| {
                handles.values().any(|handle| {
                    handle
                        .staged
                        .as_ref()
                        .is_some_and(|staged| staged.handle_id == handle_id)
                })
            })
    }
    /// Allocate a detached inode for a divergent listing entry: visible in
    /// the requesting handle's page but never registered in `paths`, so it
    /// cannot become authoritative for lookups or satisfy ensure_child.
    fn shadow_node(
        &self,
        state: &mut State,
        child_path: &str,
        entry: &Entry,
        kind: FileType,
        now: Instant,
    ) -> Node {
        let ino = state.next_ino;
        state.next_ino = state.next_ino.saturating_add(1);
        let node = Node {
            ino,
            path: child_path.to_owned(),
            name: entry.name.clone(),
            kind,
            size: if kind == FileType::RegularFile {
                entry.size
            } else {
                0
            },
            mtime_ms: entry.mtime_ms,
            version_id: if kind == FileType::RegularFile {
                entry.version_id.clone()
            } else {
                None
            },
            read_only: entry.read_only,
            observed_at: now,
            mode: self.entry_mode(child_path, kind, entry.read_only),
            uid: self.uid,
            gid: self.gid,
        };
        state.nodes.insert(ino, node.clone());
        node
    }
    /// Intern one listing page's entries. Returns the child nodes and
    /// whether the page may advance the shared scan: only a fetch whose
    /// request cursor is the scan's next page on a fresh, unfinished
    /// listing is compatible, unless `authoritative` forces it (a lookup
    /// scan owns its continuation). A divergent page still produces
    /// per-handle items, but must not mutate authoritative mappings —
    /// existing same-kind nodes are returned untouched and opposite-kind
    /// conflicts become detached shadow inodes that never claim the path.
    fn intern_entries(
        &self,
        path: &str,
        mut entries: Vec<Entry>,
        request_cursor: Option<&str>,
        authoritative: bool,
    ) -> (Vec<Node>, bool) {
        entries.sort_by(|a, b| {
            a.name
                .cmp(&b.name)
                .then_with(|| match (a.kind.as_str(), b.kind.as_str()) {
                    ("directory", "file") => std::cmp::Ordering::Less,
                    ("file", "directory") => std::cmp::Ordering::Greater,
                    _ => std::cmp::Ordering::Equal,
                })
        });
        let mut state = self.state.write().unwrap();
        let cache_now = Instant::now();
        state
            .dirs
            .entry(path.to_owned())
            .or_insert_with(|| DirCache {
                cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started_at: cache_now,
                fetched_at: cache_now,
                scan_dirs: HashSet::new(),
                scan_dirs_saturated: false,
            });
        let compatible = authoritative
            || Self::scan_compatible(state.dirs.get(path), request_cursor);
        // A cursorless compatible fetch begins a new listing scan, so the
        // scan start moves to now: nodes interned by earlier scans are
        // stale observations for same-name kind conflicts, while entries
        // interned below belong to this scan. Divergent fetches never
        // reach this branch and leave the shared epoch untouched.
        if compatible && request_cursor.is_none() {
            if let Some(cache) = state.dirs.get_mut(path) {
                cache.started_at = Instant::now();
                // A new scan epoch re-earns directory precedence from
                // scratch: names the previous epoch remembered no longer
                // apply, and this scan records its own as pages arrive.
                cache.scan_dirs.clear();
                cache.scan_dirs_saturated = false;
            }
        }
        let scan_started_at = state
            .dirs
            .get(path)
            .map(|cache| cache.started_at)
            .unwrap_or_else(Instant::now);
        let mut children = Vec::new();
        let mut child_ids = HashSet::new();
        let mut last_name: Option<String> = None;
        let mut replaced = Vec::new();
        for entry in entries {
            if entry.name.is_empty()
                || entry.name == "."
                || entry.name == ".."
                || entry.name.contains('/')
                || entry.name.contains('\\')
            {
                continue;
            }
            let child_path = if path == "/" {
                format!("/{name}", name = entry.name)
            } else {
                format!("{path}/{name}", name = entry.name)
            };
            let kind = match entry.kind.as_str() {
                "file" if entry.version_id.is_some() => FileType::RegularFile,
                "directory" => FileType::Directory,
                _ => continue,
            };
            // Entries are sorted by name then kind, so duplicates of one legacy
            // flat-path name are adjacent; the first valid entry wins.
            if last_name.as_deref() == Some(entry.name.as_str()) {
                continue;
            }
            last_name = Some(entry.name.clone());
            // A compatible scan remembers every directory name it sees:
            // the bounded node cache can evict the directory's inode
            // before a same-named file arrives on a later page, and
            // file-vs-directory precedence must not depend on that
            // eviction.
            if compatible && kind == FileType::Directory {
                if let Some(cache) = state.dirs.get_mut(path) {
                    cache.record_scan_dir(&entry.name);
                }
            }
            let now = Instant::now();
            let ino = if let Some(existing_ino) = state.paths.get(&child_path).copied() {
                let existing_node = state.nodes.get(&existing_ino);
                let existing_kind = existing_node.map(|node| node.kind);
                let existing_observed_at = existing_node.map(|node| node.observed_at);
                match existing_kind {
                    None => continue,
                    Some(old_kind) if old_kind == kind => {
                        if !compatible {
                            // A divergent snapshot must not refresh the
                            // authoritative node; hand the handle the
                            // existing inode unchanged.
                            state.nodes.get(&existing_ino).expect("node checked").clone()
                        } else {
                            // A staged versionId is the mount's local write
                            // overlay and is newer than any committed
                            // version a listing page can report — but only
                            // while its write handle is still open. Once the
                            // handle retires, committed metadata wins again.
                            // Liveness is resolved before the mutable node
                            // borrow so `state.handles` stays readable.
                            let preserve_staged = kind == FileType::RegularFile
                                && state.nodes.get(&existing_ino).is_some_and(|node| {
                                    Self::staged_version_live(&state.handles, &node.version_id)
                                })
                                && !Self::staged_version_live(
                                    &state.handles,
                                    &entry.version_id,
                                );
                            let existing =
                                state.nodes.get_mut(&existing_ino).expect("node checked");
                            if !preserve_staged {
                                existing.size = if kind == FileType::RegularFile {
                                    entry.size
                                } else {
                                    0
                                };
                                existing.mtime_ms = entry.mtime_ms;
                                existing.version_id = if kind == FileType::RegularFile {
                                    entry.version_id
                                } else {
                                    None
                                };
                                existing.read_only = entry.read_only;
                                existing.mode =
                                    self.entry_mode(&child_path, kind, existing.read_only);
                            }
                            existing.observed_at = now;
                            existing.clone()
                        }
                    }
                    Some(_) if !compatible => {
                        // A divergent page must not replace the
                        // authoritative kind mapping; give the handle a
                        // detached shadow inode that never claims the path.
                        self.shadow_node(&mut state, &child_path, &entry, kind, now)
                    }
                    // A directory interned earlier in this same listing
                    // scan keeps precedence over a same-named file
                    // arriving on a later page, matching the within-page
                    // directory-first ordering; the file row is dropped
                    // just as the within-page duplicate is. A directory
                    // observed by an earlier scan is stale, so a new scan
                    // may still replace it through the kind-replacement
                    // arm below.
                    Some(FileType::Directory)
                        if existing_observed_at
                            .is_some_and(|observed| observed >= scan_started_at) =>
                    {
                        continue;
                    }
                    Some(_) => {
                        // A file/directory kind replacement must not mutate the
                        // inode old references or handles can still observe;
                        // allocate a fresh inode and leave the old node for
                        // delayed forgets to retire.
                        replaced.push(existing_ino);
                        let ino = state.next_ino;
                        state.next_ino = state.next_ino.saturating_add(1);
                        let node = Node {
                            ino,
                            path: child_path.clone(),
                            name: entry.name.clone(),
                            kind,
                            size: if kind == FileType::RegularFile {
                                entry.size
                            } else {
                                0
                            },
                            mtime_ms: entry.mtime_ms,
                            version_id: if kind == FileType::RegularFile {
                                entry.version_id.clone()
                            } else {
                                None
                            },
                            read_only: entry.read_only,
                            observed_at: now,
                            mode: self.entry_mode(&child_path, kind, entry.read_only),
                            uid: self.uid,
                            gid: self.gid,
                        };
                        state.paths.insert(child_path.clone(), ino);
                        state.nodes.insert(ino, node.clone());
                        node
                    }
                }
            } else if compatible {
                // A directory interned earlier in this scan epoch keeps
                // precedence over a same-named file even after its inode
                // was evicted from the bounded node cache; the epoch's
                // name set is the remaining proof. Past the name bound
                // the scan cannot prove precedence, so new file claims
                // fail closed.
                if kind == FileType::RegularFile
                    && state.dirs.get(path).is_some_and(|cache| {
                        cache.scan_dirs_saturated
                            || cache.scan_dirs.contains(entry.name.as_str())
                    })
                {
                    continue;
                }
                let ino = state.next_ino;
                state.next_ino = state.next_ino.saturating_add(1);
                let node = Node {
                    ino,
                    path: child_path.clone(),
                    name: entry.name,
                    kind,
                    size: if kind == FileType::RegularFile {
                        entry.size
                    } else {
                        0
                    },
                    mtime_ms: entry.mtime_ms,
                    version_id: if kind == FileType::RegularFile {
                        entry.version_id
                    } else {
                        None
                    },
                    read_only: entry.read_only,
                    observed_at: now,
                    mode: self.entry_mode(&child_path, kind, entry.read_only),
                    uid: self.uid,
                    gid: self.gid,
                };
                state.paths.insert(child_path, ino);
                state.nodes.insert(ino, node.clone());
                node
            } else {
                // A divergent page may list names the authoritative scan
                // never saw; give the handle a detached shadow inode but
                // never register the path, or a stale observation could be
                // accepted as authoritative by a later lookup.
                self.shadow_node(&mut state, &child_path, &entry, kind, now)
            };
            if child_ids.insert(ino.ino) {
                children.push(ino);
            }
        }
        // Bound the per-directory listing cache, evicting the oldest scans but
        // never the directory currently being interned.
        Self::bound_dir_cache(&mut state, path);
        drop(state);
        self.prune_nodes(replaced);
        (children, compatible)
    }
    fn load_directory_page(
        &self,
        fh: FileHandle,
        child_offset: usize,
    ) -> Result<DirectoryHandleState, i32> {
        let _listing = self.list_lock.lock().unwrap();
        loop {
            let current = self
                .state
                .read()
                .unwrap()
                .directory_handles
                .get(&fh.0)
                .cloned()
                .ok_or(libc::EBADF)?;
            let page_end = current.page_start.saturating_add(current.page.len());
            if current.started && child_offset >= current.page_start && child_offset < page_end {
                return Ok(current);
            }
            if current.exhausted && (current.started && child_offset >= page_end) {
                return Ok(current);
            }
            if !current.started || child_offset < current.page_start {
                let mut state = self.state.write().unwrap();
                let handle = state.directory_handles.get_mut(&fh.0).ok_or(libc::EBADF)?;
                let evicted: Vec<u64> = handle.page.iter().map(|item| item.ino).collect();
                handle.page_start = 0;
                handle.page.clear();
                handle.next_cursor = None;
                handle.cursors = CursorRing::new();
                handle.pages = 0;
                handle.exhausted = false;
                handle.started = false;
                drop(state);
                self.prune_nodes(evicted);
            }
            let current = self
                .state
                .read()
                .unwrap()
                .directory_handles
                .get(&fh.0)
                .cloned()
                .ok_or(libc::EBADF)?;
            let cursor = current.next_cursor.clone();
            if current.pages >= MAX_LIST_PAGES {
                return Err(libc::EIO);
            }
            let page = self
                .bridge
                .lock()
                .unwrap()
                .list(&current.path, cursor.as_deref())
                .map_err(Self::errno)?;
            if let Some(next) = page.next_cursor.as_ref() {
                if cursor.as_deref() == Some(next.as_str())
                    || current.cursors.contains(next)
                    || !listing_cursor_progresses(cursor.as_deref(), next)
                {
                    return Err(libc::EIO);
                }
            }
            // If this fetch continues the shared scan, every shared
            // constraint — page bound and recent-cursor history — must be
            // validated BEFORE intern_entries mutates the namespace. A
            // rejected page leaves authoritative state untouched.
            {
                let state = self.state.read().unwrap();
                let rejected = state.dirs.get(&current.path).is_some_and(|cache| {
                    Self::scan_compatible(Some(cache), cursor.as_deref())
                        && (cache.pages >= MAX_LIST_PAGES
                            || page
                                .next_cursor
                                .as_ref()
                                .is_some_and(|next| cache.cursors.contains(next)))
                });
                if rejected {
                    return Err(libc::EIO);
                }
            }
            let (nodes, compatible) =
                self.intern_entries(&current.path, page.entries, cursor.as_deref(), false);
            let items: Vec<DirectoryItem> = nodes
                .into_iter()
                .map(|node| DirectoryItem {
                    name: node.name,
                    ino: node.ino,
                    kind: node.kind,
                })
                .collect();
            let mut state = self.state.write().unwrap();
            // Advance the shared scan cache only when intern_entries
            // confirmed this fetch continues it: the same request cursor on
            // a fresh, unfinished scan. Compatible readdir pages then extend
            // one coherent scan — cursor chain, start time, and exhaustion
            // always belong to a single sequence — while restarted or
            // diverged handles leave it untouched. intern_entries already
            // interned this page under its own compatibility rules, so its
            // names resolve from the node cache whether or not the scan
            // moves. The shared constraints were validated before interning;
            // this repeat only guards state that could not have changed
            // under the listing lock.
            let next_cursor = page.next_cursor.clone();
            if compatible {
                if let Some(cache) = state.dirs.get_mut(&current.path) {
                    if cache.pages >= MAX_LIST_PAGES
                        || next_cursor
                            .as_ref()
                            .is_some_and(|next| cache.cursors.contains(next))
                    {
                        drop(state);
                        return Err(libc::EIO);
                    }
                    if let Some(next) = next_cursor.as_ref() {
                        cache.cursors.insert(next);
                    }
                    cache.cursor = next_cursor.clone();
                    cache.pages = cache.pages.saturating_add(1);
                    cache.exhausted = next_cursor.is_none();
                    cache.fetched_at = Instant::now();
                }
            }
            let handle = state.directory_handles.get_mut(&fh.0).ok_or(libc::EBADF)?;
            let evicted: Vec<u64> = handle.page.iter().map(|item| item.ino).collect();
            if let Some(next) = page.next_cursor.as_ref() {
                handle.cursors.insert(next);
            }
            handle.pages = handle.pages.saturating_add(1);
            handle.page_start = if handle.started {
                handle.page_start.saturating_add(handle.page.len())
            } else {
                0
            };
            handle.page = items;
            handle.next_cursor = page.next_cursor.clone();
            handle.exhausted = page.next_cursor.is_none();
            handle.started = true;
            let end = handle.page_start.saturating_add(handle.page.len());
            let result = handle.clone();
            drop(state);
            self.prune_nodes(evicted);
            if child_offset >= result.page_start && child_offset < end {
                return Ok(result);
            }
            if result.exhausted {
                return Ok(result);
            }
            if result.page.is_empty() {
                continue;
            }
        }
    }
    fn node(&self, ino: u64) -> Option<Node> {
        self.state.read().unwrap().nodes.get(&ino).cloned()
    }
    fn note_lookup(&self, ino: u64) {
        let mut state = self.state.write().unwrap();
        let refs = state.lookup_refs.entry(ino).or_default();
        *refs = refs.saturating_add(1);
    }
    fn prune_nodes(&self, candidates: impl IntoIterator<Item = u64>) {
        let mut state = self.state.write().unwrap();
        for ino in candidates {
            if ino == ROOT_INO || state.lookup_refs.get(&ino).copied().unwrap_or(0) > 0 {
                continue;
            }
            if state.handles.values().any(|handle| handle.node.ino == ino)
                || state.directory_handles.values().any(|handle| {
                    handle.ino == ino || handle.page.iter().any(|item| item.ino == ino)
                })
            {
                continue;
            }
            if let Some(node) = state.nodes.remove(&ino) {
                // A kind replacement may have re-pointed the path at a fresh
                // inode; only retire the mapping while it still names this one
                // so a delayed forget cannot remove the replacement.
                if state.paths.get(&node.path) == Some(&ino) {
                    state.paths.remove(&node.path);
                }
                state.lookup_refs.remove(&ino);
            }
        }
    }
    fn open_write_handle(
        &self,
        mut node: Node,
        readable: bool,
        writable: bool,
        initially_dirty: bool,
        reserved_fh: Option<u64>,
    ) -> Result<u64, i32> {
        if node.read_only {
            return Err(libc::EROFS);
        }
        if !self.can_write_path(&node.path)
            || !self.capabilities.supports("openWrite")
            || !self.capabilities.supports("write")
        {
            return Err(libc::EACCES);
        }
        if node.kind != FileType::RegularFile {
            return Err(libc::EISDIR);
        }
        let opened = self
            .bridge
            .lock()
            .unwrap()
            .open_write(&node.path, node.version_id.as_deref())
            .map_err(Self::errno)?;
        node.size = opened.size;
        node.observed_at = Instant::now();
        node.mode = self.entry_mode(&node.path, node.kind, node.read_only);
        let mut state = self.state.write().unwrap();
        let fh = match reserved_fh {
            Some(fh) => fh,
            None => {
                let fh = state.next_handle;
                state.next_handle = state.next_handle.saturating_add(1);
                fh
            }
        };
        state.handles.insert(
            fh,
            FileHandleState {
                node,
                writable,
                readable,
                staged: Some(StagedFile {
                    handle_id: opened.handle_id,
                    recovery_path: opened.recovery_path,
                    current_version_id: None,
                    dirty: initially_dirty,
                }),
            },
        );
        Ok(fh)
    }
    fn update_recovery_path(&self, fh: u64, error: &MountError) {
        if let MountError::Remote {
            recovery_path,
            current_version_id,
            ..
        } = error
        {
            if let Some(stage) = self
                .state
                .write()
                .unwrap()
                .handles
                .get_mut(&fh)
                .and_then(|handle| handle.staged.as_mut())
            {
                if let Some(path) = recovery_path {
                    stage.recovery_path = Some(path.clone());
                }
                stage.current_version_id = current_version_id.clone();
            }
        }
    }
    fn read_chunk_size(&self) -> usize {
        self.capabilities.max_read_bytes.min(MAX_READ).max(1)
    }
    fn write_chunk_size(&self) -> usize {
        self.capabilities.max_write_bytes.min(MAX_WRITE).max(1)
    }
    fn read_data(&self, fh: u64, offset: u64, size: u32) -> Result<Vec<u8>, i32> {
        let handle = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .cloned()
            .ok_or(libc::EBADF)?;
        if !handle.readable {
            return Err(libc::EACCES);
        }
        let chunk = self.read_chunk_size();
        let target = (size as usize).min(MAX_READ_REPLY);
        let mut data = Vec::new();
        if let Some(stage) = handle.staged.as_ref() {
            if !self.capabilities.supports("readStaged") {
                return Err(libc::EROFS);
            }
            let mut bridge = self.bridge.lock().unwrap();
            while data.len() < target {
                let want = chunk.min(target - data.len());
                match bridge.read_staged(&stage.handle_id, offset + data.len() as u64, want) {
                    Ok((bytes, eof)) => {
                        let short = bytes.len() < want;
                        data.extend_from_slice(&bytes);
                        if eof || short {
                            break;
                        }
                    }
                    Err(error) => {
                        if data.is_empty() {
                            return Err(Self::errno(error));
                        }
                        break;
                    }
                }
            }
            return Ok(data);
        }
        let Some(version) = handle.node.version_id.as_deref() else {
            return Err(libc::ESTALE);
        };
        if !self.capabilities.supports("read") {
            return Err(libc::EROFS);
        }
        let path = handle.node.path.clone();
        let mut bridge = self.bridge.lock().unwrap();
        while data.len() < target {
            let want = chunk.min(target - data.len());
            match bridge.read(&path, version, offset + data.len() as u64, want) {
                Ok(bytes) => {
                    let short = bytes.len() < want;
                    data.extend_from_slice(&bytes);
                    if short {
                        break;
                    }
                }
                Err(error) => {
                    if data.is_empty() {
                        return Err(Self::errno(error));
                    }
                    break;
                }
            }
        }
        Ok(data)
    }
    fn write_data(&self, fh: u64, offset: u64, data: &[u8]) -> Result<usize, i32> {
        let handle = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .cloned()
            .ok_or(libc::EBADF)?;
        if !handle.writable {
            return Err(libc::EBADF);
        }
        let Some(stage) = handle.staged else {
            return Err(libc::EROFS);
        };
        if handle.node.read_only
            || !self.capabilities.supports("write")
            || !self.can_write_path(&handle.node.path)
        {
            return Err(libc::EACCES);
        }
        let chunk = self.write_chunk_size();
        let handle_id = stage.handle_id.clone();
        // The caller must hold this handle's ack lock across the mutation,
        // the kernel reply, and the acknowledgement: an ackWrite may never
        // overtake the reply for the write it confirms, and the next
        // mutation may not begin until that acknowledgement has been sent.
        let mut written = 0usize;
        let mut position = offset;
        let mut rest = data;
        let mut bridge_error = None;
        {
            let mut bridge = self.bridge.lock().unwrap();
            while !rest.is_empty() {
                let want = rest.len().min(chunk);
                // A chunk the bridge would reject before transmitting was
                // never sent, so it cannot have ambiguous staged bytes:
                // fail the write without retiring the handle.
                if !write_request_valid(position, want) {
                    if written == 0 {
                        return Err(libc::EIO);
                    }
                    break;
                }
                match bridge.write(&handle_id, position, &rest[..want]) {
                    Ok(accepted) => {
                        if accepted == 0 {
                            if written == 0 {
                                bridge_error = Some(MountError::InvalidResponse);
                            }
                            break;
                        }
                        written += accepted;
                        position += accepted as u64;
                        rest = &rest[accepted..];
                        if accepted < want {
                            break;
                        }
                    }
                    Err(error) => {
                        bridge_error = Some(error);
                        break;
                    }
                }
            }
        }
        if let Some(error) = bridge_error {
            self.update_recovery_path(fh, &error);
            // The failed chunk's outcome is unknown and the staged file may
            // hold bytes FUSE never acknowledged, including a preexisting
            // suffix beyond the write. Whether or not earlier chunks were
            // accepted, retire the handle without flushing so the stage is
            // marked for manual recovery and no later flush, release, or
            // remount can publish uncertain bytes; every local byte,
            // including the suffix, stays available at the recovery path.
            self.close_handle_without_flush(fh);
            if written == 0 {
                return Err(Self::errno(error));
            }
        }
        if written > 0 {
            let mut state = self.state.write().unwrap();
            if let Some(current) = state.handles.get_mut(&fh) {
                current.node.size = current.node.size.max(position);
                current.node.observed_at = Instant::now();
                if let Some(stage) = current.staged.as_mut() {
                    stage.dirty = true;
                }
                let updated = current.node.clone();
                state.nodes.insert(updated.ino, updated);
            }
        }
        Ok(written)
    }
    /// Tell the writeback journal that the kernel has seen the accepted
    /// reply for this handle's staged mutations. Callers performing a
    /// staged mutation must hold the handle's ack lock across the mutation,
    /// the kernel reply, and this call, so the acknowledgement can never
    /// overtake — or be overtaken by — another mutation's reply. This
    /// variant acquires the lock itself for callers without a spanning
    /// critical section (tests, exclusive fresh handles).
    #[cfg(test)]
    fn acknowledge_stage_write(&self, fh: u64) {
        let serial = self.ack_lock(fh);
        let _guard = serial.lock().unwrap();
        self.acknowledge_stage_write_locked(fh);
    }
    /// The acknowledgement itself; the caller must hold `ack_lock(fh)`.
    /// Best-effort: a lost acknowledgement leaves the durable record
    /// conservative, never publishable early.
    fn acknowledge_stage_write_locked(&self, fh: u64) {
        if !self.capabilities.supports("ackWrite") {
            return;
        }
        let stage = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .and_then(|handle| handle.staged.clone());
        let Some(stage) = stage else {
            return;
        };
        let _ = self.bridge.lock().unwrap().ack_write(&stage.handle_id);
    }
    fn flush_stage(&self, fh: u64) -> Result<(), i32> {
        let _listing = self.list_lock.lock().unwrap();
        let handle = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .cloned()
            .ok_or(libc::EBADF)?;
        let Some(stage) = handle.staged else {
            return Ok(());
        };
        if !stage.dirty {
            return Ok(());
        }
        if !self.capabilities.supports("flush") {
            return Err(libc::EROFS);
        }
        let result = self.bridge.lock().unwrap().flush(&stage.handle_id);
        match result {
            Ok(version)
                if version.id.is_empty()
                    || version.id.len() > 256
                    || !Self::valid_path(&version.path)
                    || version.path != handle.node.path =>
            {
                Err(libc::EIO)
            }
            Ok(version) => {
                let mut state = self.state.write().unwrap();
                let updated = {
                    let Some(current) = state.handles.get_mut(&fh) else {
                        return Err(libc::EBADF);
                    };
                    let old_path = current.node.path.clone();
                    let version_id = version.id.clone();
                    current.node.path = version.path;
                    current.node.name = current.node.path.rsplit('/').next().unwrap_or("").into();
                    current.node.version_id = Some(version_id.clone());
                    current.node.observed_at = Instant::now();
                    if let Some(current_stage) = current.staged.as_mut() {
                        current_stage.dirty = false;
                        current_stage.recovery_path = None;
                        current_stage.current_version_id = Some(version_id);
                    }
                    (old_path, current.node.clone())
                };
                if state.paths.get(&updated.0) == Some(&updated.1.ino) {
                    state.paths.remove(&updated.0);
                }
                state.paths.insert(updated.1.path.clone(), updated.1.ino);
                state.nodes.insert(updated.1.ino, updated.1);
                Ok(())
            }
            Err(error) => {
                self.update_recovery_path(fh, &error);
                Err(Self::errno(error))
            }
        }
    }
    fn remove_handle(&self, fh: u64) -> Option<u64> {
        self.ack_locks.lock().unwrap().remove(&fh);
        let released = self
            .state
            .write()
            .unwrap()
            .handles
            .remove(&fh)
            .map(|handle| handle.node.ino);
        if let Some(ino) = released {
            self.prune_nodes([ino]);
        }
        released
    }
    /// Close a staged write handle without flushing it, then retire the local
    /// handle even when the remote close fails. Used only for failed staged
    /// mutations; ordinary closes go through `finish_release`/`release`,
    /// which publish staged data first.
    fn close_handle_without_flush(&self, fh: u64) -> Option<String> {
        let staged = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .and_then(|handle| handle.staged.as_ref())
            .map(|stage| (stage.handle_id.clone(), stage.recovery_path.clone()));
        // A recovery path reported by an earlier failed staged mutation must
        // survive cleanup even when the close itself reports none.
        let mut recovery_path = staged.as_ref().and_then(|stage| stage.1.clone());
        if let Some((handle_id, _)) = staged {
            if self.capabilities.supports("closeWrite") {
                match self.bridge.lock().unwrap().close_write(&handle_id) {
                    Ok(path) => {
                        if path.is_some() {
                            recovery_path = path;
                        }
                    }
                    Err(error) => {
                        self.update_recovery_path(fh, &error);
                        if let MountError::Remote {
                            recovery_path: remote,
                            ..
                        } = &error
                        {
                            if remote.is_some() {
                                recovery_path = remote.clone();
                            }
                        }
                        eprintln!(
                            "agent-drive-mount: could not close staged write {handle_id} without flushing: {error}"
                        );
                    }
                }
            } else {
                eprintln!(
                    "agent-drive-mount: staged write {handle_id} cannot be closed without flushing; leaving it for mount recovery"
                );
            }
        }
        self.remove_handle(fh);
        if let Some(path) = recovery_path.as_ref() {
            eprintln!("agent-drive-mount: staged write retained for recovery at {path}");
        }
        recovery_path
    }
    fn finish_release(&self, fh: u64) -> Result<(), i32> {
        let handle = self.state.read().unwrap().handles.get(&fh).cloned();
        let mut release_error = None;
        if let Some(stage) = handle.as_ref().and_then(|handle| handle.staged.as_ref()) {
            if stage.dirty {
                if let Err(error) = self.flush_stage(fh) {
                    release_error = Some(error);
                }
            }
            if let Err(error) = self.bridge.lock().unwrap().release(&stage.handle_id) {
                self.update_recovery_path(fh, &error);
                release_error.get_or_insert_with(|| Self::errno(error));
            }
        }
        self.remove_handle(fh);
        match release_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
    fn truncate_stage(&self, fh: u64, size: u64) -> Result<Node, i32> {
        if size > MAX_SAFE_INTEGER {
            return Err(libc::EINVAL);
        }
        let handle = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .cloned()
            .ok_or(libc::EBADF)?;
        if !handle.writable {
            return Err(libc::EACCES);
        }
        if handle.node.read_only || !self.can_write_path(&handle.node.path) {
            return Err(libc::EACCES);
        }
        let Some(stage) = handle.staged else {
            return Err(libc::EROFS);
        };
        if !self.capabilities.supports("truncate") {
            return Err(libc::EROFS);
        }
        // The caller must hold this handle's ack lock across the mutation,
        // the kernel reply, and the acknowledgement, exactly as for
        // write_data.
        let result = self.bridge.lock().unwrap().truncate(&stage.handle_id, size);
        let new_size = match result {
            Ok(new_size) if new_size == size => new_size,
            Ok(_) => {
                // The bridge answered but not with the requested size: it
                // applied something inconsistent, so the staged bytes are
                // ambiguous and the handle is retired like any failed
                // staged mutation.
                self.close_handle_without_flush(fh);
                return Err(libc::EIO);
            }
            Err(error) => {
                // Definitive rejections prove the truncate was never
                // applied: remote validation failures (EINVAL) and unknown
                // or closed handles (EBADF) leave the staged file
                // untouched, and a poisoned bridge refuses the request
                // before anything is sent. Every other failure — a lost
                // or malformed response, an I/O error, or a remote failure
                // that may follow an applied truncate — is ambiguous, so
                // the handle is quarantined and can never publish the
                // uncertain truncate through a later flush or release.
                let definitive = match &error {
                    MountError::Poisoned => true,
                    MountError::Remote { errno, .. } => {
                        errno == "EINVAL" || errno == "EBADF"
                    }
                    _ => false,
                };
                if !definitive {
                    self.update_recovery_path(fh, &error);
                    self.close_handle_without_flush(fh);
                }
                return Err(Self::errno(error));
            }
        };
        let mut state = self.state.write().unwrap();
        let current = state.handles.get_mut(&fh).ok_or(libc::EBADF)?;
        current.node.size = new_size;
        current.node.observed_at = Instant::now();
        if let Some(current_stage) = current.staged.as_mut() {
            current_stage.dirty = true;
        }
        let node = current.node.clone();
        state.nodes.insert(node.ino, node.clone());
        Ok(node)
    }
    fn refresh_parent(&self, path: &str) {
        let Some((parent, _)) = path.rsplit_once('/') else {
            return;
        };
        let parent = if parent.is_empty() { "/" } else { parent };
        if let Some(cache) = self.state.write().unwrap().dirs.get_mut(parent) {
            cache.fetched_at = Instant::now().checked_sub(TTL).unwrap_or_else(Instant::now);
        }
    }
    fn insert_node(&self, mut node: Node) -> Node {
        let mut state = self.state.write().unwrap();
        let reusable = state
            .paths
            .get(&node.path)
            .copied()
            .and_then(|ino| state.nodes.get(&ino).map(|existing| (ino, existing.kind)));
        match reusable {
            // Reuse the inode only when it already has the same kind; a stale
            // path mapping to the opposite kind must not mutate an inode old
            // references or handles can still observe.
            Some((ino, kind)) if kind == node.kind => node.ino = ino,
            _ => {
                node.ino = state.next_ino;
                state.next_ino = state.next_ino.saturating_add(1);
            }
        }
        state.paths.insert(node.path.clone(), node.ino);
        state.nodes.insert(node.ino, node.clone());
        node
    }
    fn remove_node_path(&self, path: &str) {
        let ino = {
            let mut state = self.state.write().unwrap();
            let ino = state.paths.remove(path);
            if let Some(ino) = ino {
                if let Some(node) = state.nodes.get_mut(&ino) {
                    node.observed_at = Instant::now().checked_sub(TTL).unwrap_or_else(Instant::now);
                }
            }
            ino
        };
        self.refresh_parent(path);
        if let Some(ino) = ino {
            self.prune_nodes([ino]);
        }
    }
    fn retarget_open_handles(
        state: &mut State,
        source_ino: u64,
        moved: &Node,
        source_stage_id: Option<&str>,
    ) {
        for handle in state
            .handles
            .values_mut()
            .filter(|handle| handle.node.ino == source_ino)
        {
            let staged_handle = handle.staged.as_mut();
            if staged_handle
                .as_ref()
                .is_some_and(|stage| source_stage_id != Some(stage.handle_id.as_str()))
            {
                continue;
            }
            handle.node.path = moved.path.clone();
            handle.node.name = moved.name.clone();
            handle.node.observed_at = moved.observed_at;
            handle.node.mode = moved.mode;
            if let Some(stage) = staged_handle {
                handle.node.version_id = moved.version_id.clone();
                handle.node.size = moved.size;
                handle.node.mtime_ms = moved.mtime_ms;
                stage.dirty = false;
                stage.current_version_id = moved.version_id.clone();
            }
        }
    }
    fn next_operation_id(&self) -> Result<String, i32> {
        let mut bytes = [0_u8; 16];
        let mut filled = 0;
        while filled < bytes.len() {
            let result = unsafe {
                libc::getrandom(bytes[filled..].as_mut_ptr().cast(), bytes.len() - filled, 0)
            };
            if result < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error.raw_os_error().unwrap_or(libc::EIO));
            }
            if result == 0 {
                return Err(libc::EIO);
            }
            filled += result as usize;
        }

        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        Ok(format!(
            "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
            bytes[0],
            bytes[1],
            bytes[2],
            bytes[3],
            bytes[4],
            bytes[5],
            bytes[6],
            bytes[7],
            bytes[8],
            bytes[9],
            bytes[10],
            bytes[11],
            bytes[12],
            bytes[13],
            bytes[14],
            bytes[15]
        ))
    }
    fn version_guard_for_node(&self, node: &Node) -> Result<String, i32> {
        let stages: Vec<String> = self
            .state
            .read()
            .unwrap()
            .handles
            .values()
            .filter(|handle| handle.node.ino == node.ino)
            .filter_map(|handle| handle.staged.as_ref())
            .map(|stage| stage.handle_id.clone())
            .collect();
        match stages.as_slice() {
            [handle_id] => Ok(format!("staged:{handle_id}")),
            [] => node.version_id.clone().ok_or(libc::ESTALE),
            _ => Err(libc::EBUSY),
        }
    }
    fn child_path(parent: &Node, name: &std::ffi::OsStr) -> Result<(String, String), i32> {
        if parent.kind != FileType::Directory {
            return Err(libc::ENOTDIR);
        }
        let name = name.to_str().ok_or(libc::EINVAL)?;
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains('\\')
            || name.contains('\0')
        {
            return Err(libc::EINVAL);
        }
        let path = if parent.path == "/" {
            format!("/{name}")
        } else {
            format!("{}/{name}", parent.path)
        };
        if !Self::valid_path(&path) {
            return Err(libc::EINVAL);
        }
        Ok((path, name.to_owned()))
    }
    fn attr(&self, node: &Node) -> FileAttr {
        let seconds = node.mtime_ms.div_euclid(1000).max(0) as u64;
        FileAttr {
            ino: INodeNo(node.ino),
            size: node.size,
            blocks: node.size.div_ceil(512),
            atime: UNIX_EPOCH,
            mtime: UNIX_EPOCH + Duration::from_secs(seconds),
            ctime: UNIX_EPOCH + Duration::from_secs(seconds),
            crtime: UNIX_EPOCH,
            kind: node.kind,
            perm: node.mode,
            nlink: if node.kind == FileType::Directory {
                2
            } else {
                1
            },
            uid: node.uid,
            gid: node.gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        }
    }
    /// The staged file handle serving `ino`, if any. `setattr` resolves it
    /// before calling `setattr_node` so the acknowledgement lock can be
    /// held across the whole truncate; `setattr_node` repeats the same
    /// lookup for its own use.
    fn staged_fh_for_ino(&self, ino: u64) -> Option<u64> {
        self.state
            .read()
            .unwrap()
            .handles
            .iter()
            .find(|(_, handle)| handle.node.ino == ino && handle.staged.is_some())
            .map(|(fh, _)| *fh)
    }
    /// Resolve the node a size setattr applies to, performing any staged
    /// truncate. Handles opened here by this call are temporary: they are
    /// always retired, and failed staged mutations are closed without
    /// flushing so cleanup can never publish remote data.
    fn setattr_node(
        &self,
        ino: INodeNo,
        size: Option<u64>,
        fh: Option<FileHandle>,
    ) -> Result<Node, i32> {
        let Some(size) = size else {
            if let Some(fh) = fh {
                return self
                    .state
                    .read()
                    .unwrap()
                    .handles
                    .get(&fh.0)
                    .map(|handle| handle.node.clone())
                    .or_else(|| self.node(ino.0))
                    .ok_or(libc::ENOENT);
            }
            return self.node(ino.0).ok_or(libc::ENOENT);
        };
        let opened_here = if let Some(fh) = fh {
            Some((fh.0, false))
        } else {
            if let Some(fh) = self.staged_fh_for_ino(ino.0) {
                Some((fh, false))
            } else {
                let Some(node) = self.node(ino.0) else {
                    return Err(libc::ENOENT);
                };
                if node.version_id.is_none() {
                    return Err(libc::ESTALE);
                }
                match self.open_write_handle(node, true, true, false, None) {
                    Ok(fh) => Some((fh, true)),
                    Err(error) => return Err(error),
                }
            }
        };
        let Some((fh, opened_here)) = opened_here else {
            return Err(libc::EBADF);
        };
        let node = match self.truncate_stage(fh, size) {
            Ok(node) => node,
            Err(error) => {
                if opened_here {
                    self.close_handle_without_flush(fh);
                }
                return Err(error);
            }
        };
        if opened_here {
            if let Err(error) = self.flush_stage(fh) {
                self.close_handle_without_flush(fh);
                return Err(error);
            }
            let handle_id = self
                .state
                .read()
                .unwrap()
                .handles
                .get(&fh)
                .and_then(|handle| handle.staged.as_ref())
                .map(|stage| stage.handle_id.clone());
            let Some(handle_id) = handle_id else {
                return Err(libc::EBADF);
            };
            if let Err(error) = self.bridge.lock().unwrap().release(&handle_id) {
                self.update_recovery_path(fh, &error);
                // update_recovery_path merges the release error's path into the
                // staged state; log it before remove_handle drops the handle so
                // the failed operation keeps its only recovery reference.
                let recovery_path = self
                    .state
                    .read()
                    .unwrap()
                    .handles
                    .get(&fh)
                    .and_then(|handle| handle.staged.as_ref())
                    .and_then(|stage| stage.recovery_path.clone());
                if let Some(path) = recovery_path.as_ref() {
                    eprintln!("agent-drive-mount: staged write retained for recovery at {path}");
                }
                self.remove_handle(fh);
                return Err(Self::errno(error));
            }
            self.remove_handle(fh);
        }
        Ok(self.node(ino.0).unwrap_or(node))
    }
}
/// Decide which version id a successful rename leaves on the destination
/// inode. Returns the version id plus a flag marking the node stale so the
/// next lookup refreshes remote metadata. A response without a valid
/// destination `versionId` is always stale: the source version is never
/// reused as fresh metadata, whether or not the rename overwrote a target.
fn renamed_version_id(entry: Option<&serde_json::Value>) -> (Option<String>, bool) {
    if let Some(version) = entry
        .and_then(|entry| entry.get("versionId"))
        .and_then(|value| value.as_str())
        .filter(|version| !version.is_empty() && version.len() <= 256)
    {
        return (Some(version.to_owned()), false);
    }
    (None, true)
}
impl<R: BufRead + Send + 'static, W: Write + Send + 'static> Filesystem for DriveFs<R, W> {
    fn init(&mut self, _req: &Request, config: &mut KernelConfig) -> std::io::Result<()> {
        if self.capabilities.max_read_bytes == 0
            || (self.capabilities.write && self.capabilities.max_write_bytes == 0)
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "the bridge reported a zero read or write limit",
            ));
        }
        // Advertise the bridge's per-request limits where the kernel's
        // accepted range permits; the filesystem callbacks chunk anything
        // larger regardless of what the kernel sends.
        let _ = config.set_max_write(
            self.write_chunk_size()
                .clamp(FUSE_MIN_WRITE, FUSE_MAX_WRITE) as u32,
        );
        let _ = config.set_max_readahead(self.read_chunk_size() as u32);
        Ok(())
    }
    fn lookup(&self, _req: &Request, parent: INodeNo, name: &std::ffi::OsStr, reply: ReplyEntry) {
        let Some(parent_node) = self.node(parent.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let Some(name) = name.to_str() else {
            reply.error(Errno::EINVAL);
            return;
        };
        if name == "." {
            self.note_lookup(parent_node.ino);
            reply.entry(&TTL, &self.attr(&parent_node), Generation(0));
            return;
        }
        if name == ".." {
            let p = if parent_node.path == "/" {
                "/"
            } else {
                parent_node
                    .path
                    .rsplit_once('/')
                    .map(|(p, _)| if p.is_empty() { "/" } else { p })
                    .unwrap_or("/")
            };
            let state = self.state.read().unwrap();
            let Some(node) = state
                .paths
                .get(p)
                .and_then(|id| state.nodes.get(id))
                .cloned()
            else {
                reply.error(Errno::ENOENT);
                return;
            };
            drop(state);
            self.note_lookup(node.ino);
            reply.entry(&TTL, &self.attr(&node), Generation(0));
            return;
        }
        if parent_node.kind != FileType::Directory {
            reply.error(Errno::ENOTDIR);
            return;
        }
        match self.ensure_child(&parent_node.path, name) {
            Ok(Some(child)) => {
                self.note_lookup(child.ino);
                reply.entry(&TTL, &self.attr(&child), Generation(0));
            }
            Ok(None) => reply.error(Errno::ENOENT),
            Err(e) => reply.error(Errno::from_i32(e)),
        }
    }
    fn getattr(&self, _req: &Request, ino: INodeNo, fh: Option<FileHandle>, reply: ReplyAttr) {
        let node = fh
            .and_then(|handle| {
                self.state
                    .read()
                    .unwrap()
                    .handles
                    .get(&handle.0)
                    .map(|h| h.node.clone())
            })
            .or_else(|| self.node(ino.0));
        if let Some(n) = node {
            reply.attr(&TTL, &self.attr(&n));
        } else {
            reply.error(Errno::ENOENT);
        }
    }
    fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if node.kind != FileType::Directory {
            reply.error(Errno::ENOTDIR);
            return;
        }
        let mut state = self.state.write().unwrap();
        let fh = state.next_handle;
        state.next_handle = state.next_handle.saturating_add(1);
        state.directory_handles.insert(
            fh,
            DirectoryHandleState {
                ino: node.ino,
                path: node.path,
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        reply.opened(FileHandle(fh), FopenFlags::empty());
    }
    fn readdir(
        &self,
        _req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        mut reply: ReplyDirectory,
    ) {
        let Some(dir) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if dir.kind != FileType::Directory {
            reply.error(Errno::ENOTDIR);
            return;
        }
        let child_offset = offset.saturating_sub(2) as usize;
        let listing = match self.load_directory_page(fh, child_offset) {
            Ok(listing) => listing,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        let parent_path = if dir.path == "/" {
            "/"
        } else {
            dir.path
                .rsplit_once('/')
                .map(|(p, _)| if p.is_empty() { "/" } else { p })
                .unwrap_or("/")
        };
        let parent_ino = self
            .state
            .read()
            .unwrap()
            .paths
            .get(parent_path)
            .copied()
            .unwrap_or(ROOT_INO);
        if offset == 0 && reply.add(INodeNo(ino.0), 1, FileType::Directory, ".") {
            reply.ok();
            return;
        }
        if offset <= 1 && reply.add(INodeNo(parent_ino), 2, FileType::Directory, "..") {
            reply.ok();
            return;
        }
        let start = child_offset.saturating_sub(listing.page_start);
        for (index, item) in listing.page.iter().enumerate().skip(start) {
            let next_offset = 3u64.saturating_add((listing.page_start + index) as u64);
            if reply.add(
                INodeNo(item.ino),
                next_offset,
                item.kind,
                std::ffi::OsStr::new(&item.name),
            ) {
                break;
            }
        }
        reply.ok();
    }
    fn releasedir(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        reply: fuser::ReplyEmpty,
    ) {
        let evicted = self
            .state
            .write()
            .unwrap()
            .directory_handles
            .remove(&fh.0)
            .map(|handle| {
                handle
                    .page
                    .into_iter()
                    .map(|item| item.ino)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        self.prune_nodes(evicted);
        reply.ok();
    }
    fn open(
        &self,
        _req: &Request,
        ino: INodeNo,
        flags: OpenFlags,
        _kill_suid_gid: bool,
        reply: ReplyOpen,
    ) {
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if node.kind != FileType::RegularFile {
            reply.error(Errno::EISDIR);
            return;
        }
        let parent = if node.path == "/" {
            "/"
        } else {
            node.path
                .rsplit_once('/')
                .map(|(p, _)| if p.is_empty() { "/" } else { p })
                .unwrap_or("/")
        };
        let name = node.path.rsplit('/').next().unwrap_or("");
        let node = match self.ensure_child(parent, name) {
            Ok(Some(node)) => node,
            Ok(None) => {
                reply.error(Errno::ENOENT);
                return;
            }
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if node.kind != FileType::RegularFile {
            reply.error(Errno::EISDIR);
            return;
        }
        if node.version_id.is_none() {
            reply.error(Errno::ESTALE);
            return;
        }
        let writable = flags.acc_mode() != OpenAccMode::O_RDONLY;
        if writable {
            match self.open_write_handle(
                node,
                flags.acc_mode() != OpenAccMode::O_WRONLY,
                true,
                false,
                None,
            ) {
                Ok(fh) => reply.opened(FileHandle(fh), FopenFlags::FOPEN_DIRECT_IO),
                Err(error) => reply.error(Errno::from_i32(error)),
            }
            return;
        }
        let mut state = self.state.write().unwrap();
        let fh = state.next_handle;
        state.next_handle = state.next_handle.saturating_add(1);
        state.handles.insert(
            fh,
            FileHandleState {
                node,
                writable: false,
                readable: true,
                staged: None,
            },
        );
        reply.opened(FileHandle(fh), FopenFlags::FOPEN_DIRECT_IO);
    }
    fn create(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &std::ffi::OsStr,
        mode: u32,
        umask: u32,
        flags: i32,
        _kill_suid_gid: bool,
        owner: Owner,
        reply: ReplyCreate,
    ) {
        if !self.read_write || !self.capabilities.supports("openWrite") {
            reply.error(Errno::EROFS);
            return;
        }
        if req.uid().is_some_and(|uid| uid != owner.uid) {
            reply.error(Errno::EACCES);
            return;
        }
        let Some(parent_node) = self.node(parent.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let (path, file_name) = match Self::child_path(&parent_node, name) {
            Ok(path) => path,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if !self.can_write_path(&path) {
            reply.error(Errno::EACCES);
            return;
        }
        let existing = match self.ensure_child(&parent_node.path, &file_name) {
            Ok(entry) => entry,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if existing.is_some() && flags & libc::O_EXCL != 0 {
            reply.error(Errno::EEXIST);
            return;
        }
        let _listing = self.list_lock.lock().unwrap();
        let is_new = existing.is_none();
        let mut node = existing.unwrap_or_else(|| Node {
            ino: 0,
            path: path.clone(),
            name: file_name,
            kind: FileType::RegularFile,
            size: 0,
            mtime_ms: 0,
            version_id: None,
            read_only: false,
            observed_at: Instant::now(),
            mode: (mode & !umask & 0o777) as u16,
            uid: owner.uid,
            gid: owner.gid,
        });
        if node.kind != FileType::RegularFile {
            reply.error(Errno::EISDIR);
            return;
        }
        let readable = flags & libc::O_ACCMODE != libc::O_WRONLY;
        // Reserve the file handle and hold its acknowledgement lock before
        // the staged session becomes discoverable through `state.handles`:
        // the openWrite hydration may already mark the journal
        // unacknowledged, so no concurrent operation may acknowledge — or
        // mutate — this handle until the create reply has been sent.
        let reserved_fh = {
            let mut state = self.state.write().unwrap();
            let fh = state.next_handle;
            state.next_handle = state.next_handle.saturating_add(1);
            fh
        };
        let ack_serial = self.ack_lock(reserved_fh);
        let _ack_guard = ack_serial.lock().unwrap();
        let fh = match self.open_write_handle(
            node.clone(),
            readable,
            flags & libc::O_ACCMODE != libc::O_RDONLY,
            is_new,
            Some(reserved_fh),
        ) {
            Ok(fh) => fh,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if is_new {
            node = self.insert_node(node);
            if let Some(handle) = self.state.write().unwrap().handles.get_mut(&fh) {
                handle.node = node.clone();
            }
        }
        if flags & libc::O_TRUNC != 0 && !is_new {
            match self.truncate_stage(fh, 0) {
                Ok(updated) => node = updated,
                Err(error) => {
                    // Retire only the handle this create opened; other open
                    // handles on the same inode are caller-owned.
                    self.close_handle_without_flush(fh);
                    reply.error(Errno::from_i32(error));
                    return;
                }
            }
        }
        self.note_lookup(node.ino);
        reply.created(
            &TTL,
            &self.attr(&node),
            Generation(0),
            FileHandle(fh),
            FopenFlags::FOPEN_DIRECT_IO,
        );
        // The create reply carries the open handle's acceptance to the
        // kernel; only now may the staged creation be acknowledged.
        self.acknowledge_stage_write_locked(fh);
    }
    fn write(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        if offset
            .checked_add(data.len() as u64)
            .is_none_or(|end| end > MAX_SAFE_INTEGER)
        {
            reply.error(Errno::EINVAL);
            return;
        }
        if data.is_empty() {
            reply.written(0);
            return;
        }
        // The acknowledgement lock spans the staged mutation, the kernel
        // reply, and the ackWrite itself: no other mutation on this handle
        // can begin — and no acknowledgement can be sent — until the
        // kernel has seen this write's accepted count.
        let ack_serial = self.ack_lock(fh.0);
        let _ack_guard = ack_serial.lock().unwrap();
        match self.write_data(fh.0, offset, data) {
            Ok(written) => {
                reply.written(u32::try_from(written).unwrap_or(u32::MAX));
                self.acknowledge_stage_write_locked(fh.0);
            }
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn flush(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _lock_owner: LockOwner,
        reply: ReplyEmpty,
    ) {
        match self.flush_stage(fh.0) {
            Ok(()) => reply.ok(),
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn fsync(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _datasync: bool,
        reply: ReplyEmpty,
    ) {
        match self.flush_stage(fh.0) {
            Ok(()) => reply.ok(),
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<TimeOrNow>,
        _mtime: Option<TimeOrNow>,
        _ctime: Option<std::time::SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<std::time::SystemTime>,
        _chgtime: Option<std::time::SystemTime>,
        _bkuptime: Option<std::time::SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        _kill_suid_gid: bool,
        reply: ReplyAttr,
    ) {
        if mode.is_some() || uid.is_some() || gid.is_some() {
            reply.error(Errno::EPERM);
            return;
        }
        // A size setattr mutates the staged copy, so the acknowledgement
        // lock must span the truncate, the attribute reply, and the
        // ackWrite — exactly as for write. When no handle was passed the
        // truncate lands on the staged handle `setattr_node` resolves for
        // this inode, so resolve it here first; a handle `setattr_node`
        // opens itself is flushed, released, and committed before it
        // returns, which needs no acknowledgement.
        let ack_fh = match (fh, size) {
            (Some(handle), Some(_)) => Some(handle.0),
            (None, Some(_)) => self.staged_fh_for_ino(ino.0),
            _ => None,
        };
        let ack_serial = ack_fh.map(|fh| self.ack_lock(fh));
        let _ack_guard = ack_serial.as_ref().map(|serial| serial.lock().unwrap());
        match self.setattr_node(ino, size, fh) {
            Ok(node) => {
                reply.attr(&TTL, &self.attr(&node));
                if let Some(fh) = ack_fh {
                    self.acknowledge_stage_write_locked(fh);
                }
            }
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn mkdir(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &std::ffi::OsStr,
        mode: u32,
        umask: u32,
        owner: Owner,
        reply: ReplyEntry,
    ) {
        if !self.read_write || !self.capabilities.write {
            reply.error(Errno::EROFS);
            return;
        }
        if req.uid().is_some_and(|uid| uid != owner.uid) {
            reply.error(Errno::EACCES);
            return;
        }
        if !self.capabilities.supports("mkdir") {
            reply.error(Errno::EROFS);
            return;
        }
        let Some(parent_node) = self.node(parent.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let (path, file_name) = match Self::child_path(&parent_node, name) {
            Ok(path) => path,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if !self.can_write_path(&path) || !self.can_change_directory(&parent_node.path) {
            reply.error(Errno::EACCES);
            return;
        }
        match self.ensure_child(&parent_node.path, &file_name) {
            Ok(Some(_)) => {
                reply.error(Errno::EEXIST);
                return;
            }
            Ok(None) => {}
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        }
        let _listing = self.list_lock.lock().unwrap();
        if let Err(error) = self.bridge.lock().unwrap().mkdir(&path) {
            reply.error(Errno::from_i32(Self::errno(error)));
            return;
        }
        let node = self.insert_node(Node {
            ino: 0,
            path: path.clone(),
            name: file_name,
            kind: FileType::Directory,
            size: 0,
            mtime_ms: 0,
            version_id: None,
            read_only: false,
            observed_at: Instant::now(),
            mode: (mode & !umask & 0o777) as u16,
            uid: owner.uid,
            gid: owner.gid,
        });
        self.refresh_parent(&path);
        self.note_lookup(node.ino);
        reply.entry(&TTL, &self.attr(&node), Generation(0));
    }
    fn rmdir(&self, _req: &Request, parent: INodeNo, name: &std::ffi::OsStr, reply: ReplyEmpty) {
        if !self.read_write {
            reply.error(Errno::EROFS);
            return;
        }
        if !self.capabilities.delete || !self.capabilities.supports("rmdir") {
            reply.error(Errno::EACCES);
            return;
        }
        let Some(parent_node) = self.node(parent.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let (path, file_name) = match Self::child_path(&parent_node, name) {
            Ok(path) => path,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if !self.can_write_path(&path) {
            reply.error(Errno::EACCES);
            return;
        }
        let target = match self.ensure_child(&parent_node.path, &file_name) {
            Ok(Some(node)) => node,
            Ok(None) => {
                reply.error(Errno::ENOENT);
                return;
            }
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if target.kind != FileType::Directory {
            reply.error(Errno::ENOTDIR);
            return;
        }
        let _listing = self.list_lock.lock().unwrap();
        match self.bridge.lock().unwrap().rmdir(&path) {
            Ok(()) => {
                self.remove_node_path(&path);
                reply.ok();
            }
            Err(error) => reply.error(Errno::from_i32(Self::errno(error))),
        }
    }
    fn unlink(&self, _req: &Request, parent: INodeNo, name: &std::ffi::OsStr, reply: ReplyEmpty) {
        if !self.read_write {
            reply.error(Errno::EROFS);
            return;
        }
        if !self.capabilities.delete || !self.capabilities.supports("unlink") {
            reply.error(Errno::EACCES);
            return;
        }
        let Some(parent_node) = self.node(parent.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let (path, file_name) = match Self::child_path(&parent_node, name) {
            Ok(path) => path,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if !self.can_write_path(&path) {
            reply.error(Errno::EACCES);
            return;
        }
        let target = match self.ensure_child(&parent_node.path, &file_name) {
            Ok(Some(node)) => node,
            Ok(None) => {
                reply.error(Errno::ENOENT);
                return;
            }
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if target.kind == FileType::Directory {
            reply.error(Errno::EISDIR);
            return;
        }
        let version_id = match self.version_guard_for_node(&target) {
            Ok(version_id) => version_id,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        let _listing = self.list_lock.lock().unwrap();
        match self.bridge.lock().unwrap().unlink(&path, &version_id) {
            Ok(()) => {
                if let Some(stage_id) = version_id.strip_prefix("staged:") {
                    for handle in self.state.write().unwrap().handles.values_mut() {
                        if let Some(stage) = handle
                            .staged
                            .as_mut()
                            .filter(|stage| stage.handle_id == stage_id)
                        {
                            stage.dirty = false;
                        }
                    }
                }
                self.remove_node_path(&path);
                reply.ok();
            }
            Err(error) => reply.error(Errno::from_i32(Self::errno(error))),
        }
    }
    fn rename(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &std::ffi::OsStr,
        newparent: INodeNo,
        newname: &std::ffi::OsStr,
        flags: RenameFlags,
        _owner: Option<Owner>,
        reply: ReplyEmpty,
    ) {
        if !self.read_write || !self.capabilities.supports("rename") {
            reply.error(Errno::EROFS);
            return;
        }
        if flags.bits() & !RenameFlags::RENAME_NOREPLACE.bits() != 0 {
            reply.error(Errno::EINVAL);
            return;
        }
        let Some(parent_node) = self.node(parent.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let Some(new_parent_node) = self.node(newparent.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let (source_path, source_name) = match Self::child_path(&parent_node, name) {
            Ok(path) => path,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        let (destination_path, destination_name) = match Self::child_path(&new_parent_node, newname)
        {
            Ok(path) => path,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if !self.can_write_path(&source_path)
            || !self.can_write_path(&destination_path)
            || !self.can_change_directory(&parent_node.path)
            || !self.can_change_directory(&new_parent_node.path)
        {
            reply.error(Errno::EACCES);
            return;
        }
        let source = match self.ensure_child(&parent_node.path, &source_name) {
            Ok(Some(node)) => node,
            Ok(None) => {
                reply.error(Errno::ENOENT);
                return;
            }
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        // A self-rename is a no-op, but only once the source is known to exist.
        if source_path == destination_path {
            reply.ok();
            return;
        }
        if source.kind != FileType::RegularFile {
            reply.error(Errno::EISDIR);
            return;
        }
        let destination = match self.ensure_child(&new_parent_node.path, &destination_name) {
            Ok(node) => node,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        if flags.contains(RenameFlags::RENAME_NOREPLACE) && destination.is_some() {
            reply.error(Errno::EEXIST);
            return;
        }
        if destination
            .as_ref()
            .is_some_and(|node| node.kind != FileType::RegularFile)
        {
            reply.error(Errno::EISDIR);
            return;
        }
        if destination.is_some() && !self.capabilities.delete {
            reply.error(Errno::EACCES);
            return;
        }
        let source_version = match self.version_guard_for_node(&source) {
            Ok(version) => version,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        let destination_version = match destination.as_ref() {
            Some(node) => match self.version_guard_for_node(node) {
                Ok(version) => Some(version),
                Err(error) => {
                    reply.error(Errno::from_i32(error));
                    return;
                }
            },
            None => None,
        };
        let operation_id = match self.next_operation_id() {
            Ok(operation_id) => operation_id,
            Err(error) => {
                reply.error(Errno::from_i32(error));
                return;
            }
        };
        let _listing = self.list_lock.lock().unwrap();
        let renamed = match self.bridge.lock().unwrap().rename(
            &source_path,
            &destination_path,
            &source_version,
            destination_version.as_deref(),
            &operation_id,
        ) {
            Ok(entry) => entry,
            Err(error) => {
                reply.error(Errno::from_i32(Self::errno(error)));
                return;
            }
        };
        let destination_ino = destination.as_ref().map(|node| node.ino);
        let source_stage_id = source_version.strip_prefix("staged:").map(str::to_owned);
        let destination_stage_id = destination_version
            .as_deref()
            .and_then(|version| version.strip_prefix("staged:"))
            .map(str::to_owned);
        {
            let mut state = self.state.write().unwrap();
            state.paths.remove(&source_path);
            if destination_ino.is_some() {
                state.paths.remove(&destination_path);
            }
            let mut moved = state
                .nodes
                .get(&source.ino)
                .cloned()
                .unwrap_or(source.clone());
            moved.path = destination_path.clone();
            moved.name = destination_name;
            let (version_id, stale_metadata) = renamed_version_id(renamed.as_ref());
            moved.observed_at = if stale_metadata {
                // The overwrite may have produced a new destination version;
                // mark the node stale so the next lookup refreshes it.
                Instant::now().checked_sub(TTL).unwrap_or_else(Instant::now)
            } else {
                Instant::now()
            };
            moved.mode = self.entry_mode(&moved.path, moved.kind, moved.read_only);
            moved.version_id = version_id;
            if let Some(entry) = renamed.as_ref() {
                if let Some(size) = entry.get("size").and_then(|value| value.as_u64()) {
                    moved.size = size;
                }
                if let Some(mtime) = entry.get("mtimeMs").and_then(|value| value.as_i64()) {
                    moved.mtime_ms = mtime;
                }
            }
            state.paths.insert(destination_path.clone(), source.ino);
            state.nodes.insert(source.ino, moved.clone());
            Self::retarget_open_handles(&mut state, source.ino, &moved, source_stage_id.as_deref());
            for handle in state.handles.values_mut() {
                if destination_ino == Some(handle.node.ino) {
                    if let Some(stage) = handle.staged.as_mut().filter(|stage| {
                        destination_stage_id.as_deref() == Some(stage.handle_id.as_str())
                    }) {
                        stage.dirty = false;
                    }
                }
            }
        }
        self.refresh_parent(&source_path);
        self.refresh_parent(&destination_path);
        if let Some(ino) = destination_ino {
            self.prune_nodes([ino]);
        }
        reply.ok();
    }
    fn read(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyData,
    ) {
        if offset
            .checked_add(size as u64)
            .is_none_or(|end| end > MAX_SAFE_INTEGER)
        {
            reply.error(Errno::EINVAL);
            return;
        }
        match self.read_data(fh.0, offset, size) {
            Ok(data) => reply.data(&data),
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn release(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
        reply: fuser::ReplyEmpty,
    ) {
        match self.finish_release(fh.0) {
            Ok(()) => reply.ok(),
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn forget(&self, _req: &Request, ino: INodeNo, nlookup: u64) {
        if ino.0 == ROOT_INO {
            return;
        }
        let mut state = self.state.write().unwrap();
        let refs = state.lookup_refs.get(&ino.0).copied().unwrap_or(0);
        if refs <= nlookup {
            state.lookup_refs.remove(&ino.0);
        } else {
            state.lookup_refs.insert(ino.0, refs - nlookup);
        }
        drop(state);
        self.prune_nodes([ino.0]);
    }
}

pub fn check_mountpoint(path: &std::path::Path, uid: u32) -> std::io::Result<std::path::PathBuf> {
    use std::os::unix::fs::MetadataExt;
    if !path.is_absolute() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "mountpoint must be absolute",
        ));
    }
    let mut current = std::path::PathBuf::new();
    for component in path.components() {
        current.push(component);
        let m = std::fs::symlink_metadata(&current)?;
        if m.file_type().is_symlink() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "symlink mountpoint is not allowed",
            ));
        }
    }
    let canonical = std::fs::canonicalize(path)?;
    let meta = std::fs::metadata(&canonical)?;
    if !meta.is_dir() || meta.uid() != uid {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "mountpoint must be a directory owned by the caller",
        ));
    }
    if std::fs::read_dir(&canonical)?.next().is_some() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::DirectoryNotEmpty,
            "mountpoint must be empty",
        ));
    }
    let mounts = std::fs::read_to_string("/proc/self/mountinfo").unwrap_or_default();
    let mountinfo_path = mountinfo_escape_path(&canonical.to_string_lossy());
    if mounts
        .lines()
        .any(|line| line.split_whitespace().nth(4) == Some(mountinfo_path.as_str()))
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "mountpoint is already mounted",
        ));
    }
    Ok(canonical)
}

fn mountinfo_escape_path(path: &str) -> String {
    path.replace('\\', "\\134")
        .replace(' ', "\\040")
        .replace('\t', "\\011")
        .replace('\n', "\\012")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;
    #[test]
    fn rename_keeps_open_readers_pinned_to_their_original_version() {
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let now = Instant::now();
        let source_v1 = Node {
            ino: 2,
            path: "/.edit.tmp".into(),
            name: ".edit.tmp".into(),
            kind: FileType::RegularFile,
            size: 4,
            mtime_ms: 100,
            version_id: Some("v1".into()),
            read_only: false,
            observed_at: now,
            mode: 0o600,
            uid: 1000,
            gid: 1000,
        };
        let source_v2 = Node {
            size: 8,
            mtime_ms: 200,
            version_id: Some("v2".into()),
            ..source_v1.clone()
        };
        let destination_v1 = Node {
            ino: 3,
            path: "/document.txt".into(),
            name: "document.txt".into(),
            size: 3,
            version_id: Some("destination-v1".into()),
            ..source_v1.clone()
        };
        let moved_source = Node {
            path: "/document.txt".into(),
            name: "document.txt".into(),
            observed_at: Instant::now(),
            ..source_v2.clone()
        };
        {
            let mut state = fs.state.write().unwrap();
            state.nodes.insert(source_v2.ino, source_v2.clone());
            state
                .nodes
                .insert(destination_v1.ino, destination_v1.clone());
            state.handles.insert(
                10,
                FileHandleState {
                    node: source_v1,
                    writable: false,
                    readable: true,
                    staged: None,
                },
            );
            state.handles.insert(
                11,
                FileHandleState {
                    node: destination_v1,
                    writable: false,
                    readable: true,
                    staged: None,
                },
            );
            DriveFs::<std::io::Cursor<Vec<u8>>, Vec<u8>>::retarget_open_handles(
                &mut state,
                source_v2.ino,
                &moved_source,
                None,
            );
        }

        let state = fs.state.read().unwrap();
        let source_handle = &state.handles[&10].node;
        assert_eq!(source_handle.path, "/document.txt");
        assert_eq!(source_handle.version_id.as_deref(), Some("v1"));
        assert_eq!(source_handle.size, 4);
        assert_eq!(source_handle.mtime_ms, 100);
        let destination_handle = &state.handles[&11].node;
        assert_eq!(
            destination_handle.version_id.as_deref(),
            Some("destination-v1")
        );
        assert_eq!(destination_handle.size, 3);
        drop(state);

        let mut bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(
                b"{\"id\":1,\"ok\":true,\"data\":\"djEhIQ==\"}\n",
            )),
            Vec::new(),
        );
        assert_eq!(bridge.read("/document.txt", "v1", 0, 4).unwrap(), b"v1!!");
        let request: serde_json::Value =
            serde_json::from_str(String::from_utf8(bridge.writer).unwrap().trim()).unwrap();
        assert_eq!(request["path"], "/document.txt");
        assert_eq!(request["versionId"], "v1");
    }
    #[test]
    fn mount_activity_is_busy_until_all_file_and_directory_handles_close() {
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let activity = fs.mount_activity();
        assert!(activity.is_idle());
        {
            let mut state = fs.state.write().unwrap();
            let root = state.nodes[&ROOT_INO].clone();
            state.handles.insert(
                10,
                FileHandleState {
                    node: root.clone(),
                    writable: false,
                    readable: true,
                    staged: None,
                },
            );
        }
        assert_eq!(activity.open_handle_counts(), (1, 0));
        {
            let mut state = fs.state.write().unwrap();
            state.handles.remove(&10);
        }
        assert!(activity.is_idle());
        {
            let mut state = fs.state.write().unwrap();
            let root = state.nodes[&ROOT_INO].clone();
            state.directory_handles.insert(
                11,
                DirectoryHandleState {
                    ino: root.ino,
                    path: root.path,
                    page_start: 0,
                    page: Vec::new(),
                    next_cursor: None,
                    cursors: CursorRing::new(),
                    pages: 0,
                    exhausted: false,
                    started: false,
                },
            );
        }
        assert_eq!(activity.open_handle_counts(), (0, 1));
        {
            let mut state = fs.state.write().unwrap();
            state.directory_handles.remove(&11);
        }
        assert!(activity.is_idle());
    }

    #[test]
    fn final_release_after_conflict_retires_handle_and_requests_bridge_release() {
        let input = concat!(
            "{\"id\":1,\"ok\":false,\"errno\":\"ESTALE\",\"recoveryPath\":\"/tmp/agent-drive-stage-1\",\"currentVersionId\":\"remote-v2\"}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"ESTALE\",\"recoveryPath\":\"/tmp/agent-drive-stage-1\",\"currentVersionId\":\"remote-v2\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = MountCapabilities {
            read_only: false,
            write: true,
            delete: false,
            write_paths: vec!["/docs".into()],
            max_read_bytes: MAX_READ,
            max_write_bytes: MAX_WRITE,
            ops: vec!["flush".into(), "release".into()],
        };
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = Node {
            ino: 2,
            path: "/docs/report.txt".into(),
            name: "report.txt".into(),
            kind: FileType::RegularFile,
            size: 8,
            mtime_ms: 10,
            version_id: Some("remote-v1".into()),
            read_only: false,
            observed_at: Instant::now(),
            mode: 0o600,
            uid: 1000,
            gid: 1000,
        };
        fs.state
            .write()
            .unwrap()
            .nodes
            .insert(node.ino, node.clone());
        fs.state
            .write()
            .unwrap()
            .paths
            .insert(node.path.clone(), node.ino);
        fs.state.write().unwrap().handles.insert(
            77,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "stage-1".into(),
                    recovery_path: Some("/tmp/agent-drive-stage-1".into()),
                    current_version_id: None,
                    dirty: true,
                }),
            },
        );

        assert_eq!(fs.finish_release(77), Err(libc::ESTALE));
        assert!(fs.state.read().unwrap().handles.get(&77).is_none());
        assert!(fs.mount_activity().is_idle());
        let requests: Vec<serde_json::Value> =
            String::from_utf8(fs.bridge.lock().unwrap().writer.clone())
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0]["op"], "flush");
        assert_eq!(requests[1]["op"], "release");
        assert_eq!(requests[1]["handleId"], "stage-1");
    }
    #[test]
    fn operation_ids_are_unique_uuid_v4_values() {
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let first = fs.next_operation_id().unwrap();
        let second = fs.next_operation_id().unwrap();
        assert_ne!(first, second, "separate user operations need distinct IDs");
        for id in [&first, &second] {
            let parts: Vec<_> = id.split('-').collect();
            assert_eq!(
                parts.iter().map(|part| part.len()).collect::<Vec<_>>(),
                [8, 4, 4, 4, 12]
            );
            assert!(
                parts
                    .iter()
                    .all(|part| part.bytes().all(|byte| byte.is_ascii_hexdigit()))
            );
            assert_eq!(parts[2].as_bytes()[0], b'4', "operation IDs must be UUIDv4");
            assert!(matches!(parts[3].as_bytes()[0], b'8' | b'9' | b'a' | b'b'));
        }
        let mut bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(b"{\"id\":1,\"ok\":true}\n")),
            Vec::new(),
        );
        bridge
            .rename("/source", "/destination", &first, None, &first)
            .unwrap();
        let sent = String::from_utf8(bridge.writer).unwrap();
        let request: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
        assert_eq!(request["operationId"], first);
    }
    #[test]
    fn canonical_paths_only() {
        assert!(DriveFs::<std::io::Cursor<Vec<u8>>, Vec<u8>>::valid_path(
            "/"
        ));
        assert!(DriveFs::<std::io::Cursor<Vec<u8>>, Vec<u8>>::valid_path(
            "/a/b"
        ));
        for p in ["a", "/a/", "/a//b", "/./x", "/a/../b", "/a\\b"] {
            assert!(
                !DriveFs::<std::io::Cursor<Vec<u8>>, Vec<u8>>::valid_path(p),
                "{p}"
            );
        }
    }
    #[test]
    fn mountinfo_paths_escape_whitespace_and_backslashes() {
        assert_eq!(mountinfo_escape_path("/tmp/a b"), "/tmp/a\\040b");
        assert_eq!(
            mountinfo_escape_path("/tmp/a\\b\tc\nd"),
            "/tmp/a\\134b\\011c\\012d"
        );
    }
    #[test]
    fn mountpoint_rejects_symlinks_and_nonempty_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let nonempty = tmp.path().join("busy");
        std::fs::create_dir(&nonempty).unwrap();
        std::fs::write(nonempty.join("x"), b"x").unwrap();
        assert!(check_mountpoint(&nonempty, unsafe { libc::geteuid() }).is_err());
        let target = tmp.path().join("target");
        std::fs::create_dir(&target).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(check_mountpoint(&link, unsafe { libc::geteuid() }).is_err());
    }
    #[test]
    fn directory_handle_keeps_its_cursor_across_ttl_and_lookup_finds_listed_files() {
        use serde_json::json;
        let mut wire = String::new();
        for page_number in 0..10 {
            let start = page_number * 100;
            let entries: Vec<_> = (start..start + 100)
                .map(|index| {
                    json!({
                        "name": format!("file-{index:04}"),
                        "kind": "file",
                        "size": 3,
                        "mtimeMs": index,
                        "versionId": format!("v{index}")
                    })
                })
                .collect();
            let next = if page_number == 9 {
                serde_json::Value::Null
            } else {
                json!(format!("c{}", page_number + 1))
            };
            let response = json!({
                "id": page_number + 1,
                "ok": true,
                "entries": entries,
                "nextCursor": next
            });
            wire.push_str(&response.to_string());
            wire.push('\n');
        }
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let handle = FileHandle(99);
        fs.state.write().unwrap().directory_handles.insert(
            99,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        for page_number in 0..10 {
            if page_number == 1 {
                std::thread::sleep(Duration::from_millis(1100));
            }
            let page = fs.load_directory_page(handle, page_number * 100).unwrap();
            assert_eq!(page.page_start, page_number * 100);
            assert_eq!(page.page.len(), 100);
            assert_eq!(page.page[0].name, format!("file-{:04}", page_number * 100));
        }
        let requests = String::from_utf8(fs.bridge.lock().unwrap().writer.clone()).unwrap();
        let list_calls: Vec<_> = requests.lines().collect();
        assert_eq!(
            list_calls.len(),
            10,
            "each page should be requested once, despite TTL expiry"
        );
        assert!(list_calls[0].contains("\"op\":\"list\""));
        assert!(!list_calls[0].contains("\"cursor\""));
        assert!(list_calls[1].contains("\"cursor\":\"c1\""));
        assert!(list_calls[9].contains("\"cursor\":\"c9\""));
    }
    #[test]
    fn metadata_pruning_preserves_active_directory_pages_and_lookup_references() {
        use serde_json::json;
        let entry = json!({"name":"held.txt","kind":"file","size":1,"mtimeMs":1,"versionId":"v1"});
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let node = fs
            .intern_entries("/", vec![serde_json::from_value(entry).unwrap()], None, true)
            .0
            .remove(0);
        fs.state.write().unwrap().directory_handles.insert(
            7,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: vec![DirectoryItem {
                    name: node.name.clone(),
                    ino: node.ino,
                    kind: node.kind,
                }],
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: true,
                started: true,
            },
        );
        fs.prune_nodes([node.ino]);
        assert!(
            fs.node(node.ino).is_some(),
            "an active readdir page keeps its entries alive"
        );
        fs.state.write().unwrap().directory_handles.remove(&7);
        fs.note_lookup(node.ino);
        fs.prune_nodes([node.ino]);
        assert!(
            fs.node(node.ino).is_some(),
            "kernel lookup references keep inodes alive"
        );
        fs.state.write().unwrap().lookup_refs.remove(&node.ino);
        fs.prune_nodes([node.ino]);
        assert!(fs.node(node.ino).is_none());
        assert!(!fs.state.read().unwrap().paths.contains_key("/held.txt"));

        let directory = fs
            .intern_entries(
                "/",
                vec![
                    serde_json::from_value(json!({
                        "name": "open-dir",
                        "kind": "directory",
                        "size": 0,
                        "mtimeMs": 1
                    }))
                    .unwrap(),
                ],
                None,
                true,
            )
            .0
            .remove(0);
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: directory.ino,
                path: directory.path.clone(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        fs.prune_nodes([directory.ino]);
        assert!(
            fs.node(directory.ino).is_some(),
            "an open directory handle keeps its inode alive"
        );
        fs.state.write().unwrap().directory_handles.remove(&8);
        fs.prune_nodes([directory.ino]);
        assert!(fs.node(directory.ino).is_none());
    }
    #[test]
    fn separate_directory_handles_keep_independent_cursors() {
        use serde_json::json;
        let mut wire = String::new();
        for id in 1..=4 {
            let response = json!({
                "id": id,
                "ok": true,
                "entries": [{"name": format!("file-{id}"), "kind": "file", "size": 1, "mtimeMs": id, "versionId": format!("v{id}")}],
                "nextCursor": if id <= 2 { json!("next") } else { serde_json::Value::Null }
            });
            wire.push_str(&response.to_string());
            wire.push('\n');
        }
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        for handle in [10, 20] {
            fs.state.write().unwrap().directory_handles.insert(
                handle,
                DirectoryHandleState {
                    ino: ROOT_INO,
                    path: "/".into(),
                    page_start: 0,
                    page: Vec::new(),
                    next_cursor: None,
                    cursors: CursorRing::new(),
                    pages: 0,
                    exhausted: false,
                    started: false,
                },
            );
        }
        assert_eq!(
            fs.load_directory_page(FileHandle(10), 0).unwrap().page[0].name,
            "file-1"
        );
        assert_eq!(
            fs.load_directory_page(FileHandle(20), 0).unwrap().page[0].name,
            "file-2"
        );
        assert_eq!(
            fs.load_directory_page(FileHandle(10), 1).unwrap().page[0].name,
            "file-3"
        );
        assert_eq!(
            fs.load_directory_page(FileHandle(20), 1).unwrap().page[0].name,
            "file-4"
        );
    }
    #[test]
    fn lookup_after_paged_readdir_finds_a_previously_listed_file() {
        use serde_json::json;
        let response = json!({
            "id": 1,
            "ok": true,
            "entries": [
                {"name": "empty.bin", "kind": "file", "size": 0, "mtimeMs": 1, "versionId": "v-empty"},
                {"name": "note.txt", "kind": "file", "size": 2, "mtimeMs": 1, "versionId": "v-note"}
            ],
            "nextCursor": null
        }).to_string() + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(response.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        fs.state.write().unwrap().directory_handles.insert(
            7,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        let listing = fs.load_directory_page(FileHandle(7), 0).unwrap();
        assert_eq!(listing.page.len(), 2);
        let file = fs.ensure_child("/", "empty.bin").unwrap().unwrap();
        assert_eq!(file.version_id.as_deref(), Some("v-empty"));
        assert_eq!(
            String::from_utf8(fs.bridge.lock().unwrap().writer.clone())
                .unwrap()
                .lines()
                .count(),
            1
        );
    }
    #[test]
    fn lookup_after_partial_paged_readdir_continues_the_same_scan() {
        use serde_json::json;
        // Page 1 lists only a.txt and advertises a cursor; page 2 lists b.txt.
        // A readdir that stops after page 1 must leave the shared scan cache
        // positioned so a lookup for b.txt continues at the page-1 cursor
        // rather than restarting the listing. The cursor carries the real
        // contract shape so the lookup can prove the earlier page cannot
        // hold b.txt: "/a.txt" sorts below "/b.txt".
        let cursor_c2 = contract_listing_cursor("/a.txt");
        let responses = [
            json!({
                "id": 1,
                "ok": true,
                "entries": [
                    {"name": "a.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-a"}
                ],
                "nextCursor": cursor_c2.as_str()
            })
            .to_string(),
            json!({
                "id": 2,
                "ok": true,
                "entries": [
                    {"name": "b.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-b"}
                ],
                "nextCursor": null
            })
            .to_string(),
        ]
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        fs.state.write().unwrap().directory_handles.insert(
            7,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        let listing = fs.load_directory_page(FileHandle(7), 0).unwrap();
        assert_eq!(listing.page.len(), 1);
        let file = fs.ensure_child("/", "b.txt").unwrap().unwrap();
        assert_eq!(file.version_id.as_deref(), Some("v-b"));
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0]["op"], "list");
        assert!(requests[0].get("cursor").is_none());
        assert_eq!(requests[1]["op"], "list");
        assert_eq!(requests[1]["cursor"], cursor_c2);
        assert!(fs.state.read().unwrap().dirs["/"].exhausted);
    }
    #[test]
    fn restarted_readdir_does_not_corrupt_an_active_lookup_scan() {
        use serde_json::json;
        // The lookup for target-dir returns as soon as the directory entry is
        // interned on page 2, leaving the shared scan positioned at the
        // page-2 cursor with both page cursors recorded as seen. A restarted
        // readdir then refetches page 1: it must not regress the scan cursor
        // or poison the seen set, or the follow-up lookup would request the
        // page-1 cursor and reject the legitimate page-2 cursor as a repeat.
        // The cursors carry the contract shape: "/f1.txt" sorts below
        // "/target-dir/", which sorts below "/z-late.txt", so the follow-up
        // lookup can prove the skipped pages cannot hold its name.
        let cursor_c2 = contract_listing_cursor("/f1.txt");
        let cursor_c3 = contract_listing_cursor("/target-dir/");
        let responses = [
            json!({
                "id": 1, "ok": true,
                "entries": [
                    {"name": "f1.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"}
                ],
                "nextCursor": cursor_c2.as_str()
            })
            .to_string(),
            json!({
                "id": 2, "ok": true,
                "entries": [
                    {"name": "target-dir", "kind": "directory", "size": 0, "mtimeMs": 1}
                ],
                "nextCursor": cursor_c3.as_str()
            })
            .to_string(),
            json!({
                "id": 3, "ok": true,
                "entries": [
                    {"name": "f1.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"}
                ],
                "nextCursor": cursor_c2.as_str()
            })
            .to_string(),
            json!({
                "id": 4, "ok": true,
                "entries": [
                    {"name": "z-late.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-late"}
                ],
                "nextCursor": null
            })
            .to_string(),
        ]
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        fs.ensure_child("/", "target-dir")
            .unwrap()
            .expect("directory entry on page 2");
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        // The restarted handle refetches page 1 only; its pagination is
        // independent and must leave the lookup scan at the page-2 cursor.
        fs.load_directory_page(FileHandle(8), 0).unwrap();
        let file = fs.ensure_child("/", "z-late.txt").unwrap().unwrap();
        assert_eq!(file.version_id.as_deref(), Some("v-late"));
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 4);
        assert!(requests[0].get("cursor").is_none());
        assert_eq!(requests[1]["cursor"], cursor_c2);
        assert!(requests[2].get("cursor").is_none());
        // The lookup continues the scan at the page-2 cursor — not the
        // regressed page-1 cursor a field-wise mirror would have left behind.
        assert_eq!(requests[3]["cursor"], cursor_c3);
        assert!(fs.state.read().unwrap().dirs["/"].exhausted);
    }
    #[test]
    fn independent_readdir_handles_keep_the_shared_scan_coherent() {
        use serde_json::json;
        // Two directory handles paginate the same listing at their own pace.
        // Only fetches that continue the shared scan's next page may advance
        // it; divergent handle fetches still intern their entries but leave
        // the scan cursor, seen set, and exhaustion coherent.
        let page1 = json!({
            "ok": true,
            "entries": [
                {"name": "f1.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"}
            ],
            "nextCursor": "c2"
        });
        let page2 = json!({
            "ok": true,
            "entries": [
                {"name": "target-dir", "kind": "directory", "size": 0, "mtimeMs": 1}
            ],
            "nextCursor": "c3"
        });
        let page3 = json!({
            "ok": true,
            "entries": [
                {"name": "late.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-late"}
            ],
            "nextCursor": null
        });
        // Request order: A p1, B p1, A p2, B p2, A p3, B p3.
        let responses = [
            page1.clone(),
            page1,
            page2.clone(),
            page2,
            page3.clone(),
            page3,
        ]
        .iter()
            .enumerate()
            .map(|(index, page)| {
                let mut value = page.clone();
                value["id"] = json!(index + 1);
                value.to_string()
            })
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        for fh in [8u64, 9] {
            fs.state.write().unwrap().directory_handles.insert(
                fh,
                DirectoryHandleState {
                    ino: ROOT_INO,
                    path: "/".into(),
                    page_start: 0,
                    page: Vec::new(),
                    next_cursor: None,
                    cursors: CursorRing::new(),
                    pages: 0,
                    exhausted: false,
                    started: false,
                },
            );
        }
        fs.load_directory_page(FileHandle(8), 0).unwrap();
        fs.load_directory_page(FileHandle(9), 0).unwrap();
        fs.load_directory_page(FileHandle(8), 1).unwrap();
        fs.load_directory_page(FileHandle(9), 1).unwrap();
        fs.load_directory_page(FileHandle(8), 2).unwrap();
        fs.load_directory_page(FileHandle(9), 2).unwrap();
        let cursors: Vec<Option<String>> = sent_requests(&fs)
            .iter()
            .map(|request| {
                request
                    .get("cursor")
                    .and_then(|cursor| cursor.as_str())
                    .map(|cursor| cursor.to_owned())
            })
            .collect();
        assert_eq!(
            cursors,
            [
                None,              // A fetches page 1
                None,              // B fetches page 1
                Some("c2".into()), // A fetches page 2
                Some("c2".into()), // B fetches page 2
                Some("c3".into()), // A fetches page 3
                Some("c3".into()), // B fetches page 3
            ]
        );
        assert!(fs.state.read().unwrap().dirs["/"].exhausted);
        // Every page was interned, so the lookup resolves without another
        // bridge request.
        let file = fs.ensure_child("/", "late.txt").unwrap().unwrap();
        assert_eq!(file.version_id.as_deref(), Some("v-late"));
        assert_eq!(sent_requests(&fs).len(), 6);
    }
    #[test]
    fn stale_lookup_does_not_return_a_node_omitted_by_a_refresh() {
        use serde_json::json;
        // A node interned by an older scan must not be returned once the
        // cache is stale and a refresh listing omits it: readdir pagination
        // cannot refresh fetched_at on an incompatible scan, so the lookup
        // performs its own fresh scan and finds nothing.
        // intern_entries is a pure state operation, so the bridge can carry
        // both responses up front: id1 answers the readdir, id2 the lookup's
        // fresh verification scan.
        let responses = [
            json!({"id": 1, "ok": true, "entries": [], "nextCursor": null}).to_string(),
            json!({"id": 2, "ok": true, "entries": [], "nextCursor": null}).to_string(),
        ]
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        fs.intern_entries(
            "/",
            vec![
                serde_json::from_value(json!({
                    "name": "ghost.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-ghost"
                }))
                .unwrap(),
            ],
            None,
            true,
        );
        {
            let mut state = fs.state.write().unwrap();
            let cache = state.dirs.get_mut("/").unwrap();
            cache.fetched_at = Instant::now()
                .checked_sub(TTL + Duration::from_secs(1))
                .unwrap_or_else(Instant::now);
        }
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        fs.load_directory_page(FileHandle(8), 0).unwrap();
        assert!(
            fs.ensure_child("/", "ghost.txt").unwrap().is_none(),
            "a stale node omitted by the refresh must not be returned"
        );
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 2);
        assert!(requests[1].get("cursor").is_none());
    }
    #[test]
    fn staged_metadata_survives_a_duplicate_committed_listing_page() {
        use serde_json::json;
        // The bridge's staged-listing overlay is one-shot per cursor: the
        // first consumer of a cursor sees staged versionIds, a second
        // consumer of the same cursor sees committed ones. The committed
        // response must not overwrite the staged file metadata the first
        // interned, or a later lookup would open the old committed version
        // instead of the staged bytes.
        let page1 = || {
            json!({
                "ok": true,
                "entries": [
                    {"name": "a.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-a"}
                ],
                "nextCursor": "c2"
            })
        };
        let staged_page = json!({
            "ok": true,
            "entries": [
                {"name": "doc.txt", "kind": "file", "size": 777, "mtimeMs": 9, "versionId": "staged:h1"}
            ],
            "nextCursor": null
        });
        let committed_page = json!({
            "ok": true,
            "entries": [
                {"name": "doc.txt", "kind": "file", "size": 555, "mtimeMs": 3, "versionId": "v-committed"}
            ],
            "nextCursor": null
        });
        // Request order: handle A page 1, A page 2 (staged), B page 1, B
        // page 2 (committed).
        let responses = [page1(), staged_page, page1(), committed_page]
            .iter()
            .enumerate()
            .map(|(index, page)| {
                let mut value = page.clone();
                value["id"] = json!(index + 1);
                value.to_string()
            })
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        // The staged:h1 versionId names a live write handle.
        insert_staged_handle(&fs, 90, "h1");
        for fh in [8u64, 9] {
            fs.state.write().unwrap().directory_handles.insert(
                fh,
                DirectoryHandleState {
                    ino: ROOT_INO,
                    path: "/".into(),
                    page_start: 0,
                    page: Vec::new(),
                    next_cursor: None,
                    cursors: CursorRing::new(),
                    pages: 0,
                    exhausted: false,
                    started: false,
                },
            );
        }
        fs.load_directory_page(FileHandle(8), 0).unwrap();
        fs.load_directory_page(FileHandle(8), 1).unwrap();
        fs.load_directory_page(FileHandle(9), 0).unwrap();
        fs.load_directory_page(FileHandle(9), 1).unwrap();
        let ino = fs.state.read().unwrap().paths["/doc.txt"];
        let node = fs.node(ino).unwrap();
        assert_eq!(
            node.version_id.as_deref(),
            Some("staged:h1"),
            "the committed duplicate page must not replace the staged version"
        );
        assert_eq!(node.size, 777, "staged metadata must survive the committed page");
        let found = fs.ensure_child("/", "doc.txt").unwrap().unwrap();
        assert_eq!(found.version_id.as_deref(), Some("staged:h1"));
        assert_eq!(sent_requests(&fs).len(), 4);
    }
    #[test]
    fn lookup_scan_does_not_downgrade_a_staged_version_to_committed() {
        use serde_json::json;
        // A staged file's versionId is the mount's local write overlay and
        // is newer than the committed version a listing page can still
        // report. A compatible lookup scan that interns the committed entry
        // must preserve the staged version and size.
        let responses = [
            json!({
                "id": 1, "ok": true,
                "entries": [
                    {"name": "doc.txt", "kind": "file", "size": 777, "mtimeMs": 9, "versionId": "staged:h1"}
                ],
                "nextCursor": "c2"
            }),
            json!({
                "id": 2, "ok": true,
                "entries": [
                    {"name": "doc.txt", "kind": "file", "size": 555, "mtimeMs": 3, "versionId": "v-committed"}
                ],
                "nextCursor": null
            }),
        ]
        .iter()
        .map(|page| page.to_string())
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        // The staged:h1 versionId names a live write handle.
        insert_staged_handle(&fs, 90, "h1");
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        fs.load_directory_page(FileHandle(8), 0).unwrap();
        let found = fs.ensure_child("/", "doc.txt").unwrap().unwrap();
        assert_eq!(
            found.version_id.as_deref(),
            Some("staged:h1"),
            "the lookup scan must not downgrade the staged version to committed"
        );
        assert_eq!(found.size, 777);
        let ino = fs.state.read().unwrap().paths["/doc.txt"];
        assert_eq!(fs.node(ino).unwrap().version_id.as_deref(), Some("staged:h1"));
        assert_eq!(sent_requests(&fs).len(), 2);
    }
    #[test]
    fn incompatible_restarted_readdir_cannot_replace_a_directory_mapping() {
        use serde_json::json;
        // The shared "/" scan exhausts with x as a directory and "/x" exhausts
        // with child. A restarted handle refetching "/" reports x as a file:
        // an incompatible page must not replace the authoritative directory
        // mapping, while the handle still lists its own snapshot's entry.
        let responses = [
            json!({
                "id": 1, "ok": true,
                "entries": [
                    {"name": "x", "kind": "directory", "size": 0, "mtimeMs": 1}
                ],
                "nextCursor": null
            }),
            json!({
                "id": 2, "ok": true,
                "entries": [
                    {"name": "child", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-child"}
                ],
                "nextCursor": null
            }),
            json!({
                "id": 3, "ok": true,
                "entries": [
                    {"name": "x", "kind": "file", "size": 9, "mtimeMs": 2, "versionId": "v-xfile"}
                ],
                "nextCursor": null
            }),
        ]
        .iter()
        .map(|page| page.to_string())
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert_eq!(
            fs.ensure_child("/", "x").unwrap().unwrap().kind,
            FileType::Directory
        );
        assert_eq!(
            fs.ensure_child("/x", "child").unwrap().unwrap().kind,
            FileType::RegularFile
        );
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        let listing = fs.load_directory_page(FileHandle(8), 0).unwrap();
        assert_eq!(listing.page.len(), 1);
        assert_eq!(listing.page[0].name, "x");
        assert_eq!(
            listing.page[0].kind,
            FileType::RegularFile,
            "the handle lists the file entry from its own snapshot"
        );
        let authoritative = fs.state.read().unwrap().paths["/x"];
        assert_ne!(
            listing.page[0].ino, authoritative,
            "the divergent entry must not claim the authoritative inode"
        );
        assert_eq!(
            fs.node(authoritative).unwrap().kind,
            FileType::Directory,
            "/x must remain a directory for /x/child to stay reachable"
        );
        let child = fs.ensure_child("/x", "child").unwrap().unwrap();
        assert_eq!(child.version_id.as_deref(), Some("v-child"));
        assert_eq!(
            sent_requests(&fs).len(),
            3,
            "the cached /x/child lookup must not need another listing"
        );
    }
    #[test]
    fn rejected_shared_cursor_page_leaves_authoritative_state_unchanged() {
        use serde_json::json;
        // The shared "/" scan sits at prev=cA, cursor=cB after a directory
        // lookup. A divergent handle reaches request cursor cB; the bridge
        // then offers next=cA — a cursor the shared scan already saw — plus
        // an opposite-kind entry for /d. The handle-local checks pass
        // (opaque cursors, different previous cursor), but the shared
        // cursor/history constraint must reject the page BEFORE interning:
        // /d has to remain the authoritative directory with its original
        // metadata, and no new path may be registered.
        let responses = [
            json!({
                "id": 1, "ok": true,
                "entries": [
                    {"name": "a.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-real"}
                ],
                "nextCursor": "cA"
            })
            .to_string(),
            json!({
                "id": 2, "ok": true,
                "entries": [
                    {"name": "d", "kind": "directory", "size": 0, "mtimeMs": 1}
                ],
                "nextCursor": "cB"
            })
            .to_string(),
            json!({
                "id": 3, "ok": true,
                "entries": [
                    {"name": "h1.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-h1"}
                ],
                "nextCursor": "x1"
            })
            .to_string(),
            json!({
                "id": 4, "ok": true,
                "entries": [
                    {"name": "h2.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-h2"}
                ],
                "nextCursor": "cB"
            })
            .to_string(),
            json!({
                "id": 5, "ok": true,
                "entries": [
                    {"name": "d", "kind": "file", "size": 9, "mtimeMs": 9, "versionId": "v-evil"}
                ],
                "nextCursor": "cA"
            })
            .to_string(),
        ]
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        // Two-page lookup scan: page 1 offers cA, page 2 offers cB and
        // contains the directory d, so the scan stops mid-listing. The
        // entries stay in key order — "/a.txt" sorts before the "/d/"
        // directory slot a real path-sorted listing would place it at.
        let directory = fs.ensure_child("/", "d").unwrap().unwrap();
        assert_eq!(directory.kind, FileType::Directory);
        {
            let state = fs.state.read().unwrap();
            let cache = &state.dirs["/"];
            assert_eq!(cache.cursor.as_deref(), Some("cB"));
            assert!(!cache.exhausted);
        }
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        fs.load_directory_page(FileHandle(8), 0).unwrap();
        fs.load_directory_page(FileHandle(8), 1).unwrap();
        // Snapshot the authoritative path map before the divergent fetch:
        // the rejected page must leave it byte-for-byte identical.
        let paths_before = fs.state.read().unwrap().paths.clone();
        // The third fetch requests cB — the shared scan's next page — but
        // the bridge answers with the already-seen cA and a stale file d.
        assert!(
            matches!(fs.load_directory_page(FileHandle(8), 2), Err(libc::EIO)),
            "a next cursor the shared scan already saw must be rejected"
        );
        let state = fs.state.read().unwrap();
        let ino = state.paths["/d"];
        let node = state.nodes.get(&ino).unwrap();
        assert_eq!(
            node.kind,
            FileType::Directory,
            "the rejected page must not replace the authoritative kind"
        );
        assert_eq!(
            node.mtime_ms, 1,
            "the rejected page must not refresh authoritative metadata"
        );
        assert_eq!(
            state.paths, paths_before,
            "the rejected page must not register or remap any path"
        );
        drop(state);
        assert_eq!(sent_requests(&fs).len(), 5);
    }
    #[test]
    fn incompatible_readdir_cannot_introduce_a_new_path_into_an_exhausted_scan() {
        use serde_json::json;
        // The authoritative "/" scan exhausts without ghost.txt. A
        // restarted handle then lists ghost.txt: its page is incompatible
        // with the exhausted scan, so the entry may appear in that handle's
        // page as a detached shadow but must never claim "/ghost.txt" in
        // the shared path map — otherwise ensure_child would accept the
        // divergent observation as authoritative without a fresh listing.
        let responses = [
            json!({
                "id": 1, "ok": true,
                "entries": [
                    {"name": "real.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-real"}
                ],
                "nextCursor": null
            })
            .to_string(),
            json!({
                "id": 2, "ok": true,
                "entries": [
                    {"name": "ghost.txt", "kind": "file", "size": 9, "mtimeMs": 2, "versionId": "v-ghost"}
                ],
                "nextCursor": null
            })
            .to_string(),
            json!({"id": 3, "ok": true, "entries": [], "nextCursor": null}).to_string(),
        ]
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert!(
            fs.ensure_child("/", "real.txt").unwrap().is_some(),
            "the authoritative scan lists real.txt"
        );
        assert!(fs.state.read().unwrap().dirs["/"].exhausted);
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        let listing = fs.load_directory_page(FileHandle(8), 0).unwrap();
        assert_eq!(listing.page.len(), 1);
        assert_eq!(listing.page[0].name, "ghost.txt");
        assert_eq!(listing.page[0].kind, FileType::RegularFile);
        assert!(
            fs.node(listing.page[0].ino).is_some(),
            "the handle still sees its own snapshot's detached entry"
        );
        assert!(
            !fs.state.read().unwrap().paths.contains_key("/ghost.txt"),
            "a divergent page must not register a new authoritative path"
        );
        assert!(
            fs.ensure_child("/", "ghost.txt").unwrap().is_none(),
            "the exhausted scan must not return the divergent entry; the \
             verification rescan proves the authoritative listing omits it"
        );
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 3);
        assert!(requests[2].get("cursor").is_none());
    }
    #[test]
    fn lookup_refreshes_a_node_older_than_the_scan_progress_ttl() {
        use serde_json::json;
        // Scan progress freshness (fetched_at) is separate from per-node
        // observation freshness: a compatible later page advances the scan
        // but omits child.txt, and once the child's own observation ages
        // past TTL a lookup must rescan instead of trusting the exhausted
        // scan's stale snapshot.
        let child_page = |id: u64| {
            json!({
                "id": id, "ok": true,
                "entries": [
                    {"name": "child.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-child"}
                ],
                "nextCursor": "c2"
            })
        };
        let other_page = |id: u64| {
            json!({
                "id": id, "ok": true,
                "entries": [
                    {"name": "other.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-other"}
                ],
                "nextCursor": null
            })
        };
        // Request order: readdir page 1, readdir page 2, lookup rescan
        // page 1, lookup rescan page 2.
        let responses = [child_page(1), other_page(2), child_page(3), other_page(4)]
            .iter()
            .map(|page| page.to_string())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        let first = fs.load_directory_page(FileHandle(8), 0).unwrap();
        assert_eq!(first.page.len(), 1);
        let ino = first.page[0].ino;
        // Pin the interned node the way a kernel lookup reference would:
        // loading page 2 evicts page 1's entries from the handle, and an
        // unreferenced node would be pruned before it can be aged.
        fs.note_lookup(ino);
        fs.load_directory_page(FileHandle(8), 1).unwrap();
        {
            let mut state = fs.state.write().unwrap();
            state.nodes.get_mut(&ino).unwrap().observed_at = Instant::now()
                .checked_sub(TTL + TTL)
                .unwrap_or_else(Instant::now);
        }
        let found = fs.ensure_child("/", "child.txt").unwrap().unwrap();
        assert_eq!(found.version_id.as_deref(), Some("v-child"));
        assert!(
            found.observed_at.elapsed() < TTL,
            "the lookup must return a freshly observed node, not the aged one"
        );
        let requests = sent_requests(&fs);
        assert_eq!(
            requests.len(),
            4,
            "the stale observation must force a verification rescan"
        );
        assert!(requests[2].get("cursor").is_none());
        assert_eq!(requests[3]["cursor"], "c2");
    }
    #[test]
    fn committed_listing_replaces_staged_metadata_after_handle_release() {
        use serde_json::json;
        // intern_entries is a pure state operation, so no bridge traffic is
        // needed. A staged:<handle> versionId is the mount's local write
        // overlay only while that write handle is still open: with the
        // handle live a committed listing page must not downgrade it, but
        // once the handle is retired a committed page must replace the
        // staged version so reads stop using an inaccessible staged token.
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let staged_entry = || {
            serde_json::from_value(json!({
                "name": "doc.txt", "kind": "file", "size": 777, "mtimeMs": 9,
                "versionId": "staged:h1"
            }))
            .unwrap()
        };
        let committed_entry = || {
            serde_json::from_value(json!({
                "name": "doc.txt", "kind": "file", "size": 555, "mtimeMs": 3,
                "versionId": "v-committed"
            }))
            .unwrap()
        };
        fs.intern_entries("/", vec![staged_entry()], None, true);
        let ino = fs.state.read().unwrap().paths["/doc.txt"];
        assert_eq!(
            fs.node(ino).unwrap().version_id.as_deref(),
            Some("staged:h1")
        );
        // Register the live staged write handle the versionId names.
        insert_staged_handle(&fs, 90, "h1");
        fs.intern_entries("/", vec![committed_entry()], None, true);
        let live = fs.node(ino).unwrap();
        assert_eq!(
            live.version_id.as_deref(),
            Some("staged:h1"),
            "a live staged handle keeps its overlay over committed metadata"
        );
        assert_eq!(live.size, 777);
        // Retire the handle (release, failed flush, or teardown all remove
        // it from state.handles); the next committed page must win.
        fs.state.write().unwrap().handles.remove(&90);
        fs.intern_entries("/", vec![committed_entry()], None, true);
        let retired = fs.node(ino).unwrap();
        assert_eq!(
            retired.version_id.as_deref(),
            Some("v-committed"),
            "a retired staged handle must not pin the staged version forever"
        );
        assert_eq!(retired.size, 555);
    }
    #[test]
    fn long_listing_scan_keeps_cursor_state_bounded() {
        use serde_json::json;
        // A long paged listing must not grow per-scan cursor state without
        // bound: the scan validates only the expected next cursor against
        // the contract's strict forward progress.
        let mut wire = String::new();
        for page in 0..40u64 {
            let name = format!("f{page:02}");
            let next = if page == 39 {
                serde_json::Value::Null
            } else {
                json!(contract_listing_cursor(&format!("/{name}")))
            };
            let response = json!({
                "id": page + 1,
                "ok": true,
                "entries": [
                    {"name": name, "kind": "file", "size": 1, "mtimeMs": 1, "versionId": format!("v{page}")}
                ],
                "nextCursor": next
            });
            wire.push_str(&response.to_string());
            wire.push('\n');
        }
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let found = fs.ensure_child("/", "f39").unwrap().unwrap();
        assert_eq!(found.version_id.as_deref(), Some("v39"));
        assert_eq!(sent_requests(&fs).len(), 40);
        let state = fs.state.read().unwrap();
        let cache = &state.dirs["/"];
        assert!(cache.exhausted);
        assert_eq!(cache.pages, 40, "every fetched page is counted once");
        assert!(
            cache.cursors.contains(contract_listing_cursor("/f38").as_str()),
            "the most recent cursor is retained for cycle checks"
        );
        assert!(
            !cache.cursors.contains(contract_listing_cursor("/f00").as_str()),
            "cursor history stays bounded: the oldest digests are evicted"
        );
        assert!(cache.cursor.is_none(), "the final page ends the scan");
    }
    #[test]
    fn regressing_listing_cursor_is_rejected() {
        use serde_json::json;
        // Contract cursors advance strictly in sort-key order: a next
        // cursor whose key does not move forward violates the listing
        // contract and must fail the scan instead of risking a loop.
        let responses = [
            json!({
                "id": 1, "ok": true, "entries": [],
                "nextCursor": contract_listing_cursor("/m.txt")
            }),
            json!({
                "id": 2, "ok": true, "entries": [],
                "nextCursor": contract_listing_cursor("/a.txt")
            }),
            json!({
                "id": 3, "ok": true, "entries": [], "nextCursor": null
            }),
        ]
        .iter()
        .map(|page| page.to_string())
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert!(
            matches!(fs.ensure_child("/", "absent.txt"), Err(libc::EIO)),
            "a regressing listing cursor must be rejected"
        );
        assert_eq!(sent_requests(&fs).len(), 2);
    }
    #[test]
    fn immediate_listing_cursor_repeat_is_rejected() {
        use serde_json::json;
        // Even for opaque cursors a next cursor identical to the request
        // cursor is an immediate loop and must fail the scan.
        let responses = [
            json!({"id": 1, "ok": true, "entries": [], "nextCursor": "c1"}),
            json!({"id": 2, "ok": true, "entries": [], "nextCursor": "c1"}),
        ]
        .iter()
        .map(|page| page.to_string())
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert!(matches!(fs.ensure_child("/", "absent.txt"), Err(libc::EIO)));
        assert_eq!(sent_requests(&fs).len(), 2);
    }
    #[test]
    fn short_opaque_cursor_cycle_is_rejected() {
        use serde_json::json;
        // A three-token cycle n1 -> n2 -> n3 -> n1 evades two-back
        // detection: each next differs from the request and the previous
        // request. The bounded recent-cursor ring must still reject the
        // repeated offer before another bridge request is made.
        let cursors = ["n1", "n2", "n3", "n1"];
        let responses = cursors
            .iter()
            .enumerate()
            .map(|(index, next)| {
                json!({"id": index + 1, "ok": true, "entries": [], "nextCursor": next})
                    .to_string()
            })
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert!(matches!(fs.ensure_child("/", "absent.txt"), Err(libc::EIO)));
        assert_eq!(
            sent_requests(&fs).len(),
            4,
            "the cycle must be rejected when n1 is offered again, not after it"
        );
    }
    #[test]
    fn longer_opaque_cursor_cycle_is_rejected() {
        use serde_json::json;
        // An eight-token cycle is longer than any two-back window but far
        // inside the bounded ring: it must still fail fast instead of
        // burning bridge calls until the page cap.
        let cursors = ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c1"];
        let responses = cursors
            .iter()
            .enumerate()
            .map(|(index, next)| {
                json!({"id": index + 1, "ok": true, "entries": [], "nextCursor": next})
                    .to_string()
            })
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert!(matches!(fs.ensure_child("/", "absent.txt"), Err(libc::EIO)));
        assert_eq!(sent_requests(&fs).len(), 9);
    }
    #[test]
    fn legitimate_opaque_cursor_scan_is_not_rejected_as_a_cycle() {
        use serde_json::json;
        // Forty unique opaque cursors exceed the ring's capacity yet never
        // repeat: forward progress is legitimate and must not be mistaken
        // for a cycle. The oldest digests are simply evicted.
        let mut wire = String::new();
        for page in 0..40u64 {
            let entries = if page == 39 {
                json!([{"name": "last.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-last"}])
            } else {
                json!([])
            };
            let next = if page == 39 {
                serde_json::Value::Null
            } else {
                json!(format!("u{page:02}"))
            };
            let response = json!({
                "id": page + 1,
                "ok": true,
                "entries": entries,
                "nextCursor": next
            });
            wire.push_str(&response.to_string());
            wire.push('\n');
        }
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let found = fs.ensure_child("/", "last.txt").unwrap().unwrap();
        assert_eq!(found.version_id.as_deref(), Some("v-last"));
        assert_eq!(sent_requests(&fs).len(), 40);
    }
    #[test]
    fn listing_scan_beyond_the_page_cap_is_rejected() {
        use serde_json::json;
        // A misbehaving bridge that keeps offering fresh contract cursors
        // must still be bounded: after MAX_LIST_PAGES accepted pages the
        // scan fails rather than holding the mount-wide list lock forever.
        let mut wire = String::new();
        for page in 0..MAX_LIST_PAGES {
            let response = json!({
                "id": page + 1,
                "ok": true,
                "entries": [],
                "nextCursor": contract_listing_cursor(&format!("/k{page:05}"))
            });
            wire.push_str(&response.to_string());
            wire.push('\n');
        }
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert!(matches!(fs.ensure_child("/", "absent.txt"), Err(libc::EIO)));
        assert_eq!(sent_requests(&fs).len(), MAX_LIST_PAGES as usize);
    }
    #[test]
    fn bridge_lists_pages_and_reads_version_pinned_bounded_bytes() {
        let input=b"{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"a\",\"kind\":\"file\",\"size\":3,\"mtimeMs\":4,\"versionId\":\"v1\"}],\"nextCursor\":\"next\"}\n{\"id\":2,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n{\"id\":3,\"ok\":true,\"data\":\"YWJj\"}\n".to_vec();
        let mut b = Bridge::new(BufReader::new(std::io::Cursor::new(input)), Vec::new());
        let p = b.list("/", None).unwrap();
        assert_eq!(p.entries[0].version_id.as_deref(), Some("v1"));
        assert_eq!(p.next_cursor.as_deref(), Some("next"));
        assert!(
            b.list("/", p.next_cursor.as_deref())
                .unwrap()
                .entries
                .is_empty()
        );
        assert_eq!(b.read("/a", "v1", 0, 3).unwrap(), b"abc");
        let sent = String::from_utf8(b.writer).unwrap();
        assert!(sent.contains("\"op\":\"read\""));
        assert!(sent.contains("\"versionId\":\"v1\""));
    }

    #[test]
    fn per_entry_read_only_disables_file_writes_without_disabling_parent_creation() {
        let legacy_entry: Entry = serde_json::from_str(
            r#"{"name":"legacy.txt","kind":"file","size":3,"mtimeMs":4,"versionId":"v1"}"#,
        )
        .unwrap();
        assert!(!legacy_entry.read_only);
        assert!(serde_json::to_value(&legacy_entry)
            .unwrap()
            .get("readOnly")
            .is_none());

        let input = b"{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"locked.txt\",\"kind\":\"file\",\"size\":3,\"mtimeMs\":4,\"versionId\":\"v1\",\"readOnly\":true}],\"nextCursor\":null}\n";
        let bridge = Bridge::new(BufReader::new(&input[..]), Vec::new());
        let capabilities = MountCapabilities {
            read_only: false,
            write: true,
            delete: false,
            write_paths: vec!["/".into()],
            max_read_bytes: MAX_READ,
            max_write_bytes: MAX_WRITE,
            ops: vec!["openWrite".into(), "write".into()],
        };
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let locked = fs.ensure_child("/", "locked.txt").unwrap().unwrap();

        assert!(locked.read_only);
        assert_eq!(locked.mode, 0o400);
        assert_eq!(fs.node(ROOT_INO).unwrap().mode, 0o700);
        assert!(fs.can_write_path("/new-sibling.txt"));
        assert_eq!(
            fs.open_write_handle(locked, true, true, false, None),
            Err(libc::EROFS)
        );
        assert_eq!(
            String::from_utf8(fs.bridge.lock().unwrap().writer.clone())
                .unwrap()
                .lines()
                .count(),
            1,
            "the read-only open must not send openWrite"
        );
    }

    #[test]
    fn absent_per_entry_read_only_preserves_existing_write_behavior() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"normal.txt\",\"kind\":\"file\",\"size\":3,\"mtimeMs\":4,\"versionId\":\"v1\"}],\"nextCursor\":null}\n",
            "{\"id\":2,\"ok\":true,\"handleId\":\"stage-1\",\"size\":3}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = MountCapabilities {
            read_only: false,
            write: true,
            delete: false,
            write_paths: vec!["/".into()],
            max_read_bytes: MAX_READ,
            max_write_bytes: MAX_WRITE,
            ops: vec!["openWrite".into(), "write".into()],
        };
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let normal = fs.ensure_child("/", "normal.txt").unwrap().unwrap();

        assert!(!normal.read_only);
        assert_eq!(normal.mode, 0o600);
        assert!(fs.open_write_handle(normal, true, true, false, None).is_ok());
        let requests: Vec<serde_json::Value> = String::from_utf8(fs.bridge.lock().unwrap().writer.clone())
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(requests[1]["op"], "openWrite");
    }

    #[test]
    fn bridge_negotiates_capabilities_and_preserves_staged_write_protocol() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"capabilities\":{\"readOnly\":false,\"write\":true,\"delete\":true,\"writePaths\":[\"/docs\"],\"maxReadBytes\":1048576,\"maxWriteBytes\":1048576,\"ops\":[\"read\",\"openWrite\",\"write\",\"truncate\",\"readStaged\",\"flush\",\"release\"]}}\n",
            "{\"id\":2,\"ok\":true,\"handleId\":\"stage-7\",\"recoveryPath\":\"/tmp/agent-drive-stage-7\",\"size\":3}\n",
            "{\"id\":3,\"ok\":true,\"bytesWritten\":2}\n",
            "{\"id\":4,\"ok\":true,\"size\":5}\n",
            "{\"id\":5,\"ok\":true,\"data\":\"aGVsbG8=\",\"eof\":true}\n",
            "{\"id\":6,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/docs/a.txt\"}}\n",
            "{\"id\":7,\"ok\":true}\n",
        );
        let mut bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());

        let capabilities = bridge.capabilities().unwrap();
        assert!(capabilities.write && capabilities.delete && !capabilities.read_only);
        assert_eq!(capabilities.write_paths, vec!["/docs"]);
        assert_eq!(capabilities.max_write_bytes, MAX_WRITE);

        let opened = bridge.open_write("/docs/a.txt", Some("v1")).unwrap();
        assert_eq!(opened.handle_id, "stage-7");
        assert_eq!(opened.size, 3);
        assert_eq!(
            opened.recovery_path.as_deref(),
            Some("/tmp/agent-drive-stage-7")
        );
        assert_eq!(bridge.write("stage-7", 1, b"hi").unwrap(), 2);
        assert_eq!(bridge.truncate("stage-7", 5).unwrap(), 5);
        let (staged, eof) = bridge.read_staged("stage-7", 0, 8).unwrap();
        assert_eq!(staged, b"hello");
        assert!(eof);
        let version = bridge.flush("stage-7").unwrap();
        assert_eq!(version.id, "v2");
        bridge.release("stage-7").unwrap();

        let sent = String::from_utf8(bridge.writer).unwrap();
        let requests: Vec<serde_json::Value> = sent
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(requests.len(), 7);
        assert_eq!(requests[0]["op"], "capabilities");
        assert_eq!(requests[1]["op"], "openWrite");
        assert_eq!(requests[1]["path"], "/docs/a.txt");
        assert_eq!(requests[1]["baseVersionId"], "v1");
        assert_eq!(requests[2]["data"], "aGk=");
        assert_eq!(requests[2]["offset"], 1);
        assert_eq!(requests[3]["op"], "truncate");
        assert_eq!(requests[4]["op"], "readStaged");
        assert_eq!(requests[5]["op"], "flush");
        assert_eq!(requests[6]["op"], "release");
    }

    #[test]
    fn bridge_rejects_oversized_write_before_sending_it() {
        let mut bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let too_large = vec![0u8; MAX_WRITE + 1];
        assert!(matches!(
            bridge.write("stage-1", 0, &too_large),
            Err(MountError::InvalidResponse)
        ));
        assert!(bridge.writer.is_empty());
    }

    #[test]
    fn bridge_preserves_recovery_details_on_flush_conflict() {
        let input = concat!(
            "{\"id\":1,\"ok\":false,\"errno\":\"ESTALE\",\"recoveryPath\":\"/tmp/agent-drive-stage-1\",\"currentVersionId\":\"v-current\"}\n"
        );
        let mut bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let error = bridge.flush("stage-1").unwrap_err();
        match error {
            MountError::Remote {
                errno,
                recovery_path,
                current_version_id,
            } => {
                assert_eq!(errno, "ESTALE");
                assert_eq!(recovery_path.as_deref(), Some("/tmp/agent-drive-stage-1"));
                assert_eq!(current_version_id.as_deref(), Some("v-current"));
            }
            error => panic!("expected remote conflict, received {error:?}"),
        }
    }

    #[test]
    fn write_scope_matches_only_the_allowed_directory_tree() {
        let capabilities = MountCapabilities {
            read_only: false,
            write: true,
            delete: false,
            write_paths: vec!["/docs".into()],
            max_read_bytes: MAX_READ,
            max_write_bytes: MAX_WRITE,
            ops: Vec::new(),
        };
        assert!(capabilities.can_write_path("/docs"));
        assert!(capabilities.can_write_path("/docs/nested/file.txt"));
        assert!(!capabilities.can_write_path("/docs-archive/file.txt"));
        assert!(capabilities.can_change_directory("/"));
        assert!(capabilities.can_change_directory("/docs/nested"));
        assert!(!capabilities.can_change_directory("/archive"));
    }

    struct InterruptingReader {
        inner: std::io::Cursor<Vec<u8>>,
        interrupts: usize,
    }
    impl std::io::Read for InterruptingReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.interrupts > 0 {
                self.interrupts -= 1;
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "interrupted",
                ));
            }
            std::io::Read::read(&mut self.inner, buf)
        }
    }
    impl std::io::BufRead for InterruptingReader {
        fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
            if self.interrupts > 0 {
                self.interrupts -= 1;
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "interrupted",
                ));
            }
            std::io::BufRead::fill_buf(&mut self.inner)
        }
        fn consume(&mut self, amount: usize) {
            std::io::BufRead::consume(&mut self.inner, amount);
        }
    }
    struct FailingWriter;
    impl std::io::Write for FailingWriter {
        fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "bridge closed",
            ))
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    fn write_capabilities(max_write_bytes: usize, ops: &[&str]) -> MountCapabilities {
        MountCapabilities {
            read_only: false,
            write: true,
            delete: false,
            write_paths: vec!["/".into()],
            max_read_bytes: MAX_READ,
            max_write_bytes,
            ops: ops.iter().map(|op| (*op).to_owned()).collect(),
        }
    }
    fn staged_file_node(ino: u64, path: &str) -> Node {
        Node {
            ino,
            path: path.into(),
            name: path.rsplit('/').next().unwrap_or("").into(),
            kind: FileType::RegularFile,
            size: 0,
            mtime_ms: 0,
            version_id: Some("v1".into()),
            read_only: false,
            observed_at: Instant::now(),
            mode: 0o600,
            uid: 1000,
            gid: 1000,
        }
    }
    fn insert_file_node<R: BufRead + Send, W: Write + Send>(fs: &DriveFs<R, W>, node: &Node) {
        let mut state = fs.state.write().unwrap();
        state.nodes.insert(node.ino, node.clone());
        state.paths.insert(node.path.clone(), node.ino);
    }
    /// Register an open write handle carrying a staged overlay, the way
    /// `openWrite` leaves one in `state.handles`.
    fn insert_staged_handle<R: BufRead + Send, W: Write + Send>(
        fs: &DriveFs<R, W>,
        key: u64,
        handle_id: &str,
    ) {
        fs.state.write().unwrap().handles.insert(
            key,
            FileHandleState {
                node: staged_file_node(1_000_000 + key, "/staged-target"),
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: handle_id.into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: true,
                }),
            },
        );
    }
    fn sent_requests<R: BufRead + Send>(fs: &DriveFs<R, Vec<u8>>) -> Vec<serde_json::Value> {
        String::from_utf8(fs.bridge.lock().unwrap().writer.clone())
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
    /// A cursor in the mount bridge's contract shape: base64url JSON
    /// `{"k": sortKey, "b": bind}` as produced by `encodeCursor` for the
    /// path-sorted children listing.
    fn contract_listing_cursor(key: &str) -> String {
        use base64::Engine as _;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::json!({"k": key, "b": "0123456789abcdef"}).to_string(),
        )
    }

    #[test]
    fn bridge_retries_interrupted_fill_buf_then_returns_the_response() {
        let input = b"{\"id\":1,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n".to_vec();
        let reader = InterruptingReader {
            inner: std::io::Cursor::new(input),
            interrupts: 3,
        };
        let mut bridge = Bridge::new(reader, Vec::new());
        let page = bridge.list("/", None).unwrap();
        assert!(page.entries.is_empty());
        assert!(page.next_cursor.is_none());
    }

    #[test]
    fn bridge_poisons_the_stream_when_a_response_id_mismatches() {
        // A complete response whose id does not match the outstanding
        // request means the request/response pairing can never be trusted
        // again: the bridge must be poisoned so the next request is refused
        // locally instead of reading another misaligned frame.
        let input = concat!(
            "{\"id\":99,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n",
            "{\"id\":1,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n"
        );
        let mut bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        assert!(matches!(
            bridge.list("/", None),
            Err(MountError::InvalidResponse)
        ));
        assert!(matches!(bridge.list("/", None), Err(MountError::Poisoned)));
        assert_eq!(
            String::from_utf8(bridge.writer.clone())
                .unwrap()
                .lines()
                .count(),
            1,
            "the poisoned bridge must not transmit another request"
        );
    }

    #[test]
    fn bridge_ack_write_reports_the_staged_handle() {
        let input = "{\"id\":1,\"ok\":true}\n";
        let mut bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        bridge.ack_write("s1").unwrap();
        let requests: Vec<serde_json::Value> = String::from_utf8(bridge.writer.clone())
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["op"], "ackWrite");
        assert_eq!(requests[0]["handleId"], "s1");
    }

    #[test]
    fn bridge_drains_a_complete_oversized_response_before_the_next_request() {
        let pad = "x".repeat(MAX_CONTROL_LINE_BYTES);
        let oversized = format!("{{\"id\":1,\"ok\":true,\"pad\":\"{pad}\"}}\n");
        let valid = "{\"id\":2,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n";
        let input = format!("{oversized}{valid}").into_bytes();
        // A capacity larger than the whole input keeps the oversized frame's
        // newline inside a single fill_buf slice, as the drain path requires.
        let mut bridge = Bridge::new(
            BufReader::with_capacity(1 << 18, std::io::Cursor::new(input)),
            Vec::new(),
        );
        assert!(matches!(
            bridge.list("/", None),
            Err(MountError::InvalidResponse)
        ));
        let page = bridge.list("/", None).unwrap();
        assert!(page.entries.is_empty());
        assert!(page.next_cursor.is_none());
    }

    /// A reader whose stream ends in a partial oversized frame: it errors if
    /// `fill_buf` is ever called at end of input instead of reporting EOF, so
    /// a bridge that waited for the missing newline would fail differently.
    struct PartialFrameReader {
        inner: std::io::Cursor<Vec<u8>>,
    }
    impl std::io::Read for PartialFrameReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            std::io::Read::read(&mut self.inner, buf)
        }
    }
    impl std::io::BufRead for PartialFrameReader {
        fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
            let available = std::io::BufRead::fill_buf(&mut self.inner)?;
            if available.is_empty() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "fill_buf called after the partial oversized frame",
                ));
            }
            Ok(available)
        }
        fn consume(&mut self, amount: usize) {
            std::io::BufRead::consume(&mut self.inner, amount);
        }
    }

    #[test]
    fn bridge_poisons_the_stream_after_a_partial_oversized_response() {
        let pad = "x".repeat(MAX_CONTROL_LINE_BYTES);
        // No newline and no EOF: the oversized frame's end is not visible, so
        // the bridge must fail immediately rather than block for more bytes.
        let partial = format!("{{\"id\":1,\"ok\":true,\"pad\":\"{pad}\"}}");
        let mut bridge = Bridge::new(
            PartialFrameReader {
                inner: std::io::Cursor::new(partial.into_bytes()),
            },
            Vec::new(),
        );
        assert!(matches!(
            bridge.list("/", None),
            Err(MountError::InvalidResponse)
        ));
        assert!(matches!(bridge.list("/", None), Err(MountError::Poisoned)));
        let sent = String::from_utf8(bridge.writer.clone()).unwrap();
        assert_eq!(
            sent.lines().count(),
            1,
            "a poisoned bridge must never issue another request"
        );
        assert_eq!(
            bridge.reader.inner.position(),
            0,
            "the partial oversized frame must not be drained waiting for a newline"
        );
    }

    #[test]
    fn bridge_poisons_the_stream_when_writing_the_request_fails() {
        let mut bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            FailingWriter,
        );
        assert!(matches!(bridge.list("/", None), Err(MountError::Io(_))));
        assert!(matches!(bridge.list("/", None), Err(MountError::Poisoned)));
    }

    #[test]
    fn bridge_rejects_an_oversized_request_without_poisoning_the_stream() {
        let valid = "{\"id\":2,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n";
        let mut bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(valid.as_bytes().to_vec())),
            Vec::new(),
        );
        let long_path = format!("/{}", "a".repeat(MAX_CONTROL_LINE_BYTES));
        assert!(matches!(
            bridge.list(&long_path, None),
            Err(MountError::InvalidResponse)
        ));
        assert!(
            bridge.writer.is_empty(),
            "a request rejected before submission must not be written"
        );
        let page = bridge.list("/", None).unwrap();
        assert!(page.entries.is_empty());
    }

    #[test]
    fn capabilities_reject_zero_io_limits() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"capabilities\":{\"readOnly\":false,\"write\":true,\"delete\":false,\"writePaths\":[],\"maxReadBytes\":0,\"maxWriteBytes\":1048576,\"ops\":[\"read\"]}}\n",
            "{\"id\":2,\"ok\":true,\"capabilities\":{\"readOnly\":false,\"write\":true,\"delete\":false,\"writePaths\":[],\"maxReadBytes\":1048576,\"maxWriteBytes\":0,\"ops\":[\"read\"]}}\n"
        );
        let mut bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        assert!(matches!(
            bridge.capabilities(),
            Err(MountError::InvalidResponse)
        ));
        assert!(matches!(
            bridge.capabilities(),
            Err(MountError::InvalidResponse)
        ));
    }

    #[test]
    fn close_write_returns_the_remote_recovery_path() {
        let input = "{\"id\":1,\"ok\":true,\"recoveryPath\":\"/tmp/stage-9\"}\n";
        let mut bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        assert_eq!(
            bridge.close_write("stage-9").unwrap().as_deref(),
            Some("/tmp/stage-9")
        );
        let sent = String::from_utf8(bridge.writer).unwrap();
        let request: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
        assert_eq!(request["op"], "closeWrite");
        assert_eq!(request["handleId"], "stage-9");
    }

    #[test]
    fn setattr_truncate_failure_closes_the_temporary_handle_without_flushing() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-tmp\"}\n",
            "{\"id\":3,\"ok\":true,\"recoveryPath\":\"/tmp/stage-tmp\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &["openWrite", "write", "truncate", "flush", "release", "closeWrite"],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        assert_eq!(fs.setattr_node(INodeNo(2), Some(3), None).unwrap_err(), libc::EIO);
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["openWrite", "truncate", "closeWrite"]);
    }

    #[test]
    fn setattr_flush_failure_closes_the_temporary_handle_without_flushing() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":true,\"size\":3}\n",
            "{\"id\":3,\"ok\":false,\"errno\":\"ESTALE\",\"recoveryPath\":\"/tmp/stage-tmp\",\"currentVersionId\":\"v-remote\"}\n",
            "{\"id\":4,\"ok\":true,\"recoveryPath\":\"/tmp/stage-tmp\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &["openWrite", "write", "truncate", "flush", "release", "closeWrite"],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        assert_eq!(
            fs.setattr_node(INodeNo(2), Some(3), None).unwrap_err(),
            libc::ESTALE
        );
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["openWrite", "truncate", "flush", "closeWrite"]);
    }

    #[test]
    fn setattr_close_failure_still_retires_the_temporary_handle() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-tmp\"}\n",
            "{\"id\":3,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-tmp\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &["openWrite", "write", "truncate", "flush", "release", "closeWrite"],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        assert_eq!(fs.setattr_node(INodeNo(2), Some(3), None).unwrap_err(), libc::EIO);
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
    }

    #[test]
    fn setattr_release_failure_still_retires_the_temporary_handle() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":true,\"size\":3}\n",
            "{\"id\":3,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/docs/report.txt\"}}\n",
            "{\"id\":4,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-tmp\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &["openWrite", "write", "truncate", "flush", "release", "closeWrite"],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        assert_eq!(fs.setattr_node(INodeNo(2), Some(3), None).unwrap_err(), libc::EIO);
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["openWrite", "truncate", "flush", "release"]);
    }

    #[test]
    fn failed_stage_cleanup_retires_the_handle_and_reports_recovery() {
        let input = "{\"id\":1,\"ok\":true,\"recoveryPath\":\"/tmp/stage-9\"}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(MAX_WRITE, &["closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "stage-9".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: true,
                }),
            },
        );

        assert_eq!(
            fs.close_handle_without_flush(5).as_deref(),
            Some("/tmp/stage-9")
        );
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["closeWrite"]);
    }

    #[test]
    fn failed_stage_cleanup_preserves_a_prior_recovery_path() {
        // closeWrite succeeds without reporting a path; the recovery path an
        // earlier failed staged mutation recorded must not be dropped.
        let input = "{\"id\":1,\"ok\":true}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(MAX_WRITE, &["closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "stage-9".into(),
                    recovery_path: Some("/tmp/stage-prior".into()),
                    current_version_id: None,
                    dirty: true,
                }),
            },
        );

        assert_eq!(
            fs.close_handle_without_flush(5).as_deref(),
            Some("/tmp/stage-prior")
        );
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
    }

    #[test]
    fn failed_stage_cleanup_without_close_write_still_retires_the_handle() {
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let capabilities = write_capabilities(MAX_WRITE, &["write"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "stage-9".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: true,
                }),
            },
        );

        assert_eq!(fs.close_handle_without_flush(5), None);
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        assert!(
            fs.bridge.lock().unwrap().writer.is_empty(),
            "an unsupported closeWrite must not reach the bridge"
        );
    }

    #[test]
    fn kind_replacement_allocates_a_fresh_inode_and_survives_delayed_forget() {
        use serde_json::json;
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let file = fs
            .intern_entries(
                "/",
                vec![
                    serde_json::from_value(json!({
                        "name": "swap", "kind": "file", "size": 3, "mtimeMs": 1, "versionId": "v1"
                    }))
                    .unwrap(),
                ],
                None,
                true,
            )
            .0
            .remove(0);
        fs.note_lookup(file.ino);
        let directory = fs
            .intern_entries(
                "/",
                vec![
                    serde_json::from_value(json!({
                        "name": "swap", "kind": "directory", "size": 0, "mtimeMs": 2
                    }))
                    .unwrap(),
                ],
                None,
                true,
            )
            .0
            .remove(0);
        assert_ne!(directory.ino, file.ino);
        assert_eq!(directory.kind, FileType::Directory);
        assert_eq!(fs.state.read().unwrap().paths["/swap"], directory.ino);
        assert_eq!(
            fs.node(file.ino).unwrap().kind,
            FileType::RegularFile,
            "the replaced inode keeps its old kind for existing references"
        );
        // A delayed forget of the old inode must not remove the replacement.
        fs.state.write().unwrap().lookup_refs.remove(&file.ino);
        fs.prune_nodes([file.ino]);
        assert_eq!(fs.state.read().unwrap().paths["/swap"], directory.ino);
        assert!(fs.node(file.ino).is_none());
        assert!(fs.node(directory.ino).is_some());
        // Directory-to-file replacement gets the same treatment; keep a kernel
        // reference on the directory inode so it survives replacement pruning.
        fs.note_lookup(directory.ino);
        let replacement = fs
            .intern_entries(
                "/",
                vec![
                    serde_json::from_value(json!({
                        "name": "swap", "kind": "file", "size": 5, "mtimeMs": 3, "versionId": "v2"
                    }))
                    .unwrap(),
                ],
                None,
                true,
            )
            .0
            .remove(0);
        assert_ne!(replacement.ino, directory.ino);
        assert_eq!(replacement.kind, FileType::RegularFile);
        assert_eq!(fs.state.read().unwrap().paths["/swap"], replacement.ino);
        assert_eq!(fs.node(directory.ino).unwrap().kind, FileType::Directory);
    }

    #[test]
    fn duplicate_legacy_entries_resolve_deterministically() {
        use serde_json::json;
        let file_entry = || {
            serde_json::from_value(json!({
                "name": "dup", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"
            }))
            .unwrap()
        };
        let dir_entry = || {
            serde_json::from_value(json!({
                "name": "dup", "kind": "directory", "size": 0, "mtimeMs": 1
            }))
            .unwrap()
        };
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let children = fs
            .intern_entries("/", vec![file_entry(), dir_entry()], None, true)
            .0;
        assert_eq!(children.len(), 1);
        assert_eq!(children[0].kind, FileType::Directory);
        let paths = fs.state.read().unwrap().paths.clone();
        assert_eq!(paths.len(), 2, "only the winning duplicate keeps a path");
        assert!(paths.contains_key("/dup"));
    }

    #[test]
    fn missing_child_lookup_does_not_intern_every_listing_entry() {
        use serde_json::json;
        let mut wire = String::new();
        for page in 0..3 {
            let entries: Vec<_> = (0..50)
                .map(|index| {
                    json!({
                        "name": format!("f{}-{:02}", page, index),
                        "kind": "file",
                        "size": 1,
                        "mtimeMs": 1,
                        "versionId": format!("v{}-{}", page, index)
                    })
                })
                .collect();
            let response = json!({
                "id": page + 1,
                "ok": true,
                "entries": entries,
                "nextCursor": if page == 2 { serde_json::Value::Null } else { json!(format!("c{}", page + 1)) }
            });
            wire.push_str(&response.to_string());
            wire.push('\n');
        }
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        // The lookup name sorts after every listed entry, so the scan
        // cannot stop early on the listing's sort bound and must fetch all
        // three pages.
        assert!(fs.ensure_child("/", "g-absent").unwrap().is_none());
        let state = fs.state.read().unwrap();
        assert_eq!(
            state.nodes.len(),
            1,
            "a missing child must not retain every scanned listing entry"
        );
        assert_eq!(state.paths.len(), 1);
        assert_eq!(
            String::from_utf8(fs.bridge.lock().unwrap().writer.clone())
                .unwrap()
                .lines()
                .count(),
            3
        );
    }

    #[test]
    fn directory_scan_cache_is_bounded() {
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        for index in 0..MAX_DIR_CACHE_ENTRIES + 64 {
            fs.intern_entries(&format!("/dir-{index}"), Vec::new(), None, true);
        }
        let dirs = fs.state.read().unwrap().dirs.len();
        assert!(dirs <= MAX_DIR_CACHE_ENTRIES, "dirs cache grew to {dirs}");
    }

    #[test]
    fn write_data_chunks_at_the_negotiated_limit_and_reports_accepted_bytes() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":3,\"ok\":true,\"bytesWritten\":2}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["write"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/f.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "s1".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: false,
                }),
            },
        );
        let data = vec![7u8; 10];
        assert_eq!(fs.write_data(5, 0, &data).unwrap(), 10);
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[0]["offset"], 0);
        assert_eq!(requests[1]["offset"], 4);
        assert_eq!(requests[2]["offset"], 8);
        for (request, expected) in requests.iter().zip([4usize, 4, 2]) {
            assert_eq!(
                STANDARD
                    .decode(request["data"].as_str().unwrap())
                    .unwrap()
                    .len(),
                expected
            );
        }
        let state = fs.state.read().unwrap();
        assert_eq!(state.handles[&5].node.size, 10);
        assert!(state.handles[&5].staged.as_ref().unwrap().dirty);
    }

    #[test]
    fn write_data_returns_accepted_bytes_on_a_short_bridge_write() {
        let input = "{\"id\":1,\"ok\":true,\"bytesWritten\":3}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["write"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/f.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "s1".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: false,
                }),
            },
        );
        assert_eq!(fs.write_data(5, 0, &[7u8; 10]).unwrap(), 3);
        assert_eq!(sent_requests(&fs).len(), 1);
        assert_eq!(fs.state.read().unwrap().handles[&5].node.size, 3);
    }

    #[test]
    fn write_data_retires_the_stage_without_flushing_when_a_later_chunk_fails() {
        // An existing 10-byte staged file, a write at offset 2: the first
        // chunk is accepted, the second fails with unknown outcome. The stage
        // must be closed without flushing — never truncated — so the
        // preexisting suffix and the uncertain chunk stay recoverable.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-9\"}\n",
            "{\"id\":3,\"ok\":true,\"recoveryPath\":\"/tmp/stage-9\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["write", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let mut node = staged_file_node(2, "/docs/f.txt");
        node.size = 10;
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "s1".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: false,
                }),
            },
        );
        // The accepted prefix is reported as a short write.
        assert_eq!(fs.write_data(5, 2, &[7u8; 10]).unwrap(), 4);
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 3);
        let ops: Vec<_> = requests
            .iter()
            .map(|request| request["op"].as_str().unwrap())
            .collect();
        assert_eq!(ops, ["write", "write", "closeWrite"]);
        assert!(
            !ops.contains(&"truncate"),
            "a failed chunk must never shrink the staged file"
        );
        assert_eq!(requests[0]["offset"], 2);
        assert_eq!(requests[1]["offset"], 6);
        assert!(fs.state.read().unwrap().handles.is_empty());
    }

    #[test]
    fn write_data_keeps_the_stage_when_local_validation_rejects_before_send() {
        // offset + chunk exceeds MAX_SAFE_INTEGER, so Bridge::write rejects
        // the request locally before anything is transmitted. The staged
        // handle must survive: a later valid write and flush still succeed
        // and no closeWrite is issued for bytes that never left.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":2,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/docs/f.txt\"}}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["write", "flush", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/f.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "s1".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: false,
                }),
            },
        );

        assert_eq!(
            fs.write_data(5, MAX_SAFE_INTEGER, &[7u8; 4]),
            Err(libc::EIO)
        );
        assert!(
            sent_requests(&fs).is_empty(),
            "a locally rejected chunk must not transmit a request"
        );
        {
            let state = fs.state.read().unwrap();
            let handle = state
                .handles
                .get(&5)
                .expect("pre-send rejection must preserve the staged handle");
            assert!(!handle.staged.as_ref().unwrap().dirty);
            assert_eq!(handle.node.size, 0);
        }

        assert_eq!(fs.write_data(5, 0, &[9u8; 4]).unwrap(), 4);
        fs.flush_stage(5).unwrap();
        let requests = sent_requests(&fs);
        let ops: Vec<_> = requests
            .iter()
            .map(|request| request["op"].as_str().unwrap())
            .collect();
        assert_eq!(ops, ["write", "flush"]);
    }

    #[test]
    fn write_data_retires_the_handle_when_the_no_flush_close_fails() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-9\"}\n",
            "{\"id\":3,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-9\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["write", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/f.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "s1".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: false,
                }),
            },
        );
        // Even when the no-flush close fails, the local handle is retired and
        // the accepted prefix is still reported.
        assert_eq!(fs.write_data(5, 0, &[7u8; 10]).unwrap(), 4);
        assert!(fs.state.read().unwrap().handles.is_empty());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["write", "write", "closeWrite"]);
    }

    #[test]
    fn write_data_retires_the_handle_when_the_first_chunk_fails() {
        // A bridge failure on the very first chunk is just as ambiguous: the
        // staged file may hold bytes FUSE never acknowledged. The handle must
        // still be retired through closeWrite — never flushed, released, or
        // truncated — the original errno returned, and the recovery path the
        // close reports retained by the staged-cleanup diagnostic.
        let input = concat!(
            "{\"id\":1,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-first\"}\n",
            "{\"id\":2,\"ok\":true,\"recoveryPath\":\"/tmp/stage-first\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["write", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/f.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            5,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "s1".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: false,
                }),
            },
        );
        assert_eq!(fs.write_data(5, 0, &[7u8; 10]).unwrap_err(), libc::EIO);
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 2);
        let ops: Vec<_> = requests
            .iter()
            .map(|request| request["op"].as_str().unwrap())
            .collect();
        assert_eq!(ops, ["write", "closeWrite"]);
        assert_eq!(requests[1]["handleId"], "s1");
        assert!(fs.state.read().unwrap().handles.is_empty());
    }

    #[test]
    fn truncate_stage_retires_a_dirty_handle_when_the_truncate_outcome_is_ambiguous() {
        // A dirty staged handle whose truncate request fails after
        // transmission: the bridge may have applied the truncate, so the
        // handle must close without flushing and the stage stay recoverable
        // — no later flush, write, or release can publish the uncertain
        // truncate.
        let input = concat!(
            "{\"id\":1,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-9\"}\n",
            "{\"id\":2,\"ok\":true,\"recoveryPath\":\"/tmp/stage-9\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["truncate", "write", "flush", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        assert!(fs.state.read().unwrap().handles[&5].staged.as_ref().unwrap().dirty);

        assert_eq!(fs.truncate_stage(5, 3).map(|_| ()), Err(libc::EIO));
        let requests = sent_requests(&fs);
        let ops: Vec<_> = requests
            .iter()
            .map(|request| request["op"].as_str().unwrap())
            .collect();
        assert_eq!(ops, ["truncate", "closeWrite"]);
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert_eq!(fs.flush_stage(5).map(|_| ()), Err(libc::EBADF));
        assert_eq!(fs.write_data(5, 0, &[7u8; 4]).map(|_| ()), Err(libc::EBADF));
    }

    #[test]
    fn truncate_stage_retires_the_handle_when_the_bridge_reports_a_mismatched_size() {
        // An ok response carrying a size other than the requested one means
        // the bridge applied something inconsistent: the staged bytes are
        // ambiguous and the handle must be quarantined like any failed
        // staged mutation.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"size\":7}\n",
            "{\"id\":2,\"ok\":true,\"recoveryPath\":\"/tmp/stage-9\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["truncate", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");

        assert_eq!(fs.truncate_stage(5, 3).map(|_| ()), Err(libc::EIO));
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["truncate", "closeWrite"]);
        assert!(fs.state.read().unwrap().handles.is_empty());
    }

    #[test]
    fn truncate_stage_keeps_the_handle_when_the_bridge_definitively_rejects() {
        // EINVAL is a pre-apply validation rejection: the staged file was
        // never truncated, so the handle must stay publishable and a later
        // write plus flush still succeeds.
        let input = concat!(
            "{\"id\":1,\"ok\":false,\"errno\":\"EINVAL\"}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":3,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/staged-target\"}}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["truncate", "write", "flush", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");

        assert_eq!(fs.truncate_stage(5, 3).map(|_| ()), Err(libc::EINVAL));
        assert!(fs.state.read().unwrap().handles.contains_key(&5));
        assert_eq!(fs.write_data(5, 0, &[7u8; 4]).unwrap(), 4);
        fs.flush_stage(5).unwrap();
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["truncate", "write", "flush"]);
        assert_eq!(
            fs.state.read().unwrap().handles[&5].node.version_id.as_deref(),
            Some("v2")
        );
    }

    #[test]
    fn truncate_stage_keeps_the_handle_when_the_bridge_is_already_poisoned() {
        // A poisoned bridge refuses the request before anything is sent, so
        // the truncate cannot have been applied and the handle survives.
        let input = "{\"id\":1,\"ok\":true,\"entries\":[]";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["truncate", "list", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        assert!(matches!(
            fs.bridge.lock().unwrap().list("/", None),
            Err(MountError::InvalidResponse)
        ));
        assert!(fs.bridge.lock().unwrap().poisoned);

        assert_eq!(fs.truncate_stage(5, 3).map(|_| ()), Err(libc::EIO));
        assert!(fs.state.read().unwrap().handles.contains_key(&5));
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["list"], "a poisoned bridge transmits nothing");
    }

    #[test]
    fn acknowledge_stage_write_reports_ack_write_only_with_the_capability() {
        // The acknowledgement is what lets the writeback publish staged
        // bytes: it must reach the bridge only for a staged handle, and
        // only when the negotiated capabilities include the operation.
        let input = "{\"id\":1,\"ok\":true}\n{\"id\":2,\"ok\":true}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(4, &["write", "ackWrite"]),
            true,
        );
        insert_staged_handle(&fs, 5, "s1");
        fs.acknowledge_stage_write(5);
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["op"], "ackWrite");
        assert_eq!(requests[0]["handleId"], "s1");

        // Without the capability the acknowledgement is skipped: the
        // durable record stays unacknowledged and recovery remains
        // conservative rather than publishing unconfirmed bytes.
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(4, &["write"]),
            true,
        );
        insert_staged_handle(&fs, 5, "s1");
        fs.acknowledge_stage_write(5);
        assert!(sent_requests(&fs).is_empty());

        // A read handle carries no staged overlay, so there is nothing to
        // acknowledge even when the capability is present.
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(4, &["write", "ackWrite"]),
            true,
        );
        fs.acknowledge_stage_write(5);
        assert!(sent_requests(&fs).is_empty());
    }

    #[test]
    fn read_data_chunks_at_the_negotiated_limit() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"data\":\"AQIDBA==\"}\n",
            "{\"id\":2,\"ok\":true,\"data\":\"BQYHCA==\"}\n",
            "{\"id\":3,\"ok\":true,\"data\":\"CQo=\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = MountCapabilities {
            max_read_bytes: 4,
            ops: vec!["read".into()],
            ..write_capabilities(MAX_WRITE, &[])
        };
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/f.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            6,
            FileHandleState {
                node,
                writable: false,
                readable: true,
                staged: None,
            },
        );
        let expected: Vec<u8> = (1u8..=10).collect();
        assert_eq!(fs.read_data(6, 0, 10).unwrap(), expected);
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[0]["offset"], 0);
        assert_eq!(requests[0]["size"], 4);
        assert_eq!(requests[1]["offset"], 4);
        assert_eq!(requests[2]["offset"], 8);
        assert_eq!(requests[2]["size"], 2);
    }

    #[test]
    fn read_data_stops_at_staged_eof() {
        let input = "{\"id\":1,\"ok\":true,\"data\":\"AQIDBA==\",\"eof\":true}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = MountCapabilities {
            max_read_bytes: 4,
            ops: vec!["readStaged".into()],
            ..write_capabilities(MAX_WRITE, &[])
        };
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/f.txt");
        insert_file_node(&fs, &node);
        fs.state.write().unwrap().handles.insert(
            6,
            FileHandleState {
                node,
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "s1".into(),
                    recovery_path: None,
                    current_version_id: None,
                    dirty: true,
                }),
            },
        );
        assert_eq!(fs.read_data(6, 0, 10).unwrap(), vec![1, 2, 3, 4]);
        assert_eq!(sent_requests(&fs).len(), 1);
    }

    #[test]
    fn renamed_version_id_never_reuses_the_source_version() {
        let with_version = serde_json::json!({"versionId": "dest-v2", "size": 9});
        assert_eq!(
            renamed_version_id(Some(&with_version)),
            (Some("dest-v2".into()), false)
        );
        // A missing destination versionId is stale metadata even when the
        // rename did not overwrite an existing destination; the source
        // version is never reused as fresh metadata.
        assert_eq!(renamed_version_id(None), (None, true));
        let without_version = serde_json::json!({"size": 9});
        assert_eq!(renamed_version_id(Some(&without_version)), (None, true));
        // Malformed version ids are not trusted.
        let bad_version = serde_json::json!({"versionId": ""});
        assert_eq!(renamed_version_id(Some(&bad_version)), (None, true));
    }

    #[test]
    fn bridge_poisons_when_an_unterminated_frame_reaches_the_exact_limit() {
        // Exactly MAX_CONTROL_LINE_BYTES with no newline: the frame is already
        // oversized, so the bridge must fail without consuming or blocking.
        let partial = vec![b'x'; MAX_CONTROL_LINE_BYTES];
        let mut bridge = Bridge::new(
            PartialFrameReader {
                inner: std::io::Cursor::new(partial),
            },
            Vec::new(),
        );
        assert!(matches!(
            bridge.capabilities(),
            Err(MountError::InvalidResponse)
        ));
        assert!(matches!(bridge.capabilities(), Err(MountError::Poisoned)));
        assert_eq!(
            bridge.reader.inner.position(),
            0,
            "an unterminated frame at the limit must not be drained"
        );
        assert_eq!(
            String::from_utf8(bridge.writer.clone())
                .unwrap()
                .lines()
                .count(),
            1,
            "a poisoned bridge must never issue another request"
        );
    }

    #[test]
    fn capabilities_permits_a_zero_write_limit_only_for_read_only_bridges() {
        let read_only = "{\"id\":1,\"ok\":true,\"capabilities\":{\"readOnly\":true,\"write\":false,\"delete\":false,\"writePaths\":[],\"maxReadBytes\":1048576,\"maxWriteBytes\":0,\"ops\":[\"read\"]}}\n";
        let mut bridge = Bridge::new(BufReader::new(read_only.as_bytes()), Vec::new());
        let capabilities = bridge.capabilities().unwrap();
        assert!(!capabilities.write);
        assert_eq!(capabilities.max_write_bytes, 0);

        let writable = "{\"id\":2,\"ok\":true,\"capabilities\":{\"readOnly\":false,\"write\":true,\"delete\":false,\"writePaths\":[],\"maxReadBytes\":1048576,\"maxWriteBytes\":0,\"ops\":[\"write\"]}}\n";
        let mut bridge = Bridge::new(BufReader::new(writable.as_bytes()), Vec::new());
        assert!(matches!(
            bridge.capabilities(),
            Err(MountError::InvalidResponse)
        ));

        let zero_read = "{\"id\":3,\"ok\":true,\"capabilities\":{\"readOnly\":true,\"write\":false,\"delete\":false,\"writePaths\":[],\"maxReadBytes\":0,\"maxWriteBytes\":0,\"ops\":[\"read\"]}}\n";
        let mut bridge = Bridge::new(BufReader::new(zero_read.as_bytes()), Vec::new());
        assert!(matches!(
            bridge.capabilities(),
            Err(MountError::InvalidResponse)
        ));
    }

    #[test]
    fn duplicate_names_across_listing_pages_resolve_to_the_directory() {
        // Page order one: the file arrives first, the directory on a later
        // page; the directory must still win.
        let wire = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c1\"}\n",
            "{\"id\":2,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"directory\",\"size\":0,\"mtimeMs\":1}],\"nextCursor\":null}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let node = fs.ensure_child("/", "dup").unwrap().unwrap();
        assert_eq!(node.kind, FileType::Directory);
        assert_eq!(node.path, "/dup");

        // Page order two: the directory arrives first and wins immediately.
        let wire = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"directory\",\"size\":0,\"mtimeMs\":1}],\"nextCursor\":\"c1\"}\n",
            "{\"id\":2,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":null}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let node = fs.ensure_child("/", "dup").unwrap().unwrap();
        assert_eq!(node.kind, FileType::Directory);
    }

    #[test]
    fn lookup_stops_scanning_pages_once_the_listing_passes_the_target() {
        // The listing is key-ordered — "{path}/{name}" for files and
        // "{path}/{name}/" for directories — so once a scanned page contains
        // an entry sorting past "/dup/", no later page can still hold a
        // same-named directory and the file match is final.
        let wire = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"a.txt\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"},{\"name\":\"dup\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c1\"}\n",
            "{\"id\":2,\"ok\":true,\"entries\":[{\"name\":\"dup0\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"},{\"name\":\"dup1\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c2\"}\n",
            "{\"id\":3,\"ok\":true,\"entries\":[{\"name\":\"dup2\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":null}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let node = fs.ensure_child("/", "dup").unwrap().unwrap();
        assert_eq!(node.kind, FileType::RegularFile);
        assert_eq!(node.name, "dup");
        assert_eq!(
            sent_requests(&fs).len(),
            2,
            "the scan must stop once the listing passes the directory slot"
        );
    }

    #[test]
    fn lookup_does_not_stop_before_a_same_named_directory_on_a_later_page() {
        // "dup.txt" sorts before the directory slot "/dup/" ('.' < '/'), so
        // its presence must not end the scan: the directory arriving on
        // page 3 still wins over the file match from page 1.
        let wire = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c1\"}\n",
            "{\"id\":2,\"ok\":true,\"entries\":[{\"name\":\"dup.txt\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c2\"}\n",
            "{\"id\":3,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"directory\",\"size\":0,\"mtimeMs\":1}],\"nextCursor\":null}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let node = fs.ensure_child("/", "dup").unwrap().unwrap();
        assert_eq!(node.kind, FileType::Directory);
        assert_eq!(sent_requests(&fs).len(), 3);
    }

    #[test]
    fn lookup_rescans_from_the_start_after_a_partial_shared_scan() {
        use serde_json::json;
        // "aaa" finds its directory on page 1 and returns, leaving the
        // shared scan mid-listing with its cursor at "/dup" — the last sort
        // key of that page. "dup's" file sits on the same first page but
        // was never interned for this name, and the cursor cannot prove the
        // earlier pages lack it (the key is not below "/dup"), so the only
        // safe continuation is a fresh scan from page one: pages 1-3 are
        // fetched again before the sort bound can settle the file match.
        let cursor_c1 = contract_listing_cursor("/dup");
        let cursor_c2 = contract_listing_cursor("/dup.txt");
        let page1_entries = || {
            json!([
                {"name": "aaa", "kind": "directory", "size": 0, "mtimeMs": 1},
                {"name": "dup", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"}
            ])
        };
        let responses = [
            json!({
                "id": 1, "ok": true,
                "entries": page1_entries(),
                "nextCursor": cursor_c1.as_str()
            })
            .to_string(),
            json!({
                "id": 2, "ok": true,
                "entries": page1_entries(),
                "nextCursor": cursor_c1.as_str()
            })
            .to_string(),
            json!({
                "id": 3, "ok": true,
                "entries": [
                    {"name": "dup.txt", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"}
                ],
                "nextCursor": cursor_c2.as_str()
            })
            .to_string(),
            json!({
                "id": 4, "ok": true,
                "entries": [
                    {"name": "dup0", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"}
                ],
                "nextCursor": null
            })
            .to_string(),
        ]
        .join("\n")
            + "\n";
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(responses.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let first = fs.ensure_child("/", "aaa").unwrap().unwrap();
        assert_eq!(first.kind, FileType::Directory);
        assert_eq!(sent_requests(&fs).len(), 1);

        let node = fs.ensure_child("/", "dup").unwrap().unwrap();
        assert_eq!(node.kind, FileType::RegularFile);
        assert_eq!(node.name, "dup");
        assert_eq!(
            sent_requests(&fs).len(),
            4,
            "the unsafe shared cursor must restart the scan from page one"
        );
    }

    #[test]
    fn lookup_consults_the_staged_overlay_before_reporting_enoent() {
        // The sort-bound exit can stop before the listing's final page,
        // where the bridge appends staged-only files. On a writable mount
        // the staged overlay must be consulted before ENOENT: here the
        // stat answer carries the staged version id.
        let wire = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"zzz\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c1\"}\n",
            "{\"id\":2,\"ok\":true,\"entry\":{\"name\":\"new.txt\",\"kind\":\"file\",\"size\":3,\"mtimeMs\":1,\"versionId\":\"staged:h1\"}}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(8, &["list", "stat", "write", "ackWrite"]),
            true,
        );
        let node = fs.ensure_child("/", "new.txt").unwrap().unwrap();
        assert_eq!(node.kind, FileType::RegularFile);
        assert_eq!(node.version_id.as_deref(), Some("staged:h1"));
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 2, "the overlay check is a single stat");
        assert_eq!(requests[0]["op"], "list");
        assert_eq!(requests[1]["op"], "stat");
        assert_eq!(requests[1]["path"], "/new.txt");
    }

    #[test]
    fn lookup_reports_enoent_when_neither_listing_nor_staged_overlay_has_the_name() {
        let wire = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"zzz\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c1\"}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"ENOENT\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(8, &["list", "stat", "write", "ackWrite"]),
            true,
        );
        assert!(fs.ensure_child("/", "new.txt").unwrap().is_none());
        let requests = sent_requests(&fs);
        assert_eq!(
            requests
                .iter()
                .map(|request| request["op"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["list", "stat"]
        );
    }

    #[test]
    fn lookup_skips_the_staged_overlay_on_a_read_only_mount() {
        // A read-only mount can hold no staged write sessions, so the
        // overlay check is skipped entirely and the listing scan's verdict
        // stands on its own.
        let wire = "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"zzz\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c1\"}\n";
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert!(fs.ensure_child("/", "new.txt").unwrap().is_none());
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["op"], "list");
    }

    #[test]
    fn lookup_restarts_the_shared_scan_when_earlier_pages_could_hold_the_target() {
        // A shared scan another lookup advanced to just below the page cap
        // skipped pages this name was never interned from. Its cursor key
        // "/zzz" sorts past "/aaa", so those pages could still hold the
        // target: the only safe continuation is a fresh scan from page one.
        let wire = "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"aaa\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":null}\n";
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        {
            let now = Instant::now();
            fs.state.write().unwrap().dirs.insert(
                "/".into(),
                DirCache {
                    cursor: Some(contract_listing_cursor("/zzz")),
                    cursors: CursorRing::new(),
                    pages: MAX_LIST_PAGES - 1,
                    exhausted: false,
                    started_at: now,
                    fetched_at: now,
                    scan_dirs: HashSet::new(),
                    scan_dirs_saturated: false,
                },
            );
        }
        let node = fs.ensure_child("/", "aaa").unwrap().unwrap();
        assert_eq!(node.name, "aaa");
        assert_eq!(node.kind, FileType::RegularFile);
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 1, "the restarted scan begins at page one");
        assert!(requests[0].get("cursor").is_none());
    }

    #[test]
    fn lookup_resumes_the_shared_scan_when_earlier_pages_cannot_hold_the_target() {
        // The shared scan's cursor key "/a0" sorts before "/mmm": every
        // skipped page holds only names below the target, so coverage is
        // proven and the scan may continue from the shared cursor — and
        // the sort bound still applies to the resumed scan.
        let wire = "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"nnn\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c1\"}\n";
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let cursor = contract_listing_cursor("/a0");
        {
            let now = Instant::now();
            fs.state.write().unwrap().dirs.insert(
                "/".into(),
                DirCache {
                    cursor: Some(cursor.clone()),
                    cursors: CursorRing::new(),
                    pages: 1,
                    exhausted: false,
                    started_at: now,
                    fetched_at: now,
                    scan_dirs: HashSet::new(),
                    scan_dirs_saturated: false,
                },
            );
        }
        // "nnn" sorts past the "/mmm/" directory bound, so the proven
        // coverage lets the scan stop after this single resumed page.
        assert!(fs.ensure_child("/", "mmm").unwrap().is_none());
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 1, "the safe resume needs no restart");
        assert_eq!(
            requests[0]["cursor"].as_str().unwrap(),
            cursor,
            "the safe resume continues from the shared cursor"
        );
    }

    #[test]
    fn compatible_listing_pages_keep_directory_precedence_over_a_later_file() {
        use serde_json::json;
        // Paged readdir scans share the authoritative listing: a directory
        // interned on an earlier page must not be demoted when a same-named
        // file arrives on a later compatible page — the same precedence
        // within-page ordering and ensure_child already enforce.
        let dup_entry = |kind: &str| {
            if kind == "directory" {
                "{\"name\":\"dup\",\"kind\":\"directory\",\"size\":0,\"mtimeMs\":1}"
            } else {
                "{\"name\":\"dup\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}"
            }
        };
        for (first, second) in [("directory", "file"), ("file", "directory")] {
            let wire = format!(
                "{{\"id\":1,\"ok\":true,\"entries\":[{}],\"nextCursor\":\"c1\"}}\n\
                 {{\"id\":2,\"ok\":true,\"entries\":[{}],\"nextCursor\":null}}\n",
                dup_entry(first),
                dup_entry(second)
            );
            let bridge = Bridge::new(
                BufReader::new(std::io::Cursor::new(wire.into_bytes())),
                Vec::new(),
            );
            let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
                libc::getegid()
            });
            fs.state.write().unwrap().directory_handles.insert(
                8,
                DirectoryHandleState {
                    ino: ROOT_INO,
                    path: "/".into(),
                    page_start: 0,
                    page: Vec::new(),
                    next_cursor: None,
                    cursors: CursorRing::new(),
                    pages: 0,
                    exhausted: false,
                    started: false,
                },
            );
            fs.load_directory_page(FileHandle(8), 0).unwrap();
            // Pin whatever "/dup" resolved to on page 1 the way an active
            // lookup would: once page 2 rotates the handle's item window,
            // an unreferenced node is pruned and its path mapping retired.
            let pinned = fs.state.read().unwrap().paths["/dup"];
            fs.note_lookup(pinned);
            fs.load_directory_page(FileHandle(8), 1).unwrap();
            let (directory_ino, file_entry) = {
                let state = fs.state.read().unwrap();
                let ino = state.paths["/dup"];
                assert_eq!(
                    state.nodes[&ino].kind,
                    FileType::Directory,
                    "{first} then {second}: /dup must remain a directory"
                );
                (
                    ino,
                    serde_json::from_value(json!({
                        "name": "dup", "kind": "file", "size": 2, "mtimeMs": 2,
                        "versionId": "v2"
                    }))
                    .unwrap(),
                )
            };
            // A later cursorless scan is a new epoch: the directory it
            // observed is now stale, so a same-named file replaces the
            // mapping through a fresh inode. Pin the directory the way a
            // live lookup would so the retired inode stays visible to the
            // delayed-forget assertions below.
            fs.note_lookup(directory_ino);
            let replacement = fs
                .intern_entries("/", vec![file_entry], None, true)
                .0
                .remove(0);
            assert_eq!(replacement.kind, FileType::RegularFile);
            assert_ne!(replacement.ino, directory_ino);
            let state = fs.state.read().unwrap();
            assert_eq!(state.paths["/dup"], replacement.ino);
            assert_eq!(state.nodes[&directory_ino].kind, FileType::Directory);
        }
    }

    #[test]
    fn paged_directory_precedence_survives_inode_eviction() {
        // Page 1 interns directory "dup"; page 2 rotates the readdir
        // window, evicting and pruning its inode before page 3's
        // same-named file arrives. The same-scan precedence must not
        // depend on the node surviving in `paths`: the file row is
        // dropped, and a fresh lookup still resolves the directory
        // authoritatively.
        let wire = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"directory\",\"size\":0,\"mtimeMs\":1}],\"nextCursor\":\"c1\"}\n",
            "{\"id\":2,\"ok\":true,\"entries\":[{\"name\":\"mid\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":\"c2\"}\n",
            "{\"id\":3,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v2\"}],\"nextCursor\":null}\n",
            "{\"id\":4,\"ok\":true,\"entries\":[{\"name\":\"dup\",\"kind\":\"directory\",\"size\":0,\"mtimeMs\":1}],\"nextCursor\":\"c1\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        fs.state.write().unwrap().directory_handles.insert(
            8,
            DirectoryHandleState {
                ino: ROOT_INO,
                path: "/".into(),
                page_start: 0,
                page: Vec::new(),
                next_cursor: None,
                cursors: CursorRing::new(),
                pages: 0,
                exhausted: false,
                started: false,
            },
        );
        fs.load_directory_page(FileHandle(8), 0).unwrap();
        // Deliberately no note_lookup: the directory inode is unreferenced,
        // so page 2's rotation prunes it and retires the "/dup" path
        // mapping before page 3's same-named file arrives.
        fs.load_directory_page(FileHandle(8), 1).unwrap();
        fs.load_directory_page(FileHandle(8), 2).unwrap();
        {
            let state = fs.state.read().unwrap();
            let mapped = state
                .paths
                .get("/dup")
                .map(|ino| state.nodes[ino].kind);
            assert_ne!(
                mapped,
                Some(FileType::RegularFile),
                "the later same-scan file claimed /dup after the directory inode was pruned"
            );
            assert!(
                state.dirs["/"].scan_dirs.contains("dup"),
                "the scan epoch lost the directory name"
            );
        }
        let node = fs.ensure_child("/", "dup").unwrap().unwrap();
        assert_eq!(node.kind, FileType::Directory);
        assert_eq!(sent_requests(&fs).len(), 4);
    }

    #[test]
    fn insert_node_allocates_a_fresh_inode_for_an_opposite_kind_stale_path() {
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        // File to directory: a stale file mapping must not be mutated.
        let file = staged_file_node(100, "/swap");
        insert_file_node(&fs, &file);
        let mut directory = file.clone();
        directory.ino = 0;
        directory.kind = FileType::Directory;
        directory.version_id = None;
        let inserted = fs.insert_node(directory);
        assert_ne!(inserted.ino, file.ino);
        assert_eq!(fs.state.read().unwrap().paths["/swap"], inserted.ino);
        assert_eq!(fs.node(file.ino).unwrap().kind, FileType::RegularFile);
        // Directory to file gets the same treatment.
        let mut replacement = inserted.clone();
        replacement.ino = 0;
        replacement.kind = FileType::RegularFile;
        replacement.version_id = Some("v9".into());
        let inserted = fs.insert_node(replacement);
        assert_ne!(inserted.ino, file.ino);
        let state = fs.state.read().unwrap();
        assert_eq!(state.paths["/swap"], inserted.ino);
        assert_eq!(state.nodes[&inserted.ino].kind, FileType::RegularFile);
        assert!(state.nodes.values().any(|node| node.kind == FileType::Directory));
    }

    #[test]
    fn failed_list_scans_keep_the_directory_cache_bounded() {
        let mut wire = String::new();
        for index in 1..=(MAX_DIR_CACHE_ENTRIES + 64) {
            wire.push_str(&format!("{{\"id\":{index},\"ok\":false,\"errno\":\"EIO\"}}\n"));
        }
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        for index in 0..MAX_DIR_CACHE_ENTRIES + 64 {
            assert_eq!(
                fs.ensure_child(&format!("/dir-{index}"), "x").unwrap_err(),
                libc::EIO
            );
        }
        let dirs = fs.state.read().unwrap().dirs.len();
        assert!(dirs <= MAX_DIR_CACHE_ENTRIES, "dirs cache grew to {dirs}");
    }
}
