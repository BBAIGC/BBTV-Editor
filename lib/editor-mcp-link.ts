import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const windowId = /^(?:standalone-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const string = { type: 'string', minLength: 1, maxLength: 160 };
const numeric = (minimum: number, maximum: number) => ({ type: 'number', minimum, maximum });
const subtitleBox = { type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'], properties: Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, numeric(0, 1)])) };
export const editorMcpParameters = {
  editorId: string, requestId: string, clipId: string, model: string,
  operation: { enum: ['upscale', 'interpolate', 'remove_subtitles', 'vocal_separation'] },
  choice: { enum: ['prompt', 'save', 'cancel', 'discard'] }, time: numeric(0, 864000), volume: numeric(0, 1),
  text: { type: 'string', maxLength: 2000 }, language: { enum: ['auto', 'zh', 'en'] },
  options: { type: 'object', additionalProperties: false, properties: {
    model: string, scale: { enum: [2, 4] }, quality: { enum: ['fast', 'detail'] },
    targetFrameRate: numeric(1, 120), interpolationMethod: { enum: ['optical-flow', 'rife'] },
    temporalStability: { type: 'boolean' }, faceRestoration: { type: 'boolean' }, subtitleBox,
  } },
};

function sessionsRoot() {
  const profile = process.env.BBTV_EDITOR_USER_DATA_DIR || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'BBTV-Editor'));
  return profile && path.isAbsolute(profile) ? path.join(profile, 'native-editor', 'sessions') : undefined;
}
async function readObject(filename: string, limit: number) {
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > limit) throw Error('剪辑回执无效。');
  const file = await open(filename, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(limit + 1, info.size + 1));
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== info.size) throw Error('剪辑回执正在更新。');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally { await file.close(); }
}
async function readWindow(root: string, id: string) {
  if (!windowId.test(id)) throw Error('剪辑窗口编号无效。');
  const directory = path.join(root, id);
  if (path.relative(directory, await realpath(directory)) !== '') throw Error('剪辑窗口目录无效。');
  const link = await readObject(path.join(directory, 'canvas-mcp.json'), 2048);
  if (typeof link.epoch !== 'string' || !windowId.test(link.epoch) || !Number.isSafeInteger(link.updatedAt) || Math.abs(Date.now() - link.updatedAt) > 12000) throw Error('剪辑窗口已断开。');
  return { directory, epoch: link.epoch, name: String(link.name || 'BBTV剪辑').slice(0, 120) };
}
export async function liveEditorWindows() {
  const root = sessionsRoot();
  if (!root) return [];
  // Only live windows have an index entry. Historical session folders can be large.
  const ids = await readdir(path.join(root, 'live')).catch(() => [] as string[]);
  const live = await Promise.all(ids.filter(id => windowId.test(id)).slice(0, 64).map(async id => {
    try { const { name } = await readWindow(root, id); return { editorId: id, name }; } catch { return null; }
  }));
  return live.filter(item => item !== null);
}
export async function invokeEditorWindow(captions: boolean, values: Record<string, unknown>, agentName: string, signal: AbortSignal,
  authorization?: { permitted?: ReadonlyMap<string,string>; resolved: (id:string,epoch:string)=>void; confirmed: (id:string,epoch:string)=>void }) {
  const root = sessionsRoot(), editors = await liveEditorWindows();
  const id = typeof values.editorId === 'string' ? values.editorId : editors.length === 1 ? editors[0].editorId : '';
  if (!root || !editors.some(editor => editor.editorId === id)) throw Error(editors.length > 1 ? '请选择剪辑窗口 editorId。' : '请打开剪辑器，并在设置的自动化页开启脚本与应用。');
  const { directory, epoch } = await readWindow(root, id);
  if (authorization?.permitted && authorization.permitted.get(id)!==epoch) throw Error('本次会话没有此剪辑窗口的持续授权。');
  authorization?.resolved(id,epoch);
  const { editorId: _editorId, requestId: _requestId, action, ...parameters } = values;
  if (['run', 'preview', 'generate', 'select'].includes(String(action)) && !values.clipId) throw Error('请选择已有的 clipId。');
  const requestId = randomUUID(), receipt = path.join(directory, `mcp-${requestId}.json`);
  const events = path.join(directory, 'events.ndjson');
  if (!(await lstat(events)).isFile() || path.relative(events, await realpath(events)) !== '') throw Error('剪辑通道无效。');
  signal.throwIfAborted();
  const file = await open(events, constants.O_WRONLY | constants.O_APPEND);
  try {
    const body = { ...parameters, [captions ? 'captionAction' : 'toolAction']: action, requestId, editorEpoch: epoch, agentName };
    await file.writeFile(JSON.stringify({ type: 'mcp-request', body }) + '\n');
  } finally { await file.close(); }
  const deadline = Date.now() + 35000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const result = await readObject(receipt, 1024 * 1024);
      await unlink(receipt).catch(() => {});
      if (result.error || result.ok === false || result.accepted === false) throw Error(String(result.error || '剪辑器未接受操作。'));
      authorization?.confirmed(id,epoch);
      return { editorId: id, result };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await delay(100, undefined, { signal });
  }
  throw Error('剪辑器尚未确认，先读取剪辑状态再继续。');
}
