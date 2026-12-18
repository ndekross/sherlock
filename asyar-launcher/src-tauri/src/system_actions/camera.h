// Shared contract for the native macOS Sherlock camera surface (camera.m).
//
// The webview never receives camera frames or media; this is the only
// programmatic surface. Rust declares matching `extern "C"` prototypes in
// commands/system_actions.rs, so keep signatures and numeric values stable.

#ifndef SHERLOCK_CAMERA_H
#define SHERLOCK_CAMERA_H

#include <stdint.h>

/// Actions accepted by sherlock_camera_action(). The numeric ids match the
/// frontend mapping in src/lib/ipc/systemActionCommands.ts.
enum SherlockCameraAction {
    SherlockCameraActionState = 0,          ///< Query state only; nothing changes.
    SherlockCameraActionPhoto = 1,          ///< Capture a still photo (JPEG).
    SherlockCameraActionStartRecording = 2, ///< Start a silent .mov recording.
    SherlockCameraActionStopRecording = 3,  ///< Stop and finalize the recording.
    SherlockCameraActionOpenFolder = 4,     ///< Open ~/Pictures/Sherlock Camera.
    SherlockCameraActionToggleLight = 5,    ///< Toggle the ring light.
    SherlockCameraActionConceal = 6,        ///< Hide the native mirror; recording continues.
    SherlockCameraActionReveal = 7,         ///< Unhide the native mirror.
};

/// Post-action state bitmask returned by sherlock_camera_action().
enum SherlockCameraFlags {
    SherlockCameraFlagRecording = 1u << 0, ///< A recording is in progress.
    SherlockCameraFlagLightOn = 1u << 1,   ///< The ring light is on.
    SherlockCameraFlagRejected = 1u << 2,  ///< The action was rejected (e.g. no camera).
};

#ifdef __cplusplus
extern "C" {
#endif

/// Runs one camera action and returns the post-action SherlockCameraFlags
/// bitmask. Runs on the AppKit main thread; off-main callers are marshalled
/// onto the main queue automatically.
uint32_t sherlock_camera_action(uint32_t action);

#ifdef __OBJC__
#import <AppKit/AppKit.h>

/// Tears down the live camera preview. Called when Sherlock hides or parks;
/// an in-progress recording is stopped and finalized first. Main thread only.
void sherlock_suspend_camera(void);

/// Mounts, repositions, or (with `frame == NULL`) removes the native camera
/// preview inside `window`. `frame` is a normalized [x, y, width, height]
/// rect in webview coordinates. Main thread only.
void sherlock_show_camera(NSWindow *window, const double *frame);
#endif

#ifdef __cplusplus
}
#endif

#endif // SHERLOCK_CAMERA_H