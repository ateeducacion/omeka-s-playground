import {
  hydrateUpdateFileOps,
  journalFSEvents,
  normalizeFilesystemOperations,
  replayFSJournal,
} from "@php-wasm/fs-journal";
import { __private__dont__use } from "@php-wasm/universal";

// Persist Omeka's mutable state (SQLite DB, uploads, config under /persist) to
// IndexedDB via @php-wasm/fs-journal, keyed by scopeId, so it survives reloads
// within the tab session (scopeId is sessionStorage-based — same durability as
// the nextcloud/facturascripts playgrounds). The bootstrap install gate
// (`$status->isInstalled()`) then finds the persisted DB and skips re-install.
// OPcache is intentionally NOT journaled (measured no boot benefit; large cache).
const PERSIST_DB_PREFIX = "omeka-fs-journal";
const DB_VERSION = 1;
const STORE_NAME = "ops";
const FLUSH_DELAY_MS = 1500;

function pathMatchesPrefix(path, pathPrefix) {
  if (!pathPrefix) return true;
  const normalizedPrefix = String(pathPrefix).replace(/\/$/u, "");
  return path === normalizedPrefix || path.startsWith(`${normalizedPrefix}/`);
}

export function operationTouchesPathPrefix(operation, pathPrefix) {
  if (pathMatchesPrefix(operation?.path || "", pathPrefix)) {
    return true;
  }
  return (
    operation?.operation === "RENAME" &&
    pathMatchesPrefix(operation.toPath || "", pathPrefix)
  );
}

async function openDb(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// The saved ops in the order of the journal, each with its key in the store.
async function loadOps(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const values = store.getAll();
    const keys = store.getAllKeys();
    tx.oncomplete = () =>
      resolve(
        (values.result || []).map((op, i) => ({ op, key: keys.result[i] })),
      );
    tx.onabort = () => reject(tx.error);
  });
}

// All or nothing: a site never has one part of a flush. Keys grow, so what is
// added goes after what is kept. Resolves to the keys of the added ops.
async function updateOps(db, removedKeys, addedOps) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    for (const key of removedKeys) store.delete(key);
    const requests = addedOps.map((op) => store.add(op));
    tx.oncomplete = () => resolve(requests.map((request) => request.result));
    // Every failure ends here. A full disk does not even send an error event.
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * What the store has, without the contents of the files: a site can take
 * hundreds of MB, and a flush only needs to know which files are there.
 *
 * @param {IDBDatabase} db - Database of the scope.
 * @param {{op: object, key: number}[]} saved - Result of loadOps().
 */
function createSavedOps(db, saved = []) {
  const withoutData = ({ data: _, ...op }) => op;
  let keys = new Map(saved.map(({ op, key }) => [withoutData(op), key]));

  return {
    list: () => [...keys.keys()],
    // `ops` is the whole journal. The ones of list() are already in the store.
    async replace(ops) {
      const kept = new Set(ops.filter((op) => keys.has(op)));
      const added = ops.filter((op) => !kept.has(op));
      const removedKeys = [...keys].flatMap(([op, key]) =>
        kept.has(op) ? [] : [key],
      );
      const addedKeys = await updateOps(db, removedKeys, added);
      keys = new Map([
        ...[...kept].map((op) => [op, keys.get(op)]),
        ...added.map((op, i) => [withoutData(op), addedKeys[i]]),
      ]);
    },
  };
}

async function clearDb(name) {
  const db = await openDb(name);
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

// Collapse the raw journal ops, THEN hydrate only the survivors — the canonical
// fs-journal order (WordPress Playground's hydrate-fs-writes middleware does
// `hydrateUpdateFileOps(php, normalizeFilesystemOperations(ops))`). Hydrating the
// raw, un-collapsed list reads every write's content into memory: a heavy install
// rewrites the multi-MB SQLite DB hundreds of times within one flush window, so
// hydrating each one OOMs ("Array buffer allocation failed"). Normalizing first
// collapses the repeated same-path writes (and folds write-temp + rename) so each
// changed file is read exactly once.
export async function collapseAndHydrate(rawPhp, ops) {
  return hydrateUpdateFileOps(rawPhp, normalizeFilesystemOperations(ops));
}

function estimateWriteBytes(rawPhp, ops, getFileSize) {
  const resolveFileSize =
    getFileSize ||
    ((path) => rawPhp[__private__dont__use].FS.stat(path).size || 0);
  let estimatedBytes = 0;
  for (const op of ops) {
    if (op.operation !== "WRITE") continue;
    estimatedBytes += Number(resolveFileSize(op.path)) || 0;
  }
  return estimatedBytes;
}

export async function flushPendingOps({
  rawPhp,
  pendingOps,
  loadPersistedOps,
  replacePersistedOps,
  shouldFlush = () => true,
  maxBytes = Number.POSITIVE_INFINITY,
  getFileSize = null,
}) {
  const selectedOps = [];
  const remainingOps = [];
  for (const op of pendingOps) {
    if (shouldFlush(op)) {
      selectedOps.push(op);
    } else {
      remainingOps.push(op);
    }
  }

  if (selectedOps.length === 0) {
    return {
      ok: true,
      flushedOps: 0,
      hydratedBytes: 0,
      estimatedBytes: 0,
    };
  }

  pendingOps.splice(0, pendingOps.length, ...remainingOps);
  const normalizedOps = normalizeFilesystemOperations(selectedOps);

  let estimatedBytes = 0;
  try {
    // What did not change comes back as the same object. The rest is what this
    // flush has to read and save, with the files that only changed their name.
    const savedOps = await loadPersistedOps();
    const isSaved = new Set(savedOps);
    const merged = normalizeFilesystemOperations([
      ...savedOps,
      ...normalizedOps,
    ]);
    const changed = merged.filter((op) => !isSaved.has(op));

    if (Number.isFinite(maxBytes)) {
      estimatedBytes = estimateWriteBytes(rawPhp, changed, getFileSize);
      if (estimatedBytes > maxBytes) {
        pendingOps.unshift(...selectedOps);
        return {
          ok: false,
          reason: "size-limit",
          flushedOps: 0,
          hydratedBytes: 0,
          estimatedBytes,
        };
      }
    }

    await hydrateUpdateFileOps(rawPhp, changed);
    // It only logs the files that it cannot read. Their records would replace
    // good ones with nothing, so try again later. A file that is gone is fine.
    const unread = changed.find(
      (op) =>
        op.operation === "WRITE" && !op.data && rawPhp.fileExists(op.path),
    );
    if (unread) throw new Error(`Could not read ${unread.path}`);
    await replacePersistedOps(merged);
    const hydratedBytes = changed.reduce(
      (sum, op) =>
        sum + (op.operation === "WRITE" ? op.data?.byteLength || 0 : 0),
      0,
    );
    return {
      ok: true,
      flushedOps: normalizedOps.length,
      hydratedBytes,
      estimatedBytes,
    };
  } catch (error) {
    pendingOps.unshift(...selectedOps);
    return {
      ok: false,
      reason: "flush-failed",
      error,
      flushedOps: 0,
      hydratedBytes: 0,
      estimatedBytes,
    };
  }
}

export function createJournalFlusher(
  rawPhp,
  persistDb,
  pendingOps,
  saved = [],
) {
  const savedOps = createSavedOps(persistDb, saved);
  let flushTimer = null;
  let flushQueue = Promise.resolve();

  const enqueueFlush = (options = {}) => {
    const run = flushQueue.then(() =>
      flushPendingOps({
        rawPhp,
        pendingOps,
        loadPersistedOps: async () => savedOps.list(),
        replacePersistedOps: (ops) => savedOps.replace(ops),
        ...options,
      }),
    );
    flushQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const scheduleFlush = () => {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(async () => {
      flushTimer = null;
      await enqueueFlush();
    }, FLUSH_DELAY_MS);
  };

  const flushNow = async ({ pathPrefix = null, maxBytes } = {}) => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    // A debounced flush may already be mid-transaction with the ops it drained
    // from pendingOps; returning before it commits would let a caller tear the
    // worker down (runtime restart) and abort that IndexedDB transaction.
    await flushQueue;

    const shouldFlush = pathPrefix
      ? (op) => operationTouchesPathPrefix(op, pathPrefix)
      : () => true;
    const aggregate = {
      ok: true,
      flushedOps: 0,
      hydratedBytes: 0,
      estimatedBytes: 0,
    };

    while (pendingOps.some(shouldFlush)) {
      const result = await enqueueFlush({ shouldFlush, maxBytes });
      aggregate.flushedOps += result.flushedOps || 0;
      aggregate.hydratedBytes += result.hydratedBytes || 0;
      aggregate.estimatedBytes += result.estimatedBytes || 0;
      if (!result.ok) {
        return { ...aggregate, ...result, ok: false };
      }
    }

    return aggregate;
  };

  return { flushNow, scheduleFlush };
}

export async function clearJournal(scopeId) {
  await clearDb(`${PERSIST_DB_PREFIX}:${scopeId}`);
}

/**
 * Replay the journal, tolerating ops that can't be applied to a fresh FS so a
 * single bad op never bricks the reload. This happens because Omeka writes media
 * in an isolated CLI runtime (cli-runtime.js) whose creates aren't journaled,
 * while the user's later delete (in the main runtime) is — leaving a dangling
 * unlink. Fast path replays the whole batch; on any failure, replay op-by-op and
 * skip the ones that throw (a failed unlink just means the file is already gone,
 * which is the intended end state).
 */
function replayResilient(rawPhp, ops) {
  if (!ops || ops.length === 0) return;
  try {
    replayFSJournal(rawPhp, ops);
  } catch {
    for (const op of ops) {
      try {
        replayFSJournal(rawPhp, [op]);
      } catch {
        // Skip un-appliable op.
      }
    }
  }
}

/**
 * Replay the persisted /persist journal onto the fresh PHP instance, then start
 * journaling new changes back to IndexedDB (debounced). Must run before the app
 * bootstraps so the install gate sees the restored database.
 */
export async function initFsPersistence(rawPhp, scopeId) {
  const persistDb = await openDb(`${PERSIST_DB_PREFIX}:${scopeId}`);
  const pendingPersistOps = [];
  const saved = await loadOps(persistDb);
  const flusher = createJournalFlusher(
    rawPhp,
    persistDb,
    pendingPersistOps,
    saved,
  );

  // Journal /persist — mutable app data (DB, uploads, config). Skip ephemeral
  // SQLite temp files: they are created and deleted within a single transaction
  // and cause hydration failures if journaled.
  journalFSEvents(rawPhp, "/persist", (op) => {
    if (/\.(sqlite-journal|sqlite-wal|sqlite-shm)$/.test(op.path || "")) return;
    pendingPersistOps.push(op);
    flusher.scheduleFlush();
  });

  replayResilient(
    rawPhp,
    saved.map(({ op }) => op),
  );

  return {
    flushNow: flusher.flushNow,
  };
}
