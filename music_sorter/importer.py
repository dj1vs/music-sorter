from __future__ import annotations

import os
import shutil
import tempfile
from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from uuid import uuid4

from .audio import Audio
from .model import STAGING, FileStamp, Staged, Track, contained_in, file_stamp, import_path


@dataclass(frozen=True)
class Destination:
    relative: Path | None
    issue: str = ''
    duplicates: tuple[Track, ...] = ()
    existing: FileStamp | None = None
    overwrite: bool = False


def safe_path(root: Path, relative: Path) -> Path:
    result = root / relative
    if result.resolve() != result or not contained_in(result, root):
        raise ValueError('Путь проходит через ссылку или находится вне папки назначения.')
    return result


def make_plan(tracks: list[Track], collection: Path,
              replacements: dict[Track, tuple[Path, FileStamp]] | None = None) -> dict[Track, Destination]:
    plan = {}
    groups = defaultdict(list)
    replacements = replacements or {}
    for track in tracks:
        if track.imported:
            plan[track] = Destination(track.imported.relative_to(collection), 'Импортирован')
            continue
        if track.error:
            plan[track] = Destination(None, 'Ошибка чтения')
            continue
        missing = track.missing()
        if missing:
            plan[track] = Destination(None, 'Нужны ' + ', '.join(missing))
            continue
        try:
            relative = import_path(track)
            target = safe_path(collection, relative)
            existing = file_stamp(target) if target.is_file() else None
            overwrite = existing is not None and replacements.get(track) == (target, existing)
            issue = ''
            if existing is not None and not overwrite:
                issue = 'Файл уже есть в коллекции'
            elif existing is None and target.exists():
                issue = 'Путь в коллекции занят папкой или другим объектом'
            plan[track] = Destination(relative, issue, existing=existing, overwrite=overwrite)
            groups[tuple(part.lower() for part in relative.parts)].append(track)
        except (OSError, RuntimeError, ValueError) as error:
            plan[track] = Destination(None, str(error))
    for group in groups.values():
        if len(group) > 1:
            duplicates = tuple(group)
            for track in group:
                plan[track] = replace(plan[track], issue='Путь совпадает с другим треком в списке', duplicates=duplicates)
    return plan


def staging_folder() -> Path:
    safe_path(STAGING.parent, Path(STAGING.name)).mkdir(exist_ok=True)
    name = f'{datetime.now():%Y-%m-%d_%H-%M-%S}-{uuid4().hex[:8]}'
    batch = STAGING / name
    batch.mkdir()
    return batch


def check_replacement(target: Path, expected: FileStamp) -> None:
    if not target.is_file() or file_stamp(target) != expected:
        raise ValueError('Файл в коллекции изменился. Проверьте конфликт и подтвердите перезапись снова.')


def publish(root: Path, relative: Path, writer, expected: FileStamp | None = None) -> Path:
    target = safe_path(root, relative)
    if expected is not None:
        check_replacement(target, expected)
    elif target.exists():
        raise FileExistsError(f'Файл уже существует: {target.name}')
    target.parent.mkdir(parents=True, exist_ok=True)
    target = safe_path(root, relative)
    fd, filename = tempfile.mkstemp(prefix='.sorter-', suffix=target.suffix, dir=target.parent)
    os.close(fd)
    temporary = Path(filename)
    try:
        writer(temporary)
        safe_path(root, relative)
        if expected is not None:
            check_replacement(target, expected)
            temporary.replace(target)
        elif os.name == 'nt':
            # Windows rename fails when the destination already exists.
            temporary.rename(target)
        else:
            os.link(temporary, target)
        return target
    finally:
        temporary.unlink(missing_ok=True)


def stage(track: Track, entry: Destination, collection: Path, batch: Path, audio: Audio) -> Path:
    if entry.issue or entry.relative is None:
        raise ValueError(entry.issue or 'Трек ещё не готов к импорту.')
    path = publish(batch, entry.relative, lambda file: audio.write(track, file))
    track.staged = Staged(path, entry.relative, collection, file_stamp(path))
    return path


def ready_staged(track: Track, entry: Destination, collection: Path) -> bool:
    prepared = track.staged
    if not prepared or prepared.collection != collection or prepared.relative != entry.relative or entry.issue:
        return False
    try:
        return file_stamp(prepared.path) == prepared.stamp
    except OSError:
        return False


def import_track(track: Track, entry: Destination, collection: Path, audio: Audio, safe: bool) -> Path:
    if entry.issue or entry.relative is None:
        raise ValueError(entry.issue or 'Трек ещё не готов к импорту.')

    def write(file: Path) -> None:
        if not safe:
            audio.write(track, file)
            return
        prepared = track.staged
        if not ready_staged(track, entry, collection):
            raise ValueError('Подготовленная копия изменилась. Подготовьте её снова.')
        shutil.copyfile(prepared.path, file)
        if file_stamp(prepared.path) != prepared.stamp:
            raise ValueError('Подготовленная копия изменилась во время импорта.')

    track.imported = publish(collection, entry.relative, write, entry.existing if entry.overwrite else None)
    return track.imported


def delete_source(track: Track, collection: Path) -> None:
    source = track.source
    if contained_in(source, collection) or contained_in(source, STAGING.resolve()) or source.resolve() != source:
        raise ValueError('Удалить можно только исходный аудиофайл вне коллекции и резервной папки.')
    if not source.is_file() or file_stamp(source) != track.stamp:
        raise ValueError('Исходный файл изменился. Повторите анализ перед удалением.')
    source.unlink()
