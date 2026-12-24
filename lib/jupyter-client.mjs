import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import timers from 'node:timers/promises';
import { dataDir } from './storage.mjs';
import { scrubSecrets, scrubObject } from './redact.mjs';
import { colabFetch, openWebSocket } from './proxy-transport.mjs';

export function runtimeUrl({ url, token }, suffix, params = {}) {
  const target = new URL(url.replace(/\/+$/, '') + suffix);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw Error('Invalid runtime URL');
  }
  target.search = new URLSearchParams({ 'colab-runtime-proxy-token': token, authuser: '0', ...params });
  return target;
}

function headers({ token }) {
  return {
    'X-Colab-Client-Agent': 'colab-cli',
    'X-Colab-Runtime-Proxy-Token': token,
    Authorization: 'Bearer ' + token,
  };
}

export async function runtimeRequest(runtime, proxyConfig, suffix, { method = 'GET', body, params, signal } = {}) {
  const url = runtimeUrl(runtime, suffix, params);
  const res = await colabFetch(url, {
    method, signal, redirect: 'error',
    headers: { ...headers(runtime), Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body != null ? JSON.stringify(body) : method === 'POST' ? '{}' : undefined,
  }, proxyConfig);
  if (!res.ok) {
    await res.body?.cancel();
    throw Object.assign(Error('Runtime ' + method + ' failed: HTTP ' + res.status), { status: res.status });
  }
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); }
  catch { throw Error('Invalid JSON from runtime'); }
}

export function encodeMessage({ buffers = [], ...message }) {
  const json = JSON.stringify(message);
  if (!buffers.length) return json;
  const parts = [Buffer.from(json), ...buffers.map(buf => Buffer.from(buf))];
  const offsets = Buffer.alloc(4 * (parts.length + 1));
  offsets.writeUInt32BE(parts.length);
  let offset = offsets.length;
  parts.forEach((buf, i) => {
    offsets.writeUInt32BE(offset, 4 * (i + 1));
    offset += buf.length;
  });
  return Buffer.concat([offsets, ...parts]);
}

export function decodeMessage(data) {
  if (typeof data === 'string') return JSON.parse(data);
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (bytes.length < 8) throw Error('Truncated Jupyter binary header');
  const count = bytes.readUInt32BE();
  if (count < 1 || count > 65536 || 4 * (count + 1) > bytes.length ||
      bytes.readUInt32BE(4) !== 4 * (count + 1)) throw Error('Invalid Jupyter buffer count');
  const parts = [];
  for (let i = 1; i <= count; i++) {
    const start = bytes.readUInt32BE(i * 4);
    const end = i === count ? bytes.length : bytes.readUInt32BE((i + 1) * 4);
    if (end < start || end > bytes.length) throw Error('Invalid Jupyter buffer offset');
    parts.push(bytes.subarray(start, end));
  }
  return { ...JSON.parse(parts.shift().toString('utf8')), buffers: parts };
}

function message(session, msg_type, content, channel = 'shell', parent_header = {}) {
  const header = {
    msg_id: randomUUID(), username: 'colab', session, date: new Date().toISOString(), msg_type, version: '5.3',
  };
  return { header, parent_header, metadata: {}, content, channel };
}

const asText = data => Array.isArray(data) ? data.join('') : data ?? '';
const asError = ({ ename, evalue, traceback }) => ({ output_type: 'error', ename, evalue, traceback: traceback || [] });

async function collectPlots(outputs, save) {
  const plots = [];
  for (const output of outputs) {
    for (const mimeType of ['image/png', 'image/jpeg']) {
      const content = asText(output.data?.[mimeType]);
      if (!content) continue;
      const bytes = Buffer.from(content, 'base64');
      const entry = { mimeType, size: bytes.length };
      if (save) {
        const dir = path.join(dataDir(), 'plots');
        await mkdir(dir, { mode: 0o700, recursive: true });
        entry.path = path.join(dir, randomUUID() + (mimeType === 'image/png' ? '.png' : '.jpg'));
        await writeFile(entry.path, bytes, { mode: 0o600, flag: 'wx' });
      }
      plots.push(entry);
    }
  }
  return plots;
}

const warmupDelays = [1200, 2500];
async function warmup(open, signal) {
  for (let attempt = 0; ; ++attempt) {
    signal?.throwIfAborted();
    try { return await open(); }
    catch (error) {
      const transient = [502, 503, 504].includes(error.status) ||
        ['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code ?? error.code);
      if (!transient || attempt >= warmupDelays.length) throw error;
      await timers.setTimeout(warmupDelays[attempt], undefined, { signal });
    }
  }
}

// A short-lived connection per request lets interrupts and other independent
// clients run without sharing a message queue or leaking old proxy credentials.
const opening = new Map();
export class JupyterClient {
  constructor(runtime, proxyConfig) {
    this.runtime = runtime;
    this.proxyConfig = proxyConfig;
  }

  rest(suffix, options) {
    return runtimeRequest(this.runtime, this.proxyConfig, '/api/kernels' + suffix, options);
  }

  listKernels(signal) { return this.rest('', { signal }); }

  async kernel(signal) {
    const key = this.runtime.url;
    if (!opening.has(key)) {
      // Re-list after an ambiguous create failure to avoid starting a second kernel.
      const pending = warmup(async () => {
        const kernels = await this.listKernels(signal);
        return kernels.find(k => k.name === 'python3') ||
          this.rest('', { method: 'POST', body: { name: 'python3' }, signal });
      }, signal);
      opening.set(key, pending.finally(() => opening.delete(key)));
    }
    return opening.get(key);
  }

  async lifecycle(action, kernelId) {
    const id = kernelId || (await this.listKernels()).find(k => k.name === 'python3')?.id;
    if (!id) throw Error('No running Python kernel');
    const suffix = '/' + encodeURIComponent(id) + (action ? '/' + action : '');
    const kernel = await this.rest(suffix, { method: action ? 'POST' : 'DELETE' });
    return kernel || { kernelId: id, ok: true };
  }

  interrupt(id) { return this.lifecycle('interrupt', id); }
  restart(id) { return this.lifecycle('restart', id); }
  shutdown(id) { return this.lifecycle('', id); }

  async execute(code, options = {}) {
    const {
      silent = false, store_history = !silent, allow_stdin = false, timeoutMs = 300000,
      onColabRequest, savePlots = false, extraSecrets = [],
    } = options;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const { id } = await this.kernel(signal);
    signal.throwIfAborted();
    const session = randomUUID();
    const url = runtimeUrl(this.runtime, '/api/kernels/' + encodeURIComponent(id) + '/channels', { session_id: session });
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = await warmup(() => openWebSocket(url, {
      headers: headers(this.runtime), proxyConfig: this.proxyConfig, signal,
    }), signal);
    const request = message(session, 'execute_request', {
      code, silent, store_history, user_expressions: {}, allow_stdin, stop_on_error: true,
    });
    // The daemon can snapshot this same bounded, coalesced stream while the
    // request is in flight. Only scrubbed snapshots leave the process.
    const outputs = options.liveOutputs ?? [];
    let idle = false, reply, failure, pendingClear = false, total = 0;
    const push = output => {
      if (pendingClear) outputs.length = 0;
      pendingClear = false;
      const last = outputs.at(-1);
      if (output.output_type === 'stream' && last?.output_type === 'stream' && last.name === output.name) {
        last.text += output.text;
      } else outputs.push(output);
    };
    try {
      signal.throwIfAborted();
      socket.send(encodeMessage(request));
      for await (const data of socket) {
        const msg = decodeMessage(data);
        const driveRequest = msg.header?.msg_type === 'colab_request' && !msg.parent_header?.msg_id;
        if (!driveRequest && msg.parent_header?.msg_id !== request.header.msg_id) continue;
        const { header, channel, content } = msg;
        const kind = header.msg_type;
        if (kind === 'status' && channel === 'iopub' && content.execution_state === 'idle') idle = true;
        if (kind === 'execute_reply' && channel === 'shell') reply = content;
        if (kind === 'colab_request' && allow_stdin && onColabRequest) {
          const value = await onColabRequest(msg, signal);
          signal.throwIfAborted();
          socket.send(encodeMessage(message(session, 'input_reply', { value }, 'stdin', header)));
        }
        if (channel === 'iopub') {
          total += Buffer.byteLength(data);
          if (total > 64 * 1024 ** 2) throw Error('Kernel output limit exceeded (64 MiB)');
          if (kind === 'clear_output') {
            pendingClear = Boolean(content.wait);
            if (!pendingClear) outputs.length = 0;
          } else if (kind === 'stream') {
            push({ output_type: kind, name: content.name, text: asText(content.text) });
          } else if (kind === 'execute_result' || kind === 'display_data') {
            const output = { output_type: kind, data: content.data, metadata: content.metadata || {} };
            if (kind === 'execute_result') output.execution_count = content.execution_count;
            push(output);
          } else if (kind === 'error') {
            failure = asError(content);
            push(failure);
          }
        }
        if (idle && reply) break;
      }
    } finally {
      socket.close();
    }
    if (!idle || !reply) throw Error('Kernel disconnected before execution finished');
    if (reply.status !== 'ok' && !failure) {
      failure = asError({ ename: 'ExecutionError', evalue: reply.status, ...reply });
      push(failure);
    }
    const secrets = [this.runtime.token, ...extraSecrets];
    // Internal transport payloads (base64 chunks and tail offsets) are not
    // console output. Omit output history and never skip redaction on errors.
    if (options.raw && !failure) {
      return { text: outputs.map(o => o.text || '').join(''), error: null };
    }
    const clean = scrubObject(outputs, secrets);
    const text = clean.map(o => o.text ?? asText(o.data?.['text/plain'])).join('');
    return {
      kernelId: id, executionCount: reply.execution_count ?? null,
      outputs: clean, text: scrubSecrets(text, secrets), plots: await collectPlots(clean, savePlots),
      error: failure ? scrubObject(failure, secrets) : null,
    };
  }

  async runNotebook(inputPath, outputPath, options = {}) {
    if (!/\.ipynb$/i.test(inputPath)) throw Error('Expected an .ipynb file');
    const notebook = JSON.parse(await readFile(inputPath, 'utf8'));
    const cells = notebook.cells.filter(cell => cell.cell_type === 'code');
    let executed = 0, error = null;
    for (const cell of cells) {
      cell.execution_count = null;
      cell.outputs = [];
      if (error) continue;
      const result = await this.execute(asText(cell.source), options);
      cell.execution_count = result.executionCount;
      cell.outputs = result.outputs;
      error = result.error;
      executed++;
    }
    outputPath ||= inputPath.replace(/\.ipynb$/i, '_output.ipynb');
    const temp = outputPath + '.' + randomUUID() + '.tmp';
    try {
      await mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify(notebook, null, 1), { flag: 'wx', mode: 0o600 });
      await rename(temp, outputPath);
    } finally { await rm(temp, { force: true }); }
    return { outputPath, executed, error };
  }

  async probeRuntimeHardware() {
    const result = await this.execute(hardwareScript, { silent: false, store_history: false, timeoutMs: 45_000 });
    if (result.error) throw Error(result.error.evalue);
    return JSON.parse(result.text.trim().split('\n').at(-1));
  }

  async mountGoogleDrive({ propagate, email, onConsent, silentOnly = false, onNeedsAuth, alreadyPropagated = false }) {
    let skippedForAuth = false;
    const result = await this.execute("from google.colab import drive\ndrive.mount('/content/drive')", {
      allow_stdin: true, store_history: false, timeoutMs: 600000,
      onColabRequest: async ({ content, header, metadata }, signal) => {
        if (content.request?.authType !== 'dfs_ephemeral') throw Error('Unsupported Colab credential request');
        const msgId = metadata?.colab_msg_id ?? content.colab_msg_id ?? content.request?.colab_msg_id ?? header.msg_id;
        if (!alreadyPropagated) {
          const data = await propagate(true);
          if (!data.success) {
            if (!data.unauthorized_redirect_uri) throw Error('Drive authorization required');
            const target = new URL(data.unauthorized_redirect_uri);
            if (target.protocol !== 'https:') throw Error('Invalid Drive consent URL');
            target.searchParams.set('login_hint', email);
            if (silentOnly) {
              skippedForAuth = true;
              onNeedsAuth?.({ consentUrl: target.href, msgId });
              return { type: 'colab_reply', colab_msg_id: msgId };
            }
            if (!onConsent) throw Error('Drive authorization required');
            await onConsent({ consentUrl: target.href, msgId }, signal);
          }
        }
        const done = await propagate(false);
        if (done?.success === false || done?.unauthorized_redirect_uri) throw Error('Drive credential propagation failed');
        return { type: 'colab_reply', colab_msg_id: msgId };
      },
    });
    return { ...result, skippedForAuth };
  }
}

// Read PyTorch's version constants without importing the package or initializing CUDA.
const hardwareScript = String.raw`# colab-supervisor:hardware
def _colab_supervisor_probe():
    import ast, importlib.util, json, os, pathlib, shutil, subprocess, sys, time
    mem = {k.rstrip(':'): int(v[0]) for k, *v in (s.split() for s in open('/proc/meminfo'))}
    disk = shutil.disk_usage('/content')
    cpu_pct = None
    try:
        def _stat():
            vals = [int(x) for x in open('/proc/stat').readline().split()[1:9]]
            return sum(vals), vals[3] + (vals[4] if len(vals) > 4 else 0)
        t1, i1 = _stat()
        time.sleep(0.12)
        t2, i2 = _stat()
        if t2 > t1:
            cpu_pct = max(0, min(100, round((t2 - t1 - (i2 - i1)) * 100 / (t2 - t1))))
    except OSError:
        pass
    data = dict(cpuCount=os.cpu_count(), cpuUtilPct=cpu_pct, pythonVersion=sys.version.split()[0],
                ramTotalMb=mem['MemTotal']//1024, ramUsedMb=(mem['MemTotal']-mem['MemAvailable'])//1024,
                diskTotalGb=disk.total/2**30, diskUsedGb=disk.used/2**30, gpuName=None,
                driveMounted=bool(os.path.isdir('/content/drive/MyDrive') or os.path.ismount('/content/drive')),
                vramTotalMb=0, vramUsedMb=0, gpuUtilPct=None, gpuTempC=None, torchVersion=None, cudaVersion=None)
    try:
        def _num(val):
            s = str(val or '').strip()
            if not s or 'N/A' in s.upper() or 'NOT SUPPORTED' in s.upper():
                return None
            try:
                return int(round(float(s)))
            except (ValueError, TypeError):
                return None
        fields = 'name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw'
        line = subprocess.check_output(['nvidia-smi', '--query-gpu='+fields, '--format=csv,noheader,nounits'],
                                       stderr=subprocess.DEVNULL, text=True, timeout=10.0).splitlines()[0]
        parts = [v.strip() for v in line.split(',')]
        if parts and parts[0]:
            data['gpuName'] = parts[0]
        v_tot = _num(parts[1]) if len(parts) > 1 else None
        v_used = _num(parts[2]) if len(parts) > 2 else None
        g_util = _num(parts[3]) if len(parts) > 3 else None
        g_temp = _num(parts[4]) if len(parts) > 4 else None
        if v_tot is not None:
            data['vramTotalMb'] = v_tot
        if v_used is not None:
            data['vramUsedMb'] = v_used
        if g_util is not None:
            data['gpuUtilPct'] = g_util
        if g_temp is not None:
            data['gpuTempC'] = g_temp
        if len(parts) > 5 and parts[5] and 'N/A' not in parts[5].upper():
            try:
                data['gpuPowerW'] = round(float(parts[5]), 1)
            except ValueError:
                pass
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        pass
    try:
        version = pathlib.Path(importlib.util.find_spec('torch').origin).with_name('version.py')
        for node in ast.parse(version.read_text()).body:
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                key = getattr(node.target if isinstance(node, ast.AnnAssign) else node.targets[0], 'id', '')
                if key in ('__version__', 'cuda') and isinstance(node.value, ast.Constant):
                    data['torchVersion' if key == '__version__' else 'cudaVersion'] = node.value.value
    except (OSError, AttributeError, ValueError, SyntaxError, TypeError):
        pass
    print(json.dumps(data))
_colab_supervisor_probe()
del _colab_supervisor_probe`;
