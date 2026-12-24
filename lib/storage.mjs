import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Resolve before any client can launch the detached daemon. Child processes
// inherit the absolute path even if the caller changes working directory.
export const commandArgs = process.argv.slice(2);
for (let i = 0; i < commandArgs.length && commandArgs[i] !== '--'; i++) {
  const arg = commandArgs[i];
  if (arg !== '--data-dir' && !arg.startsWith('--data-dir=')) continue;
  const value = arg === '--data-dir' ? commandArgs[i + 1] : arg.slice('--data-dir='.length);
  if (!value || value.startsWith('--')) throw new Error('Missing --data-dir path');
  process.env.COLAB_SUPERVISOR_DATA_DIR = path.resolve(value);
  commandArgs.splice(i--, arg === '--data-dir' ? 2 : 1);
}

let cachedVerifiedDir = '';
let cachedVerifiedAt = 0;

export function dataDir() {
  const dir = path.resolve(process.env.COLAB_SUPERVISOR_DATA_DIR || process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'colab-supervisor'));
  const now = Date.now();
  if (dir === cachedVerifiedDir && now - cachedVerifiedAt < 1000 && fs.existsSync(dir)) {
    return dir;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('Unsafe plugin data directory');
  }
  if (info.mode & 0o077) fs.chmodSync(dir, 0o700);
  cachedVerifiedDir = dir;
  cachedVerifiedAt = now;
  return dir;
}

function file(name) {
  if (!name || name !== path.basename(name) || name === '..') throw new Error('Invalid data file');
  return path.join(dataDir(), name);
}

export function hasFile(name) {
  return fs.existsSync(file(name));
}

export function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file(name), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    if (err instanceof SyntaxError) throw new Error('Invalid JSON in ' + name);
    throw err;
  }
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code !== 'ESRCH'; }
}

function reap(lock) {
  try {
    const raw = fs.readFileSync(lock, 'utf8');
    let owner;
    try { owner = JSON.parse(raw); } catch { return; }
    if (pidAlive(owner?.pid ?? owner)) return;
    // Only one waiter may remove this generation of the lock.
    const guard = lock + '.' + (owner?.nonce || Number(owner)) + '.reaping';
    fs.linkSync(lock, guard);
    try {
      if (fs.readFileSync(lock, 'utf8') === raw) fs.unlinkSync(lock);
    } finally { fs.unlinkSync(guard); }
  } catch (e) {
    if (!['ENOENT', 'EEXIST'].includes(e.code)) throw e;
  }
}

export function acquireLock(name, timeoutMs = 5000) {
  const lock = file(name) + '.lock';
  const nonce = randomUUID();
  const tmp = lock + '.' + nonce;
  const owner = JSON.stringify({ pid: process.pid, nonce });
  const deadline = Date.now() + timeoutMs;
  fs.writeFileSync(tmp, owner, { flag: 'wx', mode: 0o600 });
  try {
    for (;;) {
      try {
        // link publishes the PID and takes the lock in one atomic operation.
        fs.linkSync(tmp, lock);
        return () => {
          if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === owner) fs.unlinkSync(lock);
        };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        reap(lock);
        if (!fs.existsSync(lock)) continue;
        if (Date.now() >= deadline) throw Object.assign(new Error('Locked: ' + name), { code: 'ELOCKED' });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } finally { fs.unlinkSync(tmp); }
}

export function withFileLock(name, fn, timeoutMs) {
  const release = acquireLock(name, timeoutMs);
  try { return fn(); } finally { release(); }
}

export let storageWriteRevision = 0;

function replace(name, data) {
  const target = file(name);
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(tmp, target);
    storageWriteRevision++;
  } finally { fs.rmSync(tmp, { force: true }); }
  return data;
}

export function writeJson(name, data) {
  return withFileLock(name, () => replace(name, data));
}

export function updateJson(name, fallback, change) {
  return withFileLock(name, () => replace(name, change(readJson(name, fallback))));
}
