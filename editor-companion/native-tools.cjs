'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Native Electron bridge is a CommonJS entry. */
// Owns cancellable model work while the native event loop continues reading commands.
const fs = require('node:fs/promises'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const OPERATIONS = new Set(['upscale', 'interpolate', 'remove_subtitles', 'vocal_separation']);
function conciseToolError(value) {
  const text = String(value || '处理失败。');
  if (/^fetch failed$/i.test(text.trim())) return '本地剪辑服务连接中断，请重新打开剪辑器后重试。';
  if (/stage\.(?:tmp|json)|stage\.\d+\.tmp/.test(text) && /WinError 5|PermissionError|拒绝访问/.test(text)) return 'Topaz 进度写入受阻，请更新剪辑器后重试。';
  if (/Topaz 处理失败/.test(text) && /Traceback/.test(text)) return 'Topaz 处理失败，请查看错误详情。';
  const first = text.split(/\r?\n/).find(line => line.trim()) || '处理失败。';
  return first.length > 180 ? first.slice(0, 177) + '…' : first;
}

function createNativeToolBridge({ requestJson, upload, download, prepare = async () => {}, command, patch, log, enginePollMs = 1000, engineTimeoutMs = 240000 }) {
  async function waitForEngine(record, signal, onStatus) {
    const began = Date.now(); let previous = '';
    for (;;) {
      signal.throwIfAborted();
      const value = await requestJson(record.serviceOrigin || record.origin, '/api/system/inference', { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
      const runtime = value.runtime;
      if (!runtime) return false;
      if (runtime.state === 'ready') return true;
      if (['error', 'stopped', 'paused'].includes(runtime.state)) throw Error(runtime.message || '请先在模型设置中继续启动本地引擎。');
      if (Date.now() - began > engineTimeoutMs) throw Error('本地引擎准备超时，请查看本地引擎日志后重试。');
      const stage = (runtime.message || '本地引擎正在准备') + (runtime.totalSteps ? ` · ${runtime.completedSteps || 0}/${runtime.totalSteps} 项` : '') + (Number.isFinite(runtime.progress) ? ` · ${runtime.progress}%` : '');
      if (stage !== previous) { previous = stage; await onStatus(stage); }
      await new Promise((resolve, reject) => {
        const done = () => { signal.removeEventListener('abort', cancel); resolve(); };
        const timer = setTimeout(done, enginePollMs);
        const cancel = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(signal.reason); };
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
      });
    }
  }
  async function catalog(record) {
    if (record.toolCatalogTask) return record.toolCatalogTask;
    const controller = new AbortController(); record.toolCatalogController = controller;
    const toolSequence = record.toolRunSequence || 0;
    const canReport = () => !record.toolJob && (record.toolRunSequence || 0) === toolSequence;
    const signal = record.lifetime ? AbortSignal.any([controller.signal, record.lifetime.signal]) : controller.signal;
    record.toolCatalogTask = (async () => {
      try {
        await prepare(record);
        const refresh = async () => {
          const data = await requestJson(record.serviceOrigin || record.origin, '/api/video/model-tools/upscale', { signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
          await command(record, 'tools-state', { models: data.models || [], faceRestorationAvailable: data.faceRestoration?.available === true, rifeAvailable: data.interpolation?.rifeAvailable === true });
        };
        await refresh();
        const ready = await waitForEngine(record, signal, stage => canReport() ? command(record, 'tools-state', { stage }) : undefined);
        if (ready) { await refresh(); if (canReport()) await command(record, 'tools-state', { stage: '本地引擎已就绪', errorDetails: '' }); }
      } catch (error) { if (!signal.aborted && canReport()) await command(record, 'tools-state', { stage: conciseToolError(error.message), errorDetails: error.message }); }
      finally { record.toolCatalogTask = null; record.toolCatalogController = null; }
    })();
    return record.toolCatalogTask;
  }
  async function validateSource(record, body) {
    if (!OPERATIONS.has(body.operation) || typeof body.path !== 'string' || !path.isAbsolute(body.path) || typeof body.clipId !== 'string' || !body.clipId || typeof body.clipFingerprint !== 'string') throw Error('请选择要处理的片段。');
    const info = await fs.lstat(body.path);
    if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 200 * 1024 ** 2) throw Error('素材不存在或超过200MB。');
    // The session file is private. Still require the source to be an imported
    // project asset, rather than accepting an arbitrary local file path.
    const document = JSON.parse(await fs.readFile(path.join(record.projectDirectory, 'concat.json'), 'utf8'));
    const project = document.project || document;
    const target = path.resolve(body.path).toLowerCase();
    const media = project.media?.find(item => item && item.id === body.mediaId && typeof item.path === 'string'
      && path.resolve(record.projectDirectory, item.path).toLowerCase() === target);
    const active = project.timelines?.find(item => item.id === project.activeTimelineId) || project.timelines?.[0];
    const clip = (active?.clips || project.clips)?.find(item => item.id === body.clipId && item.mediaId === body.mediaId);
    if (!media || !clip) throw Error('源素材不属于当前片段，请先保存工程再重试。');
  }
  async function run(record, body, preview) {
    if (record.toolJob) { await command(record, 'tools-state', { stage: '已有任务正在处理，请等待或取消。' }); return; }
    const controller = new AbortController(), job = { controller, id: randomUUID() };
    record.toolJob = job;
    record.toolRunSequence = (record.toolRunSequence || 0) + 1;
    let polling = false, ending = false, pollTask, lastProgressState = '';
    const state = values => command(record, 'tools-state', { clipId: body.clipId, ...values });
    let timer;
    const stopPolling = async () => {
      ending = true; clearInterval(timer);
      await pollTask;
    };
    try {
      await validateSource(record, body);
      await state({ busy: true, progress: null, error: '', errorDetails: '', stage: '准备本地剪辑服务' });
      await prepare(record);
      const origin = record.serviceOrigin || record.origin;
      if (body.operation === 'upscale' && body.options?.model !== 'topaz-proteus' || body.operation === 'interpolate' && body.options?.interpolationMethod === 'rife') {
        await waitForEngine(record, controller.signal, stage => state({ busy: true, progress: null, stage }));
      }
      controller.signal.throwIfAborted();
      await state({ busy: true, progress: null, error: '', stage: preview ? '准备单帧预览' : '准备处理' });
      const media = await upload(record, body.path);
      const options = { ...body.options, url: media.url, operation: body.operation, jobId: job.id };
      const poll = async () => {
        if (ending || polling || controller.signal.aborted || record.toolJob !== job) return;
        polling = true;
        try {
          const progress = await requestJson(origin, `/api/video/process?jobId=${job.id}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
          if (ending || controller.signal.aborted || record.toolJob !== job) return;
          if (progress.state === 'error' || progress.state === 'canceled') {
            if (progress.state === 'error') job.failure = progress.stage || '处理失败';
            controller.abort(Error(progress.stage || (progress.state === 'canceled' ? '已取消' : '处理失败')));
            return;
          }
          if (progress.state !== 'unknown') {
            const current = JSON.stringify([progress.state, progress.stage, progress.progress]);
            if (current === lastProgressState) return;
            lastProgressState = current;
            await state({ busy: true, progress: progress.progress, stage: progress.stage });
            if (!preview) await patch(record, { status: 'running', stage: progress.stage, progress: progress.progress });
          }
        } catch {} finally { polling = false; }
      };
      timer = setInterval(() => { if (!polling) pollTask = poll(); }, 750);
      const endpoint = preview ? '/api/video/model-tools/preview' : body.operation === 'upscale' ? '/api/video/model-tools/upscale' : '/api/video/process';
      const result = await requestJson(origin, endpoint, { method: 'POST', body: JSON.stringify({ ...options, time: body.time || 0 }), signal: controller.signal });
      controller.signal.throwIfAborted();
      await stopPolling();
      if (preview) {
        const directory = path.join(record.directory, 'previews', job.id); await fs.mkdir(directory, { recursive: true });
        for (const key of ['before', 'after']) {
          if (typeof result[key] !== 'string' || result[key].length > 48 * 1024 ** 2) throw Error('预览图像无效。');
          const bytes = Buffer.from(result[key], 'base64');
          if (bytes.length < 3 || bytes.readUInt16BE(0) !== 0xffd8) throw Error('预览图像格式无效。');
          await fs.writeFile(path.join(directory, `${key}.jpg`), bytes);
        }
        await state({ busy: false, progress: 100, error: '', errorDetails: '', stage: body.options?.readFrameOnly ? '当前帧已读取，请框选字幕区域' : `单帧预览完成${result.outputWidth && result.outputHeight ? ` · ${result.outputWidth} × ${result.outputHeight}` : ''}`, beforePath: path.join(directory, 'before.jpg'), afterPath: path.join(directory, 'after.jpg'), model: result.model, outputWidth: result.outputWidth, outputHeight: result.outputHeight });
      } else {
        if (!Array.isArray(result.outputs) || !result.outputs.length) throw Error('处理未返回素材。');
        const outputs = [];
        for (const output of result.outputs) outputs.push({ path: await download(origin, output.media, path.join(record.directory, 'returned'), controller.signal), kind: output.kind, label: output.label });
        await command(record, 'tools-result', { operation: body.operation, clipId: body.clipId, clipFingerprint: body.clipFingerprint, outputs });
        await state({ busy: false, progress: 100, error: '', errorDetails: '', stage: '处理完成' });
        await patch(record, { status: 'editing', stage: '正在剪辑中', progress: null });
      }
    } catch (error) {
      await stopPolling();
      log?.('native-tool', error.message);
      const detail = job.failure || (controller.signal.aborted ? '已取消' : error.message);
      const message = conciseToolError(detail);
      await state({ busy: false, progress: null, stage: message, error: message, errorDetails: detail });
      await patch(record, { status: 'editing', stage: '正在剪辑中', progress: null });
    } finally { ending = true; clearInterval(timer); if (record.toolJob === job) record.toolJob = null; }
  }
  return {
    catalog,
    handle(record, type, body) {
      if (type === 'tool-catalog') { void catalog(record).catch(error => log?.('native-tool', error.message)); return true; }
      if (type === 'tool-cancel') { record.toolJob?.controller.abort(); return true; }
      if (type === 'tool-run' || type === 'tool-preview') { void run(record, body, type === 'tool-preview').catch(error => log?.('native-tool', error.message)); return true; }
      return false;
    },
    close(record) { record.toolJob?.controller.abort(); record.toolCatalogController?.abort(); },
  };
}
module.exports = { createNativeToolBridge };
