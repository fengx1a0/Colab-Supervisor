import { readJson, updateJson } from './storage.mjs';

const CALIBRATION = 'eta-calibration.json';
const MAX_HISTORY = 240;
const finite = Number.isFinite;
const fraction = n => Math.max(0, Math.min(1, n));
const seconds = clock => clock.split(':').reduce((sum, n) => sum * 60 + Number(n), 0);
const fields = {
  loss: 'loss', val_loss: 'valLoss', eval_loss: 'valLoss', learning_rate: 'lr', lr: 'lr',
  epoch: 'epoch', step: 'step', global_step: 'step', grad_norm: 'gradNorm',
};

export function parseProgressLine(input) {
  const line = input.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const out = {};
  const marker = line.indexOf('COLAB_PROGRESS ');
  if (marker !== -1) {
    let event;
    try { event = JSON.parse(line.slice(marker + 'COLAB_PROGRESS '.length)); }
    catch { return {}; }
    if (!event || typeof event !== 'object') return {};
    for (const key of ['step', 'totalSteps', 'epoch', 'totalEpochs', 'progress', 'loss', 'valLoss', 'lr', 'etaSec']) {
      if (finite(event[key])) out[key] = event[key];
    }
    if (event.metrics && typeof event.metrics === 'object') {
      out.metrics = Object.fromEntries(Object.entries(event.metrics)
        .filter(([k, v]) => k.length <= 80 && finite(v)).slice(0, 64));
      for (const [field, key] of Object.entries(fields)) {
        if (finite(out.metrics[field])) out[key] ??= out.metrics[field];
      }
    }
  } else {
    // Trainer's Python repr isn't JSON. Extract only known numeric fields, never evaluate the log.
    const metric = /\b(loss|val_loss|eval_loss|learning_rate|lr|epoch|step|global_step|grad_norm)\b['"]?\s*[:=]\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/gi;
    for (const [, name, n] of line.matchAll(metric)) {
      if (finite(+n)) out[fields[name.toLowerCase()]] = +n;
    }
    const epoch = /\bepoch[: =]+(\d+)\s*\/\s*(\d+)/i.exec(line);
    if (epoch) [out.epoch, out.totalEpochs] = [+epoch[1], +epoch[2]];
    const counter = /(?:^|[\s|:])(\d+)\s*\/\s*(\d+)\b/.exec(line.replace(epoch?.[0] ?? '', ''));
    if (counter) [out.step, out.totalSteps] = [+counter[1], +counter[2]];
    const clock = /(?:<|\bETA:\s*)(\d+(?::\d\d){1,2})/i.exec(line);
    if (clock) out.etaSec = seconds(clock[1]);
    const percent = /(\d+(?:\.\d+)?)%\s*\|/.exec(line);
    if (percent && !counter) out.progress = +percent[1] / 100;
  }
  for (const key of ['totalEpochs', 'totalSteps']) if (!(out[key] > 0)) delete out[key];
  if (out.progress != null) out.progress = fraction(out.progress);
  return out;
}

export function recordCalibration(key, durationSec) {
  if (!key || !finite(durationSec) || durationSec <= 0) return;
  updateJson(CALIBRATION, {}, data => {
    const history = Object.hasOwn(data, key) ? data[key] : [];
    delete data[key];
    data[key] = [...history, durationSec].slice(-21);
    return Object.fromEntries(Object.entries(data).slice(-256));
  });
}

export function medianCalibration(key) {
  if (!key) return null;
  const data = readJson(CALIBRATION, {});
  if (!Object.hasOwn(data, key)) return null;
  const values = data[key].filter(finite).sort((a, b) => a - b);
  const n = values.length;
  return n ? (values[Math.floor(n / 2)] + values[Math.floor((n - 1) / 2)]) / 2 : null;
}

export function estimateEta({
  now = Date.now(), startedAt, progress, etaSec, counter, smoothedRate, steps = [],
  estimatedMinutes, calibrationSec,
}) {
  const elapsed = Math.max(0, (now - startedAt) / 1000);
  const result = (tier, source, sec) => {
    const remainingSeconds = finite(sec) ? Math.max(0, Math.round(sec)) : null;
    return { tier, source, remainingSeconds, estimatedEndAt: remainingSeconds == null ? null : now + remainingSeconds * 1000 };
  };
  if (progress >= 1) return result(1, 'complete', 0);
  if (finite(etaSec)) return result(1, 'reported', etaSec);
  if (counter && progress > 0 && elapsed > 0) return result(1, 'counter', elapsed * (1 - progress) / progress);
  const completed = steps.filter(s => s.status === 'completed' && s.endedAt > s.startedAt);
  const pending = steps.filter(s => s.status === 'running' || s.status === 'pending');
  if (completed.length && pending.length) {
    const averageMs = completed.reduce((sum, s) => sum + s.endedAt - s.startedAt, 0) / completed.length;
    const current = pending.find(s => s.status === 'running');
    const remaining = averageMs * pending.length - (current ? now - current.startedAt : 0);
    if (remaining > 0) return result(2, 'pipeline', remaining / 1000);
  }
  if (smoothedRate > 0) return result(3, 'smoothed', (1 - progress) / smoothedRate);
  if (calibrationSec > 0) return result(4, 'median', calibrationSec - elapsed);
  return result(4, 'estimate', estimatedMinutes > 0 ? estimatedMinutes * 60 - elapsed : null);
}

function appendLoss(history, point) {
  history.push(point);
  if (history.length <= MAX_HISTORY) return;
  // Online simplification: preserve endpoints and prefer keeping spikes and sparse samples.
  let drop = 1, least = Infinity;
  for (let i = 1; i < history.length - 1; i++) {
    const a = history[i - 1], b = history[i], c = history[i + 1];
    const span = Math.max(1, Math.abs(c.step - a.step));
    const score = span * (1 + Math.abs(2 * b.loss - a.loss - c.loss));
    if (score < least) [drop, least] = [i, score];
  }
  history.splice(drop, 1);
}

export class ProgressParser {
  constructor({ startedAt = Date.now(), estimatedMinutes, calibrationKey, state } = {}) {
    this.startedAt = startedAt;
    this.estimatedMinutes = estimatedMinutes;
    this.calibrationSec = medianCalibration(calibrationKey);
    this.state = { progress: 0, lossHistory: [] };
    for (const field of ['progress', 'step', 'totalSteps', 'epoch', 'totalEpochs', 'loss', 'valLoss',
      'gradNorm', 'lr', 'lossHistory', 'metrics', 'sampleAt', 'sample', 'smoothedRate', 'counter', 'etaAt']) {
      if (state?.[field] !== undefined) this.state[field] = state[field];
    }
    this.pending = '';
  }

  feed(line, now = Date.now()) {
    const event = parseProgressLine(line);
    const s = this.state;
    if (event.totalEpochs && event.epoch !== s.epoch) {
      delete s.step;
      delete s.totalSteps;
    }
    const { progress, etaSec, ...values } = event;
    Object.assign(s, values);
    let next = progress;
    if (next == null && event.step != null && s.totalSteps) {
      const inner = fraction(event.step / s.totalSteps);
      next = s.epoch && s.totalEpochs ? (s.epoch - 1 + inner) / s.totalEpochs : inner;
    }
    if (next != null) {
      next = fraction(next);
      if (s.sampleAt != null && next > s.sample && now > s.sampleAt) {
        const rate = (next - s.sample) * 1000 / (now - s.sampleAt);
        s.smoothedRate = s.smoothedRate ? 0.7 * s.smoothedRate + 0.3 * rate : rate;
      }
      if (s.progress !== next || s.sampleAt == null) {
        s.sampleAt = now;
        s.sample = next;
      }
      s.progress = next;
      s.counter = event.step != null && !!s.totalSteps;
      delete s.etaAt;
    }
    if (etaSec != null) s.etaAt = now + etaSec * 1000;
    if (event.loss != null) {
      const rawStep = s.step != null && s.epoch > 1 && s.totalSteps >= s.step
        ? (s.epoch - 1) * s.totalSteps + s.step
        : s.step;
      const prevStep = s.lossHistory.at(-1)?.step ?? 0;
      const step = rawStep != null && rawStep > prevStep ? rawStep : prevStep + 1;
      const point = { step, ts: now, loss: event.loss };
      if (event.valLoss != null) point.valLoss = event.valLoss;
      if (s.lr != null) point.lr = s.lr;
      appendLoss(s.lossHistory, point);
    }
    return s;
  }

  push(chunk, now = Date.now()) {
    const lines = (this.pending + chunk).split(/[\r\n]/);
    this.pending = lines.pop().slice(-65536);
    for (const line of lines) if (line) this.feed(line, now);
    return this.state;
  }

  snapshot(now = Date.now(), steps = []) {
    const { etaAt, sampleAt, sample, smoothedRate, counter, ...data } = this.state;
    const autoEta = estimateEta({
      now, steps, progress: data.progress, smoothedRate, counter,
      startedAt: this.startedAt, estimatedMinutes: this.estimatedMinutes,
      calibrationSec: this.calibrationSec, etaSec: etaAt == null ? null : (etaAt - now) / 1000,
    });
    return { ...data, autoEta };
  }
}
