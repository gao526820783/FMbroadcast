//! 窗口位置记忆 + 屏幕边缘吸附。
//!
//! - 拖动结束（防抖 400ms）把左上角物理坐标写到 app_data_dir/window-position.json；
//! - 启动时恢复，超出所有显示器范围则忽略（换分辨率 / 拔外接屏）；
//! - 拖到当前显示器边缘 12px 内自动吸附，多屏以窗口所在显示器为准。
//!
//! 全程用物理像素，不做 DPI 换算。吸附是幂等的：贴上边缘后再次计算不会重复设置位置。

use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use tauri::{App, Manager, PhysicalPosition, WebviewWindow, WindowEvent};

const EDGE: i32 = 12;
const DEBOUNCE_MS: u64 = 400;

fn state_path(app: &App) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("window-position.json"))
}

fn in_any_monitor(win: &WebviewWindow, x: i32, y: i32) -> bool {
    match win.available_monitors() {
        Ok(monitors) => monitors.iter().any(|m| {
            let p = m.position();
            let s = m.size();
            x >= p.x && y >= p.y && x <= p.x + s.width as i32 && y <= p.y + s.height as i32
        }),
        Err(_) => true, // 拿不到显示器信息时不要因为校验失败而丢失位置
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

/// 注册 Moved 事件：边缘吸附 + 防抖保存。
pub fn watch(app_handle: tauri::AppHandle, win: WebviewWindow) {
    let watch_win = win.clone();
    let save_timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(None);
    win.on_window_event(move |event| {
        if !matches!(event, WindowEvent::Moved(_)) {
            return;
        }

        if let (Ok(pos), Ok(size), Ok(Some(monitor))) = (
            watch_win.outer_position(),
            watch_win.outer_size(),
            watch_win.current_monitor(),
        ) {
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
            if nx != pos.x || ny != pos.y {
                let _ = watch_win.set_position(PhysicalPosition::new(nx, ny));
            }
        }

        let mut timer = save_timer.lock().unwrap();
        if let Some(t) = timer.take() {
            t.abort();
        }
        let h = app_handle.clone();
        let w = watch_win.clone();
        *timer = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(DEBOUNCE_MS)).await;
            if let Ok(pos) = w.outer_position() {
                if let Some(dir) = h.path().app_data_dir().ok() {
                    let _ = std::fs::create_dir_all(&dir);
                    if let Ok(mut f) = std::fs::File::create(dir.join("window-position.json")) {
                        let _ = f.write_all(format!("[{},{}]", pos.x, pos.y).as_bytes());
                    }
                }
            }
        }));
    });
}
