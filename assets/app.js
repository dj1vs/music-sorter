import { AudioProcessor, coverBlob } from './audio.js';
import { applyChanges, previewChanges, suggestedGroups, tagCounts } from './bulk.js';
import { Catalog, searchTerms } from './catalog.js';
import { FIELDS, FORMATS, missing, setCover, setSingle, setTag } from './core.js';
import { createEngine } from './engine.js';
import { openLibrary } from './library.js';
import { allowReplacement, collectSources, createBatch, deleteSource, fillKnownAlbum, importTrack, linkSourceFolder,
  makePlan, readyStaged, reserveRoot, restoreStaged, sourceLabel, stage } from './storage.js';

const byId = id => document.getElementById(id);
const dialog = byId('modal');
const body = byId('modal-body');
const rowList = byId('rows');
const safe = byId('safe');
const fields = Object.keys(FIELDS);
const hasPickers = typeof window.showDirectoryPicker === 'function' && typeof window.showOpenFilePicker === 'function';
const hasReserve = typeof navigator.storage?.getDirectory === 'function';
const catalog = new Catalog();
const state = { picked: [], collection: null, tracks: [], selected: new Set(), plan: new Map(), busy: false };
const rowElements = new Map();
let processor;
let artworkUrl;
let shownArt;
let pageTrack;
let library;
let sourceId;
let pendingCollection;

const status = message => { byId('status').textContent = message; };
const text = (tag, value, className = '') => {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
};
const enable = (id, value) => { byId(id).disabled = !value; };
const selection = () => [...state.selected];
const selectedOne = () => state.selected.size === 1 ? selection()[0] : null;
const outputName = path => path?.join(' / ') ?? '';
const wholePath = path => `${state.collection?.name ?? ''} / ${outputName(path)}`;

function showDialog(title, ...nodes) {
  if (dialog.open) dialog.close();
  byId('modal-title').textContent = title;
  body.replaceChildren(...nodes);
  dialog.showModal();
}

function action(label, command, style = '') {
  const button = text('button', label, style);
  button.type = 'button';
  button.addEventListener('click', command);
  return button;
}

function actions(...buttons) {
  const row = text('div', '', 'dialog-actions');
  row.append(...buttons);
  return row;
}

function confirmAction(title, message, label, command, style = 'primary') {
  showDialog(title, text('p', message), actions(action(label, () => {
    dialog.close();
    command();
  }, style), action('Отмена', () => dialog.close(), 'quiet')));
}

function details(title, messages) {
  const list = document.createElement('ul');
  for (const message of messages) list.append(text('li', message));
  showDialog(title, list);
}

function currentRows() {
  return [...state.plan.entries()].filter(([, entry]) => !entry.issue && entry.path);
}

function importHint(ready, eligible) {
  if (!hasReserve) return 'Хранилище браузера недоступно. После подтверждения треки запишутся сразу в коллекцию.';
  if (!safe.checked) return 'После подтверждения треки с новыми тегами запишутся в коллекцию без сохранения копий в браузере. Исходные файлы не изменятся.';
  if (ready && ready < eligible) return 'В коллекцию попадут только готовые копии. Чтобы включить остальные треки, нажмите «Подготовить копии» ещё раз.';
  if (ready && !state.collection) return 'Копии сохранены в браузере. Выберите коллекцию, чтобы импортировать их сейчас или позже.';
  if (ready) return 'Копии с новыми тегами сохранены в браузере. Нажмите «Импортировать» и подтвердите запись в коллекцию сейчас или позже.';
  return 'После анализа нажмите «Подготовить копии». Треки с новыми тегами сохранятся в браузере. Импорт можно подтвердить позже.';
}

function updateControls() {
  const idle = !state.busy;
  const chosen = selection();
  const track = selectedOne();
  const entry = state.plan.get(track);
  const eligible = currentRows();
  const ready = eligible.filter(([item, row]) => readyStaged(item, row));
  const hint = byId('mode-hint');
  const message = importHint(ready.length, eligible.length);
  if (hint.textContent !== message) hint.textContent = message;
  const editable = idle && chosen.length > 0 && chosen.every(item => !item.error && !item.imported);
  const conflict = entry?.duplicates.length || entry?.existing?.handle;
  enable('add-files', idle && hasPickers);
  enable('add-folder', idle && hasPickers);
  enable('choose-collection', idle && hasPickers);
  enable('another-collection', idle && hasPickers);
  enable('forget-collection', idle);
  byId('another-collection').hidden = !pendingCollection;
  byId('forget-collection').hidden = !state.collection && !pendingCollection;
  enable('show-sources', idle && state.picked.length > 0);
  enable('scan', idle && !pendingCollection && state.picked.length > 0);
  enable('bulk', idle && (!state.tracks.length || state.tracks.some(item => !item.error && !item.imported)));
  enable('structure', idle && state.tracks.length > 0);
  enable('exclude', idle && chosen.length > 0);
  enable('select-all', idle && state.tracks.length > 0);
  enable('reserve', idle && hasReserve);
  byId('catalog').classList.toggle('has-tracks', state.tracks.length > 0);
  byId('choose-collection').classList.toggle('primary', !state.collection);
  byId('scan').hidden = !state.picked.length;
  byId('scan').classList.toggle('primary', Boolean(state.collection && !state.tracks.length));
  byId('stage').hidden = !safe.checked || !state.tracks.length;
  enable('safe', idle && hasReserve);
  enable('direct', idle);
  enable('stage', idle && hasReserve && safe.checked && eligible.length > ready.length);
  byId('stage').classList.toggle('primary', Boolean(state.collection && !ready.length && eligible.length));
  enable('import', idle && state.collection && (safe.checked ? ready.length : eligible.length));
  enable('editor-fields', editable);
  enable('single', editable && track);
  enable('lookup', editable && track);
  enable('album', editable && !chosen.every(item => item.single));
  enable('track', editable && !chosen.every(item => item.single));
  byId('link-folder').hidden = !(track && !track.source.parent && !track.source.reserve);
  byId('download').hidden = !track?.staged;
  byId('conflict').hidden = !conflict;
  enable('conflict', idle && conflict);
  byId('conflict').textContent = entry?.duplicates.length ? 'Удалить дубликат…' : 'Действия с файлом в коллекции…';
  byId('select-all').checked = chosen.length > 0 && chosen.length === state.tracks.length;
  byId('select-all').indeterminate = chosen.length > 0 && chosen.length < state.tracks.length;
  byId('counts').textContent = state.tracks.length ? `Треков ${state.tracks.length} · Готово ${eligible.length} · Копий ${ready.length} · Импортировано ${state.tracks.filter(item => item.imported).length}` : '';
}

function renderEditor() {
  const track = selectedOne();
  const chosen = selection();
  const entry = state.plan.get(track);
  const label = track ? track.source.name : chosen.length > 1 ? `Выбрано ${chosen.length}` : '';
  const title = byId('edit-source');
  title.textContent = label;
  title.title = track ? sourceLabel(track.source) : label;
  byId('single').checked = Boolean(track?.single);
  for (const key of fields) {
    byId(key).value = track?.tags[key] ?? '';
    byId(`origin-${key}`).textContent = track?.origins[key] ?? '';
  }
  if (shownArt !== track?.cover) {
    if (artworkUrl) URL.revokeObjectURL(artworkUrl);
    shownArt = track?.cover;
    artworkUrl = shownArt ? URL.createObjectURL(shownArt.blob) : null;
    const image = byId('cover-image');
    if (artworkUrl) image.src = artworkUrl;
    else image.removeAttribute('src');
    image.hidden = !artworkUrl;
    byId('cover-empty').hidden = Boolean(artworkUrl);
  }
  byId('cover-origin').textContent = track?.cover?.label || (track ? 'Обложка не найдена' : 'Обложка');
  byId('path').textContent = outputName(entry?.path);
  byId('edit-note').textContent = track ? [track.error || entry?.issue, track.note].filter(Boolean).join(' · ')
    : chosen.length ? 'Заполните только те поля, которые хотите изменить у всех выбранных треков.' : '';
  byId('selected-count').textContent = chosen.length ? `Выбрано ${chosen.length}` : '';
  for (const [item, nodes] of rowElements) {
    nodes.row.classList.toggle('active', state.selected.has(item));
    nodes.check.checked = state.selected.has(item);
  }
  updateControls();
}

function rowState(track, entry) {
  if (track.imported) return ['Импортирован', 'done'];
  if (entry.issue) return [entry.issue, 'alert'];
  const prepared = safe.checked && readyStaged(track, entry);
  if (entry.overwrite) return [prepared ? 'Копия готова · перезапись' : 'Перезапись разрешена', 'done'];
  if (prepared) return ['Копия подготовлена', 'done'];
  return [safe.checked ? 'К подготовке' : 'Готов к импорту', 'done'];
}

function renderRows() {
  const fragment = document.createDocumentFragment();
  rowElements.clear();
  for (const track of state.tracks) {
    const entry = state.plan.get(track);
    const row = document.createElement('tr');
    row.tabIndex = 0;
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label', `Выбрать ${track.source.name}`);
    const selectCell = document.createElement('td');
    selectCell.append(check);
    const title = document.createElement('td');
    title.title = sourceLabel(track.source);
    title.append(text('span', track.tags.title || track.source.name, 'track-title'));
    if (track.tags.title && track.tags.title !== track.source.name) title.append(text('span', track.source.name, 'track-source'));
    const [label, tone] = rowState(track, entry);
    const stateCell = text('td', label, `row-state ${tone}`);
    row.append(selectCell, title, text('td', track.tags.artist || '—'), text('td', track.tags.album || '—'),
      text('td', track.tags.genre || '—'), text('td', track.tags.track || '—'), stateCell);
    const setSelection = (additive, checked = true) => {
      if (state.busy) return;
      if (!additive) state.selected.clear();
      if (checked) state.selected.add(track);
      else state.selected.delete(track);
      renderEditor();
    };
    check.addEventListener('change', () => setSelection(true, check.checked));
    row.addEventListener('click', event => { if (event.target !== check) setSelection(event.ctrlKey || event.metaKey); });
    row.addEventListener('keydown', event => { if (event.key === 'Enter' && event.target === row) setSelection(false); });
    stateCell.addEventListener('dblclick', () => { if (!state.busy) openConflict(track); });
    rowElements.set(track, { row, check, stateCell });
    fragment.append(row);
  }
  rowList.replaceChildren(fragment);
  renderEditor();
}

async function replan() {
  state.plan = await makePlan(state.tracks, state.collection);
  renderRows();
}

async function run(work) {
  if (state.busy) return;
  state.busy = true;
  updateControls();
  try { await work(); }
  catch (error) {
    if (error.name !== 'AbortError') {
      status(error.message || String(error));
    }
  } finally {
    state.busy = false;
    updateControls();
  }
}

async function audio() {
  if (!processor) {
    status('Загрузка аудиодвижка…');
    try { processor = new AudioProcessor(await createEngine()); }
    catch (error) { throw new Error(`Не удалось загрузить FFmpeg. Проверьте сборку и перезагрузите страницу. ${error.message}`); }
  }
  return processor;
}

function applyFields() {
  const picked = selection();
  for (const track of picked) {
    if (track.error || track.imported) continue;
    for (const key of fields) {
      const value = byId(key).value.trim();
      if (picked.length === 1 || value) setTag(track, key, value);
    }
  }
}

function startBulk(form) {
  form.querySelector('.bulk-scope').remove();
  form.querySelector('fieldset').remove();
  const hints = {
    genre: 'Найдите разные написания одного жанра и выберите общее название.',
    rename: 'Замените точное название жанра во всех подходящих треках.',
    artist: 'Сравните похожие имена исполнителей и объедините выбранные варианты.',
  };
  let mode;
  const modes = form.querySelectorAll('[data-mode]');
  for (const button of modes) button.onclick = () => {
    mode = button.dataset.mode;
    for (const item of modes) item.setAttribute('aria-pressed', String(item === button));
    form.querySelector('.bulk-hint').textContent = hints[mode];
  };
  form.querySelector('.bulk-hint').textContent = 'Выберите вид правки. Перед применением вы увидите список изменений.';
  const sources = text('p', '');
  const analyze = action('Анализировать', () => {
    dialog.close();
    run(async () => {
      await scanHandles(state.picked);
      if (!dialog.open && state.tracks.some(track => !track.error)) openBulk(mode);
    });
  }, 'primary');
  const refresh = () => {
    sources.textContent = state.picked.length
      ? 'Источники · ' + byId('show-sources').textContent
      : 'Добавьте папку или файлы для правки. Папка коллекции служит для импорта.';
    if (pendingCollection) sources.textContent = 'Чтобы исключить коллекцию из анализа, подтвердите доступ к ней.';
    analyze.disabled = !state.picked.length || Boolean(pendingCollection);
  };
  const pick = picker => () => run(async () => {
    await picker();
    refresh();
  });
  if (hasPickers) {
    const controls = actions(action('Добавить папку', pick(pickFolder)), action('Добавить файлы', pick(pickFiles)), analyze);
    if (pendingCollection) {
      const reconnect = action(`Подключить «${pendingCollection.name}»`, () => run(async () => {
        await reconnectCollection();
        reconnect.hidden = !pendingCollection;
        refresh();
        if (pendingCollection) sources.textContent = byId('status').textContent;
      }));
      controls.prepend(reconnect);
    }
    refresh();
    form.append(sources, controls);
  } else form.append(text('p', byId('unsupported').textContent));
  showDialog('Массовая правка', form);
}

function openBulk(initialMode) {
  const form = byId('bulk-template').content.firstElementChild.cloneNode(true);
  if (!state.tracks.length) return startBulk(form);
  const current = selectedOne();
  if (fields.some(key => byId(key).value !== (current?.tags[key] ?? ''))) {
    showDialog('Редактор тегов', text('p', 'Сначала нажмите «Применить» в редакторе, чтобы учесть введённые правки.'));
    return;
  }
  const { onlySelected, original, group, extra, replacement } = form.elements;
  const members = form.querySelector('.bulk-members');
  const hint = form.querySelector('.bulk-hint');
  const error = form.querySelector('.bulk-error');
  const buttons = form.querySelectorAll('[data-mode]');
  const selected = selection();
  onlySelected.disabled = !selected.length;
  form.querySelector('.bulk-scope span').textContent = `(${selected.length} из ${state.tracks.length})`;
  let mode, field, tracks, counts, groups;

  function addMember(value) {
    const option = text('label', '');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.value = value;
    check.checked = true;
    option.append(check, document.createTextNode(value), text('span', counts.get(value), 'muted'));
    members.append(option);
  }

  function selectGroup() {
    error.textContent = '';
    members.replaceChildren();
    const variants = groups[group.selectedIndex] ?? [];
    variants.forEach(addMember);
    replacement.value = variants[0] ?? '';
    extra.value = '';
  }

  function setup(next) {
    mode = next;
    field = mode === 'artist' ? 'artist' : 'genre';
    const exact = mode === 'rename';
    tracks = onlySelected.checked ? selected : state.tracks;
    counts = tagCounts(tracks, field);
    for (const button of buttons) button.setAttribute('aria-pressed', String(mode === button.dataset.mode));
    form.querySelector('fieldset').hidden = !counts.size;
    hint.textContent = !counts.size ? 'В этом списке нет доступных для правки значений.'
      : exact ? 'Укажите точное написание с учётом регистра. Другие жанры в том же теге сохранятся.'
      : mode === 'artist' ? 'Проверьте варианты Artist. Исполнитель альбома и папки останутся прежними.'
      : 'Проверьте варианты жанра. Снимите отметки с лишних или добавьте другие из списка.';
    form.querySelector('.bulk-old').hidden = !exact;
    original.required = exact;
    original.value = '';
    form.querySelector('.bulk-group').hidden = exact;
    const options = document.createDocumentFragment();
    for (const value of [...counts.keys()].sort((a, b) => a.localeCompare(b, 'ru'))) options.append(new Option(value, value));
    form.querySelector('datalist').replaceChildren(options);
    groups = exact ? [] : suggestedGroups(counts, field);
    group.replaceChildren();
    for (const [index, variants] of groups.entries()) {
      group.add(new Option(`${index + 1} / ${groups.length} · ${variants.join('  /  ')}`));
    }
    if (!groups.length) group.add(new Option('Групп не найдено. Выберите варианты вручную.'));
    group.disabled = !groups.length;
    selectGroup();
  }

  for (const button of buttons) button.onclick = () => setup(button.dataset.mode);
  onlySelected.onchange = () => { if (mode) setup(mode); };
  group.onchange = selectGroup;
  function addExtra() {
    const value = extra.value.trim();
    if (!counts.has(value)) {
      error.textContent = 'Выберите значение из текущего списка.';
      return;
    }
    const existing = [...members.querySelectorAll('input')].find(input => input.value === value);
    if (existing) existing.checked = true;
    else addMember(value);
    members.scrollTop = members.scrollHeight;
    extra.value = error.textContent = '';
  }
  form.querySelector('.bulk-add button').onclick = addExtra;
  extra.onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      addExtra();
    }
  };
  form.querySelector('.bulk-cancel').onclick = () => dialog.close();
  const edit = () => showDialog('Массовая правка', form);
  form.onsubmit = event => {
    event.preventDefault();
    const values = mode === 'rename' ? [original.value.trim()] : [...members.querySelectorAll(':checked')].map(input => input.value);
    try {
      const changes = previewChanges(tracks, field, new Set(values), replacement.value);
      if (!changes.length) {
        error.textContent = 'Нет треков для изменения. Проверьте написание и новое название.';
        return;
      }
      const list = text('div', '', 'bulk-preview');
      list.tabIndex = 0;
      for (const { track, before, after } of changes) {
        const row = text('article', '');
        row.append(text('p', [track.tags.artist, track.tags.title].filter(Boolean).join(' — ')),
          text('p', sourceLabel(track.source), 'muted'), text('strong', `${before} → ${after}`));
        list.append(row);
      }
      const confirm = action('Да, применить', () => {
        dialog.close();
        run(async () => {
          applyChanges(changes);
          await replan();
          status(`Обновлено треков · ${changes.length}. Для записи изменений импортируйте копии.`);
        });
      }, 'primary');
      showDialog('Подтвердить изменения?', text('p', `${FIELDS[field]} · Треков для изменения — ${changes.length}`), list,
        text('p', 'Изменятся только теги в списке. Подготовленные копии этих треков нужно будет создать заново.', 'muted'),
        actions(action('Нет, вернуться', edit), confirm));
    } catch (problem) { error.textContent = problem.message; }
  };
  if (initialMode) setup(initialMode);
  edit();
}

function storageWarning(message) {
  byId('storage-warning').textContent = message;
  byId('storage-warning').hidden = false;
}

async function restoreFolders() {
  try {
    library = await openLibrary();
    const [collection, sources] = await Promise.all([library.get('collection'), library.get('sources')]);
    if (sources?.folders.length) {
      state.picked = sources.folders;
      sourceId = sources.id;
      updatePicked();
      status('Папки восстановлены. Нажмите «Анализировать», чтобы прочитать источники.');
    }
    if (!collection) return;
    const permission = await collection.queryPermission({ mode: 'readwrite' }).catch(() => 'denied');
    if (permission === 'granted') await setCollection(collection);
    else {
      pendingCollection = collection;
      byId('collection-label').textContent = `Подключить «${collection.name}»`;
      status('Подтвердите доступ к коллекции или выберите другую папку.');
    }
  } catch {
    storageWarning('Хранилище браузера недоступно. Выбор папок действует только в этой вкладке.');
  }
}

async function rememberSources() {
  sourceId = null;
  if (!library) return;
  const folders = state.picked.filter(handle => handle.kind === 'directory');
  try {
    const id = await library.saveSources(folders);
    if (folders.length) sourceId = id;
  } catch { storageWarning('Не удалось сохранить список папок в браузере.'); }
}

function updatePicked() {
  const folders = state.picked.filter(handle => handle.kind === 'directory').length;
  const files = state.picked.length - folders;
  byId('show-sources').hidden = !state.picked.length;
  byId('show-sources').textContent = `Папок ${folders} · Файлов ${files}`;
}

async function addSources(handles) {
  let addedFolder = false;
  for (const selected of handles) {
    let duplicate = false;
    for (const handle of state.picked) {
      if (handle.name === selected.name && await handle.isSameEntry(selected)) { duplicate = true; break; }
    }
    if (!duplicate) {
      state.picked.push(selected);
      if (selected.kind === 'directory') addedFolder = true;
    }
  }
  updatePicked();
  if (addedFolder) await rememberSources();
  status('Нажмите «Анализировать», чтобы прочитать источники.');
}

function showSources() {
  const form = document.createElement('div');
  const items = state.picked.map(handle => {
    const option = text('label', '', 'option');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    option.append(checkbox, document.createTextNode(`${handle.kind === 'directory' ? 'Папка' : 'Файл'} · ${handle.name}`));
    form.append(option);
    return { handle, checkbox };
  });
  const controls = actions(action('Убрать выбранные', () => {
    dialog.close();
    run(async () => {
      const removed = items.filter(item => item.checkbox.checked).map(item => item.handle);
      state.picked = state.picked.filter(handle => !removed.includes(handle));
      updatePicked();
      if (removed.some(handle => handle.kind === 'directory')) await rememberSources();
      const remaining = [];
      for (const track of state.tracks) {
        let exclude = false;
        for (const handle of removed) {
          exclude ||= handle.kind === 'directory' ? await handle.resolve(track.source.handle) !== null : await handle.isSameEntry(track.source.handle);
        }
        if (!exclude) remaining.push(track);
        else state.selected.delete(track);
      }
      state.tracks = remaining;
      await replan();
      status(state.picked.length ? 'Список источников обновлён.' : 'Добавьте папку или файлы с музыкой.');
    });
  }));
  if (sourceId) controls.append(action('Очистить индекс тегов', () => {
    dialog.close();
    run(async () => {
      await library.saveIndex(sourceId, new Uint8Array());
      status('Индекс очищен. При следующем анализе теги будут прочитаны из файлов.');
    });
  }, 'quiet'));
  showDialog('Источники', form, controls);
}

async function scanHandles(handles, reserve = false) {
  if (!reserve) {
    for (const handle of handles) {
      if (handle.kind !== 'directory') continue;
      const access = await handle.requestPermission({ mode: 'read' }).catch(() => 'denied');
      if (access !== 'granted') {
        status(`Нет доступа к папке «${handle.name}». Повторите анализ или уберите папку из списка источников.`);
        return;
      }
    }
  }
  const { found, warnings } = await collectSources(handles, state.collection, reserve);
  let index;
  if (!reserve && sourceId) {
    try { index = await library.loadIndex(sourceId); }
    catch { storageWarning('Не удалось прочитать индекс. Теги будут прочитаны из файлов.'); }
  }
  const tracks = [];
  if (found.length) {
    const engine = await audio();
    for (const [position, source] of found.entries()) {
      status(`Анализ ${position + 1} из ${found.length} · ${source.name}`);
      const track = await engine.inspect(source, index);
      if (reserve) restoreStaged(track);
      else if (!track.error) {
        await fillKnownAlbum(track, state.collection);
        await catalog.enrichIdentified(track);
      }
      tracks.push(track);
    }
  }
  if (index?.changed && !warnings.length) {
    try { await library.saveIndex(sourceId, index.encode()); }
    catch { storageWarning('Не удалось сохранить индекс тегов в браузере.'); }
  }
  state.tracks = tracks;
  state.selected = new Set(tracks.length ? [tracks[0]] : []);
  await replan();
  status(tracks.length ? `${reserve ? 'Партия открыта' : 'Анализ завершён'} · треков ${tracks.length}.` : 'Поддерживаемые аудиофайлы не найдены.');
  if (index?.hits) byId('status').append(` Из индекса · ${index.hits}.`);
  if (warnings.length) details('Пропущенные источники', warnings);
}

async function chooseCollection() {
  const collection = await window.showDirectoryPicker({ id: 'music-sorter-collection', mode: 'readwrite' });
  if (state.collection && await state.collection.isSameEntry(collection)) return;
  try { await library?.saveCollection(collection); }
  catch { storageWarning('Не удалось запомнить коллекцию в браузере.'); }
  await setCollection(collection);
}

async function reconnectCollection() {
  const permission = await pendingCollection.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
  if (permission === 'granted') await setCollection(pendingCollection);
  else status('Нет доступа к коллекции. Повторите подключение или выберите папку заново.');
}

async function forgetCollection() {
  try { await library?.saveCollection(null); }
  catch { storageWarning('Не удалось удалить сохранённую коллекцию из настроек браузера.'); }
  pendingCollection = null;
  state.collection = null;
  byId('collection-label').textContent = 'Выбрать коллекцию';
  byId('choose-collection').removeAttribute('title');
  for (const track of state.tracks) track.replacement = null;
  await replan();
  status('Коллекция отключена. Файлы остались на диске.');
}

async function setCollection(collection) {
  pendingCollection = null;
  applyFields();
  state.collection = collection;
  byId('collection-label').textContent = `Коллекция · ${collection.name}`;
  byId('choose-collection').title = `Сменить коллекцию «${collection.name}»`;
  const kept = [];
  for (const track of state.tracks) {
    if (track.source.reserve || await collection.resolve(track.source.handle) === null) {
      track.imported = null;
      track.replacement = null;
      await fillKnownAlbum(track, collection);
      kept.push(track);
    } else state.selected.delete(track);
  }
  state.tracks = kept;
  await replan();
  status(state.tracks.length ? `Выбрана коллекция «${collection.name}».`
    : state.picked.length ? 'Нажмите «Анализировать», чтобы прочитать теги.' : 'Добавьте папку или файлы с музыкой.');
}

function removeFromList(tracks, keep = null) {
  state.tracks = state.tracks.filter(track => !tracks.includes(track));
  state.selected = new Set(keep && state.tracks.includes(keep) ? [keep] : []);
  return replan();
}

function requestDelete(track, keep = null) {
  confirmAction('Удаление исходного файла', `Удалить этот файл с диска?\n${sourceLabel(track.source)}`, 'Удалить файл', () => {
    run(async () => {
      const permission = await track.source.parent.requestPermission({ mode: 'readwrite' });
      if (permission !== 'granted') throw new Error('Браузер не предоставил доступ на запись к исходной папке.');
      const picked = [];
      for (const handle of state.picked) {
        if (handle.kind !== 'file' || !await handle.isSameEntry(track.source.handle)) picked.push(handle);
      }
      await deleteSource(track, state.collection);
      state.picked = picked;
      updatePicked();
      await removeFromList([track], keep);
      status(`Исходный файл удалён · ${track.source.name}`);
    });
  }, 'warning');
}

function openConflict(track) {
  const entry = state.plan.get(track);
  if (!entry || !entry.path) return;
  if (entry.duplicates.length) {
    const list = document.createElement('div');
    const candidates = entry.duplicates.map((item, index) => {
      const label = text('label', '', 'option');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'duplicate';
      radio.value = String(index);
      radio.checked = item === track;
      label.append(radio, document.createTextNode(sourceLabel(item.source)));
      list.append(label);
      return { item, radio };
    });
    const chosen = () => candidates.find(candidate => candidate.radio.checked)?.item;
    const keep = () => entry.duplicates.find(item => item !== chosen());
    const remove = action('Убрать дубликат из списка', () => {
      dialog.close();
      run(async () => { await removeFromList([chosen()], keep()); status('Дубликат убран из списка.'); });
    }, 'primary');
    const erase = action('Удалить исходный файл…', () => requestDelete(chosen(), keep()), 'warning');
    const permit = () => { erase.disabled = !chosen()?.source.parent || chosen().source.reserve; };
    list.addEventListener('change', permit);
    permit();
    showDialog('Совпадающие пути импорта', text('p', outputName(entry.path)),
      text('p', 'Выберите исходник, который хотите исключить. Для импорта обоих треков задайте им разные пути.'), list, actions(remove, erase));
  } else if (entry.existing?.handle) {
    const remove = action('Убрать из списка', () => {
      dialog.close();
      run(async () => { await removeFromList([track]); status('Трек убран из списка.'); });
    });
    const erase = action('Удалить исходный файл…', () => requestDelete(track), 'warning');
    erase.disabled = !track.source.parent || track.source.reserve;
    const approve = action(entry.overwrite ? 'Отменить перезапись' : 'Перезаписать при импорте…', () => {
      const update = () => run(async () => {
        allowReplacement(track, entry.overwrite ? null : entry);
        await replan();
        status(state.plan.get(track).overwrite ? 'Перезапись разрешена для выбранного файла.' : 'Проверьте статус файла перед импортом.');
      });
      if (entry.overwrite) { dialog.close(); update(); }
      else confirmAction('Разрешить перезапись', `При импорте будет заменён файл\n${wholePath(entry.path)}`, 'Разрешить перезапись', update);
    });
    const hint = !track.source.parent && !track.source.reserve ? '\nДля удаления с диска подключите исходную папку в редакторе.' : '';
    showDialog('Файл уже есть в коллекции', text('p', `Исходник · ${sourceLabel(track.source)}\nВ коллекции · ${wholePath(entry.path)}${hint}`),
      actions(remove, erase, approve));
  }
}

function folderTree() {
  const tree = new Map();
  const unresolved = [];
  for (const [track, entry] of state.plan) {
    if (!entry.path) { unresolved.push(`${track.source.name} · ${entry.issue}`); continue; }
    const [artist, album, file] = entry.path;
    if (!tree.has(artist)) tree.set(artist, new Map());
    const albums = tree.get(artist);
    if (!albums.has(album)) albums.set(album, []);
    albums.get(album).push(`${file} · ${rowState(track, entry)[0]}`);
  }
  const section = (name, children) => {
    const branch = document.createElement('details');
    branch.open = true;
    branch.append(text('summary', name), ...children);
    return branch;
  };
  const items = names => {
    const list = document.createElement('ul');
    for (const name of names) list.append(text('li', name));
    return list;
  };
  const nodes = [...tree].map(([artist, albums]) => section(artist, [...albums].map(([album, files]) => section(album, [items(files)]))));
  if (unresolved.length) nodes.push(section('Треки без готового пути', [items(unresolved)]));
  showDialog('Структура папок', ...nodes);
}

async function chooseCover() {
  const tracks = selection();
  if (!tracks.length) return;
  const source = tracks[0].source;
  const start = source.reserve ? {} : { startIn: source.parent || source.handle };
  const [handle] = await window.showOpenFilePicker({ ...start, id: 'music-sorter-cover', types: [
    { description: 'Обложка JPEG или PNG', accept: { 'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'] } },
  ] });
  applyFields();
  const cover = await coverBlob(await handle.getFile(), handle.name);
  for (const track of tracks) setCover(track, cover);
  await replan();
  status('Обложка добавлена.');
}

async function attachFolder() {
  const track = selectedOne();
  if (!track) return;
  const folder = await window.showDirectoryPicker({ startIn: track.source.handle, mode: 'read' });
  await linkSourceFolder(track.source, folder);
  applyFields();
  const local = await (await audio()).inspect(track.source);
  if (local.error) throw new Error(local.error);
  if (local.stamp !== track.stamp) throw new Error('Исходник изменился. Повторите анализ перед импортом.');
  for (const [key, value] of Object.entries(local.tags)) if (!track.tags[key]) setTag(track, key, value, local.origins[key]);
  if (local.single && !track.single) setSingle(track, true, local.singleOrigin);
  if (local.cover && (!track.cover || (track.cover.embedded && !local.cover.embedded))) setCover(track, local.cover);
  await replan();
  status('Папка трека подключена.');
}

function showCandidates(track, candidates) {
  const list = document.createElement('div');
  for (const candidate of candidates) {
    const { tags } = candidate;
    const item = text('article', '', 'candidate');
    item.append(text('strong', `${tags.title || 'Без названия'} · ${tags.artist || 'Исполнитель неизвестен'}`),
      text('p', [tags.album, tags.album_artist, tags.track && `трек ${tags.track}`, candidate.edition, candidate.provider].filter(Boolean).join(' · ')));
    const apply = action('Применить к треку', () => {
      dialog.close();
      run(async () => {
        const notice = await catalog.apply(track, candidate);
        track.note = notice;
        await replan();
        status(missing(track).length ? `Осталось заполнить ${missing(track).join(', ')}.` : 'Данные релиза заполнены.');
      });
    }, 'primary');
    const buttons = actions(apply);
    if (candidate.url) {
      const link = text('a', `Открыть в ${candidate.provider}`);
      link.href = candidate.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      buttons.append(link);
    }
    item.append(buttons);
    list.append(item);
  }
  showDialog('Результаты поиска', text('p', `Выбранный трек · ${track.tags.title || track.source.name}`), list);
}

function showLookup(track, note = '') {
  const terms = searchTerms(track);
  const url = document.createElement('input');
  url.type = 'url';
  url.placeholder = 'https://genius.com/…';
  url.setAttribute('aria-label', 'Ссылка на песню в Genius');
  const open = action('Загрузить по ссылке', () => {
    dialog.close();
    run(async () => {
      status('Загрузка страницы Genius…');
      try { showCandidates(track, await catalog.fromLink(url.value)); }
      catch (error) { showLookup(track, `${error.message} Если сайт ограничивает запросы, откройте ссылку и загрузите сохранённую HTML-страницу.`); }
    });
  });
  const query = action('MusicBrainz и Genius', () => {
    dialog.close();
    run(async () => {
      const { results, errors } = await catalog.search(track, status);
      if (results.length) showCandidates(track, results);
      else showLookup(track, errors.length ? `${errors.join(' · ')}. Можно загрузить сохранённую страницу Genius.` : 'Точных совпадений не найдено.');
      status(results.length ? `Найдено вариантов · ${results.length}.` : 'Поиск завершён.');
    });
  }, 'primary');
  query.disabled = !terms && !track.releaseId;
  const saved = action('Загрузить HTML Genius…', () => {
    pageTrack = track;
    byId('genius-page-file').click();
  });
  const buttons = actions(query, open, saved);
  if (terms) {
    const search = text('a', 'Поиск в браузере');
    search.href = `https://www.google.com/search?${new URLSearchParams({ q: `${terms} site:genius.com` })}`;
    search.target = '_blank';
    search.rel = 'noopener noreferrer';
    buttons.append(search);
  }
  const nodes = [text('p', terms || track.source.name)];
  if (note) nodes.push(text('p', note, 'muted'));
  showDialog('Поиск релиза', ...nodes, url, buttons);
}

async function copyTracks(preparing, entries, useSafe) {
  const engine = preparing || !useSafe ? await audio() : null;
  const batch = preparing ? await createBatch(await reserveRoot()) : null;
  const errors = [];
  let count = 0;
  for (const [track, entry] of entries) {
    status(`${preparing ? 'Подготовка' : 'Импорт'} ${count + errors.length + 1} из ${entries.length} · ${track.source.name}`);
    try {
      if (preparing) await stage(track, entry, batch, engine);
      else await importTrack(track, entry, state.collection, engine, useSafe);
      count += 1;
    } catch (error) { errors.push(`${track.source.name} · ${error.message}`); }
  }
  await replan();
  if (preparing && count) byId('reserve').hidden = false;
  status(`${preparing ? 'Подготовлено' : 'Импортировано'} ${count} · Ошибок ${errors.length}`);
  if (errors.length) details('Файлы с ошибками', errors);
}

async function showReserve() {
  const root = await reserveRoot();
  const batches = [];
  for await (const handle of root.values()) if (handle.kind === 'directory') batches.push(handle);
  batches.sort((a, b) => b.name.localeCompare(a.name));
  const nodes = batches.length ? batches.map(batch => actions(text('span', batch.name), action('Загрузить', () => {
    dialog.close();
    safe.checked = true;
    run(() => scanHandles([batch], true));
  }))) : [text('p', 'Сохранённых копий пока нет.')];
  showDialog('Сохранённые копии', ...nodes);
}

async function offerSavedCopies() {
  try {
    const root = await reserveRoot(false);
    for await (const handle of root.values()) {
      if (handle.kind === 'directory') {
        byId('reserve').hidden = false;
        break;
      }
    }
  } catch (error) {
    if (error.name !== 'NotFoundError') console.warn('Не удалось проверить сохранённые копии', error);
  }
}

if (hasReserve) offerSavedCopies();
byId('unsupported').hidden = hasPickers;
if (!hasReserve) byId('direct').checked = true;
async function pickFiles() {
  const picked = await window.showOpenFilePicker({ multiple: true, id: 'music-sorter-files', types: [
    { description: 'Аудиофайлы', accept: { 'audio/*': FORMATS } },
  ] });
  await addSources(picked);
}

async function pickFolder() {
  const folder = await window.showDirectoryPicker({ id: 'music-sorter-source', mode: 'read' });
  await addSources([folder]);
}

byId('add-files').addEventListener('click', () => run(pickFiles));
byId('add-folder').addEventListener('click', () => run(pickFolder));
byId('choose-collection').addEventListener('click', () => run(pendingCollection ? reconnectCollection : chooseCollection));
byId('another-collection').addEventListener('click', () => run(chooseCollection));
byId('forget-collection').addEventListener('click', () => run(forgetCollection));
byId('show-sources').addEventListener('click', showSources);
byId('scan').addEventListener('click', () => run(() => scanHandles(state.picked)));
byId('bulk').addEventListener('click', () => openBulk());
document.querySelector('.import-mode').addEventListener('change', () => {
  for (const [track, { stateCell }] of rowElements) {
    stateCell.textContent = rowState(track, state.plan.get(track))[0];
  }
  updateControls();
});
byId('select-all').addEventListener('change', event => {
  state.selected = new Set(event.target.checked ? state.tracks : []);
  renderEditor();
});
byId('editor-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => { applyFields(); await replan(); status('Теги в списке обновлены.'); });
});
byId('single').addEventListener('change', event => run(async () => {
  const track = selectedOne();
  if (!track) return;
  applyFields();
  setSingle(track, event.target.checked);
  await replan();
  status(track.single ? 'Однотрековый релиз · Album совпадает с Title, номер 01.' : 'Album и Track доступны для ручной правки.');
}));
byId('cover').addEventListener('click', () => run(chooseCover));
byId('link-folder').addEventListener('click', () => run(attachFolder));
byId('download').addEventListener('click', () => run(async () => {
  const track = selectedOne();
  const file = await track.staged.handle.getFile();
  const url = URL.createObjectURL(file);
  const download = document.createElement('a');
  download.href = url;
  download.download = file.name;
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}));
byId('exclude').addEventListener('click', () => run(async () => { await removeFromList(selection()); status('Треки убраны из списка.'); }));
byId('conflict').addEventListener('click', () => openConflict(selectedOne()));
byId('structure').addEventListener('click', () => run(async () => { applyFields(); await replan(); folderTree(); }));
byId('lookup').addEventListener('click', () => run(async () => {
  const track = selectedOne();
  if (!track) return;
  applyFields();
  await replan();
  if (missing(track).length) showLookup(track);
  else status('Теги и обложка уже заполнены.');
}));
byId('genius-page-file').addEventListener('change', event => {
  const file = event.target.files[0];
  const track = pageTrack;
  event.target.value = '';
  if (!file || !track) return;
  run(async () => {
    if (file.size > 8 * 1024 * 1024) throw new Error('HTML-страница превышает 8 МБ.');
    showCandidates(track, await catalog.fromPage(await file.text()));
  });
});
byId('reserve').addEventListener('click', () => run(showReserve));
byId('stage').addEventListener('click', () => run(async () => {
  applyFields();
  await replan();
  const entries = currentRows().filter(([track, entry]) => !readyStaged(track, entry));
  if (entries.length) await copyTracks(true, entries, true);
  else status('Нет новых треков для подготовки. Проверьте статусы.');
}));
byId('import').addEventListener('click', () => run(async () => {
  applyFields();
  await replan();
  const useSafe = safe.checked;
  const entries = currentRows().filter(([track, entry]) => !useSafe || readyStaged(track, entry));
  if (!entries.length) { status('Нет готовых треков для импорта. Проверьте статусы.'); return; }
  const replaced = entries.filter(([, entry]) => entry.overwrite).length;
  const count = replaced ? `\nБудет перезаписано файлов · ${replaced}` : '';
  const method = useSafe ? 'Будут использованы копии из браузера.' : 'Треки запишутся напрямую, без сохранения копий в браузере.';
  confirmAction('Импорт в коллекцию', `Папка «${state.collection.name}»\nТреков к копированию · ${entries.length}${count}\n\n${method} Исходные файлы не изменятся.`, 'Подтвердить импорт',
    () => run(() => copyTracks(false, entries, useSafe)));
}));
if (hasPickers) run(restoreFolders);
else updateControls();
