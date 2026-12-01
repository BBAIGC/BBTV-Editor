'use strict';
// Save and close only verified BBTV installations; the detached launcher waits for this canvas to exit.
const fs = require('node:fs/promises'), path = require('node:path'), { randomUUID } = require('node:crypto'), { spawn, execFile } = require('node:child_process'), { promisify } = require('node:util');
const execute = promisify(execFile), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const externalScript = name => path.join(__dirname, name).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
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
  async function operation(action, requestFile) {
    const result = await execute(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', externalScript('editor-install-processes.ps1'), '-Action', action, '-RequestFile', requestFile], { windowsHide: true, encoding: 'utf8', timeout: 20000, maxBuffer: 256 * 1024, env });
    return JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim() || '[]');
  }
  return { async prepare({ installer, executables }) {
    const run = path.join(directory, randomUUID()); await fs.mkdir(run, { recursive: true });
    const requestFile = path.join(run, 'request.json'), request = { schema: 1, installer, canvasPid, canvasExecutable, executables: executables.flatMap(file => [file, path.join(path.dirname(file), 'resources/editor-native/BBTV-Editor.exe')]) };
    await fs.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
    const cursors = await cancellationCursors(path.join(env.LOCALAPPDATA || '', 'BBTV-Editor'));
    const snapshot = () => (inspect || (() => operation('Inspect', requestFile)))();
    const initial = await snapshot();
    request.trackedProcesses = initial;
    await fs.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
    await (closeWindows || (() => operation('Close', requestFile)))(initial);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await (canceled || (() => wasCanceled(cursors)))()) return { canceled: true };
      const current = await snapshot();
      request.trackedProcesses = [...new Map([...request.trackedProcesses, ...current].map(row => [row.pid + ':' + row.startedAt, row])).values()];
      await fs.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
      if (!current.some(row => row.visible || row.project)) {
        if (current.length) await (stopBackground || (() => operation('StopBackground', requestFile)))(current);
        if (!(await snapshot()).length) break;
      }
      if (Date.now() >= deadline) return { canceled: true, message: '剪辑工程尚未关闭，安装已取消。' };
      await delay(pollMs);
    }
    request.editorProcesses = request.trackedProcesses;
    request.canvasProcesses = await (captureCanvas || (() => operation('Canvas', requestFile)))();
    if (!request.canvasProcesses.some(row => row.pid === canvasPid)) throw Error('无法核实当前 BBTV 进程，未启动安装。');
    await fs.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
    return { canceled: false, async start() {
      if (startLauncher) return startLauncher(request, requestFile);
      const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', externalScript('editor-install-launcher.ps1'), '-RequestFile', requestFile], { env, detached: true, windowsHide: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); }); child.unref();
      const statusFile = path.join(run, 'launcher-status.json'), until = Date.now() + 10000;
      try {
        while (Date.now() < until) { const status = await fs.readFile(statusFile, 'utf8').then(text => JSON.parse(text.replace(/^\uFEFF/, '')), () => null); if (status?.state === 'waiting') { log?.append('editor-install-handoff', 'Verified installer scheduled after owned processes exit.'); return; } if (status?.state === 'error') throw Error(status.message); await delay(100); }
        throw Error('安装等待程序未就绪，BBTV 已保留，请重试。');
      } catch (error) { await fs.writeFile(path.join(run, 'cancel.json'), '{}'); throw error; }
    } };
  } };
}
module.exports = { createEditorInstallHandoff };
