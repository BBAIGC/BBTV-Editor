import { localMediaPath } from './local-media-paths';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getLocalDataDirectory, isLocalNodeRuntime } from '@/lib/local-data-directory';
import { normalizeCanvasNodeData, normalizeCanvasVideoEditProject, type CanvasNodeMedia, type CanvasVideoEditProject } from '@/shared/lib/canvas/types';

export type EditorProject = { id: string; title: string; project: CanvasVideoEditProject; resultMedia?: CanvasNodeMedia; createdAt: string; updatedAt: string };
export class EditorProjectError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
const MAX_BYTES = 4 * 1024 * 1024;
const directory = () => path.join(getLocalDataDirectory(), 'editor-projects');
const validId = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);
const filename = (id: string) => { if (!validId(id)) throw new EditorProjectError('剪辑工程不存在。', 404); return path.join(directory(), `${id}.json`); };
function local() { if (!isLocalNodeRuntime()) throw new EditorProjectError('剪辑工程仅支持本机保存。', 403); }
function normalizeInput(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new EditorProjectError('剪辑工程格式无效。');
  const value = raw as Record<string, unknown>, project = normalizeCanvasVideoEditProject(value.project);
  if (!project) throw new EditorProjectError('剪辑工程缺少有效的视频或时间线。');
  const media = [project.sourceVideo, project.cleanVideo, project.renderedVideo].filter(Boolean);
  if (media.some(item => !/^\/api\/local-media\/[a-f0-9-]{36}\.(?:mp4|webm|mov)$/i.test(item!.url))) throw new EditorProjectError('请先导入本机视频再保存工程。');
  const data = normalizeCanvasNodeData('video', { video: value.resultMedia }), resultMedia = data.nodeType === 'video' ? data.video || undefined : undefined;
  if (resultMedia && !/^\/api\/local-media\/[a-f0-9-]{36}\.(?:mp4|webm|mov)$/i.test(resultMedia.url)) throw new EditorProjectError('剪辑结果必须是本机视频。');
  return { title: typeof value.title === 'string' && value.title.trim() ? value.title.trim().slice(0, 160) : '未命名剪辑', project, ...(resultMedia ? { resultMedia } : {}) };
}
export async function readEditorProject(id: string): Promise<EditorProject> {
  local(); const file = filename(id), info = await lstat(file).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) throw new EditorProjectError('剪辑工程不存在。', 404);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  if (stored.id !== id) throw new EditorProjectError('剪辑工程无法读取。', 409);
  return { id, ...normalizeInput(stored), createdAt: stored.createdAt, updatedAt: stored.updatedAt };
}
export async function listEditorProjects() {
  local(); const names = await readdir(directory()).catch(() => []), projects = [];
  for (const name of names.filter(name => name.endsWith('.json') && validId(name.slice(0, -5))).slice(-256)) {
    const project = await readEditorProject(name.slice(0, -5)).catch(() => null);
    if (project) projects.push({ id: project.id, title: project.title, updatedAt: project.updatedAt, sourceVideo: project.project.sourceVideo, resultMedia: project.resultMedia });
  }
  return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 64);
}
export async function saveEditorProject(raw: unknown, id?: string): Promise<EditorProject> {
  local(); const input = normalizeInput(raw), previous = id ? await readEditorProject(id) : undefined;
  for (const media of [input.project.sourceVideo, input.project.cleanVideo, input.project.renderedVideo, input.resultMedia].filter(Boolean)) {
    const name = media!.url.split('/').at(-1)!, info = await lstat(await localMediaPath(name)).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink() || !info.size || info.size > 200 * 1024 * 1024) throw new EditorProjectError('工程引用的视频不在本机，请重新导入视频。', 422);
  }
  const now = new Date().toISOString(), project: EditorProject = { id: id || randomUUID(), ...input, createdAt: previous?.createdAt || now, updatedAt: now };
  const bytes = JSON.stringify(project); if (Buffer.byteLength(bytes) > MAX_BYTES) throw new EditorProjectError('剪辑工程超过4MB。', 413);
  await mkdir(directory(), { recursive: true }); const target = filename(project.id), temporary = `${target}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 }); await rename(temporary, target); }
  finally { await unlink(temporary).catch(() => undefined); }
  return project;
}
export async function readEditorProjectRequest(request: Request): Promise<unknown> {
  if (!request.body || Number(request.headers.get('content-length')) > MAX_BYTES) throw new EditorProjectError('剪辑工程过大。', 413);
  const reader = request.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
  try { for (;;) { const { value, done } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > MAX_BYTES) { await reader.cancel(); throw new EditorProjectError('剪辑工程过大。', 413); } chunks.push(value); } }
  finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
