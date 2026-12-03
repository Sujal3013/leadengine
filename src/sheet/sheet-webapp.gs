/**
 * leadengine -> Google Sheet writer.
 *
 * Setup (once, ~3 minutes):
 *   1. Open your Google Sheet -> Extensions -> Apps Script
 *   2. Replace everything there with this file, Save
 *   3. Deploy -> New deployment -> type "Web app"
 *        Execute as: Me      Who has access: Anyone
 *   4. Copy the Web app URL (ends in /exec) into ~/leadengine/.env as SHEET_WEBAPP_URL
 *
 * What it does with each request ("upsert"):
 *   - creates the tab and any missing header columns (your own columns are kept)
 *   - a row whose key (e.g. "LinkedIn Post Link") is already in the tab is UPDATED in place
 *   - a new row is APPENDED at the bottom, so the newest data is always at the end
 *   - rows added by the latest sync are highlighted yellow (older highlights are cleared)
 *   - only the columns it sends are written: columns you add yourself are never touched
 * and "log" appends one line to the "Sync Log" tab.
 */

var SECRET = '__SECRET__'; // left as is: the first sync stores its secret in Script Properties
var NEW_ROW_COLOR = '#fff2cc';

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000); // two syncs must never interleave on the same rows
  try {
    if (!e || !e.postData || !e.postData.contents) return reply({ ok: false, error: 'empty request' });
    var body = JSON.parse(e.postData.contents);
    // A web app URL is public: every request must carry the shared secret.
    if (!checkSecret(body.secret)) return reply({ ok: false, error: 'bad secret' });
    if (body.action === 'upsert') return reply(upsert(body));
    if (body.action === 'log') return reply(logLine(body));
    return reply({ ok: false, error: 'unknown action ' + body.action });
  } catch (err) {
    return reply({ ok: false, error: String(err && err.stack || err) });
  } finally {
    lock.releaseLock();
  }
}

// The secret is pinned by the first request that brings one (trust on first use), unless it
// was written into SECRET above. Reset: Project Settings -> Script Properties -> delete SECRET.
function checkSecret(given) {
  if (!given || String(given).length < 32) return false;
  if (SECRET && SECRET !== '__SECRET__') return given === SECRET;
  var props = PropertiesService.getScriptProperties();
  var pinned = props.getProperty('SECRET');
  if (!pinned) { props.setProperty('SECRET', String(given)); return true; }
  return given === pinned;
}

function upsert(body) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(body.sheet) || ss.insertSheet(body.sheet);
  var wanted = body.headers;      // our columns, in order
  var keyName = body.key;         // the column that identifies a row
  var rows = body.rows || [];     // [{header: value}]
  var clearHighlight = body.clearHighlight !== false;

  // Header: keep what is there (a person may have added or moved columns), add ours at the end.
  var lastCol = sh.getLastColumn();
  var header = lastCol > 0 ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String) : [];
  var changed = false;
  for (var i = 0; i < wanted.length; i++) {
    if (header.indexOf(wanted[i]) < 0) { header.push(wanted[i]); changed = true; }
  }
  if (changed || lastCol === 0) {
    sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  var width = header.length;
  var col = {};
  for (var h = 0; h < width; h++) col[header[h]] = h;
  var keyCol = col[keyName];

  // Existing rows, indexed by key.
  var lastRow = sh.getLastRow();
  var data = lastRow > 1 ? sh.getRange(2, 1, lastRow - 1, width).getValues() : [];
  var at = {};
  for (var r = 0; r < data.length; r++) {
    var k = String(data[r][keyCol] || '');
    if (k) at[k] = r;
  }

  // Updates change only our columns and only cells whose value differs.
  var updated = 0;
  var fresh = [];
  for (var j = 0; j < rows.length; j++) {
    var obj = rows[j];
    var key = String(obj[keyName] || '');
    if (!key) continue;
    if (at.hasOwnProperty(key)) {
      if (at[key] < 0) continue; // same key twice in one request: the first one is already queued
      var row = data[at[key]];
      var diff = false;
      for (var c = 0; c < wanted.length; c++) {
        var name = wanted[c];
        if (body.keepIfSet && body.keepIfSet.indexOf(name) >= 0 && row[col[name]] !== '') continue;
        var v = obj[name] === undefined || obj[name] === null ? '' : obj[name];
        if (String(row[col[name]]) !== String(v)) { row[col[name]] = v; diff = true; }
      }
      if (diff) updated++;
    } else {
      var line = [];
      for (var w = 0; w < width; w++) line.push('');
      for (var c2 = 0; c2 < wanted.length; c2++) {
        var v2 = obj[wanted[c2]];
        line[col[wanted[c2]]] = v2 === undefined || v2 === null ? '' : v2;
      }
      at[key] = -1; // a repeated key in the same request is not added twice
      fresh.push(line);
    }
  }
  if (updated > 0) sh.getRange(2, 1, data.length, width).setValues(data);

  // The previous sync's highlight goes, this sync's new rows get it.
  if (clearHighlight && lastRow > 1) sh.getRange(2, 1, lastRow - 1, width).setBackground(null);
  var first = 0, last = 0;
  if (fresh.length) {
    first = sh.getLastRow() + 1;
    last = first + fresh.length - 1;
    sh.getRange(first, 1, fresh.length, width).setValues(fresh).setBackground(NEW_ROW_COLOR);
  }
  for (var cw = 1; cw <= width; cw++) {
    if (sh.getColumnWidth(cw) > 360) sh.setColumnWidth(cw, 360);
  }
  return { ok: true, sheet: body.sheet, added: fresh.length, updated: updated, firstNewRow: first, lastNewRow: last, totalRows: sh.getLastRow() - 1 };
}

function logLine(body) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('Sync Log') || ss.insertSheet('Sync Log');
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, body.headers.length).setValues([body.headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  sh.appendRow(body.values);
  return { ok: true };
}

function doGet() {
  return reply({ ok: true, msg: 'leadengine sheet writer is deployed. POST to use it.' });
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
