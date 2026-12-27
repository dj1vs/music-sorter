import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INDEX_LIMIT, TagIndex } from '../assets/library.js';
import { AudioProcessor } from '../assets/audio.js';
import { collectSources } from '../assets/storage.js';
import { MemoryFolder } from './web-fixtures.js';

test('a simulated 16 TB library cannot exceed the byte budget, even with Unicode tags', async () => {
  const index = new TagIndex();
  const data = { tags: { artist: 'Музыкант', album: '音楽'.repeat(100) } };
  const tracks = 100000;
  const stamp = '160000000:1000';
  for (let i = 0; i < tracks; i++) {
    const source = { rootIndex: 0, parts: ['Папка', i + '.flac'] };
    assert.equal(await index.lookup(source, stamp, () => data), data);
  }
  const bytes = index.encode();
  assert.ok(bytes.byteLength <= INDEX_LIMIT && bytes.byteLength > INDEX_LIMIT - 1024);
  assert.ok(INDEX_LIMIT < 100_000_000);
  const restored = new TagIndex(bytes);
  assert.deepEqual(await restored.lookup({ rootIndex: 0, parts: ['Папка', '0.flac'] }, stamp, assert.fail), data);
  assert.equal(await restored.lookup({ rootIndex: 0, parts: ['Папка', '99999.flac'] }, stamp, () => 'read'), 'read');
});

test('same-name roots, changed stamps, individual files and backup batches cannot share cached tags', async () => {
  const source = { rootIndex: 0, parts: ['Music', 'Track.mp3'] };
  const index = new TagIndex();
  await index.lookup(source, '10:5', () => 'old');
  const next = new TagIndex(index.encode());
  const read = () => 'new';
  assert.equal(await next.lookup(source, '10:5', read), 'old');
  assert.equal(await next.lookup(source, '11:5', read), 'new');
  assert.equal(await next.lookup(source, '10:6', read), 'new');
  assert.equal(await next.lookup({ ...source, rootIndex: 1 }, '10:5', read), 'new');
  assert.equal(await next.lookup({ ...source, reserve: true }, '10:5', read), 'new');
  assert.equal(await next.lookup({ parts: source.parts }, '10:5', read), 'new');
  assert.equal(next.hits, 1);
});

test('a cache hit skips reading audio bytes and never reuses edits, artwork or arbitrary metadata', async () => {
  const folder = new MemoryFolder('Music');
  const file = await folder.getFileHandle('track.flac', { create: true });
  const { found } = await collectSources([folder], null);
  const processor = new AudioProcessor({ write: async () => {}, remove: async () => {} });
  processor.probeLoaded = async () => ({
    tags: { title: 'Original', genre: 'Indie', metadata_block_picture: 'large image', comment: 'private' },
    pictures: [],
  });
  const index = new TagIndex();
  const track = await processor.inspect(found[0], index);
  assert.equal(track.error, '');
  assert.equal(track.tags.title, 'Original');
  track.tags.title = 'Edited';
  const bytes = index.encode();
  assert.doesNotMatch(new TextDecoder().decode(bytes), /private|large image|Edited/);
  const cached = new TagIndex(bytes);
  const original = await file.getFile();
  file.getFile = async () => ({ size: original.size, lastModified: original.lastModified, arrayBuffer: assert.fail });
  const restored = await processor.inspect(found[0], cached);
  assert.equal(restored.error, '');
  assert.equal(restored.tags.title, 'Original');
  assert.equal(restored.tags.genre, 'Indie');
  assert.equal(cached.hits, 1);
});
