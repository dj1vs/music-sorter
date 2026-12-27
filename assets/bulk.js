import { comparable, setTag } from './core.js';

// Only use aliases for suggestions. Applying a change always uses the exact values reviewed.
const aliases = new Map([
  ['rnb', 'r&b'], ['randb', 'r&b'], ['rhythmandblues', 'r&b'], ['rhythm&blues', 'r&b'],
  ['dnb', 'drumandbass'], ['d&b', 'drumandbass'], ['drum&bass', 'drumandbass'], ['drumnbass', 'drumandbass'],
  ['edm', 'electronicdancemusic'], ['idm', 'intelligentdancemusic'], ['ost', 'originalsoundtrack'],
]);

function groupKey(field, value) {
  const lower = comparable(value);
  if (field === 'artist') {
    // Preserve credit order, punctuation inside names and solo vs. joint credits.
    return lower.replace(/\s*[,;&×]\s*|\s+(?:x|and|feat(?:uring)?\.?|ft\.?)\s+/gu, '\n');
  }
  const compact = lower.replace(/[.\s_‐‑–—-]+/gu, ' ').trim()
    .replace(/^alt(?= |$)/u, 'alternative').replace(/^prog(?= |$)/u, 'progressive').replaceAll(' ', '');
  return aliases.get(compact) ?? compact;
}

function values(track, field) {
  const raw = track.tags[field] ?? '';
  return (field === 'genre' ? raw.split(';') : [raw]).map(value => value.trim()).filter(Boolean);
}

export function tagCounts(tracks, field) {
  const counts = new Map();
  for (const track of tracks) {
    if (track.imported || track.error) continue;
    for (const value of new Set(values(track, field))) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

export function suggestedGroups(counts, field) {
  const groups = new Map();
  for (const value of counts.keys()) {
    const key = groupKey(field, value);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(value);
  }
  return [...groups.values()].filter(group => group.length > 1)
    .map(group => group.sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b, 'ru')));
}

export function previewChanges(tracks, field, selected, replacement) {
  const name = replacement.trim();
  if (!name || !selected.size) throw new Error('Выберите исходные значения и введите новое название.');
  if (field === 'genre' && name.includes(';')) throw new Error('Введите один жанр без точки с запятой.');
  const changes = [];
  for (const track of tracks) {
    if (track.imported || track.error) continue;
    const items = values(track, field);
    if (!items.some(item => selected.has(item) && item !== name)) continue;
    const result = [];
    for (const item of items) {
      const updated = selected.has(item) ? name : item;
      if (updated !== name || !result.includes(name)) result.push(updated);
    }
    const before = track.tags[field];
    const after = result.join('; ');
    if (before !== after) changes.push({ track, field, before, after });
  }
  return changes;
}

export function applyChanges(changes) {
  if (changes.some(({ track, field, before }) => track.imported || track.error || track.tags[field] !== before)) {
    throw new Error('Теги изменились. Проверьте список ещё раз.');
  }
  for (const { track, field, after } of changes) setTag(track, field, after, 'Массовая правка');
}
