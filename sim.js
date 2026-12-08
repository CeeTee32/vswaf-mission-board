// vSWAF Mission Board – MSFS 2024 link (SimConnect).
// Reads the user's aircraft once a second and works out the phase of flight, block times and the landing.
// Nothing here ever stops the app: if the sim isn't running we just try again every 10 seconds.

const fs = require('fs');
let SC = null;
try { SC = require('node-simconnect'); } catch (e) { SC = null; }

const PHASES = ['Parked', 'Taxi out', 'Departure', 'Climb', 'Cruise', 'Descent', 'Approach', 'Taxi in', 'On block'];
const DEF = 1, REQ = 1;

// Values we read, in this order.
const VARS = [
  ['PLANE LATITUDE', 'degrees', 'f'],
  ['PLANE LONGITUDE', 'degrees', 'f'],
  ['PLANE ALTITUDE', 'feet', 'f'],
  ['PLANE ALT ABOVE GROUND', 'feet', 'f'],
  ['GROUND VELOCITY', 'knots', 'f'],
  ['VERTICAL SPEED', 'feet per minute', 'f'],
  ['SIM ON GROUND', 'bool', 'i'],
  ['BRAKE PARKING POSITION', 'bool', 'i'],
  ['GENERAL ENG COMBUSTION:1', 'bool', 'i'],
  ['GENERAL ENG COMBUSTION:2', 'bool', 'i'],
  ['GENERAL ENG COMBUSTION:3', 'bool', 'i'],
  ['GENERAL ENG COMBUSTION:4', 'bool', 'i'],
  ['PLANE TOUCHDOWN NORMAL VELOCITY', 'feet per second', 'f'],
  ['G FORCE', 'GForce', 'f'],
  ['AIRSPEED MACH', 'mach', 'f'],
  ['TITLE', null, 's'],
  ['ATC ID', null, 's'],
  ['LOCAL TIME', 'seconds', 'f'],          // sim clock where the aircraft is …
  ['ZULU TIME', 'seconds', 'f'],           // … and in Zulu: the difference is the time zone there
  ['INDICATED ALTITUDE', 'feet', 'f'],      // what the altimeter shows (with the pilot's baro setting)
  ['PRESSURE ALTITUDE', 'feet', 'f'],       // altitude at 1013 hPa: flight levels
  ['PLANE HEADING DEGREES TRUE', 'degrees', 'f']   // which way the nose points: the landing runway direction
];

// Time zone where the aircraft is, in seconds from Zulu (e.g. 3600 over Sweden in winter, -18000 in New York).
function tzOf(local, zulu) {
  if (!isFinite(local) || !isFinite(zulu)) return null;
  let d = ((Math.round((local - zulu) / 900) * 900) % 86400 + 86400) % 86400;
  if (d > 14 * 3600) d -= 86400;
  return d;
}

function nm(a, b) {
  const r = Math.PI / 180, x = Math.sin((b[0] - a[0]) * r / 2), y = Math.sin((b[1] - a[1]) * r / 2);
  return 3440 * 2 * Math.asin(Math.sqrt(x * x + Math.cos(a[0] * r) * Math.cos(b[0] * r) * y * y));
}
function zulu(d) { return d.toISOString().slice(11, 16).replace(':', ''); }   // "1412"

function newFlight() {
  return {
    id: Date.now().toString(36), phase: 0, times: {}, label: '', landing: null,
    offAt: null, airborneAt: null, landedAt: null, onAt: null, startPos: null, endPos: null,
    maxAlt: 0, done: false
  };
}

// The flight is saved to a file on this computer while it runs, so closing or restarting the app
// (or a crash) does not lose the block times, phase or landing. Kept for 12 hours.
const KEEP_MS = 12 * 3600 * 1000;

class SimLink {
  constructor(file) {
    this.file = file || null; this.savedAt = 0; this.savedPhase = -1; this.restored = false;
    this.connected = false; this.simName = ''; this.t = null; this.flight = newFlight(); this.last = null;
    this.target = null; this.timers = {}; this.handle = null; this.started = false; this.error = SC ? '' : 'SimConnect module missing';
    this.lastData = 0; this.touch = null; this.fresh = true; this.settle = Date.now();
    this.apts = []; this.aptBuf = []; this.aptAsked = 0;   // airports MSFS has loaded around the aircraft
    this.recordTrack = false;                                // Settings → Record flight track (off by default)
    this.logFile = null; this.logN = 0; this.logGround = 0;
    this.load();
  }

  // ---- Flight log for troubleshooting: what the app saw (phases, jumps, connection, on block checks) ----
  // A plain text file next to flight.json (vswaf-flight-log.txt), at most about 300 KB; Settings → Open flight log.
  log(msg) {
    if (!this.logFile) return;
    try {
      const line = new Date().toISOString().slice(0, 19).replace('T', ' ') + 'Z  ' + msg + '\n';
      fs.appendFileSync(this.logFile, line);
      if (++this.logN % 50 === 0) this.trimLog();
    } catch (e) {}
  }
  // Keep the last 5 flights (each starts with a ===== line), and never more than about 300 KB.
  trimLog() {
    try {
      let t = fs.readFileSync(this.logFile, 'utf8'); const mark = '===== NEW FLIGHT', starts = [];
      for (let i = t.indexOf(mark); i >= 0; i = t.indexOf(mark, i + 1)) starts.push(t.lastIndexOf('\n', i) + 1);
      if (starts.length > 5) t = t.slice(starts[starts.length - 5]);
      if (t.length > 300000) t = t.slice(t.indexOf('\n', t.length - 150000) + 1);
      fs.writeFileSync(this.logFile, t);
    } catch (e) {}
  }
  pos(t) { return t ? t.lat.toFixed(4) + ',' + t.lon.toFixed(4) + (this.aptAt([t.lat, t.lon]) ? ' (' + this.aptAt([t.lat, t.lon]) + ')' : '') : '-'; }

  load() {
    if (!this.file) return;
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!s || !s.flight || Date.now() - Number(s.savedAt || 0) > KEEP_MS) { try { fs.unlinkSync(this.file); } catch (e) {} return; }   // too old: delete it
      if (s.flight.phase > 0 || s.flight.done) { this.flight = Object.assign(newFlight(), s.flight); this.restored = true; this.log('App started: saved flight restored, phase ' + PHASES[this.flight.phase] + (this.flight.done ? ' (on block)' : '')); }
      if (s.last && s.last.done) this.last = s.last;
    } catch (e) { /* no saved flight */ }
  }

  // Written on every phase change and otherwise every 15 seconds while a flight is going on.
  save(force) {
    if (!this.file) return;
    const f = this.flight, active = f.phase > 0 || f.done;
    if (!active && !this.last) { if (this.savedPhase !== -2) { this.savedPhase = -2; try { fs.unlinkSync(this.file); } catch (e) {} } return; }
    if (!force && f.phase === this.savedPhase && Date.now() - this.savedAt < 15000) return;
    this.savedAt = Date.now(); this.savedPhase = f.phase;
    try { fs.writeFileSync(this.file, JSON.stringify({ savedAt: this.savedAt, flight: f, last: this.last })); } catch (e) {}
  }

  // Is a flight going on right now (off-block but not on block yet)?
  flying() { const f = this.flight; return f.phase > 0 && !f.done; }

  start() {
    if (this.started) return; this.started = true;
    this.connect();
    setInterval(() => { if (!this.connected) this.connect(); else if (Date.now() - this.lastData > 15000) this.drop(); }, 10000);
  }

  connect() {
    if (!SC || this.connecting) return;
    this.connecting = true;
    SC.open('vSWAF Mission Board', SC.Protocol.KittyHawk).then(({ recvOpen, handle }) => {
      this.connecting = false; this.handle = handle; this.connected = true; this.error = '';
      this.log('MSFS connected' + (this.flying() ? ' (flight in progress, phase ' + PHASES[this.flight.phase] + ')' : ''));
      this.simName = String((recvOpen && recvOpen.applicationName) || 'MSFS');
      this.lastData = Date.now(); this.fresh = true; this.settle = Date.now();
      VARS.forEach(([name, unit, kind]) => {
        const type = kind === 's' ? SC.SimConnectDataType.STRING256 : kind === 'i' ? SC.SimConnectDataType.INT32 : SC.SimConnectDataType.FLOAT64;
        handle.addToDataDefinition(DEF, name, unit, type);
      });
      handle.requestDataOnSimObject(REQ, DEF, SC.SimConnectConstants.OBJECT_ID_USER, SC.SimConnectPeriod.SECOND);
      // Every airport the sim has loaded nearby (any airport in MSFS, not only the ones on our list).
      handle.on('airportList', (r) => {
        try {
          const list = (r && (r.aiports || r.airports || r.data)) || [];
          if (!r.entryNumber) this.aptBuf = [];
          list.forEach((a) => { const icao = String(a.icao || a.ident || '').trim().toUpperCase(); if (/^[A-Z0-9]{3,4}$/.test(icao) && isFinite(a.latitude) && isFinite(a.longitude)) this.aptBuf.push([icao, a.latitude, a.longitude]); });
          if (!r.outOf || r.entryNumber >= r.outOf - 1) { this.apts = this.aptBuf; this.aptBuf = []; }
        } catch (e) {}
      });
      handle.on('simObjectData', (d) => {
        if (d.requestID !== REQ) return;
        try {
          const v = VARS.map(([, , kind]) => kind === 's' ? d.data.readString256() : kind === 'i' ? d.data.readInt32() : d.data.readFloat64());
          this.lastData = Date.now();
          this.update({
            lat: v[0], lon: v[1], alt: v[2], agl: v[3], gs: v[4], vs: v[5], onGround: !!v[6], brake: !!v[7],
            engines: !!(v[8] || v[9] || v[10] || v[11]), tdv: v[12], g: v[13], mach: v[14],
            title: String(v[15] || '').trim(), atcId: String(v[16] || '').trim(), tz: tzOf(v[17], v[18]),
            ind: isFinite(v[19]) ? v[19] : null, pa: isFinite(v[20]) ? v[20] : null, hdg: isFinite(v[21]) ? (v[21] % 360 + 360) % 360 : null
          });
        } catch (e) { /* one bad sample is ignored */ }
      });
      handle.on('quit', () => this.drop());
      handle.on('close', () => this.drop());
      handle.on('error', () => this.drop());
      handle.on('exception', () => {});
    }).catch(() => { this.connecting = false; this.connected = false; });
  }

  drop() {
    try { if (this.handle) this.handle.close(); } catch (e) {}
    if (this.connected) this.log('MSFS lost: no data for 15 s' + (this.flying() ? ' (flight in progress, phase ' + PHASES[this.flight.phase] + ')' : ''));
    this.handle = null; this.connected = false; this.t = null; this.connecting = false;
  }

  // The page tells us where the booked flight goes, so Descent/Approach and the time left can use it.
  setTarget(t) {
    if (!t || typeof t !== 'object') { this.target = null; return; }
    const ok = (p) => Array.isArray(p) && p.length === 2 && isFinite(p[0]) && isFinite(p[1]) ? [Number(p[0]), Number(p[1])] : null;
    this.target = { key: String(t.key || '').slice(0, 300), dest: ok(t.dest), dep: ok(t.dep) };
  }

  // A condition must hold for `secs` seconds in a row before it counts.
  // Forget the unfinished flight (MSFS stopped mid-flight and the pilot logged it by hand or put it back to Planned)
  discard() {
    if (this.flight.done) return;
    this.log('Flight forgotten by the page (logged by hand or back to Planned)');
    this.flight = newFlight(); this.timers = {}; this.touch = null; this.restored = false; this.save(true);
  }

  held(name, cond, secs) {
    if (!cond) { delete this.timers[name]; return false; }
    if (!this.timers[name]) this.timers[name] = Date.now();
    return Date.now() - this.timers[name] >= secs * 1000;
  }

  go(phase, now) {
    const f = this.flight;
    if (phase <= f.phase && phase !== 6) return;
    if (f.phase === 0 && phase > 0) {   // a new flight starts: a clear header, so the latest flight is easy to find at the bottom
      this.log('');
      this.log('===== NEW FLIGHT' + (this.target && this.target.key ? ' · ' + this.target.key : '') + ' · ' + (this.t ? this.pos(this.t) : '') + ' =====');
      this.logStops = 0;
    }
    this.log('Phase ' + PHASES[f.phase] + ' -> ' + PHASES[phase] + '  at ' + this.pos(this.t) + (this.t ? '  gs ' + Math.round(this.t.gs) + ' kt, alt ' + Math.round(this.t.alt) + ' ft' : ''));
    f.phase = phase;
    if (!f.times[phase]) f.times[phase] = now.toISOString();
    this.save(true);
  }

  update(t) {
    const now = new Date(), prev = this.t;
    let f = this.flight;
    this.t = t;
    if (Math.abs(t.lat) < 0.01 && Math.abs(t.lon) < 0.01) { this.t = prev; return; }   // an empty sample while MSFS reloads
    // MSFS moves the aircraft around while a flight loads (and on a slew or a new spawn). A jump of more than
    // 3 nm in one second is never real flying. Before take-off it means a new spawn: forget the flight.
    // After take-off the flight is kept (slew, skipped taxi, a moved aircraft) so it can still end on block.
    if (prev && nm([prev.lat, prev.lon], [t.lat, t.lon]) > 3) {
      this.settle = Date.now(); this.fresh = true;
      const reset = !f.done && f.phase > 0 && !f.airborneAt;
      this.log('Position jump ' + nm([prev.lat, prev.lon], [t.lat, t.lon]).toFixed(1) + ' nm: ' + this.pos(prev) + ' -> ' + this.pos(t) + (reset ? '  (before take-off: flight forgotten)' : f.phase > 0 && !f.done ? '  (flight kept)' : ''));
      if (reset) { this.flight = newFlight(); this.timers = {}; this.touch = null; this.save(true); }
      return;
    }
    if (Date.now() - this.settle < 20000) return;   // still loading: wait 20 s before reading anything
    f = this.flight;
    // A flight that stopped in the air (MSFS crashed or was closed) can't carry on from the ground: when MSFS is back
    // and the aircraft stands parked, that flight is over. The page can still log it by hand or put it back to Planned.
    if (this.fresh && f.phase > 0 && !f.done && f.airborneAt && !f.landedAt && t.onGround && t.gs < 1) {
      this.log('Saved flight dropped: it stopped in the air (' + PHASES[f.phase] + ') and the aircraft is now parked at ' + this.pos(t));
      this.flight = newFlight(); this.timers = {}; this.touch = null; this.restored = false; this.save(true);
      f = this.flight;
    }
    if (this.fresh && this.restored && f.phase > 0 && !f.done) {   // a saved flight: carry on where it was
      this.restored = false;
      const far = f.lastPos && nm([t.lat, t.lon], f.lastPos) > 50;
      if (!(far && t.onGround && t.gs < 1)) { f.lastPos = [t.lat, t.lon]; return; }
      this.log('Saved flight dropped: the aircraft is parked more than 50 nm away (' + this.pos(t) + ')');
      this.last = null; this.flight = newFlight(); this.timers = {};       // parked somewhere else: a new flight
    }
    this.restored = false;
    if (t.agl < 3000 && Date.now() - this.aptAsked > 60000) this.askAirports();
    if (this.fresh) {                              // first settled sample: guess where we are
      this.fresh = false;
      if (f.done || f.phase > 0) return;
      if (t.onGround) { if (t.gs > 3) { this.go(1, now); f.offAt = now.toISOString(); f.startPos = [t.lat, t.lon]; } }
      else if (t.gs > 60 && t.agl > 200) { f.offAt = now.toISOString(); f.startPos = [t.lat, t.lon]; f.airborneAt = now.toISOString(); this.go(t.agl > 3000 ? 4 : 3, now); }
      return;
    }
    if (f.done) {                                  // on block: a new flight starts when we taxi again
      if (t.onGround && this.held('newTaxi', t.gs > 3, 5)) { this.log('Taxiing again after on block: new flight'); this.last = f; this.flight = newFlight(); this.timers = {}; this.update(t); }
      return;
    }
    f.lastPos = [t.lat, t.lon];
    this.rec(t, now, false);
    this.save(false);
    const dest = this.target && this.target.dest;
    const dist = dest ? nm([t.lat, t.lon], dest) : null;
    f.maxAlt = Math.max(f.maxAlt, t.alt);
    f.label = '';

    // On the ground before take-off
    if (f.phase <= 1 && t.onGround) {
      if (f.phase === 0 && this.held('taxi', t.gs > 3, 5)) {
        this.go(1, now); f.offAt = now.toISOString(); f.startPos = [t.lat, t.lon];
      }
      return;
    }
    // Take-off
    if (f.phase <= 1 && !t.onGround && this.held('air', t.gs > 40 && t.agl > 20, 3)) {
      if (!f.offAt) { f.offAt = now.toISOString(); f.startPos = f.startPos || [t.lat, t.lon]; }
      f.airborneAt = now.toISOString(); f.liftPos = [t.lat, t.lon]; this.rec(t, now, true); this.go(2, now); return;
    }

    // Touchdown (first contact counts; bounces within 5 s are ignored)
    if (!t.onGround) this.timers.lastAir = Date.now();
    if (prev && !prev.onGround && t.onGround && t.gs > 30 && f.phase >= 2 && f.airborneAt && Date.now() - Date.parse(f.airborneAt) > 30000) {
      if (!this.touch || Date.now() - this.touch.at > 5000 || this.touch.lifted) {
        const fps = Math.abs(t.tdv) > 0.01 ? t.tdv : (prev.vs / 60);
        this.touch = { at: Date.now(), fpm: -Math.round(Math.abs(fps * 60)), g: t.g, lifted: false };
        f.landing = { fpm: this.touch.fpm, g: Math.round(t.g * 100) / 100, gs: Math.round(t.gs), hdg: t.hdg != null ? Math.round(t.hdg) : null, at: now.toISOString() };
        this.rec(t, now, true);
        f.landedAt = now.toISOString(); f.tdPos = [t.lat, t.lon]; f.landApt = this.aptAt(f.tdPos); this.askAirports();
        this.log('Touchdown ' + this.touch.fpm + ' fpm, ' + Math.round(t.gs) + ' kt at ' + this.pos(t));
        this.go(6, now);
      }
    }
    if (this.touch && Date.now() - this.touch.at < 4000 && f.landing) {            // highest G in the first seconds
      f.landing.g = Math.round(Math.max(f.landing.g, t.g) * 100) / 100;
    }
    if (f.landedAt && !t.onGround && t.agl > 100) {                                // touch-and-go or go-around after touching
      if (this.touch) this.touch.lifted = true;
      f.landedAt = null; f.label = 'Go-around';
    }

    if (t.onGround && f.landedAt) {
      if (f.phase < 7 && this.held('slow', t.gs < 40, 3)) this.go(7, now);
      if (t.gs < 3 && Date.now() - this.logGround > 15000 && (this.logStops = (this.logStops || 0) + 1) <= 30) {         // stopped after landing: what on block is waiting for
        this.logGround = Date.now();
        this.log('Stopped after landing: gs ' + t.gs.toFixed(1) + ' kt, parking brake ' + (t.brake ? 'ON' : 'off') + ', engines ' + (t.engines ? 'RUNNING' : 'off') + ', phase ' + PHASES[f.phase] + ' at ' + this.pos(t));
      }
      if (f.phase === 7 && this.held('block', t.gs < 1 && t.brake && !t.engines, 5)) {
        f.onAt = now.toISOString(); f.endPos = [t.lat, t.lon]; this.rec(t, now, true); f.landApt = this.aptAt(f.endPos) || f.landApt || '';
        f.done = true; this.go(8, now); this.save(true); this.log('On block at ' + this.pos(t));
      }
      return;
    }
    if (t.onGround) return;

    // In the air
    const near = dist !== null ? dist < (t.alt / 1000) * 3 + 40 : t.alt < f.maxAlt * 0.6;
    if (f.phase === 2 && this.held('climb', t.agl > 3000, 5)) this.go(3, now);
    if (f.phase === 3 && this.held('level', Math.abs(t.vs) < 500, 60) && (t.alt > 12000 || this.held('levelLow', Math.abs(t.vs) < 500, 180))) this.go(4, now);
    if ((f.phase === 3 || f.phase === 4) && this.held('desc', t.vs < -500, 60) && near) this.go(5, now);
    if (f.phase >= 2 && f.phase <= 5) {
      const appr = dist !== null ? dist < 30 && t.vs < -200 : t.agl < 3000 && t.vs < -300 && f.phase >= 4;
      if (this.held('appr', appr, 10)) this.go(6, now);
    }
    if (f.phase === 4 && Math.abs(t.vs) > 500) f.label = t.vs > 0 ? 'Step climb' : 'Step descent';
    if (f.phase === 6 && t.vs > 1000 && t.agl < 3000) f.label = 'Go-around';
  }

  // The flown track for the flight link: every 3 s on the ground, 4 s low down, 12 s higher up, and at lift-off,
  // touchdown and on block. [seconds after off-block, lat, lon, altitude ft (pressure altitude when MSFS gives it), GS kt, on ground]
  rec(t, now, force) {
    const f = this.flight; if (!f.offAt || !this.recordTrack) return;
    const ms = t.onGround ? 3000 : t.agl < 3000 ? 4000 : 12000;
    if (!force && Date.now() - (this.recAt || 0) < ms) return;
    if (!force && t.onGround && t.gs < 1 && f.trk && f.trk.length) return;   // standing still: nothing new
    this.recAt = Date.now();
    const alt = isFinite(t.pa) && t.pa !== null ? t.pa : t.alt;
    f.trk = f.trk || [];
    f.trk.push([Math.max(0, Math.round((now - Date.parse(f.offAt)) / 1000)), Math.round(t.lat * 1e5) / 1e5, Math.round(t.lon * 1e5) / 1e5,
      Math.round(alt), Math.round(t.gs), t.onGround ? 1 : 0]);
    if (f.trk.length > 5000) { const n = f.trk.length; f.trk = f.trk.filter((p, i) => i % 2 === 0 || i > n - 50); }
  }

  // Turned off in Settings: stop recording and forget any track already kept (memory and the saved file)
  setRecord(on) {
    this.recordTrack = !!on;
    if (!on) { delete this.flight.trk; if (this.last) delete this.last.trk; this.save(true); }
  }

  askAirports() {
    this.aptAsked = Date.now();
    try { if (this.handle && SC.FacilityListType) this.handle.requestFacilitiesList(SC.FacilityListType.AIRPORT, 7); } catch (e) {}
  }

  // The airport the aircraft is at (within 3 nm), from the airports MSFS has loaded.
  aptAt(p) {
    if (!p || !this.apts.length) return '';
    let best = null;
    this.apts.forEach((a) => { const d = nm(p, [a[1], a[2]]); if (!best || d < best.d) best = { icao: a[0], d }; });
    return best && best.d < 3 ? best.icao : '';
  }

  state() {
    const f = this.flight, t = this.t;
    return {
      available: !!SC, connected: this.connected && !!t, simName: this.simName, error: this.error,
      phases: PHASES, t: t ? Object.assign({}, t) : null,
      flight: {
        id: f.id, phase: f.phase, times: f.times, label: f.label, landing: f.landing,
        offAt: f.offAt, airborneAt: f.airborneAt, landedAt: f.landedAt, onAt: f.onAt,
        offBlock: f.offAt ? zulu(new Date(f.offAt)) : '', onBlock: f.onAt ? zulu(new Date(f.onAt)) : '',
        startPos: f.startPos, endPos: f.endPos, done: f.done, landApt: f.landApt || (f.landedAt ? this.aptAt(f.endPos || f.tdPos) : '') || '',
        tdPos: f.tdPos || null, liftPos: f.liftPos || null, trk: f.done ? f.trk || [] : undefined
      },
      at: t && t.onGround ? this.aptAt([t.lat, t.lon]) : '',
      last: this.last && this.last.done ? {
        id: this.last.id, landing: this.last.landing, offBlock: zulu(new Date(this.last.offAt)), onBlock: zulu(new Date(this.last.onAt)),
        onAt: this.last.onAt, startPos: this.last.startPos, endPos: this.last.endPos, landApt: this.last.landApt || '',
        offAt: this.last.offAt, airborneAt: this.last.airborneAt, landedAt: this.last.landedAt, times: this.last.times,
        tdPos: this.last.tdPos || null, liftPos: this.last.liftPos || null, trk: this.last.trk || []
      } : null
    };
  }
}

module.exports = { SimLink, PHASES };
