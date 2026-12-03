'use strict';

// Shared mutation policy. Platform adapters supply the version observed before
// editing; the same precondition is evaluated regardless of the cloud driver.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

function versionFor(etag, modified, size) {
  return etag || 'cw-' + crypto.createHash('sha256').update(JSON.stringify([modified, size])).digest('hex');
}

function checkPrecondition(headers, current) {
  if (headers['if-none-match'] === '*' && current !== null) return 412;
  const base = headers['x-cloudweft-base-version'];
  if (base !== undefined && (!base || current === null || current !== base)) return 412;
  return 0;
}

function atomicJSON(file, value) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

class MutationLocks {
  constructor() { this.pending = new Map(); }
  async acquire(key) {
    const previous = this.pending.get(key) || Promise.resolve();
    let release;
    const next = new Promise(resolve => { release = resolve; });
    this.pending.set(key, next);
    await previous;
    return () => {
      release();
      if (this.pending.get(key) === next) this.pending.delete(key);
    };
  }
}

// Snapshots are immutable local copies. Never publish a partial download.
async function snapshot(root, identity, version, read) {
  const key = crypto.createHash('sha256').update(identity).digest('hex');
  const directory = path.join(root, key);
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const id = Date.now() + '-' + crypto.randomUUID();
  const file = path.join(directory, id + '.data');
  const temporary = file + '.partial';
  try {
    await pipeline(await read(), fs.createWriteStream(temporary, {flags:'wx', mode:0o600}));
    const fd = fs.openSync(temporary, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    atomicJSON(path.join(directory, id + '.json'), {identity, version, createdAt: new Date().toISOString(), file: path.basename(file)});
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
  return file;
}

module.exports = {versionFor, checkPrecondition, atomicJSON, MutationLocks, snapshot};
