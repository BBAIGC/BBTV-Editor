'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Native editor uses the upstream MCP protocol and a credential-free local file bridge. */
const fs = require('node:fs'), fsp = require('node:fs/promises'), path = require('node:path');
const { spawn } = require('node:child_process'), { createHash, randomUUID } = require('node:crypto');
const { Readable, Transform } = require('node:stream'), { pipeline } = require('node:stream/promises');
const { StringDecoder } = require('node:string_decoder');
const { createNativeCaptionBridge } = require('./native-captions.cjs');
const { createNativeToolBridge } = require('./native-tools.cjs');
const MAX_MEDIA_BYTES = 200 * 1024 * 1024;

function sessionIdentity(request) {
  let url; try { url = new URL(request?.url); } catch { throw Error('剪辑会话地址无效。'); }
  const match = /^\/editor\/([a-f0-9-]{36})$/i.exec(url.pathname);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.hash || url.search || !match || !/^[a-f0-9]{64}$/i.test(request.token || '')) throw Error('剪辑仅允许连接本机画布会话。');
  return { url: url.href, origin: url.origin, sessionId: match[1], token: request.token };
}
function within(root, value) {
  const relative = path.relative(path.resolve(root), path.resolve(value));
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
async function safeDirectory(root, value, create = false) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || !within(root, value)) throw Error('原生剪辑工程必须保存在剪辑专用目录内。');
  await fsp.mkdir(root, { recursive: true });
  const parts = path.relative(root, value).split(path.sep).filter(Boolean); let current = root;
  for (const part of ['', ...parts]) {
    current = path.join(current, part);
    if (create) await fsp.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const info = await fsp.lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('剪辑工程目录不能是链接。');
  }
  const realRoot = await fsp.realpath(root), real = await fsp.realpath(value);
  if (!within(realRoot, real)) throw Error('剪辑工程目录超出允许范围。');
  return real;
}
async function atomicJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fsp.writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try { await fsp.rename(temporary, file); } finally { await fsp.unlink(temporary).catch(() => {}); }
}

function createMcpClient({ executable, env = process.env, spawnProcess = spawn, timeoutMs = 90000, log }) {
  const child = spawnProcess(executable, ['--mcp', 'headless'], { env, windowsHide: true, cwd: path.dirname(executable), stdio: ['pipe', 'pipe', 'pipe'] });
  const requests = new Map(), decoder = new StringDecoder('utf8'); let sequence = 0, remainder = '', stopped = false;
  const rejectAll = error => { for (const request of requests.values()) { clearTimeout(request.timer); request.reject(error); } requests.clear(); };
  child.once('error', error => rejectAll(error));
  child.stdin.on('error', error => rejectAll(error));
  child.once('exit', code => { stopped = true; rejectAll(Error(`剪辑工程服务已退出（${code}）。`)); });
  child.stdout.on('data', chunk => {
    remainder += decoder.write(chunk);
    if (remainder.length > 8 * 1024 * 1024) { rejectAll(Error('剪辑工程服务响应过大。')); child.kill(); return; }
    for (;;) {
      const newline = remainder.indexOf('\n'); if (newline < 0) break;
      const line = remainder.slice(0, newline); remainder = remainder.slice(newline + 1); if (!line.trim()) continue;
      let message; try { message = JSON.parse(line); } catch { rejectAll(Error('剪辑工程服务返回了无效响应。')); continue; }
      const pending = requests.get(message.id); if (!pending) continue; requests.delete(message.id); clearTimeout(pending.timer);
      if (message.error) pending.reject(Error(message.error.message || '剪辑工程操作失败。')); else pending.resolve(message.result);
    }
  });
  child.stderr.on('data', chunk => log?.('native-mcp', chunk.toString('utf8').slice(0, 1000)));
  const request = (method, params) => new Promise((resolve, reject) => {
    if (stopped) { reject(Error('剪辑工程服务未运行。')); return; }
    const id = ++sequence, timer = setTimeout(() => { requests.delete(id); reject(Error('剪辑工程准备超时。')); }, timeoutMs);
    requests.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', error => { if (error) { clearTimeout(timer); requests.delete(id); reject(error); } });
  });
  return {
    async initialize() { await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'BBTV剪辑台', version: '1.0' } }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); },
    async tool(name, args) {
      const result = await request('tools/call', { name, arguments: args });
      if (result?.isError) throw Error((result.content || []).map(item => item.text || '').join('\n') || '剪辑工程操作失败。');
      if (result?.structuredContent) return result.structuredContent;
      const text = (result?.content || []).find(item => item.type === 'text')?.text;
      if (!text) return result; try { return JSON.parse(text); } catch { return result; }
    },
    close() { child.stdin.end(); if (!stopped) { const timer = setTimeout(() => { if (!stopped) child.kill(); }, 3000); timer.unref?.(); } },
  };
}

function createNativeEditorBridge({ executable, directory, fetcher = fetch, spawnProcess = spawn, env = process.env, getLocalOrigin, onState, onProcess, onFocusCanvas, onSelectCanvas, onNotice, onCheckUpdates, onCloseCanceled, log, pollMs = 150, heartbeatMs = 4000 } = {}) {
  if (!directory || !path.isAbsolute(directory)) throw Error('原生剪辑数据目录必须为绝对路径。');
  const projectRoot = path.join(directory, 'projects'), sessionRoot = path.join(directory, 'sessions'), active = new Map(), opening = new Map();
  const available = () => { try { const info = fs.lstatSync(executable); return info.isFile() && !info.isSymbolicLink(); } catch { return false; } };
  const notify = (record, type, extra = {}) => onState?.({ type, sessionId: record.identity?.sessionId, url: record.identity?.url || record.origin, projectDirectory: record.projectDirectory, ...extra });
  const requestJson = async (origin, endpoint, options = {}, token) => {
    const response = await fetcher(origin + endpoint, { ...options, headers: { Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
    const body = await response.json(); if (!response.ok || body.code && body.code !== 0) { const error = Error(body.error || body.message || '剪辑与画布连接失败。'); error.status = response.status; throw error; } return body;
  };
  const readSession = (identity, signal) => requestJson(identity.origin, `/api/editor-sessions/${identity.sessionId}`, { cache: 'no-store', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000) }, identity.token);
  const canvasConnected = async record => { if (record.identity) return true; try { return (await requestJson(record.origin, '/api/editor-host/status', { cache: 'no-store', signal: AbortSignal.timeout(5000) })).connected === true; } catch { return false; } };
  const patch = (record, values) => {
    if (!record.identity || record.sessionClosed) return Promise.resolve();
    const timeout = AbortSignal.timeout(values.status === 'closed' ? 1000 : 10000);
    const signal = record.lifetime && values.status !== 'closed' ? AbortSignal.any([record.lifetime.signal, timeout]) : timeout;
    return requestJson(record.identity.origin, `/api/editor-sessions/${record.identity.sessionId}`, { method: 'PATCH', body: JSON.stringify(values), signal }, record.identity.token);
  };
  async function download(origin, media, targetDirectory, signal) {
    if (!media?.url) throw Error('剪辑缺少源视频。');
    const url = new URL(media.url, origin); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('剪辑素材地址无效。');
    const suffix = path.extname(url.pathname).toLowerCase(), extension = /^\.(mp4|mov|webm|mp3|wav|m4a|aac|ogg|flac)$/i.test(suffix) ? suffix : '.mp4';
    const file = path.join(targetDirectory, createHash('sha256').update(url.href).digest('hex').slice(0, 28) + extension);
    const cached = await fsp.lstat(file).catch(() => null); if (cached?.isFile() && !cached.isSymbolicLink() && cached.size > 0 && cached.size <= MAX_MEDIA_BYTES) return file;
    await fsp.mkdir(targetDirectory, { recursive: true });
    const response = await fetcher(url.href, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000) }); if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_MEDIA_BYTES) throw Error('无法读取剪辑素材，文件可能超过200MB。');
    const temporary = file + '.' + randomUUID() + '.tmp'; let bytes = 0;
    try {
      await pipeline(Readable.fromWeb(response.body), new Transform({ transform(chunk, _encoding, callback) { bytes += chunk.length; callback(bytes > MAX_MEDIA_BYTES ? Error('剪辑素材超过200MB。') : null, chunk); } }), fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      if (!bytes) throw Error('剪辑素材为空。'); await fsp.rename(temporary, file); return file;
    } finally { await fsp.unlink(temporary).catch(() => {}); }
  }
  async function upload(record, file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('剪辑结果文件无效。');
    const info = await fsp.lstat(file); if (!info.isFile() || info.isSymbolicLink() || !info.size || info.size > MAX_MEDIA_BYTES) throw Error('剪辑结果不存在或超过200MB。');
    const suffix = path.extname(file).toLowerCase(), mime = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.weba': 'audio/webm', '.flac': 'audio/flac' }[suffix];
    if (!mime) throw Error('当前媒体格式不支持此处理，请使用 MP4、MOV、WebM 或常用音频格式。');
    const form = new FormData(); form.append('file', new Blob([await fsp.readFile(file)], { type: mime }), path.basename(file));
    const response = await fetcher(record.origin + '/api/local-media', { method: 'POST', headers: { Origin: record.origin }, body: form, signal: record.lifetime ? AbortSignal.any([record.lifetime.signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000) });
    const body = await response.json(), media = body.data?.media || body.media; if (!response.ok || !media?.url) throw Error(body.error || body.message || '剪辑结果同步失败。');
    if (mime.startsWith('video/')) {
      const probeEnv = { ...env, CONCAT_MCP_ROOTS: [projectRoot, sessionRoot].join(path.delimiter) }; delete probeEnv.BBTV_EDITOR_SESSION_TOKEN; delete probeEnv.BBTV_NATIVE_SESSION_FILE; delete probeEnv.ELECTRON_RUN_AS_NODE;
      const mcp = createMcpClient({ executable, spawnProcess, env: probeEnv, log }); let metadata;
      try { await mcp.initialize(); metadata = await mcp.tool('media_probe', { path: file }); } finally { mcp.close(); }
      if (!(metadata.duration > 0)) throw Error('剪辑结果时长无效，无法同步。');
      return { ...media, durationSec: metadata.duration, width: metadata.video?.width || metadata.width || media.width, height: metadata.video?.height || metadata.height || media.height };
    }
    return media;
  }
  async function sendNextCommand(record) {
    if (record.inflightCommand || !record.pendingCommands?.length) return;
    record.inflightCommand = record.pendingCommands.shift();
    await atomicJson(record.commandFile, record.inflightCommand);
  }
  async function command(record, action, extra = {}) {
    const write = (record.commandWrite || Promise.resolve()).catch(() => {}).then(async () => {
      if (action.startsWith('tools-') || action.startsWith('captions-')) {
        record.mcpState ||= {};
        record.mcpState[action] = { ...record.mcpState[action], ...extra, updatedAt: new Date().toISOString() };
        await atomicJson(path.join(record.directory, 'mcp-state.json'), record.mcpState);
      }
      record.pendingCommands ||= [];
      const next = { sequence: ++record.commandSequence, action, connected: record.connected !== false, ...extra };
      const last = record.pendingCommands.at(-1);
      // Progress is a current state, not a history to replay. Preserve result
      // and close commands as ordering barriers before merging later states.
      if (action === 'tools-state' && last?.action === action && last.clipId === extra.clipId) record.pendingCommands[record.pendingCommands.length - 1] = { ...last, ...next };
      else record.pendingCommands.push(next);
      await sendNextCommand(record);
    });
    record.commandWrite = write; await write;
  }
  const prepareToolService = async record => {
    if (!record.serviceOrigin) record.serviceOrigin = getLocalOrigin ? await getLocalOrigin() : record.origin;
    const service = new URL(record.serviceOrigin);
    if (service.protocol !== 'http:' || service.hostname !== '127.0.0.1' || !service.port || service.origin !== record.serviceOrigin) throw Error('本地剪辑服务地址无效。');
  };
  const uploadToolMedia = async (record, file) => { await prepareToolService(record); return upload({ ...record, origin: record.serviceOrigin }, file); };
  const patchToolActivity = (record, values) => {
    if (record.connected === false) return;
    // The canvas observes progress, but its lifetime cannot gate local work.
    void patch(record, values).catch(error => log?.('native-tool-status', error.message));
  };
  const captions = createNativeCaptionBridge({ requestJson, upload: uploadToolMedia, prepare: prepareToolService, command, patch: patchToolActivity, log });
  const tools = createNativeToolBridge({ requestJson, upload: uploadToolMedia, download, prepare: prepareToolService, command, patch: patchToolActivity, log });
  async function bootstrap(record, session) {
    const preferred = session?.nativeProjectDirectory || session?.project?.nativeProjectDirectory;
    const source = session?.project?.sourceVideo || session?.sourceData?.subtitles?.sourceVideo || session?.sourceData?.video;
    const name = session ? 'BBTV-' + createHash('sha256').update(`${session.canvasId}:${session.nodeId}:${source?.url}`).digest('hex').slice(0, 20) + '-' + randomUUID().slice(0, 8) : 'BBTV-' + randomUUID();
    const projectDirectory = preferred ? await safeDirectory(projectRoot, preferred) : path.join(projectRoot, name);
    record.projectDirectory = projectDirectory;
    const existing = [...active.values()].find(item => !item.finished && item.projectDirectory === projectDirectory); if (existing) return existing;
    if (await fsp.lstat(path.join(projectDirectory, 'concat.json')).then(info => info.isFile() && !info.isSymbolicLink(), () => false)) { await safeDirectory(projectRoot, projectDirectory); return null; }
    if (preferred) throw Error('已保存的原生剪辑工程不存在，请重新导入。');
    await safeDirectory(projectRoot, projectRoot, true);
    const mcpEnv = { ...env, CONCAT_MCP_ROOTS: [projectRoot, sessionRoot].join(path.delimiter) };
    delete mcpEnv.BBTV_EDITOR_SESSION_TOKEN; delete mcpEnv.BBTV_NATIVE_SESSION_FILE; delete mcpEnv.ELECTRON_RUN_AS_NODE;
    const mcp = createMcpClient({ executable, spawnProcess, env: mcpEnv, log });
    let created = false;
    try {
      await mcp.initialize();
      await mcp.tool('project_create', { location: projectRoot, name, ...(source?.width && source?.height ? { video: { width: source.width, height: source.height, rateNum: 30, rateDen: 1 } } : {}) }); created = true;
      if (source) {
        const file = await download(record.origin, source, path.join(record.directory, 'media')), imported = await mcp.tool('media_import', { path: projectDirectory, file });
        const mediaId = imported.createdId; if (!mediaId) throw Error('剪辑素材未能导入工程。');
        const addTrack = async (kind, muted = false) => {
          const added = await mcp.tool('track_add', { path: projectDirectory, bottom: ['original', 'music'].includes(kind) }), trackId = added.createdId;
          if (!trackId) throw Error('无法创建原生剪辑轨道。');
          if (muted) await mcp.tool('edit_apply', { path: projectDirectory, command: { op: 'setTrackFlag', trackId, flag: 'muted', value: true } });
          if (muted && ['video', 'subtitle'].includes(kind) || ['original', 'music'].includes(kind)) await mcp.tool('edit_apply', { path: projectDirectory, command: { op: 'setTrackFlag', trackId, flag: 'visible', value: false } });
          return trackId;
        };
        const placeClips = async (clips, offset = 0, targetTrackId) => {
          let at = offset, lane = targetTrackId;
          for (const clip of clips) {
          const result = await mcp.tool('clips_add_sequence', { path: projectDirectory, mediaIds: [mediaId], start: at, ...(lane ? { trackId: lane } : {}) }); const clipId = result.createdId;
          const nativeClip = result.timeline?.clips?.find(item => item.id === clipId), sourceDuration = source.durationSec || nativeClip?.duration;
          record.sourceDuration ||= sourceDuration;
          lane ||= nativeClip?.track || nativeClip?.trackId;
          if (clipId && sourceDuration && clip.end > clip.start) {
            if (clip.start > 0) await mcp.tool('clip_trim', { path: projectDirectory, clipId, edge: 'start', delta: clip.start, ripple: false });
            if (clip.end < sourceDuration - .001) await mcp.tool('clip_trim', { path: projectDirectory, clipId, edge: 'end', delta: clip.end - sourceDuration, ripple: false });
            if (clip.speed && clip.speed !== 1) await mcp.tool('clip_speed', { path: projectDirectory, clipId, speed: clip.speed });
            if (clip.muted || clip.volume !== undefined && clip.volume !== 1) await mcp.tool('clip_update', { path: projectDirectory, clipId, patch: { volume: clip.muted ? 0 : clip.volume } });
            const trackId = nativeClip?.track || nativeClip?.trackId;
            if (clip.start > 0 && trackId) await mcp.tool('clips_move', { path: projectDirectory, moves: [{ clipId, start: at, trackId }] });
            at += (clip.end - clip.start) / (clip.speed || 1);
          }
          }
        };
        record.sourceDuration = source.durationSec || imported.media?.find(item => item.id === mediaId)?.duration;
        const clips = session.project?.document?.clips || [{ start: 0, end: record.sourceDuration || 0, speed: 1, volume: 1 }];
        await placeClips(clips);
        const tracks = session.project?.document?.tracks || [], nativeTracks = new Map();
        for (const track of tracks) {
          const trackId = await addTrack(track.kind, track.muted); nativeTracks.set(track.id, trackId);
          if (track.kind === 'video') await placeClips(track.clips || [], track.offset || 0, trackId);
        }
        const subtitles = session.project?.subtitles || session.sourceData?.subtitles;
        const captions = subtitles?.segments;
        if (captions?.length) {
          let timelineAt = 0;
          const mapped = session.project?.subtitleTimebase === 'timeline' ? captions : clips.flatMap(clip => {
            const offset = timelineAt, speed = clip.speed || 1; timelineAt += (clip.end - clip.start) / speed;
            return captions.flatMap(item => { const start = Math.max(clip.start, item.start), end = Math.min(clip.end, item.end); return end > start ? [{ ...item, start: offset + (start - clip.start) / speed, end: offset + (end - clip.start) / speed }] : []; });
          });
          if (mapped.length) {
            const groups = new Map();
            for (const cue of mapped) {
              const style = { fontSize: 36, color: '#ffffff', x: .5, y: .9, width: .9, ...subtitles.style, ...cue.style }, key = JSON.stringify([cue.trackId || '', style]);
              const group = groups.get(key) || { trackId: cue.trackId, style, cues: [] }; group.cues.push(cue); groups.set(key, group);
            }
            const defaultCaptionTrack = await addTrack('subtitle');
            const read = await mcp.tool('timeline_read', { path: projectDirectory }); let known = new Set((read.timeline?.clips || []).map(clip => clip.id));
            for (const group of groups.values()) {
              const added = await mcp.tool('captions_add', { path: projectDirectory, captions: group.cues.map(item => ({ start: item.start, end: item.end, text: item.text })), style: { fontFamily: 'Microsoft YaHei', fontSize: group.style.fontSize / (source.height || 1080), fontWeight: 600, color: group.style.color, maxWidth: group.style.width, shadow: true }, offsetY: group.style.y - .5 });
              const fresh = (added.timeline?.clips || []).filter(clip => !known.has(clip.id)), trackId = nativeTracks.get(group.trackId) || defaultCaptionTrack;
              if (trackId && fresh.length) await mcp.tool('clips_move', { path: projectDirectory, moves: fresh.map(clip => ({ clipId: clip.id, start: clip.start, trackId })) });
              if (group.style.x !== .5) for (const clip of fresh) await mcp.tool('clip_transform', { path: projectDirectory, clipId: clip.id, offsetX: group.style.x - .5 });
              known = new Set((added.timeline?.clips || []).map(clip => clip.id));
            }
          }
        }
        const soundTracks = [{ audio: session.project?.document?.audio, offset: 0, muted: false }, ...tracks.filter(track => ['original', 'music'].includes(track.kind))];
        for (const track of soundTracks) {
          const sound = track.audio; if (!sound?.url) continue;
          const audioFile = await download(record.origin, sound, path.join(record.directory, 'media')), audio = await mcp.tool('media_import', { path: projectDirectory, file: audioFile }), audioId = audio.createdId || audio.media?.find(item => item.path === audioFile)?.id;
          if (!audioId) throw Error('音轨素材未能导入工程。');
          const trackId = nativeTracks.get(track.id) || await addTrack('music', track.muted || sound.muted);
          const added = await mcp.tool('clips_add_sequence', { path: projectDirectory, mediaIds: [audioId], start: (track.offset || 0) + (sound.offset || 0), trackId }), clipId = added.createdId;
          if (clipId) {
            await mcp.tool('clip_update', { path: projectDirectory, clipId, patch: { muted: track.muted || sound.muted || false, volume: sound.volume ?? 1 } });
            const length = added.timeline?.clips?.find(item => item.id === clipId)?.duration;
            if (sound.duration > 0 && length > sound.duration) await mcp.tool('clip_trim', { path: projectDirectory, clipId, edge: 'end', delta: sound.duration - length, ripple: false });
          }
        }
      }
      await mcp.tool('project_save', { path: projectDirectory, ...(session?.sourceData?.title ? { name: session.sourceData.title.slice(0, 160) } : { name: '未命名剪辑' }) }); await mcp.tool('project_close', { path: projectDirectory, save: true }); created = false;
    } finally { if (created) await mcp.tool('project_close', { path: projectDirectory, save: false }).catch(() => {}); mcp.close(); }
    await safeDirectory(projectRoot, projectDirectory); return null;
  }
  function savedProject(record, media) {
    const source = record.session?.project?.sourceVideo || record.session?.sourceData?.video || media;
    return { ...(record.session?.project || { version: 1, sourceVideo: source, document: { clips: [{ id: 'native-source', start: 0, end: Math.min(600, source?.durationSec || record.sourceDuration || media?.durationSec || 600), speed: 1, volume: 1, muted: false }], audio: { url: '', offset: 0, volume: 1, muted: false } }, subtitleTimebase: 'timeline' }), nativeProjectDirectory: record.projectDirectory, ...(media ? { renderedVideo: media } : {}) };
  }
  async function saveStandalone(record, media, event) {
    const project = savedProject(record, media), titles = { subtitles: '字幕版视频', speed: '变速视频', mix_audio: '配乐视频', interpolate: '插帧视频' }, title = titles[record.lastOperation] || '剪辑结果';
    if (!event.cachedSavedProject) {
      const endpoint = record.standaloneProjectId ? '/api/editor-projects/' + record.standaloneProjectId : '/api/editor-projects';
      const stored = await requestJson(record.origin, endpoint, { method: record.standaloneProjectId ? 'PUT' : 'POST', body: JSON.stringify({ title, project, resultMedia: media }) });
      record.standaloneProjectId = stored.id; event.cachedSavedProject = stored;
    }
    const host = await requestJson(record.origin, '/api/editor-host/status', { cache: 'no-store', signal: AbortSignal.timeout(5000) }).catch(() => ({ connected: false, canvases: [] }));
    const candidates = Array.isArray(host.canvases) ? host.canvases : [];
    if (host.connected && candidates.length) {
      let canvasId = candidates.some(canvas => canvas.id === record.targetCanvasId) ? record.targetCanvasId : candidates.length === 1 ? candidates[0].id : await onSelectCanvas?.({ canvases: candidates });
      if (canvasId && candidates.some(canvas => canvas.id === canvasId)) {
        record.targetCanvasId = canvasId;
        try { const published = await requestJson(record.origin, `/api/editor-projects/${record.standaloneProjectId}/publish`, { method: 'POST', body: JSON.stringify({ canvasId }), signal: AbortSignal.timeout(120000) }); notify(record, 'published', { projectId: record.standaloneProjectId, canvasId, media }); return published; }
        catch (error) { log?.('standalone-publish', error.message); }
      }
    }
    const message = '结果已保存在本机剪辑工程。'; notify(record, 'notice', { message, projectId: record.standaloneProjectId });
    if (!record.saveNoticeShown) { record.saveNoticeShown = true; await onNotice?.(message); }
    return { localOnly: true };
  }
  async function confirmSavedClose(record, closeRequestId, sequence, imported, saveRequestId) {
    const began = Date.now(), requestId = saveRequestId || closeRequestId;
    record.saveRequestId = requestId;
    const acknowledge = () => command(record, saveRequestId ? 'save-synced' : 'close-saved', saveRequestId ? { saveRequestId } : { closeRequestId });
    try {
      if (!record.identity && imported?.localOnly) { await acknowledge(); return; }
      while (!record.finished && record.saveRequestId === requestId && Date.now() - began < 45000) {
        if (record.identity) {
          const session = await readSession(record.identity);
          if (Number.isSafeInteger(sequence) && session.canvasResultAcknowledged >= sequence) { await acknowledge(); return; }
        } else {
          if (!imported?.importId) throw Error('本机工程已保存，画布同步尚未完成，请选择同步目标后重试。');
          const state = await requestJson(record.origin, `/api/editor-projects/${record.standaloneProjectId}/publish?importId=${encodeURIComponent(imported.importId)}`, { signal: AbortSignal.timeout(5000) });
          if (state.imported) { await acknowledge(); return; }
        }
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      if (!record.finished && record.saveRequestId === requestId) throw Error('本机工程已保存，尚未收到画布保存确认。请保持画布打开后重试。');
    } catch (error) {
      if (!record.finished && record.saveRequestId === requestId) await command(record, saveRequestId ? 'save-error' : 'close-error', { ...(saveRequestId ? { saveRequestId } : { closeRequestId }), error: error.message });
    }
  }
  async function handleEvent(record, event) {
    if (!event || typeof event.type !== 'string' || event.projectDirectory && path.resolve(event.projectDirectory) !== path.resolve(record.projectDirectory)) return;
    const body = event.body || event;
    if (event.type === 'mcp-authority') {
      record.editorEpoch = body.enabled === true ? randomUUID() : null;
      await advertiseEditor(record);
      return;
    }
    if (event.type === 'check-updates') {
      void Promise.resolve(onCheckUpdates?.()).then(state => {
        if (state && typeof state.message === 'string') return command(record, 'update-status', { message: state.message });
      }).catch(error => log?.('editor-update', error.message));
      return;
    }
    if (event.type === 'close-canceled') { onCloseCanceled?.(); return; }
    if (event.type === 'close-save') { record.closeRequestId = body.closeRequestId; return; }
    if (await captions.handle(record, event.type, body) || tools.handle(record, event.type, body)) return;
    if (event.type === 'mcp-request') {
      if (!/^[a-z0-9-]{8,80}$/.test(body.requestId || '')) return;
      if ('editorEpoch' in body && (!record.editorEpoch || body.editorEpoch !== record.editorEpoch)) {
        await atomicJson(path.join(record.directory, `mcp-${body.requestId}.json`), { accepted: false, error: '剪辑授权已结束。' });
        return;
      }
      if (body.editorEpoch && body.toolAction === 'catalog') {
        await command(record, 'mcp-action', body);
        return;
      }
      if (body.toolAction === 'catalog') { await tools.catalog(record); await captions.status(record); await atomicJson(path.join(record.directory, `mcp-${body.requestId}.json`), { accepted: true, requestId: body.requestId }); }
      else await command(record, body.captionAction ? 'mcp-captions' : 'mcp-action', body);
      return;
    }
    if (event.type === 'mcp-reply' || event.type === 'mcp-result') {
      if (/^[a-z0-9-]{8,80}$/.test(body.requestId || '')) await atomicJson(path.join(record.directory, `mcp-${body.requestId}.json`), { ...body, ...(record.mcpState && { state: record.mcpState }) }); return;
    }
    if (event.type === 'ready') { const project = record.session ? savedProject(record) : undefined; await patch(record, { ready: true, status: 'editing', stage: '正在剪辑中', progress: null, nativeProjectDirectory: record.projectDirectory, ...(project ? { project } : {}) }); record.ready = true; record.connected = await canvasConnected(record); await command(record, 'focus', { operation: record.session?.operation || 'trim' }); void captions.status(record).catch(error => log?.('native-captions', error.message)); notify(record, 'ready'); }
    else if (event.type === 'exporting') patchToolActivity(record, { status: 'running', stage: body.stage || '正在导出剪辑', progress: typeof body.progress === 'number' ? Math.max(0, Math.min(100, body.progress)) : null });
    else if (event.type === 'editing') { if (body.operation) record.lastOperation = body.operation; patchToolActivity(record, { status: 'editing', stage: '正在剪辑中', progress: null, ...(record.lastOperation ? { lastOperation: record.lastOperation } : {}) }); }
    else if (event.type === 'result') {
      try {
        let media;
        try { media = event.cachedMedia ||= await upload(record, body.path); }
        catch (error) {
          const offline = error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error.name) || error.status >= 500;
          if (!record.identity || !getLocalOrigin || !offline) throw error;
          await prepareToolService(record);
          const local = { ...record, identity: undefined, origin: record.serviceOrigin, connected: false };
          media = event.cachedLocalMedia ||= await upload(local, body.path);
          if (body.operation) local.lastOperation = record.lastOperation = body.operation;
          await saveStandalone(local, media, event);
          record.standaloneProjectId = local.standaloneProjectId; record.saveNoticeShown = local.saveNoticeShown; record.connected = false;
          await command(record, 'status', { connected: false });
          notify(record, 'result', { media, localOnly: true });
          if (body.saveRequestId || body.closeRequestId) await command(record, body.saveRequestId ? 'save-synced' : 'close-saved', body.saveRequestId ? { saveRequestId: body.saveRequestId } : { closeRequestId: body.closeRequestId });
          return;
        }
        const project = savedProject(record, media);
        if (body.operation) record.lastOperation = body.operation;
        const imported = !record.identity ? await saveStandalone(record, media, event) : undefined;
        const saved = await patch(record, { status: 'success', stage: '剪辑完成', progress: 100, ...(record.lastOperation ? { lastOperation: record.lastOperation } : {}), nativeProjectDirectory: record.projectDirectory, ...(body.resultMode === 'overwrite' || body.resultMode === 'new' ? { resultMode: body.resultMode } : {}), project, outputs: [{ kind: 'video', label: '剪辑结果', media }] });
        record.lastOutputUrl = media.url; notify(record, 'result', { media });
        if (body.saveRequestId || body.closeRequestId) {
          record.closeRequestId = body.closeRequestId;
          void confirmSavedClose(record, body.closeRequestId, saved?.resultSequence, imported, body.saveRequestId).catch(error => log?.('close-save', error.message));
        }
      } catch (error) {
        if (!body.saveRequestId && !body.closeRequestId) throw error;
        await command(record, body.saveRequestId ? 'save-error' : 'close-error', { ...(body.saveRequestId ? { saveRequestId: body.saveRequestId } : { closeRequestId: body.closeRequestId }), error: '本机工程已保存，画布同步失败：' + error.message });
      }
    }
    else if (event.type === 'process') {
      await prepareToolService(record);
      const serviceOrigin = record.serviceOrigin;
      const media = event.cachedMedia ||= await uploadToolMedia(record, body.path);
      if (media.durationSec > 600) { const error = Error('此画布处理工具支持10分钟以内的视频，请先在剪辑中选择较短片段。原生剪辑和导出保留完整时长。'); error.retryable = false; throw error; }
      if (body.operation === 'interpolate' && body.options?.targetFrameRate !== undefined) {
        const targetFrameRate = body.options.targetFrameRate;
        if (!Number.isInteger(targetFrameRate) || targetFrameRate < 1 || targetFrameRate > 120) { const error = Error('补帧目标帧率需要为1至120之间的整数。'); error.retryable = false; throw error; }
        event.jobId ||= randomUUID(); let pollingProgress = false;
        const progressTimer = setInterval(async () => {
          if (pollingProgress) return; pollingProgress = true;
          try { const state = await requestJson(serviceOrigin, `/api/video/process?jobId=${encodeURIComponent(event.jobId)}`, { signal: AbortSignal.timeout(5000) }); patchToolActivity(record, { status: 'running', stage: state.stage || '正在补帧', progress: typeof state.progress === 'number' ? state.progress : null, lastOperation: 'interpolate' }); } catch {} finally { pollingProgress = false; }
        }, 750);
        let result;
        try {
          patchToolActivity(record, { status: 'running', stage: '正在补帧', progress: 0, lastOperation: 'interpolate' });
          result = event.cachedProcessResult ||= await requestJson(serviceOrigin, '/api/video/process', { method: 'POST', body: JSON.stringify({ url: media.url, operation: 'interpolate', targetFrameRate, interpolationMethod: body.options.interpolationMethod || 'optical-flow', jobId: event.jobId }), signal: AbortSignal.any([record.lifetime.signal, AbortSignal.timeout(60 * 60 * 1000)]) });
        } finally { clearInterval(progressTimer); while (pollingProgress) await new Promise(resolve => setTimeout(resolve, 20)); }
        if (!Array.isArray(result.outputs) || !result.outputs.length) throw Error('补帧未返回有效视频。');
        record.lastOperation = 'interpolate';
        for (const output of result.outputs) {
          const file = await download(serviceOrigin, output.media, path.join(record.directory, 'returned'), record.lifetime.signal);
          record.importedMedia ||= new Set(); if (!record.importedMedia.has(output.media.url)) { await command(record, 'import', { path: file }); record.importedMedia.add(output.media.url); }
        }
        const outputs = result.outputs.map(output => ({ ...output, label: output.kind === 'video' ? '插帧视频' : output.label }));
        if (serviceOrigin === record.origin) await patch(record, { status: 'success', stage: '补帧完成', progress: 100, lastOperation: 'interpolate', project: savedProject(record, outputs.find(output => output.kind === 'video')?.media), outputs });
        else patchToolActivity(record, { status: 'editing', stage: '补帧完成', progress: null, lastOperation: 'interpolate' });
        notify(record, 'result', { media: outputs[0].media, operation: 'interpolate' }); return;
      }
      if (!onProcess) { const error = Error('剪辑工具参数窗口不可用，请更新BBTV剪辑台。'); error.retryable = false; throw error; }
      const project = { version: 1, sourceVideo: media, document: { clips: [{ id: 'native-composite', start: 0, end: media.durationSec, speed: 1, volume: 1, muted: false }], audio: { url: '', offset: 0, volume: 1, muted: false } }, subtitleTimebase: 'timeline', nativeProjectDirectory: record.projectDirectory };
      const linked = record.identity && serviceOrigin === record.identity.origin;
      const endpoint = linked ? `/api/editor-sessions/${record.identity.sessionId}/process` : '/api/editor-sessions/standalone';
      const child = event.cachedHelper ||= await requestJson(serviceOrigin, endpoint, { method: 'POST', body: JSON.stringify({ media, project, operation: body.operation }), signal: AbortSignal.any([record.lifetime.signal, AbortSignal.timeout(30000)]) }, linked ? record.identity.token : undefined);
      const identity = sessionIdentity({ url: serviceOrigin + '/editor/' + child.sessionId, token: child.token }); record.helpers.set(identity.sessionId, { identity, resultSequence: 0, operation: body.operation });
      patchToolActivity(record, { status: 'editing', stage: '正在剪辑中', progress: null }); await onProcess({ url: identity.url, token: identity.token, operation: body.operation, media }); notify(record, 'process', { operation: body.operation });
    }
    else if (event.type === 'focus-canvas') {
      if (['matting', 'describe'].includes(body.operation)) await patch(record, { canvasToolRequest: { operation: body.operation, sequence: Date.now() } });
      if (!record.focusTask) {
        record.focusTask = (async () => {
          await onFocusCanvas?.({ url: record.identity?.url, sessionId: record.identity?.sessionId });
          const until = Date.now() + 60000;
          while (!record.finished && !record.lifetime.signal.aborted) {
            const ready = record.identity ? await readSession(record.identity, record.lifetime.signal).then(() => true, () => false) : await canvasConnected(record);
            if (ready) {
              record.connected = true;
              await command(record, 'status');
              return;
            }
            if (Date.now() >= until) throw Error('画布正在启动，尚未连接。请等待画布打开后重试。');
            await new Promise(resolve => setTimeout(resolve, 650));
          }
        })().catch(async error => {
          if (record.finished || record.lifetime.signal.aborted) return;
          log?.('focus-canvas', error.message);
          await onNotice?.(error.message || '无法打开 BBTV画布。');
        }).finally(() => { record.focusTask = null; });
      }
    }
    else if (event.type === 'error') { await patch(record, { status: 'error', stage: '剪辑处理失败', progress: null, error: body.message || body.error || '剪辑处理失败' }); notify(record, 'error', { message: body.message || body.error }); }
    else if (event.type === 'closed') record.nativeClosed = true;
    else if (event.type === 'ack') { if (Number.isSafeInteger(body.sequence)) record.commandSequence = Math.max(record.commandSequence, body.sequence); if (record.inflightCommand && body.sequence >= record.inflightCommand.sequence) { record.inflightCommand = null; await sendNextCommand(record); } }
  }
  async function pollHelpers(record) {
    for (const [id, helper] of record.helpers) {
      const session = await readSession(helper.identity, record.lifetime?.signal);
      if (session.resultSequence > helper.resultSequence && session.outputs?.length) {
        for (const output of session.outputs) { const file = await download(helper.identity.origin, output.media, path.join(record.directory, 'returned'), record.lifetime?.signal); record.importedMedia ||= new Set(); if (!record.importedMedia.has(output.media.url)) { await command(record, 'import', { path: file }); record.importedMedia.add(output.media.url); } }
        record.lastOperation = helper.operation || session.lastOperation;
        if (helper.identity.origin === record.origin) await patch(record, { status: 'success', stage: '剪辑完成', progress: 100, ...(record.lastOperation ? { lastOperation: record.lastOperation } : {}), project: savedProject(record, session.resultMedia), outputs: session.outputs });
        else patchToolActivity(record, { status: 'editing', stage: '剪辑完成', progress: null, ...(record.lastOperation ? { lastOperation: record.lastOperation } : {}) });
        helper.resultSequence = session.resultSequence;
      }
      if (session.status === 'closed') record.helpers.delete(id);
    }
  }
  async function advertiseEditor(record) {
    const listing = path.join(sessionRoot, 'live', path.basename(record.directory));
    const descriptor = path.join(record.directory, 'canvas-mcp.json');
    if (!record.editorEpoch || record.finished) {
      await Promise.all([listing, descriptor].map(file => fsp.unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; })));
      record.advertised = false;
      return;
    }
    await atomicJson(descriptor, { epoch: record.editorEpoch, name: record.session?.sourceData?.title || path.basename(record.projectDirectory), updatedAt: Date.now() });
    if (!record.advertised) {
      await fsp.mkdir(path.dirname(listing), { recursive: true });
      await atomicJson(listing, { pid: process.pid });
    }
    record.advertised = true;
    record.advertisedAt = Date.now();
  }
  async function begin(record) {
    record.lifetime = new AbortController();
    await fsp.mkdir(record.directory, { recursive: true });
    const existing = await bootstrap(record, record.session);
    if (existing) {
      active.delete(existing.key); existing.key = record.key; existing.identity = record.identity; existing.session = record.session; active.set(existing.key, existing);
      await patch(existing, { ready: true, status: 'editing', stage: '正在剪辑中', progress: null, nativeProjectDirectory: existing.projectDirectory, project: savedProject(existing) });
      await command(existing, 'focus', { operation: existing.session?.operation || 'trim' }); return { closed: existing.closed, projectDirectory: existing.projectDirectory };
    }
    record.eventFile = path.join(record.directory, 'events.ndjson'); record.commandFile = path.join(record.directory, 'commands.json');
    await fsp.writeFile(record.eventFile, ''); const manifest = path.join(record.directory, 'session.json');
    await atomicJson(manifest, { projectDirectory: record.projectDirectory, eventFile: record.eventFile, commandFile: record.commandFile, operation: record.session?.operation || 'trim', canvasTask: Boolean(record.identity), canOverwrite: record.session?.canOverwrite === true });
    const clean = { ...env, BBTV_NATIVE_SESSION_FILE: manifest }; delete clean.BBTV_EDITOR_SESSION_TOKEN; delete clean.ELECTRON_RUN_AS_NODE;
    let closeResolve; record.closed = new Promise(resolve => { closeResolve = resolve; });
    let position = 0, remainder = '', polling = false, heartbeatAt = Date.now(), heartbeatTask = null, helpersAt = 0; const eventDecoder = new StringDecoder('utf8');
    const flush = async () => {
      const handle = await fsp.open(record.eventFile, 'r');
      try { const info = await handle.stat(); if (info.size < position) { position = 0; remainder = ''; } if (info.size - position > 2 * 1024 * 1024) throw Error('剪辑事件过大。'); const bytes = Buffer.alloc(info.size - position); if (bytes.length) { const { bytesRead } = await handle.read(bytes, 0, bytes.length, position); position += bytesRead; remainder += eventDecoder.write(bytes.subarray(0, bytesRead)); } }
      finally { await handle.close(); }
      record.pendingEvents ||= [];
      for (;;) { const newline = remainder.indexOf('\n'); if (newline < 0) break; const line = remainder.slice(0, newline); remainder = remainder.slice(newline + 1); if (line.trim()) record.pendingEvents.push(JSON.parse(line)); }
      while (record.pendingEvents.length) {
        try { await handleEvent(record, record.pendingEvents[0]); record.pendingEvents.shift(); }
        catch (error) { if (error.retryable === false || error.status >= 400 && error.status < 500 || ['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) record.pendingEvents.shift(); throw error; }
      }
    };
    const reportError = async error => {
      if (record.finished) { log?.('native-close', error.message); return; }
      log?.('native-bridge', error.message); notify(record, 'error', { message: error.message });
      const temporaryConnectionFailure = error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error.name) || error.status >= 500;
      if (!temporaryConnectionFailure) await patch(record, { status: 'error', stage: '剪辑连接中断', error: error.message, progress: null }).catch(() => {});
      if (record.connected !== false) { record.connected = false; await command(record, 'status', { connected: false }).catch(() => {}); }
    };
    const finish = async () => {
      if (record.finished) return; record.finished = true; record.lifetime.abort(); clearInterval(record.timer); captions.cancel(record); tools.close(record);
      while (polling) await new Promise(resolve => setTimeout(resolve, 30));
      try { await flush(); await pollHelpers(record); if (record.connected !== false) await patch(record, { status: 'closed', stage: '已关闭剪辑' }); } catch (error) { log?.('native-close', error.message); }
      finally { await advertiseEditor(record).catch(error => log?.('native-close', error.message)); active.delete(record.key); notify(record, 'closed'); closeResolve(); }
    };
    record.timer = setInterval(async () => {
      if (polling || record.finished) return; polling = true;
      try {
        await flush();
        if (record.editorEpoch && Date.now() - record.advertisedAt > 3000) await advertiseEditor(record);
        if (record.helpers.size && Date.now() - helpersAt > 700) { helpersAt = Date.now(); await pollHelpers(record); }
        if (!heartbeatTask && Date.now() - heartbeatAt > heartbeatMs) {
          heartbeatAt = Date.now();
          // An unavailable canvas may take seconds to answer. The independent
          // file transport must still acknowledge progress, completion and cancel.
          heartbeatTask = (async () => {
            await patch(record, {});
            const connected = await canvasConnected(record), previouslyDisconnected = record.connected === false;
            if (record.finished) return;
            if (record.connected !== connected) { record.connected = connected; await command(record, 'status'); }
            if (record.identity && previouslyDisconnected && connected) await patch(record, { status: 'editing', stage: '正在剪辑中', progress: null, error: '' });
          })().catch(reportError).finally(() => { heartbeatTask = null; });
        }
      }
      catch (error) { await reportError(error); } finally { polling = false; }
    }, pollMs);
    record.child = spawnProcess(executable, ['--project', record.projectDirectory], { env: clean, cwd: path.dirname(executable), windowsHide: false, stdio: 'ignore' });
    record.child.once('error', error => { void reportError(error).finally(finish); }); record.child.once('exit', () => { void finish(); });
    active.set(record.key, record); notify(record, 'opening');
    return { closed: record.closed, projectDirectory: record.projectDirectory, pid: record.child.pid };
  }
  async function open(request) {
    const identity = sessionIdentity(request), key = identity.url;
    if (opening.has(key)) return opening.get(key);
    const present = active.get(key); if (present && !present.finished) { present.session = await readSession(identity); await command(present, 'focus', { operation: present.session.operation || 'trim' }); return { closed: present.closed, projectDirectory: present.projectDirectory, pid: present.child.pid }; }
    if (!available()) throw Error('完整剪辑组件尚未安装。');
    const task = (async () => {
      const session = await readSession(identity), record = { key, identity, origin: identity.origin, session, directory: path.join(sessionRoot, identity.sessionId), helpers: new Map(), commandSequence: 0, connected: true };
      if (session.status === 'closed') throw Error('剪辑会话已关闭，请从画布重新打开。'); return begin(record);
    })();
    opening.set(key, task); try { return await task; } finally { opening.delete(key); }
  }
  async function openStandalone({ origin } = {}) {
    const url = new URL(origin); if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== origin) throw Error('独立剪辑仅允许连接本机服务。');
    if (!available()) throw Error('完整剪辑组件尚未安装。');
    const key = 'standalone', present = active.get(key);
    if (present && !present.finished) { await command(present, 'focus'); return { closed: present.closed, projectDirectory: present.projectDirectory, pid: present.child.pid }; }
    if (opening.has(key)) return opening.get(key);
    const task = begin({ key, origin, directory: path.join(sessionRoot, 'standalone-' + randomUUID()), helpers: new Map(), commandSequence: 0, connected: false });
    opening.set(key, task); try { return await task; } finally { opening.delete(key); }
  }
  return { available, open, openStandalone, requestCloseAll: () => Promise.all([...active.values()].map(record => command(record, 'request-close'))), get activeCount() { return active.size; } };
}
module.exports = { createNativeEditorBridge, createMcpClient, sessionIdentity, within };
