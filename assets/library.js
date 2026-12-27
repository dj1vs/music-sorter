// One snapshot for the current source folders. Count encoded bytes, including
// delimiters, before appending. A large library simply gets a partial index.
export const INDEX_LIMIT = 16_000_000;
const ENTRY_LIMIT = 16_384;
const encoder = new TextEncoder();

export class TagIndex {
  constructor(bytes) {
    this.previous = new Map();
    this.lines = [];
    this.size = 0;
    this.hits = 0;
    this.added = false;
    if (bytes instanceof Uint8Array && bytes.byteLength <= INDEX_LIMIT) {
      try {
        for (const line of new TextDecoder().decode(bytes).split('\n')) {
          if (!line) continue;
          const [key, data] = JSON.parse(line);
          this.previous.set(key, data);
        }
      } catch { this.previous.clear(); }
    }
  }

  get changed() {
    return this.added || this.previous.size > 0;
  }

  async lookup(source, stamp, read) {
    if (source.rootIndex == null || source.reserve) return read();
    const key = JSON.stringify([source.rootIndex, ...source.parts, stamp]);
    const cached = this.previous.get(key);
    if (cached) this.hits++;
    const data = cached ?? await read();
    if (this.size >= INDEX_LIMIT) return data;
    const line = JSON.stringify([key, data]) + '\n';
    if (line.length > ENTRY_LIMIT) return data;
    const length = encoder.encode(line).byteLength;
    if (length <= ENTRY_LIMIT && this.size + length <= INDEX_LIMIT) {
      this.size += length;
      this.lines.push(line);
      if (cached) this.previous.delete(key);
      else this.added = true;
    }
    return data;
  }

  encode() {
    return encoder.encode(this.lines.join(''));
  }
}

// Directory handles need structured cloning. Keep them separate from the
// optional index so restoring a folder never needs to load its metadata.
export async function openLibrary() {
  const name = 'music-sorter:' + new URL('../', import.meta.url).pathname;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('library');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.onversionchange = () => db.close();

  function transaction(mode, work) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('library', mode);
      tx.onabort = () => reject(tx.error);
      const request = work(tx.objectStore('library'));
      tx.oncomplete = () => resolve(request?.result);
    });
  }

  const get = key => transaction('readonly', store => store.get(key));
  return {
    get,
    saveCollection: handle => transaction('readwrite', store =>
      handle ? store.put(handle, 'collection') : store.delete('collection')),
    async saveSources(folders) {
      const id = crypto.randomUUID();
      await transaction('readwrite', store => {
        if (folders.length) store.put({ id, folders }, 'sources');
        else store.delete('sources');
        store.delete('index');
      });
      return id;
    },
    async loadIndex(id) {
      const saved = await get('index');
      return new TagIndex(saved?.id === id ? saved.bytes : null);
    },
    saveIndex(id, bytes) {
      return transaction('readwrite', store => {
        // A different tab may have removed or replaced the folders mid-scan.
        const sources = store.get('sources');
        sources.onsuccess = () => {
          if (sources.result?.id !== id) return;
          if (bytes.byteLength && bytes.byteLength <= INDEX_LIMIT) store.put({ id, bytes }, 'index');
          else store.delete('index');
        };
      });
    },
  };
}
