import { execFileSync } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Auth } from '../../lib/auth.mjs';
import { bridgeCall, request, runningEndpoint } from '../../lib/bridge-client.mjs';
import { computeLedger, priceFor, REFERENCE_PRICES } from '../../lib/ledger.mjs';
import { resolveProxy } from '../../lib/proxy-transport.mjs';
import { scrubObject } from '../../lib/redact.mjs';
import { readJson, updateJson } from '../../lib/storage.mjs';
import { listMasked } from '../../lib/vault.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pages = new Map([
  ['/', 'index.html'], ['/index.html', 'index.html'], ['/logo.svg', '../../assets/logo.svg'],
  ...['app.js', 'bundle.js', 'styles.css', 'ui.js', 'forms.js', 'dashboard.js',
    'workbench.js', 'workbench.css', 'icons.svg', 'hardware.svg']
    .map(file => ['/' + file, file]),
]);
const mime = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8', svg: 'image/svg+xml',
};
const headers = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
};
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token',
};
const jsonType = 'application/json; charset=utf-8';
const actions = new Set([
  'accounts/list', 'accounts/import-colab-cli', 'accounts/oauth-start', 'accounts/oauth-complete',
  'accounts/switch', 'accounts/freeze', 'accounts/unfreeze', 'accounts/rename', 'accounts/update',
  'accounts/update-billing', 'accounts/delete',
  'runtimes/create', 'runtimes/probe', 'runtimes/keepalive-toggle', 'runtimes/stop', 'runtimes/stop-all',
  'runtimes/adopt', 'runtimes/inject-vault', 'runtimes/web-url', 'runtimes/mount-drive', 'runtimes/complete-drive', 'runtimes/cancel-drive',
  'sniper/start', 'sniper/status', 'sniper/stop', 'sniper/dismiss',
  'jobs/submit', 'jobs/list', 'jobs/get', 'jobs/update', 'jobs/logs', 'jobs/ping', 'jobs/cancel', 'jobs/remove',
  'console/exec', 'console/output', 'console/interrupt', 'console/restart-kernel', 'console/shutdown-kernel',
  'console/history', 'console/clear-history', 'console/run-notebook', 'console/install-packages',
  'files/list', 'files/upload', 'files/download', 'files/delete',
  'vault/list-masked', 'vault/upsert', 'vault/verify-hf', 'vault/delete',
  'settings/get', 'settings/update', 'settings/test-proxy', 'inbox', 'wait',
]);
const uploadLimit = 20 * 1024 ** 2;
const downloadDir = join(homedir(), 'Downloads');

function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

async function quickUpload({ sessionId, remotePath, base64 }) {
  if (!sessionId || typeof remotePath !== 'string' || !remotePath || typeof base64 !== 'string') {
    invalid('Expected sessionId, remotePath and base64');
  }
  if (base64.length > Math.ceil(uploadLimit / 3) * 4) invalid('Upload exceeds 20 MiB', 413);
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > uploadLimit) invalid('Upload exceeds 20 MiB', 413);
  if (bytes.toString('base64') !== base64) invalid('Invalid base64 upload');
  const dir = await mkdtemp(join(tmpdir(), 'colab-panel-'));
  const localPath = join(dir, 'upload');
  try {
    await writeFile(localPath, bytes, { flag: 'wx', mode: 0o600 });
    await bridgeCall('files/upload', { sessionId, localPath, remotePath });
    return { remotePath, size: bytes.length, type: 'file' };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function applyDismissedFilter(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const dismissedAt = Number(readJson('ui-dismissed.json', {})?.sniperDismissedAt) || 0;
  const s = payload.sniper;
  if (dismissedAt > 0 && s && s.status && s.status !== 'running' && (Number(s.startedAt) || 0) <= dismissedAt) {
    return {
      ...payload,
      sniper: {
        multiAccountRace: Boolean(s.multiAccountRace),
        status: 'idle',
        accountId: null,
        targetAccountIds: [],
        logs: [],
      },
    };
  }
  return payload;
}

function localSnapshot() {
  try {
    const settings = { sniper: {}, ...readJson('settings.json', {}) };
    const state = readJson('daemon-state.json', {});
    const accounts = new Auth().list().map(a => ({
      ...a, ledger: computeLedger(a),
      lowBalance: a.lastCcu?.currentBalance != null && (settings.lowBalanceCu ?? 10) > 0 &&
        a.lastCcu.currentBalance <= (settings.lowBalanceCu ?? 10),
    }));
    const prices = Object.fromEntries(Object.keys(REFERENCE_PRICES).map(k => [k, [priceFor(k), priceFor(k, true)]]));
    return applyDismissedFilter(scrubObject({
      offline: true, cursor: null, accounts, sessions: state.sessions || [], jobs: state.jobs || [],
      pendingDrive: [], errors: {}, prices, sniper: { status: 'idle' },
      unread: (state.inbox || []).length, settings, vault: listMasked(), downloadDir,
      proxyActive: false, lastSync: accounts[0]?.lastCcu?.updatedAt ? Date.parse(accounts[0].lastCcu.updatedAt) : 0,
      watchdogStatus: { idleWarnings: [], orphans: [], leftRunning: [] },
    }));
  } catch {
    return {
      offline: true, cursor: null, accounts: [], sessions: [], jobs: [], pendingDrive: [], errors: {}, prices: {},
      sniper: { status: 'idle' }, unread: 0, settings: { sniper: {} }, vault: [], downloadDir,
      proxyActive: false, watchdogStatus: { idleWarnings: [], orphans: [], leftRunning: [] },
    };
  }
}

let cached = localSnapshot();
let revision = 0;
let dirtyAfterMutation = false;
const pending = new Map();

function refresh(params) {
  const key = JSON.stringify(params);
  if (pending.has(key)) return pending.get(key);
  const current = ++revision;
  const update = (async () => {
    // Do not auto-spawn the daemon on passive background UI polling when dormant;
    // start it only on explicit force refresh or mutating management actions.
    const ep = params?.force ? null : await runningEndpoint();
    if (!params?.force && !ep) {
      const snap = { ...localSnapshot(), offline: false, dormant: true, warming: false };
      if (current === revision) cached = snap;
      return snap;
    }
    const call = (action, data = {}) => ep
      ? request(ep, action, data, { timeoutMs: 60000 })
      : bridgeCall(action, data, { timeoutMs: 60000 });
    const [overview, settings, vault, jobs] = await Promise.all([
      call('overview', params), call('settings/get'), call('vault/list-masked'), call('jobs/list'),
    ]);
    const proxyActive = Boolean(await resolveProxy(settings).catch(() => null));
    const result = applyDismissedFilter(scrubObject({
      ...overview, settings, vault, jobs, downloadDir, proxyActive, offline: false, dormant: false, warming: false,
    }));
    if (current === revision) {
      cached = result;
      dirtyAfterMutation = false;
    }
    return result;
  })().catch(() => applyDismissedFilter({ ...(cached.accounts?.length || cached.jobs?.length ? cached : localSnapshot()), offline: true, warming: false }))
    .finally(() => { if (pending.get(key) === update) pending.delete(key); });
  pending.set(key, update);
  return update;
}

async function overview({ localOnly, force, accelerator, highMem, panelVisible }) {
  const vis = panelVisible !== undefined ? { panelVisible: Boolean(panelVisible) } : {};
  if (force) return refresh({ force: true, accelerator, highMem, ...vis });
  const update = refresh({ localOnly: Boolean(localOnly), accelerator, highMem, ...vis });
  if (dirtyAfterMutation) return update;
  let timer;
  try {
    const response = await Promise.race([
      update,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(applyDismissedFilter({ ...cached, warming: true })), 180);
      }),
    ]);
    if (localOnly && !response.lastSync && !response.warming && !response.offline && !response.dormant) {
      void refresh({ localOnly: false, ...vis });
    }
    return response;
  } finally { clearTimeout(timer); }
}

async function dispatch(data, signal) {
  if (!data || !Object.hasOwn(data, 'action')) invalid('Expected action');
  const { action, params = {} } = data;
  if (!params || typeof params !== 'object' || Array.isArray(params)) invalid('Expected object params');
  if (action === 'overview') return overview(params);
  if (action === 'files/quick-upload') return quickUpload(params);
  if (!actions.has(action)) invalid('Unknown panel action', 404);
  if (action === 'sniper/dismiss') {
    const prev = Number(readJson('ui-dismissed.json', {})?.sniperDismissedAt) || 0;
    const targetTs = Number(params.startedAt) > 0 ? Number(params.startedAt) : Date.now();
    const sniperDismissedAt = Math.max(prev, targetTs);
    updateJson('ui-dismissed.json', {}, cur => ({
      ...cur,
      sniperDismissedAt: Math.max(Number(cur?.sniperDismissedAt) || 0, sniperDismissedAt),
      updatedAt: Date.now(),
    }));
    const ep = await runningEndpoint();
    if (ep) {
      await request(ep, 'sniper/dismiss', { startedAt: sniperDismissedAt }, { timeoutMs: 3000 }).catch(() => null);
    }
    cached = applyDismissedFilter(cached);
    revision++;
    dirtyAfterMutation = true;
    pending.clear();
    return { dismissed: true, sniperDismissedAt };
  }
  if (action === 'wait' || action === 'inbox') {
    const ep = await runningEndpoint();
    if (!ep) {
      if (action === 'wait') {
        await new Promise(resolve => {
          const t = setTimeout(resolve, 1500);
          signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
        });
      }
      return action === 'wait' ? { status: 'dormant', cursor: null, events: [] } : { events: [], cursor: null };
    }
    return request(ep, action, params, {
      timeoutMs: Math.max(60000, (params.timeoutSec || 0) * 1000 + 10000),
      signal,
    });
  }
  const result = await bridgeCall(action, params, signal ? { signal } : {});
  revision++;
  dirtyAfterMutation = true;
  pending.clear();
  return result;
}

async function panel(data, signal) {
  const extra = [
    data?.action === 'vault/upsert' ? data.params?.value : undefined,
    data?.action === 'accounts/oauth-complete' ? data.params?.code : undefined,
    data?.params?.customClientConfig?.client_secret,
  ];
  try {
    const body = await dispatch(data, signal);
    return { status: 200, body: JSON.stringify(scrubObject(body, extra)) };
  } catch (error) {
    const status = error.status >= 400 && error.status < 600 ? error.status : 502;
    const detail = { error: error.message, code: error.code, tosHint: error.tosHint };
    return { status, body: JSON.stringify(scrubObject(detail, extra)) };
  }
}

function transformModule(moduleId, source) {
  const exported = [];
  let code = source.replace(/^\s*import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?\s*$/gm, (_, names, target) => {
    const list = names.split(',').map(s => s.trim()).filter(Boolean)
      .map(s => s.replace(/\s+as\s+/, ': ')).join(', ');
    return `const { ${list} } = __cb[${JSON.stringify(target)}];`;
  });
  code = code.replace(/^\s*export\s+(async\s+function|function)\s+([A-Za-z_$][\w$]*)/gm, (_, kw, name) => {
    exported.push(name);
    return `${kw} ${name}`;
  });
  code = code.replace(/^\s*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm, (_, kw, name) => {
    exported.push(name);
    return `${kw} ${name}`;
  });
  const tail = exported.length ? `\nObject.assign(__cb[${JSON.stringify(moduleId)}], { ${exported.join(', ')} });` : '';
  return `__cb[${JSON.stringify(moduleId)}] = {};\n(function() {\n${code}${tail}\n})();`;
}

async function bundleClassicApp() {
  const [logo, hardware, ...modules] = await Promise.all([
    readFile(join(here, '../../assets/logo.svg')),
    readFile(join(here, 'hardware.svg')),
    ...['ui.js', 'forms.js', 'dashboard.js', 'workbench.js', 'app.js'].map(f => readFile(join(here, f), 'utf8')),
  ]);
  const assets = {
    logo: 'data:image/svg+xml;base64,' + logo.toString('base64'),
    hardware: 'data:image/svg+xml;base64,' + hardware.toString('base64'),
  };
  const order = ['./ui.js', './forms.js', './dashboard.js', './workbench.js', './app.js'];
  const parts = order.map((id, i) => transformModule(id, modules[i]));
  return `(function() {
  if (globalThis.__CB_BOOTED__) return;
  globalThis.__CB_BOOTED__ = true;
  globalThis.__CB_ASSETS__ = ${JSON.stringify(assets)};
  const __cb = Object.create(null);
  try {
${parts.join('\n')}
  } catch (err) {
    const view = document.getElementById('view');
    if (view) view.textContent = 'Colab Supervisor UI load error: ' + (err && err.message ? err.message : String(err));
    console.error('[Colab Supervisor]', err);
  }
})();\n`;
}

function rewriteHtmlTokens(html, token, conversationId = '') {
  if (!token) return html;
  const query = 'token=' + encodeURIComponent(token) +
    (conversationId ? '&conversationId=' + encodeURIComponent(conversationId) : '');
  return html.replace(/\b(href|src)=(["'])(\/[^"'\s>]*)\2/g, (full, attr, quote, urlPath) => {
    if (urlPath.startsWith('//')) return full;
    const [base, ...hash] = urlPath.split('#');
    const sep = base.includes('?') ? '&' : '?';
    const frag = hash.length ? '#' + hash.join('#') : '';
    return `${attr}=${quote}${base}${sep}${query}${frag}${quote}`;
  });
}

async function asset(file, { token = '', conversationId = '' } = {}) {
  try {
    if (file === 'app.js' || file === 'bundle.js') {
      return { status: 200, contentType: mime.js, body: Buffer.from(await bundleClassicApp(), 'utf8') };
    }
    let body = await readFile(join(here, file));
    if (file === 'index.html') {
      const [icons, css1, css2] = await Promise.all([
        readFile(join(here, 'icons.svg'), 'utf8'),
        readFile(join(here, 'styles.css'), 'utf8'),
        readFile(join(here, 'workbench.css'), 'utf8'),
      ]);
      const sprite = icons.replace('<svg xmlns="http://www.w3.org/2000/svg">',
        '<svg id="cb-sprite" xmlns="http://www.w3.org/2000/svg" hidden aria-hidden="true" style="display:none">');
      let html = body.toString('utf8')
        .replace('<!-- INLINE_STYLES -->', () => `<style>${css1}\n${css2}</style>`)
        .replace('<!-- ICONS_SPRITE -->', () => sprite);
      html = rewriteHtmlTokens(html, token, conversationId);
      body = Buffer.from(html, 'utf8');
    }
    return { status: 200, contentType: mime[file.split('.').pop()], body };
  } catch {
    return { status: 404, contentType: 'text/plain', body: 'Not found' };
  }
}

function loadPreloadJs() {
  const candidates = [
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return readFileSync(candidate, 'utf8');
    } catch {}
  }
  return 'window.sidecar = window.sidecar || { fetch: window.fetch.bind(window) };';
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function runAgentApi(args, projectId) {
  const env = { ...process.env };
  if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const execArgs = exe ? ['agentapi', ...args] : args;
  const out = execFileSync(file, execArgs, { encoding: 'utf8', env, timeout: 15000 });
  return out.trim() ? JSON.parse(out) : {};
}

async function hosted() {
  const port = Number.parseInt(String(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || ''), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Missing or invalid ANTIGRAVITY_SIDECAR_WEB_PORT');
  }
  const uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  const defaultConvId = (process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const preloadJs = loadPreloadJs();
  const limit = Math.ceil(uploadLimit / 3) * 4 + 65536;

  const validateToken = (req, url) => {
    if (url.pathname === '/preload.js' || !uiToken) return true;
    const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token') || '';
    return safeEqual(String(provided), uiToken);
  };

  const server = createServer(async (req, res) => {
    const send = (status, body, type = jsonType, extra = {}) => {
      res.writeHead(status, { ...headers, ...corsHeaders, 'Content-Type': type, ...extra });
      res.end(body);
    };
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'OPTIONS') {
        res.writeHead(204, { ...headers, ...corsHeaders });
        res.end();
        return;
      }
      if (method === 'GET' && url.pathname === '/preload.js') {
        send(200, preloadJs, mime.js);
        return;
      }
      if (method === 'GET' && pages.has(url.pathname)) {
        const reqToken = (typeof req.headers['x-sidecar-token'] === 'string' && req.headers['x-sidecar-token'].trim()) ||
          (url.searchParams.get('token') || '').trim();
        const convId = (url.searchParams.get('conversationId') || defaultConvId).trim();
        const { body, status, contentType } = await asset(pages.get(url.pathname), {
          token: reqToken && (!uiToken || safeEqual(reqToken, uiToken)) ? reqToken : '',
          conversationId: convId,
        });
        send(status, body, contentType);
        return;
      }
      if (!validateToken(req, url)) {
        send(401, JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (method !== 'POST') invalid('Method Not Allowed', 405);
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) invalid('Request too large', 413);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const data = raw ? JSON.parse(raw) : {};

      if (url.pathname === '/_sidecar/get-conversation-metadata') {
        const result = data.conversationId ? runAgentApi(['get-conversation-metadata', String(data.conversationId)]) : {};
        send(200, JSON.stringify(result));
        return;
      }
      if (url.pathname === '/_sidecar/send-message') {
        const args = ['send-message'];
        if (data.title) args.push('--title', String(data.title));
        args.push(String(data.conversationId || defaultConvId), String(data.message || ''));
        send(200, JSON.stringify(runAgentApi(args, data.projectId)));
        return;
      }
      if (url.pathname === '/_sidecar/new-conversation') {
        const args = ['new-conversation', '--model', String(data.model || 'inherit'), String(data.message || '')];
        send(200, JSON.stringify(runAgentApi(args, data.projectId)));
        return;
      }
      if (url.pathname !== '/api/panel') invalid('Not found', 404);
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const { body, status } = await panel(data, ac.signal);
      send(status, body);
    } catch (error) {
      send(error.status || 500, JSON.stringify({ error: error.status ? error.message : 'Invalid request' }));
    }
  });

  await new Promise(resolve => {
    server.listen(port, '127.0.0.1', () => {
      console.log(`[sidecar] listening on 127.0.0.1:${server.address().port}`);
      resolve(server);
    });
  });
}

async function standalone(port) {
  const limit = Math.ceil(uploadLimit / 3) * 4 + 65536;
  const server = createServer(async (req, res) => {
    const answer = (status, body, type = jsonType) => {
      res.writeHead(status, { ...headers, 'Content-Type': type, 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
      res.end(body);
    };
    try {
      const host = req.headers.host;
      if (!['127.0.0.1:', 'localhost:'].some(prefix => host === prefix + server.address().port)) {
        invalid('Invalid host', 403);
      }
      const path = new URL(req.url, 'http://' + host).pathname;
      if (req.method === 'GET' && path === '/preload.js') {
        return answer(200, 'window.sidecar = { fetch: window.fetch.bind(window) };', mime.js);
      }
      if (req.method === 'GET' && pages.has(path)) {
        const { body, status, contentType } = await asset(pages.get(path));
        return answer(status, body, contentType);
      }
      if (path !== '/api/panel') invalid('Not found', 404);
      if (req.method !== 'POST') invalid('Expected POST', 405);
      const { origin, 'sec-fetch-site': site } = req.headers;
      if ((origin && origin !== 'http://' + host) || (site && site !== 'same-origin')) {
        invalid('Cross-origin access denied', 403);
      }
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) invalid('Expected JSON', 415);
      if (Number(req.headers['content-length']) > limit) invalid('Request too large', 413);
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) invalid('Request too large', 413);
        chunks.push(chunk);
      }
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const { body, status } = await panel(JSON.parse(Buffer.concat(chunks).toString('utf8')), ac.signal);
      answer(status, body);
    } catch (error) {
      answer(error.status || 400, JSON.stringify({ error: error.status ? error.message : 'Invalid request' }));
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const { port } = server.address();
    console.log(JSON.stringify({ ready: true, port, url: 'http://127.0.0.1:' + port }));
  });
}

if (process.env.COLAB_PANEL_STANDALONE_PORT !== undefined) {
  await standalone(Number(process.env.COLAB_PANEL_STANDALONE_PORT));
} else if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
  await hosted();
} else {
  throw Error('Run with Antigravity or set COLAB_PANEL_STANDALONE_PORT=0');
}
