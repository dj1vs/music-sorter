from __future__ import annotations

import base64
import os
import re
import shutil
import struct
import subprocess
import tempfile
from functools import lru_cache
from pathlib import Path

from .model import (APP_DIR, FIELDS, SOUNDCLOUD_NAME, Cover, FileStamp, Track, clean_title, file_stamp, is_single_release,
                    local_names, track_number)

MAX_COVER = 15 * 1024 * 1024
OGG = {'.ogg', '.oga', '.opus'}
STREAM = re.compile(r'^\s*Stream #0:(\d+).*?: (Audio|Video): (.*)$', re.M)
RELEASE_COUNT_TAGS = {'tracktotal', 'totaltracks', 'disc', 'discnumber', 'disctotal', 'totaldiscs'}
TAG_NAMES = {
    'title': ('title',), 'artist': ('artist',), 'album_artist': ('album_artist', 'albumartist', 'album artist'),
    'album': ('album',), 'track': ('track', 'tracknumber', 'track_number'), 'genre': ('genre',),
}


def find_ffmpeg() -> str | None:
    executable = 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg'
    local = APP_DIR / executable
    sharex = Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'ShareX' / executable
    configured = os.environ.get('MUSIC_SORTER_FFMPEG')
    return configured or (str(local) if local.is_file() else None) or shutil.which(executable) or (
        str(sharex) if sharex.is_file() else None)


def image_type(data: bytes) -> str:
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'png'
    if data.startswith(b'\xff\xd8\xff'):
        return 'jpeg'
    raise ValueError('Обложка должна быть изображением JPEG или PNG.')


def file_image(path: Path) -> bytes:
    with path.open('rb') as handle:
        content = handle.read(MAX_COVER + 1)
    image_type(content)
    if len(content) > MAX_COVER:
        raise ValueError('Размер обложки превышает 15 МБ.')
    return content


def local_cover_paths(source: Path):
    for extension in ('.jpg', '.png', '.jpeg'):
        yield source.with_name('cover' + extension)
    exported = SOUNDCLOUD_NAME.fullmatch(source.stem)
    stems = [source.stem]
    if exported:
        stems.insert(0, f'{exported["label"]}_original_{exported["id"]} - {exported["uploader"]}')
    for stem in stems:
        for extension in ('.jpg', '.png', '.jpeg'):
            yield source.with_name(stem + extension)


def read_metadata(data: bytes) -> dict[str, str]:
    values = {}
    # ffmetadata escapes literal newlines as well as the separator and backslash.
    for match in re.finditer(r'(?:\\[\s\S]|[^\\\r\n])+', data.decode('utf-8-sig', 'replace')):
        line = match[0]
        if line.startswith('['):
            break
        if not line.startswith((';', '#')) and '=' in line:
            name, value = line.split('=', 1)
            values[name.casefold()] = re.sub(r'\\([\s\S])', r'\1', value).strip()
    return values


def metadata_text(tags: dict[str, str]) -> str:
    lines = [';FFMETADATA1']
    for key, value in tags.items():
        escaped = re.sub(r'([\\=;#\n])', r'\\\1', value.replace('\r', ''))
        lines.append(f'{key}={escaped}')
    return '\n'.join(lines) + '\n'


class Audio:
    def __init__(self, path: str):
        self.path = path

    def run(self, args: list[str], data: bytes | None = None, duration: int = 120) -> tuple[bytes, str]:
        result = subprocess.run(
            [self.path, '-hide_banner', '-nostdin', *args], input=data, capture_output=True,
            stdin=subprocess.DEVNULL if data is None else None, timeout=duration,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        log = result.stderr.decode('utf-8', 'replace')
        if result.returncode:
            detail = '\n'.join(log.strip().splitlines()[-4:])
            raise ValueError(detail or f'FFmpeg завершился с кодом {result.returncode}.')
        return result.stdout, log

    def probe(self, path: Path) -> tuple[dict[str, str], list[tuple[int, str]]]:
        args = ['-i', str(path)]
        if path.suffix.lower() in OGG:
            args += ['-map_metadata', '0:s:a:0']
        data, log = self.run([*args, '-f', 'ffmetadata', 'pipe:1'], duration=25)
        streams = STREAM.findall(log.split('\nStream mapping:', 1)[0])
        if sum(kind == 'Audio' for _, kind, _ in streams) != 1:
            raise ValueError('Файл должен содержать одну звуковую дорожку.')
        pictures = [(int(index), description) for index, kind, description in streams
                    if kind == 'Video' and '(attached pic)' in description]
        # FFmpeg reports the APIC/FLAC picture type in the stream metadata.
        for i, (index, description) in enumerate(pictures):
            block = re.search(rf'^\s*Stream #0:{index}\b.*?(?=^\s*Stream #0:|\Z)',
                              log.split('\nStream mapping:', 1)[0], re.M | re.S)
            label = re.search(r'^\s*comment\s*:\s*(.+)$', block[0], re.M) if block else None
            pictures[i] = index, label[1].strip() if label else description
        return read_metadata(data), pictures

    @lru_cache(maxsize=256)
    def validate_image(self, path: Path, stamp: FileStamp) -> None:
        self.thumbnail(file_image(path))

    def cover_from_file(self, path: Path, manual: bool = False) -> Cover:
        self.validate_image(path, file_stamp(path))
        return Cover('Выбрано вручную' if manual else path.name, path)

    def inspect(self, source: Path, collection: Path) -> Track:
        track = Track(source)
        try:
            track.stamp = file_stamp(source)
            tags, pictures = self.probe(source)
            for name, aliases in TAG_NAMES.items():
                value = next((tags[key] for key in aliases if tags.get(key)), '')
                if value:
                    track.set(name, value, 'Тег файла')
            ids = {re.sub(r'[^a-z0-9]', '', key): value for key, value in tags.items()}
            track.release_id = ids.get('musicbrainzalbumid', '') or ids.get('musicbrainzreleaseid', '')
            track.release_track_id = ids.get('musicbrainzreleasetrackid', '')
            track.disc = tags.get('disc', '') or tags.get('discnumber', '')
            local_names(track, collection)
            if is_single_release(track.tags.get('track', ''), track.disc, ids):
                track.set_single(True, 'Один трек по тегам')
            for cover in local_cover_paths(source):
                if cover.is_file():
                    try:
                        track.cover = self.cover_from_file(cover)
                        return track
                    except (OSError, ValueError, subprocess.SubprocessError):
                        track.note = f'Не удалось прочитать обложку {cover.name}.'
            front = next((index for index, label in pictures if label.casefold() == 'cover (front)'), None)
            unspecified = [index for index, label in pictures if '(attached pic)' in label or label == 'Other']
            if front is None and len(unspecified) == 1:
                front = unspecified[0]
            if front is not None:
                embedded = Cover('Обложка в файле', source, front)
                try:
                    image_type(self.cover_bytes(embedded))
                    track.cover = embedded
                except (OSError, ValueError, subprocess.SubprocessError):
                    track.note = 'Встроенную обложку не удалось прочитать.'
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            track.error = str(error)
        return track

    def cover_bytes(self, cover: Cover) -> bytes:
        if cover.content is not None:
            return cover.content
        if cover.stream is None:
            return file_image(cover.path)
        command = ['-v', 'error', '-i', str(cover.path), '-map', f'0:{cover.stream}', '-frames:v', '1']
        data, _ = self.run([*command, '-c:v', 'copy', '-f', 'image2pipe', 'pipe:1'], duration=25)
        try:
            image_type(data)
        except ValueError:
            data, _ = self.run([*command, '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], duration=25)
        if len(data) > MAX_COVER:
            raise ValueError('Размер извлечённой обложки превышает 15 МБ.')
        return data

    def thumbnail(self, cover: bytes) -> bytes:
        image_type(cover)
        data, _ = self.run(['-v', 'error', '-xerror', '-i', 'pipe:0', '-vf',
                            'scale=112:112:force_original_aspect_ratio=decrease',
                            '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], cover, 20)
        if not data:
            raise ValueError('Изображение не удалось декодировать.')
        return data

    def write(self, track: Track, target: Path) -> None:
        if file_stamp(track.source) != track.stamp:
            raise ValueError('Исходный файл изменился. Повторите анализ.')
        cover = self.cover_bytes(track.cover)
        kind = image_type(cover)
        self.thumbnail(cover)
        suffix = track.source.suffix.lower()
        metadata = {name: track.tags.get(name, '') for name in FIELDS}
        metadata['title'] = clean_title(metadata['title'])
        if track.single:
            metadata['album'] = metadata['title']
            metadata['track'] = '01/1'
        original, _ = self.probe(track.source) if suffix in OGG or (track.single and suffix != '.wav') else ({}, [])
        obsolete_counts = {key for key in original if track.single
                           and re.sub(r'[^a-z0-9]', '', key) in RELEASE_COUNT_TAGS}
        with tempfile.TemporaryDirectory(prefix='sorter-tags-') as scratch:
            args = ['-y', '-v', 'error', '-i', str(track.source)]
            if suffix == '.wav':
                write_wave(track.source, target, metadata, cover, kind)
            elif suffix in OGG:
                cover_path = Path(scratch) / 'cover.meta'
                tags = {key: value for key, value in original.items()
                        if key not in {'metadata_block_picture', 'coverart', 'coverartmime'}
                        and key not in obsolete_counts
                        and not any(key in aliases for aliases in TAG_NAMES.values())}
                mime = f'image/{kind}'.encode()
                # Vorbis comments carry the FLAC picture block as base64.
                block = struct.pack('>II', 3, len(mime)) + mime
                block += struct.pack('>IIIIII', 0, 0, 0, 0, 0, len(cover)) + cover
                tags.update(metadata, METADATA_BLOCK_PICTURE=base64.b64encode(block).decode('ascii'))
                cover_path.write_text(metadata_text(tags), encoding='utf-8', newline='\n')
                self.run([*args, '-f', 'ffmetadata', '-i', str(cover_path), '-map', '0:a:0',
                          '-map_metadata:s:a:0', '1:g', '-c:a', 'copy', str(target)], duration=300)
            else:
                cover_path = Path(scratch) / f'cover.{"jpg" if kind == "jpeg" else kind}'
                cover_path.write_bytes(cover)
                args += ['-i', str(cover_path), '-map', '0:a:0', '-map', '1:v:0', '-c', 'copy',
                         '-disposition:v:0', 'attached_pic']
                if suffix in {'.mp3', '.flac'}:
                    args += ['-metadata:s:v:0', 'title=Cover', '-metadata:s:v:0', 'comment=Cover (Front)']
                for key in sorted(obsolete_counts):
                    args += ['-metadata', f'{key}=']
                for name, value in metadata.items():
                    args += ['-metadata', f'{name}={value}']
                self.run([*args, str(target)], duration=300)
        if file_stamp(track.source) != track.stamp:
            raise ValueError('Исходный файл изменился во время копирования.')
        saved, pictures = self.probe(target)
        for name, value in metadata.items():
            read = next((saved[key] for key in TAG_NAMES[name] if saved.get(key)), '')
            if name == 'track':
                matches = (track_number(read) == track_number(value) and
                           tuple(int(part) for part in read.split('/')[1:] if part.isdecimal()) ==
                           tuple(int(part.strip()) for part in value.split('/')[1:]))
            else:
                matches = read == value
            if not matches:
                raise ValueError(f'Проверка записи не пройдена: {FIELDS[name]}.')
        if not pictures:
            raise ValueError('Проверка записи не обнаружила встроенную обложку.')


def write_wave(source: Path, target: Path, tags: dict[str, str], cover: bytes, kind: str) -> None:
    """Keep the audio and RIFF chunks and attach a standard ID3v2.3 chunk."""
    frames = bytearray()

    def add_frame(name: bytes, payload: bytes) -> None:
        frames.extend(name + struct.pack('>I', len(payload)) + b'\x00\x00' + payload)

    for key, frame in zip(FIELDS, (b'TIT2', b'TPE1', b'TPE2', b'TALB', b'TRCK', b'TCON'), strict=True):
        if tags.get(key):
            add_frame(frame, b'\x01\xff\xfe' + tags[key].encode('utf-16-le'))
    add_frame(b'APIC', b'\x00image/' + kind.encode('ascii') + b'\x00\x03\x00' + cover)
    size = len(frames)
    id3 = b'ID3\x03\x00\x00' + bytes((size >> shift) & 127 for shift in (21, 14, 7, 0)) + frames
    names = {b'INAM', b'IART', b'IPRD', b'ITRK', b'IPRT', b'IGNR'}

    def chunk(name: bytes, data: bytes) -> bytes:
        return name + struct.pack('<I', len(data)) + data + b'\x00' * (len(data) % 2)

    with source.open('rb') as original, target.open('wb') as output:
        header = original.read(12)
        if header[:4] != b'RIFF' or header[8:12] != b'WAVE':
            raise ValueError('Поддерживается WAV в контейнере RIFF.')
        end = min(struct.unpack_from('<I', header, 4)[0] + 8, source.stat().st_size)
        output.write(header)
        output.write(chunk(b'id3 ', id3))
        while original.tell() + 8 <= end:
            prefix = original.read(8)
            name, length = struct.unpack('<4sI', prefix)
            padded = length + length % 2
            if original.tell() + padded > end:
                raise ValueError('Повреждён блок WAV.')
            if name.lower() == b'id3 ':
                original.seek(padded, os.SEEK_CUR)
                continue
            if name == b'LIST' and length >= 4:
                start = original.tell()
                if original.read(4) == b'INFO':
                    stop = start + length
                    result = bytearray(b'INFO')
                    while original.tell() + 8 <= stop:
                        subname, subsize = struct.unpack('<4sI', original.read(8))
                        padded_subsize = subsize + subsize % 2
                        if original.tell() + padded_subsize > stop or subsize > 16 * 1024 * 1024:
                            raise ValueError('Повреждены теги RIFF INFO.')
                        data = original.read(padded_subsize)
                        if subname not in names:
                            result.extend(struct.pack('<4sI', subname, subsize) + data)
                    output.write(chunk(b'LIST', result))
                    original.seek(start + padded)
                    continue
                original.seek(start)
            output.write(prefix)
            while padded:
                block = original.read(min(padded, 1024 * 1024))
                if not block:
                    raise ValueError('Не удалось прочитать WAV целиком.')
                output.write(block)
                padded -= len(block)
        total = output.tell() - 8
        if total > 0xffffffff:
            raise ValueError('Результат превышает размер обычного RIFF WAV.')
        output.seek(4)
        output.write(struct.pack('<I', total))
