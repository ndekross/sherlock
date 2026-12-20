//! Bounded process execution for Docker commands.
//!
//! Every spawn goes through [`CommandRunner`] so the service layer can be
//! tested against fixtures. [`RealCommandRunner`] enforces the two safety
//! properties the Docker surface needs:
//!
//! - **Deadline** — pipe drains and child exit share one timeout. Dropping
//!   the reads closes both pipes even if a helper inherited the write ends.
//! - **Bounded capture** — each stream is read into memory up to `max_bytes`;
//!   anything beyond the cap is drained and discarded (the child must not
//!   block on a full pipe) and reported via [`CommandOutput::truncated`].

use crate::docker::error::DockerError;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};

/// Result of one bounded command run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    /// Exit code, or `None` when the process was signalled.
    pub code: Option<i32>,
    /// True when either stream exceeded its byte cap.
    pub truncated: bool,
}

impl CommandOutput {
    /// Convenience for tests and fixtures: successful output with empty stderr.
    pub fn ok(stdout: &str) -> Self {
        Self {
            stdout: stdout.to_string(),
            stderr: String::new(),
            code: Some(0),
            truncated: false,
        }
    }

    /// Convenience for tests and fixtures: non-zero exit with stderr text.
    pub fn fail(code: i32, stderr: &str) -> Self {
        Self {
            stdout: String::new(),
            stderr: stderr.to_string(),
            code: Some(code),
            truncated: false,
        }
    }
}

/// One bounded command execution. Implementations must honour `timeout` and
/// `max_bytes`; the service layer relies on both being enforced.
pub trait CommandRunner: Send + Sync {
    fn run(
        &self,
        program: &Path,
        args: &[&str],
        timeout: Duration,
        max_bytes: usize,
    ) -> Result<CommandOutput, DockerError>;
}

/// Called from the command layer's blocking pool.
pub struct RealCommandRunner;

impl CommandRunner for RealCommandRunner {
    fn run(
        &self,
        program: &Path,
        args: &[&str],
        timeout: Duration,
        max_bytes: usize,
    ) -> Result<CommandOutput, DockerError> {
        tauri::async_runtime::block_on(run_command(program, args, timeout, max_bytes))
    }
}

async fn run_command(
    program: &Path,
    args: &[&str],
    timeout: Duration,
    max_bytes: usize,
) -> Result<CommandOutput, DockerError> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut command = tokio::process::Command::new(program);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            DockerError::Platform(format!("Failed to spawn {}: {e}", program.display()))
        })?;

    let capture = async {
        // Reap only after EOF so the process group ID cannot be reused while
        // a descendant still owns a pipe.
        let ((stdout, out_truncated), (stderr, err_truncated)) = tokio::join!(
            read_bounded(child.stdout.take().expect("piped stdout"), max_bytes),
            read_bounded(child.stderr.take().expect("piped stderr"), max_bytes)
        );
        let status = child.wait().await.map_err(|e| {
            DockerError::Platform(format!("Failed to wait for {}: {e}", program.display()))
        })?;
        Ok(CommandOutput {
            stdout,
            stderr,
            code: status.code(),
            truncated: out_truncated || err_truncated,
        })
    };
    let result = tokio::time::timeout_at(deadline, capture)
        .await
        .unwrap_or(Err(DockerError::Timeout(timeout)));
    if result.is_err() {
        #[cfg(unix)]
        if let Some(pid) = child.id() {
            // SAFETY: process_group(0) gives this unreaped child its own group.
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        let _ = child.kill().await;
    }
    result
}

/// Reads a stream up to `max_bytes`, then keeps draining (discarding) so the
/// child never blocks on a full pipe. Returns `(text, truncated)`.
async fn read_bounded(mut reader: impl AsyncRead + Unpin, max_bytes: usize) -> (String, bool) {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut truncated = false;
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                let room = max_bytes.saturating_sub(buf.len());
                if room > 0 {
                    let take = n.min(room);
                    buf.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(_) => {
                truncated = true;
                break;
            }
        }
    }
    (String::from_utf8_lossy(&buf).into_owned(), truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn read_bounded_caps_at_max_bytes_and_flags_truncation() {
        let input: Vec<u8> = vec![b'x'; 500];
        let (text, truncated) = read_bounded(input.as_slice(), 100).await;
        assert_eq!(text.len(), 100);
        assert!(truncated);
    }

    #[tokio::test]
    async fn read_bounded_keeps_full_stream_when_under_cap() {
        let mut input: &[u8] = b"hello\n";
        let (text, truncated) = read_bounded(&mut input, 100).await;
        assert_eq!(text, "hello\n");
        assert!(!truncated);
    }

    #[tokio::test]
    async fn read_bounded_handles_exact_cap_boundary() {
        let mut input: &[u8] = b"12345";
        let (text, truncated) = read_bounded(&mut input, 5).await;
        assert_eq!(text, "12345");
        assert!(!truncated);
    }
}

#[cfg(unix)]
#[cfg(test)]
mod process_tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn real_runner_captures_stdout_and_exit_code() {
        let out = RealCommandRunner
            .run(
                Path::new("/bin/sh"),
                &["-c", "echo hello"],
                Duration::from_secs(5),
                64 * 1024,
            )
            .expect("spawn");
        assert_eq!(out.stdout, "hello\n");
        assert_eq!(out.code, Some(0));
        assert!(!out.truncated);
    }

    #[test]
    fn real_runner_captures_stderr_and_exit_code() {
        let out = RealCommandRunner
            .run(
                Path::new("/bin/sh"),
                &["-c", "echo oops >&2; exit 3"],
                Duration::from_secs(5),
                64 * 1024,
            )
            .expect("spawn");
        assert!(out.stderr.contains("oops"));
        assert_eq!(out.code, Some(3));
    }

    #[test]
    fn real_runner_caps_output_and_drains_without_deadlock() {
        // ~1.2 MB of output against a 100-byte cap: the reader must keep
        // draining (so the child never blocks) while capping what it keeps.
        let out = RealCommandRunner
            .run(
                Path::new("/bin/sh"),
                &["-c", "seq 1 200000"],
                Duration::from_secs(10),
                100,
            )
            .expect("spawn");
        assert!(out.stdout.len() <= 100, "got {} bytes", out.stdout.len());
        assert!(out.truncated);
        assert_eq!(out.code, Some(0));
    }

    #[test]
    fn real_runner_timeout_kills_the_child() {
        let started = Instant::now();
        let err = RealCommandRunner
            .run(
                Path::new("/bin/sh"),
                &["-c", "sleep 30"],
                Duration::from_millis(250),
                1024,
            )
            .expect_err("should time out");
        assert!(matches!(err, DockerError::Timeout(_)), "got {err:?}");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "timeout took {:?}; the deadline was not enforced",
            started.elapsed()
        );
    }

    #[test]
    fn real_runner_timeout_does_not_join_readers_past_the_deadline() {
        // The child backgrounds an orphan that inherits both pipes, then
        // hangs. When the deadline fires the child is killed, but the
        // orphan still holds the pipe write ends open — an unbounded reader
        // join would block until the orphan exits, far past the deadline.
        let started = Instant::now();
        let err = RealCommandRunner
            .run(
                Path::new("/bin/sh"),
                &["-c", "sleep 8 & exec sleep 8"],
                Duration::from_millis(250),
                1024,
            )
            .expect_err("should time out");
        assert!(matches!(err, DockerError::Timeout(_)), "got {err:?}");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "timeout path took {:?}; reader joins exceeded the deadline",
            started.elapsed()
        );
    }

    #[test]
    fn real_runner_normal_exit_is_bounded_when_an_orphan_holds_the_pipes() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let started = Instant::now();
        let err = RealCommandRunner
            .run(
                Path::new("/bin/sh"),
                &[
                    "-c",
                    "sleep 5 & echo $! > \"$1\"; exit 0",
                    "fixture",
                    pid_file.to_str().unwrap(),
                ],
                Duration::from_millis(300),
                1024,
            )
            .expect_err("pipe reads share the command deadline");
        assert!(matches!(err, DockerError::Timeout(_)));
        assert!(started.elapsed() < Duration::from_secs(2));
        let pid = std::fs::read_to_string(pid_file).unwrap();
        let ps = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", pid.trim()])
            .output()
            .unwrap();
        let state = String::from_utf8_lossy(&ps.stdout);
        assert!(
            state.trim().is_empty() || state.trim().starts_with('Z'),
            "descendant still active: {state}"
        );
    }

    #[test]
    fn real_runner_spawn_failure_is_a_platform_error() {
        let err = RealCommandRunner
            .run(
                Path::new("/nonexistent/sherlock-binary-xyz"),
                &[],
                Duration::from_secs(1),
                1024,
            )
            .expect_err("spawn must fail");
        assert!(matches!(err, DockerError::Platform(_)), "got {err:?}");
    }
}

/// Fixture runner for service-layer tests: replays canned results in order
/// and records every call. Never touches the real filesystem or Docker.
/// Clones share state, so a test can hand one clone to the service and keep
/// another to assert on recorded calls.
#[cfg(test)]
pub mod fake {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    /// Recorded `(cli, args)` pairs, in spawn order.
    pub type CallLog = Arc<Mutex<Vec<(String, Vec<String>)>>>;

    #[derive(Clone)]
    pub struct FakeCommandRunner {
        results: Arc<Mutex<VecDeque<Result<CommandOutput, DockerError>>>>,
        pub calls: CallLog,
    }

    impl FakeCommandRunner {
        pub fn new(results: Vec<Result<CommandOutput, DockerError>>) -> Self {
            Self {
                results: Arc::new(Mutex::new(VecDeque::from(results))),
                calls: Arc::new(Mutex::new(Vec::new())),
            }
        }

        /// Number of recorded calls.
        pub fn call_count(&self) -> usize {
            self.calls.lock().unwrap().len()
        }

        /// The program + args of the nth recorded call.
        pub fn call(&self, index: usize) -> (String, Vec<String>) {
            self.calls.lock().unwrap()[index].clone()
        }
    }

    impl CommandRunner for FakeCommandRunner {
        fn run(
            &self,
            program: &Path,
            args: &[&str],
            _timeout: Duration,
            _max_bytes: usize,
        ) -> Result<CommandOutput, DockerError> {
            self.calls.lock().unwrap().push((
                program.display().to_string(),
                args.iter().map(|a| a.to_string()).collect(),
            ));
            self.results
                .lock()
                .unwrap()
                .pop_front()
                .expect("FakeCommandRunner ran out of canned results")
        }
    }
}
