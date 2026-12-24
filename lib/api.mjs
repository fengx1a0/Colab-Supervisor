import { readFile } from 'node:fs/promises';
import { buildColabWebUrl } from './colab-client.mjs';
import { scrubObject, scrubSecrets } from './redact.mjs';
import { writeJson } from './storage.mjs';
import { reconcileSessionHardware, validateSettings } from './supervisor.mjs';
import { applySessionPin, isSessionPinned } from './keepalive.mjs';
import { testConnectivity } from './proxy-transport.mjs';
import { installPackages } from './job-runner.mjs';
import { assertSafePaths } from './local-paths.mjs';
import { deleteSecret, listMasked, upsertSecret, verifyHf } from './vault.mjs';

export const readOnly = new Set([
  'health', 'overview', 'panel/snapshot', 'accounts/list', 'runtimes/web-url', 'sniper/status', 'jobs/list',
  'jobs/get', 'jobs/logs', 'console/history', 'console/output', 'files/list', 'vault/list-masked', 'settings/get',
  'wait', 'inbox'
]);

function consoleOutput(s, runId) {
  const live = s.consoleRuns.get(runId) ?? [];
  const outputs = [];
  let budget = 2 * 1024 * 1024;
  for (let i = live.length - 1; i >= 0 && outputs.length < 128; i--) {
    let output = scrubObject(live[i]);
    if (output.output_type === 'stream') output.text = output.text.slice(-131072);
    budget -= Buffer.byteLength(JSON.stringify(output));
    if (budget < 0) break;
    outputs.unshift(output);
  }
  return {outputs};
}

async function consoleExec(s, p) {
  if (p.runId == null) return execute(s, p);
  if (typeof p.runId !== 'string' || !p.runId || p.runId.length > 128) throw new Error('Invalid console run ID');
  if (s.consoleRuns.has(p.runId)) throw new Error('Console run already in progress');
  if (s.consoleRuns.size >= 8) throw new Error('Too many concurrent console streams');
  const liveOutputs = [];
  s.consoleRuns.set(p.runId, liveOutputs);
  try { return await execute(s, p, liveOutputs); }
  finally { s.consoleRuns.delete(p.runId); }
}

async function execute(s, p, liveOutputs) {
  const code = p.filePath ? await readFile(p.filePath, 'utf8') :
    p.bash ? '%%bash\n' + p.bash : p.code;
  if (typeof code !== 'string' || !code.trim()) throw new Error('Expected Python code, filePath or bash');
  const targetAccountId = !p.sessionId ? s.auth.get(p.accountId).id : undefined;
  const session = p.autoCreate && !p.sessionId && !s.state.sessions.some(x => x.accountId === targetAccountId) ?
    await s.create(p) : s.session(p.sessionId, targetAccountId);
  if (p.pinKeepAlive !== undefined || p.holdMinutes !== undefined) {
    applySessionPin(session, p);
    s.save();
  }
  const sessionId = session.id;
  s.ackStaleSessionFailures?.(sessionId);
  let result;
  try {
    result = await s.operation(session, async () => {
      const injectedKeys = await s.inject(session, p.secretKeys);
      session.kernelState = 'busy';
      let output;
      try {
        output = await s.kernel(session).execute(code, {timeoutMs:p.timeoutMs, savePlots:!!p.savePlots, liveOutputs});
      } finally { session.kernelState = output ? 'idle' : 'unknown'; }
      const record = {sessionId, ts:Date.now(), code:scrubSecrets(code).slice(0,8192),
        text:output.text.slice(-8192), error:output.error?.ename};
      s.state.history.push(record);
      s.state.history = s.state.history.slice(-s.settings.historyLimit);
      s.emit('console_executed', {sessionId, error:record.error});
      return {sessionId, injectedKeys, ...output};
    });
    return result;
  } finally {
    if (p.autoStop) {
      const verification = await stop(s, sessionId);
      if (result) result.stopResult = verification;
    }
  }
}

async function stop(s, id) {
  const session = s.session(id);
  if (s.runner.isActive(session.id)) throw new Error('Cancel the active training job before stopping its runtime');
  return s.stop(session.id);
}

async function startSniper(s, p) {
  const running = s.startSniper(p).then(async session => {
    if (p.autoClaim) {
      await s.operation(session, () => s.prepare(session, p, false));
      s.emit('sniper_claimed', {sessionId:session.id});
    } else if (p.mountDrive !== false) {
      await s.operation(session, () => s.autoMountIfAuthorized(session)).catch(() => {});
    }
  }).catch(e => {
    if (s.sniper.state.status === 'won') {
      s.sniper.state.claimError = scrubSecrets(e.message);
      s.emit('sniper_failed', {error:e.message});
    }
  });
  if (p.waitSec > 0) {
    let timer;
    try {
      await Promise.race([running, new Promise(resolve => {
        timer = setTimeout(resolve, Math.min(3600, p.waitSec) * 1000);
      })]);
    } finally { clearTimeout(timer); }
  }
  return s.sniper.state;
}

export async function api(s, route, p, signal) {
  assertSafePaths(p);
  const accountId = p.accountId ?? p.id;
  const jobId = p.jobId ?? p.id;
  const sessionId = p.sessionId ?? p.endpoint;
  const session = () => s.session(sessionId);
  const use = fn => {
    const target = session();
    return s.operation(target, () => fn(target));
  };
  switch (route) {
    case 'overview': return s.overview(p);
    case 'panel/snapshot': {
      const [ov, proxyActive] = await Promise.all([s.overview({ ...p, includeJobs: false }), s.isProxyActive()]);
      return {
        ...ov,
        settings: s.settings,
        vault: listMasked(),
        jobs: s.runner.list(),
        proxyActive,
      };
    }
    case 'accounts/list': return s.auth.list();
    case 'accounts/import-colab-cli':
    case 'accounts/oauth-complete': {
      const account = await (route.endsWith('complete') ? s.auth.completeAuthFlow(p) : s.auth.importColabCli(p));
      delete s.errors.import;
      s.lastSync = 0;
      s.emit('account_connected', {accountId:account.id});
      return account;
    }
    case 'accounts/oauth-start': return s.auth.startAuthFlow(p);
    case 'accounts/switch': {
      const acct = s.auth.switch(accountId);
      s.lastSync = 0;
      await s.refreshAccount(acct.id).catch(() => {});
      return s.auth.list().find(a => a.id === acct.id) ?? acct;
    }
    case 'accounts/freeze': return s.auth.update(accountId, {frozen:p.frozen ?? true});
    case 'accounts/unfreeze': return s.auth.update(accountId, {frozen:false});
    case 'accounts/rename':
    case 'accounts/update':
    case 'accounts/update-billing': return s.auth.update(accountId, p);
    case 'accounts/delete': {
      if (s.state.sessions.some(x => x.accountId === accountId) || s.sniper.state.status === 'running') {
        throw new Error('Stop runtimes and sniper before deleting account');
      }
      return s.auth.delete(accountId);
    }

    case 'runtimes/create': return s.create(p);
    case 'runtimes/adopt': return s.adopt(p);
    case 'runtimes/inject-vault': {
      if (s.stoppingAll) throw new Error('Emergency shutdown in progress');
      if (sessionId != null && (typeof sessionId !== 'string' || !sessionId.trim())) {
        throw new Error('Invalid session ID');
      }
      const targets = sessionId ? [session()] : s.state.sessions.filter(target =>
        target.status === 'ready' && !s.stopping.has(target.id));
      const results = await Promise.all(targets.map(target => s.operation(target, async () => {
        if (target.status !== 'ready') throw new Error('Runtime is not ready');
        const keys = await s.inject(target, p.secretKeys);
        target.injectedKeys = [...new Set([...(target.injectedKeys ?? []), ...keys])];
        return keys;
      })));
      return {injectedSessions:results.filter(keys => keys.length).length, keys:[...new Set(results.flat())]};
    }
    case 'runtimes/probe': return use(async target => {
      const hardware = await s.kernel(target).probeRuntimeHardware();
      target.hardware = hardware;
      if (hardware?.driveMounted) target.drive = {mounted:true, path:'/content/drive'};
      reconcileSessionHardware(target);
      delete target.probeError;
      return hardware;
    });
    case 'runtimes/keepalive-toggle': {
      const target = session();
      applySessionPin(target, p);
      s.save();
      return target;
    }
    case 'runtimes/stop':
      if (p.endpoint && !s.find(p.endpoint) && p.accountId) {
        const result = await s.client(p.accountId).stopAndVerify(p.endpoint);
        if (result.verifiedClean) s.assignments = s.assignments.filter(a =>
          a.accountId !== p.accountId || a.endpoint !== p.endpoint);
        return result;
      }
      return stop(s, sessionId);
    case 'runtimes/stop-all': return s.stopAll(p.accountId, p.force ?? true);
    case 'runtimes/web-url': return {url:buildColabWebUrl(session().endpoint)};
    case 'runtimes/mount-drive': return use(target => s.mount(target, {refreshUrl:Boolean(p.refreshUrl)}));
    case 'runtimes/complete-drive': return s.completeDrive(session().id, p.msgId);
    case 'runtimes/cancel-drive': return s.cancelDrive(session().id);

    case 'sniper/start': return startSniper(s, p);
    case 'sniper/status': return s.sniper.state;
    case 'sniper/stop':
      s.sniper.stop();
      await s.sniping?.catch(() => {});
      return s.sniper.state;
    case 'sniper/dismiss':
      return s.dismissSniper(p);

    case 'jobs/submit': {
      const resolvedSessionId = p.sessionId ? session().id : undefined;
      if (resolvedSessionId) s.ackStaleSessionFailures?.(resolvedSessionId);
      return s.runner.submitTrainingJob({...p, sessionId:resolvedSessionId});
    }
    case 'jobs/list': return s.runner.list();
    case 'jobs/get': return s.runner.get(jobId);
    case 'jobs/logs': return s.runner.logs(jobId);
    case 'jobs/ping': {
      const job = s.state.jobs.find(j => j.id === jobId);
      if (!job) throw new Error('Unknown job');
      job.heartbeatAt = Date.now();
      s.save();
      return s.runner.get(jobId);
    }
    case 'jobs/cancel': return s.runner.cancel(jobId, {stopRuntime:Boolean(p.stopRuntime)});
    case 'jobs/update': return s.runner.update(jobId, p);
    case 'jobs/remove': return s.runner.remove(jobId);

    case 'console/exec': return consoleExec(s, p);
    case 'console/output': return consoleOutput(s, p.runId);
    case 'console/interrupt': return use(target => s.kernel(target).interrupt());
    case 'console/restart-kernel': return use(target => s.kernel(target).restart());
    case 'console/shutdown-kernel': return use(target => s.kernel(target).shutdown());
    case 'console/history': return s.state.history.filter(r => !sessionId || r.sessionId === sessionId);
    case 'console/clear-history':
      s.state.history = s.state.history.filter(r => sessionId && r.sessionId !== sessionId);
      s.save();
      return {cleared:true};
    case 'console/run-notebook': return use(async target => {
      await s.inject(target, p.secretKeys);
      return s.kernel(target).runNotebook(p.inputPath, p.outputPath, {timeoutMs:p.timeoutMs, savePlots:p.savePlots});
    });
    case 'console/install-packages': return use(target => installPackages(s.kernel(target), s.files(target), p));

    case 'files/list': return use(target => s.files(target).list(p.remotePath || '/content'));
    case 'files/upload': return use(target => s.files(target).upload(p.localPath, p.remotePath));
    case 'files/download': return use(target => s.files(target).download(p.remotePath, p.localPath));
    case 'files/delete': return use(target => s.files(target).delete(p.remotePath));

    case 'vault/list-masked': return listMasked();
    case 'vault/upsert': return upsertSecret(p);
    case 'vault/verify-hf': return verifyHf(p.id, s.settings);
    case 'vault/delete': return deleteSecret(p.id);
    case 'settings/get': return s.settings;
    case 'settings/update': {
      const settings = validateSettings(s.settings, p);
      writeJson('settings.json', settings);
      Object.assign(s.settings, settings);
      s.invalidateProxyCache?.();
      s.state.history = s.state.history.slice(-settings.historyLimit);
      s.save();
      s.emit('settings_updated', {});
      return s.settings;
    }
    case 'settings/test-proxy': return testConnectivity(validateSettings(s.settings, p));
    case 'wait': {
      s.notePanelVisibility?.(p.panelVisible);
      if (p.panelVisible === true) {
        const visGen = s.panelVisibilityGen ?? 0;
        s.activePanelWaiters = (s.activePanelWaiters || 0) + 1;
        try {
          const res = await s.events.wait(p, signal);
          if (!signal?.aborted && (s.panelVisibilityGen ?? 0) === visGen && s.lastPanelVisibleAt > 0) {
            s.notePanelVisibility?.(true);
          }
          return res;
        } finally {
          s.activePanelWaiters = Math.max(0, (s.activePanelWaiters || 1) - 1);
          if (signal?.aborted && s.activePanelWaiters === 0 && (s.panelVisibilityGen ?? 0) === visGen) {
            s.notePanelVisibility?.(false);
          }
        }
      }
      return s.events.wait(p, signal);
    }
    case 'inbox': {
      const drained = s.events.drain(p.peek);
      if (!p.peek) return drained;
      const idleSessions = !s.runner.hasActiveJobs() && s.sniper.state.status !== 'running'
        ? s.state.sessions.filter(x => !isSessionPinned(x)).map(x => {
            const lastJob = s.state.jobs.findLast(j => j.sessionId === x.id);
            return {
              id:x.id, accelerator:x.accelerator, endpoint:x.endpoint,
              pinKeepAlive:Boolean(x.pinKeepAlive),
              lastActivityAt:x.lastActivityAt || x.createdAt || 0,
              lastJobStatus:lastJob?.status ?? null,
            };
          })
        : [];
      return {...drained, idleSessions};
    }
    default: throw Object.assign(new Error('Unknown Colab endpoint'), {status:404});
  }
}
