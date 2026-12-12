import { openDB, type IDBPDatabase } from 'idb';

export const STORES = ['cards', 'notes', 'notetypes', 'decks', 'configs', 'revlog', 'media', 'meta', 'events'] as const;
export type StoreName = (typeof STORES)[number];

export interface Persistence {
  loadAll(): Promise<Record<StoreName, unknown[]>>;
  write(puts: Map<StoreName, Map<IDBValidKey, unknown>>, dels: Map<StoreName, Set<IDBValidKey>>): Promise<void>;
  /** Atomically clears every store and replaces it with the supplied rows. */
  replaceAll(puts: Map<StoreName, Map<IDBValidKey, unknown>>): Promise<void>;
  clear(): Promise<void>;
  /**
   * Releases the underlying connection. A closed persistence must not be
   * reused; the account session creates a fresh one per account (issue #33).
   */
  close?(): Promise<void>;
}

export class IdbPersistence implements Persistence {
  private db: Promise<IDBPDatabase> | null = null;
  /**
   * Set only by an explicit close() (account teardown). A closed
   * persistence must never reopen: after sign-out, a late flush from the
   * old session must fail rather than resurrect the account's database
   * connection. A connection the browser closed underneath us (version
   * change in another tab, WebKit suspension, storage pressure) is the
   * opposite case: the session is still live and the next operation
   * reopens instead of failing every save until reload (issue #152).
   */
  private closed = false;

  constructor(private name = 'anki-web') {}

  private open(): Promise<IDBPDatabase> {
    if (!this.db) {
      const opening = openDB(this.name, 2, {
        upgrade(db, oldVersion) {
          if (oldVersion < 1) {
            for (const s of STORES) {
              if (s === 'events') continue;
              if (s === 'media') db.createObjectStore(s, { keyPath: 'name' });
              else if (s === 'meta') db.createObjectStore(s, { keyPath: 'key' });
              else db.createObjectStore(s, { keyPath: 'id' });
            }
          }
          if (oldVersion < 2) db.createObjectStore('events', { keyPath: 'eventId' });
        },
        // Another tab wants a newer version (or a delete): close this
        // connection so it is not blocked, and drop the cached promise so
        // the next operation reopens at the then-current version.
        blocking: () => {
          if (this.db === opening) this.db = null;
          void opening.then((db) => db.close()).catch(() => {});
        },
        // The browser terminated the connection abnormally; the next
        // operation must reopen rather than reuse the dead connection.
        terminated: () => {
          if (this.db === opening) this.db = null;
        },
      });
      this.db = opening;
      // A failed open must not be cached forever either.
      opening.catch(() => {
        if (this.db === opening) this.db = null;
      });
    }
    return this.db;
  }

  /**
   * Runs `op` against the current connection. If the connection turns out
   * to be closing/closed underneath us (InvalidStateError: "The database
   * connection is closing"), the operation never started, so reopening and
   * retrying once is safe — puts/deletes by key are idempotent, and a
   * transaction that failed to be created wrote nothing. Any other error,
   * and any error after an explicit close(), propagates unchanged so real
   * save failures still surface to the user.
   */
  private async withDb<T>(op: (db: IDBPDatabase) => Promise<T>): Promise<T> {
    if (this.closed) throw new DOMException('The database connection is closing.', 'InvalidStateError');
    const opening = this.open();
    try {
      return await op(await opening);
    } catch (e) {
      if (this.closed || (e as { name?: unknown } | null)?.name !== 'InvalidStateError') throw e;
      if (this.db === opening) this.db = null;
      return op(await this.open());
    }
  }

  async loadAll() {
    return this.withDb(async (db) => {
      const out = {} as Record<StoreName, unknown[]>;
      // Media blobs are loaded lazily.
      for (const s of STORES) out[s] = s === 'media' ? [] : await db.getAll(s);
      return out;
    });
  }

  async getMedia(name: string): Promise<Blob | undefined> {
    return this.withDb(async (db) => {
      const rec = (await db.get('media', name)) as { name: string; data: Blob } | undefined;
      return rec?.data;
    });
  }

  async mediaNames(): Promise<string[]> {
    return this.withDb(async (db) => (await db.getAllKeys('media')) as string[]);
  }

  async write(puts: Map<StoreName, Map<IDBValidKey, unknown>>, dels: Map<StoreName, Set<IDBValidKey>>) {
    const names = new Set<StoreName>([...puts.keys(), ...dels.keys()]);
    if (!names.size) return;
    await this.withDb(async (db) => {
      const tx = db.transaction([...names], 'readwrite');
      for (const [store, map] of puts) for (const v of map.values()) void tx.objectStore(store).put(v);
      for (const [store, keys] of dels) for (const k of keys) void tx.objectStore(store).delete(k);
      await tx.done;
    });
  }

  async replaceAll(puts: Map<StoreName, Map<IDBValidKey, unknown>>) {
    await this.withDb(async (db) => {
      const tx = db.transaction([...STORES], 'readwrite');
      for (const s of STORES) {
        const store = tx.objectStore(s);
        void store.clear();
        for (const value of puts.get(s)?.values() ?? []) void store.put(value);
      }
      // IndexedDB commits the clears and replacement rows together. If any
      // write fails, the transaction aborts and the previous collection stays.
      await tx.done;
    });
  }

  async clear() {
    await this.withDb(async (db) => {
      const tx = db.transaction([...STORES], 'readwrite');
      for (const s of STORES) void tx.objectStore(s).clear();
      await tx.done;
    });
  }

  async close() {
    this.closed = true;
    const opening = this.db;
    this.db = null;
    if (!opening) return;
    const db = await opening;
    db.close();
  }
}

/** In-memory persistence for tests and staged collection replacement. */
export class MemoryPersistence implements Persistence {
  data = new Map<StoreName, Map<IDBValidKey, unknown>>();
  constructor(private cloneOnWrite = true) {}
  async loadAll() {
    const out = {} as Record<StoreName, unknown[]>;
    for (const s of STORES) out[s] = [...(this.data.get(s)?.values() ?? [])];
    return out;
  }
  async getMedia(name: string): Promise<Blob | undefined> {
    const rec = this.data.get('media')?.get(name) as { name: string; data: Blob } | undefined;
    return rec?.data;
  }
  async mediaNames(): Promise<string[]> {
    return [...(this.data.get('media')?.keys() ?? [])] as string[];
  }
  async write(puts: Map<StoreName, Map<IDBValidKey, unknown>>, dels: Map<StoreName, Set<IDBValidKey>>) {
    for (const [s, m] of puts) {
      if (!this.data.has(s)) this.data.set(s, new Map());
      for (const [k, v] of m) this.data.get(s)!.set(k, this.cloneOnWrite ? structuredClone(v) : v);
    }
    for (const [s, keys] of dels) for (const k of keys) this.data.get(s)?.delete(k);
  }
  async replaceAll(puts: Map<StoreName, Map<IDBValidKey, unknown>>) {
    const next = new Map<StoreName, Map<IDBValidKey, unknown>>();
    for (const s of STORES) {
      const values = puts.get(s) ?? new Map<IDBValidKey, unknown>();
      next.set(
        s,
        new Map([...values].map(([key, value]) => [key, this.cloneOnWrite ? structuredClone(value) : value])),
      );
    }
    // Swap only after every row has been cloned successfully.
    this.data = next;
  }
  async clear() {
    this.data.clear();
  }
}
