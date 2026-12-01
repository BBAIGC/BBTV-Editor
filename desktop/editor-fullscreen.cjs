'use strict';

/** Native fullscreen removes Windows caption buttons that DOM layers cannot cover. */
function createEditorFullscreenController(getWindow) {
  let saved = null;
  const restoreShape = state => {
    if (saved !== state || state.owners.size || state.window.isDestroyed()) return;
    const window = state.window;
    if (!state.fullscreen && window.isMaximized() !== state.maximized) {
      if (state.maximized) window.maximize(); else window.unmaximize();
    }
    window.removeListener('leave-full-screen', state.left);
    window.removeListener('closed', state.closed);
    saved = null;
  };
  const release = () => {
    const state = saved;
    if (!state) return;
    state.owners.clear();
    if (state.window.isDestroyed()) { saved = null; return; }
    if (state.fullscreen) { restoreShape(state); return; }
    state.window.setFullScreen(false);
    if (!state.window.isFullScreen()) restoreShape(state);
  };
  const set = request => {
    if (!request || typeof request !== 'object' || typeof request.active !== 'boolean' || typeof request.sessionId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(request.sessionId)) throw new Error('剪辑窗口状态无效。');
    const window = getWindow();
    if (!window || window.isDestroyed()) throw new Error('剪辑窗口已关闭。');
    if (request.active) {
      if (!saved || saved.window !== window) {
        const state = { window, fullscreen: window.isFullScreen(), maximized: window.isMaximized(), owners: new Set(), left: null, closed: null };
        state.left = () => {
          if (saved !== state || window.isDestroyed()) return;
          if (state.owners.size) window.setFullScreen(true); else restoreShape(state);
        };
        state.closed = () => { if (saved === state) saved = null; };
        saved = state;
        window.on('leave-full-screen', state.left); window.once('closed', state.closed);
      }
      saved.owners.add(request.sessionId);
      if (!window.isFullScreen()) window.setFullScreen(true);
    } else if (saved?.window === window && saved.owners.delete(request.sessionId) && !saved.owners.size) release();
    return { active: saved?.owners.has(request.sessionId) === true, fullscreen: window.isFullScreen() };
  };
  return { set, release };
}

module.exports = { createEditorFullscreenController };
