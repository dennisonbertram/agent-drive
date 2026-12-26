use agent_drive_mount::{
    Bridge, DriveFs, StatusSocketFile, bind_status_socket, check_mountpoint, diagnostic_text,
    serve_status,
};
use fuser::{Config, MountOption, SessionACL};
use std::{
    ffi::OsString,
    io::{BufReader, BufWriter},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI32, Ordering},
    },
    thread,
    time::Duration,
};

static SHUTDOWN_SIGNAL: AtomicI32 = AtomicI32::new(0);
static OWNED_MOUNT_UNMOUNTED: AtomicBool = AtomicBool::new(false);

extern "C" fn record_shutdown_signal(signal: libc::c_int) {
    SHUTDOWN_SIGNAL.store(signal, Ordering::Relaxed);
}

const USAGE: &str = "usage: agent-drive-mount <mountpoint> [--read-write] [--allow-other] [--uid <uid>] [--gid <gid>] [--status-socket <path>]";

#[derive(Debug, Default, PartialEq)]
struct Options {
    mountpoint: PathBuf,
    read_write: bool,
    /// Let root and the owner use the mount, not only the mounting user.
    allow_other: bool,
    /// Owner reported on every inode; defaults to the mounting user.
    uid: Option<u32>,
    gid: Option<u32>,
    status_socket: Option<PathBuf>,
}

fn parse_options(args: impl IntoIterator<Item = OsString>) -> Result<Options, &'static str> {
    // u32::MAX is the kernel's "no id" value, never a real owner.
    fn id(value: Option<OsString>) -> Result<Option<u32>, &'static str> {
        value
            .and_then(|value| value.to_str()?.parse().ok())
            .filter(|id| *id != u32::MAX)
            .map(Some)
            .ok_or(USAGE)
    }
    let mut args = args.into_iter();
    let mut options = Options {
        mountpoint: args.next().ok_or(USAGE)?.into(),
        ..Options::default()
    };
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--read-write") if !options.read_write => options.read_write = true,
            Some("--allow-other") if !options.allow_other => options.allow_other = true,
            Some("--uid") if options.uid.is_none() => options.uid = id(args.next())?,
            Some("--gid") if options.gid.is_none() => options.gid = id(args.next())?,
            Some("--status-socket") if options.status_socket.is_none() => {
                options.status_socket = Some(args.next().ok_or(USAGE)?.into());
            }
            _ => return Err(USAGE),
        }
    }
    Ok(options)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("agent-drive-mount: {}", diagnostic_text(&error.to_string()));
        std::process::exit(1);
    }
}
fn run() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(target_os = "linux")]
    let parent_pid = {
        let parent = unsafe { libc::getppid() };
        if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) } != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        if unsafe { libc::getppid() } != parent {
            return Err("bridge parent exited during startup".into());
        }
        parent
    };
    #[cfg(not(target_os = "linux"))]
    let parent_pid = 0;
    let options = parse_options(std::env::args_os().skip(1))?;
    let read_write = options.read_write;
    let mounting_uid = unsafe { libc::geteuid() };
    let owner_uid = options.uid.unwrap_or(mounting_uid);
    let owner_gid = options.gid.unwrap_or_else(|| unsafe { libc::getegid() });
    let mountpoint = check_mountpoint(&options.mountpoint, mounting_uid)?;
    if options
        .status_socket
        .as_ref()
        .is_some_and(|socket| socket.starts_with(&mountpoint))
    {
        return Err("the status socket must be outside the mountpoint".into());
    }
    let mut bridge = Bridge::new(
        BufReader::new(std::io::stdin()),
        BufWriter::new(std::io::stdout()),
    );
    let capabilities = bridge.capabilities()?;
    if read_write
        && (capabilities.read_only
            || !capabilities.write
            || ![
                "openWrite",
                "write",
                "truncate",
                "readStaged",
                "flush",
                "release",
            ]
            .iter()
            .all(|operation| capabilities.supports(operation)))
    {
        return Err("the drive key does not allow the required write operations".into());
    }
    let fs = DriveFs::with_capabilities(bridge, owner_uid, owner_gid, capabilities, read_write)
        .with_allow_other(options.allow_other);
    let activity = fs.mount_activity();
    let mut config = Config::default();
    config.mount_options = vec![MountOption::FSName("agent-drive".into())];
    if !read_write {
        config.mount_options.push(MountOption::RO);
    }
    config.mount_options.extend([
        MountOption::NoDev,
        MountOption::NoSuid,
        MountOption::NoExec,
        MountOption::DefaultPermissions,
    ]);
    if options.allow_other {
        config.acl = SessionACL::All;
    }
    install_shutdown_handlers()?;
    // Bound before mounting so a bad path fails with nothing mounted; clients
    // are answered once the mount exists.
    let (status_listener, status_file) = match options.status_socket.as_deref() {
        Some(path) => {
            // No other thread runs yet, so the process-wide umask is safe to
            // change; the socket is never reachable by another user.
            let umask = unsafe { libc::umask(0o177) };
            let bound = bind_status_socket(path);
            unsafe { libc::umask(umask) };
            let (listener, file) = bound?;
            (Some(listener), Some(Arc::new(file)))
        }
        None => (None, None),
    };
    let status_fs = fs.clone();
    let session = fuser::Session::new(fs, &mountpoint, &config)?;
    let mount_id = owned_mount_id(&mountpoint)?;
    status_fs.recover_closed_writes();
    if let Some(listener) = status_listener {
        serve_status(listener, status_fs)?;
    }
    let finished = Arc::new(AtomicBool::new(false));
    let watcher_finished = finished.clone();
    let watcher_mountpoint = mountpoint.clone();
    let watcher_parent_pid = parent_pid;
    let watcher_status_file = status_file.clone();
    let watcher = thread::Builder::new()
        .name("agent-drive-unmount".into())
        .spawn(move || {
            while !watcher_finished.load(Ordering::Acquire) {
                if bridge_parent_exited(watcher_parent_pid) {
                    exit_after_parent_exit(
                        &watcher_mountpoint,
                        mount_id,
                        watcher_status_file.as_deref(),
                    );
                }
                if SHUTDOWN_SIGNAL.load(Ordering::Acquire) != 0 {
                    let (open_files, open_directories) = activity.open_handle_counts();
                    if open_files != 0 || open_directories != 0 {
                        eprintln!(
                            "agent-drive-mount: waiting for {open_files} open file and {open_directories} open directory handles to close before unmount; staged changes remain available"
                        );
                    }
                    while !activity.is_idle() && !watcher_finished.load(Ordering::Acquire) {
                        if bridge_parent_exited(watcher_parent_pid) {
                            exit_after_parent_exit(
                                &watcher_mountpoint,
                                mount_id,
                                watcher_status_file.as_deref(),
                            );
                        }
                        thread::sleep(Duration::from_millis(50));
                    }
                    if watcher_finished.load(Ordering::Acquire) {
                        return;
                    }
                    let mut next_attempt = std::time::Instant::now();
                    let mut next_status = std::time::Instant::now();
                    loop {
                        if watcher_finished.load(Ordering::Acquire) {
                            return;
                        }
                        if bridge_parent_exited(watcher_parent_pid) {
                            exit_after_parent_exit(
                                &watcher_mountpoint,
                                mount_id,
                                watcher_status_file.as_deref(),
                            );
                        }
                        if std::time::Instant::now() < next_attempt {
                            thread::sleep(Duration::from_millis(250));
                            continue;
                        }
                        match unmount_owned_mount(&watcher_mountpoint, mount_id) {
                            Ok(()) => {
                                OWNED_MOUNT_UNMOUNTED.store(true, Ordering::Release);
                                return;
                            }
                            Err(error) => {
                                let now = std::time::Instant::now();
                                if now >= next_status {
                                    eprintln!(
                                        "agent-drive-mount: eager unmount is blocked ({error}); close open files and directories and leave the mountpoint to stop; retrying every 5 seconds"
                                    );
                                    next_status = now + Duration::from_secs(60);
                                }
                                next_attempt = now + Duration::from_secs(5);
                            }
                        }
                    }
                }
                thread::sleep(Duration::from_millis(50));
            }
        })?;

    let session_result = session.run();
    finished.store(true, Ordering::Release);
    watcher
        .join()
        .map_err(|_| std::io::Error::other("unmount watcher thread panicked"))?;
    if OWNED_MOUNT_UNMOUNTED.load(Ordering::Acquire) {
        return Ok(());
    }
    session_result?;
    Ok(())
}

fn bridge_parent_exited(expected_parent: libc::pid_t) -> bool {
    #[cfg(target_os = "linux")]
    {
        unsafe { libc::getppid() != expected_parent }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = expected_parent;
        false
    }
}

fn exit_after_parent_exit(
    mountpoint: &Path,
    owned_mount_id: u64,
    status_file: Option<&StatusSocketFile>,
) -> ! {
    // `exit` below skips destructors.
    if let Some(file) = status_file {
        file.remove();
    }
    match unmount_owned_mount(mountpoint, owned_mount_id) {
        Ok(()) => eprintln!(
            "agent-drive-mount: bridge exited; detached this helper's mount with a normal unmount"
        ),
        Err(error) => eprintln!(
            "agent-drive-mount: bridge exited and the mount is still busy ({error}); after closing files and leaving the mountpoint, run `fusermount3 -u -- {}`",
            mountpoint.display()
        ),
    }
    std::process::exit(1)
}

#[cfg(target_os = "linux")]
fn owned_mount_id(mountpoint: &Path) -> std::io::Result<u64> {
    let mount_ids = mount_ids_at(mountpoint, &std::fs::read("/proc/self/mountinfo")?);
    if mount_ids.len() != 1 {
        return Err(std::io::Error::other(
            "could not identify this helper's mount unambiguously",
        ));
    }
    Ok(mount_ids[0])
}

#[cfg(not(target_os = "linux"))]
fn owned_mount_id(_mountpoint: &Path) -> std::io::Result<u64> {
    Ok(0)
}

#[cfg(target_os = "linux")]
fn mount_ids_at(mountpoint: &Path, mountinfo: &[u8]) -> Vec<u64> {
    use std::os::unix::ffi::OsStrExt;

    let escaped_mountpoint = escape_mountinfo_path(mountpoint.as_os_str().as_bytes());
    mountinfo
        .split(|byte| *byte == b'\n')
        .filter_map(|line| {
            let mut fields = line.split(u8::is_ascii_whitespace);
            let mount_id = std::str::from_utf8(fields.next()?)
                .ok()?
                .parse::<u64>()
                .ok()?;
            fields.next()?; // parent mount ID
            fields.next()?; // device number
            fields.next()?; // filesystem root
            let mounted_path = fields.next()?;
            (mounted_path == escaped_mountpoint.as_slice()).then_some(mount_id)
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn escape_mountinfo_path(path: &[u8]) -> Vec<u8> {
    let mut escaped = Vec::with_capacity(path.len());
    for byte in path {
        match byte {
            b' ' => escaped.extend_from_slice(b"\\040"),
            b'\t' => escaped.extend_from_slice(b"\\011"),
            b'\n' => escaped.extend_from_slice(b"\\012"),
            b'\\' => escaped.extend_from_slice(b"\\134"),
            _ => escaped.push(*byte),
        }
    }
    escaped
}

#[cfg(target_os = "linux")]
fn unmount_owned_mount(mountpoint: &Path, owned_mount_id: u64) -> std::io::Result<()> {
    let read_mount_ids = || {
        let mountinfo = std::fs::read("/proc/self/mountinfo")?;
        Ok::<_, std::io::Error>(mount_ids_at(mountpoint, &mountinfo))
    };
    let current_mount_ids = read_mount_ids()?;
    if !current_mount_ids.contains(&owned_mount_id) {
        return Ok(());
    }
    if current_mount_ids.len() != 1 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            "another mount shares this mountpoint; refusing to unmount it",
        ));
    }

    if unsafe { libc::geteuid() } == 0 {
        use std::os::unix::ffi::OsStrExt;
        let mountpoint = std::ffi::CString::new(mountpoint.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        if unsafe { libc::umount(mountpoint.as_ptr()) } == 0 {
            return if !read_mount_ids()?.contains(&owned_mount_id) {
                Ok(())
            } else {
                Err(std::io::Error::other(
                    "unmount returned success but the owned mount is still present",
                ))
            };
        }
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::EPERM) {
            return Err(error);
        }
    }

    let run_fusermount = |binary: &str| {
        Command::new(binary)
            .arg("-u")
            .arg("-q")
            .arg("--")
            .arg(mountpoint)
            .stdin(Stdio::null())
            .output()
    };
    let output = match run_fusermount("fusermount3") {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => run_fusermount("fusermount")?,
        result => result?,
    };
    let after_mount_ids = read_mount_ids()?;
    if !after_mount_ids.contains(&owned_mount_id) {
        return Ok(());
    }
    if output.status.success() {
        return Err(std::io::Error::other(
            "fusermount3 reported success but the owned mount is still present",
        ));
    }
    Err(std::io::Error::other(format!(
        "fusermount3 -u exited with {}",
        output.status
    )))
}

#[cfg(not(target_os = "linux"))]
fn unmount_owned_mount(_mountpoint: &Path, _owned_mount_id: u64) -> std::io::Result<()> {
    Err(std::io::Error::other(
        "graceful owned unmount is only supported on Linux",
    ))
}

fn install_shutdown_handlers() -> std::io::Result<()> {
    SHUTDOWN_SIGNAL.store(0, Ordering::Release);
    OWNED_MOUNT_UNMOUNTED.store(false, Ordering::Release);
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = record_shutdown_signal as _;
        // SA_RESTART lets in-flight bridge reads/writes complete across the
        // signal so shutdown can preserve and close staged writes without
        // corrupting the bridge protocol; teardown intentionally closes
        // without flushing.
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        for signal in [libc::SIGINT, libc::SIGTERM] {
            if libc::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn mountinfo_lookup_matches_exact_escaped_mountpoint_and_reports_stacks() {
        let mountpoint = Path::new("/tmp/drive mount\\point");
        let mountinfo = concat!(
            "41 25 0:36 / /tmp/drive\\040mount\\134point rw,nosuid - fuse.agent-drive agent-drive rw\n",
            "42 25 0:37 / /tmp/drive\\040mount\\134point/child rw - tmpfs tmpfs rw\n",
            "43 25 0:38 / /tmp/drive\\040mount\\134point-other rw - tmpfs tmpfs rw\n"
        );
        assert_eq!(mount_ids_at(mountpoint, mountinfo.as_bytes()), vec![41]);
        assert_eq!(
            mount_ids_at(
                Path::new("/tmp/drive mount\\point/child"),
                mountinfo.as_bytes()
            ),
            vec![42]
        );
    }

    #[test]
    fn mountinfo_lookup_preserves_unicode_mountpoint_bytes() {
        let mountinfo = "61 25 0:36 / /tmp/Résumé rw - fuse.agent-drive agent-drive rw\n";
        assert_eq!(
            mount_ids_at(Path::new("/tmp/Résumé"), mountinfo.as_bytes()),
            vec![61]
        );
    }

    #[test]
    fn mountinfo_lookup_preserves_multiple_mount_ids_for_ownership_checks() {
        let mountinfo = concat!(
            "51 25 0:36 / /tmp/drive rw - fuse.agent-drive agent-drive rw\n",
            "52 25 0:37 / /tmp/drive rw - tmpfs tmpfs rw\n"
        );
        assert_eq!(
            mount_ids_at(Path::new("/tmp/drive"), mountinfo.as_bytes()),
            vec![51, 52]
        );
    }
}

#[cfg(test)]
mod option_tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Options, &'static str> {
        parse_options(args.iter().map(OsString::from))
    }

    #[test]
    fn existing_invocations_keep_their_meaning() {
        let plain = Options {
            mountpoint: "/drive".into(),
            ..Options::default()
        };
        assert_eq!(parse(&["/drive"]), Ok(plain));
        let options = parse(&["/drive", "--read-write"]).unwrap();
        assert!(options.read_write && !options.allow_other);
        assert_eq!((options.uid, options.gid, options.status_socket), (None, None, None));
    }

    #[test]
    fn sandbox_flags_parse_in_any_order() {
        let options = parse(&[
            "/drive",
            "--status-socket",
            "/run/agent-drive/status.sock",
            "--gid",
            "1001",
            "--allow-other",
            "--uid",
            "1000",
            "--read-write",
        ]);
        assert_eq!(
            options,
            Ok(Options {
                mountpoint: "/drive".into(),
                read_write: true,
                allow_other: true,
                uid: Some(1000),
                gid: Some(1001),
                status_socket: Some("/run/agent-drive/status.sock".into()),
            })
        );
    }

    #[test]
    fn invalid_flags_are_rejected() {
        for args in [
            &[][..],
            &["/drive", "--unknown"],
            &["/drive", "--read-write", "--read-write"],
            &["/drive", "--allow-other", "--allow-other"],
            &["/drive", "--uid"],
            &["/drive", "--uid", "agent"],
            &["/drive", "--uid", "-1"],
            &["/drive", "--uid", "4294967295"],
            &["/drive", "--uid", "1", "--uid", "2"],
            &["/drive", "--gid", "4294967296"],
            &["/drive", "--status-socket"],
        ] {
            assert_eq!(parse(args), Err(USAGE), "{args:?}");
        }
    }
}
