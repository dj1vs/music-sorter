import { expect, test } from '@playwright/test';
import { fixtureAudio, fixtureCover, scratch } from './web-fixtures.js';

async function setupPickers(page, assets = null) {
  await page.evaluate(async data => {
    const root = await navigator.storage.getDirectory();
    const home = await root.getDirectoryHandle('browser-automation', { create: true });
    const source = await home.getDirectoryHandle('Incoming', { create: true });
    const collection = await home.getDirectoryHandle('Collection', { create: true });
    const put = async (target, name, bytes) => {
      const handle = await target.getFileHandle(name, { create: true });
      const writer = await handle.createWritable();
      await writer.write(Uint8Array.from(atob(bytes), letter => letter.charCodeAt(0)));
      await writer.close();
    };
    if (data) {
      await put(source, 'original.m4a', data.audio);
      await put(source, 'cover.png', data.cover);
    }
    window.showDirectoryPicker = async options => options.id === 'music-sorter-collection' ? collection : source;
    window.showOpenFilePicker = async options => {
      if (options.id === 'music-sorter-cover') {
        if (!await options.startIn?.isSameEntry(source)) throw new Error('Папка выбора обложки отличается от папки исходника.');
        return [await source.getFileHandle('cover.png')];
      }
      return [await source.getFileHandle('original.m4a')];
    };
  }, assets);
}

test('the title page opens the catalogue, help and backups on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.addInitScript(() => {
    window.showDirectoryPicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
    window.showOpenFilePicker = async () => [{ name: 'Song.mp3', kind: 'file' }];
  });
  await page.goto('./');
  await expect(page.getByRole('heading', { name: 'Music Sorter' })).toBeVisible();
  await expect(page.locator('#catalog')).toBeHidden();
  await page.getByRole('button', { name: 'О программе' }).click();
  await expect(page.getByRole('dialog')).toContainText('Music Sorter');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Резервные партии' }).click();
  await expect(page.getByRole('dialog')).toContainText('Резервных партий пока нет');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Добавить папку' }).click();
  await page.getByRole('button', { name: 'Добавить файлы' }).click();
  await expect(page.locator('#source-label')).toContainText('Файлов 1');
  await expect(page.getByRole('button', { name: 'Анализировать' })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.goBack();
  await expect(page.getByRole('link', { name: 'Вернуться в каталог' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test('picks sources, edits, stages, reloads a batch and imports after confirmation', async ({ page }) => {
  const tmp = await scratch();
  try {
    await page.addInitScript(() => {
      window.showDirectoryPicker = () => Promise.reject(new Error('The test picker is not configured.'));
      window.showOpenFilePicker = () => Promise.reject(new Error('The test picker is not configured.'));
    });
    const audio = await fixtureAudio(tmp.home, '.m4a', { title: 'Song.m4a', artist: 'Artist', album_artist: 'Artist', album: 'Old', track: '1/1' });
    const cover = await fixtureCover(tmp.home);
    await page.goto('./');
    await setupPickers(page, { audio: audio.toString('base64'), cover: cover.toString('base64') });
    await page.getByRole('button', { name: 'Добавить папку' }).click();
    await expect(page.getByRole('checkbox', { name: 'Безопасный режим' })).toBeChecked();
    await page.getByRole('button', { name: 'Выбрать папку…', exact: true }).click();
    await page.getByRole('button', { name: 'Анализировать' }).click();
    await expect(page.locator('#title')).toHaveValue('Song');
    await expect(page.locator('#album')).toHaveValue('Song');
    await expect(page.locator('#track')).toHaveValue('01');
    await expect(page.getByRole('img', { name: 'Обложка трека' })).toBeVisible();
    await page.getByRole('button', { name: 'Выбрать обложку…' }).click();
    await expect(page.getByRole('status')).toContainText('Обложка добавлена');
    await page.locator('#title').fill('Edited.mp3');
    await page.getByRole('link', { name: 'Music Sorter, главное меню' }).click();
    await page.getByRole('link', { name: 'Вернуться в каталог' }).click();
    await expect(page.locator('#title')).toHaveValue('Edited.mp3');
    await page.getByRole('button', { name: 'Применить', exact: true }).click();
    await expect(page.locator('#path')).toHaveText('Artist / Artist - Edited / 01 - Edited.m4a');
    await page.getByRole('button', { name: 'Подготовить копии' }).click();
    await expect(page.getByRole('status')).toHaveText('Подготовлено 1 · Ошибок 0');
    const untouched = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const temporary = await root.getDirectoryHandle('browser-automation');
      const collection = await temporary.getDirectoryHandle('Collection');
      return (await collection.values().next()).done;
    });
    expect(untouched).toBe(true);

    await page.getByRole('link', { name: 'Music Sorter, главное меню' }).click();
    await page.reload();
    await setupPickers(page);
    await page.getByRole('button', { name: 'Выбрать коллекцию' }).click();
    await expect(page.locator('#collection-label')).toHaveText('Collection');
    await page.getByRole('button', { name: 'Резервные партии' }).click();
    await page.getByRole('button', { name: 'Загрузить', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('Партия открыта');
    await page.getByRole('button', { name: 'Импортировать', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('Треков к копированию · 1');
    await page.getByRole('button', { name: 'Подтвердить импорт', exact: true }).click();
    await expect(page.getByRole('status')).toHaveText('Импортировано 1 · Ошибок 0');
    const imported = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const home = await root.getDirectoryHandle('browser-automation');
      const collection = await home.getDirectoryHandle('Collection');
      const artist = await collection.getDirectoryHandle('Artist');
      const folder = await artist.getDirectoryHandle('Artist - Edited');
      return (await (await folder.getFileHandle('01 - Edited.m4a')).getFile()).size;
    });
    expect(imported).toBeGreaterThan(0);
  } finally { await tmp.clean(); }
});

test('the published WebAssembly engine round-trips every supported format', async ({ page }) => {
  const tmp = await scratch();
  try {
    const fixtures = {};
    for (const ext of ['.mp3', '.flac', '.m4a', '.ogg', '.oga', '.opus', '.wav']) {
      fixtures[ext] = (await fixtureAudio(tmp.home, ext)).toString('base64');
    }
    const image = (await fixtureCover(tmp.home)).toString('base64');
    await page.goto('./');
    const result = await page.evaluate(async ({ fixtures, image }) => {
      const [{ AudioProcessor, coverBlob }, { createEngine }, { setTag }] = await Promise.all([
        import('./assets/audio.js'), import('./assets/engine.js'), import('./assets/core.js'),
      ]);
      const audio = new AudioProcessor(await createEngine());
      const decode = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));
      const cover = await coverBlob(new Blob([decode(image)]), 'cover.png');
      const result = [];
      for (const [ext, payload] of Object.entries(fixtures)) {
        const name = `02 - Example${ext}`;
        const file = new File([decode(payload)], name);
        const track = await audio.inspect({ name, handle: { getFile: async () => file } });
        if (track.error) throw new Error(`${ext}: ${track.error}`);
        for (const [key, value] of Object.entries({ title: 'Песня', artist: 'Artist', album_artist: 'Artist', album: 'Album', track: '02/09' })) {
          setTag(track, key, value);
        }
        track.cover = cover;
        const tagged = await audio.prepare(track);
        const { tags, pictures } = await audio.probe(tagged, ext);
        result.push({ ext, title: tags.title, embedded: pictures.length });
      }
      return result;
    }, { fixtures, image });
    expect(result).toHaveLength(7);
    for (const item of result) expect(item, item.ext).toMatchObject({ title: 'Песня', embedded: 1 });
  } finally { await tmp.clean(); }
});

test('reads saved Genius data without guessing a release', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { Catalog, applyTags } = await import('./assets/catalog.js');
    const { newTrack } = await import('./assets/core.js');
    const html = '<meta property="og:image" content="https://images.genius.com/art.jpg">' +
      '<script type="application/ld+json">{"@type":"MusicRecording","name":"Song","byArtist":{"name":"Artist"}}</script>';
    const track = newTrack({ name: 'music.flac' });
    const client = new Catalog(() => { throw new Error('Unexpected online request.'); });
    const [candidate] = await client.fromPage(html);
    const before = { ...track.tags };
    applyTags(track, candidate);
    return { before, after: track.tags, artwork: candidate.artwork, single: track.single };
  });
  expect(result).toEqual({ before: {}, after: { title: 'Song', artist: 'Artist' }, artwork: 'https://images.genius.com/art.jpg', single: false });
});
