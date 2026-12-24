import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { normalizeAccelerator } from './colab-client.mjs';
import { scrubSecrets } from './redact.mjs';

export const VALID_SPECS = [
  'CPU', 'T4', 'L4', 'G4', 'A100', 'A100_80G', 'A100_40G', 'H100', 'V5E1', 'V6E1',
];
export const TPU_SPECS = new Set(['V6E1', 'V5E1']);
export const TOP_TIER_RACE_SET = new Set(['H100', 'A100_80G', 'G4', 'A100']);
export const DEFAULT_FALLBACK_CHAIN = Object.freeze([
  'H100', 'A100_80G', 'G4', 'A100_40G', 'V6E1', 'L4', 'T4', 'V5E1',
]);

const TIER_VRAM_FLOOR_GB = {
  H100: 70, G4: 80, A100_80G: 70, A100_40G: 35, A100: 35, L4: 20, T4: 14, V6E1: 0, V5E1: 0, CPU: 0,
};
const TIER_VRAM_MAX_GB = {
  H100: 85, G4: 100, A100_80G: 85, A100_40G: 45, A100: 85, L4: 25, T4: 17, V6E1: 0, V5E1: 0, CPU: 0,
};
export const MAX_SINGLE_SPEC_WORKERS = 8;

const TPU_COMPAT_RE = /\b(torch_xla|xla_model|xla_device|jax|flax|optax|TPUStrategy|TPUResolver|tpu_cluster_resolver|PJRT_DEVICE|COLAB_TPU_ADDR|libtpu|\/dev\/vfio)\b/i;
const CUDA_LOCKIN_RE = /\b(torch\.cuda|cuda:\d|\.cuda\s*\(|nvidia-smi|cupy|bitsandbytes|flash_attn|vllm|triton|nccl|cudnn|pynvml|autogptq|autoawq|xformers)\b/i;

export function parseSpecToken(token, defaultHighMem = false) {
  const raw = String(token || '').trim().toUpperCase().replace(/-/g, '');
  if (raw === 'NONE' || raw === 'DEFAULT' || raw === 'ACCELERATOR_TYPE_UNSPECIFIED') {
    return {
      token: 'CPU',
      accelerator: 'CPU',
      highMem: Boolean(defaultHighMem),
      minVramFloorGb: 0,
      label: 'CPU',
      isTpu: false,
    };
  }
  if (raw === 'A100_80G' || raw === 'A10080G' || raw === 'A100_80') {
    return { token: 'A100_80G', accelerator: 'A100', highMem: true, minVramFloorGb: 70, label: 'A100 80G', isTpu: false };
  }
  if (raw === 'A100_40G' || raw === 'A10040G' || raw === 'A100_40') {
    return { token: 'A100_40G', accelerator: 'A100', highMem: false, minVramFloorGb: 35, label: 'A100 40G', isTpu: false };
  }
  if (raw === 'V6E1') {
    return { token: 'V6E1', accelerator: 'V6E1', highMem: true, minVramFloorGb: 0, label: 'v6e-1', isTpu: true };
  }
  if (raw === 'V5E1') {
    return { token: 'V5E1', accelerator: 'V5E1', highMem: true, minVramFloorGb: 0, label: 'v5e-1', isTpu: true };
  }
  if (['CPU', 'T4', 'L4', 'G4', 'A100', 'H100'].includes(raw)) {
    return {
      token: raw,
      accelerator: raw,
      highMem: Boolean(defaultHighMem),
      minVramFloorGb: TIER_VRAM_FLOOR_GB[raw] ?? 0,
      label: raw,
      isTpu: false,
    };
  }
  return null;
}

export function formatSpecLabel(token) {
  return parseSpecToken(token)?.label ?? String(token);
}

export function specMatchesSession(token, session) {
  const parsed = parseSpecToken(token);
  if (!parsed || !session) return false;
  if (normalizeAccelerator(session.accelerator, 'CPU') !== parsed.accelerator) return false;
  if (parsed.token === 'A100_80G') {
    const vramMb = session.hardware?.vramTotalMb;
    if (Number.isFinite(vramMb) && vramMb > 0) return vramMb >= 70 * 1024;
    return Boolean(session.highMem);
  }
  if (parsed.token === 'A100_40G') {
    return (session.hardware?.vramTotalMb ?? 40960) >= 35 * 1024;
  }
  return true;
}

function readLocalSnippet(filePath, maxBytes = 65536) {
  if (typeof filePath !== 'string' || !filePath || filePath.startsWith('/content/')) return '';
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytes = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.toString('utf8', 0, bytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function inferTaskSupportsTpu(input = {}) {
  const parts = [
    input.command,
    input.startupCode,
    ...(Array.isArray(input.packages) ? input.packages : []),
    ...(Array.isArray(input.args) ? input.args : []),
    readLocalSnippet(input.scriptPath),
    readLocalSnippet(input.requirementsPath, 32768),
  ].filter(Boolean);
  const text = parts.join('\n');
  if (!text.trim()) return { includeTpu: true, reason: 'default_queue' };
  if (TPU_COMPAT_RE.test(text)) return { includeTpu: true, reason: 'tpu_compatible_task' };
  if (CUDA_LOCKIN_RE.test(text)) return { includeTpu: false, reason: 'cuda_only_task' };
  return { includeTpu: true, reason: 'generic_task' };
}

export function applyTpuChainPolicy(specs, includeTpu, explicitSpecsProvided = false) {
  if (!includeTpu) {
    const filtered = specs.filter(s => !TPU_SPECS.has(s));
    return filtered.length ? filtered : [...specs];
  }
  if (explicitSpecsProvided) return [...specs];
  const out = [...specs];
  if (!out.includes('V6E1')) {
    const after40 = out.indexOf('A100_40G');
    const beforeL4 = out.indexOf('L4');
    if (after40 !== -1) out.splice(after40 + 1, 0, 'V6E1');
    else if (beforeL4 !== -1) out.splice(beforeL4, 0, 'V6E1');
    else out.push('V6E1');
  }
  if (!out.includes('V5E1')) out.push('V5E1');
  return out;
}

export function effectiveMinVramGb(specToken, minVramGb = 0, _isFallbackStep = false) {
  const parsed = parseSpecToken(specToken);
  if (parsed?.isTpu || parsed?.token === 'CPU') return 0;
  const token = parsed?.token ?? specToken;
  const intrinsicFloor = token === 'A100_80G' ? 70 : (token === 'A100_40G' && minVramGb > 0 ? 35 : 0);
  if (!(minVramGb > 0)) return intrinsicFloor;
  const maxGb = TIER_VRAM_MAX_GB[token];
  if (Number.isFinite(maxGb) && maxGb > 0 && minVramGb > maxGb) {
    // Never demand more VRAM than this explicit accelerator tier physically possesses
    // (e.g. saved minVramGb=70 from G4/A100_80G must not reject a 24GB L4, 16GB T4, or 40GB A100_40G).
    return Math.max(intrinsicFloor, TIER_VRAM_FLOOR_GB[token] ?? 0);
  }
  return Math.max(intrinsicFloor, minVramGb);
}

export const defaults = {
  mode: 'fallback',
  specs: [...DEFAULT_FALLBACK_CHAIN],
  exactSpecs: false,
  raceTopTier: true,
  tpuPolicy: 'auto',
  highMem: false,
  multiAccountRace: false,
  minVramGb: 0,
  pollIntervalSec: 0.5,
  staggerMs: 150,
  singleSpecWorkers: 2,
  topTierMinutes: 15,
  fallbackStepMinutes: 10,
  perSpecWaitSec: 900,
  fallbackStepWaitSec: 600,
  maxWaitSec: 3900,
};

export function splitStages(specs, mode, raceTopTier = true) {
  if (mode !== 'fallback' || !raceTopTier || specs.length < 2) {
    return { concurrent: [], sequential: [...specs] };
  }
  let lead = 0;
  while (lead < specs.length && TOP_TIER_RACE_SET.has(specs[lead])) lead++;
  if (lead < 2) return { concurrent: [], sequential: [...specs] };
  return {
    concurrent: specs.slice(0, lead),
    sequential: specs.slice(lead),
  };
}

export function sniperOptions(input = {}) {
  const explicitMode = input.sniperMode ?? input.mode;
  const hasSpecsArray = Array.isArray(input.specs) && input.specs.length > 0;
  const explicitSpecs = input.explicitSpecs ?? hasSpecsArray;
  const exactSpecs = Boolean(input.exactSpecs);
  const singlePinned = explicitMode === 'strict' ||
    (Boolean(input.accelerator) && !hasSpecsArray && explicitMode !== 'fallback') ||
    (hasSpecsArray && input.specs.length === 1 && explicitMode !== 'fallback');

  const o = { ...defaults, ...input };
  delete o.includeTpu;
  o.forJob = Boolean(input.forJob);
  o.explicitSpecs = Boolean(explicitSpecs);
  o.exactSpecs = exactSpecs;
  o.mode = singlePinned ? 'strict' : (explicitMode ?? o.mode);

  // Normalize TPU policy ('auto' | 'include' | 'exclude') + optional boolean includeTpu
  if (typeof input.includeTpu === 'boolean') {
    o.tpuPolicy = input.includeTpu ? 'include' : 'exclude';
  }
  if (!['auto', 'include', 'exclude'].includes(o.tpuPolicy)) {
    throw new Error('Invalid tpuPolicy');
  }

  let rawSpecs;
  if (!hasSpecsArray && input.accelerator) {
    const parsedAcc = parseSpecToken(input.accelerator, input.highMem);
    if (!parsedAcc) throw new Error('Invalid sniper specs or mode');
    rawSpecs = o.mode === 'strict'
      ? [parsedAcc.token]
      : [parsedAcc.token, ...DEFAULT_FALLBACK_CHAIN.filter(s => s !== parsedAcc.token)];
  } else {
    rawSpecs = hasSpecsArray ? input.specs : (Array.isArray(o.specs) && o.specs.length ? o.specs : [...DEFAULT_FALLBACK_CHAIN]);
  }

  const normalizedSpecs = rawSpecs.map(s => parseSpecToken(s, o.highMem)?.token).filter(Boolean);
  if (!Array.isArray(rawSpecs) || !rawSpecs.length || normalizedSpecs.length !== rawSpecs.length ||
      !['strict', 'fallback'].includes(o.mode)) {
    throw new Error('Invalid sniper specs or mode');
  }

  if (o.mode === 'strict') {
    o.specs = normalizedSpecs.slice(0, 1);
    o.raceTopTier = false;
    o.resolvedIncludeTpu = TPU_SPECS.has(o.specs[0]);
    o.tpuDecisionReason = 'strict_pinned';
  } else {
    o.raceTopTier = input.raceTopTier ?? o.raceTopTier ?? true;
    if (o.tpuPolicy === 'include') {
      o.resolvedIncludeTpu = true;
      o.tpuDecisionReason = 'user_included';
    } else if (o.tpuPolicy === 'exclude') {
      o.resolvedIncludeTpu = false;
      o.tpuDecisionReason = 'user_excluded';
    } else {
      const inferred = inferTaskSupportsTpu(input);
      o.resolvedIncludeTpu = inferred.includeTpu;
      o.tpuDecisionReason = inferred.reason;
    }
    const hasAnyTpu = normalizedSpecs.some(s => TPU_SPECS.has(s));
    const forceInsertTpu = !exactSpecs && !hasAnyTpu &&
      (input.includeTpu === true || input.tpuPolicy === 'include');
    const preserveExactList = exactSpecs || (o.explicitSpecs && !forceInsertTpu);
    o.specs = applyTpuChainPolicy(normalizedSpecs, o.resolvedIncludeTpu, preserveExactList);
  }

  for (const k of ['highMem', 'multiAccountRace', 'raceTopTier', 'exactSpecs']) {
    if (typeof o[k] !== 'boolean') throw new Error('Invalid ' + k);
  }

  // Arbitrary positive minute durations (topTierMinutes & fallbackStepMinutes) take priority over legacy seconds
  if (input.topTierMinutes != null) {
    if (!Number.isFinite(input.topTierMinutes) || input.topTierMinutes <= 0) throw new Error('Invalid topTierMinutes');
    o.topTierMinutes = Number(input.topTierMinutes);
    o.perSpecWaitSec = o.topTierMinutes * 60;
  } else if (input.perSpecWaitSec != null) {
    if (!Number.isFinite(input.perSpecWaitSec) || input.perSpecWaitSec <= 0) throw new Error('Invalid perSpecWaitSec');
    o.perSpecWaitSec = Number(input.perSpecWaitSec);
    o.topTierMinutes = o.perSpecWaitSec / 60;
  } else {
    if (!Number.isFinite(o.topTierMinutes) || o.topTierMinutes <= 0) throw new Error('Invalid topTierMinutes');
    o.perSpecWaitSec = o.topTierMinutes * 60;
  }

  if (input.fallbackStepMinutes != null) {
    if (!Number.isFinite(input.fallbackStepMinutes) || input.fallbackStepMinutes <= 0) throw new Error('Invalid fallbackStepMinutes');
    o.fallbackStepMinutes = Number(input.fallbackStepMinutes);
    o.fallbackStepWaitSec = o.fallbackStepMinutes * 60;
  } else if (input.fallbackStepWaitSec != null) {
    if (!Number.isFinite(input.fallbackStepWaitSec) || input.fallbackStepWaitSec <= 0) throw new Error('Invalid fallbackStepWaitSec');
    o.fallbackStepWaitSec = Number(input.fallbackStepWaitSec);
    o.fallbackStepMinutes = o.fallbackStepWaitSec / 60;
  } else if (input.perSpecWaitSec != null && input.topTierMinutes == null) {
    o.fallbackStepWaitSec = o.perSpecWaitSec;
    o.fallbackStepMinutes = o.fallbackStepWaitSec / 60;
  } else {
    if (!Number.isFinite(o.fallbackStepMinutes) || o.fallbackStepMinutes <= 0) throw new Error('Invalid fallbackStepMinutes');
    o.fallbackStepWaitSec = o.fallbackStepMinutes * 60;
  }

  const stages = splitStages(o.specs, o.mode, o.raceTopTier);
  const naturalTotalSec = stages.concurrent.length > 0
    ? o.perSpecWaitSec + stages.sequential.length * o.fallbackStepWaitSec
    : stages.sequential.length * o.perSpecWaitSec;

  if (input.maxWaitMinutes != null) {
    if (!Number.isFinite(input.maxWaitMinutes) || input.maxWaitMinutes <= 0) throw new Error('Invalid maxWaitMinutes');
    o.maxWaitSec = Number(input.maxWaitMinutes) * 60;
  } else if (input.maxWaitSec != null) {
    if (!Number.isFinite(input.maxWaitSec) || input.maxWaitSec <= 0) throw new Error('Invalid maxWaitSec');
    o.maxWaitSec = Number(input.maxWaitSec);
    if (o.mode === 'strict' && input.topTierMinutes == null && input.perSpecWaitSec == null) {
      o.perSpecWaitSec = o.maxWaitSec;
      o.topTierMinutes = o.maxWaitSec / 60;
    }
  } else {
    o.maxWaitSec = Math.max(1, naturalTotalSec);
  }

  if (o.staggerMs == null) o.staggerMs = defaults.staggerMs;
  if (o.singleSpecWorkers == null) o.singleSpecWorkers = defaults.singleSpecWorkers;
  if (!Number.isInteger(o.singleSpecWorkers) || o.singleSpecWorkers < 1 || o.singleSpecWorkers > MAX_SINGLE_SPEC_WORKERS) {
    throw new Error('Invalid singleSpecWorkers');
  }
  for (const [k, min, max] of [
    ['pollIntervalSec', 0.25, 300],
    ['staggerMs', 0, 5000],
    ['minVramGb', 0, 1024],
  ]) {
    if (!Number.isFinite(o[k]) || o[k] < min || o[k] > max) throw new Error('Invalid ' + k);
  }
  for (const k of ['maxWaitSec', 'perSpecWaitSec', 'fallbackStepWaitSec']) {
    if (!Number.isFinite(o[k]) || o[k] <= 0) throw new Error('Invalid ' + k);
  }
  return o;
}

const SERVER_HOLD_HEDGE_MS = 1500;

function buildSpecLanes(specToken, o, isFallbackStep) {
  const parsed = parseSpecToken(specToken, o.highMem);
  const reqVram = effectiveMinVramGb(specToken, o.minVramGb, isFallbackStep);
  const workers = parsed.token === 'CPU' ? 1 : o.singleSpecWorkers;
  const primary = [];
  const backup = [];

  if (parsed.token === 'A100' && !o.highMem && reqVram <= 42 && workers === 1) {
    primary.push({
      key: 'A100:hm#0', group: 'A100', specToken: 'A100',
      accelerator: 'A100', highMem: true,
      label: 'A100 80G', isFallbackStep, hedged: false,
    });
    backup.push({
      key: 'A100:std#0', group: 'A100', specToken: 'A100_40G',
      accelerator: 'A100', highMem: false,
      label: 'A100 40G', isFallbackStep, hedged: true,
    });
    return { primary, backup };
  }

  for (let w = 0; w < workers; w++) {
    const suffix = workers > 1 ? ' #' + (w + 1) : '';
    if (parsed.token === 'A100_80G') {
      primary.push({
        key: 'A100_80G#' + w, group: 'A100_80G', specToken: 'A100_80G',
        accelerator: 'A100', highMem: true,
        label: 'A100 80G' + suffix, isFallbackStep, hedged: false,
      });
    } else if (parsed.token === 'A100_40G') {
      primary.push({
        key: 'A100_40G#' + w, group: 'A100_40G', specToken: 'A100_40G',
        accelerator: 'A100', highMem: false,
        label: 'A100 40G' + suffix, isFallbackStep, hedged: false,
      });
    } else if (parsed.token === 'A100') {
      const only80G = o.highMem || reqVram > 42;
      const hm = only80G ? true : (w % 2 === 0);
      const lane = {
        key: 'A100:' + (hm ? 'hm' : 'std') + '#' + w,
        group: 'A100', specToken: only80G ? 'A100_80G' : (hm ? 'A100' : 'A100_40G'),
        accelerator: 'A100', highMem: hm,
        label: (hm ? 'A100 80G' : 'A100 40G') + suffix,
        isFallbackStep, hedged: !only80G && !hm,
      };
      if (lane.hedged) backup.push(lane);
      else primary.push(lane);
    } else if (parsed.token === 'T4' && !o.highMem && reqVram <= 16) {
      const hm = w % 2 === 1;
      primary.push({
        key: 'T4:' + (hm ? 'hm' : 'std') + '#' + w,
        group: 'T4', specToken: 'T4', accelerator: 'T4', highMem: hm, shapeFallbackOn400: hm,
        label: 'T4' + suffix,
        isFallbackStep, hedged: false,
      });
    } else {
      primary.push({
        key: parsed.token + '#' + w,
        group: parsed.token, specToken: parsed.token,
        accelerator: parsed.accelerator, highMem: parsed.highMem,
        label: parsed.label + suffix,
        isFallbackStep, hedged: false,
      });
    }
  }
  return { primary, backup };
}

export function buildStageLanes(specs, o, stageName, hasPriorStage = false) {
  const isConcurrentStage = stageName === 'concurrent_top_tier';
  const targetSpecs = isConcurrentStage ? specs : [specs[0]];
  const perSpec = targetSpecs.map((specToken, idx) => {
    const isFallbackStep = o.mode === 'fallback' && (hasPriorStage || (isConcurrentStage && idx > 0));
    return buildSpecLanes(specToken, o, isFallbackStep);
  });

  // Interleave primary workers round-robin across cards (e.g. G4 #1, A100 80G #1, G4 #2, A100 80G #2...)
  // so every selected card launches its full configured singleSpecWorkers concurrency fairly.
  const lanes = [];
  const maxWaves = Math.max(0, ...perSpec.map(s => s.primary.length));
  for (let w = 0; w < maxWaves; w++) {
    for (const bucket of perSpec) {
      if (w < bucket.primary.length) lanes.push(bucket.primary[w]);
    }
  }
  for (const bucket of perSpec) {
    lanes.push(...bucket.backup);
  }
  return lanes;
}

export class Sniper {
  constructor({
    accounts, assign, release, emit,
    snapshotBaseline, recoverAssignment, sweepBaseline, hasActiveWork, hasStartingSession,
    now = Date.now, sleep = delay, random = Math.random,
  }) {
    Object.assign(this, {
      accounts, assign, release, emit,
      snapshotBaseline, recoverAssignment, sweepBaseline, hasActiveWork, hasStartingSession,
      now, sleep, random,
    });
    this.state = { status: 'idle', accountId: null, targetAccountIds: [], logs: [] };
  }

  log(message, accountId) {
    const line = { ts: this.now(), message: scrubSecrets(message), accountId };
    this.state.logs.push(line);
    if (this.state.logs.length > 160) this.state.logs.shift();
    this.emit('sniper_log', line);
  }

  stop() {
    if (this.state.status === 'running' && !this.winner) this.controller.abort();
    return this.state;
  }

  dismiss() {
    if (this.state.status === 'running') return this.state;
    this.state = { status: 'idle', accountId: null, targetAccountIds: [], logs: [] };
    return this.state;
  }

  async start(input, signal) {
    if (this.state.status === 'running') throw new Error('Sniper is already running');
    const o = sniperOptions(input);
    const stages = splitStages(o.specs, o.mode, o.raceTopTier);
    const baseCadenceMs = Math.round(o.pollIntervalSec * 1000);
    this.controller = new AbortController();
    this.winner = null;
    const cancel = () => this.stop();
    signal?.addEventListener('abort', cancel, { once: true });
    this.#slotWaitingEmitted = false;
    this.#accountTelemetry.clear();
    const explicitAccountId = typeof o.accountId === 'string' && o.accountId.trim() ? o.accountId.trim() : null;
    const eligible = (this.accounts() || []).filter(a => !a.frozen &&
      (explicitAccountId ? a.id === explicitAccountId : o.multiAccountRace || a.isActive));
    const targetAccountIds = eligible.map(a => a.id);
    const resolvedAccountId = explicitAccountId || (eligible.length === 1 ? eligible[0].id : null);
    const specStates = Object.fromEntries(o.specs.map(s => [
      s, { spec: s, label: formatSpecLabel(s), status: 'pending', attempts: 0, lastError: null, updatedAt: null },
    ]));
    this.state = {
      status: 'running', mode: o.mode, specs: o.specs, forJob: o.forJob,
      accountId: resolvedAccountId, targetAccountIds,
      raceSpecs: stages.concurrent, fallbackSpecs: stages.sequential,
      topTierMinutes: o.topTierMinutes, fallbackStepMinutes: o.fallbackStepMinutes, maxWaitSec: o.maxWaitSec,
      tpuPolicy: o.tpuPolicy, includeTpu: o.resolvedIncludeTpu, tpuDecisionReason: o.tpuDecisionReason,
      stage: stages.concurrent.length ? 'concurrent_top_tier' : (o.mode === 'fallback' ? 'sequential_fallback' : 'strict'),
      currentSpec: (stages.concurrent.length ? stages.concurrent : [o.specs[0]]).map(formatSpecLabel).join(' ∥ '),
      activeLanes: [], inFlight: 0, concurrencyCap: 1, cadenceMs: baseCadenceMs,
      attempts: 0, multiAccountRace: o.multiAccountRace,
      specStates, cappedSpecs: [],
      startedAt: this.now(), nextRetryAt: null, lastError: null, tosRequired: false, wonSession: null, logs: [],
    };
    this.emit('sniper_started', this.state);
    const tpuRelevant = !o.explicitSpecs || o.specs.some(s => TPU_SPECS.has(s)) ||
      (Array.isArray(input?.specs) && input.specs.some(s => TPU_SPECS.has(parseSpecToken(s, o.highMem)?.token)));
    if (o.mode === 'fallback' && o.tpuPolicy === 'auto' && tpuRelevant) {
      this.log(
        o.specs.some(s => TPU_SPECS.has(s))
          ? 'TPU queue auto-decision: included v6e-1 / v5e-1 (' + o.tpuDecisionReason + ')'
          : 'TPU queue auto-decision: skipped v6e-1 / v5e-1 (' + o.tpuDecisionReason + ')',
        resolvedAccountId,
      );
    }
    try {
      if (signal?.aborted) cancel();
      if (!eligible.length) throw new Error('No eligible Colab account');
      const results = await Promise.allSettled(eligible.map(a => this.race(a.id, o, stages)));
      for (const r of results) if (r.status === 'rejected') {
        this.state.lastError = scrubSecrets(r.reason.code || r.reason.message);
      }
      if (this.winner) {
        this.state.wonSession = this.winner;
        this.state.status = 'won';
        return this.winner;
      }
      if (this.controller.signal.aborted) {
        this.state.status = 'stopped';
        throw new Error('Sniper stopped');
      }
      throw new Error(this.state.lastError || 'Sniper timed out');
    } catch (e) {
      if (this.state.status !== 'stopped') this.state.status = 'failed';
      this.state.lastError = scrubSecrets(e.code || e.message);
      throw e;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.state.nextRetryAt = null;
      this.state.inFlight = 0;
      this.emit('sniper_' + this.state.status, this.state);
    }
  }

  async #claimOrRelease(accountId, specToken, session, end, o, isFallbackStep) {
    const reqVramGb = effectiveMinVramGb(specToken, o.minVramGb, isFallbackStep);
    const measuredVramMb = Number(session.hardware?.vramTotalMb) || 0;
    const parsedReq = parseSpecToken(specToken);
    // Never treat an unprobed / cold-boot timed-out vramTotalMb (0) as INSUFFICIENT_VRAM:
    // Google Colab's assignment.accelerator already guarantees fixed-tier GPU models (L4=24G, T4=16G, G4=96G, H100=80G),
    // and A100_80G carries session.highMem from machineShape when hardware probing is still warming up.
    const small = reqVramGb > 0 && (
      measuredVramMb > 0
        ? measuredVramMb < reqVramGb * 1024
        : (parsedReq?.token === 'A100_80G' && !session.highMem)
    );
    const frozen = !this.accounts().some(a => a.id === accountId && !a.frozen);
    if (!this.winner && !this.controller.signal.aborted && !small && !frozen && this.now() <= end) {
      this.winner = session;
      this.controller.abort();
      return 'won';
    }
    const result = await this.release(session.id);
    if (!result.verifiedClean) throw new Error('Extra runtime release unverified: ' + session.id);
    if (this.controller.signal.aborted || frozen) return 'aborted';
    this.state.lastError = small ? 'INSUFFICIENT_VRAM' : 'Sniper timed out';
    this.log(this.state.lastError, accountId);
    return small ? 'small' : 'timeout';
  }

  #slotWaitingEmitted = false;
  #accountTelemetry = new Map();

  #recordSpecLimit(accountId, specToken, label, code, waitingForSlot, stageSpecs = []) {
    const flagship = TOP_TIER_RACE_SET.has(specToken) || specToken === 'A100_40G';
    const ts = this.now();
    const entry = {
      spec: specToken, label: label.replace(/ #\d+$/, ''), code, flagship,
      waitingForSlot: Boolean(waitingForSlot), accountId, ts,
    };
    const specEntry = this.state.specStates?.[specToken];
    if (specEntry) {
      specEntry.lastError = code;
      specEntry.updatedAt = ts;
    }
    const existing = this.state.cappedSpecs?.find(x => x.spec === specToken && x.accountId === accountId);
    if (existing) Object.assign(existing, entry);
    else this.state.cappedSpecs?.push(entry);

    if (code === 'TOO_MANY_ASSIGNMENTS' && waitingForSlot && !this.#slotWaitingEmitted) {
      const candidates = (stageSpecs.length ? stageSpecs : (this.state.specs || []))
        .filter(s => !['denied_400', 'vram_rejected'].includes(this.state.specStates?.[s]?.status));
      if (candidates.length > 0 && candidates.every(s => this.state.specStates?.[s]?.status === 'waiting_slot')) {
        this.#slotWaitingEmitted = true;
        this.emit('sniper_slot_waiting', {
          accountId,
          specs: candidates,
          labels: candidates.map(formatSpecLabel),
          retryIntervalSec: 15,
          forJob: Boolean(this.state.forJob),
          ts,
        });
      }
    }
  }

  #launchLane(accountId, lane, stageSpecs, end, o, baseline, allRequestedAccelerators, hooks) {
    const reqStartedAt = this.now();
    const wallStartedAt = performance.now();
    const specKey = lane.specToken || lane.accelerator;
    const specEntry = this.state.specStates?.[specKey];
    if (specEntry) {
      specEntry.status = 'racing';
      specEntry.attempts++;
      specEntry.updatedAt = reqStartedAt;
    }
    lane.settled = false;
    lane.wallStartedAt = wallStartedAt;
    this.state.attempts++;
    this.log('Requesting ' + lane.label + (hooks.multiLane ? ' (async)' : ''), accountId);

    const allowedAccelerators = [...new Set(stageSpecs.map(s => parseSpecToken(s)?.accelerator).filter(Boolean))];
    const task = (async () => {
      let session = null;
      try {
        session = await this.assign(accountId, lane.accelerator, { ...o, highMem: lane.highMem });
        hooks.onHttpOk();
      } catch (e) {
        const status = e.status;
        const holdReset = status == null && Boolean(e.transientHoldReset);
        const errCode = scrubSecrets(holdReset ? 'CAPACITY_UNAVAILABLE' : (e.code || e.message));
        const waitingSlotOn412 = status === 412 && Boolean(o.forJob) &&
          Boolean(this.hasActiveWork?.(accountId, specKey));
        const deferSibling412 = status === 412 && !waitingSlotOn412 && Boolean(hooks.shouldDeferSibling412?.());
        if (deferSibling412) {
          this.log(lane.label + ': HTTP 412 (同账号另一并发通道在途建连 · 暂缓 2s 等待结果)', accountId);
          hooks.onDeferSibling412();
          return;
        }
        this.state.lastError = errCode;
        if (specEntry) {
          specEntry.lastError = errCode;
          specEntry.updatedAt = this.now();
        }
        if (e.tosHint) this.state.tosRequired = true;
        const logDetail = holdReset
          ? 'CAPACITY_UNAVAILABLE (hold reset)'
          : waitingSlotOn412
            ? errCode + ' (并发上限已满 · 挂起 15s 等待在跑实例释放槽位)'
            : (status === 412 && (hooks.multiLane || hooks.canAdvanceOn412))
              ? errCode + ' (该档已达上限 · 继续抢占其余可用规格)'
              : status === 412
                ? errCode + ' (已达并发上限 · CPU / TPU 或其他账号仍可并行分配)'
                : errCode;
        this.log(lane.label + ': ' + logDetail, accountId);

        if (e.code === 'CLEANUP_UNVERIFIED') {
          hooks.onFatal(e);
          return;
        }
        if ((status == null || status === 412) && baseline && this.recoverAssignment &&
            !this.winner && !this.controller.signal.aborted) {
          const recovered = await this.recoverAssignment(
            accountId, baseline, allowedAccelerators, o, allRequestedAccelerators,
          ).catch(() => null);
          if (recovered) {
            this.log('Recovered new assignment ' + recovered.endpoint + ' after ' + errCode, accountId);
            session = recovered;
            hooks.onHttpOk();
          }
        }
        if (!session) {
          if (holdReset) {
            if (specEntry) specEntry.status = 'capacity_503';
            hooks.onUnlockHedged(lane.group);
            hooks.onCapacity503();
            return;
          }
          if (status == null) {
            if (specEntry) specEntry.status = 'net_retry';
            hooks.onNetworkError(reqStartedAt, e);
            return;
          }
          if (status === 400) {
            if (lane.shapeFallbackOn400 && lane.highMem) {
              lane.highMem = false;
              lane.shapeFallbackOn400 = false;
              lane.label = lane.accelerator + ' (std)';
              hooks.onCapacity503();
              return;
            }
            // Only skip a 400-denied tier when other concurrent groups or fallback stages remain;
            // never prematurely abort the last/only requested card before its configured wait duration.
            if (hooks.canSkip400Group?.(lane.group)) {
              if (specEntry && !lane.hedged) specEntry.status = 'denied_400';
              if (!lane.hedged) this.#recordSpecLimit(accountId, specKey, lane.label, 'QUOTA_OR_ENTITLEMENT_DENIED', false, stageSpecs);
              hooks.onDropGroup(lane.group, lane.hedged);
            } else {
              hooks.onTransientRetry(8_000);
            }
            return;
          }
          if (status === 412) {
            if (specEntry) specEntry.status = waitingSlotOn412 ? 'waiting_slot' : 'capped_412';
            this.#recordSpecLimit(accountId, specKey, lane.label, 'TOO_MANY_ASSIGNMENTS', waitingSlotOn412, stageSpecs);
            hooks.onTooMany412(e, waitingSlotOn412);
            return;
          }
          if (status === 429) {
            if (specEntry) specEntry.status = 'rate_limited';
            hooks.onRateLimit429(e.retryAfterMs);
            return;
          }
          if ([401, 403].includes(status)) {
            hooks.onFatal(e);
            return;
          }
          // Any 5xx (500/502/503/504/52x), 408/409, or transient runtime error MUST keep retrying
          // until the user's configured queue duration expires — never stop early!
          if (specEntry) specEntry.status = 'capacity_503';
          if ([502, 503, 504].includes(status)) hooks.onUnlockHedged(lane.group);
          hooks.onCapacity503();
          return;
        }
      }
      if (session) {
        const outcome = await this.#claimOrRelease(
          accountId, lane.specToken || session.accelerator || lane.accelerator, session, end, o, lane.isFallbackStep,
        );
        if (outcome === 'won' && specEntry) {
          specEntry.status = 'won';
          specEntry.lastError = null;
        } else if (outcome === 'small') {
          if (specEntry) specEntry.status = 'vram_rejected';
          // Never drop the target accelerator group or stop the queue early on an undersized draw
          // (e.g. A100 returning 40G while sniping 80G); only drop the hedged std sub-lane if any,
          // otherwise back off briefly and keep probing for the configured queue duration!
          if (!lane.highMem && lane.accelerator === 'A100' && lane.group === 'A100' && lane.hedged) {
            lane.dropped = true;
          } else {
            hooks.onTransientRetry(2_500);
          }
        }
      }
    })().finally(() => {
      lane.inFlight = null;
      lane.settled = true;
    });

    lane.inFlight = task;
    return task;
  }

  async #runStage(accountId, lanes, stageSpecs, stageName, limit, end, o, canAdvanceOn412, baseline, allRequestedAccelerators) {
    const signal = this.controller.signal;
    const baseCadenceMs = Math.round(o.pollIntervalSec * 1000);
    let aimdCadenceMs = baseCadenceMs;
    let concurrencyCap = lanes.length;
    let okSince429 = 0;
    let cooldownUntil = 0;
    let consecutiveNetFailures = 0;
    let lastNetCooldownOrigin = -1;
    let saw412 = false;
    let fatalError = null;
    const unlockedGroups = new Set();
    const allStageGroups = new Set(lanes.map(l => l.group));
    const groups412 = new Set();

    let primaryIndex = 0;
    for (const lane of lanes) {
      lane.inFlight = null;
      lane.settled = false;
      lane.dropped = false;
      lane.deferred412Once = false;
      lane.wallStartedAt = 0;
      lane.nextAt = lane.hedged ? Infinity : (this.now() + (primaryIndex++) * o.staggerMs);
    }

    const isEligible = lane => !lane.dropped && (!lane.hedged || unlockedGroups.has(lane.group));
    const unlockGroup = group => {
      if (unlockedGroups.has(group)) return;
      unlockedGroups.add(group);
      let idx = 1;
      for (const l of lanes) {
        if (l.group === group && l.hedged && !l.dropped && l.nextAt === Infinity) {
          l.nextAt = this.now() + (idx++) * o.staggerMs;
        }
      }
    };

    const updateTelemetry = () => {
      const visible = lanes.filter(isEligible);
      const flying = visible.filter(l => l.inFlight).length;
      const cap = Math.min(concurrencyCap, Math.max(1, visible.length));
      const labels = [...new Set(visible.map(l => l.label.replace(/ #\d+$/, '')))];
      this.#accountTelemetry.set(accountId, {
        stage: stageName,
        activeLanes: visible.map(l => l.label),
        inFlight: flying,
        concurrencyCap: cap,
        cadenceMs: aimdCadenceMs,
        labels,
      });
      const entries = [...this.#accountTelemetry.values()];
      const allActiveLanes = entries.flatMap(e => e.activeLanes);
      const allLabels = [...new Set(entries.flatMap(e => e.labels))];
      Object.assign(this.state, {
        stage: stageName,
        activeLanes: allActiveLanes,
        inFlight: entries.reduce((sum, e) => sum + e.inFlight, 0),
        concurrencyCap: Math.max(1, entries.reduce((sum, e) => sum + e.concurrencyCap, 0)),
        cadenceMs: Math.min(...entries.map(e => e.cadenceMs)),
        currentSpec: allLabels.join(' ∥ ') || stageSpecs.map(formatSpecLabel).join(' ∥ '),
      });
    };

    try {
      while (!signal.aborted && !this.winner && !fatalError && this.now() < limit) {
        if (!this.accounts().some(a => a.id === accountId && !a.frozen)) return 'aborted';
        let launchedInIter = false;

        const wallNow = performance.now();
        for (const l of lanes) {
          if (!l.hedged && l.inFlight && wallNow - l.wallStartedAt >= SERVER_HOLD_HEDGE_MS) {
            unlockGroup(l.group);
          }
        }

        const eligible = lanes.filter(isEligible);
        if (!eligible.length) break;
        if (saw412 && canAdvanceOn412) break;

        const now = this.now();
        const cap = Math.min(concurrencyCap, eligible.length);
        const flying = eligible.filter(l => l.inFlight);
        const startingOnAccount = Boolean(this.hasStartingSession?.(accountId));

        if (!startingOnAccount && flying.length < cap && now >= cooldownUntil) {
          const ready = eligible
            .filter(l => !l.inFlight && l.nextAt <= now)
            .sort((a, b) => a.nextAt - b.nextAt);

          if (ready.length > 0) {
            const chosen = ready[0];
            for (let k = 1; k < ready.length; k++) {
              if (o.staggerMs > 0) {
                ready[k].nextAt = Math.max(ready[k].nextAt, now + k * o.staggerMs);
              }
            }
            let innerFatal = null;
            launchedInIter = true;
            const task = this.#launchLane(accountId, chosen, stageSpecs, end, o, baseline, allRequestedAccelerators, {
              multiLane: lanes.length > 1,
              canAdvanceOn412: Boolean(canAdvanceOn412),
              canSkip400Group: group => Boolean(
                canAdvanceOn412 ||
                lanes.some(l => !l.dropped && l.group !== group),
              ),
              shouldDeferSibling412: () => Boolean(
                this.hasStartingSession?.(accountId) ||
                (lanes.some(l => l !== chosen && Boolean(l.inFlight)) && !chosen.deferred412Once),
              ),
              onDeferSibling412: () => {
                chosen.deferred412Once = true;
                chosen.nextAt = Math.max(chosen.nextAt, this.now() + 3_500);
              },
              onTransientRetry: delayMs => {
                chosen.deferred412Once = false;
                chosen.nextAt = Math.max(chosen.nextAt, this.now() + delayMs);
              },
              onHttpOk: () => {
                chosen.deferred412Once = false;
                consecutiveNetFailures = 0;
                aimdCadenceMs = Math.max(baseCadenceMs, aimdCadenceMs - 500);
                if (++okSince429 >= 2 && concurrencyCap < lanes.length) {
                  concurrencyCap++;
                  okSince429 = 0;
                }
              },
              onUnlockHedged: group => unlockGroup(group),
              onCapacity503: () => {
                chosen.deferred412Once = false;
                consecutiveNetFailures = 0;
                aimdCadenceMs = Math.max(baseCadenceMs, aimdCadenceMs - 500);
                if (++okSince429 >= 2 && concurrencyCap < lanes.length) {
                  concurrencyCap++;
                  okSince429 = 0;
                }
                const jitter = 1 + this.random() * 0.8;
                chosen.nextAt = this.now() + Math.round(aimdCadenceMs * jitter);
              },
              onRateLimit429: retryAfterMs => {
                consecutiveNetFailures = 0;
                okSince429 = 0;
                concurrencyCap = Math.max(1, Math.floor(concurrencyCap / 2));
                aimdCadenceMs = Math.min(60_000, Math.max(aimdCadenceMs * 2, retryAfterMs || 2_500, 2_000));
                cooldownUntil = Math.max(cooldownUntil, this.now() + aimdCadenceMs);
                chosen.nextAt = cooldownUntil;
              },
              onDropGroup: (group, onlyLane) => {
                consecutiveNetFailures = 0;
                if (onlyLane) chosen.dropped = true;
                else for (const l of lanes) if (l.group === group) l.dropped = true;
              },
              onTooMany412: (err, waitingSlot) => {
                consecutiveNetFailures = 0;
                // Queued background jobs (forJob=true) wait 15s when an active task on this account
                // shares the concurrency pool and can free a slot; interactive allocations (!forJob)
                // drop the capped tier immediately so fallback tiers (e.g. TPU / CPU) run right away.
                if (waitingSlot) {
                  chosen.nextAt = Math.max(chosen.nextAt, this.now() + 15_000);
                  return;
                }
                groups412.add(chosen.group);
                for (const l of lanes) if (l.group === chosen.group) l.dropped = true;
                if (groups412.size >= allStageGroups.size || lanes.every(l => l.dropped)) {
                  saw412 = true;
                  if (!canAdvanceOn412) fatalError = err;
                }
              },
              onNetworkError: (reqStartedAt, _err) => {
                if (signal.aborted) return;
                if (reqStartedAt >= lastNetCooldownOrigin) {
                  consecutiveNetFailures++;
                  lastNetCooldownOrigin = this.now();
                  // Never abort an active sniper queue on transient network/proxy blips;
                  // cap backoff at 15s and keep retrying until the configured timer expires.
                  const netBackoff = Math.min(15_000, 1000 * (2 ** Math.min(consecutiveNetFailures - 1, 4)));
                  cooldownUntil = Math.max(cooldownUntil, this.now() + netBackoff);
                }
                chosen.nextAt = Math.max(chosen.nextAt, cooldownUntil);
              },
              onFatal: err => { fatalError = err; },
            }).catch(err => { innerFatal = err; });

            updateTelemetry();
            await Promise.resolve();
            if (innerFatal) throw innerFatal;
            if (chosen.settled || this.winner || signal.aborted || fatalError) continue;

            const afterNow = this.now();
            const afterEligible = lanes.filter(isEligible);
            if (afterEligible.filter(l => l.inFlight).length < Math.min(concurrencyCap, afterEligible.length) &&
                afterNow >= cooldownUntil &&
                afterEligible.some(l => !l.inFlight && l.nextAt <= afterNow)) {
              continue;
            }
            void task;
          }
        }

        if (this.winner || signal.aborted || fatalError) break;
        if (saw412 && canAdvanceOn412) break;

        const curEligible = lanes.filter(isEligible);
        if (!curEligible.length) break;

        const inFlightTasks = curEligible.map(l => l.inFlight).filter(Boolean);
        const idleLanes = curEligible.filter(l => !l.inFlight);
        const curCap = Math.min(concurrencyCap, curEligible.length);
        const lockedHedgedExist = lanes.some(l => !l.dropped && l.hedged && !unlockedGroups.has(l.group));

        let nextWakeAt = Infinity;
        if (!startingOnAccount && inFlightTasks.length < curCap && idleLanes.length > 0) {
          nextWakeAt = Math.min(...idleLanes.map(l => Math.max(l.nextAt, cooldownUntil)));
        }

        if (inFlightTasks.length === 0) {
          if (startingOnAccount) {
            const remaining = limit - this.now();
            if (remaining <= 0) break;
            const startingWaitMs = Math.max(1, Math.min(250, remaining));
            this.state.nextRetryAt = this.now() + startingWaitMs;
            updateTelemetry();
            try { await this.sleep(startingWaitMs, undefined, { signal }); }
            catch (e) { if (!signal.aborted) throw e; }
            continue;
          }
          const waitMs = Math.min(limit, nextWakeAt) - this.now();
          if (!Number.isFinite(waitMs) || waitMs <= 0) {
            if (this.now() >= limit) break;
            if (!launchedInIter) {
              try { await this.sleep(25, undefined, { signal }); }
              catch (e) { if (!signal.aborted) throw e; }
            }
            continue;
          }
          this.state.nextRetryAt = this.now() + waitMs;
          updateTelemetry();
          this.emit('sniper_retry', {
            accountId, accelerator: this.state.currentSpec, nextRetryAt: this.state.nextRetryAt,
          });
          try { await this.sleep(waitMs, undefined, { signal }); }
          catch (e) { if (!signal.aborted) throw e; }
        } else if (Number.isFinite(nextWakeAt)) {
          if (this.sleep !== delay) {
            await Promise.race([...inFlightTasks, delay(15)]);
            if (curEligible.some(l => l.settled) || this.winner || signal.aborted || fatalError) continue;
          }
          const waitMs = Math.min(limit, nextWakeAt) - this.now();
          if (waitMs <= 0) {
            if (this.now() >= limit) break;
            if (!launchedInIter) {
              const wake = new AbortController();
              const onAbort = () => wake.abort();
              signal.addEventListener('abort', onAbort, { once: true });
              try {
                await Promise.race([
                  ...inFlightTasks,
                  this.sleep(25, undefined, { signal: wake.signal }).catch(e => {
                    if (!wake.signal.aborted && !signal.aborted) throw e;
                  }),
                ]);
              } finally {
                signal.removeEventListener('abort', onAbort);
                wake.abort();
              }
            }
            continue;
          }
          this.state.nextRetryAt = this.now() + waitMs;
          updateTelemetry();
          const wake = new AbortController();
          const onAbort = () => wake.abort();
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            await Promise.race([
              ...inFlightTasks,
              this.sleep(waitMs, undefined, { signal: wake.signal }).catch(e => {
                if (!wake.signal.aborted && !signal.aborted) throw e;
              }),
            ]);
          } finally {
            signal.removeEventListener('abort', onAbort);
            wake.abort();
          }
        } else if (lockedHedgedExist && this.sleep === delay) {
          this.state.nextRetryAt = null;
          updateTelemetry();
          const maxElapsed = Math.max(0, ...curEligible.filter(l => l.inFlight).map(l => performance.now() - l.wallStartedAt));
          const hedgeWaitMs = Math.max(50, SERVER_HOLD_HEDGE_MS - maxElapsed);
          const wake = new AbortController();
          const onAbort = () => wake.abort();
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            await Promise.race([
              ...inFlightTasks,
              delay(hedgeWaitMs, undefined, { signal: wake.signal }).catch(() => {}),
            ]);
          } finally {
            signal.removeEventListener('abort', onAbort);
            wake.abort();
          }
        } else {
          this.state.nextRetryAt = null;
          updateTelemetry();
          await Promise.race(inFlightTasks);
        }
      }
    } finally {
      const pending = lanes.map(l => l.inFlight).filter(Boolean);
      if (pending.length) {
        const settled = await Promise.allSettled(pending);
        for (const s of settled) if (s.status === 'rejected') throw s.reason;
      }
      this.#accountTelemetry.delete(accountId);
      if (this.#accountTelemetry.size > 0) updateTelemetry();
      else {
        const visible = lanes.filter(isEligible);
        Object.assign(this.state, {
          stage: stageName,
          activeLanes: visible.map(l => l.label),
          inFlight: 0,
          concurrencyCap: Math.min(concurrencyCap, Math.max(1, visible.length)),
          cadenceMs: aimdCadenceMs,
        });
      }
    }

    if (this.winner || signal.aborted) return 'done';
    if (fatalError) throw fatalError;
    return 'advance';
  }

  async race(accountId, o, stages = splitStages(o.specs, o.mode, o.raceTopTier)) {
    const end = this.state.startedAt + o.maxWaitSec * 1000;
    const signal = this.controller.signal;
    const baseline = this.snapshotBaseline ? await this.snapshotBaseline(accountId).catch(() => null) : null;
    const allRequestedAccelerators = [...new Set(o.specs.map(s => parseSpecToken(s)?.accelerator).filter(Boolean))];

    try {
      if (stages.concurrent.length > 0) {
        const hasSequential = stages.sequential.length > 0;
        const stage1Limit = Math.min(end, this.now() + o.perSpecWaitSec * 1000);
        const lanes = buildStageLanes(stages.concurrent, o, 'concurrent_top_tier', false);
        const res = await this.#runStage(
          accountId, lanes, stages.concurrent, 'concurrent_top_tier', stage1Limit, end, o, hasSequential, baseline,
          allRequestedAccelerators,
        );
        if (this.winner || signal.aborted || res === 'aborted') return;
      }

      const stepWaitSec = stages.concurrent.length > 0 ? o.fallbackStepWaitSec : o.perSpecWaitSec;
      for (const [i, specToken] of stages.sequential.entries()) {
        if (this.winner || signal.aborted || this.now() >= end) return;
        const next = i < stages.sequential.length - 1;
        const hasPrior = stages.concurrent.length > 0 || i > 0;
        const stageName = o.mode === 'fallback' ? 'sequential_fallback' : 'strict';
        const limit = Math.min(end, this.now() + stepWaitSec * 1000);
        const lanes = buildStageLanes([specToken], o, stageName, hasPrior);
        const res = await this.#runStage(
          accountId, lanes, [specToken], stageName, limit, end, o, o.mode === 'fallback' && next, baseline,
          allRequestedAccelerators,
        );
        if (this.winner || signal.aborted || res === 'aborted') return;
      }
    } finally {
      if (baseline && this.sweepBaseline) {
        await this.sweepBaseline(accountId, baseline, this.winner?.endpoint, allRequestedAccelerators).catch(e => {
          this.log('Baseline cleanup warning: ' + e.message, accountId);
        });
      }
    }
  }
}
