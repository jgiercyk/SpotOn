'use strict';

const net    = require('net');
const http   = require('http');
const https  = require('https');
const path   = require('path');
const fs     = require('fs');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

// --- Constants ---

const PORT = 3000;
const DEDUP_WINDOW_MS = 2 * 60 * 60 * 1000; // 2-hour dedup window covers full HTTP backlog

// DX Spider sh/dx history appends " DD Mon" after the time; make that optional
const RE_LIVE     = /^DX de ([\w\d/\-]+):\s+([\d.]+)\s+([\w\d/\-]+)\s+(.*?)\s+(\d{4}Z)(?:\s+(\d{1,2})\s+([A-Za-z]{3}))?\s*$/;
const RE_HIST     = /^([\d.]+)\s+([\w\d/\-]+)\s+(\d{1,2}-[A-Za-z]{3}-\d{4})\s+(\d{4}Z)\s+(.*?)\s*<([\w\d/\-]+)>\s*$/;
const RE_HIST_ALT = /^([\d.]+)\s+([\w\d/\-]+)\s+(\d{1,2}-[A-Za-z]{3}-\d{4})\s+(\d{4}Z)\s+(.*?)\s*\[([\w\d/\-]+)\]\s*$/;
// DX Summit: SPOTTER  FREQ  DXCALL  COMMENT  HHMM  DD  MON  (no year, no Z on time)
const RE_DXSUMMIT = /^(\S+)\s+([\d.]+)\s+(\S+)(.*?)\s*(\d{4})\s+(\d{1,2})\s+([A-Za-z]{3})\s*$/;
// RBN: DX de SKIMMER:  FREQ  HEARDCALL  MODE  SIGNAL dB [SPEED UNIT]  [TYPE]  HHMMZ
// Skimmer callsigns may include -# or -@ suffixes; TYPE (CQ/NCDXF/etc.) is absent on FT8 spots
const RE_RBN = /^DX de ([\w\d\/\-#@]+):\s+([\d.]+)\s+([\w\d\/\-]+)\s+(\w+)\s+(-?\d+)\s+dB(?:\s+(\d+)\s+\w+)?(?:\s+(\w+))?\s+(\d{4}Z)/;
// sh/skimmer response line: CALLSIGN GRID [other fields] — grid is 4- or 6-char Maidenhead
const RE_SKIMMER_LINE = /^([\w\d\/\-#@]+)\s+([A-R][A-R]\d\d(?:[A-X][A-X])?)\b/i;

const BANDS = [
  [1800,   2000,   '160m'],
  [3500,   4000,   '80m'],
  [5330,   5405,   '60m'],
  [7000,   7300,   '40m'],
  [10100,  10150,  '30m'],
  [14000,  14350,  '20m'],
  [18068,  18168,  '17m'],
  [21000,  21450,  '15m'],
  [24890,  24990,  '12m'],
  [28000,  29700,  '10m'],
  [50000,  54000,  '6m'],
  [144000, 148000, '2m'],
  [420000, 450000, '70cm'],
];

const FT8_FREQS = [1840, 3573, 5357, 7074, 10136, 14074, 18100, 21074, 24915, 28074, 50313, 144174, 432174];
const FT4_FREQS = [3575, 7047, 10140, 14080, 18104, 21140, 24919, 28180, 50318, 144170, 432170];
const DIG_TOL   = 3;

const CW_RANGES = [
  [1800,   1840],   [3500,   3600],   [7000,   7125],
  [10100,  10150],  [14000,  14150],  [18068,  18110],
  [21000,  21200],  [24890,  24930],  [28000,  28300],
  [50000,  50100],  [144000, 144100], [420000, 432100],
];

const PHONE_RANGES = [
  [1840,   2000],   [3600,   4000],   [5330,   5405],
  [7125,   7300],   [14150,  14350],  [18110,  18168],
  [21200,  21450],  [24930,  24990],  [28300,  29700],
  [50100,  54000],  [144200, 148000], [432200, 450000],
];

// --- Pure utilities ---

function stripTelnetIAC(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    if (buf[i] === 0xFF && i + 2 < buf.length) { i += 3; }
    else { out.push(buf[i]); i++; }
  }
  return Buffer.from(out);
}

function stripAnsi(str) {
  return str
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1b[()][AB012]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function stripHtml(html) {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}

function freqToBand(freqKhz) {
  const f = parseFloat(freqKhz);
  for (const [lo, hi, name] of BANDS) {
    if (f >= lo && f <= hi) return name;
  }
  return 'unknown';
}

function detectMode(comment, freqKhz) {
  if (comment) {
    const c = comment.toUpperCase();
    if (/\bFT8\b/.test(c))           return 'FT8';
    if (/\bFT4\b/.test(c))           return 'FT4';
    if (/RTTY|PSK|JS8|DIGI/.test(c)) return 'Digital';
    if (/\bCW\b/.test(c))            return 'CW';
    if (/SSB|USB|LSB|PHONE/.test(c)) return 'Voice';
  }
  const f = parseFloat(freqKhz);
  if (isNaN(f)) return 'Unknown';
  if (FT8_FREQS.some(wh => Math.abs(f - wh) <= DIG_TOL)) return 'FT8';
  if (FT4_FREQS.some(wh => Math.abs(f - wh) <= DIG_TOL)) return 'FT4';
  if (CW_RANGES.some(([lo, hi]) => f >= lo && f <= hi))   return 'CW';
  if (PHONE_RANGES.some(([lo, hi]) => f >= lo && f <= hi)) return 'Voice';
  return 'Unknown';
}

// --- Spot parsing ---

function buildSpot(freq, call, date, time, comment, spotter, raw) {
  return {
    freq,
    call:    call.trim(),
    date:    date || '',
    time:    time || '',
    comment: (comment || '').trim(),
    spotter: (spotter || '').trim(),
    band:    freqToBand(freq),
    mode:    detectMode(comment, freq),
    raw:     raw.trim(),
  };
}

function tryParseSpot(line) {
  try {
    let m = RE_LIVE.exec(line);
    if (m) {
      const [, spotter, freq, call, comment, time, day, mon] = m;
      const date = (day && mon) ? `${day.padStart(2,'0')}-${mon}-${new Date().getUTCFullYear()}` : '';
      return buildSpot(freq, call, date, time, comment, spotter, line);
    }
    m = RE_HIST.exec(line);
    if (m) {
      const [, freq, call, date, time, comment, spotter] = m;
      return buildSpot(freq, call, date, time, comment, spotter, line);
    }
    m = RE_HIST_ALT.exec(line);
    if (m) {
      const [, freq, call, date, time, comment, spotter] = m;
      return buildSpot(freq, call, date, time, comment, spotter, line);
    }
    m = RE_DXSUMMIT.exec(line);
    if (m) {
      const [, spotter, freq, call, comment, time, day, mon] = m;
      const year = new Date().getUTCFullYear();
      const date = `${day.padStart(2, '0')}-${mon}-${year}`;
      return buildSpot(freq, call, date, time + 'Z', comment.trim(), spotter, line);
    }
  } catch (_) {}
  return null;
}

// --- Multi-source state ---

// sourceStates: name -> { type, config, socket?, buffer?, loginTimer?, pollTimer?, status }
const sourceStates = new Map();

// recentSpots: dedupeKey -> spot (for cross-source dedup within DEDUP_WINDOW_MS)
const recentSpots = new Map();
let spotSeq = 0;
let rbnSeq  = 0;

// Special Events cache — one entry per source, merged for broadcast
const specialEventsBySource = new Map(); // srcName -> normalized event[]
let specialEvents = [];
let specialEventsLastRefresh = 0;
const seSourceHealth = new Map();        // srcName -> health record (see seHealthFor)
const seCallIndex    = new Map();        // CALLSIGN -> merged event[] (fast live-spot lookup)
const seHeard        = new Map();        // CALLSIGN -> heard record (Heard Today section)
let seHeardTimer     = null;

// Propagation data cache (HamQSL solar XML)
let propData = null;
let propLastFetch = 0;
const PROP_POLL_MS = 15 * 60 * 1000; // 15 minutes

const MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTH_IDX   = {Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11};

const DAY_MS = 86400000;

// Convert DD/MM date (425DX format) to "Mon D" display string
function dmToMonDay(ddmm) {
  const m = /^(\d{1,2})\/(\d{1,2})$/.exec((ddmm || '').trim());
  if (!m) return '';
  const day = parseInt(m[1], 10);
  const mo  = parseInt(m[2], 10) - 1;
  if (mo < 0 || mo > 11 || day < 1 || day > 31) return '';
  return `${MONTH_ABBR[mo]} ${day}`;
}

// "Mon D" display string -> { mo, day } or null
function parseMonDay(str) {
  const m = /([A-Za-z]{3})\s+(\d{1,2})/.exec(String(str || '').trim());
  if (!m) return null;
  const mo = MONTH_IDX[m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase()];
  if (mo === undefined) return null;
  return { mo, day: parseInt(m[2], 10) };
}

const isoOf = ms => new Date(ms).toISOString().slice(0, 10);

// "YYYY-MM-DD" -> "Mon D" display string ('' if not a valid ISO date)
function displayFromIso(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return '';
  return `${MONTH_ABBR[parseInt(m[2], 10) - 1]} ${parseInt(m[3], 10)}`;
}

// Sources that list only "Mon D" (no year) need the year inferred. Calendars list current and
// upcoming events, so pick the earliest occurrence that did not end more than 30 days ago.
function inferIsoRange(startDate, endDate, now = Date.now()) {
  const sp = parseMonDay(startDate);
  const ep = parseMonDay(endDate);
  const y  = new Date(now).getUTCFullYear();
  const cutoff = now - 30 * DAY_MS;
  const at = (p, year) => Date.UTC(year, p.mo, p.day);
  for (let year = y - 1; year <= y + 1; year++) {
    if (sp && ep) {
      const s = at(sp, year);
      let   e = at(ep, year);
      if (e < s) e = at(ep, year + 1);          // range crosses New Year
      if (e >= cutoff) return { startIso: isoOf(s), endIso: isoOf(e) };
    } else if (sp) {
      if (at(sp, year) >= cutoff) return { startIso: isoOf(at(sp, year)), endIso: '' };
    } else if (ep) {
      if (at(ep, year) >= cutoff) return { startIso: '', endIso: isoOf(at(ep, year)) };
    }
  }
  return { startIso: '', endIso: '' };
}

// Compute date metadata for a normalized event record.
// Pass startIso/endIso when the source states the year; otherwise the year is inferred.
function computeDateFields(startDate, endDate, startIso = '', endIso = '') {
  if (!startIso && !endIso) ({ startIso, endIso } = inferIsoRange(startDate, endDate));
  let dateQuality, dateWarning;
  if (startIso && endIso)  { dateQuality = 'Exact';   dateWarning = ''; }
  else if (endIso)         { dateQuality = 'Partial'; dateWarning = 'Start date not listed'; }
  else if (startIso)       { dateQuality = 'Partial'; dateWarning = 'End date not listed'; }
  else                     { dateQuality = 'Unknown'; dateWarning = 'No dates listed'; }
  const sortStartUtc = startIso || endIso || '9999-12-31';
  return { dateQuality, dateWarning, sortStartUtc, startIso, endIso };
}

// True when two events' date ranges overlap. An event with no usable dates matches any range
// (same callsign with unknown dates is treated as the same event, never shown twice).
function seRangesOverlap(a, b) {
  const aS = a.startIso || a.endIso, aE = a.endIso || a.startIso;
  const bS = b.startIso || b.endIso, bE = b.endIso || b.startIso;
  if (!aS || !bS) return true;
  return aS <= bE && bS <= aE;
}

// Fold a lower-priority duplicate into the winning record: winner keeps its own details,
// gains the extra source, any fields it was missing, and the union of frequencies/bands.
function foldSpecialEvent(winner, other) {
  if (!winner.sources.includes(other.source)) winner.sources.push(other.source);
  if (other.sourceUrl && !winner.sourceUrls.includes(other.sourceUrl)) winner.sourceUrls.push(other.sourceUrl);
  for (const f of ['frequencies', 'bands', 'callSigns']) {
    winner[f] = [...new Set([...(winner[f] || []), ...(other[f] || [])])];
  }
  for (const f of ['website', 'qslInfo', 'certificateInfo', 'entity', 'locationText', 'startTimeUtc', 'endTimeUtc']) {
    if (!winner[f] && other[f]) winner[f] = other[f];
  }
  winner.confidence = Math.max(winner.confidence || 0, other.confidence || 0);
  // Borrow dates the winner lacks, then recompute date quality
  if ((!winner.startIso && other.startIso) || (!winner.endIso && other.endIso)) {
    if (!winner.startIso && other.startIso) { winner.startIso = other.startIso; winner.startDate = other.startDate; }
    if (!winner.endIso   && other.endIso)   { winner.endIso   = other.endIso;   winner.endDate   = other.endDate; }
    Object.assign(winner, computeDateFields(winner.startDate, winner.endDate, winner.startIso, winner.endIso));
  }
  if (other.description && other.description !== winner.description) {
    winner.supplemental.push({ source: other.source, text: other.description });
  }
}

// Merge events from all sources. Two records are the same event when the callsign matches and
// the date ranges overlap. Source priority: Manual (1.00) → ARRL (0.95) → VA3RJ (0.90) → 425DX (0.85).
// The highest-confidence record wins; lower ones are folded in as supplemental info.
function mergeAllSpecialEvents() {
  const all = [];
  for (const evs of specialEventsBySource.values()) all.push(...evs);
  all.sort((a, b) => (b.confidence || 0) - (a.confidence || 0));   // stable: ties keep source order

  const byCall = new Map();   // CALLSIGN -> winning records
  const merged = [];
  const foldedCount = new Map();
  for (const ev of all) {
    const call = (ev.callSign || '').toUpperCase();
    const kept = byCall.get(call) || [];
    const winner = kept.find(k => seRangesOverlap(k, ev));
    if (winner) {
      foldSpecialEvent(winner, ev);
      foldedCount.set(ev.source, (foldedCount.get(ev.source) || 0) + 1);
      continue;
    }
    const rec = {
      ...ev,
      callSigns:    [...(ev.callSigns && ev.callSigns.length ? ev.callSigns : [ev.callSign])],
      frequencies:  [...(ev.frequencies || [])],
      bands:        [...(ev.bands || [])],
      sources:      [ev.source],
      sourceUrls:   ev.sourceUrl ? [ev.sourceUrl] : [],
      supplemental: [],
    };
    kept.push(rec);
    byCall.set(call, kept);
    merged.push(rec);
  }

  for (const [name, h] of seSourceHealth) h.merged = foldedCount.get(name) || 0;

  seCallIndex.clear();
  for (const [call, recs] of byCall) if (call) seCallIndex.set(call, recs);

  // Sort by sortStartUtc ascending so clients receive a predictable order
  return merged.sort((a, b) =>
    (a.sortStartUtc || '9999-12-31').localeCompare(b.sortStartUtc || '9999-12-31')
  );
}

// --- Special Events: source health ---

function seHealthFor(srcName, type) {
  let h = seSourceHealth.get(srcName);
  if (!h) {
    h = { source: srcName, type, status: 'LOADING', lastAttempt: 0, lastRefresh: 0,
          parsed: 0, accepted: 0, rejected: 0, rejectReasons: {}, merged: 0, error: '', durationMs: 0 };
    seSourceHealth.set(srcName, h);
  }
  return h;
}

function seStatePayload() {
  return { events: specialEvents, lastRefresh: specialEventsLastRefresh,
           health: [...seSourceHealth.values()], heard: seHeardList() };
}

function broadcastSeState() {
  broadcast({ type: 'special_events_refresh', data: seStatePayload() });
}

// --- Special Events: Heard Today (SE callsigns spotted live in the last 24 h) ---

const SE_HEARD_WINDOW_MS = 24 * 60 * 60 * 1000;
const SE_CALL_SUFFIX = /\/[A-Z0-9]{1,3}$/;   // K3Y/3, 9A44FF/P, GB5NCL/QRP

// Find the special event a spotted callsign belongs to, if that event is on the air now
// (±1 day margin, or dates unknown). Returns the merged event record or null.
function findLiveSpecialEvent(call, now = Date.now()) {
  const c = String(call || '').toUpperCase();
  const recs = seCallIndex.get(c) || seCallIndex.get(c.replace(SE_CALL_SUFFIX, ''));
  if (!recs) return null;
  const lo = isoOf(now - DAY_MS), hi = isoOf(now + DAY_MS);
  return recs.find(ev => {
    const s = ev.startIso || ev.endIso, e = ev.endIso || ev.startIso;
    if (!s) return true;
    if (!ev.endIso)   return s <= hi;           // open-ended: started (or about to)
    if (!ev.startIso) return e >= lo;
    return s <= hi && e >= lo;
  }) || null;
}

// "1234Z" spot time -> epoch ms (today UTC, or yesterday if that would be in the future)
function spotTimeMs(timeStr, now = Date.now()) {
  const m = /^(\d{2})(\d{2})/.exec(String(timeStr || ''));
  if (!m) return now;
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), parseInt(m[1], 10), parseInt(m[2], 10));
  if (t > now + 10 * 60 * 1000) t -= DAY_MS;
  return t;
}

function seHeardList() {
  const cutoff = Date.now() - SE_HEARD_WINDOW_MS;
  for (const [call, rec] of seHeard) if (rec.lastHeard < cutoff) seHeard.delete(call);
  return [...seHeard.values()].sort((a, b) => b.lastHeard - a.lastHeard);
}

// Record a live spot of a special-event callsign. Never throws — a bad spot must not break ingest.
function noteSeHeard(spot) {
  try {
    const ev = findLiveSpecialEvent(spot.call);
    if (!ev) return false;
    const heardAt = spot.heardAt || Date.now();
    if (heardAt < Date.now() - SE_HEARD_WINDOW_MS) return false;
    const key = ev.callSign.toUpperCase();
    let rec = seHeard.get(key);
    if (!rec) {
      rec = { call: key, eventId: ev.eventId, title: ev.title, firstHeard: heardAt, lastHeard: 0,
              count: 0, freq: '', band: '', mode: '', spotter: '', spotSource: '', comment: '', bands: [], modes: [] };
      seHeard.set(key, rec);
    }
    rec.count++;
    rec.firstHeard = Math.min(rec.firstHeard, heardAt);
    if (spot.band && spot.band !== 'unknown' && !rec.bands.includes(spot.band)) rec.bands.push(spot.band);
    if (spot.mode && spot.mode !== 'Unknown' && !rec.modes.includes(spot.mode)) rec.modes.push(spot.mode);
    if (heardAt >= rec.lastHeard) {
      Object.assign(rec, { lastHeard: heardAt, freq: String(spot.freq || ''), band: spot.band || '', mode: spot.mode || '',
                           spotter: String(spot.spotter || '').replace(/-[#@]\d*$/, ''), spotSource: spot.source || '', comment: spot.comment || '',
                           eventId: ev.eventId, title: ev.title });
    }
    // Throttle: spots arrive in bursts (cluster history, RBN)
    if (!seHeardTimer) {
      seHeardTimer = setTimeout(() => {
        seHeardTimer = null;
        broadcast({ type: 'se_heard', data: { heard: seHeardList() } });
      }, 3000);
    }
    return true;
  } catch (_) { return false; }
}

// Spots that arrived before the event list finished loading were not recognized as special
// events at the time. After each merge, count any still-recent spots that now match.
function rescanRecentSpotsForSe() {
  for (const spot of recentSpots.values()) {
    if (spot._seNoted) continue;
    spot._seNoted = noteSeHeard({ ...spot, source: spot.sources[0], heardAt: spot._heardAt });
  }
}

// Purge stale dedup entries every 5 minutes
setInterval(() => {
  const cutoff = Date.now() - DEDUP_WINDOW_MS;
  for (const [key, spot] of recentSpots) {
    if (spot._receivedAt < cutoff) recentSpots.delete(key);
  }
}, 5 * 60 * 1000);

function makeDedupeKey(call, spotter, freq) {
  const bucket = Math.round(parseFloat(freq) / 0.5) * 0.5;
  return `${call.toUpperCase()}:${spotter.toUpperCase()}:${bucket}`;
}

// --- WebSocket broadcast ---

let wss = null;

function broadcast(obj) {
  if (!wss) return;
  const msg = JSON.stringify(obj);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(msg); } catch (_) {}
    }
  }
}

// --- Spot handling (dedup + broadcast) ---

// Returns: 'new' | 'merged' | 'dup' | null
function handleRawSpot(rawLine, sourceName) {
  const parsed = tryParseSpot(rawLine);
  if (!parsed) return null;

  const key = makeDedupeKey(parsed.call, parsed.spotter, parsed.freq);
  const now = Date.now();
  const existing = recentSpots.get(key);

  if (existing && now - existing._receivedAt < DEDUP_WINDOW_MS) {
    if (!existing.sources.includes(sourceName)) {
      existing.sources.push(sourceName);
      existing.rawLines.push(rawLine.trim());
      broadcast({ type: 'spot_update', data: { id: existing.id, sources: existing.sources } });
      return 'merged';
    }
    return 'dup';
  }

  const spot = {
    id:          ++spotSeq,
    ...parsed,
    sources:     [sourceName],
    rawLines:    [rawLine.trim()],
    _receivedAt: now,
    _heardAt:    spotTimeMs(parsed.time, now),
  };
  // Heard Today: one sighting per spot (the same spot relayed by a second source is not counted again)
  spot._seNoted = noteSeHeard({ ...parsed, source: sourceName, heardAt: spot._heardAt });
  recentSpots.set(key, spot);

  const { _receivedAt, _heardAt, _seNoted, ...publicSpot } = spot;
  broadcast({ type: 'spot', data: publicSpot });
  return 'new';
}

// --- Composite status ---

function getCompositeStatus() {
  if (sourceStates.size === 0) {
    return { status: 'disconnected', connected: [], running: [] };
  }

  const connected = [];
  const errored   = [];
  let hasLive = false, hasError = false, hasConnecting = false;

  for (const [name, src] of sourceStates) {
    if (src.status === 'live')                                              { hasLive = true; connected.push(name); }
    if (src.status === 'error')                                             { hasError = true; errored.push(name); }
    if (['connecting', 'logging_in', 'polling'].includes(src.status))        hasConnecting = true;
  }

  let status;
  if      (hasLive && !hasError) status = 'connected';
  else if (hasLive && hasError)  status = 'partial';
  else if (hasError && !hasLive) status = 'error';
  else if (hasConnecting)        status = 'connecting';
  else                           status = 'disconnected';

  return { status, connected, errored, running: [...sourceStates.keys()] };
}

function broadcastCompositeStatus() {
  broadcast({ type: 'status', data: getCompositeStatus() });
}

// --- Stop all sources ---

function stopAllSources() {
  for (const [, src] of sourceStates) {
    if (src.type === 'telnet') {
      if (src.loginTimer) { clearTimeout(src.loginTimer); src.loginTimer = null; }
      if (src.socket)     { src.socket.destroy(); src.socket = null; }
    } else if (src.type === 'http' || src.type === 'pota-api' || src.type === 'sota-api' || isSeSourceType(src.type)) {
      if (src.pollTimer)  { clearTimeout(src.pollTimer); src.pollTimer = null; }
    } else if (src.type === 'rbn-telnet') {
      if (src.loginTimer)      { clearTimeout(src.loginTimer); src.loginTimer = null; }
      if (src.skimmerTimeout)  { clearTimeout(src.skimmerTimeout); src.skimmerTimeout = null; }
      if (src.skimmerInterval) { clearInterval(src.skimmerInterval); src.skimmerInterval = null; }
      if (src.socket)          { src.socket.destroy(); src.socket = null; }
    }
  }
  sourceStates.clear();
  broadcastCompositeStatus();
}

// --- Telnet source ---

function sendHistoryCommandFor(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.status !== 'logging_in') return;
  src.status = 'live';
  broadcastCompositeStatus();
  if (src.socket) src.socket.write('sh/dx 100\r\n');
}

function advanceLoginStateFor(srcName, line) {
  const src = sourceStates.get(srcName);
  if (!src || src.status !== 'logging_in') return;
  if (/login:|call\s*sign:|Please enter your call/i.test(line)) {
    src.socket.write(src.callsign + '\r\n');
    return;
  }
  if (/dxspider\s*>|de\s+\w+-\d+/i.test(line)) {
    if (src.loginTimer) { clearTimeout(src.loginTimer); src.loginTimer = null; }
    sendHistoryCommandFor(srcName);
  }
}

function onTelnetData(srcName, chunk) {
  const src = sourceStates.get(srcName);
  if (!src) return;

  const clean = stripTelnetIAC(chunk);
  src.buffer += clean.toString('latin1');

  const lines = src.buffer.split('\n');
  src.buffer = lines.pop();

  for (const rawLine of lines) {
    const trimmed = stripAnsi(rawLine.replace(/\r/g, '')).trim();
    if (!trimmed) continue;

    let parsed = false;
    if (src.status === 'logging_in') {
      advanceLoginStateFor(srcName, trimmed);
    } else if (src.status === 'live') {
      const spot = tryParseSpot(trimmed);
      if (spot) {
        parsed = true;
        handleRawSpot(trimmed, srcName);
      }
    }
    broadcast({ type: 'console', data: { line: trimmed, parsed, source: srcName } });
  }
}

function openTelnetSource(config, callsign) {
  const srcName = config.name;
  sourceStates.set(srcName, {
    type: 'telnet', config, callsign,
    socket: null, buffer: '', loginTimer: null, status: 'connecting',
  });
  broadcastCompositeStatus();

  const sock = net.createConnection({ host: config.host, port: config.port }, () => {
    const src = sourceStates.get(srcName);
    if (!src) return;
    src.status = 'logging_in';
    src.loginTimer = setTimeout(() => {
      src.loginTimer = null;
      if (src && src.status === 'logging_in') {
        sock.write(callsign + '\r\n');
        setTimeout(() => sendHistoryCommandFor(srcName), 1500);
      }
    }, 3000);
  });

  sock.on('data', (chunk) => onTelnetData(srcName, chunk));

  sock.on('error', (err) => {
    broadcast({ type: 'error', data: { message: `${srcName}: ${err.message}` } });
    const src = sourceStates.get(srcName);
    if (src) {
      if (src.loginTimer) { clearTimeout(src.loginTimer); src.loginTimer = null; }
      src.socket = null;
      src.status = 'error';
    }
    broadcastCompositeStatus();
  });

  sock.on('close', () => {
    const src = sourceStates.get(srcName);
    if (src && src.status !== 'idle') {
      if (src.loginTimer) { clearTimeout(src.loginTimer); src.loginTimer = null; }
      src.socket = null;
      src.status = 'error';
      broadcastCompositeStatus();
    }
  });

  sourceStates.get(srcName).socket = sock;
}

// --- HTTP source ---

function httpGet(url, extraHeaders = {}) {
  const mod = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const opts = {
      timeout: 15000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DXSpots/1.0)', ...extraHeaders },
    };
    const req = mod.get(url, opts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return httpGet(res.headers.location, extraHeaders).then(resolve, reject);
      }
      const chunks = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('HTTP request timed out')); });
  });
}

function httpLog(srcName, text) {
  broadcast({ type: 'console', data: { line: text, parsed: false, source: srcName, http: true } });
}

async function pollHttpSource(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.type !== 'http') return;

  try {
    const body = await httpGet(src.config.url);
    const lfCount = (body.match(/\n/g) || []).length;
    const crCount = (body.match(/\r/g) || []).length;
    // Split by line FIRST then strip HTML on each line individually.
    // Applying stripHtml to the whole body lets <[^>]+> match across newlines
    // when a spot comment contains a bare '<' (e.g. grid path <ES>) — this was
    // collapsing 100 spots into a single unparseable string.
    const candidates = body.split('\n').map(l => stripHtml(l).trim()).filter(l => l.length > 8);

    httpLog(srcName, `Fetched ${body.length} bytes  LF=${lfCount} CR=${crCount}  → ${candidates.length} candidate lines`);

    // Show first 8 raw lines so format is visible in Console tab
    for (const line of candidates.slice(0, 8)) {
      httpLog(srcName, `  ${line}`);
    }
    if (candidates.length > 8) httpLog(srcName, `  … (${candidates.length - 8} more lines)`);

    let newCount = 0, mergedCount = 0, unparsed = 0;
    for (const line of candidates) {
      const result = handleRawSpot(line, srcName);
      if      (result === 'new')    newCount++;
      else if (result === 'merged') mergedCount++;
      else if (result === null)     unparsed++;
    }

    httpLog(srcName, `Poll done: ${newCount} new, ${mergedCount} merged, ${unparsed} unparsed/dup`);
    src.status = 'live';
    broadcastCompositeStatus();
  } catch (e) {
    src.status = 'error';
    broadcast({ type: 'error', data: { message: `${srcName}: ${e.message}` } });
    broadcastCompositeStatus();
  }
}

function scheduleHttpPoll(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.type !== 'http') return;
  const intervalMs = (src.config.pollSeconds || 60) * 1000;
  src.pollTimer = setTimeout(async () => {
    await pollHttpSource(srcName);
    scheduleHttpPoll(srcName);
  }, intervalMs);
}

function startHttpSource(config) {
  const srcName = config.name;
  sourceStates.set(srcName, {
    type: 'http', config,
    pollTimer: null, status: 'polling',
  });
  broadcastCompositeStatus();
  pollHttpSource(srcName).then(() => scheduleHttpPoll(srcName));
}

// --- POTA API source ---

function parsePotaSpot(raw, srcName) {
  try {
    const freqNum = parseFloat(raw.frequency);   // POTA API returns kHz
    if (isNaN(freqNum) || freqNum <= 0) return null;
    const freqKhz = String(freqNum.toFixed(1));
    const months  = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const rawTime = raw.spotTime || '';
    const dt      = rawTime ? new Date(rawTime.endsWith('Z') ? rawTime : rawTime + 'Z') : new Date();
    const time    = `${String(dt.getUTCHours()).padStart(2,'0')}${String(dt.getUTCMinutes()).padStart(2,'0')}Z`;
    const date    = `${String(dt.getUTCDate()).padStart(2,'0')}-${months[dt.getUTCMonth()]}-${dt.getUTCFullYear()}`;

    return {
      spotId:   raw.spotId,
      activator:(raw.activator  || '').trim(),
      frequency: raw.frequency  || '',
      freq:      freqKhz,
      band:      freqToBand(freqKhz),
      mode:      detectMode(raw.mode || raw.comments || '', freqKhz),
      reference:(raw.reference  || '').trim(),
      parkName: (raw.name || raw.parkName || '').trim(),
      location: (raw.locationDesc || '').trim(),
      spotTime:  rawTime,
      time,
      date,
      comments: (raw.comments   || '').trim(),
      spotter:  (raw.spotter    || '').trim(),
      source:    srcName,
    };
  } catch (_) {
    return null;
  }
}

async function pollPotaSource(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.type !== 'pota-api') return;
  try {
    const body     = await httpGet(src.config.url);
    const rawSpots = JSON.parse(body);
    if (!Array.isArray(rawSpots)) throw new Error('POTA API did not return an array');
    httpLog(srcName, `Fetched ${rawSpots.length} active POTA spots`);
    if (rawSpots.length > 0) httpLog(srcName, `  RAW[0]: ${JSON.stringify(rawSpots[0])}`);
    const parsed = rawSpots.map(r => parsePotaSpot(r, srcName)).filter(Boolean);
    httpLog(srcName, `Parsed ${parsed.length} valid POTA spots`);
    broadcast({ type: 'pota_refresh', data: parsed });
    src.status = 'live';
    broadcastCompositeStatus();
  } catch (e) {
    src.status = 'error';
    broadcast({ type: 'error', data: { message: `${srcName}: ${e.message}` } });
    broadcastCompositeStatus();
  }
}

function schedulePotaPoll(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.type !== 'pota-api') return;
  const intervalMs = (src.config.pollSeconds || 60) * 1000;
  src.pollTimer = setTimeout(async () => {
    await pollPotaSource(srcName);
    schedulePotaPoll(srcName);
  }, intervalMs);
}

function startPotaSource(config) {
  const srcName = config.name;
  sourceStates.set(srcName, { type: 'pota-api', config, pollTimer: null, status: 'polling' });
  broadcastCompositeStatus();
  pollPotaSource(srcName).then(() => schedulePotaPoll(srcName));
}

// --- SOTA API source ---

function parseSotaSpot(raw, srcName) {
  try {
    const freqMhz = parseFloat(raw.frequency);
    if (isNaN(freqMhz) || freqMhz <= 0) return null;
    const freqKhz  = String((freqMhz * 1000).toFixed(1));
    const months   = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const rawTime  = raw.timeStamp || raw.timestamp || '';
    const dt       = rawTime ? new Date(rawTime.endsWith('Z') ? rawTime : rawTime + 'Z') : new Date();
    const time     = `${String(dt.getUTCHours()).padStart(2,'0')}${String(dt.getUTCMinutes()).padStart(2,'0')}Z`;
    const date     = `${String(dt.getUTCDate()).padStart(2,'0')}-${months[dt.getUTCMonth()]}-${dt.getUTCFullYear()}`;
    const summitShort = (raw.summitCode || '').trim();
    const assoc       = (raw.associationCode || '').trim();
    const summit      = assoc && summitShort ? `${assoc}/${summitShort}` : summitShort;
    // summitDetails is a plain string like "Gehrenberg, 754m, 8 points"
    const summitDetailsStr = typeof raw.summitDetails === 'string' ? raw.summitDetails : '';
    const summitName  = (raw.summitName || summitDetailsStr.split(',')[0] || '').trim();
    const region      = (raw.regionCode || '').trim();
    return {
      spotId:      raw.id,
      activator:   (raw.activatorCallsign || raw.callsign || '').trim(),
      spotter:     (raw.callsign || '').trim(),
      frequency:   raw.frequency || '',
      freq:        freqKhz,
      band:        freqToBand(freqKhz),
      mode:        detectMode(raw.mode || raw.comments || '', freqKhz),
      summit,
      summitName,
      association: assoc,
      region,
      spotTime:    rawTime,
      time,
      date,
      comments:    (raw.comments || '').trim(),
      source:      srcName,
    };
  } catch (_) { return null; }
}

async function pollSotaSource(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.type !== 'sota-api') return;
  httpLog(srcName, `Polling ${src.config.url}…`);
  try {
    const body     = await httpGet(src.config.url);
    const rawSpots = JSON.parse(body);
    if (!Array.isArray(rawSpots)) throw new Error('SOTA API did not return an array');
    httpLog(srcName, `Fetched ${rawSpots.length} SOTA spots`);
    if (rawSpots.length > 0) httpLog(srcName, `  RAW[0]: ${JSON.stringify(rawSpots[0])}`);
    const parsed = rawSpots.map(r => parseSotaSpot(r, srcName)).filter(Boolean);
    httpLog(srcName, `Parsed ${parsed.length} valid SOTA spots`);
    broadcast({ type: 'sota_refresh', data: parsed });
    src.status = 'live';
    broadcastCompositeStatus();
  } catch (e) {
    src.status = 'error';
    broadcast({ type: 'error', data: { message: `${srcName}: ${e.message}` } });
    broadcastCompositeStatus();
  }
}

function scheduleSotaPoll(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.type !== 'sota-api') return;
  const intervalMs = (src.config.pollSeconds || 60) * 1000;
  src.pollTimer = setTimeout(async () => { await pollSotaSource(srcName); scheduleSotaPoll(srcName); }, intervalMs);
}

function startSotaSource(config) {
  const srcName = config.name;
  sourceStates.set(srcName, { type: 'sota-api', config, pollTimer: null, status: 'polling' });
  broadcastCompositeStatus();
  pollSotaSource(srcName).then(() => scheduleSotaPoll(srcName));
}

// --- RBN telnet source ---

function parseRbnSpot(line, srcName) {
  const m = RE_RBN.exec(line);
  if (!m) return null;
  const [, skimmer, freq, heardCall, mode, signalDb, speed, type, time] = m;
  const now = new Date();
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return {
    id:          ++rbnSeq,
    heardCall:   heardCall.trim(),
    freq,
    band:        freqToBand(freq),
    mode:        detectMode(mode, freq),
    signalDb:    parseInt(signalDb, 10),
    speed:       speed ? parseInt(speed, 10) : null,
    type:        (type || '').trim(),
    skimmerCall: skimmer.replace(/-[#@]\d*$/, '').trim(),
    time,
    spotTime:    now.toISOString(),
    source:      srcName || '',
    raw:         line.trim(),
  };
}

function advanceRbnLoginFor(srcName, line) {
  const src = sourceStates.get(srcName);
  if (!src || src.status !== 'logging_in') return;
  if (/login:|call\s*sign:|please enter your call/i.test(line)) {
    src.socket.write(src.callsign + '\r\n');
    setTimeout(() => {
      const s = sourceStates.get(srcName);
      if (s && s.status === 'logging_in') setRbnLive(srcName);
    }, 1500);
  }
}

function setRbnLive(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || src.status === 'live') return;
  src.status = 'live';
  broadcastCompositeStatus();
  setTimeout(() => issueShSkimmer(srcName), 2000);
  src.skimmerInterval = setInterval(() => issueShSkimmer(srcName), 3600000);
}

function issueShSkimmer(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || !src.socket || src.status !== 'live') return;
  src.inSkimmerList = true;
  src.skimmerBuf = [];
  if (src.skimmerTimeout) { clearTimeout(src.skimmerTimeout); src.skimmerTimeout = null; }
  src.socket.write('sh/skimmer\r\n');
  broadcast({ type: 'console', data: { line: 'Issuing sh/skimmer…', parsed: false, source: srcName } });
  src.skimmerTimeout = setTimeout(() => {
    const s = sourceStates.get(srcName);
    if (s && s.inSkimmerList) {
      s.inSkimmerList = false;
      s.skimmerTimeout = null;
      processSkimmerList(srcName, s.skimmerBuf || []);
      s.skimmerBuf = [];
    }
  }, 10000);
}

function processSkimmerList(srcName, entries) {
  if (!entries.length) return;
  httpLog(srcName, `sh/skimmer: received ${entries.length} skimmer entries`);
  broadcast({ type: 'skimmer_list', data: entries });
}

function onRbnData(srcName, chunk) {
  const src = sourceStates.get(srcName);
  if (!src) return;
  const clean = stripTelnetIAC(chunk);
  src.buffer += clean.toString('latin1');
  const lines = src.buffer.split('\n');
  src.buffer  = lines.pop();
  for (const rawLine of lines) {
    const trimmed = stripAnsi(rawLine.replace(/\r/g, '')).trim();
    if (!trimmed) continue;
    if (src.status === 'logging_in') advanceRbnLoginFor(srcName, trimmed);
    if (src.inSkimmerList) {
      const sm = RE_SKIMMER_LINE.exec(trimmed);
      if (sm) {
        src.skimmerBuf.push({ call: sm[1].toUpperCase(), grid: sm[2].toUpperCase() });
      } else if (RE_RBN.test(trimmed)) {
        if (src.skimmerTimeout) { clearTimeout(src.skimmerTimeout); src.skimmerTimeout = null; }
        src.inSkimmerList = false;
        processSkimmerList(srcName, src.skimmerBuf || []);
        src.skimmerBuf = [];
      }
    }
    const spot = parseRbnSpot(trimmed, srcName);
    if (spot) {
      if (src.status === 'logging_in') setRbnLive(srcName);
      broadcast({ type: 'rbn_spot', data: spot });
      noteSeHeard({ call: spot.heardCall, freq: spot.freq, band: spot.band, mode: spot.mode,
                    spotter: spot.skimmerCall, source: srcName, comment: '' });
    }
    broadcast({ type: 'console', data: { line: trimmed, parsed: !!spot, source: srcName } });
  }
}

function openRbnSource(config, callsign) {
  const srcName = config.name;
  sourceStates.set(srcName, {
    type: 'rbn-telnet', config, callsign,
    socket: null, buffer: '', loginTimer: null, status: 'connecting',
    inSkimmerList: false, skimmerBuf: [], skimmerTimeout: null, skimmerInterval: null,
  });
  broadcastCompositeStatus();
  broadcast({ type: 'console', data: { line: `Connecting to ${config.host}:${config.port}…`, parsed: false, source: srcName } });

  const sock = net.createConnection({ host: config.host, port: config.port }, () => {
    const src = sourceStates.get(srcName);
    if (!src) return;
    src.status = 'logging_in';
    broadcast({ type: 'console', data: { line: `TCP connected — waiting for login prompt…`, parsed: false, source: srcName } });
    src.loginTimer = setTimeout(() => {
      src.loginTimer = null;
      if (src && src.status === 'logging_in') {
        broadcast({ type: 'console', data: { line: `No prompt received — sending callsign ${callsign}`, parsed: false, source: srcName } });
        sock.write(callsign + '\r\n');
        setTimeout(() => {
          const s = sourceStates.get(srcName);
          if (s && s.status === 'logging_in') setRbnLive(srcName);
        }, 1500);
      }
    }, 3000);
  });

  sock.setTimeout(30000);
  sock.on('timeout', () => {
    broadcast({ type: 'console', data: { line: `Connection timed out`, parsed: false, source: srcName } });
    sock.destroy();
  });
  sock.on('data', (chunk) => onRbnData(srcName, chunk));
  sock.on('error', (err) => {
    broadcast({ type: 'error', data: { message: `${srcName}: ${err.message}` } });
    const src = sourceStates.get(srcName);
    if (src) { if (src.loginTimer) { clearTimeout(src.loginTimer); src.loginTimer = null; } src.socket = null; src.status = 'error'; }
    broadcastCompositeStatus();
  });
  sock.on('close', () => {
    const src = sourceStates.get(srcName);
    if (src && src.status !== 'idle') {
      if (src.loginTimer) { clearTimeout(src.loginTimer); src.loginTimer = null; }
      src.socket = null; src.status = 'error';
      broadcastCompositeStatus();
    }
  });
  sourceStates.get(srcName).socket = sock;
}

// --- Special Events: shared parsing helpers ---

// Language that marks a calendar entry as a special event rather than an ordinary DXpedition
const SE_KEYWORDS = ['special event','special call','anniversary','celebrat','commemorat','award',' ses ',
                     'certificate','centenary','birthday','jubilee','memorial','years of','[c]'];
const ONE_BY_ONE_RE = /^[AKNW]\d[A-Z]$/i;

function hasSeLanguage(text) {
  const t = ` ${String(text || '').toLowerCase()} `;
  return SE_KEYWORDS.some(kw => t.includes(kw));
}

function stripHtml(s) {
  return s.replace(/<[^>]+>/g, ' ')
          .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;|&#160;/g, ' ')
          .replace(/\s+/g, ' ').trim();
}

const reject = (reasons, why) => { reasons[why] = (reasons[why] || 0) + 1; };

// A callsign as printed in a calendar -> upper-case call, or '' when it is a placeholder
// ("VU4x", "PI75xx") or not a callsign at all. Such entries can never match a live spot.
function normalizeAnnouncedCall(raw) {
  const t = String(raw || '').trim().replace(/\/(p|m|mm|qrp)$/, x => x.toUpperCase());
  if (/[a-z]/.test(t)) return '';
  return /^[A-Z0-9\/]{3,}$/.test(t) && /\d/.test(t) && /[A-Z]/.test(t) ? t : '';
}

// HF/VHF bands named in free text: "160-10m" ranges and single "20m" mentions
const BAND_ORDER = ['160m','80m','60m','40m','30m','20m','17m','15m','12m','10m','6m','2m'];
function bandsFromText(text) {
  const found = new Set();
  const t = String(text || '');
  for (const m of t.matchAll(/\b(\d{1,3})\s*-\s*(\d{1,3})\s*m\b/gi)) {
    const a = BAND_ORDER.indexOf(m[1] + 'm'), b = BAND_ORDER.indexOf(m[2] + 'm');
    if (a >= 0 && b >= 0) BAND_ORDER.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(x => found.add(x));
  }
  for (const m of t.matchAll(/\b(\d{1,3})\s*m\b/gi)) {
    if (BAND_ORDER.includes(m[1] + 'm')) found.add(m[1] + 'm');
  }
  return BAND_ORDER.filter(b => found.has(b));
}

// --- Special Events: ARRL (HTML) ---

const ARRL_BASE_URL = 'https://www.arrl.org/special_events/search/page:PAGENUM/model:Event';

function parseSingleSpecialEvent(liHtml, srcName) {
  try {
    // Title from <h3>; its <span> prefix carries the start date with the year: "06/06/2026 | "
    const h3m = /<h3>([\s\S]*?)<\/h3>/i.exec(liHtml);
    if (!h3m) return null;
    const titleClean = h3m[1]
      .replace(/<span>[^<]*<\/span>/gi, '')
      .replace(/<[^>]+>/g, '')
      .trim();
    const spanM = /<span>\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(h3m[1]);

    // <p> body
    const pm = /<p>([\s\S]*?)<\/p>/i.exec(liHtml);
    if (!pm) return null;
    const pHtml = pm[1];

    // Bold section: "Jun 6-Jun 7, 1400Z-1830Z, K8E"
    const boldM = /<[Bb]>([\s\S]*?)<\/[Bb]>/i.exec(pHtml);
    let startDate = '', endDate = '', startTimeUtc = '', endTimeUtc = '', callSign = '';
    if (boldM) {
      const bParts = boldM[1].split(',').map(s => s.trim());
      // Date range: "Jun 6-Jun 7" — split at digit-dash-letter boundary
      if (bParts[0]) {
        const di = bParts[0].search(/\d-[A-Za-z]/);
        startDate = di >= 0 ? bParts[0].slice(0, di + 1).trim() : bParts[0].trim();
        endDate   = di >= 0 ? bParts[0].slice(di + 2).trim()    : bParts[0].trim();
      }
      // Time range: "1400Z-1830Z"
      if (bParts[1]) {
        const tp = bParts[1].split('-');
        startTimeUtc = tp[0] ? tp[0].trim() : '';
        endTimeUtc   = tp[1] ? tp[1].trim() : '';
      }
      callSign = bParts[2] ? bParts[2].trim().toUpperCase() : '';
    }

    // Exact dates: year comes from the <h3> span; an end before the start crosses New Year
    let startIso = '', endIso = '';
    if (spanM) {
      const year = parseInt(spanM[3], 10);
      const sMs  = Date.UTC(year, parseInt(spanM[1], 10) - 1, parseInt(spanM[2], 10));
      startIso = isoOf(sMs);
      const ep = parseMonDay(endDate);
      if (ep) {
        let eMs = Date.UTC(year, ep.mo, ep.day);
        if (eMs < sMs) eMs = Date.UTC(year + 1, ep.mo, ep.day);
        endIso = isoOf(eMs);
      }
    }

    // Website from anchor
    const ancM = /<[Aa]\s[^>]*[Hh][Rr][Ee][Ff]="([^"]*)"[^>]*>([\s\S]*?)<\/[Aa]>/i.exec(pHtml);
    let website = '';
    if (ancM) {
      const href = ancM[1].trim();
      if (!href.startsWith('mailto:') && /^https?:\/\/\S+\.\S+/i.test(href) && !/\s/.test(href)) website = href;
      if (!website) {
        const vis = ancM[2].replace(/<[^>]+>/g, '').trim().split(/\s+/)[0] || '';
        if (vis && !/^mailto:/i.test(vis) && /\.\w{2,4}/.test(vis)) website = /^https?:/i.test(vis) ? vis : 'http://' + vis;
      }
    }

    // Plain text after </B>
    const afterBoldHtml = pHtml.replace(/^[\s\S]*?<\/[Bb]>/i, '');
    const bodyText = afterBoldHtml
      .replace(/<[Aa][^>]*>[\s\S]*?<\/[Aa]>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
      .replace(/\s+/g, ' ').trim()
      .replace(/^,\s*/, '');

    // Location: first sentence (first '. ' boundary, not a decimal in a number)
    let city = '', state = '', locationText = '';
    let dotIdx = -1;
    for (let i = 0; i < bodyText.length - 1; i++) {
      if (bodyText[i] === '.' && bodyText[i + 1] === ' ') {
        const prev = bodyText[i - 1] || '';
        const next = bodyText[i + 2] || '';
        if (/\d/.test(prev) && /\d/.test(next)) continue; // decimal in number
        dotIdx = i; break;
      }
    }
    if (dotIdx > 0) {
      locationText = bodyText.slice(0, dotIdx).trim();
      const lp = locationText.split(',').map(s => s.trim());
      city  = lp[0] || '';
      state = lp[1] || '';
    }

    // Frequencies (MHz-format decimals in plausible ham range 1–2999 MHz)
    const freqMs = bodyText.match(/\b\d{1,4}\.\d{2,4}\b/g) || [];
    const frequencies = freqMs.filter(f => {
      const mhz = parseFloat(f);
      return mhz >= 1 && mhz <= 2999;
    });
    const bands = [...new Set(
      frequencies.map(f => freqToBand(parseFloat(f) * 1000)).filter(b => b !== 'unknown')
    )];

    const qslInfo         = /\bQSL\b/i.test(bodyText)         ? 'QSL'         : '';
    const certificateInfo = /\bCertificate\b/i.test(bodyText) ? 'Certificate' : '';

    const rawText = liHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const eventId = ([callSign, startIso || startDate, endDate].filter(Boolean).join('_') ||
                    `se_${Date.now()}_${Math.random().toString(36).slice(2)}`).replace(/\s+/g, '_');

    return {
      eventId, title: titleClean, callSign, callSigns: callSign ? [callSign] : [],
      startDate, endDate, startTimeUtc, endTimeUtc,
      city, state, locationText, entity: '',
      frequencies, bands,
      qslInfo, certificateInfo,
      website, description: bodyText,
      source: srcName, sourceUrl: 'https://www.arrl.org/special-event-stations', rawText,
      confidence: 0.95,
      ...computeDateFields(startDate, endDate, startIso, endIso),
      lastUpdated: Date.now(),
    };
  } catch (_) { return null; }
}

// Returns { events, parsed, rejectReasons } for one ARRL results page
function parseArrlSpecialEventsPage(html, srcName) {
  const out = { events: [], parsed: 0, rejectReasons: {} };
  // Use index-based extraction to avoid lazy regex stopping at first nested </div>
  const list2Idx = html.indexOf('class="list2"');
  if (list2Idx < 0) return out;
  const ulStart = html.indexOf('<ul>', list2Idx);
  if (ulStart < 0) return out;
  const ulEnd = html.indexOf('</ul>', ulStart);
  if (ulEnd < 0) return out;
  const ulHtml = html.slice(ulStart + 4, ulEnd);
  const liRe = /<li>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = liRe.exec(ulHtml)) !== null) {
    out.parsed++;
    const ev = parseSingleSpecialEvent(m[1], srcName);
    if (!ev)               reject(out.rejectReasons, 'unreadable entry');
    else if (!ev.callSign) reject(out.rejectReasons, 'no callsign');
    else                   out.events.push(ev);
  }
  return out;
}

function getArrlPageCount(html, maxPages) {
  const totM = /Results\s+\d+\s+to\s+\d+\s+of\s+(\d+)/i.exec(html);
  if (!totM) return 1;
  return Math.min(Math.ceil(parseInt(totM[1], 10) / 8), maxPages);
}

async function fetchArrlEvents(src, srcName) {
  const maxPages = src.config.maxPages || 10;
  const baseUrl  = src.config.url || ARRL_BASE_URL;
  const total    = { events: [], parsed: 0, rejectReasons: {} };
  const addPage  = (page) => {
    total.parsed += page.parsed;
    for (const [why, n] of Object.entries(page.rejectReasons)) total.rejectReasons[why] = (total.rejectReasons[why] || 0) + n;
    return page.events;
  };

  httpLog(srcName, `Fetching ARRL Special Events page 1…`);
  const page1Html  = await httpGet(baseUrl.replace('PAGENUM', '1'));
  const totalPages = getArrlPageCount(page1Html, maxPages);
  httpLog(srcName, `${totalPages} page(s) to fetch`);
  let allEvents = addPage(parseArrlSpecialEventsPage(page1Html, srcName));
  httpLog(srcName, `Page 1: ${allEvents.length} events`);

  for (let p = 2; p <= totalPages; p++) {
    try {
      await new Promise(r => setTimeout(r, 1500)); // polite delay
      httpLog(srcName, `Fetching page ${p}…`);
      const pageEvents = addPage(parseArrlSpecialEventsPage(await httpGet(baseUrl.replace('PAGENUM', p)), srcName));
      httpLog(srcName, `Page ${p}: ${pageEvents.length} events`);
      allEvents = allEvents.concat(pageEvents);
    } catch (e) {
      httpLog(srcName, `Page ${p} error: ${e.message}`);
      reject(total.rejectReasons, 'page fetch failed');
    }
  }

  // Deduplicate by eventId
  const seen = new Set();
  total.events = allEvents.filter(e => {
    if (seen.has(e.eventId)) { reject(total.rejectReasons, 'listed twice'); return false; }
    seen.add(e.eventId); return true;
  });
  return total;
}

// --- Special Events: 425 DX News (HTML) ---

// Period cell -> dates. Forms seen: "till 31/12", "till 05/01 2027", "26/12-01/01 2027", "28/12",
// "December", "January 2027", "till April 2027", "till ??/01 2027". A year, when printed, belongs
// to the end date; a missing year is inferred. Month-only periods are approximate.
function parse425Period(periodRaw, now = Date.now()) {
  const txt  = String(periodRaw || '').replace(/\s+/g, ' ').trim();
  const till = /^till\b/i.test(txt);
  const nowY = new Date(now).getUTCFullYear();
  const yM   = /\b(20\d{2})\b/.exec(txt);
  const year = yM && Math.abs(parseInt(yM[1], 10) - nowY) <= 2 ? parseInt(yM[1], 10) : 0;  // ignore typos ("2017")
  const body = txt.replace(/\b20\d{2}\b/g, ' ');

  let st = null, en = null, approx = false;   // { mo, day } — day 0 = last day of the month
  const dm = [...body.matchAll(/(\d{1,2}|\?\?)\/(\d{1,2})/g)]
    .map(m => ({ day: m[1] === '??' ? 0 : parseInt(m[1], 10), mo: parseInt(m[2], 10) - 1 }))
    .filter(d => d.mo >= 0 && d.mo <= 11 && d.day <= 31);
  const months = [...body.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/gi)]
    .map(m => MONTH_IDX[m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase()]);
  if (dm.length) {
    if (till)                en = dm[dm.length - 1];
    else if (dm.length >= 2) { st = dm[0]; en = dm[1]; }
    else                     st = en = dm[0];
  } else if (months.length) {
    en = { mo: months[months.length - 1], day: 0 };
    if (!till) st = { mo: months[0], day: 1 };
  }
  if (!st && !en) return { startDate: '', endDate: '', startIso: '', endIso: '', approx: false };

  const lastDay = (y, mo) => new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const fix = (d) => {
    if (d && d.day === 0) { approx = true; return { mo: d.mo, day: lastDay(year || nowY, d.mo) }; }
    return d;
  };
  if (st && st.day === 0) { st = { mo: st.mo, day: 1 }; approx = true; }
  st = fix(st); en = fix(en);
  const startDate = st ? `${MONTH_ABBR[st.mo]} ${st.day}` : '';
  const endDate   = en ? `${MONTH_ABBR[en.mo]} ${en.day}` : '';

  let startIso = '', endIso = '';
  if (year && en) {
    const eMs = Date.UTC(year, en.mo, en.day);
    endIso = isoOf(eMs);
    if (st) {
      let sMs = Date.UTC(year, st.mo, st.day);
      if (sMs > eMs) sMs = Date.UTC(year - 1, st.mo, st.day);
      startIso = isoOf(sMs);
    }
  } else {
    ({ startIso, endIso } = inferIsoRange(startDate, endDate, now));
  }
  return { startDate, endDate, startIso, endIso, approx };
}

// Each calendar row: <td>period</td><td><p><b>HEADLINE</b></p><code>ENTITY - description</code></td>
// HEADLINE is "CALL[, CALL and CALL]: special callsign" or "CALL: Place (IOTA)". The headline names
// the on-air callsigns; the description also mentions operators and QSL managers, so it is not
// used for callsigns unless the headline has none ("active as CALL" fallback).
// One event is produced per announced callsign.
function parse425DxPage(html, srcName, srcUrl) {
  const out = { events: [], parsed: 0, rejectReasons: {} };
  const seen = new Set();
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    const rowHtml = trMatch[1];
    if (/<th[^>]*>/i.test(rowHtml)) continue;

    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    const cells = [];
    let tdMatch;
    while ((tdMatch = tdRe.exec(rowHtml)) !== null) cells.push(tdMatch[1]);
    if (cells.length < 2) continue;

    const periodRaw = cells[0].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
    const opHtml    = cells[1];

    const codeM = /<code[^>]*>([\s\S]*?)<\/code>/i.exec(opHtml);
    if (!codeM) continue;
    out.parsed++;
    try {
      // Words hyphenated across a line break ("his-<br>tory") are rejoined
      const codeText = stripHtml(codeM[1].replace(/([a-z])-\s*<br\s*\/?>\s*/gi, '$1'));
      const headM    = /<b>([\s\S]*?)<\/b>/i.exec(opHtml);
      const headline = headM ? stripHtml(headM[1]) : '';

      // "ENTITY - description" or "TOPIC ---> description"
      const sepM = /\s-{1,3}\s?>\s|\s-\s/.exec(codeText);
      const entity      = sepM ? codeText.slice(0, sepM.index).trim() : '';
      const description = sepM ? codeText.slice(sepM.index + sepM[0].length).trim() : codeText;

      // SE classification — skip regular DXpeditions without SE language
      const colonIdx  = headline.indexOf(':');
      const headLabel = colonIdx >= 0 ? headline.slice(colonIdx + 1) : headline;
      if (!hasSeLanguage(`${headLabel} ${description}`)) { reject(out.rejectReasons, 'DXpedition, not a special event'); continue; }

      // Callsigns: the headline before the colon, split on commas / "and"
      const headCalls = (colonIdx >= 0 ? headline.slice(0, colonIdx) : headline)
        .replace(/\([^)]*\)/g, ' ').split(/,|\band\b|\s-\s|(?<=\/\w+)-/i);
      let callSigns = [...new Set(headCalls.map(normalizeAnnouncedCall).filter(Boolean))];
      if (!callSigns.length) {
        const activeAsM = /active as\s+([A-Z0-9]+(?:\/[A-Z0-9]+)?)/.exec(description);
        const c = activeAsM ? normalizeAnnouncedCall(activeAsM[1]) : '';
        if (c) callSigns = [c];
      }
      if (!callSigns.length) { reject(out.rejectReasons, 'callsign not announced'); continue; } // can't match live spots

      const period = parse425Period(periodRaw);
      const dates  = computeDateFields(period.startDate, period.endDate, period.startIso, period.endIso);
      if (period.approx) dates.dateWarning = dates.dateWarning || 'Dates are approximate (month only)';

      const freqMs = description.match(/\b\d{1,2}\.\d{3}\b/g) || [];
      const frequencies = freqMs.filter(f => { const mhz = parseFloat(f); return mhz >= 1 && mhz <= 30; });
      const bands = [...new Set([
        ...frequencies.map(f => freqToBand(parseFloat(f) * 1000)).filter(b => b !== 'unknown'),
        ...bandsFromText(description.replace(/(\d)\s*metres?\b/gi, '$1m')),
      ])];
      const rawText = `${periodRaw} ${headline} ${codeText}`.replace(/\s+/g, ' ').trim();
      const title   = `${entity && entity.length <= 8 ? entity + ': ' : ''}${description.slice(0, 90)}`;

      for (const callSign of callSigns) {
        const eventId = `425dx-${callSign}-${dates.startIso || dates.endIso || 'undated'}`;
        if (seen.has(eventId)) { reject(out.rejectReasons, 'listed twice'); continue; }
        seen.add(eventId);
        out.events.push({
          eventId, source: srcName, sourceUrl: srcUrl,
          title, callSign, callSigns,
          startDate: period.startDate, endDate: period.endDate, startTimeUtc: '', endTimeUtc: '',
          city: '', state: '', locationText: entity, entity,
          frequencies, bands,
          qslInfo: /\bQSL\b/i.test(description) ? 'QSL' : '',
          certificateInfo: /\bCertificate\b/i.test(description) ? 'Certificate' : '',
          website: '', description, rawText, confidence: 0.85,
          ...dates,
          lastUpdated: Date.now(),
        });
      }
    } catch (_) { reject(out.rejectReasons, 'unreadable entry'); }
  }
  return out;
}

async function fetch425DxEvents(src, srcName) {
  const url = src.config.url || 'https://www.425dxn.org/index.php?op=wcal';
  httpLog(srcName, `Fetching 425 DX News calendar…`);
  return parse425DxPage(await httpGet(url), srcName, url);
}

// --- Special Events: VA3RJ DX Calendar (HTML) ---

const VA3RJ_URL = 'https://www.qsl.net/va3rj/dx_cal.html';
const VA3RJ_ISO_RE = /(\d{4}-\d{2}-\d{2})(\?)?/;

// One table row per callsign, cells are unclosed <td>s:
//   Call | DXCC (title="288  (UR-UZ) Ukraine") | IOTA | Start YYYY-MM-DD | End YYYY-MM-DD[?] | Comment
// The calendar mixes DXpeditions with special events; only special events are kept.
function parseVa3rjPage(html, srcName, srcUrl) {
  const out = { events: [], parsed: 0, rejectReasons: {} };
  const tblIdx = html.indexOf('summary="DX Calendar"');
  if (tblIdx < 0) return out;
  const tblEnd = html.indexOf('</table>', tblIdx);
  const rows   = html.slice(tblIdx, tblEnd < 0 ? undefined : tblEnd).split(/<tr[^>]*>/i).slice(1);
  const todayLo = isoOf(Date.now() - 30 * DAY_MS);
  const seen = new Set();

  for (const row of rows) {
    const cells = row.split(/<td/i).slice(1).map(c => c.slice(c.indexOf('>') + 1));
    if (cells.length < 6) continue;            // header row uses <th>
    out.parsed++;
    try {
      const callSign = normalizeAnnouncedCall(stripHtml(cells[0]));
      if (!callSign) { reject(out.rejectReasons, 'callsign not announced'); continue; }
      const titleM = /title="([^"]*)"/i.exec(row.split(/<td/i)[2] || '');
      const entity = titleM ? titleM[1].replace(/^\s*\d+\s*\([^)]*\)\s*/, '').trim() : stripHtml(cells[1]);
      const iota   = stripHtml(cells[2]);
      const sM = VA3RJ_ISO_RE.exec(stripHtml(cells[3]));
      const eM = VA3RJ_ISO_RE.exec(stripHtml(cells[4]));
      const startIso = sM ? sM[1] : '';
      const endIso   = eM ? eM[1] : '';
      const description = stripHtml(cells.slice(5).join(' ').replace(/-\s*<br\s*\/?>\s*/gi, '-'));

      if (endIso && endIso < todayLo) { reject(out.rejectReasons, 'already ended'); continue; }

      // Special event when the comment says so, or the callsign itself is an obvious special call
      const baseCall = callSign.split('/').sort((a, b) => b.length - a.length)[0];
      let confidence = 0;
      if (hasSeLanguage(description))                                              confidence = 0.90;
      else if (/\d{3,}/.test(baseCall) || baseCall.length >= 7 || ONE_BY_ONE_RE.test(baseCall)) confidence = 0.80;
      if (!confidence) { reject(out.rejectReasons, 'DXpedition, not a special event'); continue; }

      const eventId = `va3rj-${callSign}-${startIso || endIso}`;
      if (seen.has(eventId)) { reject(out.rejectReasons, 'listed twice'); continue; }
      seen.add(eventId);

      const qslM  = /\bQSL\b.*$/i.exec(description);
      const title = (qslM ? description.slice(0, qslM.index) : description).replace(/[\s.,;:]+$/, '').slice(0, 110) || callSign;
      const dates = computeDateFields(displayFromIso(startIso), displayFromIso(endIso), startIso, endIso);
      if (eM && eM[2]) dates.dateWarning = 'End date is approximate';

      out.events.push({
        eventId, source: srcName, sourceUrl: srcUrl,
        title, callSign, callSigns: [callSign],
        startDate: displayFromIso(startIso), endDate: displayFromIso(endIso), startTimeUtc: '', endTimeUtc: '',
        city: '', state: '', entity,
        locationText: iota && !/^none$/i.test(iota) ? `${entity} (${iota})` : entity,
        frequencies: [], bands: bandsFromText(description),
        qslInfo: qslM ? qslM[0].replace(/\s*\[C\]\s*/gi, ' ').trim() : '',
        certificateInfo: /\[C\]|certificate/i.test(description) ? 'Certificate' : '',
        website: '', description,
        rawText: stripHtml(row), confidence,
        ...dates,
        lastUpdated: Date.now(),
      });
    } catch (_) { reject(out.rejectReasons, 'unreadable entry'); }
  }
  return out;
}

async function fetchVa3rjEvents(src, srcName) {
  const url = src.config.url || VA3RJ_URL;
  httpLog(srcName, `Fetching VA3RJ DX Calendar…`);
  return parseVa3rjPage(await httpGet(url), srcName, url);
}

// --- Special Events: source runner (shared by every SE source type) ---

// Each fetcher resolves to { events, parsed, rejectReasons }
const SE_FETCHERS = {
  'special-events-html': fetchArrlEvents,
  '425dx-se':            fetch425DxEvents,
  'va3rj-se':            fetchVa3rjEvents,
};
const isSeSourceType = type => Object.prototype.hasOwnProperty.call(SE_FETCHERS, type);

async function pollSeSource(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || !isSeSourceType(src.type)) return;
  const h = seHealthFor(srcName, src.type);
  h.lastAttempt = Date.now();
  try {
    const { events, parsed, rejectReasons } = await SE_FETCHERS[src.type](src, srcName);
    // A page that yields no rows at all means the site layout changed — keep the cached events
    if (!parsed) throw new Error('page layout not recognized (0 entries found)');
    const rejected = Object.values(rejectReasons).reduce((a, n) => a + n, 0);
    Object.assign(h, { status: 'OK', lastRefresh: Date.now(), parsed, accepted: events.length,
                       rejected, rejectReasons, error: '', durationMs: Date.now() - h.lastAttempt });
    httpLog(srcName, `${events.length} special events accepted, ${rejected} rejected (of ${parsed})`);
    specialEventsBySource.set(srcName, events);
    specialEvents = mergeAllSpecialEvents();
    specialEventsLastRefresh = Date.now();
    rescanRecentSpotsForSe();
    src.status = 'live';
  } catch (e) {
    // Fault tolerance: keep showing cached events from this source, flag it in Source Health
    const why = e.message || e.code || 'site could not be reached';
    Object.assign(h, { status: specialEventsBySource.has(srcName) ? 'STALE' : 'FAILED',
                       error: why, durationMs: Date.now() - h.lastAttempt });
    httpLog(srcName, `Error: ${why}`);
    src.status = 'error';
    broadcast({ type: 'error', data: { message: `${srcName}: ${why}` } });
  }
  broadcastSeState();
  broadcastCompositeStatus();
}

function scheduleSeSourcePoll(srcName) {
  const src = sourceStates.get(srcName);
  if (!src || !isSeSourceType(src.type)) return;
  const intervalMs = (src.config.pollSeconds || 21600) * 1000;
  src.pollTimer = setTimeout(async () => {
    await pollSeSource(srcName);
    scheduleSeSourcePoll(srcName);
  }, intervalMs);
}

function startSeSource(config) {
  const srcName = config.name;
  sourceStates.set(srcName, { type: config.type, config, pollTimer: null, status: 'polling' });
  broadcast({ type: 'se_loading', data: { source: srcName } });
  broadcastCompositeStatus();
  pollSeSource(srcName).then(() => scheduleSeSourcePoll(srcName));
}

// --- QRZ XML Lookup ---

const ENV_FILE = path.join(__dirname, '.env');

const qrz = {
  username:   '',
  password:   '',
  enabled:    false,
  sessionKey: null,
  cache:      new Map(),
};

function loadEnvFile() {
  try {
    const text = fs.readFileSync(ENV_FILE, 'utf8');
    for (const line of text.split('\n')) {
      const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
      if (m) process.env[m[1]] = m[2];
    }
  } catch (_) {}
  qrz.username = process.env.QRZ_USERNAME || '';
  qrz.password = process.env.QRZ_PASSWORD || '';
  qrz.enabled  = process.env.QRZ_ENABLED === 'true';
}

function saveEnvFile(username, password, enabled) {
  const content = [
    `QRZ_USERNAME=${username}`,
    `QRZ_PASSWORD=${password}`,
    `QRZ_ENABLED=${enabled ? 'true' : 'false'}`,
  ].join('\n') + '\n';
  fs.writeFileSync(ENV_FILE, content, 'utf8');
  qrz.username   = username;
  qrz.password   = password;
  qrz.enabled    = enabled;
  qrz.sessionKey = null;
}

function xmlVal(xml, tag) {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m ? m[1].trim() : '';
}

async function qrzLogin() {
  const xml = await httpGet(
    `https://xmldata.qrz.com/xml/current/?username=${encodeURIComponent(qrz.username)};password=${encodeURIComponent(qrz.password)};agent=dxspots-1.0`
  );
  const key = xmlVal(xml, 'Key');
  const err = xmlVal(xml, 'Error');
  if (err) throw new Error(err);
  if (!key) throw new Error('No session key returned');
  qrz.sessionKey = key;
}

async function qrzLookup(call) {
  if (qrz.cache.has(call)) return qrz.cache.get(call);
  if (!qrz.sessionKey) await qrzLogin();

  const doFetch = () => httpGet(
    `https://xmldata.qrz.com/xml/current/?s=${qrz.sessionKey};callsign=${encodeURIComponent(call)}`
  );

  let xml = await doFetch();
  if (/Session Timeout|Invalid session/i.test(xml)) {
    await qrzLogin();
    xml = await doFetch();
  }

  const err = xmlVal(xml, 'Error');
  if (err) throw new Error(err);

  const data = {
    call:    xmlVal(xml, 'call') || call,
    fname:   xmlVal(xml, 'fname'),
    name:    xmlVal(xml, 'name'),
    city:    xmlVal(xml, 'addr2'),
    state:   xmlVal(xml, 'state'),
    country: xmlVal(xml, 'country'),
    grid:    xmlVal(xml, 'grid'),
    county:  xmlVal(xml, 'county'),
    cqzone:  xmlVal(xml, 'cqzone'),
    ituzone: xmlVal(xml, 'ituzone'),
    url:     `https://www.qrz.com/db/${encodeURIComponent(call)}`,
  };

  qrz.cache.set(call, data);
  return data;
}

// --- HRD Logbook Dupe Check ---

const { exec } = require('child_process');
const os       = require('os');

const DUPE_CONFIG_PATH = path.join(__dirname, 'dupe-config.json');

let dupeConfig = {
  enabled:     false,
  mdbPath:     'C:\\Users\\jim\\AppData\\Roaming\\HRDLLC\\HRD Logbook\\HRD My Logbook.mdb',
  windowType:  '24h',
  customValue: 7,
  customUnit:  'days',
};

function loadDupeConfig() {
  try {
    if (fs.existsSync(DUPE_CONFIG_PATH)) {
      Object.assign(dupeConfig, JSON.parse(fs.readFileSync(DUPE_CONFIG_PATH, 'utf8')));
    }
  } catch (_) {}
}

function saveDupeConfig(cfg) {
  Object.assign(dupeConfig, cfg);
  try { fs.writeFileSync(DUPE_CONFIG_PATH, JSON.stringify(dupeConfig, null, 2)); } catch (_) {}
}

function dupeWindowMs(cfg) {
  switch (cfg.windowType) {
    case '24h':   return 24 * 3600000;
    case '48h':   return 48 * 3600000;
    case '72h':   return 72 * 3600000;
    case '1w':    return 7 * 86400000;
    case 'ever':  return Infinity;
    case 'custom': {
      const v = Number(cfg.customValue) || 7;
      if (cfg.customUnit === 'hours') return v * 3600000;
      if (cfg.customUnit === 'weeks') return v * 7 * 86400000;
      return v * 86400000;
    }
    default: return 24 * 3600000;
  }
}

function dupeWindowLabel(cfg) {
  switch (cfg.windowType) {
    case '24h':  return 'last 24 hours';
    case '48h':  return 'last 48 hours';
    case '72h':  return 'last 72 hours';
    case '1w':   return 'last 1 week';
    case 'ever': return 'ever';
    case 'custom': return `last ${cfg.customValue} ${cfg.customUnit}`;
    default:     return 'last 24 hours';
  }
}

const HRD_MODE_MAP = {
  'CW':     'CW',
  'SSB':    'Voice', 'USB':    'Voice', 'LSB':    'Voice',
  'AM':     'Voice', 'FM':     'Voice', 'DSTAR':  'Voice', 'D-STAR': 'Voice',
  'FT8':    'Digital', 'FT4':  'Digital', 'RTTY':  'Digital',
  'PSK':    'Digital', 'JS8':  'Digital', 'DIGITAL':'Digital',
};

function normalizeHrdMode(mode) {
  if (!mode) return 'Digital';
  const upper = String(mode).trim().toUpperCase();
  return HRD_MODE_MAP[upper] || 'Digital';
}

function normalizeIssMode(mode) {
  if (!mode) return 'Digital';
  const upper = String(mode).trim().toUpperCase();
  if (upper === 'CW') return 'CW';
  if (['VOICE','SSB','USB','LSB','AM','FM','PHONE'].includes(upper)) return 'Voice';
  return 'Digital';
}

async function queryHrdContacts(call) {
  const mdbPath = dupeConfig.mdbPath;
  if (!mdbPath) throw new Error('HRD log path not configured');

  // Sanitize inputs for embedding in a PowerShell script string
  const safeCall  = call.toUpperCase().replace(/[^A-Z0-9/\-]/g, '');
  // Single-quote the path for PowerShell — escape any embedded single quotes
  const psPath    = mdbPath.replace(/'/g, "''");

  // PowerShell script — uses ADODB COM object + ConvertTo-Json (PS 5.1+)
  // Table is TABLE_HRD_CONTACTS_V01; COL_TIME_ON holds full datetime; COL_FREQ is in Hz.
  const ps1 = `
$ErrorActionPreference = 'Stop'
try {
  $conn = New-Object -ComObject ADODB.Connection
  # Mode=17 = adModeRead(1) | adModeShareDenyNone(16)
  # Opens read-only without holding any locks, so HRD can keep writing concurrently.
  $opened = $false
  try { $conn.Open('Provider=Microsoft.ACE.OLEDB.12.0;Data Source=${psPath};Mode=17;Jet OLEDB:Database Locking Mode=0'); $opened = $true } catch {}
  if (-not $opened) { $conn.Open('Provider=Microsoft.Jet.OLEDB.4.0;Data Source=${psPath};Mode=17;Jet OLEDB:Database Locking Mode=0') }
  $sql = "SELECT COL_CALL,COL_BAND,COL_MODE,COL_FREQ,COL_TIME_ON FROM TABLE_HRD_CONTACTS_V01 WHERE COL_CALL='${safeCall}' ORDER BY COL_TIME_ON DESC"
  $rs = $conn.Execute($sql)
  $rows = [System.Collections.Generic.List[object]]::new()
  while (-not $rs.EOF) {
    $freqHz = [double]"$($rs.Fields('COL_FREQ').Value)"
    $rows.Add([PSCustomObject]@{
      call   = [string]$rs.Fields('COL_CALL').Value
      band   = [string]$rs.Fields('COL_BAND').Value
      mode   = [string]$rs.Fields('COL_MODE').Value
      timeOn = [string]$rs.Fields('COL_TIME_ON').Value
      freqMhz = [string][math]::Round($freqHz / 1000000, 4)
    })
    $rs.MoveNext()
  }
  $rs.Close(); $conn.Close()
  Write-Output (ConvertTo-Json @{contacts=$rows.ToArray()} -Compress -Depth 3)
} catch {
  Write-Output (ConvertTo-Json @{error=$_.Exception.Message} -Compress)
}
`;

  return new Promise((resolve, reject) => {
    const tmp = path.join(os.tmpdir(), `hrd_${Date.now()}.ps1`);
    try { fs.writeFileSync(tmp, ps1, 'utf8'); } catch (e) { return reject(new Error('Cannot write temp file: ' + e.message)); }

    exec(`powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${tmp}"`, { timeout: 20000, encoding: 'utf8' }, (err, stdout, stderr) => {
      fs.unlink(tmp, () => {});
      if (stderr && stderr.trim()) console.log('[HRD] stderr:', stderr.trim());
      const out = (stdout || '').trim();
      if (!out) {
        const detail = err ? (stderr || '').trim() || err.message : 'no output from PowerShell';
        return reject(new Error('HRD query produced no output: ' + detail));
      }
      try {
        const result = JSON.parse(out);
        if (result.error) return reject(new Error(result.error));
        resolve(result.contacts || []);
      } catch (_) {
        reject(new Error('Unexpected database response: ' + out.slice(0, 300)));
      }
    });
  });
}

// Parse HRD COL_TIME_ON: "MM/DD/YYYY HH:MM:SS" (stored as UTC)
function parseHrdDate(timeOn) {
  try {
    const s = String(timeOn || '').trim();
    // MM/DD/YYYY HH:MM:SS
    const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
    if (!m) return 0;
    return new Date(`${m[3]}-${m[1]}-${m[2]}T${m[4]}:${m[5]}:${m[6]}Z`).getTime();
  } catch (_) { return 0; }
}

// --- Express app ---

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/connect', (req, res) => {
  const { callsign, sources } = req.body || {};
  if (!callsign || !Array.isArray(sources) || !sources.length) {
    return res.status(400).json({ error: 'callsign and sources are required' });
  }
  stopAllSources();
  broadcast({ type: 'console', data: { line: `Starting: ${sources.map(s => `${s.name}(${s.type})`).join(', ')}`, parsed: false, source: '' } });
  for (const src of sources) {
    if (src.type === 'telnet' && src.host && src.port) {
      openTelnetSource(src, callsign.trim());
    } else if (src.type === 'http' && src.url) {
      startHttpSource(src);
    } else if (src.type === 'pota-api' && src.url) {
      startPotaSource(src);
    } else if (src.type === 'sota-api' && src.url) {
      startSotaSource(src);
    } else if (src.type === 'rbn-telnet' && src.host && src.port) {
      openRbnSource(src, callsign.trim());
    } else if (isSeSourceType(src.type) && src.url) {
      startSeSource(src);
    }
  }
  res.json({ status: 'connecting' });
});

app.post('/api/disconnect', (_req, res) => {
  stopAllSources();
  res.json({ status: 'disconnected' });
});

app.post('/api/source/start', (req, res) => {
  const { source, callsign } = req.body || {};
  if (!source || !source.name || !callsign) {
    return res.status(400).json({ error: 'source and callsign required' });
  }
  if (sourceStates.has(source.name)) {
    return res.json({ status: 'already_running' });
  }
  if (source.type === 'rbn-telnet' && source.host && source.port) {
    openRbnSource(source, callsign.trim());
    return res.json({ status: 'starting' });
  }
  res.status(400).json({ error: 'Unsupported source type for individual start' });
});

app.post('/api/source/stop', (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  const src = sourceStates.get(name);
  if (!src) return res.json({ status: 'not_running' });
  if (src.type === 'rbn-telnet') {
    if (src.loginTimer)      { clearTimeout(src.loginTimer); src.loginTimer = null; }
    if (src.skimmerTimeout)  { clearTimeout(src.skimmerTimeout); src.skimmerTimeout = null; }
    if (src.skimmerInterval) { clearInterval(src.skimmerInterval); src.skimmerInterval = null; }
    if (src.socket)          { src.socket.destroy(); src.socket = null; }
  } else if (src.type === 'telnet') {
    if (src.loginTimer) { clearTimeout(src.loginTimer); src.loginTimer = null; }
    if (src.socket)     { src.socket.destroy(); src.socket = null; }
  } else if (src.pollTimer) {
    clearTimeout(src.pollTimer);
  }
  sourceStates.delete(name);
  broadcastCompositeStatus();
  res.json({ status: 'stopped' });
});

app.get('/api/qrz/status', (_req, res) => {
  res.json({ enabled: qrz.enabled, configured: !!(qrz.username && qrz.password) });
});

app.post('/api/qrz/credentials', (req, res) => {
  const { username = '', password = '', enabled = false } = req.body || {};
  const finalUser = String(username).trim() || qrz.username;
  const finalPass = String(password)        || qrz.password;
  saveEnvFile(finalUser, finalPass, Boolean(enabled));
  res.json({ ok: true, enabled: qrz.enabled, configured: !!(qrz.username && qrz.password) });
});

app.post('/api/qrz/test', async (_req, res) => {
  if (!qrz.username || !qrz.password) {
    return res.status(400).json({ error: 'QRZ credentials not configured' });
  }
  try { await qrzLogin(); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/qrz/lookup', async (req, res) => {
  const call = String(req.query.call || '').trim().toUpperCase();
  if (!call) return res.status(400).json({ error: 'call is required' });
  if (!qrz.enabled) return res.status(403).json({ error: 'QRZ lookup is disabled' });
  if (!qrz.username || !qrz.password) return res.status(403).json({ error: 'QRZ credentials not configured' });
  try { res.json(await qrzLookup(call)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

const potaParkCache  = new Map();
const sotaSummitCache = new Map();

app.get('/api/pota/park', async (req, res) => {
  const ref = String(req.query.ref || '').trim().toUpperCase();
  if (!ref) return res.status(400).json({ error: 'ref is required' });
  if (potaParkCache.has(ref)) return res.json(potaParkCache.get(ref));
  try {
    const body = await httpGet(`https://api.pota.app/park/${encodeURIComponent(ref)}`);
    const data = JSON.parse(body);
    potaParkCache.set(ref, data);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/sota/summit', async (req, res) => {
  const ref = String(req.query.ref || '').trim().toUpperCase();
  if (!ref) return res.status(400).json({ error: 'ref is required' });
  // Validate format: ASSOCIATION/REGION-NUMBER  e.g. W4/TN-001
  if (!/^[A-Z0-9]+\/[A-Z0-9\-]+$/.test(ref)) return res.status(400).json({ error: 'Invalid summit reference' });
  if (sotaSummitCache.has(ref)) return res.json(sotaSummitCache.get(ref));
  try {
    const body = await httpGet(`https://api2.sota.org.uk/api/summits/${ref}`);
    const data = JSON.parse(body);
    sotaSummitCache.set(ref, data);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/dupe-config', (_req, res) => {
  const { enabled, mdbPath, windowType, customValue, customUnit } = dupeConfig;
  res.json({ enabled, mdbPath, windowType, customValue, customUnit });
});

app.post('/api/dupe-config', (req, res) => {
  const { enabled, mdbPath, windowType, customValue, customUnit } = req.body || {};
  saveDupeConfig({
    enabled:     Boolean(enabled),
    mdbPath:     String(mdbPath     ?? dupeConfig.mdbPath),
    windowType:  String(windowType  ?? dupeConfig.windowType),
    customValue: Number(customValue ?? dupeConfig.customValue) || 1,
    customUnit:  String(customUnit  ?? dupeConfig.customUnit),
  });
  res.json({ ok: true });
});

app.post('/api/dupe-check', async (req, res) => {
  const { call, band, mode, windowType } = req.body || {};
  if (!call) return res.status(400).json({ error: 'call is required' });
  if (!dupeConfig.enabled) return res.status(403).json({ error: 'Dupe check is disabled' });

  try {
    const contacts = await queryHrdContacts(call.toUpperCase().trim());
    const nowMs    = Date.now();
    const effCfg   = windowType ? { ...dupeConfig, windowType } : dupeConfig;
    const windowMs = dupeWindowMs(effCfg);
    const spotMode = mode ? normalizeIssMode(mode) : '';  // '' = any mode

    const results = contacts.map(c => {
      const hrdNorm      = normalizeHrdMode(c.mode);
      const bandMatch    = !band    || (c.band && c.band.toLowerCase() === band.toLowerCase());
      const modeMatch    = !spotMode || hrdNorm === spotMode;
      const qsoMs        = parseHrdDate(c.timeOn);
      const withinWindow = windowMs === Infinity ? true : (nowMs - qsoMs) <= windowMs;
      const isDupe       = bandMatch && modeMatch && withinWindow;
      const workedBefore = bandMatch && modeMatch && !withinWindow;
      return { ...c, hrdNorm, bandMatch, modeMatch, withinWindow, isDupe, workedBefore, qsoMs };
    });

    const hasDupe      = results.some(r => r.isDupe);
    const workedBefore = !hasDupe && results.some(r => r.bandMatch && r.modeMatch);
    const label        = dupeWindowLabel(effCfg);
    const callUpper    = call.toUpperCase();
    const bandStr      = band     || 'any band';
    const modeStr      = spotMode || 'any mode';

    let statusMsg;
    if      (hasDupe)      statusMsg = `DUPE: Worked ${callUpper} on ${bandStr} ${modeStr} within ${label}`;
    else if (workedBefore) statusMsg = `WORKED BEFORE: ${callUpper} worked on ${bandStr} ${modeStr}, but not within ${label}`;
    else                   statusMsg = `NOT A DUPE: No ${callUpper} contact on ${bandStr} ${modeStr} within ${label}`;

    res.json({ call: callUpper, band, mode: spotMode, windowLabel: label, hasDupe, workedBefore, statusMsg, contacts: results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/special-events', (_req, res) => {
  res.json(seStatePayload());
});

app.get('/api/propagation', (_req, res) => {
  res.json(propData || {});
});

let seManualThrottleAt = 0;

app.post('/api/special-events/refresh', async (_req, res) => {
  const now = Date.now();
  if (now - seManualThrottleAt < 60000) {
    return res.status(429).json({ error: 'Wait at least 60 seconds between manual refreshes' });
  }
  seManualThrottleAt = now;
  let found = false;
  for (const [name, src] of sourceStates) {
    if (isSeSourceType(src.type)) { pollSeSource(name); found = true; }
  }
  if (!found) return res.status(400).json({ error: 'No active special events source — connect first' });
  res.json({ status: 'refreshing' });
});

app.post('/api/rbn/refresh-skimmers', (_req, res) => {
  pollRbnSkimmers();   // re-read the RBN skimmer directory (locations)
  let count = 0;
  for (const [name, src] of sourceStates) {
    if (src.type === 'rbn-telnet' && src.status === 'live') {
      issueShSkimmer(name);
      count++;
    }
  }
  res.json({ issued: count });
});

app.get('/api/debug/http', async (req, res) => {
  const url = String(req.query.url || '').trim();
  if (!url) return res.status(400).json({ error: 'url is required' });
  try {
    const body = await httpGet(url);
    const text = stripHtml(body);
    const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 8);
    const sample = lines.slice(0, 30).map(line => ({
      line,
      parsed: tryParseSpot(line) ? true : false,
    }));
    res.json({ rawLength: body.length, rawSample: body.slice(0, 1000), candidateLines: lines.length, sample });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Propagation data (HamQSL solar XML) ---

function fetchPropXml() {
  return new Promise((resolve, reject) => {
    https.get('https://www.hamqsl.com/solarxml.php', { timeout: 10000 }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => resolve(raw));
    }).on('error', reject).on('timeout', function() { this.destroy(new Error('timeout')); });
  });
}

function parsePropXml(xml) {
  function tag(name) {
    const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
    return m ? m[1].trim() : null;
  }
  const ssn   = tag('sunspots');
  const sfi   = tag('solarflux');
  const aIdx  = tag('aindex');
  const kIdx  = tag('kindex');
  const xray  = tag('xray');
  if (!sfi && !ssn) return null;
  return {
    ssn:   ssn  !== null ? parseInt(ssn,  10) : null,
    sfi:   sfi  !== null ? parseInt(sfi,  10) : null,
    aIndex: aIdx !== null ? parseInt(aIdx, 10) : null,
    kIndex: kIdx !== null ? parseFloat(kIdx)   : null,
    xRay:  xray || null,
    fetched: Date.now(),
  };
}

async function pollPropData() {
  try {
    const xml = await fetchPropXml();
    const parsed = parsePropXml(xml);
    if (parsed) {
      propData = parsed;
      propLastFetch = parsed.fetched;
      broadcast({ type: 'propagation', data: propData });
    }
  } catch (e) {
    console.error('[prop] fetch error:', e.message);
  }
}

setInterval(pollPropData, PROP_POLL_MS);
pollPropData(); // fetch immediately on startup

// --- RBN skimmer directory (reversebeacon.net status page) ---
// RBN spots carry no location, so skimmer grids come from the network's own node list:
// one <tr> per skimmer with callsign (including -N suffix), 6-char grid, DXCC prefix and continent.
// Fetched at startup and every 6 hours (not tied to Connect); cached list sent to new WS clients.

const RBN_SKIMMER_URL     = 'https://www.reversebeacon.net/cont_includes/status.php?t=skt';
const RBN_SKIMMER_POLL_MS = 6 * 60 * 60 * 1000;
let rbnSkimmers = [];            // [{ call, grid, dxcc, country, cont }]
let rbnSkimmersLastFetch = 0;

function parseRbnSkimmerPage(html) {
  const out = [];
  const seen = new Set();
  for (const row of html.split(/<tr[\s>]/i).slice(1)) {
    const callM = /[?&]c=([^&"]+)&(?:amp;)?t=de/i.exec(row);
    const gridM = /<td[^>]*>\s*([A-R]{2}\d{2}(?:[A-X]{2})?)\s*<\/td>/i.exec(row);
    if (!callM || !gridM) continue;
    const call = decodeURIComponent(callM[1]).trim().toUpperCase();
    if (!call || seen.has(call)) continue;
    seen.add(call);
    const dxccM = /title="([^"]*?)\s+-\s+show spots from this dxcc"[^>]*>\s*([^<\s]+)/i.exec(row);
    const contM = /id_cont_de=([A-Z]{2})/i.exec(row);
    out.push({ call, grid: gridM[1].toUpperCase(),
               dxcc: dxccM ? dxccM[2].trim().toUpperCase() : '', country: dxccM ? dxccM[1].trim() : '',
               cont: contM ? contM[1].toUpperCase() : '' });
  }
  return out;
}

async function pollRbnSkimmers() {
  try {
    const list = parseRbnSkimmerPage(await httpGet(RBN_SKIMMER_URL));
    if (!list.length) throw new Error('page layout not recognized (0 skimmers found)');
    rbnSkimmers = list;
    rbnSkimmersLastFetch = Date.now();
    httpLog('RBN Skimmers', `Skimmer directory loaded: ${list.length} skimmers with locations`);
    broadcast({ type: 'skimmer_list', data: rbnSkimmers });
    return list.length;
  } catch (e) {
    // Keep the previous list; the browser falls back to its built-in skimmer table
    httpLog('RBN Skimmers', `Skimmer directory error: ${e.message || e.code || 'site could not be reached'}`);
    broadcast({ type: 'error', data: { message: `RBN skimmer directory: ${e.message || e.code || 'site could not be reached'}` } });
    return 0;
  }
}

setInterval(pollRbnSkimmers, RBN_SKIMMER_POLL_MS);
pollRbnSkimmers(); // fetch immediately on startup

// --- Active Nets ---

const NETS_CONFIG_FILE = path.join(__dirname, 'nets-config.json');
const DEFAULT_NETS_CONFIG = {
  enabled: true,
  netloggerEnabled: true,
  netfinderEnabled: true,
  refreshNetloggerMinutes: 15,
  refreshNetfinderMinutes: 15,
  upcomingWindowMinutes: 120,
  minimumConfidence: 0.70,
};

let netsConfig = { ...DEFAULT_NETS_CONFIG };
let netloggerCache = [];        // last good NetLogger parse
let netfinderCache = [];        // last good NetFinder parse
let netsCombined  = [];         // merged result broadcast to clients
let netsFavorites = [];         // user-defined favorites (from nets-config.json)
let netloggerPollTimer = null;
let netfinderPollTimer = null;

const netSourceHealth = {
  netlogger: { status: 'DISABLED', lastRefresh: null, parsed: 0, accepted: 0, rejected: 0, error: null },
  netfinder: { status: 'DISABLED', lastRefresh: null, parsed: 0, accepted: 0, rejected: 0, error: null },
};

const NETS_CONFIG_STALE_NETLOGGER = 10 * 60 * 1000; // 10 min
const NETS_CONFIG_STALE_NETFINDER = 2 * 60 * 60 * 1000; // 2 hr

function loadNetsConfig() {
  try {
    if (fs.existsSync(NETS_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(NETS_CONFIG_FILE, 'utf8'));
      netsConfig   = { ...DEFAULT_NETS_CONFIG, ...(raw.settings || {}) };
      netsFavorites = Array.isArray(raw.favorites) ? raw.favorites : [];
    }
  } catch (e) {
    console.error('[nets] config load error:', e.message);
  }
}

function saveNetsConfig() {
  try {
    fs.writeFileSync(NETS_CONFIG_FILE, JSON.stringify({ settings: netsConfig, favorites: netsFavorites }, null, 2));
  } catch (e) {
    console.error('[nets] config save error:', e.message);
  }
}

// Detect band from frequency (kHz)
function freqToBandNets(khz) {
  if (!khz) return '';
  return freqToBand(String(khz)); // reuse existing freqToBand
}

// Detect mode from text
function modeFromText(text) {
  if (!text) return '';
  const t = String(text).toUpperCase();
  if (/\bFT8\b/.test(t))  return 'FT8';
  if (/\bFT4\b/.test(t))  return 'FT4';
  if (/\bRTTY\b/.test(t)) return 'Digital';
  if (/\bPSK\b/.test(t))  return 'Digital';
  if (/\bSSB\b|\bUSB\b|\bLSB\b|\bPHONE\b/.test(t)) return 'SSB';
  if (/\bCW\b/.test(t))   return 'CW';
  if (/\bFM\b/.test(t))   return 'FM';
  if (/\bAM\b/.test(t))   return 'AM';
  if (/\bC4FM\b|\bFUSION\b/.test(t)) return 'C4FM';
  if (/\bDMR\b/.test(t))  return 'DMR';
  if (/\bDSTAR\b|D-STAR/.test(t)) return 'D-STAR';
  if (/\bECHO\b|\bECHOLINK\b/.test(t)) return 'Echolink';
  if (/\bDIGI\b|\bDIGITAL\b|\bJS8\b/.test(t)) return 'Digital';
  return '';
}

function parseFreqKhz(text) {
  if (!text) return null;
  const s = String(text).replace(/[, ]/g, '').trim();
  const n = parseFloat(s);
  if (isNaN(n) || n <= 0) return null;
  // Convert MHz to kHz if < 100 (all ham freqs in MHz are < 500)
  if (n < 100) return Math.round(n * 1000 * 10) / 10;
  return n; // already kHz
}

function makeNetId(source, name, freq) {
  return `${source}-${String(name).toLowerCase().replace(/\s+/g, '-')}-${String(freq).replace(/[^0-9.]/g, '')}`;
}

// --- NetLogger parser ---
// Tries JSON API first, falls back to HTML table scraping
function parseNetLoggerHtml(html) {
  const nets = [];
  const seen = new Set();

  // Try JSON in a <pre> or script tag first
  try {
    const jsonM = /<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(html) ||
                  /\[(\s*\{[\s\S]*?\})\s*\]/m.exec(html);
    if (jsonM) {
      const arr = JSON.parse('[' + jsonM[1].replace(/^\[/, '').replace(/\]$/, '') + ']');
      if (Array.isArray(arr) && arr.length) {
        for (const r of arr) {
          const name = (r.NetName || r.net_name || r.name || '').trim();
          if (!name) continue;
          const freqText = String(r.Frequency || r.frequency || r.freq || '');
          const freqKhz  = parseFreqKhz(freqText);
          const mode     = modeFromText(r.Mode || r.mode || r.NetMode || '');
          const key      = `${name}-${freqText}`;
          if (seen.has(key)) continue;
          seen.add(key);
          nets.push({
            netId:        makeNetId('netlogger', name, freqKhz || freqText),
            source:       'NetLogger',
            sourceUrl:    'https://www.netlogger.org/',
            name,
            frequency:    freqText,
            frequencyKhz: freqKhz,
            band:         freqKhz ? freqToBandNets(freqKhz) : (r.Band || r.band || ''),
            mode:         mode || modeFromText(r.Band || ''),
            status:       'ACTIVE',
            startUtc:     r.StartTime || r.start_time || r.StartUTC || null,
            elapsed:      r.Elapsed || r.elapsed || '',
            subscribers:  parseInt(r.Subscribers || r.subscribers || 0, 10) || null,
            openedBy:     (r.OpenedBy || r.opened_by || r.NetControl || '').trim(),
            location:     (r.Server || r.server || r.Location || '').trim(),
            description:  (r.Description || r.description || '').trim(),
            favorite:     false,
            confidence:   1.00,
            lastUpdatedUtc: new Date().toISOString(),
          });
        }
        if (nets.length) return nets;
      }
    }
  } catch (_) {}

  // HTML table scraping fallback
  const tableM = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;
  while ((tableMatch = tableM.exec(html)) !== null) {
    const tableHtml = tableMatch[1];
    // Skip tables with no data rows
    const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;
    const headers = [];
    let headerFound = false;

    while ((rowMatch = rowRe.exec(tableHtml)) !== null) {
      const rowHtml = rowMatch[1];
      const isHeader = /<th[^>]*>/i.test(rowHtml);

      if (isHeader && !headerFound) {
        const thRe = /<th[^>]*>([\s\S]*?)<\/th>/gi;
        let thM;
        while ((thM = thRe.exec(rowHtml)) !== null) {
          headers.push(stripHtml(thM[1]).toLowerCase().replace(/\s+/g, ' ').trim());
        }
        headerFound = true;
        continue;
      }

      if (!headerFound) continue;
      const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      const cells = [];
      let tdM;
      while ((tdM = tdRe.exec(rowHtml)) !== null) {
        cells.push(stripHtml(tdM[1]).trim());
      }
      if (cells.length < 2) continue;

      const get = (...keys) => {
        for (const k of keys) {
          const idx = headers.findIndex(h => h.includes(k));
          if (idx >= 0 && idx < cells.length) return cells[idx];
        }
        return cells[keys[0]] || '';
      };

      const name    = get('net', 'name') || cells[0];
      if (!name || name.length < 2) continue;
      const freqText = get('freq', 'frequency', 'khz') || cells[1] || '';
      const freqKhz  = parseFreqKhz(freqText);
      const key      = `${name}-${freqText}`;
      if (seen.has(key)) continue;
      seen.add(key);

      nets.push({
        netId:        makeNetId('netlogger', name, freqKhz || freqText),
        source:       'NetLogger',
        sourceUrl:    'https://www.netlogger.org/',
        name:         name.trim(),
        frequency:    freqText,
        frequencyKhz: freqKhz,
        band:         freqKhz ? freqToBandNets(freqKhz) : '',
        mode:         modeFromText(get('mode') || ''),
        status:       'ACTIVE',
        startUtc:     get('start', 'time', 'utc') || null,
        elapsed:      get('elapsed') || '',
        subscribers:  parseInt(get('sub', 'member', 'count') || 0, 10) || null,
        openedBy:     (get('opened', 'control', 'by') || '').trim(),
        location:     (get('server', 'location', 'cluster') || '').trim(),
        description:  '',
        favorite:     false,
        confidence:   1.00,
        lastUpdatedUtc: new Date().toISOString(),
      });
    }
    if (nets.length > 0) break;
  }
  return nets;
}

// --- NetFinder parser ---
function parseNetFinderHtml(html, upcomingWindowMs) {
  const nets = [];
  const now  = Date.now();
  const seen = new Set();

  // NetFinder page sections: "Happening Now" and "Upcoming"
  // Try to detect section headings and classify rows accordingly
  const sectionRe = /<h[23][^>]*>([\s\S]*?)<\/h[23]>|<div[^>]*class="[^"]*section[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  const tableRe   = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;

  // Just parse all tables; classify by row content
  while ((tableMatch = tableRe.exec(html)) !== null) {
    const tableHtml = tableMatch[1];
    const rowRe     = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    const headers   = [];
    let headerFound = false;
    let rowMatch;

    while ((rowMatch = rowRe.exec(tableHtml)) !== null) {
      const rowHtml = rowMatch[1];
      if (/<th[^>]*>/i.test(rowHtml) && !headerFound) {
        const thRe = /<th[^>]*>([\s\S]*?)<\/th>/gi;
        let thM;
        while ((thM = thRe.exec(rowHtml)) !== null) {
          headers.push(stripHtml(thM[1]).toLowerCase().replace(/\s+/g, ' ').trim());
        }
        headerFound = true;
        continue;
      }
      if (!headerFound) continue;
      const tdRe  = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      const cells = [];
      let tdM;
      while ((tdM = tdRe.exec(rowHtml)) !== null) cells.push(stripHtml(tdM[1]).trim());
      if (cells.length < 2) continue;

      const get = (...keys) => {
        for (const k of keys) {
          const idx = headers.findIndex(h => h.includes(k));
          if (idx >= 0 && idx < cells.length) return cells[idx];
        }
        return '';
      };

      const name     = get('net', 'name') || cells[0];
      if (!name || name.length < 2) continue;
      const freqText = get('freq', 'frequency', 'khz') || '';
      const freqKhz  = parseFreqKhz(freqText);
      const startStr = get('start', 'time', 'utc') || '';
      const key      = `nf-${name}-${freqText}`;
      if (seen.has(key)) continue;
      seen.add(key);

      // Determine status from start time if parseable
      let status = 'HAPPENING_NOW';
      let startMs = null;
      if (startStr) {
        try {
          const d = new Date(startStr.endsWith('Z') ? startStr : startStr + 'Z');
          startMs = d.getTime();
          if (!isNaN(startMs)) {
            const diffMs = startMs - now;
            if (diffMs > 5 * 60 * 1000) status = 'UPCOMING';
            else if (diffMs > -60 * 60 * 1000) status = 'HAPPENING_NOW';
            else status = 'SCHEDULED';
          }
        } catch (_) {}
      }

      nets.push({
        netId:        makeNetId('netfinder', name, freqKhz || freqText),
        source:       'NetFinder',
        sourceUrl:    'https://netfinder.radio/',
        name:         name.trim(),
        frequency:    freqText,
        frequencyKhz: freqKhz,
        band:         freqKhz ? freqToBandNets(freqKhz) : (get('band') || ''),
        mode:         modeFromText(get('mode') || ''),
        status,
        startUtc:     startStr || null,
        elapsed:      '',
        subscribers:  null,
        openedBy:     (get('control', 'ncs', 'opened') || '').trim(),
        location:     (get('location', 'region', 'repeater') || '').trim(),
        description:  (get('desc', 'info', 'notes') || '').trim(),
        favorite:     false,
        confidence:   status === 'HAPPENING_NOW' ? 0.80 : 0.75,
        lastUpdatedUtc: new Date().toISOString(),
      });
    }
  }
  return nets;
}

// Merge NetLogger + NetFinder + Favorites, dedup by name+freq proximity
function mergeNets(nlNets, nfNets, favNets) {
  const result = [];
  const usedNf = new Set();

  // Start with NetLogger (highest confidence)
  for (const nl of nlNets) {
    const merged = { ...nl, sources: ['NetLogger'] };
    // Look for a matching NetFinder entry
    for (let i = 0; i < nfNets.length; i++) {
      if (usedNf.has(i)) continue;
      const nf = nfNets[i];
      const nameMatch = nl.name.toLowerCase().includes(nf.name.toLowerCase().slice(0, 8)) ||
                        nf.name.toLowerCase().includes(nl.name.toLowerCase().slice(0, 8));
      const freqMatch = nl.frequencyKhz && nf.frequencyKhz &&
                        Math.abs(nl.frequencyKhz - nf.frequencyKhz) < 2;
      if (nameMatch && (freqMatch || !nf.frequencyKhz)) {
        merged.sources.push('NetFinder');
        merged.location = merged.location || nf.location;
        merged.description = merged.description || nf.description;
        usedNf.add(i);
        break;
      }
    }
    result.push(merged);
  }

  // Add unmatched NetFinder entries
  for (let i = 0; i < nfNets.length; i++) {
    if (usedNf.has(i)) continue;
    result.push({ ...nfNets[i], sources: ['NetFinder'] });
  }

  // Mark favorites on any matching net
  for (const fav of favNets) {
    const existing = result.find(n => {
      const nameMatch = n.name.toLowerCase().includes(fav.name.toLowerCase().slice(0, 6)) ||
                        fav.name.toLowerCase().includes(n.name.toLowerCase().slice(0, 6));
      const freqKhz = parseFreqKhz(fav.frequency);
      const freqMatch = !freqKhz || !n.frequencyKhz || Math.abs(n.frequencyKhz - freqKhz) < 5;
      return nameMatch && freqMatch;
    });
    if (existing) {
      existing.favorite = true;
    } else {
      // Add standalone favorite
      const freqKhz = parseFreqKhz(fav.frequency);
      result.push({
        netId:        makeNetId('favorite', fav.name, fav.frequency),
        source:       'Favorite',
        sourceUrl:    '',
        sources:      ['Favorite'],
        name:         fav.name,
        frequency:    fav.frequency || '',
        frequencyKhz: freqKhz,
        band:         fav.band || (freqKhz ? freqToBandNets(freqKhz) : ''),
        mode:         fav.mode || '',
        status:       'FAVORITE',
        startUtc:     null,
        elapsed:      '',
        subscribers:  null,
        openedBy:     '',
        location:     '',
        description:  fav.notes || '',
        favorite:     true,
        schedule:     fav.schedule || '',
        confidence:   0.70,
        lastUpdatedUtc: new Date().toISOString(),
      });
    }
  }

  return result;
}

function broadcastNets() {
  netsCombined = mergeNets(netloggerCache, netfinderCache, netsFavorites);
  broadcast({ type: 'nets_refresh', data: {
    nets: netsCombined,
    favorites: netsFavorites,
    sourceHealth: {
      netlogger: { ...netSourceHealth.netlogger },
      netfinder: { ...netSourceHealth.netfinder },
    },
  }});
}

async function pollNetLogger() {
  if (!netsConfig.netloggerEnabled) return;
  const urls = ['https://www.netlogger.org/', 'https://netlogger.org/'];
  let html = null;
  let lastErr = null;
  for (const url of urls) {
    try {
      html = await httpGet(url);
      break;
    } catch (e) {
      lastErr = e;
      console.warn(`[nets] NetLogger fetch failed for ${url}: ${e.message}`);
    }
  }
  if (!html) {
    netSourceHealth.netlogger.status = 'FAILED';
    netSourceHealth.netlogger.error  = lastErr ? lastErr.message : 'All URLs failed';
    console.error('[nets] NetLogger: all URLs failed');
    if (netloggerCache.length) {
      netloggerCache = netloggerCache.map(n => ({ ...n, status: 'STALE', confidence: 0.60 }));
    }
    broadcastNets();
    return;
  }
  const nets = parseNetLoggerHtml(html);
  netSourceHealth.netlogger.parsed   = nets.length;
  netSourceHealth.netlogger.accepted = nets.length;
  netSourceHealth.netlogger.rejected = 0;
  netSourceHealth.netlogger.error    = null;
  netSourceHealth.netlogger.status   = 'OK';
  netSourceHealth.netlogger.lastRefresh = Date.now();
  if (nets.length > 0) {
    netloggerCache = nets;
  } else {
    console.log('[nets] NetLogger: 0 nets parsed (possibly no active nets)');
  }
  broadcastNets();
}

async function pollNetFinder() {
  if (!netsConfig.netfinderEnabled) return;
  const url = 'https://netfinder.radio/';
  try {
    const html = await httpGet(url);
    const upcomingWindow = (netsConfig.upcomingWindowMinutes || 120) * 60 * 1000;
    const nets = parseNetFinderHtml(html, upcomingWindow);
    netSourceHealth.netfinder.parsed   = nets.length;
    netSourceHealth.netfinder.accepted = nets.length;
    netSourceHealth.netfinder.rejected = 0;
    netSourceHealth.netfinder.error    = null;
    netSourceHealth.netfinder.status   = 'OK';
    netSourceHealth.netfinder.lastRefresh = Date.now();
    netfinderCache = nets;
  } catch (e) {
    netSourceHealth.netfinder.status = 'FAILED';
    netSourceHealth.netfinder.error  = e.message;
    console.error('[nets] NetFinder fetch error:', e.message);
    if (netfinderCache.length) {
      netfinderCache = netfinderCache.map(n => ({ ...n, status: 'STALE', confidence: Math.max(0.50, n.confidence - 0.10) }));
    }
  }
  broadcastNets();
}

function scheduleNetLoggerPoll() {
  clearTimeout(netloggerPollTimer);
  netloggerPollTimer = setTimeout(async () => {
    await pollNetLogger();
    scheduleNetLoggerPoll();
  }, (netsConfig.refreshNetloggerMinutes || 2) * 60 * 1000);
}

function scheduleNetFinderPoll() {
  clearTimeout(netfinderPollTimer);
  netfinderPollTimer = setTimeout(async () => {
    await pollNetFinder();
    scheduleNetFinderPoll();
  }, (netsConfig.refreshNetfinderMinutes || 30) * 60 * 1000);
}

function startNetsPolling() {
  if (!netsConfig.enabled) return;
  netSourceHealth.netlogger.status = netsConfig.netloggerEnabled ? 'OK' : 'DISABLED';
  netSourceHealth.netfinder.status = netsConfig.netfinderEnabled ? 'OK' : 'DISABLED';
  if (netsConfig.netloggerEnabled) {
    pollNetLogger().then(() => scheduleNetLoggerPoll());
  }
  if (netsConfig.netfinderEnabled) {
    // Delay NetFinder slightly to not hammer at startup
    setTimeout(() => pollNetFinder().then(() => scheduleNetFinderPoll()), 5000);
  }
}

// REST endpoints for Active Nets
app.get('/api/nets', (_req, res) => {
  res.json({
    nets: netsCombined,
    favorites: netsFavorites,
    sourceHealth: {
      netlogger: { ...netSourceHealth.netlogger },
      netfinder: { ...netSourceHealth.netfinder },
    },
  });
});

app.post('/api/nets/favorites', (req, res) => {
  try {
    const { favorites } = req.body || {};
    if (!Array.isArray(favorites)) return res.status(400).json({ error: 'favorites must be an array' });
    netsFavorites = favorites;
    saveNetsConfig();
    broadcastNets();
    res.json({ status: 'ok', count: netsFavorites.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/nets/refresh', (_req, res) => {
  if (!netsConfig.enabled) return res.status(400).json({ error: 'Active Nets disabled' });
  Promise.all([
    netsConfig.netloggerEnabled ? pollNetLogger() : Promise.resolve(),
    netsConfig.netfinderEnabled ? pollNetFinder() : Promise.resolve(),
  ]).catch(() => {});
  res.json({ status: 'refreshing' });
});

// --- Auto-shutdown when all browser tabs close ---

const SHUTDOWN_DELAY = 15000;
let shutdownTimer = null;
let everHadClient = false;

function cancelShutdown() {
  if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
}

function scheduleShutdown() {
  cancelShutdown();
  shutdownTimer = setTimeout(() => { stopAllSources(); process.exit(0); }, SHUTDOWN_DELAY);
}

// --- Start server ---

const server = http.createServer(app);
wss = new WebSocketServer({ server });

const PING_INTERVAL = 30000;
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) { client.terminate(); continue; }
    client.isAlive = false;
    client.ping();
  }
}, PING_INTERVAL);

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  everHadClient = true;
  cancelShutdown();

  ws.send(JSON.stringify({ type: 'status', data: getCompositeStatus() }));

  // Send cached special events immediately so the tab is populated before a full poll completes
  if (specialEvents.length || seSourceHealth.size) {
    ws.send(JSON.stringify({ type: 'special_events_refresh', data: seStatePayload() }));
  }

  // Send the cached RBN skimmer directory so distance/region filters work immediately
  if (rbnSkimmers.length) {
    ws.send(JSON.stringify({ type: 'skimmer_list', data: rbnSkimmers }));
  }

  // Send cached propagation data if available
  if (propData) {
    ws.send(JSON.stringify({ type: 'propagation', data: propData }));
  }

  // Send cached nets data if available
  if (netsCombined.length || netsFavorites.length) {
    ws.send(JSON.stringify({ type: 'nets_refresh', data: {
      nets: netsCombined,
      favorites: netsFavorites,
      sourceHealth: {
        netlogger: { ...netSourceHealth.netlogger },
        netfinder: { ...netSourceHealth.netfinder },
      },
    }}));
  }

  ws.on('close', () => {
    if (everHadClient && wss.clients.size === 0) scheduleShutdown();
  });
});

loadEnvFile();
loadDupeConfig();
loadNetsConfig();
startNetsPolling();

server.listen(PORT, () => {
  console.log(`DX Spots server running at http://localhost:${PORT}`);
});
