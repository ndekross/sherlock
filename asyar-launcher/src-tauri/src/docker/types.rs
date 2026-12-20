//! Wire types for the Docker built-in feature. Generated into
//! `../src/bindings.ts` by the `export_bindings` test — never hand-edit the
//! TypeScript side.

use serde::{Deserialize, Serialize};

/// One container row as shown in the Docker built-in view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainer {
    /// Full 64-character container ID (no `sha256:` prefix).
    pub id: String,
    /// Container names; Docker allows several aliases per container.
    pub names: Vec<String>,
    pub image: String,
    /// Docker lifecycle state: `running`, `exited`, `created`, …
    pub state: String,
    /// Human-readable status line, e.g. `Up 2 hours` or `Exited (0) 5 minutes ago`.
    pub status: String,
    /// Rendered port mappings, e.g. `0.0.0.0:8080->80/tcp`.
    pub ports: Vec<String>,
}

/// One-shot health probe for the Docker built-in. Drives which UI state the
/// view shows: missing CLI, offline daemon, or a usable install.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerStatus {
    /// Whether a usable `docker` CLI binary was found (PATH plus GUI fallbacks).
    pub cli_found: bool,
    /// Absolute path of the CLI that was found, when any.
    pub cli_path: Option<String>,
    /// Whether the daemon answered the probe command.
    pub daemon_reachable: bool,
    /// Human-readable reason when something is missing or unreachable.
    pub error: Option<String>,
}

/// A bounded log tail for one container.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerLogResult {
    pub container_id: String,
    /// Plain-text log tail (container stdout then stderr, already capped).
    pub text: String,
    /// True when the byte cap truncated the tail.
    pub truncated: bool,
}
