'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Native Electron installation handoff uses CommonJS and bounded child processes. */
// Save and close only verified BBTV installations; the detached launcher waits for this canvas to exit.
const fs = require('node:fs/promises'), path = require('node:path'), { randomUUID } = require('node:crypto'), { execFile } = require('node:child_process'), { promisify } = require('node:util');
const execute = promisify(execFile), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const externalScript = name => path.join(__dirname, name).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
async function waitForEditorInstallStep(operation, signal) {
  if (!signal) return operation();
  signal.throwIfAborted();
  let aborted;
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise((_resolve, reject) => {
      aborted = () => reject(signal.reason || new Error('已取消剪辑安装。'));
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    })]);
  } finally { if (aborted) signal.removeEventListener('abort', aborted); }
}
async function cancellationCursors(profile) {
  const root = path.join(profile, 'native-editor/sessions'), result = [];
  for (const entry of (await fs.readdir(root, { withFileTypes: true }).catch(() => [])).slice(-128)) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const file = path.join(root, entry.name, 'events.ndjson'), info = await fs.lstat(file).catch(() => null);
    if (info?.isFile() && !info.isSymbolicLink()) result.push({ file, offset: info.size });
  }
  return result;
}
async function wasCanceled(cursors) {
  for (const cursor of cursors) {
    const handle = await fs.open(cursor.file, 'r').catch(() => null); if (!handle) continue;
    try { const info = await handle.stat(), length = Math.min(2 * 1024 ** 2, Math.max(0, info.size - cursor.offset)); const bytes = Buffer.alloc(length); await handle.read(bytes, 0, length, cursor.offset); if (bytes.toString('utf8').split('\n').some(line => { try { return JSON.parse(line).type === 'close-canceled'; } catch { return false; } })) return true; }
    finally { await handle.close(); }
  }
  return false;
}
function createEditorInstallHandoff({ directory, env = process.env, canvasPid = process.pid, canvasExecutable = process.execPath, inspect, closeWindows, stopBackground, canceled, captureCanvas, startLauncher, timeoutMs = 90000, pollMs = 250, log } = {}) {
  const powershell = path.join(env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  async function operation(action, requestFile, signal) {
    const result = await execute(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', externalScript('editor-install-processes.ps1'), '-Action', action, '-RequestFile', requestFile], { windowsHide: true, encoding: 'utf8', timeout: 20000, maxBuffer: 256 * 1024, env, signal });
    return JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim() || '[]');
  }
  return { async prepare({ installer, executables, signal }) {
    signal?.throwIfAborted();
    const run = path.join(directory, randomUUID()); await fs.mkdir(run, { recursive: true });
    const requestFile = path.join(run, 'request.json'), request = { schema: 1, installer, canvasPid, canvasExecutable, executables: executables.flatMap(file => [file, path.join(path.dirname(file), 'resources/editor-native/BBTV-Editor.exe')]) };
    await fs.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
    const cursors = await cancellationCursors(path.join(env.LOCALAPPDATA || '', 'BBTV-Editor'));
    const snapshot = () => waitForEditorInstallStep(inspect || (() => operation('Inspect', requestFile, signal)), signal);
    const initial = await snapshot();
    request.trackedProcesses = initial;
    await fs.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
    await waitForEditorInstallStep(() => (closeWindows || (() => operation('Close', requestFile, signal)))(initial), signal);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      if (await (canceled || (() => wasCanceled(cursors)))()) return { canceled: true };
      const current = await snapshot();
      request.trackedProcesses = [...new Map([...request.trackedProcesses, ...current].map(row => [row.pid + ':' + row.startedAt, row])).values()];
      await fs.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
      if (!current.some(row => row.visible || row.project)) {
        if (current.length) await waitForEditorInstallStep(() => (stopBackground || (() => operation('StopBackground', requestFile, signal)))(current), signal);
        if (!(await snapshot()).length) break;
      }
      if (Date.now() >= deadline) return { canceled: true, message: '剪辑工程尚未关闭，安装已取消。' };
      await waitForEditorInstallStep(() => delay(pollMs), signal);
    }
    request.editorProcesses = request.trackedProcesses;
    request.canvasProcesses = await waitForEditorInstallStep(captureCanvas || (() => operation('Canvas', requestFile, signal)), signal);
    if (!request.canvasProcesses.some(row => row.pid === canvasPid)) throw Error('无法核实当前 BBTV 进程，未启动安装。');
    await fs.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
    return { canceled: false, async start() {
      signal?.throwIfAborted();
      if (startLauncher) return waitForEditorInstallStep(() => startLauncher(request, requestFile), signal);
      const statusFile = path.join(run, 'launcher-status.json');
      try {
        await execute(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', externalScript('editor-install-bootstrap.ps1'), '-RequestFile', requestFile, '-LauncherScript', externalScript('editor-install-launcher.ps1')], { env, windowsHide: true, timeout: 10000, maxBuffer: 64 * 1024, signal });
        const until = Date.now() + 10000;
        while (Date.now() < until) { signal?.throwIfAborted(); const status = await fs.readFile(statusFile, 'utf8').then(text => JSON.parse(text.replace(/^\uFEFF/, '')), () => null); if (status?.state === 'waiting') { log?.append('editor-install-handoff', 'Verified installer scheduled after owned processes exit.'); return; } if (status?.state === 'error') throw Error(status.message); await waitForEditorInstallStep(() => delay(100), signal); }
        throw Error('安装等待程序未就绪，BBTV 已保留，请重试。');
      } catch (error) { await fs.writeFile(path.join(run, 'cancel.json'), '{}'); const detail = (await Promise.all(['launcher-stdout.log', 'launcher-stderr.log'].map(name => fs.readFile(path.join(run, name), 'utf8').then(text => text.slice(-2000), () => '')))).filter(Boolean).join('\n'); log?.append('editor-install-launcher-error', `${error.message}${detail ? `\n${detail}` : ''}`); throw error; }
    } };
  } };
}
module.exports = { createEditorInstallHandoff, waitForEditorInstallStep };
