#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const name = 'colab-supervisor';
const source = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const plugins = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const target = path.join(plugins, name);
const manifests = ['plugin.json', 'package.json', 'mcp_config.json', 'hooks.json'];
const baseFiles = [
  ...manifests, 'LICENSE', 'README.md', 'assets/logo.svg', 'assets/LUCIDE-LICENSE', 'hooks/colab-hook.mjs',
  'rules/AGENTS.md', 'skills/colab-supervisor/SKILL.md',
  'skills/colab-supervisor/scripts/bridge-daemon.mjs', 'skills/colab-supervisor/scripts/colab-ctl.mjs',
];
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function collectFiles() {
  const files = [...baseFiles];
  for (const optional of ['CHANGELOG.md', path.join('docs', 'README.zh-CN.md'), path.join('docs', 'CHANGELOG.zh-CN.md')]) {
    if (fs.existsSync(path.join(source, optional))) files.push(optional);
  }
  for (const [dir, extension] of [
    ['lib', /\.mjs$/],
    ['sidecars/colab_panel', /\.(?:m?js|html|css|svg|json)$/],
    ['docs/images', /\.(?:png|jpg|jpeg|svg|gif|webp)$/],
  ]) {
    const abs = path.join(source, dir);
    if (!fs.existsSync(abs)) continue;
    for (const file of fs.readdirSync(abs)) {
      if (!file.startsWith('.') && extension.test(file)) files.push(path.join(dir, file));
    }
  }
  return files;
}

function stage(next, files) {
  for (const file of files) {
    const src = path.join(source, file);
    if (!fs.lstatSync(src).isFile() || fs.realpathSync(src) !== src) throw Error('Unsafe source: ' + file);
    const dst = path.join(next, file);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o755 });
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  }
  const [plugin, pkg] = [...manifests, 'sidecars/colab_panel/sidecar.json'].map(file => readJson(path.join(next, file)));
  if (plugin.name !== name || pkg.name !== name || pkg.version !== plugin.version) throw Error('Invalid plugin metadata');
  for (const file of ['lib/mcp-server.mjs', 'sidecars/colab_panel/main.mjs', 'sidecars/colab_panel/index.html']) {
    fs.accessSync(path.join(next, file), fs.constants.R_OK);
  }
  return plugin.version;
}

function syncInPlace(staged, dest, files) {
  fs.chmodSync(dest, 0o755);
  for (const file of files) {
    const dst = path.join(dest, file);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o755 });
    const tmp = dst + '.tmp-' + process.pid;
    fs.copyFileSync(path.join(staged, file), tmp);
    fs.renameSync(tmp, dst);
  }
}

function install() {
  fs.mkdirSync(plugins, { recursive: true, mode: 0o755 });
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (current && (!current.isDirectory() || (fs.readdirSync(target).length &&
      readJson(path.join(target, 'plugin.json')).name !== name))) {
    throw Error('Refusing to replace an unrelated directory or symlink: ' + target);
  }
  const files = collectFiles();
  const dir = fs.mkdtempSync(path.join(plugins, '.' + name + '-'));
  const next = path.join(dir, 'next');
  try {
    const version = stage(next, files);
    if (current) syncInPlace(next, target, files);
    else fs.renameSync(next, target);
    return { installed: true, name, version, path: target };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

try { console.log(JSON.stringify(install())); }
catch (error) {
  console.error('Installation failed: ' + error.message);
  process.exitCode = 1;
}
