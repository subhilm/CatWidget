//! Win32 helpers: which windows are on screen, where the taskbar is, is something fullscreen,
//! is the left mouse button down. All coordinates are physical pixels on the virtual desktop.

use std::ffi::c_void;

use serde::Serialize;
use windows::core::{w, BOOL};
use windows::Win32::Foundation::{HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowW, GetClassNameW, GetForegroundWindow, GetWindowLongW, GetWindowRect,
    GetWindowTextLengthW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed, GWL_EXSTYLE,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};

#[derive(Serialize, Clone)]
pub struct WinInfo {
    pub id: isize,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    /// true if the top edge may be used as a platform (titled, not maximised)
    pub plat: bool,
}

#[derive(Serialize, Clone)]
pub struct TaskbarInfo {
    pub visible: bool,
    /// y of the taskbar's top edge when it is fully shown
    pub top: i32,
    pub height: i32,
    pub cx: i32,
}

struct Ctx {
    pid: u32,
    out: Vec<WinInfo>,
}

const SKIP_CLASSES: [&str; 6] = [
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
    "Windows.UI.Core.CoreWindow",
    "XamlExplorerHostIslandWindow",
];

unsafe fn class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 64];
    let n = GetClassNameW(hwnd, &mut buf);
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

unsafe fn frame_rect(hwnd: HWND) -> Option<RECT> {
    let mut r = RECT::default();
    let ok = DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        &mut r as *mut _ as *mut c_void,
        std::mem::size_of::<RECT>() as u32,
    )
    .is_ok();
    if ok || GetWindowRect(hwnd, &mut r).is_ok() {
        Some(r)
    } else {
        None
    }
}

unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut Ctx);
    let keep_going = BOOL(1);
    if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return keep_going;
    }
    let mut cloaked: u32 = 0;
    let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut _ as *mut c_void, 4);
    if cloaked != 0 {
        return keep_going;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == ctx.pid {
        return keep_going;
    }
    let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    // tool windows, never-activated overlays and click-through overlays (other desktop pets,
    // game bars...) neither hold the cat up nor hide anything
    if ex & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0 | WS_EX_TRANSPARENT.0) != 0 {
        return keep_going;
    }
    let class = class_name(hwnd);
    if SKIP_CLASSES.contains(&class.as_str()) {
        return keep_going;
    }
    let Some(r) = frame_rect(hwnd) else { return keep_going };
    let (w, h) = (r.right - r.left, r.bottom - r.top);
    if w < 120 || h < 60 {
        return keep_going;
    }
    let titled = GetWindowTextLengthW(hwnd) > 0;
    let zoomed = IsZoomed(hwnd).as_bool();
    ctx.out.push(WinInfo { id: hwnd.0 as isize, x: r.left, y: r.top, w, h, plat: titled && !zoomed });
    keep_going
}

/// Visible top-level windows in z-order, topmost first.
pub fn windows(own_pid: u32) -> Vec<WinInfo> {
    let mut ctx = Ctx { pid: own_pid, out: Vec::new() };
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut ctx as *mut Ctx as isize));
    }
    ctx.out
}

/// Primary taskbar. `monitors` = (x, y, w, h) of every monitor.
pub fn taskbar(monitors: &[(i32, i32, i32, i32)]) -> Option<TaskbarInfo> {
    unsafe {
        let hwnd = FindWindowW(w!("Shell_TrayWnd"), None).ok()?;
        let mut r = RECT::default();
        GetWindowRect(hwnd, &mut r).ok()?;
        let h = r.bottom - r.top;
        let cx = (r.left + r.right) / 2;
        let cy = (r.top + r.bottom) / 2;
        // the monitor whose horizontal range holds the bar and whose bottom is closest to it
        let mon = monitors
            .iter()
            .filter(|m| cx >= m.0 && cx < m.0 + m.2)
            .min_by_key(|m| ((m.1 + m.3) - cy).abs())?;
        let bottom = mon.1 + mon.3;
        Some(TaskbarInfo { visible: r.top < bottom - h / 2, top: bottom - h, height: h, cx })
    }
}

/// Is the foreground window a true fullscreen app (covers a whole monitor and is not merely maximised)?
pub fn foreground_fullscreen(own_pid: u32, monitors: &[(i32, i32, i32, i32)]) -> bool {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == own_pid || IsZoomed(hwnd).as_bool() {
            return false;
        }
        if SKIP_CLASSES.contains(&class_name(hwnd).as_str()) {
            return false;
        }
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return false;
        }
        monitors
            .iter()
            .any(|m| r.left <= m.0 && r.top <= m.1 && r.right >= m.0 + m.2 && r.bottom >= m.1 + m.3)
    }
}

pub fn left_button_down() -> bool {
    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
}
