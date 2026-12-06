// SPDX-License-Identifier: AGPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 BBTV contributors

//! Native controls for the canvas model services. A completed file only
//! replaces the clip it was requested for; it never flattens other tracks.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use concat_project::{Command, commands::ClipPatch, model};
use serde_json::{Value, json};
use slint::{ComponentHandle, Model, ModelRc, SharedString, VecModel};

use crate::{
    bbtv,
    host::{Shell, spawn},
    studio::Studio,
    ui::{App, BBTVTools},
};

static MODELS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static PREVIEW_CLIP: Mutex<String> = Mutex::new(String::new());
static READ_FRAME_ONLY: AtomicBool = AtomicBool::new(false);
type Activity = (Arc<concat_server::OperationMonitor>, u64);
static TOOL_ACTIVITY: Mutex<Option<Activity>> = Mutex::new(None);
static RESULT_PENDING: AtomicBool = AtomicBool::new(false);

fn finish_activity(result: Result<(), String>) {
    if let Some((monitor, sequence)) = TOOL_ACTIVITY.lock().ok().and_then(|mut value| value.take())
    {
        monitor.finish(sequence, result);
    }
}
const OPERATIONS: [&str; 4] = [
    "upscale",
    "remove_subtitles",
    "interpolate",
    "vocal_separation",
];

fn panel_splits(saved: Option<[f32; 2]>) -> (f32, f32) {
    let [first, second] = saved.unwrap_or([0.33, 0.68]);
    let first = if first.is_finite() { first.clamp(0.15, 0.70) } else { 0.33 };
    let second = if second.is_finite() { second.clamp(first + 0.15, 0.85) } else { (first + 0.35).min(0.85) };
    (first, second)
}

fn tool_stage_text(value: &str, failed: bool) -> (String, Option<String>) {
    let chinese = value.chars().any(|character| ('\u{4e00}'..='\u{9fff}').contains(&character));
    if value.contains('\n') || value.contains("Traceback") || value.chars().count() > 180 || (failed && !chinese) {
        ("处理未完成，请查看错误详情。".into(), Some(value.to_owned()))
    } else { (value.to_owned(), None) }
}

pub fn open(studio: &mut Studio, operation: &str) {
    let Some(index) = OPERATIONS.iter().position(|value| *value == operation) else {
        return;
    };
    if studio.session.is_none() {
        studio.notify("请先打开剪辑工程。", true);
        return;
    }
    if !select_target(studio, index == 3) { return; }
    let audio = studio
        .selection
        .first()
        .and_then(|id| studio.clip(id))
        .is_some_and(|clip| clip.kind == model::ClipKind::Audio);
    studio.inspector_jump = if audio {
        (studio.inspector_jump.0 + 1, "Audio", "Sound")
    } else {
        (studio.inspector_jump.0 + 1, "Video", if index == 0 { "ModelUpscale" } else { "ModelTools" })
    };
    slint::invoke_from_event_loop(move || {
        Shell::with(|_, app| {
            let tools = app.global::<BBTVTools>();
            if !tools.get_busy() {
                tools.set_operation(index as i32);
                tools.set_before(slint::Image::default());
                tools.set_after(slint::Image::default());
            }
            bbtv::emit("tool-catalog", json!({}));
        })
    })
    .ok();
}

/// Menu entries keep a compatible selection; otherwise take the main video
/// under the playhead, then the first compatible clip in timeline order.
fn target_clip<'a>(timeline: &'a model::Timeline, selected: &[String], playhead: f64, audio: bool) -> Option<&'a model::Clip> {
    let compatible = |clip: &&model::Clip| clip.kind == model::ClipKind::Video || (audio && clip.kind == model::ClipKind::Audio);
    selected.iter().filter_map(|id| timeline.clip(id)).find(compatible)
        .or_else(|| timeline.clips.iter().map(|clip| clip.as_ref()).filter(compatible)
            .filter(|clip| clip.start <= playhead && playhead < clip.start + clip.duration)
            .min_by_key(|clip| (clip.track_id != timeline.background_lane().unwrap_or(""), clip.kind == model::ClipKind::Audio)))
        .or_else(|| timeline.clips.iter().map(|clip| clip.as_ref()).filter(compatible)
            .min_by(|left, right| left.start.total_cmp(&right.start)))
}

pub fn select_target(studio: &mut Studio, audio: bool) -> bool {
    studio.flush_commit();
    let target = target_clip(studio.timeline(), &studio.selection, f64::from(studio.playhead), audio).map(|clip| clip.id.clone());
    let Some(id) = target else { studio.notify(if audio { "请先将视频或音频放入轨道，再使用此工具。" } else { "请先将视频放入轨道，再使用此工具。" }, false); return false; };
    studio.selection = vec![id]; studio.transition_selected = None;
    if !studio.dock.contains(crate::ui::PaneKind::Inspector) {
        crate::add_pane(studio, crate::ui::PaneKind::Inspector);
        studio.remember_layout_soon();
    }
    true
}

fn fingerprint(clip: &model::Clip) -> String {
    json!({"id":clip.id,"media":clip.media_id,"sourceStart":clip.source_start,
        "start":clip.start,"duration":clip.duration,"speed":clip.speed,
        "speedCurve":clip.speed_curve,"track":clip.track_id})
    .to_string()
}

pub fn attach(app: &App, studio: &Studio) {
    app.global::<BBTVTools>().set_available(bbtv::enabled());
    let (first, second) = panel_splits(studio.prefs.enhance_panel_splits);
    let tools = app.global::<BBTVTools>(); tools.set_enhance_split(first); tools.set_model_split(second);
    app.global::<BBTVTools>().on_panel_split_changed(|index, ratio| {
        if !ratio.is_finite() || !(0..2).contains(&index) { return; }
        Shell::with(|shell, app| {
            let tools = app.global::<BBTVTools>();
            let mut values = [tools.get_enhance_split(), tools.get_model_split()];
            values[index as usize] = ratio;
            let (first, second) = panel_splits(Some(values));
            tools.set_enhance_split(first); tools.set_model_split(second);
            let mut studio = shell.studio.borrow_mut();
            studio.prefs.enhance_panel_splits = Some([first, second]);
        });
    });
    app.global::<BBTVTools>().on_panel_split_committed(|| {
        Shell::with(|shell, _| {
            let studio = shell.studio.borrow();
            if studio.prefs.remembers_layout() { studio.prefs.save(&studio.host.dirs); }
        });
    });
    app.global::<BBTVTools>()
        .on_refresh(|| bbtv::emit("tool-catalog", json!({})));
    app.global::<BBTVTools>().on_selection_changed(|id| {
        let changed = PREVIEW_CLIP
            .lock()
            .map(|mut held| {
                if *held == id.as_str() {
                    false
                } else {
                    *held = id.to_string();
                    true
                }
            })
            .unwrap_or(false);
        if changed {
            Shell::with(|_, app| {
                let tools = app.global::<BBTVTools>();
                tools.set_before(slint::Image::default());
                tools.set_after(slint::Image::default());
                if !tools.get_busy() {
                    tools.set_stage("".into());
                    tools.set_error_details("".into());
                }
            });
        }
    });
    app.global::<BBTVTools>().on_cancel(|| {
        bbtv::emit("tool-cancel", json!({}));
        Shell::with(|_, app| app.global::<BBTVTools>().set_stage("正在取消…".into()));
    });
    app.global::<BBTVTools>().on_choose(|index| {
        if !(0..4).contains(&index) {
            return;
        }
        Shell::with(|shell, app| {
            let tools = app.global::<BBTVTools>();
            if tools.get_busy() {
                return;
            }
            tools.set_operation(index);
            tools.set_after(slint::Image::default());
            tools.set_stage("".into());
            tools.set_error_details("".into());
            let mut studio = shell.studio.borrow_mut();
            if !select_target(&mut studio, index == 3) { studio.publish(&app, &shell.models); return; }
            let audio = studio
                .selection
                .first()
                .and_then(|id| studio.clip(id))
                .is_some_and(|clip| clip.kind == model::ClipKind::Audio);
            if !audio {
                studio.inspector_jump = (studio.inspector_jump.0 + 1, "Video", if index == 0 { "ModelUpscale" } else { "ModelTools" });
            }
            studio.publish(&app, &shell.models);
        });
    });
    app.global::<BBTVTools>().on_execute(|preview| {
        Shell::with(|shell, app| {
            let mut studio = shell.studio.borrow_mut();
            execute(&mut studio, &app, preview);
            studio.publish(&app, &shell.models);
        });
    });
    if bbtv::enabled() {
        bbtv::emit("tool-catalog", json!({}));
    }
}

fn execute(studio: &mut Studio, app: &App, preview: bool) {
    let tools = app.global::<BBTVTools>();
    if tools.get_busy() || studio.host.exporter.is_busy() {
        studio.notify("当前任务仍在处理，请稍后重试。", false);
        return;
    }
    let Some(id) = studio.sole_selection() else {
        studio.notify("请选择一个视频或音频片段。", false);
        return;
    };
    let Some(clip) = studio.clip(&id).cloned() else {
        return;
    };
    if studio.locked(&clip.track_id) {
        studio.notify("请先解锁当前轨道。", false);
        return;
    }
    let index = tools.get_operation().clamp(0, 3) as usize;
    if clip.kind != model::ClipKind::Video && !(index == 3 && clip.kind == model::ClipKind::Audio) {
        studio.notify("当前功能需要选择视频片段。", false);
        return;
    }
    let Some(media) = studio.project().media_by_id(&clip.media_id) else {
        return;
    };
    if index == 3 && !media.has_audio {
        studio.notify("所选素材没有音轨。", false);
        return;
    }
    let mut options = json!({"operation":OPERATIONS[index]});
    READ_FRAME_ONLY.store(false, Ordering::Relaxed);
    if index == 0 {
        let selected = tools.get_model();
        let model = MODELS
            .lock()
            .ok()
            .and_then(|models| models.get(selected.max(0) as usize).cloned());
        let unavailable = tools
            .get_unavailable_models()
            .row_data(selected.max(0) as usize)
            .unwrap_or(true);
        if selected < 0 || unavailable || model.is_none() {
            studio.notify("请选择已就绪的视频放大模型。", true);
            return;
        }
        options["model"] = json!(model.unwrap());
        match tools.get_output_mode() {
            3 => {
                options["outputMode"] = json!("long-edge");
                options["targetPixels"] = json!(tools.get_target_pixels().clamp(2.0, 16_384.0) as i64);
            }
            4 => {
                options["outputMode"] = json!("short-edge");
                options["targetPixels"] = json!(tools.get_target_pixels().clamp(2.0, 16_384.0) as i64);
            }
            1 => options["scale"] = json!(2),
            2 => options["scale"] = json!(4),
            _ => options["scale"] = json!(if tools.get_scale() == 4 { 4 } else { 2 }),
        }
        options["quality"] = json!(if tools.get_quality() == 0 {
            "fast"
        } else {
            "detail"
        });
        options["temporalStability"] = json!(tools.get_temporal_stability());
        options["faceRestoration"] =
            json!(tools.get_face_restoration_available() && tools.get_face_restoration());
    }
    if index == 1 {
        let x = tools.get_box_x().clamp(0.001, 0.98);
        let y = tools.get_box_y().clamp(0.001, 0.98);
        let width = tools.get_box_width().clamp(0.01, (0.999 - x).max(0.01));
        let height = tools.get_box_height().clamp(0.01, (0.999 - y).max(0.01));
        options["subtitleBox"] = json!({"x":x,"y":y,"width":width,"height":height});
        let read_only = preview && tools.get_before().size().width == 0;
        READ_FRAME_ONLY.store(read_only, Ordering::Relaxed);
        options["readFrameOnly"] = json!(read_only);
    }
    if index == 2 {
        options["targetFrameRate"] = json!(tools.get_fps().round().clamp(1.0, 120.0) as i32);
        options["interpolationMethod"] = json!(if tools.get_interpolation_method() == 1 { "rife" } else { "optical-flow" });
    }
    let along = (f64::from(studio.playhead) - clip.start).clamp(0.0, clip.duration);
    let time = clip.source_start + concat_project::speed::source_consumed(&clip, along);
    let body = json!({"path":media.path,"time":time,"clipId":clip.id,"mediaId":media.id,
        "clipFingerprint":fingerprint(&clip),"operation":OPERATIONS[index],"options":options});
    tools.set_busy(true);
    tools.set_error_details("".into());
    tools.set_task_clip_id(clip.id.as_str().into());
    tools.set_progress(-1.0);
    tools.set_stage(
        if preview {
            "正在准备当前帧…"
        } else {
            "正在准备处理…"
        }
        .into(),
    );
    studio.save(false);
    bbtv::emit(if preview { "tool-preview" } else { "tool-run" }, body);
}

/// A reply travels over the same local command queue as focus and import.
pub fn receive(app: &App, command: &Value) {
    if command["action"] == "mcp-action" {
        let command = command.clone();
        let monitor = crate::automation::operation_monitor();
        crate::host::spawn_detached(move || {
            let activity = monitor.map(|monitor| {
                let sequence = monitor.begin(&format!(
                    "bbtv_tool.{}",
                    command["toolAction"].as_str().unwrap_or("unknown")
                ));
                std::thread::sleep(monitor.delay());
                (monitor, sequence)
            });
            slint::invoke_from_event_loop(move || mcp_action(&command, activity)).ok();
        });
        return;
    }
    if command["action"] == "tools-result" {
        receive_result(command.clone());
        return;
    }
    if command["action"] != "tools-state" {
        return;
    }
    let tools = app.global::<BBTVTools>();
    if let Some(id) = command["clipId"].as_str() { tools.set_task_clip_id(id.into()); }
    if let Some(models) = command["models"].as_array() {
        let old = (tools.get_model() >= 0)
            .then(|| {
                MODELS
                    .lock()
                    .ok()
                    .and_then(|models| models.get(tools.get_model() as usize).cloned())
            })
            .flatten();
        let ids: Vec<String> = models
            .iter()
            .filter_map(|value| value["id"].as_str().map(str::to_owned))
            .collect();
        let labels: Vec<SharedString> = models
            .iter()
            .map(|value| value["label"].as_str().unwrap_or("视频模型").into())
            .collect();
        let disabled: Vec<bool> = models
            .iter()
            .map(|value| value["available"] != true)
            .collect();
        let reasons: Vec<SharedString> = models
            .iter()
            .map(|value| value["reason"].as_str().unwrap_or("").into())
            .collect();
        let selected = old
            .and_then(|id| ids.iter().position(|value| *value == id))
            .or_else(|| disabled.iter().position(|value| !value));
        if let Ok(mut held) = MODELS.lock() {
            *held = ids;
        }
        tools.set_models(ModelRc::new(VecModel::from(labels)));
        tools.set_unavailable_models(ModelRc::new(VecModel::from(disabled)));
        tools.set_model_reasons(ModelRc::new(VecModel::from(reasons)));
        tools.set_model(selected.map_or(-1, |index| index as i32));
    }
    if let Some(value) = command["faceRestorationAvailable"].as_bool() {
        tools.set_face_restoration_available(value);
    }
    if let Some(value) = command["rifeAvailable"].as_bool() {
        tools.set_rife_available(value);
        app.global::<crate::ui::BBTVInterpolation>().set_rife_available(value);
    }
    if let Some(value) = command["busy"].as_bool() {
        if !value && !RESULT_PENDING.load(Ordering::Relaxed) {
            finish_activity(
                command["error"]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map_or(Ok(()), |error| Err(error.to_owned())),
            );
        }
        if value || !RESULT_PENDING.load(Ordering::Relaxed) {
            tools.set_busy(value);
        }
    }
    if command.get("progress").is_some() {
        tools.set_progress(
            command["progress"]
                .as_f64()
                .map_or(-1.0, |value| value.clamp(0.0, 100.0) as f32),
        );
    }
    if let Some(value) = command["errorDetails"].as_str() { tools.set_error_details(value.into()); }
    if let Some(value) = command["stage"].as_str() {
        let (summary, details) = tool_stage_text(value, command["error"].as_str().is_some_and(|error| !error.is_empty()));
        tools.set_stage(summary.into());
        if let Some(details) = details { tools.set_error_details(details.into()); }
    }
    let read_only =
        command.get("beforePath").is_some() && READ_FRAME_ONLY.swap(false, Ordering::Relaxed);
    if read_only {
        tools.set_after(slint::Image::default());
    }
    for (key, before) in [("beforePath", true), ("afterPath", false)] {
        if read_only && !before {
            continue;
        }
        if let Some(path) = command[key].as_str() {
            let path = PathBuf::from(path);
            if path.is_absolute() && path.is_file() {
                match slint::Image::load_from_path(&path) {
                    Ok(image) => {
                        if before {
                            tools.set_before(image);
                        } else {
                            tools.set_after(image);
                        }
                    }
                    Err(error) => {
                        log::warn!("BBTV preview: {error}");
                        tools.set_stage("预览帧读取失败，请重新预览。".into());
                    }
                }
            }
        }
    }
}

fn mcp_action(command: &Value, activity: Option<Activity>) {
    let request_id = command["requestId"].as_str().unwrap_or("").to_owned();
    if command["toolAction"] == "status" {
        Shell::with(|shell, app| {
            let studio = shell.studio.borrow();
            let tools = app.global::<BBTVTools>();
            let clips:Vec<Value> = studio.timeline().clips.iter().map(|clip|json!({
                "id":clip.id,"kind":clip.kind,"start":clip.start,"duration":clip.duration,"sourceStart":clip.source_start,
                "speed":clip.speed,"mediaId":clip.media_id,"trackId":clip.track_id,"muted":clip.muted,
                "text":clip.text.as_ref().map(|text|text.content.as_str())
            })).collect();
            bbtv::emit(
                "mcp-result",
                json!({"requestId":request_id,"ok":true,"selectedClipIds":studio.selection,
                "clips":clips,"toolsBusy":tools.get_busy(),"progress":tools.get_progress(),"stage":tools.get_stage().as_str(),
                "operation":OPERATIONS[tools.get_operation().clamp(0,3) as usize],"playhead":studio.playhead,
                "timelineVideo":studio.timeline().video,"previewVolume":studio.prefs.monitor_volume(),"previewMuted":studio.prefs.preview_muted,
                "closeDialog":{"open":app.global::<crate::ui::CloseSave>().get_open(),"busy":app.global::<crate::ui::CloseSave>().get_busy(),"message":app.global::<crate::ui::CloseSave>().get_message().as_str()}}),
            );
        });
        if let Some((monitor, sequence)) = activity {
            monitor.finish(sequence, Ok(()));
        }
        return;
    }
    let mut result = None;
    Shell::with(|shell, app| {
        result = Some((|| -> Result<(), String> {
            let tools = app.global::<BBTVTools>();
            match command["toolAction"].as_str().unwrap_or("") {
                "close" => { return crate::close_save::mcp(&app, command["choice"].as_str().unwrap_or("prompt")); }
                "catalog" => {
                    bbtv::emit("tool-catalog", json!({}));
                    return Ok(());
                }
                "cancel" => {
                    bbtv::emit("tool-cancel", json!({}));
                    return Ok(());
                }
                "select" | "seek" | "volume" | "text" | "save" => {
                    let mut studio = shell.studio.borrow_mut();
                    if studio.session.is_none() {
                        return Err("请先打开剪辑工程。".into());
                    }
                    match command["toolAction"].as_str().unwrap_or("") {
                        "select" => {
                            let id = command["clipId"].as_str().ok_or("缺少目标片段。")?;
                            if studio.clip(id).is_none() {
                                return Err("未找到目标片段。".into());
                            }
                            studio.selection = vec![id.to_owned()];
                            studio.transition_selected = None;
                        }
                        "seek" => {
                            let time = command["time"]
                                .as_f64()
                                .filter(|value| {
                                    value.is_finite()
                                        && *value >= 0.0
                                        && *value <= f64::from(studio.duration())
                                })
                                .ok_or("播放位置超出时间轴。")?;
                            studio.seek(time as f32);
                        }
                        "volume" => {
                            let volume = command["volume"]
                                .as_f64()
                                .filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
                                .ok_or("监听音量须在0至1之间。")?;
                            studio.prefs.preview_volume = Some(volume as f32);
                            studio.prefs.preview_muted = false;
                            studio
                                .host
                                .playback
                                .set_output_gain(studio.prefs.monitor_gain());
                            studio.prefs.save(&studio.host.dirs);
                        }
                        "text" => {
                            if tools.get_busy()
                                || studio.captions.running
                                || studio.host.exporter.is_busy()
                            {
                                return Err("当前任务正在处理，请稍后编辑字幕。".into());
                            }
                            let id = command["clipId"].as_str().ok_or("缺少字幕片段。")?;
                            let clip = studio
                                .clip(id)
                                .filter(|clip| clip.kind == model::ClipKind::Text)
                                .cloned()
                                .ok_or("请选择可编辑字幕片段。")?;
                            if studio.locked(&clip.track_id) {
                                return Err("字幕轨道已锁定。".into());
                            }
                            let text = command["text"]
                                .as_str()
                                .filter(|value| value.chars().count() <= 8000)
                                .ok_or("字幕文字无效或过长。")?;
                            let mut style = clip.text.unwrap_or_default();
                            style.content = text.to_owned();
                            studio.apply(Command::UpdateClip {
                                clip_id: id.to_owned(),
                                patch: ClipPatch {
                                    text: Some(Some(style)),
                                    ..Default::default()
                                },
                            });
                            studio.save(false);
                        }
                        "save" => {
                            if tools.get_busy()
                                || studio.captions.running
                                || studio.host.exporter.is_busy()
                            {
                                return Err("当前任务正在处理，请完成后保存同步。".into());
                            }
                            bbtv::action(&mut studio, "save");
                        }
                        _ => {}
                    }
                    studio.publish(&app, &shell.models);
                    return Ok(());
                }
                "run" | "preview" => {}
                _ => return Err("模型工具操作无效。".into()),
            }
            if tools.get_busy() {
                return Err("已有模型任务正在运行。".into());
            }
            let operation = command["operation"].as_str().ok_or("缺少模型工具名称。")?;
            let index = OPERATIONS
                .iter()
                .position(|value| *value == operation)
                .ok_or("模型工具名称无效。")?;
            let mut studio = shell.studio.borrow_mut();
            if let Some(id) = command["clipId"].as_str() {
                if studio.clip(id).is_none() {
                    return Err("未找到目标片段。".into());
                }
                studio.selection = vec![id.to_owned()];
            }
            tools.set_operation(index as i32);
            let options = &command["options"];
            if let Some(model) = options["model"].as_str() {
                let selected = MODELS
                    .lock()
                    .ok()
                    .and_then(|models| models.iter().position(|value| value == model));
                tools.set_model(selected.ok_or("未找到所选视频模型。")? as i32);
            }
            if let Some(scale) = options["scale"].as_i64() {
                if ![2, 4].contains(&scale) {
                    return Err("放大倍率须为2或4。".into());
                }
                tools.set_scale(scale as i32);
                tools.set_output_mode(if scale == 4 { 2 } else { 1 });
            } else if let Some(mode) = options["outputMode"].as_str() {
                let mode_index = match mode {
                    "long-edge" => 3,
                    "short-edge" => 4,
                    "scale" => 0,
                    _ => return Err("输出尺寸模式无效。".into()),
                };
                tools.set_output_mode(mode_index);
                if mode_index >= 3 {
                    let pixels = options["targetPixels"].as_i64().ok_or("缺少目标边长。")?;
                    if !(2..=16_384).contains(&pixels) || pixels % 2 != 0 {
                        return Err("目标边长须为2至16384之间的偶数像素。".into());
                    }
                    tools.set_target_pixels(pixels as f32);
                }
            }
            if let Some(value) = options["quality"].as_str() {
                tools.set_quality(if value == "fast" { 0 } else { 1 });
            }
            if let Some(value) = options["temporalStability"].as_bool() {
                tools.set_temporal_stability(value);
            }
            if let Some(value) = options["faceRestoration"].as_bool() {
                tools.set_face_restoration(value);
            }
            if let Some(value) = options["targetFrameRate"].as_f64() {
                if !value.is_finite() || !(1.0..=120.0).contains(&value) {
                    return Err("目标帧率须在1至120之间。".into());
                }
                tools.set_fps(value as f32);
            }
            if let Some(value) = options["interpolationMethod"].as_str() {
                if !["optical-flow", "rife"].contains(&value) { return Err("请选择光流或 RIFE 模型补帧。".into()); }
                if value == "rife" && !tools.get_rife_available() { return Err("RIFE 模型不可用，请检查本地引擎模型。".into()); }
                tools.set_interpolation_method(if value == "rife" { 1 } else { 0 });
            }
            if let Some(box_value) = options["subtitleBox"].as_object() {
                let value = |key: &str| {
                    box_value
                        .get(key)
                        .and_then(Value::as_f64)
                        .filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
                        .map(|value| value as f32)
                };
                tools.set_box_x(value("x").ok_or("字幕区域横坐标无效。")?);
                tools.set_box_y(value("y").ok_or("字幕区域纵坐标无效。")?);
                tools.set_box_width(value("width").ok_or("字幕区域宽度无效。")?);
                tools.set_box_height(value("height").ok_or("字幕区域高度无效。")?);
            }
            execute(&mut studio, &app, command["toolAction"] == "preview");
            studio.publish(&app, &shell.models);
            if tools.get_busy() {
                Ok(())
            } else {
                Err("任务未启动，请检查目标片段、模型及轨道状态。".into())
            }
        })());
    });
    match result {
        Some(Ok(())) => {
            if matches!(command["toolAction"].as_str(), Some("run" | "preview")) {
                if let Ok(mut held) = TOOL_ACTIVITY.lock() {
                    *held = activity;
                }
            } else if let Some((monitor, sequence)) = activity {
                monitor.finish(sequence, Ok(()));
            }
            bbtv::emit("mcp-result", json!({"requestId":request_id,"ok":true}));
        }
        Some(Err(error)) => {
            if let Some((monitor, sequence)) = activity {
                monitor.finish(sequence, Err(error.clone()));
            }
            bbtv::emit(
                "mcp-result",
                json!({"requestId":request_id,"ok":false,"error":error}),
            );
        }
        None => {
            if let Some((monitor, sequence)) = activity {
                monitor.finish(sequence, Err("原生编辑器尚未就绪。".into()));
            }
            bbtv::emit(
                "mcp-result",
                json!({"requestId":request_id,"ok":false,"error":"原生编辑器尚未就绪。"}),
            );
        }
    }
}

fn receive_result(command: Value) {
    let Some(id) = command["clipId"].as_str().map(str::to_owned) else {
        return;
    };
    let Some(expected) = command["clipFingerprint"].as_str().map(str::to_owned) else {
        return;
    };
    let operation = command["operation"].as_str().unwrap_or("").to_owned();
    if !OPERATIONS.contains(&operation.as_str()) {
        return;
    }
    let outputs: Vec<(PathBuf, String)> = command["outputs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|value| {
            let path = PathBuf::from(value["path"].as_str()?);
            (path.is_absolute() && path.is_file()).then(|| {
                (
                    path,
                    value["label"].as_str().unwrap_or("处理结果").to_owned(),
                )
            })
        })
        .take(2)
        .collect();
    Shell::with(move |shell, app| {
        let mut studio = shell.studio.borrow_mut();
        if outputs.is_empty()
            || !studio
                .clip(&id)
                .is_some_and(|clip| fingerprint(clip) == expected && !studio.locked(&clip.track_id))
        {
            app.global::<BBTVTools>().set_busy(false);
            app.global::<BBTVTools>()
                .set_stage("片段已更改，结果已保留，未覆盖当前工程。".into());
            finish_activity(Err("目标片段已更改。".into()));
            return;
        }
        RESULT_PENDING.store(true, Ordering::Relaxed);
        let epoch = crate::host::project_epoch();
        spawn(
            move || {
                outputs
                    .into_iter()
                    .map(|(path, label)| {
                        concat_host::media::probe(&path.to_string_lossy())
                            .map(|summary| (summary, label))
                    })
                    .collect::<Result<Vec<_>, String>>()
            },
            move |studio, app, _, results| {
                let tools = app.global::<BBTVTools>();
                RESULT_PENDING.store(false, Ordering::Relaxed);
                tools.set_busy(false);
                if epoch != crate::host::project_epoch() {
                    tools.set_stage("工程已切换，结果已保留。".into());
                    finish_activity(Err("目标工程已切换。".into()));
                    return;
                }
                let Some(original) = studio
                    .clip(&id)
                    .cloned()
                    .filter(|clip| fingerprint(clip) == expected && !studio.locked(&clip.track_id))
                else {
                    tools.set_stage("片段已更改，结果已保留，未覆盖当前工程。".into());
                    finish_activity(Err("目标片段已更改。".into()));
                    return;
                };
                let results = match results {
                    Ok(value) if !value.is_empty() => value,
                    Ok(_) => {
                        tools.set_stage("未读取到有效结果。".into());
                        finish_activity(Err("未读取到有效结果。".into()));
                        return;
                    }
                    Err(error) => {
                        tools.set_stage(format!("处理结果读取失败：{error}").into());
                        finish_activity(Err(error));
                        return;
                    }
                };
                if operation == "vocal_separation" {
                    if results.len() != 2
                        || results.iter().any(|(summary, _)| {
                            summary.to_new_media().kind != model::MediaKind::Audio
                        })
                    {
                        tools.set_stage("声音分离未返回完整的人声与伴奏。".into());
                        finish_activity(Err("声音分离结果不完整。".into()));
                        return;
                    }
                    add_stems(studio, &original, results);
                } else {
                    let (summary, _) = results.into_iter().next().unwrap();
                    let mut item = summary.to_new_media();
                    if item.kind != model::MediaKind::Video {
                        tools.set_stage("处理结果不是有效视频。".into());
                        finish_activity(Err("处理结果不是有效视频。".into()));
                        return;
                    }
                    item.origin = Some(model::MediaOrigin::Processed);
                    let required = original.source_start
                        + concat_project::speed::source_consumed(&original, original.duration);
                    if !item
                        .duration
                        .is_some_and(|duration| duration.is_finite() && duration + 0.1 >= required)
                    {
                        tools.set_stage("处理结果时长不足，原片段已保留。".into());
                        finish_activity(Err("处理结果时长不足。".into()));
                        return;
                    }
                    let timeline = studio.timeline();
                    let mut video = timeline.video;
                    let timeline_id = timeline.id.clone();
                    if operation == "upscale" {
                        if let Some(source) = studio.project().media_by_id(&original.media_id) {
                            if let (Some(width), Some(source_width)) =
                                (item.width, source.width.filter(|value| *value > 0))
                            {
                                let factor = f64::from(width) / f64::from(source_width);
                                let even = |value: u32| {
                                    ((f64::from(value) * factor / 2.0).round() as u32)
                                        .saturating_mul(2)
                                        .max(2)
                                };
                                video.width = even(video.width);
                                video.height = even(video.height);
                            }
                        }
                    } else if operation == "interpolate" {
                        let fraction = item
                            .frame_rate_fraction
                            .as_deref()
                            .and_then(|value| value.split_once('/'))
                            .and_then(|(n, d)| {
                                Some((n.parse::<i64>().ok()?, d.parse::<i64>().ok()?))
                            });
                        if let Some((num, den)) = fraction {
                            video.rate_num = num;
                            video.rate_den = den;
                        } else if let Some(rate) = item
                            .frame_rate
                            .filter(|value| value.is_finite() && *value > 0.0)
                        {
                            video.rate_num = (rate * 1000.0).round() as i64;
                            video.rate_den = 1000;
                        }
                    }
                    if !video.is_sane() {
                        tools.set_stage("处理后的工程输出规格超出上限，原片段已保留。".into());
                        finish_activity(Err("输出规格超出上限。".into()));
                        return;
                    }
                    studio.apply(Command::Batch {
                        commands: vec![
                            Command::ReplaceClipMedia {
                                clip_id: id,
                                item,
                                source_start: None,
                                enhanced: operation == "upscale",
                                offset: 0.0,
                            },
                            Command::SetTimelineVideo { timeline_id, video },
                        ],
                    });
                }
                bbtv::edited(&operation);
                studio.request_preview();
                studio.save(false);
                tools.set_progress(100.0);
                tools.set_stage("处理完成，已更新工程。".into());
                finish_activity(Ok(()));
            },
        );
        studio.publish(&app, &shell.models);
    });
}

fn add_stems(
    studio: &mut Studio,
    original: &model::Clip,
    results: Vec<(concat_host::media::MediaSummary, String)>,
) {
    use concat_project::commands::{ClipMove, TrimEdge};
    let gesture = format!(
        "bbtv-vocal-separation-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let apply = |studio: &mut Studio, command| studio.apply_within(&gesture, command);
    let mut ids = Vec::new();
    for (summary, label) in results {
        let mut item = summary.to_new_media();
        item.name = label;
        item.origin = Some(model::MediaOrigin::Processed);
        let path = item.path.clone();
        apply(studio, Command::AddMedia { item });
        let Some(media_id) = studio
            .project()
            .media
            .iter()
            .find(|item| item.path == path)
            .map(|item| item.id.clone())
        else {
            continue;
        };
        let Some(track_id) = apply(studio, Command::AddTrack { bottom: true }) else {
            continue;
        };
        let Some(clip_id) = apply(
            studio,
            Command::AddClip {
                media_id,
                track_id: track_id.clone(),
                start: original.start,
                ripple: false,
            },
        ) else {
            continue;
        };
        if original.source_start > 0.0 {
            apply(
                studio,
                Command::TrimClip {
                    clip_id: clip_id.clone(),
                    edge: TrimEdge::Start,
                    delta: original.source_start,
                    ripple: false,
                },
            );
        }
        let wanted = concat_project::speed::source_consumed(original, original.duration);
        if let Some(clip) = studio.clip(&clip_id) {
            let delta = wanted - clip.duration;
            apply(
                studio,
                Command::TrimClip {
                    clip_id: clip_id.clone(),
                    edge: TrimEdge::End,
                    delta,
                    ripple: false,
                },
            );
        }
        apply(
            studio,
            Command::MoveClips {
                moves: vec![ClipMove {
                    clip_id: clip_id.clone(),
                    start: original.start,
                    track_id,
                }],
            },
        );
        apply(
            studio,
            Command::SetClipSpeed {
                clip_id: clip_id.clone(),
                speed: original.speed,
                ripple: false,
            },
        );
        if let Some(curve) = original.speed_curve.clone() {
            apply(
                studio,
                Command::SetClipSpeedCurve {
                    clip_id: clip_id.clone(),
                    curve: Some(curve),
                    ripple: false,
                },
            );
        }
        apply(
            studio,
            Command::UpdateClip {
                clip_id: clip_id.clone(),
                patch: ClipPatch {
                    volume: Some(original.volume),
                    fade_in: Some(original.fade_in),
                    fade_out: Some(original.fade_out),
                    ..Default::default()
                },
            },
        );
        ids.push(clip_id);
    }
    if ids.len() == 2 {
        apply(
            studio,
            Command::UpdateClip {
                clip_id: original.id.clone(),
                patch: ClipPatch {
                    muted: Some(true),
                    ..Default::default()
                },
            },
        );
    }
    studio.selection = vec![original.id.clone()];
}
