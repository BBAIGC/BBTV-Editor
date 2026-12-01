// SPDX-License-Identifier: AGPL-3.0-or-later
//! Tools for the currently open BBTV editing session, using its private bridge.
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use concat_api::ApiError;
use serde_json::{Value, json};

static SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub fn schema(captions: bool) -> Value {
    json!({"type":"object","additionalProperties":false,"properties":{
        "action":{"type":"string","enum":if captions {vec!["generate","cancel","status"]} else {vec!["catalog","run","preview","cancel","status","select","seek","volume","text","save","close"]}},
        "choice":{"type":"string","enum":["prompt","save","cancel","discard"]},
        "operation":{"type":"string","enum":["upscale","interpolate","remove_subtitles","vocal_separation"]},
        "clipId":{"type":"string","description":"ID of the existing clip. Read bbtv_tool status first."},
        "language":{"type":"string","enum":["auto","zh","en"]},
        "model":{"type":"string"},
        "time":{"type":"number","minimum":0},
        "volume":{"type":"number","minimum":0,"maximum":1},
        "text":{"type":"string","maxLength":2000},
        "options":{"type":"object","properties":{
            "model":{"type":"string"},"scale":{"type":"integer","enum":[2,4]},
            "quality":{"type":"string","enum":["fast","detail"]},
            "targetFrameRate":{"type":"integer","minimum":1,"maximum":120},
            "interpolationMethod":{"type":"string","enum":["optical-flow","rife"]},
            "temporalStability":{"type":"boolean"},"faceRestoration":{"type":"boolean"},
            "subtitleBox":{"type":"object","properties":{"x":{"type":"number"},"y":{"type":"number"},"width":{"type":"number"},"height":{"type":"number"}},"required":["x","y","width","height"]}
        }}
    },"required":["action"]})
}

pub fn call(captions: bool, mut args: Value, cancelled: &AtomicBool) -> Result<Value, ApiError> {
    let manifest = std::env::var_os("BBTV_NATIVE_SESSION_FILE").map(PathBuf::from)
        .ok_or_else(|| ApiError::invalid("Open BBTV editor and copy its AI connection configuration first."))?;
    if !manifest.is_absolute() { return Err(ApiError::invalid("Invalid BBTV session path.")); }
    let bytes = std::fs::read(&manifest).map_err(|e| ApiError::invalid(e.to_string()))?;
    if bytes.len() > 16384 { return Err(ApiError::invalid("Invalid BBTV session manifest.")); }
    let session: Value = serde_json::from_slice(&bytes).map_err(|e| ApiError::invalid(e.to_string()))?;
    let event = session["eventFile"].as_str().map(PathBuf::from).ok_or_else(|| ApiError::invalid("Missing event channel."))?;
    let directory = manifest.parent().ok_or_else(|| ApiError::invalid("Invalid session directory."))?;
    if !event.is_absolute() || event.parent() != Some(directory) { return Err(ApiError::invalid("Invalid event channel.")); }
    let action = args["action"].as_str().unwrap_or_default().to_owned();
    if captions && !["generate","cancel","status"].contains(&action.as_str()) || !captions && !["catalog","run","preview","cancel","status","select","seek","volume","text","save","close"].contains(&action.as_str()) { return Err(ApiError::invalid("Unsupported BBTV action.")); }
    if captions && action == "status" {
        let state = std::fs::read(directory.join("mcp-state.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or_else(||json!({}));
        return Ok(json!({"projectDirectory":session["projectDirectory"],"state":state}));
    }
    if ["run","preview","generate"].contains(&action.as_str()) && args["clipId"].as_str().is_none_or(str::is_empty) { return Err(ApiError::invalid("clipId is required for processing an existing clip.")); }
    let request_id = format!("{}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis(), SEQUENCE.fetch_add(1,Ordering::Relaxed));
    let fields = args.as_object_mut().ok_or_else(|| ApiError::invalid("Arguments must be an object."))?;
    fields.remove("action"); fields.insert("requestId".into(),json!(request_id));
    fields.insert(if captions {"captionAction"} else {"toolAction"}.into(),json!(action));
    let message = json!({"type":"mcp-request","projectDirectory":session["projectDirectory"],"body":args});
    let line = format!("{message}\n");
    if line.len()>32768 { return Err(ApiError::invalid("Tool parameters are too large.")); }
    let mut file = std::fs::OpenOptions::new().append(true).open(event).map_err(|e|ApiError::invalid(e.to_string()))?;
    file.write_all(line.as_bytes()).map_err(|e|ApiError::invalid(e.to_string()))?; file.flush().map_err(|e|ApiError::invalid(e.to_string()))?;
    let receipt = directory.join(format!("mcp-{request_id}.json")); let started=Instant::now();
    while started.elapsed()<Duration::from_secs(30) {
        if cancelled.load(Ordering::Relaxed) { return Err(ApiError::invalid("MCP request canceled; use the cancel action to stop an accepted background job.")); }
        if let Ok(bytes)=std::fs::read(&receipt) {
            let value: Value=serde_json::from_slice(&bytes).map_err(|e|ApiError::invalid(e.to_string()))?; let _=std::fs::remove_file(&receipt);
            if value["ok"]==false || value["accepted"]==false || value["error"].is_string() { return Err(ApiError::invalid(value["error"].as_str().unwrap_or("BBTV refused the operation."))); }
            let state=std::fs::read(directory.join("mcp-state.json")).ok().and_then(|b|serde_json::from_slice::<Value>(&b).ok()).unwrap_or_else(||json!({}));
            return Ok(json!({"accepted":true,"requestId":request_id,"result":value,"state":state,"instruction":"Processing runs asynchronously. Poll status for the real result; save/sync only after checking it."}));
        }
        std::thread::sleep(Duration::from_millis(75));
    }
    Err(ApiError::invalid("The open editor did not acknowledge this request."))
}
