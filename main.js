// vSWAF Mission Board – desktop app.
// Opens the vSWAF web app (Google Apps Script) in its own window.
// All data lives in the shared Google Sheet, so every pilot sees the same board.

const { app, BrowserWindow, WebContentsView, Menu, shell, dialog, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { SimLink, PHASES } = require('./sim');
const sim = new SimLink();   // MSFS 2024 link (SimConnect)

// ---- Settings saved on this computer (just "automatic updates on/off") ----
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { return Object.assign({ autoUpdate: true, recordTrack: false, radar: false }, JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))); }
  catch (e) { return { autoUpdate: true, recordTrack: false, radar: false }; }
}
function saveSettings(s) { try { fs.writeFileSync(settingsFile(), JSON.stringify(s)); } catch (e) {} }
let settings;
const config = require('./config.json');

const URL_OK = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec/;

function isGoogle(url) {
  try {
    const h = new URL(url).hostname;
    return h === 'script.google.com' || h.endsWith('.googleusercontent.com') || h === 'accounts.google.com' ||
      h === 'fonts.googleapis.com' || h === 'fonts.gstatic.com';
  } catch (e) { return false; }
}

// Discord login pages may open inside the app window (only for logging in).
function isDiscord(url) {
  try {
    const h = new URL(url).hostname;
    return h === 'discord.com' || h.endsWith('.discord.com') || h === 'discordapp.com' || h.endsWith('.discordapp.com');
  } catch (e) { return false; }
}

function allowedInApp(url) { return isGoogle(url) || isDiscord(url); }

let win;

// ---- Start screen: big logo while the board loads ----
let splash = null, revealed = false;
function createSplash() {
  splash = new BrowserWindow({
    width: 460, height: 360, frame: false, resizable: false, center: true, show: true,
    backgroundColor: '#0B2545', title: 'vSWAF Mission Board',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  splash.loadFile(path.join(__dirname, 'splash.html'));
  splashStart = Date.now();
  splash.on('closed', () => { splash = null; });
}
function parentWin() { return win && !win.isDestroyed() && win.isVisible() ? win : undefined; }
const SPLASH_MIN_MS = 2200;      // let the intro animation finish
let splashStart = 0;
function revealMain() {
  if (revealed) return;
  const wait = SPLASH_MIN_MS - (Date.now() - splashStart);
  if (splashStart && wait > 0) { setTimeout(revealMain, wait); return; }
  revealed = true;
  if (win && !win.isDestroyed()) { win.show(); win.focus(); }
  if (splash && !splash.isDestroyed()) splash.close();
}
// The board is ready when the login screen or the app itself is showing.
const READY_JS = `(() => { const a = document.getElementById('appRoot'), l = document.getElementById('loginScreen');
  return !!(a && l) && (!a.classList.contains('hidden') || !l.classList.contains('hidden')); })()`;
function watchUntilReady() {
  const timer = setInterval(() => {
    if (revealed || !win || win.isDestroyed()) return clearInterval(timer);
    Promise.all(win.webContents.mainFrame.framesInSubtree.map((f) => f.executeJavaScript(READY_JS).catch(() => false)))
      .then((r) => { if (r.some(Boolean)) { clearInterval(timer); revealMain(); } });
  }, 300);
  setTimeout(revealMain, 20000);   // never wait longer than 20 s
}

function showOffline(reason) {
  splashStart = 0; revealMain();
  win.loadFile(path.join(__dirname, 'offline.html'), { query: { reason: reason || '' } });
}

function loadBoard() {
  if (!URL_OK.test(config.webAppUrl)) return showOffline('nourl');
  win.loadURL(config.webAppUrl).catch(() => showOffline('net'));
}

// The page finds out it runs in the desktop app (and the update setting) from this tag.
let baseUA = '';
function tagUserAgent() {
  const portable = process.env.PORTABLE_EXECUTABLE_DIR ? '; portable' : '';
  const track = settings.recordTrack !== true ? '; track-off' : '';   // off unless turned on in Settings
  const radar = settings.radar !== true ? '; radar-off' : '';         // off unless turned on in Settings
  const ua = baseUA + ' vSWAF-Desktop/' + app.getVersion() + ' (auto-' + (settings.autoUpdate ? 'on' : 'off') + portable + track + radar + ')';
  app.userAgentFallback = ua;                 // used by every frame, also Google's inner frames
  if (win) win.webContents.setUserAgent(ua);
}

// The Settings page sends its commands as links to this address; we catch them here.
const CMD = 'https://script.google.com/vswaf-desktop/';
function handleCommand(url) {
  const cmd = url.slice(CMD.length).split(/[?#]/)[0];
  if (cmd === 'auto-on' || cmd === 'auto-off') {
    settings.autoUpdate = cmd === 'auto-on'; saveSettings(settings);
    autoUpdater.autoDownload = settings.autoUpdate && !process.env.PORTABLE_EXECUTABLE_DIR;
    autoUpdater.autoInstallOnAppQuit = settings.autoUpdate;
    tagUserAgent();
  } else if (cmd === 'track-on' || cmd === 'track-off') {
    // Settings → Record flight track: off = nothing is recorded or kept for the flight link
    settings.recordTrack = cmd === 'track-on'; saveSettings(settings);
    sim.setRecord(settings.recordTrack);
    tagUserAgent();
  } else if (cmd === 'open-log') {
    // Settings → Open flight log: the troubleshooting log in Notepad (send it to an admin if a flight went wrong)
    if (sim.logFile) { try { if (!fs.existsSync(sim.logFile)) fs.writeFileSync(sim.logFile, ''); } catch (e) {} shell.openPath(sim.logFile); }
  } else if (cmd === 'sim-discard') {
    // The page put the booking back to Planned or logged it by hand after MSFS stopped mid-flight: forget that flight
    sim.discard();
  } else if (cmd.indexOf('radar-') === 0) {
    radarCommand(cmd, url);
  } else if (cmd === 'check') {
    if (app.isPackaged) checkNow(true);
  } else if (cmd === 'sim-target') {
    // The Your flight page tells us where the booked flight goes: ?k=<booking>&d=lat,lon&s=lat,lon
    try {
      const q = new URL(url).searchParams, pt = (v) => { const p = String(v || '').split(',').map(Number); return p.length === 2 && p.every(isFinite) ? p : null; };
      sim.setTarget({ key: q.get('k') || '', dest: pt(q.get('d')), dep: pt(q.get('s')) });
    } catch (e) {}
  }
}

// ---- VATSIM Radar (vatsim-radar.com) inside the app ----
// The page shows it on its own VATSIM Radar tab: the page sends where its box is, and the site is laid over that box
// in its own view. It keeps its own sign-in (VATSIM, Navigraph) between restarts. Settings → VATSIM Radar turns it off.
const RADAR_URL = 'https://vatsim-radar.com/';
const RADAR_PART = 'persist:vatsim-radar';
let radarView = null, radarShown = false, radarFull = false, radarBox = null;
function isRadarLogin(url) {
  try {
    const h = new URL(url).hostname;
    return /(^|\.)vatsim-radar\.com$/.test(h) || /(^|\.)vatsim\.net$/.test(h) || /(^|\.)navigraph\.com$/.test(h) || /(^|\.)discord(app)?\.com$/.test(h);
  } catch (e) { return false; }
}
function radarPopups(wc) {
  // Sign-in windows (VATSIM, Navigraph) open as small app windows with the same session; other links open in the browser.
  wc.setWindowOpenHandler(({ url }) => {
    if (isRadarLogin(url)) return { action: 'allow', overrideBrowserWindowOptions: { width: 960, height: 820, autoHideMenuBar: true, title: 'VATSIM Radar',
      icon: path.join(__dirname, 'build', 'icon.png'), webPreferences: { partition: RADAR_PART, contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (w) => radarPopups(w.webContents));
}
function makeRadar() {
  if (radarView) return radarView;
  radarView = new WebContentsView({ webPreferences: { partition: RADAR_PART, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  radarView.setBackgroundColor('#0B0F14');
  radarPopups(radarView.webContents);
  // The site's own full-screen button: the radar fills the whole window in full screen, and goes back to its box after
  radarView.webContents.on('enter-html-full-screen', () => { radarFull = true; win.setFullScreen(true); setTimeout(radarFit, 60); });
  radarView.webContents.on('leave-html-full-screen', () => { radarFull = false; win.setFullScreen(false); setTimeout(radarFit, 60); });
  radarView.webContents.loadURL(RADAR_URL).catch(() => {});
  win.contentView.addChildView(radarView);
  radarView.setVisible(false);
  return radarView;
}
function radarFit() {
  if (!radarView || !win || win.isDestroyed()) return;
  if (radarFull) { const [cw, ch] = win.getContentSize(); radarView.setBounds({ x: 0, y: 0, width: cw, height: ch }); radarView.setVisible(true); }
  else if (radarBox && radarShown) radarView.setBounds(radarBox);
}
function radarHide() {
  radarShown = false; if (!radarView) return;
  if (radarFull) { radarFull = false; try { radarView.webContents.executeJavaScript('document.fullscreenElement && document.exitFullscreen()', true).catch(() => {}); } catch (e) {} win.setFullScreen(false); }
  radarView.setVisible(false);
}
function radarDestroy() {
  radarShown = false; if (!radarView) return;
  try { win.contentView.removeChildView(radarView); } catch (e) {}
  try { radarView.webContents.close(); } catch (e) {}
  radarView = null;
}
function radarCommand(cmd, url) {
  if (!win || win.isDestroyed()) return;
  let q; try { q = new URL(url).searchParams; } catch (e) { q = new URLSearchParams(); }
  if (cmd === 'radar-on' || cmd === 'radar-off') {
    settings.radar = cmd === 'radar-on'; saveSettings(settings); tagUserAgent();
    if (!settings.radar) radarDestroy();
    return;
  }
  if (settings.radar !== true) return;
  if (cmd === 'radar-hide') return radarHide();
  if (cmd === 'radar-show') {
    // The box is measured in the page (CSS pixels, inside Google's frame). Scale by the zoom and line it up with the
    // bottom-right of the window, where the page's frame ends.
    // Scale from page pixels to window pixels: Google's frame spans the full window width, so the ratio of the two
    // widths covers both the zoom and the Windows display scaling.
    const n = (k) => Number(q.get(k)) || 0, [cw, ch] = win.getContentSize(), z = n('iw') > 0 ? cw / n('iw') : win.webContents.getZoomFactor();
    const offX = Math.max(0, cw - n('iw') * z), offY = Math.max(0, ch - n('ih') * z);
    const b = { x: Math.round(offX + n('x') * z), y: Math.round(offY + n('y') * z), width: Math.round(n('w') * z), height: Math.round(n('h') * z) };
    if (b.width < 50 || b.height < 50) return radarHide();
    const v = makeRadar(); radarBox = b; radarShown = true;
    if (!radarFull) v.setBounds(b);
    v.setVisible(true);
    return;
  }
  const wc = radarView && radarView.webContents;
  if (cmd === 'radar-back' && wc) { if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); }
  else if (cmd === 'radar-reload' && wc) wc.reload();
  else if (cmd === 'radar-home' && wc) wc.loadURL(RADAR_URL).catch(() => {});
  else if (cmd === 'radar-browser') shell.openExternal(wc ? wc.getURL() || RADAR_URL : RADAR_URL);
  else if (cmd === 'radar-window') {
    // Its own window, e.g. for a second screen. Same session, so the sign-in carries over.
    const w = new BrowserWindow({ width: 1280, height: 860, autoHideMenuBar: true, title: 'VATSIM Radar', backgroundColor: '#0B0F14',
      icon: path.join(__dirname, 'build', 'icon.png'), webPreferences: { partition: RADAR_PART, contextIsolation: true, nodeIntegration: false, sandbox: true } });
    radarPopups(w.webContents);
    w.loadURL(wc ? wc.getURL() || RADAR_URL : RADAR_URL).catch(() => {});
  }
}

// ---- MSFS 2024: send the latest flight state to the Your flight page once a second ----
function pushSim() {
  if (!win || win.isDestroyed()) return;
  let host = '';
  try { host = new URL(win.webContents.getURL()).hostname; } catch (e) {}
  if (host !== 'script.google.com') return;
  const js = 'window.__vswafSim && window.__vswafSim(' + JSON.stringify(sim.state()) + ')';
  win.webContents.mainFrame.framesInSubtree.forEach((f) => { f.executeJavaScript(js).catch(() => {}); });
}

function createWindow() {
  settings = loadSettings();
  if (!baseUA) baseUA = app.userAgentFallback;
  tagUserAgent();
  createSplash();
  win = new BrowserWindow({
    show: false,                               // shown when the board is ready
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'vSWAF Mission Board',
    backgroundColor: '#0B2545',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegrationInSubFrames: true          // the Mission Board page sits in Google's iframes
    }
  });

  tagUserAgent();

  // Keep the window title fixed.
  win.on('page-title-updated', (e) => e.preventDefault());

  // Links to other sites open in the normal browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!allowedInApp(url) && /^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // The offline page's Try again button goes to app://retry/.
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(CMD)) { e.preventDefault(); handleCommand(url); return; }
    if (url === 'app://retry/') { e.preventDefault(); loadBoard(); return; }
    if (url.startsWith('file:')) return;
    if (!allowedInApp(url)) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });

  // Discord's login sends the window back to the web app with a redirect; only allow known sites.
  win.webContents.on('will-redirect', (e, url) => {
    if (url.startsWith(CMD)) { e.preventDefault(); return; }
    if (!allowedInApp(url)) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });

  // Hide Google's "This app was created by a Google Apps Script user" bar on our own web app page.
  // (The same as pressing its X; it only runs on script.google.com inside this app.)
  // It can be in the top page or in one of Google's frames, so we check every frame.
  const HIDE_BAR = `(() => {
    if (window.__vswafBar) return; window.__vswafBar = true;
    const hide = () => {
      if (!document.body || document.getElementById('appRoot')) return;   // never touch the Mission Board itself
      document.querySelectorAll('body *').forEach((el) => {
        if (el.tagName === 'IFRAME' || el.querySelector('iframe')) return;
        const t = el.textContent || '';
        if (t.indexOf('Google Apps Script') < 0 || t.length > 400) return;
        let top = el;
        while (top.parentElement && top.parentElement !== document.body && !top.parentElement.querySelector('iframe')) top = top.parentElement;
        if (top.style.display !== 'none') top.style.display = 'none';
      });
    };
    hide();
    new MutationObserver(hide).observe(document.documentElement, { childList: true, subtree: true });
  })();`;
  const hideBarEverywhere = () => {
    let host = '';
    try { host = new URL(win.webContents.getURL()).hostname; } catch (e) {}
    if (host !== 'script.google.com') return;
    win.webContents.mainFrame.framesInSubtree.forEach((f) => { f.executeJavaScript(HIDE_BAR).catch(() => {}); });
  };
  win.webContents.on('did-finish-load', hideBarEverywhere);
  win.webContents.on('did-frame-finish-load', hideBarEverywhere);

  // The board itself reloads or goes offline: hide the radar until the page asks for it again.
  win.webContents.on('did-start-navigation', (d) => { if (d.isMainFrame && !d.isSameDocument) radarHide(); });
  win.on('resize', () => { if (radarFull) radarFit(); });

  // No internet: show the offline page with a Retry button.
  win.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3) showOffline('net');
  });

  setupSettingsBridge();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'vSWAF',
      submenu: [
        { label: 'Reload board', accelerator: 'F5', click: () => loadBoard() },
        { type: 'separator' },
        { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'quit', label: 'Quit' }
      ]
    }
  ]));

  // Closing the window during a flight asks first, but only while MSFS is running. (Quit from the menu and installing an update don't ask.)
  let allowClose = false;
  app.on('before-quit', () => { allowClose = true; });
  win.on('close', (e) => {
    if (allowClose || !sim.flying() || !sim.connected) return;   // MSFS closed or crashed: nothing to track, close without asking
    e.preventDefault();
    const phase = PHASES[sim.flight.phase] || 'in progress';
    dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Keep flying', 'Close'], defaultId: 0, cancelId: 0, noLink: true,
      title: 'vSWAF Mission Board',
      message: 'You have a flight in progress (' + phase + ').',
      detail: 'Your flight is saved and carries on when you open the app again, but nothing is tracked while the app is closed – for example your landing.'
    }).then((r) => { if (r.response === 1) { allowClose = true; win.close(); } }).catch(() => {});
  });

  loadBoard();
  watchUntilReady();
  checkForUpdates();
  try { sim.logFile = path.join(app.getPath('userData'), 'vswaf-flight-log.txt'); sim.log('App ' + app.getVersion() + ' started'); } catch (e) {}
  try { sim.file = path.join(app.getPath('userData'), 'flight.json'); sim.load(); } catch (e) {}
  try { sim.setRecord(settings.recordTrack === true); } catch (e) {}
  try { sim.start(); } catch (e) {}
  setInterval(pushSim, 1000);
}

// ---- Settings page in the app talks to us here ----
function fromOurPage(e) {
  const o = (e.senderFrame && e.senderFrame.origin) || '';
  return o === 'https://script.google.com' || /\.googleusercontent\.com$/.test(o);
}
let bridgeReady = false;
function setupSettingsBridge() {
  if (bridgeReady) return; bridgeReady = true;
  ipcMain.handle('vswaf:get', (e) => {
    if (!fromOurPage(e)) return null;
    return { version: app.getVersion(), autoUpdate: settings.autoUpdate, portable: !!process.env.PORTABLE_EXECUTABLE_DIR };
  });
  ipcMain.handle('vswaf:set-auto', (e, on) => {
    if (!fromOurPage(e)) return null;
    settings.autoUpdate = !!on; saveSettings(settings);
    autoUpdater.autoDownload = settings.autoUpdate && !process.env.PORTABLE_EXECUTABLE_DIR;
    autoUpdater.autoInstallOnAppQuit = settings.autoUpdate;
    return settings.autoUpdate;
  });
  // MSFS 2024: the Your flight page asks for the latest state once a second.
  ipcMain.handle('vswaf:sim', (e) => {
    if (!fromOurPage(e)) return null;
    return sim.state();
  });
  ipcMain.handle('vswaf:sim-target', (e, t) => {
    if (!fromOurPage(e)) return null;
    sim.setTarget(t);
    return true;
  });
  ipcMain.handle('vswaf:check', (e) => {
    if (!fromOurPage(e)) return null;
    if (!app.isPackaged) return 'dev';
    checkNow(true);
    return 'checking';
  });
}

// ---- Updates (from the GitHub Releases page) ----
// Automatic updates ON:  downloads in the background, then asks to restart.
// Automatic updates OFF: only tells you a new version exists and lets you choose.
// The portable .exe can't update itself, so it only links to the download page.
const RELEASES = 'https://github.com/CeeTee32/vswaf-mission-board/releases/latest';
let manualCheck = false;

function checkNow(manual) {
  if (!app.isPackaged) return;
  manualCheck = !!manual;
  autoUpdater.checkForUpdates().catch(() => {});
}

function checkForUpdates() {
  if (!app.isPackaged) return;
  const portable = !!process.env.PORTABLE_EXECUTABLE_DIR;
  autoUpdater.autoDownload = settings.autoUpdate && !portable;
  autoUpdater.autoInstallOnAppQuit = settings.autoUpdate;

  autoUpdater.on('error', () => {
    if (manualCheck) dialog.showMessageBox(parentWin(), { type: 'warning', message: 'Could not check for updates.', detail: 'Check your internet connection and try again.' });
    manualCheck = false;
  });
  autoUpdater.on('update-not-available', () => {
    if (manualCheck) dialog.showMessageBox(parentWin(), { type: 'info', message: 'You have the latest version (' + app.getVersion() + ').' });
    manualCheck = false;
  });
  autoUpdater.on('update-available', (info) => {
    const wasManual = manualCheck; manualCheck = false;
    if (autoUpdater.autoDownload) return;                     // downloading by itself; asks when ready
    if (portable) {
      dialog.showMessageBox(parentWin(), {
        type: 'info', buttons: ['Download', 'Later'], defaultId: 0, cancelId: 1,
        title: 'New version', message: 'vSWAF Mission Board ' + info.version + ' is available.',
        detail: 'Download the new version from the Releases page.'
      }).then((r) => { if (r.response === 0) shell.openExternal(RELEASES); });
      return;
    }
    if (!settings.autoUpdate && !wasManual && settings.skipped === info.version) return;
    dialog.showMessageBox(parentWin(), {
      type: 'info', buttons: ['Update now', 'Not now', 'Skip this version'], defaultId: 0, cancelId: 1,
      title: 'New version', message: 'vSWAF Mission Board ' + info.version + ' is available.',
      detail: 'Automatic updates are off. Do you want to update?'
    }).then((r) => {
      if (r.response === 0) autoUpdater.downloadUpdate().catch(() => {});
      if (r.response === 2) { settings.skipped = info.version; saveSettings(settings); }
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    dialog.showMessageBox(parentWin(), {
      type: 'info', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1,
      title: 'Update ready', message: 'vSWAF Mission Board ' + info.version + ' is ready.',
      detail: 'Restart now to update, or it updates the next time you close the app.'
    }).then((r) => { if (r.response === 0) autoUpdater.quitAndInstall(); else autoUpdater.autoInstallOnAppQuit = true; });
  });

  checkNow(false);
  setInterval(() => checkNow(false), 4 * 60 * 60 * 1000);   // every 4 hours
}

// Only one copy of the app at a time.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { revealMain(); if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}
