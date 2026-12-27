import { collectionAlbumHint, FORMATS, importPath, missing, setTag, suffix } from './core.js';
import { stamp } from './audio.js';

const notFound = error => ['NotFoundError', 'TypeMismatchError'].includes(error.name);
const label = parts => parts.join(' / ');
const pathKey = parts => parts.map(part => part.toLowerCase()).join('/');

async function optional(read) {
  try { return await read(); }
  catch (error) { if (notFound(error)) return null; throw error; }
}

function safeParts(parts) {
  if (!parts.length || parts.some(part => !part || ['.', '..'].includes(part) || /[/\\\x00]/u.test(part))) {
    throw new Error('Путь должен находиться внутри выбранной папки.');
  }
}

async function descendants(root, parts, create = false) {
  let directory = root;
  for (const part of parts) {
    if (!directory) break;
    directory = await optional(() => directory.getDirectoryHandle(part, { create }));
  }
  return directory;
}

export const sourceLabel = source => label(source.parts ?? [source.name]);

export function sourceFile(handle, parent = null, parts = [handle.name], reserve = false, images = null) {
  return { handle, parent, parts, name: handle.name, reserve, images };
}

export async function collectSources(picked, collection, reserve = false) {
  const found = [];
  const byName = new Map();
  const warnings = [];
  const excluded = reserve ? null : collection;
  async function add(source) {
    if (!FORMATS.includes(suffix(source.name))) return;
    if (excluded && await excluded.resolve(source.handle) !== null) return;
    const sameName = byName.get(source.name) ?? [];
    for (const before of sameName) {
      if (await before.handle.isSameEntry(source.handle)) {
        if (!before.parent && source.parent) Object.assign(before, source);
        return;
      }
    }
    found.push(source);
    sameName.push(source);
    byName.set(source.name, sameName);
  }
  async function walk(directory, parts, rootIndex) {
    if (excluded && await excluded.resolve(directory) !== null) return;
    const children = [];
    const artwork = new Map();
    for await (const child of directory.values()) {
      children.push(child);
      if (child.kind === 'file' && /\.(?:png|jpe?g)$/iu.test(child.name)) artwork.set(child.name.toLowerCase(), child);
    }
    children.sort((first, second) => first.name.localeCompare(second.name));
    for (const child of children) {
      const path = [...parts, child.name];
      if (child.kind === 'directory') await walk(child, path, rootIndex);
      else {
        const source = sourceFile(child, directory, path, reserve, () => artwork);
        source.rootIndex = rootIndex;
        await add(source);
      }
    }
  }
  let folderCount = 0;
  for (const handle of picked) {
    // Include excluded and unavailable roots in the numbering. Individual
    // picker files aren't persisted and must not shift the directory keys.
    const rootIndex = handle.kind === 'directory' ? folderCount++ : null;
    try {
      if (excluded && await excluded.resolve(handle) !== null) {
        warnings.push(`Исключено содержимое папки коллекции: ${handle.name}`);
      } else if (handle.kind === 'directory') {
        await walk(handle, [handle.name], rootIndex);
      } else if (!FORMATS.includes(suffix(handle.name))) {
        warnings.push(`Неподдерживаемый формат: ${handle.name}`);
      } else {
        await add(sourceFile(handle));
      }
    } catch (error) {
      warnings.push(`${handle.name}: ${error.message}`);
    }
  }
  return { found, warnings };
}

export async function fillKnownAlbum(track, collection) {
  if (!collection || track.error || track.source.reserve) return;
  const hint = collectionAlbumHint(track);
  if (!hint) return;
  for (const folder of hint.folders) {
    if (await descendants(collection, [hint.parent, folder])) {
      setTag(track, 'album_artist', hint.artist, 'Совпадение папок с коллекцией');
      return;
    }
  }
}

export async function linkSourceFolder(source, directory) {
  const handle = await optional(() => directory.getFileHandle(source.name));
  if (!handle || !await handle.isSameEntry(source.handle)) throw new Error('Выберите папку, где находится этот аудиофайл.');
  Object.assign(source, sourceFile(handle, directory, [directory.name, handle.name]));
}

async function existing(root, parts) {
  const directory = await descendants(root, parts.slice(0, -1));
  if (!directory) return null;
  const name = parts.at(-1);
  const handle = await optional(() => directory.getFileHandle(name));
  if (handle) return { handle, stamp: stamp(await handle.getFile()) };
  return await optional(() => directory.getDirectoryHandle(name)) ? { directory: true } : null;
}

async function equivalent(first, second) {
  return Boolean(first?.handle && second?.handle && first.stamp === second.stamp && await first.handle.isSameEntry(second.handle));
}

export async function makePlan(tracks, collection) {
  const plan = new Map();
  const groups = new Map();
  for (const track of tracks) {
    const row = { path: null, issue: '', duplicates: [], existing: null, overwrite: false };
    plan.set(track, row);
    if (track.imported) Object.assign(row, { path: track.imported, issue: 'Импортирован' });
    else if (track.error) row.issue = 'Ошибка чтения';
    else if (missing(track).length) row.issue = `Нужны ${missing(track).join(', ')}`;
    else {
      try {
        const path = importPath(track);
        row.path = path;
        if (collection) row.existing = await existing(collection, path);
        const replacement = track.replacement;
        row.overwrite = Boolean(replacement && replacement.key === pathKey(path) && await equivalent(row.existing, replacement));
        if (row.existing?.directory) row.issue = 'Путь в коллекции занят папкой';
        else if (row.existing && !row.overwrite) row.issue = 'Файл уже есть в коллекции';
        const key = pathKey(path);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(track);
      } catch (error) {
        row.issue = error.message;
      }
    }
  }
  for (const duplicates of groups.values()) {
    if (duplicates.length > 1) {
      for (const track of duplicates) Object.assign(plan.get(track), { issue: 'Путь совпадает с другим треком в списке', duplicates });
    }
  }
  return plan;
}

export function allowReplacement(track, entry) {
  track.replacement = entry?.existing?.handle ? { ...entry.existing, key: pathKey(entry.path) } : null;
}

async function writeFile(root, path, blob, expected) {
  const name = path.at(-1);
  const directory = await descendants(root, path.slice(0, -1), true);
  if (!directory) throw new Error('Путь к папке назначения занят файлом.');
  const before = await existing(directory, [name]);
  if (expected ? !await equivalent(before, expected) : before) {
    throw new Error(expected ? 'Файл в коллекции изменился. Подтвердите перезапись снова.' : 'Файл с таким именем уже существует.');
  }
  const handle = before?.handle ?? await directory.getFileHandle(name, { create: true });
  const initial = await handle.getFile();
  if (!before && initial.size !== 0) throw new Error('Файл назначения появился во время импорта.');
  const initialStamp = before?.stamp ?? stamp(initial);
  let writer;
  try {
    writer = await handle.createWritable({ mode: 'exclusive' });
    if (stamp(await handle.getFile()) !== initialStamp) throw new Error('Файл назначения изменился во время импорта.');
    await writer.write(blob);
    if (stamp(await handle.getFile()) !== initialStamp) throw new Error('Файл назначения изменился во время импорта.');
    await writer.close();
    return handle;
  } catch (error) {
    await writer?.abort().catch(() => {});
    if (!before) {
      try {
        const current = await existing(directory, [name]);
        if (await equivalent(current, { handle, stamp: initialStamp })) await directory.removeEntry(name);
      } catch { /* Leave a file that cannot be identified safely. */ }
    }
    throw error;
  }
}

export async function publish(root, path, blob, expected = null) {
  safeParts(path);
  const write = () => writeFile(root, path, blob, expected);
  return globalThis.navigator?.locks ? navigator.locks.request(`music-sorter:${pathKey(path)}`, write) : write();
}

export async function reserveRoot(create = true) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('temp_music', { create });
}

export async function createBatch(root) {
  const time = new Date().toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-');
  return root.getDirectoryHandle(`${time}-${crypto.randomUUID().slice(0, 8)}`, { create: true });
}

export async function stage(track, entry, batch, audio) {
  if (!entry.path || entry.issue) throw new Error(entry.issue || 'Трек ещё не готов.');
  const bytes = await audio.prepare(track);
  const handle = await publish(batch, entry.path, bytes);
  track.staged = { handle, stamp: stamp(await handle.getFile()), key: pathKey(entry.path) };
}

export function readyStaged(track, entry) {
  return Boolean(track.staged && entry.path && !entry.issue && track.staged.key === pathKey(entry.path));
}

export function restoreStaged(track) {
  const embedded = track.cover?.embedded;
  const complete = Object.entries(track.origins).every(([key, origin]) => origin === 'Тег файла'
    || (key === 'track' && origin === 'Один трек по тегам'));
  const relative = track.source.parts.slice(1);
  if (relative.length === 3 && embedded && complete && !track.error && !missing(track).length) {
    track.staged = { handle: track.source.handle, stamp: track.stamp, key: pathKey(relative) };
  }
}

export async function importTrack(track, entry, collection, audio, safe) {
  if (!entry.path || entry.issue) throw new Error(entry.issue || 'Трек ещё не готов.');
  let blob;
  if (safe) {
    if (!readyStaged(track, entry)) throw new Error('Подготовьте копию с текущими тегами и путём.');
    const prepared = track.staged;
    blob = await optional(() => prepared.handle.getFile());
    if (!blob || stamp(blob) !== prepared.stamp) {
      track.staged = null;
      throw new Error('Резервная копия изменилась. Подготовьте её снова.');
    }
  } else {
    blob = await audio.prepare(track);
  }
  await publish(collection, entry.path, blob, entry.overwrite ? entry.existing : null);
  track.imported = entry.path;
}

export async function deleteSource(track, collection) {
  const { source } = track;
  if (source.reserve || !source.parent || (collection && await collection.resolve(source.handle) !== null)) {
    throw new Error('Для удаления подключите исходную папку вне коллекции.');
  }
  const handle = await optional(() => source.parent.getFileHandle(source.name));
  if (!handle || !await handle.isSameEntry(source.handle) || stamp(await handle.getFile()) !== track.stamp) {
    throw new Error('Исходный файл изменился. Повторите анализ перед удалением.');
  }
  await source.parent.removeEntry(source.name);
}
