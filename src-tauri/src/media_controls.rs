//! Windows 系统媒体控件（SMTC）集成。
//!
//! 让工位电台出现在：任务栏音量合成器、锁屏/设置里的媒体播放面板、键盘媒体键（播放/暂停/上一首/下一首）。
//! 实现路径：MediaPlayer -> SystemMediaTransportControls，设置元数据与播放状态，
//! 并订阅 ButtonPressed 事件转发给前端（前端已有对应控制函数）。
//!
//! 注意：这里不用 MediaPlayer 真正播放音频 —— 音频由 WebView2 的 <audio> 负责。
//! MediaPlayer 仅作为 SMTC 的宿主对象存在。设置其 SMTC enabled 后，Windows 会把
//! 应用识别为媒体源，从而显示控件并路由媒体键。

use tauri::{AppHandle, Emitter};
use windows::Media::Playback::MediaPlayer;
use windows::Media::{
    MediaPlaybackStatus, MediaPlaybackType, SystemMediaTransportControlsButton,
    SystemMediaTransportControlsButtonPressedEventArgs,
};

/// 保存 MediaPlayer 实例，防止离开作用域后 SMTC 被销毁。
/// OnceLock 只允许设置一次，正合“一个应用一个媒体会话”。
static PLAYER: std::sync::OnceLock<MediaPlayer> = std::sync::OnceLock::new();

/// 初始化 SMTC。应在 Tauri setup 里、首帧之前调用（不阻塞 UI）。
pub fn init(app: AppHandle) {
    let player = match MediaPlayer::new() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[smtc] MediaPlayer 创建失败: {:?}", e);
            return;
        }
    };
    let smtc = match player.SystemMediaTransportControls() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[smtc] 获取控件失败: {:?}", e);
            return;
        }
    };

    // 启用控件并声明支持的按钮
    let _ = smtc.SetIsEnabled(true);
    let _ = smtc.SetIsPlayEnabled(true);
    let _ = smtc.SetIsPauseEnabled(true);
    let _ = smtc.SetIsNextEnabled(true);
    let _ = smtc.SetIsPreviousEnabled(true);
    let _ = smtc.SetIsStopEnabled(false);
    let _ = smtc.SetPlaybackStatus(MediaPlaybackStatus::Stopped);

    // 元数据：至少写一次，控件才会显示应用名占位
    if let Ok(updater) = smtc.DisplayUpdater() {
        let _ = updater.SetType(MediaPlaybackType::Music);
        if let Ok(props) = updater.MusicProperties() {
            let _ = props.SetTitle(&windows::core::HSTRING::from("工位电台"));
            let _ = props.SetArtist(&windows::core::HSTRING::from("网络广播"));
        }
        let _ = updater.Update();
    }

    // 媒体键事件 -> 前端动作
    let btn_app = app.clone();
    let handler = windows::Foundation::TypedEventHandler::new(
        move |_sender: windows::core::Ref<'_, windows::Media::SystemMediaTransportControls>,
              args: windows::core::Ref<'_, SystemMediaTransportControlsButtonPressedEventArgs>| {
            let action = match args.ok().and_then(|a| a.Button()) {
                Ok(SystemMediaTransportControlsButton::Play) => Some("toggle-play"),
                Ok(SystemMediaTransportControlsButton::Pause) => Some("toggle-play"),
                Ok(SystemMediaTransportControlsButton::Next) => Some("next-station"),
                Ok(SystemMediaTransportControlsButton::Previous) => Some("prev-station"),
                Ok(SystemMediaTransportControlsButton::Stop) => Some("stop"),
                _ => None,
            };
            if let Some(a) = action {
                let _ = btn_app.emit("media-key", a);
            }
            Ok(())
        },
    );
    let _ = smtc.ButtonPressed(&handler);

    let _ = PLAYER.set(player);
    eprintln!("[smtc] initialized");
}

/// 前端在播放状态/曲目变化时同步元数据与状态。
#[tauri::command]
pub fn update_media(title: String, artist: String, playing: bool) {
    let player = match PLAYER.get() {
        Some(p) => p,
        None => return,
    };
    let smtc = match player.SystemMediaTransportControls() {
        Ok(s) => s,
        Err(_) => return,
    };
    if let Ok(updater) = smtc.DisplayUpdater() {
        let _ = updater.SetType(MediaPlaybackType::Music);
        if let Ok(props) = updater.MusicProperties() {
            let _ = props.SetTitle(&windows::core::HSTRING::from(&title));
            let _ = props.SetArtist(&windows::core::HSTRING::from(&artist));
        }
        let _ = updater.Update();
    }
    let _ = smtc.SetPlaybackStatus(if playing {
        MediaPlaybackStatus::Playing
    } else {
        MediaPlaybackStatus::Paused
    });
}
