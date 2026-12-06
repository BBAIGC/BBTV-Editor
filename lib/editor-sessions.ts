import { localMediaPath } from './local-media-paths';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getLocalDataDirectory, isLocalNodeRuntime } from '@/lib/local-data-directory';
import { findLocalCanvasDocumentById } from '@/shared/models/local-canvas-store';
import { normalizeCanvasNodeData, normalizeCanvasVideoEditProject, type CanvasNodeMedia, type CanvasVideoEditProject, type CanvasVideoNodeData } from '@/shared/lib/canvas/types';

export type EditorSessionStatus = 'editing' | 'running' | 'success' | 'error' | 'closed';
export type EditorSessionOutput = { kind: 'video' | 'audio'; label: string; media: CanvasNodeMedia };
export type EditorSession = {
  sessionId: string; canvasId: string; nodeId: string; operation: string; sourceData: CanvasVideoNodeData;
  audioSources: { id: string; title: string; media: CanvasNodeMedia }[];
  status: EditorSessionStatus; stage: string; progress: number | null; resultMedia?: CanvasNodeMedia;
  project?: CanvasVideoEditProject; outputs?: EditorSessionOutput[]; error?: string;
  createdAt: string; updatedAt: string; revision: number; resultSequence: number;
  updateSequence: number; readyAt?: string; nativeProjectDirectory?: string; lastOperation?: string;
  canvasToolRequest?: { operation: 'matting' | 'describe'; sequence: number };
  canvasResultAcknowledged?: number;
  canOverwrite?: boolean;
  resultMode?: 'overwrite' | 'new';
};
type StoredSession = EditorSession & { schemaVersion: 1; ownerId: string; tokenHash: string; sourceVideoUrl: string; clientSequence: number; standalone?: boolean };
export type EditorSessionAccess = { ownerId?: string | null; token?: string | null };
export class EditorSessionError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
const MAX_BYTES = 4 * 1024 * 1024, EXPIRES_MS = 48 * 60 * 60 * 1000;
const SESSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const OPERATIONS = ['trim', 'mute', 'extract_audio', 'separate_audio', 'speed', 'interpolate', 'vocal_separation', 'mix_audio', 'remove_subtitles', 'upscale', 'matting', 'depth', 'describe', 'subtitles'];
const scope = globalThis as typeof globalThis & { bbtvEditorSessionWrites?: Map<string, Promise<unknown>> };
const writes = scope.bbtvEditorSessionWrites ||= new Map();
const directory = () => path.join(getLocalDataDirectory(), 'editor-sessions');
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
function fail(message: string, status = 400): never { throw new EditorSessionError(message, status); }
const recordOf = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : fail('剪辑会话参数无效。');
function validOwner(owner: unknown): owner is string { return typeof owner === 'string' && /^[a-zA-Z0-9_-]{16,80}$/.test(owner); }
function text(value: unknown, max: number, fallback = '') { if (value === undefined) return fallback; if (typeof value !== 'string' || value.length > max) fail('剪辑会话文字过长或无效。'); return value.trim(); }
function sessionPath(id: string) { if (!SESSION_ID.test(id)) fail('剪辑会话不存在。', 404); return path.join(directory(), `${id}.json`); }
function publicSession(stored: StoredSession): EditorSession {
  const { schemaVersion: _schema, ownerId: _owner, tokenHash: _hash, sourceVideoUrl: _source, clientSequence: _sequence, standalone: _standalone, ...session } = stored;
  void _schema; void _owner; void _hash; void _source; void _sequence; void _standalone;
  return { ...session, updateSequence: stored.clientSequence };
}
async function readStored(id: string) {
  const filename = sessionPath(id), info = await lstat(filename).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) fail('剪辑会话不存在。', 404);
  let stored: StoredSession; try { stored = JSON.parse(await readFile(filename, 'utf8')); } catch { return fail('剪辑会话无法读取。', 409); }
  if (stored.schemaVersion !== 1 || stored.sessionId !== id || !validOwner(stored.ownerId) || !/^[a-f0-9]{64}$/.test(stored.tokenHash)) fail('剪辑会话无法读取。', 409);
  if (!Number.isFinite(Date.parse(stored.updatedAt)) || Date.now() - Date.parse(stored.updatedAt) > EXPIRES_MS) fail('剪辑会话已过期，请从画布重新打开。', 410);
  return stored;
}
function authorize(stored: StoredSession, access: EditorSessionAccess) {
  if (validOwner(access.ownerId) && access.ownerId === stored.ownerId) return;
  if (typeof access.token === 'string' && /^[a-f0-9]{64}$/.test(access.token) && timingSafeEqual(Buffer.from(digest(access.token), 'hex'), Buffer.from(stored.tokenHash, 'hex'))) return;
  fail('无权访问此剪辑会话。', 403);
}
async function assertSource(stored: StoredSession) {
  if (stored.standalone) {
    const file = stored.sourceVideoUrl.match(/^\/api\/local-media\/([a-f0-9-]{36}\.(?:mp4|webm|mov))$/i)?.[1];
    const info = file ? await lstat(await localMediaPath(file)).catch(() => null) : null;
    if (!info?.isFile() || info.isSymbolicLink() || !info.size) fail('剪辑源视频已失效，请重新导入。', 409);
    return;
  }
  const canvas = await findLocalCanvasDocumentById(stored.canvasId), node = canvas?.graph.nodes.find(item => item.id === stored.nodeId);
  if (!node || node.type !== 'video') fail('原视频节点已移除，请从画布重新打开。', 409);
  const data = normalizeCanvasNodeData('video', node.data);
  if (data.nodeType !== 'video' || !data.video || data.video.url !== stored.sourceVideoUrl && !(stored.canOverwrite && stored.resultMode === 'overwrite' && data.video.url === stored.resultMedia?.url)) fail('原视频已改变，请从画布重新打开。', 409);
  return data.video.url;
}
async function persist(stored: StoredSession) {
  const bytes = JSON.stringify(stored); if (Buffer.byteLength(bytes) > MAX_BYTES) fail('剪辑工程超过会话大小限制。', 413);
  await mkdir(directory(), { recursive: true }); const filename = sessionPath(stored.sessionId), temporary = `${filename}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 }); await rename(temporary, filename); }
  finally { await unlink(temporary).catch(() => undefined); }
}
async function prepareSessionSlot(ownerId: string) {
  await mkdir(directory(), { recursive: true });
  const names = (await readdir(directory())).filter(name => name.endsWith('.json') && SESSION_ID.test(name.slice(0, -5)));
  let open = 0;
  for (const name of names) {
    const filename = path.join(directory(), name), info = await lstat(filename).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink()) continue;
    if (Date.now() - info.mtimeMs > EXPIRES_MS) { await unlink(filename).catch(() => undefined); continue; }
    const stored = await readStored(name.slice(0, -5)).catch(() => null);
    if (stored?.ownerId === ownerId && stored.status !== 'closed') open++;
  }
  if (open >= 32 || names.length > 512) fail('打开的剪辑会话过多，请先关闭旧会话。', 429);
}
async function exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
  const prior = writes.get(id) || Promise.resolve(), pending = prior.catch(() => undefined).then(action); writes.set(id, pending);
  try { return await pending; } finally { if (writes.get(id) === pending) writes.delete(id); }
}
export async function createEditorSession(ownerId: string, input: unknown): Promise<{ sessionId: string; token: string }> {
  if (!isLocalNodeRuntime()) fail('独立剪辑仅支持本机运行。', 403);
  if (!validOwner(ownerId)) fail('请刷新画布后重试。', 403);
  await prepareSessionSlot(ownerId);
  const raw = recordOf(input), canvasId = text(raw.canvasId, 160), nodeId = text(raw.nodeId, 250), operation = text(raw.operation, 40, 'trim');
  if (!canvasId || !nodeId || !OPERATIONS.includes(operation)) fail('剪辑目标或操作无效。');
  const canvas = await findLocalCanvasDocumentById(canvasId), source = canvas?.graph.nodes.find(node => node.id === nodeId);
  if (!source || source.type !== 'video') fail('未找到视频节点，请先保存画布。', 404);
  const data = normalizeCanvasNodeData('video', source.data);
  if (data.nodeType !== 'video' || !data.video) fail('请先生成或导入视频。');
  if (['running', 'queued'].includes(data.status)) fail('视频正在生成，请完成后再剪辑。', 409);
  // A session grants access to this editor's media, never provider secrets or arbitrary node options.
  const sourceData = normalizeCanvasNodeData('video', { title: data.title, subtitle: data.subtitle, provider: data.provider, model: data.model, actualModel: data.actualModel, video: data.video, videoHistory: [data.video], selectedVideoIndex: 0, status: 'success', inputMode: 'upload', aspectRatio: data.aspectRatio, aspectRatioSource: data.aspectRatioSource, resolution: data.resolution, duration: data.duration, subtitles: data.subtitles, videoEditProject: data.videoEditProject }) as CanvasVideoNodeData;
  const audioSources = canvas!.graph.nodes.filter(node => node.type === 'audio').slice(0, 64).flatMap(node => { const audio = normalizeCanvasNodeData('audio', node.data); return audio.nodeType === 'audio' && audio.audio ? [{ id: node.id, title: audio.title, media: audio.audio }] : []; });
  const sessionId = randomUUID(), token = randomBytes(32).toString('hex'), now = new Date().toISOString();
  const stored: StoredSession = { schemaVersion: 1, sessionId, ownerId, tokenHash: digest(token), sourceVideoUrl: data.video.url, canvasId, nodeId, operation, sourceData, audioSources, canOverwrite: Boolean(data.videoEditProject), resultMode: data.videoEditProject ? 'overwrite' : 'new', status: 'editing', stage: '', progress: null, ...(data.videoEditProject ? { project: data.videoEditProject, nativeProjectDirectory: data.videoEditProject.nativeProjectDirectory } : {}), createdAt: now, updatedAt: now, revision: 1, resultSequence: 0, updateSequence: 0, clientSequence: 0 };
  await persist(stored); return { sessionId, token };
}
export async function getEditorSession(id: string, access: EditorSessionAccess): Promise<EditorSession> { const stored = await readStored(id); authorize(stored, access); await assertSource(stored); return publicSession(stored); }
export async function createEditorProcessSession(id: string, access: EditorSessionAccess, input: unknown) {
  const parent = await readStored(id); authorize(parent, access); await assertSource(parent);
  if (parent.status === 'closed') fail('剪辑会话已关闭。', 409);
  return createProcessSession(parent, input);
}
export async function createStandaloneEditorSession(input: unknown) {
  if (!isLocalNodeRuntime()) fail('独立剪辑仅支持本机运行。', 403);
  const raw = recordOf(input), media = mediaFrom(raw.media, 'video');
  const sourceData = normalizeCanvasNodeData('video', { title: '剪辑工具', video: media, videoHistory: [media], selectedVideoIndex: 0, status: 'success', inputMode: 'upload' }) as CanvasVideoNodeData;
  const id = randomUUID(), now = new Date().toISOString();
  const parent: StoredSession = { schemaVersion: 1, sessionId: id, ownerId: `standalone_${randomBytes(16).toString('hex')}`, tokenHash: '', canvasId: `standalone_${id}`, nodeId: 'source', sourceVideoUrl: media.url, sourceData, audioSources: [], operation: 'trim', status: 'editing', stage: '', progress: null, createdAt: now, updatedAt: now, revision: 1, resultSequence: 0, updateSequence: 0, clientSequence: 0, standalone: true };
  await assertSource(parent); return createProcessSession(parent, raw);
}
async function createProcessSession(parent: StoredSession, input: unknown) {
  const raw = recordOf(input), operation = text(raw.operation, 40), media = mediaFrom(raw.media, 'video');
  if (!OPERATIONS.includes(operation)) fail('剪辑工具无效。');
  const file = await lstat(await localMediaPath(media.url.split('/').at(-1)!)).catch(() => null);
  if (!file?.isFile() || file.isSymbolicLink() || !file.size || file.size > 200 * 1024 * 1024) fail('剪辑工具源视频不存在或超过大小限制。', 422);
  const project = normalizeCanvasVideoEditProject(raw.project);
  if (!project || project.sourceVideo.url !== media.url) fail('剪辑工具工程无效。');
  await prepareSessionSlot(parent.ownerId);
  const sessionId = randomUUID(), token = randomBytes(32).toString('hex'), now = new Date().toISOString();
  const stored: StoredSession = { ...parent, sessionId, tokenHash: digest(token), operation, sourceData: { ...parent.sourceData, title: parent.sourceData.title || '剪辑工具' }, status: 'editing', stage: '', progress: null, project, nativeProjectDirectory: project.nativeProjectDirectory, outputs: undefined, resultMedia: undefined, error: undefined, readyAt: undefined, createdAt: now, updatedAt: now, revision: 1, resultSequence: 0, updateSequence: 0, clientSequence: 0 };
  await persist(stored); return { sessionId, token };
}
export async function listEditorSessions(ownerId: string, canvasId?: string): Promise<EditorSession[]> {
  if (!validOwner(ownerId)) fail('请刷新画布后重试。', 403);
  const names = await readdir(directory()).catch(() => []), result: EditorSession[] = [];
  for (const name of names.filter(name => SESSION_ID.test(name.replace(/\.json$/, '')) && name.endsWith('.json')).slice(-256)) {
    const stored = await readStored(name.slice(0, -5)).catch(() => null);
    if (stored?.ownerId === ownerId && (!canvasId || stored.canvasId === canvasId)) result.push(publicSession(stored));
  }
  return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 64);
}
function mediaFrom(value: unknown, kind: 'video' | 'audio'): CanvasNodeMedia {
  const raw = recordOf(value), url = text(raw.url, 12000);
  if (!new RegExp(`^/api/local-media/[a-f0-9-]{36}\\.${kind === 'video' ? '(?:mp4|webm|mov)' : '(?:mp3|wav|m4a|aac|ogg|weba|flac)'}$`, 'i').test(url)) fail('剪辑结果必须是本机媒体文件。');
  const data = normalizeCanvasNodeData(kind, { [kind]: { ...raw, url } });
  const media = data.nodeType === 'video' ? data.video : data.nodeType === 'audio' ? data.audio : null;
  if (!media) return fail('剪辑结果无效。'); return media;
}
export async function updateEditorSession(id: string, access: EditorSessionAccess, input: unknown): Promise<EditorSession> {
  return exclusive(id, async () => {
    const stored = await readStored(id); authorize(stored, access); const currentSourceUrl = await assertSource(stored); const raw = recordOf(input);
    if (Object.keys(raw).some(key => !['status', 'stage', 'progress', 'project', 'outputs', 'resultMedia', 'error', 'sequence', 'ready', 'nativeProjectDirectory', 'lastOperation', 'operation', 'canvasToolRequest', 'canvasResultAcknowledged', 'resultMode'].includes(key))) fail('剪辑会话包含不支持的更新字段。');
    if (raw.resultMode !== undefined && !['overwrite', 'new'].includes(String(raw.resultMode))) fail('剪辑保存方式无效。');
    if (raw.canvasResultAcknowledged !== undefined && (access.ownerId !== stored.ownerId || !Number.isSafeInteger(raw.canvasResultAcknowledged) || Number(raw.canvasResultAcknowledged) < 0 || Number(raw.canvasResultAcknowledged) > stored.resultSequence)) fail('画布保存回执无效。');
    if (raw.operation !== undefined && !OPERATIONS.includes(String(raw.operation))) fail('剪辑入口无效。');
    const canvasToolRequest = raw.canvasToolRequest === undefined ? undefined : recordOf(raw.canvasToolRequest);
    if (canvasToolRequest && (!['matting', 'describe'].includes(String(canvasToolRequest.operation)) || !Number.isSafeInteger(canvasToolRequest.sequence) || Number(canvasToolRequest.sequence) < 1)) fail('画布工具请求无效。');
    if (raw.ready !== undefined && raw.ready !== true) fail('剪辑就绪状态无效。');
    if (raw.lastOperation !== undefined && (typeof raw.lastOperation !== 'string' || !/^[a-z_]{1,40}$/.test(raw.lastOperation))) fail('剪辑修改类型无效。');
    if (raw.nativeProjectDirectory !== undefined && (typeof raw.nativeProjectDirectory !== 'string' || raw.nativeProjectDirectory.length > 8192 || !path.isAbsolute(raw.nativeProjectDirectory) || /[\x00-\x1f]/.test(raw.nativeProjectDirectory))) fail('原生剪辑工程目录无效。');
    if (raw.sequence !== undefined && (!Number.isSafeInteger(raw.sequence) || Number(raw.sequence) < 1)) fail('剪辑会话更新序号无效。');
    if (typeof raw.sequence === 'number' && raw.sequence <= stored.clientSequence) return publicSession(stored);
    if (stored.status === 'closed') fail('剪辑会话已关闭。', 409);
    const status = raw.status === undefined ? stored.status : String(raw.status) as EditorSessionStatus;
    if (!['editing', 'running', 'success', 'error', 'closed'].includes(status)) fail('剪辑会话状态无效。');
    let project = raw.project === undefined ? stored.project : raw.project === null ? undefined : normalizeCanvasVideoEditProject(raw.project);
    if (raw.project !== undefined && raw.project !== null && !project) fail('剪辑工程无效。');
    let outputs = stored.outputs, resultMedia = stored.resultMedia;
    if (raw.outputs !== undefined) {
      if (!Array.isArray(raw.outputs) || !raw.outputs.length || raw.outputs.length > 4) fail('剪辑结果数量无效。');
      outputs = raw.outputs.map(value => { const item = recordOf(value); if (!['video', 'audio'].includes(String(item.kind))) fail('剪辑结果类型无效。'); return { kind: item.kind as 'video' | 'audio', label: text(item.label, 160, '剪辑结果'), media: mediaFrom(item.media, item.kind as 'video' | 'audio') }; });
      resultMedia = outputs.find(output => output.kind === 'video')?.media;
    }
    if (raw.resultMedia !== undefined) { resultMedia = mediaFrom(raw.resultMedia, 'video'); if (raw.outputs === undefined) outputs = [{ kind: 'video', label: '剪辑结果', media: resultMedia }]; }
    if (status === 'success' && !outputs?.length) fail('剪辑成功状态需要真实媒体结果。');
    for (const output of raw.outputs !== undefined || raw.resultMedia !== undefined ? outputs || [] : []) {
      const info = await lstat(await localMediaPath(output.media.url.split('/').at(-1)!)).catch(() => null);
      if (!info?.isFile() || info.isSymbolicLink() || !info.size || info.size > (output.kind === 'video' ? 200 : 50) * 1024 * 1024) fail('剪辑结果文件不存在或超过大小限制。', 422);
    }
    let progress = raw.progress === undefined ? stored.progress : raw.progress === null ? null : Number(raw.progress);
    if (progress !== null && (!Number.isFinite(progress) || progress < 0 || progress > 100)) fail('剪辑进度无效。');
    if (status === 'success') progress = 100;
    const changedResult = (raw.outputs !== undefined || raw.resultMedia !== undefined) && JSON.stringify(outputs) !== JSON.stringify(stored.outputs);
    if (changedResult && project) project = { ...project, renderedVideo: resultMedia, editCount: Math.max(stored.project?.editCount || (stored.sourceData.videoEditProject ? 1 : 0), project.editCount || 0) + 1 };
    else if (project && stored.project?.editCount) project = { ...project, editCount: stored.project.editCount };
    const next: StoredSession = { ...stored, ...(raw.ready ? { readyAt: new Date().toISOString() } : {}), ...(typeof raw.nativeProjectDirectory === 'string' ? { nativeProjectDirectory: raw.nativeProjectDirectory } : {}), ...(typeof raw.lastOperation === 'string' ? { lastOperation: raw.lastOperation } : {}), status, stage: text(raw.stage, 300, stored.stage), progress, project, outputs, resultMedia, error: raw.error === undefined ? status === 'error' ? stored.error : undefined : text(raw.error, 2000), updatedAt: new Date().toISOString(), revision: stored.revision + 1, resultSequence: stored.resultSequence + (changedResult ? 1 : 0), clientSequence: typeof raw.sequence === 'number' ? raw.sequence : stored.clientSequence, updateSequence: typeof raw.sequence === 'number' ? raw.sequence : stored.clientSequence };
    if (typeof raw.operation === 'string') next.operation = raw.operation;
    if (raw.resultMode === 'overwrite' || raw.resultMode === 'new') next.resultMode = raw.resultMode;
    if (typeof raw.canvasResultAcknowledged === 'number' && currentSourceUrl) next.sourceVideoUrl = currentSourceUrl;
    if (typeof raw.canvasResultAcknowledged === 'number') next.canvasResultAcknowledged = Math.max(stored.canvasResultAcknowledged || 0, raw.canvasResultAcknowledged);
    if (canvasToolRequest) next.canvasToolRequest = { operation: canvasToolRequest.operation as 'matting' | 'describe', sequence: Number(canvasToolRequest.sequence) };
    await persist(next); return publicSession(next);
  });
}

export async function readEditorSessionRequest(request: Request): Promise<unknown> {
  if (!request.body || Number(request.headers.get('content-length')) > MAX_BYTES) fail('剪辑会话请求过大。', 413);
  const reader = request.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; if (size > MAX_BYTES) { await reader.cancel(); fail('剪辑会话请求过大。', 413); } chunks.push(value); } }
  finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return fail('剪辑会话请求不是有效JSON。'); }
}
