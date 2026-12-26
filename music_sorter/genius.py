from __future__ import annotations

import json
import re
from html.parser import HTMLParser
from urllib.parse import quote, urlencode, urlsplit

from .audio import MAX_COVER, image_type
from .lookup import Candidate, apply_candidate_tags, download
from .model import Cover, Track, clean_title, comparable, track_number

SITE = 'https://genius.com'
MAX_RESPONSE = 5 * 1024 * 1024
IMAGE_HOSTS = {'images.genius.com', 'images.rapgenius.com'}
SONG_PATH = re.compile(r'/(?:[^/]+-lyrics|songs/[0-9]+)/?$', re.I)


def obj(value) -> dict:
    return value if isinstance(value, dict) else {}


def positive_id(value) -> str:
    return str(value) if re.fullmatch(r'[1-9][0-9]{0,12}', str(value)) else ''


def song_url(value: str) -> str:
    url = urlsplit(value.strip())
    if url.scheme != 'https' or url.netloc.lower() not in ('genius.com', 'www.genius.com') or not SONG_PATH.fullmatch(url.path):
        raise ValueError('Укажите HTTPS-ссылку на страницу песни на Genius.')
    return SITE + quote(url.path.rstrip('/'), safe='/%')


def name(value) -> str:
    if isinstance(value, list):
        return ', '.join(filter(None, (name(item) for item in value)))
    return obj(value).get('name') or ''


def art_url(value) -> str:
    if isinstance(value, list):
        return next((url for image in value if (url := art_url(image))), '')
    value = value if isinstance(value, str) else obj(value).get('url', '')
    if not value:
        return ''
    url = urlsplit(value)
    return value if url.scheme == 'https' and url.netloc.lower() in IMAGE_HOSTS else ''


class SongPage(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.meta = {}
        self.schemas = []
        self.schema = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'meta':
            key = attrs.get('property') or attrs.get('name')
            if key and attrs.get('content'):
                self.meta[key] = attrs['content']
        elif tag == 'script' and attrs.get('type') == 'application/ld+json':
            self.schema = []

    def handle_data(self, data):
        if self.schema is not None:
            self.schema.append(data)

    def handle_endtag(self, tag):
        if tag == 'script' and self.schema is not None:
            try:
                decoded = json.loads(''.join(self.schema))
            except json.JSONDecodeError:
                pass
            else:
                self.schemas.extend(decoded if isinstance(decoded, list) else [decoded])
                self.schemas.extend(obj(decoded).get('@graph') or [])
            self.schema = None

    def candidate(self, url: str) -> Candidate | None:
        recording = next((node for node in self.schemas if obj(node).get('@type') == 'MusicRecording'), {})
        title = name(recording)
        artist = name(recording.get('byArtist'))
        album = recording.get('inAlbum')
        if not title or not artist:
            headline = self.meta.get('og:title', '')
            match = re.fullmatch(r'(.+?)\s+[–—-]\s+(.+?)\s+Lyrics(?:\s*\|\s*Genius(?: Lyrics)?)?', headline, re.I)
            if match:
                artist = artist or match[1]
                title = title or match[2]
        if not title or not artist:
            return None
        tags = dict(title=clean_title(title), artist=artist, album=name(album),
                    album_artist=name(obj(album).get('byArtist')), track='')
        artwork = art_url(obj(album).get('image')) or art_url(recording.get('image')) or art_url(self.meta.get('og:image'))
        return Candidate('Genius', url, tags, artwork=artwork)


class Genius:
    def __init__(self):
        self.cache: dict[str, dict] = {}

    def request(self, route: str) -> dict:
        if route not in self.cache:
            payload = obj(json.loads(download(f'{SITE}/api/{route}', MAX_RESPONSE)))
            status = obj(payload.get('meta')).get('status', 200)
            if status != 200 or not isinstance(payload.get('response'), dict):
                raise ValueError(f'Genius вернул ответ без данных ({status}).')
            self.cache[route] = payload['response']
        return self.cache[route]

    def candidates(self, track: Track) -> list[Candidate]:
        title = track.tags.get('title', '')
        artist = track.tags.get('artist') or track.tags.get('album_artist', '')
        if not title or not artist:
            return []
        query = urlencode({'q': f'{artist} {title}', 'per_page': 10})
        response = self.request(f'search/song?{query}')
        hits = (response.get('hits') or []) + [hit for section in (response.get('sections') or [])
                                              for hit in (section.get('hits') or [])]
        identities = {}
        for hit in hits:
            song = obj(hit.get('result'))
            identity = positive_id(song.get('id'))
            artists = [name(song.get('primary_artist')), name(song.get('primary_artists')), song.get('artist_names') or '']
            if (identity and comparable(clean_title(song.get('title') or '')) == comparable(title)
                    and any(comparable(credit) == comparable(artist) for credit in artists)):
                identities[identity] = song
        result = []
        for identity, hit in list(identities.items())[:5]:
            try:
                details = self.song(identity)
            except (OSError, ValueError):
                details = {}
            candidate = self.candidate({**hit, **details}, identity)
            known_album = track.tags.get('album')
            if not known_album or not candidate.tags['album'] or comparable(known_album) == comparable(candidate.tags['album']):
                result.append(candidate)
        return result

    def song(self, identity: str) -> dict:
        song = obj(self.request(f'songs/{identity}').get('song'))
        return song if positive_id(song.get('id')) == identity else {}

    def by_url(self, url: str) -> list[Candidate]:
        url = song_url(url)
        identity = positive_id(url.rpartition('/')[2])
        if not identity:
            page = SongPage()
            page.feed(download(url, MAX_RESPONSE).decode('utf-8-sig', 'replace'))
            for key in ('al:ios:url', 'al:android:url', 'twitter:app:url:iphone', 'twitter:app:url:googleplay'):
                if match := re.search(r'(?:^|[:/])songs/([1-9][0-9]{0,12})(?:$|[?#])', page.meta.get(key, '')):
                    identity = match[1]
                    break
            fallback = page.candidate(url)
            if fallback and not identity:
                return [fallback]
        else:
            fallback = None
        if identity:
            try:
                song = self.song(identity)
            except (OSError, ValueError):
                if fallback:
                    return [fallback]
                raise
            if song and not fallback:
                return [self.candidate(song, identity)]
            if song and fallback:
                candidate = self.candidate(song, identity)
                tags = {key: candidate.tags[key] or value for key, value in fallback.tags.items()}
                return [Candidate('Genius', url, tags, candidate.date, disc=candidate.disc,
                                  single=candidate.single, artwork=candidate.artwork or fallback.artwork)]
            if fallback:
                return [fallback]
        raise ValueError('На странице Genius не нашлось структурированных данных о песне.')

    def candidate(self, song: dict, identity: str) -> Candidate:
        album = obj(song.get('album'))
        album_id = positive_id(album.get('id'))
        details, listing = {}, {}
        if album_id:
            try:
                details = obj(self.request(f'albums/{album_id}').get('album'))
            except (OSError, ValueError):
                pass
            try:
                listing = self.request(f'albums/{album_id}/tracks?per_page=50')
            except (OSError, ValueError):
                pass
        album = {**album, **details}
        entries = listing.get('tracks') or []
        positions = [item for item in entries if positive_id(obj(item.get('song')).get('id')) == identity]
        position = positions[0] if len(positions) == 1 else {}
        number = str(position.get('disc_track_number') or position.get('number') or '')
        disc = track_number(str(position.get('disc_number') or ''))
        one = len(entries) == 1 and bool(position) and not listing.get('next_page')
        count = positive_id(album.get('track_count') or album.get('tracks_count'))
        single = one and (count == '1' or (not count and comparable(album.get('release_type') or '') == 'single'))
        tags = dict(title=clean_title(song.get('title') or ''),
                    artist=song.get('artist_names') or name(song.get('primary_artist')),
                    album=name(album), album_artist=name(album.get('artist')) or name(album.get('primary_artists'))
                    or name(album.get('primary_artist')),
                    track=number if track_number(number) is not None else '')
        try:
            url = song_url(song.get('url') or '')
        except ValueError:
            url = f'{SITE}/songs/{identity}'
        artwork = art_url(album.get('cover_art_url')) or art_url(song.get('song_art_image_url'))
        return Candidate('Genius', url, tags, song.get('release_date_for_display') or '', disc=disc,
                         single=single, artwork=artwork)

    def apply(self, track: Track, candidate: Candidate) -> str:
        apply_candidate_tags(track, candidate)
        if track.cover is None and candidate.artwork:
            try:
                content = download(candidate.artwork, MAX_COVER)
                image_type(content)
                track.set_cover(Cover('Genius', content=content))
            except (OSError, ValueError) as error:
                return f'Обложка Genius не загружена: {error}'
        return ''
