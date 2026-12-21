import { randomUUID } from 'node:crypto';
import { Auth } from './auth.mjs';
import { ColabClient, runtimeHighMem } from './colab-client.mjs';
import { calibratePrice, computeLedger, priceFor, REFERENCE_PRICES } from './ledger.mjs';
import { hasFile, readJson, writeJson } from './storage.mjs';
import { registerSecret, scrubObject, scrubSecrets } from './redact.mjs';
import { EventQueue } from './events.mjs';
import { JupyterClient } from './jupyter-client.mjs';
import { ContentsClient } from './contents-client.mjs';
import { JobRunner, installPackages } from './job-runner.mjs';
import { Sniper, VALID_SPECS, defaults, parseSpecToken, sniperOptions, specMatchesSession } from './sniper.mjs';
import { keepAlive, touch, watchdogStatus } from './keepalive.mjs';
import { injectedEnv } from './vault.mjs';

const {maxWaitSec: _defaultMaxWaitSec, ...defaultSniperSettings} = defaults;
const defaultSettings = {
  proxyMode:'auto', customProxyUrl:'', keepAlive:true, keepAliveSec:240, keepAliveHours:0.5,
  idleWarnMinutes:15, idleAutoStopMinutes:30, sniper:defaultSniperSettings,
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
  adopting = new Map();
  errors = {};
  lastSync = 0;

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
      session.highMem = runtimeHighMem(session.accelerator, session.machineShape, session.highMem);
    }
    this.events = new EventQueue(instanceId, this.state.inbox, this.save);
    if (options.notifier) this.events.subscribers.add(({type, data}) => {
      if (!this.settings.notifyDesktop) return;
      let body;
      if (type === 'sniper_won') body = (data.wonSession?.accelerator || 'Runtime') + ' ready';
      else if (type === 'sniper_tier_limit') {
        const reason = data.code === 'TOO_MANY_ASSIGNMENTS' ? '并发实例已达上限' : '配额受限';
        body = (data.label || data.spec || '旗舰卡') + ' ' + reason +
          (data.waitingForSlot ? '（等待空位释放中）' : '（已切换其余卡型继续抢占）');
      }
      else if (type === 'job_completed') body = 'Job completed: ' + data.jobId;
      else if (type === 'job_failed') body = 'Job failed: ' + data.jobId;
      else return;
      // A failed desktop notification must not interrupt event delivery or cleanup.
      Promise.resolve().then(() => options.notifier('Colab Supervisor', body)).catch(() => {});
    });
    const emit = this.events.emit;
    this.sniper = new Sniper({
      accounts:() => this.auth.list(), assign:this.allocate, release:this.stop, emit,
      snapshotBaseline:this.snapshotBaseline, recoverAssignment:this.recoverBaselineAssignment,
      sweepBaseline:this.sweepBaselineExtras,
      hasActiveWork:accountId => this.state.sessions.some(s => s.accountId === accountId),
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
      this.refreshAt = now + 60000;
      await this.auth.refreshDue();
    }
    if (this.state.sessions.length && now - this.lastSync >= 120000) await this.sync();
    await Promise.all(this.state.sessions.map(async s => {
      if (this.stopping.has(s.id)) return;
      const idleDeadlineDue = !this.isActive(s.id) && s.kernelState !== 'busy' &&
        this.settings.idleAutoStopMinutes > 0 &&
        now - (s.lastActivityAt || s.createdAt || now) >= this.settings.idleAutoStopMinutes * 60000;
      if (!idleDeadlineDue && now - (s.lastCheckAt || 0) < this.settings.keepAliveSec * 1000) return;
      s.lastCheckAt = now;
      try {
        await keepAlive(s, this);
        delete s.watchdogError;
      } catch (e) { s.watchdogError = scrubSecrets(e.message); }
      this.save();
    }));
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

  sync() {
    this.syncing ??= this.refreshAccounts().finally(() => { this.syncing = null; });
    return this.syncing;
  }
  async refreshAccounts() {
    await Promise.all(this.auth.list().map(async ({id}) => {
      const client = this.client(id);
      try {
        const assignments = await client.listAssignments();
        this.assignments = this.assignments.filter(a => a.accountId !== id);
        for (const {endpoint, runtimeProxyInfo, accelerator, machineShape, variant} of assignments) {
          this.assignments.push({accountId:id, endpoint, accelerator, machineShape, variant});
          const s = this.state.sessions.find(s => s.accountId === id && s.endpoint === endpoint);
          if (s) {
            s.accelerator = accelerator || s.accelerator;
            s.machineShape = machineShape ?? s.machineShape;
            s.highMem = runtimeHighMem(s.accelerator, s.machineShape, s.highMem);
            this.attach(s, runtimeProxyInfo);
          }
        }
        delete this.errors[id];
      } catch (e) { this.errors[id] = scrubSecrets(e.message); }
      try {
        const info = await client.ccuInfo();
        const acctSessions = this.state.sessions.filter(s => s.accountId === id);
        if (acctSessions.length === 1 && Number(info?.assignmentsCount) === 1) {
          const only = acctSessions[0];
          calibratePrice(only.accelerator, Boolean(only.highMem || (only.hardware?.vramTotalMb >= 70000)), info);
        }
      }
      catch (e) { this.errors[id] = scrubSecrets(e.message); }
    }));
    this.lastSync = Date.now();
    this.save();
  }

  async overview({localOnly, force, accelerator, highMem} = {}) {
    const sessions = this.state.sessions;
    if (!localOnly && (force || Date.now() - this.lastSync > (sessions.length ? 30000 : 300000))) {
      await this.sync();
    }
    const preview = accelerator ? priceFor(accelerator, highMem) : undefined;
    return {
      cursor:this.events.cursor, lastSync:this.lastSync, errors:this.errors,
      accounts:this.auth.list().map(a => ({...a, ledger:computeLedger(a, preview),
        lowBalance:a.lastCcu?.currentBalance != null && this.settings.lowBalanceCu > 0 &&
          a.lastCcu.currentBalance <= this.settings.lowBalanceCu})),
      prices:Object.fromEntries(Object.keys(REFERENCE_PRICES).map(k => [k, [priceFor(k),priceFor(k,true)]])),
      sessions, sniper:{multiAccountRace:this.settings.sniper.multiAccountRace, ...this.sniper.state},
      jobs:this.runner.list().map(({logTail,lossHistory,...job}) => job),
      watchdogStatus:watchdogStatus(sessions, this.assignments, this.state.jobs),
      pendingDrive:[...this.mounting.values()].map(t => t.challenge).filter(Boolean),
      unread:this.state.inbox.length
    };
  }

  find(id) {
    return this.state.sessions.find(s => s.id === id || s.endpoint === id);
  }
  session(id) {
    const session = id ? this.find(id) : this.state.sessions.find(s => s.accountId === this.auth.get().id);
    if (!session) throw new Error('No matching runtime');
    return session;
  }

  allocate = (accountId, accelerator, options) => {
    if (this.stoppingAll) throw new Error('Emergency shutdown in progress');
    const task = this.allocateRuntime(accountId, accelerator, options).finally(() => this.allocating.delete(task));
    this.allocating.add(task);
    return task;
  };

  snapshotBaseline = async accountId => {
    const assignments = await this.client(accountId).listAssignments();
    return new Set(assignments.map(a => a.endpoint));
  };

  recoverBaselineAssignment = async (accountId, baseline, allowedSpecs, options) => {
    if (this.stoppingAll) return null;
    const assignments = await this.client(accountId).listAssignments();
    for (const a of assignments) {
      if (baseline.has(a.endpoint) || this.find(a.endpoint)) continue;
      const acc = a.accelerator || 'CPU';
      if (allowedSpecs.includes(acc)) {
        return this.connectRuntime(accountId, a, acc, options, false);
      }
      await this.client(accountId).stopAndVerify(a.endpoint).catch(() => null);
    }
    return null;
  };

  sweepBaselineExtras = async (accountId, baseline, keepEndpoint) => {
    const assignments = await this.client(accountId).listAssignments();
    const extras = assignments.filter(a =>
      !baseline.has(a.endpoint) && a.endpoint !== keepEndpoint && !this.find(a.endpoint));
    await Promise.all(extras.map(a => this.client(accountId).stopAndVerify(a.endpoint)));
  };

  async allocateRuntime(accountId, accelerator, options) {
    if (options.name != null && typeof options.name !== 'string') throw new Error('Invalid runtime name');
    if (options.cwd && (typeof options.cwd !== 'string' || !options.cwd.startsWith('/') || options.cwd.includes('\0'))) {
      throw new Error('Expected an absolute remote working directory');
    }
    if (options.startupCode != null && typeof options.startupCode !== 'string') throw new Error('Invalid startupCode');
    const parsed = parseSpecToken(accelerator, options.highMem);
    const targetAcc = parsed ? parsed.accelerator : accelerator;
    const targetHm = parsed && (parsed.token === 'A100_80G' || parsed.token === 'A100_40G')
      ? parsed.highMem
      : options.highMem;
    const assignment = await this.client(accountId).assign({accelerator:targetAcc, highMem:targetHm});
    return this.connectRuntime(accountId, assignment, targetAcc, {...options, highMem:targetHm}, false);
  }

  async adopt({accountId, endpoint, name, mountDrive}) {
    if (this.stoppingAll) throw new Error('Emergency shutdown in progress');
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw new Error('Invalid runtime endpoint');
    if (name != null && typeof name !== 'string') throw new Error('Invalid runtime name');
    const {id} = this.auth.get(accountId);
    const key = JSON.stringify([id, endpoint]);
    if (this.adopting.has(key)) return this.adopting.get(key);
    const task = this.client(id).listAssignments().then(assignments => {
      const assignment = assignments.find(a => a.endpoint === endpoint);
      if (!assignment) throw new Error('Runtime is no longer assigned to this account');
      const existing = this.state.sessions.find(s => s.accountId === id && s.endpoint === endpoint);
      if (existing) {
        if (this.stopping.has(existing.id)) throw new Error('Runtime is stopping');
        this.attach(existing, assignment.runtimeProxyInfo);
        this.save();
        return existing;
      }
      return this.connectRuntime(id, assignment, 'CPU', {name}, true).then(async session => {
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
    const session = {
      id:randomUUID(), accountId, endpoint, accelerator:assignment.accelerator || accelerator,
      highMem:runtimeHighMem(assignment.accelerator || accelerator, assignment.machineShape, options.highMem),
      machineShape:assignment.machineShape, keepAlive:options.keepAlive ?? this.settings.keepAlive,
      name:scrubSecrets(options.name?.trim() || endpoint), cwd:'/content', kernelState:'starting',
      createdAt:Date.now(), lastActivityAt:Date.now(), idleWarning:false, status:'starting'
    };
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
      session.status = 'ready';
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

  async prepare(session, options, forJob) {
    if (session.hardware?.driveMounted && !session.drive?.mounted) {
      session.drive = {mounted:true, path:'/content/drive'};
    }
    const wantDrive = options.mountDrive ?? (this.auth.get(session.accountId).autoMountDrive !== false);
    if (wantDrive && !session.drive?.mounted) {
      if (options.mountDrive === true && !forJob) {
        session.drive = await this.mount(session);
        if (!session.drive.mounted) {
          // The kernel is blocked on Drive stdin. Return the challenge now and
          // finish startup on the same kernel once consent has been confirmed.
          this.mounting.get(session.id).afterMount = () =>
            this.prepare(session, {...options, mountDrive:false}, false);
          this.save();
          return session;
        }
      } else {
        // Full-automatic silent Drive mount: succeeds silently in ~2s whenever Google's
        // DriveFS grant is active, and cleanly skips without blocking if consent expired.
        session.drive = await this.autoMountIfAuthorized(session).catch(() => ({mounted:false}));
      }
    }
    if (!forJob) {
      session.injectedKeys = await this.inject(session, options.secretKeys);
      if (options.packages?.length || options.requirementsPath) {
        await installPackages(this.kernel(session), this.files(session), options);
      }
      if (options.cwd) {
        const dir = JSON.stringify(options.cwd);
        const result = await this.kernel(session).execute(
          '__import__("os").makedirs(' + dir + ', exist_ok=True)\n__import__("os").chdir(' + dir + ')',
          {silent:true, store_history:false});
        if (result.error) throw new Error('Could not change runtime working directory');
        session.cwd = scrubSecrets(options.cwd);
      }
      if (options.startupCode?.trim()) {
        const result = await this.kernel(session).execute(options.startupCode, {store_history:false});
        if (result.error) throw new Error('Startup code failed: ' + scrubSecrets(result.error.evalue));
      }
    }
    this.save();
    return session;
  }

  async create(options) {
    const {id} = this.auth.get(options.accountId);
    const specToken = options.accelerator ?? this.settings.defaultAccelerator;
    const parsed = parseSpecToken(specToken, options.highMem);
    const session = await this.allocate(id, specToken, options);
    const minVram = Math.max(options.minVramGb ?? 0, parsed?.token === 'A100_80G' ? 70 : 0);
    if ((session.hardware?.vramTotalMb ?? 0) < minVram * 1024) {
      await this.stop(session.id);
      throw new Error('INSUFFICIENT_VRAM');
    }
    try {
      return await this.prepare(session, options, false);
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
      ...baseSniper, ...options, specs, explicitSpecs: callerExplicitSpecs, mode, sniperMode: mode,
    });
    this.sniping = this.sniper.start(config, signal);
    return this.sniping;
  }

  acquire = async (options, signal) => {
    if (this.stoppingAll) throw new Error('Emergency shutdown in progress');
    if (options.sessionId) return this.session(options.sessionId);
    const ready = this.state.sessions.find(s => s.status === 'ready' && !this.isActive(s.id) &&
      !this.auth.get(s.accountId).frozen && (!options.accountId || options.accountId === s.accountId) &&
      (options.specs?.length ? options.specs.some(tok => specMatchesSession(tok, s)) :
        !options.accelerator || specMatchesSession(options.accelerator, s)) &&
      (!options.highMem || s.highMem) && (s.hardware?.vramTotalMb ?? 0) >= (options.minVramGb ?? 0) * 1024);
    if (options.reuse !== false && ready) return ready;
    const session = await this.startSniper(options, signal);
    try { return await this.prepare(session, options, true); }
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
      this.assignments = this.assignments.filter(a => a.accountId !== accountId);
      for (const {endpoint, accelerator, machineShape, variant} of remaining) {
        this.assignments.push({accountId, endpoint, accelerator, machineShape, variant});
      }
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
      this.save();
      this.emit('drive_mounted', {sessionId, auto:true});
    } else {
      session.drive = {mounted:false, needsAuth:true, path:'/content/drive'};
      this.save();
    }
    return session.drive;
  }

  mount(session) {
    const {id:sessionId,accountId,endpoint} = session;
    if (session.drive?.mounted || session.hardware?.driveMounted) {
      session.drive = {mounted:true, path:'/content/drive'};
      this.save();
      return Promise.resolve(session.drive);
    }
    if (this.mounting.has(sessionId)) return this.mounting.get(sessionId).initial;
    const task = {};
    let pollTimer = null;
    const clearPoll = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };
    const consent = new Promise(resolve => { task.notify = resolve; });
    const onConsent = (challenge, signal) => new Promise((resolve, reject) => {
      const finish = () => { clearPoll(); resolve(); };
      const abort = err => { clearPoll(); reject(err); };
      task.resume = finish;
      task.reject = abort;
      task.challenge = {sessionId, ...challenge};
      signal.addEventListener('abort', () => abort(signal.reason), {once:true});
      // Automatically poll Google's dryrun propagation every 2.5s while waiting for browser consent
      // so the moment the user clicks Allow in Chrome, mounting completes with zero second click!
      let checking = false;
      pollTimer = setInterval(async () => {
        if (checking || !this.mounting.has(sessionId)) return;
        checking = true;
        try {
          const probe = await this.client(accountId).propagate(endpoint, true);
          if (probe?.success) finish();
        } catch {} finally { checking = false; }
      }, 2500);
      pollTimer.unref?.();
      this.emit('drive_consent', task.challenge);
      task.notify({mounted:false, ...task.challenge});
    });
    task.done = this.kernel(session).mountGoogleDrive({
      email:this.auth.get(accountId).email,
      propagate:dryrun => this.client(accountId).propagate(endpoint, dryrun), onConsent
    }).then(async result => {
      if (result.error) throw new Error(result.error.evalue);
      session.drive = {mounted:true, path:'/content/drive'};
      if (session.hardware) session.hardware.driveMounted = true;
      this.save();
      this.emit('drive_mounted', {sessionId});
      await task.afterMount?.();
      return session.drive;
    }).finally(() => {
      clearPoll();
      this.mounting.delete(sessionId);
    });
    task.initial = Promise.race([consent, task.done]);
    this.mounting.set(sessionId, task);
    return task.initial;
  }

  completeDrive(sessionId, msgId) {
    const task = this.mounting.get(sessionId);
    if (!task?.resume || (msgId && task.challenge.msgId !== msgId)) throw new Error('No pending Drive consent');
    task.resume();
    return task.done;
  }
}
