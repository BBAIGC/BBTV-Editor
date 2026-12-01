'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Owns editor model services independently of the canvas process. */
const fs = require('node:fs/promises'), path = require('node:path'), { homedir } = require('node:os');

async function physicalJson(filename) {
  const info = await fs.lstat(filename).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 65536) return null;
  return JSON.parse(await fs.readFile(filename, 'utf8'));
}

async function createStandaloneInference({ paths, isPackaged, resourcesPath, appPath, environment = process.env, log,
  loadSupport = name => require(path.join(isPackaged ? path.join(resourcesPath, 'desktop') : path.join(appPath, 'desktop'), name)),
} = {}) {
  const idle = async message => {
    const statusFile = path.join(paths.runtime, 'inference/standalone-status.json');
    await fs.mkdir(path.dirname(statusFile), { recursive: true });
    await fs.writeFile(statusFile, JSON.stringify({ managed: true, state: 'error', message, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    return { environment: { BBTV_INFERENCE_STATUS_FILE: statusFile }, stop: async () => {} };
  };
  try {
    const { resolveUserAssets } = loadSupport('inference-setup.cjs');
    const { createInferenceRuntime } = loadSupport('inference-runtime.cjs');
    const shared = environment.BBTV_EDITOR_SHARED_RUNTIME || path.join(environment.USERPROFILE || homedir(), '.bbtv', 'runtime');
    if (!path.isAbsolute(shared)) throw Error('本地模型配置目录无效。');
    const ownConfig = await physicalJson(path.join(paths.runtime, 'inference-config.json'));
    const sourceRuntime = ownConfig ? paths.runtime : shared;
    if (!ownConfig && !await physicalJson(path.join(shared, 'inference-config.json'))) {
      log?.append('editor-inference', 'Local model resources are not configured; ordinary editing remains available.');
      return idle('尚未配置本地引擎，请在模型设置中配置后重试。');
    }
    const assets = await resolveUserAssets(sourceRuntime);
    if (!assets) return idle('本地引擎配置不可用，请在模型设置中检查资源目录。');
    if (!assets.speechEngine && assets.customNodes) {
      const engine = path.join(assets.customNodes, 'ComfyUI-H3-PromptDirector', 'speech_engine.py');
      if ((await fs.stat(engine).catch(() => null))?.isFile()) assets.speechEngine = engine;
    }
    const libraryPath = path.join(paths.runtime, 'inference', 'library.json');
    if (sourceRuntime !== paths.runtime && !await physicalJson(libraryPath)) {
      const library = await physicalJson(path.join(sourceRuntime, 'inference', 'library.json'));
      if (library?.schemaVersion === 1 && typeof library.modelRoot === 'string' && path.isAbsolute(library.modelRoot)) {
        await fs.mkdir(path.dirname(libraryPath), { recursive: true });
        await fs.writeFile(libraryPath, JSON.stringify({ schemaVersion: 1, modelRoot: library.modelRoot }), { flag: 'wx', mode: 0o600 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      }
    }
    const inference = await createInferenceRuntime({ paths, isPackaged, resourcesPath, appPath, environment, assets, log,
      mediaTools: { ffmpeg: environment.BBTV_FFMPEG, ffprobe: environment.BBTV_FFPROBE },
    });
    // Model warmup must not delay the editor window or ordinary FFmpeg work.
    void inference.ready.catch(error => log?.append('editor-inference', error.message));
    return inference;
  } catch (error) {
    log?.append('editor-inference', error.message);
    return idle('本地引擎准备失败：' + error.message);
  }
}
module.exports = { createStandaloneInference };
