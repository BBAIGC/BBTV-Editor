'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Only narrow editor session and window controls reach the renderer. */
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bbtvEditor', Object.freeze({
  getSession: () => ipcRenderer.invoke('bbtv-editor:session'),
  getStatus: () => ipcRenderer.invoke('bbtv-editor:status'),
  getWindowState: () => ipcRenderer.invoke('bbtv-editor:window-state'),
  retrySession: () => ipcRenderer.invoke('bbtv-editor:retry'),
  openSource: () => ipcRenderer.invoke('bbtv-editor:source'),
  windowAction: action => ipcRenderer.invoke('bbtv-editor:window-action', action),
}));
contextBridge.exposeInMainWorld('bbtvDesktop', Object.freeze({
  setEditorFullscreen: request => ipcRenderer.invoke('bbtv-editor:fullscreen', request),
  closeEditorWindow: () => ipcRenderer.invoke('bbtv-editor:window-action', 'close'),
}));
