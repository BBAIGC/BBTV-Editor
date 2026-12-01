// SPDX-License-Identifier: AGPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 BBTV contributors

//! Windows placement memory and a native drag region on the empty title strip.

use std::sync::atomic::{AtomicIsize, Ordering};
use std::time::Duration;
use serde::{Deserialize, Serialize};

type Handle = isize;
#[repr(C)] #[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
struct Rect { left: i32, top: i32, right: i32, bottom: i32 }
#[repr(C)] #[derive(Default)] struct Point { x: i32, y: i32 }
#[repr(C)] #[derive(Default)] struct Placement { length: u32, flags: u32, show: u32, min: Point, max: Point, normal: Rect }
#[repr(C)] #[derive(Default)] struct Monitor { size: u32, monitor: Rect, work: Rect, flags: u32 }
#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)] struct Saved {
    bounds: Rect, maximized: bool,
    #[serde(default)] schema_version: u32,
}
static ORIGINAL: AtomicIsize = AtomicIsize::new(0);
static INITIAL: std::sync::OnceLock<Saved> = std::sync::OnceLock::new();

#[link(name = "user32")]
unsafe extern "system" {
    fn EnumWindows(callback: unsafe extern "system" fn(Handle, isize) -> i32, data: isize) -> i32;
    fn GetWindowThreadProcessId(window: Handle, pid: *mut u32) -> u32;
    fn IsWindowVisible(window: Handle) -> i32;
    fn IsWindow(window: Handle) -> i32;
    fn IsIconic(window: Handle) -> i32;
    fn IsZoomed(window: Handle) -> i32;
    fn GetWindow(window: Handle, command: u32) -> Handle;
    fn GetWindowRect(window: Handle, rect: *mut Rect) -> i32;
    fn GetClientRect(window: Handle, rect: *mut Rect) -> i32;
    fn GetWindowPlacement(window: Handle, placement: *mut Placement) -> i32;
    fn MonitorFromRect(rect: *const Rect, flags: u32) -> Handle;
    fn MonitorFromWindow(window: Handle, flags: u32) -> Handle;
    fn GetForegroundWindow() -> Handle;
    fn GetMonitorInfoW(monitor: Handle, info: *mut Monitor) -> i32;
    fn GetDpiForWindow(window: Handle) -> u32;
    fn SetWindowLongPtrW(window: Handle, index: i32, value: isize) -> isize;
    fn GetWindowLongPtrW(window: Handle, index: i32) -> isize;
    fn CallWindowProcW(procedure: isize, window: Handle, message: u32, wparam: usize, lparam: isize) -> isize;
}

#[link(name = "shcore")]
unsafe extern "system" {
    fn GetDpiForMonitor(monitor: Handle, kind: i32, x: *mut u32, y: *mut u32) -> i32;
}

unsafe extern "system" fn find_window(window: Handle, data: isize) -> i32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, &mut pid); }
    if pid == std::process::id() && unsafe { IsWindowVisible(window) != 0 && GetWindow(window, 4) == 0 } {
        // Winit exposes a visible 16px event target before its editor HWND.
        // Subclass only the actual main window, never that helper.
        let mut client = Rect::default();
        if unsafe { GetClientRect(window, &mut client) } != 0
            && client.right-client.left >= 200 && client.bottom-client.top >= 200 {
            unsafe { *(data as *mut Handle) = window; } return 0;
        }
    }
    1
}

unsafe extern "system" fn window_proc(window: Handle, message: u32, wparam: usize, lparam: isize) -> isize {
    let original = ORIGINAL.load(Ordering::Acquire);
    let result = unsafe { CallWindowProcW(original, window, message, wparam, lparam) };
    if message == 0x84 && result == 1 {
        let mut bounds = Rect::default();
        if unsafe { GetWindowRect(window, &mut bounds) } != 0 {
            let scale = f64::from(unsafe { GetDpiForWindow(window) }.max(96)) / 96.0;
            let x = f64::from((lparam as u16 as i16) as i32 - bounds.left) / scale;
            let y = f64::from(((lparam >> 16) as u16 as i16) as i32 - bounds.top) / scale;
            let width = f64::from(bounds.right - bounds.left) / scale;
            let height = f64::from(bounds.bottom - bounds.top) / scale;
            let mut monitor = Monitor { size:std::mem::size_of::<Monitor>() as u32,..Default::default() };
            let fullscreen = unsafe { GetMonitorInfoW(MonitorFromWindow(window,2),&mut monitor) } != 0 && bounds == monitor.monitor;
            if unsafe { IsZoomed(window) } == 0 && !fullscreen {
                let edge = resize_hit(x,y,width,height);
                if edge != 0 { return edge; }
            }
            // Menus at the left and every action at the right keep their own hit targets.
            // Leave the outer resize band to winit's edge handler.
            if (6.0..32.0).contains(&y) && x >= 192.0 && x < width - 700.0 { return 2; }
        }
    }
    result
}

fn resize_hit(x: f64, y: f64, width: f64, height: f64) -> isize {
    if x < 0.0 || y < 0.0 || x >= width || y >= height { return 0; }
    let (left,right,top,bottom) = (x<6.0,x>=width-6.0,y<6.0,y>=height-6.0);
    match (left,right,top,bottom) {
        (true,_,true,_) => 13, (_,true,true,_) => 14,
        (true,_,_,true) => 16, (_,true,_,true) => 17,
        (true,..) => 10, (_,true,..) => 11,
        (_,_,true,_) => 12, (_,_,_,true) => 15,
        _ => 0,
    }
}

fn fit(bounds: Rect, work: Rect) -> Rect {
    let width = bounds.right.saturating_sub(bounds.left).max(760).min(work.right - work.left);
    let height = bounds.bottom.saturating_sub(bounds.top).max(520).min(work.bottom - work.top);
    if bounds.left >= work.left && bounds.top >= work.top && bounds.left <= work.right-width
        && bounds.top <= work.bottom-height && bounds.right > bounds.left && bounds.bottom > bounds.top {
        return Rect { right: bounds.left+width, bottom: bounds.top+height, ..bounds };
    }
    let left = work.left + (work.right-work.left-width)/2;
    let top = work.top + (work.bottom-work.top-height)/2;
    Rect { left, top, right:left+width, bottom:top+height }
}

fn default_bounds(work: Rect) -> Rect {
    let width = ((work.right-work.left) * 88 / 100).max(760).min(work.right-work.left);
    let height = ((work.bottom-work.top) * 88 / 100).max(520).min(work.bottom-work.top);
    let left = work.left + (work.right-work.left-width)/2;
    let top = work.top + (work.bottom-work.top-height)/2;
    Rect { left, top, right:left+width, bottom:top+height }
}

/// Winit receives the placement before creating or showing the HWND. Both
/// remembered bounds and monitor work areas are physical screen coordinates.
pub fn attributes(attributes: slint::winit_030::winit::window::WindowAttributes)
    -> slint::winit_030::winit::window::WindowAttributes {
    use slint::winit_030::winit::dpi::{PhysicalPosition, PhysicalSize};
    // Popup windows receive the backend hook too; only the first, main window
    // gets remembered application geometry.
    if INITIAL.get().is_some() { return attributes; }
    let saved = concat_host::dirs::AppDirs::locate().ok()
        .and_then(|dirs| std::fs::read(dirs.config.join("native-window.json")).ok())
        .filter(|bytes| bytes.len()<4096).and_then(|bytes|serde_json::from_slice::<Saved>(&bytes).ok());
    let monitor_handle = saved.map(|value|unsafe { MonitorFromRect(&value.bounds,0) })
        .filter(|handle|*handle != 0).unwrap_or_else(||unsafe { MonitorFromWindow(GetForegroundWindow(),2) });
    let mut monitor = Monitor { size:std::mem::size_of::<Monitor>() as u32,..Default::default() };
    if unsafe { GetMonitorInfoW(monitor_handle,&mut monitor) } == 0 { return attributes; }
    let (mut dpi_x,mut dpi_y) = (96_u32,96_u32);
    unsafe { GetDpiForMonitor(monitor_handle,0,&mut dpi_x,&mut dpi_y); }
    let scale = f64::from(dpi_x.max(96))/96.0;
    let mut initial = saved.unwrap_or(Saved { bounds:default_bounds(monitor.work),maximized:false,schema_version:3 });
    // Migrate the cramped startup size written by earlier builds once. Later
    // deliberate resizes, including small windows, keep their saved geometry.
    if initial.schema_version < 3 && !initial.maximized
        && initial.bounds.right-initial.bounds.left <= (1000.0*scale) as i32
        && initial.bounds.bottom-initial.bounds.top <= (700.0*scale) as i32 {
        initial.bounds = default_bounds(monitor.work);
    }
    // Earlier builds wrote after the first visible frame and could memorize
    // the bad (0,0) startup. Preserve its size, but recenter that legacy corner
    // once; genuine positions and subsequent placements remain remembered.
    if initial.schema_version < 2 && !initial.maximized && initial.bounds.left == monitor.work.left && initial.bounds.top == monitor.work.top {
        let width = initial.bounds.right-initial.bounds.left;
        let height = initial.bounds.bottom-initial.bounds.top;
        initial.bounds = Rect { left:i32::MIN/2,top:i32::MIN/2,right:i32::MIN/2+width,bottom:i32::MIN/2+height };
    }
    let bounds = fit(initial.bounds,monitor.work);
    let _ = INITIAL.set(Saved { bounds,maximized:initial.maximized,schema_version:3 });
    let attributes = attributes.with_inner_size(PhysicalSize::new((bounds.right-bounds.left) as u32,(bounds.bottom-bounds.top) as u32))
        .with_position(PhysicalPosition::new(bounds.left,bounds.top)).with_maximized(initial.maximized);
    start();
    attributes
}

pub fn apply_before_show(window: &slint::Window) {
    if let Some(initial) = INITIAL.get() {
        let bounds = initial.bounds;
        // Mark the size explicit so Slint's preferred size cannot replace the
        // one used to calculate the centre during native window creation.
        window.set_size(slint::PhysicalSize::new((bounds.right-bounds.left) as u32,(bounds.bottom-bounds.top) as u32));
        window.set_position(slint::PhysicalPosition::new(bounds.left,bounds.top));
        window.set_maximized(initial.maximized);
    }
}

pub fn start() {
    std::thread::spawn(|| {
        let Ok(dirs) = concat_host::dirs::AppDirs::locate() else { return; };
        let filename = dirs.config.join("native-window.json");
        let mut window = 0;
        for _ in 0..400 { unsafe { EnumWindows(find_window, (&mut window as *mut Handle) as isize); } if window != 0 { break; } std::thread::sleep(Duration::from_millis(50)); }
        if window == 0 { return; }
        unsafe {
            let original = GetWindowLongPtrW(window, -4);
            if original == 0 { log::warn!("BBTV: main window procedure is unavailable"); return; }
            ORIGINAL.store(original, Ordering::Release);
            if SetWindowLongPtrW(window, -4, window_proc as *const () as isize) == 0 {
                log::warn!("BBTV: main window resize hook could not be installed"); return;
            }
        }
        let mut last:Option<Saved> = std::fs::read(&filename).ok().and_then(|bytes|serde_json::from_slice(&bytes).ok());
        loop {
            if unsafe { IsWindow(window) } == 0 { break; }
            if unsafe { IsIconic(window) } == 0 {
                let mut placement = Placement { length: std::mem::size_of::<Placement>() as u32, ..Placement::default() };
                if unsafe { GetWindowPlacement(window, &mut placement) } != 0 {
                    let maximized = placement.show == 3;
                    let mut bounds = last.map_or(placement.normal,|value|value.bounds);
                    if !maximized {
                        unsafe { GetWindowRect(window,&mut bounds); }
                        // Remember the client size used by Slint/winit. Saving
                        // outer size as inner size would grow the border each run.
                        let mut client = Rect::default();
                        if unsafe { GetClientRect(window,&mut client) } != 0 {
                            bounds.right = bounds.left + client.right-client.left;
                            bounds.bottom = bounds.top + client.bottom-client.top;
                        }
                    }
                    let value = Saved { bounds, maximized, schema_version:3 };
                    if last != Some(value) {
                        if let Ok(bytes) = serde_json::to_vec(&value) {
                            let _ = std::fs::create_dir_all(&dirs.config);
                            let temporary = dirs.config.join(format!("native-window.{}.tmp", std::process::id()));
                            if std::fs::write(&temporary, bytes).is_ok() { let _ = std::fs::rename(temporary, &filename); }
                        }
                        last = Some(value);
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    });
}
