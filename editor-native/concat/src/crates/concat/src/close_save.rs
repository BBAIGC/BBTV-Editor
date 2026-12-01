// SPDX-License-Identifier: AGPL-3.0-or-later
//! Save locally; a connected canvas also acknowledges its synchronized result.
use std::sync::{LazyLock, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use serde_json::{Value, json};
use slint::ComponentHandle;
use crate::{host::Shell, studio::Studio, ui::{App, CloseSave}};

static MODIFIED: AtomicBool = AtomicBool::new(false);
static SYNC: LazyLock<Mutex<Option<Pending>>> = LazyLock::new(|| Mutex::new(None));
static REQUEST: LazyLock<Mutex<Option<Pending>>> = LazyLock::new(|| Mutex::new(None));

#[derive(Clone)]
struct Pending { id: String, epoch: u64, revision: u64 }

impl Pending {
    fn still_current(&self, epoch: u64, revision: u64) -> bool {
        self.epoch == epoch && self.revision == revision
    }
}

fn should_prompt(has_project: bool, modified: bool, unsaved: bool) -> bool {
    has_project && (modified || unsaved)
}

pub(crate) fn changed() { MODIFIED.store(true, Ordering::Relaxed); }
pub(crate) fn opened() {
    MODIFIED.store(false, Ordering::Relaxed);
    *SYNC.lock().unwrap_or_else(|error| error.into_inner()) = None;
    *REQUEST.lock().unwrap_or_else(|error| error.into_inner()) = None;
    Shell::with(|_, app| {
        app.global::<CloseSave>().set_open(false);
        app.global::<crate::ui::SaveResult>().set_open(false);
        app.global::<CloseSave>().set_busy(false);
    });
}
pub(crate) fn is_open() -> bool {
    let mut open = false;
    Shell::with(|_, app| { open = app.global::<CloseSave>().get_open() || app.global::<crate::ui::SaveResult>().get_open(); });
    open
}

/// True means this request has been handled and the normal close must stop.
pub(crate) fn requested(app: &App, studio: &mut Studio) -> bool {
    if app.global::<CloseSave>().get_open() { return true; }
    studio.flush_close_edits();
    let syncing = SYNC.lock().unwrap_or_else(|error| error.into_inner()).as_ref()
        .filter(|request| request.still_current(crate::host::project_epoch(), studio.close_revision())).cloned();
    if syncing.is_none() && !should_prompt(studio.session.is_some(), MODIFIED.load(Ordering::Relaxed), studio.close_has_unsaved()) { return false; }
    studio.pause();
    let dialog = app.global::<CloseSave>();
    dialog.set_message(String::new().into());
    dialog.set_local_path(String::new().into());
    dialog.set_busy(syncing.is_some());
    if let Some(request) = syncing {
        *REQUEST.lock().unwrap_or_else(|error| error.into_inner()) = Some(request);
        dialog.set_message("正在完成当前保存，同步成功后关闭…".into());
    }
    dialog.set_open(true);
    true
}

pub(crate) fn attach(app: &App) {
    app.global::<CloseSave>().on_cancel(|| {
        crate::bbtv::emit("close-canceled", json!({}));
        Shell::with(|shell, app| {
            let was_busy = app.global::<CloseSave>().get_busy();
            *REQUEST.lock().unwrap_or_else(|error| error.into_inner()) = None;
            app.global::<CloseSave>().set_open(false);
            app.global::<crate::ui::SaveResult>().set_open(false);
            app.global::<CloseSave>().set_busy(false);
            if was_busy && shell.studio.borrow().host.exporter.is_busy() {
                shell.studio.borrow_mut().handle(crate::panes::Msg::Export(crate::panes::export::ExportMsg::Cancel));
            }
        });
    });
    app.global::<CloseSave>().on_discard(|| {
        Shell::with(|shell, app| {
            if app.global::<CloseSave>().get_busy() { return; }
            shell.studio.borrow_mut().discard_for_close();
            app.window().hide().ok();
            slint::quit_event_loop().ok();
        });
    });
    app.global::<CloseSave>().on_save(|| {
        Shell::with(|shell, app| {
            if app.global::<CloseSave>().get_busy() { return; }
            let mut studio = shell.studio.borrow_mut();
            if studio.host.exporter.is_busy() || app.global::<crate::ui::BBTVTools>().get_busy() {
                app.global::<CloseSave>().set_message("任务仍在运行，请完成或取消后再保存关闭。".into()); return;
            }
            let local = match studio.save_close_checkpoint() {
                Ok(path) => path,
                Err(error) => { failed(&app, &format!("本地工程保存失败：{error}")); return; }
            };
            app.global::<CloseSave>().set_local_path(local.clone().into());
            if !crate::bbtv::enabled() || !app.get_bbtv_connected() {
                studio.discard_for_close();
                app.window().hide().ok(); slint::quit_event_loop().ok(); return;
            }
            let id = format!("close-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
            *REQUEST.lock().unwrap_or_else(|error| error.into_inner()) = Some(Pending { id:id.clone(), epoch:crate::host::project_epoch(), revision:studio.close_revision() });
            app.global::<CloseSave>().set_busy(true);
            app.global::<CloseSave>().set_message("本地工程已保存，正在导出并同步画布…".into());
            crate::bbtv::emit("close-save", json!({"closeRequestId":id,"projectPath":local}));
            crate::bbtv::action(&mut studio, "save");
            if studio.export.phase != crate::ui::ExportPhase::Running && !app.global::<crate::ui::SaveResult>().get_open() {
                failed(&app, "本地工程已保存，导出尚未启动，请检查工程后重试。");
            }
            studio.publish(&app, &shell.models);
        });
    });
}

pub(crate) fn mcp(app: &App, choice: &str) -> Result<(), String> {
    if choice == "prompt" || choice == "save" {
        let mut project_open = false;
        Shell::with(|shell, app| {
            let mut studio = shell.studio.borrow_mut();
            project_open = studio.session.is_some();
            requested(&app, &mut studio);
        });
        if !project_open { return Err("没有打开的工程。".into()); }
    }
    let dialog = app.global::<CloseSave>();
    match choice {
        "prompt" => Ok(()),
        "cancel" => { dialog.invoke_cancel(); Ok(()) },
        "save" if !dialog.get_open() => Err("工程没有新的改动，无需保存关闭。".into()),
        "save" if dialog.get_busy() => Err("正在保存与同步，请等待完成。".into()),
        "save" => { dialog.invoke_save(); Ok(()) },
        "discard" if !dialog.get_open() || dialog.get_busy() => Err("请先打开关闭确认，并等待当前保存完成。".into()),
        "discard" => { dialog.invoke_discard(); Ok(()) },
        _ => Err("关闭操作仅支持 prompt、save、cancel、discard。".into()),
    }
}

pub(crate) fn begin_sync(studio: &mut Studio) -> Result<(), String> {
    studio.save_close_checkpoint()?;
    let id = export_request_id().unwrap_or_else(|| format!("save-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos()));
    *SYNC.lock().unwrap_or_else(|error| error.into_inner()) = Some(Pending { id, epoch: crate::host::project_epoch(), revision: studio.close_revision() });
    Ok(())
}

pub(crate) fn syncing_current(studio: &Studio) -> bool {
    SYNC.lock().unwrap_or_else(|error| error.into_inner()).as_ref()
        .is_some_and(|request| request.still_current(crate::host::project_epoch(), studio.close_revision()))
}

pub(crate) fn sync_request_id() -> Option<String> {
    SYNC.lock().unwrap_or_else(|error| error.into_inner()).as_ref().map(|request| request.id.clone())
}

pub(crate) fn synced(command: &Value) {
    let id = command["saveRequestId"].as_str().unwrap_or_default();
    if sync_request_id().as_deref() != Some(id) { return; }
    let sync = SYNC.lock().unwrap_or_else(|error| error.into_inner()).take();
    Shell::with(|shell, app| {
        if command["action"] == "save-error" {
            if export_request_id().as_deref() == Some(id) {
                failed(&app, &format!("同步画布失败：{}。窗口已保留，可重试。", command["error"].as_str().unwrap_or("连接未确认")));
            } else {
                shell.studio.borrow_mut().notify("工程已保存，画布同步未完成，请重试。", true);
            }
            return;
        }
        let current = sync.as_ref().is_some_and(|request| request.still_current(crate::host::project_epoch(), shell.studio.borrow().close_revision()));
        if sync.as_ref().is_some_and(|request| request.epoch == crate::host::project_epoch()) { crate::bbtv::saved_result(); }
        if current { MODIFIED.store(false, Ordering::Relaxed); }
        if export_request_id().as_deref() == Some(id) {
            if !current { failed(&app, "保存期间工程又有改动，窗口已保留，请再次保存。"); return; }
            *REQUEST.lock().unwrap_or_else(|error| error.into_inner()) = None;
            shell.studio.borrow_mut().discard_for_close();
            app.window().hide().ok(); slint::quit_event_loop().ok();
        }
    });
}

pub(crate) fn export_request_id() -> Option<String> {
    REQUEST.lock().unwrap_or_else(|error| error.into_inner()).as_ref().map(|request| request.id.clone())
}

pub(crate) fn exported() {
    let Some(id) = sync_request_id() else { return; };
    slint::Timer::single_shot(Duration::from_secs(50), move || {
        if sync_request_id().as_deref() == Some(id.as_str()) {
            synced(&json!({"action":"save-error", "saveRequestId":id, "error":"等待画布保存确认超时"}));
        }
    });
}

pub(crate) fn failed(app: &App, error: &str) {
    *SYNC.lock().unwrap_or_else(|error| error.into_inner()) = None;
    *REQUEST.lock().unwrap_or_else(|error| error.into_inner()) = None;
    app.global::<CloseSave>().set_busy(false);
    app.global::<CloseSave>().set_message(error.into());
}

pub(crate) fn export_failed(error: &str) {
    *SYNC.lock().unwrap_or_else(|error| error.into_inner()) = None;
    if export_request_id().is_some() {
        Shell::with(|_, app| failed(&app, &format!("本地工程已保存，导出未完成：{error}。窗口已保留。")));
    }
}

pub(crate) fn acknowledged(command: &Value) {
    let id = command["closeRequestId"].as_str().unwrap_or_default();
    if export_request_id().as_deref() != Some(id) { return; }
    Shell::with(|shell, app| {
        if command["action"] == "close-error" {
            failed(&app, &format!("本地工程已保存，同步画布失败：{}。窗口已保留，可重试。",command["error"].as_str().unwrap_or("连接未确认"))); return;
        }
        let current = {
            let request = REQUEST.lock().unwrap_or_else(|error| error.into_inner());
            request.as_ref().is_some_and(|request| request.still_current(crate::host::project_epoch(), shell.studio.borrow().close_revision()))
        };
        if !current { failed(&app, "保存期间工程又有改动，窗口已保留，请再次保存。" ); return; }
        *REQUEST.lock().unwrap_or_else(|error| error.into_inner()) = None;
        shell.studio.borrow_mut().discard_for_close();
        MODIFIED.store(false, Ordering::Relaxed);
        app.window().hide().ok(); slint::quit_event_loop().ok();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autosave_does_not_bypass_the_exit_question() {
        assert!(should_prompt(true, true, false));
        assert!(should_prompt(true, false, true));
        assert!(!should_prompt(true, false, false));
        assert!(!should_prompt(false, true, true));
    }

    #[test]
    fn a_canvas_ack_cannot_close_a_newer_edit_or_another_project() {
        let request = Pending { id:"close-1".into(), epoch:7, revision:12 };
        assert!(request.still_current(7,12));
        assert!(!request.still_current(7,13));
        assert!(!request.still_current(8,12));
    }
}
