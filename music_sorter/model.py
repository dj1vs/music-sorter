from __future__ import annotations

import os
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent.parent
STAGING = APP_DIR / 'temp_music'
FORMATS = {'.mp3', '.flac', '.m4a', '.ogg', '.oga', '.opus', '.wav'}
AUDIO_SUFFIXES = FORMATS | {'.aac', '.aif', '.aiff', '.alac', '.ape', '.m4b', '.mp4', '.wma', '.wv'}
FIELDS = dict(title='Title', artist='Artist', album_artist='Album Artist', album='Album', track='Track', genre='Жанр')
NUMBERED = re.compile(r'^([0-9]{1,4})\s*[-–—]\s*(\S.*)$')
SOUNDCLOUD_NAME = re.compile(r'(?P<label>.+)_(?P<id>[0-9]{6,12}) - (?P<uploader>\S.*)')
PROMO_SUFFIX = re.compile(r'\s*\[[^\[\]]*\b(?:exclusive|premiere|free download)\b[^\[\]]*\]\s*$', re.I)
PRODUCER_SUFFIX = re.compile(r'\s*\((?:prod(?:uced)?\.?\s+(?:by\s+)?[^()]+)\)\s*$', re.I)
HANDLE_SUFFIX = re.compile(r'\s*\([\w.@-]+(?:\s*\+\s*[\w.@-]+)+\)\s*$')
TRACK = re.compile(r'([0-9]{1,4})(?:\s*/\s*([0-9]{1,4}))?')
INVALID = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
RESERVED = re.compile(r'CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$', re.I)
FileStamp = tuple[int, int, int, int]


@dataclass(frozen=True)
class Cover:
    origin: str
    path: Path | None = None
    stream: int | None = None
    content: bytes | None = field(default=None, repr=False)


@dataclass(eq=False)
class Track:
    source: Path
    tags: dict[str, str] = field(default_factory=dict)
    provenance: dict[str, str] = field(default_factory=dict)
    cover: Cover | None = None
    release_id: str = ''
    release_track_id: str = ''
    disc: str = ''
    stamp: FileStamp | None = None
    error: str = ''
    note: str = ''
    revision: int = 0
    staged: Staged | None = None
    imported: Path | None = None
    single: bool = False
    _single_origin: str = field(default='', repr=False)
    _before_single: dict[str, tuple[str, str]] = field(default_factory=dict, repr=False)

    def set(self, name: str, value: str, origin: str) -> None:
        if self.single and name in ('album', 'track'):
            return
        value = clean_title(value) if name == 'title' else value.strip()
        self._set(name, value, origin)
        if self.single and name == 'title':
            self._set('album', value, self._single_origin)

    def _set(self, name: str, value: str, origin: str) -> None:
        if self.tags.get(name, '') != value:
            self.tags[name] = value
            self.provenance[name] = origin if value else ''
            self.revision += 1
            self.staged = None
            self.imported = None

    def set_single(self, single: bool, origin: str = 'Однотрековый релиз') -> None:
        if self.single == single:
            return
        self.single = single
        self.revision += 1
        self.staged = None
        if single:
            self._single_origin = origin
            self._before_single = {key: (self.tags.get(key, ''), self.provenance.get(key, ''))
                                   for key in ('album', 'track')}
            if self.tags.get('title'):
                self._set('album', self.tags['title'], origin)
            self._set('track', '01', origin)
        else:
            for key, (value, previous_origin) in self._before_single.items():
                self._set(key, value, previous_origin)
            self._before_single.clear()

    def set_cover(self, cover: Cover) -> None:
        self.cover = cover
        self.revision += 1
        self.staged = None
        self.imported = None

    def missing(self) -> list[str]:
        missing = [label for name, label in FIELDS.items() if name != 'genre' and not self.tags.get(name)]
        if self.tags.get('track') and not 1 <= (track_number(self.tags['track']) or 0) <= 99:
            missing.append('Track от 01 до 99 (например, 02/12)')
        if self.cover is None:
            missing.append('обложка')
        return missing


@dataclass(frozen=True)
class Staged:
    path: Path
    relative: Path
    collection: Path
    stamp: FileStamp


def track_number(value: str) -> int | None:
    match = TRACK.fullmatch(value.strip())
    if not match:
        return None
    number = int(match[1])
    if not number or (match[2] and int(match[2]) < number):
        return None
    return number


def clean_title(value: str) -> str:
    value = value.strip()
    while True:
        base, dot, suffix = value.rstrip('. ').rpartition('.')
        if not dot or '.' + suffix.casefold() not in AUDIO_SUFFIXES:
            return value
        value = base.rstrip()


def is_single_release(track_tag: str, disc_tag: str, metadata: dict[str, str]) -> bool:
    def totals(value: str, aliases: tuple[str, ...]) -> set[int]:
        known = [value.partition('/')[2], *(metadata.get(key, '') for key in aliases)]
        return {int(item) for text in known if (item := text.strip()) and re.fullmatch(r'[0-9]{1,4}', item)} - {0}

    tracks = totals(track_tag, ('tracktotal', 'totaltracks'))
    discs = totals(disc_tag, ('disctotal', 'totaldiscs'))
    disc_number = track_number(disc_tag.partition('/')[0])
    return tracks == {1} and discs <= {1} and disc_number in (None, 1)


def comparable(value: str) -> str:
    return ' '.join(unicodedata.normalize('NFC', value).casefold().split())


def artist_folder(value: str) -> str:
    return ', '.join(part.strip() for part in re.split(r'[,;\n]+', value) if part.strip()) or value


def component(value: str, length: int) -> str:
    value = unicodedata.normalize('NFC', value)
    value = INVALID.sub('_', value).strip().rstrip('. ')
    value = value.encode('utf-16-le')[:length * 2].decode('utf-16-le', errors='ignore').rstrip('. ')
    if not value:
        raise ValueError('Название папки или файла пустое после удаления недопустимых символов.')
    return f'_{value}' if RESERVED.fullmatch(value.split('.')[0]) else value


def import_path(track: Track) -> Path:
    tags = track.tags
    artist = component(artist_folder(tags['album_artist']), 110)
    album = component(tags['album'], 120)
    title = component(clean_title(tags['title']), 170)
    number = track_number(tags['track'])
    if not 1 <= (number or 0) <= 99:
        raise ValueError('Track должен быть от 01 до 99 для имени с двумя цифрами.')
    return Path(artist, f'{artist} - {album}', f'{number:02d} - {title}{track.source.suffix.lower()}')


def contained_in(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


def sources(paths: list[Path], collection: Path) -> tuple[list[Path], list[str]]:
    found = {}
    warnings = []

    def add(path: Path) -> None:
        if path.suffix.lower() not in FORMATS:
            return
        real = path.resolve()
        if not contained_in(real, collection) and not contained_in(real, STAGING.resolve()):
            found.setdefault(os.path.normcase(str(real)), real)

    for selected in paths:
        selected = selected.resolve()
        if contained_in(selected, collection) or contained_in(selected, STAGING.resolve()):
            warnings.append(f'Исключена папка назначения или её содержимое: {selected}')
            continue
        if selected.is_file():
            if selected.suffix.lower() in FORMATS:
                add(selected)
            else:
                warnings.append(f'Неподдерживаемый формат: {selected.name}')
            continue
        for folder, dirs, names in os.walk(selected, onerror=lambda error: warnings.append(str(error))):
            parent = Path(folder)
            dirs[:] = [name for name in sorted(dirs, key=str.casefold)
                       if (parent / name).resolve() == parent / name and parent / name not in (collection, STAGING.resolve())]
            for name in sorted(names, key=str.casefold):
                path = parent / name
                if path.resolve() == path:
                    add(path)
    return list(found.values()), warnings


def local_names(track: Track, collection: Path) -> None:
    source = track.source
    tags = track.tags

    def supply(key: str, value: str, origin: str) -> None:
        if not tags.get(key) and value.strip():
            track.set(key, value, origin)

    if exported := SOUNDCLOUD_NAME.fullmatch(source.stem):
        parts = re.split(r'\s+[-–—]\s+', exported['label'], maxsplit=1)
        if len(parts) == 2 and all(part.strip() for part in parts):
            artist, label = parts
            title, promo = PROMO_SUFFIX.subn('', label)
            title = PRODUCER_SUFFIX.sub('', title)
            if promo:
                title = HANDLE_SUFFIX.sub('', title)
            supply('artist', artist, 'Имя файла SoundCloud')
            supply('title', title or label, 'Имя файла SoundCloud')
        if comparable(source.parent.name) == comparable(f'{exported["uploader"]} - Tracks'):
            return
    elif match := NUMBERED.fullmatch(source.stem):
        supply('track', match[1], 'Имя файла')
        supply('title', match[2], 'Имя файла')
    else:
        artist, separator, title = source.stem.partition(' - ')
        if separator and artist.strip() and title.strip():
            known_artist = tags.get('artist') or tags.get('album_artist') or source.parent.parent.name
            if comparable(artist) == comparable(known_artist):
                supply('title', title, 'Имя файла')
            if tags.get('title') and comparable(clean_title(title)) == comparable(tags['title']):
                supply('artist', artist, 'Имя файла')
    # A release folder can identify the credit only when its pattern is
    # explicit or corroborated by the artist folder, tags or collection.
    folder = source.parent.name
    artist_parent = source.parent.parent.name
    tagged_artist = tags.get('album_artist') or tags.get('artist', '')
    tagged_album = tags.get('album', '')
    if ' - ' in folder:
        credit, album = folder.split(' - ', 1)
        if not tagged_album or comparable(album) == comparable(tagged_album):
            if comparable(credit) in {comparable(artist_parent), comparable(tagged_artist)}:
                supply('album', album, 'Папка релиза')
                supply('album_artist', credit, 'Папка релиза')
    elif tagged_artist and comparable(artist_parent) == comparable(tagged_artist):
        supply('album', folder, 'Папка релиза')
        if not tagged_album or comparable(folder) == comparable(tagged_album):
            supply('album_artist', artist_parent, 'Папка исполнителя')
    elif artist_parent and tagged_album and comparable(folder) == comparable(tagged_album):
        artist = component(artist_parent, 110)
        album = component(folder, 120)
        if any((collection / artist / name).is_dir() for name in (f'{artist} - {album}', album)):
            supply('album_artist', artist_parent, 'Совпадение папок с коллекцией')


def file_stamp(path: Path) -> FileStamp:
    info = path.stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns
