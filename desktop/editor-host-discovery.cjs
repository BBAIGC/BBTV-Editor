'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Private local host discovery; tokens never enter logs or renderer state. */
const fs = require('node:fs/promises'), path = require('node:path'), { randomBytes, randomUUID } = require('node:crypto');
const EDITOR_ID = 'cn.ainivox.bbtv-editor', HOST_ID = 'cn.ainivox.bbtv';
async function atomicJSON(filename, value) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const existing = await fs.lstat(filename).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('本机连接登记路径不是普通文件。');
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, filename); }
  finally { await fs.unlink(temporary).catch(() => undefined); }
}
async function registerEditorInstallation({ executable, appRoot = path.dirname(executable || ''), version, env = process.env }) {
  if (!path.isAbsolute(executable || '') || !path.isAbsolute(appRoot || '') || !['BBTV-Editor.exe', 'BBTV剪辑.exe'].includes(path.basename(executable)) || !/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('剪辑安装登记信息无效。');
  if (!env.LOCALAPPDATA || !path.isAbsolute(env.LOCALAPPDATA)) throw new Error('无法确定用户安装登记目录。');
  const filename = path.join(env.LOCALAPPDATA, 'BBTV-Editor', 'install-registration.json');
  const registration = { productId: EDITOR_ID, version, executable, appRoot, updatedAt: new Date().toISOString() };
  await atomicJSON(filename, registration); return { filename, registration };
}
async function registerEditorHost({ runtime, origin, pid = process.pid, version, executable }) {
  let url; try { url = new URL(origin); } catch { throw new Error('主画布连接地址无效。'); }
  if (!path.isAbsolute(runtime || '') || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password || !Number.isSafeInteger(pid) || pid < 1 || !/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('主画布连接登记信息无效。');
  const filename = path.join(runtime, 'editor-host.json'), token = randomBytes(32).toString('hex');
  if (executable !== undefined && (!path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== 'bbtv.exe')) throw new Error('主画布安装路径无效。');
  const manifest = { origin: url.origin, pid, product: HOST_ID, version, connectionToken: token, updatedAt: new Date().toISOString(), ...(executable ? { executable } : {}) };
  await atomicJSON(filename, manifest);
  // The live registration is removed on exit; the installation identity lets
  // the standalone editor open the canvas again without keeping any token.
  if (executable) await atomicJSON(path.join(runtime, 'canvas-installation.json'), { product: HOST_ID, version, executable, updatedAt: manifest.updatedAt });
  return { filename, token, async release() {
    const info = await fs.lstat(filename).catch(() => null); if (!info?.isFile() || info.isSymbolicLink() || info.size > 4096) return;
    const current = await fs.readFile(filename, 'utf8').then(JSON.parse, () => null);
    if (current?.pid === pid && current.connectionToken === token) await fs.unlink(filename).catch(() => undefined);
  } };
}
module.exports = { registerEditorInstallation, registerEditorHost, EDITOR_ID, HOST_ID };
