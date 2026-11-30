function onEdit(e) {
  var r = e.range, sh = r.getSheet();
  // Cargo Board: a mission ID was changed or cleared -> remove the old mission's bookings from the Pilot Log
  if (sh.getName() === 'Cargo Board') {
    if (r.getColumn() === 1 && r.getLastRow() >= 3) cleanPilotLog_(false);
    return;
  }
  if (sh.getName() !== 'Pilot Log') return;
  var top = Math.max(r.getRow(), 3), bottom = r.getLastRow();
  if (bottom < top) return;
  var c1 = r.getColumn(), c2 = r.getLastColumn(), n = bottom - top + 1;

  // Ferried ICAO (Q): ICAO code to capitals
  if (c1 <= 17 && c2 >= 17) {
    var cells = sh.getRange(top, 17, n, 1), v = cells.getValues();
    for (var i = 0; i < v.length; i++) {
      if (typeof v[i][0] === 'string') {
        v[i][0] = v[i][0].replace(/^(\s*)([A-Za-z0-9]{4})(?=\s|$)/, function (m, s, c) {
          return s + c.toUpperCase();
        });
      }
    }
    cells.setValues(v);
  }

  // Aircraft Type (H) and Registration (I)
  if (c1 <= 9 && c2 >= 8) {
    var fleet = e.source.getSheetByName('Fleet').getRange('A4:B60').getValues()
      .filter(function (f) { return f[0] !== ''; });
    var all = fleet.map(function (f) { return String(f[0]); });
    var regOnly = (c1 === 9);
    var rows = sh.getRange(top, 8, n, 2).getValues();
    for (var j = 0; j < rows.length; j++) {
      var row = top + j, type = String(rows[j][0]), reg = String(rows[j][1]);
      if (regOnly && reg !== '') {
        var hit = fleet.filter(function (f) { return String(f[0]) === reg; })[0];
        if (hit) { type = String(hit[1]); sh.getRange(row, 8).setValue(type); }
      } else if (!regOnly && reg !== '' && type !== '') {
        var ok = fleet.some(function (f) { return String(f[0]) === reg && String(f[1]) === type; });
        if (!ok) sh.getRange(row, 9).clearContent();
      }
      var list = fleet.filter(function (f) { return String(f[1]) === type; })
        .map(function (f) { return String(f[0]); });
      if (list.length === 0) list = all;
      sh.getRange(row, 9).setDataValidation(SpreadsheetApp.newDataValidation()
        .requireValueInList(list, true).setAllowInvalid(true).build());
    }
  }
}

// Menu at the top of the sheet: Pilot Log > Add row
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Pilot Log')
    .addItem('Add row', 'addPilotLogRow')
    .addItem('Clean up log (missions that no longer exist)', 'cleanPilotLogMenu')
    .addItem('Clean up old flights (keep 20 per pilot)', 'trimLogMenu')
    .addToUi();
}

function cleanPilotLogMenu() {
  var n = cleanPilotLog_(true);
  SpreadsheetApp.getUi().alert(n ? n + ' booking(s) removed for missions that are no longer on the Cargo Board.' : 'Nothing to clean up. Every booking belongs to a mission on the Cargo Board.');
}

function trimLogMenu() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var n = trimLog_(SpreadsheetApp.getActive());     // in WebApp.gs
    SpreadsheetApp.getUi().alert(n ? n + ' old flight(s) removed. Their cargo and check dates are kept.' : 'Nothing to clean up. No pilot has more than 20 finished flights.');
  } finally { lock.releaseLock(); }
}

// Removes Pilot Log bookings whose Cargo ID is no longer on the Cargo Board (FERRY and CUSTOM are always kept).
// Only the fields pilots fill in are cleared (B, F–L, P–Q and the hidden Discord ID in T), so the formulas stay.
function cleanPilotLog_(quiet) {
  var ss = SpreadsheetApp.getActive();
  var board = ss.getSheetByName('Cargo Board'), log = ss.getSheetByName('Pilot Log');
  var bLast = board.getLastRow(), lLast = log.getLastRow();
  if (lLast < 3) return 0;
  var ids = {};
  if (bLast >= 3) board.getRange(3, 1, bLast - 2, 1).getDisplayValues().forEach(function (r) { if (r[0]) ids[r[0].trim()] = true; });
  var cargo = log.getRange(3, 2, lLast - 2, 1).getDisplayValues();
  var removed = {}, n = 0;
  for (var i = 0; i < cargo.length; i++) {
    var id = String(cargo[i][0]).trim();
    if (!id || id === 'FERRY' || id === 'CUSTOM' || ids[id]) continue;
    var row = i + 3;
    log.getRange(row, 2).clearContent();
    log.getRange(row, 6, 1, 7).clearContent();   // F:L
    log.getRange(row, 16, 1, 2).clearContent();  // P:Q
    if (log.getMaxColumns() >= 20) log.getRange(row, 20).clearContent();
    if (log.getMaxColumns() >= 21) log.getRange(row, 21, 1, Math.min(log.getMaxColumns(), 29) - 20).clearContent();   // U–AC: custom cargo, flight details, landing, stats mark
    removed[id] = (removed[id] || 0) + 1; n++;
  }
  // Archived kg for missions that no longer exist
  var ar = ss.getSheetByName('Archive');
  if (ar && ar.getLastRow() >= 2) {
    var arows = ar.getRange(2, 1, ar.getLastRow() - 1, 2).getValues();
    var keep = arows.filter(function (r) { return r[0] && ids[String(r[0]).trim()]; });
    if (keep.length !== arows.length) {
      ar.getRange(2, 1, arows.length, 2).clearContent();
      if (keep.length) ar.getRange(2, 1, keep.length, 2).setValues(keep);
    }
  }
  if (n && !quiet) {
    ss.toast(Object.keys(removed).map(function (k) { return k + ' (' + removed[k] + ')'; }).join(', '),
      'Removed bookings for replaced missions', 8);
  }
  return n;
}

// Adds one new row at the bottom of the Pilot Log with the same formulas,
// dropdowns and colours, and empty input cells.
function addPilotLogRow() {
  var sh = SpreadsheetApp.getActive().getSheetByName('Pilot Log');
  var last = sh.getLastRow();
  if (last < 4) return;
  sh.insertRowAfter(last);
  sh.getRange(last - 1, 1, 1, 19).copyTo(sh.getRange(last + 1, 1, 1, 19));
  ['B', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'P', 'Q'].forEach(function (col) {
    sh.getRange(col + (last + 1)).clearContent();
  });
  sh.getRange('I' + (last + 1)).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInRange(SpreadsheetApp.getActive().getRange('Fleet!$A$4:$A$60'), true)
    .setAllowInvalid(true).build());
  sh.setActiveRange(sh.getRange('B' + (last + 1)));
}

