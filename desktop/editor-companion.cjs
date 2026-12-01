'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Optional companion app download and launch are owned by Electron main. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);

const FEED = 'https://bbtv.ainivox.cn/editor/latest.json';
const PRODUCT_ID = 'cn.ainivox.bbtv-editor';
const EXECUTABLE_NAMES = ['BBTV-Editor.exe', 'BBTV剪辑.exe'];
const versionPattern = /^\d+\.\d+\.\d+$/;
const MIN_EDITOR_VERSION = '0.2.6';
const isCompatibleVersion = version => versionPattern.test(version || '') && version.localeCompare(MIN_EDITOR_VERSION, undefined, { numeric: true }) >= 0;

function validateEditorManifest(value) {
  if (!value || value.productId !== PRODUCT_ID || !versionPattern.test(value.version || '') || !Number.isSafeInteger(value.size) || value.size <= 0 || value.size > 2 * 1024 ** 3 || !/^[a-f\d]{64}$/i.test(value.sha256 || '')) throw new Error('剪辑组件清单无效。');
  if (!isCompatibleVersion(value.version)) throw new Error(`当前下载提供的是旧版 BBTV剪辑 ${value.version}，请安装 ${MIN_EDITOR_VERSION} 或更新版本。`);
  const filename = `BBTV-Editor-Setup-${value.version}.exe`, urls = value.urls || [value.url];
  if (!Array.isArray(urls) || !urls.length || urls.length > 3) throw new Error('剪辑组件下载地址无效。');
  for (const address of urls) {
    let url; try { url = new URL(address); } catch { throw new Error('剪辑组件下载地址无效。'); }
    if (url.origin !== 'https://bbtv.ainivox.cn' || url.username || url.password || url.search || url.hash || url.pathname !== `/editor/download/${filename}`) throw new Error('剪辑组件下载地址无效。');
  }
  return { productId: PRODUCT_ID, version: value.version, filename, urls, size: value.size, sha256: value.sha256.toLowerCase(), notes: typeof value.notes === 'string' ? value.notes.slice(0, 2000) : '' };
}

async function regularExecutable(filename, onOutdated, onVersion, { allowOutdated = false } = {}) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.length > 8192) return null;
  filename = await fs.realpath(filename).catch(() => filename);
  if (!EXECUTABLE_NAMES.some(name => name.toLowerCase() === path.basename(filename).toLowerCase())) return null;
  const info = await fs.lstat(filename).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size < 2) return null;
  const handle = await fs.open(filename, 'r');
  try { const signature = Buffer.alloc(2); await handle.read(signature, 0, 2, 0); if (signature.toString() !== 'MZ') return null; }
  finally { await handle.close(); }
  const resources = path.join(path.dirname(filename), 'resources');
  let metadata;
  for (const file of [path.join(resources, 'app.asar/package.json'), path.join(resources, 'app/package.json')]) {
    try { const content = await fs.readFile(file, 'utf8'); if (content.length < 16384) { metadata = JSON.parse(content); break; } } catch { /* Electron transparently reads app.asar; unpacked test fixtures use app/. */ }
  }
  if (!metadata && !process.versions.electron) {
    try { const asar = require('@electron/asar'); const content = asar.extractFile(path.join(resources, 'app.asar'), 'package.json').toString('utf8'); if (content.length < 16384) metadata = JSON.parse(content); } catch { /* A renamed unrelated executable is not an editor installation. */ }
  }
  if (metadata?.name !== 'bbtv-editor' || !versionPattern.test(metadata.version || '') || metadata.productName !== 'BBTV剪辑' && metadata.productId !== PRODUCT_ID) return null;
  onVersion?.(metadata.version);
  if (!isCompatibleVersion(metadata.version)) { onOutdated?.({ executable: filename, version: metadata.version }); if (!allowOutdated) return null; }
  return filename;
}

function installedEditorCandidates(env = process.env) {
  return [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean).flatMap(base => ['BBTV-Editor', 'BBTV剪辑'].flatMap(folder => EXECUTABLE_NAMES.map(name => path.join(base, folder, name))));
}

function executableFromRegistryCommand(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\r\n]/.test(value)) return '';
  const clean = value.trim(), match = /^"([^"]+\.exe)"(?:\s|,|$)/i.exec(clean) || /^(.+?\.exe)(?:\s+\/|,\s*-?\d+\s*$|$)/i.exec(clean);
  return match && path.win32.isAbsolute(match[1]) ? path.win32.normalize(match[1]) : '';
}

function editorPathsFromEvidence(evidence) {
  const result = [];
  for (const row of Array.isArray(evidence) ? evidence.slice(0, 128) : []) {
    if (!row || typeof row !== 'object') continue;
    if (row.kind === 'process' || row.kind === 'app-path') {
      const file = executableFromRegistryCommand(row.executable); if (file && EXECUTABLE_NAMES.some(name => name.toLowerCase() === path.win32.basename(file).toLowerCase())) result.push(file);
      continue;
    }
    if (!/^BBTV(?:[\s-]*Editor|剪辑)$/i.test(String(row.name || '').trim())) continue;
    const roots = [];
    if (typeof row.location === 'string' && row.location.length <= 8192 && path.win32.isAbsolute(row.location)) roots.push(row.location);
    for (const raw of [row.icon, row.uninstall]) {
      const file = executableFromRegistryCommand(raw) || (typeof raw === 'string' && /^"?([A-Za-z]:[\\/][^"\r\n]+?\.ico)"?(?:,-?\d+)?$/i.exec(raw.trim())?.[1]);
      if (file) roots.push(path.win32.dirname(file));
    }
    for (const root of roots) for (const name of EXECUTABLE_NAMES) result.push(path.win32.join(root, name));
  }
  return [...new Map(result.map(value => [value.toLowerCase(), value])).values()];
}

async function registeredEditorCandidates(env = process.env) {
  const result = [];
  for (const registration of env.LOCALAPPDATA ? ['install-registration.json', 'registration.json'].map(name => path.join(env.LOCALAPPDATA, 'BBTV-Editor', name)) : []) {
    const info = await fs.lstat(registration).catch(() => null);
    if (info?.isFile() && !info.isSymbolicLink() && info.size < 4096) {
      try { const value = JSON.parse(await fs.readFile(registration, 'utf8')); if (value.productId === PRODUCT_ID && versionPattern.test(value.version) && typeof value.executable === 'string' && path.isAbsolute(value.executable)) result.push(value.executable); } catch { /* A stale registration falls back to the actual installed records. */ }
    }
  }
  return result;
}

async function discoverInstalledEditorCandidates(env = process.env) {
  const result = await registeredEditorCandidates(env);
  if (process.platform !== 'win32') return result;
  const script = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$rows=@();$keys=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');foreach($item in (Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue|Where-Object{$_.DisplayName -match '^BBTV([ -]*Editor|剪辑)$'})){$rows+=@{kind='uninstall';name=$item.DisplayName;location=$item.InstallLocation;icon=$item.DisplayIcon;uninstall=$item.UninstallString}};foreach($base in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths')){foreach($name in @('BBTV-Editor.exe','BBTV剪辑.exe')){$item=Get-Item -LiteralPath ($base+'\\'+$name) -ErrorAction SilentlyContinue;if($item){$rows+=@{kind='app-path';executable=$item.GetValue('')}}}};foreach($item in (Get-CimInstance Win32_Process -ErrorAction SilentlyContinue|Where-Object{$_.Name -in @('BBTV-Editor.exe','BBTV剪辑.exe')})){$rows+=@{kind='process';executable=$item.ExecutablePath}};ConvertTo-Json -InputObject @($rows) -Compress";
  const response = await execute(path.join(env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout: 10000, maxBuffer: 128 * 1024, env });
  return [...new Set([...result, ...editorPathsFromEvidence(JSON.parse(response.stdout || '[]'))])];
}

function spawnDetached(filename, args, env, visible = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(filename, args, { shell: false, windowsHide: !visible, detached: true, stdio: 'ignore', env });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve({ pid: child.pid }); });
  });
}

function validateEditorSession(input) {
  if (!input || typeof input.url !== 'string' || input.url.length > 2048 || typeof input.token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(input.token)) throw new Error('剪辑会话无效，请从画布重新打开。');
  let url; try { url = new URL(input.url); } catch { throw new Error('剪辑会话地址无效。'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.hash || url.search || !/^\/(?:api\/editor|editor)\/[A-Za-z0-9/_-]+$/.test(url.pathname)) throw new Error('剪辑会话仅允许连接本机画布。');
  return { url: url.href, token: input.token };
}

function createEditorCompanion({ directory, env = process.env, fetcher = fetch, readManifest, candidates, discoverCandidates = candidates === undefined ? () => discoverInstalledEditorCandidates(env) : async () => [], inspectExecutable = regularExecutable, launchProcess = spawnDetached, onState, log, timeoutMs = 30000, checkUpdatesOnLaunch = false } = {}) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('剪辑组件目录必须为绝对路径。');
  let state = { phase: 'idle', productName: 'BBTV剪辑', installed: false, minimumVersion: MIN_EDITOR_VERSION, requiresUpdate: false, progress: 0, message: '' }, release = null, controller = null, executable = '', installer = '', work = null;
  const configFile = path.join(directory, 'executable.json'), downloads = path.join(directory, 'downloads');
  let discovered = [], discoveryAt = 0;
  let installedVersion = '', checkedAt = 0, checking = null;
  const requiredVersion = () => release?.version && release.version.localeCompare(MIN_EDITOR_VERSION, undefined, { numeric: true }) > 0 ? release.version : MIN_EDITOR_VERSION;
  const snapshot = () => ({ ...state });
  const update = patch => { state = { ...state, ...patch }; onState?.(snapshot()); };
  async function timedDownload(action, signal, request) {
    let timer, aborted;
    try {
      signal.throwIfAborted();
      return await Promise.race([action(), new Promise((_resolve, reject) => {
        aborted = () => reject(signal.reason || new Error('剪辑组件下载已取消。'));
        signal.addEventListener('abort', aborted, { once: true });
        timer = setTimeout(() => request.abort(new Error('剪辑组件下载连接超时，请重试。')), timeoutMs);
      })]);
    } finally { clearTimeout(timer); if (aborted) signal.removeEventListener('abort', aborted); }
  }
  async function locate() {
    let configured = '';
    const info = await fs.lstat(configFile).catch(() => null);
    if (info?.isFile() && !info.isSymbolicLink() && info.size < 4096) {
      try { const value = JSON.parse(await fs.readFile(configFile, 'utf8')); if (typeof value.executable === 'string') configured = value.executable; } catch { /* Re-discover a moved or incomplete installation. */ }
    }
    const known = [...new Set([executable, configured, ...await registeredEditorCandidates(env), ...(candidates || installedEditorCandidates(env)), ...discovered].filter(Boolean))];
    let outdatedVersion;
    const outdated = info => { if (!outdatedVersion || info.version.localeCompare(outdatedVersion, undefined, { numeric: true }) > 0) outdatedVersion = info.version; };
    const inspect = async candidate => {
      let version = '';
      const found = await inspectExecutable(candidate, outdated, value => { version = value; });
      if (found && version && version.localeCompare(requiredVersion(), undefined, { numeric: true }) < 0) { outdated({ version }); return null; }
      if (found) installedVersion = version;
      return found;
    };
    executable = '';
    for (const candidate of known) {
      const found = await inspect(candidate);
      if (found) { executable = found; break; }
    }
    if (!executable && Date.now() - discoveryAt > 5000) {
      discovered = await discoverCandidates().catch(error => { log?.append('editor-discovery-error', error.message); return []; }); discoveryAt = Date.now();
      for (const candidate of discovered) {
        if (known.includes(candidate)) continue;
        const found = await inspect(candidate);
        if (found) { executable = found; break; }
      }
    }
    update({ installed: Boolean(executable), requiresUpdate: !executable && Boolean(outdatedVersion), minimumVersion: requiredVersion(), currentVersion: executable ? installedVersion || undefined : outdatedVersion, ...(executable && !['checking','downloading','ready'].includes(state.phase) ? { phase: 'installed', message: '剪辑组件已安装' } : !executable && outdatedVersion && !['checking','downloading','ready','installing'].includes(state.phase) ? { phase: 'available', message: `已安装 BBTV剪辑 ${outdatedVersion}，请更新到 ${requiredVersion()} 或更新版本。` } : {}) });
    return executable;
  }
  async function preflight() {
    if (checkUpdatesOnLaunch && !controller && Date.now() - checkedAt > 5 * 60 * 1000) {
      if (!checking) checking = check().finally(() => { checkedAt = Date.now(); checking = null; });
      await checking;
    }
  }
  async function status() { await preflight(); await locate(); return snapshot(); }
  async function configure(filename) {
    if (controller) throw new Error('请先完成或取消剪辑组件下载。');
    let outdated;
    const found = typeof filename === 'string' && filename.length <= 8192 ? await inspectExecutable(filename, info => { outdated = info; }) : null;
    if (!found && !outdated) throw new Error('请选择已安装的 BBTV剪辑 程序。');
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${configFile}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify({ schemaVersion: 1, executable: filename }), { flag: 'wx', mode: 0o600 });
    try { await fs.rename(temporary, configFile); } finally { await fs.unlink(temporary).catch(() => undefined); }
    executable = found || ''; await locate(); return snapshot();
  }
  async function check() {
    if (controller) return snapshot();
    installer = '';
    update({ phase: 'checking', message: '正在检查剪辑组件' });
    try {
      await locate();
      if (readManifest) release = validateEditorManifest(await readManifest());
      else {
        const response = await fetcher(FEED, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) });
        if (!response.ok || Number(response.headers.get('content-length')) > 16384) throw new Error('剪辑组件暂时无法下载，请稍后重试。');
        const text = await response.text(); if (Buffer.byteLength(text) > 16384) throw new Error('剪辑组件清单过大。');
        release = validateEditorManifest(JSON.parse(text));
      }
      await locate();
      installer = '';
      const target = path.join(downloads, release.filename);
      try { await verifyFile(target); installer = target; } catch { /* Only a complete verified cache is ready to install. */ }
      update({ phase: installer ? 'ready' : executable ? 'installed' : 'available', version: release.version, progress: installer ? 100 : 0, total: release.size, message: installer ? '剪辑组件已下载，可以安装' : executable ? '剪辑组件已安装' : state.requiresUpdate ? `已安装 BBTV剪辑 ${state.currentVersion}，请在线更新到 ${release.version}。` : '可下载剪辑组件' });
    } catch (error) { update({ phase: executable ? 'installed' : 'error', message: executable ? '剪辑组件已安装' : error.message || '检查剪辑组件失败' }); }
    return snapshot();
  }
  async function verifyFile(filename) {
    if (!release) throw new Error('请先检查剪辑组件。');
    const info = await fs.lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== release.size) throw new Error('剪辑安装包大小不符，请重新下载。');
    const hash = createHash('sha256'), handle = await fs.open(filename, 'r'); let prefix = Buffer.alloc(0);
    try { for await (const chunk of handle.createReadStream({ autoClose: false })) { if (prefix.length < 2) prefix = Buffer.concat([prefix, chunk]).subarray(0, 2); hash.update(chunk); } }
    finally { await handle.close(); }
    if (prefix.toString() !== 'MZ' || hash.digest('hex') !== release.sha256) throw new Error('剪辑安装包校验失败，未运行安装包。');
  }
  async function download() {
    if (controller) return snapshot();
    if (!release) await check();
    if (!release) throw new Error(state.message || '请先检查剪辑组件。');
    const active = new AbortController(); controller = active; installer = '';
    update({ phase: 'downloading', progress: 0, received: 0, total: release.size, message: '正在下载剪辑组件' });
    work = (async () => {
      await fs.mkdir(downloads, { recursive: true });
      const target = path.join(downloads, release.filename), temporary = `${target}.${randomUUID()}.part`;
      let lastError;
      for (const url of release.urls) {
        let handle, reader, response; const request = new AbortController();
        try {
          active.signal.throwIfAborted();
          const free = await fs.statfs(downloads); if (free.bavail * free.bsize < release.size + 100 * 1024 ** 2) throw new Error('剪辑组件保存目录空间不足。');
          handle = await fs.open(temporary, 'wx', 0o600); const hash = createHash('sha256'); let received = 0, prefix = Buffer.alloc(0);
          const signal = AbortSignal.any([active.signal, request.signal]);
          response = await timedDownload(() => fetcher(url, { signal, redirect: 'error' }), signal, request);
          if (!response.ok || !response.body || response.status !== 200) throw new Error('剪辑组件下载失败。');
          const length = response.headers.get('content-length'); if (length !== null && Number(length) !== release.size) throw new Error('剪辑安装包大小不符。');
          reader = response.body.getReader();
          for (;;) {
            const result = await timedDownload(() => reader.read(), signal, request); active.signal.throwIfAborted(); if (result.done) break;
            const chunk = result.value; if (received + chunk.length > release.size) throw new Error('剪辑安装包超出清单大小。');
            let offset = 0;
            while (offset < chunk.length) { const result = await handle.write(chunk, offset, chunk.length - offset, received + offset); if (!result.bytesWritten) throw new Error('无法保存剪辑组件。'); offset += result.bytesWritten; }
            if (prefix.length < 2) prefix = Buffer.concat([prefix, chunk]).subarray(0, 2);
            hash.update(chunk); received += chunk.length; update({ received, progress: Math.min(99, Math.round(received / release.size * 100)) });
          }
          await handle.close(); handle = null;
          if (received !== release.size || prefix.toString() !== 'MZ' || hash.digest('hex') !== release.sha256) throw new Error('剪辑安装包校验失败，未运行安装包。');
          active.signal.throwIfAborted(); await fs.rename(temporary, target); installer = target;
          update({ phase: 'ready', progress: 100, message: '剪辑组件下载完成，可以安装' }); return;
        } catch (error) { lastError = error; }
        finally { request.abort(); await reader?.cancel().catch(() => undefined); await handle?.close().catch(() => undefined); await response?.body?.cancel().catch(() => undefined); await fs.unlink(temporary).catch(() => undefined); }
        if (active.signal.aborted) break;
      }
      throw lastError || new Error('剪辑组件下载失败。');
    })().catch(error => { update({ phase: active.signal.aborted ? 'available' : 'error', progress: 0, message: active.signal.aborted ? '已取消下载' : error.message || '剪辑组件下载失败' }); log?.append('editor-companion-error', state.message); }).finally(() => { if (controller === active) controller = null; });
    return snapshot();
  }
  async function install() {
    if (!installer || state.phase !== 'ready') throw new Error('请先下载剪辑组件。');
    try { await verifyFile(installer); await launchProcess(installer, [], { ...env }, true); update({ phase: 'installing', message: '请在安装窗口中完成 BBTV剪辑 安装' }); }
    catch (error) { update({ phase: 'error', message: error.message || '无法打开剪辑安装器' }); throw error; }
    return snapshot();
  }
  async function prepareInstall() {
    if (!installer || state.phase !== 'ready') throw new Error('请先下载剪辑组件。');
    await verifyFile(installer);
    return { filename: installer, version: release.version, sha256: release.sha256, bytes: release.size };
  }
  async function installationExecutables() {
    let configured = '';
    try { configured = JSON.parse(await fs.readFile(configFile, 'utf8')).executable || ''; } catch {}
    const known = [...new Set([executable, configured, ...await registeredEditorCandidates(env), ...(candidates || installedEditorCandidates(env)), ...discovered, ...await discoverCandidates().catch(() => [])].filter(Boolean))];
    const found = [];
    for (const candidate of known) {
      const verified = await regularExecutable(candidate, undefined, undefined, { allowOutdated: true });
      if (verified) found.push(verified);
    }
    return [...new Set(found)];
  }
  async function launch(input) {
    const session = validateEditorSession(input);
    await preflight();
    const selected = await locate();
    if (!selected) throw new Error(state.requiresUpdate ? `请先更新 BBTV剪辑至 ${requiredVersion()} 或更新版本。` : '请先安装或连接 BBTV剪辑。');
    const childEnv = { ...env, NODE_OPTIONS: '', BBTV_EDITOR_SESSION_URL: session.url, BBTV_EDITOR_SESSION_TOKEN: session.token };
    for (const key of ['ELECTRON_RUN_AS_NODE', 'BBTV_DESKTOP_USER_DATA_DIR', 'BBTV_LOCAL_DATA_DIR', 'BBTV_DESKTOP_RUNTIME', 'BBTV_DESKTOP_SERVER_ROOT', 'BBTV_DESKTOP_LAUNCH_ROOT', 'BBTV_COMFYUI_BASE_URL', 'BBTV_MODEL_WORKER_BROKER_DIR']) delete childEnv[key];
    await launchProcess(selected, ['--session-url', session.url], childEnv, true);
    update({ phase: 'installed', message: '已打开 BBTV剪辑' }); return snapshot();
  }
  return { snapshot, status, configure, check, download, cancel() { controller?.abort(); return snapshot(); }, prepareInstall, installationExecutables,
    installationScheduled() { update({ phase: 'installing', message: '已保存，正在关闭 BBTV 并准备安装剪辑器' }); return snapshot(); },
    installationCanceled() { update({ phase: 'ready', message: '已取消安装，当前工程继续保留' }); return snapshot(); },
    install, launch, waitForDownload: () => work || Promise.resolve() };
}

module.exports = { createEditorCompanion, validateEditorManifest, validateEditorSession, installedEditorCandidates, discoverInstalledEditorCandidates, editorPathsFromEvidence, executableFromRegistryCommand, regularExecutable, FEED, PRODUCT_ID, EXECUTABLE_NAMES, MIN_EDITOR_VERSION };
