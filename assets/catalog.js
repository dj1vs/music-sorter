import { coverBlob } from './audio.js';
import { cleanTitle, comparable, missing, setCover, setSingle, setTag, trackNumber } from './core.js';

const MB = 'https://musicbrainz.org';
const GENIUS = 'https://genius.com';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const COVER_LIMIT = 15 * 1024 * 1024;
const DATA_LIMIT = 8 * 1024 * 1024;
const quote = value => `"${value.replace(/["\\]/gu, '\\$&')}"`;
const credit = item => (item?.['artist-credit'] ?? []).map(part => part.name || part.artist?.name).filter(Boolean).join(', ');
const named = value => (Array.isArray(value) ? value : [value]).map(item => item?.name).filter(Boolean).join(', ');
const idOf = value => /^[1-9][0-9]{0,12}$/u.test(String(value)) ? String(value) : '';

async function getBlob(url, limit) {
  const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(9000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (Number(response.headers.get('content-length')) > limit) throw new Error('Ответ превышает допустимый размер.');
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Ответ превышает допустимый размер.');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new Blob(parts);
}

export function searchTerms(track) {
  const { tags } = track;
  return [tags.artist || tags.album_artist, tags.title || tags.album].filter(Boolean).join(' ');
}

export function geniusLink(text) {
  let url;
  try { url = new URL(text.trim()); } catch { throw new Error('Укажите HTTPS-ссылку на песню в Genius.'); }
  if (url.protocol !== 'https:' || !['genius.com', 'www.genius.com'].includes(url.host) || url.username || url.password
      || !/^\/(?:[^/]+-lyrics|songs\/[0-9]+)\/?$/iu.test(url.pathname)) {
    throw new Error('Укажите HTTPS-ссылку на песню в Genius.');
  }
  return GENIUS + url.pathname.replace(/\/$/u, '');
}

function geniusImage(value) {
  if (Array.isArray(value)) return value.map(geniusImage).find(Boolean) || '';
  try {
    const url = new URL(typeof value === 'string' ? value : value?.url);
    return url.protocol === 'https:' && ['images.genius.com', 'images.rapgenius.com'].includes(url.host) ? url.href : '';
  } catch { return ''; }
}

export function pageCandidate(html, origin = '') {
  const template = document.createElement('template');
  template.innerHTML = html;
  const doc = template.content;
  const meta = key => [...doc.querySelectorAll('meta')].find(item => (item.getAttribute('property') || item.name) === key)?.content || '';
  const nodes = [];
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const value = JSON.parse(script.textContent);
      nodes.push(...(Array.isArray(value) ? value : [value, ...(value?.['@graph'] ?? [])]));
    } catch { /* A page can include independent structured-data blocks. */ }
  }
  const song = nodes.find(node => [node?.['@type']].flat().includes('MusicRecording')) ?? {};
  const headline = /^(.+?)\s+[–—-]\s+(.+?)\s+Lyrics(?:\s*\|\s*Genius(?: Lyrics)?)?$/iu.exec(meta('og:title'));
  const title = cleanTitle(named(song) || headline?.[2] || '');
  const artist = named(song.byArtist) || headline?.[1] || '';
  const identity = ['al:ios:url', 'al:android:url', 'twitter:app:url:iphone', 'twitter:app:url:googleplay']
    .map(key => /(?:^|[:/])songs\/([1-9][0-9]{0,12})(?:$|[?#])/u.exec(meta(key))?.[1]).find(Boolean);
  if (!title || !artist) return { identity, candidate: null };
  let url = origin;
  try { url = geniusLink(meta('og:url') || origin); } catch { /* A saved page need not have a canonical URL. */ }
  const album = song.inAlbum;
  const position = named(album) ? (song.position ?? meta('music:album:track')) : '';
  const track = trackNumber(position) ? String(position) : '';
  return { identity, candidate: { provider: 'Genius', url, tags: { title, artist, album: named(album),
    album_artist: named(album?.byArtist), track }, artwork: geniusImage(album?.image) || geniusImage(song.image) || geniusImage(meta('og:image')) } };
}

export function releaseTracks(release, track, recordings = null) {
  const media = release.media ?? [];
  const single = media.length === 1 && media[0].tracks?.length === 1 && (media[0]['track-count'] ?? 1) === 1 && !media[0]['data-tracks']?.length;
  const exactSingle = single && release.id === track.releaseId;
  const disc = trackNumber(track.disc);
  const number = trackNumber(track.tags.track);
  const result = [];
  for (const medium of media) {
    if (disc && medium.position !== disc) continue;
    for (const song of medium.tracks ?? []) {
      if (recordings && !recordings.has(song.recording?.id)) continue;
      if (track.releaseTrackId && track.releaseTrackId !== song.id) continue;
      const tags = { title: cleanTitle(song.title || song.recording?.title || ''), artist: credit(song) || credit(song.recording),
        album_artist: credit(release), album: release.title ?? '', track: String(song.number ?? '') };
      if (number && number !== trackNumber(tags.track) && !exactSingle) continue;
      const different = ['title', 'artist', 'album_artist', 'album'].some(key => (key !== 'album' || !exactSingle)
        && track.tags[key] && comparable(track.tags[key]) !== comparable(tags[key]));
      if (different) continue;
      result.push({ provider: 'MusicBrainz', url: `${MB}/release/${release.id}`, tags, single, disc: medium.position,
        edition: [release.date, release.country].filter(Boolean).join(' · '), release: release.id });
    }
  }
  return result;
}

export function applyTags(track, result) {
  for (const [field, value] of Object.entries(result.tags)) {
    if (value && !track.tags[field] && (field !== 'track' || trackNumber(value))) setTag(track, field, value, result.provider);
  }
  if (result.single) setSingle(track, true, `Один трек в ${result.provider}`);
}

export class Catalog {
  constructor(request = getBlob) {
    this.request = request;
    this.cache = new Map();
    this.musicbrainzNext = 0;
  }

  async json(url) {
    if (this.cache.has(url)) return this.cache.get(url);
    if (url.startsWith(MB + '/')) {
      await new Promise(resolve => setTimeout(resolve, Math.max(0, this.musicbrainzNext - Date.now())));
      this.musicbrainzNext = Date.now() + 1100;
    }
    const data = JSON.parse(await (await this.request(url, DATA_LIMIT)).text());
    if (url.startsWith(GENIUS + '/')) {
      if ((data.meta?.status ?? 200) !== 200 || !data.response) throw new Error('Genius вернул ответ без данных.');
      this.cache.set(url, data.response);
      return data.response;
    }
    this.cache.set(url, data);
    return data;
  }

  async musicbrainz(track) {
    const releases = new Map();
    const { tags } = track;
    const api = `${MB}/ws/2`;
    const search = (entity, query) => this.json(`${api}/${entity}/?${new URLSearchParams({ query, limit: 8, fmt: 'json' })}`);
    if (UUID.test(track.releaseId)) releases.set(track.releaseId, null);
    else if (tags.album && (tags.album_artist || tags.artist || tags.title)) {
      const query = `release:${quote(tags.album)}${tags.album_artist ? ` AND artist:${quote(tags.album_artist)}` : ''}`;
      const found = await search('release', query);
      for (const item of found.releases ?? []) {
        if (comparable(item.title) === comparable(tags.album)) releases.set(item.id, null);
      }
    } else if (tags.title && (tags.artist || tags.album_artist)) {
      const found = await search('recording', `recording:${quote(tags.title)} AND artist:${quote(tags.artist || tags.album_artist)}`);
      for (const song of found.recordings ?? []) {
        if (comparable(cleanTitle(song.title ?? '')) !== comparable(tags.title)) continue;
        for (const release of song.releases ?? []) {
          if (!releases.has(release.id)) releases.set(release.id, new Set());
          releases.get(release.id).add(song.id);
        }
      }
    }
    const result = [];
    for (const [id, recordings] of [...releases].slice(0, 8)) {
      if (!UUID.test(id)) continue;
      const release = await this.json(`${api}/release/${id}?inc=recordings%2Bartist-credits&fmt=json`);
      result.push(...releaseTracks(release, track, recordings));
    }
    return result;
  }

  geniusApi(path) {
    return this.json(`${GENIUS}/api/${path}`);
  }

  async geniusSong(id, brief = {}) {
    const details = await this.geniusApi(`songs/${id}`).then(data => data.song).catch(() => null);
    const song = { ...brief, ...(idOf(details?.id) === id ? details : {}) };
    if (!song.title) return null;
    let album = song.album || {};
    const albumId = idOf(album.id);
    let listing = {};
    if (albumId) {
      const [release, tracks] = await Promise.all([
        this.geniusApi(`albums/${albumId}`).catch(() => ({})),
        this.geniusApi(`albums/${albumId}/tracks?per_page=50`).catch(() => ({})),
      ]);
      if (idOf(release.album?.id) === albumId) album = { ...album, ...release.album };
      listing = tracks;
    }
    const entries = listing.tracks ?? [];
    const positions = entries.filter(entry => idOf(entry.song?.id) === id);
    const position = positions.length === 1 ? positions[0] : {};
    const number = position.disc_track_number || position.number;
    const count = idOf(album.track_count || album.tracks_count);
    const single = entries.length === 1 && positions.length === 1 && !listing.next_page
      && (count === '1' || (!count && comparable(album.release_type) === 'single'));
    let url = `${GENIUS}/songs/${id}`;
    if (song.url) {
      try { url = geniusLink(song.url); } catch { /* Keep Genius's numeric URL. */ }
    }
    return { provider: 'Genius', url, single, disc: position.disc_number, edition: song.release_date_for_display,
      tags: { title: cleanTitle(song.title), artist: song.artist_names || named(song.primary_artist), album: album.name || '',
        album_artist: named(album.artist || album.primary_artists || album.primary_artist), track: trackNumber(number) ? String(number) : '' },
      artwork: geniusImage(album.cover_art_url) || geniusImage(song.song_art_image_url) };
  }

  async genius(track) {
    const { tags } = track;
    const artist = tags.artist || tags.album_artist;
    if (!tags.title || !artist) return [];
    const data = await this.geniusApi(`search/song?${new URLSearchParams({ q: `${artist} ${tags.title}`, per_page: 10 })}`);
    const hits = [...(data.hits ?? []), ...(data.sections ?? []).flatMap(section => section.hits ?? [])];
    const distinct = new Map();
    for (const hit of hits) {
      const song = hit.result ?? {};
      const id = idOf(song.id);
      const exactTitle = comparable(cleanTitle(song.title || '')) === comparable(tags.title);
      const exactArtist = [named(song.primary_artist), named(song.primary_artists), song.artist_names].some(name => comparable(name) === comparable(artist));
      if (id && exactTitle && exactArtist) distinct.set(id, song);
    }
    const candidates = [];
    for (const [id, brief] of [...distinct].slice(0, 5)) {
      const candidate = await this.geniusSong(id, brief);
      if (candidate && (!tags.album || !candidate.tags.album || comparable(tags.album) === comparable(candidate.tags.album))) {
        candidates.push(candidate);
      }
    }
    return candidates;
  }

  async fromPage(html, url = '') {
    const { identity, candidate } = pageCandidate(html, url);
    if (identity) {
      const complete = await this.geniusSong(identity);
      if (complete) {
        if (!candidate) return [complete];
        for (const [key, value] of Object.entries(candidate.tags)) complete.tags[key] ||= value;
        complete.artwork ||= candidate.artwork;
        return [complete];
      }
    }
    if (candidate) return [candidate];
    throw new Error('На странице Genius не найдены структурированные данные о песне.');
  }

  async fromLink(text) {
    const url = geniusLink(text);
    const id = idOf(url.split('/').at(-1));
    if (id) {
      const candidate = await this.geniusSong(id);
      if (candidate) return [candidate];
    }
    const page = await this.request(url, DATA_LIMIT);
    return this.fromPage(await page.text(), url);
  }

  async search(track, report = () => {}) {
    const errors = [];
    for (const [name, search] of [['MusicBrainz', () => this.musicbrainz(track)], ['Genius', () => this.genius(track)]]) {
      report(`Поиск в ${name}…`);
      try {
        const results = await search();
        if (results.length) return { results, errors };
      } catch (error) { errors.push(`${name}: ${error.message}`); }
    }
    return { results: [], errors };
  }

  async apply(track, candidate) {
    applyTags(track, candidate);
    const isBrainz = candidate.provider === 'MusicBrainz';
    const url = isBrainz && UUID.test(candidate.release) ? `https://coverartarchive.org/release/${candidate.release}/front`
      : geniusImage(candidate.artwork);
    if (!track.cover && url) {
      try {
        setCover(track, await coverBlob(await this.request(url, COVER_LIMIT), isBrainz ? 'Cover Art Archive' : 'Genius'));
      } catch { return 'Обложка недоступна для загрузки. Можно выбрать локальный файл.'; }
    }
    return '';
  }

  async enrichIdentified(track) {
    if (!UUID.test(track.releaseId) || !missing(track).length) return;
    if (!UUID.test(track.releaseTrackId) && !(track.tags.title && trackNumber(track.tags.track))) return;
    try {
      const results = await this.musicbrainz(track);
      if (results.length === 1) track.note = await this.apply(track, results[0]) || track.note;
    } catch { track.note ||= 'MusicBrainz недоступен. Поля можно заполнить в редакторе.'; }
  }
}
