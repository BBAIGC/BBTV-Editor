'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Remembers only the editor's own native window geometry. */
const fs = require('node:fs'), path = require('node:path');

function fitBounds(bounds, screen) {
  const valid = bounds && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key])) && bounds.width >= 100 && bounds.height >= 100;
  const work = valid ? screen.getDisplayMatching(bounds).workArea : screen.getPrimaryDisplay().workArea;
  const width = Math.min(work.width, Math.max(760, valid ? Math.round(bounds.width) : Math.round(work.width * .88)));
  const height = Math.min(work.height, Math.max(520, valid ? Math.round(bounds.height) : Math.round(work.height * .88)));
  return { width, height, x: valid ? Math.max(work.x, Math.min(work.x + work.width - width, Math.round(bounds.x))) : Math.round(work.x + (work.width - width) / 2), y: valid ? Math.max(work.y, Math.min(work.y + work.height - height, Math.round(bounds.y))) : Math.round(work.y + (work.height - height) / 2) };
}

function createEditorWindowState({ directory, screen }) {
  const filename = path.join(directory, 'window-state.json');
  let value = { schemaVersion: 1, bounds: null, maximized: false }, timer = null;
  try {
    const info = fs.lstatSync(filename);
    if (info.isFile() && !info.isSymbolicLink() && info.size < 4096) {
      const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (saved.schemaVersion === 1 && typeof saved.maximized === 'boolean') value = { schemaVersion: 1, bounds: fitBounds(saved.bounds, screen), maximized: saved.maximized };
    }
  } catch { /* A missing or invalid preference uses a visible default window. */ }
  function flush() {
    clearTimeout(timer); timer = null;
    const temporary = filename + '.' + process.pid + '.tmp';
    try {
      fs.mkdirSync(directory, { recursive: true });
      const existing = fs.existsSync(filename) ? fs.lstatSync(filename) : null;
      if (existing && (!existing.isFile() || existing.isSymbolicLink())) return;
      fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(temporary, filename);
    } catch { /* Window controls remain usable when preferences cannot be written. */ }
    finally { try { fs.unlinkSync(temporary); } catch { /* Rename consumes the temporary file. */ } }
  }
  return {
    load: () => ({ bounds: fitBounds(value.bounds, screen), maximized: value.maximized }),
    remember(bounds, maximized) { value = { schemaVersion: 1, bounds: fitBounds(bounds, screen), maximized: maximized === true }; clearTimeout(timer); timer = setTimeout(flush, 180); timer.unref?.(); },
    flush,
  };
}

module.exports = { createEditorWindowState, fitBounds };
