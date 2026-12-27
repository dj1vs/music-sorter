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
      if (data.audio) await put(source, 'original.m4a', data.audio);
      for (const [name, bytes] of Object.entries(data.tracks ?? {})) await put(source, name, bytes);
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

test('import is visible from the start and sources stay grouped on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.addInitScript(() => {
    window.showDirectoryPicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
    window.showOpenFilePicker = async () => [{ name: 'Song.mp3', kind: 'file' }];
  });
  await page.goto('./');
  await expect(page.getByRole('heading', { name: 'Music Sorter' })).toBeVisible();
  const mode = page.getByRole('group', { name: 'Способ импорта' });
  await expect(mode).toHaveAccessibleDescription(/Подготовить копии.*в браузере/);
  await expect(mode.getByRole('radio', { name: 'Сначала копии' })).toBeChecked();
  await mode.getByRole('radio', { name: 'Сразу в коллекцию' }).check();
  await expect(mode).toHaveAccessibleDescription(/без сохранения копий в браузере/);
  await expect(page.getByText(/О программе|Резервные партии/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Выбрать коллекцию' })).toBeEnabled();
  const submit = page.getByRole('button', { name: 'Импортировать' });
  const bulk = page.getByRole('button', { name: 'Массовая правка…' });
  await expect(bulk).toBeInViewport({ ratio: 1 });
  await expect(bulk).toBeEnabled();
  await expect(submit).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeDisabled();
  await expect(page.locator('#reserve')).toBeHidden();
  await expect(page.locator('#scan')).toBeHidden();
  const sources = page.getByRole('group', { name: 'Источники' });
  await sources.getByRole('button', { name: 'Добавить папку' }).click();
  await expect(page.locator('#scan')).toBeHidden();
  await sources.getByRole('button', { name: 'Добавить файлы' }).click();
  await expect(sources.getByRole('button', { name: 'Список источников' })).toContainText('Файлов 1');
  await expect(page.getByRole('button', { name: 'Анализировать' })).toBeEnabled();
  await expect(bulk).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeDisabled();
  await expect(submit).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test('explains direct import when browser storage is unavailable', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined }));
  await page.goto('./');
  await expect(page.getByRole('radio', { name: 'Сначала копии' })).toBeDisabled();
  await expect(page.getByRole('radio', { name: 'Сразу в коллекцию' })).toBeChecked();
  await expect(page.locator('#mode-hint')).toContainText('Хранилище браузера недоступно');
});

test('remembers folders without scanning, reconnects after denial and forgets without deleting', async ({ page }) => {
  await page.addInitScript(() => {
    window.showDirectoryPicker = window.showOpenFilePicker = () => { throw new Error('Unexpected picker'); };
    window.requests = [];
    window.walks = [];
    const values = FileSystemDirectoryHandle.prototype.values;
    FileSystemDirectoryHandle.prototype.values = function () {
      window.walks.push(this.name);
      return values.call(this);
    };
    FileSystemDirectoryHandle.prototype.queryPermission = async () => 'prompt';
    FileSystemDirectoryHandle.prototype.requestPermission = async function ({ mode }) {
      window.requests.push([this.name, mode]);
      return window.allow ? 'granted' : 'denied';
    };
  });
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('./');
  await setupPickers(page, { audio: 'AQ==', cover: 'AQ==' });
  await page.locator('#choose-collection').click();
  await page.locator('#add-folder').click();
  await page.locator('#add-files').click();
  await page.reload();
  await expect(page.locator('#collection-label')).toHaveText('Подключить «Collection»');
  await expect(page.locator('#scan')).toBeDisabled();
  await expect(page.locator('#show-sources')).toContainText('Папок 1 · Файлов 0');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  expect(await page.evaluate(() => window.requests)).toEqual([]);
  expect(await page.evaluate(() => window.walks)).not.toContain('Incoming');
  expect(await page.evaluate(() => window.walks)).not.toContain('Collection');
  await page.locator('#choose-collection').click();
  await expect(page.getByRole('status')).toContainText('Нет доступа');
  await page.locator('#bulk').click();
  const bulk = page.getByRole('dialog');
  await expect(bulk.getByRole('button', { name: 'Анализировать' })).toBeDisabled();
  await page.evaluate(() => { window.allow = true; });
  await bulk.getByRole('button', { name: 'Подключить «Collection»' }).click();
  await expect(bulk.getByRole('button', { name: 'Анализировать' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.locator('#collection-label')).toHaveText('Коллекция · Collection');
  await page.locator('#scan').click();
  await expect(page.getByRole('status')).toContainText('Анализ завершён');
  expect(await page.evaluate(() => window.requests)).toEqual([
    ['Collection', 'readwrite'], ['Collection', 'readwrite'], ['Incoming', 'read'],
  ]);
  await page.locator('#show-sources').click();
  await page.getByRole('checkbox', { name: /Incoming/ }).check();
  await page.getByText('Убрать выбранные').click();
  await page.locator('#forget-collection').click();
  await expect(page.locator('#collection-label')).toHaveText('Выбрать коллекцию');
  await page.reload();
  await expect(page.locator('#choose-collection')).toBeEnabled();
  await expect(page.locator('#collection-label')).toHaveText('Выбрать коллекцию');
  await expect(page.locator('#show-sources')).toBeHidden();
  expect(await page.evaluate(async () => {
    const home = await (await navigator.storage.getDirectory()).getDirectoryHandle('browser-automation');
    return [await home.getDirectoryHandle('Collection'), await home.getDirectoryHandle('Incoming')].map(h => h.name);
  })).toEqual(['Collection', 'Incoming']);
});

test('a blocked database does not prevent choosing folders for the current tab', async ({ page }) => {
  await page.addInitScript(() => {
    window.showDirectoryPicker = window.showOpenFilePicker = () => {};
    Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
  });
  await page.goto('./');
  await setupPickers(page);
  await expect(page.locator('#storage-warning')).toContainText('только в этой вкладке');
  await page.locator('#choose-collection').click();
  await page.locator('#add-folder').click();
  await expect(page.locator('#collection-label')).toHaveText('Коллекция · Collection');
  await expect(page.locator('#scan')).toBeEnabled();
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
    const copies = page.getByRole('radio', { name: 'Сначала копии' });
    const direct = page.getByRole('radio', { name: 'Сразу в коллекцию' });
    await expect(copies).toBeChecked();
    await page.getByRole('button', { name: 'Выбрать коллекцию' }).click();
    await page.getByRole('button', { name: 'Анализировать' }).click();
    await expect(page.locator('#title')).toHaveValue('Song');
    await expect(page.locator('#album')).toHaveValue('Song');
    await expect(page.locator('#track')).toHaveValue('01');
    await expect(page.getByRole('img', { name: 'Обложка трека' })).toBeVisible();
    await page.getByRole('button', { name: 'Выбрать обложку…' }).click();
    await expect(page.getByRole('status')).toContainText('Обложка добавлена');
    await page.locator('#title').fill('Edited.mp3');
    await page.getByRole('button', { name: 'Применить', exact: true }).click();
    await expect(page.locator('#path')).toHaveText('Artist / Artist - Edited / 01 - Edited.m4a');
    const submit = page.getByRole('button', { name: 'Импортировать', exact: true });
    await expect(submit).toBeInViewport({ ratio: 1 });
    await expect(submit).toBeDisabled();
    await expect(page.locator('.row-state')).toHaveText('К подготовке');
    await direct.check();
    await expect(page.locator('#stage')).toBeHidden();
    await expect(submit).toBeEnabled();
    await expect(page.locator('.row-state')).toHaveText('Готов к импорту');
    await submit.click();
    await expect(page.getByRole('dialog')).toContainText('без сохранения копий в браузере');
    await page.getByRole('button', { name: 'Отмена' }).click();
    await copies.check();
    await expect(submit).toBeDisabled();
    await page.getByRole('button', { name: 'Подготовить копии' }).click();
    await expect(page.getByRole('status')).toHaveText('Подготовлено 1 · Ошибок 0');
    await expect(page.locator('#mode-hint')).toContainText('сохранены в браузере');
    await expect(submit).toBeEnabled();
    const untouched = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const temporary = await root.getDirectoryHandle('browser-automation');
      const collection = await temporary.getDirectoryHandle('Collection');
      return (await collection.values().next()).done;
    });
    expect(untouched).toBe(true);

    await page.reload();
    await expect(page.locator('#collection-label')).toHaveText('Коллекция · Collection');
    await expect(page.locator('#show-sources')).toContainText('Папок 1');
    await expect(page.locator('#rows tr')).toHaveCount(0);
    await page.getByRole('button', { name: 'Анализировать' }).click();
    await expect(page.getByRole('status')).toContainText('Из индекса · 1');
    await expect(page.locator('#title')).toHaveValue('Song');
    await expect(page.getByRole('img', { name: 'Обложка трека' })).toBeVisible();
    const updated = await fixtureAudio(tmp.home, '.m4a', { title: 'Updated file', artist: 'Artist', track: '1/1' });
    await setupPickers(page, { audio: updated.toString('base64'), cover: cover.toString('base64') });
    await page.locator('#scan').click();
    await expect(page.locator('#title')).toHaveValue('Updated file');
    await page.locator('#scan').click();
    await expect(page.getByRole('status')).toContainText('Из индекса · 1');
    await page.locator('#show-sources').click();
    await page.getByText('Очистить индекс тегов').click();
    await expect(page.getByRole('status')).toContainText('Индекс очищен');
    await page.locator('#scan').click();
    await expect(page.getByRole('status')).toHaveText('Анализ завершён · треков 1.');
    await direct.check();
    await page.getByRole('button', { name: 'Открыть сохранённые копии…' }).click();
    await page.getByRole('button', { name: 'Загрузить', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('Партия открыта');
    await expect(copies).toBeChecked();
    await page.getByRole('button', { name: 'Импортировать', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('Треков к копированию · 1');
    await expect(page.getByRole('dialog')).toContainText('Будут использованы копии из браузера');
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

test('bulk review edits group membership, supports exact rename, cancellation and scoped artist changes', async ({ page }) => {
  const tmp = await scratch();
  try {
    const tracks = {};
    for (const [i, genre] of ['Alt. Rock', 'Alternative Rock', 'alt-rock', 'Indie', 'Rock'].entries()) {
      const artist = i === 0 ? 'Sematary, Ghost Mountain' : i === 1 ? 'Sematary & Ghost Mountain' : 'Sematary';
      tracks[`song${i}.flac`] = (await fixtureAudio(tmp.home, '.flac', {
        genre, artist, title: `Song ${i}`, track: String(i + 1), album_artist: 'Album Artist', album: 'Release',
      })).toString('base64');
    }
    await page.addInitScript(() => { window.showOpenFilePicker = window.showDirectoryPicker = () => {}; });
    await page.goto('./');
    await setupPickers(page, { tracks, cover: (await fixtureCover(tmp.home)).toString('base64') });
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const modal = page.getByRole('dialog');
    const rows = page.locator('#rows tr');
    await click('Выбрать коллекцию');
    await expect(page.locator('#bulk')).toBeInViewport({ ratio: 1 });
    await click('Массовая правка…');
    await expect(modal.getByRole('button', { name: 'Исполнители' })).toBeVisible();
    await expect(modal.getByRole('button', { name: 'Переименовать жанр' })).toBeVisible();
    await modal.getByRole('button', { name: 'Похожие жанры' }).click();
    await expect(modal.getByRole('button', { name: 'Анализировать' })).toBeDisabled();
    await modal.getByRole('button', { name: 'Добавить папку' }).click();
    await modal.getByRole('button', { name: 'Анализировать' }).click();
    await expect(modal.locator('.bulk-members :checked')).toHaveCount(3);
    await page.keyboard.press('Escape');
    await expect(rows).toHaveCount(5);
    await click('Забыть коллекцию');
    await click('Подготовить копии');
    await expect(page.getByRole('status')).toContainText('Подготовлено 5');
    await expect(page.locator('#mode-hint')).toContainText('Выберите коллекцию');
    await click('Массовая правка…');
    await click('Похожие жанры');
    await expect(modal.locator('.bulk-members :checked')).toHaveCount(3);
    await modal.getByRole('checkbox', { name: /alt-rock/ }).uncheck();
    await modal.getByLabel('Добавить вариант из списка').fill('Indie');
    await click('Добавить');
    await modal.getByLabel('Новое название').fill('Alt Rock');
    await click('Показать изменения');
    await expect(modal.locator('article')).toHaveCount(3);
    await expect(modal).toContainText('song3.flac');
    await expect(modal).not.toContainText('song2.flac');
    await click('Нет, вернуться');
    await expect(page.locator('#genre')).toHaveValue('Alt. Rock');
    await expect(page.locator('#counts')).toContainText('Копий 5');
    await click('Показать изменения');
    await click('Да, применить');
    await expect(page.locator('#genre')).toHaveValue('Alt Rock');
    await expect(page.locator('#counts')).toContainText('Копий 2');
    await expect(page.locator('#mode-hint')).toContainText('только готовые копии');
    await expect(rows.nth(2)).toContainText('alt-rock');
    await click('Массовая правка…');
    await click('Переименовать жанр');
    await modal.getByLabel('Исходный жанр').fill('Rock');
    await modal.getByLabel('Новое название').fill('Hard Rock');
    await click('Показать изменения');
    await expect(modal.locator('article')).toHaveCount(1);
    await expect(modal).toContainText('song4.flac');
    await click('Да, применить');
    await expect(rows.nth(4)).toContainText('Hard Rock');
    await click('Массовая правка…');
    await click('Исполнители');
    await expect(modal.locator('.bulk-members :checked')).toHaveCount(2);
    await modal.getByLabel('Новое название').fill('Sematary x Ghost Mountain');
    await click('Показать изменения');
    await expect(modal.locator('article')).toHaveCount(2);
    await click('Да, применить');
    await expect(page.locator('#artist')).toHaveValue('Sematary x Ghost Mountain');
    await expect(page.locator('#album_artist')).toHaveValue('Album Artist');
    await click('Массовая правка…');
    await modal.getByRole('checkbox', { name: /Только выделенные/ }).check();
    await click('Переименовать жанр');
    await modal.getByLabel('Исходный жанр').fill('Alt Rock');
    await modal.getByLabel('Новое название').fill('Jazz');
    await click('Показать изменения');
    await expect(modal.locator('article')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('#genre')).toHaveValue('Alt Rock');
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
        for (const [key, value] of Object.entries({ title: 'Песня', artist: 'Artist', album_artist: 'Artist', album: 'Album', track: '02/09', genre: 'Рок; Jazz' })) {
          setTag(track, key, value);
        }
        track.cover = cover;
        const tagged = await audio.prepare(track);
        const { tags, pictures } = await audio.probe(tagged, ext);
        result.push({ ext, title: tags.title, genre: tags.genre, embedded: pictures.length });
      }
      return result;
    }, { fixtures, image });
    expect(result).toHaveLength(7);
    for (const item of result) expect(item, item.ext).toMatchObject({ title: 'Песня', genre: 'Рок; Jazz', embedded: 1 });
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
