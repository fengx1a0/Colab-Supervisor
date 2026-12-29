import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { colabFetch } from './proxy-transport.mjs';
import { registerSecret, scrubObject } from './redact.mjs';
import { calibratePrice } from './ledger.mjs';

const COLAB = 'https://colab.research.google.com';
const PUBLIC_API = 'https://colaboratory.googleapis.com';
const TUNNEL = '/tun/m/';
const GPU = new Set(['T4', 'L4', 'G4', 'A100', 'H100']);
const TPU = new Set(['V5E1', 'V6E1']);
const HIGH_MEM_ONLY = new Set(['L4', 'G4', 'H100', 'V5E1', 'V6E1']);
const CPU_ALIASES = new Set(['NONE', 'DEFAULT', 'CPU', 'ACCELERATOR_TYPE_UNSPECIFIED']);
const TOS_HINT = 'If first-time Colab account, open https://colab.research.google.com/ once to accept Colab ToS';

function cleanAcceleratorToken(value) {
  const raw = String(value ?? '').trim().toUpperCase();
  if (!raw) return '';
  const compact = raw.replace(/-/g, '');
  if (CPU_ALIASES.has(raw) || CPU_ALIASES.has(compact)) return 'CPU';
  if (compact === 'A100_80G' || compact === 'A10080G' || compact === 'A100_80' ||
      compact === 'A100_40G' || compact === 'A10040G' || compact === 'A100_40') {
    return 'A100';
  }
  if (compact === 'V6E1' || compact === 'V5E1') return compact;
  return raw;
}

export function normalizeAccelerator(raw, fallback = 'CPU') {
  const primary = cleanAcceleratorToken(raw);
  if (primary) return primary;
  return cleanAcceleratorToken(fallback) || 'CPU';
}

export function runtimeHighMem(accelerator, shape, requested = false) {
  const norm = normalizeAccelerator(accelerator);
  if (HIGH_MEM_ONLY.has(norm)) return true;
  if (shape === undefined || shape === null || shape === '') return Boolean(requested);
  if (typeof shape === 'number') return shape > 0;
  if (typeof shape === 'boolean') return shape;
  return /^(1|hm|high[_ -]?(mem(ory)?|ram))$/i.test(String(shape).trim());
}

export function generateNotebookHash(uuid = randomUUID()) {
  return uuid.replaceAll('-', '_').padEnd(44, '.');
}

export function stripXssi(text) {
  return text.replace(/^\)\]\}'\r?\n/, '');
}

export function parseColabJson(text) {
  const content = stripXssi(text).trim();
  try { return content ? JSON.parse(content) : {}; }
  catch { throw new Error('Invalid Colab JSON response'); }
}

function endpointPath(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint || endpoint === '.' || endpoint === '..') {
    throw new Error('Invalid runtime endpoint');
  }
  return encodeURIComponent(endpoint);
}

export function buildColabWebUrl(endpoint) {
  return COLAB + '/notebooks/empty.ipynb?dbu=' + encodeURIComponent(TUNNEL + endpoint) +
    '#datalabBackendUrl=' + COLAB + TUNNEL + endpointPath(endpoint);
}

export function classifyColabError(status, firstTime = false, retryAfterMs = null, route = 'assign') {
  const isProp = typeof route === 'string' && route.startsWith('credentials-propagation/');
  const errors = {
    400: isProp
      ? ['DRIVE_CONSENT_PENDING', 'Google Drive browser consent has not been completed for this VM yet']
      : ['QUOTA_OR_ENTITLEMENT_DENIED', 'Check compute units and accelerator eligibility'],
    412: ['TOO_MANY_ASSIGNMENTS', 'Stop an active session or select another account'],
    429: ['RATE_LIMITED', 'Wait before retrying this request'],
  };
  const [code, remedy] = [401, 403].includes(status)
    ? ['AUTH_SCOPE_ERROR', 'Sign in again with the Colaboratory and cloud-platform scopes']
    : [502, 503, 504].includes(status)
      ? ['CAPACITY_UNAVAILABLE', 'Retry later or choose another accelerator']
      : errors[status] ?? ['COLAB_ERROR', 'Colab request failed'];
  const error = Object.assign(new Error(code + ' (' + status + '): ' + remedy), { status, code });
  if (firstTime && code === 'CAPACITY_UNAVAILABLE') error.tosHint = TOS_HINT;
  if (retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    error.retryAfterMs = retryAfterMs;
  }
  return error;
}

function parseRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

function rememberAssignment(assignment) {
  registerSecret(assignment.runtimeProxyInfo?.token);
  return assignment;
}

function xsrfHeaders(response) {
  if (!response.token) throw new Error('No XSRF token in Colab response');
  registerSecret(response.token);
  return { 'X-Goog-Colab-Token': response.token };
}

export class ColabClient {
  constructor(auth, accountId, options = {}) {
    this.auth = auth;
    // Bind to the same account through both steps, even during a concurrent switch.
    this.accountId = accountId || auth.get().id;
    this.fetch = options.fetch ?? colabFetch;
    this.proxyConfig = options.proxyConfig ?? auth.proxyConfig;
    this.baseUrl = options.baseUrl ?? COLAB;
    this.publicApiUrl = options.publicApiUrl ?? PUBLIC_API;
    this.verifyDelayMs = options.verifyDelayMs ?? 3000;
    this.reconcileDelayMs = options.reconcileDelayMs ?? 1500;
  }

  async #request(route, params = {}, { method = 'GET', headers = {}, body, publicApi = false } = {}) {
    const url = publicApi ? new URL(route, this.publicApiUrl) : new URL(TUNNEL + route, this.baseUrl);
    url.search = new URLSearchParams(params);
    if (!publicApi) url.searchParams.set('authuser', '0');
    if (method === 'POST') {
      body ??= '{}';
      headers['Content-Type'] ??= 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    const timeoutMs = route === 'assign' && method === 'POST' ? 95_000 : 25_000;
    let access = await this.auth.accessToken(this.accountId);
    for (let attempt = 0; ; ++attempt) {
      const response = await this.fetch(url.href, {
        method, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: 'Bearer ' + access, Accept: 'application/json',
          'X-Colab-Client-Agent': 'colab-cli', ...headers,
        },
      }, this.proxyConfig);
      const text = await response.text();
      if (response.ok) return parseColabJson(text);
      if (attempt === 0 && [401, 403].includes(response.status)) {
        access = await this.auth.accessToken(this.accountId, access);
        continue;
      }
      const account = this.auth.get(this.accountId);
      const firstTime = route === 'assign' && !account.hasAssigned && !account.lastCcu?.assignmentsCount;
      const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers) : null;
      throw classifyColabError(response.status, firstTime, retryAfterMs, route);
    }
  }

  async ccuInfo() {
    const data = await this.#request('ccu-info');
    const info = { ...scrubObject(data), updatedAt: new Date().toISOString() };
    this.auth.recordCcu(this.accountId, info);
    if (this.singleSpec) calibratePrice(this.singleSpec.accelerator, this.singleSpec.highMem, info);
    return info;
  }

  async listAssignments() {
    let assignments;
    try {
      assignments = (await this.#request('assignments')).assignments;
    } catch (error) {
      if (error.status !== 403) throw error;
      const data = await this.#request('/v1beta/runtimes', {}, { publicApi: true });
      assignments = data.runtimes?.map(runtime => ({
        ...runtime, endpoint: runtime.endpoint ?? runtime.name?.split('/').at(-1),
      })) ?? data.assignments;
    }
    // Never turn an unexpected response into a false "verified clean".
    if (!Array.isArray(assignments) || assignments.some(item => !item?.endpoint)) {
      throw new Error('Invalid assignment list from Colab');
    }
    assignments = assignments.map(item => ({
      ...item,
      accelerator: normalizeAccelerator(item.accelerator, 'CPU'),
    }));
    if (assignments.length && !this.auth.get(this.accountId).hasAssigned) {
      this.auth.recordAssignment(this.accountId);
    }
    this.singleSpec = undefined;
    if (assignments.length === 1) {
      const { accelerator, machineShape, shape } = assignments[0];
      this.singleSpec = { accelerator, highMem: runtimeHighMem(accelerator, machineShape ?? shape) };
    }
    return assignments.map(rememberAssignment);
  }

  async assign({ accelerator = 'CPU', highMem = false, notebookHash = generateNotebookHash() } = {}) {
    if (this.auth.get(this.accountId).frozen) throw new Error('Account is frozen');
    accelerator = normalizeAccelerator(accelerator, 'CPU');
    const params = { nbh: notebookHash };
    if (GPU.has(accelerator) || TPU.has(accelerator)) {
      params.variant = GPU.has(accelerator) ? 'GPU' : 'TPU';
      params.accelerator = accelerator;
    } else if (accelerator !== 'CPU') throw new Error('Unsupported accelerator');
    if (highMem === true && !HIGH_MEM_ONLY.has(accelerator)) params.shape = 'hm';
    let assignment = await this.#request('assign', params);
    if (!assignment.endpoint || !assignment.runtimeProxyInfo) {
      const headers = xsrfHeaders(assignment);
      try {
        assignment = await this.#request('assign', params, { method: 'POST', headers });
      } catch (error) {
        if (error.status != null && ![502, 503, 504].includes(error.status)) throw error;
        // A lost POST response (e.g. proxy ECONNRESET after 34s) can still leave a billable VM attached.
        await sleep(this.reconcileDelayMs);
        const reconciled = await this.#request('assign', params).catch(async firstErr => {
          if (firstErr?.status != null) return null;
          await sleep(this.reconcileDelayMs);
          return this.#request('assign', params).catch(() => null);
        });
        if (!reconciled?.endpoint || !reconciled.runtimeProxyInfo) {
          if (error.status == null && reconciled != null) {
            // GET /tun/m/assign succeeded before and after POST: Colab is online, only the 34s held POST reset over proxy.
            error.transientHoldReset = true;
          }
          throw error;
        }
        assignment = reconciled;
      }
    }
    if (!assignment.endpoint) throw new Error('Missing runtime endpoint in Colab assignment');
    assignment.accelerator = normalizeAccelerator(assignment.accelerator, accelerator);
    this.singleSpec = {
      accelerator: assignment.accelerator,
      highMem: runtimeHighMem(assignment.accelerator, assignment.machineShape ?? assignment.shape, highMem),
    };
    this.auth.recordAssignment(this.accountId);
    return rememberAssignment(assignment);
  }

  async refreshRuntimeProxy(endpoint) {
    const assignment = (await this.listAssignments()).find(a => a.endpoint === endpoint);
    if (!assignment) throw new Error('Runtime is no longer assigned');
    if (assignment.runtimeProxyInfo?.token) return assignment.runtimeProxyInfo;
    const data = await this.#request('runtime-proxy-token', { endpoint, port: 8080 });
    const proxy = data.runtimeProxyInfo ?? data;
    if (!proxy.token) throw new Error('Missing runtime proxy token');
    registerSecret(proxy.token);
    return { ...assignment.runtimeProxyInfo, ...proxy };
  }

  async unassign(endpoint) {
    const route = 'unassign/' + endpointPath(endpoint);
    const headers = xsrfHeaders(await this.#request(route));
    return this.#request(route, {}, { method: 'POST', headers });
  }

  async stopAndVerify(endpoint) {
    try { await this.unassign(endpoint); }
    catch (error) { if (error.status !== 404) throw error; }
    let assignments;
    let verifiedClean = false;
    for (let i = 0; i < 3; ++i) {
      if (i) await sleep(this.verifyDelayMs);
      assignments = await this.listAssignments();
      verifiedClean = !assignments.some(item => item.endpoint === endpoint);
      if (verifiedClean) break;
    }
    // Preserve the verified stop result even if the independent billing service is down.
    const ccu = await this.ccuInfo().catch(() => null);
    return {
      stopped: true, verifiedClean, remainingAssignments: assignments.length,
      currentBurnRate: ccu?.consumptionRateHourly ?? null,
    };
  }

  async propagate(endpoint, dryrun) {
    const route = 'credentials-propagation/' + endpointPath(endpoint);
    const params = { authtype: 'dfs_ephemeral', version: 2, dryrun, propagate: true, record: false };
    const headers = xsrfHeaders(await this.#request(route, params));
    const boundary = '----Colab' + randomUUID();
    headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary;
    const body = '--' + boundary + '\r\nContent-Disposition: form-data; name="file_id"\r\n\r\n' +
      'empty.ipynb\r\n--' + boundary + '--\r\n';
    return this.#request(route, params, { method: 'POST', headers, body });
  }
}
