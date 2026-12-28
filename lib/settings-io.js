'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function readJsonFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    }
  } catch {}
  return null;
}

function loadSettings(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
  let data;
  try { data = JSON.parse(raw.replace(/^﻿/, '')); } catch {}
  if (!isObject(data) || ('env' in data && !isObject(data.env))) {
    throw new Error('Invalid JSON settings or env object in ' + file + '. Fix the file and retry.');
  }
  return data;
}

// Validate all settings and stage all writes before replacing any file.
function saveFiles(entries) {
  const staged = [];
  try {
    for (const [file, data] of entries) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.' + crypto.randomUUID() + '.tmp';
      if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) {
        throw new Error('Expected a regular file at ' + file);
      }
      staged.push([tmp, file]);
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
    }
    for (const [tmp, file] of staged) fs.renameSync(tmp, file);
  } finally {
    for (const [tmp] of staged) fs.rmSync(tmp, { force: true });
  }
}

module.exports = { readJsonFile, loadSettings, saveFiles };
