/* task.engine.js — App.TaskEngine
   Strict Task Domain Engine (Enterprise-Grade)
   - Full required data model enforcement
   - Immutable updates (never mutates inputs or cached tasks)
   - Soft delete only
   - Dependency validation (existence, self, cycles) + optional gating for status transitions
   - Recurring task generation (timezone-aware where possible using Intl)
   - Subtasks (embedded, max depth 2) with defensive path ops
   - Safe time accumulation (tracked/estimate minutes)
   - Order management (fractional insert + renormalize)
   - Promise-based API + event emitter
*/
(function () {
  "use strict";

  const g = window;
  const App = (g.App = g.App || {});
  if (App.TaskEngine && App.TaskEngine.__isTaskEngine) return;

  /* =========================
     Utilities
  ========================= */
  const hasPerf = !!(g.performance && typeof g.performance.now === "function");
  const now = () => (hasPerf ? g.performance.now() : Date.now());
  const unixNow = () => Date.now();

  const isObj = (v) => v !== null && typeof v === "object";
  const isArr = (v) => Array.isArray(v);
  const isFn = (v) => typeof v === "function";
  const isStr = (v) => typeof v === "string";
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const clamp = (v, min, max) => (v < min ? min : v > max ? max : v);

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
      return `t_${n.toString(16)}_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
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

  const shallowClone = (o) => (isObj(o) ? Object.assign({}, o) : o);

  const uniqStrings = (arr, { max = 64, trim = true, lower = false } = {}) => {
    const out = [];
    const seen = new Set();
    const src = isArr(arr) ? arr : [];
    for (let i = 0; i < src.length; i++) {
      const raw = src[i];
      if (!isStr(raw)) continue;
      let s = raw;
      if (trim) s = s.trim();
      if (!s) continue;
      if (lower) s = s.toLowerCase();
      if (seen.has(s)) continue;
      seen.add(s);
      out.push(s);
      if (out.length >= max) break;
    }
    return out;
  };

  const safeInt = (n, fallback = 0) => {
    if (isNum(n)) return Math.trunc(n);
    if (isStr(n) && n.trim()) {
      const p = parseFloat(n);
      return Number.isFinite(p) ? Math.trunc(p) : fallback;
    }
    return fallback;
  };

  const safeFloat = (n, fallback = 0) => {
    if (isNum(n)) return n;
    if (isStr(n) && n.trim()) {
      const p = parseFloat(n);
      return Number.isFinite(p) ? p : fallback;
    }
    return fallback;
  };

  const safeTimestamp = (v, allowNull = true) => {
    if (v == null) return allowNull ? null : unixNow();
    if (isNum(v)) return Number.isFinite(v) ? v : (allowNull ? null : unixNow());
    if (isStr(v)) {
      const s = v.trim();
      if (!s) return allowNull ? null : unixNow();
      const p = Date.parse(s);
      return Number.isFinite(p) ? p : (allowNull ? null : unixNow());
    }
    return allowNull ? null : unixNow();
  };

  const defaultTimeZone = (() => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return tz && isStr(tz) ? tz : "UTC";
    } catch {
      return "UTC";
    }
  })();

  /* =========================
     Event Emitter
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
      for (let i = 0; i < snapshot.length; i++) safe(snapshot[i])(payload);
    };

    const clear = () => map.clear();

    return Object.freeze({ on, emit, clear });
  }

  const Emitter = createEmitter();

  /* =========================
     Strict Domain Constants
  ========================= */
  const STATUS = Object.freeze({
    TODO: "todo",
    DOING: "doing",
    BLOCKED: "blocked",
    DONE: "done",
    ARCHIVED: "archived",
  });

  const STATUS_SET = new Set(Object.values(STATUS));

  const PRIORITY = Object.freeze({
    LOW: 0,
    NORMAL: 1,
    HIGH: 2,
    URGENT: 3,
  });

  const PRIORITY_MAX = 3;

  const ORDER_STEP = 1000;

  const MODEL_KEYS = Object.freeze([
    "id",
    "title",
    "description",
    "createdAt",
    "updatedAt",
    "dueAt",
    "timezone",
    "status",
    "priority",
    "labels",
    "notes",
    "attachments",
    "subtasks",
    "recurrence",
    "dependencies",
    "estimateMinutes",
    "trackedMinutes",
    "order",
    "deletedAt",
  ]);

  /* =========================
     Timezone Math (Intl-based, defensive)
     - Provides best-effort timezone-aware calendar arithmetic (DST-safe)
  ========================= */
  const TZ = (() => {
    const dtfCache = new Map();

    const getFormatter = (timeZone) => {
      const tz = isStr(timeZone) && timeZone ? timeZone : defaultTimeZone;
      let fmt = dtfCache.get(tz);
      if (fmt) return fmt;
      try {
        fmt = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        });
        dtfCache.set(tz, fmt);
        return fmt;
      } catch {
        // Fallback: local timezone formatter
        fmt = new Intl.DateTimeFormat("en-US", {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        });
        dtfCache.set(tz, fmt);
        return fmt;
      }
    };

    const partsToObj = (parts) => {
      const o = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (!p || !p.type) continue;
        const v = p.value;
        if (!v) continue;
        const n = parseInt(v, 10);
        if (!Number.isFinite(n)) continue;
        if (p.type === "year") o.year = n;
        else if (p.type === "month") o.month = n;
        else if (p.type === "day") o.day = n;
        else if (p.type === "hour") o.hour = n;
        else if (p.type === "minute") o.minute = n;
        else if (p.type === "second") o.second = n;
      }
      return o;
    };

    const getZonedParts = (ts, timeZone) => {
      const t = isNum(ts) ? ts : unixNow();
      const fmt = getFormatter(timeZone);
      try {
        const parts = fmt.formatToParts(new Date(t));
        return partsToObj(parts);
      } catch {
        const d = new Date(t);
        return {
          year: d.getFullYear(),
          month: d.getMonth() + 1,
          day: d.getDate(),
          hour: d.getHours(),
          minute: d.getMinutes(),
          second: d.getSeconds(),
        };
      }
    };

    const getOffsetMs = (timeZone, ts) => {
      // Offset = (local wall clock expressed as UTC) - actual UTC
      const p = getZonedParts(ts, timeZone);
      const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
      return asUTC - ts;
    };

    const zonedPartsToTimestamp = (parts, timeZone) => {
      const p = parts && isObj(parts) ? parts : { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
      const utc = Date.UTC(p.year, p.month - 1, p.day, p.hour || 0, p.minute || 0, p.second || 0);

      // Iterative adjustment (DST boundaries)
      let ts = utc - getOffsetMs(timeZone, utc);
      ts = utc - getOffsetMs(timeZone, ts);
      return ts;
    };

    const weekdayFromYMD = (year, month, day) => {
      // Weekday is invariant for a given calendar date; safe to compute in UTC
      return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    };

    const daysInMonth = (year, month) => {
      return new Date(Date.UTC(year, month, 0)).getUTCDate();
    };

    const addDays = (ts, days, timeZone) => {
      const p = getZonedParts(ts, timeZone);
      const d = new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second));
      d.setUTCDate(d.getUTCDate() + safeInt(days, 0));
      return zonedPartsToTimestamp(
        { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds() },
        timeZone
      );
    };

    const addMonthsKeepDay = (ts, months, timeZone, anchorDay) => {
      const p = getZonedParts(ts, timeZone);
      const d = new Date(Date.UTC(p.year, p.month - 1, 1, p.hour, p.minute, p.second));
      d.setUTCMonth(d.getUTCMonth() + safeInt(months, 0));
      const year = d.getUTCFullYear();
      const month = d.getUTCMonth() + 1;
      const dim = daysInMonth(year, month);
      const day = clamp(safeInt(anchorDay, p.day), 1, dim);
      return zonedPartsToTimestamp({ year, month, day, hour: p.hour, minute: p.minute, second: p.second }, timeZone);
    };

    const addYearsKeepMonthDay = (ts, years, timeZone, anchorMonth, anchorDay) => {
      const p = getZonedParts(ts, timeZone);
      const year = p.year + safeInt(years, 0);
      const month = clamp(safeInt(anchorMonth, p.month), 1, 12);
      const dim = daysInMonth(year, month);
      const day = clamp(safeInt(anchorDay, p.day), 1, dim);
      return zonedPartsToTimestamp({ year, month, day, hour: p.hour, minute: p.minute, second: p.second }, timeZone);
    };

    return Object.freeze({
      getZonedParts,
      getOffsetMs,
      zonedPartsToTimestamp,
      weekdayFromYMD,
      daysInMonth,
      addDays,
      addMonthsKeepDay,
      addYearsKeepMonthDay,
    });
  })();

  /* =========================
     Deep Freeze (depth-limited)
  ========================= */
  const deepFreeze2 = (obj) => {
    if (!isObj(obj)) return obj;
    try {
      Object.freeze(obj);
    } catch {
      /* noop */
    }

    const freezeArray = (arr, depth) => {
      if (!isArr(arr)) return;
      try {
        Object.freeze(arr);
      } catch {
        /* noop */
      }
      if (depth <= 0) return;
      for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        if (isObj(v)) freezeObject(v, depth - 1);
      }
    };

    const freezeObject = (o, depth) => {
      if (!isObj(o)) return;
      try {
        Object.freeze(o);
      } catch {
        /* noop */
      }
      if (depth <= 0) return;
      for (const k in o) {
        const v = o[k];
        if (isArr(v)) freezeArray(v, depth - 1);
        else if (isObj(v)) freezeObject(v, depth - 1);
      }
    };

    freezeObject(obj, 3); // safe for our model (subtasks max depth 2)
    return obj;
  };

  /* =========================
     Task Normalization / Validation
  ========================= */
  const normalizePriority = (p) => {
    if (isNum(p)) return clamp(Math.trunc(p), 0, PRIORITY_MAX);
    if (isStr(p)) {
      const s = p.trim().toLowerCase();
      if (s === "low") return PRIORITY.LOW;
      if (s === "normal" || s === "med" || s === "medium") return PRIORITY.NORMAL;
      if (s === "high") return PRIORITY.HIGH;
      if (s === "urgent" || s === "critical") return PRIORITY.URGENT;
      const n = parseFloat(s);
      if (Number.isFinite(n)) return clamp(Math.trunc(n), 0, PRIORITY_MAX);
    }
    return PRIORITY.NORMAL;
  };

  const normalizeStatus = (s) => {
    if (!isStr(s)) return STATUS.TODO;
    const v = s.trim().toLowerCase();
    return STATUS_SET.has(v) ? v : STATUS.TODO;
  };

  const normalizeAttachment = (a) => {
    const o = isObj(a) ? a : {};
    const id = isStr(o.id) && o.id.trim() ? o.id.trim() : uid();
    const name = isStr(o.name) ? o.name.trim().slice(0, 160) : "attachment";
    const type = isStr(o.type) ? o.type.trim().slice(0, 80) : "application/octet-stream";
    const size = clamp(safeInt(o.size, 0), 0, 2_147_483_647);
    const url = isStr(o.url) && o.url.trim() ? o.url.trim().slice(0, 4096) : null;
    const createdAt = isNum(o.createdAt) ? o.createdAt : unixNow();
    return Object.freeze({ id, name, type, size, url, createdAt });
  };

  const normalizeRecurrence = (r, { anchorAt, timeZone } = {}) => {
    if (!r || !isObj(r)) return null;

    const freqRaw = isStr(r.freq) ? r.freq.trim().toLowerCase() : isStr(r.type) ? r.type.trim().toLowerCase() : "";
    const freq = freqRaw === "daily" || freqRaw === "weekly" || freqRaw === "monthly" || freqRaw === "yearly" ? freqRaw : null;
    if (!freq) return null;

    const interval = clamp(safeInt(r.interval, 1), 1, 3650);

    const byWeekday = isArr(r.byWeekday)
      ? r.byWeekday
          .map((x) => safeInt(x, -1))
          .filter((x) => x >= 0 && x <= 6)
      : null;

    const byMonthDay = isArr(r.byMonthDay)
      ? r.byMonthDay
          .map((x) => safeInt(x, -1))
          .filter((x) => x >= 1 && x <= 31)
      : null;

    const until = safeTimestamp(r.until, true);
    const count = r.count == null ? null : clamp(safeInt(r.count, 0), 1, 100000);
    const seriesId = isStr(r.seriesId) && r.seriesId.trim() ? r.seriesId.trim() : uid();
    const occurrence = clamp(safeInt(r.occurrence, 1), 1, 100000);

    const anchor = isNum(r.anchorAt) ? r.anchorAt : isNum(anchorAt) ? anchorAt : unixNow();
    const tz = isStr(r.timeZone) && r.timeZone ? r.timeZone : isStr(timeZone) && timeZone ? timeZone : defaultTimeZone;

    const lastCompletedAt = safeTimestamp(r.lastCompletedAt, true);
    const lastGeneratedAt = safeTimestamp(r.lastGeneratedAt, true);

    const rule = Object.freeze({
      freq,
      interval,
      byWeekday: byWeekday && byWeekday.length ? Object.freeze(byWeekday.slice(0, 7)) : null,
      byMonthDay: byMonthDay && byMonthDay.length ? Object.freeze(byMonthDay.slice(0, 31)) : null,
      until,
      count,
      seriesId,
      occurrence,
      anchorAt: anchor,
      timeZone: tz,
      lastCompletedAt,
      lastGeneratedAt,
    });

    return rule;
  };

  const normalizeSubtask = (st, depth, { timeZone, baseNow } = {}) => {
    const o = isObj(st) ? st : {};

    const id = isStr(o.id) && o.id.trim() ? o.id.trim() : uid();
    const createdAt = isNum(o.createdAt) ? o.createdAt : baseNow;
    const updatedAt = isNum(o.updatedAt) ? o.updatedAt : createdAt;

    const title = isStr(o.title) ? o.title.trim().slice(0, 220) : "Untitled subtask";
    const description = isStr(o.description) ? o.description.trim().slice(0, 2000) : "";
    const notes = isStr(o.notes) ? o.notes.trim().slice(0, 12000) : "";

    const status = normalizeStatus(o.status);
    const priority = normalizePriority(o.priority);

    const labels = uniqStrings(o.labels, { max: 24, trim: true, lower: false });
    const dependencies = uniqStrings(o.dependencies, { max: 64, trim: true, lower: false }).filter((x) => x !== id);

    const estimateMinutes = clamp(safeInt(o.estimateMinutes, 0), 0, 1_000_000_000);
    const trackedMinutes = clamp(safeInt(o.trackedMinutes, 0), 0, 1_000_000_000);

    const dueAt = safeTimestamp(o.dueAt, true);
    const tz = isStr(o.timezone) && o.timezone.trim() ? o.timezone.trim() : isStr(timeZone) && timeZone ? timeZone : defaultTimeZone;

    const order = isNum(o.order) ? o.order : safeFloat(o.order, 0);
    const deletedAt = safeTimestamp(o.deletedAt, true);

    const attachmentsRaw = isArr(o.attachments) ? o.attachments : [];
    const attachments = attachmentsRaw.slice(0, 50).map(normalizeAttachment);

    let subtasks = [];
    if (depth < 2 && isArr(o.subtasks) && o.subtasks.length) {
      subtasks = o.subtasks.slice(0, 200).map((x) => normalizeSubtask(x, depth + 1, { timeZone: tz, baseNow }));
    } else {
      subtasks = [];
    }

    // recurrence on subtasks is allowed but optional; keep null unless valid
    const recurrence = normalizeRecurrence(o.recurrence, { anchorAt: dueAt || createdAt, timeZone: tz });

    const out = {
      id,
      title,
      description,
      createdAt,
      updatedAt: updatedAt < createdAt ? createdAt : updatedAt,
      dueAt,
      timezone: tz,
      status,
      priority,
      labels: Object.freeze(labels),
      notes,
      attachments: Object.freeze(attachments),
      subtasks: Object.freeze(subtasks),
      recurrence,
      dependencies: Object.freeze(dependencies),
      estimateMinutes,
      trackedMinutes,
      order,
      deletedAt,
    };

    // Ensure full model keys exist for subtasks too
    for (let i = 0; i < MODEL_KEYS.length; i++) {
      const k = MODEL_KEYS[i];
      if (!(k in out)) out[k] = null;
    }

    return deepFreeze2(out);
  };

  const normalizeTask = (t, { baseNow, timeZone, orderHint } = {}) => {
    const o = isObj(t) ? t : {};

    const id = isStr(o.id) && o.id.trim() ? o.id.trim() : uid();
    const createdAt = isNum(o.createdAt) ? o.createdAt : baseNow;
    const updatedAt = isNum(o.updatedAt) ? o.updatedAt : createdAt;

    const title = isStr(o.title) ? o.title.trim().slice(0, 220) : "Untitled";
    const description = isStr(o.description) ? o.description.trim().slice(0, 2000) : "";
    const notes = isStr(o.notes) ? o.notes.trim().slice(0, 12000) : "";

    const dueAt = safeTimestamp(o.dueAt, true);
    const tz = isStr(o.timezone) && o.timezone.trim() ? o.timezone.trim() : isStr(timeZone) && timeZone ? timeZone : defaultTimeZone;

    const status = normalizeStatus(o.status);
    const priority = normalizePriority(o.priority);

    const labels = uniqStrings(o.labels, { max: 32, trim: true, lower: false });

    const dependencies = uniqStrings(o.dependencies, { max: 96, trim: true, lower: false }).filter((x) => x !== id);

    const estimateMinutes = clamp(safeInt(o.estimateMinutes, 0), 0, 1_000_000_000);
    const trackedMinutes = clamp(safeInt(o.trackedMinutes, 0), 0, 1_000_000_000);

    const deletedAt = safeTimestamp(o.deletedAt, true);

    const attachmentsRaw = isArr(o.attachments) ? o.attachments : [];
    const attachments = attachmentsRaw.slice(0, 80).map(normalizeAttachment);

    const subtasksRaw = isArr(o.subtasks) ? o.subtasks : [];
    const subtasks = subtasksRaw.slice(0, 500).map((x) => normalizeSubtask(x, 1, { timeZone: tz, baseNow }));

    const order = isNum(o.order) ? o.order : isStr(o.order) ? safeFloat(o.order, orderHint) : orderHint;

    const recurrence = normalizeRecurrence(o.recurrence, { anchorAt: dueAt || createdAt, timeZone: tz });

    const out = {
      id,
      title,
      description,
      createdAt,
      updatedAt: updatedAt < createdAt ? createdAt : updatedAt,
      dueAt,
      timezone: tz,
      status,
      priority,
      labels: Object.freeze(labels),
      notes,
      attachments: Object.freeze(attachments),
      subtasks: Object.freeze(subtasks),
      recurrence,
      dependencies: Object.freeze(dependencies),
      estimateMinutes,
      trackedMinutes,
      order,
      deletedAt,
    };

    // Guarantee required keys exist
    for (let i = 0; i < MODEL_KEYS.length; i++) {
      const k = MODEL_KEYS[i];
      if (!(k in out)) out[k] = null;
    }

    return deepFreeze2(out);
  };

  const validateTaskStrict = (task) => {
    if (!isObj(task)) return { ok: false, error: { name: "ValidationError", message: "Task is not an object" } };

    for (let i = 0; i < MODEL_KEYS.length; i++) {
      const k = MODEL_KEYS[i];
      if (!(k in task)) return { ok: false, error: { name: "ValidationError", message: `Missing field: ${k}` } };
    }

    if (!isStr(task.id) || !task.id) return { ok: false, error: { name: "ValidationError", message: "Invalid id" } };
    if (!isStr(task.title)) return { ok: false, error: { name: "ValidationError", message: "Invalid title" } };
    if (!isNum(task.createdAt)) return { ok: false, error: { name: "ValidationError", message: "Invalid createdAt" } };
    if (!isNum(task.updatedAt)) return { ok: false, error: { name: "ValidationError", message: "Invalid updatedAt" } };

    if (!(task.dueAt == null || isNum(task.dueAt))) return { ok: false, error: { name: "ValidationError", message: "Invalid dueAt" } };
    if (!isStr(task.timezone) || !task.timezone) return { ok: false, error: { name: "ValidationError", message: "Invalid timezone" } };

    if (!isStr(task.status) || !STATUS_SET.has(task.status)) return { ok: false, error: { name: "ValidationError", message: "Invalid status" } };
    if (!isNum(task.priority) || task.priority < 0 || task.priority > PRIORITY_MAX) return { ok: false, error: { name: "ValidationError", message: "Invalid priority" } };

    if (!isArr(task.labels)) return { ok: false, error: { name: "ValidationError", message: "Invalid labels" } };
    if (!isArr(task.attachments)) return { ok: false, error: { name: "ValidationError", message: "Invalid attachments" } };
    if (!isArr(task.subtasks)) return { ok: false, error: { name: "ValidationError", message: "Invalid subtasks" } };

    if (!(task.recurrence == null || isObj(task.recurrence))) return { ok: false, error: { name: "ValidationError", message: "Invalid recurrence" } };
    if (!isArr(task.dependencies)) return { ok: false, error: { name: "ValidationError", message: "Invalid dependencies" } };

    if (!isNum(task.estimateMinutes) || task.estimateMinutes < 0) return { ok: false, error: { name: "ValidationError", message: "Invalid estimateMinutes" } };
    if (!isNum(task.trackedMinutes) || task.trackedMinutes < 0) return { ok: false, error: { name: "ValidationError", message: "Invalid trackedMinutes" } };

    if (!isNum(task.order)) return { ok: false, error: { name: "ValidationError", message: "Invalid order" } };
    if (!(task.deletedAt == null || isNum(task.deletedAt))) return { ok: false, error: { name: "ValidationError", message: "Invalid deletedAt" } };

    // Subtask depth validation (max depth 2 from root)
    const validateSubDepth = (subs, depth) => {
      if (!isArr(subs)) return true;
      if (depth > 2) return false;
      for (let i = 0; i < subs.length; i++) {
        const s = subs[i];
        if (!isObj(s)) return false;
        for (let j = 0; j < MODEL_KEYS.length; j++) {
          if (!(MODEL_KEYS[j] in s)) return false;
        }
        if (depth === 2 && isArr(s.subtasks) && s.subtasks.length) return false;
        if (!validateSubDepth(s.subtasks, depth + 1)) return false;
      }
      return true;
    };

    if (!validateSubDepth(task.subtasks, 1)) return { ok: false, error: { name: "ValidationError", message: "Subtask depth exceeds max depth 2" } };

    return { ok: true };
  };

  /* =========================
     Recurrence Computation
  ========================= */
  const Recurrence = (() => {
    const computeNextDueAt = (task) => {
      const r = task && task.recurrence && isObj(task.recurrence) ? task.recurrence : null;
      if (!r) return null;

      const tz = isStr(r.timeZone) && r.timeZone ? r.timeZone : task.timezone || defaultTimeZone;

      const base = isNum(task.dueAt) ? task.dueAt : isNum(task.createdAt) ? task.createdAt : unixNow();
      const p = TZ.getZonedParts(base, tz);

      const freq = r.freq;
      const interval = clamp(safeInt(r.interval, 1), 1, 3650);

      const until = isNum(r.until) ? r.until : null;
      const count = isNum(r.count) ? clamp(safeInt(r.count, 1), 1, 100000) : null;
      const occurrence = clamp(safeInt(r.occurrence, 1), 1, 100000);

      if (count != null && occurrence >= count) return null;

      // Anchor for weekly schedules
      const anchorAt = isNum(r.anchorAt) ? r.anchorAt : base;
      const anchorParts = TZ.getZonedParts(anchorAt, tz);
      const anchorYMD = { year: anchorParts.year, month: anchorParts.month, day: anchorParts.day };

      const anchorDay = anchorParts.day;
      const anchorMonth = anchorParts.month;

      let nextTs = null;

      if (freq === "daily") {
        nextTs = TZ.addDays(base, interval, tz);
      } else if (freq === "weekly") {
        const byWeekday = isArr(r.byWeekday) && r.byWeekday.length ? r.byWeekday.slice(0) : null;

        if (!byWeekday) {
          nextTs = TZ.addDays(base, interval * 7, tz);
        } else {
          // Find next day that matches weekday and aligns with interval weeks from anchor date.
          const weekdays = byWeekday
            .map((x) => safeInt(x, -1))
            .filter((x) => x >= 0 && x <= 6)
            .sort((a, b) => a - b);

          if (!weekdays.length) {
            nextTs = TZ.addDays(base, interval * 7, tz);
          } else {
            const curW = TZ.weekdayFromYMD(p.year, p.month, p.day);
            const maxSearchDays = clamp(interval * 7 * 6, 14, 3650); // defensive
            let found = null;

            for (let d = 1; d <= maxSearchDays; d++) {
              const candTs = TZ.addDays(base, d, tz);
              const cp = TZ.getZonedParts(candTs, tz);
              const cw = TZ.weekdayFromYMD(cp.year, cp.month, cp.day);
              if (!weekdays.includes(cw)) continue;

              // Weeks difference from anchor
              const anchorUtc = Date.UTC(anchorYMD.year, anchorYMD.month - 1, anchorYMD.day);
              const candUtc = Date.UTC(cp.year, cp.month - 1, cp.day);
              const daysDiff = Math.floor((candUtc - anchorUtc) / 86400000);
              const weeksDiff = Math.floor(daysDiff / 7);
              if (weeksDiff < 0) continue;
              if (weeksDiff % interval !== 0) continue;

              found = candTs;
              break;
            }

            nextTs = found != null ? found : TZ.addDays(base, interval * 7, tz);
          }
        }
      } else if (freq === "monthly") {
        const byMonthDay = isArr(r.byMonthDay) && r.byMonthDay.length ? r.byMonthDay.slice(0) : null;
        if (!byMonthDay) {
          nextTs = TZ.addMonthsKeepDay(base, interval, tz, anchorDay);
        } else {
          // Next month occurrence: choose smallest valid day in target month >= current day+1 else next interval month.
          const days = byMonthDay
            .map((x) => safeInt(x, -1))
            .filter((x) => x >= 1 && x <= 31)
            .sort((a, b) => a - b);

          if (!days.length) {
            nextTs = TZ.addMonthsKeepDay(base, interval, tz, anchorDay);
          } else {
            // Try within current month first
            const dim = TZ.daysInMonth(p.year, p.month);
            const curDay = p.day;

            let candDay = null;
            for (let i = 0; i < days.length; i++) {
              const d = days[i];
              if (d > curDay && d <= dim) {
                candDay = d;
                break;
              }
            }

            if (candDay != null) {
              nextTs = TZ.zonedPartsToTimestamp({ year: p.year, month: p.month, day: candDay, hour: p.hour, minute: p.minute, second: p.second }, tz);
            } else {
              // Next interval month, choose first day in list clamped to month
              const targetBase = TZ.addMonthsKeepDay(base, interval, tz, 1);
              const tp = TZ.getZonedParts(targetBase, tz);
              const tdim = TZ.daysInMonth(tp.year, tp.month);
              const d0 = clamp(days[0], 1, tdim);
              nextTs = TZ.zonedPartsToTimestamp({ year: tp.year, month: tp.month, day: d0, hour: tp.hour, minute: tp.minute, second: tp.second }, tz);
            }
          }
        }
      } else if (freq === "yearly") {
        nextTs = TZ.addYearsKeepMonthDay(base, interval, tz, anchorMonth, anchorDay);
      }

      if (nextTs != null && until != null && isNum(until) && nextTs > until) return null;
      return nextTs;
    };

    const shouldGenerateOnCompletion = (prevTask, nextTask) => {
      if (!prevTask || !nextTask) return false;
      const prevDone = prevTask.status === STATUS.DONE;
      const nextDone = nextTask.status === STATUS.DONE;
      if (prevDone || !nextDone) return false;
      if (!nextTask.recurrence) return false;
      // Prevent duplicate generation if completion toggled rapidly
      const r = nextTask.recurrence;
      const lc = isNum(r.lastCompletedAt) ? r.lastCompletedAt : null;
      if (lc != null && Math.abs(nextTask.updatedAt - lc) < 50) return false;
      return true;
    };

    const buildNextTaskFrom = (completedTask) => {
      const r = completedTask.recurrence;
      if (!r) return null;
      const nextDue = computeNextDueAt(completedTask);
      if (nextDue == null) return null;

      const occurrence = clamp(safeInt(r.occurrence, 1) + 1, 1, 100000);
      const tz = r.timeZone || completedTask.timezone || defaultTimeZone;

      const baseNow = unixNow();
      const nextId = uid();

      const nextRecurrence = normalizeRecurrence(
        {
          freq: r.freq,
          interval: r.interval,
          byWeekday: r.byWeekday || null,
          byMonthDay: r.byMonthDay || null,
          until: r.until || null,
          count: r.count || null,
          seriesId: r.seriesId || uid(),
          occurrence,
          anchorAt: r.anchorAt || (completedTask.dueAt || completedTask.createdAt),
          timeZone: tz,
          lastCompletedAt: null,
          lastGeneratedAt: null,
        },
        { anchorAt: r.anchorAt, timeZone: tz }
      );

      const seed = {
        id: nextId,
        title: completedTask.title,
        description: completedTask.description,
        createdAt: baseNow,
        updatedAt: baseNow,
        dueAt: nextDue,
        timezone: tz,
        status: STATUS.TODO,
        priority: completedTask.priority,
        labels: completedTask.labels,
        notes: completedTask.notes,
        attachments: completedTask.attachments,
        subtasks: [], // new occurrence starts clean; UI can choose to copy if desired
        recurrence: nextRecurrence,
        dependencies: completedTask.dependencies, // validated later
        estimateMinutes: completedTask.estimateMinutes,
        trackedMinutes: 0,
        order: completedTask.order + ORDER_STEP,
        deletedAt: null,
      };

      return normalizeTask(seed, { baseNow, timeZone: tz, orderHint: seed.order });
    };

    const stampCompletion = (task) => {
      const r = task.recurrence;
      if (!r) return task;
      const nextR = normalizeRecurrence(
        {
          ...r,
          lastCompletedAt: task.updatedAt,
          lastGeneratedAt: r.lastGeneratedAt || null,
          occurrence: safeInt(r.occurrence, 1),
        },
        { anchorAt: r.anchorAt, timeZone: r.timeZone }
      );
      const patched = shallowClone(task);
      patched.recurrence = nextR;
      return deepFreeze2(patched);
    };

    const stampGenerated = (task) => {
      const r = task.recurrence;
      if (!r) return task;
      const nextR = normalizeRecurrence(
        {
          ...r,
          lastGeneratedAt: unixNow(),
          occurrence: safeInt(r.occurrence, 1),
        },
        { anchorAt: r.anchorAt, timeZone: r.timeZone }
      );
      const patched = shallowClone(task);
      patched.recurrence = nextR;
      return deepFreeze2(patched);
    };

    return Object.freeze({
      computeNextDueAt,
      shouldGenerateOnCompletion,
      buildNextTaskFrom,
      stampCompletion,
      stampGenerated,
    });
  })();

  /* =========================
     Dependency Graph Validation
  ========================= */
  const Dependencies = (() => {
    const sanitize = (task, idSet, deletedSet) => {
      const deps = isArr(task.dependencies) ? task.dependencies : [];
      const out = [];
      const seen = new Set();
      for (let i = 0; i < deps.length; i++) {
        const d = deps[i];
        if (!isStr(d) || !d.trim()) continue;
        const depId = d.trim();
        if (depId === task.id) continue;
        if (seen.has(depId)) continue;
        // Must exist and not be deleted
        if (!idSet.has(depId)) continue;
        if (deletedSet.has(depId)) continue;
        seen.add(depId);
        out.push(depId);
        if (out.length >= 96) break;
      }
      return Object.freeze(out);
    };

    const buildAdj = (tasksById, { includeDeleted = false } = {}) => {
      const adj = new Map();
      const ids = Array.from(tasksById.keys());
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const t = tasksById.get(id);
        if (!t) continue;
        const isDel = isNum(t.deletedAt) && t.deletedAt > 0;
        if (!includeDeleted && isDel) continue;
        const deps = isArr(t.dependencies) ? t.dependencies : [];
        adj.set(id, deps.filter((x) => isStr(x) && x && x !== id));
      }
      return adj;
    };

    const detectCycles = (adj) => {
      const WHITE = 0;
      const GRAY = 1;
      const BLACK = 2;

      const color = new Map();
      const parent = new Map();
      const cycles = [];

      const visit = (u) => {
        color.set(u, GRAY);
        const deps = adj.get(u) || [];
        for (let i = 0; i < deps.length; i++) {
          const v = deps[i];
          if (!adj.has(v)) continue;
          const c = color.get(v) || WHITE;
          if (c === WHITE) {
            parent.set(v, u);
            visit(v);
          } else if (c === GRAY) {
            // Back-edge found -> cycle. Reconstruct.
            const cyc = [v];
            let cur = u;
            let guard = 0;
            while (cur && cur !== v && guard++ < 10000) {
              cyc.push(cur);
              cur = parent.get(cur);
            }
            cyc.push(v);
            cycles.push(cyc.reverse());
          }
        }
        color.set(u, BLACK);
      };

      const nodes = Array.from(adj.keys());
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if ((color.get(n) || WHITE) === WHITE) visit(n);
      }

      // Deduplicate cycles (best-effort)
      const uniq = [];
      const seen = new Set();
      for (let i = 0; i < cycles.length; i++) {
        const c = cycles[i];
        const key = c.join(">");
        if (seen.has(key)) continue;
        seen.add(key);
        uniq.push(c);
      }

      return uniq;
    };

    const wouldIntroduceCycle = (adj, taskId, newDeps) => {
      // Check if any dependency can reach taskId
      const deps = isArr(newDeps) ? newDeps : [];
      if (!deps.length) return false;

      const target = taskId;
      const seen = new Set();

      const dfs = (u) => {
        if (u === target) return true;
        if (seen.has(u)) return false;
        seen.add(u);

        const out = adj.get(u) || [];
        for (let i = 0; i < out.length; i++) {
          const v = out[i];
          if (!adj.has(v)) continue;
          if (dfs(v)) return true;
        }
        return false;
      };

      for (let i = 0; i < deps.length; i++) {
        const d = deps[i];
        if (!adj.has(d)) continue;
        if (dfs(d)) return true;
      }
      return false;
    };

    return Object.freeze({
      sanitize,
      buildAdj,
      detectCycles,
      wouldIntroduceCycle,
    });
  })();

  /* =========================
     State / Lock
  ========================= */
  const State = {
    inited: false,
    destroyed: false,
    ready: false,

    /** @type {any|null} */
    storage: null,

    cfg: {
      timeZone: defaultTimeZone,
      enforceDependencyCompletionForDone: true,
      enforceDependencyCompletionForDoing: false,
      autoRepairOnInit: true,
      autoFixCyclesOnInit: true,
      autoSanitizeDependencies: true,
    },

    // Serialization
    queue: Promise.resolve(),

    // Cache
    tasksById: new Map(),
    sortedIds: [],
    maxOrder: 0,
    version: 0,

    // cleanup
    cleanupFns: [],
  };

  const withLock = (fn) => {
    const run = () => Promise.resolve().then(fn);
    const p = State.queue.then(run, run);
    State.queue = p.catch(() => void 0);
    return p;
  };

  const bumpVersion = () => {
    State.version = (State.version + 1) >>> 0;
  };

  const snapshotSorted = () => State.sortedIds.slice(0);

  const isDeleted = (t) => !!(t && isNum(t.deletedAt) && t.deletedAt > 0);

  const ensureStorage = () => {
    const s = State.storage;
    const ok =
      s &&
      isFn(s.getAllTasks) &&
      isFn(s.getTask) &&
      isFn(s.putTask) &&
      isFn(s.putTasks) &&
      isFn(s.setMeta) &&
      isFn(s.getMeta) &&
      isFn(s.on);
    return ok ? s : null;
  };

  /* =========================
     Order Management
  ========================= */
  const Orders = (() => {
    const sortIds = (ids, tasksById) => {
      const list = ids.slice(0);
      list.sort((a, b) => {
        const ta = tasksById.get(a);
        const tb = tasksById.get(b);

        const oa = ta && isNum(ta.order) ? ta.order : 0;
        const ob = tb && isNum(tb.order) ? tb.order : 0;
        if (oa !== ob) return oa - ob;

        const ua = ta && isNum(ta.updatedAt) ? ta.updatedAt : 0;
        const ub = tb && isNum(tb.updatedAt) ? tb.updatedAt : 0;
        if (ua !== ub) return ub - ua;

        return String(a).localeCompare(String(b));
      });
      return list;
    };

    const renormalize = (ids, tasksById, { start = ORDER_STEP, step = ORDER_STEP } = {}) => {
      const sorted = sortIds(ids, tasksById);
      const patches = [];
      let order = start;
      for (let i = 0; i < sorted.length; i++) {
        const id = sorted[i];
        const t = tasksById.get(id);
        if (!t) continue;
        if (t.order !== order) {
          patches.push({ id, order });
        }
        order += step;
      }
      return patches;
    };

    const computeInsertOrder = (beforeOrder, afterOrder) => {
      if (!isNum(beforeOrder) && !isNum(afterOrder)) return ORDER_STEP;
      if (!isNum(beforeOrder)) return afterOrder - ORDER_STEP;
      if (!isNum(afterOrder)) return beforeOrder + ORDER_STEP;

      const mid = (beforeOrder + afterOrder) / 2;
      // If too tight, caller should renormalize
      return mid;
    };

    return Object.freeze({ sortIds, renormalize, computeInsertOrder });
  })();

  /* =========================
     Cache Helpers
  ========================= */
  const cacheSet = (task) => {
    State.tasksById.set(task.id, task);
    if (isNum(task.order) && task.order > State.maxOrder) State.maxOrder = task.order;
  };

  const cacheDelete = (id) => {
    State.tasksById.delete(id);
  };

  const rebuildSorted = () => {
    const ids = Array.from(State.tasksById.keys());
    State.sortedIds = Orders.sortIds(ids, State.tasksById);
    State.maxOrder = 0;
    for (let i = 0; i < State.sortedIds.length; i++) {
      const t = State.tasksById.get(State.sortedIds[i]);
      if (t && isNum(t.order) && t.order > State.maxOrder) State.maxOrder = t.order;
    }
  };

  const getTaskCached = (id) => {
    const key = isStr(id) ? id : String(id || "");
    if (!key) return null;
    return State.tasksById.get(key) || null;
  };

  const toPublicTask = (t) => t || null; // tasks are frozen already

  /* =========================
     Dependency Completion Gate
  ========================= */
  const dependenciesSatisfied = (task) => {
    const deps = isArr(task.dependencies) ? task.dependencies : [];
    if (!deps.length) return { ok: true, pending: [] };

    const pending = [];
    for (let i = 0; i < deps.length; i++) {
      const id = deps[i];
      const dep = State.tasksById.get(id);
      if (!dep) {
        pending.push(id);
        continue;
      }
      if (isDeleted(dep)) {
        pending.push(id);
        continue;
      }
      if (dep.status !== STATUS.DONE) pending.push(id);
    }
    return { ok: pending.length === 0, pending };
  };

  /* =========================
     Subtask Operations (immutable, depth-limited)
  ========================= */
  const Subtasks = (() => {
    const findSubtaskIndex = (arr, id) => {
      if (!isArr(arr)) return -1;
      for (let i = 0; i < arr.length; i++) {
        const s = arr[i];
        if (s && s.id === id) return i;
      }
      return -1;
    };

    const updateIn = (task, updater) => {
      const next = updater(task);
      return next;
    };

    const addSubtask = (task, subtaskData, { parentSubtaskId = null } = {}) => {
      const baseNow = unixNow();
      const tz = task.timezone || State.cfg.timeZone || defaultTimeZone;

      const fresh = normalizeSubtask(
        {
          ...(isObj(subtaskData) ? subtaskData : {}),
          id: (isObj(subtaskData) && isStr(subtaskData.id) && subtaskData.id.trim() ? subtaskData.id.trim() : uid()),
          createdAt: baseNow,
          updatedAt: baseNow,
          timezone: tz,
          status: (isObj(subtaskData) && subtaskData.status) || STATUS.TODO,
          deletedAt: null,
          order: (isObj(subtaskData) && isNum(subtaskData.order) ? subtaskData.order : baseNow),
        },
        1,
        { timeZone: tz, baseNow }
      );

      const nextTask = updateIn(task, (t) => {
        const out = shallowClone(t);
        out.updatedAt = baseNow;

        if (!parentSubtaskId) {
          const list = (isArr(t.subtasks) ? t.subtasks : []).slice(0);
          list.push(fresh);
          out.subtasks = Object.freeze(list);
          return normalizeTask(out, { baseNow, timeZone: tz, orderHint: t.order });
        }

        // Parent subtask must exist and must be depth 1 (so children are depth 2)
        const subs = (isArr(t.subtasks) ? t.subtasks : []).slice(0);
        const idx = findSubtaskIndex(subs, parentSubtaskId);
        if (idx < 0) return t;

        const parent = subs[idx];
        const childList = (isArr(parent.subtasks) ? parent.subtasks : []).slice(0);

        // Enforce max depth: parent is depth1, children become depth2 and cannot have their own subtasks
        const child = normalizeSubtask({ ...fresh, subtasks: [] }, 2, { timeZone: tz, baseNow });
        childList.push(child);

        const nextParent = shallowClone(parent);
        nextParent.updatedAt = baseNow;
        nextParent.subtasks = Object.freeze(childList);
        subs[idx] = deepFreeze2(nextParent);

        out.subtasks = Object.freeze(subs);
        return normalizeTask(out, { baseNow, timeZone: tz, orderHint: t.order });
      });

      return nextTask;
    };

    const patchSubtask = (task, subtaskId, patch, { parentSubtaskId = null } = {}) => {
      const baseNow = unixNow();
      const tz = task.timezone || State.cfg.timeZone || defaultTimeZone;

      const nextTask = updateIn(task, (t) => {
        const out = shallowClone(t);
        out.updatedAt = baseNow;

        const subs = (isArr(t.subtasks) ? t.subtasks : []).slice(0);

        if (!parentSubtaskId) {
          const idx = findSubtaskIndex(subs, subtaskId);
          if (idx < 0) return t;
          const cur = subs[idx];

          const merged = shallowClone(cur);
          if (isFn(patch)) {
            const r = patch(cur);
            if (isObj(r)) Object.assign(merged, r);
          } else if (isObj(patch)) {
            Object.assign(merged, patch);
          }

          merged.updatedAt = baseNow;

          // Ensure depth rule: depth1 subtask may have depth2 subtasks; merged subtasks normalized
          merged.subtasks = isArr(merged.subtasks)
            ? Object.freeze(merged.subtasks.slice(0, 200).map((x) => normalizeSubtask(x, 2, { timeZone: tz, baseNow })))
            : Object.freeze([]);

          subs[idx] = normalizeSubtask(merged, 1, { timeZone: tz, baseNow });
          out.subtasks = Object.freeze(subs);
          return normalizeTask(out, { baseNow, timeZone: tz, orderHint: t.order });
        }

        const pIdx = findSubtaskIndex(subs, parentSubtaskId);
        if (pIdx < 0) return t;

        const parent = subs[pIdx];
        const children = (isArr(parent.subtasks) ? parent.subtasks : []).slice(0);
        const cIdx = findSubtaskIndex(children, subtaskId);
        if (cIdx < 0) return t;

        const cur = children[cIdx];
        const merged = shallowClone(cur);

        if (isFn(patch)) {
          const r = patch(cur);
          if (isObj(r)) Object.assign(merged, r);
        } else if (isObj(patch)) {
          Object.assign(merged, patch);
        }

        merged.updatedAt = baseNow;
        // Depth2 cannot contain subtasks
        merged.subtasks = Object.freeze([]);

        children[cIdx] = normalizeSubtask(merged, 2, { timeZone: tz, baseNow });

        const nextParent = shallowClone(parent);
        nextParent.updatedAt = baseNow;
        nextParent.subtasks = Object.freeze(children);

        subs[pIdx] = normalizeSubtask(nextParent, 1, { timeZone: tz, baseNow });

        out.subtasks = Object.freeze(subs);
        return normalizeTask(out, { baseNow, timeZone: tz, orderHint: t.order });
      });

      return nextTask;
    };

    const softDeleteSubtask = (task, subtaskId, { parentSubtaskId = null } = {}) => {
      const baseNow = unixNow();
      return patchSubtask(
        task,
        subtaskId,
        (st) => ({
          deletedAt: st.deletedAt || baseNow,
          updatedAt: baseNow,
          status: st.status === STATUS.DONE ? STATUS.DONE : st.status,
        }),
        { parentSubtaskId }
      );
    };

    const restoreSubtask = (task, subtaskId, { parentSubtaskId = null } = {}) => {
      const baseNow = unixNow();
      return patchSubtask(task, subtaskId, () => ({ deletedAt: null, updatedAt: baseNow }), { parentSubtaskId });
    };

    const addTrackedMinutes = (task, subtaskId, deltaMinutes, { parentSubtaskId = null } = {}) => {
      const d = clamp(safeInt(deltaMinutes, 0), -1_000_000_000, 1_000_000_000);
      const baseNow = unixNow();
      return patchSubtask(
        task,
        subtaskId,
        (st) => {
          const next = clamp(safeInt(st.trackedMinutes, 0) + d, 0, 1_000_000_000);
          return { trackedMinutes: next, updatedAt: baseNow };
        },
        { parentSubtaskId }
      );
    };

    const sumTracked = (subtasks) => {
      let total = 0;
      const subs = isArr(subtasks) ? subtasks : [];
      for (let i = 0; i < subs.length; i++) {
        const s = subs[i];
        if (!s || isDeleted(s)) continue;
        total += clamp(safeInt(s.trackedMinutes, 0), 0, 1_000_000_000);
        if (isArr(s.subtasks) && s.subtasks.length) total += sumTracked(s.subtasks);
      }
      return clamp(total, 0, 1_000_000_000);
    };

    const sumEstimate = (subtasks) => {
      let total = 0;
      const subs = isArr(subtasks) ? subtasks : [];
      for (let i = 0; i < subs.length; i++) {
        const s = subs[i];
        if (!s || isDeleted(s)) continue;
        total += clamp(safeInt(s.estimateMinutes, 0), 0, 1_000_000_000);
        if (isArr(s.subtasks) && s.subtasks.length) total += sumEstimate(s.subtasks);
      }
      return clamp(total, 0, 1_000_000_000);
    };

    return Object.freeze({
      addSubtask,
      patchSubtask,
      softDeleteSubtask,
      restoreSubtask,
      addTrackedMinutes,
      sumTracked,
      sumEstimate,
    });
  })();

  /* =========================
     Core CRUD
  ========================= */
  const loadAllFromStorage = async () => {
    const storage = ensureStorage();
    if (!storage) return [];

    try {
      const arr = await storage.getAllTasks({ includeDeleted: true });
      return isArr(arr) ? arr : [];
    } catch (e) {
      Emitter.emit("error", { op: "loadAllFromStorage", error: normalizeError(e) });
      return [];
    }
  };

  const repairTasksIfNeeded = async (rawTasks) => {
    if (!State.cfg.autoRepairOnInit) return { repaired: 0, skipped: 0 };

    const storage = ensureStorage();
    if (!storage) return { repaired: 0, skipped: rawTasks.length };

    const baseNow = unixNow();
    let maxOrder = 0;

    // quick scan for max order
    for (let i = 0; i < rawTasks.length; i++) {
      const o = rawTasks[i];
      if (o && isNum(o.order) && o.order > maxOrder) maxOrder = o.order;
    }

    const repaired = [];
    let skipped = 0;

    for (let i = 0; i < rawTasks.length; i++) {
      const t = rawTasks[i];
      const hint = maxOrder + (i + 1) * ORDER_STEP;
      const norm = normalizeTask(t, { baseNow, timeZone: State.cfg.timeZone, orderHint: isNum(t && t.order) ? t.order : hint });

      // If strict validation fails, keep normalized and write back.
      const v = validateTaskStrict(norm);
      if (!v.ok) {
        skipped++;
        continue;
      }

      // Decide if repair is needed by checking if any required field is missing in raw.
      let needs = false;
      if (!isObj(t)) needs = true;
      else {
        for (let k = 0; k < MODEL_KEYS.length; k++) {
          if (!(MODEL_KEYS[k] in t)) {
            needs = true;
            break;
          }
        }
        // Also normalize if types are wrong for core keys
        if (!needs) {
          if (!isStr(t.id) || !t.id) needs = true;
          if (!isStr(t.title)) needs = true;
          if (!isNum(t.createdAt) || !isNum(t.updatedAt)) needs = true;
          if (!isArr(t.labels) || !isArr(t.attachments) || !isArr(t.subtasks) || !isArr(t.dependencies)) needs = true;
        }
      }

      if (needs) repaired.push(norm);
    }

    if (!repaired.length) return { repaired: 0, skipped };

    try {
      await storage.putTasks(repaired, { reason: "taskEngine:repair", backup: true, snapshot: false });
      return { repaired: repaired.length, skipped };
    } catch (e) {
      Emitter.emit("error", { op: "repairTasksIfNeeded", error: normalizeError(e) });
      return { repaired: 0, skipped };
    }
  };

  const rebuildCacheFrom = async (rawTasks) => {
    const baseNow = unixNow();
    const tasksById = new Map();
    let maxOrder = 0;

    // Determine max order (including invalid) to avoid collisions
    for (let i = 0; i < rawTasks.length; i++) {
      const t = rawTasks[i];
      if (t && isNum(t.order) && t.order > maxOrder) maxOrder = t.order;
    }

    const normalized = [];
    for (let i = 0; i < rawTasks.length; i++) {
      const t = rawTasks[i];
      const hint = maxOrder + (i + 1) * ORDER_STEP;
      const norm = normalizeTask(t, { baseNow, timeZone: State.cfg.timeZone, orderHint: isNum(t && t.order) ? t.order : hint });
      normalized.push(norm);
      tasksById.set(norm.id, norm);
      if (isNum(norm.order) && norm.order > maxOrder) maxOrder = norm.order;
    }

    State.tasksById = tasksById;
    State.maxOrder = maxOrder;
    rebuildSorted();
    bumpVersion();

    return normalized;
  };

  const sanitizeAndFixDependencies = async ({ fixCycles = true } = {}) => {
    if (!State.cfg.autoSanitizeDependencies && !State.cfg.autoFixCyclesOnInit) return { ok: true, sanitized: 0, cycleFixes: 0, cycles: [] };

    const storage = ensureStorage();
    if (!storage) return { ok: false, reason: "NO_STORAGE" };

    const ids = Array.from(State.tasksById.keys());
    const idSet = new Set(ids);
    const deletedSet = new Set();
    for (let i = 0; i < ids.length; i++) {
      const t = State.tasksById.get(ids[i]);
      if (t && isDeleted(t)) deletedSet.add(t.id);
    }

    const patches = [];
    let sanitized = 0;

    // Sanitize deps (existence + deleted + self + uniq)
    if (State.cfg.autoSanitizeDependencies) {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const t = State.tasksById.get(id);
        if (!t || isDeleted(t)) continue;

        const nextDeps = Dependencies.sanitize(t, idSet, deletedSet);
        const curDeps = isArr(t.dependencies) ? t.dependencies : [];

        let diff = nextDeps.length !== curDeps.length;
        if (!diff) {
          for (let j = 0; j < nextDeps.length; j++) {
            if (nextDeps[j] !== curDeps[j]) {
              diff = true;
              break;
            }
          }
        }

        if (diff) {
          sanitized++;
          const patched = shallowClone(t);
          patched.dependencies = nextDeps;
          patched.updatedAt = unixNow();
          patches.push(normalizeTask(patched, { baseNow: patched.updatedAt, timeZone: t.timezone, orderHint: t.order }));
        }
      }
    }

    // Cycle detection
    const adj = Dependencies.buildAdj(State.tasksById, { includeDeleted: false });
    const cycles = Dependencies.detectCycles(adj);

    let cycleFixes = 0;

    if (fixCycles && State.cfg.autoFixCyclesOnInit && cycles.length) {
      // Break cycles by removing the last edge in each cycle (best-effort)
      const touched = new Set();

      for (let i = 0; i < cycles.length; i++) {
        const cyc = cycles[i];
        // cyc like [a, b, c, a] — break c -> a
        if (!isArr(cyc) || cyc.length < 3) continue;
        const from = cyc[cyc.length - 2];
        const to = cyc[cyc.length - 1];
        if (!from || !to) continue;

        const t = State.tasksById.get(from);
        if (!t || isDeleted(t)) continue;

        const deps = isArr(t.dependencies) ? t.dependencies.slice(0) : [];
        const nextDeps = deps.filter((d) => d !== to);
        if (nextDeps.length === deps.length) continue;

        touched.add(from);
        cycleFixes++;

        const patched = shallowClone(t);
        patched.dependencies = Object.freeze(nextDeps);
        patched.updatedAt = unixNow();
        patches.push(normalizeTask(patched, { baseNow: patched.updatedAt, timeZone: t.timezone, orderHint: t.order }));
      }
    }

    if (!patches.length) return { ok: true, sanitized, cycleFixes, cycles };

    try {
      const r = await storage.putTasks(patches, { reason: "taskEngine:depsFix", backup: true, snapshot: true });
      // Update cache locally
      for (let i = 0; i < patches.length; i++) cacheSet(patches[i]);
      rebuildSorted();
      bumpVersion();

      Emitter.emit("validation", { ok: cycles.length === 0, cycles, sanitized, cycleFixes, result: r });
      return { ok: true, sanitized, cycleFixes, cycles };
    } catch (e) {
      Emitter.emit("error", { op: "sanitizeAndFixDependencies", error: normalizeError(e) });
      return { ok: false, sanitized, cycleFixes, cycles, error: normalizeError(e) };
    }
  };

  /* =========================
     Public Query API
  ========================= */
  const listTasks = (opts) => {
    const o = isObj(opts) ? opts : {};
    const includeDeleted = !!o.includeDeleted;

    const status = isStr(o.status) ? o.status.trim().toLowerCase() : null;
    const statusSet = isArr(o.statuses) ? new Set(o.statuses.map((x) => String(x).toLowerCase())) : null;

    const label = isStr(o.label) ? o.label.trim() : null;
    const labelsAny = isArr(o.labelsAny) ? new Set(o.labelsAny.map((x) => String(x))) : null;
    const labelsAll = isArr(o.labelsAll) ? new Set(o.labelsAll.map((x) => String(x))) : null;

    const minPriority = o.minPriority == null ? null : normalizePriority(o.minPriority);
    const maxPriority = o.maxPriority == null ? null : normalizePriority(o.maxPriority);

    const dueFrom = safeTimestamp(o.dueFrom, true);
    const dueTo = safeTimestamp(o.dueTo, true);

    const out = [];
    const ids = State.sortedIds;

    for (let i = 0; i < ids.length; i++) {
      const t = State.tasksById.get(ids[i]);
      if (!t) continue;

      if (!includeDeleted && isDeleted(t)) continue;

      if (status && t.status !== status) continue;
      if (statusSet && statusSet.size && !statusSet.has(t.status)) continue;

      if (minPriority != null && t.priority < minPriority) continue;
      if (maxPriority != null && t.priority > maxPriority) continue;

      if (dueFrom != null || dueTo != null) {
        const d = t.dueAt;
        if (d == null) {
          // if filtering by due range, treat null as non-match
          continue;
        }
        if (dueFrom != null && d < dueFrom) continue;
        if (dueTo != null && d > dueTo) continue;
      }

      if (label) {
        if (!t.labels || !t.labels.includes(label)) continue;
      }

      if (labelsAny && labelsAny.size) {
        let ok = false;
        for (const l of labelsAny) {
          if (t.labels && t.labels.includes(l)) {
            ok = true;
            break;
          }
        }
        if (!ok) continue;
      }

      if (labelsAll && labelsAll.size) {
        let ok = true;
        for (const l of labelsAll) {
          if (!t.labels || !t.labels.includes(l)) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
      }

      out.push(t);
    }

    return out;
  };

  const buildSearchText = (task) => {
    const t = task;
    if (!t) return "";
    const parts = [];
    parts.push(t.title || "");
    parts.push(t.description || "");
    parts.push(t.notes || "");
    if (isArr(t.labels)) parts.push(t.labels.join(" "));
    if (isArr(t.attachments)) parts.push(t.attachments.map((a) => (a && a.name ? a.name : "")).join(" "));
    // include subtasks titles
    const walk = (subs, depth) => {
      if (!isArr(subs) || depth > 2) return;
      for (let i = 0; i < subs.length; i++) {
        const s = subs[i];
        if (!s || isDeleted(s)) continue;
        parts.push(s.title || "");
        if (s.notes) parts.push(s.notes);
        walk(s.subtasks, depth + 1);
      }
    };
    walk(t.subtasks, 1);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  };

  /* =========================
     Public Mutation API
  ========================= */
  const createTask = async (partial, opts) => {
    const o = isObj(opts) ? opts : {};
    const storage = ensureStorage();
    if (!storage) return { ok: false, error: { name: "StorageError", message: "StorageEngine not ready" } };

    const baseNow = unixNow();
    const tz = State.cfg.timeZone || defaultTimeZone;

    return withLock(async () => {
      const maxOrder = State.maxOrder || 0;
      const orderHint = maxOrder + ORDER_STEP;

      const seed = shallowClone(isObj(partial) ? partial : {});
      seed.id = isStr(seed.id) && seed.id.trim() ? seed.id.trim() : uid();
      seed.createdAt = baseNow;
      seed.updatedAt = baseNow;
      seed.timezone = isStr(seed.timezone) && seed.timezone.trim() ? seed.timezone.trim() : tz;
      seed.status = normalizeStatus(seed.status || STATUS.TODO);
      seed.priority = normalizePriority(seed.priority);
      seed.order = isNum(seed.order) ? seed.order : orderHint;
      seed.deletedAt = null;

      // Ensure full required keys exist (normalize does the heavy lifting)
      const task = normalizeTask(seed, { baseNow, timeZone: seed.timezone, orderHint: seed.order });

      // Strict validate
      const v = validateTaskStrict(task);
      if (!v.ok) return { ok: false, error: v.error };

      // Dependency sanitize + cycle check
      const ids = new Set(Array.from(State.tasksById.keys()).concat([task.id]));
      const deletedSet = new Set(Array.from(State.tasksById.values()).filter(isDeleted).map((x) => x.id));
      const depsSan = Dependencies.sanitize(task, ids, deletedSet);

      const adj = Dependencies.buildAdj(State.tasksById, { includeDeleted: false });
      adj.set(task.id, depsSan);
      if (Dependencies.wouldIntroduceCycle(adj, task.id, depsSan)) {
        return { ok: false, error: { name: "DependencyError", message: "Dependencies would create a cycle" } };
      }

      const taskFinal = depsSan !== task.dependencies ? normalizeTask({ ...task, dependencies: depsSan }, { baseNow, timeZone: task.timezone, orderHint: task.order }) : task;

      try {
        const stored = await storage.putTask(taskFinal, { reason: "taskEngine:create", backup: true, snapshot: true });
        if (!stored) return { ok: false, error: { name: "StorageError", message: "Task could not be saved" } };

        cacheSet(taskFinal);
        rebuildSorted();
        bumpVersion();

        Emitter.emit("change", {
          type: "create",
          ids: [taskFinal.id],
          before: null,
          after: [taskFinal],
          reason: "create",
          ts: baseNow,
        });

        return { ok: true, task: toPublicTask(taskFinal) };
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "createTask", error: err });
        return { ok: false, error: err };
      }
    });
  };

  const updateTask = async (id, patch, opts) => {
    const o = isObj(opts) ? opts : {};
    const storage = ensureStorage();
    if (!storage) return { ok: false, error: { name: "StorageError", message: "StorageEngine not ready" } };

    const taskId = isStr(id) ? id : String(id || "");
    if (!taskId) return { ok: false, error: { name: "ValidationError", message: "Missing id" } };

    return withLock(async () => {
      const prev = getTaskCached(taskId) || (await storage.getTask(taskId).catch(() => null));
      if (!prev) return { ok: false, error: { name: "NotFoundError", message: "Task not found" } };

      const baseNow = unixNow();
      const tz = prev.timezone || State.cfg.timeZone || defaultTimeZone;

      // Apply patch immutably
      const merged = shallowClone(prev);
      if (isFn(patch)) {
        const res = patch(prev);
        if (isObj(res)) Object.assign(merged, res);
      } else if (isObj(patch)) {
        Object.assign(merged, patch);
      } else {
        return { ok: false, error: { name: "ValidationError", message: "Invalid patch" } };
      }

      // Always update timestamp (unless caller explicitly manages it)
      merged.updatedAt = isNum(o.updatedAt) ? o.updatedAt : baseNow;

      // Normalize task
      const next = normalizeTask(merged, { baseNow: merged.updatedAt, timeZone: tz, orderHint: prev.order });

      // Strict validate
      const v = validateTaskStrict(next);
      if (!v.ok) return { ok: false, error: v.error };

      // Dependency gating (optional)
      const movingToDoing = prev.status !== STATUS.DOING && next.status === STATUS.DOING;
      const movingToDone = prev.status !== STATUS.DONE && next.status === STATUS.DONE;

      if (movingToDoing && State.cfg.enforceDependencyCompletionForDoing) {
        const sat = dependenciesSatisfied(prev);
        if (!sat.ok) {
          return { ok: false, error: { name: "DependencyError", message: "Dependencies not satisfied for doing", detail: { pending: sat.pending } } };
        }
      }

      if (movingToDone && State.cfg.enforceDependencyCompletionForDone) {
        const sat = dependenciesSatisfied(prev);
        if (!sat.ok) {
          return { ok: false, error: { name: "DependencyError", message: "Dependencies not satisfied for done", detail: { pending: sat.pending } } };
        }
      }

      // Sanitize deps against current cache (and against deletion)
      const idSet = new Set(Array.from(State.tasksById.keys()));
      idSet.add(next.id);
      const deletedSet = new Set(Array.from(State.tasksById.values()).filter(isDeleted).map((x) => x.id));
      const depsSan = Dependencies.sanitize(next, idSet, deletedSet);

      // Cycle check against adjacency
      const adj = Dependencies.buildAdj(State.tasksById, { includeDeleted: false });
      adj.set(next.id, depsSan);
      if (Dependencies.wouldIntroduceCycle(adj, next.id, depsSan)) {
        return { ok: false, error: { name: "DependencyError", message: "Dependencies would create a cycle" } };
      }

      let nextFixed = next;
      if (depsSan !== next.dependencies) {
        nextFixed = normalizeTask({ ...next, dependencies: depsSan }, { baseNow: next.updatedAt, timeZone: next.timezone, orderHint: next.order });
      }

      // Recurrence: if completion triggers generation, create next occurrence atomically
      let generated = null;
      let toWrite = [nextFixed];

      const shouldGen = Recurrence.shouldGenerateOnCompletion(prev, nextFixed);
      if (shouldGen) {
        const stamped = Recurrence.stampCompletion(nextFixed);
        const nextTask = Recurrence.buildNextTaskFrom(stamped);
        if (nextTask) {
          // Mark generation time on completed task recurrence (for dedupe)
          const completedStampedGen = Recurrence.stampGenerated(stamped);
          toWrite = [completedStampedGen, nextTask];
          generated = nextTask;
          nextFixed = completedStampedGen;
        } else {
          nextFixed = stamped;
          toWrite = [nextFixed];
        }
      }

      // Persist
      try {
        if (toWrite.length === 1) {
          const stored = await storage.putTask(toWrite[0], { reason: "taskEngine:update", backup: true, snapshot: true });
          if (!stored) return { ok: false, error: { name: "StorageError", message: "Task could not be saved" } };
        } else {
          await storage.putTasks(toWrite, { reason: "taskEngine:update+recurrence", backup: true, snapshot: true });
        }

        // Update cache
        const before = prev;
        for (let i = 0; i < toWrite.length; i++) cacheSet(toWrite[i]);
        rebuildSorted();
        bumpVersion();

        Emitter.emit("change", {
          type: toWrite.length > 1 ? "update+recurrence" : "update",
          ids: toWrite.map((t) => t.id),
          before: [before],
          after: toWrite.slice(0),
          reason: "update",
          ts: baseNow,
        });

        if (generated) {
          Emitter.emit("recurrence", {
            type: "generated",
            seriesId: generated.recurrence ? generated.recurrence.seriesId : null,
            fromId: prev.id,
            newId: generated.id,
            dueAt: generated.dueAt,
            ts: baseNow,
          });
        }

        return { ok: true, task: toPublicTask(nextFixed), generated: generated ? toPublicTask(generated) : null };
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "updateTask", error: err });
        return { ok: false, error: err };
      }
    });
  };

  const setStatus = async (id, status, opts) => {
    const s = normalizeStatus(status);
    return updateTask(id, { status: s }, opts);
  };

  const toggleDone = async (id) => {
    const t = getTaskCached(id);
    if (!t) return updateTask(id, (prev) => ({ status: prev.status === STATUS.DONE ? STATUS.TODO : STATUS.DONE }));
    return updateTask(id, { status: t.status === STATUS.DONE ? STATUS.TODO : STATUS.DONE });
  };

  const softDeleteTask = async (id) => {
    const baseNow = unixNow();
    return updateTask(id, (prev) => ({ deletedAt: prev.deletedAt || baseNow, updatedAt: baseNow }), { updatedAt: baseNow });
  };

  const restoreTask = async (id) => {
    const baseNow = unixNow();
    return updateTask(id, { deletedAt: null }, { updatedAt: baseNow });
  };

  const addTrackedMinutes = async (id, deltaMinutes) => {
    const d = clamp(safeInt(deltaMinutes, 0), -1_000_000_000, 1_000_000_000);
    const baseNow = unixNow();
    return updateTask(
      id,
      (prev) => ({
        trackedMinutes: clamp(safeInt(prev.trackedMinutes, 0) + d, 0, 1_000_000_000),
        updatedAt: baseNow,
      }),
      { updatedAt: baseNow }
    );
  };

  const setEstimateMinutes = async (id, minutes) => {
    const m = clamp(safeInt(minutes, 0), 0, 1_000_000_000);
    const baseNow = unixNow();
    return updateTask(id, { estimateMinutes: m }, { updatedAt: baseNow });
  };

  const addLabel = async (id, label) => {
    const l = isStr(label) ? label.trim() : "";
    if (!l) return { ok: false, error: { name: "ValidationError", message: "Empty label" } };
    const baseNow = unixNow();
    return updateTask(
      id,
      (prev) => {
        const labels = uniqStrings([...(prev.labels || []), l], { max: 32, trim: true, lower: false });
        return { labels, updatedAt: baseNow };
      },
      { updatedAt: baseNow }
    );
  };

  const removeLabel = async (id, label) => {
    const l = isStr(label) ? label.trim() : "";
    const baseNow = unixNow();
    return updateTask(
      id,
      (prev) => {
        const labels = (prev.labels || []).filter((x) => x !== l);
        return { labels: Object.freeze(labels), updatedAt: baseNow };
      },
      { updatedAt: baseNow }
    );
  };

  const reorder = async (orderedIds, { includeDeleted = false } = {}) => {
    const storage = ensureStorage();
    if (!storage) return { ok: false, error: { name: "StorageError", message: "StorageEngine not ready" } };

    const idsIn = isArr(orderedIds) ? orderedIds.map((x) => String(x)) : [];
    if (!idsIn.length) return { ok: true, written: 0 };

    return withLock(async () => {
      // Build list of tasks to reorder (filter missing and optionally deleted)
      const seen = new Set();
      const ids = [];
      for (let i = 0; i < idsIn.length; i++) {
        const id = idsIn[i];
        if (!id || seen.has(id)) continue;
        const t = State.tasksById.get(id);
        if (!t) continue;
        if (!includeDeleted && isDeleted(t)) continue;
        seen.add(id);
        ids.push(id);
      }

      if (!ids.length) return { ok: true, written: 0 };

      // Renormalize orders sequentially
      const patches = [];
      let order = ORDER_STEP;

      const baseNow = unixNow();

      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const t = State.tasksById.get(id);
        if (!t) continue;
        const merged = shallowClone(t);
        merged.order = order;
        merged.updatedAt = baseNow;
        patches.push(normalizeTask(merged, { baseNow, timeZone: t.timezone, orderHint: order }));
        order += ORDER_STEP;
      }

      try {
        await storage.putTasks(patches, { reason: "taskEngine:reorder", backup: true, snapshot: true });
        for (let i = 0; i < patches.length; i++) cacheSet(patches[i]);
        rebuildSorted();
        bumpVersion();

        Emitter.emit("change", {
          type: "reorder",
          ids: patches.map((t) => t.id),
          before: null,
          after: patches.slice(0),
          reason: "reorder",
          ts: baseNow,
        });

        return { ok: true, written: patches.length };
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "reorder", error: err });
        return { ok: false, error: err };
      }
    });
  };

  const moveRelative = async (id, { beforeId = null, afterId = null } = {}) => {
    const storage = ensureStorage();
    if (!storage) return { ok: false, error: { name: "StorageError", message: "StorageEngine not ready" } };

    const taskId = isStr(id) ? id : String(id || "");
    if (!taskId) return { ok: false, error: { name: "ValidationError", message: "Missing id" } };

    return withLock(async () => {
      const t = State.tasksById.get(taskId);
      if (!t) return { ok: false, error: { name: "NotFoundError", message: "Task not found" } };

      const before = beforeId ? State.tasksById.get(String(beforeId)) : null;
      const after = afterId ? State.tasksById.get(String(afterId)) : null;

      const beforeOrder = before && isNum(before.order) ? before.order : null;
      const afterOrder = after && isNum(after.order) ? after.order : null;

      let nextOrder = Orders.computeInsertOrder(beforeOrder, afterOrder);

      // If too tight between neighbors, renormalize all active tasks then recompute.
      if (beforeOrder != null && afterOrder != null && Math.abs(afterOrder - beforeOrder) < 0.00001) {
        const activeIds = listTasks({ includeDeleted: false }).map((x) => x.id);
        const renormPatches = Orders.renormalize(activeIds, State.tasksById, { start: ORDER_STEP, step: ORDER_STEP });

        if (renormPatches.length) {
          const baseNow0 = unixNow();
          const writeAll = [];
          for (let i = 0; i < renormPatches.length; i++) {
            const p = renormPatches[i];
            const cur = State.tasksById.get(p.id);
            if (!cur) continue;
            const merged = shallowClone(cur);
            merged.order = p.order;
            merged.updatedAt = baseNow0;
            writeAll.push(normalizeTask(merged, { baseNow: baseNow0, timeZone: cur.timezone, orderHint: p.order }));
          }
          try {
            await storage.putTasks(writeAll, { reason: "taskEngine:renormalize", backup: true, snapshot: true });
            for (let i = 0; i < writeAll.length; i++) cacheSet(writeAll[i]);
            rebuildSorted();
            bumpVersion();
          } catch {
            /* noop */
          }
        }

        const b2 = beforeId ? State.tasksById.get(String(beforeId)) : null;
        const a2 = afterId ? State.tasksById.get(String(afterId)) : null;
        nextOrder = Orders.computeInsertOrder(b2 && isNum(b2.order) ? b2.order : null, a2 && isNum(a2.order) ? a2.order : null);
      }

      const baseNow = unixNow();
      const merged = shallowClone(t);
      merged.order = nextOrder;
      merged.updatedAt = baseNow;

      const next = normalizeTask(merged, { baseNow, timeZone: t.timezone, orderHint: nextOrder });

      try {
        await storage.putTask(next, { reason: "taskEngine:moveRelative", backup: true, snapshot: true });
        cacheSet(next);
        rebuildSorted();
        bumpVersion();

        Emitter.emit("change", { type: "move", ids: [next.id], before: [t], after: [next], reason: "move", ts: baseNow });
        return { ok: true, task: toPublicTask(next) };
      } catch (e) {
        const err = normalizeError(e);
        Emitter.emit("error", { op: "moveRelative", error: err });
        return { ok: false, error: err };
      }
    });
  };

  /* =========================
     Subtask Public API Wrappers
  ========================= */
  const addSubtask = async (taskId, subtaskData, opts) => {
    const o = isObj(opts) ? opts : {};
    return updateTask(taskId, (prev) => Subtasks.addSubtask(prev, subtaskData, { parentSubtaskId: o.parentSubtaskId || null }));
  };

  const updateSubtask = async (taskId, subtaskId, patch, opts) => {
    const o = isObj(opts) ? opts : {};
    return updateTask(taskId, (prev) => Subtasks.patchSubtask(prev, String(subtaskId), patch, { parentSubtaskId: o.parentSubtaskId || null }));
  };

  const softDeleteSubtask = async (taskId, subtaskId, opts) => {
    const o = isObj(opts) ? opts : {};
    return updateTask(taskId, (prev) => Subtasks.softDeleteSubtask(prev, String(subtaskId), { parentSubtaskId: o.parentSubtaskId || null }));
  };

  const restoreSubtask = async (taskId, subtaskId, opts) => {
    const o = isObj(opts) ? opts : {};
    return updateTask(taskId, (prev) => Subtasks.restoreSubtask(prev, String(subtaskId), { parentSubtaskId: o.parentSubtaskId || null }));
  };

  const addTrackedMinutesToSubtask = async (taskId, subtaskId, deltaMinutes, opts) => {
    const o = isObj(opts) ? opts : {};
    return updateTask(taskId, (prev) => Subtasks.addTrackedMinutes(prev, String(subtaskId), deltaMinutes, { parentSubtaskId: o.parentSubtaskId || null }));
  };

  /* =========================
     Insights Helpers (safe totals)
  ========================= */
  const computeTotals = (taskId, { includeSubtasks = true } = {}) => {
    const t = getTaskCached(taskId);
    if (!t) return { ok: false, error: { name: "NotFoundError", message: "Task not found" } };

    let tracked = clamp(safeInt(t.trackedMinutes, 0), 0, 1_000_000_000);
    let estimate = clamp(safeInt(t.estimateMinutes, 0), 0, 1_000_000_000);

    if (includeSubtasks) {
      tracked = clamp(tracked + Subtasks.sumTracked(t.subtasks), 0, 1_000_000_000);
      estimate = clamp(estimate + Subtasks.sumEstimate(t.subtasks), 0, 1_000_000_000);
    }

    return { ok: true, trackedMinutes: tracked, estimateMinutes: estimate };
  };

  /* =========================
     Validation API
  ========================= */
  const validateAll = async () => {
    return withLock(async () => {
      const ids = Array.from(State.tasksById.keys());
      const issues = [];

      // Strict model validation
      for (let i = 0; i < ids.length; i++) {
        const t = State.tasksById.get(ids[i]);
        if (!t) continue;
        const v = validateTaskStrict(t);
        if (!v.ok) issues.push({ code: "MODEL_INVALID", id: t.id, error: v.error });
      }

      // Dependency validation
      const adj = Dependencies.buildAdj(State.tasksById, { includeDeleted: false });
      const cycles = Dependencies.detectCycles(adj);
      if (cycles.length) issues.push({ code: "DEPENDENCY_CYCLE", cycles: cycles.slice(0, 8) });

      const ok = issues.length === 0;

      Emitter.emit("validation", { ok, issues, cyclesCount: cycles.length, ts: unixNow() });
      return { ok, issues, cycles };
    });
  };

  /* =========================
     Sync With Storage (external changes)
  ========================= */
  const attachStorageListeners = () => {
    const storage = ensureStorage();
    if (!storage) return;

    const offChange = storage.on(
      "change",
      safe((payload) => {
        // payload: {store:'tasks', ids?, reason?}
        if (!payload || payload.store !== "tasks") return;

        // If specific ids, refresh only those. Otherwise refresh all.
        const ids = isArr(payload.ids) ? payload.ids.map((x) => String(x)) : null;

        withLock(async () => {
          if (!State.ready) return;

          if (ids && ids.length) {
            for (let i = 0; i < ids.length; i++) {
              const id = ids[i];
              const fresh = await storage.getTask(id).catch(() => null);
              if (!fresh) continue;
              const norm = normalizeTask(fresh, { baseNow: unixNow(), timeZone: State.cfg.timeZone, orderHint: safeFloat(fresh.order, ORDER_STEP) });
              cacheSet(norm);
            }
            rebuildSorted();
            bumpVersion();
            Emitter.emit("change", { type: "sync", ids: ids.slice(0), reason: "storage-change", ts: unixNow() });
          } else {
            const all = await loadAllFromStorage();
            await rebuildCacheFrom(all);
            Emitter.emit("change", { type: "sync", ids: [], reason: "storage-change-full", ts: unixNow() });
          }
        });
      })
    );

    State.cleanupFns.push(offChange);

    // Visibility-based refresh (lightweight) to handle multi-tab changes
    const onVis = safe(() => {
      if (document.visibilityState !== "visible") return;
      withLock(async () => {
        if (!State.ready) return;
        const all = await loadAllFromStorage();
        await rebuildCacheFrom(all);
      });
    });

    document.addEventListener("visibilitychange", onVis, { passive: true });
    State.cleanupFns.push(() => {
      try {
        document.removeEventListener("visibilitychange", onVis);
      } catch {
        /* noop */
      }
    });
  };

  /* =========================
     Init / Destroy
  ========================= */
  const init = async (cfg) => {
    if (State.inited) return { ok: true, already: true, version: State.version };
    if (State.destroyed) return { ok: false, error: { name: "Error", message: "TaskEngine destroyed" } };

    State.inited = true;

    // Config
    try {
      if (cfg && isObj(cfg)) {
        if (cfg.storage) State.storage = cfg.storage;
        if (cfg.timeZone && isStr(cfg.timeZone)) State.cfg.timeZone = cfg.timeZone;
        if (cfg.enforceDependencyCompletionForDone != null) State.cfg.enforceDependencyCompletionForDone = !!cfg.enforceDependencyCompletionForDone;
        if (cfg.enforceDependencyCompletionForDoing != null) State.cfg.enforceDependencyCompletionForDoing = !!cfg.enforceDependencyCompletionForDoing;
        if (cfg.autoRepairOnInit != null) State.cfg.autoRepairOnInit = !!cfg.autoRepairOnInit;
        if (cfg.autoFixCyclesOnInit != null) State.cfg.autoFixCyclesOnInit = !!cfg.autoFixCyclesOnInit;
        if (cfg.autoSanitizeDependencies != null) State.cfg.autoSanitizeDependencies = !!cfg.autoSanitizeDependencies;
      }
    } catch {
      /* noop */
    }

    // Default storage if not provided
    if (!State.storage && App.StorageEngine) State.storage = App.StorageEngine;

    const storage = ensureStorage();
    if (!storage) {
      State.ready = false;
      Emitter.emit("error", { op: "init", error: { name: "StorageError", message: "StorageEngine not available" } });
      return { ok: false, error: { name: "StorageError", message: "StorageEngine not available" } };
    }

    // Load tasks
    const raw = await withLock(async () => loadAllFromStorage());
    // Repair if needed (best-effort)
    await withLock(async () => repairTasksIfNeeded(raw));
    // Rebuild cache
    await withLock(async () => rebuildCacheFrom(raw));
    // Validate + sanitize dependencies and fix cycles (best-effort)
    await withLock(async () => sanitizeAndFixDependencies({ fixCycles: true }));

    attachStorageListeners();

    State.ready = true;
    Emitter.emit("ready", { ok: true, count: State.tasksById.size, ts: unixNow() });

    return { ok: true, version: State.version, count: State.tasksById.size };
  };

  const destroy = () => {
    if (State.destroyed) return;
    State.destroyed = true;
    State.ready = false;

    const fns = State.cleanupFns.splice(0, State.cleanupFns.length);
    for (let i = 0; i < fns.length; i++) safe(fns[i])();

    State.tasksById.clear();
    State.sortedIds = [];
    State.maxOrder = 0;
    Emitter.clear();
  };

  /* =========================
     Public API
  ========================= */
  App.TaskEngine = Object.freeze({
    __isTaskEngine: true,

    // Events
    on: Emitter.on,

    // Lifecycle
    init,
    destroy,
    isReady: () => !!State.ready,
    getVersion: () => State.version,

    // Constants (safe exposure)
    STATUS,
    PRIORITY,

    // Read
    getTask: (id) => toPublicTask(getTaskCached(id)),
    list: listTasks,
    getSortedIds: snapshotSorted,
    buildSearchText,

    // Create/Update/Delete (soft)
    createTask,
    updateTask,
    setStatus,
    toggleDone,
    softDeleteTask,
    restoreTask,

    // Time
    addTrackedMinutes,
    setEstimateMinutes,
    computeTotals,

    // Labels
    addLabel,
    removeLabel,

    // Order
    reorder,
    moveRelative,

    // Subtasks
    addSubtask,
    updateSubtask,
    softDeleteSubtask,
    restoreSubtask,
    addTrackedMinutesToSubtask,

    // Validation
    validateAll,

    // Advanced (dependencies + recurrence)
    computeNextRecurrenceDueAt: (id) => {
      const t = getTaskCached(id);
      return t ? Recurrence.computeNextDueAt(t) : null;
    },

    // Internal health visibility (read-only snapshots)
    _debug: Object.freeze({
      getCacheSize: () => State.tasksById.size,
      getMaxOrder: () => State.maxOrder,
      getConfig: () => Object.assign({}, State.cfg),
    }),
  });
})();