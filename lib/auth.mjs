import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { colabFetch } from './proxy-transport.mjs';
import { registerSecret, scrubObject } from './redact.mjs';
import { readJson, updateJson, writeJson } from './storage.mjs';

const ACCOUNTS = 'accounts.json';
const exec = promisify(execFile);
const TEN_MIN = 600_000;
export const OAUTH_CLIENT = Object.freeze({
  client_id: '764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com',
  client_secret: 'd-FL95Q19q7MQmFpd7hHD0Ty',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token',
});
export const REMOTE_REDIRECT_URI = 'https://sdk.cloud.google.com/applicationdefaultauthcode.html';
export const SCOPES = Object.freeze([
  'openid',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/colaboratory',
  'https://www.googleapis.com/auth/drive.file',
]);

function clientCredentials(input) {
  let config = input;
  if (typeof input === 'string') {
    try {
      config = JSON.parse(input.trimStart().startsWith('{') ? input : fs.readFileSync(input, 'utf8'));
    } catch { throw new Error('Cannot read OAuth client JSON'); }
  }
  config = config?.installed ?? config ?? {};
  const client_id = config.client_id || process.env.COLAB_SUPERVISOR_OAUTH_CLIENT_ID || OAUTH_CLIENT.client_id;
  const client_secret = config.client_secret || process.env.COLAB_SUPERVISOR_OAUTH_CLIENT_SECRET ||
    (client_id === OAUTH_CLIENT.client_id ? OAUTH_CLIENT.client_secret : '');
  if (!client_secret) throw new Error('Missing OAuth client secret');
  registerSecret(client_secret);
  const redirect_uri = config.redirect_uris?.find(uri => {
    if (!URL.canParse(uri)) return false;
    const url = new URL(uri);
    return url.protocol === 'http:' && !url.username && !url.password &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  }) ?? REMOTE_REDIRECT_URI;
  // A user-selected client file may supply credentials, never a token exchange host.
  return { client_id, client_secret, redirect_uri };
}

function cliPython(home) {
  const python = new Set([path.join(home, '.local/share/uv/tools/google-colab-cli/bin/python')]);
  for (const dir of [path.join(home, '.local/bin'), ...(process.env.PATH || '').split(path.delimiter)]) {
    if (!path.isAbsolute(dir)) continue;
    let fd;
    try {
      const file = path.join(dir, 'colab');
      if (!fs.statSync(file).isFile()) continue;
      fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(1024);
      const firstLine = head.toString('utf8', 0, fs.readSync(fd, head)).split('\n')[0];
      const interpreter = firstLine.match(/^#!\s*(\/.*\/python[\d.]*)\s*$/)?.[1];
      if (interpreter) python.add(interpreter);
      break;
    } catch { /* No launcher in this PATH element. */ }
    finally { if (fd != null) fs.closeSync(fd); }
  }
  return python;
}

// Keep stdout and stderr out of exception messages, including malformed JSON.
export async function readCliCredentials({ home = os.homedir(), platform = process.platform, run = exec } = {}) {
  const parse = raw => {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.refresh_token) return parsed;
    } catch { /* Try the next credential store. */ }
  };
  const query = async (file, args) => {
    try {
      const result = await run(file, args, { timeout: 5000, maxBuffer: 64 * 1024, encoding: 'utf8' });
      return parse(result.stdout);
    } catch { return undefined; }
  };
  const script = "import keyring, sys; v = keyring.get_password('google-colab-cli', 'oauth_token'); sys.stdout.write(v or '')";
  for (const python of cliPython(home)) {
    const creds = await query(python, ['-I', '-c', script]);
    if (creds) return creds;
  }
  try {
    const creds = parse(fs.readFileSync(path.join(home, '.config/colab-cli/token.json'), 'utf8'));
    if (creds) return creds;
  } catch { /* Fall through to the OS credential store. */ }
  const creds = platform === 'darwin'
    ? await query('/usr/bin/security', ['find-generic-password', '-s', 'google-colab-cli', '-a', 'oauth_token', '-w'])
    : await query('secret-tool', ['lookup', 'service', 'google-colab-cli', 'username', 'oauth_token']);
  if (!creds) throw new Error('No google-colab-cli credentials found; sign in with Colab or start OAuth');
  return creds;
}

function publicAccount({ tokenData, ...account }) {
  return scrubObject(account);
}

function find(accounts, id) {
  const account = accounts.find(a => id ? a.id === id : a.isActive);
  if (!account) throw new Error(id ? 'Account not found' : 'No active Colab account');
  return account;
}

function modify(id, change) {
  return updateJson(ACCOUNTS, [], accounts => {
    const account = find(accounts, id);
    change(account, accounts);
    const active = accounts.find(a => !a.frozen && a.isActive) || accounts.find(a => !a.frozen);
    for (const item of accounts) item.isActive = item === active;
    return accounts;
  });
}

function validateBatch(batch) {
  const start = new Date(batch.grantedAt).getTime();
  const end = batch.expiresAt ? new Date(batch.expiresAt).getTime() : start + 90 * 86_400_000;
  if (!Number.isFinite(batch.amountCu) || batch.amountCu <= 0 || !(end > start)) {
    throw new Error('Each CU batch requires a positive amount and a valid grant/expiry range');
  }
  return {
    id: batch.id || randomUUID(), amountCu: batch.amountCu, note: String(batch.note ?? ''),
    grantedAt: new Date(start).toISOString(), expiresAt: new Date(end).toISOString(),
  };
}

function expiresAt(token) {
  const expiry = token.expiry ?? token.expiresAt;
  if (typeof expiry === 'number') return expiry < 1e12 ? expiry * 1000 : expiry;
  // Python's google-auth also serializes naive datetimes in UTC.
  return Date.parse(/T[\d:.]+$/.test(expiry) ? expiry + 'Z' : expiry);
}

function needsRefresh(token) {
  const expiry = expiresAt(token);
  return !(token.access_token || token.token) || !Number.isFinite(expiry) || expiry <= Date.now() + TEN_MIN;
}

function remember(token) {
  for (const value of [token.token, token.access_token, token.refresh_token, token.client_secret]) {
    if (value) registerSecret(value);
  }
}

export class Auth {
  #flows = new Map();
  #refreshes = new Map();

  constructor(options = {}) {
    this.proxyConfig = options.proxyConfig;
    this.fetch = options.fetch ?? colabFetch;
    this.readCliCredentials = options.readCliCredentials ?? readCliCredentials;
    this.tokenUri = options.tokenUri ?? OAUTH_CLIENT.token_uri;
    this.tokenInfoUri = options.tokenInfoUri ?? 'https://oauth2.googleapis.com/tokeninfo';
    this.userInfoUri = options.userInfoUri ?? 'https://www.googleapis.com/oauth2/v2/userinfo';
  }

  list() { return readJson(ACCOUNTS, []).map(publicAccount); }

  // Internal only; never return this record to IPC callers.
  get(id) {
    const account = find(readJson(ACCOUNTS, []), id);
    remember(account.tokenData);
    return account;
  }

  switch(id) {
    const accounts = modify(id, (target, all) => {
      if (target.frozen) throw new Error('Unfreeze this account before switching');
      for (const item of all) item.isActive = item === target;
    });
    return publicAccount(find(accounts, id));
  }

  update(id, patch) {
    id ??= this.get().id;
    const accounts = modify(id, account => {
      if (patch.alias !== undefined) account.alias = String(patch.alias).trim();
      for (const key of ['frozen', 'autoMountDrive']) {
        if (patch[key] === undefined) continue;
        if (typeof patch[key] !== 'boolean') throw new Error(key + ' must be boolean');
        account[key] = patch[key];
      }
      const { billingDay, monthlyGrantCu, customBatches } = patch;
      if (billingDay !== undefined) {
        if (!Number.isInteger(billingDay) || billingDay < 1 || billingDay > 31) throw new Error('Invalid billingDay');
        account.billingDay = billingDay;
      }
      if (monthlyGrantCu !== undefined) {
        if (!Number.isFinite(monthlyGrantCu) || monthlyGrantCu < 0) throw new Error('Invalid monthlyGrantCu');
        account.monthlyGrantCu = monthlyGrantCu;
      }
      if (customBatches !== undefined) {
        if (!Array.isArray(customBatches)) throw new Error('Expected a list of CU batches');
        account.customBatches = customBatches.map(validateBatch);
      }
    });
    return publicAccount(find(accounts, id));
  }

  delete(id) {
    if (!id) throw new Error('Account ID required');
    modify(id, (account, all) => {
      if (all.length === 1) writeJson('cli-import-skipped.json', {reason:'account_removed', at:Date.now()});
      all.splice(all.indexOf(account), 1);
    });
    return { deleted: true, id };
  }

  recordCcu(id, lastCcu) {
    modify(id, account => {
      account.lastCcu = lastCcu;
      if (lastCcu.assignmentsCount > 0) account.hasAssigned = true;
    });
  }

  recordAssignment(id) { modify(id, account => { account.hasAssigned = true; }); }

  startAuthFlow({ alias, customClientConfig } = {}) {
    const client = clientCredentials(customClientConfig);
    const flowId = randomUUID();
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(64).toString('base64url');
    const url = new URL(OAUTH_CLIENT.auth_uri);
    url.search = new URLSearchParams({
      client_id: client.client_id, redirect_uri: client.redirect_uri,
      response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline',
      prompt: 'consent', state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    if (client.redirect_uri === REMOTE_REDIRECT_URI) url.searchParams.set('token_usage', 'remote');
    const expires = Date.now() + TEN_MIN;
    for (const [id, flow] of this.#flows) if (flow.expires < Date.now()) this.#flows.delete(id);
    if (this.#flows.size >= 32) throw new Error('Too many pending OAuth flows');
    this.#flows.set(flowId, { alias, client, state, verifier, expires });
    return { flowId, authUrl: url.href, state, expiresAt: new Date(expires).toISOString() };
  }

  async completeAuthFlow({ flowId, code, state }) {
    const flow = this.#flows.get(flowId);
    if (!flow || flow.expires <= Date.now()) throw new Error('Unknown or expired OAuth flow');
    const { alias, client, verifier } = flow;
    code = String(code ?? '').trim();
    if (/^https?:\/\//i.test(code)) {
      const callback = new URL(code);
      const expected = new URL(client.redirect_uri);
      if (callback.origin !== expected.origin || callback.pathname !== expected.pathname) {
        throw new Error('Unexpected OAuth redirect URI');
      }
      state = callback.searchParams.get('state');
      code = callback.searchParams.get('code');
    }
    if (!code || (state !== undefined && state !== flow.state)) throw new Error('Invalid OAuth code or state');
    this.#flows.delete(flowId);
    registerSecret(code);
    const token = await this.#exchange({ ...client, code, code_verifier: verifier, grant_type: 'authorization_code' });
    return this.#saveIdentity(token, alias);
  }

  async importColabCli({ alias } = {}) {
    const credentials = await this.readCliCredentials();
    if (!credentials?.refresh_token) throw new Error('Missing Colab CLI refresh token');
    return this.#saveIdentity(await this.#refresh(credentials), alias);
  }

  async #request(url, options = {}) {
    const response = await this.fetch(String(url), {
      signal: AbortSignal.timeout(20_000), redirect: 'error', ...options,
    }, this.proxyConfig);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const detail = ['invalid_grant', 'invalid_client', 'invalid_scope'].includes(data?.error)
        ? ': ' + data.error : '';
      throw Object.assign(new Error('Google OAuth request failed (' + response.status + ')' + detail +
        '; sign in again and grant all requested scopes'), { status: response.status, code: 'AUTH_SCOPE_ERROR' });
    }
    return data;
  }

  async #exchange(fields, previous = {}) {
    const data = await this.#request(this.tokenUri, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
    if (!data.access_token) throw new Error('No OAuth access token returned');
    const token = {
      client_id: fields.client_id, client_secret: fields.client_secret, access_token: data.access_token,
      refresh_token: data.refresh_token || previous.refresh_token,
      expiry: new Date(Date.now() + Number(data.expires_in ?? 3600) * 1000).toISOString(),
      scopes: data.scope?.split(/\s+/) ?? previous.scopes ?? SCOPES,
    };
    remember(token);
    return token;
  }

  async #refresh(previous) {
    if (!previous.refresh_token) throw new Error('No refresh token; sign in again');
    remember(previous);
    const { client_id, client_secret } = clientCredentials(previous);
    return this.#exchange({
      client_id, client_secret, refresh_token: previous.refresh_token, grant_type: 'refresh_token',
    }, previous);
  }

  async #saveIdentity(tokenData, alias) {
    const url = new URL(this.tokenInfoUri);
    url.searchParams.set('access_token', tokenData.access_token);
    const info = await this.#request(url);
    const profile = await this.#request(this.userInfoUri, {
      headers: { Authorization: 'Bearer ' + tokenData.access_token },
    });
    const email = (profile.email || info.email)?.trim().toLowerCase();
    if (!email || (info.email && info.email.toLowerCase() !== email)) throw new Error('OAuth identity mismatch');
    if (info.scope) tokenData.scopes = info.scope.split(/\s+/);
    const accounts = updateJson(ACCOUNTS, [], all => {
      let account = all.find(item => item.email.toLowerCase() === email);
      if (!account) {
        account = {
          id: randomUUID(), email, alias: '', frozen: false, isActive: !all.some(item => item.isActive),
          autoMountDrive: true, billingDay: 1, monthlyGrantCu: 0, customBatches: [],
          lastCcu: null, createdAt: new Date().toISOString(),
        };
        all.push(account);
      }
      if (!tokenData.refresh_token && tokenData.client_id === account.tokenData?.client_id) {
        tokenData.refresh_token = account.tokenData.refresh_token;
      }
      if (!tokenData.refresh_token) throw new Error('No refresh token; repeat OAuth with offline consent');
      account.tokenData = tokenData;
      account.displayName = profile.name || info.name || email;
      if (alias !== undefined) account.alias = String(alias).trim();
      return all;
    });
    return publicAccount(accounts.find(account => account.email === email));
  }

  async accessToken(id, rejectedToken) {
    const account = this.get(id);
    const old = account.tokenData;
    const access = old.access_token || old.token;
    if (!needsRefresh(old) && rejectedToken !== access) return access;
    if (this.#refreshes.has(account.id)) return this.#refreshes.get(account.id);
    const operation = this.#refresh(old).then(token => {
      const accounts = modify(account.id, target => {
        // Never overwrite an intervening re-login or another process's newer token.
        const current = target.tokenData;
        if (old.refresh_token === current.refresh_token && (current.access_token || current.token) === access) {
          target.tokenData = token;
        }
      });
      const saved = find(accounts, account.id).tokenData;
      return saved.access_token || saved.token;
    }).finally(() => this.#refreshes.delete(account.id));
    this.#refreshes.set(account.id, operation);
    return operation;
  }

  async refreshDue() {
    const due = readJson(ACCOUNTS, []).filter(a => needsRefresh(a.tokenData));
    return Promise.all(due.map(async account => {
      try {
        await this.accessToken(account.id);
        return { id: account.id, refreshed: true };
      } catch {
        return { id: account.id, refreshed: false };
      }
    }));
  }
}
