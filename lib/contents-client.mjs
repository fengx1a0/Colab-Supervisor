import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { JupyterClient, runtimeRequest } from './jupyter-client.mjs';

const tar = args => promisify(execFile)('tar', args, {
  env: { ...process.env, COPYFILE_DISABLE: '1' },
});
const chunkSize = 4 * 1024 ** 2;
const downloadChunkSize = 16 * 1024 ** 2;

export function normalizeRemote(input) {
  if (typeof input !== 'string' || !input || /[\x00-\x1f\\]/.test(input) ||
      input.split('/').includes('..')) throw Error('Invalid remote path');
  const absolute = path.posix.resolve('/content', input);
  if (absolute !== '/content' && !absolute.startsWith('/content/')) throw Error('Use a path under /content');
  return absolute;
}

function targetPath(input) {
  const target = normalizeRemote(input);
  if (target === '/content') throw Error('A file or directory name is required under /content');
  return target;
}

async function checkTree(dir) {
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    if (item.isDirectory()) await checkTree(path.join(dir, item.name));
    else if (!item.isFile()) throw Error('Directory sync does not support links or special files');
  }
}

async function publishTree(staged, local) {
  let existing;
  try { existing = await fs.lstat(local); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!existing) return fs.rename(staged, local);
  if (!existing.isDirectory()) throw Error('Expected a directory as download target');
  for (const item of await fs.readdir(staged, { withFileTypes: true })) {
    const src = path.join(staged, item.name);
    const dst = path.join(local, item.name);
    if (item.isDirectory()) await publishTree(src, dst);
    else await fs.rename(src, dst);
  }
}

export class ContentsClient {
  constructor(runtime, proxyConfig) {
    this.runtime = runtime;
    this.proxyConfig = proxyConfig;
    this.kernel = new JupyterClient(runtime, proxyConfig);
  }

  request(remotePath, options) {
    const quoted = normalizeRemote(remotePath).split('/').map(encodeURIComponent).join('/');
    return runtimeRequest(this.runtime, this.proxyConfig, '/api/contents' + quoted, options);
  }

  async list(remotePath = '/content') {
    const result = await this.request(remotePath);
    if (result.type !== 'directory') throw Error('Not a remote directory');
    return result;
  }

  async delete(remotePath) {
    const target = targetPath(remotePath);
    await this.request(target, { method: 'DELETE' });
    return { deleted: true, remotePath: target };
  }

  async python(code, signal = this.signal) {
    const result = await this.kernel.execute('exec(' + JSON.stringify(code) + ', {})', {
      signal, store_history: false, raw: true, timeoutMs: 600000,
    });
    if (result.error) throw Error(result.error.evalue || 'Remote file operation failed');
    return result.text.trim();
  }

  async upload(localPath, remotePath, signal = this.signal) {
    assertSafePaths({localPath});
    signal?.throwIfAborted();
    const target = targetPath(remotePath);
    const st = await fs.lstat(localPath);
    if (st.isFile()) {
      const dir = path.posix.dirname(target);
      if (dir !== '/content') {
        await this.python('import os\nos.makedirs(' + JSON.stringify(dir) + ', exist_ok=True)', signal);
      }
      await this.putFile(localPath, target, st.size, signal);
    } else if (st.isDirectory()) {
      await checkTree(localPath);
      const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'colab-upload-'));
      const archive = path.join(temp, 'tree.tar.gz');
      const remote = '/content/colab-sync-' + randomUUID() + '.tar.gz';
      try {
        await tar(['-czf', archive, '-C', path.resolve(localPath), '.']);
        await this.putFile(archive, remote, (await fs.stat(archive)).size, signal);
        await this.python([
          'import tarfile, os',
          'dst = ' + JSON.stringify(target),
          'os.makedirs(dst, exist_ok=True)',
          'with tarfile.open(' + JSON.stringify(remote) + ', "r:gz") as f:',
          "    f.extractall(dst, **({'filter': 'data'} if hasattr(tarfile, 'data_filter') else {}))",
        ].join('\n'), signal);
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
        await this.delete(remote).catch(() => {});
      }
    } else throw Error('Expected a regular file or directory');
    return { localPath, remotePath: target, type: st.isFile() ? 'file' : 'directory' };
  }

  async putFile(file, target, size, signal) {
    const handle = await fs.open(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.min(size, chunkSize));
      let sent = 0, part = 1;
      do {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, size - sent), sent);
        if (!bytesRead && sent !== size) throw Error('Local file changed during upload');
        sent += bytesRead;
        // Jupyter's chunked contents manager uses -1 to commit the final part.
        const chunk = sent === size && part > 1 ? -1 : part++;
        await this.request(target, {
          method: 'PUT', ...(signal ? { signal } : {}),
          body: {
            type: 'file', name: path.posix.basename(target), path: target.slice(1),
            format: 'base64', content: buf.toString('base64', 0, bytesRead), chunk,
          },
        });
      } while (sent < size);
    } finally { await handle.close(); }
  }

  async download(remotePath, localPath, signal = this.signal) {
    assertSafePaths({localPath});
    signal?.throwIfAborted();
    const remote = normalizeRemote(remotePath);
    const meta = await this.request(remote, { params: { content: 0 }, ...(signal ? { signal } : {}) });
    const local = path.resolve(localPath);
    await fs.mkdir(path.dirname(local), { recursive: true, mode: 0o700 });
    if (meta.type === 'directory') {
      const temp = await fs.mkdtemp(path.join(path.dirname(local), '.colab-download-'));
      const archive = path.join(temp, 'tree.tar.gz');
      const tree = path.join(temp, 'tree');
      const target = '/content/colab-sync-' + randomUUID() + '.tar.gz';
      try {
        const size = await this.python([
          'import tarfile, os',
          'src = ' + JSON.stringify(remote),
          'archive = ' + JSON.stringify(target),
          'with tarfile.open(archive, "w:gz") as f:',
          '    f.add(src, arcname=".", filter=lambda e: e if e.isreg() or e.isdir() else None)',
          'print(os.path.getsize(archive))',
        ].join('\n'), signal);
        await this.getFile(target, archive, { size: Number(size) }, signal);
        await fs.mkdir(tree, { mode: 0o700 });
        await tar(['-xzf', archive, '-C', tree]);
        await checkTree(tree);
        // Publishing by rename prevents writing through an existing symlink.
        await publishTree(tree, local);
      } finally {
        await fs.rm(temp, { force: true, recursive: true });
        await this.delete(target).catch(() => {});
      }
    } else {
      const temp = local + '.' + randomUUID() + '.tmp';
      try {
        await this.getFile(remote, temp, meta, signal);
        await fs.rename(temp, local);
      } finally { await fs.rm(temp, { force: true }); }
    }
    return { remotePath: remote, localPath, type: meta.type || 'file' };
  }

  async getFile(remote, local, meta, signal) {
    const handle = await fs.open(local, 'wx', 0o600);
    try {
      if (meta.size > 15 * 1024 ** 2 || remote.endsWith('.ipynb')) {
        // Contents API has no portable Range support. Read bounded blocks on
        // the kernel instead of materializing a full checkpoint in the daemon.
        let offset = 0;
        for (;;) {
          signal?.throwIfAborted();
          const encoded = await this.python([
            'import base64',
            'with open(' + JSON.stringify(remote) + ', "rb") as f:',
            '    f.seek(' + offset + ')',
            '    print(base64.b64encode(f.read(' + downloadChunkSize + ')).decode())',
          ].join('\n'), signal);
          const block = Buffer.from(encoded, 'base64');
          await handle.writeFile(block);
          offset += block.length;
          if (block.length < downloadChunkSize || offset === meta.size) break;
        }
        if (meta.size != null && offset !== meta.size) throw Error('Remote file changed during download');
      } else {
        const model = meta.content != null ? meta : await this.request(remote, {
          params: { content: '1', type: 'file', format: 'base64' }, ...(signal ? { signal } : {}),
        });
        const content = model.format === 'json' ? JSON.stringify(model.content, null, 2) : model.content;
        if (typeof content !== 'string') throw Error('Missing file data');
        const bytes = Buffer.from(content, ['text', 'json'].includes(model.format) ? 'utf8' : 'base64');
        if (model.format === 'base64' && meta.size != null && bytes.length !== meta.size) {
          throw Error('Incomplete contents response');
        }
        await handle.writeFile(bytes);
      }
    } finally { await handle.close(); }
  }
}
import { assertSafePaths } from './local-paths.mjs';
