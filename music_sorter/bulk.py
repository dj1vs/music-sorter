"""Review tag variants in the loaded list without opening or modifying any files."""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from dataclasses import dataclass

from .model import Track, comparable

ALIASES = {
    'rnb': 'r&b', 'randb': 'r&b', 'rhythmandblues': 'r&b', 'rhythm&blues': 'r&b',
    'dnb': 'drumandbass', 'd&b': 'drumandbass', 'drum&bass': 'drumandbass', 'drumnbass': 'drumandbass',
    'edm': 'electronicdancemusic', 'idm': 'intelligentdancemusic', 'ost': 'originalsoundtrack',
}


def group_key(field: str, value: str) -> str:
    lower = comparable(value)
    if field == 'artist':
        return re.sub(r'\s*[,;&×]\s*|\s+(?:x|and|feat(?:uring)?\.?|ft\.?)\s+', '\n', lower)
    compact = re.sub(r'[.\s_‐‑–—-]+', ' ', lower).strip()
    compact = re.sub(r'^alt(?= |$)', 'alternative', compact)
    compact = re.sub(r'^prog(?= |$)', 'progressive', compact).replace(' ', '')
    return ALIASES.get(compact, compact)


def values(track: Track, field: str) -> list[str]:
    raw = track.tags.get(field, '')
    items = raw.split(';') if field == 'genre' else [raw]
    return [item.strip() for item in items if item.strip()]


def tag_counts(tracks: list[Track], field: str) -> Counter[str]:
    counts = Counter()
    for track in tracks:
        if not track.imported and not track.error:
            counts.update(set(values(track, field)))
    return counts


def suggested_groups(counts: Counter[str], field: str) -> list[list[str]]:
    groups = defaultdict(list)
    for value in counts:
        if key := group_key(field, value):
            groups[key].append(value)
    return [sorted(group, key=lambda value: (-counts[value], comparable(value)))
            for group in groups.values() if len(group) > 1]


@dataclass(frozen=True)
class Change:
    track: Track
    field: str
    before: str
    after: str


def preview_changes(tracks: list[Track], field: str, selected: set[str], replacement: str) -> list[Change]:
    name = replacement.strip()
    if not name or not selected:
        raise ValueError('Выберите исходные значения и введите новое название.')
    if field == 'genre' and ';' in name:
        raise ValueError('Введите один жанр без точки с запятой.')
    changes = []
    for track in tracks:
        if track.imported or track.error:
            continue
        items = values(track, field)
        if not any(item in selected and item != name for item in items):
            continue
        result = []
        for item in items:
            updated = name if item in selected else item
            if updated != name or name not in result:
                result.append(updated)
        before = track.tags[field]
        after = '; '.join(result)
        if before != after:
            changes.append(Change(track, field, before, after))
    return changes


def apply_changes(changes: list[Change]) -> None:
    if any(c.track.imported or c.track.error or c.track.tags.get(c.field) != c.before for c in changes):
        raise ValueError('Теги изменились. Проверьте список ещё раз.')
    for change in changes:
        change.track.set(change.field, change.after, 'Массовая правка')
