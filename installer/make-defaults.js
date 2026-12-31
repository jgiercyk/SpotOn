'use strict';
// Builds the defaults a new install starts with, from the settings in this folder's own copy of
// Spot On. Personal things are left out on purpose: callsign, grid square, favorites, worked
// lights, the QRZ login and the HRD logbook location are asked for by the installer's wizard or
// start empty.
//   node make-defaults.js <spot-on folder> <stage folder>
const fs = require('fs');
const path = require('path');

const [appDir, stageDir] = process.argv.slice(2);
if (!appDir || !stageDir) { console.error('usage: node make-defaults.js <spot-on folder> <stage folder>'); process.exit(2); }

// Settings that carry over to a new install. Everything not listed here is personal.
const SHARED_SETTINGS = ['dxspots_sources', 'dxspots_sources_ver', 'dxspots_taborder', 'dxspots_clockformat', 'dxspots_dupe_filters', 'dxspots_swl_lang', 'dxspots_swl_filters'];
const SHARED_DUPE_FIELDS = ['windowType', 'customValue', 'customUnit'];

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`${file} could not be read: ${e.message}`);
  }
}

function pick(from, names) {
  const out = {};
  for (const name of names) if (from[name] !== undefined) out[name] = from[name];
  return out;
}

const settings = readJson(path.join(appDir, 'settings.json'));
if (settings) {
  const shared = pick(settings, SHARED_SETTINGS);
  fs.writeFileSync(path.join(stageDir, 'default-settings.json'), JSON.stringify(shared, null, 1));
  console.log(`default-settings.json: ${Object.keys(shared).join(', ') || '(nothing)'}`);
} else {
  console.log('WARNING: no settings.json here yet, so the installer will ship the built-in defaults.');
  console.log('         Start Spot On once in this folder (it then saves your settings), and build again.');
}

const dupe = readJson(path.join(appDir, 'dupe-config.json'));
if (dupe) {
  const shared = pick(dupe, SHARED_DUPE_FIELDS);
  fs.writeFileSync(path.join(stageDir, 'default-dupe-config.json'), JSON.stringify(shared, null, 1));
  console.log(`default-dupe-config.json: ${Object.keys(shared).join(', ') || '(nothing)'}`);
}
