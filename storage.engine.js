/* storage.engine.js — App.StorageEngine
   Robust IndexedDB Storage Engine (Enterprise-Grade)
   - Schema versioning + migrations
   - Pre-write backup + backup store (snapshot + per-record)
   - Corruption detection + recovery flow
   - Safe JSON export/import (merge/replace)
   - Full reset (soft/hard)
   - Promise-based API
   - Defensive error handling + non-blocking toast via events
*/
(function () {
  "use strict";

  const g = window;
  const App = (g.App = g.App || {});
  if (App.StorageEngine && App.StorageEngine.__isStorageEngine) return;

  /* =========================
     Utilities
  ========================= */
  const hasPerf = !!(g.performance && typeof g.performance.now === "function");
  const now = () => (hasPerf ? g.performance.now() : Date.now());
  const unixNow = () => Date.now();

  const clamp = (v, min, max) => (v < min ? min : v > max ? max : v);
  const isObj = (v) => v !== null && typeof v === "object";
  const isFn = (v) => typeof v === "function";
  const isStr = (v) => typeof v === "string";
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);

  const safe = (fn) => {
    if (!isFn(fn)) return () => void 0;
    return function safeWrapped() {
      try {
        return fn.apply(this, arguments);
      } catch {
        return void 0;
      }
    };
  };

  const uid = (() => {
    const c = g.crypto;
    if (c && isFn(c.randomUUID)) return () => c.randomUUID();
    let n = 0;
    return () => {
      n = (n + 1) >>> 0;
      return `s_${n.toString(16)}_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
    };
  })();

  const normalizeError = (err) => {
    try {
      if (!err) return { name: "Error", message: "Unknown error" };
      if (isStr(err)) return { name: "Error", message: err };
      const name = err.name ? String(err.name) : "Error";
      const message = err.message ? String(err.message) : "Unknown error";
      const code = err.code ? String(err.code) : undefined;
      return { name, message, code };
    } catch {
      return { name: "Error", message: "Unknown error" };
    }
  };

  const supportsIDB = (() => {
    try {
      return !!(g.indexedDB && g.IDBKeyRange);
    } catch {
      return false;
    }
  })();

  /* =========================
     Event Emitter (no external deps)
  ========================= */
  function createEmitter() {
    /** @type {Map<string, Set<Function>>} */
    const map = new Map();

    const on = (event, handler) => {
      if (!isStr(event) || !event) return () => void 0;
      if (!isFn(handler)) return () => void 0;
      let set = map.get(event);
      if (!set) {
        set = new Set();
        map.set(event, set);
      }
      set.add(handler);
      return () => {
        try {
          set.delete(handler);
        } catch {
          /* noop */
        }
      };
    };

    const emit = (event, payload) => {
      const set = map.get(event);
      if (!set || !set.size) return;
      const snapshot = Array.from(set);
      for (let i = 0; i < snapshot.length; i++) {
        safe(snapshot[i])(payload);
      }
    };

    const clear = () => {
      map.clear();
    };

    return Object.freeze({ on, emit, clear });
  }

  const Emitter = createEmitter();

  /* =========================
     Defaults / Schema
  ========================= */
  const DEFAULT_DB_NAME = "elite_tasks_db";
  const DEFAULT_VERSION = 3;

  const STORES = Object.freeze({
    TASKS: "tasks",
    META: "meta",
    BACKUP: "backup",
  });

  const META_KEYS = Object.freeze({
    SCHEMA: "schema",
    HEALTH: "health",
    LAST_BACKUP_AT: "lastBackupAt",
    LAST_RECOVERY_AT: "lastRecoveryAt",
    LAST_EXPORT_AT: "lastExportAt",
    LAST_IMPORT_AT: "lastImportAt",
    LAST_SOFT_RESET_AT: "lastSoftResetAt",
    LAST_HARD_RESET_AT: "lastHardResetAt",
    LAST_OPEN_AT: "lastOpenAt",
    LAST_VALIDATION_AT: "lastValidationAt",
    LAST_VALIDATION_RESULT: "lastValidationResult",
  });

  const BACKUP_KEYS = Object.freeze({
    SNAPSHOT_LATEST: "snapshot:latest",
    SNAPSHOT_PREVIOUS: "snapshot:previous",
    SNAPSHOT_PRE_IMPORT: "snapshot:preImport",
    SNAPSHOT_PRE_RESET: "snapshot:preReset",
  });

  const DEFAULTS = Object.freeze({
    snapshotDebounceMs: 1400,
    snapshotMaxTasksSoftWarn: 65000,
    importChunkSize: 240,
    validationSampleLimit: 420,
    snapshotReasonAutosave: "autosave",
    importMaxPayloadBytes: 25 * 1024 * 1024,
  });

  /* =========================
     State
  ========================= */
  const State = {
    inited: false,
    destroyed: false,

    cfg: {
      dbName: DEFAULT_DB_NAME,
      version: DEFAULT_VERSION,
      snapshotDebounceMs: DEFAULTS.snapshotDebounceMs,
    },

    mode: "memory", // 'idb' | 'memory'
    ready: false,

    /** @type {IDBDatabase | null} */
    db: null,

    /** @type {Promise<any>} */
    queue: Promise.resolve(),

    lastHealth: {
      mode: "memory",
      ready: false,
      degraded: true,
      recovered: false,
      issues: [],
      taskCount: 0,
      dbName: DEFAULT_DB_NAME,
      version: DEFAULT_VERSION,
      lastOpenAt: 0,
      lastBackupAt: 0,
      lastRecoveryAt: 0,
    },

    // Snapshot debounce
    snapshotTimer: 0,
    snapshotPending: false,
    snapshotReason: DEFAULTS.snapshotReasonAutosave,

    // Memory fallback stores
    mem: {
      tasks: new Map(),
      meta: new Map(),
      backup: new Map(),
    },

    cleanupFns: [],
  };

  const emitToast = (variant, title, message, detail) => {
    Emitter.emit("toast", {
      variant: String(variant || "info"),
      title: String(title || "Notice"),
      message: String(message || ""),
      detail: detail ? detail : undefined,
      ts: unixNow(),
    });
  };

  const emitHealth = () => {
    Emitter.emit("health", { ...State.lastHealth });
  };

  const setHealth = (patch) => {
    try {
      State.lastHealth = Object.assign({}, State.lastHealth, patch || {});
    } catch {
      /* noop */
    }
    emitHealth();
  };

  const withLock = (fn) => {
    const run = () => Promise.resolve().then(fn);
    const p = State.queue.then(run, run);
    State.queue = p.catch(() => void 0);
    return p;
  };

  /* =========================
     IndexedDB Helpers
  ========================= */
  const reqToPromise = (req) =>
    new Promise((resolve, reject) => {
      try {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IndexedDB request error"));
      } catch (e) {
        reject(e);
      }
    });

  const deleteDatabase = (dbName) =>
    new Promise((resolve) => {
      if (!supportsIDB) return resolve({ ok: false, reason: "IDB_UNSUPPORTED" });
      let req = null;
      try {
        req = g.indexedDB.deleteDatabase(dbName);
      } catch (e) {
        return resolve({ ok: false, reason: normalizeError(e) });
      }

      req.onsuccess = () => resolve({ ok: true });
      req.onerror = () => resolve({ ok: false, reason: req.error ? normalizeError(req.error) : "DELETE_FAILED" });
      req.onblocked = () => resolve({ ok: false, reason: "DELETE_BLOCKED" });
    });

  const openDatabase = (dbName, version, migrations) =>
    new Promise((resolve, reject) => {
      if (!supportsIDB) return reject(new Error("IndexedDB unsupported"));

      let req;
      try {
        req = g.indexedDB.open(dbName, version);
      } catch (e) {
        return reject(e);
      }

      req.onblocked = () => {
        emitToast("warning", "Storage blocked", "Another tab may be preventing database upgrades.");
      };

      req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB"));

      req.onupgradeneeded = (ev) => {
        const db = req.result;
        const tx = req.transaction;
        const oldVersion = ev.oldVersion || 0;
        const newVersion = ev.newVersion || version;

        const ensureStore = (name, opts) => {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name, opts);
          }
          return tx.objectStore(name);
        };

        const ensureIndex = (store, indexName, keyPath, options) => {
          try {
            if (!store.indexNames.contains(indexName)) {
              store.createIndex(indexName, keyPath, options || {});
            }
          } catch {
            /* noop */
          }
        };

        // Base schema (v1)
        // Use idempotent creation so re-open/upgrade is resilient.
        try {
          const tasks = ensureStore(STORES.TASKS, { keyPath: "id" });
          ensureIndex(tasks, "by_order", "order", { unique: false });
          ensureIndex(tasks, "by_updatedAt", "updatedAt", { unique: false });
          ensureIndex(tasks, "by_dueAt", "dueAt", { unique: false });
          ensureIndex(tasks, "by_status", "status", { unique: false });
          ensureIndex(tasks, "by_deletedAt", "deletedAt", { unique: false });

          ensureStore(STORES.META, { keyPath: "key" });

          const backup = ensureStore(STORES.BACKUP, { keyPath: "key" });
          ensureIndex(backup, "by_updatedAt", "updatedAt", { unique: false });
          ensureIndex(backup, "by_type", "type", { unique: false });
        } catch {
          /* noop */
        }

        // Custom migrations (optional, enterprise-ready)
        if (migrations && isFn(migrations)) {
          try {
            migrations({ db, tx, oldVersion, newVersion });
          } catch {
            /* noop */
          }
        }
      };

      req.onsuccess = () => {
        const db = req.result;

        // Handle version changes gracefully
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            /* noop */
          }
          emitToast("warning", "Storage updated", "A newer version of this app is available. Please reload to continue.");
        };

        resolve(db);
      };
    });

  const withTx = (db, storeNames, mode, fn) =>
    new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(storeNames, mode);
      } catch (e) {
        return reject(e);
      }

      const stores = {};
      for (let i = 0; i < storeNames.length; i++) {
        try {
          stores[storeNames[i]] = tx.objectStore(storeNames[i]);
        } catch {
          /* noop */
        }
      }

      let result;
      let fnDone = false;

      const abort = (err) => {
        try {
          tx.abort();
        } catch {
          /* noop */
        }
        reject(err);
      };

      tx.oncomplete = () => {
        if (!fnDone) return; // Wait until fn resolves
        resolve(result);
      };

      tx.onerror = () => abort(tx.error || new Error("IndexedDB transaction error"));
      tx.onabort = () => abort(tx.error || new Error("IndexedDB transaction aborted"));

      Promise.resolve()
        .then(() => fn(tx, stores))
        .then((r) => {
          result = r;
          fnDone = true;
          // If transaction already completed (rare timing), resolve now
          // otherwise tx.oncomplete will resolve.
          // (IDB transactions complete asynchronously after request queue drains)
        })
        .catch((e) => abort(e));
    });

  const cursorToArray = (store, { filterFn, mapFn, limit } = {}) =>
    new Promise((resolve, reject) => {
      const out = [];
      let req;
      try {
        req = store.openCursor();
      } catch (e) {
        return reject(e);
      }

      req.onerror = () => reject(req.error || new Error("Cursor error"));
      req.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (!cursor) return resolve(out);

        const value = cursor.value;
        let ok = true;
        if (filterFn) {
          try {
            ok = !!filterFn(value, cursor.key);
          } catch {
            ok = true;
          }
        }

        if (ok) {
          if (mapFn) {
            try {
              out.push(mapFn(value, cursor.key));
            } catch {
              out.push(value);
            }
          } else {
            out.push(value);
          }

          if (isNum(limit) && out.length >= limit) return resolve(out);
        }

        try {
          cursor.continue();
        } catch (e) {
          reject(e);
        }
      };
    });

  /* =========================
     Memory Adapter (fallback)
  ========================= */
  const memGet = (store, key) => {
    if (store === STORES.TASKS) return State.mem.tasks.get(key) || null;
    if (store === STORES.META) return State.mem.meta.get(key) || null;
    if (store === STORES.BACKUP) return State.mem.backup.get(key) || null;
    return null;
  };

  const memPut = (store, record) => {
    if (!record) return false;
    const key = record.key != null ? record.key : record.id;
    if (key == null) return false;
    if (store === STORES.TASKS) State.mem.tasks.set(key, record);
    else if (store === STORES.META) State.mem.meta.set(key, record);
    else if (store === STORES.BACKUP) State.mem.backup.set(key, record);
    return true;
  };

  const memDelete = (store, key) => {
    if (store === STORES.TASKS) return State.mem.tasks.delete(key);
    if (store === STORES.META) return State.mem.meta.delete(key);
    if (store === STORES.BACKUP) return State.mem.backup.delete(key);
    return false;
  };

  const memClear = (store) => {
    if (store === STORES.TASKS) State.mem.tasks.clear();
    if (store === STORES.META) State.mem.meta.clear();
    if (store === STORES.BACKUP) State.mem.backup.clear();
  };

  const memAll = (store) => {
    if (store === STORES.TASKS) return Array.from(State.mem.tasks.values());
    if (store === STORES.META) return Array.from(State.mem.meta.values());
    if (store === STORES.BACKUP) return Array.from(State.mem.backup.values());
    return [];
  };

  /* =========================
     Meta / Backup Record Helpers
  ========================= */
  const mkMeta = (key, value) => ({
    key: String(key),
    value,
    updatedAt: unixNow(),
  });

  const mkBackup = (key, value, type, reason) => ({
    key: String(key),
    value,
    type: String(type || "record"),
    reason: reason ? String(reason) : undefined,
    updatedAt: unixNow(),
  });

  /* =========================
     Core Operations (IDB + Memory)
  ========================= */
  const ensureReady = async () => {
    if (State.ready) return true;
    // Allow callsites to await init completion if they race.
    await State.queue.catch(() => void 0);
    return !!State.ready;
  };

  const idbMetaGet = async (db, key) =>
    withTx(db, [STORES.META], "readonly", async (_tx, s) => {
      const store = s[STORES.META];
      const rec = await reqToPromise(store.get(String(key)));
      return rec ? rec.value : null;
    });

  const idbMetaSet = async (db, key, value, { backup = true, reason = "meta:set" } = {}) =>
    withTx(db, [STORES.META, STORES.BACKUP], "readwrite", async (_tx, s) => {
      const meta = s[STORES.META];
      const backupStore = s[STORES.BACKUP];

      const k = String(key);
      if (backup) {
        const prev = await reqToPromise(meta.get(k));
        if (prev) {
          await reqToPromise(backupStore.put(mkBackup(`meta:${k}`, prev, "meta", `prewrite:${reason}`)));
        }
      }

      await reqToPromise(meta.put(mkMeta(k, value)));
      return true;
    });

  const idbMetaGetAll = async (db) =>
    withTx(db, [STORES.META], "readonly", async (_tx, s) => {
      const store = s[STORES.META];
      const rows = await cursorToArray(store);
      const out = {};
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (!r || !isStr(r.key)) continue;
        out[r.key] = r.value;
      }
      return out;
    });

  const idbBackupPut = async (db, key, value, { type = "snapshot", reason = "backup" } = {}) =>
    withTx(db, [STORES.BACKUP], "readwrite", async (_tx, s) => {
      const store = s[STORES.BACKUP];
      await reqToPromise(store.put(mkBackup(String(key), value, type, reason)));
      return true;
    });

  const idbBackupGet = async (db, key) =>
    withTx(db, [STORES.BACKUP], "readonly", async (_tx, s) => {
      const store = s[STORES.BACKUP];
      const rec = await reqToPromise(store.get(String(key)));
      return rec ? rec.value : null;
    });

  const idbTasksCount = async (db) =>
    withTx(db, [STORES.TASKS], "readonly", async (_tx, s) => {
      const store = s[STORES.TASKS];
      const n = await reqToPromise(store.count());
      return Number.isFinite(n) ? n : 0;
    });

  const idbTaskGet = async (db, id) =>
    withTx(db, [STORES.TASKS], "readonly", async (_tx, s) => {
      const store = s[STORES.TASKS];
      const rec = await reqToPromise(store.get(String(id)));
      return rec || null;
    });

  const idbTasksGetAll = async (db, { includeDeleted = true } = {}) =>
    withTx(db, [STORES.TASKS], "readonly", async (_tx, s) => {
      const store = s[STORES.TASKS];
      const rows = await cursorToArray(store, {
        filterFn: includeDeleted ? null : (v) => !(v && isNum(v.deletedAt) && v.deletedAt > 0),
      });
      return rows;
    });

  const idbTasksPutOne = async (db, task, { reason = "task:put", backup = true } = {}) =>
    withTx(db, [STORES.TASKS, STORES.BACKUP], "readwrite", async (_tx, s) => {
      const tasks = s[STORES.TASKS];
      const backupStore = s[STORES.BACKUP];

      const id = String(task.id || "");
      if (!id) return null;

      if (backup) {
        const prev = await reqToPromise(tasks.get(id));
        if (prev) {
          await reqToPromise(backupStore.put(mkBackup(`tasks:${id}`, prev, "task", `prewrite:${reason}`)));
        }
      }

      await reqToPromise(tasks.put(task));
      return task;
    });

  const idbTasksPutMany = async (db, tasksIn, { reason = "task:putMany", backup = true } = {}) =>
    withTx(db, [STORES.TASKS, STORES.BACKUP], "readwrite", async (_tx, s) => {
      const tasks = s[STORES.TASKS];
      const backupStore = s[STORES.BACKUP];

      const writtenIds = [];
      let failed = 0;

      for (let i = 0; i < tasksIn.length; i++) {
        const t = tasksIn[i];
        const id = t && t.id != null ? String(t.id) : "";
        if (!id) {
          failed++;
          continue;
        }

        try {
          if (backup) {
            const prev = await reqToPromise(tasks.get(id));
            if (prev) await reqToPromise(backupStore.put(mkBackup(`tasks:${id}`, prev, "task", `prewrite:${reason}`)));
          }
          await reqToPromise(tasks.put(t));
          writtenIds.push(id);
        } catch {
          failed++;
        }
      }

      return { written: writtenIds.length, failed, ids: writtenIds };
    });

  const idbTaskDeleteHard = async (db, id, { backup = true, reason = "task:deleteHard" } = {}) =>
    withTx(db, [STORES.TASKS, STORES.BACKUP], "readwrite", async (_tx, s) => {
      const tasks = s[STORES.TASKS];
      const backupStore = s[STORES.BACKUP];

      const key = String(id || "");
      if (!key) return false;

      if (backup) {
        const prev = await reqToPromise(tasks.get(key));
        if (prev) await reqToPromise(backupStore.put(mkBackup(`tasks:${key}`, prev, "task", `prewrite:${reason}`)));
      }

      await reqToPromise(tasks.delete(key));
      return true;
    });

  const idbTasksClear = async (db, { backup = true, reason = "tasks:clear" } = {}) =>
    withTx(db, [STORES.TASKS, STORES.BACKUP], "readwrite", async (_tx, s) => {
      const tasks = s[STORES.TASKS];
      const backupStore = s[STORES.BACKUP];

      if (backup) {
        // Save a snapshot pointer before clearing (small, fast path).
        await reqToPromise(backupStore.put(mkBackup(BACKUP_KEYS.SNAPSHOT_PRE_RESET, { at: unixNow(), reason }, "snapshot", reason)));
      }

      await reqToPromise(tasks.clear());
      return true;
    });

  const idbSoftReset = async (db, { preserveBackup = true } = {}) =>
    withTx(db, [STORES.TASKS, STORES.META].concat(preserveBackup ? [] : [STORES.BACKUP]), "readwrite", async (_tx, s) => {
      const tasks = s[STORES.TASKS];
      const meta = s[STORES.META];

      await reqToPromise(tasks.clear());
      await reqToPromise(meta.clear());

      if (!preserveBackup && s[STORES.BACKUP]) {
        await reqToPromise(s[STORES.BACKUP].clear());
      }

      // Re-seed schema meta
      await reqToPromise(meta.put(mkMeta(META_KEYS.SCHEMA, { version: State.cfg.version, dbName: State.cfg.dbName })));
      await reqToPromise(meta.put(mkMeta(META_KEYS.LAST_SOFT_RESET_AT, unixNow())));

      return true;
    });

  /* =========================
     Validation / Corruption Detection
  ========================= */
  const validateTaskShape = (t) => {
    // Storage-level validation (minimal, defensive). TaskEngine enforces full model.
    if (!isObj(t)) return false;
    if (!isStr(t.id) || !t.id) return false;
    if (!isNum(t.createdAt)) return false;
    if (!isNum(t.updatedAt)) return false;
    if (!isStr(t.status)) return false;
    if (!isNum(t.order)) return false;
    // deletedAt may be null/undefined/number
    if (!(t.deletedAt == null || isNum(t.deletedAt))) return false;
    return true;
  };

  const validateDatabase = async () => {
    const issues = [];
    const startedAt = unixNow();

    if (State.mode !== "idb" || !State.db) {
      // Memory mode is considered non-corrupt (but degraded).
      return { ok: true, issues: [], taskCount: State.mem.tasks.size, sampled: 0, startedAt, finishedAt: unixNow() };
    }

    const db = State.db;

    try {
      // Basic store presence
      const names = db.objectStoreNames;
      for (const k of Object.values(STORES)) {
        if (!names.contains(k)) issues.push({ code: "MISSING_STORE", store: k });
      }
    } catch {
      issues.push({ code: "STORE_ENUM_FAILED" });
    }

    // Meta sanity
    try {
      const schema = await idbMetaGet(db, META_KEYS.SCHEMA);
      if (!schema || !isObj(schema) || schema.version == null) {
        issues.push({ code: "SCHEMA_META_MISSING" });
      }
    } catch (e) {
      issues.push({ code: "META_READ_FAILED", error: normalizeError(e) });
    }

    // Task sampling (fast detection)
    let taskCount = 0;
    let sampled = 0;
    try {
      taskCount = await idbTasksCount(db);

      const sampleLimit = clamp(DEFAULTS.validationSampleLimit, 64, 5000);
      await withTx(db, [STORES.TASKS], "readonly", async (_tx, s) => {
        const store = s[STORES.TASKS];

        let req;
        try {
          req = store.openCursor();
        } catch (e) {
          throw e;
        }

        await new Promise((resolve, reject) => {
          req.onerror = () => reject(req.error || new Error("Cursor error"));
          req.onsuccess = (ev) => {
            const cursor = ev.target.result;
            if (!cursor) return resolve();

            const value = cursor.value;
            sampled++;

            if (!validateTaskShape(value)) {
              issues.push({ code: "TASK_SHAPE_INVALID", key: cursor.key });
              // Continue sampling; corruption could be partial.
            }

            if (sampled >= sampleLimit) return resolve();

            try {
              cursor.continue();
            } catch (e) {
              reject(e);
            }
          };
        });
      });
    } catch (e) {
      issues.push({ code: "TASK_SCAN_FAILED", error: normalizeError(e) });
    }

    const ok = issues.length === 0;

    // Persist validation summary to meta (best-effort)
    try {
      await idbMetaSet(db, META_KEYS.LAST_VALIDATION_AT, unixNow(), { backup: false, reason: "validation" });
      await idbMetaSet(
        db,
        META_KEYS.LAST_VALIDATION_RESULT,
        { ok, issues: issues.slice(0, 8), taskCount, sampled, at: unixNow() },
        { backup: false, reason: "validation" }
      );
    } catch {
      /* noop */
    }

    return { ok, issues, taskCount, sampled, startedAt, finishedAt: unixNow() };
  };

  /* =========================
     Snapshot Backup (Autosave + Recovery)
  ========================= */
  const createExportObject = async ({ includeBackup = false } = {}) => {
    const exportedAt = unixNow();
    const schema = { version: State.cfg.version, dbName: State.cfg.dbName };

    if (State.mode !== "idb" || !State.db) {
      const tasks = Array.from(State.mem.tasks.values());
      const metaRows = Array.from(State.mem.meta.values());
      const meta = {};
      for (let i = 0; i < metaRows.length; i++) {
        const r = metaRows[i];
        if (r && isStr(r.key)) meta[r.key] = r.value;
      }
      const backup = includeBackup ? Array.from(State.mem.backup.values()) : undefined;

      return {
        schema,
        exportedAt,
        mode: "memory",
        meta,
        tasks,
        backup,
      };
    }

    const db = State.db;

    const [meta, tasks, backupValue] = await Promise.all([
      idbMetaGetAll(db).catch(() => ({})),
      idbTasksGetAll(db, { includeDeleted: true }).catch(() => []),
      includeBackup
        ? withTx(db, [STORES.BACKUP], "readonly", async (_tx, s) => cursorToArray(s[STORES.BACKUP]))
        : Promise.resolve(undefined),
    ]);

    return {
      schema,
      exportedAt,
      mode: "idb",
      meta,
      tasks,
      backup: includeBackup ? backupValue : undefined,
    };
  };

  const scheduleSnapshot = (reason) => {
    if (State.destroyed) return;
    State.snapshotReason = isStr(reason) && reason ? reason : DEFAULTS.snapshotReasonAutosave;
    State.snapshotPending = true;

    if (State.snapshotTimer) return;

    const ms = clamp(parseInt(State.cfg.snapshotDebounceMs, 10) || DEFAULTS.snapshotDebounceMs, 240, 12000);
    State.snapshotTimer = g.setTimeout(() => {
      State.snapshotTimer = 0;
      if (!State.snapshotPending) return;
      State.snapshotPending = false;

      withLock(async () => {
        await snapshotBackup(State.snapshotReason, { rotate: true });
      });
    }, ms);
  };

  const snapshotBackup = async (reason, { rotate = true } = {}) => {
    const r = isStr(reason) && reason ? reason : "snapshot";
    const started = now();

    if (State.mode !== "idb" || !State.db) {
      // Memory: keep only latest snapshot in memory backup
      try {
        const payload = await createExportObject({ includeBackup: false });
        memPut(STORES.BACKUP, mkBackup(BACKUP_KEYS.SNAPSHOT_LATEST, payload, "snapshot", r));
        State.mem.meta.set(META_KEYS.LAST_BACKUP_AT, mkMeta(META_KEYS.LAST_BACKUP_AT, unixNow()));
        setHealth({ lastBackupAt: unixNow() });
        return { ok: true, mode: "memory", ms: Math.round(now() - started) };
      } catch (e) {
        Emitter.emit("error", { op: "snapshotBackup", error: normalizeError(e) });
        return { ok: false, mode: "memory", error: normalizeError(e) };
      }
    }

    const db = State.db;

    try {
      const taskCount = await idbTasksCount(db).catch(() => 0);
      if (taskCount >= DEFAULTS.snapshotMaxTasksSoftWarn) {
        emitToast(
          "warning",
          "Large dataset",
          "Your task dataset is large. Backups may take longer on this device.",
          { taskCount }
        );
      }

      const payload = await createExportObject({ includeBackup: false });

      if (rotate) {
        // Rotate latest -> previous for extra resilience (best-effort)
        const latest = await idbBackupGet(db, BACKUP_KEYS.SNAPSHOT_LATEST).catch(() => null);
        if (latest) {
          await idbBackupPut(db, BACKUP_KEYS.SNAPSHOT_PREVIOUS, latest, { type: "snapshot", reason: "rotate" }).catch(() => void 0);
        }
      }

      await idbBackupPut(db, BACKUP_KEYS.SNAPSHOT_LATEST, payload, { type: "snapshot", reason: r });
      await idbMetaSet(db, META_KEYS.LAST_BACKUP_AT, unixNow(), { backup: false, reason: r }).catch(() => void 0);

      setHealth({ lastBackupAt: unixNow() });
      return { ok: true, mode: "idb", ms: Math.round(now() - started) };
    } catch (e) {
      const err = normalizeError(e);
      Emitter.emit("error", { op: "snapshotBackup", error: err });
      emitToast("warning", "Backup failed", "Could not create a local backup. Your data is still kept in storage.", err);
      return { ok: false, mode: "idb", error: err };
    }
  };

  const restoreFromSnapshot = async (snapshot, { reason = "recovery" } = {}) => {
    if (!snapshot || !isObj(snapshot)) return { ok: false, reason: "NO_SNAPSHOT" };

    const payload = snapshot;
    const tasks = Array.isArray(payload.tasks) ? payload.tasks : null;
    const meta = payload.meta && isObj(payload.meta) ? payload.meta : null;

    if (!tasks || !meta) return { ok: false, reason: "SNAPSHOT_INVALID" };

    const salvageTasks = [];
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      if (validateTaskShape(t)) salvageTasks.push(t);
    }

    if (State.mode !== "idb" || !State.db) {
      // Restore into memory
      try {
        State.mem.tasks.clear();
        for (let i = 0; i < salvageTasks.length; i++) {
          State.mem.tasks.set(salvageTasks[i].id, salvageTasks[i]);
        }
        State.mem.meta.clear();
        for (const k in meta) State.mem.meta.set(k, mkMeta(k, meta[k]));
        State.mem.meta.set(META_KEYS.LAST_RECOVERY_AT, mkMeta(META_KEYS.LAST_RECOVERY_AT, unixNow()));
        setHealth({ recovered: true, lastRecoveryAt: unixNow(), taskCount: salvageTasks.length, degraded: true });
        return { ok: true, mode: "memory", restored: salvageTasks.length };
      } catch (e) {
        return { ok: false, mode: "memory", error: normalizeError(e) };
      }
    }

    const db = State.db;

    try {
      // Pre-store a pre-import snapshot as another safety net
      await idbBackupPut(db, BACKUP_KEYS.SNAPSHOT_PRE_IMPORT, payload, { type: "snapshot", reason: `pre-restore:${reason}` }).catch(() => void 0);

      // Replace tasks + meta (preserve backup store)
      await withTx(db, [STORES.TASKS, STORES.META], "readwrite", async (_tx, s) => {
        const taskStore = s[STORES.TASKS];
        const metaStore = s[STORES.META];

        await reqToPromise(taskStore.clear());
        await reqToPromise(metaStore.clear());

        // Restore tasks
        for (let i = 0; i < salvageTasks.length; i++) {
          await reqToPromise(taskStore.put(salvageTasks[i]));
        }

        // Restore meta
        for (const k in meta) {
          await reqToPromise(metaStore.put(mkMeta(k, meta[k])));
        }

        await reqToPromise(metaStore.put(mkMeta(META_KEYS.LAST_RECOVERY_AT, unixNow())));
        await reqToPromise(metaStore.put(mkMeta(META_KEYS.SCHEMA, { version: State.cfg.version, dbName: State.cfg.dbName })));

        return true;
      });

      setHealth({ recovered: true, lastRecoveryAt: unixNow(), taskCount: salvageTasks.length, degraded: false });
      return { ok: true, mode: "idb", restored: salvageTasks.length };
    } catch (e) {
      return { ok: false, mode: "idb", error: normalizeError(e) };
    }
  };

  /* =========================
     Recovery Flow
  ========================= */
  const recoverIfNeeded = async () => {
    const validation = await validateDatabase();
    setHealth({ issues: validation.issues || [], taskCount: validation.taskCount || 0 });

    if (validation.ok) {
      // Healthy
      if (State.mode === "idb" && State.db) {
        try {
          await idbMetaSet(State.db, META_KEYS.HEALTH, { ok: true, at: unixNow() }, { backup: false, reason: "health" });
        } catch {
          /* noop */
        }
      }
      return { ok: true, recovered: false, validation };
    }

    // Corrupt or suspicious
    emitToast(
      "warning",
      "Storage recovery",
      "We detected a storage issue. Attempting to restore a safe backup.",
      { issues: validation.issues.slice(0, 6) }
    );

    let snapshot = null;

    try {
      if (State.mode === "idb" && State.db) {
        snapshot = await idbBackupGet(State.db, BACKUP_KEYS.SNAPSHOT_LATEST).catch(() => null);
        if (!snapshot) snapshot = await idbBackupGet(State.db, BACKUP_KEYS.SNAPSHOT_PREVIOUS).catch(() => null);
      } else {
        const rec = memGet(STORES.BACKUP, BACKUP_KEYS.SNAPSHOT_LATEST);
        snapshot = rec ? rec.value : null;
      }
    } catch {
      snapshot = null;
    }

    // Attempt restore
    const restore = await restoreFromSnapshot(snapshot, { reason: "auto-recovery" });

    if (restore && restore.ok) {
      emitToast("success", "Recovered", "Your data was restored from a local backup.", { restored: restore.restored });
      return { ok: true, recovered: true, validation, restore };
    }

    // If restore unavailable, do a soft reset (preserving backups where possible)
    emitToast("warning", "Resetting storage", "No usable backup found. Resetting local storage to keep the app stable.");
    const reset = await reset({ hard: false, preserveBackup: true, reason: "recovery-reset" });

    return { ok: !!(reset && reset.ok), recovered: true, validation, restore, reset };
  };

  /* =========================
     Init / Open
  ========================= */
  const open = async () => {
    if (State.destroyed) return { ok: false, reason: "DESTROYED" };

    const dbName = String(State.cfg.dbName || DEFAULT_DB_NAME);
    const version = clamp(parseInt(State.cfg.version, 10) || DEFAULT_VERSION, 1, 999);

    // Default to memory until IDB confirmed
    State.mode = "memory";
    State.ready = false;
    setHealth({ mode: "memory", ready: false, degraded: true, dbName, version });

    if (!supportsIDB) {
      emitToast("warning", "Storage unavailable", "IndexedDB is not supported. Running in memory mode.");
      State.ready = true;
      setHealth({ ready: true, degraded: true });
      return { ok: true, mode: "memory", degraded: true };
    }

    try {
      const db = await openDatabase(dbName, version, State.cfg.migrations);
      State.db = db;
      State.mode = "idb";

      // Seed schema + open marker
      try {
        await idbMetaSet(db, META_KEYS.SCHEMA, { version, dbName }, { backup: false, reason: "seed-schema" });
        await idbMetaSet(db, META_KEYS.LAST_OPEN_AT, unixNow(), { backup: false, reason: "open" });
      } catch {
        /* noop */
      }

      State.ready = true;

      // Load health markers
      let lastBackupAt = 0;
      let lastRecoveryAt = 0;
      try {
        lastBackupAt = (await idbMetaGet(db, META_KEYS.LAST_BACKUP_AT)) || 0;
        lastRecoveryAt = (await idbMetaGet(db, META_KEYS.LAST_RECOVERY_AT)) || 0;
      } catch {
        /* noop */
      }

      setHealth({
        mode: "idb",
        ready: true,
        degraded: false,
        dbName,
        version,
        lastOpenAt: unixNow(),
        lastBackupAt: isNum(lastBackupAt) ? lastBackupAt : 0,
        lastRecoveryAt: isNum(lastRecoveryAt) ? lastRecoveryAt : 0,
      });

      // Recovery/validation flow (must never crash)
      const recovery = await recoverIfNeeded().catch((e) => ({ ok: false, error: normalizeError(e) }));

      if (recovery && recovery.ok) {
        // Best-effort: schedule an autosave snapshot after init (keeps backup fresh)
        scheduleSnapshot("post-init");
      } else {
        emitToast("warning", "Storage degraded", "Continuing with limited storage reliability.");
        setHealth({ degraded: true });
      }

      return { ok: true, mode: "idb", degraded: !!State.lastHealth.degraded, recovery };
    } catch (e) {
      const err = normalizeError(e);

      // Fall back to memory mode
      State.mode = "memory";
      State.db = null;
      State.ready = true;

      setHealth({ mode: "memory", ready: true, degraded: true, dbName, version });
      emitToast("warning", "Storage degraded", "IndexedDB could not be opened. Running in memory mode.", err);

      return { ok: true, mode: "memory", degraded: true, error: err };
    }
  };

  const init = async (cfg) => {
    if (State.inited) return { ok: true, already: true, health: { ...State.lastHealth } };
    if (State.destroyed) return { ok: false, reason: "DESTROYED" };
    State.inited = true;

    // Apply config defensively
    try {
      if (cfg && isObj(cfg)) {
        if (cfg.dbName) State.cfg.dbName = String(cfg.dbName);
        if (cfg.version) State.cfg.version = clamp(parseInt(cfg.version, 10) || DEFAULT_VERSION, 1, 999);
        if (cfg.snapshotDebounceMs != null) {
          State.cfg.snapshotDebounceMs = clamp(parseInt(cfg.snapshotDebounceMs, 10) || DEFAULTS.snapshotDebounceMs, 240, 12000);
        }
        if (isFn(cfg.migrations)) State.cfg.migrations = cfg.migrations;
      }
    } catch {
      /* noop */
    }

    // Ensure memory meta schema exists
    try {
      State.mem.meta.set(META_KEYS.SCHEMA, mkMeta(META_KEYS.SCHEMA, { version: State.cfg.version, dbName: State.cfg.dbName }));
    } catch {
      /* noop */
    }

    const result = await withLock(async () => open());

    return { ok: true, result, health: { ...State.lastHealth } };
  };

  const destroy = () => {
    if (State.destroyed) return;
    State.destroyed = true;

    try {
      if (State.snapshotTimer) {
        g.clearTimeout(State.snapshotTimer);
        State.snapshotTimer = 0;
      }
    } catch {
      /* noop */
    }

    const fns = State.cleanupFns.splice(0, State.cleanupFns.length);
    for (let i = 0; i < fns.length; i++) safe(fns[i])();

    try {
      if (State.db) State.db.close();
    } catch {
      /* noop */
    }

    State.db = null;
    State.ready = false;
    Emitter.clear();
  };

  /* =========================
     Public Task API
  ========================= */
  const getTask = async (id) => {
    await ensureReady();
    const key = String(id || "");
    if (!key) return null;

    return withLock(async () => {
      if (State.mode !== "idb" || !State.db) {
        const t = State.mem.tasks.get(key);
        return t || null;
      }

      try {
        return await idbTaskGet(State.db, key);
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "getTask", error: err });
        emitToast("warning", "Storage read issue", "A task could not be read from storage.", err);
        return null;
      }
    });
  };

  const getAllTasks = async ({ includeDeleted = true } = {}) => {
    await ensureReady();

    return withLock(async () => {
      if (State.mode !== "idb" || !State.db) {
        const arr = Array.from(State.mem.tasks.values());
        if (includeDeleted) return arr;
        return arr.filter((t) => !(t && isNum(t.deletedAt) && t.deletedAt > 0));
      }

      try {
        const tasks = await idbTasksGetAll(State.db, { includeDeleted: !!includeDeleted });
        return Array.isArray(tasks) ? tasks : [];
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "getAllTasks", error: err });
        emitToast("warning", "Storage read issue", "Tasks could not be fully loaded. Attempting recovery.", err);
        // Attempt recovery in the background of this call (synchronously, but safe)
        await recoverIfNeeded().catch(() => void 0);
        return [];
      }
    });
  };

  const putTask = async (task, { reason = "task:put", backup = true, snapshot = true } = {}) => {
    await ensureReady();

    return withLock(async () => {
      if (!task || !isObj(task)) return null;
      const id = task.id != null ? String(task.id) : "";
      if (!id) return null;

      if (State.mode !== "idb" || !State.db) {
        // Pre-write backup (memory)
        if (backup) {
          const prev = State.mem.tasks.get(id);
          if (prev) State.mem.backup.set(`tasks:${id}`, mkBackup(`tasks:${id}`, prev, "task", `prewrite:${reason}`));
        }
        State.mem.tasks.set(id, task);
        Emitter.emit("change", { store: "tasks", ids: [id], reason });
        if (snapshot) scheduleSnapshot(reason);
        return task;
      }

      try {
        const stored = await idbTasksPutOne(State.db, task, { reason, backup: !!backup });
        if (stored) {
          Emitter.emit("change", { store: "tasks", ids: [id], reason });
          if (snapshot) scheduleSnapshot(reason);
        }
        return stored;
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "putTask", error: err });
        emitToast("warning", "Storage write issue", "Could not save a task. Your changes may not persist.", err);
        return null;
      }
    });
  };

  const putTasks = async (tasks, { reason = "task:putMany", backup = true, snapshot = true } = {}) => {
    await ensureReady();

    const list = Array.isArray(tasks) ? tasks : [];
    if (!list.length) return { written: 0, failed: 0, ids: [] };

    return withLock(async () => {
      if (State.mode !== "idb" || !State.db) {
        const ids = [];
        let failed = 0;

        for (let i = 0; i < list.length; i++) {
          const t = list[i];
          const id = t && t.id != null ? String(t.id) : "";
          if (!id) {
            failed++;
            continue;
          }
          if (backup) {
            const prev = State.mem.tasks.get(id);
            if (prev) State.mem.backup.set(`tasks:${id}`, mkBackup(`tasks:${id}`, prev, "task", `prewrite:${reason}`));
          }
          State.mem.tasks.set(id, t);
          ids.push(id);
        }

        if (ids.length) Emitter.emit("change", { store: "tasks", ids, reason });
        if (snapshot) scheduleSnapshot(reason);

        return { written: ids.length, failed, ids };
      }

      try {
        const r = await idbTasksPutMany(State.db, list, { reason, backup: !!backup });
        if (r && r.ids && r.ids.length) Emitter.emit("change", { store: "tasks", ids: r.ids, reason });
        if (snapshot) scheduleSnapshot(reason);
        return r || { written: 0, failed: list.length, ids: [] };
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "putTasks", error: err });
        emitToast("warning", "Storage write issue", "Could not save tasks. Your changes may not persist.", err);
        return { written: 0, failed: list.length, ids: [] };
      }
    });
  };

  const deleteTaskHard = async (id, { reason = "task:deleteHard", backup = true, snapshot = true } = {}) => {
    await ensureReady();
    const key = String(id || "");
    if (!key) return false;

    return withLock(async () => {
      if (State.mode !== "idb" || !State.db) {
        if (backup) {
          const prev = State.mem.tasks.get(key);
          if (prev) State.mem.backup.set(`tasks:${key}`, mkBackup(`tasks:${key}`, prev, "task", `prewrite:${reason}`));
        }
        const ok = State.mem.tasks.delete(key);
        if (ok) Emitter.emit("change", { store: "tasks", ids: [key], reason });
        if (snapshot) scheduleSnapshot(reason);
        return ok;
      }

      try {
        const ok = await idbTaskDeleteHard(State.db, key, { reason, backup: !!backup });
        if (ok) Emitter.emit("change", { store: "tasks", ids: [key], reason });
        if (snapshot) scheduleSnapshot(reason);
        return !!ok;
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "deleteTaskHard", error: err });
        emitToast("warning", "Storage write issue", "Could not delete the task from storage.", err);
        return false;
      }
    });
  };

  const clearTasks = async ({ reason = "tasks:clear", backup = true, snapshot = true } = {}) => {
    await ensureReady();

    return withLock(async () => {
      if (State.mode !== "idb" || !State.db) {
        if (backup) {
          // Keep a snapshot-like record
          const payload = await createExportObject({ includeBackup: false }).catch(() => null);
          if (payload) State.mem.backup.set(BACKUP_KEYS.SNAPSHOT_PRE_RESET, mkBackup(BACKUP_KEYS.SNAPSHOT_PRE_RESET, payload, "snapshot", reason));
        }
        State.mem.tasks.clear();
        Emitter.emit("change", { store: "tasks", ids: [], reason });
        if (snapshot) scheduleSnapshot(reason);
        return true;
      }

      try {
        const ok = await idbTasksClear(State.db, { backup: !!backup, reason });
        Emitter.emit("change", { store: "tasks", ids: [], reason });
        if (snapshot) scheduleSnapshot(reason);
        return !!ok;
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "clearTasks", error: err });
        emitToast("warning", "Storage write issue", "Could not clear tasks from storage.", err);
        return false;
      }
    });
  };

  /* =========================
     Public Meta API
  ========================= */
  const getMeta = async (key) => {
    await ensureReady();
    const k = String(key || "");
    if (!k) return null;

    return withLock(async () => {
      if (State.mode !== "idb" || !State.db) {
        const rec = State.mem.meta.get(k);
        return rec ? rec.value : null;
      }
      try {
        return await idbMetaGet(State.db, k);
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "getMeta", error: err });
        return null;
      }
    });
  };

  const setMeta = async (key, value, { backup = true, reason = "meta:set", snapshot = false } = {}) => {
    await ensureReady();
    const k = String(key || "");
    if (!k) return false;

    return withLock(async () => {
      if (State.mode !== "idb" || !State.db) {
        if (backup) {
          const prev = State.mem.meta.get(k);
          if (prev) State.mem.backup.set(`meta:${k}`, mkBackup(`meta:${k}`, prev, "meta", `prewrite:${reason}`));
        }
        State.mem.meta.set(k, mkMeta(k, value));
        Emitter.emit("change", { store: "meta", keys: [k], reason });
        if (snapshot) scheduleSnapshot(reason);
        return true;
      }

      try {
        const ok = await idbMetaSet(State.db, k, value, { backup: !!backup, reason });
        if (ok) Emitter.emit("change", { store: "meta", keys: [k], reason });
        if (snapshot) scheduleSnapshot(reason);
        return !!ok;
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "setMeta", error: err });
        emitToast("warning", "Storage write issue", "Could not save settings to storage.", err);
        return false;
      }
    });
  };

  /* =========================
     Export / Import (Safe JSON)
  ========================= */
  const exportDataUnlocked = async ({ includeBackup = false, reason = "export" } = {}) => {
    const payload = await createExportObject({ includeBackup: !!includeBackup });
    const stamp = unixNow();
    if (State.mode === "idb" && State.db) {
      await idbMetaSet(State.db, META_KEYS.LAST_EXPORT_AT, stamp, { backup: false, reason }).catch(() => void 0);
    } else {
      State.mem.meta.set(META_KEYS.LAST_EXPORT_AT, mkMeta(META_KEYS.LAST_EXPORT_AT, stamp));
    }
    setHealth({ lastExportAt: stamp });
    return payload;
  };

  const exportData = async ({ includeBackup = false } = {}) => {
    await ensureReady();

    return withLock(async () => {
      try {
        return await exportDataUnlocked({ includeBackup: !!includeBackup, reason: "export" });
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "exportData", error: err });
        emitToast("warning", "Export failed", "Could not export data from storage.", err);
        return { schema: { version: State.cfg.version, dbName: State.cfg.dbName }, exportedAt: unixNow(), mode: State.mode, meta: {}, tasks: [] };
      }
    });
  };

  const exportJSONString = async ({ includeBackup = false, pretty = true } = {}) => {
    const payload = await exportData({ includeBackup: !!includeBackup });
    try {
      return JSON.stringify(payload, null, pretty ? 2 : 0);
    } catch {
      // Safe fallback: minimal JSON
      return JSON.stringify({
        schema: { version: State.cfg.version, dbName: State.cfg.dbName },
        exportedAt: unixNow(),
        mode: State.mode,
        meta: {},
        tasks: [],
      });
    }
  };

  const parseImportPayload = (payload) => {
    if (!payload) return { ok: false, error: { name: "Error", message: "Empty payload" } };
    if (isStr(payload)) {
      if (payload.length > DEFAULTS.importMaxPayloadBytes) {
        return { ok: false, error: { name: "PayloadError", message: "Import payload exceeds safe size limit" } };
      }
      try {
        const obj = JSON.parse(payload);
        return { ok: true, value: obj };
      } catch (e) {
        return { ok: false, error: normalizeError(e) };
      }
    }
    if (isObj(payload)) return { ok: true, value: payload };
    return { ok: false, error: { name: "Error", message: "Unsupported payload type" } };
  };

  const normalizeImportObject = (obj) => {
    // Accept: {tasks, meta} or nested variants
    if (!isObj(obj)) return { meta: {}, tasks: [] };

    let tasks = Array.isArray(obj.tasks) ? obj.tasks : null;
    let meta = isObj(obj.meta) ? obj.meta : null;

    if (!tasks && isObj(obj.data)) {
      tasks = Array.isArray(obj.data.tasks) ? obj.data.tasks : tasks;
      meta = isObj(obj.data.meta) ? obj.data.meta : meta;
    }

    if (!tasks && Array.isArray(obj.items)) tasks = obj.items;
    if (!meta) meta = {};

    return { meta, tasks: tasks || [] };
  };

  const importData = async (payload, { mode = "merge", validate = "strict", snapshot = true } = {}) => {
    await ensureReady();

    const parsed = parseImportPayload(payload);
    if (!parsed.ok) {
      emitToast("warning", "Import failed", "The import payload could not be parsed as JSON.", parsed.error);
      return { ok: false, imported: 0, updated: 0, skipped: 0, errors: 1, error: parsed.error };
    }

    const normalized = normalizeImportObject(parsed.value);
    const tasksIn = Array.isArray(normalized.tasks) ? normalized.tasks : [];
    const metaIn = isObj(normalized.meta) ? normalized.meta : {};

    // Validate tasks (strict or bestEffort)
    const validTasks = [];
    const invalidCount = { n: 0 };

    for (let i = 0; i < tasksIn.length; i++) {
      const t = tasksIn[i];
      const ok = validateTaskShape(t);
      if (ok) validTasks.push(t);
      else invalidCount.n++;
    }

    if (validate === "strict" && invalidCount.n > 0) {
      emitToast("warning", "Import rejected", "Some tasks were invalid. Import aborted in strict mode.", { invalid: invalidCount.n });
      return { ok: false, imported: 0, updated: 0, skipped: 0, errors: invalidCount.n, error: { name: "ValidationError", message: "Invalid tasks in strict mode" } };
    }

    const modeNorm = mode === "replace" ? "replace" : "merge";

    return withLock(async () => {
      // Snapshot before import (safety)
      if (snapshot) {
        try {
          const current = await exportDataUnlocked({ includeBackup: false, reason: "export:pre-import" });
          if (State.mode === "idb" && State.db) {
            await idbBackupPut(State.db, BACKUP_KEYS.SNAPSHOT_PRE_IMPORT, current, { type: "snapshot", reason: "pre-import" });
          } else {
            memPut(STORES.BACKUP, mkBackup(BACKUP_KEYS.SNAPSHOT_PRE_IMPORT, current, "snapshot", "pre-import"));
          }
        } catch {
          /* noop */
        }
      }

      // Import
      let imported = 0;
      let updated = 0;
      let skipped = 0;
      let errors = invalidCount.n;

      const stamp = unixNow();
      const reason = `import:${modeNorm}`;

      if (State.mode !== "idb" || !State.db) {
        // Memory import
        try {
          if (modeNorm === "replace") {
            State.mem.tasks.clear();
          }

          const existing = State.mem.tasks;

          for (let i = 0; i < validTasks.length; i++) {
            const t = validTasks[i];
            const id = t.id;
            const prev = existing.get(id);

            if (!prev) {
              existing.set(id, t);
              imported++;
              continue;
            }

            const prevUpdated = isNum(prev.updatedAt) ? prev.updatedAt : 0;
            const nextUpdated = isNum(t.updatedAt) ? t.updatedAt : 0;

            if (modeNorm === "replace" || nextUpdated >= prevUpdated) {
              existing.set(id, t);
              updated++;
            } else {
              skipped++;
            }
          }

          // Merge in meta (best-effort; do not overwrite schema unless replace)
          for (const k in metaIn) {
            if (!k) continue;
            if (k === META_KEYS.SCHEMA && modeNorm !== "replace") continue;
            State.mem.meta.set(k, mkMeta(k, metaIn[k]));
          }
          State.mem.meta.set(META_KEYS.LAST_IMPORT_AT, mkMeta(META_KEYS.LAST_IMPORT_AT, stamp));

          Emitter.emit("change", { store: "tasks", ids: [], reason });
          Emitter.emit("change", { store: "meta", keys: [], reason });

          emitToast("success", "Import complete", `Imported ${imported} tasks. Updated ${updated}. Skipped ${skipped}.`, { invalid: invalidCount.n });
          if (snapshot) scheduleSnapshot(reason);

          return { ok: true, imported, updated, skipped, errors };
        } catch (e) {
          const err = normalizeError(e);
          Emitter.emit("error", { op: "importData", error: err });
          emitToast("warning", "Import failed", "An error occurred during import.", err);
          return { ok: false, imported, updated, skipped, errors: errors + 1, error: err };
        }
      }

      // IDB import (chunked for stability)
      const db = State.db;

      try {
        // Build existing map (id -> updatedAt) only if merge and dataset not empty
        const existingUpdatedAt = new Map();

        if (modeNorm === "merge") {
          await withTx(db, [STORES.TASKS], "readonly", async (_tx, s) => {
            const store = s[STORES.TASKS];
            let req = store.openCursor();
            await new Promise((resolve, reject) => {
              req.onerror = () => reject(req.error || new Error("Cursor error"));
              req.onsuccess = (ev) => {
                const cursor = ev.target.result;
                if (!cursor) return resolve();
                const v = cursor.value;
                if (v && isStr(v.id)) {
                  const u = isNum(v.updatedAt) ? v.updatedAt : 0;
                  existingUpdatedAt.set(v.id, u);
                }
                try {
                  cursor.continue();
                } catch (e) {
                  reject(e);
                }
              };
            });
          });
        }

        if (modeNorm === "replace") {
          await idbTasksClear(db, { backup: true, reason: "import:replace:clear" });
        }

        // Chunked put
        const chunkSize = clamp(DEFAULTS.importChunkSize, 64, 2000);
        for (let start = 0; start < validTasks.length; start += chunkSize) {
          const chunk = validTasks.slice(start, start + chunkSize);

          const toWrite = [];
          for (let i = 0; i < chunk.length; i++) {
            const t = chunk[i];
            if (modeNorm === "replace") {
              toWrite.push(t);
              continue;
            }

            const prevU = existingUpdatedAt.get(t.id);
            if (prevU == null) {
              toWrite.push(t);
              imported++;
              continue;
            }

            const nextU = isNum(t.updatedAt) ? t.updatedAt : 0;
            if (nextU >= prevU) {
              toWrite.push(t);
              updated++;
            } else {
              skipped++;
            }
          }

          if (toWrite.length) {
            const r = await idbTasksPutMany(db, toWrite, { reason, backup: true });
            // If replace, count imported by written; else already counted imported/updated above.
            if (modeNorm === "replace") imported += r.written;
            errors += r.failed || 0;
          }
        }

        // Meta merge (best-effort)
        for (const k in metaIn) {
          if (!k) continue;
          if (k === META_KEYS.SCHEMA && modeNorm !== "replace") continue;
          await idbMetaSet(db, k, metaIn[k], { backup: true, reason: "import:meta" }).catch(() => void 0);
        }

        await idbMetaSet(db, META_KEYS.LAST_IMPORT_AT, stamp, { backup: false, reason: "import:stamp" }).catch(() => void 0);
        await idbMetaSet(db, META_KEYS.SCHEMA, { version: State.cfg.version, dbName: State.cfg.dbName }, { backup: false, reason: "import:schema" }).catch(() => void 0);

        Emitter.emit("change", { store: "tasks", ids: [], reason });
        Emitter.emit("change", { store: "meta", keys: [], reason });

        emitToast("success", "Import complete", `Imported ${imported} tasks. Updated ${updated}. Skipped ${skipped}.`, { invalid: invalidCount.n, errors });
        if (snapshot) scheduleSnapshot(reason);

        return { ok: true, imported, updated, skipped, errors };
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "importData", error: err });
        emitToast("warning", "Import failed", "An error occurred during import.", err);
        return { ok: false, imported, updated, skipped, errors: errors + 1, error: err };
      }
    });
  };

  /* =========================
     Reset
  ========================= */
  const reset = async ({ hard = false, preserveBackup = true, reason = "reset" } = {}) => {
    await ensureReady();

    return withLock(async () => {
      if (hard) {
        // Hard reset: delete database (IDB only). Memory fallback clears maps.
        if (State.mode !== "idb") {
          State.mem.tasks.clear();
          State.mem.meta.clear();
          if (!preserveBackup) State.mem.backup.clear();
          State.mem.meta.set(META_KEYS.SCHEMA, mkMeta(META_KEYS.SCHEMA, { version: State.cfg.version, dbName: State.cfg.dbName }));
          State.mem.meta.set(META_KEYS.LAST_HARD_RESET_AT, mkMeta(META_KEYS.LAST_HARD_RESET_AT, unixNow()));
          setHealth({ degraded: true, mode: "memory", taskCount: 0 });
          emitToast("info", "Reset complete", "Local data was cleared (memory mode).");
          return { ok: true, mode: "memory" };
        }

        const dbName = String(State.cfg.dbName || DEFAULT_DB_NAME);

        // Snapshot before deletion (best-effort)
        try {
          const current = await exportDataUnlocked({ includeBackup: false, reason: "export:pre-hard-reset" });
          if (State.db) await idbBackupPut(State.db, BACKUP_KEYS.SNAPSHOT_PRE_RESET, current, { type: "snapshot", reason: `pre-hard-reset:${reason}` });
        } catch {
          /* noop */
        }

        try {
          if (State.db) {
            try {
              State.db.close();
            } catch {
              /* noop */
            }
            State.db = null;
          }

          const del = await deleteDatabase(dbName);
          if (!del.ok) {
            emitToast("warning", "Reset blocked", "Could not fully reset storage (blocked by another tab). Attempting soft reset.");
            // Try soft reset by re-opening (best-effort)
            const reopened = await open().catch(() => ({ ok: false }));
            if (reopened && reopened.ok && State.mode === "idb" && State.db) {
              await idbSoftReset(State.db, { preserveBackup: !!preserveBackup }).catch(() => void 0);
              await idbMetaSet(State.db, META_KEYS.LAST_HARD_RESET_AT, unixNow(), { backup: false, reason: "hardReset->soft" }).catch(() => void 0);
              setHealth({ taskCount: 0, degraded: false });
              emitToast("success", "Reset complete", "Storage was reset (soft) due to a blocked delete.");
              return { ok: true, mode: "idb", softFallback: true };
            }

            // If still not good, memory fallback
            State.mode = "memory";
            State.ready = true;
            setHealth({ mode: "memory", degraded: true, taskCount: 0 });
            emitToast("warning", "Storage degraded", "Storage reset was blocked. Running in memory mode.");
            return { ok: true, mode: "memory", degraded: true };
          }

          // Re-open after deletion
          const reopened = await open().catch(() => ({ ok: false }));
          if (reopened && reopened.ok) {
            if (State.mode === "idb" && State.db) {
              await idbMetaSet(State.db, META_KEYS.LAST_HARD_RESET_AT, unixNow(), { backup: false, reason }).catch(() => void 0);
            } else {
              State.mem.meta.set(META_KEYS.LAST_HARD_RESET_AT, mkMeta(META_KEYS.LAST_HARD_RESET_AT, unixNow()));
            }
            setHealth({ taskCount: 0 });
            emitToast("success", "Reset complete", "Local storage was fully reset.");
            return { ok: true, mode: State.mode };
          }

          emitToast("warning", "Reset incomplete", "Storage was reset but could not be re-opened. Running in memory mode.");
          State.mode = "memory";
          State.ready = true;
          setHealth({ mode: "memory", degraded: true, taskCount: 0 });
          return { ok: true, mode: "memory", degraded: true };
        } catch (e) {
          const err = normalizeError(e);
          Emitter.emit("error", { op: "reset(hard)", error: err });
          emitToast("warning", "Reset failed", "Could not reset storage. Running in memory mode.", err);
          State.mode = "memory";
          State.ready = true;
          setHealth({ mode: "memory", degraded: true });
          return { ok: true, mode: "memory", degraded: true, error: err };
        }
      }

      // Soft reset
      try {
        // Snapshot pre-reset (best-effort)
        try {
          const current = await exportDataUnlocked({ includeBackup: false, reason: "export:pre-soft-reset" });
          if (State.mode === "idb" && State.db) await idbBackupPut(State.db, BACKUP_KEYS.SNAPSHOT_PRE_RESET, current, { type: "snapshot", reason: `pre-soft-reset:${reason}` });
          else memPut(STORES.BACKUP, mkBackup(BACKUP_KEYS.SNAPSHOT_PRE_RESET, current, "snapshot", `pre-soft-reset:${reason}`));
        } catch {
          /* noop */
        }

        if (State.mode !== "idb" || !State.db) {
          State.mem.tasks.clear();
          State.mem.meta.clear();
          if (!preserveBackup) State.mem.backup.clear();
          State.mem.meta.set(META_KEYS.SCHEMA, mkMeta(META_KEYS.SCHEMA, { version: State.cfg.version, dbName: State.cfg.dbName }));
          State.mem.meta.set(META_KEYS.LAST_SOFT_RESET_AT, mkMeta(META_KEYS.LAST_SOFT_RESET_AT, unixNow()));
          setHealth({ taskCount: 0, degraded: true, mode: "memory" });
          emitToast("success", "Reset complete", "Local data was cleared (memory mode).");
          return { ok: true, mode: "memory", degraded: true };
        }

        await idbSoftReset(State.db, { preserveBackup: !!preserveBackup });
        setHealth({ taskCount: 0, degraded: false });
        emitToast("success", "Reset complete", "Local storage was reset.");
        scheduleSnapshot("post-reset");
        return { ok: true, mode: "idb", degraded: false };
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "reset(soft)", error: err });
        emitToast("warning", "Reset failed", "Could not reset storage reliably. Attempting recovery.", err);
        await recoverIfNeeded().catch(() => void 0);
        return { ok: false, error: err };
      }
    });
  };

  /* =========================
     Flush
  ========================= */
  const flush = async () => {
    await ensureReady();
    // If a snapshot is scheduled, run it now (best-effort)
    return withLock(async () => {
      if (State.snapshotTimer) {
        try {
          g.clearTimeout(State.snapshotTimer);
        } catch {
          /* noop */
        }
        State.snapshotTimer = 0;
      }
      if (State.snapshotPending) {
        State.snapshotPending = false;
        await snapshotBackup(State.snapshotReason || "flush", { rotate: true }).catch(() => void 0);
      }
      return true;
    });
  };

  /* =========================
     Public API Surface
  ========================= */
  App.StorageEngine = Object.freeze({
    __isStorageEngine: true,

    // Events
    on: Emitter.on,

    // Lifecycle
    init,
    destroy,

    // State
    isReady: () => !!State.ready,
    getMode: () => State.mode,
    getHealth: () => ({ ...State.lastHealth }),

    // Validation / Recovery
    validate: () => withLock(async () => validateDatabase().catch((e) => ({ ok: false, issues: [{ code: "VALIDATE_THROW", error: normalizeError(e) }] }))),
    recoverIfNeeded: () => withLock(async () => recoverIfNeeded().catch((e) => ({ ok: false, error: normalizeError(e) }))),

    // Tasks
    getTask,
    getAllTasks,
    putTask,
    putTasks,
    deleteTaskHard,
    clearTasks,

    // Meta
    getMeta,
    setMeta,

    // Backup
    snapshotBackup: (reason, opts) => withLock(async () => snapshotBackup(reason, opts).catch((e) => ({ ok: false, error: normalizeError(e) }))),

    // Export/Import
    exportData,
    exportJSONString,
    importData,

    // Reset
    reset,

    // Flush pending work (snapshots)
    flush,
  });
})();
