'use strict';
window.bbtvEditor.getStatus().then(state => {
  document.getElementById('message').textContent = state.message;
  document.getElementById('retry').hidden = !state.canRetry;
}).catch(() => { document.getElementById('message').textContent = '请从 BBTV 重新打开剪辑。'; });
document.getElementById('retry').addEventListener('click', () => { void window.bbtvEditor.retrySession(); });
document.getElementById('close').addEventListener('click', () => { void window.bbtvEditor.windowAction('close'); });
