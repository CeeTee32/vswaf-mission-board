/**
 * vSWAF Mission Board – web app "server", with Discord login.
 * Only members of your Discord server who have the pilot role can see or change anything.
 * Setup: Projektinställningar → Skriptegenskaper (see the guide), then run checkSetup once.
 * Put this in its own script file (WebApp.gs) next to Kod.gs, and the page in an HTML file called Index.
 * It reads and writes the same Google Sheet: Cargo Board, Pilot Log and Fleet.
 */

var STATUSES = ['Planned', 'Airborne', 'Completed', 'Cancelled'];
var UID_COL = 20;   // Pilot Log column T: Discord ID of the pilot who booked (hidden, filled by the app)
var KEEP_PER_PILOT = 20; // finished flights (Completed/Cancelled) kept per pilot in the Pilot Log; older ones are archived
var DESC_COL = 21;  // Pilot Log column U: the pilot's own cargo description on a CUSTOM flight (optional)
// Columns V–AA: filled when a flight is set to Completed, and sent to the website (vswaf.eu).
var OFF_COL = 22, ON_COL = 23, URL_COL = 24, FUID_COL = 25, SITE_COL = 26, DEP_COL = 27;
// AB: landing from MSFS ("-142|1.18"), AC: "y" when the flight is counted in the stats (both hidden, filled by the app)
var LAND_COL = 28, STATS_COL = 29, LAST_COL = 29;

var SESSION_DAYS = 60;      // a login lasts this long on one computer
var RECHECK_HOURS = 6;      // how often the Discord role is checked again

function doGet(e) {
  var p = (e && e.parameter) || {};
  var t = HtmlService.createTemplateFromFile('Index');
  t.loginToken = '';
  t.loginError = '';
  if (p.code && p.state) {
    try { t.loginToken = finishLogin_(p.code, p.state); }
    catch (err) { t.loginError = String(err.message || err).replace(/^LOGIN_REQUIRED:\s*/, ''); }
  } else if (p.error) {
    t.loginError = 'Discord login was cancelled.';
  }
  return t.evaluate()
    .setTitle('vSWAF Mission Board')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ---------- Discord login ----------

function cfg_() {
  var pr = PropertiesService.getScriptProperties();
  var c = {
    clientId: pr.getProperty('DISCORD_CLIENT_ID'),
    secret: pr.getProperty('DISCORD_CLIENT_SECRET'),
    guild: pr.getProperty('DISCORD_GUILD_ID'),
    role: pr.getProperty('DISCORD_ROLE_ID'),
    roleName: pr.getProperty('DISCORD_ROLE_NAME') || 'pilot',
    adminRole: pr.getProperty('DISCORD_ADMIN_ROLE_ID') || '',
    redirect: pr.getProperty('WEB_APP_URL') || ScriptApp.getService().getUrl()
  };
  if (!c.clientId || !c.secret || !c.guild || !c.role) throw new Error('Discord login is not set up yet. Ask the admin to run checkSetup.');
  return c;
}

/** Called by the login screen. Anyone may call it; it only returns the Discord link. */
function getLoginUrl() {
  var c = cfg_();
  var state = Utilities.getUuid();
  CacheService.getScriptCache().put('st_' + state, '1', 900);
  var url = 'https://discord.com/oauth2/authorize?response_type=code' +
    '&client_id=' + encodeURIComponent(c.clientId) +
    '&scope=' + encodeURIComponent('identify guilds.members.read') +
    '&state=' + encodeURIComponent(state) +
    '&redirect_uri=' + encodeURIComponent(c.redirect) +
    '&prompt=none';
  return { url: url, roleName: c.roleName };
}

function finishLogin_(code, state) {
  var cache = CacheService.getScriptCache();
  if (!cache.get('st_' + state)) throw new Error('The login link expired. Press Log in with Discord again.');
  cache.remove('st_' + state);
  var c = cfg_();
  var tok = discordToken_(c, { grant_type: 'authorization_code', code: code, redirect_uri: c.redirect });
  if (!tok.ok) throw new Error('Discord did not accept the login. Try again.');
  var who = checkMember_(c, tok.access);
  var token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  var now = Date.now();
  var props = PropertiesService.getScriptProperties();
  cleanSessions_(props);
  props.setProperty('S_' + token, JSON.stringify({
    uid: who.uid, name: who.name, admin: who.admin, exp: now + SESSION_DAYS * 864e5, checked: now, rt: tok.refresh
  }));
  return token;
}

function discordToken_(c, form) {
  form.client_id = c.clientId;
  form.client_secret = c.secret;
  var r = UrlFetchApp.fetch('https://discord.com/api/v10/oauth2/token', {
    method: 'post', payload: form, muteHttpExceptions: true
  });
  var code = r.getResponseCode();
  if (code === 200) {
    var j = JSON.parse(r.getContentText());
    return { ok: true, access: j.access_token, refresh: j.refresh_token };
  }
  return { ok: false, rejected: code === 400 || code === 401 };
}

/** Throws unless the user is in the server and has the role. */
function checkMember_(c, access) {
  var r = UrlFetchApp.fetch('https://discord.com/api/v10/users/@me/guilds/' + c.guild + '/member', {
    headers: { Authorization: 'Bearer ' + access }, muteHttpExceptions: true
  });
  var code = r.getResponseCode();
  if (code === 404 || code === 403) throw new Error('LOGIN_REQUIRED: You are not a member of the vSWAF Discord server.');
  if (code !== 200) throw new Error('Discord is not answering right now. Try again in a minute.');
  var m = JSON.parse(r.getContentText());
  if ((m.roles || []).indexOf(c.role) < 0) {
    throw new Error('LOGIN_REQUIRED: You need the ' + c.roleName + ' role on the vSWAF Discord to use the Mission Board.');
  }
  var u = m.user || {};
  return { uid: u.id, name: clean_(m.nick || u.global_name || u.username),
           admin: !!c.adminRole && (m.roles || []).indexOf(c.adminRole) >= 0 };
}

/** Every data call goes through here. Returns {uid, name} or throws LOGIN_REQUIRED. */
function auth_(token) {
  token = String(token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('LOGIN_REQUIRED: Please log in with Discord.');
  var cache = CacheService.getScriptCache();
  var hit = cache.get('ok_' + token);
  if (hit) return JSON.parse(hit);

  var props = PropertiesService.getScriptProperties();
  var raw = props.getProperty('S_' + token);
  if (!raw) throw new Error('LOGIN_REQUIRED: Please log in with Discord.');
  var s = JSON.parse(raw), now = Date.now();
  if (s.exp < now) { props.deleteProperty('S_' + token); throw new Error('LOGIN_REQUIRED: Your login expired. Log in again.'); }

  if (now - s.checked > RECHECK_HOURS * 36e5) {
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      raw = props.getProperty('S_' + token);           // another call may have refreshed it meanwhile
      if (!raw) throw new Error('LOGIN_REQUIRED: Please log in with Discord.');
      s = JSON.parse(raw);
      if (now - s.checked > RECHECK_HOURS * 36e5) {
        var c = cfg_();
        var tok = discordToken_(c, { grant_type: 'refresh_token', refresh_token: s.rt });
        if (!tok.ok && tok.rejected) { props.deleteProperty('S_' + token); throw new Error('LOGIN_REQUIRED: Please log in with Discord again.'); }
        if (tok.ok) {
          try { var who = checkMember_(c, tok.access); }
          catch (err) {
            if (/^LOGIN_REQUIRED/.test(err.message)) props.deleteProperty('S_' + token);
            else { s.rt = tok.refresh; props.setProperty('S_' + token, JSON.stringify(s)); }
            throw err;
          }
          s.name = who.name; s.admin = who.admin; s.rt = tok.refresh; s.checked = now;
          props.setProperty('S_' + token, JSON.stringify(s));
        }
        // If Discord is down, keep the pilot logged in and check again next time.
      }
    } finally {
      lock.releaseLock();
    }
  }
  var user = { uid: s.uid, name: s.name, admin: !!s.admin || isAdmin_(s.uid) };   // admin role on Discord, or listed by ID
  cache.put('ok_' + token, JSON.stringify(user), 600);
  return user;
}

/** Admins (Discord user IDs in the ADMIN_DISCORD_IDS property, comma separated) may change every booking. */
function isAdmin_(uid) {
  var ids = String(PropertiesService.getScriptProperties().getProperty('ADMIN_DISCORD_IDS') || '');
  return !!uid && ids.split(/[\s,;]+/).indexOf(String(uid)) >= 0;
}

/** A booking belongs to the pilot whose Discord ID is saved on it (older rows: same pilot name). */
function owns_(user, l) {
  if (!l) return false;
  return l.uid ? String(l.uid) === String(user.uid) : (l.pilot || '').toLowerCase() === (user.name || '').toLowerCase();
}

function logout(token) {
  token = String(token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) return true;
  PropertiesService.getScriptProperties().deleteProperty('S_' + token);
  CacheService.getScriptCache().remove('ok_' + token);
  return true;
}

function cleanSessions_(props) {
  var all = props.getProperties(), now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('S_') !== 0) return;
    try { if (JSON.parse(all[k]).exp < now) props.deleteProperty(k); } catch (e) { props.deleteProperty(k); }
  });
}

/** Run from the editor: checks the settings and shows the link to paste into Discord as Redirect. */
function checkSetup() {
  var c = cfg_();
  UrlFetchApp.fetch('https://discord.com/api/v10/gateway', { muteHttpExceptions: true }); // asks for the internet permission
  Logger.log('Settings OK.\nPaste this exact link into Discord → OAuth2 → Redirects:\n' + c.redirect);
}

/** Run from the editor if the app leaks or you want everyone to log in again. */
function logoutEveryone() {
  var props = PropertiesService.getScriptProperties(), n = 0;
  Object.keys(props.getProperties()).forEach(function (k) { if (k.indexOf('S_') === 0) { props.deleteProperty(k); n++; } });
  Logger.log(n + ' logins removed. Everyone must log in with Discord again (within 10 minutes).');
}

// ---------- Reading ----------

function getData(token) {
  var user = auth_(token);
  touchPresence_(user);
  registerPilot_(user);
  retryPendingSoon_();
  countOldFlightsOnce_();
  return data_(user);
}

// ---------- Type ratings ----------
// Script property PILOTS = { pilotKey: { name, ratings: { "C-17": "2026-11-19", ... } } }.
// A pilot can only fly cargo with a type an admin has ticked. The day it is ticked, all that type's checks
// count as done (90-day checks valid 90 days, 180-day checks 180 days).
function pilots_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('PILOTS') || '{}'); } catch (e) { return {}; }
}
function savePilots_(p) { PropertiesService.getScriptProperties().setProperty('PILOTS', JSON.stringify(p)); }
function registerPilot_(user) {
  var key = pilotKey_(user), p = pilots_();
  if (p[key] && p[key].name === user.name) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    p = pilots_();
    if (!p[key]) p[key] = { name: user.name, ratings: {} }; else p[key].name = user.name;
    savePilots_(p);
  } finally { lock.releaseLock(); }
}
function ratingsFor_(pilots, user) {
  var a = pilots[pilotKey_(user)], b = pilots['name:' + String(user.name || '').toLowerCase()], out = {};
  [b, a].forEach(function (p) { if (p && p.ratings) Object.keys(p.ratings).forEach(function (t) { out[t] = p.ratings[t]; }); });
  return out;
}
/** Admin: tick or untick a type rating for a pilot. */
function setRating(token, key, type, on) {
  var user = auth_(token);
  if (!user.admin) throw new Error('Only admins can change type ratings.');
  key = String(key || ''); type = String(type || '');
  if (!key || !type) throw new Error('Missing pilot or aircraft type.');
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var p = pilots_(), tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
    if (!p[key]) p[key] = { name: key.replace(/^name:/, ''), ratings: {} };
    if (!p[key].ratings) p[key].ratings = {};
    if (on) p[key].ratings[type] = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
    else delete p[key].ratings[type];
    savePilots_(p);
  } finally { lock.releaseLock(); }
  return data_(user);
}

// ---------- Who's online (admins only) ----------
// Every refresh (every 30 s) marks the pilot as seen. Kept for 6 hours in the script cache.
function touchPresence_(user) {
  try {
    var c = CacheService.getScriptCache(), raw = c.get('presence'), m = raw ? JSON.parse(raw) : {};
    var now = Date.now();
    m[user.uid] = { name: user.name, t: now };
    Object.keys(m).forEach(function (k) { if (m[k].t < now - 6 * 36e5) delete m[k]; });
    c.put('presence', JSON.stringify(m), 21600);
  } catch (e) {}
}
function presence_() {
  var raw = CacheService.getScriptCache().get('presence'), m = raw ? JSON.parse(raw) : {}, now = Date.now();
  return Object.keys(m).map(function (k) { return { name: m[k].name, secondsAgo: Math.round((now - m[k].t) / 1000) }; })
    .sort(function (a, b) { return a.secondsAgo - b.secondsAgo; });
}

/** Admin: remove a booking. Only the fields pilots fill in are cleared, so the row's formulas stay. */
function adminDeleteBooking(token, row, key) {
  var user = auth_(token);
  if (!user.admin) throw new Error('Only admins can remove bookings.');
  row = Number(row);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName('Pilot Log');
    var cur = readLog_(ss, ss.getSpreadsheetTimeZone()).filter(function (l) { return l.row === row; })[0];
    if (!cur || (key && rowKey_(cur) !== key)) {
      throw new Error('The Pilot Log changed (a row was removed). Nothing was removed. Press Refresh and try again.');
    }
    sh.getRange(row, 2).clearContent();
    sh.getRange(row, 6, 1, 7).clearContent();     // F:L
    sh.getRange(row, 16, 1, 2).clearContent();    // P:Q
    if (sh.getMaxColumns() >= UID_COL) sh.getRange(row, UID_COL).clearContent();
    if (sh.getMaxColumns() >= DESC_COL) sh.getRange(row, DESC_COL, 1, Math.min(sh.getMaxColumns(), LAST_COL) - DESC_COL + 1).clearContent();
    SpreadsheetApp.flush();
    return data_(user);
  } finally {
    lock.releaseLock();
  }
}

function data_(user) {
  var ss = SpreadsheetApp.getActive();
  var tz = ss.getSpreadsheetTimeZone();
  var rawLog = readLog_(ss, tz), checks = readChecks_(ss), today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  var hist = checkHistory_(rawLog);
  var pilots = pilots_();
  var quals = { blockFrom: checks.blockFrom, today: today, mine: qualList_(checks, doneFor_(hist, user), today, ratingsFor_(pilots, user)) };
  if (user.admin) {
    // Everyone who has logged in or booked something, with their ratings and checks
    var people = {};
    Object.keys(pilots).forEach(function (k) {
      var n = pilots[k].name || k.replace(/^name:/, '');
      people[n.toLowerCase()] = { name: n, uid: /^name:/.test(k) ? '' : k };
    });
    rawLog.forEach(function (l) {
      if (!l.pilot) return;
      var key = l.pilot.toLowerCase();
      if (!people[key]) people[key] = { name: l.pilot, uid: '' };
      if (l.uid && !people[key].uid) people[key].uid = l.uid;
    });
    quals.all = Object.keys(people).map(function (k) {
      var p = people[k];
      var who = { uid: p.uid || '-', name: p.name };
      return { name: p.name, key: pilotKey_(who), list: qualList_(checks, doneFor_(hist, who), today, ratingsFor_(pilots, who)) };
    }).sort(function (a, b) { return a.name.localeCompare(b.name); });
  }
  return {
    missions: readMissions_(ss),
    fleet: readFleet_(ss),
    quals: quals,
    log: rawLog.map(function (l) {
      var mine = owns_(user, l);
      delete l.uid; delete l.flightUid; delete l.counted;   // Discord IDs stay on the server
      l.mine = mine; l.canEdit = mine;              // admins edit others' bookings in the Admin tab
      return l;
    }),
    updated: Utilities.formatDate(new Date(), 'Etc/UTC', 'HH:mm') + 'Z',
    me: { name: user.name, admin: !!user.admin },
    stats: statsFor_(ss, user, tz),
    online: user.admin ? presence_() : null
  };
}

function readMissions_(ss) {
  var sh = ss.getSheetByName('Cargo Board');
  var last = sh.getLastRow();
  if (last < 3) return [];
  var rng = sh.getRange(3, 1, last - 2, 12);
  var disp = rng.getDisplayValues();
  var vals = rng.getValues();
  var out = [];
  for (var i = 0; i < disp.length; i++) {
    var d = disp[i];
    if (!d[0]) continue;
    out.push({
      id: d[0], dep: d[1], depName: d[2], dst: d[3], dstName: d[4],
      cargo: d[5], aircraft: d[6],
      weight: Number(vals[i][7]) || 0,
      remaining: typeof vals[i][9] === 'number' ? vals[i][9] : 0,
      status: d[11]
    });
  }
  return out;
}

function readFleet_(ss) {
  var sh = ss.getSheetByName('Fleet');
  var d = sh.getRange('A4:L60').getDisplayValues();
  return d.filter(function (r) { return r[0] !== ''; }).map(function (r) {
    return {
      reg: r[0], type: r[1], home: r[2], parked: r[3], status: r[4],
      lastMission: r[5], lastDate: r[6], nextMission: r[9], nextDate: r[10], nextWindow: r[11]
    };
  });
}

function readLog_(ss, tz) {
  var sh = ss.getSheetByName('Pilot Log');
  var last = sh.getLastRow();
  if (last < 3) return [];
  var cols = Math.min(sh.getMaxColumns(), LAST_COL);
  var rng = sh.getRange(3, 1, last - 2, cols);
  var disp = rng.getDisplayValues();
  var vals = rng.getValues();
  var out = [];
  for (var i = 0; i < disp.length; i++) {
    var d = disp[i];
    if (!d[1]) continue;
    var date = vals[i][9] instanceof Date ? Utilities.formatDate(vals[i][9], tz, 'yyyy-MM-dd') : d[9];
    out.push({
      row: i + 3, deliveryId: d[0], cargoId: d[1], dep: d[2], dst: d[3],
      pilot: d[5], callsign: d[6], type: d[7], reg: d[8], date: date,
      cargo: (cols >= DESC_COL && d[1] === 'CUSTOM' && d[DESC_COL - 1]) || d[4], customCargo: cols >= DESC_COL ? d[DESC_COL - 1] : '', window: d[10], qty: d[11], qtyNum: Number(vals[i][11]) || 0,
      avail: d[12], remainingAfter: d[13], check: d[14], status: d[15], ferried: d[16],
      uid: cols >= UID_COL ? d[UID_COL - 1] : '', parked: d[17],
      offBlock: cols >= OFF_COL ? d[OFF_COL - 1] : '', onBlock: cols >= ON_COL ? d[ON_COL - 1] : '', url: cols >= URL_COL ? d[URL_COL - 1] : '',
      flightUid: cols >= FUID_COL ? d[FUID_COL - 1] : '', site: cols >= SITE_COL ? d[SITE_COL - 1] : '', flightDep: cols >= DEP_COL ? d[DEP_COL - 1] : '',
      landing: cols >= LAND_COL ? d[LAND_COL - 1] : '', counted: cols >= STATS_COL ? d[STATS_COL - 1] : ''
    });
  }
  return out;
}

// ---------- Writing ----------

function saveBooking(token, b) {
  var user = auth_(token);
  return writeBooking_(b, null, user);
}

/** Change an existing booking (all fields the sheet has for it). */
function editBooking(token, row, b) {
  var user = auth_(token);
  row = Number(row);
  if (!(row >= 3)) throw new Error('That booking no longer exists.');
  return writeBooking_(b, row, user);
}

function writeBooking_(b, editRow, user) {
  b = b || {};
  // New bookings are always in the logged-in pilot's Discord name; edits keep the original pilot.
  var cargoId = clean_(b.cargoId), pilot = user.name, callsign = clean_(b.callsign).toUpperCase();
  var type = clean_(b.type), reg = clean_(b.reg), date = clean_(b.date);
  var window = clean_(b.window), ferried = clean_(b.ferried).toUpperCase();
  var status = clean_(b.status) || 'Planned';
  if (!cargoId || !pilot || !reg || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('Fill in mission, pilot, registration and date.');
  }
  if (!callsign) throw new Error('Please add your callsign.');
  if (STATUSES.indexOf(status) < 0) throw new Error('Unknown status.');
  if (ferried && !/^[A-Z0-9]{4}$/.test(ferried)) throw new Error('The ICAO code must be 4 letters, e.g. ENGM.');
  if (!window) throw new Error('Please add Book b/w (Zulu), for example 1400-1630.');
  if (!toMinutes_(window)) throw new Error('Write Book b/w like 1400-1630 (Zulu).');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActive();
    var tz = ss.getSpreadsheetTimeZone();
    var sh = ss.getSheetByName('Pilot Log');
    var log = readLog_(ss, tz);
    var own = null;
    if (editRow) {
      own = log.filter(function (l) { return l.row === editRow; })[0];
      if (!own || (b.key && rowKey_(own) !== b.key)) {
        throw new Error('The Pilot Log changed while you were editing (a row was removed). Your booking was not changed. Press Refresh and try again.');
      }
      if (!owns_(user, own) && !user.admin) throw new Error('You can only change your own bookings.');
      pilot = own.pilot || pilot;
    }
    var mission = readMissions_(ss).filter(function (m) { return m.id === cargoId; })[0];
    if (!mission) throw new Error('Mission ' + cargoId + ' was not found on the Cargo Board.');
    var fleetHit = readFleet_(ss).filter(function (f) { return f.reg === reg; })[0];
    if (!fleetHit) throw new Error('Registration ' + reg + ' is not on the Fleet tab.');
    if (!type) type = fleetHit.type;
    if (status === 'Airborne' && !(own && own.status === 'Airborne' && own.reg === reg)) { checkNotAirborne_(ss, reg, editRow); checkDeparture_(ss, reg, cargoId); }
    // Qualification checks: cargo flights need all checks for the aircraft type to be current.
    // Ferry flights and the checks themselves are always allowed (so you can get current again).
    // Custom flights follow the same rules: type rating and all checks current.
    if ((!isNoCargo_(cargoId) || cargoId === 'CUSTOM') && !(own && own.type === fleetHit.type && own.cargoId === cargoId)) {
      var q = qualFor_(ss, tz, log, user, fleetHit.type);
      if (!q.ok && q.unrated) throw new Error('You are not type rated on ' + fleetHit.type + ' yet. An admin ticks your type rating when your training is done. Until then you can fly training missions (TRN).');
      if (!q.ok) {
        throw new Error('Your ' + fleetHit.type + ' checks are not current: ' + q.problems.join(', ') +
          '. Fly the checks first (Qualifications page), then book.');
      }
    }
    if (!isFree_(cargoId) && !fitsType_(mission.aircraft, fleetHit.type)) {
      throw new Error(fleetHit.type + ' does not fit ' + cargoId + '. This mission needs: ' + mission.aircraft + '.');
    }

    var qty = '';
    if (isCheck_(cargoId)) {
      // A check ends where it started unless the pilot writes another ICAO, so the aircraft stays parked there.
      if (!ferried) ferried = String(fleetHit.parked || '').trim().toUpperCase();
    } else if (!isFree_(cargoId)) {
      qty = Math.round(Number(String(b.qty).replace(/\s/g, '').replace(',', '.')));
      if (!(qty > 0)) throw new Error('Enter how many kg you take.');
      // When editing the same mission, this booking's own kg is free to reuse.
      var room = mission.remaining + (own && own.cargoId === cargoId && own.status !== 'Cancelled' ? own.qtyNum : 0);
      if (status !== 'Cancelled' && qty > room) {
        throw new Error('Only ' + room.toLocaleString('en-US') + ' kg is available on ' + cargoId + '.');
      }
    } else if (cargoId === 'CUSTOM') {
      // Your own weight: any amount, no max, no minimum (blank = none).
      var raw = String(b.qty == null ? '' : b.qty).replace(/\s/g, '').replace(',', '.');
      if (raw !== '') {
        qty = Math.round(Number(raw));
        if (!isFinite(qty) || qty < 0) throw new Error('Write the weight as a number of kg.');
      }
      if (!ferried) throw new Error('For a custom flight, enter the arrival ICAO.');
    } else if (!ferried) {
      throw new Error('For a ' + (cargoId === 'CUSTOM' ? 'custom flight' : 'ferry') + ', enter the arrival ICAO.');
    }

    // Same aircraft already booked that day at an overlapping time?
    if (status === 'Planned' || status === 'Airborne') {
      var mine = toMinutes_(window);
      log.forEach(function (l) {
        if (l.row === editRow || l.reg !== reg || l.date !== date) return;
        if (l.status !== 'Planned' && l.status !== 'Airborne') return;
        if (bookingEnded_(l)) return;             // that booking's time has already passed
        var other = toMinutes_(l.window);
        var overlap = !mine || !other || (mine[0] < other[1] && other[0] < mine[1]);
        if (overlap) {
          throw new Error(reg + ' is already booked on ' + date + (l.window ? ' ' + l.window : '') +
            ' by ' + (l.pilot || 'another pilot') + ' (' + l.cargoId + ').');
        }
      });
    }

    var completing = status === 'Completed' && !(own && own.status === 'Completed');
    var fd = completing ? flightDetails_({ off: b.off, on: b.on, url: b.url, sim: b.sim }) : null;
    var dep = completing ? departureOf_(ss, { cargoId: cargoId, reg: reg, dep: mission ? mission.dep : '' }) : '';
    var row = editRow || firstFreeRow_(sh);
    if (!editRow) fillFormulas_(sh, row);
    sh.getRange(row, 2).setValue(cargoId);
    sh.getRange(row, 6, 1, 7).setValues([[pilot, callsign, type, reg, Utilities.parseDate(date, tz, 'yyyy-MM-dd'), window, qty]]);
    sh.getRange(row, 16, 1, 2).setValues([[status, ferried]]);
    ensureUidCol_(sh);
    sh.getRange(row, DESC_COL).setValue(cargoId === 'CUSTOM' ? String(b.desc || '').trim().slice(0, 200) : '');
    if (!editRow) sh.getRange(row, UID_COL).setValue(String(user.uid));        // new booking: remember who booked it
    else if (!own.uid && owns_(user, own)) sh.getRange(row, UID_COL).setValue(String(user.uid));
    if (completing) writeFlight_(sh, row, fd, dep);
    SpreadsheetApp.flush();
    if (completing) { try { countFlights_(ss, fd.nm ? { row: row, nm: fd.nm } : null); } catch (e) { console.warn('stats: ' + e); } }
    if (completing) sendRow_(ss, row);
    if (status === 'Completed' || status === 'Cancelled') tidyLog_(ss);
    return data_(user);
  } finally {
    lock.releaseLock();
  }
}

function updateStatus(token, row, status, ferried, key, flight) {
  var user = auth_(token);
  row = Number(row);
  status = clean_(status);
  ferried = clean_(ferried).toUpperCase();
  if (STATUSES.indexOf(status) < 0) throw new Error('Unknown status.');
  if (ferried && !/^[A-Z0-9]{4}$/.test(ferried)) throw new Error('The ICAO code must be 4 letters, e.g. ENGM.');
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = SpreadsheetApp.getActive().getSheetByName('Pilot Log');
    if (!(row >= 3) || row > sh.getLastRow() || !sh.getRange(row, 2).getValue()) throw new Error('That booking no longer exists.');
    var cur = readLog_(SpreadsheetApp.getActive(), SpreadsheetApp.getActive().getSpreadsheetTimeZone()).filter(function (l) { return l.row === row; })[0];
    if (key && (!cur || rowKey_(cur) !== key)) {
      throw new Error('The Pilot Log changed (a row was removed). Nothing was saved. Press Refresh and try again.');
    }
    if (!owns_(user, cur) && !user.admin) throw new Error('You can only change your own bookings.');
    if (status === 'Airborne' && cur.status !== 'Airborne') { checkNotAirborne_(SpreadsheetApp.getActive(), cur.reg, row); checkDeparture_(SpreadsheetApp.getActive(), cur.reg, cur.cargoId); }
    if (isCheck_(cur.cargoId) && !ferried) {
      // A check ends where the aircraft is parked unless another ICAO is given.
      var f = readFleet_(SpreadsheetApp.getActive()).filter(function (x) { return x.reg === cur.reg; })[0];
      ferried = cur.ferried || (f ? String(f.parked || '').trim().toUpperCase() : '');
    }
    var completing = status === 'Completed' && cur.status !== 'Completed';
    var fd = completing ? flightDetails_(flight) : null;           // off-block, on-block and flight link are required
    var dep = completing ? departureOf_(SpreadsheetApp.getActive(), cur) : '';
    sh.getRange(row, 16, 1, 2).setValues([[status, ferried]]);
    if (completing) writeFlight_(sh, row, fd, dep);
    SpreadsheetApp.flush();
    if (completing) { try { countFlights_(SpreadsheetApp.getActive(), fd.nm ? { row: row, nm: fd.nm } : null); } catch (e) { console.warn('stats: ' + e); } }
    if (completing) sendRow_(SpreadsheetApp.getActive(), row);
    if (status === 'Completed' || status === 'Cancelled') tidyLog_(SpreadsheetApp.getActive());
    return data_(user);
  } finally {
    lock.releaseLock();
  }
}

// ---------- Helpers ----------

function isCheck_(id) { return /^CHK-/i.test(String(id || '')); }
function isTraining_(id) { return /^TRN-/i.test(String(id || '')); }
/** FERRY and CUSTOM: fly from wherever the aircraft is parked to any ICAO, no payload. */
function isFree_(id) { return id === 'FERRY' || id === 'CUSTOM'; }
function isNoCargo_(id) { return isFree_(id) || isCheck_(id) || isTraining_(id); }

// ---------- Moving aircraft by hand (admin) ----------
// Fleet M = ICAO set by an admin, N = the aircraft's move count (H) at that moment. Parked At (D) uses M while
// no new flight has been completed for the aircraft; the next completed flight moves it as usual.
var FLEET_MOVE_COL = 13;
function setParking_(ss, reg, icao) {
  var sh = ss.getSheetByName('Fleet'), d = sh.getRange('A4:H60').getValues();
  for (var i = 0; i < d.length; i++) {
    if (String(d[i][0]) !== reg) continue;
    if (icao) sh.getRange(i + 4, FLEET_MOVE_COL, 1, 2).setValues([[icao, Number(d[i][7]) || 0]]);
    else sh.getRange(i + 4, FLEET_MOVE_COL, 1, 2).clearContent();
    return true;
  }
  return false;
}
/** Admin: move an aircraft, e.g. after a flight was filed on the website. icao 'HOME' = back to its home base. */
function adminMoveAircraft(token, reg, icao) {
  var user = auth_(token);
  if (!user.admin) throw new Error('Only admins can move aircraft.');
  reg = String(reg || ''); icao = String(icao || '').trim().toUpperCase();
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActive(), f = readFleet_(ss).filter(function (x) { return x.reg === reg; })[0];
    if (!f) throw new Error('Unknown registration ' + reg + '.');
    if (f.status === 'Airborne') throw new Error(reg + ' is airborne. Move it when the flight has been completed.');
    if (icao === 'HOME') icao = f.home;
    if (!/^[A-Z]{4}$/.test(icao)) throw new Error('Write the ICAO code with 4 letters, for example ESSA.');
    setParking_(ss, reg, icao);
    SpreadsheetApp.flush();
    return data_(user);
  } finally { lock.releaseLock(); }
}

// ---------- Logging to the website (vswaf.eu) ----------
// Script Properties: SITE_URL (where the website receives flights, e.g. https://vswaf.eu/api/app-sorties)
//                    SITE_KEY (a long secret; the website must have the same one).
// Without them flights are kept as "pending" and sent as soon as they are set.

/** Checks the off-block, on-block and flight link a pilot enters when the flight is Completed. */
function flightDetails_(f) {
  f = f || {};
  var t = function (v, name) {
    v = String(v || '').replace(/\D/g, '');
    if (!/^\d{4}$/.test(v) || +v.slice(0, 2) > 23 || +v.slice(2) > 59) throw new Error('Write ' + name + ' as 4 digits in Zulu, for example 1412.');
    return v;
  };
  var off = t(f.off, 'off-block'), on = t(f.on, 'on-block');
  var url = String(f.url || '').trim();
  if (url && (!/^https:\/\/\S+\.\S+/i.test(url) || url.length > 500)) throw new Error('The flight link has to start with https://');   // the link is optional
  // From MSFS (desktop app): the landing and the distance flown. Only plausible numbers are kept.
  var land = '', simNm = 0, s = f.sim;
  if (s && typeof s === 'object') {
    var fpm = Math.round(Number(s.fpm)), g = Math.round(Number(s.g) * 100) / 100;
    if (isFinite(fpm) && fpm <= 0 && fpm > -3000 && isFinite(g) && g > 0 && g < 6) land = fpm + '|' + g.toFixed(2);
    var n = Number(s.nm); if (isFinite(n) && n > 0 && n < 9000) simNm = Math.round(n);
  }
  return { off: off, on: on, url: url, landing: land, nm: simNm };
}
/** Where the flight started: the mission's departure, or where the aircraft was parked for ferry/custom/check flights. */
function departureOf_(ss, l) {
  if (!isFree_(l.cargoId) && !isCheck_(l.cargoId) && l.dep && l.dep !== '—') return l.dep;
  var f = readFleet_(ss).filter(function (x) { return x.reg === l.reg; })[0];
  return f ? String(f.parked || '').trim().toUpperCase() : (l.dep || '');
}
function writeFlight_(sh, row, fd, dep) {
  ensureUidCol_(sh);
  sh.getRange(row, OFF_COL, 1, 2).setNumberFormat('@');
  sh.getRange(row, OFF_COL, 1, DEP_COL - OFF_COL + 1).setValues([[fd.off, fd.on, fd.url, Utilities.getUuid(), 'pending', dep]]);
  sh.getRange(row, LAND_COL).setValue(fd.landing || '');
}
function blockMinutes_(off, on) {
  var m = function (t) { return +t.slice(0, 2) * 60 + +t.slice(2); };
  return (m(on) - m(off) + 1440) % 1440;
}
function missionKind_(id) {
  return id === 'FERRY' ? 'FERRY' : id === 'CUSTOM' ? 'CUSTOM' : isCheck_(id) ? 'CHECK' : isTraining_(id) ? 'TRAINING' : 'CARGO';
}
/** Aircraft names as the website writes them. Types not listed are sent without the part in brackets ("Tp 106 (Global 6500)" → "Tp 106"). */
var SITE_AIRCRAFT = { 'C-17': 'Boeing C-17 Globemaster III', 'Hkp 16': 'Hkp 16 Black Hawk' };
function siteAircraft_(type) { return SITE_AIRCRAFT[type] || String(type || '').replace(/\s*\(.*\)\s*$/, ''); }
/** Registration as the website writes it: "SAC 02 (08-0002)" → "080002", "84001" → "84001". */
function siteReg_(reg) {
  var m = String(reg || '').match(/\(([^)]*)\)/);
  return String(m ? m[1] : reg || '').replace(/[^0-9A-Za-z]/g, '');
}
/** What the website gets for one flight: only what its logbook shows. "id" is unique per flight, so a resend updates instead of adding a copy. */
function sitePayload_(l) {
  var t = function (v) { return v.slice(0, 2) + ':' + v.slice(2); };
  return {
    id: l.flightUid,
    date: l.date,
    pilot: l.pilot,
    callsign: l.callsign,
    departure: l.flightDep || l.dep,
    arrival: (l.parked || l.ferried || l.dst || '').toUpperCase(),
    aircraft: siteAircraft_(l.type),
    registration: siteReg_(l.reg),
    offBlock: t(l.offBlock),
    onBlock: t(l.onBlock),
    link: l.url || ''
  };
}
/** Sends one Completed flight to the website and writes the result in the Website column. */
function sendRow_(ss, row) {
  var l = readLog_(ss, ss.getSpreadsheetTimeZone()).filter(function (x) { return x.row === row; })[0];
  if (!l || l.status !== 'Completed' || !l.flightUid) return false;
  var sh = ss.getSheetByName('Pilot Log'), props = PropertiesService.getScriptProperties();
  var url = props.getProperty('SITE_URL'), key = props.getProperty('SITE_KEY'), result;
  if (!url || !key) result = 'pending (website not set up yet)';
  else {
    try {
      var r = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + key }, payload: JSON.stringify(sitePayload_(l)) });
      var code = r.getResponseCode();
      result = code >= 200 && code < 300 ? 'sent ' + Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd HH:mm') + 'Z'
                                         : 'error ' + code + ': ' + String(r.getContentText()).slice(0, 120);
    } catch (e) { result = 'error: ' + String(e.message || e).slice(0, 120); }
  }
  sh.getRange(row, SITE_COL).setValue(result);
  return /^sent/.test(result);
}
/** Sends every Completed flight that hasn't reached the website yet (max 10 at a time). Call with the lock held. */
function retryPending_(ss) {
  var sent = 0, todo = readLog_(ss, ss.getSpreadsheetTimeZone()).filter(function (l) {
    return l.status === 'Completed' && l.flightUid && !/^sent/i.test(l.site);
  }).slice(0, 10);
  todo.forEach(function (l) { if (sendRow_(ss, l.row)) sent++; });
  if (todo.length) SpreadsheetApp.flush();
  return sent;
}
/** At most every 5 minutes, when someone has the app open. */
function retryPendingSoon_() {
  var cache = CacheService.getScriptCache();
  if (cache.get('siteRetry')) return;
  cache.put('siteRetry', '1', 300);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try { retryPending_(SpreadsheetApp.getActive()); } catch (e) { console.warn('retryPending_: ' + e); } finally { lock.releaseLock(); }
}
/** Owner or admin: try to send one flight to the website again. */
function resendFlight(token, row, key) {
  var user = auth_(token);
  row = Number(row);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActive();
    var cur = readLog_(ss, ss.getSpreadsheetTimeZone()).filter(function (l) { return l.row === row; })[0];
    if (!cur || (key && rowKey_(cur) !== key)) throw new Error('The Pilot Log changed. Press Refresh and try again.');
    if (!owns_(user, cur) && !user.admin) throw new Error('You can only send your own flights.');
    var ok = sendRow_(ss, row);
    SpreadsheetApp.flush();
    var d = data_(user);
    d.resendOk = ok;
    return d;
  } finally { lock.releaseLock(); }
}

// ---------- Qualification checks ----------
// The 'Checks' tab lists every check: ID (same as on the Cargo Board), aircraft type, name, valid days.
// Cell G2 holds the date from which expired checks block bookings (before that they only warn).
function readChecks_(ss) {
  var sh = ss.getSheetByName('Checks');
  if (!sh || sh.getLastRow() < 3) return { list: [], blockFrom: '' };
  var tz = ss.getSpreadsheetTimeZone();
  var g2 = sh.getRange('G2').getValue();
  var blockFrom = g2 instanceof Date ? Utilities.formatDate(g2, tz, 'yyyy-MM-dd') : String(g2 || '').trim();
  var list = sh.getRange(3, 1, sh.getLastRow() - 2, 4).getDisplayValues()
    .filter(function (r) { return r[0] && r[1]; })
    .map(function (r) { return { id: r[0].trim(), type: r[1].trim(), name: r[2].trim(), days: Number(r[3]) || 90 }; });
  return { list: list, blockFrom: blockFrom };
}
function addDays_(ymd, days) {
  var d = String(ymd).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!d) return '';
  return new Date(Date.UTC(+d[1], +d[2] - 1, +d[3]) + days * 864e5).toISOString().slice(0, 10);
}
/** Every check for every pilot who owns a completed check flight: { key: {name, done: {checkId: lastDate}} } */
function checkHistory_(log) {
  var out = {};
  log.forEach(function (l) {
    if (!isCheck_(l.cargoId) || l.status !== 'Completed' || !/^\d{4}-\d{2}-\d{2}$/.test(l.date)) return;
    var key = l.uid ? 'id:' + l.uid : 'name:' + (l.pilot || '').toLowerCase();
    var p = out[key] || (out[key] = { name: l.pilot, done: {} });
    if (!p.done[l.cargoId] || p.done[l.cargoId] < l.date) p.done[l.cargoId] = l.date;   // the newest one restarts the clock
  });
  // Checks from flights that were cleaned out of the Pilot Log
  var pilots = pilots_();
  Object.keys(pilots).forEach(function (k) {
    var c = pilots[k].checks; if (!c) return;
    var hk = /^name:/.test(k) ? k : 'id:' + k;
    var p = out[hk] || (out[hk] = { name: pilots[k].name, done: {} });
    Object.keys(c).forEach(function (id) { if (!p.done[id] || p.done[id] < c[id]) p.done[id] = c[id]; });
  });
  return out;
}

// ---------- Keep the Pilot Log short ----------
// Each pilot keeps their KEEP_PER_PILOT newest finished flights (Completed or Cancelled). Older ones are removed,
// but first their delivered kg goes to the hidden Archive sheet (Cargo Board counts it) and their check dates
// are saved with the pilot, so missions and qualifications stay right. Planned and Airborne are never touched.
// Call with the script lock held.
function trimLog_(ss) {
  try { countFlights_(ss); } catch (e) { console.warn('stats: ' + e); }   // never remove a flight before it is in the stats
  var sh = ss.getSheetByName('Pilot Log'), log = readLog_(ss, ss.getSpreadsheetTimeZone()), groups = {};
  log.forEach(function (l) {
    if (l.status !== 'Completed' && l.status !== 'Cancelled') return;
    if (l.status === 'Completed' && l.flightUid && !/^sent/i.test(l.site)) return;   // not on the website yet: keep it
    if (l.status === 'Completed' && !l.counted) return;                             // not in the stats yet: keep it
    var k = l.uid ? String(l.uid) : 'name:' + String(l.pilot || '').toLowerCase();
    (groups[k] = groups[k] || []).push(l);
  });
  var old = [], pilots = pilots_(), kg = {};
  Object.keys(groups).forEach(function (k) {
    var g = groups[k].sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : b.row - a.row; });
    g.slice(KEEP_PER_PILOT).forEach(function (l) {
      old.push(l);
      if (l.status !== 'Completed') return;
      if (isCheck_(l.cargoId) && /^\d{4}-\d{2}-\d{2}$/.test(l.date)) {
        var p = pilots[k] || (pilots[k] = { name: l.pilot, ratings: {} });
        p.checks = p.checks || {};
        if (!p.checks[l.cargoId] || p.checks[l.cargoId] < l.date) p.checks[l.cargoId] = l.date;
      } else if (!isNoCargo_(l.cargoId) && l.qtyNum > 0) {
        kg[l.cargoId] = (kg[l.cargoId] || 0) + l.qtyNum;
      }
    });
  });
  if (!old.length) return 0;
  // 1. Save what the removed rows counted for
  var ar = ss.getSheetByName('Archive');
  if (!ar) { ar = ss.insertSheet('Archive'); ar.getRange(1, 1, 1, 2).setValues([['Cargo ID', 'Delivered kg (removed from Pilot Log)']]); ar.hideSheet(); }
  var ids = Object.keys(kg);
  if (ids.length) {
    var last = ar.getLastRow(), rows = last >= 2 ? ar.getRange(2, 1, last - 1, 2).getValues() : [];
    ids.forEach(function (id) {
      var hit = rows.filter(function (r) { return String(r[0]) === id; })[0];
      if (hit) hit[1] = (Number(hit[1]) || 0) + kg[id]; else rows.push([id, kg[id]]);
    });
    ar.getRange(2, 1, rows.length, 2).setValues(rows);
  }
  savePilots_(pilots);
  var parkedBefore = {};
  readFleet_(ss).forEach(function (f) { parkedBefore[f.reg] = f.parked; });
  // 2. Clear the old rows (only the fields pilots fill in, so the formulas stay)
  var max = sh.getMaxColumns(), a1 = [];
  old.forEach(function (l) {
    var r = l.row;
    a1.push('B' + r, 'F' + r + ':L' + r, 'P' + r + ':Q' + r);
    if (max >= UID_COL) a1.push('T' + r);
    if (max >= DESC_COL) a1.push('U' + r + ':' + colLetter_(Math.max(DESC_COL, Math.min(max, LAST_COL))) + r);
  });
  sh.getRangeList(a1).clearContent();
  SpreadsheetApp.flush();
  // 3. An aircraft whose last flight was removed keeps standing where it was
  var moved = 0;
  readFleet_(ss).forEach(function (f) {
    if (parkedBefore[f.reg] && f.parked !== parkedBefore[f.reg]) { setParking_(ss, f.reg, parkedBefore[f.reg]); moved++; }
  });
  if (moved) SpreadsheetApp.flush();
  return old.length;
}
function tidyLog_(ss) { try { trimLog_(ss); } catch (e) { console.warn('trimLog_: ' + e); } }
function doneFor_(hist, user) {
  var a = hist['id:' + user.uid], b = hist['name:' + (user.name || '').toLowerCase()], done = {};
  [b, a].forEach(function (p) { if (p) Object.keys(p.done).forEach(function (k) { if (!done[k] || done[k] < p.done[k]) done[k] = p.done[k]; }); });
  return done;
}
function pilotKey_(user) { return user.uid && user.uid !== '-' ? String(user.uid) : 'name:' + String(user.name || '').toLowerCase(); }

/** One pilot's checks: [{id, type, name, days, rated, last, validUntil, initial, state: ok|soon|expired|never|unrated}] */
function qualList_(checks, done, today, ratings) {
  var soon = addDays_(today, 14);
  ratings = ratings || {};
  return checks.list.map(function (c) {
    var rated = ratings[c.type] || '';
    var last = done[c.id] || '', until = last ? addDays_(last, c.days) : '';
    var creditUntil = rated ? addDays_(rated, c.days) : '';           // ticked = all checks done that day
    var eff = [until, creditUntil].filter(String).sort().pop() || '';
    var state = !rated ? 'unrated' : !eff ? 'never' : eff < today ? 'expired' : eff <= soon ? 'soon' : 'ok';
    return { id: c.id, type: c.type, name: c.name, days: c.days, rated: rated, last: last, validUntil: rated ? eff : '',
             initial: !!creditUntil && eff === creditUntil && until < creditUntil, state: state };
  });
}
/** Can this pilot fly cargo with this aircraft type? */
function qualFor_(ss, tz, log, user, type) {
  var checks = readChecks_(ss), today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  var mine = qualList_(checks, doneFor_(checkHistory_(log), user), today, ratingsFor_(pilots_(), user)).filter(function (q) { return q.type === type; });
  if (mine.length && mine[0].state === 'unrated') return { ok: false, unrated: true, problems: [] };
  var bad = mine.filter(function (q) { return q.state === 'expired' || q.state === 'never'; });
  var blocking = !checks.blockFrom || today >= checks.blockFrom;
  return {
    ok: !bad.length || !blocking,
    problems: bad.map(function (q) { return q.name + (q.state === 'never' ? ' (never flown)' : ' (expired ' + q.validUntil + ')'); })
  };
}

/** True when a booking's date + end of Book b/w (Zulu) is in the past. No time = the whole day (Zulu). */
function bookingEnded_(l) {
  var d = String(l.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!d) return false;
  var day = Date.UTC(+d[1], +d[2] - 1, +d[3]), w = toMinutes_(l.window);
  return (w ? day + w[1] * 60000 : day + 1440 * 60000) <= Date.now();
}

/** An aircraft can only go Airborne from the mission's departure airport (FERRY can leave from anywhere). */
/** One aircraft can only be in the air once: block Airborne while another flight with the same reg is Airborne. */
function checkNotAirborne_(ss, reg, row) {
  var other = readLog_(ss, ss.getSpreadsheetTimeZone()).filter(function (l) { return l.reg === reg && l.status === 'Airborne' && l.row !== row; })[0];
  if (other) {
    throw new Error('Aircraft already airborne: ' + reg + ' is in the air on ' + other.deliveryId + ' (' + (other.callsign || other.pilot || 'another pilot') +
      '). It has to be set to Completed before ' + reg + ' can go Airborne again.');
  }
}
function checkDeparture_(ss, reg, cargoId) {
  if (!cargoId || isFree_(cargoId) || isCheck_(cargoId)) return;      // ferries and checks can start anywhere; training starts at its departure
  var f = readFleet_(ss).filter(function (x) { return x.reg === reg; })[0];
  var m = readMissions_(ss).filter(function (x) { return x.id === cargoId; })[0];
  var parked = f ? String(f.parked || '').trim().toUpperCase() : '';
  var dep = m ? String(m.dep || '').trim().toUpperCase() : '';
  if (parked && dep && parked !== dep) {
    throw new Error('Aircraft at the wrong airport: ' + reg + ' is parked at ' + parked + ', but ' + cargoId +
      ' departs from ' + dep + '. Ferry it to ' + dep + ' first, then set the flight to Airborne.');
  }
}

/** Same rule as the app: "C-130" fits "Tp 84 (C-130)", "Tp 102" fits "Tp 102 (Gulfstream)", "Any" fits all. */
function fitsType_(aircraft, type) {
  var norm = function (t) { return String(t || '').toLowerCase().replace(/[\s-]/g, ''); };
  var list = String(aircraft || '').split(',').map(norm).filter(String);
  if (!list.length || list.indexOf('any') >= 0) return true;
  var t = norm(type), inner = (t.match(/\(([^)]*)\)/) || [])[1] || '', base = t.replace(/\(.*\)/, '');
  return list.some(function (a) { return a === t || a === base || a === inner; });
}

/** Columns with formulas in the Pilot Log (A, C–E, M–O, R–S). If a row lost them, copy them from a row that has them. */
var FORMULA_COLS = [1, 3, 4, 5, 13, 14, 15, 18, 19];
function fillFormulas_(sh, row) {
  var last = Math.max(sh.getLastRow(), row);
  FORMULA_COLS.forEach(function (c) {
    var cell = sh.getRange(row, c);
    if (cell.getFormula()) return;
    var f = sh.getRange(3, c, last - 2, 1).getFormulas();
    for (var i = 0; i < f.length; i++) {
      if (f[i][0]) { sh.getRange(i + 3, c).copyTo(cell, SpreadsheetApp.CopyPasteType.PASTE_FORMULA, false); return; }
    }
  });
}

/** Makes sure column T exists, has a header and is hidden. */
function ensureUidCol_(sh) {
  if (sh.getMaxColumns() < UID_COL) sh.insertColumnsAfter(sh.getMaxColumns(), UID_COL - sh.getMaxColumns());
  var head = sh.getRange(2, UID_COL);
  if (!head.getValue()) { head.setValue('Discord ID (auto)'); sh.hideColumns(UID_COL); }
  if (sh.getMaxColumns() < DESC_COL) sh.insertColumnsAfter(sh.getMaxColumns(), DESC_COL - sh.getMaxColumns());
  var dh = sh.getRange(2, DESC_COL);
  if (!dh.getValue()) dh.setValue('Custom cargo');
  if (sh.getMaxColumns() < LAST_COL) sh.insertColumnsAfter(sh.getMaxColumns(), LAST_COL - sh.getMaxColumns());
  var fh = sh.getRange(2, OFF_COL, 1, DEP_COL - OFF_COL + 1);
  if (!fh.getValues()[0][0]) {
    fh.setValues([['Off-block (Z)', 'On-block (Z)', 'Flight link', 'Flight ID (auto)', 'Website', 'From (auto)']]);
    sh.getRange(3, OFF_COL, sh.getMaxRows() - 2, 2).setNumberFormat('@');    // keep 0905 as 0905
    sh.hideColumns(FUID_COL); sh.hideColumns(DEP_COL);
  }
  var lh = sh.getRange(2, LAND_COL, 1, 2);
  if (!lh.getValues()[0][0]) { lh.setValues([['Landing fpm|G (auto)', 'Stats (auto)']]); sh.hideColumns(LAND_COL, 2); }
}
function colLetter_(n) { var s = ''; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }

function firstFreeRow_(sh) {
  var last = sh.getLastRow();
  var ids = sh.getRange(3, 2, Math.max(last - 2, 1), 1).getValues();
  for (var i = 0; i < ids.length; i++) if (ids[i][0] === '') return i + 3;
  // Log is full: add a row with the same formulas as the one above.
  sh.insertRowAfter(last);
  sh.getRange(last, 1, 1, 19).copyTo(sh.getRange(last + 1, 1, 1, 19));
  ['B', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'P', 'Q'].forEach(function (c) { sh.getRange(c + (last + 1)).clearContent(); });
  return last + 1;
}

// Identifies a booking even if rows above it are deleted.
function rowKey_(l) {
  return [l.deliveryId, l.cargoId, l.pilot, l.reg, l.date, l.window].join('|');
}

function toMinutes_(w) {
  var m = String(w || '').match(/(\d{1,2}):?(\d{2})\s*[-–]\s*(\d{1,2}):?(\d{2})/);
  if (!m) return null;
  var a = Number(m[1]) * 60 + Number(m[2]), b = Number(m[3]) * 60 + Number(m[4]);
  if (b <= a) b += 24 * 60;
  return [a, b];
}

function clean_(v) {
  return String(v === undefined || v === null ? '' : v).trim().slice(0, 120);
}


// ---------- Stats (My stats / All pilots) ----------
// Every Completed flight is counted once in the hidden "Pilot Stats" sheet (one row per pilot, the numbers as JSON),
// and marked "y" in Pilot Log column AC. So the stats keep everything even after old rows are cleaned up.
var STATS_SHEET = 'Pilot Stats';
var SMOOTH_FPM = -150;          // a landing at -150 fpm or softer is SMOOTH
var APT_ = {
  ESSL: [58.406, 15.681], LKCV: [49.940, 15.382], EGLF: [51.276, -0.776], SBBR: [-15.870, -47.921], SKBO: [4.702, -74.147],
  BGSF: [67.017, -50.689], BGTL: [76.531, -68.703], BIKF: [63.985, -22.606], BKPR: [42.573, 21.036], CYOW: [45.323, -75.669],
  EBMB: [50.901, 4.484], EDDB: [52.362, 13.501], EDDH: [53.630, 9.988], EGPH: [55.950, -3.373], LBSF: [42.695, 23.406], LFST: [48.538, 7.628], LIML: [45.445, 9.277], LZIB: [48.170, 17.213],
  EDDM: [48.354, 11.786], EDDS: [48.690, 9.222], EETN: [59.413, 24.833],
  EFHK: [60.317, 24.963], EFRO: [66.565, 25.830], EFTP: [61.414, 23.604], EFTU: [60.514, 22.263], EGPK: [55.509, -4.587],
  EGSC: [52.205, 0.175], EGVA: [51.682, -1.790], EGWU: [51.553, -0.418], EHAM: [52.309, 4.764], EHEH: [51.450, 5.374],
  EHGR: [51.567, 4.932], EHLW: [53.229, 5.761], EIDW: [53.421, -6.270], EKCH: [55.618, 12.656], EKKA: [56.297, 9.125],
  EKRN: [55.063, 14.760], ELLX: [49.627, 6.211], ENAN: [69.293, 16.144], ENAT: [69.976, 23.372], ENBO: [67.269, 14.365],
  ENBR: [60.294, 5.218], ENDU: [69.056, 18.540], ENEV: [68.491, 16.678], ENGM: [60.194, 11.100], ENKR: [69.725, 29.891],
  ENNA: [70.069, 24.973], ENRE: [61.186, 11.380], ENRY: [59.379, 10.786], ENTC: [69.683, 18.919], ENVA: [63.458, 10.924],
  ENZV: [58.877, 5.638], EPKK: [50.078, 19.785], EPPO: [52.421, 16.826], EPWA: [52.166, 20.967], EPWR: [51.103, 16.886],
  ESCF: [58.402, 15.526], ESCM: [59.897, 17.589], ESDF: [56.267, 15.265], ESGG: [57.663, 12.280], ESGJ: [57.758, 14.069],
  ESIB: [58.427, 12.714], ESMS: [55.536, 13.376], ESMV: [57.292, 14.137], ESNQ: [67.822, 20.337], ESNY: [61.262, 17.099],
  ESOE: [59.223, 15.038], ESPA: [65.544, 22.122], ESPE: [65.875, 20.150], ESSA: [59.652, 17.919], ESSV: [57.663, 18.346],
  EVRA: [56.924, 23.971], EYKA: [54.964, 24.085], EYVI: [54.634, 25.286], GAGO: [16.248, -0.005], GATB: [16.730, -3.008],
  GCLP: [27.932, -15.387], KIAD: [38.944, -77.456], KJFK: [40.640, -73.779], KPSM: [43.078, -70.823], LDZA: [45.743, 16.069],
  LEMD: [40.472, -3.561], LEZG: [41.666, -1.042], LFPB: [48.969, 2.441], LGAV: [37.936, 23.945], LGSA: [35.532, 24.150],
  LHBP: [47.437, 19.256], LHKE: [46.917, 19.749], LHPA: [47.364, 17.501], LICZ: [37.401, 14.922], LIPA: [46.032, 12.597],
  LIRF: [41.800, 12.239], LJCE: [45.900, 15.530], LKPR: [50.101, 14.260], LOWW: [48.110, 16.570], LPPT: [38.781, -9.136],
  LRCK: [44.362, 28.488], LROP: [44.571, 26.085], LSGG: [46.238, 6.109], LSMP: [46.844, 6.915], LTAG: [37.002, 35.426],
  LTAN: [37.979, 32.562], MTPP: [18.580, -72.293], OAKB: [34.566, 69.212], OAMS: [36.707, 67.210], OJMS: [31.827, 36.782],
  OLBA: [33.821, 35.488], OMAA: [24.433, 54.651], ORBI: [33.262, 44.235], ORER: [36.237, 43.963], PANC: [61.174, -149.996],
  RJTT: [35.552, 139.780], TNCM: [18.041, -63.109], UDYZ: [40.147, 44.396], UGTB: [41.669, 44.955], VIDP: [28.566, 77.103]
};
var COUNTRY_ = { ES: 'Sweden', EN: 'Norway', EF: 'Finland', EK: 'Denmark', BI: 'Iceland', BG: 'Greenland', ED: 'Germany', ET: 'Germany',
  EH: 'Netherlands', EB: 'Belgium', EL: 'Luxembourg', EG: 'United Kingdom', EI: 'Ireland', LF: 'France', LE: 'Spain', GC: 'Spain',
  LP: 'Portugal', LI: 'Italy', LS: 'Switzerland', LO: 'Austria', LK: 'Czechia', LZ: 'Slovakia', LH: 'Hungary', EP: 'Poland', EE: 'Estonia',
  EV: 'Latvia', EY: 'Lithuania', LJ: 'Slovenia', LD: 'Croatia', LB: 'Bulgaria', LR: 'Romania', LG: 'Greece', LT: 'Türkiye', BK: 'Kosovo',
  UG: 'Georgia', UD: 'Armenia', OA: 'Afghanistan', OR: 'Iraq', OJ: 'Jordan', OL: 'Lebanon', OM: 'United Arab Emirates', VI: 'India',
  RJ: 'Japan', PA: 'United States', TN: 'Sint Maarten', MT: 'Haiti', GA: 'Mali', SB: 'Brazil', SK: 'Colombia' };
function country_(icao) {
  icao = String(icao || '').toUpperCase();
  if (!/^[A-Z]{4}$/.test(icao) || icao === 'ZZZZ') return '';
  if (icao[0] === 'K') return 'United States';
  if (icao[0] === 'C') return 'Canada';
  return COUNTRY_[icao.slice(0, 2)] || '';
}
function distNm_(a, b) {
  var r = Math.PI / 180, x = Math.sin((b[0] - a[0]) * r / 2), y = Math.sin((b[1] - a[1]) * r / 2);
  return 3440 * 2 * Math.asin(Math.sqrt(x * x + Math.cos(a[0] * r) * Math.cos(b[0] * r) * y * y));
}
function statsSheet_(ss) {
  var sh = ss.getSheetByName(STATS_SHEET);
  if (!sh) { sh = ss.insertSheet(STATS_SHEET); sh.getRange(1, 1, 1, 3).setValues([['Pilot key', 'Name', 'Stats (auto, do not edit)']]); sh.hideSheet(); }
  return sh;
}
function readStats_(ss) {
  var sh = ss.getSheetByName(STATS_SHEET), out = {};
  if (!sh) return out;
  var last = sh.getLastRow();
  if (last < 2) return out;
  sh.getRange(2, 1, last - 1, 3).getValues().forEach(function (r, i) {
    if (!r[0]) return;
    var s = {}; try { s = JSON.parse(r[2] || '{}'); } catch (e) {}
    out[String(r[0])] = { row: i + 2, name: String(r[1] || ''), s: s };
  });
  return out;
}
function bump_(o, k, n) { if (k) o[k] = (o[k] || 0) + (n || 1); }
/** Adds one Completed flight to its pilot's numbers. */
function addFlight_(s, l, nm) {
  var min = /^\d{4}$/.test(l.offBlock) && /^\d{4}$/.test(l.onBlock) ? blockMinutes_(l.offBlock, l.onBlock) : 0;
  var dep = String(l.flightDep || l.dep || '').toUpperCase(), arr = String(l.parked || l.ferried || l.dst || '').toUpperCase();
  if (!nm && APT_[dep] && APT_[arr] && dep !== arr) nm = Math.round(distNm_(APT_[dep], APT_[arr]));
  var kg = isNoCargo_(l.cargoId) ? 0 : (l.qtyNum || 0);
  var month = String(l.date || '').slice(0, 7), type = String(l.type || '').replace(/\s*\(.*\)\s*$/, '');
  ['n', 'min', 'nm', 'kg'].forEach(function (k) { s[k] = s[k] || 0; });
  s.n++; s.min += min; s.nm += nm || 0; s.kg += kg;
  s.types = s.types || {}; s.apts = s.apts || {}; s.routes = s.routes || {}; s.ctry = s.ctry || {}; s.m = s.m || {};
  bump_(s.types, type); bump_(s.apts, /^[A-Z]{4}$/.test(arr) && arr !== 'ZZZZ' ? arr : '');
  if (/^[A-Z]{4}$/.test(dep) && /^[A-Z]{4}$/.test(arr) && dep !== arr) bump_(s.routes, [dep, arr].sort().join('-'));
  [country_(dep), country_(arr)].forEach(function (c) { if (c) s.ctry[c] = 1; });
  if (min && (!s.longest || min > s.longest.min)) s.longest = { min: min, dep: dep, arr: arr, nm: nm || 0 };
  if (!s.since || month < s.since) s.since = month;
  var mm = s.m[month] = s.m[month] || { n: 0, min: 0, kg: 0, nm: 0 };
  mm.n++; mm.min += min; mm.kg += kg; mm.nm += nm || 0;
  var lp = String(l.landing || '').split('|');
  if (lp.length === 2 && isFinite(+lp[0]) && isFinite(+lp[1])) {
    var land = { fpm: +lp[0], g: +lp[1], type: type, apt: arr, date: l.date };
    if (!s.best || land.fpm > s.best.fpm) s.best = land;
    if (!mm.best || land.fpm > mm.best.fpm) mm.best = land;
    if (!s.maxG || land.g > s.maxG.g) s.maxG = land;
    s.land = (s.land || []).concat([land.fpm]).slice(-20);
    s.streak = land.fpm >= SMOOTH_FPM ? (s.streak || 0) + 1 : 0;
    s.bestStreak = Math.max(s.bestStreak || 0, s.streak);
  }
  // keep 13 months
  Object.keys(s.m).sort().slice(0, -13).forEach(function (k) { delete s.m[k]; });
}
/** Counts every Completed flight that isn't counted yet. extra = { row, nm } for the flight just completed (distance from MSFS). Call with the script lock held. */
function countFlights_(ss, extra) {
  var sh = ss.getSheetByName('Pilot Log');
  ensureUidCol_(sh);
  var todo = readLog_(ss, ss.getSpreadsheetTimeZone()).filter(function (l) { return l.status === 'Completed' && !l.counted; });
  if (!todo.length) return 0;
  var st = readStats_(ss), ssh = statsSheet_(ss), changed = {};
  todo.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.row - b.row; });
  todo.forEach(function (l) {
    var k = l.uid ? String(l.uid) : 'name:' + String(l.pilot || '').toLowerCase();
    var p = st[k] || (st[k] = { row: 0, name: l.pilot, s: {} });
    p.name = l.pilot || p.name;
    addFlight_(p.s, l, extra && extra.row === l.row ? extra.nm : 0);
    changed[k] = true;
  });
  Object.keys(changed).forEach(function (k) {
    var p = st[k], vals = [[k, p.name, JSON.stringify(p.s)]];
    if (p.row) ssh.getRange(p.row, 1, 1, 3).setValues(vals);
    else { ssh.appendRow(vals[0]); p.row = ssh.getLastRow(); }
  });
  var a1 = todo.map(function (l) { return colLetter_(STATS_COL) + l.row; });
  sh.getRangeList(a1).setValue('y');
  SpreadsheetApp.flush();
  return todo.length;
}
/** The first time the new version runs, the flights already in the Pilot Log are counted. */
function countOldFlightsOnce_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('STATS_READY')) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try { countFlights_(SpreadsheetApp.getActive()); props.setProperty('STATS_READY', '1'); }
  catch (e) { console.warn('stats: ' + e); }
  finally { lock.releaseLock(); }
}
function top_(o) { var k = Object.keys(o || {}).sort(function (a, b) { return o[b] - o[a]; })[0]; return k ? { key: k, n: o[k] } : null; }
/** What the Stats page shows: the pilot's own numbers and everyone's together. */
function statsFor_(ss, user, tz) {
  var st = readStats_(ss), month = Utilities.formatDate(new Date(), tz, 'yyyy-MM');
  var myKey = user.uid && user.uid !== '-' ? String(user.uid) : 'name:' + String(user.name || '').toLowerCase();
  var me = (st[myKey] || st['name:' + String(user.name || '').toLowerCase()] || { s: {} }).s;
  var all = { n: 0, min: 0, nm: 0, kg: 0, nMonth: 0, active: 0 }, people = [];
  Object.keys(st).forEach(function (k) {
    var s = st[k].s || {}, mm = (s.m || {})[month] || {};
    all.n += s.n || 0; all.min += s.min || 0; all.nm += s.nm || 0; all.kg += s.kg || 0; all.nMonth += mm.n || 0;
    if (mm.n) all.active++;
    people.push({ name: st[k].name, me: k === myKey || st[k].name.toLowerCase() === String(user.name || '').toLowerCase(),
      kg: s.kg || 0, min: s.min || 0, best: s.best || null, mKg: mm.kg || 0, mMin: mm.min || 0, mBest: mm.best || null });
  });
  var board = function (val, cmp) {
    return people.filter(function (p) { return val(p); }).sort(function (a, b) { return cmp(val(a), val(b)); }).slice(0, 3)
      .map(function (p) { return { name: p.name, me: p.me, v: val(p) }; });
  };
  var desc = function (a, b) { return b - a; }, land = function (a, b) { return b.fpm - a.fpm; };
  var mm = (me.m || {})[month] || {};
  return {
    month: month,
    mine: {
      n: me.n || 0, min: me.min || 0, nm: me.nm || 0, kg: me.kg || 0, since: me.since || '', longest: me.longest || null,
      best: me.best || null, maxG: me.maxG || null, land: me.land || [], streak: me.streak || 0, bestStreak: me.bestStreak || 0,
      type: top_(me.types), apt: top_(me.apts), route: top_(me.routes), countries: Object.keys(me.ctry || {}).length,
      monthBest: mm.best || null
    },
    all: all,
    boards: {
      month: { kg: board(function (p) { return p.mKg; }, desc), min: board(function (p) { return p.mMin; }, desc), best: board(function (p) { return p.mBest; }, land) },
      all: { kg: board(function (p) { return p.kg; }, desc), min: board(function (p) { return p.min; }, desc), best: board(function (p) { return p.best; }, land) }
    }
  };
}
