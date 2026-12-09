'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- The canvas single-instance guard restores its existing window when the installed executable is opened. */
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const { execFile, spawn } = require('node:child_process'), { promisify } = require('node:util');
const execute = promisify(execFile), HOST_ID = 'cn.ainivox.bbtv';

async function readRegistration(filename) {
  const info = await fs.lstat(filename).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16384) throw Error('画布连接登记无效。');
  return JSON.parse(await fs.readFile(filename, 'utf8'));
}

function validateLiveRegistration(value) {
  if (!value) return null;
  const origin = new URL(value.origin);
  if (!Number.isSafeInteger(value.pid) || value.pid < 1 || value.pid > 0xffffffff || value.product && value.product !== HOST_ID || origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw Error('画布连接已失效。');
  return value;
}

async function installedCanvas(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.length > 8192 || path.basename(filename).toLowerCase() !== 'bbtv.exe') return null;
  const real = await fs.realpath(filename).catch(() => null);
  if (!real) return null;
  const info = await fs.lstat(real);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 2) return null;
  const handle = await fs.open(real, 'r');
  try { const signature = Buffer.alloc(2); await handle.read(signature, 0, 2, 0); if (signature.toString() !== 'MZ') return null; }
  finally { await handle.close(); }
  const resources = path.join(path.dirname(real), 'resources');
  let metadata;
  for (const file of [path.join(resources, 'app.asar/package.json'), path.join(resources, 'app/package.json')]) {
    try { const content = await fs.readFile(file, 'utf8'); if (content.length <= 16384) { metadata = JSON.parse(content); break; } } catch { /* Try the packaged and unpacked metadata locations. */ }
  }
  if (!metadata && !process.versions.electron) {
    try { metadata = JSON.parse(require('@electron/asar').extractFile(path.join(resources, 'app.asar'), 'package.json').toString('utf8')); } catch { /* A renamed unrelated executable is not a canvas installation. */ }
  }
  return metadata?.name === 'open-canvas' && /^\d+\.\d+\.\d+$/.test(metadata.version || '') ? real : null;
}

async function registryCandidates(env, executeProcess) {
  if (process.platform !== 'win32') return [];
  const script = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$paths=@();$keys=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');foreach($item in (Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue|Where-Object{$_.DisplayName -in @('BBTV','BBTV无限画布','BBTV 无限画布','BBTV画布')})){if($item.InstallLocation){$paths+=Join-Path $item.InstallLocation 'BBTV.exe'};if($item.DisplayIcon -match '^\"?(.+?BBTV\.exe)\"?(?:,-?\\d+)?$'){$paths+=$matches[1]}};foreach($base in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths')){$item=Get-Item -LiteralPath ($base+'\\BBTV.exe') -ErrorAction SilentlyContinue;if($item){$paths+=$item.GetValue('')}};ConvertTo-Json -InputObject @($paths) -Compress";
  const response = await executeProcess(path.join(env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout: 10000, maxBuffer: 65536, env });
  const values = JSON.parse(response.stdout || '[]');
  return Array.isArray(values) ? values.filter(value => typeof value === 'string') : [];
}

async function launchCanvas(executable, env, spawnProcess) {
  const clean = { ...env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'BBTV_EDITOR_SESSION_TOKEN', 'BBTV_EDITOR_SESSION_URL']) delete clean[key];
  await new Promise((resolve, reject) => {
    const child = spawnProcess(executable, [], { cwd: path.dirname(executable), env: clean, shell: false, windowsHide: false, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  return true;
}

async function focusCanvas({ env = process.env, executeProcess = execute, spawnProcess = spawn, discover = registryCandidates, validateExecutable = installedCanvas } = {}) {
  const filename = env.BBTV_EDITOR_CANVAS_DISCOVERY || path.join(env.USERPROFILE || os.homedir(), '.bbtv/runtime/editor-host.json');
  const live = await readRegistration(filename).then(validateLiveRegistration).catch(() => null);
  const installation = await readRegistration(path.join(path.dirname(filename), 'canvas-installation.json')).catch(() => null);
  const candidates = [live?.executable, installation?.product === HOST_ID && installation.executable,
    ...[env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean).map(base => path.join(base, 'BBTV', 'BBTV.exe'))];
  for (const candidate of candidates) {
    const executable = await validateExecutable(candidate);
    if (executable) return launchCanvas(executable, env, spawnProcess);
  }
  for (const candidate of await discover(env, executeProcess).catch(() => [])) {
    const executable = await validateExecutable(candidate);
    if (executable) return launchCanvas(executable, env, spawnProcess);
  }
  // A development canvas may have no installed package. Preserve its existing
  // live-window path while stopped installations use the launch path above.
  if (!live) throw Error('未找到已安装的 BBTV画布，请先安装画布。');
  try { process.kill(live.pid, 0); } catch { throw Error('BBTV画布未运行，且没有可用的安装路径。'); }
  const script = "Add-Type -Namespace BBTV -Name FocusCanvas -MemberDefinition '[System.Runtime.InteropServices.DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(System.IntPtr window, int mode); [System.Runtime.InteropServices.DllImport(\"user32.dll\")] public static extern bool IsIconic(System.IntPtr window); [System.Runtime.InteropServices.DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(System.IntPtr window);'; $target = Get-Process -Id " + live.pid + " -ErrorAction Stop; $handle = $target.MainWindowHandle; if ($handle -eq 0) { throw 'Canvas window unavailable' }; if ([BBTV.FocusCanvas]::IsIconic($handle)) { [void][BBTV.FocusCanvas]::ShowWindowAsync($handle, 9) }; if (-not [BBTV.FocusCanvas]::SetForegroundWindow($handle)) { throw 'Canvas focus unavailable' }";
  await executeProcess(path.join(env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 8000, env });
  return true;
}
module.exports = { focusCanvas, installedCanvas };
