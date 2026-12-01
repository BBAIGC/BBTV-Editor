'use strict';
const { randomUUID } = require('node:crypto');

/** The editor keeps Whisper GGML models; BBTV's SenseVoice ONNX is used through its service. */
function createNativeCaptionBridge({ requestJson, upload, prepare = async () => {}, command, patch, log } = {}) {
  async function status(record) {
    let result;
    try { await prepare(record); result = await requestJson(record.serviceOrigin || record.origin, '/api/video/captions', { signal: AbortSignal.timeout(30000) }); }
    catch (error) { result = { available: false, error: error.message }; }
    await command(record, 'captions-status', { available: result.available === true, model: 'SenseVoice Small（中英文）', message: result.available ? '' : result.error || '未发现可用的 SenseVoice Small，仍可下载原生 Whisper 多语言模型。' });
  }
  async function run(record, body, task) {
    let timer, polling = false;
    try {
      await prepare(record);
      const origin = record.serviceOrigin || record.origin;
      const media = await upload(record, body.path);
      if (task.controller.signal.aborted) return;
      const jobId = randomUUID();
      await command(record, 'captions-progress', { runId: body.runId, stage: '读取音频', progress: 0 });
      const poll = async () => {
        if (polling || task.controller.signal.aborted || record.captionTask !== task) return; polling = true;
        try {
          const state = await requestJson(origin, `/api/video/captions?jobId=${jobId}`, { signal: task.controller.signal });
          if (record.captionTask === task && !task.controller.signal.aborted) {
            await command(record, 'captions-progress', { runId: body.runId, stage: state.stage || '识别字幕', progress: state.progress ?? null });
            await patch(record, { status: 'running', stage: state.stage || '识别字幕', progress: state.progress ?? null, lastOperation: 'subtitles' });
          }
        } catch { /* A transient polling failure does not cancel the recognition request. */ }
        finally { polling = false; }
      };
      timer = setInterval(() => { void poll(); }, 750);
      const result = await requestJson(origin, '/api/video/captions', { method: 'POST', body: JSON.stringify({ url: media.url, jobId, sourceStart: body.sourceStart, window: body.window, audioStream: body.audioStream ?? undefined, language: body.language || 'auto' }), signal: task.controller.signal });
      if (task.controller.signal.aborted || record.captionTask !== task) return;
      const segments = result.subtitles?.segments;
      if (!Array.isArray(segments) || segments.length > 500 || segments.some(item => !Number.isFinite(item.start) || !Number.isFinite(item.end) || item.start < 0 || item.end <= item.start || item.end > body.window + .1 || typeof item.text !== 'string' || item.text.length > 2000)) throw Error('语音识别返回了无效字幕，原工程保持不变。');
      await command(record, 'captions-finished', { runId: body.runId, segments: segments.map(({ start, end, text }) => ({ start, end, text })) });
      await patch(record, { status: 'editing', stage: '字幕已放入时间轴', progress: null, lastOperation: 'subtitles' });
    } catch (error) {
      if (record.captionTask === task && !task.controller.signal.aborted) {
        await command(record, 'captions-finished', { runId: body.runId, error: error.message || '字幕识别失败。' });
        await patch(record, { status: 'editing', stage: '字幕识别失败', progress: null });
      }
      log?.('native-captions', error.message);
    } finally { if (timer) clearInterval(timer); if (record.captionTask === task) record.captionTask = null; }
  }
  async function handle(record, type, body) {
    if (type === 'captions-status') { void status(record).catch(error => log?.('native-captions', error.message)); return true; }
    if (type === 'captions-cancel') {
      if (record.captionTask?.runId === body.runId) { record.captionTask.controller.abort(); record.captionTask = null; await patch(record, { status: 'editing', stage: '已取消字幕识别', progress: null }); }
      return true;
    }
    if (type !== 'captions-begin') return false;
    if (record.captionTask) return true;
    if (typeof body.runId !== 'string' || !/^[a-f0-9-]{36}$/i.test(body.runId) || !Number.isFinite(body.window) || body.window <= 0 || body.window > 600 || !Number.isFinite(body.sourceStart) || body.sourceStart < 0) {
      await command(record, 'captions-finished', { runId: body.runId, error: '字幕识别片段参数无效。' }); return true;
    }
    const task = { controller: new AbortController(), runId: body.runId }; record.captionTask = task;
    void run(record, body, task).catch(error => log?.('native-captions', error.message));
    return true;
  }
  return { status, handle, cancel(record) { record.captionTask?.controller.abort(); record.captionTask = null; } };
}
module.exports = { createNativeCaptionBridge };
