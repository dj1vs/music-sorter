from __future__ import annotations

import base64
import os
import queue
import re
import subprocess
import threading
import tkinter as tk
import webbrowser
from pathlib import Path
from tkinter import filedialog, messagebox, simpledialog, ttk
from urllib.parse import urlencode

from .audio import Audio, find_ffmpeg
from .bulk import apply_changes, preview_changes, suggested_groups, tag_counts
from .genius import Genius
from .importer import delete_source, import_track, make_plan, ready_staged, stage, staging_folder
from .lookup import Candidate, MusicBrainz
from .model import APP_DIR, FIELDS, FORMATS, STAGING, Staged, Track, clean_title, contained_in, sources

BG = '#14191f'
PANEL = '#1c232b'
INPUT = '#242d37'
LINE = '#364450'
TEXT = '#edf2f5'
MUTED = '#a4b3c0'
ACCENT = '#92e5bf'
INK = '#12251c'
WARN = '#f3c98b'


class Window:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.audio_path = find_ffmpeg()
        self.online = MusicBrainz()
        self.genius = Genius()
        self.paths: list[Path] = []
        self.collection: Path | None = None
        self.tracks: list[Track] = []
        self.plan = {}
        self.replacements = {}
        self.items = {}
        self.selection: list[Track] = []
        self.last_batch: Path | None = None
        self.busy = False
        self.messages = queue.Queue()
        self.thumbnail_messages = queue.Queue()
        self.thumbnail_key = None
        self.picture = None
        self.safe = tk.BooleanVar(value=True)
        self.single = tk.BooleanVar(value=False)
        self.source_text = tk.StringVar(value='Добавьте папку или отдельные аудиофайлы')
        self.collection_text = tk.StringVar(value='Папка не выбрана')
        self.status = tk.StringVar(value='Выберите источники и папку коллекции.')
        self.summary = tk.StringVar(value='')
        self.edit_source = tk.StringVar(value='Выберите трек в списке')
        self.edit_path = tk.StringVar(value='')
        self.edit_note = tk.StringVar(value='')
        self.cover_origin = tk.StringVar(value='')
        self.fields = {key: tk.StringVar() for key in FIELDS}
        self.origins = {key: tk.StringVar() for key in FIELDS}
        self.configure()
        self.build()
        self.buttons()
        self.root.after(70, self.poll)

    def configure(self) -> None:
        self.root.title('Music Sorter')
        self.root.geometry('1310x800')
        self.root.minsize(1000, 670)
        self.root.configure(bg=BG)
        self.root.option_add('*Font', ('Segoe UI', 10))
        style = ttk.Style(self.root)
        style.theme_use('clam')
        style.configure('TFrame', background=BG)
        style.configure('Panel.TFrame', background=PANEL)
        style.configure('TLabel', background=BG, foreground=TEXT)
        style.configure('Panel.TLabel', background=PANEL, foreground=TEXT)
        style.configure('Soft.TLabel', background=BG, foreground=MUTED)
        style.configure('Hint.TLabel', background=PANEL, foreground=MUTED, font=('Segoe UI', 9))
        style.configure('Accent.TLabel', background=BG, foreground=ACCENT)
        style.configure('Title.TLabel', background=BG, foreground=TEXT, font=('Segoe UI Semibold', 25))
        style.configure('Section.TLabel', background=PANEL, foreground=TEXT, font=('Segoe UI Semibold', 12))
        style.configure('TButton', background=INPUT, foreground=TEXT, bordercolor=LINE, padding=(11, 6),
                        lightcolor=INPUT, darkcolor=INPUT, focuscolor=ACCENT)
        style.map('TButton', background=[('active', '#31434a')], foreground=[('disabled', '#83909b')])
        style.configure('Primary.TButton', background=ACCENT, foreground=INK, bordercolor=ACCENT,
                        lightcolor=ACCENT, darkcolor=ACCENT, font=('Segoe UI Semibold', 10))
        style.map('Primary.TButton', background=[('disabled', INPUT), ('active', '#b5f3d7')],
                  foreground=[('disabled', '#83909b')])
        style.configure('TEntry', fieldbackground=INPUT, foreground=TEXT, insertcolor=TEXT, bordercolor=LINE,
                        lightcolor=LINE, darkcolor=LINE, padding=(6, 4))
        style.map('TEntry', fieldbackground=[('disabled', PANEL)], foreground=[('disabled', MUTED)])
        style.configure('TCheckbutton', background=BG, foreground=TEXT, indicatorbackground=INPUT)
        style.map('TCheckbutton', background=[('active', BG)], indicatorbackground=[('selected', ACCENT)])
        style.configure('Panel.TCheckbutton', background=PANEL, foreground=TEXT, indicatorbackground=INPUT)
        style.map('Panel.TCheckbutton', background=[('active', PANEL)], indicatorbackground=[('selected', ACCENT)])
        style.configure('Treeview', background=PANEL, fieldbackground=PANEL, foreground=TEXT,
                        bordercolor=LINE, rowheight=32)
        style.configure('Treeview.Heading', background=INPUT, foreground=TEXT, bordercolor=LINE, padding=6)
        style.map('Treeview', background=[('selected', '#315747')], foreground=[('selected', '#ffffff')])
        style.map('Treeview.Heading', background=[('active', '#31434a')])
        for scroll in ('Vertical.TScrollbar', 'Horizontal.TScrollbar'):
            style.configure(scroll, background=LINE, troughcolor=PANEL, bordercolor=PANEL,
                            arrowcolor=TEXT, lightcolor=LINE, darkcolor=LINE)

    def build(self) -> None:
        page = ttk.Frame(self.root, padding=(23, 16, 23, 16))
        page.pack(fill='both', expand=True)
        page.columnconfigure(0, weight=1)
        page.rowconfigure(3, weight=1)

        header = ttk.Frame(page)
        header.grid(row=0, column=0, sticky='ew', pady=(0, 12))
        ttk.Label(header, text='Music Sorter', style='Title.TLabel').pack(side='left')
        self.bulk_button = ttk.Button(header, text='Массовая правка…', command=self.bulk_edit)
        self.bulk_button.pack(side='right')
        ttk.Label(header, textvariable=self.summary, style='Accent.TLabel').pack(side='left', padx=18, pady=(8, 0))

        cards = ttk.Frame(page)
        cards.grid(row=1, column=0, sticky='ew')
        cards.columnconfigure((0, 1), weight=1, uniform='headers')
        source = ttk.Frame(cards, style='Panel.TFrame', padding=(13, 10))
        source.grid(row=0, column=0, sticky='nsew', padx=(0, 6))
        destination = ttk.Frame(cards, style='Panel.TFrame', padding=(13, 10))
        destination.grid(row=0, column=1, sticky='nsew', padx=(6, 0))
        ttk.Label(source, text='Источники', style='Section.TLabel').pack(anchor='w')
        ttk.Label(source, textvariable=self.source_text, style='Hint.TLabel').pack(anchor='w', pady=(2, 8))
        source_buttons = ttk.Frame(source, style='Panel.TFrame')
        source_buttons.pack(anchor='w')
        self.add_files_button = self.button(source_buttons, 'Файлы…', self.add_files)
        self.add_folder_button = self.button(source_buttons, 'Папка…', self.add_folder)
        self.sources_button = self.button(source_buttons, 'Список источников', self.source_dialog)
        ttk.Label(destination, text='Коллекция', style='Section.TLabel').pack(anchor='w')
        self.collection_label = ttk.Label(destination, textvariable=self.collection_text, style='Hint.TLabel')
        self.collection_label.pack(anchor='w', pady=(2, 8))
        destination.bind('<Configure>', lambda event: self.collection_label.configure(wraplength=event.width - 26))
        self.collection_button = self.button(destination, 'Выбрать папку…', self.choose_collection)

        toolbar = ttk.Frame(page)
        toolbar.grid(row=2, column=0, sticky='ew', pady=(12, 9))
        self.scan_button = self.button(toolbar, 'Анализировать', self.scan, primary=True)
        self.structure_button = self.button(toolbar, 'Структура папок', self.structure)
        self.exclude_button = self.button(toolbar, 'Убрать из списка', self.exclude)
        self.conflict_button = self.button(toolbar, 'Действия с конфликтом…', self.resolve_conflict)
        self.safe_button = ttk.Checkbutton(toolbar, text='Безопасный режим', variable=self.safe, command=self.buttons)
        self.safe_button.pack(side='right')

        body = ttk.Frame(page)
        body.grid(row=3, column=0, sticky='nsew')
        body.columnconfigure(0, weight=1)
        body.rowconfigure(0, weight=1)
        grid = ttk.Frame(body)
        grid.grid(row=0, column=0, sticky='nsew', padx=(0, 12))
        keys = ('file', 'title', 'artist', 'album', 'genre', 'track', 'state')
        self.table = ttk.Treeview(grid, columns=keys, show='headings', selectmode='extended')
        for key, label, width, minimum in zip(keys, ('Файл', 'Title', 'Artist', 'Album', 'Жанр', '№', 'Статус'),
                                               (140, 118, 110, 105, 100, 44, 153), (95, 78, 70, 65, 66, 38, 108)):
            self.table.heading(key, text=label, anchor='w')
            self.table.column(key, width=width, minwidth=minimum, stretch=key != 'track',
                              anchor='center' if key == 'track' else 'w')
        self.table.tag_configure('alternate', background='#202933')
        self.table.tag_configure('problem', foreground=WARN)
        self.table.tag_configure('good', foreground=ACCENT)
        self.scrolling_table(grid, self.table)
        self.table.bind('<<TreeviewSelect>>', self.select)
        self.table.bind('<Control-a>', self.select_all)
        self.table.bind('<Control-A>', self.select_all)
        self.table.bind('<Double-1>', self.double_click_track)

        sidebar = ttk.Frame(body, style='Panel.TFrame')
        sidebar.grid(row=0, column=1, sticky='nsew')
        canvas = tk.Canvas(sidebar, width=326, bg=PANEL, highlightthickness=0)
        canvas.pack(side='left', fill='both', expand=True)
        scroll = ttk.Scrollbar(sidebar, orient='vertical', command=canvas.yview)
        scroll.pack(side='right', fill='y')
        canvas.configure(yscrollcommand=scroll.set)
        side = ttk.Frame(canvas, style='Panel.TFrame', padding=(11, 10))
        window = canvas.create_window(0, 0, window=side, anchor='nw')
        side.bind('<Configure>', lambda _event: canvas.configure(scrollregion=canvas.bbox('all')))
        canvas.bind('<Configure>', lambda event: canvas.itemconfigure(window, width=event.width))
        self.root.bind('<MouseWheel>', lambda event: canvas.yview_scroll(-int(event.delta / 120), 'units')
                       if str(event.widget).startswith(str(canvas)) else None, add='+')
        side.columnconfigure(0, weight=1)
        side.columnconfigure(1, weight=1)
        ttk.Label(side, text='Редактор тегов', style='Section.TLabel').grid(row=0, column=0, columnspan=2, sticky='w')
        ttk.Label(side, textvariable=self.edit_source, style='Hint.TLabel', wraplength=304).grid(
            row=1, column=0, columnspan=2, sticky='w', pady=(2, 5))
        self.single_button = ttk.Checkbutton(side, text='Однотрековый релиз', variable=self.single,
                                             command=self.toggle_single, style='Panel.TCheckbutton')
        self.single_button.grid(row=2, column=0, columnspan=2, sticky='w', pady=(0, 5))
        self.entries = {}
        for index, (key, label) in enumerate(FIELDS.items()):
            ttk.Label(side, text=label, style='Panel.TLabel').grid(row=3 + 2 * index, column=0, sticky='w')
            ttk.Label(side, textvariable=self.origins[key], style='Hint.TLabel').grid(
                row=3 + 2 * index, column=1, sticky='e')
            entry = ttk.Entry(side, textvariable=self.fields[key], width=35)
            entry.grid(row=4 + 2 * index, column=0, columnspan=2, sticky='ew', pady=(0, 3))
            entry.bind('<Return>', lambda _event: self.apply_fields())
            self.entries[key] = entry

        cover = ttk.Frame(side, style='Panel.TFrame')
        cover.grid(row=15, column=0, columnspan=2, sticky='ew', pady=(4, 5))
        self.image = tk.Label(cover, text='Обложка', background=INPUT, foreground=MUTED, width=14, height=4,
                              highlightbackground=LINE, highlightthickness=1)
        self.image.pack(side='left', padx=(0, 9))
        cover_info = ttk.Frame(cover, style='Panel.TFrame')
        cover_info.pack(side='left', fill='x', expand=True)
        ttk.Label(cover_info, textvariable=self.cover_origin, style='Hint.TLabel', wraplength=168).pack(anchor='w')
        self.cover_button = self.button(cover_info, 'Выбрать обложку…', self.choose_cover)
        editor_actions = ttk.Frame(side, style='Panel.TFrame')
        editor_actions.grid(row=16, column=0, columnspan=2, sticky='w')
        self.apply_button = self.button(editor_actions, 'Применить', self.apply_fields)
        self.lookup_button = self.button(editor_actions, 'Поиск релиза…', self.lookup)
        ttk.Label(side, textvariable=self.edit_note, style='Hint.TLabel', wraplength=304).grid(
            row=17, column=0, columnspan=2, sticky='w', pady=(4, 0))

        bottom = ttk.Frame(page)
        bottom.grid(row=4, column=0, sticky='ew', pady=(10, 0))
        bottom.columnconfigure(0, weight=1)
        ttk.Label(bottom, textvariable=self.edit_path, style='Accent.TLabel', width=1).grid(row=0, column=0, sticky='ew')
        ttk.Label(bottom, textvariable=self.status, style='Soft.TLabel', width=1).grid(row=1, column=0, sticky='ew')
        actions = ttk.Frame(bottom)
        actions.grid(row=0, column=1, rowspan=2, sticky='e')
        self.open_button = self.button(actions, 'Резервная папка', self.open_stage)
        self.stage_button = self.button(actions, 'Подготовить копии', self.prepare)
        self.import_button = self.button(actions, 'Импортировать', self.import_files, primary=True)

    @staticmethod
    def button(parent, text, command, primary=False):
        button = ttk.Button(parent, text=text, command=command, style='Primary.TButton' if primary else 'TButton')
        button.pack(side='left', padx=(0, 6))
        return button

    @staticmethod
    def scrolling_table(parent, table):
        parent.columnconfigure(0, weight=1)
        parent.rowconfigure(0, weight=1)
        vertical = ttk.Scrollbar(parent, orient='vertical', command=table.yview)
        horizontal = ttk.Scrollbar(parent, orient='horizontal', command=table.xview)
        table.configure(yscrollcommand=vertical.set, xscrollcommand=horizontal.set)
        table.grid(row=0, column=0, sticky='nsew')
        vertical.grid(row=0, column=1, sticky='ns')
        horizontal.grid(row=1, column=0, sticky='ew')

    def buttons(self) -> None:
        eligible = [track for track, item in self.plan.items() if not item.issue]
        prepared = [track for track in eligible if ready_staged(track, self.plan[track], self.collection)]
        editable = bool(self.selection) and all(not track.error and not track.imported for track in self.selection)
        current = self.plan.get(self.selection[0]) if len(self.selection) == 1 else None
        has_conflict = current and (current.duplicates or current.existing is not None)
        self.conflict_button.configure(text='Удалить дубликат…' if current and current.duplicates
                                       else 'Действия с файлом в коллекции…' if has_conflict
                                       else 'Действия с конфликтом…')
        values = {
            self.add_files_button: True, self.add_folder_button: True, self.safe_button: True,
            self.sources_button: self.paths, self.collection_button: True,
            self.scan_button: self.paths and self.collection, self.structure_button: self.tracks,
            self.bulk_button: any(not t.error and not t.imported for t in self.tracks),
            self.exclude_button: self.selection, self.cover_button: editable, self.apply_button: editable,
            self.conflict_button: has_conflict, self.single_button: editable and len(self.selection) == 1,
            self.lookup_button: editable and len(self.selection) == 1,
            self.stage_button: self.safe.get() and len(eligible) > len(prepared),
            self.import_button: prepared if self.safe.get() else eligible, self.open_button: STAGING.is_dir(),
        }
        all_single = bool(self.selection) and all(track.single for track in self.selection)
        values.update({entry: editable and not (all_single and key in ('album', 'track'))
                       for key, entry in self.entries.items()})
        for widget, enabled in values.items():
            widget.state(['!disabled'] if enabled and not self.busy else ['disabled'])

    def reset_tracks(self) -> None:
        self.tracks = []
        self.selection = []
        self.replacements.clear()
        self.fill_table()
        self.show_track()

    def show_sources(self) -> None:
        folders = sum(path.is_dir() for path in self.paths)
        self.source_text.set(f'Папок: {folders}   ·   Файлов: {len(self.paths) - folders}' if self.paths
                             else 'Добавьте папку или отдельные аудиофайлы')

    def update_sources(self) -> None:
        self.show_sources()
        self.status.set('Нажмите «Анализировать», чтобы подготовить список треков.')
        self.reset_tracks()

    def add_paths(self, paths) -> None:
        new = [Path(path).resolve() for path in paths if path]
        if any(path not in self.paths for path in new):
            self.paths = list(dict.fromkeys([*self.paths, *new]))
            self.update_sources()

    def add_files(self) -> None:
        patterns = ' '.join(f'*{suffix}' for suffix in sorted(FORMATS))
        self.add_paths(filedialog.askopenfilenames(parent=self.root, title='Выберите аудиофайлы',
                                                 filetypes=[('Аудиофайлы', patterns), ('Все файлы', '*')]))

    def add_folder(self) -> None:
        self.add_paths([filedialog.askdirectory(parent=self.root, title='Выберите папку с новой музыкой')])

    def choose_collection(self) -> None:
        selected = filedialog.askdirectory(parent=self.root, title='Выберите корневую папку коллекции')
        if not selected:
            return
        path = Path(selected).resolve()
        if contained_in(path, STAGING.resolve()) or contained_in(APP_DIR, path):
            messagebox.showerror('Папка коллекции', 'Выберите папку коллекции отдельно от приложения и temp_music.',
                                 parent=self.root)
            return
        if self.collection != path:
            self.collection = path
            self.collection_text.set(str(path))
            self.reset_tracks()
            self.status.set('Папка коллекции выбрана.')

    def source_dialog(self) -> None:
        dialog = self.dialog('Источники', '830x380')
        frame = ttk.Frame(dialog, padding=12)
        frame.pack(fill='both', expand=True)
        grid = ttk.Frame(frame)
        grid.pack(fill='both', expand=True)
        table = ttk.Treeview(grid, columns=('path',), show='headings', selectmode='extended')
        table.heading('path', text='Путь', anchor='w')
        table.column('path', width=780)
        self.scrolling_table(grid, table)
        for index, path in enumerate(self.paths):
            table.insert('', 'end', iid=str(index), values=(str(path),))

        def remove() -> None:
            indexes = {int(item) for item in table.selection()}
            if indexes:
                self.paths = [path for index, path in enumerate(self.paths) if index not in indexes]
                self.update_sources()
                dialog.destroy()

        actions = ttk.Frame(frame)
        actions.pack(fill='x', pady=(8, 0))
        self.button(actions, 'Убрать выбранные', remove)
        self.button(actions, 'Закрыть', dialog.destroy)

    def task(self, status, work, done) -> None:
        if self.busy:
            return
        self.busy = True
        self.status.set(status)
        self.buttons()

        def run() -> None:
            try:
                result = work(lambda message: self.messages.put(('status', message)))
                self.messages.put(('done', (done, result)))
            except Exception as error:
                self.messages.put(('error', str(error)))

        threading.Thread(target=run, daemon=True).start()

    def poll(self) -> None:
        while not self.messages.empty():
            action, payload = self.messages.get_nowait()
            if action == 'status':
                self.status.set(payload)
                continue
            self.busy = False
            self.buttons()
            if action == 'error':
                self.status.set('Операция прервана.')
                messagebox.showerror('Music Sorter', payload, parent=self.root)
            else:
                callback, result = payload
                callback(result)
        while not self.thumbnail_messages.empty():
            key, data = self.thumbnail_messages.get_nowait()
            if key is self.thumbnail_key:
                if data:
                    self.picture = tk.PhotoImage(data=base64.b64encode(data).decode('ascii'))
                    self.image.configure(image=self.picture, text='', width=112, height=112)
                else:
                    self.image.configure(text='Ошибка чтения')
        self.root.after(70, self.poll)

    def audio(self) -> Audio | None:
        if not self.audio_path:
            self.audio_path = filedialog.askopenfilename(parent=self.root, title='Укажите ffmpeg.exe',
                                                        filetypes=[('FFmpeg', 'ffmpeg.exe'), ('Все файлы', '*')])
        if not self.audio_path:
            self.status.set('Для анализа и записи требуется FFmpeg.')
            return None
        return Audio(self.audio_path)

    def scan(self) -> None:
        audio = self.audio()
        if not audio:
            return
        collection = self.collection
        input_paths = self.paths[:]

        def work(report):
            files, warnings = sources(input_paths, collection)
            scanned = []
            for index, path in enumerate(files, 1):
                report(f'Анализ {index} из {len(files)} · {path.name}')
                scanned.append(audio.inspect(path, collection))
            for track in scanned:
                if not track.error and track.release_id and track.missing():
                    report(f'Проверка идентификатора MusicBrainz · {track.source.name}')
                    self.online.enrich_identified(track)
            return scanned, warnings

        def done(result):
            self.tracks, warnings = result
            self.replacements.clear()
            self.selection = self.tracks[:1]
            self.fill_table()
            self.show_track()
            self.status.set('Проверьте теги и пути в таблице.' if self.tracks else 'Поддерживаемые аудиофайлы не найдены.')
            if warnings:
                self.details('Пропущенные источники', warnings)

        self.task('Поиск аудиофайлов…', work, done)

    def fill_table(self) -> None:
        self.plan = make_plan(self.tracks, self.collection, self.replacements) if self.collection else {}
        self.table.delete(*self.table.get_children())
        self.items = {}
        selected = []
        ready = 0
        prepared = 0
        for index, track in enumerate(self.tracks):
            iid = str(index)
            entry = self.plan[track]
            staged = ready_staged(track, entry, self.collection)
            ready += not entry.issue
            prepared += staged
            state = entry.issue or ('Копия подготовлена' if staged else 'Готов к подготовке')
            if entry.overwrite and not entry.issue:
                state = 'Копия подготовлена · перезапись' if staged else 'Перезапись разрешена'
            tags = ('alternate',) if index % 2 else ()
            tags += ('good',) if track.imported or staged else ('problem',) if entry.issue else ()
            self.table.insert('', 'end', iid=iid, values=(track.source.name, track.tags.get('title', ''),
                              track.tags.get('artist', ''), track.tags.get('album', ''), track.tags.get('genre', ''),
                              track.tags.get('track', ''),
                              state), tags=tags)
            self.items[iid] = track
            if track in self.selection:
                selected.append(iid)
        if selected:
            self.table.selection_set(selected)
        imported = sum(track.imported is not None for track in self.tracks)
        self.summary.set(f'Треков {len(self.tracks)}   ·   Готово {ready}   ·   Копий {prepared}   ·   Импортировано {imported}'
                         if self.tracks else '')
        self.buttons()

    def select_all(self, _event):
        if not self.busy:
            self.table.selection_set(self.table.get_children())
        return 'break'

    def select(self, _event) -> None:
        if self.busy:
            return
        selected = [self.items[iid] for iid in self.table.selection() if iid in self.items]
        if selected == self.selection:
            return
        changed = len(self.selection) == 1 and self.save_fields()
        self.selection = selected
        if changed:
            self.fill_table()
        self.show_track()

    def double_click_track(self, event):
        item = self.table.identify_row(event.y)
        track = self.items.get(item)
        entry = self.plan.get(track)
        if not self.busy and entry and (entry.duplicates or entry.existing is not None):
            self.table.selection_set(item)
            self.select(None)
            self.resolve_conflict()

    def show_track(self) -> None:
        one = len(self.selection) == 1
        track = self.selection[0] if one else None
        self.single.set(bool(track and track.single))
        self.edit_source.set(track.source.name if one else (f'Выбрано треков: {len(self.selection)}' if self.selection
                                                           else 'Выберите трек в списке'))
        self.edit_path.set('')
        for name in self.fields:
            self.fields[name].set(track.tags.get(name, '') if one else '')
            self.origins[name].set(track.provenance.get(name, '') if one else '')
        if one:
            entry = self.plan[track]
            if entry.relative:
                self.edit_path.set(str(entry.relative))
            action = ('Нажмите «Удалить дубликат», чтобы увидеть исходные пути.' if entry.duplicates else
                      'Откройте «Действия с файлом в коллекции».' if entry.existing is not None else '')
            note = track.error or ' · '.join(filter(None, (entry.issue, action, track.note)))
            self.edit_note.set(note[:180])
        else:
            self.edit_note.set('Введите только те поля, которые хотите изменить у всех выбранных треков.'
                               if self.selection else '')
        self.preview_cover(track.cover if one else None)
        self.buttons()

    def preview_cover(self, cover):
        self.picture = None
        self.image.configure(image='', text='Обложка', width=14, height=4)
        self.cover_origin.set(cover.origin if cover else ('Обложка не выбрана' if len(self.selection) == 1 else ''))
        key = self.thumbnail_key = object()
        if not cover or not self.audio_path:
            return

        def preview():
            audio = Audio(self.audio_path)
            try:
                data = audio.thumbnail(audio.cover_bytes(cover))
            except (OSError, ValueError, subprocess.SubprocessError):
                data = None
            self.thumbnail_messages.put((key, data))

        threading.Thread(target=preview, daemon=True).start()

    def save_fields(self) -> bool:
        changed = False
        for track in self.selection:
            if track.error or track.imported:
                continue
            for key, variable in self.fields.items():
                if track.single and key in ('album', 'track'):
                    continue
                value = variable.get().strip()
                if key == 'title':
                    value = clean_title(value)
                    if len(self.selection) == 1 and value != variable.get():
                        variable.set(value)
                if value or len(self.selection) == 1:
                    version = track.revision
                    track.set(key, value, 'Ручная правка')
                    changed |= track.revision != version
        return changed

    def apply_fields(self) -> None:
        if not self.busy and self.save_fields():
            self.fill_table()
            self.show_track()
            self.status.set('Теги в списке обновлены.')

    def bulk_edit(self) -> None:
        current = self.selection[0].tags if len(self.selection) == 1 else {}
        if any(value.get() != current.get(key, '') for key, value in self.fields.items()):
            messagebox.showinfo('Редактор тегов', 'Сначала нажмите «Применить» в редакторе, чтобы учесть введённые правки.',
                                parent=self.root)
            return
        BulkDialog(self)

    def toggle_single(self) -> None:
        if self.busy or len(self.selection) != 1:
            return
        track = self.selection[0]
        self.save_fields()
        track.set_single(self.single.get())
        self.fill_table()
        self.show_track()
        self.status.set('Для однотрекового релиза Album совпадает с Title, номер трека — 01.' if track.single
                        else 'Album и Track доступны для ручной правки.')

    def choose_cover(self) -> None:
        self.apply_fields()
        selection = self.selection[:]
        if not selection:
            return
        name = filedialog.askopenfilename(parent=self.root, title='Выберите лицевую обложку',
                                          initialdir=str(selection[0].source.parent),
                                          filetypes=[('Изображения', '*.jpg *.jpeg *.png')])
        if not name:
            return
        audio = self.audio()
        if not audio:
            return
        def done(cover):
            for track in selection:
                track.set_cover(cover)
            self.fill_table()
            self.show_track()
            self.status.set('Обложка выбрана.')

        self.task('Проверка изображения…', lambda report: audio.cover_from_file(Path(name), manual=True), done)

    def exclude(self) -> None:
        self.exclude_tracks(self.selection)

    def exclude_tracks(self, removed, keep=()) -> None:
        removed = set(removed)
        for track in removed:
            self.replacements.pop(track, None)
        self.tracks = [track for track in self.tracks if track not in removed]
        self.selection = [track for track in keep if track in self.tracks][:1]
        self.fill_table()
        self.show_track()

    def resolve_conflict(self) -> None:
        if self.busy or len(self.selection) != 1:
            return
        self.apply_fields()
        self.fill_table()
        track = self.selection[0]
        entry = self.plan[track]
        if entry.duplicates:
            self.duplicate_dialog(track, entry)
        elif entry.existing is not None:
            self.existing_dialog(track, entry)
        else:
            self.show_track()
            self.status.set('Текущий путь больше не конфликтует.')

    def duplicate_dialog(self, track, entry) -> None:
        dialog = self.dialog('Совпадающие пути импорта', '900x390')
        frame = ttk.Frame(dialog, padding=14)
        frame.pack(fill='both', expand=True)
        ttk.Label(frame, text=f'Путь в коллекции: {entry.relative}', wraplength=860).pack(anchor='w')
        ttk.Label(frame, text='Выберите файл для исключения. Чтобы оставить оба, измените теги одного из треков.',
                  style='Soft.TLabel', wraplength=860).pack(anchor='w', pady=(3, 10))
        grid = ttk.Frame(frame)
        grid.pack(fill='both', expand=True)
        table = ttk.Treeview(grid, columns=('source',), show='headings', selectmode='browse')
        table.heading('source', text='Полный путь к исходному файлу', anchor='w')
        table.column('source', width=850)
        self.scrolling_table(grid, table)
        for index, duplicate in enumerate(entry.duplicates):
            row = str(index)
            table.insert('', 'end', iid=row, values=(str(duplicate.source),))
            if duplicate is track:
                table.selection_set(row)
                table.focus(row)
                table.see(row)

        def selected_track() -> Track | None:
            selected = table.selection()
            return entry.duplicates[int(selected[0])] if selected else None

        def remove() -> None:
            removed = selected_track()
            if removed:
                dialog.destroy()
                self.exclude_tracks([removed], [other for other in entry.duplicates if other is not removed])
                self.status.set(f'Дубликат убран из списка: {removed.source.name}')

        def delete() -> None:
            removed = selected_track()
            if removed:
                self.delete_track_source(removed, dialog, entry.duplicates)

        def update_delete(_event=None) -> None:
            selected = selected_track()
            enabled = selected and not contained_in(selected.source, STAGING.resolve())
            delete_button.state(['!disabled'] if enabled else ['disabled'])

        actions = ttk.Frame(frame)
        actions.pack(fill='x', pady=(8, 0))
        self.button(actions, 'Удалить дубликат из списка', remove, primary=True)
        delete_button = self.button(actions, 'Удалить исходный файл…', delete)
        self.button(actions, 'Закрыть', dialog.destroy)
        table.bind('<<TreeviewSelect>>', update_delete)
        update_delete()

    def delete_track_source(self, track: Track, dialog, keep=()) -> None:
        if not messagebox.askyesno('Удаление исходного файла',
                                   f'Удалить файл без перемещения в Корзину?\n\n{track.source}',
                                   default='no', parent=dialog):
            return
        try:
            delete_source(track, self.collection)
        except (OSError, ValueError, RuntimeError) as error:
            messagebox.showerror('Ошибка удаления', str(error), parent=dialog)
            return
        self.paths = [path for path in self.paths if path != track.source]
        self.show_sources()
        dialog.destroy()
        affected = [row for row in self.tracks if row.source == track.source]
        self.exclude_tracks(affected, keep)
        self.status.set(f'Исходный файл удалён: {track.source.name}')

    def existing_dialog(self, track, entry) -> None:
        target = self.collection / entry.relative
        dialog = self.dialog('Файл уже есть в коллекции', '850x320')
        frame = ttk.Frame(dialog, padding=14)
        frame.pack(fill='both', expand=True)
        for label, path in (('Исходный файл', track.source), ('Файл в коллекции', target)):
            ttk.Label(frame, text=label, style='Soft.TLabel').pack(anchor='w')
            ttk.Label(frame, text=str(path), wraplength=810).pack(anchor='w', pady=(2, 10))
        if entry.overwrite:
            ttk.Label(frame, text='Перезапись разрешена для этого файла.', style='Accent.TLabel').pack(anchor='w')

        def remove() -> None:
            dialog.destroy()
            self.exclude_tracks([track])
            self.status.set(f'Убран из списка: {track.source.name}')

        def replace_file() -> None:
            if entry.overwrite:
                self.replacements.pop(track, None)
            else:
                if not messagebox.askyesno('Разрешить перезапись',
                                           f'Заменить этот файл при подтверждённом импорте?\n\n{target}',
                                           default='no', parent=dialog):
                    return
                self.replacements[track] = (target, entry.existing)
            dialog.destroy()
            self.fill_table()
            self.show_track()
            if self.plan[track].overwrite:
                self.status.set('Перезапись запланирована. Подготовьте копию и подтвердите импорт.' if self.safe.get()
                                else 'Перезапись запланирована. Подтвердите импорт.')
            else:
                self.status.set('Проверьте текущий конфликт перед импортом.')

        actions = ttk.Frame(frame)
        actions.pack(fill='x', pady=(8, 0))
        self.button(actions, 'Убрать из списка', remove)
        delete_button = self.button(actions, 'Удалить исходный файл…', lambda: self.delete_track_source(track, dialog))
        if contained_in(track.source, STAGING.resolve()):
            delete_button.state(['disabled'])
        self.button(actions, 'Отменить перезапись' if entry.overwrite else 'Перезаписать при импорте…', replace_file)
        self.button(actions, 'Закрыть', dialog.destroy)

    def dialog(self, title: str, geometry: str) -> tk.Toplevel:
        dialog = tk.Toplevel(self.root, bg=BG)
        dialog.title(title)
        dialog.geometry(geometry)
        dialog.transient(self.root)
        dialog.grab_set()
        dialog.bind('<Escape>', lambda _event: dialog.destroy())
        return dialog

    def details(self, title: str, lines: list[str]) -> None:
        dialog = self.dialog(title, '780x340')
        frame = ttk.Frame(dialog, padding=12)
        frame.pack(fill='both', expand=True)
        box = tk.Text(frame, bg=PANEL, fg=TEXT, relief='flat', wrap='word')
        box.insert('1.0', '\n\n'.join(lines))
        box.configure(state='disabled')
        box.pack(fill='both', expand=True)
        self.button(frame, 'Закрыть', dialog.destroy)

    def structure(self) -> None:
        self.apply_fields()
        dialog = self.dialog('Структура папок', '780x570')
        frame = ttk.Frame(dialog, padding=12)
        frame.pack(fill='both', expand=True)
        ttk.Label(frame, text=str(self.collection), style='Soft.TLabel').pack(anchor='w', pady=(0, 6))
        grid = ttk.Frame(frame)
        grid.pack(fill='both', expand=True)
        table = ttk.Treeview(grid, columns=('status',), show='tree headings')
        table.heading('#0', text='Путь', anchor='w')
        table.heading('status', text='Статус', anchor='w')
        table.column('#0', width=460)
        table.column('status', width=290)
        self.scrolling_table(grid, table)
        folders = {}
        unresolved = None
        for track, entry in sorted(self.plan.items(), key=lambda item: str(item[1].relative or '').casefold()):
            if not entry.relative:
                if not unresolved:
                    unresolved = table.insert('', 'end', text='Треки без готового пути', open=True)
                table.insert(unresolved, 'end', text=track.source.name, values=(entry.issue,))
                continue
            parent = ''
            for level in reversed(entry.relative.parents[:-1]):
                if level not in folders:
                    folders[level] = table.insert(parent, 'end', text=level.name, open=True)
                parent = folders[level]
            state = entry.issue or ('Будет перезаписан' if entry.overwrite else 'Готов')
            table.insert(parent, 'end', text=entry.relative.name, values=(state,))
        self.button(frame, 'Закрыть', dialog.destroy)

    def lookup(self) -> None:
        self.apply_fields()
        track = self.selection[0]
        if not track.missing():
            self.status.set('Все обязательные теги и обложка уже заполнены.')
            return

        self.lookup_dialog(track)

    def lookup_dialog(self, track: Track, notice: str = '') -> None:
        dialog = self.dialog('Поиск релиза', '780x205')
        frame = ttk.Frame(dialog, padding=14)
        frame.pack(fill='both', expand=True)
        terms = ' '.join(filter(None, (track.tags.get('artist') or track.tags.get('album_artist'),
                                       track.tags.get('title') or track.tags.get('album'))))
        ttk.Label(frame, text=terms or track.source.name, wraplength=740).pack(anchor='w', pady=(0, 6))
        if notice:
            ttk.Label(frame, text=notice, style='Soft.TLabel', wraplength=740).pack(anchor='w', pady=(0, 8))
        actions = ttk.Frame(frame)
        actions.pack(fill='x', pady=(6, 0))

        def find() -> None:
            dialog.destroy()
            self.search_online(track)

        def open_link() -> None:
            url = simpledialog.askstring('Ссылка Genius', 'Вставьте ссылку на страницу песни.', parent=dialog)
            if url and url.strip():
                dialog.destroy()
                self.search_online(track, url)

        def browser_search() -> None:
            query = urlencode({'q': f'{terms} site:genius.com'})
            webbrowser.open(f'https://www.google.com/search?{query}')

        self.button(actions, 'MusicBrainz и Genius', find, primary=True)
        self.button(actions, 'Вставить ссылку Genius…', open_link)
        browser = self.button(actions, 'Поиск в браузере', browser_search)
        if not terms:
            browser.state(['disabled'])
        self.button(actions, 'Закрыть', dialog.destroy)

    def search_online(self, track: Track, url: str = '') -> None:
        def work(report):
            if url:
                return self.genius.by_url(url), []
            errors = []
            for name, catalog in (('MusicBrainz', self.online), ('Genius', self.genius)):
                report(f'Поиск в {name}…')
                try:
                    candidates = catalog.candidates(track)
                except (OSError, ValueError) as error:
                    errors.append(f'{name}: {error}')
                else:
                    if candidates:
                        return candidates, errors
            return [], errors

        def done(result):
            candidates, errors = result
            if candidates:
                self.status.set(f'Вариантов в {candidates[0].provider}: {len(candidates)}. Подтвердите нужный результат.')
                self.candidate_dialog(track, candidates)
            else:
                self.status.set('Подходящие результаты не получены.')
                notice = '\n'.join(errors) or 'Нет точных совпадений. Можно поискать в браузере или вставить ссылку Genius.'
                self.lookup_dialog(track, notice[:360])

        self.task('Загрузка страницы Genius…' if url else 'Поиск релиза…', work, done)

    def candidate_dialog(self, track: Track, candidates: list[Candidate]) -> None:
        provider = candidates[0].provider
        dialog = self.dialog(f'Результаты {provider}', '980x450')
        frame = ttk.Frame(dialog, padding=12)
        frame.pack(fill='both', expand=True)
        ttk.Label(frame, text=f'Выбранный файл: {track.source.name}', wraplength=940).pack(anchor='w', pady=(0, 6))
        grid = ttk.Frame(frame)
        grid.pack(fill='both', expand=True)
        cols = ('title', 'artist', 'album', 'album_artist', 'edition', 'position')
        tree = ttk.Treeview(grid, columns=cols, selectmode='browse', show='headings')
        for key, label, width in zip(cols, ('Title', 'Artist', 'Album', 'Album Artist', 'Издание', 'Диск / трек'),
                                     (170, 140, 180, 146, 120, 100)):
            tree.heading(key, text=label, anchor='w')
            tree.column(key, width=width)
        self.scrolling_table(grid, tree)
        for index, candidate in enumerate(candidates):
            tags = candidate.tags
            edition = ' '.join(filter(None, (candidate.date, candidate.country))) or '—'
            position = ' / '.join(filter(None, (str(candidate.disc or ''), tags['track']))) or '—'
            tree.insert('', 'end', iid=str(index), values=(tags['title'], tags['artist'], tags['album'],
                        tags['album_artist'], edition, position))

        def select_candidate() -> Candidate | None:
            selected = tree.selection()
            return candidates[int(selected[0])] if selected else None

        def open_link() -> None:
            candidate = select_candidate()
            if candidate:
                webbrowser.open(candidate.url)

        def use_candidate() -> None:
            candidate = select_candidate()
            if not candidate:
                return
            dialog.destroy()
            catalog = self.online if candidate.provider == 'MusicBrainz' else self.genius

            def done(note):
                track.note = note
                self.fill_table()
                self.show_track()
                missing = ', '.join(track.missing())
                status = f'Осталось заполнить: {missing}' if missing else 'Данные релиза заполнены.'
                self.status.set(note or status)

            self.task('Загрузка данных выбранного результата…', lambda report: catalog.apply(track, candidate), done)

        actions = ttk.Frame(frame)
        actions.pack(fill='x', pady=(8, 0))
        self.button(actions, 'Применить к треку', use_candidate, primary=True)
        self.button(actions, f'Открыть в {provider}', open_link)
        self.button(actions, 'Закрыть', dialog.destroy)

    def open_stage(self) -> None:
        dialog = self.dialog('Резервные копии', '570x170')
        frame = ttk.Frame(dialog, padding=16)
        frame.pack(fill='both', expand=True)
        ttk.Label(frame, text=str(STAGING), style='Soft.TLabel', wraplength=530).pack(anchor='w', pady=(0, 12))
        actions = ttk.Frame(frame)
        actions.pack(fill='x')

        def reveal():
            path = self.last_batch or STAGING
            if hasattr(os, 'startfile'):
                os.startfile(path)
            else:
                webbrowser.open(path.as_uri())

        def load():
            dialog.destroy()
            self.load_stage()

        self.button(actions, 'Открыть папку', reveal)
        load_button = self.button(actions, 'Загрузить партию…', load)
        if self.collection is None:
            load_button.state(['disabled'])

    def load_stage(self) -> None:
        selected = filedialog.askdirectory(parent=self.root, title='Выберите партию резервных копий', initialdir=STAGING)
        if not selected:
            return
        batch = Path(selected).resolve()
        if batch.parent != STAGING or not re.fullmatch(r'\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-[0-9a-f]{8}', batch.name):
            messagebox.showerror('Резервные копии', 'Выберите папку партии внутри temp_music.', parent=self.root)
            return
        audio = self.audio()
        if not audio:
            return
        collection = self.collection

        def work(report):
            restored = []
            for album in batch.glob('*/*'):
                if not album.is_dir() or album.resolve() != album:
                    continue
                for path in sorted(album.iterdir()):
                    if path.suffix.lower() not in FORMATS or not path.is_file() or path.resolve() != path:
                        continue
                    report(f'Проверка резервной копии · {path.name}')
                    track = audio.inspect(path, collection)
                    from_tags = all(track.provenance.get(key) == 'Тег файла' or
                                    (key == 'track' and track.provenance.get(key) == 'Один трек по тегам')
                                    for key in FIELDS if track.tags.get(key))
                    if not track.error and not track.missing() and track.cover.stream is not None and from_tags:
                        track.staged = Staged(path, path.relative_to(batch), collection, track.stamp)
                    restored.append(track)
            return restored

        def done(restored):
            self.safe.set(True)
            self.last_batch = batch
            self.tracks = restored
            self.replacements.clear()
            self.selection = restored[:1]
            self.fill_table()
            self.show_track()
            self.status.set(f'Партия загружена · {batch.name}' if restored else 'В партии нет аудиофайлов.')

        self.task('Открытие резервной партии…', work, done)

    def prepare(self):
        self.apply_fields()
        self.fill_table()
        entries = [(track, entry) for track, entry in self.plan.items() if not entry.issue
                   and not ready_staged(track, entry, self.collection)]
        if entries:
            self.copy_entries(entries, preparing=True, safe=True)
        else:
            self.status.set('Новых треков для подготовки нет. Проверьте статусы в списке.')

    def import_files(self):
        self.apply_fields()
        self.fill_table()
        self.show_track()
        safe = self.safe.get()
        entries = [(track, entry) for track, entry in self.plan.items() if not entry.issue and (
            not safe or ready_staged(track, entry, self.collection))]
        overwrites = sum(entry.overwrite for _, entry in entries)
        summary = f'Будет скопировано треков: {len(entries)}'
        if overwrites:
            summary += f'\nБудет перезаписано файлов в коллекции: {overwrites}'
        if not entries:
            self.status.set('Готовых треков для импорта нет. Проверьте статусы в списке.')
            return
        if messagebox.askyesno('Импорт в коллекцию', f'{summary}\n\n{self.collection}',
                                           default='no', parent=self.root):
            self.copy_entries(entries, preparing=False, safe=safe)

    def copy_entries(self, entries, preparing: bool, safe: bool):
        audio = self.audio()
        if not audio:
            return
        collection = self.collection

        def work(report):
            batch = staging_folder() if preparing else None
            failed = []
            for index, (track, entry) in enumerate(entries, 1):
                report(f'Копирование {index} из {len(entries)} · {track.source.name}')
                try:
                    if preparing:
                        stage(track, entry, collection, batch, audio)
                    else:
                        import_track(track, entry, collection, audio, safe)
                except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                    failed.append(f'{track.source.name}\n{error}')
            return batch, len(entries) - len(failed), failed

        def done(result):
            batch, count, failed = result
            if batch:
                self.last_batch = batch
            self.fill_table()
            self.show_track()
            verb = 'Подготовлено' if preparing else 'Импортировано'
            self.status.set(f'{verb}: {count}   ·   Ошибок: {len(failed)}' + (f'   ·   {batch.name}' if batch else ''))
            if failed:
                self.details('Файлы с ошибками', failed)

        self.task('Подготовка…' if preparing else 'Импорт…', work, done)


class BulkDialog:
    def __init__(self, window: Window):
        self.window = window
        self.dialog = window.dialog('Массовая правка', '790x560')
        self.dialog.minsize(630, 510)
        self.form = ttk.Frame(self.dialog, padding=16)
        self.form.pack(fill='both', expand=True)
        self.mode = ''
        self.only_selected = tk.BooleanVar()
        scope = ttk.Checkbutton(self.form, variable=self.only_selected, command=self.setup,
                                text=f'Только выделенные треки ({len(window.selection)} из {len(window.tracks)})')
        scope.pack(anchor='w')
        if not window.selection:
            scope.state(['disabled'])
        modes = ttk.Frame(self.form)
        modes.pack(anchor='w', pady=10)
        self.buttons = {}
        for key, caption in [('genre', 'Похожие жанры'), ('rename', 'Переименовать жанр'), ('artist', 'Исполнители')]:
            self.buttons[key] = window.button(modes, caption, lambda value=key: self.setup(value))
        self.hint = ttk.Label(self.form, text='Выберите действие. Проверка охватывает текущий список без повторного чтения файлов.',
                              style='Soft.TLabel', wraplength=590)
        self.hint.pack(anchor='w')
        self.body = ttk.Frame(self.form)
        self.body.pack(fill='both', expand=True, pady=(8, 0))

    def setup(self, mode=None):
        self.mode = mode or self.mode
        if not self.mode:
            return
        for key, button in self.buttons.items():
            button.configure(style='Primary.TButton' if key == self.mode else 'TButton')
        for child in self.body.winfo_children():
            child.destroy()
        self.tracks = self.window.selection if self.only_selected.get() else self.window.tracks
        self.field = 'artist' if self.mode == 'artist' else 'genre'
        self.counts = tag_counts(self.tracks, self.field)
        if not self.counts:
            self.hint.configure(text='В этом списке нет доступных для правки значений.')
            return
        values = sorted(self.counts, key=str.casefold)
        self.name = tk.StringVar()
        if self.mode == 'rename':
            self.hint.configure(text='Укажите точное написание с учётом регистра. Другие жанры в том же теге сохранятся.')
            ttk.Label(self.body, text='Исходный жанр').pack(anchor='w')
            self.original = ttk.Combobox(self.body, values=values)
            self.original.pack(fill='x', pady=(3, 10))
            self.original.focus_set()
        else:
            self.hint.configure(text='Проверьте варианты Artist. Исполнитель альбома и папки останутся прежними.'
                                if self.field == 'artist' else 'Выберите группу и отметьте варианты жанра для замены.')
            self.groups = suggested_groups(self.counts, self.field)
            labels = [f'{i} / {len(self.groups)}   ·   {"  /  ".join(group)}' for i, group in enumerate(self.groups, 1)]
            self.group = ttk.Combobox(self.body, values=labels, state='readonly')
            self.group.pack(fill='x')
            self.group.bind('<<ComboboxSelected>>', self.select_group)
            ttk.Label(self.body, text='Щёлкните по варианту, чтобы включить или исключить его.', style='Soft.TLabel').pack(
                anchor='w', pady=(8, 3))
            frame = ttk.Frame(self.body)
            frame.pack(fill='both', expand=True)
            self.members = tk.Listbox(frame, selectmode='multiple', exportselection=False, height=4, bg=PANEL, fg=TEXT,
                                      selectbackground=ACCENT, selectforeground=INK, relief='flat')
            scrollbar = ttk.Scrollbar(frame, command=self.members.yview)
            self.members.configure(yscrollcommand=scrollbar.set)
            scrollbar.pack(side='right', fill='y')
            self.members.pack(fill='both', expand=True)
            add = ttk.Frame(self.body)
            add.pack(fill='x', pady=6)
            self.extra = ttk.Combobox(add, values=values)
            self.extra.bind('<Return>', lambda _event: self.add_member())
            self.extra.pack(side='left', fill='x', expand=True, padx=(0, 6))
            self.window.button(add, 'Добавить вариант', self.add_member)
            if labels:
                self.group.current(0)
            else:
                self.group.set('Групп не найдено. Выберите варианты вручную.')
                self.group.state(['disabled'])
            self.select_group()
        ttk.Label(self.body, text='Новое название').pack(anchor='w')
        ttk.Entry(self.body, textvariable=self.name).pack(fill='x', pady=4)
        actions = ttk.Frame(self.body)
        actions.pack(anchor='w', pady=(6, 0))
        self.window.button(actions, 'Показать изменения', self.preview, primary=True)
        self.window.button(actions, 'Отмена', self.dialog.destroy)

    def select_group(self, _event=None):
        self.variants = self.groups[self.group.current()].copy() if self.groups else []
        self.members.delete(0, 'end')
        for value in self.variants:
            self.members.insert('end', f'  {value}   ·   {self.counts[value]}')
        self.members.selection_set(0, 'end')
        self.name.set(self.variants[0] if self.variants else '')
        self.extra.set('')

    def add_member(self):
        value = self.extra.get().strip()
        if value not in self.counts:
            messagebox.showinfo('Массовая правка', 'Выберите значение из текущего списка.', parent=self.dialog)
            return
        if value not in self.variants:
            self.variants.append(value)
            self.members.insert('end', f'  {value}   ·   {self.counts[value]}')
        index = self.variants.index(value)
        self.members.selection_set(index)
        self.members.see(index)
        self.extra.set('')

    def preview(self):
        selected = ({self.original.get().strip()} if self.mode == 'rename'
                    else {self.variants[i] for i in self.members.curselection()})
        try:
            changes = preview_changes(self.tracks, self.field, selected, self.name.get())
            if not changes:
                raise ValueError('Нет треков для изменения. Проверьте написание и новое название.')
        except ValueError as error:
            messagebox.showinfo('Массовая правка', str(error), parent=self.dialog)
            return
        self.form.pack_forget()
        review = ttk.Frame(self.dialog, padding=16)
        review.pack(fill='both', expand=True)
        ttk.Label(review, text=f'Подтвердить изменения?   ·   {FIELDS[self.field]}   ·   Треков {len(changes)}',
                  style='Accent.TLabel').pack(anchor='w')
        grid = ttk.Frame(review)
        grid.pack(fill='both', expand=True, pady=10)
        table = ttk.Treeview(grid, columns=('title', 'before', 'after', 'path'), show='headings')
        for key, label in zip(table['columns'], ('Трек', 'Было', 'Станет', 'Исходный путь')):
            table.heading(key, text=label, anchor='w')
            table.column(key, width=170, minwidth=120)
        self.window.scrolling_table(grid, table)
        for c in changes:
            table.insert('', 'end', values=(c.track.tags.get('title') or c.track.source.name, c.before, c.after, str(c.track.source)))
        ttk.Label(review, text='Изменятся только теги в списке. Подготовленные копии этих треков нужно будет создать заново.',
                  style='Soft.TLabel', wraplength=590).pack(anchor='w')

        def back():
            review.destroy()
            self.form.pack(fill='both', expand=True)

        def confirm():
            try:
                apply_changes(changes)
            except ValueError as error:
                messagebox.showerror('Массовая правка', str(error), parent=self.dialog)
                self.dialog.destroy()
                return
            self.dialog.destroy()
            self.window.fill_table()
            self.window.show_track()
            self.window.status.set(f'Обновлено треков · {len(changes)}. Для записи изменений импортируйте копии.')

        actions = ttk.Frame(review)
        actions.pack(anchor='w', pady=(8, 0))
        self.window.button(actions, 'Нет, вернуться', back)
        self.window.button(actions, 'Да, применить', confirm, primary=True)


def main() -> None:
    root = tk.Tk()
    Window(root)
    root.mainloop()
