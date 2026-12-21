import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir } from './storage.mjs';

const fields = ['localPath', 'inputPath', 'outputPath', 'scriptPath', 'filePath', 'requirementsPath'];
const fold = p => process.platform === 'darwin' ? p.normalize('NFC').toLowerCase() : p;

// Resolve existing links component by component, preserving '..' after symlinks
// and checking destinations whose final components have not been created yet.
function canonical(input) {
  let resolved = path.isAbsolute(input) ? path.parse(input).root : process.cwd();
  for (const part of input.split(path.sep)) {
    if (!part || part === '.') continue;
    resolved = path.join(resolved, part);
    if (fs.lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) {
      resolved = fs.realpathSync.native(resolved);
    }
  }
  return resolved;
}

function aliases(input) {
  const absolute = path.resolve(input);
  // Callers may normalize paths before opening files or pass a raw path to fs.
  return new Set([absolute, canonical(absolute), canonical(input)].map(fold));
}

function contains(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export function assertSafePaths(params) {
  const inputs = fields.map(key => params[key]).filter(value => value != null);
  for (const key of ['uploadPaths', 'downloadPaths']) {
    if (params[key] == null) continue;
    if (!Array.isArray(params[key])) throw new Error('Invalid local transfer paths');
    for (const pair of params[key]) inputs.push(pair?.localPath);
  }
  if (!inputs.length) return;
  const home = os.homedir();
  const privateDirs = [dataDir(), ...['.config/colab-cli', '.ssh', '.gnupg', '.aws'].map(p => path.join(home, p))];
  const protectedPaths = privateDirs.flatMap(dir => [...aliases(dir)]);
  for (const input of inputs) {
    if (typeof input !== 'string' || !input || input.includes('\0')) throw new Error('Invalid local path');
    const paths = aliases(input);
    if (input === '~' || input.startsWith('~/')) {
      for (const alias of aliases(home + input.slice(1))) paths.add(alias);
    }
    for (const candidate of paths) {
      if (protectedPaths.some(dir => contains(dir, candidate) || contains(candidate, dir))) {
        throw new Error('Local path overlaps a private credentials directory');
      }
    }
  }
}
