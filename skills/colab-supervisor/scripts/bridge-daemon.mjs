#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { api, readOnly } from '../../../lib/api.mjs';
import { Supervisor } from '../../../lib/supervisor.mjs';
import { acquireLock, dataDir, writeJson } from '../../../lib/storage.mjs';
import { scrubObject, scrubSecrets } from '../../../lib/redact.mjs';
import { runningEndpoint } from '../../../lib/bridge-client.mjs';

async function parameters(req, url) {
  if (req.method === 'GET') {
    const p = Object.fromEntries(url.searchParams);
    for (const key of ['localOnly','force','peek','sniper','highMem','includeVerbose','panelVisible']) {
      if (key in p) p[key] = ['1','true'].includes(p[key]);
    }
    return p;
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw Object.assign(new Error('Request too large'), {status:413});
    chunks.push(chunk);
  }
  if (!size) return {};
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new Error('Invalid JSON request'); }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected JSON object');
  return value;
}

function stream(req, res, events, url) {
  res.writeHead(200, {'Content-Type':'text/event-stream', Connection:'keep-alive'});
  const send = event => {
    const data = JSON.stringify(scrubObject(event));
    if (!res.write('id: ' + event.cursor + '\nevent: ' + event.type + '\ndata: ' + data + '\n\n')) {
      if (res.writableLength > 1024 * 1024) res.destroy();
    }
  };
  const previous = req.headers['last-event-id'] || url.searchParams.get('cursor');
  const start = events.events.findIndex(e => e.cursor === previous);
  if (start !== -1) for (const event of events.events.slice(start + 1)) send(event);
  send({type:previous && start === -1 ? 'reset' : 'ready', cursor:events.cursor});
  events.subscribers.add(send);
  const timer = setInterval(() => res.write(': ping\n\n'), 15000);
  res.once('close', () => {
    events.subscribers.delete(send);
    clearInterval(timer);
  });
}

export async function startDaemon(options = {}) {
  let release;
  for (let i = 0; !release; ++i) {
    try { release = acquireLock('bridge', 0); }
    catch (e) {
      if (e.code !== 'ELOCKED' || i > 50) throw e;
      const active = await runningEndpoint();
      if (active) return {alreadyRunning:true, pid:active.pid, port:active.port, instanceId:active.instanceId};
      await sleep(50);
    }
  }
  const instanceId = randomUUID();
  const token = randomBytes(32).toString('hex');
  const daemonIdleMs = Number(options.daemonIdleMs ?? process.env.COLAB_SUPERVISOR_DAEMON_IDLE_MS ?? 30 * 60 * 1000);
  let service, boot, closing, idleTimer;
  let lastDemandAt = Date.now();
  const isBusy = () => Boolean(
    service && (
      service.state.sessions.length > 0 ||
      service.sniper.state.status === 'running' ||
      service.runner.hasActiveJobs() ||
      service.mounting.size > 0 ||
      service.allocating.size > 0 ||
      service.adopting.size > 0
    )
  );
  const server = http.createServer({ noDelay: true }, async (req, res) => {
    res.setHeader('Cache-Control','no-store');
    const respond = (status, payload, etag = false) => {
      const data = JSON.stringify(scrubObject(payload ?? {ok:true}));
      if (etag) {
        const tag = '"' + createHash('sha256').update(data).digest('hex') + '"';
        res.setHeader('ETag', tag);
        if (req.headers['if-none-match'] === tag) return res.writeHead(304).end();
      }
      const buf = Buffer.from(data, 'utf8');
      res.writeHead(status, {
        'Content-Type':'application/json; charset=utf-8',
        'Content-Length':buf.length,
      }).end(buf);
    };
    try {
      const received = Buffer.from(req.headers['x-colab-bridge-token'] || '');
      if (received.length !== token.length || !timingSafeEqual(received, Buffer.from(token))) {
        return res.writeHead(401).end('{"error":"Unauthorized"}');
      }
      if ((req.method === 'GET' || req.method === 'POST') &&
          (req.url === '/api/health' || req.url?.startsWith('/api/health?'))) {
        return res.writeHead(200, {'Content-Type':'application/json; charset=utf-8'})
          .end(JSON.stringify({ok:true, instanceId, pid:process.pid}));
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/events' && req.method === 'GET') return stream(req, res, service.events, url);
      if (!url.pathname.startsWith('/api/')) return respond(404, {error:'Unknown route'});
      const route = url.pathname.slice(5);
      if (req.method !== 'POST' && !(req.method === 'GET' && readOnly.has(route))) {
        return respond(405, {error:'Use POST for actions'});
      }
      if (route === 'daemon/stop') {
        res.once('finish', close);
        return respond(200, {stopping:true});
      }
      const params = await parameters(req, url);
      const passive = (
        route === 'wait' ||
        (route === 'panel/snapshot' && !params.force) ||
        (route === 'overview' && !params.force) ||
        route === 'jobs/list' || route === 'jobs/get' || route === 'jobs/logs' ||
        route === 'settings/get' || route === 'vault/list-masked' ||
        route === 'accounts/list' || route === 'sniper/status' || route === 'console/history' ||
        (route === 'inbox' && Boolean(params.peek))
      );
      if (!passive) lastDemandAt = Date.now();
      if (route !== 'inbox' && !((route === 'overview' || route === 'panel/snapshot') && params.localOnly)) await boot;
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const result = await api(service, route, params, controller.signal);
      respond(200, result, route === 'overview');
    } catch (e) {
      if (res.headersSent) return res.destroy();
      try {
        respond(e.status >= 400 && e.status < 600 ? e.status : 400,
          {error:e.message, code:e.code, tosHint:e.tosHint});
      } catch { res.writeHead(500).end('{"error":"Internal daemon error"}'); }
    }
  });
  function close() {
    closing ??= (async () => {
      clearInterval(idleTimer);
      fs.rmSync(path.join(dataDir(), 'daemon-endpoint.json'), {force:true});
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      try {
        await Promise.race([
          (async () => { await boot; await service.close(); })(),
          sleep(5000, null, {ref:false}),
        ]);
        await closed;
      } finally {
        fs.rmSync(path.join(dataDir(), 'daemon-endpoint.json'), {force:true});
        release();
      }
    })();
    return closing;
  }
  try {
    service = new Supervisor(instanceId, options);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = {pid:process.pid, port:server.address().port, token, instanceId, startedAt:Date.now()};
    writeJson('daemon-endpoint.json', endpoint);
    boot = service.start().catch(e => { service.errors.startup = scrubSecrets(e.message); });
    if (Number.isFinite(daemonIdleMs) && daemonIdleMs > 0) {
      const checkMs = Math.min(30000, Math.max(25, Math.floor(daemonIdleMs / 2)));
      idleTimer = setInterval(() => {
        if (isBusy()) { lastDemandAt = Date.now(); return; }
        if (Date.now() - lastDemandAt >= daemonIdleMs) void close();
      }, checkMs);
      idleTimer.unref?.();
    }
    return {ready:true, endpoint, service, boot, close};
  } catch (e) {
    clearInterval(idleTimer);
    server.close();
    release();
    throw e;
  }
}

export function notifyDesktop(title, body, run = execFile) {
  const script = `on run argv
    display notification (item 2 of argv) with title (item 1 of argv)
  end run`;
  run('/usr/bin/osascript', ['-e', script, title, body], {timeout:5000}, () => {});
}

const LOGGED_EVENTS = new Set([
  'sniper_won', 'sniper_failed', 'job_completed', 'job_failed',
  'idle_warning', 'auto_stopped_idle', 'cleanup_failed', 'drive_consent',
]);

async function attachToRunningDaemon(endpoint) {
  return new Promise(resolve => {
    const req = http.request({
      hostname:'127.0.0.1', port:endpoint.port, method:'GET', path:'/events',
      headers:{'X-Colab-Bridge-Token':endpoint.token},
    }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(false); return; }
      console.log(JSON.stringify({
        ready:true, alreadyRunning:true, mode:'attached',
        pid:endpoint.pid, port:endpoint.port, instanceId:endpoint.instanceId,
      }));
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
          if (!dataLine) continue;
          try {
            const ev = JSON.parse(dataLine.slice(6));
            if (LOGGED_EVENTS.has(ev.type)) console.log(JSON.stringify({event:ev.type, cursor:ev.cursor, data:ev.data}));
          } catch {}
        }
      });
      res.on('end', () => resolve(true));
      res.on('close', () => resolve(true));
      res.on('error', () => resolve(true));
    });
    req.on('error', () => resolve(false));
    const stop = () => { req.destroy(); resolve(true); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    req.end();
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  const detached = process.argv.includes('--detached') || process.argv.includes('--no-attach');
  try {
    const enabled = process.platform === 'darwin' && process.env.COLAB_SUPERVISOR_NO_NOTIFY !== '1';
    let daemon = await startDaemon({notifier:enabled ? notifyDesktop : undefined});
    if (daemon.alreadyRunning) {
      if (detached) console.log(JSON.stringify(daemon));
      else {
        const active = await runningEndpoint();
        const attached = active ? await attachToRunningDaemon(active) : false;
        if (!attached) {
          daemon = await startDaemon({notifier:enabled ? notifyDesktop : undefined});
          if (daemon.alreadyRunning) console.log(JSON.stringify(daemon));
        }
      }
    }
    if (!daemon.alreadyRunning) {
      const {pid, port, instanceId} = daemon.endpoint;
      console.log(JSON.stringify({ready:true, mode:'primary', pid, port, instanceId}));
      if (!detached) {
        daemon.service.events.subscribers.add(ev => {
          if (LOGGED_EVENTS.has(ev.type)) console.log(JSON.stringify({event:ev.type, cursor:ev.cursor, data:ev.data}));
        });
      }
      process.once('SIGTERM', daemon.close);
      process.once('SIGINT', daemon.close);
    }
  } catch (e) {
    console.error(scrubSecrets(e.message));
    process.exitCode = 1;
  }
}
