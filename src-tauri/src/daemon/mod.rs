// SPDX-License-Identifier: GPL-3.0-or-later
//! Runs the bundled daemon: the official Node binary shipped as the `dkg-mini-daemon` sidecar
//! plus the bundled `daemon/dist/index.js` resource.
//!
//! Lifecycle: reap an orphan from a crashed run, pick a loopback port (last used, else 43110,
//! else any free one), spawn hidden with the data dir from [`crate::paths`], wait for
//! `GET /api/health`, then watch it. On exit it restarts with exponential backoff (0.5 s .. 30 s);
//! after 8 failed starts in a row it gives up and reports `failed`. On app exit it is stopped
//! (graceful first) and reaped. The webview gets `{ url, token }` from `daemon_connection`.

pub mod health;
pub mod process;

use std::fs::File;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

const SIDECAR: &str = if cfg!(windows) {
    "dkg-mini-daemon.exe"
} else {
    "dkg-mini-daemon"
};
/// Port the shipped UI falls back to when it cannot ask the shell.
pub const DEFAULT_PORT: u16 = 43110;
const READY_TIMEOUT: Duration = Duration::from_secs(20);
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
/// A run this long counts as healthy and resets the failure count.
const HEALTHY_RUN: Duration = Duration::from_secs(60);
const MAX_FAILURES: u32 = 8;
const STOP_GRACE: Duration = Duration::from_secs(5);
const LOG_ROTATE_BYTES: u64 = 5 * 1024 * 1024;
const STATE_FILE: &str = "daemon.json";
const CONNECTION_FILE: &str = "connection.json";

pub const EVENT_STATUS: &str = "daemon://status";
pub const EVENT_CONNECTION: &str = "daemon://connection";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub url: String,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Status {
    Starting { attempt: u32 },
    Running { url: String, pid: u32 },
    Restarting { attempt: u32, delay_ms: u64 },
    Failed { reason: String },
    Stopped,
}

/// Delay before restart attempt `failures` (1-based): 0.5 s doubling to a 30 s cap.
pub fn backoff(failures: u32) -> Duration {
    let ms = 500u64.saturating_mul(1u64 << failures.saturating_sub(1).min(16));
    Duration::from_millis(ms.min(30_000))
}

/// `preferred` if it can be bound on loopback now, otherwise a free port from the OS.
pub fn pick_port(preferred: u16) -> std::io::Result<u16> {
    if preferred != 0 && std::net::TcpListener::bind(("127.0.0.1", preferred)).is_ok() {
        return Ok(preferred);
    }
    Ok(std::net::TcpListener::bind(("127.0.0.1", 0))?
        .local_addr()?
        .port())
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunState {
    pid: u32,
    port: u16,
}

#[derive(Debug, Deserialize)]
struct ConnectionFile {
    token: Option<String>,
    pid: Option<u32>,
}

/// Token from the daemon's connection file, only if it was written by `pid` and is
/// non-blank (a placeholder empty token is never usable).
fn read_token(path: &Path, pid: u32) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let file: ConnectionFile = serde_json::from_str(&raw).ok()?;
    if file.pid != Some(pid) {
        return None;
    }
    file.token.filter(|t| !t.trim().is_empty())
}

struct Launch {
    node: PathBuf,
    script: PathBuf,
    preload: PathBuf,
    data_dir: PathBuf,
}

#[derive(Default)]
struct Inner {
    status: Option<Status>,
    connection: Option<Connection>,
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    stopping: bool,
}

struct Shared {
    inner: Mutex<Inner>,
    changed: Condvar,
    tie: process::LifeTie,
}

#[derive(Clone)]
pub struct Supervisor(Arc<Shared>);

impl Default for Supervisor {
    fn default() -> Self {
        Self(Arc::new(Shared {
            inner: Mutex::new(Inner::default()),
            changed: Condvar::new(),
            tie: process::LifeTie::new(),
        }))
    }
}

impl Supervisor {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set(&self, app: &tauri::AppHandle, status: Status, connection: Option<Connection>) {
        {
            let mut inner = self.lock();
            inner.status = Some(status.clone());
            inner.connection = connection.clone();
        }
        self.0.changed.notify_all();
        let _ = app.emit(EVENT_STATUS, &status);
        if let Some(conn) = connection {
            let _ = app.emit(EVENT_CONNECTION, &conn);
        }
    }

    pub fn status(&self) -> Status {
        self.lock().status.clone().unwrap_or(Status::Stopped)
    }

    /// Starts supervision in a background thread. Returns at once.
    pub fn start(&self, app: &tauri::AppHandle, data_dir: PathBuf) {
        if let Some(url) = std::env::var("DKG_MINI_EXTERNAL_DAEMON_URL")
            .ok()
            .filter(|v| !v.trim().is_empty())
        {
            // Development: talk to a daemon started by `pnpm dev`; spawn nothing.
            let token = std::env::var("DKG_MINI_EXTERNAL_DAEMON_TOKEN").unwrap_or_default();
            let url = url.trim().trim_end_matches('/').to_string();
            self.set(
                app,
                Status::Running {
                    url: url.clone(),
                    pid: 0,
                },
                Some(Connection { url, token }),
            );
            return;
        }
        let launch = match locate(app, data_dir) {
            Ok(launch) => launch,
            Err(reason) => {
                eprintln!("[dkg-mini] daemon not started: {reason}");
                self.set(app, Status::Failed { reason }, None);
                return;
            }
        };
        let this = self.clone();
        let app = app.clone();
        let spawned = std::thread::Builder::new()
            .name("dkg-mini-daemon-supervisor".into())
            .spawn(move || this.supervise(&app, &launch));
        if let Err(err) = spawned {
            eprintln!("[dkg-mini] cannot start supervisor thread: {err}");
        }
    }

    /// Blocks until the daemon is healthy, has failed, or `timeout` passes.
    pub fn wait_connection(&self, timeout: Duration) -> Result<Connection, String> {
        let deadline = Instant::now() + timeout;
        let mut inner = self.lock();
        loop {
            if let Some(conn) = &inner.connection {
                return Ok(conn.clone());
            }
            match &inner.status {
                Some(Status::Failed { reason }) => {
                    return Err(format!("daemon_unavailable: {reason}"))
                }
                Some(Status::Stopped) if inner.stopping => {
                    return Err("daemon_unavailable: stopped".into())
                }
                _ => {}
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("daemon_unavailable: not healthy yet".into());
            }
            inner = self
                .0
                .changed
                .wait_timeout(inner, deadline - now)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }

    /// Stops supervision and the daemon. Safe to call more than once.
    pub fn stop(&self) {
        let child = {
            let mut inner = self.lock();
            inner.stopping = true;
            inner.connection = None;
            inner.status = Some(Status::Stopped);
            drop(inner.stdin.take()); // closing stdin asks the daemon to exit
            inner.child.take()
        };
        self.0.changed.notify_all();
        if let Some(mut child) = child {
            process::stop(&mut child, STOP_GRACE);
        }
    }

    fn stopping(&self) -> bool {
        self.lock().stopping
    }

    /// Sleeps up to `d`; returns early (true) when stop is requested.
    fn pause(&self, d: Duration) -> bool {
        let inner = self.lock();
        let (inner, _) = self
            .0
            .changed
            .wait_timeout_while(inner, d, |i| !i.stopping)
            .unwrap_or_else(|e| e.into_inner());
        inner.stopping
    }

    fn supervise(&self, app: &tauri::AppHandle, launch: &Launch) {
        reap_orphan(launch);
        let mut port = preferred_port(&launch.data_dir);
        let mut failures: u32 = 0;
        loop {
            if self.stopping() {
                break;
            }
            self.set(
                app,
                Status::Starting {
                    attempt: failures + 1,
                },
                None,
            );
            let last_error = match pick_port(port).and_then(|p| spawn(launch, p).map(|c| (p, c))) {
                Err(err) => format!("spawn failed: {err}"),
                Ok((p, (mut child, stdin))) => {
                    port = p;
                    self.0.tie.attach(&child);
                    let pid = child.id();
                    let started = Instant::now();
                    {
                        let mut inner = self.lock();
                        if inner.stopping {
                            drop(inner);
                            drop(stdin);
                            process::stop(&mut child, STOP_GRACE);
                            break;
                        }
                        inner.child = Some(child);
                        inner.stdin = stdin;
                    }
                    write_run_state(&launch.data_dir, pid, port);
                    let reason = if self.wait_healthy(port) {
                        let url = format!("http://127.0.0.1:{port}");
                        let token = self
                            .wait_token(
                                &launch.data_dir.join(CONNECTION_FILE),
                                pid,
                                Duration::from_secs(5),
                            )
                            .unwrap_or_default();
                        self.set(
                            app,
                            Status::Running {
                                url: url.clone(),
                                pid,
                            },
                            Some(Connection { url, token }),
                        );
                        let reason = self.watch();
                        if started.elapsed() >= HEALTHY_RUN {
                            failures = 0;
                        }
                        reason
                    } else {
                        let reason = self
                            .exit_reason()
                            .unwrap_or_else(|| "not healthy within 20 s".into());
                        let child = self.lock().child.take();
                        if let Some(mut child) = child {
                            process::stop(&mut child, Duration::from_secs(2));
                        }
                        reason
                    };
                    let mut inner = self.lock();
                    inner.child = None;
                    inner.stdin = None;
                    drop(inner);
                    // Clean up any surviving descendants in the dead daemon's process group (#235).
                    process::kill_process_group(pid);
                    reason
                }
            };
            if self.stopping() {
                break;
            }
            eprintln!("[dkg-mini] daemon {last_error}");
            failures += 1;
            if failures >= MAX_FAILURES {
                self.set(
                    app,
                    Status::Failed {
                        reason: format!("{last_error} ({failures} attempts)"),
                    },
                    None,
                );
                return;
            }
            let delay = backoff(failures);
            self.set(
                app,
                Status::Restarting {
                    attempt: failures + 1,
                    delay_ms: delay.as_millis() as u64,
                },
                None,
            );
            if self.pause(delay) {
                break;
            }
        }
        let _ = std::fs::remove_file(launch.data_dir.join(STATE_FILE));
    }

    /// Polls health every 100 ms until OK, the child exits, stop, or the ready timeout.
    fn wait_healthy(&self, port: u16) -> bool {
        let deadline = Instant::now() + READY_TIMEOUT;
        while Instant::now() < deadline {
            if self.exit_reason().is_some() || self.stopping() {
                return false;
            }
            if let Some(h) = health::probe(port, PROBE_TIMEOUT) {
                if h.ok && h.service == health::SERVICE {
                    return true;
                }
            }
            if self.pause(Duration::from_millis(100)) {
                return false;
            }
        }
        false
    }

    /// Polls the daemon's connection file for a token written by `pid`, up to `timeout`.
    /// The daemon writes `connection.json` after it starts listening, so the healthy
    /// probe can win the race; polling here closes that gap (and aborts fast on stop).
    fn wait_token(&self, path: &Path, pid: u32, timeout: Duration) -> Option<String> {
        let deadline = Instant::now() + timeout;
        loop {
            if self.exit_reason().is_some() || self.stopping() {
                return None;
            }
            if let Some(token) = read_token(path, pid) {
                return Some(token);
            }
            if Instant::now() >= deadline {
                return None;
            }
            if self.pause(Duration::from_millis(50)) {
                return None;
            }
        }
    }

    /// Waits for the running child to exit (checked once a second) or for stop.
    fn watch(&self) -> String {
        loop {
            if let Some(reason) = self.exit_reason() {
                return reason;
            }
            if self.pause(Duration::from_secs(1)) {
                return "stopped".into();
            }
        }
    }

    fn exit_reason(&self) -> Option<String> {
        let mut inner = self.lock();
        let child = inner.child.as_mut()?;
        match child.try_wait() {
            Ok(Some(status)) => Some(format!("exited with {status}")),
            Ok(None) => None,
            Err(err) => Some(format!("wait failed: {err}")),
        }
    }
}

fn locate(app: &tauri::AppHandle, data_dir: PathBuf) -> Result<Launch, String> {
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let node = exe
        .parent()
        .ok_or("executable has no parent dir")?
        .join(SIDECAR);
    let resources = app
        .path()
        .resource_dir()
        .map_err(|e| format!("resource dir: {e}"))?
        .join("daemon");
    let script = resources.join("dist").join("index.js");
    let preload = resources.join("exit-with-parent.cjs");
    for p in [&node, &script, &preload] {
        if !p.is_file() {
            return Err(format!("{} is missing", p.display()));
        }
    }
    Ok(Launch {
        node: process::plain_path(node),
        script: process::plain_path(script),
        preload: process::plain_path(preload),
        data_dir: process::plain_path(data_dir),
    })
}

fn preferred_port(data_dir: &Path) -> u16 {
    if let Some(p) = std::env::var("DKG_MINI_DAEMON_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
    {
        return p;
    }
    std::fs::read_to_string(data_dir.join(STATE_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str::<RunState>(&raw).ok())
        .map(|s| s.port)
        .filter(|p| *p != 0)
        .unwrap_or(DEFAULT_PORT)
}

fn write_run_state(data_dir: &Path, pid: u32, port: u16) {
    if let Ok(json) = serde_json::to_string(&RunState { pid, port }) {
        let _ = std::fs::write(data_dir.join(STATE_FILE), json);
    }
}

/// Kills a daemon left by a crashed shell: the pid in `daemon.json`, if it is our sidecar binary.
fn reap_orphan(launch: &Launch) {
    let Some(state) = std::fs::read_to_string(launch.data_dir.join(STATE_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str::<RunState>(&raw).ok())
    else {
        return;
    };
    let ours = |p: &Path| p.canonicalize().ok();
    if let Some(exe) = process::exe_of(state.pid) {
        if ours(&exe).is_some() && ours(&exe) == ours(&launch.node) {
            eprintln!("[dkg-mini] stopping orphaned daemon pid {}", state.pid);
            process::terminate_pid(state.pid);
        }
    }
}

fn spawn(launch: &Launch, port: u16) -> std::io::Result<(Child, Option<ChildStdin>)> {
    let log = open_log(&launch.data_dir)?;
    let mut cmd = Command::new(&launch.node);
    cmd.arg("--disable-warning=ExperimentalWarning")
        .arg("--require")
        .arg(&launch.preload)
        .arg(&launch.script)
        .current_dir(&launch.data_dir)
        .env("DAEMON_HOST", "127.0.0.1")
        .env("DAEMON_PORT", port.to_string())
        .env("DKG_MINI_DATA_DIR", &launch.data_dir)
        .env(
            "DKG_MINI_CONNECTION_FILE",
            launch.data_dir.join(CONNECTION_FILE),
        )
        .env("DKG_MINI_EXIT_WITH_PARENT", "1")
        .env("NODE_ENV", "production")
        // Desktop sidecar installs automatically enable zero-setup DKG node bootstrap unless disabled.
        .env(
            "DKG_MINI_AUTO_BOOTSTRAP_DKG",
            std::env::var("DKG_MINI_AUTO_BOOTSTRAP_DKG").unwrap_or_else(|_| "1".into()),
        )
        // A user's Node settings must not reach the bundled runtime (preloads, inspector).
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_REPL_EXTERNAL_MODULE")
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log.try_clone()?))
        .stderr(Stdio::from(log));
    process::configure(&mut cmd);
    let mut child = cmd.spawn()?;
    let stdin = child.stdin.take();
    Ok((child, stdin))
}

fn open_log(data_dir: &Path) -> std::io::Result<File> {
    let dir = data_dir.join("logs");
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("daemon.log");
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > LOG_ROTATE_BYTES {
        let _ = std::fs::rename(&path, dir.join("daemon.log.1"));
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_to_a_cap() {
        let ms: Vec<u128> = (1..=9).map(|n| backoff(n).as_millis()).collect();
        assert_eq!(
            ms,
            [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]
        );
        assert_eq!(backoff(0).as_millis(), 500);
        assert_eq!(backoff(u32::MAX).as_millis(), 30000);
    }

    #[test]
    fn pick_port_keeps_a_free_preferred_port_and_avoids_a_busy_one() {
        // A port freed a moment ago can be taken by another process on a busy host,
        // so one of a few fresh tries must keep the preferred port.
        assert!((0..8).any(|_| {
            let free = {
                let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                l.local_addr().unwrap().port()
            };
            pick_port(free).unwrap() == free
        }));
        let busy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let busy_port = busy.local_addr().unwrap().port();
        let got = pick_port(busy_port).unwrap();
        assert_ne!(got, busy_port);
        assert_ne!(got, 0);
        assert_ne!(pick_port(0).unwrap(), 0);
    }

    #[test]
    fn token_is_read_only_from_our_own_process() {
        let dir = std::env::temp_dir().join(format!("dkg-mini-conn-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(CONNECTION_FILE);
        std::fs::write(
            &file,
            r#"{"url":"http://127.0.0.1:5","token":"abc","pid":42,"updatedAt":"x"}"#,
        )
        .unwrap();
        assert_eq!(read_token(&file, 42).as_deref(), Some("abc"));
        assert_eq!(read_token(&file, 43), None, "stale file from another run");
        std::fs::write(&file, "not json").unwrap();
        assert_eq!(read_token(&file, 42), None);
        assert_eq!(read_token(&dir.join("missing.json"), 42), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn read_token_rejects_blank_tokens() {
        let dir = std::env::temp_dir().join(format!("dkg-mini-blank-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(CONNECTION_FILE);
        std::fs::write(
            &file,
            r#"{"url":"http://127.0.0.1:5","token":"","pid":42}"#,
        )
        .unwrap();
        assert_eq!(read_token(&file, 42), None, "empty token is not usable");
        std::fs::write(
            &file,
            r#"{"url":"http://127.0.0.1:5","token":"   ","pid":42}"#,
        )
        .unwrap();
        assert_eq!(read_token(&file, 42), None, "whitespace token is not usable");
        std::fs::write(
            &file,
            r#"{"url":"http://127.0.0.1:5","token":"abc","pid":42}"#,
        )
        .unwrap();
        assert_eq!(read_token(&file, 42).as_deref(), Some("abc"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn wait_token_polls_until_the_daemon_writes_the_file() {
        let dir = std::env::temp_dir().join(format!("dkg-mini-wait-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(CONNECTION_FILE);
        let pid = std::process::id();
        let writer = {
            let file = file.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                std::fs::write(
                    &file,
                    format!(r#"{{"url":"http://127.0.0.1:5","token":"late","pid":{pid}}}"#),
                )
                .unwrap();
            })
        };
        let supervisor = Supervisor::default();
        let token = supervisor.wait_token(&file, pid, Duration::from_secs(5));
        writer.join().unwrap();
        assert_eq!(token.as_deref(), Some("late"));

        assert_eq!(
            supervisor.wait_token(&dir.join("missing.json"), pid, Duration::from_millis(150)),
            None,
            "no file and a short timeout yields no token"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn preferred_port_uses_last_run_then_default() {
        let dir = std::env::temp_dir().join(format!("dkg-mini-port-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        if std::env::var_os("DKG_MINI_DAEMON_PORT").is_none() {
            assert_eq!(preferred_port(&dir), DEFAULT_PORT);
            write_run_state(&dir, 1, 45123);
            assert_eq!(preferred_port(&dir), 45123);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn status_serializes_for_the_webview() {
        let s = serde_json::to_string(&Status::Restarting {
            attempt: 2,
            delay_ms: 500,
        })
        .unwrap();
        assert_eq!(s, r#"{"state":"restarting","attempt":2,"delayMs":500}"#);
        let c = serde_json::to_string(&Connection {
            url: "http://127.0.0.1:1".into(),
            token: "t".into(),
        })
        .unwrap();
        assert_eq!(c, r#"{"url":"http://127.0.0.1:1","token":"t"}"#);
    }
}
