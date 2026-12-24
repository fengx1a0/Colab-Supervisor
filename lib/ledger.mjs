import { readJson, updateJson } from './storage.mjs';

const DAY = 86_400_000;
const TTL = 90 * DAY;
const PRICES = 'cu-prices.json';

const HIGH_MEM_ONLY = new Set(['L4', 'G4', 'H100', 'V5E1', 'V6E1']);

// Estimates in CU/hour; a single-runtime observation takes precedence.
export const REFERENCE_PRICES = Object.freeze({
  CPU: [0.07, 0.15],
  T4: [1.32, 1.96],
  L4: [2.73, 2.73],
  A100: [9.59, 13.10],
  H100: [29.40, 29.40],
  G4: [12.35, 12.35],
  V5E1: [3.43, 3.43],
  V6E1: [3.43, 3.43],
});

function priceKey(accelerator, highMem) {
  const raw = String(accelerator ?? '').trim().toUpperCase().replace(/-/g, '');
  if (!raw || raw === 'NONE' || raw === 'DEFAULT' || raw === 'CPU' || raw === 'ACCELERATOR_TYPE_UNSPECIFIED') {
    const hm = highMem === true || /^(1|hm|high[_ -]?(mem(ory)?|ram))$/i.test(String(highMem ?? '').trim());
    return { device: 'CPU', hm, key: 'CPU:' + (hm ? 'hm' : 'standard') };
  }
  if (raw === 'A100_80G' || raw === 'A10080G' || raw === 'A100_80') return { device: 'A100', hm: true, key: 'A100:hm' };
  if (raw === 'A100_40G' || raw === 'A10040G' || raw === 'A100_40') return { device: 'A100', hm: false, key: 'A100:standard' };
  const device = raw;
  const hm = HIGH_MEM_ONLY.has(device) || highMem === true || /^(1|hm|high[_ -]?(mem(ory)?|ram))$/i.test(String(highMem ?? '').trim());
  return { device, hm, key: device + ':' + (hm ? 'hm' : 'standard') };
}

let cachedPrices = null;
let cachedPricesAt = 0;
let cachedPricesEnv = '';

function readPrices() {
  const envKey = (process.env.COLAB_SUPERVISOR_DATA_DIR || '') + '\0' + (process.env.PLUGIN_DATA || '');
  const now = Date.now();
  if (cachedPrices && envKey === cachedPricesEnv && now - cachedPricesAt < 1000) return cachedPrices;
  cachedPrices = readJson(PRICES, {});
  cachedPricesAt = now;
  cachedPricesEnv = envKey;
  return cachedPrices;
}

export function priceFor(accelerator, highMem = false) {
  const { device, hm, key } = priceKey(accelerator, highMem);
  return readPrices()[key]?.rate ?? REFERENCE_PRICES[device]?.[Number(hm)] ?? null;
}

export function calibratePrice(accelerator, highMem, ccu) {
  const { device, key } = priceKey(accelerator, highMem);
  const rate = Number(ccu?.consumptionRateHourly);
  if (!Object.hasOwn(REFERENCE_PRICES, device) || Number(ccu?.assignmentsCount) !== 1 ||
      !Number.isFinite(rate) || rate <= 0) return false;
  cachedPrices = updateJson(PRICES, {}, prices => ({
    ...prices, [key]: { rate, updatedAt: new Date().toISOString() },
  }));
  cachedPricesAt = Date.now();
  cachedPricesEnv = (process.env.COLAB_SUPERVISOR_DATA_DIR || '') + '\0' + (process.env.PLUGIN_DATA || '');
  return true;
}

const round = value => Number(value.toFixed(6));
const timestamp = date => typeof date === 'number' ? date : Date.parse(date);
const iso = ms => new Date(ms).toISOString();

function grants(account, now) {
  const batches = [];
  function add(id, amountCu, grantedAt, expiresAt, note = '') {
    if (amountCu > 0 && Number.isFinite(amountCu) && grantedAt <= now && expiresAt > now) {
      batches.push({ id, amountCu, grantedAt, expiresAt, note });
    }
  }
  for (const batch of account.customBatches ?? []) {
    const start = timestamp(batch.grantedAt);
    add(batch.id, Number(batch.amountCu), start,
      batch.expiresAt ? timestamp(batch.expiresAt) : start + TTL, batch.note);
  }
  const { billingDay, monthlyGrantCu } = account;
  if (billingDay >= 1 && billingDay <= 31 && monthlyGrantCu > 0) {
    // Recompute the billing day independently in UTC: Jan 31 -> Feb 28 -> Mar 31.
    const date = new Date(now);
    const year = date.getUTCFullYear();
    for (let offset = 0; offset <= 3; offset++) {
      const month = date.getUTCMonth() - offset;
      const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
      const start = Date.UTC(year, month, Math.min(billingDay, lastDay));
      add('monthly-' + iso(start).slice(0, 7), Number(monthlyGrantCu), start, start + TTL);
    }
  }
  return batches.sort((a, b) => a.grantedAt - b.grantedAt || a.expiresAt - b.expiresAt);
}

export function computeLedger(account, previewRate, now = Date.now()) {
  now = Number(now);
  const ccu = account.lastCcu;
  const known = ccu?.currentBalance != null && Number.isFinite(Number(ccu.currentBalance));
  const currentBalance = known ? Math.max(0, Number(ccu.currentBalance)) : null;
  const rate = Number(previewRate ?? ccu?.consumptionRateHourly);
  const burnRate = Number.isFinite(rate) && rate > 0 ? rate : 0;
  const batches = grants(account, now);
  // FIFO consumption means the *remaining* units belong to the newest grants first.
  let unallocated = currentBalance;
  let soonest = Infinity;
  let expiringCu = 0;
  for (let i = batches.length - 1; i >= 0; --i) {
    const batch = batches[i];
    const available = known ? Math.min(batch.amountCu, unallocated) : null;
    batch.remainingCu = known ? round(available) : null;
    if (known) unallocated = round(unallocated - available);
    if (available > 0 && batch.expiresAt <= soonest) {
      if (batch.expiresAt < soonest) expiringCu = 0;
      expiringCu += available;
      soonest = batch.expiresAt;
    }
    batch.grantedAt = iso(batch.grantedAt);
    batch.expiresAt = iso(batch.expiresAt);
  }
  return {
    currentBalance, burnRate,
    remainingHours: known && burnRate ? round(currentBalance / burnRate) : null,
    unknownExpiryCu: unallocated, batches, expiringCu: known ? round(expiringCu) : null,
    expiresAt: Number.isFinite(soonest) ? iso(soonest) : null,
    daysLeft: Number.isFinite(soonest) ? Math.ceil((soonest - now) / DAY) : null,
  };
}
