'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Verified Windows installer update flow. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { releaseVersionParts: versionParts, compareReleaseVersions } = require('./release-version.cjs');
const FEED = 'https://bbtv.ainivox.cn/releases/latest.json';
function newer(a, b) {
  return compareReleaseVersions(a, b) === 1;
}
async function fetchInstaller(fetcher, url, options) {
  const initial = new URL(url);
  const github = initial.origin === 'https://github.com' && initial.pathname.startsWith('/BBAIGC/BBTV-AI-Canvas/releases/download/');
  const modelscope = initial.origin === 'https://modelscope.cn' && initial.pathname.startsWith('/models/BBAIGC/bbtv-releases/resolve/');
  let current = initial;
  for (let hops = 0; hops <= 5; hops++) {
    const response = await fetcher(current.href, { ...options, redirect: github || modelscope ? 'manual' : 'error' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) break;
    const next = new URL(location, current);
    if (next.protocol !== 'https:' || next.username || next.password) break;
    if (next.origin !== initial.origin && !(github && next.hostname === 'release-assets.githubusercontent.com')
      && !(modelscope && (next.hostname.endsWith('.modelscope.cn') || next.hostname.endsWith('.modelscope.net') || next.hostname.endsWith('.aliyuncs.com')))) break;
    current = next;
  }
  throw Error('更新下载线路跳转无效。');
}
async function rankedInstallerUrls(release, fetcher, signal) {
  const urls = [...new Set(release.urls)];
  const sampleBytes = 65536;
  if (urls.length < 2 || release.size <= sampleBytes) return urls;
  const samples = await Promise.all(urls.map(async url => {
    const started = performance.now();
    let response, reader;
    try {
      const probe = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
      response = await fetchInstaller(fetcher, url, { headers: { Range: 'bytes=0-65535' }, signal: probe });
      if (response.status !== 206 || response.headers.get('content-range') !== `bytes 0-65535/${release.size}` || !response.body) return { url, rate: 0 };
      reader = response.body.getReader();
      let count = 0;
      while (count < sampleBytes) {
        const chunk = await reader.read();
        if (chunk.done) break;
        count += chunk.value.length;
      }
      return { url, rate: count === sampleBytes ? count / Math.max(1, performance.now() - started) : 0 };
    } catch { return { url, rate: 0 }; }
    finally { if (reader) void reader.cancel().catch(() => {}); else void response?.body?.cancel().catch(() => {}); }
  }));
  signal.throwIfAborted();
  samples.sort((a, b) => b.rate - a.rate);
  const near = samples.filter(s => s.rate > 0 && s.rate >= samples[0].rate * .90);
  if (near.length > 1) {
    const index = Math.floor(Math.random() * near.length);
    [samples[0], samples[index]] = [samples[index], samples[0]];
  }
  return samples.map(s => s.url);
}
function validateManifest(value) {
  if (!value || !versionParts(value.version) || !Number.isSafeInteger(value.size) || value.size <= 0 || value.size > 2 * 1024 ** 3 || !/^[a-f\d]{64}$/i.test(value.sha256)) throw new Error('更新清单无效，请稍后重试。');
  const channel = value.channel === undefined ? 'release' : value.channel;
  if (!['release', 'local-test'].includes(channel)) throw new Error('更新发布渠道无效。');
  const edition = value.edition === undefined ? 'standard' : value.edition;
  if (!['standard', 'internal'].includes(edition)) throw new Error('更新版本类型无效。');
  const urls = value.urls || [value.url];
  if (!Array.isArray(urls) || !urls.length || urls.length > 4) throw new Error('更新下载地址无效。');
  for (const raw of urls) {
    const url = new URL(raw);
    const stem = edition === 'internal' ? 'BBTV-Internal-Setup' : 'BBTV-Setup';
    if (url.protocol !== 'https:' || url.username || url.password || !new RegExp(`/${stem}-${value.version.replace(/\./g, '\\.')}\\.exe$`).test(url.pathname)) throw new Error('更新安装包地址无效。');
  }
  const publishedAt = typeof value.publishedAt === 'string' && Number.isFinite(Date.parse(value.publishedAt)) ? new Date(value.publishedAt).toISOString() : undefined;
  return { version: value.version, channel, ...(edition === 'internal' ? { edition } : {}), urls, sha256: value.sha256.toLowerCase(), size: value.size, notes: typeof value.notes === 'string' ? value.notes.slice(0, 4000) : '', publishedAt };
}
async function cleanupDisabled(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const info = await fs.lstat(file).catch(() => null);
  return Boolean(info?.isFile() && !info.isSymbolicLink());
}
async function cleanupOldInstallers({ directories, currentVersion, installerFilename, log, cleanupDisabledFile }) {
  if (await cleanupDisabled(cleanupDisabledFile)) return [];
  const template = installerFilename('VERSION').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${template.replace('VERSION', '(\\d+\\.\\d+\\.\\d+)')}(?:\\.(?:sha256|blockmap|part)|\\.[a-f0-9-]{36}\\.part)?$`, 'i');
  const cleaned = [];
  for (const root of new Set(directories.filter(value => typeof value === 'string' && path.isAbsolute(value)).map(value => path.resolve(value)))) {
    if (await cleanupDisabled(path.join(root, 'cleanup-disabled.json'))) continue;
    const info = await fs.lstat(root).catch(() => null), resolved = await fs.realpath(root).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink() || !resolved || path.resolve(resolved).toLowerCase() !== root.toLowerCase()) continue;
    const names = await fs.readdir(root).catch(() => []);
    for (const name of names) {
      const match = pattern.exec(name); if (!match || !newer(currentVersion, match[1])) continue;
      const target = path.resolve(root, name); if (path.dirname(target).toLowerCase() !== root.toLowerCase()) continue;
      const file = await fs.lstat(target).catch(() => null); if (!file?.isFile() || file.isSymbolicLink()) continue;
      try { await fs.unlink(target); cleaned.push(target); } catch (error) { log?.append('update-cleanup', `${name}: ${error.code || error.message}`); }
    }
  }
  if (cleaned.length) log?.append('update-cleanup', `Removed ${cleaned.length} obsolete installer cache files.`);
  return cleaned;
}
function createAppUpdater({ directory, currentVersion, fetcher = fetch, feed = FEED, log, downloadTimeoutMs = 30000, slowWindowMs = 15000, slowBytesPerSecond = 256 * 1024, manifestValidator = validateManifest, installerFilename, installSourceFile, localTest = false, edition = 'standard', findStandardInstallation = async () => null, installationProbeIntervalMs = 5000 }) {
  if (!['standard', 'internal'].includes(edition)) throw new Error('Unsupported updater edition.');
  installerFilename ||= version => `${edition === 'internal' ? 'BBTV-Internal-Setup' : 'BBTV-Setup'}-${version}.exe`;
  let state = { phase: 'idle', currentVersion, ...(localTest ? { localTest: true } : {}), ...(edition === 'internal' ? { edition } : {}), processSessionId: randomUUID(), progress: 0, message: '' }, release = null, controller = null, installer = '';
  let installedStandard = null, probing = null, lastProbeAt = -Infinity;
  const targetEdition = () => release?.edition ?? 'standard';
  const targetInstallerFilename = version => targetEdition() === edition ? installerFilename(version) : `BBTV-Setup-${version}.exe`;
  const availableRelease = () => Boolean(release && (targetEdition() === edition || edition === 'internal' && targetEdition() === 'standard') && (release.channel ?? 'release') === 'release' && (newer(release.version, currentVersion) || (localTest || edition === 'internal' && targetEdition() === 'standard') && release.version === currentVersion) && !(edition === 'internal' && targetEdition() === 'standard' && installedStandard && !newer(release.version, installedStandard.version)));
  const installIntent = path.join(directory, 'install-intent.json');
  const installationReceipt = path.join(directory, 'formal-installation-completed.json');
  async function readIntent() {
    const info = await fs.lstat(installIntent).catch(() => null);
    return info?.isFile() && !info.isSymbolicLink() && info.size <= 16384 ? JSON.parse(await fs.readFile(installIntent, 'utf8')) : null;
  }
  async function refreshInstallation(force = false) {
    if (edition !== 'internal') return;
    if (probing) return probing;
    if (!force && Date.now() - lastProbeAt < installationProbeIntervalMs) return;
    lastProbeAt = Date.now();
    probing = (async () => {
      const found = await findStandardInstallation();
      installedStandard = found && versionParts(found.version) ? found : null;
      if (!installedStandard) return;
      const intent = await readIntent().catch(() => null);
      if (intent?.schema === 2 && intent.edition === 'internal' && intent.targetEdition === 'standard' && versionParts(intent.targetVersion) && /^[a-f0-9-]{36}$/.test(intent.id || '') && Number.isFinite(intent.createdAt) && Date.now() - intent.createdAt <= 30 * 86400000 && intent.targetVersion === installedStandard.version) {
        const receipt = { schema: 1, id: intent.id, installedVersion: installedStandard.version, installedEdition: 'standard' };
        const receiptInfo = await fs.lstat(installationReceipt).catch(() => null);
        const previous = receiptInfo?.isFile() && !receiptInfo.isSymbolicLink() && receiptInfo.size <= 16384 ? await fs.readFile(installationReceipt, 'utf8').catch(() => '') : '';
        if (previous !== JSON.stringify(receipt)) {
          const temporary = `${installationReceipt}.${randomUUID()}.tmp`;
          try { await fs.mkdir(directory, { recursive: true }); await fs.writeFile(temporary, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, installationReceipt); }
          finally { await fs.unlink(temporary).catch(() => undefined); }
        }
        update({ installedVersion: receipt.installedVersion, installedEdition: 'standard', installationId: receipt.id });
      }
      if (release && targetEdition() === 'standard' && !newer(release.version, installedStandard.version)) {
        controller?.abort(); installer = '';
        update({ phase: 'current', progress: 0, received: undefined, total: undefined, message: `正式版 v${installedStandard.version} 已安装` });
      }
    })().catch(error => log?.append('update-installation-probe', error.message)).finally(() => { probing = null; });
    return probing;
  }
  const startupInstallation = (async () => {
    const cleanupDirectories = [];
    try {
      const info = await fs.lstat(installIntent);
      const intent = info.isFile() && !info.isSymbolicLink() && info.size <= 16384 ? JSON.parse(await fs.readFile(installIntent, 'utf8')) : {};
      if (intent.schema === 1 && (intent.edition ?? 'standard') === edition && versionParts(intent.fromVersion) && versionParts(intent.targetVersion) && typeof intent.id === 'string' && /^[a-f0-9-]{36}$/.test(intent.id) && Number.isFinite(intent.createdAt) && Date.now() - intent.createdAt <= 30 * 86400000 && (newer(currentVersion, intent.fromVersion) || intent.fromLocalTest === true && !localTest && currentVersion === intent.fromVersion) && intent.targetVersion === currentVersion) {
        update({ installedVersion: currentVersion, installationId: intent.id }); cleanupDirectories.push(directory);
        if (typeof intent.installerPath === 'string' && path.isAbsolute(intent.installerPath) && path.basename(intent.installerPath) === installerFilename(intent.targetVersion)) cleanupDirectories.push(path.dirname(intent.installerPath));
      }
    } catch { /* An absent installation intent is an ordinary app launch. */ }
    try {
      if (typeof installSourceFile === 'string' && path.isAbsolute(installSourceFile)) {
        const marker = await fs.lstat(installSourceFile);
        if (marker.isFile() && !marker.isSymbolicLink() && marker.size <= 16384) {
          const bytes = await fs.readFile(installSourceFile), content = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString('utf16le') : bytes.toString('utf8');
          const version = /^Version=(\d+\.\d+\.\d+)\r?$/m.exec(content)?.[1], installerPath = /^InstallerPath=([^\r\n]+)\r?$/m.exec(content)?.[1];
          if (version === currentVersion && installerPath && path.isAbsolute(installerPath) && /\.exe$/i.test(installerPath)) {
            cleanupDirectories.push(directory, path.dirname(installerPath));
          }
        }
      }
    } catch { /* Manual installs made before source tracking have no marker. */ }
    if (cleanupDirectories.length) await cleanupOldInstallers({ directories: cleanupDirectories, currentVersion, installerFilename, log, cleanupDisabledFile: path.join(directory, 'cleanup-disabled.json') }).catch(error => log?.append('update-cleanup', error.message));
  })();
  const snapshot = () => ({ ...state });
  function update(patch) { state = { ...state, ...patch }; }
  async function refreshState() { await startupInstallation; await refreshInstallation(); return snapshot(); }
  async function check() {
    await startupInstallation;
    await refreshInstallation(true);
    if (['checking', 'downloading', 'ready'].includes(state.phase)) return snapshot();
    update({ phase: 'checking', message: '正在检查更新' });
    try {
      const response = await fetcher(feed, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (!response.ok || Number(response.headers.get('content-length')) > 65536) throw new Error('暂时无法检查更新，请稍后重试。');
      const raw = await response.text(); if (Buffer.byteLength(raw) > 65536) throw new Error('更新清单过大。');
      release = manifestValidator(JSON.parse(raw));
      const available = availableRelease();
      update({ phase: available ? 'available' : 'current', version: release.version, targetEdition: targetEdition(), ...(edition === 'internal' && targetEdition() === 'standard' ? { localTest: true } : {}), notes: release.notes, publishedAt: release.publishedAt, message: available ? `发现新版本 v${release.version}` : edition === 'internal' && targetEdition() === 'standard' && installedStandard && !newer(release.version, installedStandard.version) ? `正式版 v${installedStandard.version} 已安装` : '已是最新版本', progress: 0 });
      log?.append('update-check', `${currentVersion} -> ${release.version}`);
      if (available) {
        const cached = path.join(directory, targetInstallerFilename(release.version));
        try {
          await verifyFile(cached); installer = cached;
          update({ phase: 'ready', progress: 100, message: '已下载并校验，可以安装更新' });
        } catch { /* Missing or changed cache can be downloaded again. */ }
      }
    } catch (error) { update({ phase: 'error', message: error.message || '检查更新失败' }); log?.append('update-check-error', state.message); }
    return snapshot();
  }
  async function download() {
    await refreshInstallation(true);
    if (!availableRelease()) throw new Error('请先检查可用更新。');
    if (controller) return snapshot();
    controller = new AbortController(); installer = '';
    update({ phase: 'downloading', progress: 0, received: 0, total: release.size, message: '正在下载更新' });
    const active = controller;
    try { await fs.mkdir(directory, { recursive: true }); }
    catch (error) { controller = null; update({ phase: 'error', message: error.message || '无法创建更新目录', progress: 0 }); return snapshot(); }
    const target = path.join(directory, targetInstallerFilename(release.version)), temporary = `${target}.${randomUUID()}.part`;
    void (async () => {
      let lastError, handle;
      let received = 0, hash = createHash('sha256'), prefixBytes = 0;
      const signature = Buffer.alloc(2);
      try {
        const free = await fs.statfs(directory); if (free.bavail * free.bsize < release.size + 100 * 1024 ** 2) throw new Error('更新保存目录空间不足。');
        const urls = await rankedInstallerUrls(release, fetcher, active.signal);
        const deferredSlowMirrors = new Set();
        handle = await fs.open(temporary, 'wx', 0o600);
        for (const [index, url] of urls.entries()) {
          const hasAlternative = index + 1 < urls.length;
          let resumedFromAnotherMirror = received > 0;
          try {
            active.signal.throwIfAborted();
            for (let attempt = 0; attempt < 3; attempt++) {
              const request = new AbortController(), signal = AbortSignal.any([active.signal, request.signal]);
              let reader, response, retryable = true;
              try {
                active.signal.throwIfAborted();
                // Versioned installers are immutable; use the same cache semantics as the website download.
                response = await withDownloadTimeout(async () => {
                  const headers = received ? { Range: `bytes=${received}-` } : {};
                  signal.throwIfAborted();
                  const result = await fetchInstaller(fetcher, url, { signal, headers });
                  // A fetch implementation may resolve after our timeout won the race. Release that orphaned body.
                  if (signal.aborted) { void result.body?.cancel().catch(() => undefined); signal.throwIfAborted(); }
                  return result;
                }, signal, request);
                retryable = false;
                if (!response.ok || !response.body) throw new Error(`下载失败（${response.status}），正在尝试备用源。`);
                if (received && response.status === 200) {
                  // A server may ignore Range. Start a clean file instead of appending a full response.
                  await handle.truncate(0); received = 0; hash = createHash('sha256'); prefixBytes = 0; signature.fill(0);
                  resumedFromAnotherMirror = false;
                  update({ received: 0, progress: 0 });
                }
                if (response.status !== 200 && response.status !== 206 || response.status === 206 && (!received || response.headers.get('content-range') !== `bytes ${received}-${release.size - 1}/${release.size}`)) throw new Error('更新续传范围无效。');
                const length = response.headers.get('content-length');
                if (length !== null && Number(length) !== release.size - received) throw new Error('安装包大小不符。');
                update({ message: '正在下载更新' });
                reader = response.body.getReader();
                let sampleStarted = performance.now(), sampleOffset = received;
                while (true) {
                  retryable = true;
                  const { done, value: chunk } = await withDownloadTimeout(() => reader.read(), signal, request);
                  active.signal.throwIfAborted();
                  if (done) break;
                  retryable = false;
                  if (received + chunk.length > release.size) throw new Error('安装包大小超出清单。');
                  let written = 0;
                  while (written < chunk.length) { const result = await handle.write(chunk, written, chunk.length - written, received + written); if (!result.bytesWritten) throw new Error('无法保存更新文件。'); written += result.bytesWritten; }
                  if (prefixBytes < 2) { const count = Math.min(2 - prefixBytes, chunk.length); Buffer.from(chunk).copy(signature, prefixBytes, 0, count); prefixBytes += count; }
                  hash.update(chunk); received += chunk.length;
                  update({ received, progress: Math.min(99, Math.round(received / release.size * 100)) });
                  const now = performance.now(), elapsed = now - sampleStarted;
                  if (hasAlternative && received < release.size && elapsed >= slowWindowMs && !deferredSlowMirrors.has(url)) {
                    if ((received - sampleOffset) * 1000 < slowBytesPerSecond * elapsed) {
                      // Retain the working, slow mirror in case every alternative is unavailable.
                      deferredSlowMirrors.add(url);
                      urls.push(url);
                      throw new Error('更新下载持续低速，正在切换线路。');
                    }
                    sampleStarted = now;
                    sampleOffset = received;
                  }
                }
                if (received !== release.size) { retryable = true; throw new Error('更新下载中断，正在重试。'); }
                break;
              } catch (error) {
                // The final read can fail after every expected byte has already arrived; SHA still decides validity.
                if (received === release.size && retryable && !active.signal.aborted) break;
                if (active.signal.aborted || hasAlternative || !retryable || attempt === 2) throw error;
                log?.append('update-download-retry', `${release.version}: ${received}/${release.size} (${error.message})`);
                update({ message: '连接中断，正在重试下载' });
              } finally {
                request.abort();
                if (reader) void reader.cancel().catch(() => undefined);
                else if (response?.body) void response.body.cancel().catch(() => undefined);
              }
            }
            active.signal.throwIfAborted();
            if (received !== release.size || hash.digest('hex') !== release.sha256 || signature.toString() !== 'MZ') {
              await handle.truncate(0); received = 0; hash = createHash('sha256'); prefixBytes = 0; signature.fill(0);
              // A bad prefix from the previous mirror must not rule out this source's full file.
              if (resumedFromAnotherMirror) urls.splice(index + 1, 0, url);
              throw new Error('更新文件校验失败，未运行安装包。');
            }
            await handle.close(); handle = null;
            await fs.rm(target, { force: true });
            await fs.rename(temporary, target); active.signal.throwIfAborted(); installer = target;
            update({ phase: 'ready', progress: 100, message: '下载完成，可以安装更新' }); log?.append('update-ready', release.version); return;
          } catch (error) {
            lastError = error;
            if (index + 1 < urls.length && !active.signal.aborted) {
              log?.append('update-download-failover', `${release.version}: ${received}/${release.size} (${error.message})`);
              update({ message: '正在切换更新下载线路' });
            }
          }
          if (active.signal.aborted || !handle) break;
        }
      } catch (error) { lastError = error; }
      finally { await handle?.close().catch(() => undefined); await fs.unlink(temporary).catch(() => undefined); }
      if (state.phase === 'current' && !availableRelease()) return;
      update({ phase: active.signal.aborted ? 'available' : 'error', message: active.signal.aborted ? '已取消下载' : lastError?.message || '更新下载失败', progress: 0 });
      log?.append('update-download', state.message);
    })().catch(error => { update({ phase: 'error', message: error.message }); }).finally(() => { if (controller === active) controller = null; });
    return snapshot();
  }
  async function withDownloadTimeout(action, signal, request) {
    let timer, onAbort;
    try {
      signal.throwIfAborted();
      return await Promise.race([
        action(),
        new Promise((resolve, reject) => {
          onAbort = () => reject(signal.reason || new Error('已取消下载'));
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
          timer = setTimeout(() => request.abort(new Error('更新下载连接超时，正在重试。')), downloadTimeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); if (onAbort) signal.removeEventListener('abort', onAbort); }
  }
  async function verifyFile(filename) {
    const info = await fs.stat(filename); if (!info.isFile() || info.size !== release.size) throw new Error('更新文件已变化，请重新下载。');
    const handle = await fs.open(filename, 'r');
    try {
      const hash = createHash('sha256'), signature = Buffer.alloc(2); let prefixBytes = 0;
      for await (const chunk of handle.createReadStream({ autoClose: false })) { if (prefixBytes < 2) { const count = Math.min(2 - prefixBytes, chunk.length); chunk.copy(signature, prefixBytes, 0, count); prefixBytes += count; } hash.update(chunk); }
      if (hash.digest('hex') !== release.sha256 || signature.toString() !== 'MZ') throw new Error('安装前校验失败，请重新下载。');
    } finally { await handle.close(); }
  }
  async function verifiedInstaller() {
    if (!installer || state.phase !== 'ready') throw new Error('请先完成更新下载。');
    try { await verifyFile(installer); return installer; }
    catch (error) { installer = ''; update({ phase: 'error', progress: 0, message: error.message || '安装包校验失败，请重新下载。' }); throw error; }
  }
  async function prepareInstall() {
    await refreshInstallation(true);
    const filename = await verifiedInstaller();
    const temporary = `${installIntent}.${randomUUID()}.tmp`;
    try { await fs.writeFile(temporary, JSON.stringify({ schema: targetEdition() === edition ? 1 : 2, id: randomUUID(), ...(edition === 'internal' ? { edition } : {}), ...(targetEdition() !== edition ? { targetEdition: targetEdition() } : {}), fromVersion: currentVersion, ...(localTest ? { fromLocalTest: true } : {}), targetVersion: release.version, installerPath: filename, sha256: release.sha256, createdAt: Date.now() }), { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, installIntent); }
    finally { await fs.unlink(temporary).catch(() => undefined); }
    return filename;
  }
  return { snapshot, refreshState, check, download, cancel() { controller?.abort(); return snapshot(); }, verifiedInstaller, prepareInstall };
}
module.exports = { createAppUpdater, validateManifest, newer, FEED, cleanupOldInstallers };
