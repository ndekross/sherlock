//! Tauri command layer for the Docker built-in feature.
//!
//! Host-only surface for the `docker` built-in feature: like `quit_app` and
//! the `system_actions` commands, these commands are not mapped in the
//! `asyar:api:*` permission table, so extension workers cannot reach the
//! Docker CLI through them. Exposing them to extensions would need a
//! dedicated permission plus consent wiring first.
//!
//! All commands are thin wrappers: the safety properties (fixed argument
//! arrays, container-ID validation, bounded output and deadlines) live in
//! [`crate::docker`], and every blocking platform call runs on Tauri's
//! thread pool instead of the main thread.

use crate::docker::error::DockerError;
use crate::docker::runner::RealCommandRunner;
use crate::docker::service::DockerService;
use crate::docker::types::{DockerContainer, DockerLogResult, DockerStats, DockerStatus};
use crate::error::AppError;

async fn spawn_blocking_result<T, F>(work: F) -> Result<T, AppError>
where
    F: FnOnce() -> Result<T, DockerError> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| AppError::Other(format!("docker task failed: {e}")))?
        .map_err(AppError::from)
}

fn service() -> DockerService {
    DockerService::new(Box::new(RealCommandRunner))
}

/// One-shot health probe: CLI presence (PATH scan plus the GUI-friendly
/// fallbacks) and daemon reachability. Never errors — the view renders from
/// the returned status instead.
#[tauri::command]
pub async fn docker_status() -> Result<DockerStatus, AppError> {
    spawn_blocking_result(move || Ok(service().status())).await
}

/// Running containers in the current Docker context.
#[tauri::command]
pub async fn docker_list_containers() -> Result<Vec<DockerContainer>, AppError> {
    spawn_blocking_result(move || service().list_containers()).await
}

/// Bounded plain-text log tail for one container. `tail` is clamped to
/// `[1, 500]`; omitted means the default (200).
#[tauri::command]
pub async fn docker_logs(id: String, tail: Option<u32>) -> Result<DockerLogResult, AppError> {
    spawn_blocking_result(move || service().logs(&id, tail)).await
}

/// One-shot live utilization snapshot (CPU, memory, network, block I/O) for
/// one container via `docker stats --no-stream`. The id must be the exact
/// container ID; anything else is rejected before any spawn.
#[tauri::command]
pub async fn docker_stats(id: String) -> Result<DockerStats, AppError> {
    spawn_blocking_result(move || service().stats(&id)).await
}

/// Graceful stop (SIGTERM, Docker's own escalation to SIGKILL). The id must
/// be the exact container ID; anything else is rejected before any spawn.
#[tauri::command]
pub async fn docker_stop(id: String) -> Result<(), AppError> {
    spawn_blocking_result(move || service().stop(&id)).await
}

/// Launch or activate Docker Desktop (macOS only).
#[tauri::command]
pub async fn docker_open_desktop() -> Result<(), AppError> {
    spawn_blocking_result(move || service().open_desktop()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn invalid_container_ids_are_rejected_before_any_spawn() {
        // The command layer forwards to the service, which validates the id
        // byte-wise before spawning anything. A shell-metachar id and an
        // uppercase id must both fail as Validation.
        for bad in ["not; a real id", "A3F8C1D2E4B5"] {
            let err = docker_stop(bad.to_string()).await.unwrap_err();
            assert!(
                matches!(err, AppError::Validation(_)),
                "expected Validation for {bad:?}, got {err:?}"
            );
            let err = docker_logs(bad.to_string(), None).await.unwrap_err();
            assert!(
                matches!(err, AppError::Validation(_)),
                "expected Validation for {bad:?}, got {err:?}"
            );
            let err = docker_stats(bad.to_string()).await.unwrap_err();
            assert!(
                matches!(err, AppError::Validation(_)),
                "expected Validation for {bad:?}, got {err:?}"
            );
        }
    }
}
