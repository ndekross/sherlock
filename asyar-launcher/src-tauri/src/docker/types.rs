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
    /// Docker Compose project name, from the `com.docker.compose.project`
    /// label. `None` for containers not managed by Compose; the view groups
    /// containers by this field.
    pub project: Option<String>,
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

/// One-shot live utilization snapshot for a single container, from
/// `docker stats --no-stream`. All values are Docker's own rendered
/// strings (e.g. `2.50%`, `256MiB / 7.77GiB`), never re-parsed or
/// re-formatted here — the detail view shows them as-is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerStats {
    /// Full 64-character container ID (no `sha256:` prefix).
    pub container_id: String,
    /// Container name (Docker's `Name` field).
    pub name: String,
    /// CPU usage as Docker renders it, e.g. `2.50%`.
    pub cpu_percent: String,
    /// Memory usage as Docker renders it, e.g. `256MiB / 7.77GiB`.
    pub memory_usage: String,
    /// Memory percentage as Docker renders it, e.g. `3.21%`.
    pub memory_percent: String,
    /// Network bytes received (Docker's `NetIO` input), e.g. `1.1kB`.
    /// `None` when the field is missing or malformed.
    pub network_rx: Option<String>,
    /// Network bytes sent (Docker's `NetIO` output), e.g. `500B`.
    /// `None` when the field is missing or malformed.
    pub network_tx: Option<String>,
    /// Block I/O read bytes (Docker's `BlockIO` input), e.g. `1.05MB`.
    /// `None` when the platform's stats row omits `BlockIO` (older Docker
    /// versions and some platforms do not report it) or it is malformed.
    pub block_read: Option<String>,
    /// Block I/O write bytes (Docker's `BlockIO` output), e.g. `0B`.
    /// `None` under the same conditions as [`DockerStats::block_read`].
    pub block_write: Option<String>,
}
