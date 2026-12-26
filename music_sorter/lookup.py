from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .audio import MAX_COVER, image_type
from .model import Cover, Track, clean_title, comparable, track_number

BASE = 'https://musicbrainz.org/ws/2/'
UUID = re.compile(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', re.I)


@dataclass(frozen=True)
class Candidate:
    provider: str
    url: str
    tags: dict[str, str]
    date: str = ''
    country: str = ''
    disc: int | None = None
    single: bool = False
    release: str = ''
    artwork: str = ''


def download(url: str, limit: int) -> bytes:
    request = Request(url, headers={'User-Agent': 'MusicSorterDesktop/1.0 (personal desktop music organizer)'})
    with urlopen(request, timeout=9) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError('Ответ онлайн-каталога превышает допустимый размер.')
    return data


def apply_candidate_tags(track: Track, candidate: Candidate) -> None:
    for key, value in candidate.tags.items():
        if not track.tags.get(key) and value and (key != 'track' or track_number(value) is not None):
            track.set(key, value, candidate.provider)
    if candidate.single:
        track.set_single(True, f'Один трек в {candidate.provider}')


def credit(item: dict) -> str:
    credits = item.get('artist-credit', [])
    return ', '.join(part.get('name') or part.get('artist', {}).get('name', '') for part in credits)


def quoted(value: str) -> str:
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


class MusicBrainz:
    def __init__(self):
        self.next_request = 0.0
        self.releases: dict[str, dict] = {}
        self.searches: dict[tuple[str, str], list] = {}
        self.covers: dict[str, Cover | None] = {}

    def request(self, url: str, limit: int, musicbrainz: bool = True) -> bytes:
        if musicbrainz:
            time.sleep(max(0.0, self.next_request - time.monotonic()))
            self.next_request = time.monotonic() + 1.1
        return download(url, limit)

    def lookup(self, identity: str) -> dict:
        if not UUID.fullmatch(identity):
            raise ValueError('Некорректный идентификатор релиза MusicBrainz.')
        if identity not in self.releases:
            query = urlencode({'inc': 'recordings+artist-credits', 'fmt': 'json'})
            self.releases[identity] = json.loads(self.request(f'{BASE}release/{identity}?{query}', 8 * 1024 * 1024))
        return self.releases[identity]

    def search(self, entity: str, query: str) -> list:
        key = entity, query
        if key not in self.searches:
            query_string = urlencode({'query': query, 'limit': 8, 'fmt': 'json'})
            data = json.loads(self.request(f'{BASE}{entity}/?{query_string}', 4 * 1024 * 1024))
            self.searches[key] = data.get(f'{entity}s', [])
        return self.searches[key]

    def candidates(self, track: Track) -> list[Candidate]:
        tags = track.tags
        release_id = track.release_id
        if UUID.fullmatch(release_id):
            return self.tracks(self.lookup(release_id), track)

        title, artist = tags.get('title'), tags.get('artist')
        album, album_artist = tags.get('album'), tags.get('album_artist')
        identities = {}
        if album and (album_artist or artist or title):
            query = f'release:{quoted(album)}'
            if album_artist:
                query += f' AND artist:{quoted(album_artist)}'
            for release in self.search('release', query):
                if comparable(release.get('title', '')) == comparable(album):
                    identities[release['id']] = None
        elif title and (artist or album_artist):
            query = f'recording:{quoted(title)} AND artist:{quoted(artist or album_artist)}'
            for recording in self.search('recording', query):
                if comparable(clean_title(recording.get('title', ''))) == comparable(title):
                    for release in recording.get('releases', []):
                        identities.setdefault(release['id'], set()).add(recording['id'])
        else:
            raise ValueError('Для поиска укажите название альбома с исполнителем или название трека с исполнителем.')

        result = []
        for identity, recordings in list(identities.items())[:8]:
            result.extend(self.tracks(self.lookup(identity), track, recordings))
        return result

    def tracks(self, release: dict, track: Track, recordings: set[str] | None = None) -> list[Candidate]:
        result = []
        disc = track_number(track.disc)
        number = track_number(track.tags.get('track', ''))
        discs = release.get('media', [])
        single = (len(discs) == 1 and len(discs[0].get('tracks', [])) == 1
                  and discs[0].get('track-count', 1) == 1 and not discs[0].get('data-tracks'))
        identified_single = single and track.release_id == release['id']
        for media in discs:
            if disc is not None and disc != media['position']:
                continue
            for entry in media.get('tracks', []):
                recording = entry.get('recording', {})
                if recordings is not None and recording.get('id') not in recordings:
                    continue
                if track.release_track_id and track.release_track_id != entry['id']:
                    continue
                remote = {
                    'title': clean_title(entry.get('title') or recording.get('title', '')),
                    'artist': credit(entry) or credit(recording),
                    'album_artist': credit(release),
                    'album': release.get('title', ''),
                    'track': str(entry.get('number', '')),
                }
                if number is not None and number != track_number(remote['track']) and not identified_single:
                    continue
                if any(track.tags.get(key) and comparable(track.tags[key]) != comparable(remote[key])
                       for key in ('title', 'artist', 'album_artist', 'album')
                       if key != 'album' or not identified_single):
                    continue
                identity = release['id']
                result.append(Candidate('MusicBrainz', f'https://musicbrainz.org/release/{identity}', remote,
                                        release.get('date', ''), release.get('country', ''), media['position'],
                                        single, release=identity))
        return result

    def cover(self, identity: str) -> Cover | None:
        if not UUID.fullmatch(identity):
            raise ValueError('Некорректный идентификатор релиза для обложки.')
        if identity not in self.covers:
            try:
                content = self.request(f'https://coverartarchive.org/release/{identity}/front', MAX_COVER, False)
            except HTTPError as error:
                if error.code != 404:
                    raise
                self.covers[identity] = None
            else:
                image_type(content)
                self.covers[identity] = Cover('Cover Art Archive', content=content)
        return self.covers[identity]

    def apply(self, track: Track, candidate: Candidate) -> str:
        apply_candidate_tags(track, candidate)
        if track.cover is None:
            try:
                cover = self.cover(candidate.release)
            except (OSError, ValueError) as error:
                return f'Обложка не загружена: {error}'
            if cover is not None:
                track.set_cover(cover)
            else:
                return 'В Cover Art Archive нет лицевой обложки этого издания.'
        return ''

    def enrich_identified(self, track: Track) -> None:
        if not track.missing() or not UUID.fullmatch(track.release_id):
            return
        try:
            matches = self.candidates(track)
            has_identity = UUID.fullmatch(track.release_track_id) or (
                track.tags.get('title') and track_number(track.tags.get('track', '')) is not None)
            if has_identity and len(matches) == 1:
                track.note = self.apply(track, matches[0]) or track.note
        except (OSError, ValueError) as error:
            track.note = f'MusicBrainz: {error}'
