import { localMediaPath } from './local-media-paths';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { getLocalDataDirectory } from './local-data-directory';
import { saveLocalMedia } from './local-media';
import { normalizeCanvasVideoEditProject, normalizeCanvasNodeData, type CanvasNodeMedia, type CanvasVideoEditProject } from '@/shared/lib/canvas/types';

type CanvasHost = { origin: string; pid: number; token: string; version?: string };
const discovery = () => process.env.BBTV_EDITOR_CANVAS_DISCOVERY || path.join(homedir(), '.bbtv', 'runtime', 'editor-host.json');
export const standaloneEditorHost = () => process.env.BBTV_EDITOR_STANDALONE === '1';
export async function readCanvasEditorHost(): Promise<CanvasHost | null> {
  try {
    const filename = discovery(), info = await lstat(filename); if (!info.isFile() || info.isSymbolicLink() || info.size > 16384) return null;
    const value = JSON.parse(await readFile(filename, 'utf8')), origin = new URL(value.origin);
    const token = value.token || value.connectionToken;
    if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || !Number.isInteger(value.pid) || value.pid < 1 || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
    process.kill(value.pid, 0);
    return { origin: origin.origin, pid: value.pid, token, version: value.version };
  } catch { return null; }
}
export async function authorizeEditorHostRequest(request: Request) {
  const host = await readCanvasEditorHost(), supplied = request.headers.get('authorization')?.replace(/^Bearer /i, '') || '';
  if (!host || standaloneEditorHost() || new URL(request.url).origin !== host.origin || supplied.length !== host.token.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(host.token))) throw new Error('画布连接已失效，请重新连接。');
  return host;
}
export async function requestCanvasEditorHost(endpoint: string, init: RequestInit = {}) {
  const host = await readCanvasEditorHost(); if (!host) throw new Error('未连接 BBTV 画布，请先启动主程序。');
  if (!/^\/api\/editor-host\/(?:canvases|media|publish|process)(?:\?.*)?$/.test(endpoint)) throw new Error('画布请求无效。');
  const response = await fetch(host.origin + endpoint, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), Authorization: `Bearer ${host.token}` }, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(20 * 60_000)]) : AbortSignal.timeout(20 * 60_000), redirect: 'error', cache: 'no-store' });
  if (!response.ok) { const body = await response.json().catch(() => null); throw new Error(body?.error || '画布暂时无法连接。'); }
  return response;
}
async function localMediaFile(media: CanvasNodeMedia) {
  const name = /^\/api\/local-media\/([a-f0-9-]{36}\.(?:mp4|webm|mov|wav|m4a|mp3|aac|ogg|weba|flac))$/i.exec(media.url)?.[1];
  if (!name) throw new Error('剪辑素材尚未保存在本机。');
  const filename = await localMediaPath(name), info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || !info.size || info.size > 200 * 1024 ** 2) throw new Error('剪辑素材不存在或超过限制。');
  return { filename, name };
}
export async function sendMediaToCanvas(media: CanvasNodeMedia, signal?: AbortSignal): Promise<CanvasNodeMedia> {
  const { filename, name } = await localMediaFile(media), form = new FormData();
  const audioMime: Record<string, string> = { wav: 'audio/wav', m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', ogg: 'audio/ogg', weba: 'audio/webm', flac: 'audio/flac' };
  const audio = audioMime[name.split('.').at(-1)!.toLowerCase()];
  form.set('file', new File([new Uint8Array(await readFile(filename))], name, { type: media.mimeType || audio || 'video/' + name.split('.').at(-1) }));
  form.set('kind', audio ? 'audio' : 'video');
  const response = await requestCanvasEditorHost('/api/editor-host/media', { method: 'POST', body: form, signal });
  const body = await response.json(); return { ...media, ...body.media, source: 'uploaded' };
}
export async function receiveCanvasMedia(media: CanvasNodeMedia, signal?: AbortSignal): Promise<CanvasNodeMedia> {
  const host = await readCanvasEditorHost(); if (!host || !/^\/api\/local-media\/[a-f0-9-]{36}\.(mp4|webm|mov|wav|m4a|mp3|ogg|flac)$/i.test(media.url)) throw new Error('画布处理结果无效。');
  const response = await fetch(host.origin + media.url, { signal, redirect: 'error' });
  if (!response.ok || Number(response.headers.get('content-length')) > 200 * 1024 ** 2) throw new Error('无法读取画布处理结果。');
  const bytes = await response.arrayBuffer(); if (bytes.byteLength > 200 * 1024 ** 2) throw new Error('处理结果过大。');
  const name = media.url.split('/').at(-1)!, audio = /\.(wav|m4a|mp3|ogg|flac)$/i.test(name);
  return { ...media, ...await saveLocalMedia(new File([bytes], name, { type: response.headers.get('content-type') || media.mimeType || (audio ? 'audio/wav' : 'video/mp4') }), { expectedKind: audio ? 'audio' : 'video', durationSec: media.durationSec }), source: 'uploaded' };
}
export async function proxyEditorModelOperation(options: Record<string, unknown>, upscale: boolean, signal?: AbortSignal) {
  if (typeof options.url !== 'string') throw new Error('视频素材无效。');
  const media = await sendMediaToCanvas({ url: options.url, source: 'uploaded' }, signal), jobId = typeof options.jobId === 'string' ? options.jobId : '';
  let polling = false, finished = false;
  const { setVideoProcessProgress } = await import('./video-process-progress');
  const timer = jobId ? setInterval(() => {
    if (polling || finished || signal?.aborted) return; polling = true;
    void requestCanvasEditorHost(`/api/editor-host/process?jobId=${encodeURIComponent(jobId)}`, { signal }).then(response => response.json()).then(status => { if (!finished && status.stage) setVideoProcessProgress(jobId, status); }).catch(() => {}).finally(() => { polling = false; });
  }, 750) : undefined;
  try {
    const response = await requestCanvasEditorHost('/api/editor-host/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upscale, options: { ...options, url: media.url } }), signal }), body = await response.json();
    finished = true;
    const outputs = [];
    for (const output of body.outputs || []) outputs.push({ ...output, media: await receiveCanvasMedia(output.media, signal) });
    if (!outputs.length) throw new Error('画布未返回处理结果。');
    return { outputs };
  } finally { finished = true; if (timer) clearInterval(timer); }
}
export async function publishEditorProjectToCanvas(canvasId: string, project: CanvasVideoEditProject, resultMedia: CanvasNodeMedia, title: string, signal?: AbortSignal) {
  const mapping = new Map<string, CanvasNodeMedia>();
  for (const media of [project.sourceVideo, project.cleanVideo, resultMedia].filter((value): value is CanvasNodeMedia => Boolean(value))) if (!mapping.has(media.url)) mapping.set(media.url, await sendMediaToCanvas(media, signal));
  let audioUrl = project.document.audio.url;
  if (audioUrl) { let audio = mapping.get(audioUrl); if (!audio) { audio = await sendMediaToCanvas({ url: audioUrl, source: 'uploaded' }, signal); mapping.set(audioUrl, audio); } audioUrl = audio.url; }
  const tracks = await Promise.all((project.document.tracks || []).map(async track => {
    if (!track.audio?.url) return track;
    let audio = mapping.get(track.audio.url); if (!audio) { audio = await sendMediaToCanvas({ url: track.audio.url, source: 'uploaded' }, signal); mapping.set(track.audio.url, audio); }
    return { ...track, audio: { ...track.audio, url: audio.url } };
  }));
  const transferred: CanvasVideoEditProject = { ...project, sourceVideo: mapping.get(project.sourceVideo.url)!, cleanVideo: project.cleanVideo ? mapping.get(project.cleanVideo.url) : undefined, renderedVideo: mapping.get(resultMedia.url), document: { ...project.document, audio: { ...project.document.audio, url: audioUrl }, ...(project.document.tracks ? { tracks } : {}) }, subtitles: project.subtitles ? { ...project.subtitles, sourceVideo: mapping.get((project.cleanVideo || project.sourceVideo).url)!, subtitleUrl: undefined, vttUrl: undefined, renderedVideo: mapping.get(resultMedia.url) } : undefined };
  const response = await requestCanvasEditorHost('/api/editor-host/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ canvasId, project: transferred, resultMedia: mapping.get(resultMedia.url), title }), signal });
  return response.json();
}
const importDirectory = () => path.join(getLocalDataDirectory(), 'editor-imports');
export async function readEditorCanvasImportStatus(id: string) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('导入记录无效。');
  const filename = path.join(importDirectory(), `${id}.json`), info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 ** 2) throw new Error('导入记录无效。');
  const value = JSON.parse(await readFile(filename, 'utf8'));
  return { importId: id, imported: value.status === 'imported' };
}
export async function queueEditorCanvasImport(raw: unknown) {
  if (!raw || typeof raw !== 'object') throw new Error('剪辑结果无效。');
  const body = raw as Record<string, unknown>, project = normalizeCanvasVideoEditProject(body.project), result = normalizeCanvasNodeData('video', { video: body.resultMedia });
  if (typeof body.canvasId !== 'string' || body.canvasId.length > 160 || !project || result.nodeType !== 'video' || !result.video) throw new Error('剪辑工程无效。');
  for (const media of [result.video, project.sourceVideo, project.cleanVideo, project.renderedVideo].filter((item): item is CanvasNodeMedia => Boolean(item))) await localMediaFile(media);
  if (project.document.audio.url) await localMediaFile({ url: project.document.audio.url, source: 'uploaded' });
  for (const track of project.document.tracks || []) if (track.audio?.url) await localMediaFile({ url: track.audio.url, source: 'uploaded' });
  const value = { id: randomUUID(), canvasId: body.canvasId, title: typeof body.title === 'string' ? body.title.slice(0, 160) : '剪辑结果', project, resultMedia: result.video, createdAt: Date.now(), status: 'pending' };
  await mkdir(importDirectory(), { recursive: true }); await writeFile(path.join(importDirectory(), `${value.id}.json`), JSON.stringify(value), { flag: 'wx', mode: 0o600 }); return { queued: true, importId: value.id };
}
export async function listEditorCanvasImports(canvasId: string) {
  const { readdir } = await import('node:fs/promises');
  const names = await readdir(importDirectory()).catch(() => []), results = [];
  for (const name of names.filter(name => /^[a-f0-9-]{36}\.json$/i.test(name)).slice(-128)) {
    const filename = path.join(importDirectory(), name), info = await lstat(filename).catch(() => null); if (!info?.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 ** 2) continue;
    const value = JSON.parse(await readFile(filename, 'utf8')); if (value.canvasId === canvasId && value.status === 'pending') results.push(value);
  }
  return results;
}
export async function acknowledgeEditorCanvasImport(id: string) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('导入记录无效。');
  const filename = path.join(importDirectory(), `${id}.json`), info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 ** 2) throw new Error('导入记录无效。');
  const value = JSON.parse(await readFile(filename, 'utf8')); value.status = 'imported';
  const temporary = `${filename}.${randomUUID()}.tmp`; await writeFile(temporary, JSON.stringify(value)); await rename(temporary, filename);
}
