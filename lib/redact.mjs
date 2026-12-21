import fs from 'node:fs';
import path from 'node:path';
import { dataDir, readJson } from './storage.mjs';

const registered = new Set();
let revision;
let diskValues = [];
export function registerSecret(value) {
  if (typeof value === 'string' && value) registered.add(value);
}

function secrets(extra) {
  const dir = dataDir();
  const files = ['vault-secrets.json', 'accounts.json', 'daemon-endpoint.json'];
  const stamp = dir + files.map(name => {
    const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
    return st && [st.ino, st.mtimeMs, st.size].join(':');
  }).join(',');
  if (stamp !== revision) {
    const vault = readJson(files[0], []);
    const accounts = readJson(files[1], []);
    diskValues = [
      ...(Array.isArray(vault) ? vault : vault.entries ?? []).map(e => e.value),
      ...(Array.isArray(accounts) ? accounts : accounts.accounts ?? []).flatMap(({tokenData: t}) =>
        [t?.token, t?.access_token, t?.refresh_token, t?.client_secret, t?.id_token]),
      readJson(files[2], {})?.token
    ];
    revision = stamp;
  }
  const values = [...registered, ...diskValues, ...(typeof extra === 'string' ? [extra] : extra)];
  return [...new Set(values.filter(v => typeof v === 'string' && v)
    .flatMap(v => [v, encodeURIComponent(v.toWellFormed()), JSON.stringify(v).slice(1,-1)]))]
    .sort((a,b) => b.length - a.length);
}

function redact(text, values) {
  let result = String(text)
    .replace(/\b(https?|socks5):\/\/[^\s/@]+@/gi, '$1://***:***@')
    .replace(/\b(Bearer\s+)[^\s"',;]+/gi, '$1***')
    .replace(/((?:access_token|refresh_token|client_secret|id_token|(?:x-)?colab-runtime-proxy-token|x-colab-bridge-token|x-goog-colab-token|runtimeProxyInfo\.token|["']token["'])["']?\s*[:=]\s*["']?)[^\s"',}&;]+/gi, '$1***');
  for (const secret of values) result = result.replaceAll(secret, '***');
  return result.replace(/hf_[a-zA-Z0-9]{20,}|ya29\.[a-zA-Z0-9_-]+/g, '***');
}

export function scrubSecrets(text, extraSecrets = []) {
  return redact(text, secrets(extraSecrets));
}

export function scrubObject(obj, extraSecrets = []) {
  const all = secrets(extraSecrets);
  function visit(v) {
    if (typeof v === 'string') return redact(v, all);
    if (Array.isArray(v)) return v.map(visit);
    if (!v || typeof v !== 'object') return v;
    if (v instanceof Date) return v.toISOString();
    return Object.fromEntries(Object.entries(v).map(([k, value]) => [
      redact(k, all), /^(?:access_token|refresh_token|id_token|token|client_secret|authorization|code_verifier)$/i.test(k)
        ? '***' : visit(value)
    ]));
  }
  return visit(obj);
}
