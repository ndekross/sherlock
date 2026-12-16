//! Targeted app placement: resolve a zero-based display index and compute
//! geometry preset actions relative to a chosen display.
//!
//! Reuses the window_management geometry preset IDs via
//! [`calculate_preset_action`]
//! so frontmost presets and targeted app placement share one vocabulary.

use std::time::Duration;

use crate::error::AppError;
use crate::window_management::layout::{calculate_preset_action, PresetAction};
use crate::window_management::types::WindowBounds;

/// Readiness polling interval while waiting for a just-launched app to
/// register. Runs off the main thread, so a short sleep is acceptable.
pub const LAUNCH_POLL_INTERVAL: Duration = Duration::from_millis(200);

/// Maximum readiness polls after `open -b`. Bounds the wait at
/// `LAUNCH_MAX_ATTEMPTS * LAUNCH_POLL_INTERVAL` (~5s by default).
pub const LAUNCH_MAX_ATTEMPTS: u32 = 25;

/// Resolves a zero-based display index against the currently connected
/// displays (same order as `window_management_get_monitors`).
///
/// An out-of-range index means the requested display disconnected; the
/// placement falls back to the primary display — the monitor anchored at
/// logical origin `(0, 0)` — or the first monitor when none matches.
pub fn resolve_display_index(monitors: &[WindowBounds], requested: usize) -> usize {
    if monitors.is_empty() {
        return 0;
    }
    if requested < monitors.len() {
        return requested;
    }
    monitors
        .iter()
        .position(|m| m.x == 0.0 && m.y == 0.0)
        .unwrap_or(0)
}

/// Computes the preset action for `preset_id` relative to the target display
/// `target`. The preset is evaluated with `target` as the only candidate
/// monitor, so geometry always resolves against the chosen display.
pub fn preset_action_for_monitor(
    preset_id: &str,
    target: &WindowBounds,
) -> Result<PresetAction, AppError> {
    calculate_preset_action(preset_id, target, std::slice::from_ref(target))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use crate::window_management::layout::PresetAction;
    use crate::window_management::types::WindowBounds;

    fn monitor(x: f64, y: f64, w: f64, h: f64) -> WindowBounds {
        WindowBounds {
            x,
            y,
            width: w,
            height: h,
        }
    }

    #[test]
    fn resolve_display_index_returns_requested_when_connected() {
        let monitors = vec![
            monitor(0.0, 0.0, 1920.0, 1080.0),
            monitor(1920.0, 0.0, 1920.0, 1080.0),
        ];
        assert_eq!(resolve_display_index(&monitors, 0), 0);
        assert_eq!(resolve_display_index(&monitors, 1), 1);
    }

    #[test]
    fn resolve_display_index_falls_back_to_primary_when_disconnected() {
        // The primary display is anchored at logical origin (0, 0); it is not
        // necessarily the first entry in the connected-display list.
        let monitors = vec![
            monitor(-1920.0, 0.0, 1920.0, 1080.0),
            monitor(0.0, 0.0, 2560.0, 1440.0),
            monitor(2560.0, 0.0, 1920.0, 1080.0),
        ];
        // A disconnected index must land on the primary, not blindly on 0.
        assert_eq!(resolve_display_index(&monitors, 7), 1);
        assert_eq!(resolve_display_index(&monitors, usize::MAX), 1);
    }

    #[test]
    fn resolve_display_index_falls_back_to_first_without_primary_origin() {
        let monitors = vec![monitor(100.0, 0.0, 1920.0, 1080.0)];
        assert_eq!(resolve_display_index(&monitors, 3), 0);
    }

    #[test]
    fn resolve_display_index_empty_monitors_is_zero() {
        assert_eq!(resolve_display_index(&[], 2), 0);
    }

    #[test]
    fn preset_action_for_monitor_uses_target_display_geometry() {
        // Second display sitting to the right of the primary.
        let target = monitor(1920.0, 0.0, 1920.0, 1080.0);
        match preset_action_for_monitor("left-half", &target).unwrap() {
            PresetAction::Bounds(u) => {
                assert_eq!(u.x, Some(1920.0));
                assert_eq!(u.y, Some(0.0));
                assert_eq!(u.width, Some(960.0));
                assert_eq!(u.height, Some(1080.0));
            }
            other => panic!("expected PresetAction::Bounds, got {other:?}"),
        }
    }

    #[test]
    fn preset_action_for_monitor_reuses_shared_preset_ids() {
        let target = monitor(0.0, 0.0, 1920.0, 1080.0);
        for preset in [
            "left-half",
            "right-half",
            "top-half",
            "bottom-half",
            "top-left-quarter",
            "bottom-right-quarter",
            "left-third",
            "center-third",
            "right-third",
            "left-two-thirds",
            "right-two-thirds",
            "first-fourth",
            "second-fourth",
            "third-fourth",
            "last-fourth",
            "center",
            "almost-maximize",
        ] {
            let action = preset_action_for_monitor(preset, &target);
            assert!(
                matches!(action, Ok(PresetAction::Bounds(_))),
                "preset {preset} should resolve to bounds on the target display"
            );
        }
    }

    #[test]
    fn preset_action_for_monitor_maximize_is_fullscreen() {
        let target = monitor(0.0, 0.0, 1920.0, 1080.0);
        assert_eq!(
            preset_action_for_monitor("maximize", &target).unwrap(),
            PresetAction::Fullscreen(true)
        );
    }

    #[test]
    fn preset_action_for_monitor_rejects_unknown_preset() {
        let target = monitor(0.0, 0.0, 1920.0, 1080.0);
        let err = preset_action_for_monitor("no-such-preset", &target).unwrap_err();
        assert!(matches!(err, AppError::Validation(_)), "got {err:?}");
    }

    #[test]
    fn launch_readiness_retry_is_bounded() {
        const { assert!(LAUNCH_MAX_ATTEMPTS > 0) };
        assert!(
            LAUNCH_POLL_INTERVAL.as_millis() >= 50,
            "poll interval must not be a busy loop"
        );
    }
}
