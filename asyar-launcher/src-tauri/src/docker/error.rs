//! Docker-specific errors and their mapping onto the host's [`AppError`].
//!
//! The command layer never leaks raw CLI output into diagnostics beyond a
//! trimmed, capped message; users see actionable text, logs keep the detail.

use crate::error::AppError;
use std::time::Duration;

#[derive(Debug, thiserror::Error)]
pub enum DockerError {
    /// No `docker` binary could be located on PATH or in the GUI fallbacks.
    #[error("docker CLI not found")]
    CliNotFound,

    /// The CLI ran but the daemon did not answer (Docker Desktop stopped,
    /// socket missing, permission denied, …). Carries the CLI's message.
    #[error("docker daemon unreachable: {0}")]
    DaemonUnreachable(String),

    /// The command exceeded its wall-clock deadline and was killed.
    #[error("docker command timed out after {0:?}")]
    Timeout(Duration),

    /// The command ran to completion with a non-zero exit code.
    #[error("docker command failed (exit {code:?}): {stderr}")]
    CommandFailed { code: Option<i32>, stderr: String },

    /// Platform constraint (e.g. Docker Desktop opening is macOS-only).
    #[error("{0}")]
    Platform(String),

    /// Input rejected before anything was spawned (bad container ID, …).
    #[error("{0}")]
    Validation(String),

    /// The command exited zero but its output did not match the expected
    /// shape (Docker schema drift, empty capture, …).
    #[error("docker command produced unparseable output: {0}")]
    MalformedOutput(String),
}

impl From<DockerError> for AppError {
    fn from(err: DockerError) -> Self {
        match err {
            DockerError::CliNotFound => AppError::Platform(
                "Docker CLI not found. Install Docker Desktop or the Docker CLI, then try again."
                    .to_string(),
            ),
            DockerError::DaemonUnreachable(msg) => {
                AppError::Platform(format!("Docker daemon unreachable. {msg}"))
            }
            DockerError::Timeout(d) => AppError::Platform(format!(
                "Docker command timed out after {}s. The daemon may be busy or unresponsive.",
                d.as_secs()
            )),
            DockerError::CommandFailed { code, stderr } => {
                let trimmed = stderr.trim();
                let message = if trimmed.is_empty() {
                    match code {
                        Some(c) => format!("docker command failed (exit {c})"),
                        None => "docker command failed".to_string(),
                    }
                } else {
                    trimmed.to_string()
                };
                AppError::Other(message)
            }
            DockerError::Platform(s) => AppError::Platform(s),
            DockerError::Validation(s) => AppError::Validation(s),
            DockerError::MalformedOutput(s) => {
                AppError::Other(format!("Unexpected Docker output: {s}"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_not_found_maps_to_platform_with_install_hint() {
        let err: AppError = DockerError::CliNotFound.into();
        assert!(
            matches!(&err, AppError::Platform(s) if s.contains("Install Docker")),
            "got {err:?}"
        );
    }

    #[test]
    fn daemon_unreachable_keeps_cli_message() {
        let err: AppError =
            DockerError::DaemonUnreachable("Cannot connect to the Docker daemon".into()).into();
        assert!(
            matches!(&err, AppError::Platform(s) if s.contains("Cannot connect to the Docker daemon")),
            "got {err:?}"
        );
    }

    #[test]
    fn timeout_mentions_the_deadline() {
        let err: AppError = DockerError::Timeout(Duration::from_secs(10)).into();
        assert!(
            matches!(&err, AppError::Platform(s) if s.contains("10")),
            "got {err:?}"
        );
    }

    #[test]
    fn command_failed_trims_stderr() {
        let err: AppError = DockerError::CommandFailed {
            code: Some(1),
            stderr: "  Error: No such container: abc\n\n".into(),
        }
        .into();
        assert!(
            matches!(&err, AppError::Other(s) if s == "Error: No such container: abc"),
            "got {err:?}"
        );
    }

    #[test]
    fn command_failed_without_stderr_falls_back_to_exit_code() {
        let err: AppError = DockerError::CommandFailed {
            code: Some(125),
            stderr: "  \n".into(),
        }
        .into();
        assert!(
            matches!(&err, AppError::Other(s) if s.contains("125")),
            "got {err:?}"
        );
    }

    #[test]
    fn validation_and_platform_pass_through() {
        let v: AppError = DockerError::Validation("bad id".into()).into();
        let p: AppError = DockerError::Platform("macos only".into()).into();
        assert!(
            matches!(v, AppError::Validation(ref s) if s == "bad id"),
            "got {v:?}"
        );
        assert!(
            matches!(p, AppError::Platform(ref s) if s == "macos only"),
            "got {p:?}"
        );
    }

    #[test]
    fn malformed_output_maps_to_other_with_context() {
        let e: AppError = DockerError::MalformedOutput("no parseable row".into()).into();
        assert!(
            matches!(e, AppError::Other(ref s) if s.contains("no parseable row")),
            "got {e:?}"
        );
    }
}
