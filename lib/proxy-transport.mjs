import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';

let macProxy;
let macProxyPending = null;
async function systemProxy() {
  if (process.platform !== 'darwin') return;
  if (macProxy && macProxy.expires > Date.now()) return macProxy.url;
  if (macProxyPending) return macProxyPending;
  macProxyPending = (async () => {
    const { stdout = '' } = await promisify(execFile)('/usr/sbin/scutil', ['--proxy'], { timeout: 2000 })
      .catch(() => ({}));
    const settings = Object.fromEntries([...stdout.matchAll(/^\s*(\w+)\s*:\s*(\S+)/gm)].map(m => m.slice(1)));
    let url;
    for (const type of ['HTTPS', 'HTTP', 'SOCKS']) {
      const host = settings[type + 'Proxy'];
      const port = settings[type + 'Port'];
      if (settings[type + 'Enable'] === '1' && host && port) {
        // macOS HTTPSProxy is an HTTP CONNECT proxy for HTTPS destinations.
        url = (type === 'SOCKS' ? 'socks5' : 'http') + '://' + host + ':' + port;
        break;
      }
    }
    macProxy = { url, expires: Date.now() + 60000 };
    return url;
  })().finally(() => {
    macProxyPending = null;
  });
  return macProxyPending;
}

export async function resolveProxy({ proxyMode = 'auto', customProxyUrl } = {}, target) {
  if (proxyMode === 'direct') return null;
  let value = customProxyUrl;
  if (proxyMode === 'auto') {
    const env = process.env;
    if (target) {
      const host = new URL(target).hostname;
      if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return null;
      for (const part of (env.NO_PROXY || env.no_proxy || '').split(',')) {
        const suffix = part.trim().replace(/^\*?\./, '').toLowerCase();
        if (suffix && (suffix === '*' || host === suffix || host.endsWith('.' + suffix))) return null;
      }
    }
    value = env.HTTPS_PROXY || env.HTTP_PROXY || env.ALL_PROXY || env.https_proxy ||
      env.http_proxy || env.all_proxy || await systemProxy();
    if (!value) return null;
  } else if (proxyMode !== 'custom') throw Error('Unsupported proxy mode');
  if (!URL.canParse(value)) throw Error('Invalid proxy URL');
  const proxy = new URL(value);
  if (!['http:', 'https:', 'socks5:'].includes(proxy.protocol) || !proxy.hostname) {
    throw Error('Use an HTTP, HTTPS or SOCKS5 proxy');
  }
  return proxy;
}

const moduleFor = url => url.protocol === 'https:' ? https : http;
const hostname = url => url.hostname.replace(/^\[|\]$/g, '');
const port = url => Number(url.port || (url.protocol === 'https:' ? 443 : 80));

function connectTunnel(proxy, target, signal) {
  const path = target.hostname + ':' + port(target);
  const headers = { Host: path };
  if (proxy.username || proxy.password) {
    const auth = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password);
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(auth).toString('base64');
  }
  return new Promise((resolve, reject) => {
    const req = moduleFor(proxy).request(proxy.origin, {
      method: 'CONNECT', path, headers, signal, agent: false,
    });
    req.on('error', reject);
    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(Error('Proxy CONNECT failed: ' + res.statusCode));
        return;
      }
      if (head.length) socket.unshift(head);
      socket.setNoDelay?.(true);
      socket.setKeepAlive?.(true, 10_000);
      resolve(socket);
    });
    req.end();
  });
}

// Consumes exactly n bytes even when a TCP packet spans multiple frames.
function byteReader(socket) {
  const iter = socket.iterator({ destroyOnReturn: false });
  let chunk = Buffer.alloc(0);
  return {
    async read(n) {
      const result = Buffer.allocUnsafe(n);
      for (let i = 0; i < n;) {
        if (!chunk.length) {
          const { done, value } = await iter.next();
          if (done) throw Error('Unexpected end of socket');
          chunk = value;
        }
        const count = chunk.copy(result, i);
        i += count;
        chunk = chunk.subarray(count);
      }
      return result;
    },
    async release() {
      await iter.return();
      if (chunk.length && !socket.destroyed) socket.unshift(chunk);
    },
  };
}

async function socksTunnel(proxy, target, signal) {
  signal.throwIfAborted();
  const socket = net.connect({ host: hostname(proxy), port: Number(proxy.port || 1080) });
  const abort = () => socket.destroy(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const { read, release } = byteReader(socket);
  try {
    await once(socket, 'connect', { signal });
    const user = Buffer.from(decodeURIComponent(proxy.username));
    const pass = Buffer.from(decodeURIComponent(proxy.password));
    const host = Buffer.from(hostname(target));
    if (Math.max(user.length, pass.length, host.length) > 255) throw Error('SOCKS5 field too long');
    const method = user.length || pass.length ? 2 : 0;
    socket.write(Buffer.from([5, 1, method]));
    const hello = await read(2);
    if (hello[0] !== 5 || hello[1] !== method) throw Error('SOCKS5 method rejected');
    if (method) {
      socket.write(Buffer.from([1, user.length, ...user, pass.length, ...pass]));
      const auth = await read(2);
      if (auth[0] !== 1 || auth[1]) throw Error('SOCKS5 credentials rejected');
    }
    const p = port(target);
    socket.write(Buffer.from([5, 1, 0, 3, host.length, ...host, p >> 8, p & 255]));
    const [version, status, , address] = await read(4);
    if (version !== 5 || status) throw Error('SOCKS5 connection failed: ' + status);
    const len = address === 3 ? (await read(1))[0] : ({ 1: 4, 4: 16 })[address];
    if (!len) throw Error('Invalid SOCKS5 reply');
    await read(len + 2);
    await release();
    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, 10_000);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    // The established tunnel may outlive the WebSocket handshake deadline.
    signal.removeEventListener('abort', abort);
  }
}

async function tunnelAgent(proxy, target, signal) {
  const tunnel = proxy.protocol === 'socks5:' ? socksTunnel : connectTunnel;
  const socket = await tunnel(proxy, target, signal);
  const host = hostname(target);
  const agent = new (moduleFor(target).Agent)({ keepAlive: false });
  agent.createConnection = () => target.protocol === 'https:'
    ? tls.connect({ socket, host, servername: net.isIP(host) ? undefined : host })
    : socket;
  return agent;
}

export async function colabFetch(url, options = {}, proxyConfig) {
  const target = new URL(url);
  const proxy = await resolveProxy(proxyConfig, target);
  const signal = options.signal || AbortSignal.timeout(60000);
  if (!proxy) return fetch(target, { ...options, signal });
  const request = new Request(target, { ...options, signal });
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  const headers = Object.fromEntries(request.headers);
  if (body) headers['content-length'] = body.length;
  headers['accept-encoding'] = 'identity';
  const agent = await tunnelAgent(proxy, target, signal);
  return new Promise((resolve, reject) => {
    const req = moduleFor(target).request(target, { agent, signal, method: request.method, headers },
      res => {
        const status = res.statusCode;
        const empty = request.method === 'HEAD' || [204, 205, 304].includes(status);
        if (empty) res.resume();
        const response = new Response(empty ? null : Readable.toWeb(res), { status, headers: res.headers });
        resolve(response);
      });
    req.on('error', reject);
    req.end(body);
  });
}

const maxMessage = 64 * 1024 * 1024;
function sendFrame(socket, opcode, payload) {
  const body = Buffer.from(payload);
  const n = body.length;
  if (n > maxMessage) throw Error('WebSocket message too large');
  const pos = n < 126 ? 2 : n <= 65535 ? 4 : 10;
  const header = Buffer.alloc(pos + 4);
  header[0] = 128 | opcode;
  header[1] = 128 | (pos === 2 ? n : pos === 4 ? 126 : 127);
  if (pos === 4) header.writeUInt16BE(n, 2);
  if (pos === 10) header.writeBigUInt64BE(BigInt(n), 2);
  const mask = randomBytes(4);
  mask.copy(header, pos);
  for (let i = 0; i < n; i++) body[i] ^= mask[i % 4];
  socket.write(Buffer.concat([header, body]));
}

async function* messages(socket) {
  const { read, release } = byteReader(socket);
  let current, size = 0, parts = [];
  try {
    for (;;) {
      const [a, b] = await read(2);
      const final = a & 128, opcode = a & 15;
      if (a & 112 || b & 128) throw Error('Invalid WebSocket flags');
      let n = b & 127;
      if (n === 126) n = (await read(2)).readUInt16BE();
      if (n === 127) n = Number((await read(8)).readBigUInt64BE());
      if (opcode >= 8) {
        if (!final || n > 125) throw Error('Invalid WebSocket control frame');
        const data = await read(n);
        if (opcode === 8) return;
        if (opcode === 9) sendFrame(socket, 10, data);
        else if (opcode !== 10) throw Error('Unknown WebSocket control frame');
        continue;
      }
      if (opcode > 2 || (opcode === 0) !== Boolean(current)) throw Error('Bad WebSocket continuation');
      current ||= opcode;
      size += n;
      if (size > maxMessage || parts.length >= 65536) throw Error('WebSocket message too large');
      parts.push(await read(n));
      if (final) {
        const data = Buffer.concat(parts, size);
        yield current === 1 ? new TextDecoder('utf8', { fatal: true }).decode(data) : data;
        current = undefined;
        parts = [];
        size = 0;
      }
    }
  } finally {
    await release();
  }
}

// Node 22 WebSocket builds vary in custom-header support. Use the same HTTP
// upgrade path for direct and tunneled requests. No extensions are negotiated.
export async function openWebSocket(wsUrl, { headers, proxyConfig, signal } = {}) {
  const target = new URL(wsUrl);
  if (!['ws:', 'wss:'].includes(target.protocol)) throw Error('Invalid WebSocket URL');
  target.protocol = target.protocol === 'wss:' ? 'https:' : 'http:';
  const proxy = await resolveProxy(proxyConfig, target);
  const timeout = AbortSignal.timeout(20000);
  const handshake = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const agent = proxy ? await tunnelAgent(proxy, target, handshake) : false;
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  return new Promise((resolve, reject) => {
    const req = moduleFor(target).request(target, {
      agent, signal: handshake,
      headers: {
        ...headers, Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key,
      },
    });
    req.on('error', reject);
    req.on('response', res => {
      res.resume();
      reject(Object.assign(Error('WebSocket upgrade failed: ' + res.statusCode), { status: res.statusCode }));
    });
    req.on('upgrade', (res, socket, head) => {
      if (res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== 'websocket' ||
          res.headers['sec-websocket-accept'] !== accept) {
        socket.destroy();
        reject(Error('Invalid WebSocket handshake'));
        return;
      }
      if (head.length) socket.unshift(head);
      socket.on('error', () => socket.destroy());
      const abort = () => socket.destroy(signal.reason);
      signal?.addEventListener('abort', abort, { once: true });
      socket.once('close', () => signal?.removeEventListener('abort', abort));
      resolve({
        send: data => sendFrame(socket, typeof data === 'string' ? 1 : 2, data),
        close() {
          if (socket.writable) sendFrame(socket, 8, Buffer.from([3, 232]));
          socket.destroySoon();
        },
        [Symbol.asyncIterator]: () => messages(socket),
      });
    });
    req.end();
  });
}

export function testConnectivity(proxyConfig) {
  return Promise.all(['https://colab.research.google.com', 'https://oauth2.googleapis.com'].map(async url => {
    const start = performance.now();
    try {
      const res = await colabFetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10000) }, proxyConfig);
      return { url, ok: true, status: res.status, latencyMs: Math.round(performance.now() - start) };
    } catch (err) {
      return { url, ok: false, error: err.cause?.code || err.name };
    }
  }));
}
