#!/usr/bin/env node
import { readJson, writeJson, updateJson } from '../lib/storage.mjs';
import { request } from '../lib/bridge-client.mjs';

const important = new Set([
  'sniper_won', 'sniper_failed', 'job_completed', 'job_failed',
  'idle_warning', 'auto_stopped_idle', 'cleanup_failed', 'drive_consent',
]);

async function inputJson() {
  const timeout = setTimeout(() => process.stdin.destroy(), 55);
  try {
    let text = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      text += chunk;
      if (text.length > 65536) return null;
    }
    return JSON.parse(text);
  } finally { clearTimeout(timeout); }
}

function parseCursor(cursor) {
  const [instanceId, rawSeq] = String(cursor || '').split(':');
  const seq = Number(rawSeq);
  return instanceId && Number.isSafeInteger(seq) ? { instanceId, seq } : null;
}

function isSupersededFailure(event, jobs) {
  if (event?.type !== 'job_failed') return false;
  const sid = event.data?.sessionId;
  if (!sid || !Array.isArray(jobs) || !jobs.length) return false;
  const idx = event.data?.jobId ? jobs.findIndex(j => j.id === event.data.jobId) : -1;
  const later = idx >= 0
    ? jobs.slice(idx + 1)
    : jobs.filter(j => j.id !== event.data?.jobId && (j.createdAt || 0) >= (event.ts || 0));
  return later.some(j => j.sessionId === sid && j.status !== 'failed' && j.status !== 'cancelled');
}

function getSeenMap(seen) {
  const map = (seen && typeof seen.instances === 'object' && seen.instances && !Array.isArray(seen.instances))
    ? { ...seen.instances }
    : {};
  if (typeof seen?.instanceId === 'string' && Number.isSafeInteger(seen?.lastSeenSeq)) {
    map[seen.instanceId] = Math.max(map[seen.instanceId] ?? 0, seen.lastSeenSeq);
  }
  return map;
}

async function hook(input) {
  const pre = input?.hookEventName === 'PreInvocation';
  const stop = input?.hookEventName === 'Stop' && input.terminationReason === 'NO_TOOL_CALL' &&
    input.continuationActive === false;
  if (!pre && !stop) return {};
  const endpoint = readJson('daemon-endpoint.json', null);
  if (!endpoint) return {};
  const {events = [], idleSessions = []} = await request(endpoint, 'inbox', {peek:1}, {timeoutMs:90, method:'GET'});
  const daemonState = readJson('daemon-state.json', null);
  const sniperDismissedAt = Number(readJson('ui-dismissed.json', null)?.sniperDismissedAt) || 0;
  const seenMap = getSeenMap(readJson('hook-seen.json', null));
  const jobs = Array.isArray(daemonState?.jobs) ? daemonState.jobs : [];
  const freshEvents = events.filter(event => {
    if (!important.has(event?.type)) return false;
    if ((event.type === 'sniper_failed' || event.type === 'sniper_won') && sniperDismissedAt > 0 &&
        (Number(event.data?.startedAt) || Number(event.ts) || 0) <= sniperDismissedAt) {
      return false;
    }
    if (isSupersededFailure(event, jobs)) return false;
    const parsed = parseCursor(event.cursor);
    if (parsed && parsed.seq <= (seenMap[parsed.instanceId] ?? 0)) {
      return false;
    }
    return true;
  });
  if (freshEvents.length) {
    const advances = new Map();
    for (const ev of events) {
      const parsed = parseCursor(ev?.cursor);
      if (parsed) {
        advances.set(parsed.instanceId, Math.max(advances.get(parsed.instanceId) ?? 0, parsed.seq));
      }
    }
    if (advances.size > 0) {
      updateJson('hook-seen.json', {}, prev => {
        const merged = getSeenMap(prev);
        for (const [instId, seq] of advances) {
          const nextSeq = Math.max(merged[instId] ?? 0, seq);
          delete merged[instId];
          merged[instId] = nextSeq;
        }
        const keys = Object.keys(merged);
        while (keys.length > 16) delete merged[keys.shift()];
        return { instances: merged, updatedAt: Date.now() };
      });
    }
    const types = [...new Set(freshEvents.map(event => event.type))];
    const message = '[Colab Supervisor] Unread Colab events (' + types.join(', ') +
      '). Run colab_inbox / colab_job_status';
    if (pre) return {injectSteps:[{systemMessage:{systemMessage:message + ' to inspect.'}}]};
    return {decision:'continue', reason:message + ' before stopping.'};
  }

  // Stop-hook guardrail: ONLY remind to release a runtime AFTER a training job on it has COMPLETED
  // and the user has NOT pinned keepalive on that runtime!
  // Never prompt to release a newly acquired runtime, a pinned keepalive runtime, or one retained after failure/cancel for debugging!
  const completedIdle = stop ? idleSessions.filter(s => s.lastJobStatus === 'completed' && !s.pinKeepAlive) : [];
  if (completedIdle.length > 0) {
    const sig = completedIdle.map(s => `${s.id}:${s.lastActivityAt || 0}`).sort().join('|');
    const prev = readJson('stop-idle-reminder.json', null);
    if (prev?.sig !== sig) {
      writeJson('stop-idle-reminder.json', { sig, remindedAt: Date.now() });
      const list = completedIdle.map(s => `${s.accelerator}(${s.endpoint})`).join(', ');
      return {
        decision: 'continue',
        reason: `[Colab Supervisor] Training completed on Colab runtime [${list}] and no active or queued job is running. If the overall training task is completely finished (and the user did not ask to keep the instance), call colab_runtime_stop now and verify 0.00 CU/hr via colab_status(force:true). If further training/evaluation runs remain, reuse this sessionId instead of releasing it.`,
      };
    }
  }
  return {};
}

// The lifecycle protocol always expects one object, even on a broken pipe or offline daemon.
let result = {};
try { result = await hook(await inputJson()); } catch {}
process.stdout.write(JSON.stringify(result) + '\n');
