// SPDX-License-Identifier: AGPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 BBTV contributors

//! Local, file-based bridge to the BBTV companion. No credentials enter the UI.

use std::io::Write;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use serde::Deserialize;
use serde_json::{Value, json};
use slint::ComponentHandle;

use crate::panes::{Msg, captions::CaptionsMsg, export::ExportMsg};
use crate::studio::Studio;
use crate::ui::App;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    event_file: PathBuf,
    command_file: PathBuf,
    project_directory: PathBuf,
    #[serde(default)]
    operation: String,
    #[serde(default)]
    can_overwrite: bool,
    #[serde(default = "default_canvas_task")]
    canvas_task: bool,
}

fn default_canvas_task() -> bool { true }

static SESSION: LazyLock<Option<Session>> = LazyLock::new(|| {
    let path = std::env::var_os("BBTV_NATIVE_SESSION_FILE").map(PathBuf::from)?;
    if !path.is_absolute() { return None; }
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() > 16384 { return None; }
    let session: Session = serde_json::from_slice(&bytes).ok()?;
    (session.event_file.is_absolute() && session.command_file.is_absolute()
        && session.project_directory.is_absolute()).then_some(session)
});
static CAN_OVERWRITE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static RESULT_MODE: Mutex<Option<String>> = Mutex::new(None);
static WRITE: Mutex<()> = Mutex::new(());
static NEXT_TOOL: Mutex<Option<String>> = Mutex::new(None);
static LAST_EDIT: Mutex<Option<String>> = Mutex::new(None);
static ASSET_CHANGE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static NEXT_OPTIONS: Mutex<Option<Value>> = Mutex::new(None);

pub fn interpolate(studio: &mut Studio, enabled: bool, fps: i32) {
    if studio.host.exporter.is_busy() { studio.notify("当前结果正在导出。", false); return; }
    if !enabled { action(studio, "save"); return; }
    if !(1..=120).contains(&fps) { studio.notify("目标帧率须在1至120帧之间。", true); return; }
    let mut method = 0;
    crate::host::Shell::with(|_, app| { method = app.global::<crate::ui::BBTVInterpolation>().get_method(); });
    if let Ok(mut slot) = NEXT_OPTIONS.lock() { *slot = Some(json!({ "targetFrameRate": fps, "interpolationMethod": if method == 1 { "rife" } else { "optical-flow" } })); }
    action(studio, "interpolate");
}

pub fn edit_operation(command: &concat_project::Command, studio: &Studio) -> &'static str {
    use concat_project::Command;
    match command {
        Command::AddMedia { .. } => "asset_import",
        Command::Batch { commands } => commands.last().map_or("trim", |item| edit_operation(item, studio)),
        Command::AddTextClip { .. } | Command::StyleTextRange { .. } | Command::ClearTextStyles { .. } => "subtitles",
        Command::SetClipSpeed { .. } | Command::SetClipSpeedCurve { .. } => "speed",
        Command::DetachAudio { .. } | Command::ReattachAudio { .. } => "mix_audio",
        Command::UpdateClip { clip_id, patch } => {
            if patch.text.is_some() || studio.clip(clip_id).is_some_and(|clip| clip.kind == concat_project::model::ClipKind::Text) { "subtitles" }
            else if patch.volume.is_some() || patch.muted.is_some() || patch.fade_in.is_some() || patch.fade_out.is_some() { "mix_audio" }
            else { "trim" }
        },
        _ => {
            let value = serde_json::to_value(command).unwrap_or_default();
            if value["clipId"].as_str().and_then(|id| studio.clip(id)).is_some_and(|clip| clip.kind == concat_project::model::ClipKind::Text) { "subtitles" } else { "trim" }
        },
    }
}

pub fn edited(operation: &str) {
    if operation == "asset_import" {
        ASSET_CHANGE.store(true, std::sync::atomic::Ordering::Relaxed);
        return;
    }
    if let Ok(mut slot) = LAST_EDIT.lock() { *slot = Some(operation.to_owned()); }
    emit("editing", json!({ "stage": "正在剪辑中", "operation": operation }));
}

pub fn after_change() {
    if !ASSET_CHANGE.swap(false, std::sync::atomic::Ordering::Relaxed) {
        emit("editing", json!({ "stage": "正在剪辑中" }));
    }
}

pub fn saved_result() { CAN_OVERWRITE.store(true, std::sync::atomic::Ordering::Relaxed); }

pub fn enabled() -> bool { SESSION.is_some() }
pub fn product_version() -> String {
    std::env::var("BBTV_EDITOR_VERSION").unwrap_or_else(|_| {
        option_env!("BBTV_EDITOR_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")).to_owned()
    })
}
pub fn requires_canvas_sync() -> bool { SESSION.as_ref().is_some_and(|session| session.canvas_task) }

pub fn emit(kind: &str, body: Value) {
    let Some(session) = SESSION.as_ref() else { return; };
    let Ok(_lock) = WRITE.lock() else { return; };
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&session.event_file)?;
        let event = json!({ "type": kind, "projectDirectory": session.project_directory, "body": body });
        writeln!(file, "{event}")?;
        file.flush()
    })();
    if let Err(error) = result { log::warn!("BBTV: could not send {kind}: {error}"); }
}

pub fn progress(progress: f32, stage: &str) {
    emit("exporting", json!({ "progress": progress.clamp(0.0, 1.0) * 100.0, "stage": stage }));
}

pub fn exported(path: &str) {
    let operation = NEXT_TOOL.lock().ok().and_then(|mut slot| slot.take());
    match operation.as_deref() {
        Some(operation) if operation != "save" => {
            let options = NEXT_OPTIONS.lock().ok().and_then(|mut slot| slot.take());
            emit("process", json!({ "path": path, "operation": operation, "options": options }));
        },
        _ => {
            let operation = LAST_EDIT.lock().ok().and_then(|slot| slot.clone())
                .or_else(|| SESSION.as_ref().map(|session| session.operation.clone())).unwrap_or_else(|| "trim".into());
            let close_request_id = crate::close_save::export_request_id();
            let save_request_id = crate::close_save::sync_request_id();
            let result_mode = RESULT_MODE.lock().ok().and_then(|mut slot| slot.take());
            emit("result", json!({ "path": path, "operation": operation, "closeRequestId": close_request_id, "saveRequestId": save_request_id, "resultMode": result_mode }));
            if save_request_id.is_some() { crate::close_save::exported(); }
        },
    }
}

pub fn canceled() {
    crate::close_save::export_failed("导出已取消");
    if let Ok(mut slot) = NEXT_TOOL.lock() { *slot = None; }
    if let Ok(mut slot) = NEXT_OPTIONS.lock() { *slot = None; }
    emit("editing", json!({ "stage": "已停止导出" }));
}

pub fn action(studio: &mut Studio, action: &str) {
    let selected_mode = match action { "save-overwrite" => Some("overwrite"), "save-new" => Some("new"), _ => None };
    let action = if selected_mode.is_some() { "save" } else { action };
    if action == "canvas" { emit("focus-canvas", json!({})); return; }
    if studio.session.is_none() { studio.notify("请先打开剪辑工程。", true); return; }
    if action == "native_enhance" {
        if crate::bbtv_tools::select_target(studio, false) { studio.inspector_jump = (studio.inspector_jump.0 + 1, "Video", "Enhance"); }
        return;
    }
    if action == "interpolate" && NEXT_OPTIONS.lock().map_or(true, |slot| slot.is_none()) {
        crate::bbtv_tools::open(studio, action);
        return;
    }
    if matches!(action, "upscale" | "remove_subtitles" | "vocal_separation") {
        crate::bbtv_tools::open(studio, action);
        return;
    }
    if !["save", "interpolate", "upscale", "matting", "depth", "describe", "remove_subtitles", "vocal_separation"].contains(&action) { return; }
    if matches!(action, "matting" | "depth" | "describe") {
        if !crate::bbtv_tools::select_target(studio, false) { return; }
        studio.notify("正在准备工具参数窗口…", false);
    }
    if studio.host.exporter.is_busy() { studio.notify("当前结果正在导出。", false); return; }
    if action == "save" {
        studio.flush_close_edits();
        if crate::close_save::syncing_current(studio) { studio.notify("正在同步当前剪辑，请稍候。", false); return; }
        if selected_mode.is_none() && CAN_OVERWRITE.load(std::sync::atomic::Ordering::Relaxed) {
            crate::host::Shell::with(|_, app| { app.global::<crate::ui::SaveResult>().set_open(true); });
            return;
        }
        if let Err(error) = crate::close_save::begin_sync(studio) {
            crate::close_save::export_failed(&error);
            studio.notify(&format!("工程保存失败：{error}"), true); return;
        }
        if let Ok(mut slot) = RESULT_MODE.lock() { *slot = Some(selected_mode.unwrap_or("new").into()); }
    }
    if let Ok(mut slot) = NEXT_TOOL.lock() { *slot = Some(action.to_owned()); }
    if action != "save" { studio.save(false); }
    studio.handle(Msg::Export(ExportMsg::Open));
    if let Some(session) = SESSION.as_ref() {
        let directory = session.project_directory.join("exports");
        if let Err(error) = std::fs::create_dir_all(&directory) {
            crate::close_save::export_failed(&error.to_string());
            studio.notify(&format!("无法保存剪辑结果：{error}"), true); return;
        }
        studio.export.folder = directory.to_string_lossy().into_owned();
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
        studio.export.name = format!("BBTV-{stamp}");
    }
    studio.handle(Msg::Export(ExportMsg::Start));
    if action == "save" && studio.export.phase != crate::ui::ExportPhase::Running {
        crate::close_save::export_failed("导出未启动，请检查工程后重试");
    }
}

/// Ready is emitted from the event loop, after the native window can paint.
pub fn attach(app: &App, studio: &mut Studio) -> slint::Timer {
    crate::bbtv_tools::attach(app, studio);
    CAN_OVERWRITE.store(SESSION.as_ref().is_some_and(|session| session.can_overwrite), std::sync::atomic::Ordering::Relaxed);
    app.global::<crate::ui::SaveResult>().on_cancel(|| {
        crate::host::Shell::with(|_, app| {
            app.global::<crate::ui::SaveResult>().set_open(false);
            if crate::close_save::export_request_id().is_some() { crate::close_save::failed(&app, "已取消保存。"); }
        });
    });
    app.global::<crate::ui::SaveResult>().on_choose(|overwrite| {
        crate::host::Shell::with(|shell, app| {
            app.global::<crate::ui::SaveResult>().set_open(false);
            let mut studio = shell.studio.borrow_mut();
            action(&mut studio, if overwrite { "save-overwrite" } else { "save-new" });
            studio.publish(&app, &shell.models);
        });
    });
    app.set_bbtv_enabled(enabled());
    app.global::<crate::ui::BBTVInterpolation>().set_available(enabled());
    if let Some(session) = SESSION.as_ref() {
        if let Some(clip) = studio.project().active().clips.first() { studio.selection = vec![clip.id.clone()]; }
        match session.operation.as_str() {
            "subtitles" => studio.handle(Msg::Captions(CaptionsMsg::OpenFromCanvas)),
            "upscale" | "remove_subtitles" | "vocal_separation" | "interpolate" => crate::bbtv_tools::open(studio, session.operation.as_str()),
            "speed" => studio.inspector_jump = (studio.inspector_jump.0 + 1, "Video", "Speed"),
            _ => {},
        }
        slint::Timer::single_shot(std::time::Duration::ZERO, || {
            emit("ready", json!({}));
            emit("tool-catalog", json!({}));
        });
    }
    let sequence = std::cell::Cell::new(0_u64);
    let last_authority = std::cell::Cell::new(None);
    let presence_until = std::cell::Cell::new(None::<std::time::Instant>);
    let weak = app.as_weak();
    let timer = slint::Timer::default();
    timer.start(slint::TimerMode::Repeated, std::time::Duration::from_millis(300), move || {
        let Some(session) = SESSION.as_ref() else { return; };
        let authorized = crate::automation::operation_monitor().is_some();
        if last_authority.replace(Some(authorized)) != Some(authorized) {
            emit("mcp-authority", json!({ "enabled": authorized }));
        }
        if let Some(deadline) = presence_until.get() {
            if !authorized || std::time::Instant::now() >= deadline {
                if let Some(app) = weak.upgrade() { app.set_editor_agent("".into()); }
                presence_until.set(None);
            }
        }
        let Ok(bytes) = std::fs::read(&session.command_file) else { return; };
        if bytes.len() > 2 * 1024 * 1024 { return; }
        let Ok(command) = serde_json::from_slice::<Value>(&bytes) else { return; };
        let number = command["sequence"].as_u64().unwrap_or(0);
        if number <= sequence.get() { return; }
        sequence.set(number);
        let Some(app) = weak.upgrade() else { return; };
        if command["action"] == "mcp-action" || command["action"] == "mcp-captions" {
            if !authorized {
                emit("mcp-result", json!({ "requestId": command["requestId"], "ok": false, "error": "剪辑器自动化已关闭。" }));
                emit("ack", json!({ "sequence": number }));
                return;
            }
            app.set_editor_agent(command["agentName"].as_str().filter(|name| !name.is_empty()).unwrap_or("AI").into());
            presence_until.set(Some(std::time::Instant::now() + std::time::Duration::from_secs(5)));
        }
        crate::bbtv_tools::receive(&app, &command);
        crate::panes::captions::receive(&command);
        if let Some(connected) = command["connected"].as_bool() { app.set_bbtv_connected(connected); }
        if command["action"] == "save-synced" || command["action"] == "save-error" { crate::close_save::synced(&command); }
        if command["action"] == "close-saved" || command["action"] == "close-error" {
            crate::close_save::acknowledged(&command);
        }
        if command["action"] == "request-close" {
            crate::host::Shell::with(|shell, app| {
                let mut studio = shell.studio.borrow_mut();
                if !crate::close_save::requested(&app, &mut studio) {
                    app.window().hide().ok(); slint::quit_event_loop().ok();
                }
            });
        }
        if command["action"] == "update-status" {
            if let Some(message) = command["message"].as_str() {
                crate::host::Shell::with(|shell, app| {
                    let mut studio = shell.studio.borrow_mut();
                    studio.settings.update_status = message.into();
                    studio.publish(&app, &shell.models);
                });
            }
        }
        if command["action"] == "focus" {
            use slint::winit_030::WinitWindowAccessor;
            app.window().with_winit_window(|window| { window.set_minimized(false); window.focus_window(); });
            if let Some(operation) = command["operation"].as_str() {
                crate::host::Shell::with(|shell, app| {
                    let mut studio = shell.studio.borrow_mut();
                    if operation == "subtitles" { studio.handle(Msg::Captions(CaptionsMsg::OpenFromCanvas)); }
                    else if ["upscale", "remove_subtitles", "vocal_separation", "interpolate"].contains(&operation) { crate::bbtv_tools::open(&mut studio, operation); }
                    studio.publish(&app, &shell.models);
                });
            }
        }
        if command["action"] == "export" {
            crate::host::Shell::with(|shell, app| {
                let mut studio = shell.studio.borrow_mut();
                action(&mut studio, "save");
                studio.publish(&app, &shell.models);
            });
        }
        if command["action"] == "import" {
            if let Some(path) = command["path"].as_str().map(PathBuf::from).filter(|path| path.is_absolute() && path.is_file()) {
                crate::host::Shell::with(|shell, app| {
                    let mut studio = shell.studio.borrow_mut();
                    studio.handle(Msg::Media(crate::panes::media_bin::MediaMsg::Import(vec![path])));
                    studio.publish(&app, &shell.models);
                });
            }
        }
        emit("ack", json!({ "sequence": number }));
    });
    timer
}
