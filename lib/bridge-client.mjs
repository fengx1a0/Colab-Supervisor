import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { pidAlive, readJson } from './storage.mjs';

const daemon = fileURLToPath(new URL('../skills/colab-supervisor/scripts/bridge-daemon.mjs', import.meta.url));

export function request(endpoint, route, params = {}, {timeoutMs = 600000, method = 'POST', signal} = {}) {
  const body = method === 'GET' ? '' : JSON.stringify(params);
  const path = '/api/' + route + (method === 'GET' ? '?' + new URLSearchParams(params) : '');
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname:'127.0.0.1', port:endpoint.port, method, path, agent:false,
      signal:signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers:{'X-Colab-Bridge-Token':endpoint.token, 'Content-Type':'application/json',
        'Content-Length':Buffer.byteLength(body)}
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        let data;
        try { data = JSON.parse(text); }
        catch { reject(new Error('Invalid daemon response')); return; }
        if (res.statusCode >= 400) {
          reject(Object.assign(new Error(data.error ?? 'Daemon request failed'), {
            code:data.code, status:res.statusCode, tosHint:data.tosHint
          }));
        } else resolve(data);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function runningEndpoint() {
  const endpoint = readJson('daemon-endpoint.json', null);
  if (!endpoint || !pidAlive(endpoint.pid)) return null;
  try {
    const health = await request(endpoint, 'health', {}, {timeoutMs:800});
    if (health.instanceId === endpoint.instanceId) return endpoint;
  } catch {}
  return null;
}

async function start() {
  const running = await runningEndpoint();
  if (running) return running;
  const child = spawn(process.execPath, [daemon, '--detached'], {detached:true, stdio:'ignore'});
  child.unref();
  let error;
  child.on('error', e => { error = e; });
  for (let i = 0; i < 100; ++i) {
    await delay(50);
    if (error) throw error;
    const endpoint = await runningEndpoint();
    if (endpoint) return endpoint;
    if (child.exitCode) break;
  }
  throw new Error('Colab daemon failed to start');
}

let starting;
export async function bridgeCall(route, params = {}, options = {}) {
  starting ??= start().finally(() => { starting = null; });
  const endpoint = await starting;
  const timeoutMs = Math.max(600000, (params.timeoutSec || params.waitSec || 0) * 1000 + 10000,
    (params.timeoutMs || 0) + 10000);
  return request(endpoint, route, params, {timeoutMs, ...options});
}
