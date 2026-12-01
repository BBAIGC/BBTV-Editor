'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Owns only the editor's bundled local service. */
const path = require('node:path');
const fs = require('node:fs/promises');
const { createStandaloneInference } = require('./standalone-inference.cjs');

function createStandaloneHost({ app, resourcesPath = process.resourcesPath, env = process.env }) {
  const support = app.isPackaged ? path.join(resourcesPath, 'desktop') : path.join(__dirname, '../desktop');
  const { resolveRuntimePaths, prepareRuntime, createBoundedLog, findFreePort, spawnOwnedServer, waitForServer, stopOwnedServer } = require(path.join(support, 'runtime.cjs'));
  let owned = null, starting = null, stopping = null, inference = null, origin = '';
  const paths = resolveRuntimePaths({ isPackaged: app.isPackaged, resourcesPath, appPath: path.resolve(__dirname, '..'), userData: app.getPath('userData') });
  async function start() {
    if (stopping) await stopping;
    if (owned && !owned.exited && origin) return origin;
    if (starting) return starting;
    starting = (async () => {
      await prepareRuntime(paths); const log = createBoundedLog(paths.logs), port = await findFreePort(3390);
      const clean = { ...env }; for (const key of Object.keys(clean)) if (/^BBTV_(?:DESKTOP|LOCAL_DATA|COMFYUI|MODEL_WORKER|MANAGED|SPEECH|TTS|INFERENCE|EDITOR_SESSION)/.test(key)) delete clean[key];
      const media = path.join(resourcesPath, 'media-tools'), font = path.join(process.env.WINDIR || 'C:/Windows', 'Fonts/msyh.ttc');
      Object.assign(clean, { BBTV_EDITOR_STANDALONE: '1', BBTV_FFMPEG: path.join(media, 'ffmpeg.exe'), BBTV_FFPROBE: path.join(media, 'ffprobe.exe'), BBTV_MEDIA_TOOLS_DIR: media });
      if (await fs.stat(font).then(value => value.isFile(), () => false)) Object.assign(clean, { BBTV_SUBTITLE_FONT: font, BBTV_SUBTITLE_FONT_FAMILY: 'Microsoft YaHei' });
      if (env.BBTV_EDITOR_CANVAS_DISCOVERY) clean.BBTV_EDITOR_CANVAS_DISCOVERY = env.BBTV_EDITOR_CANVAS_DISCOVERY;
      inference = await createStandaloneInference({ paths, isPackaged: app.isPackaged, resourcesPath, appPath: path.resolve(__dirname, '..'), environment: clean, log });
      Object.assign(clean, inference.environment);
      owned = await spawnOwnedServer({ executable: process.execPath, paths, port, log, environment: clean }); origin = `http://127.0.0.1:${port}`;
      await waitForServer({ origin, owned }); return origin;
    })().catch(async error => { await stopOwnedServer(owned); await inference?.stop(); inference = null; owned = null; origin = ''; throw error; }).finally(() => { starting = null; });
    return starting;
  }
  async function stop() {
    if (stopping) return stopping;
    stopping = (async () => {
      // A close during startup must also stop the service that startup creates.
      await starting?.catch(() => {});
      try { await stopOwnedServer(owned); } finally { await inference?.stop(); inference = null; owned = null; origin = ''; }
    })().finally(() => { stopping = null; });
    return stopping;
  }
  return { start, stop, get origin() { return origin; }, get paths() { return paths; }, get owned() { return owned; } };
}
module.exports = { createStandaloneHost };
