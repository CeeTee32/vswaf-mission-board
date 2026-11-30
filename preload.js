// Lets the Mission Board page talk to the desktop app (Settings page and the MSFS 2024 link).
// Runs only on our own Google Apps Script pages.
const { contextBridge, ipcRenderer } = require('electron');

function ours() {
  const o = String(self.origin || '');
  const h = String(location.hostname || '');
  return o === 'https://script.google.com' || /\.googleusercontent\.com$/.test(o) ||
    h === 'script.google.com' || /\.googleusercontent\.com$/.test(h);
}

if (ours()) {
  contextBridge.exposeInMainWorld('vswafDesktop', {
    getSettings: () => ipcRenderer.invoke('vswaf:get'),
    setAutoUpdate: (on) => ipcRenderer.invoke('vswaf:set-auto', !!on),
    checkForUpdates: () => ipcRenderer.invoke('vswaf:check'),
    simState: () => ipcRenderer.invoke('vswaf:sim'),
    simTarget: (t) => ipcRenderer.invoke('vswaf:sim-target', t)
  });
}

// Hide Google's "This app was created by a Google Apps Script user" bar.
// It can sit in the top page or in one of Google's frames, so this runs in each of them,
// but never touches the Mission Board page itself.
function hideGoogleBar() {
  if (!document.body || document.getElementById('appRoot')) return;
  document.querySelectorAll('body *').forEach((el) => {
    if (el.tagName === 'IFRAME' || el.querySelector('iframe')) return;
    const t = el.textContent || '';
    if (t.indexOf('Google Apps Script') < 0 || t.length > 400) return;
    let top = el;
    while (top.parentElement && top.parentElement !== document.body && !top.parentElement.querySelector('iframe')) top = top.parentElement;
    if (top.style.display !== 'none') top.style.display = 'none';
  });
}
if (ours()) {
  const start = () => {
    hideGoogleBar();
    new MutationObserver(hideGoogleBar).observe(document.documentElement, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
}
