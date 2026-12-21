#!/usr/bin/env node
import { readJson, writeJson } from '../lib/storage.mjs';
import { request } from '../lib/bridge-client.mjs';

const important = new Set([
  'sniper_won', 'sniper_failed', 'sniper_tier_limit', 'job_completed', 'job_failed',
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

async function hook(input) {
  const pre = input?.hookEventName === 'PreInvocation';
  const stop = input?.hookEventName === 'Stop' && input.terminationReason === 'NO_TOOL_CALL' &&
    input.continuationActive === false;
  if (!pre && !stop) return {};
  const endpoint = readJson('daemon-endpoint.json', null);
  if (!endpoint) return {};
  const {events, idleSessions = []} = await request(endpoint, 'inbox', {peek:1}, {timeoutMs:90, method:'GET'});
  const types = new Set(events.map(event => event.type).filter(type => important.has(type)));
  if (types.size) {
    const message = '[Colab Supervisor] Unread Colab events (' + [...types].join(', ') +
      '). Run colab_inbox / colab_job_status';
    if (pre) return {injectSteps:[{systemMessage:{systemMessage:message + ' to inspect.'}}]};
    return {decision:'continue', reason:message + ' before stopping.'};
  }

  // Stop-hook guardrail: ONLY remind to release a runtime AFTER a training job on it has COMPLETED.
  // Never prompt to release a newly acquired runtime or one retained after failure/cancel for debugging & code fixes!
  const completedIdle = stop ? idleSessions.filter(s => s.lastJobStatus === 'completed') : [];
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
