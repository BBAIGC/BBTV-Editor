'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Official companion updates reuse verified desktop downloads. */
const fs = require('node:fs/promises');
const path = require('node:path');
const FEED = 'https://bbtv.ainivox.cn/editor/latest.json';
const newer = (left, right) => /^\d+\.\d+\.\d+$/.test(left || '') && left.localeCompare(right, undefined, { numeric: true }) > 0;

function createEditorUpdates({ directory, currentVersion, createUpdater, validateManifest, fetcher = fetch, showDialog, requestClose, launchInstaller, intervalMs = 6 * 60 * 60 * 1000, installSourceFile }) {
  const updater = createUpdater({ directory, currentVersion, fetcher, feed: FEED, installSourceFile, manifestValidator: value => {
    const release = validateManifest(value);
    if (value.signing?.status !== 'Valid' && !(value.signing?.status === 'NotSigned' && value.signing.unsignedReleaseExceptionVersion === release.version)) throw new Error('剪辑更新签名或版本授权无效。');
    return release;
  }, installerFilename: version => `BBTV-Editor-Setup-${version}.exe` });
  let timer, watcher, checking = false, prompting = false, installRequested = false, lastNotice = '', disposed = false;
  const noticeFile = path.join(directory, 'last-notice.json');
  const loaded = fs.readFile(noticeFile, 'utf8').then(text => { const value = JSON.parse(text); if (typeof value.version === 'string') lastNotice = value.version; }).catch(() => {});
  async function remember(version) { lastNotice = version; await fs.mkdir(directory, { recursive: true }); await fs.writeFile(noticeFile, JSON.stringify({ version })); }
  async function offerInstall() {
    if (prompting || disposed || updater.snapshot().phase !== 'ready') return;
    prompting = true;
    try {
      const state = updater.snapshot();
      const result = await showDialog({ type: 'info', title: 'BBTV剪辑台', message: `v${state.version} 已下载并校验`, detail: '关闭剪辑后安装更新。未保存的工程会先显示保存提示，取消关闭后可继续编辑。', buttons: ['关闭剪辑并安装', '稍后'], defaultId: 0, cancelId: 1, noLink: true });
      if (result.response === 0) { installRequested = true; await requestClose(); }
    } finally { prompting = false; }
  }
  function watchDownload() {
    if (watcher) clearInterval(watcher);
    watcher = setInterval(() => {
      const state = updater.snapshot();
      if (state.phase === 'downloading') return;
      clearInterval(watcher); watcher = undefined;
      if (state.phase === 'ready') void offerInstall().catch(() => {});
      else if (state.phase === 'error') void showDialog({ type: 'error', title: 'BBTV剪辑台', message: '更新下载失败', detail: state.message, buttons: ['知道了'] });
    }, 400);
    watcher.unref?.();
  }
  async function check(manual = false) {
    if (disposed || checking || prompting) return;
    checking = true;
    try {
      await loaded;
      const previous = updater.snapshot();
      if (previous.phase === 'downloading') { if (manual) await showDialog({ type: 'info', title: 'BBTV剪辑台', message: `正在下载更新 ${previous.progress}%`, buttons: ['知道了'] }); return; }
      const state = previous.phase === 'ready' ? previous : await updater.check();
      if (state.phase === 'error') { if (manual) await showDialog({ type: 'error', title: 'BBTV剪辑台', message: '暂时无法检查更新', detail: state.message, buttons: ['知道了'] }); return; }
      if (!newer(state.version, currentVersion)) { if (manual) await showDialog({ type: 'info', title: 'BBTV剪辑台', message: `当前已是最新版本 v${currentVersion}`, buttons: ['知道了'] }); return; }
      if (!manual && lastNotice === state.version) return;
      await remember(state.version);
      if (state.phase === 'ready') { await offerInstall(); return; }
      prompting = true;
      const choice = await showDialog({ type: 'info', title: 'BBTV剪辑台', message: `发现新版本 v${state.version}`, detail: state.notes || `当前版本 v${currentVersion}`, buttons: ['下载更新', '稍后'], defaultId: 0, cancelId: 1, noLink: true });
      prompting = false;
      if (choice.response === 0) { await updater.download(); watchDownload(); }
    } catch (error) {
      if (manual && !disposed) await showDialog({ type: 'error', title: 'BBTV剪辑台', message: '更新操作失败', detail: error.message, buttons: ['知道了'] });
    } finally { checking = false; prompting = false; }
  }
  return {
    async check(manual = false) { await check(manual); return updater.snapshot(); },
    start() { timer = setInterval(() => void check(), intervalMs); timer.unref?.(); void check(); },
    async installAfterClose() { if (!installRequested) return false; const filename = await updater.prepareInstall(); await launchInstaller(filename); installRequested = false; return true; },
    get installRequested() { return installRequested; },
    cancelInstall() { installRequested = false; },
    snapshot: updater.snapshot,
    dispose() { disposed = true; clearInterval(timer); clearInterval(watcher); updater.cancel(); },
  };
}
module.exports = { createEditorUpdates, FEED };
