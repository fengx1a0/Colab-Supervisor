import { scrubObject } from './redact.mjs';

export const VERBOSE_EVENTS = new Set(['sniper_log', 'sniper_retry']);

const critical = new Set(['sniper_won', 'sniper_failed', 'job_completed', 'job_failed',
  'idle_warning', 'auto_stopped_idle', 'cleanup_failed', 'drive_consent']);

export class EventQueue {
  sequence = 0;
  events = [];
  subscribers = new Set();
  constructor(instanceId, inbox, save) {
    Object.assign(this, {instanceId, inbox, save});
  }
  get cursor() { return this.instanceId + ':' + this.sequence; }

  emit = (type, payload) => {
    const seq = ++this.sequence;
    const event = {type, seq, cursor:this.cursor, ts:Date.now(), data:scrubObject(payload)};
    this.events.push(event);
    if (this.events.length > 256) this.events.shift();
    const skipForJob = (type === 'sniper_won' || type === 'sniper_failed') && Boolean(payload?.forJob);
    if (critical.has(type) && !skipForJob) {
      this.inbox.push(event);
      if (this.inbox.length > 256) this.inbox.shift();
      this.save();
    }
    for (const fn of this.subscribers) fn(event);
  };

  ackBy(predicate) {
    if (typeof predicate !== 'function' || !this.inbox.length) return 0;
    const before = this.inbox.length;
    for (let i = this.inbox.length - 1; i >= 0; i--) {
      if (predicate(this.inbox[i])) this.inbox.splice(i, 1);
    }
    const removed = before - this.inbox.length;
    if (removed > 0) this.save();
    return removed;
  }

  drain(peek) {
    const events = [...this.inbox];
    if (!peek && events.length) {
      this.inbox.length = 0;
      this.save();
    }
    return {events, cursor:this.cursor};
  }

  async wait({cursor, jobId, sniper, includeVerbose = false, timeoutSec = 60, stallSec = 0}, signal) {
    const [id, raw] = String(cursor || this.cursor).split(':');
    const seq = Number(raw);
    const reset = id !== this.instanceId || !Number.isSafeInteger(seq) ||
      seq < (this.events[0]?.seq ?? 1) - 1 || seq > this.sequence;
    const matches = e =>
      (includeVerbose || !VERBOSE_EVENTS.has(e.type)) &&
      (!jobId || e.data?.jobId === jobId || e.data?.id === jobId) &&
      (!sniper || e.type.startsWith('sniper_'));
    const snapshot = status => ({
      cursor:this.cursor, status, events:this.events.filter(e => (reset || e.seq > seq) && matches(e))
    });
    const initial = snapshot(reset ? 'reset' : 'events');
    if (reset || initial.events.length) return initial;
    const timeout = Math.max(0, Math.min(3600, Number(timeoutSec)));
    const stall = Number(stallSec) > 0 && Number(stallSec) < timeout;
    return new Promise(resolve => {
      const finish = status => {
        clearTimeout(timer);
        this.subscribers.delete(listener);
        signal?.removeEventListener('abort', abort);
        resolve(snapshot(status));
      };
      const listener = e => { if (matches(e)) finish('events'); };
      const abort = () => finish('aborted');
      const timer = setTimeout(() => finish(stall ? 'stalled' : 'timeout'), (stall ? stallSec : timeout) * 1000);
      this.subscribers.add(listener);
      signal?.addEventListener('abort', abort, {once:true});
      if (signal?.aborted) abort();
    });
  }
}
