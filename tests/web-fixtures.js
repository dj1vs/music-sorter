import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const sharex = join(process.env.ProgramFiles || 'C:/Program Files', 'ShareX', 'ffmpeg.exe');
export const ffmpeg = process.env.MUSIC_SORTER_FFMPEG || (process.platform === 'win32' && existsSync(sharex) ? sharex : 'ffmpeg');
export const nativeAvailable = spawnSync(ffmpeg, ['-version'], { windowsHide: true }).status === 0;

export function native(args, cwd) {
  const result = spawnSync(ffmpeg, ['-nostdin', '-y', ...args], { cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw result.error || new Error(result.stderr);
  return result.stderr;
}

export async function scratch() {
  const parent = resolve(tmpdir());
  const home = await mkdtemp(join(parent, 'music-sorter-test-'));
  return {
    home,
    async clean() {
      if (dirname(home) !== parent || !basename(home).startsWith('music-sorter-test-')) throw new Error('Unexpected test directory');
      await rm(home, { recursive: true, force: true });
    },
  };
}

export function nativeEngine(home) {
  return { write: (path, data) => writeFile(join(home, path), data),
    read: path => readFile(join(home, path)), remove: path => unlink(join(home, path)),
    async exec(args) { return native(args, home); } };
}

export async function fixtureAudio(home, extension, tags = {}) {
  const path = join(home, `fixture${extension}`);
  const metadata = Object.entries(tags).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);
  native(['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.25', ...metadata, path], home);
  return readFile(path);
}

export async function fixtureCover(home) {
  const path = join(home, 'generated.png');
  native(['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64', '-frames:v', '1', '-threads', '1', path], home);
  return readFile(path);
}

let clock = 0;
class MemoryFile {
  kind = 'file';

  constructor(name, bytes = []) {
    this.name = name;
    this.update(bytes);
  }

  update(bytes) { this.file = new File([bytes], this.name, { lastModified: ++clock }); }
  async isSameEntry(other) { return this === other; }
  async getFile() { return this.file; }
  async createWritable() {
    let data;
    return { write: async blob => { data = blob; }, close: async () => this.update(data), abort: async () => {} };
  }
}

export class MemoryFolder {
  kind = 'directory';
  entries = new Map();

  constructor(name) { this.name = name; }
  async isSameEntry(other) { return this === other; }
  async requestPermission() { return 'granted'; }
  async *values() { yield* this.entries.values(); }
  async resolve(target) {
    if (target === this) return [];
    for (const item of this.entries.values()) {
      if (target === item) return [item.name];
      if (item.kind === 'directory') {
        const path = await item.resolve(target);
        if (path) return [item.name, ...path];
      }
    }
    return null;
  }

  async lookup(Type, kind, name, create) {
    const key = name.toLowerCase();
    if (!this.entries.has(key) && create) this.entries.set(key, new Type(name));
    const found = this.entries.get(key);
    if (!found) throw new DOMException('Missing entry', 'NotFoundError');
    if (found.kind !== kind) throw new DOMException('Wrong kind', 'TypeMismatchError');
    return found;
  }

  getFileHandle(name, { create = false } = {}) { return this.lookup(MemoryFile, 'file', name, create); }
  getDirectoryHandle(name, { create = false } = {}) { return this.lookup(MemoryFolder, 'directory', name, create); }
  async removeEntry(name) { if (!this.entries.delete(name.toLowerCase())) throw new DOMException('Missing entry', 'NotFoundError'); }
  async put(name, bytes) {
    const file = await this.getFileHandle(name, { create: true });
    file.update(bytes);
    return file;
  }
}
