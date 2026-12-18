#![cfg(target_os = "macos")]

use std::ffi::c_void;
use std::ptr;

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject};
use objc2::{msg_send, msg_send_id};
use objc2_app_kit::{NSRunningApplication, NSWorkspace};
use objc2_foundation::NSString;
use tauri::Manager;

use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;

use super::types::{validate_bounds_update, DesktopRestoreReport, DesktopWindow};
use crate::error::AppError;
use crate::window_management::types::{AppWindowInfo, WindowBounds, WindowBoundsUpdate};

#[repr(C)]
struct CGPoint {
    x: f64,
    y: f64,
}
#[repr(C)]
struct CGSize {
    width: f64,
    height: f64,
}

const K_AX_VALUE_CG_POINT: u32 = 1;
const K_AX_VALUE_CG_SIZE: u32 = 2;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(
        option: u32,
        relative_to_window: u32,
    ) -> core_foundation::array::CFArrayRef;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> *mut c_void;
    fn AXUIElementCopyAttributeValue(
        element: *mut c_void,
        attribute: *mut c_void,
        value: *mut *mut c_void,
    ) -> i32;
    fn AXUIElementSetAttributeValue(
        element: *mut c_void,
        attribute: *mut c_void,
        value: *mut c_void,
    ) -> i32;
    fn AXUIElementPerformAction(element: *mut c_void, action: *mut c_void) -> i32;
    fn AXValueCreate(the_type: u32, value: *const c_void) -> *mut c_void;
    fn AXValueGetValue(value: *mut c_void, the_type: u32, value_ptr: *mut c_void) -> bool;
    fn _AXUIElementGetWindow(element: *mut c_void, wid: *mut u32) -> i32;
    fn CFRelease(cf: *mut c_void);
    static kCFBooleanTrue: *mut c_void;
    static kCFBooleanFalse: *mut c_void;
}

/// Gets the AX element for the frontmost app's focused window.
/// Caller must CFRelease the returned pointer.
unsafe fn get_focused_window_element() -> Result<*mut c_void, AppError> {
    let pid = crate::platform::macos::get_frontmost_app_pid()
        .ok_or_else(|| AppError::NotFound("frontmost app pid".to_string()))?;

    let app_element = AXUIElementCreateApplication(pid);
    if app_element.is_null() {
        return Err(AppError::Platform(
            "AXUIElementCreateApplication returned null".to_string(),
        ));
    }

    let focused_attr = NSString::from_str("AXFocusedWindow");
    let mut window_ref: *mut c_void = ptr::null_mut();
    let err = AXUIElementCopyAttributeValue(
        app_element,
        Retained::as_ptr(&focused_attr) as *mut _,
        &mut window_ref,
    );
    CFRelease(app_element);

    if err != 0 || window_ref.is_null() {
        return Err(AppError::Platform(format!(
            "AXFocusedWindow unavailable (code {err}). Ensure Accessibility permission is granted."
        )));
    }
    Ok(window_ref)
}

pub fn check_ax_permission() -> Result<(), AppError> {
    if !crate::platform::macos::is_accessibility_trusted() {
        return Err(AppError::Permission(
            "Accessibility permission required for WindowManagementService. \
             Enable it in System Settings > Privacy & Security > Accessibility."
                .to_string(),
        ));
    }
    Ok(())
}

pub fn get_window_bounds() -> Result<WindowBounds, AppError> {
    check_ax_permission()?;
    unsafe {
        let window_ref = get_focused_window_element()?;

        let pos_attr = NSString::from_str("AXPosition");
        let mut pos_ref: *mut c_void = ptr::null_mut();
        let err = AXUIElementCopyAttributeValue(
            window_ref,
            Retained::as_ptr(&pos_attr) as *mut _,
            &mut pos_ref,
        );
        if err != 0 || pos_ref.is_null() {
            CFRelease(window_ref);
            return Err(AppError::Platform(format!("AXPosition error: {err}")));
        }
        let mut point = CGPoint { x: 0.0, y: 0.0 };
        AXValueGetValue(
            pos_ref,
            K_AX_VALUE_CG_POINT,
            &mut point as *mut _ as *mut c_void,
        );
        CFRelease(pos_ref);

        let size_attr = NSString::from_str("AXSize");
        let mut size_ref: *mut c_void = ptr::null_mut();
        let err = AXUIElementCopyAttributeValue(
            window_ref,
            Retained::as_ptr(&size_attr) as *mut _,
            &mut size_ref,
        );
        if err != 0 || size_ref.is_null() {
            CFRelease(window_ref);
            return Err(AppError::Platform(format!("AXSize error: {err}")));
        }
        let mut size = CGSize {
            width: 0.0,
            height: 0.0,
        };
        AXValueGetValue(
            size_ref,
            K_AX_VALUE_CG_SIZE,
            &mut size as *mut _ as *mut c_void,
        );
        CFRelease(size_ref);
        CFRelease(window_ref);

        Ok(WindowBounds {
            x: point.x,
            y: point.y,
            width: size.width,
            height: size.height,
        })
    }
}

/// Writes the set fields of `update` onto a specific AX window element,
/// reading the current value for any axis the update leaves unset.
///
/// # Safety
/// `window_ref` must be a valid, retained AX window element owned by the caller.
unsafe fn apply_bounds_update(
    window_ref: *mut c_void,
    update: &WindowBoundsUpdate,
) -> Result<(), AppError> {
    // Write position if x or y was specified
    if update.x.is_some() || update.y.is_some() {
        let mut current_point = CGPoint { x: 0.0, y: 0.0 };
        if update.x.is_none() || update.y.is_none() {
            let pos_attr = NSString::from_str("AXPosition");
            let mut pos_ref: *mut c_void = ptr::null_mut();
            let err = AXUIElementCopyAttributeValue(
                window_ref,
                Retained::as_ptr(&pos_attr) as *mut _,
                &mut pos_ref,
            );
            if err != 0 || pos_ref.is_null() {
                return Err(AppError::Platform(format!("AXPosition read error: {err}")));
            }
            AXValueGetValue(
                pos_ref,
                K_AX_VALUE_CG_POINT,
                &mut current_point as *mut _ as *mut c_void,
            );
            CFRelease(pos_ref);
        }
        let point = CGPoint {
            x: update.x.unwrap_or(current_point.x),
            y: update.y.unwrap_or(current_point.y),
        };
        let ax_pos = AXValueCreate(K_AX_VALUE_CG_POINT, &point as *const _ as *const c_void);
        if ax_pos.is_null() {
            return Err(AppError::Platform(
                "AXValueCreate(CGPoint) failed".to_string(),
            ));
        }
        let write_pos_attr = NSString::from_str("AXPosition");
        let err = AXUIElementSetAttributeValue(
            window_ref,
            Retained::as_ptr(&write_pos_attr) as *mut _,
            ax_pos,
        );
        CFRelease(ax_pos);
        if err != 0 {
            return Err(AppError::Platform(format!("AXPosition write error: {err}")));
        }
    }

    // Write size if width or height was specified
    if update.width.is_some() || update.height.is_some() {
        let mut current_size = CGSize {
            width: 0.0,
            height: 0.0,
        };
        if update.width.is_none() || update.height.is_none() {
            let size_attr = NSString::from_str("AXSize");
            let mut size_ref: *mut c_void = ptr::null_mut();
            let err = AXUIElementCopyAttributeValue(
                window_ref,
                Retained::as_ptr(&size_attr) as *mut _,
                &mut size_ref,
            );
            if err != 0 || size_ref.is_null() {
                return Err(AppError::Platform(format!("AXSize read error: {err}")));
            }
            AXValueGetValue(
                size_ref,
                K_AX_VALUE_CG_SIZE,
                &mut current_size as *mut _ as *mut c_void,
            );
            CFRelease(size_ref);
        }
        let cgsize = CGSize {
            width: update.width.unwrap_or(current_size.width),
            height: update.height.unwrap_or(current_size.height),
        };
        let ax_size = AXValueCreate(K_AX_VALUE_CG_SIZE, &cgsize as *const _ as *const c_void);
        if ax_size.is_null() {
            return Err(AppError::Platform(
                "AXValueCreate(CGSize) failed".to_string(),
            ));
        }
        let write_size_attr = NSString::from_str("AXSize");
        let err = AXUIElementSetAttributeValue(
            window_ref,
            Retained::as_ptr(&write_size_attr) as *mut _,
            ax_size,
        );
        CFRelease(ax_size);
        if err != 0 {
            return Err(AppError::Platform(format!("AXSize write error: {err}")));
        }
    }

    Ok(())
}

/// Toggles fullscreen on a specific AX window element.
///
/// # Safety
/// `window_ref` must be a valid, retained AX window element owned by the caller.
unsafe fn set_fullscreen_for_element(
    window_ref: *mut c_void,
    enable: bool,
) -> Result<(), AppError> {
    let value = if enable {
        kCFBooleanTrue
    } else {
        kCFBooleanFalse
    };
    let full_attr = NSString::from_str("AXFullScreen");
    AXUIElementSetAttributeValue(window_ref, Retained::as_ptr(&full_attr) as *mut _, value);
    Ok(())
}

pub fn set_window_bounds(update: &WindowBoundsUpdate) -> Result<(), AppError> {
    check_ax_permission()?;
    unsafe {
        // Acquire window element once — all reads and writes use this same ref.
        let window_ref = get_focused_window_element()?;
        let result = apply_bounds_update(window_ref, update);
        CFRelease(window_ref);
        result
    }
}

pub fn set_window_fullscreen(enable: bool) -> Result<(), AppError> {
    check_ax_permission()?;
    unsafe {
        let window_ref = get_focused_window_element()?;
        let result = set_fullscreen_for_element(window_ref, enable);
        CFRelease(window_ref);
        result
    }
}

unsafe fn ax_window(pid: i32, target_wid: u32) -> Option<CFType> {
    let app_elem = AXUIElementCreateApplication(pid);
    if app_elem.is_null() {
        return None;
    }
    let windows_attr = NSString::from_str("AXWindows");
    let mut windows_ref: *mut c_void = ptr::null_mut();
    let err = AXUIElementCopyAttributeValue(
        app_elem,
        Retained::as_ptr(&windows_attr) as *mut _,
        &mut windows_ref,
    );
    CFRelease(app_elem);
    if err != 0 || windows_ref.is_null() {
        return None;
    }

    let win_array: CFArray<CFType> = CFArray::wrap_under_create_rule(windows_ref as _);
    for i in 0..win_array.len() {
        if let Some(w) = win_array.get(i) {
            let win_elem = w.as_CFTypeRef() as *mut c_void;
            let mut elem_wid: u32 = 0;
            if _AXUIElementGetWindow(win_elem, &mut elem_wid) == 0 && elem_wid == target_wid {
                return Some(CFType::wrap_under_get_rule(w.as_CFTypeRef()));
            }
        }
    }
    None
}

unsafe fn get_window_title_via_ax(pid: i32, target_wid: u32) -> Option<String> {
    let window = ax_window(pid, target_wid)?;
    let win_elem = window.as_CFTypeRef() as *mut c_void;
    let title_attr = NSString::from_str("AXTitle");
    let mut title_ref: *mut c_void = ptr::null_mut();
    if AXUIElementCopyAttributeValue(
        win_elem,
        Retained::as_ptr(&title_attr) as *mut _,
        &mut title_ref,
    ) == 0
        && !title_ref.is_null()
    {
        let cf_title: CFString = CFString::wrap_under_create_rule(title_ref as _);
        let title_str = cf_title.to_string();
        if !title_str.trim().is_empty() {
            return Some(title_str);
        }
    }
    None
}

/// Enumerates on-screen and active windows using CoreGraphics and Accessibility.
pub fn list_windows(app: &tauri::AppHandle) -> Result<Vec<AppWindowInfo>, AppError> {
    let icon_cache_dir = app.path().app_data_dir().map(|d| d.join("icon_cache")).ok();
    enumerate_windows(icon_cache_dir, None)
}

pub fn capture_desktop() -> Result<Vec<DesktopWindow>, AppError> {
    check_ax_permission()?;
    let mut frames = Vec::new();
    enumerate_windows(None, Some(&mut frames))?;
    Ok(frames)
}

fn enumerate_windows(
    icon_cache_dir: Option<std::path::PathBuf>,
    mut frames: Option<&mut Vec<DesktopWindow>>,
) -> Result<Vec<AppWindowInfo>, AppError> {
    let our_pid = std::process::id() as i32;

    unsafe {
        // kCGWindowListOptionOnScreenOnly (1) | kCGWindowListExcludeDesktopElements (16)
        let window_list_ref = CGWindowListCopyWindowInfo(1 | 16, 0);
        if window_list_ref.is_null() {
            return Ok(Vec::new());
        }

        let window_list: CFArray<CFType> = CFArray::wrap_under_create_rule(window_list_ref);
        let count = window_list.len();

        let mut results = Vec::new();
        let mut found_focused = false;

        let layer_key = CFString::new("kCGWindowLayer");
        let bounds_key = CFString::new("kCGWindowBounds");
        let name_key = CFString::new("kCGWindowName");
        let owner_name_key = CFString::new("kCGWindowOwnerName");
        let pid_key = CFString::new("kCGWindowOwnerPID");
        let num_key = CFString::new("kCGWindowNumber");
        let is_onscreen_key = CFString::new("kCGWindowIsOnscreen");

        let app_class = AnyClass::get("NSRunningApplication");

        for i in 0..count {
            let item = match window_list.get(i) {
                Some(it) => it,
                None => continue,
            };

            let dict_ref = item.as_CFTypeRef() as core_foundation::dictionary::CFDictionaryRef;
            if dict_ref.is_null() {
                continue;
            }
            let dict: CFDictionary<CFString, CFType> = CFDictionary::wrap_under_get_rule(dict_ref);

            // Layer 0 is normal user application windows
            let layer = dict
                .find(&layer_key)
                .and_then(|v| v.downcast::<CFNumber>())
                .and_then(|n| n.to_i32())
                .unwrap_or(-1);
            if layer != 0 {
                continue;
            }

            // PID check
            let pid = dict
                .find(&pid_key)
                .and_then(|v| v.downcast::<CFNumber>())
                .and_then(|n| n.to_i32())
                .unwrap_or(0);
            if pid <= 0 || pid == our_pid {
                continue;
            }

            // Window ID
            let wid = dict
                .find(&num_key)
                .and_then(|v| v.downcast::<CFNumber>())
                .and_then(|n| n.to_i64())
                .unwrap_or(0) as u32;
            if wid == 0 {
                continue;
            }

            // Check dimensions (must be > 50x50 to avoid invisible/helper windows)
            let mut bounds = None;
            if let Some(bounds_val) = dict.find(&bounds_key) {
                let bounds_dict_ref =
                    bounds_val.as_CFTypeRef() as core_foundation::dictionary::CFDictionaryRef;
                if !bounds_dict_ref.is_null() {
                    let bdict: CFDictionary<CFString, CFType> =
                        CFDictionary::wrap_under_get_rule(bounds_dict_ref);
                    let w_key = CFString::new("Width");
                    let h_key = CFString::new("Height");
                    let width = bdict
                        .find(&w_key)
                        .and_then(|v| v.downcast::<CFNumber>())
                        .and_then(|n| n.to_f64())
                        .unwrap_or(0.0);
                    let height = bdict
                        .find(&h_key)
                        .and_then(|v| v.downcast::<CFNumber>())
                        .and_then(|n| n.to_f64())
                        .unwrap_or(0.0);
                    if width < 50.0 || height < 50.0 {
                        continue;
                    }
                    let coord = |key| {
                        bdict
                            .find(CFString::new(key))
                            .and_then(|v| v.downcast::<CFNumber>())
                            .and_then(|n| n.to_f64())
                    };
                    if let (Some(x), Some(y)) = (coord("X"), coord("Y")) {
                        bounds = Some(WindowBounds {
                            x,
                            y,
                            width,
                            height,
                        });
                    }
                }
            }

            // Running application metadata
            let running_app: *mut AnyObject = if let Some(cls) = app_class {
                msg_send![cls, runningApplicationWithProcessIdentifier: pid]
            } else {
                ptr::null_mut()
            };

            let mut app_name = String::new();
            let mut app_bundle_id = None;
            let mut app_path = None;
            let mut app_icon = None;

            if !running_app.is_null() {
                // Filter regular GUI apps (activationPolicy == 0)
                let policy: isize = msg_send![running_app, activationPolicy];
                if policy != 0 {
                    continue;
                }

                let name_obj: Option<Retained<NSString>> = msg_send_id![running_app, localizedName];
                if let Some(n) = name_obj {
                    app_name = n.to_string();
                }

                let bid_obj: Option<Retained<NSString>> =
                    msg_send_id![running_app, bundleIdentifier];
                if let Some(b) = bid_obj {
                    app_bundle_id = Some(b.to_string());
                }

                let url: *mut AnyObject = msg_send![running_app, bundleURL];
                if !url.is_null() {
                    let path_obj: Option<Retained<NSString>> = msg_send_id![url, path];
                    if let Some(p) = path_obj {
                        let path_str = p.to_string();
                        if let Some(ref cache_dir) = icon_cache_dir {
                            app_icon =
                                crate::application::service::extract_app_icon(&path_str, cache_dir);
                        }
                        app_path = Some(path_str);
                    }
                }
            }

            if app_name.is_empty() {
                app_name = dict
                    .find(&owner_name_key)
                    .and_then(|v| v.downcast::<CFString>())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| "Unknown".to_string());
            }

            if let Some(out) = frames.as_mut() {
                // The standalone Android emulator is a QEMU process without a bundle.
                // Its toolbar and transient notices are separate layer-zero windows.
                if app_bundle_id.is_none()
                    && bounds
                        .as_ref()
                        .is_some_and(|b| b.width >= 120. && b.height >= 120.)
                {
                    if let Some(device) =
                        NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
                            .and_then(|app| running_avd(&app))
                    {
                        app_name = format!("Android Emulator ({device})");
                        app_bundle_id = Some(format!("{AVD_PREFIX}{device}"));
                        app_path = None;
                    }
                }
                if let (Some(bounds), Some(bundle_id)) = (bounds, app_bundle_id) {
                    out.push(DesktopWindow {
                        id: format!("macos:{pid}:{wid}"),
                        bundle_id,
                        app_path,
                        app_name,
                        bounds,
                    });
                }
                continue;
            }
            let mut title = dict
                .find(&name_key)
                .and_then(|v| v.downcast::<CFString>())
                .map(|s| s.to_string())
                .unwrap_or_default();

            if title.trim().is_empty() {
                if let Some(ax_title) = get_window_title_via_ax(pid, wid) {
                    title = ax_title;
                }
            }

            if title.trim().is_empty() {
                continue;
            }

            let is_onscreen = dict
                .find(&is_onscreen_key)
                .and_then(|v| v.downcast::<CFBoolean>())
                .map(bool::from)
                .unwrap_or(true);

            let is_focused = if !found_focused {
                found_focused = true;
                true
            } else {
                false
            };

            results.push(AppWindowInfo {
                id: format!("macos:{pid}:{wid}"),
                pid,
                app_name,
                app_bundle_id,
                title: title.trim().to_string(),
                is_minimized: !is_onscreen,
                is_focused,
                app_icon,
            });
        }

        Ok(results)
    }
}

const AVD_PREFIX: &str = "android-avd:";

fn valid_device(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
}

fn avd_name(args: &str) -> Option<&str> {
    let mut words = args.split_whitespace();
    while let Some(word) = words.next() {
        if word == "-avd" {
            return words.next().filter(|s| valid_device(s));
        }
        if let Some(name) = word.strip_prefix('@') {
            return valid_device(name).then_some(name);
        }
    }
    None
}

fn running_avd(app: &NSRunningApplication) -> Option<String> {
    let exe = unsafe { app.executableURL()?.path()? }.to_string();
    if !exe.contains("/emulator/qemu/darwin-") || !exe.contains("/qemu-system-") {
        return None;
    }
    let pid = unsafe { app.processIdentifier() };
    let output = std::process::Command::new("/bin/ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "command="])
        .output()
        .ok()?;
    avd_name(std::str::from_utf8(&output.stdout).ok()?).map(str::to_owned)
}

fn open_avd(name: &str) -> Result<(), AppError> {
    if !valid_device(name) {
        return Err(AppError::Validation("Invalid Android device name".into()));
    }
    unsafe {
        let apps = NSWorkspace::sharedWorkspace().runningApplications();
        for app in apps.iter() {
            if running_avd(app).as_deref() == Some(name) {
                app.unhide();
                return Ok(());
            }
        }
    }
    let sdk = std::env::var_os("ANDROID_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join("Library/Android/sdk")))
        .filter(|p| p.is_absolute())
        .ok_or_else(|| AppError::NotFound("Android SDK".into()))?;
    use std::process::{Command, Stdio};
    let mut child = Command::new(sdk.join("emulator/emulator"))
        .args(["-avd", name])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| AppError::Platform(e.to_string()))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

fn matches_app(saved: &DesktopWindow, current: &DesktopWindow) -> bool {
    saved.bundle_id == current.bundle_id
        && (saved.app_path.is_none() || saved.app_path == current.app_path)
}

fn find_frame<'a>(
    saved: &DesktopWindow,
    all: &[DesktopWindow],
    live: &'a [DesktopWindow],
) -> Option<&'a DesktopWindow> {
    let mut candidates = live.iter().filter(|w| matches_app(saved, w));
    if let Some(exact) = candidates.clone().find(|w| w.id == saved.id) {
        return Some(exact);
    }
    // After an app restart, never guess between multiple documents.
    let only = candidates.next()?;
    (candidates.next().is_none() && all.iter().filter(|w| matches_app(saved, w)).count() == 1)
        .then_some(only)
}

fn restore_frame(current: &DesktopWindow, target: &WindowBounds) -> Result<(), AppError> {
    let old = &current.bounds;
    if old == target {
        return Ok(());
    }
    let resize = old.width != target.width || old.height != target.height;
    let update = WindowBoundsUpdate {
        x: Some(target.x),
        y: Some(target.y),
        width: resize.then_some(target.width),
        height: resize.then_some(target.height),
    };
    validate_bounds_update(&update)?;
    let missing = || AppError::NotFound("Window closed".into());
    let (pid, wid) = current
        .id
        .strip_prefix("macos:")
        .and_then(|s| s.split_once(':'))
        .ok_or_else(missing)?;
    unsafe {
        let window = ax_window(
            pid.parse().map_err(|_| missing())?,
            wid.parse().map_err(|_| missing())?,
        )
        .ok_or_else(missing)?;
        let element = window.as_CFTypeRef() as *mut c_void;
        apply_bounds_update(element, &update)?;
        // macOS can clamp a large window's origin before shrinking it.
        if resize {
            apply_bounds_update(
                element,
                &WindowBoundsUpdate {
                    width: None,
                    height: None,
                    ..update
                },
            )?;
        }
    }
    Ok(())
}

pub fn restore_desktop(
    saved: Vec<DesktopWindow>,
    launchers: &std::path::Path,
) -> Result<DesktopRestoreReport, AppError> {
    check_ax_permission()?;
    let report = restore_with_launch(
        &saved,
        capture_desktop()?,
        |frame| launch_snapshot_app(frame, launchers),
        capture_desktop,
    )?;
    for pid in other_app_pids(&saved, &capture_desktop()?, &report) {
        unsafe {
            if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
                if !app.hide() {
                    log::warn!("Could not hide application {pid}");
                }
            }
        }
    }
    Ok(report)
}

fn other_app_pids(
    saved: &[DesktopWindow],
    live: &[DesktopWindow],
    report: &DesktopRestoreReport,
) -> Vec<i32> {
    if saved.is_empty() || !report.failed.is_empty() || !report.skipped.is_empty() {
        return vec![];
    }
    let mut pids = Vec::new();
    for frame in live {
        if saved.iter().any(|s| matches_app(s, frame)) {
            continue;
        }
        if let Some(pid) = frame
            .id
            .strip_prefix("macos:")
            .and_then(|id| id.split_once(':'))
            .and_then(|(pid, _)| pid.parse::<i32>().ok())
        {
            if pid > 0 && pid != std::process::id() as i32 && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

fn launch_snapshot_app(frame: &DesktopWindow, launchers: &std::path::Path) -> Result<(), AppError> {
    let id = &frame.bundle_id;
    if let Some(name) = id.strip_prefix(AVD_PREFIX) {
        return open_avd(name);
    }
    if id.is_empty()
        || id.starts_with(['.', '-'])
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
    {
        return Err(AppError::Validation("Invalid bundle identifier".into()));
    }
    let local = launchers.join(id);
    let pinned = local.join("app").canonicalize().ok();
    let mut open = std::process::Command::new("/usr/bin/open");
    if let Some(path) = frame
        .app_path
        .as_deref()
        .map(std::path::Path::new)
        .or(pinned.as_deref())
    {
        if !path.is_absolute() || path.extension().is_none_or(|ext| ext != "app") {
            return Err(AppError::Validation("Invalid application path".into()));
        }
        let info = plist::Value::from_file(path.join("Contents/Info.plist"))
            .map_err(|e| AppError::NotFound(e.to_string()))?;
        if info
            .as_dictionary()
            .and_then(|d| d.get("CFBundleIdentifier"))
            .and_then(plist::Value::as_string)
            != Some(id.as_str())
        {
            return Err(AppError::Validation("Application identity changed".into()));
        }
        open.arg(path);
        // Only a local, explicitly pinned app can receive a project argument.
        if pinned.as_deref() == Some(path) && local.join("project").is_symlink() {
            let project = local
                .join("project")
                .canonicalize()
                .map_err(|e| AppError::NotFound(e.to_string()))?;
            open.arg("--args").arg(project);
        }
    } else {
        open.arg("-b").arg(id);
    }
    let status = open
        .status()
        .map_err(|e| AppError::Platform(e.to_string()))?;
    if !status.success() {
        return Err(AppError::NotFound(id.clone()));
    }
    Ok(())
}

fn restore_with_launch(
    saved: &[DesktopWindow],
    mut live: Vec<DesktopWindow>,
    mut launch: impl FnMut(&DesktopWindow) -> Result<(), AppError>,
    mut capture: impl FnMut() -> Result<Vec<DesktopWindow>, AppError>,
) -> Result<DesktopRestoreReport, AppError> {
    use super::placement::{LAUNCH_MAX_ATTEMPTS, LAUNCH_POLL_INTERVAL};
    let mut seen = std::collections::HashSet::new();
    let mut pending = Vec::new();
    for frame in saved {
        if live.iter().any(|w| matches_app(frame, w))
            || !seen.insert((&frame.bundle_id, &frame.app_path))
        {
            continue;
        }
        match launch(frame) {
            Ok(()) => pending.push(frame),
            Err(error) => log::warn!("Could not open {}: {error}", frame.bundle_id),
        }
    }
    // Share one readiness deadline across all launched apps.
    let attempts = if pending.iter().any(|f| f.bundle_id.starts_with(AVD_PREFIX)) {
        LAUNCH_MAX_ATTEMPTS * 4
    } else {
        LAUNCH_MAX_ATTEMPTS
    };
    for _ in 0..attempts {
        if pending.is_empty() {
            break;
        }
        std::thread::sleep(LAUNCH_POLL_INTERVAL);
        live = capture()?;
        pending.retain(|frame| !live.iter().any(|w| matches_app(frame, w)));
    }
    let mut report = restore_frames(saved, &live);
    for frame in saved {
        if !live.iter().any(|w| matches_app(frame, w)) && !report.failed.contains(&frame.app_name) {
            report.failed.push(frame.app_name.clone());
        }
    }
    report.skipped.retain(|name| !report.failed.contains(name));
    Ok(report)
}

fn restore_frames(saved: &[DesktopWindow], live: &[DesktopWindow]) -> DesktopRestoreReport {
    let mut report = DesktopRestoreReport::default();
    for frame in saved {
        let names = match find_frame(frame, saved, live) {
            None => &mut report.skipped,
            Some(current) => match restore_frame(current, &frame.bounds) {
                Ok(()) => continue,
                Err(error) => {
                    log::warn!("Could not restore {}: {error}", frame.bundle_id);
                    &mut report.failed
                }
            },
        };
        if !names.contains(&frame.app_name) {
            names.push(frame.app_name.clone());
        }
    }
    report
}

/// Brings a specific window to the foreground and focuses it.
pub fn focus_window(id: &str) -> Result<(), AppError> {
    check_ax_permission()?;

    let parts: Vec<&str> = id.split(':').collect();
    if parts.len() < 3 || parts[0] != "macos" {
        return Err(AppError::Validation(format!(
            "Invalid macOS window ID: {id}"
        )));
    }
    let pid: i32 = parts[1]
        .parse()
        .map_err(|_| AppError::Validation(format!("Invalid pid in window ID: {id}")))?;
    let wid: u32 = parts[2]
        .parse()
        .map_err(|_| AppError::Validation(format!("Invalid wid in window ID: {id}")))?;

    unsafe {
        // 1. Activate application
        if let Some(cls) = AnyClass::get("NSRunningApplication") {
            let app: *mut AnyObject = msg_send![cls, runningApplicationWithProcessIdentifier: pid];
            if !app.is_null() {
                // NSApplicationActivateIgnoringOtherApps = 1 << 1 = 2
                let _: bool = msg_send![app, activateWithOptions: 2u64];
            }
        }

        // 2. Locate window element via Accessibility API and focus
        let app_elem = AXUIElementCreateApplication(pid);
        if app_elem.is_null() {
            return Err(AppError::Platform(
                "Failed to create AX element for app".to_string(),
            ));
        }

        let windows_attr = NSString::from_str("AXWindows");
        let mut windows_ref: *mut c_void = ptr::null_mut();
        let err = AXUIElementCopyAttributeValue(
            app_elem,
            Retained::as_ptr(&windows_attr) as *mut _,
            &mut windows_ref,
        );
        if err != 0 || windows_ref.is_null() {
            CFRelease(app_elem);
            return Err(AppError::Platform(format!("AXWindows unavailable: {err}")));
        }

        let win_array: CFArray<CFType> = CFArray::wrap_under_create_rule(windows_ref as _);
        let mut target_window: *mut c_void = ptr::null_mut();

        for i in 0..win_array.len() {
            if let Some(w) = win_array.get(i) {
                let win_elem = w.as_CFTypeRef() as *mut c_void;
                let mut elem_wid: u32 = 0;
                if _AXUIElementGetWindow(win_elem, &mut elem_wid) == 0 && elem_wid == wid {
                    target_window = win_elem;
                    break;
                }
            }
        }

        // Fallback: if not matched by wid, use first window in array
        if target_window.is_null() && !win_array.is_empty() {
            if let Some(w) = win_array.get(0) {
                target_window = w.as_CFTypeRef() as *mut c_void;
            }
        }

        if !target_window.is_null() {
            // Restore if minimized
            let min_attr = NSString::from_str("AXMinimized");
            AXUIElementSetAttributeValue(
                target_window,
                Retained::as_ptr(&min_attr) as *mut _,
                kCFBooleanFalse,
            );

            // Raise window
            let raise_action = NSString::from_str("AXRaise");
            AXUIElementPerformAction(target_window, Retained::as_ptr(&raise_action) as *mut _);

            // Focus window
            let focus_attr = NSString::from_str("AXFocusedWindow");
            AXUIElementSetAttributeValue(
                app_elem,
                Retained::as_ptr(&focus_attr) as *mut _,
                target_window,
            );
        }

        CFRelease(app_elem);
    }

    Ok(())
}

/// Closes a specific window using the Accessibility API close action.
pub fn close_window(id: &str) -> Result<(), AppError> {
    check_ax_permission()?;

    let parts: Vec<&str> = id.split(':').collect();
    if parts.len() < 3 || parts[0] != "macos" {
        return Err(AppError::Validation(format!(
            "Invalid macOS window ID: {id}"
        )));
    }
    let pid: i32 = parts[1]
        .parse()
        .map_err(|_| AppError::Validation(format!("Invalid pid in window ID: {id}")))?;
    let wid: u32 = parts[2]
        .parse()
        .map_err(|_| AppError::Validation(format!("Invalid wid in window ID: {id}")))?;

    unsafe {
        let app_elem = AXUIElementCreateApplication(pid);
        if app_elem.is_null() {
            return Err(AppError::Platform(
                "Failed to create AX element for app".to_string(),
            ));
        }

        let windows_attr = NSString::from_str("AXWindows");
        let mut windows_ref: *mut c_void = ptr::null_mut();
        let err = AXUIElementCopyAttributeValue(
            app_elem,
            Retained::as_ptr(&windows_attr) as *mut _,
            &mut windows_ref,
        );
        if err != 0 || windows_ref.is_null() {
            CFRelease(app_elem);
            return Err(AppError::Platform(format!("AXWindows unavailable: {err}")));
        }

        let win_array: CFArray<CFType> = CFArray::wrap_under_create_rule(windows_ref as _);
        for i in 0..win_array.len() {
            if let Some(w) = win_array.get(i) {
                let win_elem = w.as_CFTypeRef() as *mut c_void;
                let mut elem_wid: u32 = 0;
                if _AXUIElementGetWindow(win_elem, &mut elem_wid) == 0 && elem_wid == wid {
                    let close_attr = NSString::from_str("AXCloseButton");
                    let mut close_btn: *mut c_void = ptr::null_mut();
                    if AXUIElementCopyAttributeValue(
                        win_elem,
                        Retained::as_ptr(&close_attr) as *mut _,
                        &mut close_btn,
                    ) == 0
                        && !close_btn.is_null()
                    {
                        let press_action = NSString::from_str("AXPress");
                        AXUIElementPerformAction(
                            close_btn,
                            Retained::as_ptr(&press_action) as *mut _,
                        );
                        CFRelease(close_btn);
                    }
                    break;
                }
            }
        }
        CFRelease(app_elem);
    }

    Ok(())
}

/// Finds the process ID of the running application with the exact bundle ID.
///
/// Resolution goes through `NSRunningApplication` — never the frontmost app —
/// so the result is an exact bundle-ID match. Returns `None` when no such
/// application is running (or the bundle ID is empty).
pub fn find_app_pid(bundle_id: &str) -> Option<i32> {
    if bundle_id.is_empty() {
        return None;
    }
    unsafe {
        let cls = AnyClass::get("NSRunningApplication")?;
        let bid = NSString::from_str(bundle_id);
        // `+[NSRunningApplication runningApplicationsWithBundleIdentifier:]`
        // returns an array; an empty or nil result means the app is not running.
        let apps: *mut AnyObject = msg_send![cls, runningApplicationsWithBundleIdentifier: &*bid];
        if apps.is_null() {
            return None;
        }
        let count: usize = msg_send![apps, count];
        if count == 0 {
            return None;
        }
        let app: *mut AnyObject = msg_send![apps, objectAtIndex: 0usize];
        if app.is_null() {
            return None;
        }
        let pid: i32 = msg_send![app, processIdentifier];
        Some(pid)
    }
}

/// Wait for a usable window, not just process registration.
///
/// The polling sleep requires this to run off the main thread; the Tauri
/// command wraps the whole placement in `spawn_blocking`.
fn launch_and_wait_for_app(bundle_id: &str) -> Result<CFType, AppError> {
    let output = std::process::Command::new("/usr/bin/open")
        .arg("-b")
        .arg(bundle_id)
        .output()
        .map_err(|e| AppError::Platform(format!("failed to run `open -b {bundle_id}`: {e}")))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let detail = if detail.is_empty() {
            format!("exit status {}", output.status)
        } else {
            detail
        };
        return Err(AppError::NotFound(format!(
            "`open -b {bundle_id}` failed: {detail}"
        )));
    }

    for _ in 0..crate::window_management::placement::LAUNCH_MAX_ATTEMPTS {
        std::thread::sleep(crate::window_management::placement::LAUNCH_POLL_INTERVAL);
        if let Some(pid) = find_app_pid(bundle_id) {
            if let Ok(window) = unsafe { find_first_standard_window(pid) } {
                return Ok(window);
            }
        }
    }
    Err(AppError::NotFound(format!(
        "app {bundle_id} did not become ready within {:?} of launch",
        crate::window_management::placement::LAUNCH_POLL_INTERVAL
            * crate::window_management::placement::LAUNCH_MAX_ATTEMPTS
    )))
}

/// Reads a window element's AXSubrole and reports whether it is a standard
/// window (`AXStandardWindow`). Unreadable subroles count as non-standard.
///
/// # Safety
/// `win_elem` must be a valid AX window element retained by the caller.
unsafe fn is_standard_window(win_elem: *mut c_void) -> bool {
    let subrole_attr = NSString::from_str("AXSubrole");
    let mut subrole_ref: *mut c_void = ptr::null_mut();
    if AXUIElementCopyAttributeValue(
        win_elem,
        Retained::as_ptr(&subrole_attr) as *mut _,
        &mut subrole_ref,
    ) != 0
        || subrole_ref.is_null()
    {
        return false;
    }
    let subrole: CFString = CFString::wrap_under_create_rule(subrole_ref as _);
    subrole == "AXStandardWindow"
}

/// Returns the first standard window element of the app with `pid`.
///
/// Prefers the first window whose AXSubrole is `AXStandardWindow`; falls back
/// to the first window. Retain the result beyond the AXWindows array lifetime.
///
/// # Safety
/// Must run with Accessibility permission granted.
unsafe fn find_first_standard_window(pid: i32) -> Result<CFType, AppError> {
    let app_elem = AXUIElementCreateApplication(pid);
    if app_elem.is_null() {
        return Err(AppError::Platform(
            "AXUIElementCreateApplication returned null".to_string(),
        ));
    }

    let windows_attr = NSString::from_str("AXWindows");
    let mut windows_ref: *mut c_void = ptr::null_mut();
    let err = AXUIElementCopyAttributeValue(
        app_elem,
        Retained::as_ptr(&windows_attr) as *mut _,
        &mut windows_ref,
    );
    if err != 0 || windows_ref.is_null() {
        CFRelease(app_elem);
        return Err(AppError::Platform(format!(
            "AXWindows unavailable (code {err}). Ensure Accessibility permission is granted."
        )));
    }

    let win_array: CFArray<CFType> = CFArray::wrap_under_create_rule(windows_ref as _);
    let mut fallback: *mut c_void = ptr::null_mut();
    for i in 0..win_array.len() {
        let Some(w) = win_array.get(i) else {
            continue;
        };
        let win_elem = w.as_CFTypeRef() as *mut c_void;
        if is_standard_window(win_elem) {
            CFRelease(app_elem);
            return Ok(CFType::wrap_under_get_rule(win_elem.cast()));
        }
        if fallback.is_null() {
            fallback = win_elem;
        }
    }

    CFRelease(app_elem);
    if fallback.is_null() {
        return Err(AppError::NotFound(format!(
            "application with pid {pid} has no windows"
        )));
    }
    Ok(CFType::wrap_under_get_rule(fallback.cast()))
}

/// Places the first standard window of the app with the exact bundle ID at a
/// geometry preset on the display at zero-based index `display`.
///
/// - `monitors` lists the connected displays in `window_management_get_monitors`
///   order; an out-of-range `display` (disconnected) falls back to the primary.
/// - The app is resolved by exact bundle ID, never the frontmost app. When it
///   is not running and `launch` is true, it is started with `open -b` and
///   readiness retried with a bounded loop (off the main thread).
/// - Preset IDs are the shared window_management geometry presets.
pub fn place_app_window_with_monitors(
    monitors: &[WindowBounds],
    bundle_id: &str,
    preset_id: &str,
    display: usize,
    launch: bool,
) -> Result<(), AppError> {
    if monitors.is_empty() {
        return Err(AppError::Platform("No displays are connected.".to_string()));
    }

    // Validate the preset and resolve target geometry before touching the app.
    let display_index =
        crate::window_management::placement::resolve_display_index(monitors, display);
    let target = &monitors[display_index];
    let action = crate::window_management::placement::preset_action_for_monitor(preset_id, target)?;

    // Resolve the target app by exact bundle ID — not the frontmost app.
    let pid = find_app_pid(bundle_id);
    if pid.is_none() && !launch {
        return Err(AppError::NotFound(format!(
            "No running application with bundle ID \"{bundle_id}\"."
        )));
    }

    check_ax_permission()?;

    unsafe {
        let window = match pid {
            Some(pid) => find_first_standard_window(pid)?,
            None => launch_and_wait_for_app(bundle_id)?,
        };
        let window_ref = window.as_CFTypeRef() as *mut c_void;
        match action {
            crate::window_management::layout::PresetAction::Fullscreen(_) => {
                // Fill the selected display without creating a separate macOS Space.
                apply_bounds_update(
                    window_ref,
                    &WindowBoundsUpdate {
                        x: Some(target.x),
                        y: Some(target.y),
                        width: Some(target.width),
                        height: Some(target.height),
                    },
                )
            }
            crate::window_management::layout::PresetAction::Bounds(update) => {
                apply_bounds_update(window_ref, &update)
            }
            crate::window_management::layout::PresetAction::Noop => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn snapshot_emulator_identifies_device_and_ignores_untrusted_arguments() {
        assert_eq!(
            avd_name("-avd Pixel_10_Pro_XL -no-snapshot"),
            Some("Pixel_10_Pro_XL")
        );
        assert_eq!(avd_name("@Small_Phone"), Some("Small_Phone"));
        assert_eq!(avd_name("-avd ../../bad"), None);
        assert_eq!(avd_name("-avd -wipe-data"), None);
    }

    #[test]
    fn snapshot_hide_only_other_visible_apps_after_success() {
        let frame: DesktopWindow = serde_json::from_str(r#"{"id":"macos:1:1","appName":"Editor","bundleId":"org.editor","bounds":{"x":0,"y":0,"width":800,"height":600}}"#).unwrap();
        let other = DesktopWindow {
            id: "macos:2:1".into(),
            bundle_id: "org.other".into(),
            ..frame.clone()
        };
        let live = [frame.clone(), other.clone(), other];
        let saved = std::slice::from_ref(&frame);
        let mut report = DesktopRestoreReport::default();
        assert_eq!(other_app_pids(saved, &live, &report), vec![2]);
        assert!(other_app_pids(&[], &live, &report).is_empty());
        report.failed.push("Editor".into());
        assert!(other_app_pids(saved, &live, &report).is_empty());
    }

    #[test]
    fn snapshot_distinguishes_app_copies_and_rejects_invalid_launch_targets() {
        let mut frame: DesktopWindow = serde_json::from_str(r#"{"id":"macos:1:1","appName":"Editor","bundleId":"org.editor","appPath":"/Applications/Editor.app","bounds":{"x":0,"y":0,"width":800,"height":600}}"#).unwrap();
        let other = DesktopWindow {
            app_path: Some("/Applications/Dev/Editor.app".into()),
            ..frame.clone()
        };
        assert!(!matches_app(&frame, &other));
        let root = tempfile::tempdir().unwrap();
        frame.app_path = Some("relative.app".into());
        assert!(matches!(
            launch_snapshot_app(&frame, root.path()),
            Err(AppError::Validation(_))
        ));
        frame.bundle_id = "../invalid".into();
        frame.app_path = None;
        assert!(matches!(
            launch_snapshot_app(&frame, root.path()),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn snapshot_launches_missing_apps_once_then_matches_new_window_ids() {
        let frame: DesktopWindow = serde_json::from_str(r#"{"id":"macos:1:1","appName":"Editor","bundleId":"org.editor","bounds":{"x":0,"y":0,"width":800,"height":600}}"#).unwrap();
        let live = DesktopWindow {
            id: "macos:2:2".into(),
            ..frame.clone()
        };
        let mut launches = 0;
        let mut reads = 0;
        let report = restore_with_launch(
            std::slice::from_ref(&frame),
            vec![],
            |_| {
                launches += 1;
                Ok(())
            },
            || {
                reads += 1;
                Ok(if reads == 1 {
                    vec![]
                } else {
                    vec![live.clone()]
                })
            },
        )
        .unwrap();
        assert_eq!(launches, 1);
        assert_eq!(reads, 2);
        assert!(report.skipped.is_empty() && report.failed.is_empty());
        let report = restore_with_launch(
            &[frame.clone(), live.clone()],
            vec![],
            |_| {
                launches += 1;
                Err(AppError::NotFound("missing".into()))
            },
            || panic!(),
        )
        .unwrap();
        assert_eq!(launches, 2);
        assert_eq!(report.failed, ["Editor"]);
        assert!(report.skipped.is_empty());
        restore_with_launch(&[frame], vec![live], |_| panic!(), || panic!()).unwrap();
    }

    #[test]
    fn snapshot_matches_exact_windows_or_unambiguous_reopens_only() {
        use super::{find_frame, DesktopWindow, WindowBounds};
        let frame = |id: &str| DesktopWindow {
            id: id.into(),
            bundle_id: "org.editor".into(),
            app_path: None,
            app_name: "Editor".into(),
            bounds: WindowBounds {
                x: -900.,
                y: 73.,
                width: 891.,
                height: 600.,
            },
        };
        let saved = [frame("a"), frame("b")];
        let report = restore_frames(&saved, &saved[..1]);
        assert_eq!(report.skipped, ["Editor"]);
        assert!(report.failed.is_empty());
        assert_eq!(restore_frames(&saved, &[]).skipped, ["Editor"]);
        assert!(restore_frames(&saved, &saved).skipped.is_empty());
        let live = [frame("b"), frame("c")];
        assert_eq!(find_frame(&saved[1], &saved, &live).unwrap().id, "b");
        assert!(find_frame(&saved[0], &saved, &live[..1]).is_none());
        assert!(find_frame(&saved[0], &saved[..1], &live).is_none());
        assert_eq!(
            find_frame(&saved[0], &saved[..1], &live[1..]).unwrap().id,
            "c"
        );
    }
    use super::*;

    #[test]
    fn check_ax_permission_returns_permission_error_type() {
        // If accessibility is not trusted, the error variant is Permission.
        // If it IS trusted, the function succeeds — both are valid.
        let result = check_ax_permission();
        match result {
            Ok(()) => {}
            Err(AppError::Permission(_)) => {}
            Err(other) => panic!("Unexpected error type: {:?}", other),
        }
    }

    #[test]
    fn focus_window_rejects_malformed_id() {
        let err = focus_window("invalid-id").unwrap_err();
        assert!(matches!(
            err,
            AppError::Permission(_) | AppError::Validation(_)
        ));
    }

    #[test]
    fn close_window_rejects_malformed_id() {
        let err = close_window("invalid-id").unwrap_err();
        assert!(matches!(
            err,
            AppError::Permission(_) | AppError::Validation(_)
        ));
    }

    fn single_monitor() -> Vec<WindowBounds> {
        vec![WindowBounds {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        }]
    }

    const NOT_INSTALLED_BUNDLE: &str = "com.asyar.definitely-not-installed-9f3a2b";

    #[test]
    fn find_app_pid_returns_none_for_unknown_bundle() {
        // Exact bundle-ID lookup must not match anything that is not running,
        // and an empty bundle ID is never valid.
        assert_eq!(find_app_pid(NOT_INSTALLED_BUNDLE), None);
        assert_eq!(find_app_pid(""), None);
    }

    #[test]
    fn place_app_rejects_unknown_preset_before_app_lookup() {
        // Preset validation is pure and must fail fast, before any app,
        // display, or Accessibility work happens.
        let err = place_app_window_with_monitors(
            &single_monitor(),
            NOT_INSTALLED_BUNDLE,
            "not-a-preset",
            0,
            false,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::Validation(_)), "got {err:?}");
    }

    #[test]
    fn place_app_missing_app_without_launch_is_not_found() {
        // launch=false must never spawn a process; an unresolvable exact
        // bundle ID is reported as NotFound without touching Accessibility.
        let err = place_app_window_with_monitors(
            &single_monitor(),
            NOT_INSTALLED_BUNDLE,
            "left-half",
            0,
            false,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::NotFound(_)), "got {err:?}");
    }

    #[test]
    fn place_app_falls_back_to_primary_when_display_disconnected() {
        // An out-of-range display index must fall back to the primary display
        // instead of erroring; with an unknown bundle the expected failure
        // stays NotFound.
        let err = place_app_window_with_monitors(
            &single_monitor(),
            NOT_INSTALLED_BUNDLE,
            "left-half",
            9,
            false,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::NotFound(_)), "got {err:?}");
    }

    #[test]
    fn place_app_without_connected_displays_is_platform_error() {
        let err = place_app_window_with_monitors(&[], NOT_INSTALLED_BUNDLE, "left-half", 0, false)
            .unwrap_err();
        assert!(matches!(err, AppError::Platform(_)), "got {err:?}");
    }
}
