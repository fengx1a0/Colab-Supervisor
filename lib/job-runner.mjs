import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ProgressParser, recordCalibration } from './progress-parser.mjs';
import { isSessionPinned } from './keepalive.mjs';
import { effectiveMinVramGb } from './sniper.mjs';
import { injectedEnv } from './vault.mjs';
import { markPreScrubbed, scrubObject, scrubSecrets, secretRevision } from './redact.mjs';

function deepFreeze(v) {
  if (!v || typeof v !== 'object' || Object.isFrozen(v)) return v;
  Object.freeze(v);
  if (Array.isArray(v)) {
    for (const item of v) deepFreeze(item);
  } else {
    for (const val of Object.values(v)) deepFreeze(val);
  }
  return v;
}

const terminal = job => ['completed', 'failed', 'cancelled'].includes(job.status);
const unauthorized = e => e.status === 401 || e.status === 403;
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const message = e => scrubSecrets(e.message ?? String(e)).slice(0, 1000);

// Only the bootstrap runs on the Jupyter kernel. The detached monitor owns the log,
// process group and exit file, so none of these depend on a live WebSocket.
const monitor = String.raw`
import json, os, re, subprocess, sys
from pathlib import Path
d = Path(sys.argv[1])
status = 125
try:
    config = json.load(sys.stdin)
    env = dict(os.environ, PYTHONUNBUFFERED='1')
    env.update(config['env'])
    secrets = sorted(set(part.encode() for k, v in config['env'].items()
                         for part in v.splitlines() if part and k != 'HF_HUB_ENABLE_HF_TRANSFER'),
                     key=len, reverse=True)
    def redact(chunk):
        for value in secrets:
            chunk = chunk.replace(value, b'***')
        chunk = re.sub(rb'hf_[a-zA-Z0-9]{20,}|ya29\.[a-zA-Z0-9_-]+', b'***', chunk)
        return re.sub(rb'((?:https?|socks5)://)[^\s/@]+@', rb'\1***:***@', chunk)
    with open(d/'train.log', 'wb', buffering=0) as log:
        child = subprocess.Popen(['/bin/bash', str(d/'run.sh')], env=env, cwd=config['cwd'],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        child.stdin.write(config['command'].encode() + b'\n')
        child.stdin.close()
        pending = b''
        discard = False
        while True:
            buf = os.read(child.stdout.fileno(), 65536)
            if not buf:
                break
            if discard:
                boundary = re.search(rb'[\r\n]', buf)
                if not boundary:
                    continue
                discard = False
                buf = buf[boundary.end():]
            pending += buf
            end = max(pending.rfind(b'\n'), pending.rfind(b'\r')) + 1
            if end:
                log.write(redact(pending[:end]))
                pending = pending[end:]
            if len(pending) > 1048576:
                log.write(b'[oversized line omitted]\n')
                pending = b''
                discard = True
        log.write(redact(pending))
        status = child.wait()
finally:
    (d/'exit.tmp').write_text(str(status))
    (d/'exit.tmp').replace(d/'exit_code')
`;

const launch = String.raw`
d.mkdir(mode=0o700, parents=True, exist_ok=False)
(d/'run.sh').write_text('#!/bin/bash\nexec /bin/bash -s\n')
(d/'run.sh').chmod(0o700)
proc = subprocess.Popen([sys.executable, '-c', p.pop('monitor'), str(d)],
                        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        start_new_session=True)
(d/'pid').write_text(str(proc.pid))
proc.stdin.write(json.dumps(p).encode())
proc.stdin.close()
print(json.dumps(dict(pid=proc.pid)))
`;

const checkPid = `
pid = int((d/'pid').read_text()) if (d/'pid').exists() else None
alive = False
if pid and pid > 1:
    try:
        alive = os.getpgid(pid) == pid
        if alive and Path('/proc').exists():
            alive = str(d).encode() in Path('/proc', str(pid), 'cmdline').read_bytes().split(b'\\0')
    except (ProcessLookupError, FileNotFoundError):
        alive = False
`;
const tail = checkPid + String.raw`
exit_code = int((d/'exit_code').read_text()) if (d/'exit_code').exists() else None
data, offset, more = b'', p['offset'], False
if (d/'train.log').exists():
    with open(d/'train.log', 'rb') as log:
        log.seek(offset)
        data = log.read(2097152)
        if exit_code is None or log.peek(1):
            end = max(data.rfind(b'\n'), data.rfind(b'\r')) + 1
            data = data[:end]
        offset += len(data)
        more = bool(data and offset < os.fstat(log.fileno()).st_size)
hw = None
if p.get('probeHw') and exit_code is None:
    hw = {'cpuCount': os.cpu_count()}
    try:
        import time
        def _stat():
            vals = [int(x) for x in open('/proc/stat').readline().split()[1:9]]
            return sum(vals), vals[3] + (vals[4] if len(vals) > 4 else 0)
        t1, i1 = _stat()
        time.sleep(0.12)
        t2, i2 = _stat()
        if t2 > t1:
            hw['cpuUtilPct'] = max(0, min(100, round((t2 - t1 - (i2 - i1)) * 100 / (t2 - t1))))
    except Exception:
        pass
    try:
        mem = {k.rstrip(':'): int(v[0]) for k, *v in (s.split() for s in open('/proc/meminfo'))}
        hw['ramTotalMb'] = mem['MemTotal'] // 1024
        hw['ramUsedMb'] = (mem['MemTotal'] - mem['MemAvailable']) // 1024
    except Exception:
        pass
    try:
        import shutil
        dk = shutil.disk_usage('/content')
        hw['diskTotalGb'] = dk.total / 2**30
        hw['diskUsedGb'] = dk.used / 2**30
        hw['driveMounted'] = bool(os.path.isdir('/content/drive/MyDrive') or os.path.ismount('/content/drive'))
    except Exception:
        pass
    try:
        fields = 'name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw'
        line = subprocess.check_output(['nvidia-smi', '--query-gpu='+fields, '--format=csv,noheader,nounits'],
                                       stderr=subprocess.DEVNULL, text=True, timeout=2.0).splitlines()[0]
        parts = [v.strip() for v in line.split(',')]
        hw['gpuName'] = parts[0]
        hw['vramTotalMb'] = int(float(parts[1]))
        hw['vramUsedMb'] = int(float(parts[2]))
        hw['gpuUtilPct'] = int(float(parts[3]))
        hw['gpuTempC'] = int(float(parts[4]))
        if len(parts) > 5 and parts[5] not in ('[N/A]', 'N/A', ''):
            hw['gpuPowerW'] = round(float(parts[5]), 1)
    except Exception:
        pass
print(json.dumps(dict(data=base64.b64encode(data).decode(), offset=offset, exitCode=exit_code,
                      more=more, alive=alive, pid=pid, hardware=hw or None)))
`;

const terminate = checkPid + `
if alive and not (d/'exit_code').exists():
    import signal, time
    try:
        os.killpg(pid, signal.SIGTERM)
        time.sleep(1)
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
`;

const install = `
import shutil
args = p['packages']
if p.get('requirements'):
    args.extend(['-r', p['requirements']])
if not shutil.which('uv') or subprocess.call(['uv', 'pip', 'install', '--system', *args]):
    subprocess.check_call([sys.executable, '-m', 'pip', 'install', *args])
`;

async function runRemote(kernel, action, body, params, signal) {
  const data = Buffer.from(JSON.stringify(params)).toString('base64');
  const code = `# colab-supervisor:${action}
def _colab_supervisor_job():
    import base64, json, os, subprocess, sys
    from pathlib import Path
    p = json.loads(base64.b64decode('${data}'))
    d = Path('/tmp/colab_supervisor_jobs') / p.get('id', '')
${body.trim().split('\n').map(line => '    ' + line).join('\n')}
try:
    _colab_supervisor_job()
finally:
    del _colab_supervisor_job`;
  const result = await kernel.execute(code, {
    signal, store_history: false, silent: false, raw: true,
    timeoutMs: action === 'install' ? 1800000 : 30000,
  });
  if (result.error) {
    const detail = action === 'launch' ? '' : ': ' + (result.error.evalue ?? result.error);
    throw Object.assign(new Error(action + ' failed' + detail), { remote: true });
  }
  if (action === 'install' || action === 'cancel') return scrubObject(result);
  try { return JSON.parse(result.text.trim().split('\n').at(-1)); }
  catch { throw new Error('Missing remote ' + action + ' response'); }
}

export async function installPackages(kernel, files, { packages = [], requirementsPath, signal }) {
  if (!Array.isArray(packages) || packages.some(p => typeof p !== 'string' || !p)) {
    throw new Error('packages must be an array of package names');
  }
  if (!packages.length && !requirementsPath) throw new Error('Provide packages or requirementsPath');
  let requirements = requirementsPath;
  if (requirements && !requirements.startsWith('/content/')) {
    requirements = '/content/requirements-' + randomUUID() + '.txt';
    await files.upload(requirementsPath, requirements);
  }
  return runRemote(kernel, 'install', install, { packages, requirements }, signal);
}

function makeJob(options) {
  const { command, scriptPath, args = [], downloadPaths = [], uploadPaths = [] } = options;
  if (!(typeof command === 'string' && command.trim()) && !(typeof scriptPath === 'string' && scriptPath)) {
    throw new Error('Provide a command or scriptPath');
  }
  if (command && Buffer.byteLength(command) > 4095) throw new Error('Use scriptPath for long commands');
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('Invalid script arguments');
  for (const pairs of [downloadPaths, uploadPaths]) {
    if (!Array.isArray(pairs) || pairs.some(pair => !pair?.localPath || !pair.remotePath)) {
      throw new Error('Expected localPath and remotePath for file transfers');
    }
  }
  const id = randomUUID();
  const pinRequested = Boolean(options.pinKeepAlive || Number(options.holdMinutes) > 0);
  const autoStopDefaulted = options.autoStop === undefined;
  const autoStop = autoStopDefaulted ? !pinRequested : Boolean(options.autoStop);
  const steps = ['acquire', 'prepare', 'train', ...(downloadPaths.length ? ['download'] : []),
    ...(autoStop ? ['stop'] : [])];
  return {
    id, jobId: id, name: scrubSecrets(options.name ?? (scriptPath ? basename(scriptPath) : id)),
    status: 'queued', createdAt: Date.now(), estimatedMinutes: Number(options.estimatedMinutes) || null,
    progress: 0, lossHistory: [], logTail: '', offset: 0,
    downloadPaths: downloadPaths.map(({ localPath, remotePath }) => ({ localPath, remotePath })),
    autoStop, autoStopDefaulted, stopOnFailure: !!options.stopOnFailure,
    downloadOnFailure: !!options.downloadOnFailure,
    reusedSession: Boolean(options.sessionId || options.reusedSession),
    spec: {
      ...(typeof command === 'string' && command.trim() ? { command: scrubSecrets(command.trim()) } : {}),
      ...(typeof scriptPath === 'string' && scriptPath ? { scriptPath } : {}),
      ...(Array.isArray(args) && args.length ? { args: args.map(a => scrubSecrets(a)) } : {}),
      ...(options.cwd ? { cwd: scrubSecrets(options.cwd) } : {}),
      ...(Array.isArray(options.packages) && options.packages.length ? { packages: [...options.packages] } : {}),
      ...(options.requirementsPath ? { requirementsPath: options.requirementsPath } : {}),
      ...(uploadPaths.length ? { uploadPaths: uploadPaths.map(({ localPath, remotePath }) => ({ localPath, remotePath })) } : {}),
      ...(downloadPaths.length ? { downloadPaths: downloadPaths.map(({ localPath, remotePath }) => ({ localPath, remotePath })) } : {}),
      ...(Array.isArray(options.secretKeys) ? { secretKeys: [...options.secretKeys] } : {}),
    },
    steps: steps.map(name => ({ name, status: 'pending' })),
  };
}

export class JobRunner {
  #workers = new Map();
  #scrubCache = new WeakMap();
  #closed = false;

  constructor({ jobs = [], acquire, getSession, stop, kernel, files, refresh, onSessionIdle, emit = () => {}, save = () => {}, pollMs = 5000 }) {
    Object.assign(this, { jobs, acquire, getSession, stop, kernel, files, refresh, onSessionIdle, emit, save, pollMs });
  }

  async #withProxy(session, signal, operation) {
    signal?.throwIfAborted();
    if (session.tokenExpiresAt && session.tokenExpiresAt - Date.now() < 900_000) {
      await this.refresh?.(session);
      signal?.throwIfAborted();
    }
    try { return await operation(); }
    catch (e) {
      if (!unauthorized(e) || !this.refresh) throw e;
      signal?.throwIfAborted();
      await this.refresh(session);
      signal?.throwIfAborted();
      // Refresh replaces the runtime, so the callback must construct fresh clients.
      return operation();
    }
  }

  #find(id) {
    const job = this.jobs.find(j => j.id === id);
    if (!job) throw new Error('Unknown job');
    return job;
  }

  #scrubJob(job, rev = secretRevision()) {
    const isDone = terminal(job);
    let stamp;
    if (isDone) {
      stamp = `${rev}|1|${job.status}|${job.updatedAt || 0}|${job.offset || 0}|${job.logTail?.length || 0}|${job.endedAt || 0}|${job.sessionStoppedAt || 0}|${job.stopResult ? 1 : 0}|${job.heartbeatAt || 0}|${job.error || ''}`;
    } else {
      const stepsKey = Array.isArray(job.steps)
        ? job.steps.map(s => `${s.name}:${s.status}:${s.startedAt || 0}:${s.endedAt || 0}`).join(',')
        : '';
      const hw = job.hardware;
      const hwKey = hw
        ? `${hw.gpuName || ''}:${hw.vramTotalMb || 0}:${hw.vramUsedMb || 0}:${hw.gpuUtilPct || 0}:${hw.cpuUtilPct || 0}:${hw.ramUsedMb || 0}:${hw.diskUsedGb || 0}:${hw.gpuTempC || 0}:${hw.gpuPowerW || 0}:${hw.driveMounted ? 1 : 0}`
        : '';
      stamp = `${rev}|0|${job.status}|${job.sessionId || ''}|${job.updatedAt || 0}|${job.offset || 0}|${job.logTail?.length || 0}|${job.progress || 0}|${job.endedAt || 0}|${job.startedAt || 0}|${job.sessionStoppedAt || 0}|${job.stopResult ? 1 : 0}|${job.heartbeatAt || 0}|${job.pid || 0}|${job.autoStop ? 1 : 0}|${job.retainedForDebug ? 1 : 0}|${job.cancelRequested ? 1 : 0}|${job.connectionError || ''}|${job.error || ''}|${stepsKey}|${hwKey}`;
    }
    const hit = this.#scrubCache.get(job);
    if (hit && hit.stamp === stamp) return hit.value;
    const value = markPreScrubbed(deepFreeze(scrubObject(job)), rev);
    this.#scrubCache.set(job, { stamp, value });
    return value;
  }

  list() {
    const rev = secretRevision();
    return this.jobs.map(job => this.#scrubJob(job, rev));
  }
  get(id) { return this.#scrubJob(this.#find(id)); }
  logs(id) {
    const { logTail, offset } = this.get(id);
    return { jobId: id, logTail, offset };
  }

  activeFor(sessionId) { return this.jobs.find(j => j.sessionId === sessionId && !terminal(j)); }

  isActive(sessionId) { return Boolean(this.activeFor(sessionId)); }

  hasActiveJobs() { return this.jobs.some(j => !terminal(j)); }

  update(id, {autoStop}) {
    const job = this.#find(id);
    if (terminal(job) || job.cancelRequested || job.status === 'stopping') throw new Error('Job is no longer editable');
    if (typeof autoStop !== 'boolean') throw new Error('autoStop must be boolean');
    if (autoStop !== job.autoStop) {
      job.autoStop = autoStop;
      job.steps = job.steps.filter(step => step.name !== 'stop');
      if (autoStop) job.steps.push({name:'stop', status:'pending'});
      this.#notify(job);
    }
    return this.get(id);
  }

  async enforceLimit(minutes, now = Date.now()) {
    if (!(minutes > 0)) return;
    const overdue = this.jobs.filter(job => job.status === 'running' && job.startedAt &&
      !job.cancelRequested && now - job.startedAt >= minutes * 60000);
    await Promise.all(overdue.map(job => {
      job.cancelReason = 'Training exceeded ' + minutes + ' minutes';
      return this.cancel(job.id, { stopRuntime: job.autoStop });
    }));
  }

  remove(id) {
    const job = this.#find(id);
    if (!terminal(job)) throw new Error('Cannot remove an active job');
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.save();
    return { removed: true };
  }

  #trimArchived(maxArchived = 50) {
    const removable = this.jobs.filter(j => terminal(j) && (!j.sessionId || !this.getSession?.(j.sessionId)));
    if (removable.length <= maxArchived) return;
    const drop = new Set(removable.slice(0, removable.length - maxArchived));
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      if (drop.has(this.jobs[i])) this.jobs.splice(i, 1);
    }
  }

  submitTrainingJob(options) {
    if (this.#closed) throw new Error('Runner closed');
    if (options.sessionId && this.isActive(options.sessionId)) throw new Error('Session already has an active job');
    const runOpts = { ...options };
    const job = makeJob(runOpts);
    this.jobs.push(job);
    this.#trimArchived();
    this.save();
    this.#start(job, runOpts);
    return this.get(job.id);
  }

  resume() {
    for (const job of this.jobs) {
      if (!terminal(job) && !this.#workers.has(job.id)) {
        if (job.cancelRequested && !job.autoStop) {
          job.status = 'cancelled';
          job.endedAt = Date.now();
          this.save();
          continue;
        }
        this.#start(job);
      }
    }
  }

  #start(job, options) {
    const control = new AbortController();
    const task = this.#run(job, options, control.signal)
      .catch(err => {
        job.status = 'failed';
        job.error = message(err);
        job.failureKind ??= 'process_exit';
        this.emit('job_failed', {
          jobId: job.id, name: job.name, attempt: job.attempt || 1,
          sessionId: job.sessionId || null,
          accelerator: job.hardware?.gpuName || job.accelerator || null,
          error: job.error, exitCode: job.exitCode ?? null,
          retainedForDebug: Boolean(job.retainedForDebug),
          failureKind: job.failureKind,
        });
      })
      .finally(() => this.#workers.delete(job.id));
    this.#workers.set(job.id, { control, task });
  }

  async cancel(id, { stopRuntime = false } = {}) {
    const job = this.#find(id);
    const worker = this.#workers.get(id);
    if (worker && !terminal(job) && job.status !== 'stopping') {
      job.cancelRequested = true;
      if (stopRuntime) job.stopOnCancel = true;
      this.save();
      worker.control.abort();
    }
    if (worker) await worker.task;
    return this.get(id);
  }

  close() {
    this.#closed = true;
    const workers = [...this.#workers.values()];
    for (const { control } of workers) control.abort();
    return Promise.allSettled(workers.map(w => w.task));
  }

  #emitted = new Map();

  #notify(job, force = true) {
    const now = Date.now();
    job.updatedAt = now;
    this.save();
    const prev = this.#emitted.get(job.id);
    const bucket = Math.floor((job.progress || 0) * 5);
    if (!force && prev && prev.status === job.status && bucket <= prev.bucket && now - prev.at < 120_000) return;
    this.#emitted.set(job.id, { status: job.status, bucket, at: now });
    this.emit('job_status', { jobId: job.id, status: job.status, progress: job.progress, autoEta: job.autoEta });
  }

  async #phase(job, name, status, fn) {
    const step = job.steps.find(s => s.name === name);
    if (step.status === 'completed') return;
    job.status = status;
    step.status = 'running';
    step.startedAt ??= Date.now();
    this.#notify(job);
    try {
      await fn();
      step.status = 'completed';
    } catch (e) {
      if (this.#closed) throw e;
      step.status = job.cancelRequested ? 'cancelled' : 'failed';
      throw e;
    } finally {
      if (step.status !== 'running') step.endedAt = Date.now();
    }
  }

  async #prepare(job, session, options, signal) {
    job.hardware = session.hardware ?? await this.#withProxy(session, signal, () =>
      this.kernel(session).probeRuntimeHardware());
    const isFallbackStep = options.sniperMode === 'fallback' && Array.isArray(options.specs) &&
      options.specs[0] && session.accelerator && options.specs[0] !== session.accelerator;
    const sessionSpecToken = session.accelerator === 'A100' && !session.highMem &&
      (job.hardware?.vramTotalMb ?? 0) < 70 * 1024 &&
      (options.specs?.includes('A100_40G') || options.accelerator === 'A100_40G')
        ? 'A100_40G'
        : session.accelerator;
    const reqVramGb = effectiveMinVramGb(sessionSpecToken, options.minVramGb, isFallbackStep);
    const measuredVramMb = Number(job.hardware?.vramTotalMb) || 0;
    const vramTooSmall = reqVramGb > 0 && (
      measuredVramMb > 0
        ? measuredVramMb < reqVramGb * 1024
        : ((options.specs?.includes('A100_80G') || options.accelerator === 'A100_80G') && !session.highMem)
    );
    if (vramTooSmall) {
      throw Object.assign(new Error('Runtime does not meet minimum VRAM'), { insufficientVram: true });
    }
    const upload = (local, remote) => this.#withProxy(session, signal, () => {
      const client = this.files(session);
      client.signal = signal;
      return client.upload(local, remote);
    });
    for (const { localPath, remotePath } of options.uploadPaths ?? []) await upload(localPath, remotePath);
    if (options.scriptPath) {
      const remote = '/content/' + basename(options.scriptPath);
      await upload(options.scriptPath, remote);
      options.command = ['python3', '-u', quote(remote), ...(options.args ?? []).map(quote)].join(' ');
    }
    if (options.packages?.length || options.requirementsPath) {
      await this.#withProxy(session, signal, () =>
        installPackages(this.kernel(session), this.files(session), { ...options, signal }));
    }
    job.calibrationKey = createHash('sha256').update(JSON.stringify([
      options.command, session.accelerator, job.hardware?.gpuName,
    ])).digest('hex');
  }

  async #monitor(job, session, signal) {
    const parser = new ProgressParser({
      startedAt: job.startedAt, estimatedMinutes: job.estimatedMinutes,
      calibrationKey: job.calibrationKey, state: job,
    });
    let missing = 0, retries = 0;
    let pending = Buffer.alloc(0);
    for (;;) {
      signal.throwIfAborted();
      if (!this.getSession(session.id)) throw new Error('Runtime no longer active');
      let packet;
      const shouldProbeHw = Boolean(session.hardware) && (Date.now() - (session._lastHwProbeAt || 0) >= 10_000);
      try {
        packet = await this.#withProxy(session, signal, () => runRemote(this.kernel(session), 'tail', tail, {
          id: job.id, offset: job.offset + pending.length, ...(shouldProbeHw ? { probeHw: true } : {}),
        }, signal));
        if (shouldProbeHw) session._lastHwProbeAt = Date.now();
        if (packet.hardware && typeof packet.hardware === 'object' && session.hardware) {
          Object.assign(session.hardware, packet.hardware);
          if (packet.hardware.driveMounted) session.drive = { mounted: true, path: '/content/drive' };
          job.hardware = session.hardware;
          this.save();
        }
        delete job.connectionError;
        retries = 0;
      } catch (e) {
        signal.throwIfAborted();
        if (unauthorized(e)) throw e;
        // Reconnect using the same committed byte offset; never restart a possibly-running command.
        job.connectionError = message(e);
        this.#notify(job);
        await sleep(Math.min(this.pollMs * 2 ** Math.min(retries++, 5), 60000), null, { signal });
        continue;
      }
      job.pid ??= packet.pid;
      if (packet.alive === false && packet.exitCode == null && ++missing >= 3) {
        throw new Error('Detached process disappeared without an exit code');
      }
      if (packet.alive) missing = 0;
      // Commit only complete records. A token, line or UTF-8 sequence split across
      // reads must not reach job state, and can be replayed after a daemon restart.
      const bytes = Buffer.concat([pending, Buffer.from(packet.data, 'base64')]);
      const end = packet.exitCode != null && !packet.more ? bytes.length :
        Math.max(bytes.lastIndexOf(10), bytes.lastIndexOf(13)) + 1;
      pending = Buffer.from(bytes.subarray(end));
      if (pending.length > 2097152) throw new Error('Oversized remote log record');
      const text = scrubSecrets(bytes.toString('utf8', 0, end));
      if (text) {
        parser.push(text + '\n');
        job.offset = packet.offset - pending.length;
        job.logTail = (job.logTail + text).slice(-32768);
        Object.assign(job, parser.state, parser.snapshot(Date.now(), job.steps));
        this.#notify(job, false);
      } else if (packet.exitCode != null) {
        Object.assign(job, parser.snapshot(Date.now(), job.steps));
      }
      if (packet.more) continue;
      if (packet.exitCode != null) {
        job.exitCode = packet.exitCode;
        if (job.exitCode !== 0) throw new Error('Training exited with code ' + job.exitCode);
        job.progress = 1;
        recordCalibration(job.calibrationKey, (Date.now() - job.startedAt) / 1000);
        return;
      }
      await sleep(this.pollMs, null, { signal });
    }
  }

  async #run(job, options, signal) {
    let session = job.sessionId && this.getSession(job.sessionId);
    let vramRejected = false;
    let failureKind = null;
    try {
      if (job.cancelRequested) throw new Error('Cancelled');
      if (options) {
        try {
          await this.#phase(job, 'acquire', 'acquiring', async () => {
            const acquired = await this.acquire(options, signal);
            if (!acquired?.id || this.isActive(acquired.id)) throw new Error('Session unavailable or already in use');
            session = acquired;
            job.sessionId = session.id;
            job.accountId = session.accountId;
            job.accelerator = session.accelerator;
            job.endpoint = session.endpoint;
            job.sessionCreatedAt = session.createdAt;
            job.attempt = this.jobs.filter(j => j.sessionId === session.id).length;
            job.reusedSession = Boolean(job.reusedSession || options._reusedSession || job.attempt > 1);
          });
        } catch (e) {
          if (!job.cancelRequested) failureKind = 'acquire_failed';
          throw e;
        }
        signal.throwIfAborted();
        try {
          await this.#phase(job, 'prepare', 'preparing', () => this.#prepare(job, session, options, signal));
        } catch (e) {
          if (!job.cancelRequested) failureKind = 'prepare_error';
          throw e;
        }
      } else if (!session || !job.startedAt) {
        failureKind = 'runtime_lost';
        throw new Error('Interrupted before training started or session no longer available');
      }
      signal.throwIfAborted();
      try {
        await this.#phase(job, 'train', 'running', async () => {
          if (!job.startedAt) {
            const env = injectedEnv(options.secretKeys);
            job.injectedKeys = Object.keys(env);
            job.startedAt = Date.now();
            this.save();
            await this.#withProxy(session, signal, async () => {
              try {
                const result = await runRemote(this.kernel(session), 'launch', launch, {
                  id: job.id, env, command: options.command, cwd: options.cwd || '/content', monitor,
                }, signal);
                job.pid = result.pid;
              } catch (e) {
                if (unauthorized(e) || e.remote || signal.aborted) throw e;
                job.connectionError = message(e);
              }
            });
            this.#notify(job);
          }
          await this.#monitor(job, session, signal);
        });
      } catch (e) {
        if (!job.cancelRequested) {
          if (job.exitCode != null && job.exitCode !== 0) failureKind = 'process_exit';
          else if (!session || !this.getSession(session.id) || unauthorized(e) ||
                   /no longer active|disappeared|no longer available/i.test(e?.message || '')) {
            failureKind = 'runtime_lost';
          } else {
            failureKind = 'process_exit';
          }
        }
        throw e;
      }
    } catch (e) {
      if (this.#closed) return;
      if (e?.insufficientVram) vramRejected = true;
      job.error = job.cancelReason ?? message(e);
    }
    if (this.#closed) return;
    if (session && !this.getSession(session.id)) {
      session = undefined;
      if (job.error && !job.cancelRequested && !failureKind) failureKind = 'runtime_lost';
    }
    if (job.cancelRequested && session && job.startedAt && job.exitCode == null) {
      try { await this.#withProxy(session, null, () => runRemote(this.kernel(session), 'cancel', terminate, { id: job.id })); }
      catch (e) { job.cancelError = message(e); }
    }
    if (session && job.downloadPaths.length && !job.cancelRequested && (!job.error || (job.downloadOnFailure && Boolean(job.startedAt)))) {
      try {
        await this.#phase(job, 'download', 'downloading', async () => {
          for (const { remotePath, localPath } of job.downloadPaths) {
            await this.#withProxy(session, signal, () => {
              const client = this.files(session);
              client.signal = signal;
              return client.download(remotePath, localPath);
            });
          }
        });
      } catch (e) {
        job.error ??= message(e);
        job.downloadError = message(e);
        failureKind ??= 'pull_error';
      }
    }
    if (this.#closed) return;
    // Never destroy a valid acquired runtime on training/prepare/download failure, debug cancel,
    // or an explicitly pinned keepalive runtime (unless autoStop=true was explicitly passed).
    const pinnedNow = Boolean(session && isSessionPinned(session));
    const effectiveAutoStop = Boolean(job.autoStop && !(job.autoStopDefaulted && pinnedNow));
    const shouldStop = Boolean(session) && (
      vramRejected ||
      (effectiveAutoStop && (
        (!job.error && !job.cancelRequested) ||
        (Boolean(job.error) && !job.cancelRequested && Boolean(job.stopOnFailure)) ||
        (Boolean(job.cancelRequested) && Boolean(job.stopOnCancel))
      ))
    );
    if (shouldStop) {
      try {
        await this.#phase(job, 'stop', 'stopping', async () => {
          job.stopResult = await this.stop(session.id);
          if (!job.stopResult?.verifiedClean) throw new Error('Could not verify runtime shutdown');
        });
      } catch (e) {
        job.error ??= message(e);
        job.stopError = message(e);
        failureKind ??= 'runtime_lost';
      }
    } else if (session) {
      if (job.error || job.cancelRequested) {
        job.retainedForDebug = true;
        const stopStep = job.steps.find(s => s.name === 'stop');
        if (stopStep && stopStep.status === 'pending') stopStep.status = 'retained';
      }
      this.onSessionIdle?.(session);
    }
    for (const step of job.steps) if (step.status === 'pending') step.status = 'skipped';
    const isCancelled = Boolean(job.cancelRequested && !job.stopError);
    if (isCancelled && !job.cancelReason) delete job.error;
    job.status = isCancelled ? 'cancelled' : job.error ? 'failed' : 'completed';
    if (job.status === 'failed') job.failureKind = failureKind || 'process_exit';
    else delete job.failureKind;
    job.endedAt = Date.now();
    job.autoEta = { tier: 1, source: job.status, remainingSeconds: 0, estimatedEndAt: job.endedAt };
    this.#trimArchived();
    this.#notify(job);
    const hwAccel = job.hardware?.gpuName || job.accelerator || session?.accelerator || null;
    this.emit('job_' + job.status, {
      jobId: job.id,
      name: job.name,
      attempt: job.attempt || 1,
      sessionId: job.sessionId || null,
      accelerator: hwAccel,
      error: job.error || null,
      exitCode: job.exitCode ?? null,
      stopResult: job.stopResult,
      retainedForDebug: Boolean(job.retainedForDebug),
      failureKind: job.status === 'failed' ? job.failureKind : null,
    });
  }
}
