export const FORMATS = ['.mp3', '.flac', '.m4a', '.ogg', '.oga', '.opus', '.wav'];
export const FIELDS = { title: 'Title', artist: 'Artist', album_artist: 'Album Artist', album: 'Album', track: 'Track', genre: 'Жанр' };
const SUFFIXES = new Set([...FORMATS, '.aac', '.aif', '.aiff', '.alac', '.ape', '.m4b', '.mp4', '.wma', '.wv']);
const EXPORT = /^(?<label>.+)_(?<id>[0-9]{6,12}) - (?<uploader>\S.*)$/u;
const NUMBERED = /^([0-9]{1,4})\s*[-–—]\s*(\S.*)$/u;
const PROMO = /\s*\[[^\[\]]*\b(?:exclusive|premiere|free download)\b[^\[\]]*\]\s*$/iu;
const PRODUCER = /\s*\(prod(?:uced)?\.?\s+(?:by\s+)?[^()]+\)\s*$/iu;
const HANDLES = /\s*\([\p{L}\p{N}_.@-]+(?:\s*\+\s*[\p{L}\p{N}_.@-]+)+\)\s*$/u;

export function suffix(name) {
  return /\.[^.]+$/.exec(name)?.[0].toLowerCase() ?? '';
}

export function cleanTitle(value) {
  let title = value.trim();
  for (;;) {
    const trimmed = title.replace(/[. ]+$/u, '');
    const ext = suffix(trimmed);
    if (!SUFFIXES.has(ext)) return title;
    title = trimmed.slice(0, -ext.length).trimEnd();
  }
}

export const comparable = value => String(value ?? '').normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');

export function trackNumber(value) {
  const match = /^([0-9]{1,4})(?:\s*\/\s*([0-9]{1,4}))?$/.exec(String(value ?? '').trim());
  if (!match || !Number(match[1]) || (match[2] && Number(match[2]) < Number(match[1]))) return null;
  return Number(match[1]);
}

export function newTrack(source) {
  return { source, tags: {}, origins: {}, cover: null, stamp: null, error: '', note: '',
    single: false, prior: null, singleOrigin: '', staged: null, imported: null, replacement: null,
    releaseId: '', releaseTrackId: '', disc: '' };
}

function assign(track, key, value, origin) {
  if ((track.tags[key] ?? '') === value) return;
  track.tags[key] = value;
  track.origins[key] = value ? origin : '';
  track.staged = null;
}

export function setTag(track, key, value, origin = 'Ручная правка') {
  if (track.single && ['album', 'track'].includes(key)) return;
  const normalized = key === 'title' ? cleanTitle(value) : value.trim();
  assign(track, key, normalized, origin);
  if (track.single && key === 'title') assign(track, 'album', normalized, track.singleOrigin);
}

export function setSingle(track, single, origin = 'Однотрековый релиз') {
  if (track.single === single) return;
  track.single = single;
  track.staged = null;
  if (single) {
    track.prior = ['album', 'track'].map(key => [key, track.tags[key] ?? '', track.origins[key] ?? '']);
    track.singleOrigin = origin;
    if (track.tags.title) assign(track, 'album', track.tags.title, origin);
    assign(track, 'track', '01', origin);
  } else {
    for (const [key, value, previousOrigin] of track.prior ?? []) assign(track, key, value, previousOrigin);
    track.prior = null;
  }
}

export function setCover(track, cover) {
  track.cover = cover;
  track.staged = null;
}

export function missing(track) {
  const required = Object.entries(FIELDS).filter(([key]) => key !== 'genre' && !track.tags[key]).map(([, label]) => label);
  const number = trackNumber(track.tags.track);
  if (track.tags.track && (!number || number > 99)) required.push('Track от 01 до 99');
  if (!track.cover) required.push('обложка');
  return required;
}

export function isSingleRelease(track, disc, metadata) {
  const counts = (number, names) => new Set([number?.split('/')[1], ...names.map(key => metadata[key])]
    .map(value => String(value ?? '').trim()).filter(value => /^[0-9]{1,4}$/.test(value) && Number(value) > 0).map(Number));
  const tracks = counts(track, ['tracktotal', 'totaltracks']);
  const discs = counts(disc, ['disctotal', 'totaldiscs']);
  return tracks.size === 1 && tracks.has(1) && [...discs].every(count => count === 1)
    && (trackNumber(disc?.split('/')[0]) ?? 1) === 1;
}

export function audioStem(name) {
  return name.slice(0, name.length - suffix(name).length);
}

export function localNames(track) {
  const { tags, source } = track;
  const parts = source.parts ?? [source.name];
  const folder = parts.at(-2) ?? '';
  const parent = parts.at(-3) ?? '';
  const stem = audioStem(source.name);
  const exported = EXPORT.exec(stem)?.groups;
  const number = NUMBERED.exec(stem);
  const fill = (key, value, origin = 'Имя файла') => {
    if (!tags[key] && value?.trim()) setTag(track, key, value, origin);
  };
  if (exported) {
    const [artist, ...rest] = exported.label.split(/\s+[-–—]\s+/u);
    const label = rest.join(' - ');
    if (artist && label) {
      let title = label.replace(PROMO, '').replace(PRODUCER, '');
      if (PROMO.test(label)) title = title.replace(HANDLES, '');
      fill('title', title || label, 'Имя файла SoundCloud');
      fill('artist', artist, 'Имя файла SoundCloud');
    }
    if (comparable(folder) === comparable(`${exported.uploader} - Tracks`)) return;
  } else if (number) {
    fill('track', number[1]);
    fill('title', number[2]);
  } else {
    const [artist, ...rest] = stem.split(' - ');
    const title = rest.join(' - ');
    const known = tags.artist || tags.album_artist || parent;
    if (title && comparable(artist) === comparable(known)) fill('title', title);
    if (title && tags.title && comparable(cleanTitle(title)) === comparable(tags.title)) fill('artist', artist);
  }
  const credited = tags.album_artist || tags.artist;
  if (folder.includes(' - ')) {
    const [artist, ...rest] = folder.split(' - ');
    const album = rest.join(' - ');
    if ([parent, credited].some(value => comparable(value) === comparable(artist))
        && (!tags.album || comparable(album) === comparable(tags.album))) {
      fill('album', album, 'Папка релиза');
      fill('album_artist', artist, 'Папка релиза');
    }
  } else if (folder && parent && credited && comparable(parent) === comparable(credited)) {
    if (!tags.album || comparable(folder) === comparable(tags.album)) fill('album_artist', parent, 'Папка исполнителя');
    fill('album', folder, 'Папка релиза');
  }
}

export function coverNames(filename) {
  const stem = audioStem(filename);
  const exported = EXPORT.exec(stem)?.groups;
  const stems = ['cover'];
  if (exported) stems.push(`${exported.label}_original_${exported.id} - ${exported.uploader}`);
  return [...stems, stem].flatMap(base => ['.jpg', '.png', '.jpeg'].map(extension => base + extension));
}

function component(text, limit) {
  const value = text.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').trim()
    .slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').replace(/[. ]+$/u, '');
  if (!value) throw new Error('В пути есть пустое название. Проверьте теги.');
  return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\.|$)/iu.test(value) ? `_${value}` : value;
}

export function collectionAlbumHint(track) {
  const { tags, source } = track;
  const artist = source.parts?.at(-3);
  const folder = source.parts?.at(-2);
  if (!artist || !folder || !tags.album || tags.album_artist || comparable(folder) !== comparable(tags.album)) return null;
  const parent = component(artist, 110);
  const album = component(folder, 120);
  return { artist, parent, folders: [`${parent} - ${album}`, album] };
}

export function importPath(track) {
  const tags = track.tags;
  const crowd = tags.album_artist.split(/[,;\n]+/u).map(part => part.trim()).filter(Boolean).join(', ');
  const number = trackNumber(tags.track);
  if (!number || number > 99) throw new Error('Имя файла требует номер от 01 до 99.');
  const title = component(cleanTitle(tags.title), 170);
  const artist = component(crowd || tags.album_artist, 110);
  return [artist, `${artist} - ${component(tags.album, 120)}`,
    `${String(number).padStart(2, '0')} - ${title}${suffix(track.source.name)}`];
}
