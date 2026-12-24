import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, readJson, storageWriteRevision } from './storage.mjs';

const MAX_REGISTERED_SECRETS = 96;
const STAT_TTL_MS = 50;
const DISK_FILES = ['vault-secrets.json', 'accounts.json', 'daemon-endpoint.json'];

const PROXY_AUTH_RE = /\b(https?|socks5):\/\/[^\s/@]+@/gi;
const BEARER_RE = /\b(Bearer\s+)[^\s"',;]+/gi;
const KEY_VALUE_SECRET_RE = /((?:access_token|refresh_token|client_secret|id_token|(?:x-)?colab-runtime-proxy-token|x-colab-bridge-token|x-goog-colab-token|runtimeProxyInfo\.token|["']token["'])["']?\s*[:=]\s*["']?)[^\s"',}&;]+/gi;
const TOKEN_PATTERN_RE = /hf_[a-zA-Z0-9]{20,}|ya29\.[a-zA-Z0-9_-]+/g;
const SECRET_FIELD_RE = /^(?:access_token|refresh_token|id_token|token|client_secret|authorization|code_verifier)$/i;

const registered = new Set();
let registeredVersion = 0;
let lastStatAt = 0;
let lastEnvKey = '';
let lastCheckedRegVer = -1;
let lastStorageWriteRev = -1;
let diskStamp = '';
let diskVersion = 0;
let diskValues = [];
let diskValueSet = new Set();
let cachedMatcher = null;
const preScrubbed = new WeakMap();

const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function invalidateSecretsCache() {
  lastStatAt = 0;
}

export function registerSecret(value) {
  if (typeof value !== 'string' || !value) return;
  if (storageWriteRevision !== lastStorageWriteRev) refreshDiskSecrets();
  if (diskValueSet.has(value)) return;
  if (registered.has(value)) {
    registered.delete(value);
    registered.add(value);
    return;
  }
  registered.add(value);
  if (registered.size > MAX_REGISTERED_SECRETS) {
    registered.delete(registered.keys().next().value);
  }
  registeredVersion++;
}

export function registeredSecretCount() {
  return registered.size;
}

function currentEnvKey() {
  return (process.env.COLAB_SUPERVISOR_DATA_DIR || '') + '\0' +
    (process.env.PLUGIN_DATA || '') + '\0' + os.homedir();
}

function refreshDiskSecrets(now = Date.now()) {
  const envKey = currentEnvKey();
  if (lastStatAt > 0 &&
      now - lastStatAt < STAT_TTL_MS &&
      envKey === lastEnvKey &&
      registeredVersion === lastCheckedRegVer &&
      storageWriteRevision === lastStorageWriteRev) {
    return;
  }
  const dir = dataDir();
  const stamp = dir + '|' + DISK_FILES.map(name => {
    const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}` : '';
  }).join(',');
  lastStatAt = now;
  lastEnvKey = envKey;
  lastCheckedRegVer = registeredVersion;
  lastStorageWriteRev = storageWriteRevision;
  if (stamp !== diskStamp) {
    const vault = readJson(DISK_FILES[0], []);
    const accounts = readJson(DISK_FILES[1], []);
    diskValues = [
      ...(Array.isArray(vault) ? vault : vault.entries ?? []).map(e => e?.value),
      ...(Array.isArray(accounts) ? accounts : accounts.accounts ?? []).flatMap(({ tokenData: t } = {}) =>
        [t?.token, t?.access_token, t?.refresh_token, t?.client_secret, t?.id_token]),
      readJson(DISK_FILES[2], {})?.token,
    ].filter(v => typeof v === 'string' && v);
    diskValueSet = new Set(diskValues);
    for (const v of diskValues) registered.delete(v);
    diskStamp = stamp;
    diskVersion++;
  }
}

export function secretRevision() {
  refreshDiskSecrets();
  return `${diskVersion}:${registeredVersion}`;
}

export function markPreScrubbed(obj, rev = secretRevision()) {
  if (obj && typeof obj === 'object') preScrubbed.set(obj, rev);
  return obj;
}

function normalizeExtra(extra) {
  if (!extra) return [];
  if (typeof extra === 'string') return [extra];
  if (!Array.isArray(extra)) return [];
  const out = [];
  for (const item of extra) {
    if (typeof item === 'string' && item) out.push(item);
  }
  return out;
}

function buildMatcher(values, key, cacheable) {
  const unique = new Set();
  for (const v of values) {
    if (typeof v !== 'string' || !v) continue;
    unique.add(v);
    unique.add(encodeURIComponent(v.toWellFormed()));
    unique.add(JSON.stringify(v).slice(1, -1));
  }
  unique.delete('');
  const variants = [...unique].sort((a, b) => b.length - a.length);
  const minSecretLen = variants.length ? variants[variants.length - 1].length : Infinity;
  const regex = variants.length
    ? new RegExp('(?:' + variants.map(escapeRegExp).join('|') + ')', 'g')
    : null;
  return {
    key,
    cacheable,
    regex,
    minLen: Math.min(6, minSecretLen),
  };
}

function getMatcher(extra) {
  refreshDiskSecrets();
  const rev = `${diskVersion}:${registeredVersion}`;
  const extraList = normalizeExtra(extra);
  if (extraList.length === 0) {
    if (cachedMatcher && cachedMatcher.key === rev) return cachedMatcher;
    cachedMatcher = buildMatcher([...registered, ...diskValues], rev, true);
    return cachedMatcher;
  }
  return buildMatcher([...registered, ...diskValues, ...extraList], rev, false);
}

function redactWith(text, matcher) {
  const str = String(text);
  if (str.length < matcher.minLen) return str;
  let result = str
    .replace(PROXY_AUTH_RE, '$1://***:***@')
    .replace(BEARER_RE, '$1***')
    .replace(KEY_VALUE_SECRET_RE, '$1***');
  if (matcher.regex) {
    matcher.regex.lastIndex = 0;
    result = result.replace(matcher.regex, '***');
  }
  return result.replace(TOKEN_PATTERN_RE, '***');
}

export function scrubSecrets(text, extraSecrets = []) {
  return redactWith(text, getMatcher(extraSecrets));
}

export function scrubObject(obj, extraSecrets = []) {
  const matcher = getMatcher(extraSecrets);
  function visit(v) {
    if (typeof v === 'string') return redactWith(v, matcher);
    if (!v || typeof v !== 'object') return v;
    if (matcher.cacheable && preScrubbed.get(v) === matcher.key) return v;
    if (Array.isArray(v)) return v.map(visit);
    if (v instanceof Date) return v.toISOString();
    const out = {};
    for (const [k, value] of Object.entries(v)) {
      const safeKey = redactWith(k, matcher);
      const safeVal = SECRET_FIELD_RE.test(k) ? '***' : visit(value);
      if (safeKey === '__proto__') {
        Object.defineProperty(out, safeKey, {
          value: safeVal, enumerable: true, configurable: true, writable: true,
        });
      } else {
        out[safeKey] = safeVal;
      }
    }
    return out;
  }
  return visit(obj);
}
