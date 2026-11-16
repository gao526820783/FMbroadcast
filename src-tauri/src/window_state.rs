//! 窗口位置记忆 + 屏幕边缘吸附。
//!
//! - 拖动过程中只更新防抖计时器，绝不调用 set_position —— Windows 的模态拖动循环
//!   里从外部改窗口位置会把窗口反复拽回边缘，表现为「只能贴着屏幕边拖」。
//! - 停手 SETTLE_MS 后，在异步任务里做吸附 + 保存；此时已不在 WM_MOVE 调用栈内。
//! - 启动时恢复位置，超出所有显示器范围则忽略（换分辨率 / 拔外接屏）。

use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use tauri::{App, Manager, PhysicalPosition, WebviewWindow, WindowEvent};

const EDGE: i32 = 12;
/// 拖动停止后多久执行吸附与保存。太短会撞上拖动循环，太长会让吸附显得迟钝。
const SETTLE_MS: u64 = 180;

fn state_path(app: &App) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("window-position.json"))
}

fn save_pos(app: &tauri::AppHandle, win: &WebviewWindow) {
    if let Ok(pos) = win.outer_position() {
        if let Some(dir) = app.path().app_data_dir().ok() {
            let _ = std::fs::create_dir_all(&dir);
            if let Ok(mut f) = std::fs::File::create(dir.join("window-position.json")) {
                let _ = f.write_all(format!("[{},{}]", pos.x, pos.y).as_bytes());
            }
        }
    }
}

fn in_any_monitor(win: &WebviewWindow, x: i32, y: i32) -> bool {
    match win.available_monitors() {
        Ok(monitors) => monitors.iter().any(|m| {
            let p = m.position();
            let s = m.size();
            x >= p.x && y >= p.y && x <= p.x + s.width as i32 && y <= p.y + s.height as i32
        }),
        Err(_) => true,
    }
}

/// 启动时恢复位置。在注册 Moved 监听之前、窗口 show 之前调用。
pub fn restore(app: &App, win: &WebviewWindow) {
    let Some(path) = state_path(app) else { return };
    let Ok(text) = std::fs::read_to_string(&path) else { return };
    let Ok((x, y)) = serde_json::from_str::<(i32, i32)>(&text) else { return };
    if !in_any_monitor(win, x, y) {
        return;
    }
    let _ = win.set_position(PhysicalPosition::new(x, y));
}

/// 计算吸附后的坐标。只在停手后调用。
fn snap(win: &WebviewWindow) -> Option<(i32, i32)> {
    let (pos, size, monitor) = (
        win.outer_position().ok()?,
        win.outer_size().ok()?,
        win.current_monitor().ok()??,
    );
    let mp = monitor.position();
    let ms = monitor.size();
    let right = mp.x + ms.width as i32;
    let bottom = mp.y + ms.height as i32;
    let mut nx = pos.x;
    let mut ny = pos.y;
    if (pos.x - mp.x).abs() <= EDGE {
        nx = mp.x;
    } else if (right - (pos.x + size.width as i32)).abs() <= EDGE {
        nx = right - size.width as i32;
    }
    if (pos.y - mp.y).abs() <= EDGE {
        ny = mp.y;
    } else if (bottom - (pos.y + size.height as i32)).abs() <= EDGE {
        ny = bottom - size.height as i32;
    }
    if nx != pos.x || ny != pos.y { Some((nx, ny)) } else { None }
}

/// 注册 Moved 事件：防抖，停手后再吸附 + 保存。
pub fn watch(app_handle: tauri::AppHandle, win: WebviewWindow) {
    let watch_win = win.clone();
    let settle_timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(None);
    win.on_window_event(move |event| {
        if !matches!(event, WindowEvent::Moved(_)) {
            return;
        }
        // 拖动中只重置计时器。这里碰窗口位置 = 卡边。
        let mut timer = settle_timer.lock().unwrap();
        if let Some(t) = timer.take() {
            t.abort();
        }
        let h = app_handle.clone();
        let w = watch_win.clone();
        *timer = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(SETTLE_MS)).await;
            if let Some((x, y)) = snap(&w) {
                let _ = w.set_position(PhysicalPosition::new(x, y));
            }
            // 吸附后主动落盘；不依赖 set_position 会不会再发一次 Moved。
            save_pos(&h, &w);
        }));
    });
}
