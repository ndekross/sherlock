//! Tauri command layer for one-shot system actions (sleep, lock, …).
//!
//! Host-only surface for the `system` built-in feature: like `quit_app`,
//! these commands are not mapped in the `asyar:api:*` permission table, so
//! extension workers cannot reach them through the broker. Exposing them to
//! extensions would need a dedicated permission plus consent wiring first.

use crate::error::AppError;
use crate::system_actions::{SystemAction, SystemActionsState};
use std::sync::Arc;
use tauri::State;

async fn spawn_blocking_result<T, F>(work: F) -> Result<T, AppError>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| AppError::Other(format!("system action task failed: {e}")))
}

/// Actions the current machine supports, in display order. Drives which
/// dynamic commands the `system` built-in feature registers in search.
///
/// Both commands are `async` so the blocking platform work (D-Bus calls on
/// Linux, process spawns on macOS, `SetSuspendState` blocking until resume
/// on Windows) runs on Tauri's thread pool instead of the main thread.
#[tauri::command]
pub async fn system_actions_supported(
    state: State<'_, Arc<SystemActionsState>>,
) -> Result<Vec<SystemAction>, AppError> {
    let state = Arc::clone(state.inner());
    spawn_blocking_result(move || state.supported()).await
}

#[tauri::command]
pub async fn system_action_run(
    state: State<'_, Arc<SystemActionsState>>,
    action: SystemAction,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    spawn_blocking_result(move || state.run(action)).await?
}

/// Host-only: the webview never receives camera frames or a media stream.
#[tauri::command]
pub fn show_camera_preview(
    window: tauri::WebviewWindow,
    frame: Option<[f64; 4]>,
) -> Result<(), AppError> {
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn sherlock_show_camera(window: *mut std::ffi::c_void, frame: *const f64);
        }
        if window.label() != "main" {
            return Err(AppError::Other("Camera requires the launcher".into()));
        }
        window
            .clone()
            .run_on_main_thread(move || {
                if let Ok(native) = window.ns_window() {
                    // SAFETY: AppKit receives the live launcher window on its main thread.
                    // The optional four doubles are read synchronously, never retained.
                    unsafe {
                        sherlock_show_camera(
                            native,
                            frame.as_ref().map_or(std::ptr::null(), |f| f.as_ptr()),
                        )
                    }
                }
            })
            .map_err(|e| AppError::Other(e.to_string()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, frame);
        Err(AppError::Other("Camera requires macOS".into()))
    }
}

/// Only the launcher may control its mounted native camera. No paths or media cross IPC.
#[tauri::command]
pub async fn camera_action(window: tauri::WebviewWindow, action: u32) -> Result<u32, AppError> {
    if window.label() != "main" || action > 7 {
        return Err(AppError::Other("Invalid camera action".into()));
    }
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn sherlock_camera_action(action: u32) -> u32;
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        window
            .run_on_main_thread(move || {
                // SAFETY: validated action, AppKit main thread, scalar values only.
                let _ = tx.send(unsafe { sherlock_camera_action(action) });
            })
            .map_err(|e| AppError::Other(e.to_string()))?;
        rx.await.map_err(|e| AppError::Other(e.to_string()))
    }
    #[cfg(not(target_os = "macos"))]
    Err(AppError::Other("Camera requires macOS".into()))
}

#[cfg(test)]
mod tests {
    use super::spawn_blocking_result;
    use crate::system_actions::fake::FakeBackend;
    use crate::system_actions::{SystemAction, SystemActionsState};

    #[test]
    fn supported_reflects_backend() {
        let state = SystemActionsState::new(Box::new(FakeBackend::new(vec![
            SystemAction::Sleep,
            SystemAction::LockScreen,
        ])));
        assert_eq!(
            state.supported(),
            vec![SystemAction::Sleep, SystemAction::LockScreen]
        );
    }

    #[test]
    fn run_rejects_action_missing_from_supported() {
        let fake = FakeBackend::new(vec![SystemAction::Sleep]);
        let state = SystemActionsState::new(Box::new(fake.clone()));
        assert!(state.run(SystemAction::ShutDown).is_err());
        assert!(fake.ran.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn blocking_helper_runs_work_off_the_async_thread() {
        let caller = std::thread::current().id();
        let worker = spawn_blocking_result(|| std::thread::current().id())
            .await
            .expect("blocking task");
        assert_ne!(caller, worker);
    }
}
