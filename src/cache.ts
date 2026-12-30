/**
 * API responses kept in the browser (IndexedDB: a repository's issues are too big for localStorage), for two things:
 *  - opening the app shows the last known data at once, then checks for changes;
 *  - several open tabs share one answer, so each poll reaches GitHub once and not once per tab.
 * Only a convenience: without IndexedDB (or when it fails) everything is simply asked again.
 */
export interface Cached<T> { value: T; at: number }
/** Where entries live. The time is stored apart from the value, so "nothing changed" doesn't write megabytes again. */
export interface CacheStore {
  get(key: string): Promise<Cached<unknown> | null>;
  put(key: string, value: unknown, at: number): Promise<void>;
  touch(key: string, at: number): Promise<void>;
  drop(key: string): Promise<void>;
}

/** Raise this when the shape of an API response changes: older entries are then deleted. */
const VERSION = 4;
const KEEP_MS = 7 * 86_400_000;

export class ApiCache {
  constructor(private store: CacheStore | null, private now = () => Date.now()) {}

  /** The entry, if there is one no older than `maxAge`. */
  async get<T>(key: string, maxAge = KEEP_MS): Promise<Cached<T> | null> {
    const e = await this.store?.get(key).catch(() => null);
    const age = e ? this.now() - e.at : Infinity;
    return e && age >= 0 && age <= maxAge ? (e as Cached<T>) : null;
  }
  async put(key: string, value: unknown) { await this.store?.put(key, value, this.now()).catch(() => undefined); }
  /** The value was checked just now and is unchanged. */
  async touch(key: string) { await this.store?.touch(key, this.now()).catch(() => undefined); }
  async drop(key: string) { await this.store?.drop(key).catch(() => undefined); }

  /** Another tab's recent answer, or a new one. */
  async shared<T>(key: string, maxAge: number, ask: () => Promise<T>): Promise<T> {
    const hit = await this.get<T>(key, maxAge);
    if (hit) return hit.value;
    const value = await ask();
    void this.put(key, value);
    return value;
  }
}

function browserStore(): CacheStore | null {
  if (typeof indexedDB === 'undefined') return null;
  let opening: Promise<IDBDatabase> | null = null;
  const open = () => (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open('mission-control', VERSION);
    r.onupgradeneeded = () => {
      for (const n of [...r.result.objectStoreNames]) r.result.deleteObjectStore(n);
      r.result.createObjectStore('value'); r.result.createObjectStore('at');
    };
    r.onsuccess = () => {
      const db = r.result;
      // Let a newer version of the app, open in another tab, upgrade the database.
      db.onversionchange = () => { db.close(); opening = null; };
      resolve(db); void prune(db);
    };
    r.onerror = () => reject(r.error);
    // Another tab still holds an older version: don't wait for it, work without the cache.
    r.onblocked = () => reject(new Error('blocked'));
  }));
  const write = async (f: (value: IDBObjectStore, at: IDBObjectStore) => void) => {
    const tx = (await open()).transaction(['value', 'at'], 'readwrite');
    f(tx.objectStore('value'), tx.objectStore('at'));
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error); });
  };
  return {
    async get(key) {
      const tx = (await open()).transaction(['value', 'at']);
      const [value, at] = await Promise.all([ask(tx.objectStore('value').get(key)), ask(tx.objectStore('at').get(key))]);
      return value === undefined || typeof at !== 'number' ? null : { value, at };
    },
    put: (key, v, t) => write((value, at) => { value.put(v, key); at.put(t, key); }),
    touch: (key, t) => write((_, at) => { at.put(t, key); }),
    drop: (key) => write((value, at) => { value.delete(key); at.delete(key); }),
  };
}
const ask = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

/** Delete what hasn't been used for a week, so private data doesn't stay behind in a browser that stopped using the app. */
async function prune(db: IDBDatabase) {
  const tx = db.transaction(['value', 'at'], 'readwrite');
  const req = tx.objectStore('at').openCursor();
  req.onsuccess = () => {
    const c = req.result;
    if (!c) return;
    if (Date.now() - (c.value as number) > KEEP_MS) { tx.objectStore('value').delete(c.key); c.delete(); }
    c.continue();
  };
}

export const cache = new ApiCache(browserStore());
export const cacheKey = { repo: (repo: string) => `repo:${repo}`, orchestrator: (repo: string) => `orchestrator:${repo}`, speed: (repo: string) => `speed:${repo}` };
