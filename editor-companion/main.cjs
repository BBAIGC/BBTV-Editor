'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Sandboxed, independent Electron editor client. */
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, screen, shell, dialog } = require('electron');
const { createEditorFullscreenController } = app.isPackaged ? require(path.join(process.resourcesPath, 'editor-fullscreen.cjs')) : require('../desktop/editor-fullscreen.cjs');
const { createStandaloneHost } = require('./standalone-host.cjs');
const { createEditorWindowState } = require('./window-state.cjs');
const { createNativeEditorBridge } = require('./native-editor.cjs');
const { focusCanvas } = require('./focus-canvas.cjs');
const { createEditorUpdates } = require('./updates.cjs');
const { createAppUpdater } = app.isPackaged ? require(path.join(process.resourcesPath, 'desktop/app-updates.cjs')) : require('../desktop/app-updates.cjs');
const { validateEditorManifest } = app.isPackaged ? require(path.join(process.resourcesPath, 'desktop/editor-companion.cjs')) : require('../desktop/editor-companion.cjs');
const { registerEditorInstallation } = app.isPackaged ? require(path.join(process.resourcesPath, 'desktop/editor-host-discovery.cjs')) : require('../desktop/editor-host-discovery.cjs');

const PRODUCT = 'BBTV剪辑台', pages = new Map();
app.setName(PRODUCT);
const customProfile = process.env.BBTV_EDITOR_USER_DATA_DIR;
app.setPath('userData', customProfile && path.isAbsolute(customProfile) ? customProfile : path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'BBTV-Editor'));
const startupToken = process.env.BBTV_EDITOR_SESSION_TOKEN;
delete process.env.BBTV_EDITOR_SESSION_TOKEN; delete process.env.BBTV_EDITOR_SESSION_URL;

function parseSession(argv, token) {
  const flags = argv.reduce((found, value, index) => value === '--session-url' ? [...found, argv[index + 1]] : found, []);
  if (!flags.length && !token) return null;
  if (flags.length !== 1 || typeof flags[0] !== 'string' || typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error('剪辑会话无效，请从画布重新打开。');
  const url = new URL(flags[0]), match = /^\/editor\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i.exec(url.pathname);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash || !match) throw new Error('剪辑仅允许连接本机画布。');
  return { url: url.href, origin: url.origin, sessionId: match[1], token };
}
let firstSession = null, startupError = '';
try { firstSession = parseSession(process.argv, startupToken); } catch (error) { startupError = error.message; }
const ownsInstance = app.requestSingleInstanceLock({ session: firstSession });
if (!ownsInstance) app.quit();
let standaloneHost, windowState, nativeEditor, editorUpdates, shuttingDown = false, quitAllowed = false;
const nativeSessions = new Set();

async function openEditor(session) {
  if (startupError) return createWindow(session);
  if (!nativeEditor.available()) {
    if (!app.isPackaged) return createWindow(session);
    return createWindow(session, '完整剪辑组件缺失，请重新安装 BBTV剪辑台。');
  }
  const key = session?.url || 'standalone'; nativeSessions.add(key);
  try {
    const opened = session ? await nativeEditor.open({ url: session.url, token: session.token }) : await nativeEditor.openStandalone({ origin: await standaloneHost.start() });
    if (opened?.closed?.then) void opened.closed.finally(() => { nativeSessions.delete(key); if (!nativeSessions.size && !pages.size) app.quit(); });
    return opened;
  } catch (error) {
    nativeSessions.delete(key); return createWindow(session, `无法打开完整剪辑：${error.message}`);
  }
}

function trustedPage(event, allowStatus = false) {
  const state = pages.get(event.sender.id);
  if (!state || state.window.isDestroyed() || event.senderFrame !== event.sender.mainFrame) throw new Error('剪辑窗口来源无效。');
  if (state.session && event.senderFrame.url === state.session.url) return state;
  if (state.localURL && event.senderFrame.url === state.localURL) return state;
  if (allowStatus && event.senderFrame.url === state.statusURL) return state;
  throw new Error('请从可信剪辑窗口执行此操作。');
}
async function requestClose(state) {
  if (state.closing || state.window.isDestroyed()) return;
  state.closing = true;
  try {
    let allowed = true;
    if ((state.session && state.window.webContents.getURL() === state.session.url) || state.localURL && state.window.webContents.getURL() === state.localURL) {
      allowed = await Promise.race([
        state.window.webContents.executeJavaScript(`(async()=>{const pending=[];const detail={waitUntil:promise=>pending.push(Promise.resolve(promise))};const event=new CustomEvent('bbtv:before-editor-close',{cancelable:true,detail});if(!window.dispatchEvent(event))return false;const settled=await Promise.allSettled(pending);return settled.every(value=>value.status==='fulfilled'&&value.value!==false);})()`, true),
        new Promise(resolve => { const timer = setTimeout(() => resolve(false), 30000); timer.unref(); }),
      ]);
    }
    if (allowed && !state.window.isDestroyed()) { state.rememberWindow(); windowState.flush(); state.allowClose = true; state.window.close(); }
  } catch { /* The editor stays open if its pending save could not be confirmed. */ }
  finally { state.closing = false; }
}
async function showStatus(state, message) {
  if (state.window.isDestroyed()) return;
  state.message = message;
  state.statusURL = pathToFileURL(path.join(__dirname, 'status.html')).href;
  await state.window.loadFile(path.join(__dirname, 'status.html')).catch(() => undefined);
}
async function loadSession(state) {
  if (!state.session) {
    if (startupError) return showStatus(state, startupError);
    try { const origin = await standaloneHost.start(); state.localURL = origin + '/editor'; await state.window.loadURL(state.localURL); }
    catch (error) { await showStatus(state, `剪辑服务启动失败：${error.message}`); }
    return;
  }
  try { await state.window.loadURL(state.session.url); }
  catch { await showStatus(state, '暂时无法连接主画布。打开 BBTV 后重试。'); }
}
function createWindow(session, nativeError = '') {
  for (const state of pages.values()) if (session && state.session?.sessionId === session.sessionId && state.session.origin === session.origin) { if (state.window.isMinimized()) state.window.restore(); state.window.show(); state.window.focus(); return state; }
  const saved = windowState.load();
  const window = new BrowserWindow({ ...saved.bounds, minWidth: 760, minHeight: 520, title: PRODUCT, backgroundColor: '#151517', icon: path.join(__dirname, 'assets', 'icon.ico'), frame: false, show: false, autoHideMenuBar: true, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, spellcheck: false, backgroundThrottling: false } });
  const state = { window, contentsId: window.webContents.id, session, localURL: '', message: '', statusURL: '', nativeError, closing: false, allowClose: false, fullscreen: createEditorFullscreenController(() => window), windowedBounds: saved.bounds, mode: saved.maximized ? 'maximized' : 'windowed', modeBeforeFullscreen: null, modeRevision: 0, rememberWindow: null };
  const rememberWindow = () => {
    if (window.isDestroyed() || window.isFullScreen() || window.isMinimized() || ['fullscreen', 'transition'].includes(state.mode)) return;
    if (!window.isMaximized()) state.windowedBounds = window.getBounds();
    windowState.remember(state.windowedBounds, window.isMaximized());
  };
  state.rememberWindow = rememberWindow;
  window.on('move', rememberWindow); window.on('resize', rememberWindow);
  window.on('maximize', () => { if (state.mode !== 'fullscreen' && state.mode !== 'transition') { state.mode = 'maximized'; rememberWindow(); } });
  window.on('unmaximize', () => { if (state.mode !== 'fullscreen' && state.mode !== 'transition') { state.mode = 'windowed'; rememberWindow(); } });
  pages.set(window.webContents.id, state);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (url !== state.session?.url && url !== state.localURL && url !== state.statusURL) event.preventDefault(); });
  window.webContents.on('will-redirect', (event, url) => { if (url !== state.session?.url && url !== state.localURL) event.preventDefault(); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('page-title-updated', event => { event.preventDefault(); if (!window.isDestroyed()) window.setTitle(PRODUCT); });
  window.once('ready-to-show', () => { if (state.mode === 'maximized') window.maximize(); window.show(); });
  window.on('close', event => { if (!state.allowClose) { event.preventDefault(); void requestClose(state); } });
  window.on('closed', () => { state.fullscreen.release(); pages.delete(state.contentsId); });
  window.webContents.on('render-process-gone', () => state.fullscreen.release());
  if (nativeError) void showStatus(state, nativeError); else void loadSession(state); return state;
}
ipcMain.handle('bbtv-editor:session', event => { const state = trustedPage(event); if (!state.session) throw new Error('当前为独立剪辑工程。'); return { sessionId: state.session.sessionId, token: state.session.token }; });
ipcMain.handle('bbtv-editor:status', event => { const state = trustedPage(event, true); return { productName: PRODUCT, version: app.getVersion(), message: state.message, canRetry: true }; });
ipcMain.handle('bbtv-editor:window-state', event => { const state = trustedPage(event, true), { window } = state; return { fullscreen: window.isFullScreen(), maximized: window.isMaximized() || state.mode === 'maximized' }; });
ipcMain.handle('bbtv-editor:retry', async event => { const state = trustedPage(event, true); if (state.nativeError) { const opened = await openEditor(state.session); if (opened !== state && !state.window.isDestroyed()) { state.allowClose = true; state.window.close(); } } else await loadSession(state); return true; });
ipcMain.handle('bbtv-editor:source', async event => { trustedPage(event, true); const source = app.isPackaged ? path.join(process.resourcesPath, 'source/BBTV-Editor-source.zip') : path.join(__dirname, '../editor-native/concat'); const error = await shell.openPath(source); if (error) throw new Error('无法打开随包源码：' + error); return true; });
ipcMain.handle('bbtv-editor:fullscreen', (event, request) => {
  const state = trustedPage(event);
  if (request?.active === true) { state.modeRevision++; if (state.mode !== 'fullscreen') state.modeBeforeFullscreen = state.mode; if (state.mode === 'windowed') state.windowedBounds = state.window.getBounds(); state.mode = 'fullscreen'; }
  const result = state.fullscreen.set(request);
  if (request?.active === false && !result.active && state.mode === 'fullscreen') { state.mode = state.modeBeforeFullscreen || 'windowed'; state.modeBeforeFullscreen = null; }
  return result;
});
async function restoreEditorWindow(state) {
  const window = state.window, revision = ++state.modeRevision;
  state.mode = 'transition'; state.fullscreen.release();
  if (window.isFullScreen()) window.setFullScreen(false);
  for (let attempt = 0; attempt < 40 && !window.isDestroyed() && window.isFullScreen(); attempt++) await new Promise(resolve => setTimeout(resolve, 25));
  if (window.isDestroyed() || revision !== state.modeRevision) return false;
  if (window.isFullScreen()) throw new Error('剪辑窗口暂时无法还原。');
  if (window.isMaximized()) window.unmaximize();
  for (let attempt = 0; attempt < 40 && !window.isDestroyed() && window.isMaximized(); attempt++) await new Promise(resolve => setTimeout(resolve, 25));
  if (window.isDestroyed() || revision !== state.modeRevision) return false;
  const work = screen.getDisplayMatching(window.getBounds()).workArea;
  const saved = state.windowedBounds, width = Math.min(work.width, saved?.width || 1024), height = Math.min(work.height, saved?.height || 680);
  const bounds = { width, height, x: saved ? Math.max(work.x, Math.min(work.x + work.width - width, saved.x)) : Math.round(work.x + (work.width - width) / 2), y: saved ? Math.max(work.y, Math.min(work.y + work.height - height, saved.y)) : Math.round(work.y + (work.height - height) / 2) };
  window.setBounds(bounds);
  for (let attempt = 0; attempt < 40 && !window.isDestroyed(); attempt++) { const actual = window.getBounds(); if (actual.width === width && actual.height === height) break; await new Promise(resolve => setTimeout(resolve, 25)); }
  if (window.isDestroyed() || revision !== state.modeRevision) return false;
  state.windowedBounds = bounds; state.mode = 'windowed'; window.show(); state.rememberWindow();
  return true;
}
ipcMain.handle('bbtv-editor:window-action', async (event, action) => {
  const state = trustedPage(event, true), window = state.window;
  if (action === 'close') { void requestClose(state); return true; }
  if (action === 'windowed') return restoreEditorWindow(state);
  if (action === 'minimize') window.minimize();
  else if (action === 'maximize') { if (window.isMaximized()) return restoreEditorWindow(state); state.modeRevision++; state.mode = 'maximized'; window.maximize(); }
  else throw new Error('剪辑窗口操作无效。');
  return true;
});
app.on('second-instance', (_event, _argv, _directory, data) => {
  try { if (data?.session) void openEditor(parseSession(['--session-url', data.session.url], data.session.token)); else { const manual = [...pages.values()].find(state => !state.session); if (manual) { if (manual.window.isMinimized()) manual.window.restore(); manual.window.show(); manual.window.focus(); } else void openEditor(null); } } catch { /* Invalid second-instance data does not affect existing sessions. */ }
});
app.on('window-all-closed', () => { if (!nativeSessions.size) app.quit(); });
app.on('before-quit', event => {
  if (quitAllowed) return;
  event.preventDefault(); if (shuttingDown) return; shuttingDown = true;
  void (async () => {
    await Promise.all([...pages.values()].map(state => requestClose(state)));
    for (let attempt = 0; pages.size && attempt < 40 && [...pages.values()].every(state => state.allowClose); attempt++) await new Promise(resolve => setTimeout(resolve, 25));
    if (pages.size || nativeSessions.size) { shuttingDown = false; return; }
    // Release the owned web/model workers before opening Setup so its running
    // process check does not race the editor's own shutdown.
    await standaloneHost?.stop();
    try { await editorUpdates?.installAfterClose(); }
    catch (error) { shuttingDown = false; await dialog.showMessageBox({ type: 'error', title: PRODUCT, message: '无法启动更新安装', detail: error.message, buttons: ['知道了'] }); void openEditor(null); return; }
    editorUpdates?.dispose(); quitAllowed = true; app.quit();
  })().catch(() => { shuttingDown = false; });
});
if (ownsInstance) app.whenReady().then(async () => {
  standaloneHost = createStandaloneHost({ app });
  windowState = createEditorWindowState({ directory: app.getPath('userData'), screen });
  nativeEditor = createNativeEditorBridge({
    executable: app.isPackaged ? path.join(process.resourcesPath, 'editor-native/BBTV-Editor.exe') : process.env.BBTV_NATIVE_EDITOR_EXECUTABLE || path.join(__dirname, '../output/builds', require('../package.json').version, 'editor-native/package/BBTV-Editor.exe'),
    directory: path.join(app.getPath('userData'), 'native-editor'),
    env: { ...process.env, BBTV_EDITOR_VERSION: app.getVersion() },
    getLocalOrigin: () => standaloneHost.start(),
    onCheckUpdates: () => editorUpdates?.check(true),
    onCloseCanceled: () => editorUpdates?.cancelInstall(),
    onProcess: request => createWindow(parseSession(['--session-url', request.url], request.token)),
    onFocusCanvas: () => focusCanvas(),
    onSelectCanvas: async ({ canvases }) => {
      if (!Array.isArray(canvases) || !canvases.length) return null;
      const choices = canvases.slice(0, 10), selection = await dialog.showMessageBox({ type: 'question', title: PRODUCT, message: '选择接收剪辑结果的画布', buttons: [...choices.map(canvas => String(canvas.title || '未命名画布').slice(0, 80)), '取消'], cancelId: choices.length, defaultId: 0, noLink: true });
      return choices[selection.response]?.id || null;
    },
    onNotice: message => dialog.showMessageBox({ type: 'info', title: PRODUCT, message: typeof message === 'string' ? message : message?.message || '剪辑工程已保存在本机。', buttons: ['知道了'] }),
  });
  editorUpdates = createEditorUpdates({
    directory: path.join(app.getPath('userData'), 'updates'), currentVersion: app.getVersion(), installSourceFile: app.isPackaged ? path.join(path.dirname(app.getPath('exe')), 'bbtv-install-source.ini') : undefined,
    createUpdater: createAppUpdater, validateManifest: validateEditorManifest, fetcher: require('electron').net.fetch,
    showDialog: options => dialog.showMessageBox(options),
    requestClose: async () => { await nativeEditor.requestCloseAll(); await Promise.all([...pages.values()].map(state => requestClose(state))); if ([...pages.values()].some(state => !state.allowClose)) editorUpdates.cancelInstall(); if (!nativeSessions.size && !pages.size) app.quit(); },
    launchInstaller: async filename => { const error = await shell.openPath(filename); if (error) throw new Error(error); },
  });
  void registerEditorInstallation({ executable: process.execPath, appRoot: app.getAppPath(), version: app.getVersion() }).catch(() => undefined);
  const own = app.defaultSession || require('electron').session.defaultSession;
  own.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'fullscreen'));
  await openEditor(firstSession);
  const noticeTimer = setTimeout(() => editorUpdates.start(), 15000); noticeTimer.unref();
});
