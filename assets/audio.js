import { FIELDS, coverNames, isSingleRelease, localNames, newTrack, setSingle, setTag, suffix, trackNumber } from './core.js';

const MAX_COVER = 15 * 1024 * 1024;
const OGG = new Set(['.ogg', '.oga', '.opus']);
const ALIASES = { title: ['title'], artist: ['artist'], album: ['album'], album_artist: ['album_artist', 'albumartist', 'album artist'],
  track: ['track', 'tracknumber', 'track_number'], genre: ['genre'] };
const COUNT_TAGS = new Set(['tracktotal', 'totaltracks', 'disc', 'discnumber', 'disctotal', 'totaldiscs']);
const INDEX_TAGS = new Set([...Object.values(ALIASES).flat(), ...COUNT_TAGS,
  'musicbrainzalbumid', 'musicbrainzreleaseid', 'musicbrainzreleasetrackid']);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const keyName = key => key.toLowerCase().replace(/[^a-z0-9]/gu, '');

export const stamp = file => `${file.size}:${file.lastModified}`;

export function imageType(bytes) {
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)) return 'png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpeg';
  throw new Error('Обложка должна быть изображением JPEG или PNG.');
}

export async function coverBlob(blob, label, embedded = false) {
  if (blob.size > MAX_COVER) throw new Error('Обложка превышает 15 МБ.');
  const type = imageType(new Uint8Array(await blob.slice(0, 8).arrayBuffer()));
  const image = blob.slice(0, blob.size, `image/${type}`);
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(image);
    bitmap.close();
  }
  return { blob: image, label, embedded };
}

export function parseMetadata(text) {
  const tags = {};
  for (const [line] of text.replace(/\r\n/gu, '\n').matchAll(/(?:\\[\s\S]|[^\\\r\n])+/gu)) {
    if (line.startsWith('[')) break;
    const separator = line.indexOf('=');
    if (separator > 0 && !/^[#;]/u.test(line)) {
      tags[line.slice(0, separator).toLowerCase()] = line.slice(separator + 1).replace(/\\([\s\S])/gu, '$1').trim();
    }
  }
  return tags;
}

function renderMetadata(tags) {
  const lines = Object.entries(tags).map(([key, value]) => `${key}=${value.replace(/\r/gu, '').replace(/[\\=;#\n]/gu, '\\$&')}`);
  return encoder.encode([';FFMETADATA1', ...lines, ''].join('\n'));
}

export function parseStreams(log) {
  const section = log.split('\nStream mapping:')[0];
  const streams = [...section.matchAll(/^\s*Stream #0:(\d+).*?: (Audio|Video): ([^\r\n]*)([\s\S]*?)(?=^\s*Stream #0:|(?![\s\S]))/gmu)];
  if (streams.filter(stream => stream[2] === 'Audio').length !== 1) throw new Error('Файл должен содержать одну звуковую дорожку.');
  return streams.filter(stream => stream[2] === 'Video' && stream[3].includes('(attached pic)'))
    .map(stream => ({ index: Number(stream[1]), type: /^\s*comment\s*:\s*(.+)$/imu.exec(stream[4])?.[1].trim().toLowerCase() ?? '' }));
}

function uint32(...values) {
  const bytes = new Uint8Array(4 * values.length);
  const view = new DataView(bytes.buffer);
  values.forEach((value, index) => view.setUint32(index * 4, value));
  return bytes;
}

function flatten(parts) {
  const result = new Uint8Array(parts.reduce((size, bytes) => size + bytes.length, 0));
  let offset = 0;
  for (const bytes of parts) {
    result.set(bytes, offset);
    offset += bytes.length;
  }
  return result;
}

function pictureTag(bytes, type) {
  const mime = encoder.encode(`image/${type}`);
  const block = flatten([uint32(3, mime.length), mime, uint32(0, 0, 0, 0, 0, bytes.length), bytes]);
  const parts = [];
  for (let offset = 0; offset < block.length; offset += 24000) {
    parts.push(btoa(String.fromCharCode(...block.subarray(offset, offset + 24000))));
  }
  return parts.join('');
}

function riffChunk(name, parts) {
  const length = parts.reduce((total, item) => total + item.length, 0);
  if (length > 0xffffffff) throw new Error('Размер превышает предел RIFF WAV.');
  const header = new Uint8Array(8);
  header.set(encoder.encode(name));
  new DataView(header.buffer).setUint32(4, length, true);
  return length % 2 ? [header, ...parts, new Uint8Array(1)] : [header, ...parts];
}

export function writeWave(source, tags, picture, type) {
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const fourCC = offset => decoder.decode(source.subarray(offset, offset + 4));
  if (source.length < 12 || fourCC(0) !== 'RIFF' || fourCC(8) !== 'WAVE') throw new Error('Поддерживается WAV в контейнере RIFF.');
  const textFrames = { title: 'TIT2', artist: 'TPE1', album_artist: 'TPE2', album: 'TALB', track: 'TRCK', genre: 'TCON' };
  const frame = (name, value) => [encoder.encode(name), uint32(value.length), new Uint8Array(2), value];
  const frames = Object.entries(textFrames).flatMap(([key, field]) => {
    const value = tags[key];
    if (!value) return [];
    const text = new Uint8Array(3 + 2 * value.length);
    text.set([1, 255, 254]);
    const utf16 = new DataView(text.buffer);
    for (let index = 0; index < value.length; index += 1) utf16.setUint16(3 + index * 2, value.charCodeAt(index), true);
    return frame(field, text);
  });
  frames.push(...frame('APIC', flatten([encoder.encode(`\u0000image/${type}\u0000\u0003\u0000`), picture])));
  const size = frames.reduce((total, item) => total + item.length, 0);
  const id3 = [encoder.encode('ID3'), Uint8Array.from([3, 0, 0, ...[21, 14, 7, 0].map(shift => (size >>> shift) & 127)]), ...frames];
  const chunks = [encoder.encode('WAVE'), ...riffChunk('id3 ', id3)];
  const end = Math.min(view.getUint32(4, true) + 8, source.length);
  const replaced = new Set(['INAM', 'IART', 'IPRD', 'ITRK', 'IPRT', 'IGNR']);
  for (let offset = 12; offset + 8 <= end;) {
    const name = fourCC(offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const next = start + size + size % 2;
    if (next > end) throw new Error('Повреждён блок WAV.');
    if (name === 'LIST' && size >= 4 && fourCC(start) === 'INFO') {
      const info = [encoder.encode('INFO')];
      for (let tag = start + 4; tag + 8 <= start + size;) {
        const length = view.getUint32(tag + 4, true);
        const limit = tag + 8 + length + length % 2;
        if (limit > start + size) throw new Error('Повреждены теги RIFF INFO.');
        if (!replaced.has(fourCC(tag))) info.push(source.subarray(tag, limit));
        tag = limit;
      }
      if (info.length > 1) chunks.push(...riffChunk('LIST', info));
    } else if (name.toLowerCase() !== 'id3 ') chunks.push(source.subarray(offset, next));
    offset = next;
  }
  return new Blob(riffChunk('RIFF', chunks), { type: 'audio/wav' });
}

export class AudioProcessor {
  constructor(engine) {
    this.engine = engine;
  }

  async withFiles(files, work) {
    const names = new Set();
    const put = async (name, contents) => {
      names.add(name);
      await this.engine.write(name, contents);
    };
    const output = name => { names.add(name); return name; };
    try {
      for (const [name, blob] of Object.entries(files)) await put(name, new Uint8Array(await blob.arrayBuffer()));
      return await work({ put, output });
    } finally {
      for (const name of names) await this.engine.remove(name).catch(() => {});
    }
  }

  async probeLoaded(input, output) {
    const privateTags = OGG.has(suffix(input)) ? ['-map_metadata', '0:s:a:0'] : [];
    // The WebAssembly worker keeps the log level from the previous command.
    const log = await this.engine.exec(['-hide_banner', '-v', 'info', '-i', input, ...privateTags, '-f', 'ffmetadata', output]);
    return { tags: parseMetadata(decoder.decode(await this.engine.read(output))), pictures: parseStreams(log) };
  }

  async probe(file, extension) {
    const input = `audio${extension}`;
    return this.withFiles({ [input]: file }, ({ output }) => this.probeLoaded(input, output('tags.ffmeta')));
  }

  async inspect(source, index = null) {
    const track = newTrack(source);
    const extension = suffix(source.name);
    const input = `input${extension}`;
    try {
      const file = await source.handle.getFile();
      track.stamp = stamp(file);
      await this.withFiles({}, async ({ put, output }) => {
        let loaded = false;
        const load = async () => {
          if (!loaded) await put(input, new Uint8Array(await file.arrayBuffer()));
          loaded = true;
        };
        const read = async () => {
          await load();
          const { tags, pictures } = await this.probeLoaded(input, output('tags.ffmeta'));
          const other = pictures.filter(picture => ['', 'other'].includes(picture.type));
          const front = pictures.find(picture => picture.type === 'cover (front)') ?? (other.length === 1 ? other[0] : null);
          // Exclude arbitrary metadata, especially base64-encoded artwork.
          const fields = Object.entries(tags).filter(([key]) => INDEX_TAGS.has(key) || INDEX_TAGS.has(keyName(key)));
          return { tags: Object.fromEntries(fields), front: front?.index };
        };
        const { tags, front } = await (index ? index.lookup(source, track.stamp, read) : read());
        for (const [key, aliases] of Object.entries(ALIASES)) {
          const value = aliases.map(alias => tags[alias]).find(Boolean);
          if (value) setTag(track, key, value, 'Тег файла');
        }
        const normalized = Object.fromEntries(Object.entries(tags).map(([key, value]) => [keyName(key), value]));
        track.releaseId = normalized.musicbrainzalbumid || normalized.musicbrainzreleaseid || '';
        track.releaseTrackId = normalized.musicbrainzreleasetrackid || '';
        track.disc = normalized.disc || normalized.discnumber || '';
        localNames(track);
        if (isSingleRelease(track.tags.track, track.disc, normalized)) setSingle(track, true, 'Один трек по тегам');
        for (const name of source.parent && !source.reserve ? coverNames(source.name) : []) {
          try {
            const handle = (await source.images?.())?.get(name.toLowerCase()) ?? await source.parent.getFileHandle(name);
            track.cover = await coverBlob(await handle.getFile(), handle.name);
            return;
          } catch (error) {
            if (error.name !== 'NotFoundError' && error.name !== 'TypeMismatchError') track.note = `Не удалось прочитать ${name}.`;
          }
        }
        if (front != null) {
          try {
            await load();
            const picture = output('picture.bin');
            const command = ['-v', 'error', '-i', input, '-map', `0:${front}`, '-frames:v', '1'];
            await this.engine.exec([...command, '-c:v', 'copy', '-f', 'image2pipe', picture]);
            try {
              track.cover = await coverBlob(new Blob([await this.engine.read(picture)]), 'Обложка в файле', true);
            } catch {
              await this.engine.exec([...command, '-c:v', 'png', '-f', 'image2pipe', picture]);
              track.cover = await coverBlob(new Blob([await this.engine.read(picture)]), 'Обложка в файле', true);
            }
          } catch {
            track.note = 'Встроенную обложку не удалось прочитать.';
          }
        }
      });
    } catch (error) {
      track.error = error.message;
    }
    return track;
  }

  async prepare(track) {
    const file = await track.source.handle.getFile();
    if (stamp(file) !== track.stamp) throw new Error('Исходник изменился. Повторите анализ.');
    const extension = suffix(file.name);
    const input = `input${extension}`;
    const tags = Object.fromEntries(Object.keys(FIELDS).map(key => [key, track.tags[key] ?? '']));
    if (track.single) {
      tags.album = tags.title;
      tags.track = '01/1';
    }
    const image = new Uint8Array(await track.cover.blob.arrayBuffer());
    const type = imageType(image);
    const result = await this.withFiles({ [input]: file }, async ({ put, output }) => {
      const target = output(`output${extension}`);
      if (extension === '.wav') {
        const merged = writeWave(await this.engine.read(input), tags, image, type);
        await put(target, new Uint8Array(await merged.arrayBuffer()));
      } else {
        const command = ['-v', 'error', '-i', input];
        const original = OGG.has(extension) || track.single ? (await this.probeLoaded(input, output('source.ffmeta'))).tags : {};
        const obsolete = Object.keys(original).filter(key => track.single && COUNT_TAGS.has(keyName(key)));
        if (OGG.has(extension)) {
          const keep = Object.fromEntries(Object.entries(original).filter(([key]) => !obsolete.includes(key)
            && !Object.values(ALIASES).flat().includes(key) && !['metadata_block_picture', 'coverart', 'coverartmime'].includes(key)));
          await put('updated.ffmeta', renderMetadata({ ...keep, ...tags, METADATA_BLOCK_PICTURE: pictureTag(image, type) }));
          await this.engine.exec([...command, '-f', 'ffmetadata', '-i', 'updated.ffmeta', '-map', '0:a:0',
            '-map_metadata:s:a:0', '1:g', '-c:a', 'copy', target]);
        } else {
          const picture = `image.${type === 'jpeg' ? 'jpg' : 'png'}`;
          await put(picture, image);
          command.push('-i', picture, '-map', '0:a:0', '-map', '1:v:0', '-c', 'copy', '-disposition:v:0', 'attached_pic');
          if (['.flac', '.mp3'].includes(extension)) command.push('-metadata:s:v:0', 'title=Cover', '-metadata:s:v:0', 'comment=Cover (Front)');
          for (const key of obsolete) command.push('-metadata', `${key}=`);
          for (const [key, value] of Object.entries(tags)) command.push('-metadata', `${key}=${value}`);
          await this.engine.exec([...command, target]);
        }
      }
      const checked = await this.probeLoaded(target, output('checked.ffmeta'));
      const trackParts = value => String(value).split('/').map(Number).join('/');
      for (const [key, value] of Object.entries(tags)) {
        const saved = ALIASES[key].map(alias => checked.tags[alias]).find(Boolean) ?? '';
        const matched = key === 'track' ? trackNumber(saved) === trackNumber(value) && trackParts(saved) === trackParts(value) : saved === value;
        if (!matched) throw new Error(`Проверка записи не пройдена: ${FIELDS[key]}.`);
      }
      if (!checked.pictures.length) throw new Error('После записи не найдена встроенная обложка.');
      return new Blob([await this.engine.read(target)]);
    });
    if (stamp(await track.source.handle.getFile()) !== track.stamp) throw new Error('Исходник изменился во время подготовки.');
    return result;
  }
}
