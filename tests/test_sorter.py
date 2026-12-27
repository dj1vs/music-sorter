import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from music_sorter.audio import Audio, find_ffmpeg
from music_sorter.bulk import apply_changes, preview_changes, suggested_groups, tag_counts
from music_sorter.genius import Genius
from music_sorter.importer import delete_source, import_track, make_plan, publish, ready_staged, stage, staging_folder
from music_sorter.lookup import MusicBrainz
from music_sorter.model import Cover, Track, file_stamp, is_single_release, local_names, track_number


def tags(**changes):
    result = dict(title='Новая песня', artist='Ева', album_artist='Ева; Мая; Ника', album='Альбом', track='02/09')
    result.update(changes)
    return result


class BulkTests(unittest.TestCase):
    def test_editable_genres_and_exact_rename(self):
        genres = ['Alt. Rock; Jazz', 'Alternative Rock', 'alt-rock', 'Alt Rock Live', 'Indie', 'Jazz; Indie', 'rock', 'Rock']
        tracks = [Track(Path('song.mp3'), tags(genre=genre), staged=object()) for genre in genres]
        groups = suggested_groups(tag_counts(tracks, 'genre'), 'genre')
        self.assertEqual(len(groups), 2)
        variants = set(next(group for group in groups if 'Alt. Rock' in group))
        self.assertEqual(variants, {'Alt. Rock', 'Alternative Rock', 'alt-rock'})
        variants.remove('alt-rock')
        variants.add('Indie')
        changes = preview_changes(tracks, 'genre', variants, ' Alternative Rock ')
        self.assertEqual(len(changes), 3)
        self.assertEqual(tracks[0].tags['genre'], genres[0])
        self.assertIsNotNone(tracks[0].staged)
        apply_changes(changes)
        self.assertIsNone(tracks[0].staged)
        self.assertIsNotNone(tracks[1].staged)
        self.assertEqual([t.tags['genre'] for t in tracks], ['Alternative Rock; Jazz', 'Alternative Rock', 'alt-rock',
                         'Alt Rock Live', 'Alternative Rock', 'Jazz; Alternative Rock', 'rock', 'Rock'])
        self.assertEqual([c.track for c in preview_changes(tracks, 'genre', {'Rock'}, 'Jazz')], [tracks[7]])
        self.assertEqual(preview_changes(tracks, 'genre', {'Jazz'}, 'Alternative Rock')[0].after, 'Alternative Rock')
        with self.assertRaises(ValueError):
            preview_changes(tracks, 'genre', {'Rock'}, ' ')

    def test_artist_order_and_album_artist_are_preserved(self):
        names = ['Sematary, Ghost Mountain', 'Sematary & Ghost Mountain', 'Ghost Mountain & Sematary', 'Sematary']
        tracks = [Track(Path('song.mp3'), tags(artist=artist)) for artist in names]
        tracks.extend([Track(Path('done.mp3'), tags(artist=names[0]), imported=Path('out.mp3')),
                       Track(Path('bad.mp3'), tags(artist=names[1]), error='failed')])
        counts = tag_counts(tracks, 'artist')
        self.assertEqual(counts[names[0]], 1)
        groups = suggested_groups(counts, 'artist')
        self.assertEqual(len(groups), 1)
        self.assertEqual(set(groups[0]), set(names[:2]))
        changes = preview_changes(tracks, 'artist', set(groups[0]), 'Sematary x Ghost Mountain')
        self.assertEqual(len(changes), 2)
        apply_changes(changes)
        self.assertEqual(tracks[0].tags['artist'], 'Sematary x Ghost Mountain')
        self.assertEqual(tracks[0].tags['album_artist'], tags()['album_artist'])
        with self.assertRaises(ValueError):
            apply_changes(changes)


class PlanningTests(unittest.TestCase):
    def test_explicit_folder_and_file_names_fill_only_supported_fields(self):
        track = Track(Path('Ева', 'Ева - Альбом', '03 - Песня.flac'))
        local_names(track, Path('collection'))
        self.assertEqual(track.tags, dict(title='Песня', track='03', album_artist='Ева', album='Альбом'))
        self.assertIn('Artist', track.missing())

    def test_soundcloud_names_find_local_credits_and_keep_edition_markers(self):
        folder = Path('Radio account - Tracks')
        source = folder / '67 - Песня (one + two) [Station exclusive + guest]_1234567890 - Radio account.flac'
        track = Track(source)
        local_names(track, Path('collection'))
        self.assertEqual(track.tags, {'artist': '67', 'title': 'Песня'})
        self.assertFalse(track.single)
        live = Track(folder / 'Artist - Песня (Live) [Station premiere]_1234567890 - Radio account.mp3',
                     {'artist': 'Credited artist'})
        local_names(live, Path('collection'))
        self.assertEqual(live.tags, {'artist': 'Credited artist', 'title': 'Песня (Live)'})
        upload = Track(folder / 'Plain - Upload.mp3')
        local_names(upload, Path('collection'))
        self.assertEqual(upload.tags, {})

    def test_collection_recognizes_both_album_folder_styles(self):
        for folder in ('Альбом', 'Ева - Альбом'):
            with self.subTest(folder=folder), tempfile.TemporaryDirectory() as name:
                collection = Path(name).resolve()
                (collection / 'Ева' / folder).mkdir(parents=True)
                track = Track(Path('Ева', 'Альбом', 'Песня.flac'), {'album': 'Альбом'})
                local_names(track, collection)
                self.assertEqual(track.tags['album_artist'], 'Ева')

    def test_collision_uses_album_artist_even_when_plain_album_exists(self):
        with tempfile.TemporaryDirectory() as name:
            collection = Path(name).resolve()
            artist = 'Ева, Мая, Ника'
            (collection / artist / 'Альбом').mkdir(parents=True)
            album = collection / artist / f'{artist} - Альбом'
            first = Track(Path('first.flac'), tags(), cover=Cover('test'))
            second = Track(Path('second.flac'), tags(title='НОВАЯ ПЕСНЯ'), cover=Cover('test'))
            entries = make_plan([first, second], collection)
            self.assertTrue(entries[first].issue and entries[second].issue)
            self.assertEqual(entries[first].duplicates, (first, second))
            self.assertEqual(entries[first].relative, album.relative_to(collection) / '02 - Новая песня.flac')
            album.mkdir()
            (collection / entries[first].relative).write_bytes(b'existing')
            kept = make_plan([first], collection)[first]
            self.assertFalse(kept.duplicates)
            self.assertIsNotNone(kept.existing)
            self.assertTrue(kept.issue)

    def test_title_extension_and_strict_two_digit_paths(self):
        with tempfile.TemporaryDirectory() as name:
            collection = Path(name).resolve()
            track = Track(Path('07 - Version 2.0.FLAC.flac'), tags(title='', track=''), cover=Cover('test'))
            local_names(track, collection)
            self.assertEqual(track.tags['title'], 'Version 2.0')
            self.assertEqual(make_plan([track], collection)[track].relative.name, '07 - Version 2.0.flac')
            track.set('title', 'Часть II.MP3.WAV', 'Editor')
            track.set('track', '99/120', 'Editor')
            self.assertEqual(track.tags['title'], 'Часть II')
            self.assertEqual(make_plan([track], collection)[track].relative.name, '99 - Часть II.flac')
            track.set('track', '100/120', 'Editor')
            self.assertIsNone(make_plan([track], collection)[track].relative)

    def test_single_total_and_manual_override(self):
        self.assertTrue(is_single_release('01/01', '1/1', {}))
        self.assertTrue(is_single_release('07', '', {'totaltracks': '1'}))
        self.assertFalse(is_single_release('01/03', '', {}))
        self.assertFalse(is_single_release('01/01', '1/2', {}))
        self.assertFalse(is_single_release('01', '', {}))
        with tempfile.TemporaryDirectory() as name:
            collection = Path(name).resolve()
            (collection / 'Artist' / 'Artist - Новая песня').mkdir(parents=True)
            track = Track(Path('single.flac'), tags(album_artist='Artist'), cover=Cover('test'))
            track.set_single(True)
            self.assertEqual(make_plan([track], collection)[track].relative, Path('Artist/Artist - Новая песня/01 - Новая песня.flac'))
            track.set('title', 'Новый Title.mp3', 'Editor')
            self.assertEqual((track.tags['album'], track.tags['track']), ('Новый Title', '01'))
            track.set_single(False)
            self.assertEqual((track.tags['album'], track.tags['track']), ('Альбом', '02/09'))

    def test_publication_does_not_replace_a_concurrently_created_file(self):
        with tempfile.TemporaryDirectory() as name:
            collection = Path(name).resolve()
            relative = Path('Artist/Album/02 - Song.flac')
            target = collection / relative

            def competitor(temporary):
                temporary.write_bytes(b'copy')
                target.write_bytes(b'existing')

            with self.assertRaises(FileExistsError):
                publish(collection, relative, competitor)
            self.assertEqual(target.read_bytes(), b'existing')
            self.assertEqual(list(target.parent.iterdir()), [target])

    def test_replacement_is_bound_to_the_reviewed_file(self):
        with tempfile.TemporaryDirectory() as name:
            collection = Path(name).resolve()
            track = Track(Path('source.flac'), tags(), cover=Cover('test'))
            relative = make_plan([track], collection)[track].relative
            target = collection / relative
            target.parent.mkdir(parents=True)
            target.write_bytes(b'old')
            stamp = make_plan([track], collection)[track].existing
            allowed = {track: (target, stamp)}
            self.assertTrue(make_plan([track], collection, allowed)[track].overwrite)

            def competitor(temporary):
                temporary.write_bytes(b'new')
                target.write_bytes(b'concurrent edit')

            with self.assertRaises(ValueError):
                publish(collection, relative, competitor, stamp)
            self.assertEqual(target.read_bytes(), b'concurrent edit')
            self.assertFalse(make_plan([track], collection, allowed)[track].overwrite)
            publish(collection, relative, lambda file: file.write_bytes(b'replacement'), file_stamp(target))
            self.assertEqual(target.read_bytes(), b'replacement')

    def test_delete_uses_only_the_unchanged_source(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name).resolve()
            collection = root / 'collection'
            collection.mkdir()
            source = root / 'file.mp3'
            source.write_bytes(b'source')
            destination = collection / source.name
            destination.write_bytes(b'collection')
            track = Track(source, stamp=file_stamp(source))
            source.write_bytes(b'edited source')
            with self.assertRaises(ValueError):
                delete_source(track, collection)
            with self.assertRaises(ValueError):
                delete_source(Track(destination, stamp=file_stamp(destination)), collection)
            track.stamp = file_stamp(source)
            delete_source(track, collection)
            self.assertFalse(source.exists())
            self.assertEqual(destination.read_bytes(), b'collection')


class LookupTests(unittest.TestCase):
    def test_complete_local_track_never_contacts_musicbrainz(self):
        track = Track(Path('song.mp3'), tags(), cover=Cover('local'), release_id='00000000-0000-0000-0000-000000000001')
        with patch.object(MusicBrainz, 'request', side_effect=AssertionError('unexpected network request')):
            MusicBrainz().enrich_identified(track)

    def test_multiple_matching_tracks_are_never_applied_automatically(self):
        release_id = '00000000-0000-0000-0000-000000000001'
        track = Track(Path('song.mp3'), dict(title='Открытие', track='01'), release_id=release_id)
        release = {'id': release_id, 'title': 'Альбом', 'media': [
            {'position': disc, 'tracks': [{'id': f'track-{disc}', 'number': '1', 'title': 'Открытие'}]}
            for disc in (1, 2)]}
        client = MusicBrainz()
        with patch.object(client, 'lookup', return_value=release), patch.object(client, 'cover') as cover:
            self.assertEqual(len(client.candidates(track)), 2)
            client.enrich_identified(track)
            self.assertEqual(track.tags, dict(title='Открытие', track='01'))
            cover.assert_not_called()

    def test_exact_release_and_track_ids_fill_missing_fields(self):
        release_id = '00000000-0000-0000-0000-000000000001'
        track_id = '00000000-0000-0000-0000-000000000002'
        track = Track(Path('song.mp3'), release_id=release_id, release_track_id=track_id)
        artist = [{'name': 'Ева'}, {'name': 'Мая'}]
        release = {'id': release_id, 'title': 'Альбом', 'artist-credit': artist, 'media': [
            {'position': 1, 'tracks': [{'id': track_id, 'number': '1', 'title': 'Открытие', 'artist-credit': artist}]}]}
        client = MusicBrainz()
        remote_cover = Cover('Cover Art Archive')
        with patch.object(client, 'lookup', return_value=release), patch.object(client, 'cover', return_value=remote_cover):
            client.enrich_identified(track)
        self.assertEqual(track.tags, tags(title='Открытие', artist='Ева, Мая', album_artist='Ева, Мая',
                                          album='Открытие', track='01'))
        self.assertTrue(track.single)
        self.assertIs(track.cover, remote_cover)

    def test_genius_matches_title_and_artist_and_reads_disc_position(self):
        track = Track(Path('song.mp3'), {'title': 'Песня', 'artist': 'Artist'}, cover=Cover('Local'))
        song = {'id': 42, 'title': 'Песня', 'primary_artist': {'name': 'Artist'}, 'album': {'id': 123, 'name': 'Album'},
                'url': 'https://genius.com/Artist-song-lyrics', 'song_art_image_url': 'https://images.genius.com/song.jpg'}
        other = dict(song, id=43, primary_artist={'name': 'Another artist'})
        outgoing = []

        def request(route):
            outgoing.append(route)
            if route.startswith('search/song?'):
                return {'sections': [{'hits': [{'result': other}, {'result': song}]}]}
            return {
                'songs/42': {'song': song},
                'albums/123': {'album': {'id': 123, 'name': 'Album', 'artist': {'name': 'Album Artist'}}},
                'albums/123/tracks?per_page=50': {'tracks': [{'song': {'id': 42}, 'number': 11,
                                                            'disc_number': 2, 'disc_track_number': 3}]},
            }[route]

        client = Genius()
        with patch.object(client, 'request', side_effect=request):
            candidates = client.candidates(track)
        self.assertEqual(len(candidates), 1)
        self.assertNotIn('songs/43', outgoing)
        self.assertEqual(candidates[0].tags['track'], '3')
        self.assertEqual(candidates[0].disc, 2)
        self.assertFalse(candidates[0].single)
        self.assertNotIn('album', track.tags)
        with patch('music_sorter.genius.download', side_effect=AssertionError('unexpected image download')):
            client.apply(track, candidates[0])
        self.assertEqual((track.tags['album'], track.tags['album_artist']), ('Album', 'Album Artist'))
        self.assertEqual(track.cover.origin, 'Local')

    def test_genius_url_reads_structured_page_without_guessing_release(self):
        page = b'''<meta property="og:image" content="https://images.genius.com/art.jpg">
        <script type="application/ld+json">{"@type":"MusicRecording","name":"Song",
        "byArtist":{"@type":"MusicGroup","name":"Artist"}}</script>'''
        track = Track(Path('song.mp3'))
        client = Genius()
        with patch('music_sorter.genius.download', side_effect=[page, b'\xff\xd8\xffimage']) as download:
            candidate, = client.by_url('https://genius.com/Artist-song-lyrics?utm_source=example')
            self.assertEqual(candidate.url, 'https://genius.com/Artist-song-lyrics')
            client.apply(track, candidate)
            self.assertEqual(download.call_count, 2)
        self.assertEqual(track.tags, {'title': 'Song', 'artist': 'Artist'})
        self.assertFalse(track.single)
        self.assertEqual(track.cover.origin, 'Genius')
        with patch('music_sorter.genius.download', side_effect=AssertionError('unexpected request')):
            with self.assertRaises(ValueError):
                client.by_url('https://genius.com.example.com/Artist-song-lyrics')


@unittest.skipUnless(find_ffmpeg(), 'FFmpeg is required for the round-trip tests')
class AudioTests(unittest.TestCase):
    def test_soundcloud_cover_is_paired_by_full_download_name(self):
        audio = Audio(find_ffmpeg())
        with tempfile.TemporaryDirectory() as name:
            root = Path(name).resolve()
            label = 'Artist - Название (one + two) [Radio exclusive]'
            source = root / f'{label}_1234567890 - Radio account.m4a'
            cover = root / f'{label}_original_1234567890 - Radio account.jpg'
            other = root / f'{label}_original_1234567891 - Radio account.jpg'
            audio.run(['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.25', str(source)])
            audio.run(['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64', '-frames:v', '1', str(other)])
            self.assertIsNone(audio.inspect(source, root).cover)
            cover.write_bytes(other.read_bytes())
            track = audio.inspect(source, root)
            self.assertEqual(track.tags, {'artist': 'Artist', 'title': 'Название'})
            self.assertEqual(track.cover.path, cover)
            conventional = root / 'cover.png'
            audio.run(['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64', '-frames:v', '1', str(conventional)])
            self.assertEqual(audio.inspect(source, root).cover.path, conventional)

    def test_local_single_and_existing_file_safe_replacement(self):
        audio = Audio(find_ffmpeg())
        with tempfile.TemporaryDirectory() as name:
            root = Path(name).resolve()
            collection = root / 'collection'
            collection.mkdir()
            source = root / 'song.m4a'
            audio.run(['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.25', '-metadata', 'title=Title.m4a',
                       '-metadata', 'album=Old album', '-metadata', 'artist=Artist', '-metadata', 'album_artist=Artist',
                       '-metadata', 'track=1/1', str(source)])
            audio.run(['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64', '-frames:v', '1', str(root / 'cover.png')])
            track = audio.inspect(source, collection)
            self.assertTrue(track.single)
            self.assertEqual((track.tags['title'], track.tags['album'], track.tags['track']), ('Title', 'Title', '01'))
            relative = make_plan([track], collection)[track].relative
            target = collection / relative
            target.parent.mkdir(parents=True)
            target.write_bytes(b'old version')
            conflict = make_plan([track], collection)[track]
            self.assertIsNotNone(conflict.existing)
            approved = make_plan([track], collection, {track: (target, conflict.existing)})[track]
            with patch('music_sorter.importer.STAGING', root / 'temp_music'):
                prepared = stage(track, approved, collection, staging_folder(), audio)
                self.assertEqual(target.read_bytes(), b'old version')
                self.assertEqual(target.name, '01 - Title.m4a')
                self.assertEqual(target.parent.name, 'Artist - Title')
                self.assertEqual(prepared.parent.name, target.parent.name)
                self.assertEqual(import_track(track, approved, collection, audio, safe=True), target)
                self.assertEqual(target.read_bytes(), prepared.read_bytes())
            readback, pictures = audio.probe(target)
            self.assertEqual(readback['album'], readback['title'])
            self.assertEqual(track_number(readback['track']), 1)
            self.assertTrue(pictures)

    def test_format_round_trip_and_safe_import(self):
        audio = Audio(find_ffmpeg())
        with tempfile.TemporaryDirectory() as name:
            root = Path(name).resolve()
            incoming = root / 'новые'
            collection = root / 'коллекция'
            incoming.mkdir()
            collection.mkdir()
            cover = incoming / 'cover.jpg'
            audio.run(['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64', '-frames:v', '1', str(cover)])
            ready = []
            for suffix in ('flac', 'mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav'):
                with self.subTest(format=suffix):
                    source = incoming / f'02 - Новая песня.{suffix}'
                    audio.run(['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.25', str(source)])
                    before = hashlib.sha256(source.read_bytes()).digest()
                    track = audio.inspect(source, collection)
                    self.assertFalse(track.error, track.error)
                    self.assertEqual(track.cover.path, cover)
                    self.assertEqual(track.tags['title'], 'Новая песня')
                    for key, value in tags(genre='Рок; Jazz').items():
                        track.set(key, value, 'Редактор')
                    ready.append((track, before))
            plan = make_plan([track for track, _ in ready], collection)
            with patch('music_sorter.importer.STAGING', root / 'temp_music'):
                batch = staging_folder()
                for track, before in ready:
                    with self.subTest(source=track.source.name):
                        prepared = stage(track, plan[track], collection, batch, audio)
                        self.assertTrue(ready_staged(track, plan[track], collection))
                        self.assertEqual(hashlib.sha256(track.source.read_bytes()).digest(), before)
                        self.assertTrue(prepared.is_file())
                self.assertEqual(list(collection.iterdir()), [])
                for track, _ in ready:
                    result = import_track(track, plan[track], collection, audio, safe=True)
                    saved = audio.inspect(result, collection)
                    self.assertEqual(saved.tags['album_artist'], tags()['album_artist'])
                    self.assertEqual(saved.tags['title'], tags()['title'])
                    self.assertEqual(saved.tags['genre'], 'Рок; Jazz')
                    self.assertIsNotNone(saved.cover.stream)


if __name__ == '__main__':
    unittest.main()
