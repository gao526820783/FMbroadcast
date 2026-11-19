#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::{
    atomic::{AtomicBool, Ordering},
    OnceLock,
};
use std::time::{Duration, Instant};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, LogicalSize, Manager, Size, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

mod stream_proxy;
mod window_state;
#[cfg(target_os = "windows")]
mod media_controls;

/// 本地流代理地址，启动后写入。前端只连这里，流地址不出现在页面/CSP 里。
static PROXY_BASE: OnceLock<String> = OnceLock::new();

/// 进程进入 main 的时刻。用于测量「进程启动 → 首帧可见」。
static BOOT_AT: OnceLock<Instant> = OnceLock::new();
/// 保证窗口只显示一次（正常路径与兜底路径竞争时不会重复 show）。
static SHOWN: OnceLock<()> = OnceLock::new();
/// 由 `--startup-hidden` 决定：开机自启时静默驻留托盘，不弹出主窗口。
static AUTOSTART_HIDDEN: AtomicBool = AtomicBool::new(false);

/// 开机启动勾选框句柄，放 managed state 供菜单事件闭包回填勾选状态。
struct AutostartItem(tauri::menu::CheckMenuItem<tauri::Wry>);

const MAIN_SIZE: (f64, f64) = (360.0, 492.0);
/// 迷你窗：真正的 OS 窗口尺寸，不是在大白窗口里藏一块内容。
const MINI_SIZE: (f64, f64) = (320.0, 78.0);

/// 窗口隐藏时前端停掉装饰动画与 DOM 刷新，但音频和播放守护继续运行。
/// WebView2 在 OS 窗口隐藏时不一定触发 document.visibilitychange，所以由 Rust 主动推送。
fn emit_visibility(app: &tauri::AppHandle, hidden: bool) {
    let _ = app.emit("window-visibility", if hidden { "hidden" } else { "visible" });
}

fn show_main(app: &tauri::AppHandle) -> bool {
    if AUTOSTART_HIDDEN.load(Ordering::Relaxed) {
        emit_visibility(app, true);
        return false;
    }
    if SHOWN.set(()).is_err() {
        return false;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        emit_visibility(app, false);
        return true;
    }
    false
}

/// 前端在打包后的自定义协议下做的自检结果，写进日志供产物验收。
#[tauri::command]
fn report_selfcheck(info: String) {
    eprintln!("[selfcheck] {}", info);
}

/// 从托盘还原：恢复主窗口尺寸、取消置顶、通知前端退出 mini 布局。
fn restore_main(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_always_on_top(false);
        let _ = win.set_size(Size::Logical(LogicalSize::new(MAIN_SIZE.0, MAIN_SIZE.1)));
        let _ = win.show();
        let _ = win.set_focus();
        let _ = app.emit("window-mode", "main");
        emit_visibility(app, false);
    }
}

/// 前端在两次 requestAnimationFrame 之后调用，说明首帧已经真正画出来。
#[tauri::command]
fn report_ready(app: tauri::AppHandle, navms: f64) -> u64 {
    let elapsed = BOOT_AT
        .get()
        .map(|t| t.elapsed().as_millis() as u64)
        .unwrap_or(0);
    let shown = show_main(&app);
    let already_visible = app
        .get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    eprintln!(
        "[boot] process->first-frame={}ms | html->first-frame={:.0}ms | shown_by={}",
        elapsed,
        navms,
        if AUTOSTART_HIDDEN.load(Ordering::Relaxed) {
            "autostart-hidden"
        } else if shown {
            "frontend-ready"
        } else if already_visible {
            "already-visible"
        } else {
            "fallback"
        }
    );
    elapsed
}

/// 切换迷你小窗：真正改变 OS 窗口尺寸，并置顶方便挂着。
#[tauri::command]
fn set_mini_mode(app: tauri::AppHandle, mini: bool) {
    if let Some(win) = app.get_webview_window("main") {
        let (w, h) = if mini { MINI_SIZE } else { MAIN_SIZE };
        let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
        let _ = win.set_always_on_top(mini);
        let _ = win.show();
        let _ = win.set_focus();
        let _ = app.emit("window-mode", if mini { "mini" } else { "main" });
        emit_visibility(&app, false);
    }
}

/// 最小化到托盘（不是关掉进程）。音频继续播放，托盘图标可还原。
#[tauri::command]
fn hide_to_tray(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    emit_visibility(&app, true);
}

/// 读取系统登录项状态（Windows 注册表 Run / macOS LaunchAgent / Linux .desktop）。
#[tauri::command]
fn get_autostart(app: tauri::AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// 打开/关闭开机自启。前端只调自定义命令，不暴露插件 JS API、无需插件 ACL。
#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    let result = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    result.map_err(|e| e.to_string())
}

/// 返回本地流代理前缀（如 http://127.0.0.1:53147）。前端拼上 /s/<encoded> 播放。
#[tauri::command]
fn get_stream_proxy() -> String {
    PROXY_BASE.get().cloned().unwrap_or_default()
}

fn main() {
    let _ = BOOT_AT.set(Instant::now());
    // 开机自启那条登录命令带此参数：静默到托盘，不弹主窗。手动启动不带，行为不变。
    AUTOSTART_HIDDEN.store(
        std::env::args().any(|a| a == "--startup-hidden"),
        Ordering::Relaxed,
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--startup-hidden"]),
        ))
        .setup(|app| {
            // 托盘图标：右键菜单 + 左键单击显示/隐藏
            let show_i = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let toggle_i = MenuItem::with_id(app, "toggle", "播放 / 暂停", true, None::<&str>)?;
            let mute_i = MenuItem::with_id(app, "mute", "静音 / 取消", true, None::<&str>)?;
            let next_i = MenuItem::with_id(app, "next", "下一个频道", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            // 开机启动：勾选框，当前状态直接显示在菜单上。
            let autostart_now = app.autolaunch().is_enabled().unwrap_or(false);
            let autostart_i = CheckMenuItem::with_id(
                app,
                "autostart",
                "开机启动",
                true,
                autostart_now,
                None::<&str>,
            )?;
            let menu = Menu::with_items(
                app,
                &[&show_i, &toggle_i, &mute_i, &next_i, &autostart_i, &quit_i],
            )?;
            // 把勾选框句柄放进 managed state，菜单事件闭包里才能回填勾选状态。
            app.manage(AutostartItem(autostart_i.clone()));

            let mut tray = TrayIconBuilder::new()
                .show_menu_on_left_click(false)
                .tooltip("工位电台 · 单击显示/隐藏")
                .menu(&menu);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(|app, event| match event.id.as_ref() {
                "show" => restore_main(app),
                "toggle" => { let _ = app.emit("tray-action", "toggle-play"); }
                "mute" => { let _ = app.emit("tray-action", "toggle-mute"); }
                "next" => { let _ = app.emit("tray-action", "next-station"); }
                // 勾选框点击后按注册表真实值取反写入，成功后回填勾选状态。
                "autostart" => {
                    let manager = app.autolaunch();
                    let want = !manager.is_enabled().unwrap_or(false);
                    let result = if want { manager.enable() } else { manager.disable() };
                    if result.is_ok() {
                        let item = app.state::<AutostartItem>().0.clone();
                        let _ = item.set_checked(want);
                        // 通知前端同步设置界面的开关显示。
                        let _ = app.emit("autostart-changed", want);
                    }
                }
                "quit" => app.exit(0),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    let app = tray.app_handle();
                    if let Some(win) = app.get_webview_window("main") {
                        if win.is_visible().unwrap_or(false) {
                            let _ = win.hide();
                            emit_visibility(app, true);
                        } else {
                            restore_main(app);
                        }
                    }
                }
            })
            .build(app)?;

            // 位置记忆 + 贴边：先恢复再监听，避免恢复动作本身触发一次保存。
            if let Some(win) = app.get_webview_window("main") {
                window_state::restore(app, &win);
                window_state::watch(app.handle().clone(), win);
            }

            // 关闭窗口 = 隐藏到托盘（音频不中断），只有托盘「退出」才真正结束进程。
            if let Some(win) = app.get_webview_window("main") {
                let hidden = win.clone();
                let app_handle = app.handle().clone();
                win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = hidden.hide();
                        emit_visibility(&app_handle, true);
                    }
                });
            }

            // 兜底：前端脚本异常或 IPC 失败时，窗口也不能永远不出现。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(600));
                show_main(&handle);
            });

            // 系统媒体控件：让应用出现在音量合成器 / 锁屏面板 / 响应媒体键。
            #[cfg(target_os = "windows")]
            media_controls::init(app.handle().clone());

            // 本地流代理：异步启动，不进首帧关键路径。前端在用户点播放时才需要它。
            let proxy_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match stream_proxy::start(proxy_app).await {
                    Ok(base) => {
                        let _ = PROXY_BASE.set(base.clone());
                        eprintln!("[proxy] ready {}", base);
                    }
                    Err(e) => eprintln!("[proxy] failed to bind: {}", e),
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            report_ready,
            report_selfcheck,
            set_mini_mode,
            hide_to_tray,
            get_autostart,
            set_autostart,
            get_stream_proxy,
            #[cfg(target_os = "windows")]
            media_controls::update_media
        ])
        .run(tauri::generate_context!())
        .expect("工位电台启动失败");
}
