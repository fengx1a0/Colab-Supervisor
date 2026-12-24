import { randomUUID } from 'node:crypto';
import { readJson, updateJson } from './storage.mjs';
import { scrubObject, registerSecret } from './redact.mjs';
import { colabFetch } from './proxy-transport.mjs';

const file = 'vault-secrets.json';
const masked = ({value, ...info}) => {
  registerSecret(value);
  return scrubObject({ ...info, maskedValue: '***' });
};
export const listMasked = () => readJson(file, []).map(masked);

export function upsertSecret(input) {
  const id = input.id ?? randomUUID();
  const entries = updateJson(file, [], rows => {
    const prev = rows.find(e => e.id === id);
    const category = input.category ?? prev?.category ?? 'env';
    const key = category === 'huggingface' ? 'HF_TOKEN' :
      input.key ?? prev?.key ?? (category === 'wandb' ? 'WANDB_API_KEY' : '');
    const value = input.value ?? prev?.value;
    if (!['huggingface', 'wandb', 'env'].includes(category) ||
        typeof key !== 'string' || !/^[A-Za-z_]\w*$/.test(key) ||
        typeof value !== 'string' || !value || value.includes('\0')) throw new Error('Invalid vault entry');
    registerSecret(prev?.value);
    registerSecret(value);
    const entry = { id, category, key, name: String(input.name ?? prev?.name ?? key),
      value, autoInject: Boolean(input.autoInject ?? prev?.autoInject),
      updatedAt: new Date().toISOString() };
    if (category === 'huggingface') {
      entry.hfTransfer = Boolean(input.hfTransfer ?? prev?.hfTransfer);
      if (value === prev?.value) entry.verifiedIdentity = prev.verifiedIdentity;
    }
    const others = rows.filter(e => e.id !== id);
    if (entry.autoInject) for (const e of others) {
      if (e.key === key) e.autoInject = false;
    }
    return [...others, entry];
  });
  return masked(entries.find(e => e.id === id));
}

export function deleteSecret(id) {
  updateJson(file, [], rows => {
    registerSecret(rows.find(e => e.id === id)?.value);
    return rows.filter(e => e.id !== id);
  });
  return { deleted: true };
}

export function injectedEnv(keys) {
  const entries = readJson(file, []);
  if (keys != null && !Array.isArray(keys)) throw new Error('Expected secret key names');
  const selected = keys == null ? entries.filter(e => e.autoInject) : keys.map(key => {
    const entry = entries.find(e => e.id === key) ?? entries.find(e => e.key === key && e.autoInject)
      ?? entries.find(e => e.name === key || e.key === key);
    if (!entry) throw new Error('Unknown vault key');
    return entry;
  });
  const env = Object.create(null);
  for (const e of selected) {
    registerSecret(e.value);
    env[e.key] = e.value;
    if (e.category === 'huggingface') {
      env.HUGGING_FACE_HUB_TOKEN = e.value;
      if (e.hfTransfer) env.HF_HUB_ENABLE_HF_TRANSFER = '1';
      else delete env.HF_HUB_ENABLE_HF_TRANSFER;
    }
  }
  return env;
}

export async function verifyHf(id, proxyConfig, fetcher = colabFetch) {
  const entry = readJson(file, []).find(e => e.id === id && e.category === 'huggingface');
  if (!entry) throw new Error('Hugging Face token not found');
  const response = await fetcher('https://huggingface.co/api/whoami-v2', {
    headers: { Authorization: 'Bearer ' + entry.value }, redirect: 'error', signal: AbortSignal.timeout(15000)
  }, proxyConfig);
  if (!response.ok) throw new Error('Hugging Face verification failed: ' + response.status);
  const { name, orgs = [], type } = await response.json();
  const identity = scrubObject({username: name, orgs: orgs.map(o => o.name), type}, [entry.value]);
  updateJson(file, [], rows => rows.map(e => e.id === id && e.value === entry.value ?
    { ...e, verifiedIdentity: identity.username, updatedAt: new Date().toISOString() } : e));
  return identity;
}
