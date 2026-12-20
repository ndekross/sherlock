//! Docker built-in platform service.
//!
//! Host-only surface for the `docker` built-in feature: the Docker CLI is
//! invoked through fixed argument arrays (no shell), container IDs are
//! validated before use, and every spawn is bounded by a wall-clock deadline
//! and per-stream output caps. None of these commands are mapped in the
//! `asyar:api:*` permission table, so extension workers cannot reach them —
//! Docker execution must never be exposed to extensions.

pub mod error;
pub mod runner;
pub mod service;
pub mod types;

pub use error::DockerError;
pub use runner::{CommandOutput, CommandRunner, RealCommandRunner};
pub use service::DockerService;
pub use types::{DockerContainer, DockerLogResult, DockerStatus};
