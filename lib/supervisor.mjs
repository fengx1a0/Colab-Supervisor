import { randomUUID } from 'node:crypto';
import { Auth } from './auth.mjs';
import { ColabClient, normalizeAccelerator, runtimeHighMem } from './colab-client.mjs';
import { calibratePrice, computeLedger, priceFor, REFERENCE_PRICES } from './ledger.mjs';
import { hasFile, readJson, updateJson, writeJson } from './storage.mjs';
import { registerSecret, scrubObject, scrubSecrets } from './redact.mjs';
import { EventQueue } from './events.mjs';
import { JupyterClient } from './jupyter-client.mjs';
import { ContentsClient } from './contents-client.mjs';
import { JobRunner, installPackages } from './job-runner.mjs';
import { Sniper, TPU_SPECS, VALID_SPECS, defaults, effectiveMinVramGb, parseSpecToken, sniperOptions, specMatchesSession } from './sniper.mjs';
import { applySessionPin, isSessionPinned, keepAlive, touch, watchdogStatus } from './keepalive.mjs';
import { resolveProxy } from './proxy-transport.mjs';
import { injectedEnv } from './vault.mjs';

export { normalizeAccelerator };

const {maxWaitSec: _defaultMaxWaitSec, ...defaultSniperSettings} = defaults;

export function inferGpuFromHardwareName(gpuName) {
  if (typeof gpuName !== 'string' || !gpuName.trim()) return null;
  const upper = gpuName.toUpperCase();
  if (/\bH100\b/.test(upper)) return 'H100';
  if (/\bA100\b/.test(upper)) return 'A100';
  if (/\bRTX\s*PRO\s*6000\b/.test(upper) || /\bBLACKWELL\b/.test(upper) || /\bG4\b/.test(upper)) return 'G4';
  if (/\bL4\b/.test(upper)) return 'L4';
  if (/\bT4\b/.test(upper)) return 'T4';
  return null;
}

export function reconcileSessionHardware(session, { adopted = false } = {}) {
  const curAcc = normalizeAccelerator(session.accelerator);
  session.accelerator = curAcc;
  if (adopted || curAcc === 'CPU') {
    const detected = inferGpuFromHardwareName(session.hardware?.gpuName);
    if (detected) session.accelerator = detected;
  }
  session.highMem = Boolean(
    runtimeHighMem(session.accelerator, session.machineShape, session.highMem) ||
    (session.hardware?.vramTotalMb ?? 0) >= 70000,
  );
  return session;
}
const defaultSettings = {
  proxyMode:'auto', customProxyUrl:'', keepAlive:true, keepAliveSec:240, keepAliveHours:1,
  idleWarnMinutes:45, idleAutoStopMinutes:60, sniper:defaultSniperSettings,
  maxJobMinutes:0, historyLimit:50, lowBalanceCu:10, defaultAccelerator:'H100',
  notifyDesktop:true, notifySound:false
};

export function validateSettings(base, patch) {
  const settings = {...base};
  for (const key of Object.keys(defaultSettings)) {
    if (Object.hasOwn(patch, key) && key !== 'sniper') settings[key] = patch[key];
  }
  if (!['auto','direct','custom'].includes(settings.proxyMode)) throw new Error('Invalid proxy mode');
  if (settings.customProxyUrl?.includes('***:***@')) settings.customProxyUrl = base.customProxyUrl;
  if (settings.customProxyUrl || settings.proxyMode === 'custom') {
    const url = new URL(settings.customProxyUrl);
    if (!['http:', 'https:', 'socks5:'].includes(url.protocol)) throw new Error('Unsupported proxy');
  }
  for (const key of ['keepAliveSec','idleWarnMinutes','idleAutoStopMinutes','keepAliveHours','maxJobMinutes','lowBalanceCu']) {
    if (!Number.isFinite(settings[key]) || settings[key] < 0) throw new Error('Invalid ' + key);
  }
  if (!Number.isInteger(settings.historyLimit) || settings.historyLimit < 1 || settings.historyLimit > 50) {
    throw new Error('historyLimit must be an integer from 1 to 50');
  }
  if (!VALID_SPECS.includes(settings.defaultAccelerator)) throw new Error('Invalid defaultAccelerator');
  for (const key of ['notifyDesktop','notifySound']) {
    if (typeof settings[key] !== 'boolean') throw new Error('Invalid ' + key);
  }
  if (settings.keepAliveSec < 60 || settings.keepAliveSec > 300 ||
      typeof settings.keepAlive !== 'boolean') throw new Error('Invalid keepalive configuration');
  const sniperPatch = patch.sniper ?? patch;
  const sniper = {...base.sniper};
  for (const key of Object.keys(defaults)) {
    if (Object.hasOwn(sniperPatch, key)) sniper[key] = sniperPatch[key];
  }
  if (Object.hasOwn(sniperPatch, 'specs') && !Object.hasOwn(sniperPatch, 'exactSpecs')) {
    sniper.exactSpecs = false;
  }
  if (Object.hasOwn(sniperPatch, 'includeTpu') && typeof sniperPatch.includeTpu === 'boolean' &&
      !Object.hasOwn(sniperPatch, 'tpuPolicy')) {
    sniper.tpuPolicy = sniperPatch.includeTpu ? 'include' : 'exclude';
  }
  delete sniper.includeTpu;
  if (Object.hasOwn(sniperPatch, 'maxWaitMinutes')) {
    sniper.maxWaitSec = Number(sniperPatch.maxWaitMinutes) * 60;
  } else if (!Object.hasOwn(sniperPatch, 'maxWaitSec')) {
    delete sniper.maxWaitSec;
  }
  if (Object.hasOwn(sniperPatch, 'perSpecWaitSec') && !Object.hasOwn(sniperPatch, 'topTierMinutes')) {
    delete sniper.topTierMinutes;
  }
  if (Object.hasOwn(sniperPatch, 'fallbackStepWaitSec') && !Object.hasOwn(sniperPatch, 'fallbackStepMinutes')) {
    delete sniper.fallbackStepMinutes;
  }
  const normalizedSniper = sniperOptions(sniper);
  if (Array.isArray(sniper.specs) && sniper.specs.length) {
    sniper.specs = sniper.specs.map(s => parseSpecToken(s, sniper.highMem)?.token).filter(Boolean);
  }
  sniper.perSpecWaitSec = normalizedSniper.perSpecWaitSec;
  sniper.fallbackStepWaitSec = normalizedSniper.fallbackStepWaitSec;
  settings.sniper = sniper;
  return settings;
}

export class Supervisor {
  runtimes = new Map();
  assignments = [];
  operations = new Map();
  consoleRuns = new Map();
  mounting = new Map();
  stopping = new Map();
  allocating = new Set();
  directAllocatingByAccount = new Map();
  adopting = new Map();
  errors = {};
  lastSync = 0;
  syncFailures = 0;
  nextSyncAllowedAt = 0;
  lastPanelVisibleAt = 0;
  panelVisibilityGen = 0;
  activePanelWaiters = 0;
  #notifyDedup = new Map();
  #proxyCache = { value: false, expiresAt: 0 };

  constructor(instanceId, options = {}) {
    this.settings = validateSettings(defaultSettings, readJson('settings.json', {}));
    this.options = {...options, proxyConfig:this.settings};
    this.auth = new Auth(this.options);
    this.state = {sessions:[], jobs:[], inbox:[], history:[], ...readJson('daemon-state.json', {})};
    this.state.history = this.state.history.slice(-this.settings.historyLimit);
    for (const session of this.state.sessions) {
      session.name ||= session.endpoint;
      session.cwd ||= '/content';
      session.kernelState ??= 'unknown';
      session.accelerator = normalizeAccelerator(session.accelerator);
      reconcileSessionHardware(session);
    }
    for (const job of this.state.jobs) {
      if (job.accelerator != null) job.accelerator = normalizeAccelerator(job.accelerator);
    }
    this.events = new EventQueue(instanceId, this.state.inbox, this.save);
    if (options.notifier) this.events.subscribers.add(({type, data}) => {
      let body, dedupKey;
      if (type === 'sniper_won') {
        if (data?.forJob) return;
        const accel = data?.wonSession?.accelerator || 'GPU';
        dedupKey = 'sniper_won:' + (data?.wonSession?.id || accel);
        body = accel + ' 实例已就绪';
      } else if (type === 'job_completed') {
        const label = data?.name || data?.jobId || '训练任务';
        const released = Boolean(data?.stopResult?.verifiedClean);
        dedupKey = 'job_completed:' + (data?.jobId || label);
        body = `${label} 执行完成${released ? ' · 实例已释放' : ''}`;
      } else if (type === 'job_failed') {
        const label = data?.name || data?.jobId || '训练任务';
        if (data?.retainedForDebug) {
          dedupKey = 'job_retained:' + (data?.sessionId || data?.jobId || label);
          body = `${label} 进程已退出 · ${data?.accelerator || 'GPU'} 实例仍在线保留`;
        } else {
          dedupKey = 'job_failed:' + (data?.sessionId || data?.jobId || label);
          body = data?.failureKind === 'acquire_failed' ? `${label} 抢卡未命中` : `${label} 进程已退出`;
        }
      } else return;
      if (!this.#shouldNotifyDesktop(dedupKey, 60_000)) return;
      // A failed desktop notification must not interrupt event delivery or cleanup.
      Promise.resolve().then(() => options.notifier('Colab Supervisor', body)).catch(() => {});
    });
    const emit = this.events.emit;
    this.sniper = new Sniper({
      accounts:() => this.auth.list(), assign:this.allocate, release:this.stop, emit,
      snapshotBaseline:this.snapshotBaseline, recoverAssignment:this.recoverBaselineAssignment,
      sweepBaseline:this.sweepBaselineExtras,
      hasActiveWork:(accountId, specToken) => {
        const parsed = specToken ? parseSpecToken(specToken) : null;
        const wantCpu = parsed?.token === 'CPU';
        const wantTpu = Boolean(parsed?.isTpu);
        return this.state.sessions.some(s => {
          if (s.accountId !== accountId) return false;
          if (!(this.isActive(s.id) || s.kernelState === 'busy')) return false;
          const sAcc = normalizeAccelerator(s.accelerator);
          const sIsCpu = sAcc === 'CPU';
          const sIsTpu = TPU_SPECS.has(sAcc);
          if (wantCpu) return sIsCpu;
          if (wantTpu) return sIsTpu;
          return !sIsCpu && !sIsTpu;
        });
      },
      hasStartingSession: accountId => this.state.sessions.some(s => s.accountId === accountId && s.status === 'starting'),
      ...options.sniperClock
    });
    this.runner = new JobRunner({
      jobs:this.state.jobs, acquire:this.acquire, getSession:id => this.find(id),
      stop:this.stop, kernel:this.kernel, files:this.files, refresh:this.refresh,
      onSessionIdle:s => { touch(s); this.save(); }, emit, save:this.save, pollMs:options.pollMs
    });
  }

  save = () => writeJson('daemon-state.json', this.state);
  client = accountId => new ColabClient(this.auth, accountId, this.options);
  kernel = session => new JupyterClient(this.runtime(session), this.settings);
  files = session => new ContentsClient(this.runtime(session), this.settings);
  isActive = id => this.runner.isActive(id) || this.operations.has(id) || this.mounting.has(id);

  invalidateProxyCache() {
    this.#proxyCache.expiresAt = 0;
  }

  async isProxyActive(now = Date.now()) {
    if (this.#proxyCache.expiresAt > now) return this.#proxyCache.value;
    const active = Boolean(await resolveProxy(this.settings).catch(() => null));
    this.#proxyCache = { value: active, expiresAt: Date.now() + 60_000 };
    return active;
  }

  notePanelVisibility(panelVisible) {
    if (panelVisible === true) {
      this.lastPanelVisibleAt = Date.now();
    } else if (panelVisible === false) {
      this.panelVisibilityGen++;
      this.lastPanelVisibleAt = 0;
    }
  }

  isPanelForeground(now = Date.now()) {
    return this.lastPanelVisibleAt > 0 &&
      (now - this.lastPanelVisibleAt <= 35_000) &&
      (this.activePanelWaiters > 0 || (now - this.lastPanelVisibleAt <= 5_000));
  }

  #shouldNotifyDesktop(dedupKey, cooldownMs = 60_000) {
    if (!this.settings.notifyDesktop) return false;
    const now = Date.now();
    if (this.isPanelForeground(now)) return false;
    if (dedupKey) {
      for (const [k, ts] of this.#notifyDedup) {
        if (now - ts >= 300_000) this.#notifyDedup.delete(k);
      }
      const prev = this.#notifyDedup.get(dedupKey);
      if (prev != null && now - prev < cooldownMs) return false;
      this.#notifyDedup.set(dedupKey, now);
    }
    return true;
  }

  ackStaleSessionFailures = sessionId => {
    if (!sessionId) return 0;
    return this.events.ackBy(e => e.type === 'job_failed' && e.data?.sessionId === sessionId);
  };

  async start() {
    if (!this.auth.list().length && !hasFile('cli-import-skipped.json') &&
        !hasFile('cli-import-attempted.json') && this.options.autoImport !== false &&
        process.env.COLAB_SUPERVISOR_DISABLE_AUTO_IMPORT !== '1') {
      writeJson('cli-import-attempted.json', {attemptedAt:Date.now()});
      try { await this.auth.importColabCli(); }
      catch (e) { this.errors.import = scrubSecrets(e.message); }
    }
    if (this.state.sessions.length) await this.sync();
    if (this.closed) return;
    this.runner.resume();
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = this.tick().catch(e => { this.errors.watchdog = scrubSecrets(e.message); })
        .finally(() => { this.ticking = null; });
    }, 10000);
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.sniper.stop();
    for (const task of this.mounting.values()) task.reject?.(new Error('Daemon shutting down'));
    await Promise.allSettled([this.runner.close(), this.ticking, this.sniping, this.syncing, ...this.adopting.values()]);
    this.save();
  }

  async tick() {
    const now = Date.now();
    await this.runner.enforceLimit(this.settings.maxJobMinutes, now);
    if (!this.refreshAt || now >= this.refreshAt) {
      this.refreshAt = now + 60_000;
      try { await this.auth.refreshDue(); }
      finally { this.refreshAt = Date.now() + 60_000; }
    }
    if (this.state.sessions.length && now >= this.nextSyncAllowedAt && now - this.lastSync >= 120_000) {
      await this.sync();
    }
    let dirty = false;
    const snapshot = [...this.state.sessions];
    await Promise.all(snapshot.map(async s => {
      if (this.stopping.has(s.id) || !this.find(s.id)) return;
      const checkNow = Date.now();
      if (s.watchdogError && checkNow - (s.lastWatchdogErrorAt || s.lastCheckAt || 0) < 60_000) return;
      const pinExpired = Boolean(s.pinKeepAlive && Number(s.pinUntil) > 0 && checkNow >= Number(s.pinUntil));
      const pinned = isSessionPinned(s, checkNow);
      const idleDeadlineDue = !pinned && !this.isActive(s.id) &&
        this.settings.idleAutoStopMinutes > 0 &&
        checkNow - (s.lastActivityAt || s.createdAt || checkNow) >= this.settings.idleAutoStopMinutes * 60_000;
      if (!pinExpired && !idleDeadlineDue && checkNow - (s.lastCheckAt || 0) < this.settings.keepAliveSec * 1000) return;
      const before = JSON.stringify([
        s.kernelState, s.lastActivityAt, s.idleWarning, s.watchdogError, s.tokenExpiresAt, s.hardware,
        s.pinKeepAlive, s.pinUntil,
      ]);
      s.lastCheckAt = checkNow;
      try {
        await keepAlive(s, this);
        if (s.watchdogError !== undefined) {
          delete s.watchdogError;
          delete s.lastWatchdogErrorAt;
        }
      } catch (e) {
        s.watchdogError = scrubSecrets(e.message);
        s.lastWatchdogErrorAt = Date.now();
      }
      if (this.find(s.id)) {
        const after = JSON.stringify([
          s.kernelState, s.lastActivityAt, s.idleWarning, s.watchdogError, s.tokenExpiresAt, s.hardware,
          s.pinKeepAlive, s.pinUntil,
        ]);
        if (after !== before) dirty = true;
      }
    }));
    if (dirty) this.save();
  }
  get emit() { return this.events.emit; }

  runtime(session) {
    const runtime = this.runtimes.get(session.id);
    if (!runtime) throw new Error('Runtime disconnected; refresh overview to reconnect');
    return runtime;
  }
  attach(session, proxy) {
    const url = proxy?.url ?? this.runtimes.get(session.id)?.url;
    if (!proxy?.token || !url) return;
    registerSecret(proxy.token);
    this.runtimes.set(session.id, {token:proxy.token, url, endpoint:session.endpoint});
    session.tokenExpiresAt = Date.now() + Number(proxy.tokenExpiresInSeconds ?? 3600) * 1000;
  }
  refresh = async session => {
    const proxy = await this.client(session.accountId).refreshRuntimeProxy(session.endpoint);
    this.attach(session, proxy);
  };

  #syncAccountAssignments(accountId, assignments, { deferSave = false } = {}) {
    let stateChanged = false;
    this.assignments = this.assignments.filter(a => a.accountId !== accountId);
    for (const item of assignments) {
      const { endpoint, runtimeProxyInfo, accelerator, machineShape, shape, variant } = item;
      const resolvedShape = machineShape ?? shape;
      const normAcc = normalizeAccelerator(accelerator);
      this.assignments.push({ accountId, endpoint, accelerator: normAcc, machineShape: resolvedShape, variant });
      const s = this.state.sessions.find(s => s.accountId === accountId && s.endpoint === endpoint);
      if (s) {
        const prevAcc = s.accelerator;
        const prevShape = s.machineShape;
        const prevHm = s.highMem;
        const prevExp = s.tokenExpiresAt || 0;
        if (normAcc !== 'CPU') s.accelerator = normAcc;
        else if (!s.accelerator || normalizeAccelerator(s.accelerator) === 'CPU') {
          s.accelerator = inferGpuFromHardwareName(s.hardware?.gpuName) || 'CPU';
        }
        s.machineShape = resolvedShape ?? s.machineShape;
        reconcileSessionHardware(s);
        this.attach(s, runtimeProxyInfo);
        if (s.accelerator !== prevAcc || s.machineShape !== prevShape || s.highMem !== prevHm ||
            Math.abs((s.tokenExpiresAt || 0) - prevExp) > 1000) {
          stateChanged = true;
        }
      }
    }
    const now = Date.now();
    const assignedEndpoints = new Set(assignments.map(a => a.endpoint));
    const allocationBusy =
      (this.directAllocatingByAccount.get(accountId) || 0) > 0 ||
      this.allocating.size > 0 ||
      this.adopting.size > 0 ||
      Boolean(this.sniping) ||
      this.sniper?.state?.status === 'running';
    const zombies = !allocationBusy
      ? this.state.sessions.filter(s => {
          if (s.accountId !== accountId || assignedEndpoints.has(s.endpoint)) return false;
          if (s.status === 'starting' || this.stopping.has(s.id) || this.operations.has(s.id)) return false;
          const activeJob = this.runner.activeFor(s.id);
          if (activeJob && (activeJob.status !== 'running' || !activeJob.connectionError)) return false;
          return now - (s.createdAt || 0) > 45_000;
        })
      : [];
    if (zombies.length) {
      const zombieIds = new Set(zombies.map(z => z.id));
      this.state.sessions = this.state.sessions.filter(s => !zombieIds.has(s.id));
      stateChanged = true;
      for (const z of zombies) {
        const stopResult = { stopped: true, verifiedClean: true, remoteReclaimed: true };
        for (const job of this.state.jobs) {
          if (job.sessionId === z.id) {
            job.sessionCreatedAt ??= z.createdAt;
            job.endpoint ??= z.endpoint;
            job.sessionStoppedAt ??= now;
            job.stopResult ??= stopResult;
          }
        }
        this.runtimes.delete(z.id);
        this.mounting.get(z.id)?.reject?.(new Error('Runtime unassigned remotely'));
        this.events.ackBy(e => e?.type === 'drive_consent' && e.data?.sessionId === z.id);
        this.ackStaleSessionFailures(z.id);
        this.emit('runtime_stopped', { sessionId: z.id, ...stopResult });
      }
      if (!deferSave) this.save();
    }
    return stateChanged;
  }

  sync({ force = false } = {}) {
    if (force) {
      this.syncFailures = 0;
      this.nextSyncAllowedAt = 0;
    } else if (Date.now() < this.nextSyncAllowedAt) {
      return Promise.resolve({ skipped: true, syncBackoffMs: this.nextSyncAllowedAt - Date.now() });
    }
    this.syncing ??= this.refreshAccounts().finally(() => { this.syncing = null; });
    return this.syncing;
  }
  async refreshAccount(accountId, { persist = true } = {}) {
    const client = this.client(accountId);
    let listOk = false;
    let ccuOk = false;
    let netFailed = false;
    let stateChanged = false;
    try {
      const assignments = await client.listAssignments();
      stateChanged = this.#syncAccountAssignments(accountId, assignments, { deferSave: true }) || stateChanged;
      listOk = true;
      delete this.errors[accountId];
    } catch (e) {
      if (e?.status == null) netFailed = true;
      this.errors[accountId] = scrubSecrets(e.message);
    }
    try {
      const info = await client.ccuInfo();
      ccuOk = true;
      const acctSessions = this.state.sessions.filter(s => s.accountId === accountId);
      if (acctSessions.length === 1 && Number(info?.assignmentsCount) === 1) {
        const only = acctSessions[0];
        calibratePrice(only.accelerator, Boolean(only.highMem || (only.hardware?.vramTotalMb >= 70000)), info);
      }
      if (listOk) delete this.errors[accountId];
    } catch (e) {
      if (e?.status == null) netFailed = true;
      this.errors[accountId] = scrubSecrets(e.message);
    }
    const ok = listOk || ccuOk;
    if (persist) {
      if (ok) {
        this.syncFailures = 0;
        this.nextSyncAllowedAt = 0;
        this.lastSync = Date.now();
      } else if (netFailed) {
        this.syncFailures++;
        this.nextSyncAllowedAt = Date.now() + Math.min(120_000, 15_000 * (2 ** Math.min(this.syncFailures - 1, 3)));
      }
      if (stateChanged) this.save();
    }
    return { accountId, ok, netFailed: !ok && netFailed, stateChanged };
  }
  async refreshAccounts() {
    const accounts = this.auth.list();
    if (!accounts.length) {
      this.syncFailures = 0;
      this.nextSyncAllowedAt = 0;
      this.lastSync = Date.now();
      return;
    }
    const results = await Promise.all(accounts.map(a => this.refreshAccount(a.id, { persist: false })));
    if (results.every(r => r.netFailed)) {
      this.syncFailures++;
      this.nextSyncAllowedAt = Date.now() + Math.min(120_000, 15_000 * (2 ** Math.min(this.syncFailures - 1, 3)));
    } else {
      this.syncFailures = 0;
      this.nextSyncAllowedAt = 0;
      this.lastSync = Date.now();
    }
    if (results.some(r => r.stateChanged)) this.save();
  }

  dismissSniper({ startedAt } = {}) {
    const prev = Number(readJson('ui-dismissed.json', {})?.sniperDismissedAt) || 0;
    const targetTs = Number(startedAt) > 0
      ? Number(startedAt)
      : (Number(this.sniper.state?.startedAt) > 0 ? Number(this.sniper.state.startedAt) : Date.now());
    const sniperDismissedAt = Math.max(prev, targetTs);
    updateJson('ui-dismissed.json', {}, cur => ({
      ...cur,
      sniperDismissedAt: Math.max(Number(cur?.sniperDismissedAt) || 0, sniperDismissedAt),
      updatedAt: Date.now(),
    }));
    if (this.sniper.state.status !== 'running' && (Number(this.sniper.state.startedAt) || 0) <= sniperDismissedAt) {
      this.sniper.dismiss();
    }
    this.events.ackBy(e => typeof e?.type === 'string' && e.type.startsWith('sniper_') &&
      (Number(e.data?.startedAt) || 0) <= sniperDismissedAt);
    this.emit('sniper_dismissed', { startedAt: sniperDismissedAt });
    return { dismissed: true, sniperDismissedAt, sniper: this.sniper.state };
  }

  async overview({localOnly, force, accelerator, highMem, panelVisible, includeJobs = true} = {}) {
    this.notePanelVisibility(panelVisible);
    if (!localOnly) {
      if (force) {
        await this.sync({ force: true });
      } else if (Date.now() >= this.nextSyncAllowedAt &&
                 Date.now() - this.lastSync > (this.state.sessions.length ? 30000 : 300000)) {
        await this.sync();
      }
    }
    const sessions = this.state.sessions;
    const dismissedAt = Number(readJson('ui-dismissed.json', {})?.sniperDismissedAt) || 0;
    if (dismissedAt > 0 && this.sniper.state.status !== 'running' &&
        (Number(this.sniper.state.startedAt) || 0) <= dismissedAt) {
      this.sniper.dismiss();
      this.events.ackBy(e => typeof e?.type === 'string' && e.type.startsWith('sniper_') &&
        (Number(e.data?.startedAt) || 0) <= dismissedAt);
    }
    const preview = accelerator ? priceFor(accelerator, highMem) : undefined;
    const syncBackoffMs = this.nextSyncAllowedAt > Date.now() ? this.nextSyncAllowedAt - Date.now() : 0;
    return {
      cursor:this.events.cursor, lastSync:this.lastSync, errors:this.errors,
      ...(syncBackoffMs > 0 ? { syncBackoffMs } : {}),
      accounts:this.auth.list().map(a => ({...a, ledger:computeLedger(a, preview),
        lowBalance:a.lastCcu?.currentBalance != null && this.settings.lowBalanceCu > 0 &&
          a.lastCcu.currentBalance <= this.settings.lowBalanceCu})),
      prices:Object.fromEntries(Object.keys(REFERENCE_PRICES).map(k => [k, [priceFor(k),priceFor(k,true)]])),
      sessions, sniper:{multiAccountRace:this.settings.sniper.multiAccountRace, ...this.sniper.state},
      jobs:includeJobs ? this.runner.list().map(({logTail,lossHistory,...job}) => job) : [],
      watchdogStatus:watchdogStatus(sessions, this.assignments, this.state.jobs),
      pendingDrive:[...this.mounting.values()].map(t => t.challenge).filter(Boolean),
      unread:this.state.inbox.length
    };
  }

  find(id) {
    return this.state.sessions.find(s => s.id === id || s.endpoint === id);
  }
  session(id, accountId) {
    const session = id ? this.find(id) : this.state.sessions.find(s => s.accountId === this.auth.get(accountId).id);
    if (!session) throw new Error('No matching runtime');
    return session;
  }

  async #withDirectAllocation(accountId, fn) {
    this.directAllocatingByAccount.set(accountId, (this.directAllocatingByAccount.get(accountId) || 0) + 1);
    try {
      return await fn();
    } finally {
      const next = (this.directAllocatingByAccount.get(accountId) || 1) - 1;
      if (next <= 0) this.directAllocatingByAccount.delete(accountId);
      else this.directAllocatingByAccount.set(accountId, next);
    }
  }

  allocate = (accountId, accelerator, options) => {
    if (this.stoppingAll) throw new Error('Emergency shutdown in progress');
    const task = this.allocateRuntime(accountId, accelerator, options).finally(() => this.allocating.delete(task));
    this.allocating.add(task);
    return task;
  };

  snapshotBaseline = async accountId => {
    const assignments = await this.client(accountId).listAssignments();
    this.#syncAccountAssignments(accountId, assignments);
    return new Set(assignments.map(a => a.endpoint));
  };

  recoverBaselineAssignment = async (accountId, baseline, allowedSpecs, options, allRequestedAccelerators = allowedSpecs) => {
    if (this.stoppingAll) return null;
    const assignments = await this.client(accountId).listAssignments();
    this.#syncAccountAssignments(accountId, assignments);
    if ((this.directAllocatingByAccount.get(accountId) || 0) > 0) return null;
    for (const a of assignments) {
      if (baseline.has(a.endpoint) || this.find(a.endpoint)) continue;
      if ((this.directAllocatingByAccount.get(accountId) || 0) > 0) return null;
      const acc = normalizeAccelerator(a.accelerator);
      if (Array.isArray(allowedSpecs) && allowedSpecs.includes(acc)) {
        return this.connectRuntime(accountId, a, acc, options, false);
      }
      if (Array.isArray(allRequestedAccelerators) && !allRequestedAccelerators.includes(acc)) {
        continue;
      }
      const stopped = await this.client(accountId).stopAndVerify(a.endpoint).catch(() => null);
      if (stopped?.verifiedClean) {
        this.assignments = this.assignments.filter(x => !(x.accountId === accountId && x.endpoint === a.endpoint));
      }
    }
    return null;
  };

  sweepBaselineExtras = async (accountId, baseline, keepEndpoint, allRequestedAccelerators = null) => {
    const assignments = await this.client(accountId).listAssignments();
    this.#syncAccountAssignments(accountId, assignments);
    if ((this.directAllocatingByAccount.get(accountId) || 0) > 0) return;
    const extras = assignments.filter(a => {
      if (baseline.has(a.endpoint) || a.endpoint === keepEndpoint || this.find(a.endpoint)) return false;
      if ((this.directAllocatingByAccount.get(accountId) || 0) > 0) return false;
      if (Array.isArray(allRequestedAccelerators) &&
          !allRequestedAccelerators.includes(normalizeAccelerator(a.accelerator))) {
        return false;
      }
      return true;
    });
    if (extras.length) {
      const results = await Promise.all(extras.map(async a => ({
        endpoint: a.endpoint,
        res: await this.client(accountId).stopAndVerify(a.endpoint),
      })));
      const cleaned = new Set(results.filter(r => r.res?.verifiedClean).map(r => r.endpoint));
      if (cleaned.size) {
        this.assignments = this.assignments.filter(x => !(x.accountId === accountId && cleaned.has(x.endpoint)));
      }
    }
  };

  async allocateRuntime(accountId, accelerator, options) {
    if (options.name != null && typeof options.name !== 'string') throw new Error('Invalid runtime name');
    if (options.cwd && (typeof options.cwd !== 'string' || !options.cwd.startsWith('/') || options.cwd.includes('\0'))) {
      throw new Error('Expected an absolute remote working directory');
    }
    if (options.startupCode != null && typeof options.startupCode !== 'string') throw new Error('Invalid startupCode');
    const parsed = parseSpecToken(accelerator, options.highMem);
    const targetAcc = parsed ? parsed.accelerator : accelerator;
    const targetHm = parsed && (parsed.token === 'A100_80G' || parsed.token === 'A100_40G' || parsed.isTpu)
      ? parsed.highMem
      : (parsed?.token === 'CPU' ? Boolean(options.highMem) : options.highMem);
    const assignment = await this.client(accountId).assign({accelerator:targetAcc, highMem:targetHm});
    return this.connectRuntime(accountId, assignment, targetAcc, {...options, highMem:targetHm}, false);
  }

  async adopt({accountId, endpoint, name, mountDrive, pinKeepAlive, holdMinutes}) {
    if (this.stoppingAll) throw new Error('Emergency shutdown in progress');
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw new Error('Invalid runtime endpoint');
    if (name != null && typeof name !== 'string') throw new Error('Invalid runtime name');
    const {id} = this.auth.get(accountId);
    const key = JSON.stringify([id, endpoint]);
    if (this.adopting.has(key)) return this.adopting.get(key);
    const task = this.client(id).listAssignments().then(assignments => {
      this.#syncAccountAssignments(id, assignments);
      const assignment = assignments.find(a => a.endpoint === endpoint);
      if (!assignment) throw new Error('Runtime is no longer assigned to this account');
      const existing = this.state.sessions.find(s => s.accountId === id && s.endpoint === endpoint);
      if (existing) {
        if (this.stopping.has(existing.id)) throw new Error('Runtime is stopping');
        if (pinKeepAlive !== undefined || holdMinutes !== undefined) applySessionPin(existing, {pinKeepAlive, holdMinutes});
        this.attach(existing, assignment.runtimeProxyInfo);
        this.save();
        return existing;
      }
      const resolvedAcc = normalizeAccelerator(assignment.accelerator);
      return this.connectRuntime(id, { ...assignment, accelerator: resolvedAcc }, resolvedAcc, {name, pinKeepAlive, holdMinutes}, true).then(async session => {
        if (mountDrive === true && !session.drive?.mounted) {
          await this.operation(session, () => this.autoMountIfAuthorized(session)).catch(() => {});
        }
        return session;
      });
    }).finally(() => this.adopting.delete(key));
    this.adopting.set(key, task);
    return task;
  }

  async connectRuntime(accountId, assignment, accelerator, options, adopted) {
    const {endpoint, runtimeProxyInfo} = assignment;
    if (this.find(endpoint)) throw new Error('Endpoint already managed');
    const resolvedAcc = normalizeAccelerator(assignment.accelerator, accelerator);
    const resolvedShape = assignment.machineShape ?? assignment.shape;
    const session = {
      id:randomUUID(), accountId, endpoint, accelerator:resolvedAcc,
      highMem:runtimeHighMem(resolvedAcc, resolvedShape, options.highMem),
      machineShape:resolvedShape, keepAlive:options.keepAlive ?? this.settings.keepAlive,
      pinKeepAlive:false, pinUntil:null,
      name:scrubSecrets(options.name?.trim() || endpoint), cwd:'/content', kernelState:'starting',
      createdAt:Date.now(), lastActivityAt:Date.now(), idleWarning:false, status:'starting'
    };
    if (options.pinKeepAlive !== undefined || options.holdMinutes !== undefined) {
      applySessionPin(session, options);
    }
    // Record new billable allocations immediately. An external VM stays unmanaged
    // until we can connect; failing to adopt it must never unassign it.
    if (!adopted) {
      this.state.sessions.push(session);
      this.lastSync = 0;
      this.save();
    }
    try {
      this.attach(session, runtimeProxyInfo);
      if (!this.runtimes.has(session.id)) await this.refresh(session);
      const client = this.kernel(session);
      const kernel = await client.kernel();
      session.kernelState = kernel.execution_state || 'idle';
      try {
        session.hardware = await client.probeRuntimeHardware();
        if (session.hardware?.driveMounted) session.drive = {mounted:true, path:'/content/drive'};
      }
      catch (e) { session.probeError = scrubSecrets(e.message); }
      reconcileSessionHardware(session, { adopted });
      session.status = 'ready';
      if (!session.hardware?.vramTotalMb && session.accelerator !== 'CPU' && !TPU_SPECS.has(session.accelerator)) {
        const warmupProbe = setTimeout(() => {
          if (this.closed || !this.find(session.id) || this.stopping.has(session.id)) return;
          this.operation(session, async () => {
            const hw = await this.kernel(session).probeRuntimeHardware();
            session.hardware = hw;
            if (hw?.driveMounted) session.drive = {mounted:true, path:'/content/drive'};
            delete session.probeError;
            reconcileSessionHardware(session, { adopted });
          }).catch(() => {});
        }, 6000);
        warmupProbe.unref?.();
      }
      if (adopted) {
        if (this.find(endpoint)) throw new Error('Endpoint already managed');
        this.state.sessions.push(session);
        this.lastSync = 0;
      }
    } catch (e) {
      if (adopted) this.runtimes.delete(session.id);
      else {
        const cleanup = await this.stop(session.id).catch(() => null);
        if (!cleanup?.verifiedClean) {
          throw Object.assign(new Error('Runtime release unverified: ' + session.id, {cause:e}),
            {code:'CLEANUP_UNVERIFIED'});
        }
      }
      throw e;
    }
    this.save();
    this.emit(adopted ? 'runtime_adopted' : 'runtime_ready', session);
    return session;
  }

  async inject(session, keys) {
    const env = injectedEnv(keys);
    if (!Object.keys(env).length) return [];
    const result = await this.kernel(session).execute(
      '__import__("os").environ.update(' + JSON.stringify(env) + ')',
      {silent:true, store_history:false}
    );
    if (result.error) throw new Error('Environment injection failed');
    return Object.keys(env);
  }

  async #applyCwd(session, cwd) {
    const dir = JSON.stringify(cwd);
    const result = await this.kernel(session).execute(
      '__import__("os").makedirs(' + dir + ', exist_ok=True)\n__import__("os").chdir(' + dir + ')',
      {silent:true, store_history:false});
    if (result.error) throw new Error('Could not change runtime working directory');
    session.cwd = scrubSecrets(cwd);
  }

  async #runStartupCode(session, startupCode) {
    const result = await this.kernel(session).execute(startupCode, {store_history:false});
    if (result.error) throw new Error('Startup code failed: ' + scrubSecrets(result.error.evalue));
  }

  async prepare(session, options, forJob) {
    if (options.pinKeepAlive !== undefined || options.holdMinutes !== undefined) {
      applySessionPin(session, options);
    }
    if (session.hardware?.driveMounted && !session.drive?.mounted) {
      session.drive = {mounted:true, path:'/content/drive'};
    }
    if (options.mountDrive !== false && !session.drive?.mounted) {
      // Fast HTTP dryrun check (~120ms): silently mounts only if this specific VM endpoint
      // already holds an active DriveFS grant, without blocking the Python kernel on new VMs.
      session.drive = await this.autoMountIfAuthorized(session).catch(() => ({mounted:false}));
    }
    let deferStartupForDrive = false;
    if (!forJob) {
      session.injectedKeys = await this.inject(session, options.secretKeys);
      if (options.packages?.length || options.requirementsPath) {
        await installPackages(this.kernel(session), this.files(session), options);
      }
      if (options.cwd && !options.cwd.startsWith('/content/drive')) {
        await this.#applyCwd(session, options.cwd);
      }
    }
    if (options.mountDrive === true && !forJob && !session.drive?.mounted) {
      session.drive = await this.mount(session);
      if (!session.drive.mounted) {
        const needsDriveFirst = Boolean(
          options.cwd?.startsWith('/content/drive') ||
          options.startupCode?.includes('/content/drive')
        );
        if (needsDriveFirst && this.mounting.has(session.id)) {
          deferStartupForDrive = true;
          this.mounting.get(session.id).afterMount = async () => {
            if (options.cwd?.startsWith('/content/drive')) await this.#applyCwd(session, options.cwd);
            if (options.startupCode?.trim()) await this.#runStartupCode(session, options.startupCode);
            this.save();
          };
        }
      }
    }
    if (!forJob && !deferStartupForDrive) {
      if (options.cwd?.startsWith('/content/drive')) await this.#applyCwd(session, options.cwd);
      if (options.startupCode?.trim()) await this.#runStartupCode(session, options.startupCode);
    }
    this.save();
    return session;
  }

  async create(options) {
    const {id} = this.auth.get(options.accountId);
    const specToken = options.accelerator ?? this.settings.defaultAccelerator;
    const parsed = parseSpecToken(specToken, options.highMem);
    const session = await this.#withDirectAllocation(id, () => this.allocate(id, specToken, options));
    const sessionParsed = parseSpecToken(session.accelerator || specToken, session.highMem);
    const minVram = effectiveMinVramGb(parsed?.token || sessionParsed?.token || specToken, options.minVramGb, false);
    const measuredVramMb = Number(session.hardware?.vramTotalMb) || 0;
    const vramTooSmall = minVram > 0 && (
      measuredVramMb > 0
        ? measuredVramMb < minVram * 1024
        : (parsed?.token === 'A100_80G' && !session.highMem)
    );
    if (vramTooSmall) {
      await this.stop(session.id);
      throw new Error('INSUFFICIENT_VRAM');
    }
    try {
      this.operations.set(session.id, (this.operations.get(session.id) || 0) + 1);
      try {
        return await this.prepare(session, options, false);
      } finally {
        if (this.operations.get(session.id) <= 1) this.operations.delete(session.id);
        else this.operations.set(session.id, this.operations.get(session.id) - 1);
      }
    } catch (e) {
      // Once a valid hardware instance is acquired, keep it alive for debugging/fixing startup or package issues.
      session.prepareError = scrubSecrets(e.message);
      touch(session);
      this.save();
      throw Object.assign(e, {sessionId:session.id, retainedForDebug:true});
    }
  }

  startSniper(options = {}, signal) {
    if (this.stoppingAll) throw new Error('Emergency shutdown in progress');
    if (this.sniper.state.status === 'running') throw new Error('Sniper is already running');
    const explicitMode = options.sniperMode ?? options.mode;
    const singlePinned = explicitMode === 'strict' ||
      (Boolean(options.accelerator) && !options.specs?.length && explicitMode !== 'fallback') ||
      (Array.isArray(options.specs) && options.specs.length === 1 && explicitMode !== 'fallback');
    const callerExplicitSpecs = Array.isArray(options.specs) && options.specs.length > 0;
    const specs = options.specs ?? (options.accelerator ? [options.accelerator] : this.settings.sniper.specs);
    const mode = singlePinned ? 'strict' : (explicitMode ?? this.settings.sniper.mode);
    const baseSniper = { ...this.settings.sniper };
    delete baseSniper.includeTpu;
    const savedHasTpu = Array.isArray(baseSniper.specs) &&
      baseSniper.specs.some(s => TPU_SPECS.has(parseSpecToken(s, baseSniper.highMem)?.token));
    const callerForcesTpuIntoGpuOnly = !savedHasTpu &&
      (options.includeTpu === true || options.tpuPolicy === 'include');
    const exactSpecs = options.exactSpecs === true ||
      (options.exactSpecs !== false && !callerExplicitSpecs && !options.accelerator &&
       Boolean(baseSniper.exactSpecs) && !callerForcesTpuIntoGpuOnly);
    if (options.maxWaitSec == null && options.maxWaitMinutes == null &&
        (options.topTierMinutes != null || options.fallbackStepMinutes != null ||
         options.perSpecWaitSec != null || options.fallbackStepWaitSec != null ||
         options.specs != null || options.accelerator != null ||
         options.includeTpu != null || options.tpuPolicy != null ||
         options.sniperMode != null || options.mode != null)) {
      delete baseSniper.maxWaitSec;
    }
    if (options.perSpecWaitSec != null && options.topTierMinutes == null) delete baseSniper.topTierMinutes;
    if (options.fallbackStepWaitSec != null && options.fallbackStepMinutes == null) delete baseSniper.fallbackStepMinutes;
    if (options.perSpecWaitSec != null && options.fallbackStepMinutes == null && options.fallbackStepWaitSec == null) {
      delete baseSniper.fallbackStepMinutes;
      delete baseSniper.fallbackStepWaitSec;
    }
    const config = sniperOptions({
      ...baseSniper, ...options, specs,
      explicitSpecs: callerExplicitSpecs || exactSpecs, exactSpecs,
      mode, sniperMode: mode,
    });
    const task = this.sniper.start(config, signal).finally(() => {
      if (this.sniping === task) this.sniping = null;
    });
    this.sniping = task;
    return task;
  }

  acquire = async (options, signal) => {
    if (this.stoppingAll) throw new Error('Emergency shutdown in progress');
    if (options.sessionId) {
      const target = this.session(options.sessionId);
      if (options.pinKeepAlive !== undefined || options.holdMinutes !== undefined) {
        applySessionPin(target, options);
        this.save();
      }
      options._reusedSession = true;
      this.ackStaleSessionFailures(target.id);
      return target;
    }
    const multiRace = Boolean(options.multiAccountRace ?? this.settings.sniper.multiAccountRace);
    const activeAccountId = !options.accountId && !multiRace ? this.auth.list().find(a => a.isActive)?.id : null;
    const ready = this.state.sessions.find(s => {
      if (s.status !== 'ready' || this.isActive(s.id) || this.auth.get(s.accountId).frozen) return false;
      if (options.accountId) {
        if (options.accountId !== s.accountId) return false;
      } else if (!multiRace && activeAccountId && s.accountId !== activeAccountId) {
        return false;
      }
      const matches = options.specs?.length
        ? options.specs.some(tok => specMatchesSession(tok, s))
        : (!options.accelerator || specMatchesSession(options.accelerator, s));
      if (!matches) return false;
      const sParsed = parseSpecToken(s.accelerator, s.highMem);
      const isNonCuda = Boolean(sParsed?.isTpu || sParsed?.token === 'CPU');
      if ((!isNonCuda || sParsed?.token === 'CPU') && options.highMem && !s.highMem) return false;
      const sessionToken = sParsed?.token === 'A100'
        ? (((s.hardware?.vramTotalMb ?? 0) >= 70 * 1024 || s.highMem) ? 'A100_80G' : 'A100_40G')
        : (sParsed?.token || s.accelerator);
      const reqVram = effectiveMinVramGb(sessionToken, options.minVramGb, false);
      const measuredMb = Number(s.hardware?.vramTotalMb) || 0;
      return isNonCuda || (measuredMb > 0 ? measuredMb >= reqVram * 1024 : !(sessionToken === 'A100_80G' && !s.highMem));
    });
    if (options.reuse !== false && ready) {
      if (options.pinKeepAlive !== undefined || options.holdMinutes !== undefined) {
        applySessionPin(ready, options);
        this.save();
      }
      options._reusedSession = true;
      this.ackStaleSessionFailures(ready.id);
      return ready;
    }
    const explicitMode = options.sniperMode ?? options.mode;
    const singleSpecCandidate = Array.isArray(options.specs)
      ? (options.specs.length === 1 ? options.specs[0] : null)
      : (options.accelerator ?? null);
    const isSingleCpu = Boolean(
      singleSpecCandidate &&
      parseSpecToken(singleSpecCandidate, options.highMem)?.token === 'CPU' &&
      explicitMode !== 'fallback',
    );
    let session;
    if (explicitMode === 'now' || (isSingleCpu && this.sniper.state.status === 'running')) {
      signal?.throwIfAborted();
      const { id: targetAccountId } = this.auth.get(options.accountId);
      const targetSpec = singleSpecCandidate ?? options.specs?.[0] ?? options.accelerator ?? this.settings.defaultAccelerator;
      session = await this.#withDirectAllocation(targetAccountId, () => this.allocate(targetAccountId, targetSpec, options));
      if (signal?.aborted) {
        await this.stop(session.id).catch(() => {});
        signal.throwIfAborted();
      }
    } else {
      session = await this.startSniper({ ...options, forJob: true }, signal);
    }
    try {
      this.operations.set(session.id, (this.operations.get(session.id) || 0) + 1);
      try {
        return await this.prepare(session, options, true);
      } finally {
        if (this.operations.get(session.id) <= 1) this.operations.delete(session.id);
        else this.operations.set(session.id, this.operations.get(session.id) - 1);
      }
    }
    catch (e) {
      // Keep the newly sniped instance alive so environment/mount issues can be debugged in place.
      session.prepareError = scrubSecrets(e.message);
      touch(session);
      this.save();
      throw Object.assign(e, {sessionId:session.id, retainedForDebug:true});
    }
  };

  stop = async id => {
    if (this.stopping.has(id)) return this.stopping.get(id);
    const session = this.session(id);
    const task = this.stopSession(session).finally(() => this.stopping.delete(id));
    this.stopping.set(id, task);
    return task;
  };

  async stopAll(accountId, force = true) {
    if (typeof force !== 'boolean') throw new Error('force must be boolean');
    if (this.stoppingAll) throw new Error('Emergency shutdown in progress');
    const accounts = accountId ? [this.auth.get(accountId)] : this.auth.list();
    this.stoppingAll = true;
    try {
      if (this.sniper.state.status === 'running') this.sniper.stop();
      // A late assign must either be released by its racer or enter this sweep.
      await Promise.allSettled([this.sniping, this.syncing, ...this.allocating, ...this.adopting.values()]);
      const groups = await Promise.all(accounts.map(a => this.stopAccount(a.id, force)));
      return groups.flat();
    } finally {
      this.stoppingAll = false;
      this.lastSync = 0;
    }
  }

  async stopAccount(accountId, force) {
    const client = this.client(accountId);
    const managed = this.state.sessions.filter(s => s.accountId === accountId);
    const results = await Promise.all(managed.map(async ({id:sessionId, endpoint}) => {
      const target = {accountId, sessionId, endpoint};
      try {
        const active = this.runner.activeFor(sessionId);
        let job;
        if (active) {
          if (!force) throw new Error('Active training job retained (force=false)');
          job = await this.runner.cancel(active.id);
        }
        // A job with autoStop may have already verified this same VM.
        const result = this.find(sessionId) ? await this.stop(sessionId) : job?.stopResult;
        return {...target, verifiedClean:false, ...result};
      } catch (e) { return {...target, verifiedClean:false, error:scrubSecrets(e.message)}; }
    }));

    try {
      const assignments = await client.listAssignments();
      const orphans = assignments.filter(a => !managed.some(s => s.endpoint === a.endpoint));
      results.push(...await Promise.all(orphans.map(async ({endpoint}) => {
        const target = {accountId, endpoint, orphan:true};
        try { return {...target, ...await client.stopAndVerify(endpoint)}; }
        catch (e) { return {...target, verifiedClean:false, error:scrubSecrets(e.message)}; }
      })));
      const remaining = orphans.length ? await client.listAssignments() : assignments;
      this.#syncAccountAssignments(accountId, remaining);
      const ccu = await client.ccuInfo();
      const currentBurnRate = ccu.consumptionRateHourly ?? null;
      const status = {remainingAssignments:remaining.length, currentBurnRate};
      for (const result of results) Object.assign(result, status);
      if (remaining.length || Number(ccu.assignmentsCount) > 0 || currentBurnRate == null ||
          Number(currentBurnRate) !== 0) {
        results.push({accountId, ...status, verifiedClean:false, error:'Could not verify zero CU/hour'});
      }
    } catch (e) {
      results.push({accountId, verifiedClean:false, error:scrubSecrets(e.message)});
    }
    const failures = results.filter(r => !r.verifiedClean);
    if (failures.length) this.emit('cleanup_failed', {accountId, failures});
    return results;
  }

  async stopSession(session) {
    const { id, accountId, endpoint } = session;
    try {
      const result = await this.client(accountId).stopAndVerify(endpoint);
      if (result.verifiedClean) {
        const stoppedAt = Date.now();
        for (const job of this.state.jobs) {
          if (job.sessionId === id) {
            job.sessionCreatedAt ??= session.createdAt;
            job.endpoint ??= endpoint;
            job.sessionStoppedAt = stoppedAt;
            job.stopResult ??= result;
          }
        }
        this.state.sessions = this.state.sessions.filter(s => s.id !== id);
        this.runtimes.delete(id);
        this.assignments = this.assignments.filter(a => a.endpoint !== endpoint || a.accountId !== accountId);
        this.mounting.get(id)?.reject?.(new Error('Runtime stopped'));
        this.events.ackBy(e => e?.type === 'drive_consent' && e.data?.sessionId === id);
        this.ackStaleSessionFailures(id);
        this.emit('runtime_stopped', {sessionId:id, ...result});
      } else this.emit('cleanup_failed', {sessionId:id, ...result});
      this.save();
      return result;
    } catch (e) {
      this.emit('cleanup_failed', {sessionId:id, error:e.message});
      throw e;
    }
  }

  async operation(session, fn) {
    const {id} = session;
    if (this.stopping.has(id)) throw new Error('Runtime is stopping');
    this.operations.set(id, (this.operations.get(id) || 0) + 1);
    touch(session);
    try {
      if (session.tokenExpiresAt < Date.now() + 900000 || !this.runtimes.has(id)) await this.refresh(session);
      return await fn();
    } finally {
      if (this.operations.get(id) === 1) this.operations.delete(id);
      else this.operations.set(id, this.operations.get(id) - 1);
      touch(session);
      this.save();
    }
  }

  async autoMountIfAuthorized(session) {
    if (session.drive?.mounted || session.hardware?.driveMounted) {
      session.drive = {mounted:true, path:'/content/drive'};
      return session.drive;
    }
    const {id:sessionId, accountId, endpoint} = session;
    if (this.mounting.has(sessionId)) return this.mounting.get(sessionId).initial;
    // Google Colab binds dfs_ephemeral DriveFS grants to individual VM endpoints.
    // Pre-flight via HTTP dryrun so unauthorized new VMs never invoke or block Python's drive.mount.
    const probe = await this.client(accountId).propagate(endpoint, true).catch(() => null);
    if (!probe?.success) {
      session.drive = {mounted:false, needsAuth:true, path:'/content/drive'};
      this.save();
      return session.drive;
    }
    let needsAuth = false;
    const result = await this.kernel(session).mountGoogleDrive({
      email:this.auth.get(accountId).email,
      propagate:dryrun => this.client(accountId).propagate(endpoint, dryrun),
      silentOnly:true,
      onNeedsAuth:() => { needsAuth = true; },
    });
    if (!result.skippedForAuth && !needsAuth && !result.error) {
      session.drive = {mounted:true, path:'/content/drive'};
      if (session.hardware) session.hardware.driveMounted = true;
      this.events.ackBy(e => e?.type === 'drive_consent' && e.data?.sessionId === sessionId);
      this.save();
      this.emit('drive_mounted', {sessionId, auto:true});
    } else {
      session.drive = {mounted:false, needsAuth:true, path:'/content/drive'};
      this.save();
    }
    return session.drive;
  }

  async #mountAuthorizedKernel(session, afterMount, { alreadyPropagated = false } = {}) {
    const {id:sessionId, accountId, endpoint} = session;
    const result = await this.kernel(session).mountGoogleDrive({
      email:this.auth.get(accountId).email,
      propagate:dryrun => this.client(accountId).propagate(endpoint, dryrun),
      alreadyPropagated,
    });
    if (result.error) throw new Error(result.error.evalue);
    session.drive = {mounted:true, path:'/content/drive'};
    if (session.hardware) session.hardware.driveMounted = true;
    this.events.ackBy(e => e?.type === 'drive_consent' && e.data?.sessionId === sessionId);
    this.save();
    this.emit('drive_mounted', {sessionId});
    await afterMount?.();
    return session.drive;
  }

  #extractDriveConsentUrl(probe, email) {
    if (!probe?.unauthorized_redirect_uri) throw new Error('Drive authorization required');
    const target = new URL(probe.unauthorized_redirect_uri);
    if (target.protocol !== 'https:') throw new Error('Invalid Drive consent URL');
    if (email && !target.searchParams.has('login_hint')) {
      target.searchParams.set('login_hint', email);
      return target.href;
    }
    return probe.unauthorized_redirect_uri;
  }

  async mount(session, { refreshUrl = false } = {}) {
    const {id:sessionId, accountId, endpoint} = session;
    if (session.drive?.mounted || session.hardware?.driveMounted) {
      session.drive = {mounted:true, path:'/content/drive'};
      this.events.ackBy(e => e?.type === 'drive_consent' && e.data?.sessionId === sessionId);
      this.save();
      return session.drive;
    }
    const existing = this.mounting.get(sessionId);
    if (existing && !refreshUrl && (Date.now() - (existing.challenge?.createdAt || 0) < 90_000)) {
      return existing.initial;
    }
    const email = this.auth.get(accountId).email;
    // On an unapproved new VM, POST credentials-propagation?dryrun=false returns HTTP 400
    // whereas dryrun=true returns HTTP 200 { success: false, unauthorized_redirect_uri }.
    // Once approved in Chrome, dryrun=false commits the grant and returns HTTP 200 { success: true }.
    const committed = await this.client(accountId).propagate(endpoint, false)
      .catch(err => (err?.status === 400 ? null : Promise.reject(err)));
    if (committed?.success && !committed?.unauthorized_redirect_uri) {
      const after = existing?.afterMount;
      existing?.reject?.();
      return this.#mountAuthorizedKernel(session, after, { alreadyPropagated: true });
    }
    const probe = committed?.unauthorized_redirect_uri
      ? committed
      : await this.client(accountId).propagate(endpoint, true);
    if (probe?.success && !probe?.unauthorized_redirect_uri) {
      const after = existing?.afterMount;
      existing?.reject?.();
      return this.#mountAuthorizedKernel(session, after);
    }
    const consentUrl = this.#extractDriveConsentUrl(probe, email);
    if (existing) {
      existing.challenge = { ...existing.challenge, email, consentUrl, createdAt: Date.now() };
      const refreshed = { mounted: false, ...existing.challenge };
      existing.initial = Promise.resolve(refreshed);
      this.save();
      return refreshed;
    }

    // Non-kernel-blocking per-VM Drive consent challenge: keep the Jupyter kernel idle
    // and DO NOT poll dryrun=true on a blind background timer (which generates new
    // state tokens every 2.5s while the user is signing in / approving in Chrome).
    const msgId = randomUUID().slice(0, 8);
    const challenge = {sessionId, email, consentUrl, msgId, createdAt:Date.now()};
    const task = {challenge, afterMount:null, finishing:null};
    let expireTimer = null;
    const clearExpire = () => { if (expireTimer) { clearTimeout(expireTimer); expireTimer = null; } };
    const cleanup = () => {
      clearExpire();
      if (this.mounting.get(sessionId) === task) this.mounting.delete(sessionId);
    };
    expireTimer = setTimeout(() => {
      cleanup();
      this.events.ackBy(e => e?.type === 'drive_consent' && e.data?.sessionId === sessionId);
    }, 15 * 60_000);
    expireTimer.unref?.();

    task.reject = () => {
      cleanup();
      this.events.ackBy(e => e?.type === 'drive_consent' && e.data?.sessionId === sessionId);
    };
    task.finish = () => {
      if (task.finishing) return task.finishing;
      task.finishing = this.operation(session, async () => {
        const commit = await this.client(accountId).propagate(endpoint, false)
          .catch(err => (err?.status === 400 ? null : Promise.reject(err)));
        if (!commit?.success || commit?.unauthorized_redirect_uri) {
          if (commit?.unauthorized_redirect_uri) {
            task.challenge = {
              ...task.challenge,
              email,
              consentUrl: this.#extractDriveConsentUrl(commit, email),
              createdAt: Date.now(),
            };
            task.initial = Promise.resolve({ mounted: false, ...task.challenge });
          }
          throw new Error(`尚未检测到云盘授权生效：请确认已在系统浏览器中使用账号 ${email} 点击“允许”`);
        }
        return this.#mountAuthorizedKernel(session, task.afterMount, { alreadyPropagated: true });
      }).then(res => {
        cleanup();
        return res;
      }, err => {
        task.finishing = null;
        throw err;
      });
      return task.finishing;
    };
    const initial = {mounted:false, ...challenge};
    task.initial = Promise.resolve(initial);
    this.mounting.set(sessionId, task);
    session.drive = {mounted:false, needsAuth:true, path:'/content/drive'};
    this.save();
    this.emit('drive_consent', challenge);
    return initial;
  }

  completeDrive(sessionId, msgId) {
    const task = this.mounting.get(sessionId);
    if (!task?.finish || (msgId && task.challenge.msgId !== String(msgId))) {
      const session = this.find(sessionId);
      if (session?.drive?.mounted || session?.hardware?.driveMounted) {
        return Promise.resolve({mounted:true, path:'/content/drive'});
      }
      throw new Error('No pending Drive consent');
    }
    return task.finish();
  }

  cancelDrive(sessionId) {
    const task = this.mounting.get(sessionId);
    task?.reject?.();
    this.events.ackBy(e => e?.type === 'drive_consent' && e.data?.sessionId === sessionId);
    const session = this.find(sessionId);
    if (session && !session.drive?.mounted && !session.hardware?.driveMounted) {
      session.drive = {mounted:false, needsAuth:true, path:'/content/drive'};
    }
    this.save();
    return {sessionId, mounted:Boolean(session?.drive?.mounted), cancelled:Boolean(task)};
  }
}
