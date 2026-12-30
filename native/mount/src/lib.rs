use base64::{Engine as _, engine::general_purpose::STANDARD};
use fuser::{
    Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, KernelConfig,
    LockOwner, OpenAccMode, OpenFlags, Owner, RenameFlags, ReplyAttr, ReplyCreate, ReplyData,
    ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyWrite, Request, TimeOrNow, WriteFlags,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::{BufRead, Write},
    sync::{Arc, Mutex, RwLock, TryLockError},
    time::{Duration, Instant, UNIX_EPOCH},
};

mod status;
pub use status::{MountStatus, StatusSocketFile, bind_status_socket, serve_status};

const TTL: Duration = Duration::from_secs(1);
pub const MAX_READ: usize = 1024 * 1024;
pub const MAX_WRITE: usize = 1024 * 1024;
/// The bridge's staged-file size cap (`MOUNT_FILE_MAX_BYTES` in
/// packages/agent-drive/src/mount-writeback.ts). A write whose end offset
/// stays inside it passes the bridge's own pre-apply check, so an EFBIG for
/// such a chunk can only come from the staging filesystem after part of the
/// chunk was applied; one that crosses it is the bridge's rejection before
/// anything was staged.
const MAX_STAGED_FILE_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const MAX_CONTROL_LINE_BYTES: usize = 64 * 1024;
const MAX_DATA_LINE_BYTES: usize = 1536 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const HELPER_PROTOCOL_REVISION: u64 = 2;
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

/// Whether a FUSE reply is known to have reached the kernel. The
/// vendored fuser patch exposes the reply channel's send result
/// (`ReplyWrite::written_result`, `ReplyCreate::created_result`,
/// `ReplyAttr::attr_result`): `Ok` means the reply bytes were written
/// to `/dev/fuse`, `Err` means delivery failed. Only `Delivered` may
/// acknowledge a staged write; `Failed` leaves the durable record
/// unacknowledged for recovery. No later kernel request proves an
/// earlier reply completed — requests and replies share the
/// `/dev/fuse` fd but the kernel reads replies asynchronously, so a
/// subsequent request arriving says nothing about the prior reply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReplyOutcome {
    Delivered,
    Failed,
}

/// Maps a checked reply send to the acknowledgement outcome.
fn reply_delivery(result: std::io::Result<()>) -> ReplyOutcome {
    match result {
        Ok(()) => ReplyOutcome::Delivered,
        Err(_) => ReplyOutcome::Failed,
    }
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
    /// The bridge's `stat` is a direct filesystem lookup of one name (a
    /// live workspace's no-follow POSIX stat): the name has exactly one
    /// kind, and names the listing hides answer ENOENT or EINVAL. Lookups
    /// then stat instead of scanning the parent listing. Cloud listings
    /// can hold a file and a directory under one name, so they never set it.
    #[serde(default)]
    pub lookup_by_stat: bool,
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
            lookup_by_stat: false,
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
struct RecoverWritebackResponse {
    committed: Vec<String>,
    #[serde(default)]
    pending: Vec<String>,
    conflicts: Vec<String>,
    /// The reply was full: ask again for the remaining paths.
    more: bool,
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

/// A failed publish attempt: its errno, and whether the failure proves
/// nothing was published.
#[derive(Clone, Copy, Debug)]
struct PublishFailure {
    errno: i32,
    refused: bool,
}

/// Text from the bridge or the drive (paths, handle ids, error text) made
/// safe for one stderr line: control characters and bidirectional overrides
/// become visible escapes, and everything else is kept as is.
pub fn diagnostic_text(text: &str) -> String {
    let mut shown = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\n' => shown.push_str("\\n"),
            '\r' => shown.push_str("\\r"),
            '\t' => shown.push_str("\\t"),
            '\u{0}'..='\u{1f}'
            | '\u{7f}'..='\u{9f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => shown.push_str(&format!("\\u{:04x}", ch as u32)),
            _ => shown.push(ch),
        }
    }
    shown
}

fn retained_recovery_message(path: &str) -> String {
    format!(
        "agent-drive-mount: staged write retained for recovery at {}",
        diagnostic_text(path)
    )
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
        // Revision 2: a temporary truncate acknowledges its kernel reply
        // before flushing. Bridges that require that order refuse older
        // helpers here, before anything is mounted or staged.
        let response = self.request(
            "capabilities",
            serde_json::json!({ "revision": HELPER_PROTOCOL_REVISION }),
        )?;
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

    /// Retry the uploads of staged files whose handles are closed.
    fn recover_writeback(&mut self) -> Result<RecoverWritebackResponse, MountError> {
        let response = self.request("recoverWriteback", serde_json::json!({}))?;
        Ok(serde_json::from_value(response.body)?)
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
    /// By default the writeback quarantines uncommitted edits for manual
    /// recovery; `automatic_recovery` asks it to leave acknowledged edits
    /// eligible for automatic recovery instead, which the writeback honors
    /// only when its durable journal proves the acknowledgement. Bridges
    /// that predate the field ignore it and quarantine.
    /// `detached_close` marks the normal last close of a detached stage,
    /// whose confirmed-deleted bytes POSIX discards; older bridges ignore
    /// the value and keep the recovery copy.
    pub fn close_write(
        &mut self,
        handle_id: &str,
        automatic_recovery: bool,
        detached_close: bool,
    ) -> Result<Option<String>, MountError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            handle_id: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            recovery: Option<&'static str>,
        }
        let recovery = if detached_close {
            Some("detached")
        } else {
            automatic_recovery.then_some("automatic")
        };
        let response = self.request(
            "closeWrite",
            Args {
                handle_id,
                recovery,
            },
        )?;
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
    /// Set when a file claim was dropped only because the saturated name
    /// bound could not prove directory precedence. The listing is then
    /// provably incomplete, so operations on this directory must fail
    /// explicitly rather than report a silently truncated result.
    scan_dirs_dropped_files: bool,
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
    /// Whether `recovery_path` was recorded by a failed staged mutation (as
    /// opposed to the location returned by the open). A no-flush close that
    /// reports nothing retained discards the stage, but a path a failure
    /// already recorded names a stage the writeback kept, so it must still
    /// be reported.
    recovery_path_recorded: bool,
    current_version_id: Option<String>,
    dirty: bool,
    /// Set when the file's name was removed while this handle stayed open
    /// (an `unlink`, or a rename that overwrote the path). POSIX keeps
    /// such writes invisible: the bytes must never be published back to
    /// the removed path, so every publish path refuses and the close
    /// quarantines them for manual recovery instead.
    detached: bool,
}
/// The modification time of a change made through this mount.
fn now_ms() -> i64 {
    let since_epoch = std::time::SystemTime::now().duration_since(UNIX_EPOCH);
    since_epoch.map_or(0, |elapsed| elapsed.as_millis() as i64)
}
struct State {
    nodes: HashMap<u64, Node>,
    paths: HashMap<String, u64>,
    dirs: HashMap<String, DirCache>,
    next_ino: u64,
    handles: HashMap<u64, FileHandleState>,
    /// Per staged file handle: the inode attributes of the last committed
    /// version, restored when the handle's unpublished edits are
    /// quarantined. A version id of `None` marks a file created through
    /// the handle that was never committed.
    committed_attrs: HashMap<u64, Node>,
    /// Staged file handles that may have published bytes `committed_attrs`
    /// does not describe: a request failed after the bridge could have
    /// flushed the stage, and its reply does not say. Readers then keep the
    /// attributes from their own open. The value says it was an unlink.
    publish_unknown: HashMap<u64, bool>,
    /// Inodes whose cached attributes may not match the remote file after
    /// a publish with an unknown outcome. Inode attribute reads refresh
    /// them from a listing (or fail) instead of serving the cache.
    unsettled: HashSet<u64>,
    /// Paths whose staged edits were retained locally instead of being
    /// uploaded; the value says whether a remote change caused it (a
    /// conflict). An entry outlives its handle and goes away when a retry on
    /// that handle or `recover_closed_writes` publishes the edits, or when
    /// the staged file is replaced or deleted.
    unsaved: BTreeMap<String, bool>,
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
    list_lock: Arc<Mutex<()>>,
    /// Per-file-handle locks serializing every kernel operation on a file
    /// handle, so an `ackWrite` can never overtake the write it confirms
    /// and no flush or release can act between a mutation and its
    /// disposition. Entries are created by `reserve_file_handle` and
    /// dropped with their handle in `remove_handle`.
    ack_locks: Arc<Mutex<HashMap<u64, Arc<Mutex<()>>>>>,
    capabilities: Arc<MountCapabilities>,
    read_write: bool,
    allow_other: bool,
    uid: u32,
    gid: u32,
}
/// A second handle on the same mount: every field is shared or constant.
/// Written out because a derive would require `R: Clone` and `W: Clone`.
impl<R: BufRead + Send, W: Write + Send> Clone for DriveFs<R, W> {
    fn clone(&self) -> Self {
        Self {
            bridge: self.bridge.clone(),
            state: self.state.clone(),
            list_lock: self.list_lock.clone(),
            ack_locks: self.ack_locks.clone(),
            capabilities: self.capabilities.clone(),
            read_write: self.read_write,
            allow_other: self.allow_other,
            uid: self.uid,
            gid: self.gid,
        }
    }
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
                committed_attrs: HashMap::new(),
                publish_unknown: HashMap::new(),
                unsettled: HashSet::new(),
                unsaved: BTreeMap::new(),
                directory_handles: HashMap::new(),
                lookup_refs: HashMap::new(),
                next_handle: 1,
            })),
            list_lock: Arc::new(Mutex::new(())),
            ack_locks: Arc::new(Mutex::new(HashMap::new())),
            capabilities: Arc::new(capabilities),
            read_write,
            allow_other: false,
            uid,
            gid,
        }
    }
    /// For a mount made with `allow_other`: the kernel then forwards requests
    /// from every user, so this filesystem limits them to root and the owner.
    pub fn with_allow_other(mut self, allow_other: bool) -> Self {
        self.allow_other = allow_other;
        self
    }
    /// Whether a request from `uid` may proceed. Without `allow_other` the
    /// kernel and fuser already limit requests to the mounting user. A request
    /// without a uid is refused. Operations on an already open handle (read,
    /// write, flush, release) skip this check, as fuser's own does: access was
    /// decided at open, and the kernel may send them from another process.
    fn access_allowed(&self, uid: Option<u32>) -> bool {
        !self.allow_other || uid.is_some_and(|uid| uid == 0 || uid == self.uid)
    }
    /// Current upload state. Never waits for a bridge request in progress.
    pub fn status(&self) -> MountStatus {
        let degraded = match self.bridge.try_lock() {
            Ok(bridge) => bridge.poisoned,
            Err(TryLockError::WouldBlock) => false,
            Err(TryLockError::Poisoned(_)) => true,
        };
        let state = self.state.read().unwrap();
        let is_conflict = |path: &str| state.unsaved.get(path) == Some(&true);
        let pending: HashSet<&str> = state
            .handles
            .values()
            .filter(|handle| handle.staged.as_ref().is_some_and(|stage| stage.dirty))
            .map(|handle| handle.node.path.as_str())
            .chain(state.unsaved.keys().map(String::as_str))
            .filter(|path| !is_conflict(path))
            .collect();
        MountStatus {
            mount_health: if degraded { "degraded" } else { "mounted" },
            pending_uploads: pending.len(),
            conflicts: state
                .unsaved
                .iter()
                .filter(|(_, conflict)| **conflict)
                .map(|(path, _)| path.clone())
                .collect(),
        }
    }
    /// Publish every open staged file, as an fsync of each would, waiting for
    /// writes in progress, then retry the failed uploads of closed files.
    /// Failures stay visible in the returned status.
    pub fn flush_all(&self) -> MountStatus {
        let staged: Vec<u64> = self
            .state
            .read()
            .unwrap()
            .handles
            .iter()
            .filter(|(_, handle)| handle.staged.is_some())
            .map(|(fh, _)| *fh)
            .collect();
        for fh in staged {
            let _ = self.flush_handle(fh);
        }
        self.recover_closed_writes();
        self.status()
    }
    /// Ask the bridge to publish edits whose handles are already closed.
    pub fn recover_closed_writes(&self) {
        if !self.read_write || !self.capabilities.supports("recoverWriteback") {
            return;
        }
        loop {
            // The bridge stays locked while the result is recorded, so a later
            // failure on the same path cannot be cleared by this older success.
            let mut bridge = self.bridge.lock().unwrap();
            let Ok(recovered) = bridge.recover_writeback() else {
                return;
            };
            let mut state = self.state.write().unwrap();
            for path in &recovered.committed {
                state.unsaved.remove(path);
            }
            for path in &recovered.pending {
                state.unsaved.entry(path.clone()).or_insert(false);
            }
            for path in &recovered.conflicts {
                state.unsaved.insert(path.clone(), true);
            }
            if !recovered.more {
                return;
            }
        }
    }
    /// Remember that `fh`'s staged edits stay local for now.
    fn record_unsaved(&self, fh: u64, conflict: bool) {
        let mut guard = self.state.write().unwrap();
        let state = &mut *guard;
        if let Some(handle) = state.handles.get(&fh) {
            *state
                .unsaved
                .entry(handle.node.path.clone())
                .or_insert(false) |= conflict;
        }
    }
    /// The bridge reports a changed remote version as ESTALE.
    fn is_conflict(error: &MountError) -> bool {
        matches!(error, MountError::Remote { errno, .. } if errno == "ESTALE")
    }
    /// Test seam for handles registered directly in `state.handles`:
    /// production lock entries are created only by `reserve_file_handle`.
    #[cfg(test)]
    fn ack_lock(&self, fh: u64) -> Arc<Mutex<()>> {
        self.ack_locks
            .lock()
            .unwrap()
            .entry(fh)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
    /// Allocate a file handle number together with its acknowledgement
    /// lock. A lock entry exists only from this allocation until
    /// `remove_handle` (or a failed open) retires the number, and numbers
    /// are never reused, so a stale fh can neither create a second lock
    /// for a live handle nor remove one.
    fn reserve_file_handle(&self) -> (u64, Arc<Mutex<()>>) {
        let fh = {
            let mut state = self.state.write().unwrap();
            let fh = state.next_handle;
            state.next_handle = state.next_handle.saturating_add(1);
            fh
        };
        let serial = Arc::new(Mutex::new(()));
        self.ack_locks.lock().unwrap().insert(fh, serial.clone());
        (fh, serial)
    }
    /// Run `f` holding `fh`'s acknowledgement lock, or return `None` when
    /// the handle is not registered. Every kernel operation on an existing
    /// file handle — write, size setattr, flush, fsync, release — goes
    /// through here, so none can interleave with another's mutation, reply,
    /// acknowledgement, and disposition. Registration is checked after
    /// locking, closing the race with a retirement that finished while
    /// this call waited. The caller must not already hold an ack lock, and
    /// `f` must not take one; `f` may take the listing lock (ack, then
    /// listing — the order every path uses).
    fn with_live_handle<T>(&self, fh: u64, f: impl FnOnce() -> T) -> Option<T> {
        let serial = self.ack_locks.lock().unwrap().get(&fh).cloned()?;
        let _guard = serial.lock().unwrap();
        if !self.state.read().unwrap().handles.contains_key(&fh) {
            return None;
        }
        Some(f())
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
                "EINPROGRESS" => libc::EINPROGRESS,
                _ => libc::EIO,
            },
            MountError::InvalidPath => libc::EINVAL,
            _ => libc::EIO,
        }
    }
    fn valid_path(path: &str) -> bool {
        path == "/"
            || (path.starts_with('/')
                // The API counts UTF-16 units, so a long non-Latin path is valid.
                && path.encode_utf16().count() <= 1024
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
        if self.capabilities.lookup_by_stat && self.capabilities.supports("stat") {
            return self.stat_child(&full_path, name);
        }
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
                        scan_dirs_dropped_files: false,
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
                        scan_dirs_dropped_files: false,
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
                            scan_dirs_dropped_files: false,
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
            // Directory precedence is a scan-epoch property in both
            // directions: the name filter keeps only lookup candidates,
            // so a directory colliding with a file this epoch already
            // claimed would never reach intern_entries and the stale
            // file would keep the path. Pull those colliding directories
            // into the intern set; intern_entries' own epoch rules decide
            // whether they may claim it.
            let mut intern_set: Vec<Entry> = page
                .entries
                .iter()
                .filter(|entry| entry.name == name)
                .cloned()
                .collect();
            {
                let state = self.state.read().unwrap();
                if let Some(cache) = state.dirs.get(path) {
                    let started_at = cache.started_at;
                    for entry in page.entries.iter() {
                        if entry.kind != "directory" || entry.name == name {
                            continue;
                        }
                        let child_path = if path == "/" {
                            format!("/{}", entry.name)
                        } else {
                            format!("{path}/{}", entry.name)
                        };
                        let same_epoch_file = state
                            .paths
                            .get(&child_path)
                            .and_then(|ino| state.nodes.get(ino))
                            .is_some_and(|node| {
                                node.kind == FileType::RegularFile
                                    && node.observed_at >= started_at
                            });
                        if same_epoch_file {
                            intern_set.push(entry.clone());
                        }
                    }
                }
            }
            let (nodes, _) =
                self.intern_entries(path, intern_set, cursor.as_deref(), true);
            let found = nodes.into_iter().find(|node| node.name == name);
            let ambiguous_drop = {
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
                cache.scan_dirs_dropped_files
            };
            if ambiguous_drop {
                return Err(libc::EIO);
            }
            match found {
                Some(node) if node.kind == FileType::Directory => return Ok(Some(node)),
                Some(node) => file_fallback = Some(node),
                None => {}
            }
            // The sort-bound exit is only sound when the listing's own
            // cursor proves canonical path order: contract cursors carry
            // the sort key, while opaque cursors — live-workspace sorts
            // raw names — leave the order unproven, so the scan must run
            // until the target or exhaustion instead.
            let sort_order_proven = page
                .next_cursor
                .as_deref()
                .and_then(decode_listing_cursor)
                .is_some_and(|decoded| decoded.time.is_none());
            // Once the scan has covered every earlier page and this page
            // reaches past the directory slot, the file match is proven:
            // no later page can still hold a same-named directory.
            if prefix_covered && past_target && sort_order_proven {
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
        // A detached stage's dirty journal record still answers the bridge
        // stat; the removed name must not resolve through it.
        if Self::staged_version_detached(&self.state.read().unwrap().handles, &entry.version_id) {
            return Ok(None);
        }
        Ok(self
            .stat_node(full_path, name, entry)
            .map(|node| self.insert_node(node)))
    }
    /// The node a bridge `stat` entry describes, before it has an inode.
    fn stat_node(&self, full_path: &str, name: &str, entry: StatEntry) -> Option<Node> {
        let kind = match entry.kind.as_str() {
            "directory" => FileType::Directory,
            "file" if entry.version_id.is_some() => FileType::RegularFile,
            _ => return None,
        };
        let read_only = kind == FileType::Directory || !self.can_write_path(full_path);
        Some(Node {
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
        })
    }
    /// Look up one name on a bridge whose `stat` is a direct filesystem
    /// lookup (`lookup_by_stat`). Unlike a cloud listing, the name has one
    /// kind and no listing order to prove, so a cold name costs one stat
    /// and no listing pages. A fresh cached node answers without a request,
    /// as does a file whose current state the remote stat cannot see yet:
    /// a staged view, an open handle's unpublished edits, or a file created
    /// here and still open uncommitted.
    fn stat_child(&self, full_path: &str, name: &str) -> Result<Option<Node>, i32> {
        // Names a listing could never intern (a backslash, or a path past
        // the length bound) do not exist on the mount.
        if !Self::valid_path(full_path) {
            return Ok(None);
        }
        let previous = {
            let state = self.state.read().unwrap();
            let cached = state
                .paths
                .get(full_path)
                .and_then(|ino| state.nodes.get(ino));
            if let Some(node) = cached {
                // A detached stage (its name was removed) is not local
                // namespace state even though its handle is live.
                let detached = Self::staged_version_detached(&state.handles, &node.version_id);
                let fresh =
                    node.observed_at.elapsed() < TTL && !state.unsettled.contains(&node.ino);
                let local = !detached
                    && (Self::staged_version_live(&state.handles, &node.version_id)
                        || state.handles.values().any(|handle| {
                            handle.node.ino == node.ino
                                && handle
                                    .staged
                                    .as_ref()
                                    .is_some_and(|stage| stage.dirty || node.version_id.is_none())
                        }));
                if fresh || local {
                    return Ok(Some(node.clone()));
                }
            }
            cached.map(|node| node.ino)
        };
        let entry = match self.bridge.lock().unwrap().stat(full_path) {
            Ok(Some(entry)) => entry,
            Ok(None) => return Ok(None),
            // The path is valid, so EINVAL means the name is a symlink,
            // a hard-linked or a special file, which the listing hides.
            Err(MountError::Remote { ref errno, .. }) if errno == "EINVAL" => return Ok(None),
            Err(error) => return Err(Self::errno(error)),
        };
        // The writeback still reports a dirty staged record for a detached
        // stage (writes through the surviving descriptor); the removed name
        // must not resolve through it.
        if Self::staged_version_detached(&self.state.read().unwrap().handles, &entry.version_id) {
            return Ok(None);
        }
        let Some(node) = self.stat_node(full_path, name, entry) else {
            return Ok(None);
        };
        // insert_node reuses the inode only for the same kind; a kind
        // change gets a fresh inode, and the old one keeps its handles
        // until it can be pruned.
        let node = self.insert_node(node);
        self.state.write().unwrap().unsettled.remove(&node.ino);
        if let Some(old) = previous.filter(|old| *old != node.ino) {
            self.prune_nodes([old]);
        }
        Ok(Some(node))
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
    /// Whether a `staged:<handleId>` version belongs to a detached stage:
    /// the writeback still reports the file (post-detachment writes keep
    /// the journal record dirty), but its name was removed, so the entry
    /// is not part of the namespace and must never resolve by name.
    fn staged_version_detached(
        handles: &HashMap<u64, FileHandleState>,
        version: &Option<String>,
    ) -> bool {
        version
            .as_deref()
            .and_then(|id| id.strip_prefix(STAGED_VERSION_PREFIX))
            .is_some_and(|handle_id| {
                handles.values().any(|handle| {
                    handle.staged.as_ref().is_some_and(|staged| {
                        staged.handle_id == handle_id && staged.detached
                    })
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
                scan_dirs_dropped_files: false,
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
                cache.scan_dirs_dropped_files = false;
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
                // The kernel fails a whole readdir (EIO) on a dirent name
                // over NAME_MAX, and a NUL can never be a path component.
                || entry.name.len() > 255
                || entry.name.contains('\0')
            {
                continue;
            }
            let child_path = if path == "/" {
                format!("/{name}", name = entry.name)
            } else {
                format!("{path}/{name}", name = entry.name)
            };
            if !Self::valid_path(&child_path) {
                continue;
            }
            let kind = match entry.kind.as_str() {
                "file" if entry.version_id.is_some() => FileType::RegularFile,
                "directory" => FileType::Directory,
                _ => continue,
            };
            // A staged entry whose write handle was detached from its path
            // (the name was removed while the handle stayed open) is not part
            // of the namespace: the writeback still reports the dirty journal
            // record, but publishing it is forbidden and the name must stay
            // gone. Skip it before the duplicate fold so a same-named
            // committed entry on the page still interns normally.
            if kind == FileType::RegularFile
                && Self::staged_version_detached(&state.handles, &entry.version_id)
            {
                continue;
            }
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
                            // This compatible page is an authoritative
                            // observation, so an unsettled inode is settled.
                            state.unsettled.remove(&existing_ino);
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
                // the scan cannot prove precedence: dropping the file
                // would silently lose the entry, so record the ambiguity
                // and let the caller fail the operation explicitly.
                if kind == FileType::RegularFile {
                    // `Some(false)` is a proven directory precedence drop;
                    // `Some(true)` is an ambiguous drop the saturated name
                    // bound could not prove, which callers must surface.
                    let drop_reason = state.dirs.get(path).and_then(|cache| {
                        if cache.scan_dirs.contains(entry.name.as_str()) {
                            Some(false)
                        } else if cache.scan_dirs_saturated {
                            Some(true)
                        } else {
                            None
                        }
                    });
                    if let Some(ambiguous) = drop_reason {
                        if ambiguous {
                            if let Some(cache) = state.dirs.get_mut(path) {
                                cache.scan_dirs_dropped_files = true;
                            }
                        }
                        continue;
                    }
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
            // A saturated directory-name epoch that could not prove a
            // file's precedence makes the listing provably incomplete;
            // fail explicitly rather than return a silently truncated page.
            // Only pages continuing that scan can drop files: a divergent
            // page interns every row (as detached shadows where needed) and
            // must not fail on another scan's ambiguity while its shadows
            // are owned by no handle.
            if compatible
                && self
                    .state
                    .read()
                    .unwrap()
                    .dirs
                    .get(&current.path)
                    .is_some_and(|cache| cache.scan_dirs_dropped_files)
            {
                return Err(libc::EIO);
            }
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
    /// Attributes for getattr and attribute-only setattr: an open handle's
    /// own view, otherwise the inode's.
    fn attributes_for(&self, ino: u64, fh: Option<u64>) -> Result<Node, i32> {
        let handle_view = fh.and_then(|fh| {
            let state = self.state.read().unwrap();
            let mut node = state.handles.get(&fh)?.node.clone();
            // A reader of a live stage reads its writer's bytes.
            let stage = node.version_id.as_deref().and_then(|id| id.strip_prefix(STAGED_VERSION_PREFIX));
            let writer = state.handles.values().find(|handle| {
                stage.is_some() && handle.staged.as_ref().map(|own| own.handle_id.as_str()) == stage
            });
            if let Some(writer) = writer {
                (node.size, node.mtime_ms) = (writer.node.size, writer.node.mtime_ms);
            }
            Some(node)
        });
        match handle_view {
            Some(node) => Ok(node),
            None => self.inode_attributes(ino),
        }
    }
    /// An inode's attributes. An unsettled inode — one whose last publish
    /// had an unknown outcome — is first refreshed from its parent
    /// listing: the refresh error is returned when it cannot run, and
    /// ESTALE when the path no longer resolves to this inode, so stale
    /// cached attributes are never reported as current.
    fn inode_attributes(&self, ino: u64) -> Result<Node, i32> {
        let node = self.node(ino).ok_or(libc::ENOENT)?;
        if !self.state.read().unwrap().unsettled.contains(&ino) {
            return Ok(node);
        }
        let (parent, name) = match node.path.rsplit_once('/') {
            Some(("", name)) => ("/", name),
            Some((parent, name)) => (parent, name),
            None => return Err(libc::ESTALE),
        };
        match self.ensure_child(parent, name)? {
            Some(found) if found.ino == ino => {
                self.state.write().unwrap().unsettled.remove(&ino);
                Ok(found)
            }
            _ => Err(libc::ESTALE),
        }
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
                state.unsettled.remove(&ino);
            }
        }
    }
    fn open_write_handle(
        &self,
        node: Node,
        readable: bool,
        writable: bool,
        initially_dirty: bool,
        reserved_fh: Option<u64>,
    ) -> Result<u64, i32> {
        let fh = reserved_fh.unwrap_or_else(|| self.reserve_file_handle().0);
        let result = self.open_write_handle_inner(node, readable, writable, initially_dirty, fh);
        if result.is_err() {
            // A reserved fh whose open failed never registers a handle,
            // so `remove_handle` will never retire its acknowledgement
            // lock; drop it here or every failed open leaks a map entry.
            self.ack_locks.lock().unwrap().remove(&fh);
        }
        result
    }
    /// The local checks an openWrite must pass before anything is sent.
    fn check_open_write(&self, node: &Node) -> Result<(), i32> {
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
        Ok(())
    }
    fn open_write_handle_inner(
        &self,
        mut node: Node,
        readable: bool,
        writable: bool,
        initially_dirty: bool,
        fh: u64,
    ) -> Result<u64, i32> {
        self.check_open_write(&node)?;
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
        state.committed_attrs.insert(fh, node.clone());
        state.handles.insert(
            fh,
            FileHandleState {
                node,
                writable,
                readable,
                staged: Some(StagedFile {
                    handle_id: opened.handle_id,
                    recovery_path: opened.recovery_path,
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: initially_dirty,
                    detached: false,
                }),
            },
        );
        Ok(fh)
    }
    /// The `staged:<handleId>` version of `node` while a local writer holds
    /// edits, or a new file, it has not published. A reader opened now must
    /// see those bytes, not the last committed version. A newer remote
    /// version that a listing already installed keeps precedence.
    fn unpublished_version(&self, node: &Node) -> Option<String> {
        let state = self.state.read().unwrap();
        let writers = state.handles.iter().filter(|(_, handle)| handle.node.ino == node.ino);
        writers
            .filter_map(|(fh, handle)| Some((*fh, handle.staged.as_ref()?)))
            .find(|(fh, stage)| {
                stage.dirty && !stage.detached && Self::cached_node_is_handles(&state, *fh, node)
            })
            .map(|(_, stage)| format!("{STAGED_VERSION_PREFIX}{}", stage.handle_id))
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
                    stage.recovery_path_recorded = true;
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
        // A reader of unpublished edits reads the stage itself while its
        // writer is open; `remove_handle` then moves it to what was published.
        let stage = version
            .strip_prefix(STAGED_VERSION_PREFIX)
            .filter(|_| Self::staged_version_live(&self.state.read().unwrap().handles, &handle.node.version_id));
        let mut bridge = self.bridge.lock().unwrap();
        while data.len() < target {
            let want = chunk.min(target - data.len());
            let position = offset + data.len() as u64;
            let read = match stage {
                Some(stage) => bridge.read_staged(stage, position, want).map(|(bytes, _)| bytes),
                None => bridge.read(&path, version, position, want),
            };
            match read {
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
        // End offset of the chunk that failed, for the EFBIG classification:
        // only a chunk crossing the bridge's cap is rejected before staging.
        let mut failed_end = position;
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
                        failed_end = position.saturating_add(want as u64);
                        bridge_error = Some(error);
                        break;
                    }
                }
            }
        }
        if let Some(error) = bridge_error {
            // A chunk the bridge refused before applying it (an invalid
            // request, an unknown handle, or an over-limit write) or that a
            // poisoned bridge refused before sending leaves the staged file
            // exactly as the earlier acknowledged mutations left it: nothing
            // is ambiguous, so the handle stays publishable and only this
            // write fails — matching truncate_stage's definitive rejections.
            // Any other failure may have applied the failed chunk, and the
            // staged file may hold bytes FUSE never acknowledged, including
            // a preexisting suffix beyond the write: retire the handle
            // without flushing so no later flush, release, or remount can
            // publish uncertain bytes; every local byte, including the
            // suffix, stays available at the recovery path.
            let definitive = match &error {
                MountError::Poisoned => true,
                MountError::Remote { errno, .. } => {
                    errno == "EINVAL"
                        || errno == "EBADF"
                        // EFBIG is only the bridge's pre-apply cap check when
                        // this chunk crosses MOUNT_FILE_MAX_BYTES. Inside the
                        // cap the staging filesystem can raise EFBIG after a
                        // partial write (a file-size limit truncates the
                        // chunk), leaving ambiguous bytes in the stage; that
                        // must retire the handle like any other I/O failure.
                        || (errno == "EFBIG" && failed_end > MAX_STAGED_FILE_BYTES)
                }
                _ => false,
            };
            if !definitive {
                self.update_recovery_path(fh, &error);
                self.close_handle_without_flush(fh);
            }
            if written == 0 {
                return Err(Self::errno(error));
            }
        }
        if written > 0 {
            let mut state = self.state.write().unwrap();
            if let Some(current) = state.handles.get_mut(&fh) {
                current.node.size = current.node.size.max(position);
                current.node.mtime_ms = now_ms();
                current.node.observed_at = Instant::now();
                if let Some(stage) = current.staged.as_mut() {
                    stage.dirty = true;
                }
                let updated = current.node.clone();
                Self::publish_handle_view(&mut state, fh, updated);
            }
        }
        Ok(written)
    }
    /// Whether the cached inode still shows this handle's own view — its
    /// last committed version or its staged overlay — rather than a newer
    /// observation a listing or lookup installed since. A handle with no
    /// recorded committed attributes has nothing to compare and keeps the
    /// handle's view authoritative.
    fn cached_node_is_handles(state: &State, fh: u64, cached: &Node) -> bool {
        let Some(committed) = state.committed_attrs.get(&fh) else {
            return true;
        };
        let staged = state
            .handles
            .get(&fh)
            .and_then(|handle| handle.staged.as_ref())
            .map(|stage| format!("{STAGED_VERSION_PREFIX}{}", stage.handle_id));
        committed.version_id == cached.version_id
            || (staged.is_some() && cached.version_id == staged)
    }
    /// Show a staged mutation's attributes on the shared inode unless a
    /// newer observation already replaced the handle's view there.
    fn publish_handle_view(state: &mut State, fh: u64, updated: Node) {
        let view: &State = state;
        let ours = view
            .nodes
            .get(&updated.ino)
            .is_none_or(|cached| Self::cached_node_is_handles(view, fh, cached));
        if ours {
            state.nodes.insert(updated.ino, updated);
        }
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
        self.acknowledge_stage_write_with_outcome(fh, ReplyOutcome::Delivered);
    }
    /// Test seam for the reply-outcome gate: production handlers map the
    /// checked reply send onto `Delivered`/`Failed`.
    #[cfg(test)]
    fn acknowledge_stage_write_with_outcome(&self, fh: u64, outcome: ReplyOutcome) {
        let serial = self.ack_lock(fh);
        let _guard = serial.lock().unwrap();
        self.acknowledge_stage_write_locked(fh, outcome);
    }
    /// The acknowledgement itself; the caller must hold `ack_lock(fh)`.
    /// It is sent only when `outcome` proves the kernel received the
    /// reply just sent — anything else leaves the durable record
    /// conservative, never publishable early.
    fn acknowledge_stage_write_locked(&self, fh: u64, outcome: ReplyOutcome) {
        if outcome != ReplyOutcome::Delivered || !self.capabilities.supports("ackWrite") {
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
    /// Disposition for a staged mutation once its kernel reply's delivery
    /// outcome is known. The caller must hold `ack_lock(fh)`. A failed
    /// send means the kernel never confirmed the mutation's acceptance,
    /// so the handle is closed without flushing: the staged copy is
    /// quarantined for recovery and the fh retired, which keeps every
    /// later flush, release, or mutation from publishing or extending
    /// bytes whose delivery was never proven.
    fn staged_mutation_reply_locked(&self, fh: u64, outcome: ReplyOutcome) {
        match outcome {
            ReplyOutcome::Delivered => self.acknowledge_stage_write_locked(fh, outcome),
            ReplyOutcome::Failed => {
                self.close_handle_without_flush(fh);
            }
        }
    }
    /// Test seam for the reply-outcome disposition: production handlers
    /// map the checked reply send onto `Delivered`/`Failed`.
    #[cfg(test)]
    fn staged_mutation_reply_with_outcome(&self, fh: u64, outcome: ReplyOutcome) {
        let serial = self.ack_lock(fh);
        let _guard = serial.lock().unwrap();
        self.staged_mutation_reply_locked(fh, outcome);
    }
    fn flush_stage(&self, fh: u64) -> Result<(), i32> {
        self.flush_stage_outcome(fh).map_err(|failure| failure.errno)
    }
    /// Flush a staged handle; a failure says whether it proves nothing was
    /// published.
    fn flush_stage_outcome(&self, fh: u64) -> Result<(), PublishFailure> {
        let refused = |errno| PublishFailure {
            errno,
            refused: true,
        };
        let _listing = self.list_lock.lock().unwrap();
        let handle = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .cloned()
            .ok_or(refused(libc::EBADF))?;
        let Some(stage) = handle.staged else {
            return Ok(());
        };
        if stage.detached {
            // The name was removed while the handle stayed open: POSIX keeps
            // such writes invisible, so they are never published back to the
            // removed path. The edits stay staged until the close quarantines
            // them for manual recovery.
            return Ok(());
        }
        if !stage.dirty {
            return Ok(());
        }
        if !self.capabilities.supports("flush") {
            return Err(refused(libc::EROFS));
        }
        let result = self.bridge.lock().unwrap().flush(&stage.handle_id);
        // The bridge reported a commit, but not one this handle can use.
        let committed_unusable = |errno| PublishFailure {
            errno,
            refused: false,
        };
        match result {
            Ok(version)
                if version.id.is_empty()
                    || version.id.len() > 256
                    || !Self::valid_path(&version.path)
                    || version.path != handle.node.path =>
            {
                self.state.write().unwrap().publish_unknown.entry(fh).or_insert(false);
                Err(committed_unusable(libc::EIO))
            }
            Ok(version) => {
                let mut state = self.state.write().unwrap();
                let updated = {
                    let Some(current) = state.handles.get_mut(&fh) else {
                        return Err(committed_unusable(libc::EBADF));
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
                state.committed_attrs.insert(fh, updated.1.clone());
                state.publish_unknown.remove(&fh);
                state.unsettled.remove(&updated.1.ino);
                state.unsaved.remove(&updated.1.path);
                state.nodes.insert(updated.1.ino, updated.1);
                Ok(())
            }
            Err(error) => {
                self.update_recovery_path(fh, &error);
                self.record_unsaved(fh, Self::is_conflict(&error));
                let refused = Self::publish_refused(&error);
                if !refused {
                    self.state.write().unwrap().publish_unknown.entry(fh).or_insert(false);
                }
                Err(PublishFailure {
                    errno: Self::errno(error),
                    refused,
                })
            }
        }
    }
    fn remove_handle(&self, fh: u64) -> Option<u64> {
        // Unregister the handle before its ack lock: a resolver that finds
        // the lock entry gone must also find the handle gone.
        let released = {
            let mut state = self.state.write().unwrap();
            let unknown = state.publish_unknown.remove(&fh);
            let committed = state.committed_attrs.remove(&fh).filter(|_| unknown.is_none());
            state.handles.remove(&fh).map(|closed| {
                // Readers of this stage continue from the version it last
                // published; its session is gone once the handle is. The
                // bridge itself resolves the last version of a stage that is
                // detached or whose newest edits were not published.
                if let Some(stage) = closed.staged.filter(|stage| !stage.detached) {
                    let staged = Some(format!("{STAGED_VERSION_PREFIX}{}", stage.handle_id));
                    let published = if stage.dirty { committed.as_ref() } else { Some(&closed.node) };
                    for reader in state.handles.values_mut() {
                        if let Some(published) = published.filter(|_| reader.node.version_id == staged) {
                            reader.node.size = published.size;
                            reader.node.mtime_ms = published.mtime_ms;
                            if !stage.dirty && published.version_id.is_some() {
                                reader.node.version_id = published.version_id.clone();
                            }
                        }
                    }
                }
                closed.node.ino
            })
        };
        self.ack_locks.lock().unwrap().remove(&fh);
        if let Some(ino) = released {
            self.prune_nodes([ino]);
        }
        released
    }
    /// Close a staged write handle without flushing it, then retire the local
    /// handle even when the remote close fails. Used only for failed staged
    /// mutations; ordinary closes go through `finish_release`/`release`,
    /// which publish staged data first. The writeback quarantines the
    /// handle's uncommitted edits for manual recovery.
    fn close_handle_without_flush(&self, fh: u64) -> Option<String> {
        self.close_handle_unpublished(fh, false, true, false)
    }
    /// Close a detached stage on its normal last close: the file's name is
    /// confirmed gone, so the writeback may discard its bytes. Every other
    /// no-flush close (a handle retired after a failed kernel reply, a
    /// cancellation, a lost reply) keeps the recovery copy.
    fn close_detached_handle(&self, fh: u64) -> Option<String> {
        self.close_handle_unpublished(fh, false, true, true)
    }
    /// Retire a staged handle whose mutations the kernel saw acknowledged
    /// but whose publish failed, without another publish attempt. The
    /// writeback leaves the acknowledged journal to automatic recovery when
    /// its durable record proves the acknowledgement, and otherwise
    /// quarantines it like any no-flush close. `publish_refused` says the
    /// failed publish proved nothing went live.
    fn close_handle_for_recovery(&self, fh: u64, publish_refused: bool) -> Option<String> {
        self.close_handle_unpublished(fh, true, publish_refused, false)
    }
    /// Return the cached inode to the handle's last committed attributes
    /// once its unpublished edits leave the mount. Another observation of
    /// the inode — a newer version from a listing or a replacement mapping —
    /// is left alone; a file that was never committed loses its path
    /// mapping, and its inode survives only while the kernel references it.
    fn restore_committed_attrs(&self, fh: u64) {
        let mut guard = self.state.write().unwrap();
        let state = &mut *guard;
        let Some(committed) = state.committed_attrs.get(&fh).cloned() else {
            return;
        };
        let stale = Instant::now().checked_sub(TTL).unwrap_or_else(Instant::now);
        let view: &State = state;
        if !view
            .nodes
            .get(&committed.ino)
            .is_some_and(|cached| Self::cached_node_is_handles(view, fh, cached))
        {
            return;
        }
        let Some(node) = state.nodes.get_mut(&committed.ino) else {
            return;
        };
        node.size = committed.size;
        node.mtime_ms = committed.mtime_ms;
        node.version_id = committed.version_id.clone();
        node.observed_at = stale;
        if committed.version_id.is_none()
            && state.paths.get(&node.path) == Some(&committed.ino)
        {
            let path = node.path.clone();
            state.paths.remove(&path);
        }
        state.unsettled.remove(&committed.ino);
    }
    /// The handle's edits may or may not be live and the published version
    /// is unknown: the cached inode stops being authoritative. Lookups
    /// re-list it (stale observation) and inode attribute reads refresh it
    /// or fail (`unsettled`). A newer observation another listing already
    /// installed is left alone.
    fn unsettle_handle_view(&self, fh: u64) {
        let mut guard = self.state.write().unwrap();
        let state = &mut *guard;
        let Some(ino) = state.committed_attrs.get(&fh).map(|node| node.ino) else {
            return;
        };
        let view: &State = state;
        if !view
            .nodes
            .get(&ino)
            .is_some_and(|cached| Self::cached_node_is_handles(view, fh, cached))
        {
            return;
        }
        if let Some(node) = state.nodes.get_mut(&ino) {
            node.observed_at = Instant::now().checked_sub(TTL).unwrap_or_else(Instant::now);
            state.unsettled.insert(ino);
        }
    }
    /// Whether a failed publish request proves nothing was published: it
    /// was never sent (poisoned bridge) or the remote refused it before
    /// committing. Lost or malformed responses and I/O failures do not.
    fn publish_refused(error: &MountError) -> bool {
        match error {
            MountError::Poisoned => true,
            MountError::Remote { errno, .. } => matches!(
                errno.as_str(),
                "ESTALE" | "EINPROGRESS" | "EINVAL" | "EBADF" | "EACCES" | "EROFS" | "EPERM"
            ),
            _ => false,
        }
    }
    fn close_handle_unpublished(
        &self,
        fh: u64,
        automatic_recovery: bool,
        publish_refused: bool,
        detached_close: bool,
    ) -> Option<String> {
        let staged = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .and_then(|handle| handle.staged.as_ref())
            .map(|stage| {
                (
                    stage.handle_id.clone(),
                    stage.recovery_path.clone(),
                    stage.recovery_path_recorded,
                    stage.dirty,
                )
            });
        // A recovery path reported by an earlier failed staged mutation must
        // survive cleanup even when the close itself reports none.
        let mut recovery_path = staged.as_ref().and_then(|stage| stage.1.clone());
        if let Some((handle_id, _, recorded, dirty)) = staged {
            // Only a clean close that reports no recovery file proves that
            // no edits were left behind.
            let mut retained = true;
            // Held until the outcome is recorded: `recover_closed_writes` must
            // not publish this journal before its `unsaved` entry exists.
            let mut bridge = self.bridge.lock().unwrap();
            if self.capabilities.supports("closeWrite") {
                let closed = bridge.close_write(&handle_id, automatic_recovery, detached_close);
                match closed {
                    Ok(path) => {
                        // The writeback's answer is authoritative: it names a
                        // recovery file only when it actually retained the
                        // stage. A close that reports none discarded the
                        // stage, so the recovery location returned by the
                        // open must not be reported as retained — that would
                        // warn about a recovery file for every unlinked temp
                        // file. A path an earlier failed mutation recorded
                        // still names a stage the writeback kept, so it
                        // survives a close whose session was already gone.
                        if let Some(path) = path {
                            recovery_path = Some(path);
                        } else if detached_close || !recorded {
                            // A detached close that names no path deleted the
                            // stage, so an earlier recorded path is stale too.
                            recovery_path = None;
                        }
                        retained = (!detached_close && dirty) || recovery_path.is_some();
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
                            "agent-drive-mount: could not close staged write {} without flushing: {}",
                            diagnostic_text(&handle_id),
                            diagnostic_text(&error.to_string())
                        );
                    }
                }
            } else {
                eprintln!(
                    "agent-drive-mount: staged write {} cannot be closed without flushing; leaving it for mount recovery",
                    diagnostic_text(&handle_id)
                );
            }
            if retained {
                self.record_unsaved(fh, false);
            }
        }
        if publish_refused {
            self.restore_committed_attrs(fh);
        } else {
            self.unsettle_handle_view(fh);
        }
        self.remove_handle(fh);
        if let Some(path) = recovery_path.as_ref() {
            eprintln!("{}", retained_recovery_message(path));
        }
        recovery_path
    }
    fn finish_release(&self, fh: u64) -> Result<(), i32> {
        let handle = self.state.read().unwrap().handles.get(&fh).cloned();
        let mut release_error = None;
        if let Some(stage) = handle.as_ref().and_then(|handle| handle.staged.as_ref()) {
            if stage.detached {
                // The file's name was removed while this handle stayed open,
                // so the staged bytes belong to an unlinked file: publishing
                // them would recreate the removed path (a plain bridge
                // release flushes first). Close without flushing — a clean
                // stage tears down normally, uncommitted edits are
                // quarantined for manual recovery — and the name stays gone.
                self.close_detached_handle(fh);
                return Ok(());
            }
            let mut flush_failure = None;
            if stage.dirty {
                if let Err(failure) = self.flush_stage_outcome(fh) {
                    release_error = Some(failure.errno);
                    flush_failure = Some(failure);
                }
            }
            // Held until the outcome is recorded: `recover_closed_writes` must
            // not publish this journal before its `unsaved` entry exists.
            let mut bridge = self.bridge.lock().unwrap();
            let released = bridge.release(&stage.handle_id);
            // The bridge release retries the publish. The committed
            // attributes come back only when both the flush and the retry
            // prove nothing went live; a release refused locally says
            // nothing about an ambiguous flush. A successful retry (version
            // unknown) or any uncertain outcome unsettles the inode instead.
            if let Some(failure) = flush_failure {
                match &released {
                    Err(error) if failure.refused && Self::publish_refused(error) => {
                        self.restore_committed_attrs(fh)
                    }
                    _ => self.unsettle_handle_view(fh),
                }
            }
            match &released {
                // The retry published what the flush could not.
                Ok(()) if flush_failure.is_some() => {
                    let mut state = self.state.write().unwrap();
                    if let Some(handle) = handle.as_ref() {
                        state.unsaved.remove(&handle.node.path);
                        // Readers of the stage are left with these bytes.
                        state.committed_attrs.insert(fh, handle.node.clone());
                        state.publish_unknown.remove(&fh);
                    }
                }
                Err(error)
                    if flush_failure.is_some()
                        || matches!(
                            error,
                            MountError::Remote {
                                recovery_path: Some(_),
                                ..
                            }
                        ) =>
                {
                    self.record_unsaved(fh, Self::is_conflict(error))
                }
                _ => {}
            }
            if let Err(error) = released {
                if !Self::publish_refused(&error) {
                    self.state.write().unwrap().publish_unknown.entry(fh).or_insert(false);
                }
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
        // The kernel has checked write access. A path truncate may borrow the
        // staged handle of a file created with a read-only descriptor.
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
        current.node.mtime_ms = now_ms();
        current.node.observed_at = Instant::now();
        if let Some(current_stage) = current.staged.as_mut() {
            current_stage.dirty = true;
        }
        let node = current.node.clone();
        Self::publish_handle_view(&mut state, fh, node.clone());
        Ok(node)
    }
    /// Mark the staged session `stage_id` detached: the bridge resolved the
    /// mutation guard by flushing its staged edits before the file's name was
    /// removed, so a plain close must not publish again — and writes the app
    /// still makes through the open descriptor belong to an unlinked file
    /// that must never be recreated at the removed path.
    fn detach_staged_stage(&self, stage_id: &str) {
        let mut published = None;
        let mut guard = self.state.write().unwrap();
        let state = &mut *guard;
        for (fh, handle) in state.handles.iter_mut() {
            if let Some(stage) = handle
                .staged
                .as_mut()
                .filter(|stage| stage.handle_id == stage_id)
            {
                stage.dirty = false;
                stage.detached = true;
                // After an earlier unlink with an unknown outcome, the bridge
                // may report the removal without publishing newer edits.
                let known = state.publish_unknown.get(fh) != Some(&true);
                published = known.then_some((handle.node.size, handle.node.mtime_ms));
            }
        }
        // Once the writer closes, its readers are left with these bytes.
        let staged = Some(format!("{STAGED_VERSION_PREFIX}{stage_id}"));
        for reader in state.handles.values_mut().filter(|handle| handle.node.version_id == staged) {
            if let Some(attrs) = published {
                (reader.node.size, reader.node.mtime_ms) = attrs;
            }
        }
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
        let mut committed = Vec::new();
        for (fh, handle) in state
            .handles
            .iter_mut()
            .filter(|(_, handle)| handle.node.ino == source_ino)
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
                committed.push((*fh, handle.node.clone()));
            }
        }
        state.committed_attrs.extend(committed);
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
    /// The staged file handle serving `ino`, if any.
    fn staged_fh_for_ino(&self, ino: u64) -> Option<u64> {
        self.state
            .read()
            .unwrap()
            .handles
            .iter()
            .find(|(_, handle)| handle.node.ino == ino && handle.staged.is_some())
            .map(|(fh, _)| *fh)
    }
    /// Whether `fh` is still the staged handle serving `ino`.
    fn staged_handle_current(&self, ino: u64, fh: u64) -> bool {
        self.state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .is_some_and(|handle| handle.node.ino == ino && handle.staged.is_some())
    }
    /// A size setattr. The staged handle it truncates is resolved once,
    /// and that handle's ack lock is held across the truncate, the
    /// attribute reply, and the reply's disposition; a temporary handle
    /// opened here holds its own lock before any other operation can find
    /// it. `reply` sends the attribute reply and reports its delivery; it
    /// runs only after a successful truncate, so `Err` means nothing was
    /// replied.
    fn size_setattr(
        &self,
        ino: u64,
        size: u64,
        fh: Option<u64>,
        reply: impl FnOnce(&Node) -> ReplyOutcome,
    ) -> Result<(), i32> {
        if let Some(fh) = fh {
            return self
                .with_live_handle(fh, || self.truncate_and_reply(fh, size, reply))
                .unwrap_or(Err(libc::EBADF));
        }
        let mut reply = Some(reply);
        while let Some(fh) = self.staged_fh_for_ino(ino) {
            let settled = self.with_live_handle(fh, || {
                self.staged_handle_current(ino, fh).then(|| {
                    let reply = reply.take().expect("the attribute reply is sent once");
                    self.truncate_and_reply(fh, size, reply)
                })
            });
            match settled {
                Some(Some(result)) => return result,
                // Retired while this call waited: resolve the inode again.
                // A still-registered handle that refused the lock would be
                // found again forever, so it fails instead.
                _ if self.state.read().unwrap().handles.contains_key(&fh) => {
                    return Err(libc::EBADF);
                }
                _ => {}
            }
        }
        let reply = reply.expect("no borrowed handle replied");
        let Some(node) = self.node(ino) else {
            return Err(libc::ENOENT);
        };
        let renamed_over = {
            let state = self.state.read().unwrap();
            state.paths.get(&node.path).is_some_and(|current| *current != ino)
        };
        if node.version_id.is_none() || renamed_over {
            return Err(libc::ESTALE);
        }
        if !self.capabilities.supports("ackWrite") {
            // A path-only truncate needs a temporary handle whose reply can
            // fail after staging. Without durable acknowledgement there is
            // no journal to quarantine that outcome in, and committing
            // before the reply could publish a truncate the caller saw fail.
            // Refuse it before anything is opened, after the more specific
            // permission errors. Truncating through an open descriptor
            // (ftruncate, open with O_TRUNC) still uses that handle.
            self.check_open_write(&node)?;
            if !self.capabilities.supports("truncate") {
                return Err(libc::EROFS);
            }
            return Err(libc::EOPNOTSUPP);
        }
        // The temporary handle's lock is held before the handle is
        // registered, so another setattr that finds it queues behind this
        // whole truncate, reply, and disposition.
        let (reserved, serial) = self.reserve_file_handle();
        let _guard = serial.lock().unwrap();
        let fh = self.open_write_handle(node, true, true, false, Some(reserved))?;
        let node = match self.truncate_stage(fh, size) {
            Ok(node) => node,
            Err(error) => {
                self.close_handle_without_flush(fh);
                return Err(error);
            }
        };
        // The temporary handle commits only after its reply: the writeback
        // refuses to publish a mutation whose delivery was never proven.
        match reply(&node) {
            ReplyOutcome::Failed => {
                self.close_handle_without_flush(fh);
            }
            ReplyOutcome::Delivered => {
                self.acknowledge_stage_write_locked(fh, ReplyOutcome::Delivered);
                match self.flush_stage_outcome(fh) {
                    Ok(()) => self.release_staged_handle(fh),
                    // A release would try to publish again; the
                    // acknowledged truncate is left to automatic recovery.
                    Err(failure) => {
                        self.close_handle_for_recovery(fh, failure.refused);
                    }
                }
            }
        }
        Ok(())
    }
    /// Create `template.path`, or open it for create when the listing
    /// already has it. The listing lock and the new handle's ack lock are
    /// held across the open, any O_TRUNC truncate of an existing file, the
    /// create reply, and its disposition. `reply` sends the create reply and
    /// reports its delivery; `Err` means nothing was replied.
    fn create_file(
        &self,
        parent_path: &str,
        template: Node,
        flags: i32,
        reply: impl FnOnce(&Node, u64) -> ReplyOutcome,
    ) -> Result<(), i32> {
        let existing = self.ensure_child(parent_path, &template.name)?;
        if existing.is_some() && flags & libc::O_EXCL != 0 {
            return Err(libc::EEXIST);
        }
        let _listing = self.list_lock.lock().unwrap();
        let is_new = existing.is_none();
        let mut node = existing.unwrap_or(template);
        if node.kind != FileType::RegularFile {
            return Err(libc::EISDIR);
        }
        let readable = flags & libc::O_ACCMODE != libc::O_WRONLY;
        // Reserve the file handle and hold its acknowledgement lock before
        // the staged session becomes discoverable through `state.handles`:
        // the openWrite hydration may already mark the journal
        // unacknowledged, so no concurrent operation may acknowledge — or
        // mutate — this handle until the create reply has been sent.
        let (reserved_fh, ack_serial) = self.reserve_file_handle();
        let _ack_guard = ack_serial.lock().unwrap();
        let fh = self.open_write_handle(
            node.clone(),
            readable,
            flags & libc::O_ACCMODE != libc::O_RDONLY,
            is_new,
            Some(reserved_fh),
        )?;
        if is_new {
            node = self.insert_node(node);
            let mut state = self.state.write().unwrap();
            if let Some(handle) = state.handles.get_mut(&fh) {
                handle.node = node.clone();
            }
            state.committed_attrs.insert(fh, node.clone());
        }
        if flags & libc::O_TRUNC != 0 && !is_new {
            match self.truncate_stage(fh, 0) {
                Ok(updated) => node = updated,
                Err(error) => {
                    // Retire only the handle this create opened; other open
                    // handles on the same inode are caller-owned.
                    self.close_handle_without_flush(fh);
                    return Err(error);
                }
            }
        }
        self.note_lookup(node.ino);
        // The create reply carries the open handle's acceptance to the
        // kernel; the disposition follows only a proven delivery.
        let outcome = reply(&node, fh);
        if outcome == ReplyOutcome::Failed {
            // The kernel never received the entry, so it will never forget
            // this lookup; dropping it lets a never-committed file vanish.
            self.forget_lookups(node.ino, 1);
        }
        self.staged_mutation_reply_locked(fh, outcome);
        Ok(())
    }
    /// Drop `nlookup` kernel references to `ino` and prune it if unused.
    fn forget_lookups(&self, ino: u64, nlookup: u64) {
        if ino == ROOT_INO {
            return;
        }
        let mut state = self.state.write().unwrap();
        let refs = state.lookup_refs.get(&ino).copied().unwrap_or(0);
        if refs <= nlookup {
            state.lookup_refs.remove(&ino);
        } else {
            state.lookup_refs.insert(ino, refs - nlookup);
        }
        drop(state);
        self.prune_nodes([ino]);
    }
    /// A kernel write: the handle's ack lock spans the staged mutation,
    /// the checked reply, and its disposition, so no other operation on
    /// the handle can begin — and no acknowledgement can be sent — until
    /// the kernel has seen this write's accepted count. `reply` sends the
    /// count and reports its delivery; `Err` means nothing was replied.
    fn write_and_reply(
        &self,
        fh: u64,
        offset: u64,
        data: &[u8],
        reply: impl FnOnce(usize) -> ReplyOutcome,
    ) -> Result<(), i32> {
        self.with_live_handle(fh, || {
            let written = self.write_data(fh, offset, data)?;
            let outcome = reply(written);
            self.staged_mutation_reply_locked(fh, outcome);
            Ok(())
        })
        .unwrap_or(Err(libc::EBADF))
    }
    /// A kernel flush or fsync, queued behind any in-flight mutation on the
    /// handle so it can publish only acknowledged edits.
    fn flush_handle(&self, fh: u64) -> Result<(), i32> {
        self.with_live_handle(fh, || self.flush_stage(fh))
            .unwrap_or(Err(libc::EBADF))
    }
    /// A kernel release, queued like `flush_handle`. A handle a failed
    /// mutation already retired has nothing left to release, which
    /// succeeds as it always has.
    fn release_handle(&self, fh: u64) -> Result<(), i32> {
        self.with_live_handle(fh, || self.finish_release(fh))
            .unwrap_or(Ok(()))
    }
    /// Truncate a staged handle the caller already holds the ack lock for,
    /// reply, and settle the truncate by the reply's delivery.
    fn truncate_and_reply(
        &self,
        fh: u64,
        size: u64,
        reply: impl FnOnce(&Node) -> ReplyOutcome,
    ) -> Result<(), i32> {
        let node = self.truncate_stage(fh, size)?;
        let outcome = reply(&node);
        self.staged_mutation_reply_locked(fh, outcome);
        Ok(())
    }
    /// Release the staged bridge session for `fh` and retire the handle.
    /// A failed release keeps its recovery reference on the staged state
    /// before the handle is dropped.
    fn release_staged_handle(&self, fh: u64) {
        let stage_state = self
            .state
            .read()
            .unwrap()
            .handles
            .get(&fh)
            .and_then(|handle| handle.staged.as_ref())
            .map(|stage| (stage.handle_id.clone(), stage.detached));
        let Some((handle_id, detached)) = stage_state else {
            self.remove_handle(fh);
            return;
        };
        if detached {
            // A detached stage must never reach the bridge release: it
            // flushes first and would republish the unlinked file's bytes.
            // This is the handle's normal last close, so the writeback may
            // discard the confirmed-deleted stage.
            self.close_detached_handle(fh);
            return;
        }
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
                eprintln!("{}", retained_recovery_message(path));
            }
        }
        self.remove_handle(fh);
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
    fn lookup(&self, req: &Request, parent: INodeNo, name: &std::ffi::OsStr, reply: ReplyEntry) {
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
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
    fn getattr(&self, req: &Request, ino: INodeNo, fh: Option<FileHandle>, reply: ReplyAttr) {
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
        match self.attributes_for(ino.0, fh.map(|handle| handle.0)) {
            Ok(node) => reply.attr(&TTL, &self.attr(&node)),
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn opendir(&self, req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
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
        if offset == 0 {
            // `rewinddir` must show the directory's current entries, so the
            // handle starts its listing over instead of repeating its page.
            if let Some(handle) = self.state.write().unwrap().directory_handles.get_mut(&fh.0) {
                handle.started = false;
            }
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
        req: &Request,
        ino: INodeNo,
        flags: OpenFlags,
        _kill_suid_gid: bool,
        reply: ReplyOpen,
    ) {
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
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
        // The name now belongs to another file. ESTALE makes the kernel look
        // the path up again, and stops a reopen through /proc/self/fd from
        // reading or overwriting that other file.
        if node.ino != ino.0 {
            reply.error(Errno::ESTALE);
            return;
        }
        let writable = flags.acc_mode() != OpenAccMode::O_RDONLY;
        let mut node = node;
        if !writable {
            if let Some(version) = self.unpublished_version(&node) {
                node.version_id = Some(version);
            }
        }
        if node.version_id.is_none() {
            reply.error(Errno::ESTALE);
            return;
        }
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
        // Read-only handles get a lock entry too: flush, fsync, and
        // release find every live handle through it.
        let (fh, _) = self.reserve_file_handle();
        self.state.write().unwrap().handles.insert(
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
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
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
        let template = Node {
            ino: 0,
            path,
            name: file_name,
            kind: FileType::RegularFile,
            size: 0,
            mtime_ms: now_ms(),
            version_id: None,
            read_only: false,
            observed_at: Instant::now(),
            mode: (mode & !umask & 0o777) as u16,
            uid: self.uid,
            gid: self.gid,
        };
        let mut reply = Some(reply);
        let result = self.create_file(&parent_node.path, template, flags, |node, fh| {
            reply_delivery(
                reply
                    .take()
                    .expect("the create reply is sent once")
                    .created_result(
                        &TTL,
                        &self.attr(node),
                        Generation(0),
                        FileHandle(fh),
                        FopenFlags::FOPEN_DIRECT_IO,
                    ),
            )
        });
        if let (Err(error), Some(reply)) = (result, reply) {
            reply.error(Errno::from_i32(error));
        }
    }
    fn write(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: WriteFlags,
        flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        // The kernel computes an append's offset from the size it last cached,
        // which a remote change may have outdated; the open handle knows the
        // real end of the file.
        let end = (flags.0 & libc::O_APPEND != 0).then(|| {
            let state = self.state.read().unwrap();
            state.handles.get(&fh.0).map(|handle| handle.node.size)
        });
        let offset = end.flatten().unwrap_or(offset);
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
        let mut reply = Some(reply);
        let result = self.write_and_reply(fh.0, offset, data, |written| {
            reply_delivery(
                reply
                    .take()
                    .expect("the write reply is sent once")
                    .written_result(u32::try_from(written).unwrap_or(u32::MAX)),
            )
        });
        if let (Err(error), Some(reply)) = (result, reply) {
            reply.error(Errno::from_i32(error));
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
        match self.flush_handle(fh.0) {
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
        match self.flush_handle(fh.0) {
            Ok(()) => reply.ok(),
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn setattr(
        &self,
        req: &Request,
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
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
        if mode.is_some() || uid.is_some() || gid.is_some() {
            reply.error(Errno::EPERM);
            return;
        }
        let Some(size) = size else {
            match self.attributes_for(ino.0, fh.map(|handle| handle.0)) {
                Ok(node) => reply.attr(&TTL, &self.attr(&node)),
                Err(error) => reply.error(Errno::from_i32(error)),
            }
            return;
        };
        // Without FUSE_ATOMIC_O_TRUNC (never negotiated in `init`), a plain
        // open(O_TRUNC) of an existing file also arrives here, as a size
        // setattr carrying the new handle.
        let mut reply = Some(reply);
        let result = self.size_setattr(ino.0, size, fh.map(|handle| handle.0), |node| {
            reply_delivery(
                reply
                    .take()
                    .expect("the attribute reply is sent once")
                    .attr_result(&TTL, &self.attr(node)),
            )
        });
        if let (Err(error), Some(reply)) = (result, reply) {
            reply.error(Errno::from_i32(error));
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
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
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
            mtime_ms: now_ms(),
            version_id: None,
            read_only: false,
            observed_at: Instant::now(),
            mode: (mode & !umask & 0o777) as u16,
            uid: self.uid,
            gid: self.gid,
        });
        self.refresh_parent(&path);
        self.note_lookup(node.ino);
        reply.entry(&TTL, &self.attr(&node), Generation(0));
    }
    fn rmdir(&self, req: &Request, parent: INodeNo, name: &std::ffi::OsStr, reply: ReplyEmpty) {
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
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
        // The drive does not know edits and new files that are still open and
        // unpublished; removing their directory would let the close bring it
        // back. A clean stage publishes nothing, so the server decides.
        let inside = format!("{path}/");
        if self.state.read().unwrap().handles.values().any(|handle| {
            handle.node.path.starts_with(&inside)
                && handle.staged.as_ref().is_some_and(|stage| stage.dirty && !stage.detached)
        }) {
            reply.error(Errno::ENOTEMPTY);
            return;
        }
        match self.bridge.lock().unwrap().rmdir(&path) {
            Ok(()) => {
                self.remove_node_path(&path);
                reply.ok();
            }
            Err(error) => reply.error(Errno::from_i32(Self::errno(error))),
        }
    }
    fn unlink(&self, req: &Request, parent: INodeNo, name: &std::ffi::OsStr, reply: ReplyEmpty) {
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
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
                    self.state.write().unwrap().unsaved.remove(&path);
                    self.detach_staged_stage(stage_id);
                }
                self.remove_node_path(&path);
                reply.ok();
            }
            Err(error) => {
                // The bridge flushes the stage before it asks for the delete.
                if let Some(stage_id) = version_id.strip_prefix(STAGED_VERSION_PREFIX) {
                    let mut guard = self.state.write().unwrap();
                    let state = &mut *guard;
                    let writer = state.handles.iter().find(|(_, handle)| {
                        let stage = handle.staged.as_ref();
                        stage.is_some_and(|stage| stage.dirty && stage.handle_id == stage_id)
                    });
                    state.publish_unknown.extend(writer.map(|(fh, _)| (*fh, true)));
                }
                reply.error(Errno::from_i32(Self::errno(error)));
            }
        }
    }
    fn rename(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &std::ffi::OsStr,
        newparent: INodeNo,
        newname: &std::ffi::OsStr,
        flags: RenameFlags,
        _owner: Option<Owner>,
        reply: ReplyEmpty,
    ) {
        if !self.access_allowed(req.uid()) {
            reply.error(Errno::EACCES);
            return;
        }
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
            if source_stage_id.is_some() {
                state.unsaved.remove(&source_path);
            }
            if destination_stage_id.is_some() {
                state.unsaved.remove(&destination_path);
            }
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
                        // The destination's staged session was overwritten;
                        // its bytes belong to the replaced file and must never
                        // be published back to the destination path.
                        stage.dirty = false;
                        stage.detached = true;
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
        match self.release_handle(fh.0) {
            Ok(()) => reply.ok(),
            Err(error) => reply.error(Errno::from_i32(error)),
        }
    }
    fn forget(&self, _req: &Request, ino: INodeNo, nlookup: u64) {
        self.forget_lookups(ino.0, nlookup);
    }
}

/// `uid` is the mounting user, not the configured owner: a mountpoint another
/// user controls could be swapped while root mounts it.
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
mod fuse_wire_tests;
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
            lookup_by_stat: false,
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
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
    fn path_limit_counts_utf16_units_like_the_api() {
        // 85 three-byte characters fill the 255-byte limit of one name.
        let name = "\u{5b57}".repeat(85);
        let folder = format!("/{name}").repeat(10);
        let fs = status_fs("");
        let entry = serde_json::from_value(serde_json::json!({
            "name": name, "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"
        }))
        .unwrap();
        let (nodes, _) = fs.intern_entries(&folder, vec![entry], None, true);
        assert_eq!(nodes.len(), 1);

        type Fs = DriveFs<std::io::Cursor<Vec<u8>>, Vec<u8>>;
        // A character outside the basic plane counts as two units.
        let wide = "\u{1f600}".repeat(50);
        let longest = format!("{}/abc", format!("/{wide}").repeat(10)) + "/abcdefghi";
        assert_eq!(longest.encode_utf16().count(), 1024);
        assert!(Fs::valid_path(&longest));
        assert!(!Fs::valid_path(&format!("{longest}j")));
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
            lookup_by_stat: false,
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
            lookup_by_stat: false,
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
        assert_eq!(
            requests[0]["revision"], 2,
            "the helper declares acknowledged truncates so writable bridges accept it"
        );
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
            lookup_by_stat: false,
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
            lookup_by_stat: false,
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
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
            bridge.close_write("stage-9", false, false).unwrap().as_deref(),
            Some("/tmp/stage-9")
        );
        let sent = String::from_utf8(bridge.writer).unwrap();
        let request: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
        assert_eq!(request["op"], "closeWrite");
        assert_eq!(request["handleId"], "stage-9");
        // The default close keeps the established wire shape: manual
        // quarantine is implied by the absence of a recovery disposition.
        assert!(request.get("recovery").is_none());
    }

    #[test]
    fn close_write_for_automatic_recovery_names_the_disposition() {
        let input = "{\"id\":1,\"ok\":true}\n";
        let mut bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        bridge.close_write("stage-9", true, false).unwrap();
        let sent = String::from_utf8(bridge.writer).unwrap();
        let request: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
        assert_eq!(request["op"], "closeWrite");
        assert_eq!(request["recovery"], "automatic");
    }

    #[test]
    fn setattr_truncate_failure_closes_the_temporary_handle_without_flushing() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-tmp\"}\n",
            "{\"id\":3,\"ok\":true,\"recoveryPath\":\"/tmp/stage-tmp\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        // Temporary path truncates exist only on the journaled backend.
        let capabilities = write_capabilities(
            MAX_WRITE,
            &["openWrite", "write", "truncate", "flush", "release", "closeWrite", "ackWrite"],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        assert_eq!(
            fs.size_setattr(2, 3, None, |_| panic!("a failed truncate must not reply"))
                .unwrap_err(),
            libc::EIO
        );
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["openWrite", "truncate", "closeWrite"]);
    }

    #[test]
    fn setattr_delivered_reply_acknowledges_before_the_deferred_commit() {
        // The temporary handle's commit is deferred until the attribute
        // reply's delivery is known: ackWrite must precede flush so the
        // writeback never sees an unacknowledged mutation at commit time.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":true,\"size\":3}\n",
            "{\"id\":3,\"ok\":true}\n",
            "{\"id\":4,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/docs/report.txt\"}}\n",
            "{\"id\":5,\"ok\":true}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &[
                "openWrite",
                "write",
                "truncate",
                "flush",
                "release",
                "closeWrite",
                "ackWrite",
            ],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        let mut reported = None;
        fs.size_setattr(2, 3, None, |node| {
            reported = Some(node.size);
            ReplyOutcome::Delivered
        })
        .unwrap();
        assert_eq!(reported, Some(3));
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        assert!(fs.mount_activity().is_idle());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["openWrite", "truncate", "ackWrite", "flush", "release"]);
    }

    #[test]
    fn setattr_failed_reply_quarantines_the_deferred_truncate() {
        // An unproven attribute reply must not publish the truncate: no
        // ackWrite, no flush, no release — the staged copy is closed
        // without flushing for recovery instead.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":true,\"size\":3}\n",
            "{\"id\":3,\"ok\":true,\"recoveryPath\":\"/tmp/stage-tmp\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &[
                "openWrite",
                "write",
                "truncate",
                "flush",
                "release",
                "closeWrite",
                "ackWrite",
            ],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        fs.size_setattr(2, 3, None, |_| ReplyOutcome::Failed).unwrap();
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        let requests = sent_requests(&fs);
        let ops: Vec<_> = requests
            .iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["openWrite", "truncate", "closeWrite"]);
        assert!(
            requests[2].get("recovery").is_none(),
            "an undelivered reply keeps the default manual quarantine"
        );
    }

    #[test]
    fn setattr_flush_failure_retires_the_temporary_handle_for_automatic_recovery() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":true,\"size\":3}\n",
            "{\"id\":3,\"ok\":true}\n",
            "{\"id\":4,\"ok\":false,\"errno\":\"ESTALE\",\"recoveryPath\":\"/tmp/stage-tmp\",\"currentVersionId\":\"v-remote\"}\n",
            "{\"id\":5,\"ok\":true,\"recoveryPath\":\"/tmp/stage-tmp\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &[
                "openWrite",
                "write",
                "truncate",
                "flush",
                "release",
                "closeWrite",
                "ackWrite",
            ],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = Node {
            size: 8,
            ..staged_file_node(2, "/docs/report.txt")
        };
        insert_file_node(&fs, &node);
        fs.note_lookup(2);

        // The reply already went out, so a flush failure can no longer
        // fail the setattr. The acknowledged truncate must not be
        // published again by a release: the temporary handle is closed
        // without flushing, but for automatic recovery rather than the
        // manual quarantine an unproven mutation gets.
        fs.size_setattr(2, 3, None, |_| ReplyOutcome::Delivered).unwrap();
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        let requests = sent_requests(&fs);
        let ops: Vec<_> = requests
            .iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["openWrite", "truncate", "ackWrite", "flush", "closeWrite"]);
        assert_eq!(requests[4]["recovery"], "automatic");
        // Nothing was committed, so the cache reports the committed size
        // again; the kernel's reference keeps the inode alive.
        let restored = fs.node(2).expect("the referenced inode stays cached");
        assert_eq!(restored.size, 8);
        assert_eq!(restored.version_id.as_deref(), Some("v1"));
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
            &["openWrite", "write", "truncate", "flush", "release", "closeWrite", "ackWrite"],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        assert_eq!(
            fs.size_setattr(2, 3, None, |_| panic!("a failed truncate must not reply"))
                .unwrap_err(),
            libc::EIO
        );
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
    }

    #[test]
    fn setattr_release_failure_still_retires_the_temporary_handle() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-tmp\",\"size\":8}\n",
            "{\"id\":2,\"ok\":true,\"size\":3}\n",
            "{\"id\":3,\"ok\":true}\n",
            "{\"id\":4,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/docs/report.txt\"}}\n",
            "{\"id\":5,\"ok\":false,\"errno\":\"EIO\",\"recoveryPath\":\"/tmp/stage-tmp\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &[
                "openWrite",
                "write",
                "truncate",
                "flush",
                "release",
                "closeWrite",
                "ackWrite",
            ],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        let node = staged_file_node(2, "/docs/report.txt");
        insert_file_node(&fs, &node);

        // A failed release after a delivered reply still retires the
        // temporary handle; the recovery path stays on the staged state.
        fs.size_setattr(2, 3, None, |_| ReplyOutcome::Delivered).unwrap();
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["openWrite", "truncate", "ackWrite", "flush", "release"]);
    }

    /// Staged-write ops of a backend like live-workspace: per-process
    /// handles, no durable write acknowledgement, no automatic replay.
    const ACKLESS_OPS: [&str; 6] = ["openWrite", "write", "truncate", "flush", "release", "closeWrite"];

    fn ackless_fs(
        wire: &str,
        capabilities: MountCapabilities,
        read_write: bool,
    ) -> DriveFs<BufReader<std::io::Cursor<Vec<u8>>>, Vec<u8>> {
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.as_bytes().to_vec())),
            Vec::new(),
        );
        DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, read_write)
    }

    #[test]
    fn ackless_path_size_setattr_is_refused_before_any_bridge_request() {
        // A path-only truncate would need a temporary handle whose reply
        // can fail after staging; without durable acknowledgement nothing
        // could quarantine that outcome. It is refused with EOPNOTSUPP
        // before a handle, lock, openWrite, truncate, or flush exists.
        let fs = ackless_fs("", write_capabilities(MAX_WRITE, &ACKLESS_OPS), true);
        pinned_committed_file(&fs);
        assert_eq!(
            fs.size_setattr(2, 3, None, |_| panic!("a refused truncate must not reply")),
            Err(libc::EOPNOTSUPP)
        );
        assert!(sent_requests(&fs).is_empty(), "no bridge request may be sent");
        let state = fs.state.read().unwrap();
        assert!(state.handles.is_empty());
        assert!(state.committed_attrs.is_empty());
        let cached = &state.nodes[&2];
        assert_eq!((cached.size, cached.mtime_ms), (10, 5_000));
        assert_eq!(cached.version_id.as_deref(), Some("v1"));
        assert_eq!(state.lookup_refs.get(&2), Some(&1));
        drop(state);
        assert!(fs.ack_locks.lock().unwrap().is_empty());
    }

    #[test]
    fn ackless_path_size_setattr_keeps_more_specific_errors() {
        let ops_without_truncate: Vec<&str> =
            ACKLESS_OPS.iter().copied().filter(|op| *op != "truncate").collect();
        let outside = MountCapabilities {
            write_paths: vec!["/docs".into()],
            ..write_capabilities(MAX_WRITE, &ACKLESS_OPS)
        };
        for (case, capabilities, read_write, read_only_node, expected) in [
            ("read-only file", write_capabilities(MAX_WRITE, &ACKLESS_OPS), true, true, libc::EROFS),
            ("outside the write paths", outside, true, false, libc::EACCES),
            ("read-only mount", write_capabilities(MAX_WRITE, &ACKLESS_OPS), false, false, libc::EACCES),
            ("no truncate support", write_capabilities(MAX_WRITE, &ops_without_truncate), true, false, libc::EROFS),
        ] {
            let fs = ackless_fs("", capabilities, read_write);
            let node = pinned_committed_file(&fs);
            if read_only_node {
                insert_file_node(&fs, &Node { read_only: true, ..node });
            }
            assert_eq!(
                fs.size_setattr(2, 3, None, |_| panic!("{case}: must not reply")),
                Err(expected),
                "{case}"
            );
            assert!(sent_requests(&fs).is_empty(), "{case}");
            assert!(fs.ack_locks.lock().unwrap().is_empty(), "{case}");
        }
    }

    #[test]
    fn ackless_open_handles_keep_the_staged_checked_reply_path() {
        // ftruncate on an explicit fh and a path truncate that borrows an
        // open staged handle still truncate through that handle; only the
        // checked reply decides its disposition, and nothing is flushed.
        let fs = ackless_fs(
            concat!(
                "{\"id\":1,\"ok\":true,\"handleId\":\"stage-o\",\"size\":10}\n",
                "{\"id\":2,\"ok\":true,\"size\":4}\n",
                "{\"id\":3,\"ok\":true,\"size\":2}\n",
                "{\"id\":4,\"ok\":true,\"recoveryPath\":\"/tmp/stage-o\"}\n"
            ),
            write_capabilities(MAX_WRITE, &ACKLESS_OPS),
            true,
        );
        let node = pinned_committed_file(&fs);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        fs.size_setattr(2, 4, Some(fh), |node| {
            assert_eq!(node.size, 4);
            ReplyOutcome::Delivered
        })
        .unwrap();
        assert!(fs.state.read().unwrap().handles.contains_key(&fh));
        assert_eq!(fs.node(2).unwrap().size, 4);
        assert_eq!(sent_ops(&fs), ["openWrite", "truncate"]);

        fs.size_setattr(2, 2, None, |node| {
            assert_eq!(node.size, 2);
            ReplyOutcome::Failed
        })
        .unwrap();
        assert!(fs.state.read().unwrap().handles.is_empty());
        let restored = fs.node(2).unwrap();
        assert_eq!((restored.size, restored.version_id.as_deref()), (10, Some("v1")));
        let requests = sent_requests(&fs);
        assert_eq!(sent_ops(&fs), ["openWrite", "truncate", "truncate", "closeWrite"]);
        assert!(requests[3].get("recovery").is_none());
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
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
                    recovery_path_recorded: true,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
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
    fn a_detached_close_that_keeps_nothing_clears_a_prior_recovery_path() {
        // closeWrite succeeds without reporting a path, so the writeback
        // discarded the stage. A path an earlier failed staged mutation
        // recorded no longer names a recovery file and must be cleared.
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
                    recovery_path_recorded: true,
                    current_version_id: None,
                    dirty: true,
                    detached: true,
                }),
            },
        );

        assert_eq!(fs.close_detached_handle(5), None);
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.mount_activity().is_idle());
    }

    /// A live-workspace bridge answering from a modeled root directory:
    /// `list` pages through `pages` with opaque `<listing>.<offset>`
    /// cursors, and `stat` answers one path from `stats`. It records every
    /// request so tests can count them.
    #[derive(Clone, Default)]
    struct LiveDirectory {
        shared: std::sync::Arc<Mutex<LiveDirectoryState>>,
    }
    #[derive(Default)]
    struct LiveDirectoryState {
        pages: Vec<Vec<serde_json::Value>>,
        stats: HashMap<String, Result<serde_json::Value, &'static str>>,
        requests: Vec<serde_json::Value>,
        partial: Vec<u8>,
        responses: Vec<u8>,
    }
    struct LiveDirectoryReader {
        live: LiveDirectory,
        buffer: Vec<u8>,
        position: usize,
    }
    fn live_file(name: &str) -> serde_json::Value {
        serde_json::json!({
            "name": name, "kind": "file", "size": 3, "mtimeMs": 5, "versionId": format!("v-{name}")
        })
    }
    fn live_dir(name: &str) -> serde_json::Value {
        serde_json::json!({ "name": name, "kind": "directory", "size": 0, "mtimeMs": 5 })
    }
    impl LiveDirectory {
        fn modeled(pages: Vec<Vec<serde_json::Value>>) -> Self {
            let live = Self::default();
            {
                let mut state = live.shared.lock().unwrap();
                for entry in pages.iter().flatten() {
                    let path = format!("/{}", entry["name"].as_str().unwrap());
                    state.stats.insert(path, Ok(entry.clone()));
                }
                state.pages = pages;
            }
            live
        }
        fn stat_error(&self, path: &str, errno: &'static str) {
            self.shared
                .lock()
                .unwrap()
                .stats
                .insert(path.into(), Err(errno));
        }
        /// (op, path) of every request so far.
        fn requests(&self) -> Vec<(String, String)> {
            self.shared
                .lock()
                .unwrap()
                .requests
                .iter()
                .map(|request| {
                    (
                        request["op"].as_str().unwrap().to_owned(),
                        request["path"].as_str().unwrap_or("").to_owned(),
                    )
                })
                .collect()
        }
        fn reader(&self) -> LiveDirectoryReader {
            LiveDirectoryReader {
                live: self.clone(),
                buffer: Vec::new(),
                position: 0,
            }
        }
    }
    impl LiveDirectoryState {
        fn answer(&self, request: &serde_json::Value) -> serde_json::Value {
            let id = request["id"].clone();
            match request["op"].as_str() {
                Some("list") => {
                    let page = request["cursor"].as_str().map_or(0, |cursor| {
                        cursor.rsplit_once('.').unwrap().1.parse::<usize>().unwrap()
                    });
                    let next = (page + 1 < self.pages.len()).then(|| format!("Zq4xLive.{}", page + 1));
                    serde_json::json!({
                        "id": id, "ok": true, "entries": self.pages[page], "nextCursor": next
                    })
                }
                Some("stat") => match self.stats.get(request["path"].as_str().unwrap()) {
                    Some(Ok(entry)) => serde_json::json!({ "id": id, "ok": true, "entry": entry }),
                    Some(Err(errno)) => serde_json::json!({ "id": id, "ok": false, "errno": errno }),
                    None => serde_json::json!({ "id": id, "ok": false, "errno": "ENOENT" }),
                },
                _ => serde_json::json!({ "id": id, "ok": false, "errno": "ENOSYS" }),
            }
        }
    }
    impl Write for LiveDirectory {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let mut state = self.shared.lock().unwrap();
            state.partial.extend_from_slice(buf);
            while let Some(end) = state.partial.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = state.partial.drain(..=end).collect();
                let request: serde_json::Value = serde_json::from_slice(&line[..end]).unwrap();
                let response = state.answer(&request);
                state.requests.push(request);
                state.responses.extend(format!("{response}\n").bytes());
            }
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl std::io::Read for LiveDirectoryReader {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            let available = self.fill_buf()?;
            let count = available.len().min(out.len());
            out[..count].copy_from_slice(&available[..count]);
            self.consume(count);
            Ok(count)
        }
    }
    impl BufRead for LiveDirectoryReader {
        fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
            if self.position >= self.buffer.len() {
                self.buffer = std::mem::take(&mut self.live.shared.lock().unwrap().responses);
                self.position = 0;
            }
            Ok(&self.buffer[self.position..])
        }
        fn consume(&mut self, amount: usize) {
            self.position += amount;
        }
    }
    /// A mount over `live`. Capabilities arrive as JSON, the way the bridge
    /// delivers them, so a helper without `lookupByStat` ignores the field.
    fn live_directory_fs(
        live: &LiveDirectory,
        lookup_by_stat: bool,
        read_write: bool,
    ) -> DriveFs<LiveDirectoryReader, LiveDirectory> {
        let capabilities: MountCapabilities = serde_json::from_value(serde_json::json!({
            "readOnly": !read_write,
            "write": read_write,
            "delete": false,
            "writePaths": ["/"],
            "maxReadBytes": MAX_READ,
            "maxWriteBytes": MAX_WRITE,
            "ops": ["stat", "list", "read", "openWrite", "write", "truncate", "readStaged",
                    "flush", "release", "closeWrite"],
            "lookupByStat": lookup_by_stat,
        }))
        .unwrap();
        let bridge = Bridge::new(live.reader(), live.clone());
        DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, read_write)
    }
    fn stats_of(paths: &[&str]) -> Vec<(String, String)> {
        paths
            .iter()
            .map(|path| ("stat".to_owned(), (*path).to_owned()))
            .collect()
    }

    #[test]
    fn live_cold_lookups_stat_each_name_once_without_listing_pages() {
        let live = LiveDirectory::modeled(vec![
            vec![live_file("a.txt"), live_file("b.txt")],
            vec![live_file("c.txt"), live_dir("docs")],
        ]);
        let fs = live_directory_fs(&live, true, true);
        let names = ["a.txt", "c.txt", "b.txt", "docs", "a.txt", "c.txt", "missing.txt"];
        let found: Vec<_> = names
            .iter()
            .map(|name| fs.ensure_child("/", name))
            .collect();
        // One stat per distinct cold name, and no listing pages at all.
        assert_eq!(
            live.requests(),
            stats_of(&["/a.txt", "/c.txt", "/b.txt", "/docs", "/missing.txt"])
        );
        let node = |index: usize| found[index].clone().unwrap().unwrap();
        assert_eq!(node(0).kind, FileType::RegularFile);
        assert_eq!(node(0).version_id.as_deref(), Some("v-a.txt"));
        assert_eq!((node(0).size, node(0).mtime_ms, node(0).mode), (3, 5, 0o600));
        assert_eq!(node(3).kind, FileType::Directory);
        assert_eq!(node(4).ino, node(0).ino, "a fresh known file is reused");
        assert_eq!(node(5).ino, node(1).ino);
        assert!(matches!(found[6], Ok(None)));
        let state = fs.state.read().unwrap();
        assert_eq!(state.paths.get("/docs"), Some(&node(3).ino));
        assert!(state.dirs.is_empty(), "no listing scan state is kept");
    }

    #[test]
    fn opaque_listing_lookup_without_the_capability_still_scans_for_directory_precedence() {
        // A cloud listing may hold a file and a directory under one name on
        // different pages; without lookupByStat the scan stays authoritative.
        let live = LiveDirectory::modeled(vec![vec![live_file("dup")], vec![live_dir("dup")]]);
        let fs = live_directory_fs(&live, false, true);
        let found = fs.ensure_child("/", "dup").unwrap().unwrap();
        assert_eq!(found.kind, FileType::Directory);
        assert_eq!(
            live.requests(),
            [("list".to_owned(), "/".to_owned()), ("list".to_owned(), "/".to_owned())]
        );
    }

    #[test]
    fn live_lookup_replaces_a_stale_cached_file_with_the_directory_stat_reports() {
        let live = LiveDirectory::modeled(vec![vec![live_dir("docs")]]);
        let fs = live_directory_fs(&live, true, true);
        let stale = Node {
            observed_at: Instant::now().checked_sub(TTL).unwrap(),
            ..staged_file_node(100, "/docs")
        };
        insert_file_node(&fs, &stale);
        fs.note_lookup(100);
        fs.state.write().unwrap().handles.insert(
            7,
            FileHandleState {
                node: stale.clone(),
                writable: false,
                readable: true,
                staged: None,
            },
        );
        let found = fs.ensure_child("/", "docs").unwrap().unwrap();
        assert_eq!(found.kind, FileType::Directory);
        assert_ne!(found.ino, 100, "a kind change gets a fresh inode");
        assert_eq!(live.requests(), stats_of(&["/docs"]));
        let state = fs.state.read().unwrap();
        assert_eq!(state.paths.get("/docs"), Some(&found.ino));
        assert_eq!(state.nodes[&100].kind, FileType::RegularFile, "the old inode stays a file");
        assert_eq!(state.handles[&7].node.ino, 100, "the file handle is not moved");
        assert_eq!(state.handles[&7].node.kind, FileType::RegularFile);
    }

    #[test]
    fn live_lookup_keeps_staged_views_and_fresh_nodes_without_a_request() {
        let live = LiveDirectory::modeled(vec![vec![live_file("report.txt"), live_file("fresh.txt")]]);
        let fs = live_directory_fs(&live, true, true);
        // An open handle's staged view is newer than anything the remote
        // stat reports, even once the observation is stale.
        let staged = Node {
            size: 99,
            version_id: Some(format!("{STAGED_VERSION_PREFIX}stage-1")),
            observed_at: Instant::now().checked_sub(TTL).unwrap(),
            ..staged_file_node(100, "/report.txt")
        };
        insert_file_node(&fs, &staged);
        insert_staged_handle(&fs, 5, "stage-1");
        insert_file_node(&fs, &staged_file_node(101, "/fresh.txt"));
        // A file created here and still open is uncommitted, so the remote
        // stat would not find it yet.
        let created = Node {
            size: 4,
            version_id: None,
            observed_at: Instant::now().checked_sub(TTL).unwrap(),
            ..staged_file_node(102, "/new.txt")
        };
        insert_file_node(&fs, &created);
        fs.state.write().unwrap().handles.insert(
            6,
            FileHandleState {
                node: created.clone(),
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "stage-new".into(),
                    recovery_path: None,
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
                }),
            },
        );
        // A committed file with unpublished edits on an open handle.
        let edited = Node {
            size: 12,
            observed_at: Instant::now().checked_sub(TTL).unwrap(),
            ..staged_file_node(103, "/edited.txt")
        };
        insert_file_node(&fs, &edited);
        fs.state.write().unwrap().handles.insert(
            8,
            FileHandleState {
                node: edited.clone(),
                writable: true,
                readable: true,
                staged: Some(StagedFile {
                    handle_id: "stage-edit".into(),
                    recovery_path: None,
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
                }),
            },
        );
        let report = fs.ensure_child("/", "report.txt").unwrap().unwrap();
        assert_eq!((report.ino, report.size), (100, 99));
        assert_eq!(fs.ensure_child("/", "fresh.txt").unwrap().unwrap().ino, 101);
        let new = fs.ensure_child("/", "new.txt").unwrap().unwrap();
        assert_eq!((new.ino, new.size), (102, 4));
        let edited = fs.ensure_child("/", "edited.txt").unwrap().unwrap();
        assert_eq!((edited.ino, edited.size), (103, 12));
        assert!(live.requests().is_empty());
    }

    #[test]
    fn live_lookup_by_stat_serves_read_only_mounts_with_read_only_modes() {
        let live = LiveDirectory::modeled(vec![vec![live_file("a.txt"), live_dir("docs")]]);
        let fs = live_directory_fs(&live, true, false);
        let file = fs.ensure_child("/", "a.txt").unwrap().unwrap();
        let directory = fs.ensure_child("/", "docs").unwrap().unwrap();
        assert!(file.read_only);
        assert_eq!((file.mode, directory.mode), (0o400, 0o500));
        assert_eq!(live.requests(), stats_of(&["/a.txt", "/docs"]));
    }

    #[test]
    fn live_lookup_hides_entries_the_listing_hides_and_keeps_real_errors() {
        let live = LiveDirectory::modeled(vec![vec![live_file("a.txt")]]);
        // The live stat answers EINVAL for a symlink, hard-linked or special
        // file and EACCES for a reserved staging name.
        live.stat_error("/link", "EINVAL");
        live.stat_error("/.agent-drive-live-staging-v1-0123", "EACCES");
        live.stat_error("/broken", "EIO");
        let fs = live_directory_fs(&live, true, true);
        assert!(matches!(fs.ensure_child("/", "link"), Ok(None)));
        assert_eq!(
            fs.ensure_child("/", ".agent-drive-live-staging-v1-0123").err(),
            Some(libc::EACCES)
        );
        assert_eq!(fs.ensure_child("/", "broken").err(), Some(libc::EIO));
        assert!(matches!(fs.ensure_child("/", "back\\slash"), Ok(None)));
        assert_eq!(
            live.requests(),
            stats_of(&["/link", "/.agent-drive-live-staging-v1-0123", "/broken"])
        );
        let state = fs.state.read().unwrap();
        assert_eq!(state.paths.len(), 1, "only the root is mapped");
    }

    #[test]
    fn diagnostic_text_escapes_controls_and_keeps_readable_text() {
        assert_eq!(
            diagnostic_text("/docs/Résumé — 東京 (v2) #1, [draft]'s.txt"),
            "/docs/Résumé — 東京 (v2) #1, [draft]'s.txt"
        );
        assert_eq!(
            diagnostic_text("a\u{0}b\u{1b}c\rd\ne\tf\u{7f}g\u{85}h\u{9b}i\u{202e}j\u{2066}k"),
            "a\\u0000b\\u001bc\\rd\\ne\\tf\\u007fg\\u0085h\\u009bi\\u202ej\\u2066k"
        );
    }

    #[test]
    fn a_retained_recovery_path_stays_raw_while_its_diagnostic_is_one_escaped_line() {
        let raw = "/tmp/Résumé — 東京/stage\u{1b}X\r\nagent-drive-mount: other\u{9b}\u{7f}.tmp";
        let input = format!(
            "{}\n",
            serde_json::json!({ "id": 1, "ok": true, "recoveryPath": raw })
        );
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
                }),
            },
        );

        let returned = fs.close_handle_without_flush(5);
        assert_eq!(returned.as_deref(), Some(raw), "the operation keeps the exact path");
        let message = retained_recovery_message(returned.as_deref().unwrap());
        assert_eq!(
            message,
            "agent-drive-mount: staged write retained for recovery at /tmp/Résumé — 東京/stage\\u001bX\\r\\nagent-drive-mount: other\\u009b\\u007f.tmp"
        );
        assert!(!message.chars().any(char::is_control));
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: false,
                    detached: false,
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: false,
                    detached: false,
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: false,
                    detached: false,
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: false,
                    detached: false,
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: false,
                    detached: false,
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: false,
                    detached: false,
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
    fn unlinked_staged_edits_are_never_republished_on_release() {
        // The file's name was removed while its write handle stayed open
        // (the bridge flushed the staged edits as part of resolving the
        // unlink guard), and the app kept writing through the descriptor.
        // POSIX keeps those writes invisible: the close must never flush or
        // release-publish them back to the removed path, which would
        // recreate the deleted file. The bytes stay in manual recovery.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":2,\"ok\":true}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(MAX_WRITE, &["write", "flush", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        fs.detach_staged_stage("s1");
        {
            let state = fs.state.read().unwrap();
            let stage = state.handles[&5].staged.as_ref().unwrap();
            assert!(!stage.dirty, "the unlink already published the edits");
            assert!(stage.detached);
        }
        // Writes the app still makes through the open descriptor.
        assert_eq!(fs.write_data(5, 0, &[7u8; 4]).unwrap(), 4);

        assert_eq!(fs.finish_release(5), Ok(()));
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(
            ops,
            ["write", "closeWrite"],
            "a detached stage is closed without flushing or releasing"
        );
        assert!(fs.state.read().unwrap().handles.is_empty());
    }

    #[test]
    fn flush_stage_never_publishes_a_detached_stage() {
        // fsync on a handle whose file was unlinked must succeed without
        // publishing: the staged bytes belong to an unlinked file.
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let capabilities = write_capabilities(MAX_WRITE, &["write", "flush", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        fs.detach_staged_stage("s1");
        {
            // A real post-detachment write leaves the stage dirty, so only
            // the detached check — not the cleared dirty flag — can stop
            // the flush from publishing.
            let mut state = fs.state.write().unwrap();
            let stage = state.handles.get_mut(&5).unwrap().staged.as_mut().unwrap();
            stage.dirty = true;
        }
        assert_eq!(fs.flush_stage(5), Ok(()));
        assert!(
            fs.bridge.lock().unwrap().writer.is_empty(),
            "a detached stage must not reach the bridge through flush"
        );
        assert!(fs.state.read().unwrap().handles.contains_key(&5));
    }

    #[test]
    fn a_detached_stage_is_released_without_publishing_after_a_truncate() {
        // The temporary-handle truncate path settles through
        // release_staged_handle; a detached stage must route to the
        // no-flush close there too, never through the flushing bridge
        // release.
        let input = "{\"id\":1,\"ok\":true,\"size\":2}\n{\"id\":2,\"ok\":true}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(
            MAX_WRITE,
            &["write", "truncate", "flush", "release", "closeWrite"],
        );
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        fs.detach_staged_stage("s1");
        // A real post-detachment truncate: without the detached check the
        // truncate would reach the bridge and be flushed on release.
        fs.truncate_stage(5, 2).unwrap();
        fs.release_staged_handle(5);
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["truncate", "closeWrite"]);
        // The close is the handle's normal last close of a confirmed-deleted
        // file, so it tells the writeback the bytes may be discarded.
        assert_eq!(sent_requests(&fs)[1]["recovery"], "detached");
        assert!(fs.state.read().unwrap().handles.is_empty());
    }

    #[test]
    fn a_detached_stage_retired_by_a_failed_reply_keeps_its_recovery_copy() {
        // A failed kernel reply never proved the write was accepted, so the
        // handle is retired without naming the normal-close disposition and
        // the writeback keeps the recovery copy.
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let capabilities = write_capabilities(MAX_WRITE, &["write", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        fs.detach_staged_stage("s1");
        fs.staged_mutation_reply_with_outcome(5, ReplyOutcome::Failed);
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["op"], "closeWrite");
        assert!(
            requests[0].get("recovery").is_none(),
            "a retirement after a failed reply must not discard the stage"
        );
    }

    #[test]
    fn close_write_names_the_detached_disposition() {
        let input = "{\"id\":1,\"ok\":true}\n";
        let mut bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        bridge.close_write("stage-9", false, true).unwrap();
        let sent = String::from_utf8(bridge.writer).unwrap();
        let request: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
        assert_eq!(request["op"], "closeWrite");
        assert_eq!(request["recovery"], "detached");
    }

    #[test]
    fn a_clean_no_flush_close_reports_nothing_retained() {
        // The handle records its open's recovery location before any
        // failure. A no-flush close that the writeback answers without a
        // recovery path discarded the stage, so the helper must not report
        // that location as retained — every unlinked temp file's close
        // would otherwise print a false recovery warning.
        let input = "{\"id\":1,\"ok\":true}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(MAX_WRITE, &["write", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        {
            let mut state = fs.state.write().unwrap();
            let stage = state.handles.get_mut(&5).unwrap().staged.as_mut().unwrap();
            stage.recovery_path = Some("/tmp/agent-drive-stage-1".into());
            stage.dirty = false;
            stage.detached = true;
        }

        assert_eq!(fs.close_handle_without_flush(5), None);
        assert!(fs.state.read().unwrap().handles.is_empty());
    }

    #[test]
    fn a_failed_no_flush_close_still_reports_the_recovery_location() {
        // When the writeback cannot confirm the close, the recovery
        // location recorded at open is all that is known; it must still be
        // reported so a retained stage is not silently lost.
        let input = "{\"id\":1,\"ok\":false,\"errno\":\"EIO\"}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(MAX_WRITE, &["write", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        fs.state
            .write()
            .unwrap()
            .handles
            .get_mut(&5)
            .unwrap()
            .staged
            .as_mut()
            .unwrap()
            .recovery_path = Some("/tmp/agent-drive-stage-1".into());

        assert_eq!(
            fs.close_handle_without_flush(5).as_deref(),
            Some("/tmp/agent-drive-stage-1")
        );
        assert!(fs.state.read().unwrap().handles.is_empty());
    }

    #[test]
    fn write_data_keeps_the_handle_when_the_bridge_definitively_rejects() {
        // DEMONSTRATION of the bug: EFBIG is a pre-apply rejection — the
        // bridge refused the chunk before staging anything, so nothing is
        // ambiguous. The handle must stay publishable and only this write
        // fails. Quarantining on a definitive refusal strands every earlier
        // acknowledged edit in manual recovery and kills the descriptor.
        // This chunk crosses the bridge's staged-file cap, so the EFBIG is
        // its own pre-apply check rather than a staging-filesystem failure.
        let input = concat!(
            "{\"id\":1,\"ok\":false,\"errno\":\"EFBIG\"}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":3,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/staged-target\"}}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["write", "flush"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");

        assert_eq!(
            fs.write_data(5, MAX_STAGED_FILE_BYTES, &[7u8; 10])
                .unwrap_err(),
            libc::EFBIG
        );
        assert!(
            fs.state.read().unwrap().handles.contains_key(&5),
            "a definitively refused write must not retire the handle"
        );
        assert_eq!(fs.write_data(5, 0, &[7u8; 4]).unwrap(), 4);
        fs.flush_stage(5).unwrap();
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["write", "write", "flush"]);
    }

    #[test]
    fn write_data_retires_the_handle_when_efbig_may_follow_partial_staging() {
        // An EFBIG for a chunk that ends inside the bridge's cap is not the
        // bridge's pre-apply rejection: the local staging filesystem can hit
        // its own file-size limit after a short write, leaving part of the
        // failed chunk in the stage. The handle must be retired without
        // flushing so those ambiguous bytes are quarantined instead of being
        // published by a later close. Regression: EFBIG was classified
        // definitively for every offset, so this partial chunk stayed
        // publishable.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"EFBIG\"}\n",
            "{\"id\":3,\"ok\":true}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = write_capabilities(4, &["write", "closeWrite"]);
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");

        assert_eq!(fs.write_data(5, 0, &[7u8; 4]).unwrap(), 4);
        assert_eq!(fs.write_data(5, 4, &[8u8; 8]).unwrap_err(), libc::EFBIG);
        assert!(
            !fs.state.read().unwrap().handles.contains_key(&5),
            "an EFBIG that may follow a partial staging write must retire the handle"
        );
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(
            ops,
            ["write", "write", "closeWrite"],
            "the ambiguous stage is closed without flushing"
        );
    }


    #[test]
    fn a_detached_staged_entry_no_longer_resolves_by_name() {
        // After unlink removed the name while the write handle stayed open,
        // the post-unlink writes keep the writeback's journal record dirty,
        // so the bridge stat still reports the staged file at the removed
        // path. The lookup must answer ENOENT anyway: otherwise the deleted
        // name could be reopened or unlinked again, and the second unlink's
        // guard flush would publish the post-unlink bytes.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"entry\":{\"name\":\"gone.txt\",\"kind\":\"file\",",
            "\"size\":9,\"mtimeMs\":1,\"versionId\":\"staged:s1\"}}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let capabilities = MountCapabilities {
            read_only: false,
            write: true,
            delete: true,
            write_paths: vec!["/".into()],
            max_read_bytes: MAX_READ,
            max_write_bytes: MAX_WRITE,
            ops: vec!["stat".into()],
            lookup_by_stat: true,
        };
        let fs = DriveFs::with_capabilities(bridge, 1000, 1000, capabilities, true);
        insert_staged_handle(&fs, 5, "s1");
        fs.detach_staged_stage("s1");

        assert!(matches!(fs.ensure_child("/", "gone.txt"), Ok(None)));
        let state = fs.state.read().unwrap();
        assert!(
            !state.paths.contains_key("/gone.txt"),
            "a detached staged entry must not claim its removed path"
        );
        assert!(
            state.handles.contains_key(&5),
            "the surviving descriptor keeps its staged handle"
        );
    }

    #[test]
    fn detached_staged_entries_are_skipped_in_listings() {
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(Vec::<u8>::new())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, 1000, 1000);
        insert_staged_handle(&fs, 5, "s1");
        fs.detach_staged_stage("s1");

        let children = fs
            .intern_entries(
                "/",
                vec![
                    serde_json::from_value(serde_json::json!({
                        "name": "gone.txt", "kind": "file", "size": 9, "mtimeMs": 1,
                        "versionId": "staged:s1"
                    }))
                    .unwrap(),
                ],
                None,
                true,
            )
            .0;
        assert!(children.is_empty());
        let state = fs.state.read().unwrap();
        assert!(
            !state.paths.contains_key("/gone.txt"),
            "a detached staged entry must not claim its removed path"
        );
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
                    recovery_path_recorded: false,
                    current_version_id: None,
                    dirty: true,
                    detached: false,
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
        // same-named directory and the file match is final. Contract
        // cursors carry the sort key, which is what proves the order.
        let cursor_c1 = contract_listing_cursor("/dup");
        let cursor_c2 = contract_listing_cursor("/dup1");
        let wire = format!(
            "{{\"id\":1,\"ok\":true,\"entries\":[{{\"name\":\"a.txt\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}},{{\"name\":\"dup\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}}],\"nextCursor\":\"{cursor_c1}\"}}\n\
             {{\"id\":2,\"ok\":true,\"entries\":[{{\"name\":\"dup0\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}},{{\"name\":\"dup1\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}}],\"nextCursor\":\"{cursor_c2}\"}}\n\
             {{\"id\":3,\"ok\":true,\"entries\":[{{\"name\":\"dup2\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}}],\"nextCursor\":null}}\n"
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
        let cursor = contract_listing_cursor("/zzz");
        let wire = format!(
            "{{\"id\":1,\"ok\":true,\"entries\":[{{\"name\":\"zzz\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}}],\"nextCursor\":\"{cursor}\"}}\n\
             {{\"id\":2,\"ok\":true,\"entry\":{{\"name\":\"new.txt\",\"kind\":\"file\",\"size\":3,\"mtimeMs\":1,\"versionId\":\"staged:h1\"}}}}\n"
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
        let cursor = contract_listing_cursor("/zzz");
        let wire = format!(
            "{{\"id\":1,\"ok\":true,\"entries\":[{{\"name\":\"zzz\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}}],\"nextCursor\":\"{cursor}\"}}\n\
             {{\"id\":2,\"ok\":false,\"errno\":\"ENOENT\"}}\n"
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
        let cursor = contract_listing_cursor("/zzz");
        let wire = format!(
            "{{\"id\":1,\"ok\":true,\"entries\":[{{\"name\":\"zzz\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}}],\"nextCursor\":\"{cursor}\"}}\n"
        );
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
                    scan_dirs_dropped_files: false,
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
        let cursor_c1 = contract_listing_cursor("/nnn");
        let wire = format!(
            "{{\"id\":1,\"ok\":true,\"entries\":[{{\"name\":\"nnn\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}}],\"nextCursor\":\"{cursor_c1}\"}}\n"
        );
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
                    scan_dirs_dropped_files: false,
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

    #[test]
    fn stage_write_acknowledgement_requires_proven_reply_delivery() {
        // Production handlers map the checked reply send onto
        // `Delivered`/`Failed`: only a send that reached `/dev/fuse`
        // acknowledges the staged mutation; a failed send leaves the
        // durable record unacknowledged for recovery.
        let input = "{\"id\":1,\"ok\":true}\n{\"id\":2,\"ok\":true}\n{\"id\":3,\"ok\":true}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(4, &["write", "ackWrite"]),
            true,
        );
        insert_staged_handle(&fs, 5, "s1");
        fs.acknowledge_stage_write_with_outcome(5, ReplyOutcome::Failed);
        assert!(
            sent_requests(&fs).is_empty(),
            "a failed reply delivery must not acknowledge"
        );
        fs.acknowledge_stage_write_with_outcome(5, ReplyOutcome::Delivered);
        let requests = sent_requests(&fs);
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["op"], "ackWrite");
        assert_eq!(requests[0]["handleId"], "s1");
    }

    #[test]
    fn failed_write_reply_quarantines_the_handle_without_acknowledging() {
        // A write reply whose send failed leaves the staged bytes
        // unconfirmed: the handle must be closed without flushing so no
        // later flush, release, or write can publish or extend them,
        // and its acknowledgement lock must not leak.
        let input = "{\"id\":1,\"ok\":true,\"recoveryPath\":\"/tmp/stage-s1\"}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["write", "ackWrite", "closeWrite"]),
            true,
        );
        insert_staged_handle(&fs, 5, "s1");

        fs.staged_mutation_reply_with_outcome(5, ReplyOutcome::Failed);

        assert!(
            !fs.state.read().unwrap().handles.contains_key(&5),
            "a failed write reply must retire the handle"
        );
        assert!(
            fs.ack_locks.lock().unwrap().is_empty(),
            "a failed write reply must not leak the acknowledgement lock"
        );
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["closeWrite"], "quarantine must not acknowledge");
        assert_eq!(fs.flush_stage(5).unwrap_err(), libc::EBADF);
        assert_eq!(fs.write_data(5, 0, b"x").unwrap_err(), libc::EBADF);
    }

    #[test]
    fn failed_create_reply_retires_the_handle_and_ack_lock() {
        // The same boundary applies to a create whose reply send
        // failed: the never-delivered fh is retired and its staged
        // session quarantined for recovery.
        let input = "{\"id\":1,\"ok\":true,\"recoveryPath\":\"/tmp/stage-s2\"}\n";
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["write", "ackWrite", "closeWrite"]),
            true,
        );
        insert_staged_handle(&fs, 7, "s2");

        fs.staged_mutation_reply_with_outcome(7, ReplyOutcome::Failed);

        assert!(!fs.state.read().unwrap().handles.contains_key(&7));
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["closeWrite"]);
        assert_eq!(fs.flush_stage(7).unwrap_err(), libc::EBADF);
    }

    #[test]
    fn failed_setattr_reply_quarantines_the_borrowed_handle() {
        // An fh-less setattr truncates a borrowed staged handle; when
        // the attribute reply's send fails, that handle's uncertain
        // truncate is quarantined exactly like a failed write.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"size\":3}\n",
            "{\"id\":2,\"ok\":true,\"recoveryPath\":\"/tmp/stage-s3\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["write", "truncate", "ackWrite", "closeWrite"]),
            true,
        );
        insert_staged_handle(&fs, 9, "s3");
        fs.truncate_stage(9, 3).unwrap();

        fs.staged_mutation_reply_with_outcome(9, ReplyOutcome::Failed);

        assert!(!fs.state.read().unwrap().handles.contains_key(&9));
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["truncate", "closeWrite"]);
        assert_eq!(fs.flush_stage(9).unwrap_err(), libc::EBADF);
    }

    #[test]
    fn delivered_write_reply_acknowledges_and_keeps_the_handle() {
        // The success path is unchanged: a delivered reply
        // acknowledges the staged mutation and the handle stays usable
        // for the ordinary flush/release lifecycle.
        let input = concat!(
            "{\"id\":1,\"ok\":true}\n",
            "{\"id\":2,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/staged-target\"}}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["write", "flush", "ackWrite", "closeWrite"],
            ),
            true,
        );
        insert_staged_handle(&fs, 11, "s4");

        fs.staged_mutation_reply_with_outcome(11, ReplyOutcome::Delivered);

        assert!(fs.state.read().unwrap().handles.contains_key(&11));
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["ackWrite"]);
        fs.flush_stage(11).unwrap();
        let ops: Vec<_> = sent_requests(&fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ops, ["ackWrite", "flush"]);
    }

    #[test]
    fn directory_precedence_survives_across_lookup_pages() {
        // A readdir interns file "x" on page 1; a later lookup for "z"
        // scans the final page carrying directory "x/" and file "z". The
        // directory is not the lookup target, but the exhausted scan
        // must still map "/x" to the directory: a subsequent lookup of
        // "x" returns Directory, not the stale file claim.
        use serde_json::json;
        let cursor_c1 = contract_listing_cursor("/x");
        let responses = [
            json!({
                "id": 1, "ok": true,
                "entries": [
                    {"name": "x", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-x"}
                ],
                "nextCursor": cursor_c1.as_str()
            })
            .to_string(),
            json!({
                "id": 2, "ok": true,
                "entries": [
                    {"name": "x", "kind": "directory", "size": 0, "mtimeMs": 1},
                    {"name": "z", "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v-z"}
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
        fs.load_directory_page(FileHandle(7), 0).unwrap();
        let z = fs.ensure_child("/", "z").unwrap().unwrap();
        assert_eq!(z.name, "z");
        let x = fs.ensure_child("/", "x").unwrap().unwrap();
        assert_eq!(
            x.kind,
            FileType::Directory,
            "the later directory must claim the path over the earlier file"
        );
    }

    #[test]
    fn lookup_continues_when_the_listing_cursor_cannot_prove_sort_order() {
        // live-workspace lists raw names, so directory "a/" can precede
        // file "a.txt" and its cursors are opaque. The sort-bound early
        // stop is only sound for contract cursors; with an undecodable
        // cursor the scan must continue until it finds "a.txt" on page 2.
        let wire = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"a\",\"kind\":\"directory\",\"size\":0,\"mtimeMs\":1}],\"nextCursor\":\"listing.1\"}\n",
            "{\"id\":2,\"ok\":true,\"entries\":[{\"name\":\"a.txt\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":null}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        let node = fs.ensure_child("/", "a.txt").unwrap().unwrap();
        assert_eq!(node.name, "a.txt");
        assert_eq!(sent_requests(&fs).len(), 2);
    }

    /// A listing that saturates the scan-epoch directory-name bound:
    /// 16,385 distinct directory names across pages small enough for the
    /// 64 KiB control-line cap, then a final page carrying only `z.txt`.
    /// Each response is one line; cursors are opaque like
    /// live-workspace's.
    fn saturated_dir_listing_wire() -> String {
        use serde_json::json;
        let mut wire = String::new();
        let mut id = 1u64;
        let mut name = 0usize;
        while name <= MAX_SCAN_DIR_NAMES {
            let mut entries = Vec::new();
            while name <= MAX_SCAN_DIR_NAMES && entries.len() < 800 {
                entries.push(json!({
                    "name": format!("n{name}"),
                    "kind": "directory",
                    "size": 0,
                    "mtimeMs": 1
                }));
                name += 1;
            }
            wire.push_str(
                &json!({
                    "id": id, "ok": true, "entries": entries,
                    "nextCursor": format!("c{id}")
                })
                .to_string(),
            );
            wire.push('\n');
            id += 1;
        }
        wire.push_str(
            &json!({
                "id": id, "ok": true,
                "entries": [{
                    "name": "z.txt",
                    "kind": "file",
                    "size": 1,
                    "mtimeMs": 1,
                    "versionId": "v-z"
                }],
                "nextCursor": null
            })
            .to_string(),
        );
        wire.push('\n');
        wire
    }

    #[test]
    fn saturated_directory_names_fail_readdir_instead_of_dropping_files() {
        // Past MAX_SCAN_DIR_NAMES the epoch cannot prove a later file
        // does not share its name with an unseen directory. Dropping it
        // would silently lose the entry, so the page must fail
        // explicitly and stably.
        let wire = saturated_dir_listing_wire();
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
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
        let mut offset = 0usize;
        let outcome = loop {
            match fs.load_directory_page(FileHandle(7), offset) {
                Ok(handle) => {
                    offset = handle.page_start + handle.page.len();
                    if handle.exhausted {
                        break Ok(());
                    }
                }
                Err(error) => break Err(error),
            }
        };
        assert_eq!(
            outcome.err(),
            Some(libc::EIO),
            "an ambiguous file drop must fail the listing, not succeed silently"
        );
        assert_no_detached_inodes(&fs.state.read().unwrap());
    }

    #[test]
    fn saturated_directory_names_fail_lookup_instead_of_missing_the_file() {
        // The same saturated epoch must not let a lookup report ENOENT
        // for a file it could not prove directory-free.
        let wire = saturated_dir_listing_wire();
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        assert_eq!(
            fs.ensure_child("/", "z.txt").err(),
            Some(libc::EIO),
            "an ambiguous file drop must fail the lookup, not report ENOENT"
        );
    }

    #[test]
    fn a_divergent_readdir_retry_ignores_another_scans_ambiguous_drop() {
        // The shared scan recorded an ambiguous drop and sits mid-listing,
        // so a fresh cursorless retry diverges from it. That page interns
        // every row itself — here a detached shadow for the unmapped file —
        // and must list it instead of failing with EIO and stranding the
        // shadow inode outside any handle.
        let wire = "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"a.txt\",\"kind\":\"file\",\"size\":1,\"mtimeMs\":1,\"versionId\":\"v1\"}],\"nextCursor\":null}\n";
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::new(bridge, unsafe { libc::geteuid() }, unsafe {
            libc::getegid()
        });
        {
            let now = Instant::now();
            let mut state = fs.state.write().unwrap();
            state.dirs.insert(
                "/".into(),
                DirCache {
                    cursor: Some("c-shared".into()),
                    cursors: CursorRing::new(),
                    pages: 3,
                    exhausted: false,
                    started_at: now,
                    fetched_at: now,
                    scan_dirs: HashSet::new(),
                    scan_dirs_saturated: true,
                    scan_dirs_dropped_files: true,
                },
            );
            state.directory_handles.insert(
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
        }
        let handle = fs
            .load_directory_page(FileHandle(7), 0)
            .expect("a divergent retry must not inherit another scan's drop");
        let names: Vec<&str> = handle.page.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(names, ["a.txt"], "the retry lists every row");
        let state = fs.state.read().unwrap();
        let cache = state.dirs.get("/").unwrap();
        assert_eq!(cache.cursor.as_deref(), Some("c-shared"));
        assert!(
            cache.scan_dirs_dropped_files,
            "the divergent page leaves the shared scan's own error in place"
        );
        assert_no_detached_inodes(&state);
    }

    /// Every cached inode is the root, registered under its path, or owned
    /// by a directory handle's page; anything else is a leaked shadow.
    fn assert_no_detached_inodes(state: &State) {
        for ino in state.nodes.keys() {
            assert!(
                *ino == ROOT_INO
                    || state.paths.values().any(|mapped| mapped == ino)
                    || state
                        .directory_handles
                        .values()
                        .any(|handle| handle.page.iter().any(|item| item.ino == *ino)),
                "inode {ino} is detached and owned by no handle"
            );
        }
    }

    #[test]
    fn failed_open_write_releases_the_reserved_ack_lock() {
        // create reserves the fh and its ack lock before openWrite; every
        // open failure must drop the lock or repeated failures leak map
        // entries for handles that were never registered.
        let wire = concat!(
            "{\"id\":1,\"ok\":false,\"errno\":\"EIO\"}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"EIO\"}\n",
            "{\"id\":3,\"ok\":false,\"errno\":\"EIO\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(wire.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(8, &["openWrite", "write", "ackWrite"]),
            true,
        );
        let node = staged_file_node(42, "/target");
        for fh in [101u64, 102, 103] {
            let _ = fs.ack_lock(fh);
            assert!(
                fs.open_write_handle(node.clone(), true, true, true, Some(fh))
                    .is_err(),
                "the injected openWrite failure must reject the handle"
            );
            assert!(
                !fs.ack_locks.lock().unwrap().contains_key(&fh),
                "fh {fh} leaked its acknowledgement lock"
            );
        }
        assert!(fs.ack_locks.lock().unwrap().is_empty());
    }

    fn sent_ops<R: BufRead + Send>(fs: &DriveFs<R, Vec<u8>>) -> Vec<String> {
        sent_requests(fs)
            .into_iter()
            .map(|request| request["op"].as_str().unwrap().to_owned())
            .collect()
    }

    /// The node `create` would intern for a file the listing lacks.
    fn new_file_template(path: &str) -> Node {
        Node {
            version_id: None,
            ..staged_file_node(0, path)
        }
    }

    /// A committed file cached at inode 2 with one kernel lookup reference.
    fn pinned_committed_file<R: BufRead + Send, W: Write + Send>(fs: &DriveFs<R, W>) -> Node {
        let node = Node {
            size: 10,
            mtime_ms: 5_000,
            ..staged_file_node(2, "/report.txt")
        };
        insert_file_node(fs, &node);
        fs.note_lookup(2);
        node
    }

    #[test]
    fn failed_new_create_reply_leaves_no_phantom_path_inode_or_lookup() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n",
            "{\"id\":2,\"ok\":true,\"handleId\":\"stage-new\",\"size\":0}\n",
            "{\"id\":3,\"ok\":true,\"recoveryPath\":\"/tmp/stage-new\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["openWrite", "write", "ackWrite", "closeWrite"]),
            true,
        );
        let mut created = None;
        fs.create_file("/", new_file_template("/new.txt"), libc::O_WRONLY, |node, fh| {
            created = Some((node.ino, fh));
            ReplyOutcome::Failed
        })
        .unwrap();
        let (ino, fh) = created.unwrap();
        {
            let state = fs.state.read().unwrap();
            assert!(!state.paths.contains_key("/new.txt"), "phantom path stayed mapped");
            assert!(!state.nodes.contains_key(&ino), "phantom inode stayed cached");
            assert!(!state.lookup_refs.contains_key(&ino), "phantom lookup was pinned");
            assert!(!state.handles.contains_key(&fh));
        }
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        assert_eq!(sent_ops(&fs), ["list", "openWrite", "closeWrite"]);
        assert!(sent_requests(&fs)[2].get("recovery").is_none());
    }

    #[test]
    fn delivered_create_then_failed_write_unmaps_the_uncommitted_path() {
        // The kernel holds the delivered create's reference, so the inode
        // stays; but the file was never committed, so a quarantined write
        // must not leave the path resolving to the staged attributes.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n",
            "{\"id\":2,\"ok\":true,\"handleId\":\"stage-new\",\"size\":0}\n",
            "{\"id\":3,\"ok\":true}\n",
            "{\"id\":4,\"ok\":true,\"bytesWritten\":5}\n",
            "{\"id\":5,\"ok\":true,\"recoveryPath\":\"/tmp/stage-new\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["openWrite", "write", "ackWrite", "closeWrite"]),
            true,
        );
        let mut created = None;
        fs.create_file("/", new_file_template("/new.txt"), libc::O_RDWR, |node, fh| {
            created = Some((node.ino, fh));
            ReplyOutcome::Delivered
        })
        .unwrap();
        let (ino, fh) = created.unwrap();
        {
            let state = fs.state.read().unwrap();
            assert_eq!(state.paths.get("/new.txt"), Some(&ino));
            assert_eq!(state.lookup_refs.get(&ino), Some(&1));
        }
        assert_eq!(fs.write_data(fh, 0, b"hello").unwrap(), 5);
        assert_eq!(fs.node(ino).unwrap().size, 5);
        fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Failed);
        let state = fs.state.read().unwrap();
        assert!(!state.paths.contains_key("/new.txt"));
        assert_eq!(state.nodes[&ino].size, 0);
        assert_eq!(state.lookup_refs.get(&ino), Some(&1));
        assert!(!state.handles.contains_key(&fh));
        drop(state);
        assert_eq!(
            sent_ops(&fs),
            ["list", "openWrite", "ackWrite", "write", "closeWrite"]
        );
    }

    #[test]
    fn failed_truncating_create_restores_the_committed_attrs_of_an_existing_file() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"entries\":[{\"name\":\"report.txt\",\"kind\":\"file\",\"size\":10,\"mtimeMs\":5000,\"versionId\":\"v1\"}],\"nextCursor\":null}\n",
            "{\"id\":2,\"ok\":true,\"handleId\":\"stage-trunc\",\"size\":10}\n",
            "{\"id\":3,\"ok\":true,\"size\":0}\n",
            "{\"id\":4,\"ok\":true,\"recoveryPath\":\"/tmp/stage-trunc\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["openWrite", "write", "truncate", "ackWrite", "closeWrite"],
            ),
            true,
        );
        pinned_committed_file(&fs);
        let mut replied_size = None;
        fs.create_file(
            "/",
            new_file_template("/report.txt"),
            libc::O_WRONLY | libc::O_TRUNC,
            |node, _| {
                assert_eq!(node.ino, 2);
                replied_size = Some(node.size);
                ReplyOutcome::Failed
            },
        )
        .unwrap();
        assert_eq!(replied_size, Some(0));
        let state = fs.state.read().unwrap();
        assert_eq!(state.paths.get("/report.txt"), Some(&2));
        let node = &state.nodes[&2];
        assert_eq!(node.size, 10, "the unpublished truncate stayed in the cache");
        assert_eq!(node.mtime_ms, 5_000);
        assert_eq!(node.version_id.as_deref(), Some("v1"));
        assert_eq!(
            state.lookup_refs.get(&2),
            Some(&1),
            "only the earlier kernel reference may remain"
        );
        assert!(state.handles.is_empty());
        drop(state);
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        assert_eq!(sent_ops(&fs), ["list", "openWrite", "truncate", "closeWrite"]);
    }

    #[test]
    fn failed_write_after_acknowledged_dirty_edits_restores_the_committed_attrs() {
        // The quarantine discards every unflushed edit on the handle, not
        // only the failed write, so the cache returns to the committed
        // version rather than to the size after the acknowledged write.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-w\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":16}\n",
            "{\"id\":3,\"ok\":true}\n",
            "{\"id\":4,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":5,\"ok\":true,\"recoveryPath\":\"/tmp/stage-w\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["openWrite", "write", "ackWrite", "closeWrite"]),
            true,
        );
        let node = pinned_committed_file(&fs);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        assert_eq!(fs.write_data(fh, 0, b"0123456789abcdef").unwrap(), 16);
        fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Delivered);
        assert_eq!(fs.write_data(fh, 16, b"WXYZ").unwrap(), 4);
        assert_eq!(fs.node(2).unwrap().size, 20);
        fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Failed);
        let restored = fs.node(2).unwrap();
        assert_eq!(restored.size, 10);
        assert_eq!(restored.mtime_ms, 5_000);
        assert_eq!(restored.version_id.as_deref(), Some("v1"));
        assert_eq!(fs.state.read().unwrap().paths.get("/report.txt"), Some(&2));
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert_eq!(
            sent_ops(&fs),
            ["openWrite", "write", "ackWrite", "write", "closeWrite"]
        );
    }

    #[test]
    fn failed_write_reply_keeps_a_newer_version_observed_meanwhile() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-w\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":3,\"ok\":true}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["openWrite", "write", "ackWrite", "closeWrite"]),
            true,
        );
        let node = pinned_committed_file(&fs);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        assert_eq!(fs.write_data(fh, 0, b"WXYZ").unwrap(), 4);
        // A listing refresh observed a newer remote version before the
        // write's reply outcome was known.
        {
            let mut state = fs.state.write().unwrap();
            let cached = state.nodes.get_mut(&2).unwrap();
            cached.version_id = Some("v3".into());
            cached.size = 30;
        }
        fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Failed);
        let kept = fs.node(2).unwrap();
        assert_eq!(kept.version_id.as_deref(), Some("v3"));
        assert_eq!(kept.size, 30);
    }

    /// Replace the cached inode 2 with a newer remote observation, the way
    /// a listing or lookup refresh does while a v1 stage is open.
    fn observe_newer_version<R: BufRead + Send, W: Write + Send>(fs: &DriveFs<R, W>) {
        let mut state = fs.state.write().unwrap();
        let cached = state.nodes.get_mut(&2).unwrap();
        cached.version_id = Some("v3".into());
        cached.size = 30;
        cached.mtime_ms = 9_000;
    }

    #[test]
    fn staged_write_keeps_a_newer_version_observed_before_it() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-w\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":3,\"ok\":true}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["openWrite", "write", "ackWrite", "closeWrite"]),
            true,
        );
        let node = pinned_committed_file(&fs);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        observe_newer_version(&fs);
        assert_eq!(fs.write_data(fh, 10, b"WXYZ").unwrap(), 4);
        fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Delivered);
        let state = fs.state.read().unwrap();
        let shared = &state.nodes[&2];
        assert_eq!(shared.version_id.as_deref(), Some("v3"));
        assert_eq!((shared.size, shared.mtime_ms), (30, 9_000));
        assert_eq!(state.handles[&fh].node.size, 14, "the handle keeps its own view");
    }

    /// A failed flush followed by the release's own publish retry:
    /// (case, flush response, release response, restores). A `None`
    /// release is never sent: the flush's lost response poisoned the
    /// bridge, so the release is refused locally. Only a refused flush
    /// and a refused retry together prove nothing was published.
    const RELEASE_AFTER_FAILED_FLUSH: [(&str, &str, Option<&str>, bool); 5] = [
        (
            "refused flush, refused retry",
            "{\"ok\":false,\"errno\":\"ESTALE\"}",
            Some("{\"ok\":false,\"errno\":\"ESTALE\"}"),
            true,
        ),
        (
            "refused flush, successful retry",
            "{\"ok\":false,\"errno\":\"ESTALE\"}",
            Some("{\"ok\":true}"),
            false,
        ),
        (
            "refused flush, uncertain retry",
            "{\"ok\":false,\"errno\":\"ESTALE\"}",
            Some("{\"ok\":false,\"errno\":\"EIO\"}"),
            false,
        ),
        (
            "uncertain flush, refused retry",
            "{\"ok\":false,\"errno\":\"EIO\"}",
            Some("{\"ok\":false,\"errno\":\"ESTALE\"}"),
            false,
        ),
        ("lost flush response, poisoned release", "LOST", None, false),
    ];

    fn with_id(id: u64, response: &str) -> String {
        format!("{{\"id\":{id},{rest}\n", rest = &response[1..])
    }

    /// The flush and release lines for one RELEASE_AFTER_FAILED_FLUSH case.
    /// A lost flush response answers the wrong request id, which poisons
    /// the bridge without proving anything about the remote commit.
    fn failed_flush_wire(flush_id: u64, flush: &str, release: Option<&str>) -> String {
        let mut wire = if flush == "LOST" {
            "{\"id\":999,\"ok\":true}\n".to_owned()
        } else {
            with_id(flush_id, flush)
        };
        if let Some(release) = release {
            wire.push_str(&with_id(flush_id + 1, release));
        }
        wire
    }

    #[test]
    fn release_after_a_failed_flush_settles_a_pinned_file_by_both_outcomes() {
        for (case, flush, release, restores) in RELEASE_AFTER_FAILED_FLUSH {
            let mut wire = String::from(concat!(
                "{\"id\":1,\"ok\":true,\"handleId\":\"stage-r\",\"size\":10}\n",
                "{\"id\":2,\"ok\":true,\"bytesWritten\":4}\n",
                "{\"id\":3,\"ok\":true}\n"
            ));
            wire.push_str(&failed_flush_wire(4, flush, release));
            let bridge = Bridge::new(
                BufReader::new(std::io::Cursor::new(wire.into_bytes())),
                Vec::new(),
            );
            let fs = DriveFs::with_capabilities(
                bridge,
                1000,
                1000,
                write_capabilities(
                    MAX_WRITE,
                    &["openWrite", "write", "flush", "release", "ackWrite", "closeWrite"],
                ),
                true,
            );
            let node = pinned_committed_file(&fs);
            let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
            assert_eq!(fs.write_data(fh, 10, b"WXYZ").unwrap(), 4);
            fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Delivered);
            // The kernel release reports the flush failure.
            let flush_errno = if flush.contains("ESTALE") { libc::ESTALE } else { libc::EIO };
            assert_eq!(fs.release_handle(fh), Err(flush_errno), "{case}");
            let state = fs.state.read().unwrap();
            let cached = &state.nodes[&2];
            assert_eq!(state.paths.get("/report.txt"), Some(&2), "{case}");
            assert_eq!(cached.version_id.as_deref(), Some("v1"), "{case}");
            if restores {
                assert_eq!((cached.size, cached.mtime_ms), (10, 5_000), "{case}");
                assert!(!state.unsettled.contains(&2), "{case}");
            } else {
                assert_eq!(cached.size, 14, "{case}: a possible publish is not reverted");
                assert!(
                    state.unsettled.contains(&2),
                    "{case}: inode reads must not serve the cached view as current"
                );
            }
            assert!(cached.observed_at.elapsed() >= TTL, "{case}: lookups must refresh");
            assert!(state.handles.is_empty(), "{case}");
            drop(state);
            let mut expected_ops = vec!["openWrite", "write", "ackWrite", "flush"];
            if release.is_some() {
                expected_ops.push("release");
            }
            assert_eq!(sent_ops(&fs), expected_ops, "{case}");
        }
    }

    #[test]
    fn release_after_a_failed_flush_settles_an_uncommitted_create_by_both_outcomes() {
        for (case, flush, release, restores) in RELEASE_AFTER_FAILED_FLUSH {
            let mut wire = String::from(concat!(
                "{\"id\":1,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n",
                "{\"id\":2,\"ok\":true,\"handleId\":\"stage-n\",\"size\":0}\n",
                "{\"id\":3,\"ok\":true}\n",
                "{\"id\":4,\"ok\":true,\"bytesWritten\":5}\n",
                "{\"id\":5,\"ok\":true}\n"
            ));
            wire.push_str(&failed_flush_wire(6, flush, release));
            let bridge = Bridge::new(
                BufReader::new(std::io::Cursor::new(wire.into_bytes())),
                Vec::new(),
            );
            let fs = DriveFs::with_capabilities(
                bridge,
                1000,
                1000,
                write_capabilities(
                    MAX_WRITE,
                    &["openWrite", "write", "flush", "release", "ackWrite", "closeWrite"],
                ),
                true,
            );
            let mut created = None;
            fs.create_file("/", new_file_template("/new.txt"), libc::O_RDWR, |node, fh| {
                created = Some((node.ino, fh));
                ReplyOutcome::Delivered
            })
            .unwrap();
            let (ino, fh) = created.unwrap();
            assert_eq!(fs.write_data(fh, 0, b"hello").unwrap(), 5);
            fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Delivered);
            let flush_errno = if flush.contains("ESTALE") { libc::ESTALE } else { libc::EIO };
            assert_eq!(fs.release_handle(fh), Err(flush_errno), "{case}");
            let state = fs.state.read().unwrap();
            assert_eq!(
                state.lookup_refs.get(&ino),
                Some(&1),
                "{case}: the kernel's reference keeps the inode"
            );
            if restores {
                assert!(
                    !state.paths.contains_key("/new.txt"),
                    "{case}: a refused create must not stay mapped"
                );
                assert_eq!(state.nodes[&ino].size, 0, "{case}");
                assert!(!state.unsettled.contains(&ino), "{case}");
            } else {
                assert_eq!(state.paths.get("/new.txt"), Some(&ino), "{case}");
                assert_eq!(state.nodes[&ino].size, 5, "{case}");
                assert!(state.unsettled.contains(&ino), "{case}");
            }
            assert!(state.nodes[&ino].observed_at.elapsed() >= TTL, "{case}");
            assert!(state.handles.is_empty(), "{case}");
            drop(state);
            let mut expected_ops =
                vec!["list", "openWrite", "ackWrite", "write", "ackWrite", "flush"];
            if release.is_some() {
                expected_ops.push("release");
            }
            assert_eq!(sent_ops(&fs), expected_ops, "{case}");
        }
    }

    /// Open, write and acknowledge 4 bytes past the end of the pinned v1
    /// file at inode 2, then release with the given failed-flush outcome;
    /// `refresh` holds the bridge responses after the release.
    fn unsettled_pinned_file(
        flush: &str,
        release: Option<&str>,
        refresh: &str,
    ) -> DriveFs<BufReader<std::io::Cursor<Vec<u8>>>, Vec<u8>> {
        let mut wire = String::from(concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-u\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":3,\"ok\":true}\n"
        ));
        wire.push_str(&failed_flush_wire(4, flush, release));
        wire.push_str(refresh);
        let bridge = Bridge::new(
            BufReader::new(std::io::Cursor::new(wire.into_bytes())),
            Vec::new(),
        );
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["openWrite", "write", "flush", "release", "ackWrite", "closeWrite"],
            ),
            true,
        );
        let node = pinned_committed_file(&fs);
        // An unrelated pinned file that no publish touched.
        let other = Node {
            ino: 3,
            size: 7,
            ..staged_file_node(3, "/other.txt")
        };
        insert_file_node(&fs, &other);
        fs.note_lookup(3);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        assert_eq!(fs.write_data(fh, 10, b"WXYZ").unwrap(), 4);
        fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Delivered);
        assert!(fs.release_handle(fh).is_err());
        assert_eq!(fs.state.read().unwrap().nodes[&2].size, 14);
        fs
    }

    #[test]
    fn getattr_after_an_uncertain_publish_refreshes_to_the_remote_result() {
        // The release's own retry failed ambiguously; the remote now holds
        // a conflicting v3. getattr must not report the cached staged size
        // as current: it refreshes from the listing and reports v3.
        let fs = unsettled_pinned_file(
            "{\"ok\":false,\"errno\":\"EIO\"}",
            Some("{\"ok\":false,\"errno\":\"EIO\"}"),
            "{\"id\":6,\"ok\":true,\"entries\":[{\"name\":\"report.txt\",\"kind\":\"file\",\"size\":30,\"mtimeMs\":9000,\"versionId\":\"v3\"}],\"nextCursor\":null}\n",
        );
        let requests_before = sent_requests(&fs).len();
        let other = fs.attributes_for(3, None).unwrap();
        assert_eq!(other.size, 7);
        assert_eq!(
            sent_requests(&fs).len(),
            requests_before,
            "an unaffected pinned file is served from the cache"
        );

        let refreshed = fs.attributes_for(2, None).unwrap();
        assert_eq!(refreshed.ino, 2);
        assert_eq!(refreshed.version_id.as_deref(), Some("v3"));
        assert_eq!((refreshed.size, refreshed.mtime_ms), (30, 9_000));
        assert_eq!(sent_ops(&fs).last().map(String::as_str), Some("list"));
        assert!(!fs.state.read().unwrap().unsettled.contains(&2));

        // Settled: later reads and a fresh lookup use the refreshed node
        // without another listing.
        let settled_requests = sent_requests(&fs).len();
        assert_eq!(fs.attributes_for(2, None).unwrap().size, 30);
        let looked_up = fs.ensure_child("/", "report.txt").unwrap().unwrap();
        assert_eq!((looked_up.ino, looked_up.size), (2, 30));
        assert_eq!(sent_requests(&fs).len(), settled_requests);
    }

    #[test]
    fn lookup_after_a_successful_retry_refreshes_the_unknown_version() {
        // The release's retry published, but its version is unknown: a
        // fresh lookup must re-list rather than reuse the cached node.
        let fs = unsettled_pinned_file(
            "{\"ok\":false,\"errno\":\"ESTALE\"}",
            Some("{\"ok\":true}"),
            "{\"id\":6,\"ok\":true,\"entries\":[{\"name\":\"report.txt\",\"kind\":\"file\",\"size\":14,\"mtimeMs\":9500,\"versionId\":\"v2\"}],\"nextCursor\":null}\n",
        );
        let looked_up = fs.ensure_child("/", "report.txt").unwrap().unwrap();
        assert_eq!(looked_up.ino, 2);
        assert_eq!(looked_up.version_id.as_deref(), Some("v2"));
        assert_eq!(sent_ops(&fs).last().map(String::as_str), Some("list"));
        assert!(
            !fs.state.read().unwrap().unsettled.contains(&2),
            "the authoritative listing settles the inode"
        );
        assert_eq!(fs.attributes_for(2, None).unwrap().version_id.as_deref(), Some("v2"));
    }

    #[test]
    fn getattr_fails_explicitly_while_an_unsettled_inode_cannot_refresh() {
        // A lost flush response poisoned the bridge and the release was
        // refused locally: nothing proves the flush failed remotely, and
        // no refresh can run. Every attribute read and lookup fails
        // instead of reporting the cached staged size.
        let fs = unsettled_pinned_file("LOST", None, "");
        for _ in 0..2 {
            assert_eq!(fs.attributes_for(2, None).err(), Some(libc::EIO));
            assert_eq!(fs.ensure_child("/", "report.txt").err(), Some(libc::EIO));
        }
        assert!(fs.state.read().unwrap().unsettled.contains(&2));
        assert_eq!(
            fs.attributes_for(3, None).unwrap().size,
            7,
            "an unaffected pinned file still answers from the cache"
        );
        assert_eq!(sent_ops(&fs), ["openWrite", "write", "ackWrite", "flush"]);
    }

    #[test]
    fn getattr_reports_estale_when_an_unsettled_path_no_longer_resolves() {
        let fs = unsettled_pinned_file(
            "{\"ok\":false,\"errno\":\"EIO\"}",
            Some("{\"ok\":false,\"errno\":\"EIO\"}"),
            concat!(
                "{\"id\":6,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n",
                "{\"id\":7,\"ok\":true,\"entries\":[],\"nextCursor\":null}\n"
            ),
        );
        assert_eq!(fs.attributes_for(2, None).err(), Some(libc::ESTALE));
        assert!(fs.state.read().unwrap().unsettled.contains(&2));
        // The listing cache is fresh now, yet the cached node is still not
        // served: the next read refreshes again and fails the same way.
        assert_eq!(fs.attributes_for(2, None).err(), Some(libc::ESTALE));
    }

    #[test]
    fn staged_truncate_keeps_a_newer_version_observed_before_it() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-t\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"size\":4}\n",
            "{\"id\":3,\"ok\":true,\"recoveryPath\":\"/tmp/stage-t\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["openWrite", "write", "truncate", "ackWrite", "closeWrite"],
            ),
            true,
        );
        let node = pinned_committed_file(&fs);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        observe_newer_version(&fs);
        fs.size_setattr(2, 4, Some(fh), |node| {
            assert_eq!(node.size, 4, "the reply carries the handle's view");
            let shared = fs.node(2).unwrap();
            assert_eq!(shared.version_id.as_deref(), Some("v3"));
            assert_eq!(shared.size, 30);
            ReplyOutcome::Failed
        })
        .unwrap();
        let kept = fs.node(2).unwrap();
        assert_eq!(kept.version_id.as_deref(), Some("v3"));
        assert_eq!((kept.size, kept.mtime_ms), (30, 9_000));
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert_eq!(sent_ops(&fs), ["openWrite", "truncate", "closeWrite"]);
    }

    #[test]
    fn borrowed_size_setattr_failure_restores_the_committed_attrs() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-b\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":6}\n",
            "{\"id\":3,\"ok\":true}\n",
            "{\"id\":4,\"ok\":true,\"size\":3}\n",
            "{\"id\":5,\"ok\":true,\"recoveryPath\":\"/tmp/stage-b\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["openWrite", "write", "truncate", "ackWrite", "closeWrite"],
            ),
            true,
        );
        let node = pinned_committed_file(&fs);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        assert_eq!(fs.write_data(fh, 10, b"extend").unwrap(), 6);
        fs.staged_mutation_reply_with_outcome(fh, ReplyOutcome::Delivered);
        // An fh-less truncate borrows the open staged handle; its reply
        // runs with that handle's acknowledgement lock held.
        fs.size_setattr(2, 3, None, |node| {
            assert_eq!(node.size, 3);
            assert!(
                fs.ack_locks.lock().unwrap()[&fh].try_lock().is_err(),
                "the borrowed handle's ack lock must span the reply"
            );
            ReplyOutcome::Failed
        })
        .unwrap();
        assert_eq!(fs.node(2).unwrap().size, 10);
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        let requests = sent_requests(&fs);
        assert_eq!(
            sent_ops(&fs),
            ["openWrite", "write", "ackWrite", "truncate", "closeWrite"]
        );
        assert!(requests[4].get("recovery").is_none());
    }

    #[test]
    fn explicit_handle_size_setattr_acknowledges_and_keeps_the_handle() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-e\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"size\":4}\n",
            "{\"id\":3,\"ok\":true}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["openWrite", "write", "truncate", "ackWrite", "closeWrite"],
            ),
            true,
        );
        let node = pinned_committed_file(&fs);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        fs.size_setattr(2, 4, Some(fh), |node| {
            assert_eq!(node.size, 4);
            assert!(fs.ack_locks.lock().unwrap()[&fh].try_lock().is_err());
            ReplyOutcome::Delivered
        })
        .unwrap();
        assert!(fs.state.read().unwrap().handles.contains_key(&fh));
        assert_eq!(fs.node(2).unwrap().size, 4);
        assert_eq!(sent_ops(&fs), ["openWrite", "truncate", "ackWrite"]);
    }

    #[test]
    fn temporary_size_setattr_holds_its_ack_lock_and_restores_on_a_failed_reply() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-t\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"size\":3}\n",
            "{\"id\":3,\"ok\":true,\"recoveryPath\":\"/tmp/stage-t\"}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["openWrite", "write", "truncate", "flush", "release", "ackWrite", "closeWrite"],
            ),
            true,
        );
        pinned_committed_file(&fs);
        fs.size_setattr(2, 3, None, |node| {
            assert_eq!(node.size, 3);
            // A second fh-less setattr would now find the temporary
            // handle; it must find its ack lock already held.
            let fh = fs
                .staged_fh_for_ino(2)
                .expect("the temporary handle is registered");
            assert!(fs.ack_locks.lock().unwrap()[&fh].try_lock().is_err());
            ReplyOutcome::Failed
        })
        .unwrap();
        let restored = fs.node(2).unwrap();
        assert_eq!(restored.size, 10);
        assert_eq!(restored.version_id.as_deref(), Some("v1"));
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        assert_eq!(sent_ops(&fs), ["openWrite", "truncate", "closeWrite"]);
    }

    #[test]
    fn stale_handle_resolution_never_creates_an_ack_lock() {
        // A resolver holding a dead fh — one retired while it waited —
        // must neither create a lock entry for it nor act on it; the
        // fh-less setattr resolves the inode again instead.
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-t\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"size\":3}\n",
            "{\"id\":3,\"ok\":true}\n",
            "{\"id\":4,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/report.txt\"}}\n",
            "{\"id\":5,\"ok\":true}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["openWrite", "write", "truncate", "flush", "release", "ackWrite", "closeWrite"],
            ),
            true,
        );
        pinned_committed_file(&fs);
        assert!(fs.with_live_handle(77, || ()).is_none());
        assert!(!fs.staged_handle_current(2, 77));
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        fs.size_setattr(2, 3, None, |_| ReplyOutcome::Delivered).unwrap();
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        assert_eq!(
            sent_ops(&fs),
            ["openWrite", "truncate", "ackWrite", "flush", "release"]
        );
        assert_eq!(fs.node(2).unwrap().version_id.as_deref(), Some("v2"));
    }

    #[test]
    fn ordinary_flush_and_release_wait_for_a_borrowed_truncate_disposition() {
        // A truncate on a borrowed staged handle holds that handle's ack
        // lock from the truncate through its reply, ackWrite, and
        // disposition. A kernel flush or release arriving meanwhile must
        // wait: it may neither publish before the acknowledgement nor act
        // on a handle the failed reply retired.
        for release in [false, true] {
            for outcome in [ReplyOutcome::Delivered, ReplyOutcome::Failed] {
                for explicit_fh in [false, true] {
                    let case = format!(
                        "release={release} outcome={outcome:?} explicit_fh={explicit_fh}"
                    );
                    let mut wire = String::from(concat!(
                        "{\"id\":1,\"ok\":true,\"handleId\":\"stage-b\",\"size\":10}\n",
                        "{\"id\":2,\"ok\":true,\"size\":3}\n"
                    ));
                    if outcome == ReplyOutcome::Delivered {
                        wire.push_str("{\"id\":3,\"ok\":true}\n");
                        wire.push_str(
                            "{\"id\":4,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/report.txt\"}}\n",
                        );
                        wire.push_str("{\"id\":5,\"ok\":true}\n");
                    } else {
                        wire.push_str("{\"id\":3,\"ok\":true,\"recoveryPath\":\"/tmp/stage-b\"}\n");
                    }
                    let bridge = Bridge::new(
                        BufReader::new(std::io::Cursor::new(wire.into_bytes())),
                        Vec::new(),
                    );
                    let fs = DriveFs::with_capabilities(
                        bridge,
                        1000,
                        1000,
                        write_capabilities(
                            MAX_WRITE,
                            &[
                                "openWrite",
                                "write",
                                "truncate",
                                "flush",
                                "release",
                                "ackWrite",
                                "closeWrite",
                            ],
                        ),
                        true,
                    );
                    let node = pinned_committed_file(&fs);
                    let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
                    let fs_ref = &fs;
                    let lock_users =
                        || Arc::strong_count(&fs_ref.ack_locks.lock().unwrap()[&fh]);
                    let contended = std::thread::scope(|scope| {
                        let mut contender = None;
                        fs.size_setattr(2, 3, explicit_fh.then_some(fh), |node| {
                            assert_eq!(node.size, 3, "{case}");
                            let before = lock_users();
                            contender = Some(scope.spawn(move || {
                                if release {
                                    fs_ref.release_handle(fh)
                                } else {
                                    fs_ref.flush_handle(fh)
                                }
                            }));
                            // The contender clones the lock before blocking
                            // on it, so a rising count proves it is queued
                            // behind this still-unsettled reply.
                            let mut spins = 0u64;
                            while lock_users() == before {
                                spins += 1;
                                assert!(spins < 10_000_000, "{case}: contender never queued");
                                std::thread::yield_now();
                            }
                            assert!(
                                fs_ref.ack_locks.lock().unwrap()[&fh].try_lock().is_err(),
                                "{case}"
                            );
                            assert_eq!(sent_ops(fs_ref), ["openWrite", "truncate"], "{case}");
                            outcome
                        })
                        .unwrap();
                        contender.unwrap().join().unwrap()
                    });
                    let ops = sent_ops(&fs);
                    match (outcome, release) {
                        (ReplyOutcome::Delivered, false) => {
                            assert_eq!(contended, Ok(()), "{case}");
                            assert_eq!(ops, ["openWrite", "truncate", "ackWrite", "flush"], "{case}");
                            assert!(fs.state.read().unwrap().handles.contains_key(&fh), "{case}");
                        }
                        (ReplyOutcome::Delivered, true) => {
                            assert_eq!(contended, Ok(()), "{case}");
                            assert_eq!(
                                ops,
                                ["openWrite", "truncate", "ackWrite", "flush", "release"],
                                "{case}"
                            );
                        }
                        (ReplyOutcome::Failed, _) => {
                            // The retired handle is neither flushed nor
                            // released; a late release still succeeds as it
                            // always has, and a late flush sees EBADF.
                            let expected = if release { Ok(()) } else { Err(libc::EBADF) };
                            assert_eq!(contended, expected, "{case}");
                            assert_eq!(ops, ["openWrite", "truncate", "closeWrite"], "{case}");
                            assert_eq!(fs.node(2).unwrap().size, 10, "{case}");
                        }
                    }
                    if release || outcome == ReplyOutcome::Failed {
                        assert!(fs.state.read().unwrap().handles.is_empty(), "{case}");
                        assert!(fs.ack_locks.lock().unwrap().is_empty(), "{case}");
                    }
                }
            }
        }
    }

    #[test]
    fn stale_calls_after_a_failed_reply_return_ebadf_without_side_effects() {
        let input = concat!(
            "{\"id\":1,\"ok\":true,\"handleId\":\"stage-w\",\"size\":10}\n",
            "{\"id\":2,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":3,\"ok\":true}\n",
            "{\"id\":4,\"ok\":true,\"bytesWritten\":4}\n",
            "{\"id\":5,\"ok\":true,\"recoveryPath\":\"/tmp/stage-w\"}\n",
            "{\"id\":6,\"ok\":true,\"handleId\":\"stage-next\",\"size\":10}\n"
        );
        let bridge = Bridge::new(BufReader::new(input.as_bytes()), Vec::new());
        let fs = DriveFs::with_capabilities(
            bridge,
            1000,
            1000,
            write_capabilities(
                MAX_WRITE,
                &["openWrite", "write", "truncate", "flush", "release", "ackWrite", "closeWrite"],
            ),
            true,
        );
        let node = pinned_committed_file(&fs);
        let fh = fs.open_write_handle(node, true, true, false, None).unwrap();
        fs.write_and_reply(fh, 0, b"WXYZ", |written| {
            assert_eq!(written, 4);
            ReplyOutcome::Delivered
        })
        .unwrap();
        fs.write_and_reply(fh, 4, b"wxyz", |_| ReplyOutcome::Failed)
            .unwrap();
        assert!(fs.ack_locks.lock().unwrap().is_empty());
        // A live handle opened afterwards owns the only lock entry.
        let next = fs
            .open_write_handle(fs.node(2).unwrap(), true, true, false, None)
            .unwrap();
        assert_ne!(next, fh);
        let live_lock = fs.ack_locks.lock().unwrap()[&next].clone();
        let before = sent_ops(&fs);
        assert_eq!(
            before,
            ["openWrite", "write", "ackWrite", "write", "closeWrite", "openWrite"]
        );

        assert_eq!(
            fs.write_and_reply(fh, 8, b"late", |_| panic!("a stale write must not reply"))
                .unwrap_err(),
            libc::EBADF
        );
        assert_eq!(
            fs.size_setattr(2, 1, Some(fh), |_| panic!("a stale setattr must not reply"))
                .unwrap_err(),
            libc::EBADF
        );
        assert_eq!(fs.flush_handle(fh).unwrap_err(), libc::EBADF);
        assert_eq!(fs.release_handle(fh), Ok(()));

        assert_eq!(sent_ops(&fs), before, "stale calls must not reach the journal");
        let locks = fs.ack_locks.lock().unwrap();
        assert_eq!(locks.len(), 1, "stale calls must not register lock entries");
        assert!(
            Arc::ptr_eq(&locks[&next], &live_lock),
            "stale calls must not replace the live handle's lock"
        );
    }

    fn status_fs(responses: &str) -> DriveFs<BufReader<std::io::Cursor<Vec<u8>>>, Vec<u8>> {
        DriveFs::with_capabilities(
            Bridge::new(
                BufReader::new(std::io::Cursor::new(responses.as_bytes().to_vec())),
                Vec::new(),
            ),
            1000,
            1000,
            write_capabilities(MAX_WRITE, &["openWrite", "write", "flush", "release", "closeWrite"]),
            true,
        )
    }

    #[test]
    fn allow_other_admits_only_root_and_the_configured_owner() {
        let fs = status_fs("").with_allow_other(true);
        assert!(fs.access_allowed(Some(1000)));
        assert!(fs.access_allowed(Some(0)));
        assert!(!fs.access_allowed(Some(1001)));
        assert!(!fs.access_allowed(Some(65534)));
        assert!(!fs.access_allowed(None));
        let root = fs.attr(&fs.node(ROOT_INO).unwrap());
        assert_eq!((root.uid, root.gid, root.perm), (1000, 1000, 0o700));
        // Without allow_other the kernel and fuser enforce the mounting user.
        assert!(status_fs("").access_allowed(Some(0)));
    }

    #[test]
    fn flush_all_publishes_staged_files_and_reports_conflicts() {
        let fs = status_fs(concat!(
            "{\"id\":1,\"ok\":true,\"version\":{\"id\":\"v2\",\"path\":\"/staged-target\"}}\n",
            "{\"id\":2,\"ok\":false,\"errno\":\"ESTALE\"}\n",
            "{\"id\":3,\"ok\":false,\"errno\":\"ESTALE\"}\n",
            "{\"id\":4,\"ok\":false,\"errno\":\"ESTALE\"}\n",
        ));
        insert_staged_handle(&fs, 1, "stage-1");
        fs.ack_lock(1);
        assert_eq!(fs.status().pending_uploads, 1);
        let flushed = fs.flush_all();
        assert_eq!((flushed.pending_uploads, flushed.conflicts.len()), (0, 0));

        fs.state.write().unwrap().handles.get_mut(&1).unwrap().staged.as_mut().unwrap().dirty = true;
        let conflicted = fs.flush_all();
        assert_eq!(conflicted.pending_uploads, 0);
        assert_eq!(conflicted.conflicts, ["/staged-target"]);
        // The conflict is still reported after the file is closed.
        assert!(fs.release_handle(1).is_err());
        assert!(fs.state.read().unwrap().handles.is_empty());
        assert_eq!(fs.status().conflicts, ["/staged-target"]);
    }

    #[test]
    fn a_failed_upload_stays_pending_after_close_until_a_retry_publishes_it() {
        for (release, pending) in [
            ("{\"id\":2,\"ok\":false,\"errno\":\"EDQUOT\"}\n", 1),
            ("{\"id\":2,\"ok\":true}\n", 0),
        ] {
            let fs = status_fs(&format!(
                "{{\"id\":1,\"ok\":false,\"errno\":\"EDQUOT\"}}\n{release}"
            ));
            insert_staged_handle(&fs, 1, "stage-1");
            fs.ack_lock(1);
            assert_eq!(fs.release_handle(1), Err(libc::EDQUOT));
            let status = fs.status();
            assert_eq!((status.pending_uploads, status.conflicts.len()), (pending, 0));
        }
    }

    #[test]
    fn flush_all_retries_closed_files_and_clears_only_the_committed_ones() {
        let mut fs = status_fs(concat!(
            "{\"id\":1,\"ok\":true,\"committed\":[\"/a\"],\"conflicts\":[],\"more\":true}\n",
            "{\"id\":2,\"ok\":true,\"committed\":[\"/b\"],\"conflicts\":[\"/c\",\"/other\"],\"more\":false}\n",
            "{\"id\":3,\"ok\":false,\"errno\":\"EIO\"}\n",
        ));
        for path in ["/a", "/b", "/c", "/d"] {
            fs.state.write().unwrap().unsaved.insert(path.into(), false);
        }
        // A bridge without the operation is never asked.
        assert_eq!(fs.flush_all().pending_uploads, 4);
        assert!(sent_ops(&fs).is_empty());

        fs.capabilities = Arc::new(write_capabilities(MAX_WRITE, &["recoverWriteback"]));
        // The second flush fails in the bridge and changes nothing.
        for _ in 0..2 {
            let status = fs.flush_all();
            assert_eq!(status.pending_uploads, 1);
            assert_eq!(status.conflicts, ["/c", "/other"]);
        }
        assert_eq!(sent_ops(&fs), ["recoverWriteback"; 3]);
    }

    #[test]
    fn startup_recovery_populates_leftover_pending_and_conflicts_on_first_status() {
        let mut fs = status_fs(
            "{\"id\":1,\"ok\":true,\"committed\":[],\"pending\":[\"/pending.txt\"],\"conflicts\":[\"/leftover.txt\"],\"more\":false}\n",
        );
        fs.capabilities = Arc::new(write_capabilities(MAX_WRITE, &["recoverWriteback"]));
        fs.recover_closed_writes();
        let status = fs.status();
        assert_eq!(status.pending_uploads, 1);
        assert_eq!(status.conflicts, ["/leftover.txt"]);
    }

    #[test]
    fn status_reports_a_degraded_bridge_and_does_not_wait_for_a_busy_one() {
        let fs = status_fs("");
        let busy = fs.bridge.lock().unwrap();
        assert_eq!(fs.status().mount_health, "mounted");
        drop(busy);
        fs.bridge.lock().unwrap().poisoned = true;
        assert_eq!(fs.status().mount_health, "degraded");
    }

    // Seeded fuzz of the bridge framing: replies are generated from a model
    // (good, malformed, oversized, wrong id) and delivered through a tiny
    // BufReader so frames straddle fill_buf boundaries.
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    #[test]
    fn fuzz_bridge_framing_stays_aligned_and_never_panics() {
        let mut cases = 0;
        for seed in 1..=300u64 {
            let mut rng = Rng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
            let steps = 1 + rng.below(8);
            let mut stream = Vec::new();
            // kind per step: 0 good, 1 malformed json, 2 oversized (with \n),
            // 3 wrong id, 4 error reply
            let mut kinds = Vec::new();
            for step in 0..steps {
                let id = step + 1;
                let kind = rng.below(5);
                kinds.push(kind);
                match kind {
                    0 => stream.extend_from_slice(format!("{{\"id\":{id},\"ok\":true}}\n").as_bytes()),
                    1 => stream.extend_from_slice(b"{\"id\":\n"),
                    2 => {
                        let n = MAX_CONTROL_LINE_BYTES - 5 + rng.below(40) as usize;
                        stream.extend_from_slice(format!("{{\"id\":{id},\"ok\":true,\"x\":\"").as_bytes());
                        stream.extend(std::iter::repeat_n(b'a', n));
                        stream.extend_from_slice(b"\"}\n");
                    }
                    3 => stream.extend_from_slice(format!("{{\"id\":{},\"ok\":true}}\n", id + 7).as_bytes()),
                    _ => stream.extend_from_slice(
                        format!("{{\"id\":{id},\"ok\":false,\"errno\":\"ENOENT\"}}\n").as_bytes(),
                    ),
                }
            }
            let cap = 1 + rng.below(70_000) as usize;
            let reader = BufReader::with_capacity(cap, std::io::Cursor::new(stream));
            let mut bridge = Bridge::new(reader, Vec::new());
            let mut poisoned_seen = false;
            for (i, kind) in kinds.iter().enumerate() {
                let result = bridge.mkdir("/a");
                cases += 1;
                if poisoned_seen {
                    assert!(matches!(result, Err(MountError::Poisoned)), "seed {seed} step {i}");
                    continue;
                }
                match kind {
                    0 => assert!(result.is_ok(), "seed {seed} step {i}: {result:?}"),
                    4 => assert!(matches!(result, Err(MountError::Remote { .. })), "seed {seed} step {i}"),
                    3 => {
                        assert!(result.is_err(), "seed {seed} step {i}");
                        poisoned_seen = true;
                    }
                    _ => {
                        assert!(result.is_err(), "seed {seed} step {i}");
                        // after an oversized/malformed complete frame the next
                        // reply must still pair with its own request
                        if bridge.poisoned {
                            poisoned_seen = true;
                        }
                    }
                }
            }
        }
        assert!(cases > 500);
    }

    #[test]
    fn listing_skips_names_the_kernel_would_reject_for_the_whole_directory() {
        // A dirent name over NAME_MAX (255 bytes) makes the kernel fail the
        // entire readdir with EIO, and a NUL cannot be a path component, so
        // such entries must be dropped like other uninternable names.
        let fs = status_fs("");
        let long = "a".repeat(256);
        let entries: Vec<Entry> = [long.as_str(), "nul\0name", "ok.txt"]
            .iter()
            .map(|name| {
                serde_json::from_value(serde_json::json!({
                    "name": name, "kind": "file", "size": 1, "mtimeMs": 1, "versionId": "v1"
                }))
                .unwrap()
            })
            .collect();
        let (nodes, _) = fs.intern_entries("/", entries, None, true);
        let names: Vec<_> = nodes.iter().map(|n| n.name.clone()).collect();
        assert_eq!(names, ["ok.txt"]);
    }
}
