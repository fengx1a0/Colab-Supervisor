#!/usr/bin/env node
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { bridgeCall, runningEndpoint, request } from '../../../lib/bridge-client.mjs';
import { scrubObject, scrubSecrets } from '../../../lib/redact.mjs';
import { commandArgs } from '../../../lib/storage.mjs';

const help = `Usage: colab-ctl [--data-dir path] <command> [arguments] [--option value | --json '{...}']

  overview [--local-only]                 accounts [list|switch|freeze|unfreeze|rename|update-billing|delete] [id]
  import-cli-auth [--alias name]          acquire [accelerator] [--account-id id] [--high-mem]
  adopt endpoint [--account-id id] [--name name]
  keepalive [session-id] [--pin-keep-alive|--no-pin-keep-alive] [--hold-minutes n]
  sniper start|stop|status                stop [session-id] | stop-all [--no-force]
  exec 'code' | --file-path file.py | --bash 'cmd'
  notebook file.ipynb [out.ipynb]         install [packages...] [--requirements-path file]
  files list [remote] | upload local remote | download remote local | delete remote
  job-run 'command' [--no-auto-stop]      job-status [id] | job-logs id | job-cancel id
  wait [--cursor c] [--job-id id] [--sniper] [--timeout-sec n]
  inbox [--peek]                          web-url [session-id] | daemon-stop

Use --session-id id for a specific runtime, --specs H100,A100,L4 for a queue,
or --input-file path (use - for stdin) for structured options. Output is JSON.`;

const switches = new Set([
  'localOnly', 'refresh', 'peek', 'sniper', 'includeVerbose', 'autoClaim', 'autoStop', 'stopOnFailure', 'stopRuntime', 'autoCreate',
  'mountDrive', 'keepAlive', 'pinKeepAlive', 'enabled', 'highMem', 'savePlots', 'multiAccountRace', 'includeTpu', 'raceTopTier',
  'downloadOnFailure', 'reuse', 'autoMountDrive', 'frozen', 'force',
]);
const numbers = new Set([
  'timeoutMs', 'timeoutSec', 'waitSec', 'maxWaitSec', 'stallSec', 'pollIntervalSec',
  'perSpecWaitSec', 'fallbackStepWaitSec', 'topTierMinutes', 'fallbackStepMinutes', 'maxWaitMinutes',
  'staggerMs', 'singleSpecWorkers', 'minVramGb', 'estimatedMinutes', 'holdMinutes', 'monthlyGrantCu', 'billingDay',
]);
const lists = new Set(['specs', 'secretKeys', 'packages']);
const structured = new Set(['uploadPaths', 'downloadPaths', 'customBatches', 'args']);
const strings = new Set([
  'code', 'filePath', 'bash', 'inputPath', 'outputPath', 'localPath', 'remotePath',
  'requirementsPath', 'sessionId', 'endpoint', 'accountId', 'jobId', 'name', 'alias',
  'command', 'scriptPath', 'cwd', 'cursor', 'accelerator', 'mode', 'sniperMode', 'tpuPolicy', 'startupCode',
]);

function parse(args) {
  const params = {};
  const words = [];
  while (args.length) {
    const arg = args.shift();
    if (arg === '--') { words.push(...args); break; }
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const [, option, inline] = /^--([^=]+)(?:=([\s\S]*))?$/.exec(arg) || [];
    if (!option) throw Error('Invalid option');
    const negative = option.startsWith('no-');
    const key = option.replace(/^no-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (switches.has(key)) {
      const value = inline ?? (/^(true|false)$/.test(args[0]) ? args.shift() : 'true');
      if (!/^(true|false)$/.test(value)) throw Error('Expected boolean for ' + key);
      params[key] = (value === 'true') !== negative;
      continue;
    }
    if (negative) throw Error('Expected a boolean option');
    if (key === 'json' && !inline && !args[0]?.startsWith('{')) continue;
    const value = inline ?? args.shift();
    if (value === undefined) throw Error('Missing option value');
    if (key === 'json' || key === 'inputFile') {
      const json = JSON.parse(key === 'json' ? value : readFileSync(value === '-' ? 0 : value, 'utf8'));
      if (!json || Array.isArray(json) || typeof json !== 'object' || Object.hasOwn(json, '__proto__')) {
        throw Error('Expected a JSON object');
      }
      Object.assign(params, json);
    } else if (numbers.has(key)) {
      if (!Number.isFinite(Number(value))) throw Error('Expected number for ' + key);
      params[key] = Number(value);
    } else if (lists.has(key)) {
      params[key] = value.startsWith('[') ? JSON.parse(value) : value.split(',').map(x => x.trim());
    } else if (structured.has(key)) params[key] = JSON.parse(value);
    else if (strings.has(key)) params[key] = value;
    else throw Error('Unknown option --' + option);
  }
  return { params, words };
}

function route(command, p, words) {
  const field = key => { if (words.length) p[key] = words.shift(); };
  const sub = (allowed, fallback) => {
    const action = words.shift() || fallback;
    if (!allowed.includes(action)) throw Error('Expected one of: ' + allowed.join(', '));
    return action;
  };
  switch (command) {
    case 'overview': case 'wait': case 'inbox': return command;
    case 'accounts': {
      const action = sub(['list', 'switch', 'freeze', 'unfreeze', 'rename', 'update-billing', 'delete'], 'list');
      if (action !== 'list') field('accountId');
      if (action === 'rename') field('alias');
      return 'accounts/' + action;
    }
    case 'import-cli-auth': return 'accounts/import-colab-cli';
    case 'acquire': field('accelerator'); return 'runtimes/create';
    case 'adopt': field('endpoint'); return 'runtimes/adopt';
    case 'keepalive':
      field('sessionId');
      if (p.pinKeepAlive === undefined && p.holdMinutes === undefined && p.enabled === undefined && p.keepAlive === undefined) {
        p.pinKeepAlive = true;
      }
      return 'runtimes/keepalive-toggle';
    case 'sniper': return 'sniper/' + sub(['start', 'stop', 'status'], 'status');
    case 'stop': case 'web-url': field('sessionId'); return 'runtimes/' + command;
    case 'stop-all': return 'runtimes/stop-all';
    case 'exec': field('code'); return 'console/exec';
    case 'notebook': field('inputPath'); field('outputPath'); return 'console/run-notebook';
    case 'install':
      if (words.length) p.packages = [...(p.packages || []), ...words.splice(0)];
      return 'console/install-packages';
    case 'files': {
      const action = sub(['list', 'upload', 'download', 'delete'], 'list');
      if (action === 'upload') field('localPath');
      field('remotePath');
      if (action === 'download') field('localPath');
      return 'files/' + action;
    }
    case 'job-run': field('command'); return 'jobs/submit';
    case 'job-status': field('jobId'); return p.jobId ? 'jobs/get' : 'jobs/list';
    case 'job-cancel': field('jobId'); return 'jobs/cancel';
    case 'job-logs': field('jobId'); return 'jobs/logs';
    case 'daemon-stop': return 'daemon/stop';
    default: throw Error('Unknown command. Use --help for usage.');
  }
}

async function main([command, ...args]) {
  if (!command || ['-h', '--help', 'help'].includes(command)) return console.log(help);
  const { params, words } = parse(args);
  const action = route(command, params, words);
  if (words.length) throw Error('Too many arguments. Use --help for usage.');
  // The daemon may have been spawned from a different working directory.
  for (const key of ['filePath', 'inputPath', 'outputPath', 'scriptPath', 'localPath', 'requirementsPath']) {
    if (params[key]) params[key] = path.resolve(params[key]);
  }
  for (const pair of [...params.uploadPaths || [], ...params.downloadPaths || []]) {
    if (pair.localPath) pair.localPath = path.resolve(pair.localPath);
  }
  let output;
  if (action === 'daemon/stop') {
    const endpoint = await runningEndpoint();
    output = endpoint ? await request(endpoint, action, {}) : { alreadyStopped: true };
  } else output = await bridgeCall(action, params);
  console.log(JSON.stringify(scrubObject(output)));
}

try { await main(commandArgs); }
catch (err) {
  const message = err instanceof SyntaxError ? 'Invalid JSON input' : err.message;
  console.error(JSON.stringify({ error: scrubSecrets(message) }));
  process.exitCode = 1;
}
