#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { bridgeCall } from './bridge-client.mjs';
import { scrubObject } from './redact.mjs';

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const string = description => ({ type: 'string', minLength: 1, description });
const choice = (...values) => ({ type: 'string', enum: values });
const array = items => ({ type: 'array', items });
const number = (minimum = 0, maximum) => ({ type: 'number', minimum, maximum });
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const flag = { type: 'boolean' };
const accelerator = choice('CPU', 'T4', 'L4', 'G4', 'A100', 'A100_80G', 'A100_40G', 'H100', 'V5E1', 'V6E1');
const accountId = string('Colab account ID from colab_status.');
const sessionId = string('Runtime session ID from colab_status.');
const jobId = string('Training job ID from colab_job_run.');
const secretKeys = { ...array(string('Environment key')), description: 'Vault key names only. Never supply secret values.' };
const localPath = string('Absolute path on the local machine.');
const remotePath = string('Path inside /content on the VM.');
const transfers = array(object({ localPath, remotePath }, ['localPath', 'remotePath']));
const install = { packages: array(string('Package spec')), requirementsPath: string('Local or remote requirements.txt.') };
const desc = (schema, description) => ({ ...schema, description });
const pinKeepAlive = desc(flag, 'Pin persistent idle keepalive on this single VM so it is exempt from the global 1-hour (60m) unattended auto-release until explicitly unpinned or stopped.');
const holdMinutes = desc(number(0), 'Optional idle hold duration in minutes for this VM (e.g. 240 for 4 hours); omit or 0 when pinKeepAlive=true for indefinite hold.');
const hardware = { accountId, accelerator, highMem: flag, minVramGb: number(0, 1024), keepAlive: flag, pinKeepAlive, holdMinutes };
const prepare = { ...install, secretKeys, mountDrive: flag };
const startup = { ...prepare, name:string('Runtime name'), cwd:remotePath, startupCode:string('Startup Python on the VM.') };
const mode = choice('strict', 'fallback');
const race = {
  ...hardware,
  specs: {
    ...array(accelerator), minItems: 1,
    description: 'Ordered accelerator tiers. Omit to use default two-stage chain: [H100, A100_80G, G4] concurrent (15m) -> A100_40G -> [V6E1] -> L4 -> T4 -> [V5E1] (10m each).',
  },
  multiAccountRace: desc(flag, 'Race across all unfrozen accounts in parallel.'),
  includeTpu: desc(flag, 'Explicitly include (true) or exclude (false) TPU v6e-1/v5e-1 in the fallback queue. Omit for automatic task-based decision.'),
  tpuPolicy: desc(choice('auto', 'include', 'exclude'), 'TPU fallback queue policy: "auto" (default, inspects task script/command/packages), "include", or "exclude".'),
  topTierMinutes: desc(number(0.001), 'Wait duration in MINUTES (accepts any positive number, e.g. 15, 60, 120) for Stage 1 concurrent H100 + A100_80G + G4 race (or strict single-card queue). Defaults to 15.'),
  fallbackStepMinutes: desc(number(0.001), 'Wait duration in MINUTES (accepts any positive number, e.g. 10, 30, 60) for each Stage 2 sequential fallback tier (A100_40G -> [V6E1] -> L4 -> T4 -> [V5E1]). Defaults to 10.'),
  maxWaitMinutes: desc(number(0.001), 'Optional total wall-clock wait cap in MINUTES. Omit to auto-sum Stage 1 + Stage 2 durations.'),
  pollIntervalSec: desc(number(0.25, 300), 'Sub-second probe cadence on HTTP 503 in seconds. Defaults to 0.5 (500-900ms jittered).'),
  staggerMs: desc(number(0, 5000), 'Worker launch stagger in milliseconds. Defaults to 150.'),
  singleSpecWorkers: { ...number(1, 8), type: 'integer', description: 'Concurrent workers per accelerator card (1..8) across both concurrent top-tier racing and single-tier stages. Defaults to 2.' },
  mode: desc(mode, '"fallback" (default two-stage race + fallback) or "strict" (single card only, no fallback).'),
  sniperMode: desc(mode, '"fallback" (default two-stage race + fallback) or "strict" (single card only, no fallback).'),
  maxWaitSec: desc(number(0.1), 'Legacy total wait cap in seconds (prefer topTierMinutes / fallbackStepMinutes).'),
  perSpecWaitSec: desc(number(0.1), 'Legacy Stage 1 wait in seconds (prefer topTierMinutes).'),
  fallbackStepWaitSec: desc(number(0.1), 'Legacy Stage 2 step wait in seconds (prefer fallbackStepMinutes).'),
};
const consoleOptions = { sessionId, timeoutMs: number(1, 2_147_483_647), savePlots: flag, secretKeys };
const batch = object({
  id: string('Grant ID'), grantedAt: string('ISO date'), expiresAt: string('ISO date; defaults to 90 days after grant'),
  amountCu: number(), note: { type: 'string' },
}, ['grantedAt', 'amountCu']);

// Tool names and routes are allowlisted independently of the bridge's broader UI API.
const registry = new Map();
function tool(name, description, route, properties = {}, required = []) {
  registry.set(name, { descriptor: { name, description, inputSchema: object(properties, required) }, route });
}

tool('colab_status', 'Inspect accounts, CU balance, burn, FIFO expiry, runtime telemetry, watchdog, jobs and sniper.',
  'overview', { localOnly: flag, force: flag, accelerator, highMem: flag });
tool('colab_account_switch', 'List accounts, switch active account, freeze/unfreeze an account, import Colab CLI login, or update CU billing.',
  p => {
    const action = p.action ?? (p.accountId ? 'switch' : 'list');
    if (action === 'list') return 'accounts/list';
    if (action === 'import' || action === 'import_colab_cli') return 'accounts/import-colab-cli';
    if (!p.accountId) throw Error('Provide accountId');
    if (action === 'freeze' || action === 'unfreeze' || action === 'switch') return 'accounts/' + action;
    return 'accounts/update-billing';
  }, {
    action: choice('list', 'switch', 'freeze', 'unfreeze', 'import', 'import_colab_cli', 'update-billing', 'update_billing'),
    accountId, alias: string('Display alias'), billingDay: { ...number(1, 31), type: 'integer' },
    monthlyGrantCu: number(), customBatches: array(batch),
  });
tool('colab_runtime_create', 'Allocate and prepare a billed VM, or adopt an existing assignment without allocating or running startup code.',
  p => p.adoptEndpoint ? 'runtimes/adopt' : 'runtimes/create',
  { ...hardware, ...startup, adoptEndpoint: string('Existing endpoint from colab_status watchdogStatus.orphans.') });
tool('colab_sniper_start', 'Queue a strict spec or ordered fallback specs; optionally race unfrozen accounts and prepare the winner.',
  'sniper/start', { ...race, ...startup, mode, waitSec: number(0, 3600), autoClaim: flag });
tool('colab_sniper_status', 'Inspect current spec, attempts, next retry, logs and winner.', 'sniper/status');
tool('colab_sniper_stop', 'Stop the allocation race and release late assignments.', 'sniper/stop');
tool('colab_job_run', 'Acquire or reuse a VM (default: H100+A100_80G+G4 15m race -> A100_40G/[V6E1]/L4/T4/[V5E1] 10m fallback), upload, install, train detached and pull artifacts. autoStop defaults to true (stops ONLY on successful completion; failed jobs automatically retain the VM for debugging, code edits and re-runs without wasting sniping time).',
  p => {
    if (Boolean(p.scriptPath) === Boolean(p.command)) throw Error('Provide exactly one of scriptPath or command');
    return 'jobs/submit';
  }, {
    ...race, ...prepare, sessionId, reuse: desc(flag, 'Reuse an idle matching session if available (defaults to true so debug/retry runs reuse the already-acquired VM).'),
    sniperMode: desc(mode, '"fallback" (default two-stage race + fallback) or "strict" (single card only, no fallback).'),
    name: string('Job name'),
    command: string('Remote shell command; use vault names instead of inline secrets.'),
    scriptPath: string('Local Python training script.'), args: array({ type: 'string' }), cwd: remotePath,
    uploadPaths: transfers, downloadPaths: transfers, downloadOnFailure: flag,
    estimatedMinutes: number(),
    autoStop: desc(flag, 'Automatically stop and verify 0 CU/hr shutdown ONLY when the training job succeeds (exitCode 0). Defaults to true. On failure, the VM is retained for debugging and code fixes.'),
    stopOnFailure: desc(flag, 'Also destroy the VM if the job fails. Defaults to false — NEVER set true during normal training so failed runs keep the acquired GPU for debugging and code fixes.'),
  });
tool('colab_job_status', 'Get progress, automatic ETA, loss summary, steps and scrubbed log tail. Omit jobId to list.',
  p => p.jobId ? 'jobs/get' : 'jobs/list', { jobId });
tool('colab_job_cancel', 'Cancel a detached training process on the VM while keeping the VM alive by default (stopRuntime=false) for debugging and re-submission.', 'jobs/cancel', {
  jobId,
  stopRuntime: desc(flag, 'Also release/destroy the VM after killing the training process. Defaults to false (keep false when cancelling to fix bugs/hyperparameters; set true only if abandoning the entire training task).'),
}, ['jobId']);
tool('colab_wait', 'Block for events since the last cursor; optionally filter by job or sniper. Reuse the returned cursor.',
  'wait', { cursor: string('instanceId:sequence'), jobId, sniper: flag, includeVerbose: flag, timeoutSec: number(0, 3600), stallSec: number() });
tool('colab_inbox', 'Drain critical notifications, or peek without marking them read.', 'inbox', { peek: flag });
tool('colab_exec', 'Run Python, !shell code, a local .py file or Bash in a persistent kernel for interactive work or debugging. Never set autoStop=true while debugging or before the overall training task finishes.',
  p => {
    if ([p.code, p.filePath, p.bash].filter(Boolean).length !== 1) throw Error('Provide exactly one of code, filePath or bash');
    return 'console/exec';
  }, {
    ...hardware, ...consoleOptions, code: string('Python or !shell code.'), filePath: localPath,
    bash: string('Bash command'), autoCreate: flag,
    autoStop: desc(flag, 'Stop the VM after this single exec. Defaults to false — keep false during debugging, setup, and until all training finishes.'),
  });
tool('colab_notebook_run', 'Run a local notebook in order and write the output notebook; stop on the first cell error.',
  'console/run-notebook', { ...consoleOptions, inputPath: localPath, outputPath: localPath }, ['inputPath']);
tool('colab_install', 'Install packages or requirements via uv with pip fallback.', p => {
  if (!p.packages?.length && !p.requirementsPath) throw Error('Provide packages or requirementsPath');
  return 'console/install-packages';
}, { sessionId, ...install });
tool('colab_files', 'List, upload, download or delete files and directories under /content.', p => {
  const action = p.action ?? 'list';
  if (action !== 'list' && !p.remotePath) throw Error('Provide remotePath');
  if (['upload', 'download'].includes(action) && !p.localPath) throw Error('Provide localPath');
  return 'files/' + action;
}, { action: choice('list', 'upload', 'download', 'delete'), sessionId, localPath, remotePath });
tool('colab_kernel', 'Probe hardware, lock/unlock per-VM persistent keepalive (action="keepalive", exempting a single idle VM from the default 1h auto-release without altering global settings), interrupt execution, or restart the kernel.',
  p => ({
    probe: 'runtimes/probe',
    interrupt: 'console/interrupt',
    restart: 'console/restart-kernel',
    keepalive: 'runtimes/keepalive-toggle',
  })[p.action ?? 'probe'],
  {
    action: choice('probe', 'interrupt', 'restart', 'keepalive'),
    sessionId,
    pinKeepAlive,
    holdMinutes,
    enabled: desc(flag, 'Enable or disable 4-minute keepalive pulses on this VM.'),
  });
tool('colab_mount_drive', 'Mount Google Drive at /content/drive on a VM (Google Colab scopes DriveFS grants per VM endpoint: mounts silently if this VM is already authorized, or returns a per-VM browser consent URL without blocking the Python kernel). Pass complete=true after user approval or cancel=true to dismiss.',
  p => p.cancel ? 'runtimes/cancel-drive' : (p.complete ? 'runtimes/complete-drive' : 'runtimes/mount-drive'),
  { sessionId, complete: flag, cancel: flag, msgId: string('Consent challenge ID.') });
tool('colab_runtime_stop', 'Stop and release a billed VM ONLY after the overall training task has succeeded and finished (or when the user explicitly aborts the entire task). NEVER call this on a failed run that needs debugging or code fixes.', p => {
  if (Boolean(p.sessionId) === Boolean(p.all)) throw Error('Specify sessionId or all=true');
  return p.all ? 'runtimes/stop-all' : 'runtimes/stop';
}, { sessionId, accountId, all: flag, force: flag });
tool('colab_web_url', 'Attach the Colab web UI to an existing VM without allocating another VM.', 'runtimes/web-url', { sessionId });

function valid(schema, value) {
  if (schema.enum) return schema.enum.includes(value);
  switch (schema.type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        schema.required.every(k => Object.hasOwn(value, k)) &&
        Object.entries(value).every(([k, v]) => Object.hasOwn(schema.properties, k) && valid(schema.properties[k], v));
    case 'array': return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.every(v => valid(schema.items, v));
    case 'number':
    case 'integer':
      return Number.isFinite(value) && (schema.type !== 'integer' || Number.isInteger(value)) &&
        value >= schema.minimum && value <= (schema.maximum ?? Infinity);
    case 'string': return typeof value === 'string' && value.trim().length >= (schema.minLength ?? 0);
    case 'boolean': return typeof value === 'boolean';
    default: return false;
  }
}

function summarize(job) {
  if (Array.isArray(job)) return job.map(summarize);
  if (!Array.isArray(job?.lossHistory)) return job;
  const { lossHistory, logTail, ...rest } = job;
  return {
    ...rest, logTail: logTail?.slice(-4096), lossHistory: lossHistory.slice(-10),
    lossHistorySummary: { points: lossHistory.length, first: lossHistory[0], latest: lossHistory.at(-1) },
  };
}

function failure(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export async function handleRequest(request, call = bridgeCall) {
  const { id, method, params = {} } = request ?? {};
  if (request?.jsonrpc !== '2.0' || typeof method !== 'string' ||
      (id != null && !['string', 'number'].includes(typeof id))) return failure(null, -32600, 'Invalid Request');
  if (id === undefined) return;
  const ok = result => ({ jsonrpc: '2.0', id, result });
  if (!params || typeof params !== 'object' || Array.isArray(params)) return failure(id, -32602, 'Invalid params');
  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: protocols.includes(params.protocolVersion) ? params.protocolVersion : protocols[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'colab-supervisor', version: '1.0.0' },
      });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: [...registry.values()].map(t => t.descriptor) });
    case 'tools/call': {
      const tool = registry.get(params.name);
      if (!tool) return failure(id, -32602, 'Unknown tool');
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!valid(tool.descriptor.inputSchema, args)) return failure(id, -32602, 'Arguments do not match the tool schema');
      let route;
      try { route = typeof tool.route === 'function' ? tool.route(args) : tool.route; }
      catch (error) { return failure(id, -32602, error.message); }
      let data;
      let isError = false;
      try {
        const payload = route === 'runtimes/adopt'
          ? { accountId: args.accountId, endpoint: args.adoptEndpoint, name: args.name, pinKeepAlive: args.pinKeepAlive, holdMinutes: args.holdMinutes }
          : route === 'runtimes/keepalive-toggle' && args.pinKeepAlive === undefined && args.holdMinutes === undefined && args.enabled === undefined
            ? { ...args, pinKeepAlive: true }
            : route === 'wait'
              ? { ...args, timeoutSec: Math.min(120, args.timeoutSec ?? 90) }
              : route === 'sniper/start' && args.waitSec != null
                ? { ...args, waitSec: Math.min(120, args.waitSec) }
                : args;
        data = await call(route, payload);
        if (params.name === 'colab_job_status') data = summarize(data);
      } catch (error) {
        isError = true;
        data = { error: error.message, code: error.code, tosHint: error.tosHint };
      }
      return ok({ isError, content: [{ type: 'text', text: JSON.stringify(scrubObject(data ?? null)) }] });
    }
    default: return failure(id, -32601, 'Method not found');
  }
}

export async function serve(input = process.stdin, output = process.stdout, call = bridgeCall) {
  const pending = new Set();
  const send = value => { if (value) output.write(JSON.stringify(value) + '\n'); };
  // Long-poll calls must not block ping, cancel or status on the same stdio stream.
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    let request;
    try { request = JSON.parse(line); }
    catch { send(failure(null, -32700, 'Parse error')); continue; }
    const response = handleRequest(request, call)
      .catch(() => failure(request?.id ?? null, -32603, 'Internal error'))
      .then(send).finally(() => pending.delete(response));
    pending.add(response);
  }
  await Promise.allSettled(pending);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.on('error', () => process.exit(1));
  await serve();
}
