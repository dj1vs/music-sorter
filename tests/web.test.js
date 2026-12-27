import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AudioProcessor, coverBlob, stamp } from '../assets/audio.js';
import { applyChanges, previewChanges, suggestedGroups, tagCounts } from '../assets/bulk.js';
import { applyTags, Catalog, geniusLink, releaseTracks } from '../assets/catalog.js';
import { coverNames, isSingleRelease, localNames, newTrack, setCover, setSingle, setTag, trackNumber } from '../assets/core.js';
import { allowReplacement, collectSources, createBatch, deleteSource, fillKnownAlbum, importTrack, linkSourceFolder,
  makePlan, publish, readyStaged, restoreStaged, sourceFile, stage } from '../assets/storage.js';
import { fixtureAudio, fixtureCover, MemoryFolder, nativeAvailable, nativeEngine, scratch } from './web-fixtures.js';

const tags = { title: 'Песня', artist: 'Ева', album_artist: 'Ева; Мая; Ника', album: 'Альбом', track: '02/09' };
const releaseId = '00000000-0000-0000-0000-000000000001';
const releaseTrackId = '00000000-0000-0000-0000-000000000002';
const image = { blob: new Blob(['cover']), label: 'Локальная обложка' };
const json = data => new Blob([JSON.stringify(data)]);
const credit = [{ name: 'Ева' }, { name: 'Мая' }];
const filled = (name = 'track.flac', values = {}) => ({ ...newTrack({ name }), tags: { ...tags, ...values }, cover: image });

test('genre suggestions are editable, exact replacements preserve other genres and invalidate only changed copies', () => {
  const tracks = ['Alt. Rock; Jazz', 'Alternative Rock', 'alt-rock', 'Alt Rock Live', 'Indie', 'Jazz; Indie', 'rock', 'Rock']
    .map(genre => ({ ...filled('track.flac', { genre }), staged: {} }));
  const counts = tagCounts(tracks, 'genre');
  const groups = suggestedGroups(counts, 'genre');
  assert.equal(groups.length, 2);
  const variants = new Set(groups.find(group => group.includes('Alt. Rock')));
  assert.deepEqual(variants, new Set(['Alt. Rock', 'Alternative Rock', 'alt-rock']));
  variants.delete('alt-rock');
  variants.add('Indie');
  const changes = previewChanges(tracks, 'genre', variants, ' Alternative Rock ');
  assert.equal(changes.length, 3);
  assert.equal(tracks[0].tags.genre, 'Alt. Rock; Jazz');
  assert.ok(tracks[0].staged);
  applyChanges(changes);
  assert.equal(tracks[0].staged, null);
  assert.ok(tracks[1].staged);
  assert.deepEqual(tracks.map(track => track.tags.genre), ['Alternative Rock; Jazz', 'Alternative Rock', 'alt-rock',
    'Alt Rock Live', 'Alternative Rock', 'Jazz; Alternative Rock', 'rock', 'Rock']);
  const exact = previewChanges(tracks, 'genre', new Set(['Rock']), 'Jazz');
  assert.deepEqual(exact.map(c => c.track), [tracks[7]]);
  assert.equal(previewChanges(tracks, 'genre', new Set(['Jazz']), 'Alternative Rock')[0].after, 'Alternative Rock');
  assert.throws(() => previewChanges(tracks, 'genre', new Set(['Rock']), '   '));
});

test('artist groups preserve credit order and album artist, and skip unreadable and imported tracks', () => {
  const names = ['Sematary, Ghost Mountain', 'Sematary & Ghost Mountain', 'Ghost Mountain & Sematary', 'Sematary'];
  const tracks = names.map(artist => filled('song.mp3', { artist }));
  tracks.push({ ...tracks[0], imported: ['done'] }, { ...tracks[1], error: 'failed' });
  const counts = tagCounts(tracks, 'artist');
  assert.equal(counts.get(names[0]), 1);
  const groups = suggestedGroups(counts, 'artist');
  assert.equal(groups.length, 1);
  assert.deepEqual(new Set(groups[0]), new Set(names.slice(0, 2)));
  const changes = previewChanges(tracks, 'artist', new Set(groups[0]), 'Sematary x Ghost Mountain');
  assert.equal(changes.length, 2);
  applyChanges(changes);
  assert.equal(tracks[0].tags.artist, 'Sematary x Ghost Mountain');
  assert.equal(tracks[0].tags.album_artist, tags.album_artist);
  assert.throws(() => applyChanges(changes));
});

async function target(root, path) {
  const artist = await root.getDirectoryHandle(path[0]);
  return (await artist.getDirectoryHandle(path[1])).getFileHandle(path[2]);
}

test('local folders and numbered names fill only evidenced metadata', async () => {
  const track = newTrack({ name: '03 - Песня.flac', parts: ['Ева', 'Ева - Альбом', '03 - Песня.flac'] });
  localNames(track);
  assert.deepEqual(track.tags, { title: 'Песня', track: '03', album_artist: 'Ева', album: 'Альбом' });
  for (const folder of ['Альбом', 'Ева - Альбом']) {
    const collection = new MemoryFolder('Collection');
    const artist = await collection.getDirectoryHandle('Ева', { create: true });
    await artist.getDirectoryHandle(folder, { create: true });
    const related = newTrack({ name: 'Песня.flac', parts: ['Ева', 'Альбом', 'Песня.flac'] });
    related.tags.album = 'Альбом';
    await fillKnownAlbum(related, collection);
    assert.equal(related.tags.album_artist, 'Ева');
  }
});

test('downloaded SoundCloud names match specific artwork and keep edition markers', () => {
  const name = '67 - Песня (one + two) [Station exclusive + guest]_1234567890 - Radio account.flac';
  const track = newTrack({ name, parts: ['Radio account - Tracks', name] });
  localNames(track);
  assert.deepEqual(track.tags, { artist: '67', title: 'Песня' });
  assert.equal(coverNames(name)[0], 'cover.jpg');
  assert.equal(coverNames(name)[3], name.replace('_1234567890', '_original_1234567890').replace('.flac', '.jpg'));
  const live = newTrack({ name: 'Artist - Песня (Live) [Station premiere]_1234567890 - Radio account.mp3' });
  setTag(live, 'artist', 'Credited artist');
  localNames(live);
  assert.deepEqual(live.tags, { artist: 'Credited artist', title: 'Песня (Live)' });
  const unknown = newTrack({ name: 'Plain - Upload.mp3' });
  localNames(unknown);
  assert.deepEqual(unknown.tags, {});
});

test('planning uses album artists even when a plain album folder exists and detects collisions', async () => {
  const collection = new MemoryFolder('collection');
  const artist = await collection.getDirectoryHandle('Ева, Мая, Ника', { create: true });
  await artist.getDirectoryHandle('Альбом', { create: true });
  const first = filled('one.flac');
  const second = filled('two.flac', { title: 'ПЕСНЯ' });
  const both = await makePlan([first, second], collection);
  assert.deepEqual(both.get(first).duplicates, [first, second]);
  assert.deepEqual(both.get(first).path, ['Ева, Мая, Ника', 'Ева, Мая, Ника - Альбом', '02 - Песня.flac']);
  const album = await artist.getDirectoryHandle('Ева, Мая, Ника - Альбом', { create: true });
  await album.put('02 - Песня.flac', 'old');
  assert.match((await makePlan([first], collection)).get(first).issue, /уже есть/u);
  setTag(first, 'title', 'Часть II.MP3.WAV');
  setTag(first, 'track', '99/120');
  assert.equal((await makePlan([first], collection)).get(first).path[2], '99 - Часть II.flac');
  setTag(first, 'track', '100/120');
  assert.equal((await makePlan([first], collection)).get(first).path, null);
  const repeated = newTrack({ name: '07 - Version 2.0.FLAC.flac' });
  localNames(repeated);
  assert.equal(repeated.tags.title, 'Version 2.0');
});

test('single release uses album artist and title and can be reverted', async () => {
  assert.equal(isSingleRelease('01/01', '1/1', {}), true);
  assert.equal(isSingleRelease('07', '', { totaltracks: '1' }), true);
  assert.equal(isSingleRelease('01/01', '1/2', {}), false);
  assert.equal(isSingleRelease('01', '', {}), false);
  const track = filled();
  const collection = new MemoryFolder('Collection');
  const artist = await collection.getDirectoryHandle('Ева, Мая, Ника', { create: true });
  await artist.getDirectoryHandle('Ева, Мая, Ника - Песня', { create: true });
  setSingle(track, true);
  assert.deepEqual((await makePlan([track], collection)).get(track).path, ['Ева, Мая, Ника', 'Ева, Мая, Ника - Песня', '01 - Песня.flac']);
  setTag(track, 'title', 'Новая.flac');
  assert.equal(track.tags.album, 'Новая');
  setSingle(track, false);
  assert.equal(track.tags.album, tags.album);
  assert.equal(track.tags.track, tags.track);
});

test('selected folders deduplicate files, exclude collection and link only the real parent', async () => {
  const root = new MemoryFolder('Source');
  const collection = await root.getDirectoryHandle('Collection', { create: true });
  const song = await root.put('track.flac', 'music');
  await collection.put('track.flac', 'collection');
  const { found } = await collectSources([song, root], collection);
  assert.deepEqual(found.map(item => item.parts), [['Source', 'track.flac']]);
  assert.equal(found[0].parent, root);
  const loose = sourceFile(song);
  await assert.rejects(() => linkSourceFolder(loose, collection), /папку/u);
  await linkSourceFolder(loose, root);
  assert.equal(loose.parent, root);
});

test('replacement authorization belongs to the reviewed file and changes invalidate it', async () => {
  const collection = new MemoryFolder('Collection');
  const track = filled();
  const path = (await makePlan([track], collection)).get(track).path;
  await publish(collection, path, new Blob(['initial']));
  await assert.rejects(() => publish(collection, path, new Blob(['unapproved'])), /существует/u);
  const entry = (await makePlan([track], collection)).get(track);
  allowReplacement(track, entry);
  assert.ok((await makePlan([track], collection)).get(track).overwrite);
  const existing = await target(collection, path);
  existing.update('concurrent edit');
  await assert.rejects(() => publish(collection, path, new Blob(['unauthorized']), entry.existing), /изменился/u);
  assert.equal(await (await existing.getFile()).text(), 'concurrent edit');
  const changed = (await makePlan([track], collection)).get(track);
  assert.equal(changed.overwrite, false);
  await publish(collection, path, new Blob(['replacement']), changed.existing);
  assert.equal(await (await existing.getFile()).text(), 'replacement');
});

test('source deletion is limited to observed source files outside the collection', async () => {
  const source = new MemoryFolder('Source');
  const collection = new MemoryFolder('Collection');
  const file = await source.put('track.flac', 'incoming');
  const protectedFile = await collection.put('track.flac', 'existing');
  const track = newTrack(sourceFile(file, source));
  track.stamp = stamp(await file.getFile());
  file.update('modified');
  await assert.rejects(() => deleteSource(track, collection), /изменился/u);
  await assert.rejects(() => deleteSource(newTrack(sourceFile(protectedFile, collection)), collection), /вне коллекции/u);
  track.stamp = stamp(await file.getFile());
  await deleteSource(track, collection);
  await assert.rejects(() => source.getFileHandle(file.name), { name: 'NotFoundError' });
  assert.equal(await (await protectedFile.getFile()).text(), 'existing');
});

test('a missing prepared copy can be prepared again without touching the collection', async () => {
  const collection = new MemoryFolder('Collection');
  const firstBatch = new MemoryFolder('First batch');
  const secondBatch = new MemoryFolder('Second batch');
  const track = filled();
  const entry = (await makePlan([track], collection)).get(track);
  const audio = { prepare: async () => new Blob(['prepared audio']) };
  await stage(track, entry, firstBatch, audio);
  const album = await (await firstBatch.getDirectoryHandle(entry.path[0])).getDirectoryHandle(entry.path[1]);
  await album.removeEntry(entry.path[2]);
  // A stale browser handle fails when getFile is attempted.
  track.staged.handle.getFile = async () => { throw new DOMException('Missing entry', 'NotFoundError'); };
  await assert.rejects(() => importTrack(track, entry, collection, audio, true), /Подготовьте/u);
  assert.equal(readyStaged(track, entry), false);
  assert.equal(collection.entries.size, 0);
  await stage(track, entry, secondBatch, audio);
  assert.ok(readyStaged(track, entry));
});

test('existing complete local track skips all online requests', async () => {
  const track = filled();
  track.releaseId = releaseId;
  const catalog = new Catalog(() => assert.fail('Unexpected online request'));
  await catalog.enrichIdentified(track);
});

test('multiple matching MusicBrainz tracks are never auto-applied', async () => {
  const track = newTrack({ name: 'track.mp3' });
  track.releaseId = releaseId;
  track.tags = { title: 'Открытие', track: '01' };
  const release = { id: releaseId, media: [1, 2].map(position => ({ position, tracks: [
    { id: `disc-${position}`, title: 'Открытие', number: '1' },
  ] })) };
  assert.equal(releaseTracks(release, track).length, 2);
  const catalog = new Catalog(async url => { assert.match(url, /musicbrainz/u); return json(release); });
  await catalog.enrichIdentified(track);
  assert.deepEqual(track.tags, { title: 'Открытие', track: '01' });
});

test('exact MusicBrainz release and track IDs fill missing fields', async () => {
  const track = newTrack({ name: 'track.flac' });
  track.releaseId = releaseId;
  track.releaseTrackId = releaseTrackId;
  track.cover = image;
  const release = { id: releaseId, title: 'Альбом', 'artist-credit': credit, media: [{ position: 1, tracks: [
    { id: releaseTrackId, title: 'Открытие', number: '1', 'artist-credit': credit },
  ] }] };
  const catalog = new Catalog(async () => json(release));
  await catalog.enrichIdentified(track);
  assert.deepEqual(track.tags, { title: 'Открытие', artist: 'Ева, Мая', album_artist: 'Ева, Мая', album: 'Открытие', track: '01' });
  assert.ok(track.single);
});

test('search falls back to Genius and requires exact song and artist, track position uses disc position', async () => {
  const track = newTrack({ name: 'track.flac' });
  track.tags = { title: 'Песня', artist: 'Artist' };
  track.cover = image;
  const song = { id: 42, title: 'Песня', primary_artist: { name: 'Artist' }, album: { id: 123, name: 'Album' },
    url: 'https://genius.com/Artist-song-lyrics', song_art_image_url: 'https://images.genius.com/song.jpg' };
  const catalog = new Catalog(async url => {
    const parsed = new URL(url);
    if (parsed.host === 'musicbrainz.org') throw new Error('offline');
    if (parsed.pathname === '/api/search/song') return json({ response: { sections: [{ hits: [
      { result: { ...song, id: 43, primary_artist: { name: 'Another artist' } } }, { result: song },
    ] }] } });
    if (parsed.pathname === '/api/songs/42') return json({ response: { song } });
    if (parsed.pathname === '/api/albums/123') return json({ response: { album: { id: 123, name: 'Album', artist: { name: 'Artist' } } } });
    assert.equal(parsed.pathname, '/api/albums/123/tracks');
    return json({ response: { tracks: [{ song: { id: 42 }, number: 12, disc_number: 2, disc_track_number: 3 }] } });
  });
  const { results, errors } = await catalog.search(track);
  assert.equal(results.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(results[0].disc, 2);
  assert.equal(results[0].single, false);
  assert.equal(results[0].tags.track, '3');
  assert.equal(track.tags.album, undefined);
  await catalog.apply(track, results[0]);
  assert.equal(track.cover, image);
  assert.equal(track.tags.album, 'Album');
  assert.equal(track.tags.album_artist, 'Artist');
  assert.throws(() => geniusLink('https://genius.com.example.com/Artist-song-lyrics'), /Genius/u);
  applyTags(track, { provider: 'Genius', tags: { album: 'Another album' } });
  assert.equal(track.tags.album, 'Album');
});

test('all supported formats write audio tags and cover and safely import exact staged bytes', { skip: !nativeAvailable }, async t => {
  const temp = await scratch();
  t.after(() => temp.clean());
  const audio = new AudioProcessor(nativeEngine(temp.home));
  const source = new MemoryFolder('Incoming');
  const collection = new MemoryFolder('Collection');
  const reserve = new MemoryFolder('temp_music');
  const cover = await fixtureCover(temp.home);
  await source.put('cover.png', cover);
  const batch = await createBatch(reserve);
  for (const ext of ['.mp3', '.flac', '.m4a', '.ogg', '.oga', '.opus', '.wav']) {
    await t.test(ext, async () => {
      const original = await fixtureAudio(temp.home, ext);
      const file = await source.put(`02 - Песня${ext}`, original);
      const track = await audio.inspect(sourceFile(file, source));
      assert.equal(track.error, '');
      assert.equal(track.cover.label, 'cover.png');
      for (const [key, value] of Object.entries(tags)) setTag(track, key, value);
      setTag(track, 'genre', 'Рок; Jazz');
      const row = (await makePlan([track], collection)).get(track);
      await stage(track, row, batch, audio);
      assert.ok(readyStaged(track, row));
      assert.deepEqual(Buffer.from(await (await file.getFile()).arrayBuffer()), original);
      const stagedBefore = await track.staged.handle.getFile();
      const restored = await audio.inspect(sourceFile(track.staged.handle, null, [batch.name, ...row.path], true));
      restoreStaged(restored);
      assert.equal(restored.tags.title, tags.title);
      assert.equal(restored.tags.genre, 'Рок; Jazz');
      assert.equal(restored.tags.album_artist, tags.album_artist);
      assert.equal(restored.cover.embedded, true);
      assert.ok(readyStaged(restored, row));
      await importTrack(restored, row, collection, audio, true);
      const exported = await (await target(collection, row.path)).getFile();
      assert.deepEqual(new Uint8Array(await exported.arrayBuffer()), new Uint8Array(await stagedBefore.arrayBuffer()));
    });
  }
});

test('paired artwork, single M4A and confirmed safe replacement work together', { skip: !nativeAvailable }, async t => {
  const temp = await scratch();
  t.after(() => temp.clean());
  const audio = new AudioProcessor(nativeEngine(temp.home));
  const source = new MemoryFolder('Radio - Tracks');
  const collection = new MemoryFolder('Collection');
  const label = 'Artist - Title [Radio exclusive]';
  const file = await source.put(`${label}_1234567890 - Radio.m4a`, await fixtureAudio(temp.home, '.m4a', {
    title: 'Title.m4a', artist: 'Artist', album_artist: 'Artist', album: 'Old album', track: '1/1',
  }));
  const bytes = await fixtureCover(temp.home);
  await source.put(`${label}_original_1234567891 - Radio.png`, bytes);
  assert.equal((await audio.inspect(sourceFile(file, source))).cover, null);
  const cover = `${label}_original_1234567890 - Radio.png`;
  await source.put(cover, bytes);
  const track = await audio.inspect(sourceFile(file, source));
  assert.equal(track.cover.label, cover);
  await source.put('cover.png', bytes);
  assert.equal((await audio.inspect(sourceFile(file, source))).cover.label, 'cover.png');
  assert.deepEqual([track.tags.album, track.tags.title, track.tags.track], ['Title', 'Title', '01']);
  const path = (await makePlan([track], collection)).get(track).path;
  assert.equal(path[2], '01 - Title.m4a');
  await publish(collection, path, new Blob(['old version']));
  allowReplacement(track, (await makePlan([track], collection)).get(track));
  const entry = (await makePlan([track], collection)).get(track);
  await stage(track, entry, await createBatch(new MemoryFolder('temp_music')), audio);
  assert.equal(await (await (await target(collection, path)).getFile()).text(), 'old version');
  await importTrack(track, entry, collection, audio, true);
  const saved = await audio.probe(await (await target(collection, path)).getFile(), '.m4a');
  assert.equal(saved.tags.title, saved.tags.album);
  assert.equal(trackNumber(saved.tags.track), 1);
  assert.ok(saved.pictures.length);
  setCover(track, await coverBlob(new Blob([bytes]), 'cover.png'));
  assert.equal(track.staged, null);
});
