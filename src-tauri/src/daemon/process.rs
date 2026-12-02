// SPDX-License-Identifier: GPL-3.0-or-later
//! Platform glue for the daemon child: hidden spawn, tie its life to ours, stop, and reap orphans.
//!
//! - Windows: `CREATE_NO_WINDOW`, and a Job Object with `KILL_ON_JOB_CLOSE`, so the daemon dies
//!   with the shell even on a crash or `taskkill`.
//! - Linux: `PR_SET_PDEATHSIG(SIGTERM)` in the child, for the same guarantee.
//! - All: the shell holds the child's stdin; the daemon can exit when it closes
//!   (`DKG_MINI_EXIT_WITH_PARENT=1`), which covers macOS.

use std::process::{Child, Command};
use std::time::{Duration, Instant};

/// Prepares `cmd` so the child gets no console window and dies with this process where the OS allows.
pub fn configure(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        #[cfg(target_os = "linux")]
        let parent = std::process::id() as libc::pid_t;
        // SAFETY: only async-signal-safe libc calls between fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                // Put the daemon and all descendants (npm, managed DKG node, shims) in their
                // own process group so stop/crash-reap can terminate the whole tree (#235).
                let _ = libc::setpgid(0, 0);
                #[cfg(target_os = "linux")]
                {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    // The parent may have died before prctl took effect.
                    if libc::getppid() != parent {
                        libc::_exit(0);
                    }
                }
                Ok(())
            });
        }
    }
    #[cfg(not(any(windows, unix)))]
    let _ = cmd;
}

/// Ties a spawned child to this process (Windows Job Object). No-op elsewhere.
pub struct LifeTie {
    #[cfg(windows)]
    job: windows_sys::Win32::Foundation::HANDLE,
}

// SAFETY: the job handle is only used through thread-safe Win32 calls.
unsafe impl Send for LifeTie {}
unsafe impl Sync for LifeTie {}

impl LifeTie {
    pub fn new() -> Self {
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::JobObjects::{
                CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            };
            // SAFETY: plain Win32 calls with a zeroed, correctly sized info struct.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if !job.is_null() {
                    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    SetInformationJobObject(
                        job,
                        JobObjectExtendedLimitInformation,
                        &info as *const _ as *const core::ffi::c_void,
                        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                    );
                } else {
                    eprintln!("[dkg-mini] CreateJobObjectW failed; daemon may outlive a crash");
                }
                Self { job }
            }
        }
        #[cfg(not(windows))]
        Self {}
    }

    pub fn attach(&self, child: &Child) {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
            if self.job.is_null() {
                return;
            }
            // SAFETY: both handles are valid for the duration of the call.
            let ok = unsafe { AssignProcessToJobObject(self.job, child.as_raw_handle() as _) };
            if ok == 0 {
                eprintln!(
                    "[dkg-mini] AssignProcessToJobObject failed: {}",
                    std::io::Error::last_os_error()
                );
            }
        }
        #[cfg(not(windows))]
        let _ = child;
    }
}

/// Reaps any surviving descendants in a dead child's Unix process group (#235).
/// Called after a daemon crashes (e.g. SIGKILL) so child processes spawned via
/// `process.execPath` (such as npm/DKG bootstrap helpers) do not linger as orphans.
pub fn kill_process_group(pgid: u32) {
    #[cfg(unix)]
    // SAFETY: signalling the dedicated process group created via `setpgid(0, 0)`.
    unsafe {
        let neg = -(pgid as libc::pid_t);
        if libc::kill(neg, libc::SIGTERM) != 0 {
            return;
        }
        for _ in 0..10 {
            std::thread::sleep(Duration::from_millis(50));
            if libc::kill(neg, 0) != 0 {
                return;
            }
        }
        let _ = libc::kill(neg, libc::SIGKILL);
    }
    #[cfg(not(unix))]
    let _ = pgid;
}

/// Asks the child (and its Unix process group) to stop, waits up to `grace`, then kills it. Always reaps.
pub fn stop(child: &mut Child, grace: Duration) {
    let pid = child.id();
    #[cfg(unix)]
    // SAFETY: signalling our own child and its dedicated process group.
    unsafe {
        let _ = libc::kill(-(pid as libc::pid_t), libc::SIGTERM);
        let _ = libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => {
                kill_process_group(pid);
                return;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => break,
        }
    }
    #[cfg(unix)]
    // SAFETY: force-killing our own child's process group after grace expired.
    unsafe {
        let _ = libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Terminates a process (and its Unix process group) we did not spawn in this run.
pub fn terminate_pid(pid: u32) {
    #[cfg(unix)]
    // SAFETY: plain signal calls; the caller has checked the pid serves our daemon.
    unsafe {
        let pid = pid as libc::pid_t;
        let _ = libc::kill(-pid, libc::SIGTERM);
        if libc::kill(pid, libc::SIGTERM) != 0 && libc::kill(-pid, 0) != 0 {
            return;
        }
        for _ in 0..60 {
            std::thread::sleep(Duration::from_millis(50));
            if libc::kill(pid, 0) != 0 && libc::kill(-pid, 0) != 0 {
                return;
            }
        }
        let _ = libc::kill(-pid, libc::SIGKILL);
        let _ = libc::kill(pid, libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE,
        };
        // SAFETY: handle checked for null and closed.
        unsafe {
            let handle = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, pid);
            if handle.is_null() {
                return;
            }
            TerminateProcess(handle, 1);
            WaitForSingleObject(handle, 3000);
            CloseHandle(handle);
        }
    }
}

/// Drops Windows' verbatim prefix (`\\?\C:\..` -> `C:\..`, `\\?\UNC\h\s` -> `\\h\s`):
/// Node's module loader cannot resolve an entry script given as a verbatim path.
pub fn plain_path(path: std::path::PathBuf) -> std::path::PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}").into();
    }
    match s.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.into(),
        _ => path,
    }
}

/// Path of the executable running as `pid`, if visible to us.
pub fn exe_of(pid: u32) -> Option<std::path::PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/{pid}/exe")).ok()
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: buffer is valid and sized as the API requires.
        let n = unsafe {
            libc::proc_pidpath(pid as libc::c_int, buf.as_mut_ptr().cast(), buf.len() as u32)
        };
        (n > 0).then(|| std::ffi::OsStr::from_bytes(&buf[..n as usize]).into())
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStringExt;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        // SAFETY: handle checked for null and closed; buffer length passed in and out.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let mut buf = vec![0u16; 32768];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
            CloseHandle(handle);
            (ok != 0).then(|| std::ffi::OsString::from_wide(&buf[..len as usize]).into())
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = pid;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_path_strips_only_the_verbatim_prefix() {
        use std::path::PathBuf;
        let p = |s: &str| plain_path(PathBuf::from(s));
        assert_eq!(p(r"\\?\C:\Apps\DKG Mini\daemon"), PathBuf::from(r"C:\Apps\DKG Mini\daemon"));
        assert_eq!(p(r"\\?\UNC\srv\share\x"), PathBuf::from(r"\\srv\share\x"));
        assert_eq!(p(r"\\?\Volume{abc}\x"), PathBuf::from(r"\\?\Volume{abc}\x"));
        assert_eq!(p("/usr/lib/DKG Mini"), PathBuf::from("/usr/lib/DKG Mini"));
    }

    #[test]
    fn exe_of_self_is_the_test_binary() {
        let me = exe_of(std::process::id()).expect("own exe");
        assert_eq!(
            me.canonicalize().unwrap(),
            std::env::current_exe().unwrap().canonicalize().unwrap()
        );
    }

    #[cfg(unix)]
    #[test]
    fn stop_terminates_and_reaps_a_child() {
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let t = Instant::now();
        stop(&mut child, Duration::from_secs(5));
        assert!(t.elapsed() < Duration::from_secs(4), "SIGTERM should end sleep at once");
        assert!(child.try_wait().unwrap().is_some());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn child_gets_sigterm_when_its_spawning_thread_exits() {
        // PR_SET_PDEATHSIG fires when the spawning thread ends, which models the shell dying.
        let mut child = std::thread::spawn(|| {
            let mut cmd = Command::new("sleep");
            cmd.arg("30");
            configure(&mut cmd);
            cmd.spawn().unwrap()
        })
        .join()
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "child outlived its parent");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
