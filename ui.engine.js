/* ui.engine.js — App.UIEngine
   Enterprise UI Engine
   - Virtualized rendering (Tasks list)
   - Event delegation
   - Inline editing + detail pane
   - Command palette (Ctrl/Cmd+K)
   - Filters + fuzzy search
   - Bulk selection
   - Undo/redo system
   - Kanban board (drag between columns + reorder)
   - Calendar view
   - Focus mode + sidebar/detail responsive controls
   - Insights dashboard (Canvas API)
   - Toast system + non-blocking error handling
*/
(function () {
  "use strict";

  const g = window;
  const App = (g.App = g.App || {});
  if (App.UIEngine && App.UIEngine.__isUIEngine) return;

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

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;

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
      return `u_${n.toString(16)}_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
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

  const ROOT = document.documentElement;

  const setRootAttr = (k, v) => {
    try {
      if (v === null || v === undefined) ROOT.removeAttribute(k);
      else ROOT.setAttribute(k, String(v));
    } catch {
      /* noop */
    }
  };

  const getRootAttr = (k) => {
    try {
      return ROOT.getAttribute(k);
    } catch {
      return null;
    }
  };

  const setLS = (k, v) => {
    try {
      localStorage.setItem(k, v);
      return true;
    } catch {
      return false;
    }
  };

  const getLS = (k) => {
    try {
      const v = localStorage.getItem(k);
      return typeof v === "string" ? v : null;
    } catch {
      return null;
    }
  };

  const delLS = (k) => {
    try {
      localStorage.removeItem(k);
      return true;
    } catch {
      return false;
    }
  };

  const debounce = (ms, fn) => {
    let t = 0;
    return function () {
      const args = arguments;
      try {
        if (t) clearTimeout(t);
      } catch {
        /* noop */
      }
      t = setTimeout(() => {
        t = 0;
        safe(fn).apply(this, args);
      }, ms);
    };
  };

  const throttleRAF = (fn) => {
    let queued = false;
    let lastArgs = null;
    return function () {
      lastArgs = arguments;
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        safe(fn).apply(this, lastArgs);
      });
    };
  };

  const toISODateKey = (ts, timeZone) => {
    try {
      const d = new Date(ts);
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      return fmt.format(d); // YYYY-MM-DD
    } catch {
      const d = new Date(ts);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, "0");
      const day = String(d.getUTCDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    }
  };

  const parseDateTimeLocalToTs = (value, timeZone) => {
    // datetime-local is local-time with no tz; interpret as user local, then treat as absolute.
    if (!isStr(value) || !value.trim()) return null;
    const s = value.trim();
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) return parsed;
    // fallback: manual parse YYYY-MM-DDTHH:mm
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(s);
    if (!m) return null;
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const d = parseInt(m[3], 10);
    const hh = parseInt(m[4], 10);
    const mm = parseInt(m[5], 10);
    // treat as local
    const dt = new Date(y, mo - 1, d, hh, mm, 0, 0);
    const ts = dt.getTime();
    return Number.isFinite(ts) ? ts : null;
  };

  const formatDueHuman = (ts, timeZone) => {
    if (!isNum(ts)) return "No due";
    try {
      const d = new Date(ts);
      const fmt = new Intl.DateTimeFormat(undefined, {
        timeZone: timeZone || undefined,
        weekday: "short",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      return fmt.format(d);
    } catch {
      return new Date(ts).toLocaleString();
    }
  };

  const formatMinutes = (m) => {
    const n = clamp((isNum(m) ? Math.trunc(m) : 0), 0, 1_000_000_000);
    if (n < 60) return `${n}m`;
    const h = Math.floor(n / 60);
    const r = n % 60;
    return r ? `${h}h ${r}m` : `${h}h`;
  };

  const byKey = (obj, k, fallback) => {
    try {
      if (!obj) return fallback;
      return obj[k] !== undefined ? obj[k] : fallback;
    } catch {
      return fallback;
    }
  };

  /* =========================
     Fuzzy Search
  ========================= */
  const Fuzzy = (() => {
    const normalize = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

    const scoreSubsequence = (text, query) => {
      // Strong, fast, deterministic subsequence score.
      const t = normalize(text);
      const q = normalize(query);
      if (!q) return 0;

      let ti = 0;
      let qi = 0;
      let score = 0;
      let streak = 0;

      while (ti < t.length && qi < q.length) {
        if (t[ti] === q[qi]) {
          qi++;
          streak++;
          score += 3 + streak; // reward streaks
        } else {
          streak = 0;
          score -= 1;
        }
        ti++;
      }

      if (qi < q.length) return -Infinity;

      // word boundary bonus
      const words = t.split(" ");
      const q0 = q.split(" ")[0] || q;
      for (let i = 0; i < words.length; i++) {
        if (words[i].startsWith(q0)) {
          score += 10;
          break;
        }
      }
      // shorter text slight bonus
      score += Math.max(0, 16 - t.length * 0.02);
      return score;
    };

    const matchesTokens = (text, query) => {
      const t = normalize(text);
      const q = normalize(query);
      if (!q) return true;
      const toks = q.split(" ").filter(Boolean);
      for (let i = 0; i < toks.length; i++) {
        if (!t.includes(toks[i])) return false;
      }
      return true;
    };

    return Object.freeze({
      score: scoreSubsequence,
      tokensOk: matchesTokens,
      normalize,
    });
  })();

  /* =========================
     DOM Handles
  ========================= */
  const El = (() => {
    const byId = (id) => document.getElementById(id);

    const root = () => byId("app-root") || document.body;

    const sidebar = () => byId("app-sidebar");
    const navToggle = () => byId("nav-toggle");

    const viewTasks = () => byId("view-tasks");
    const viewKanban = () => byId("view-kanban");
    const viewCalendar = () => byId("view-calendar");
    const viewInsights = () => byId("view-insights");
    const viewSettings = () => byId("view-settings");

    const taskScroller = () => byId("task-scroller");
    const taskList = () => byId("task-list");
    const spacerTop = () => byId("task-spacer-top");
    const spacerBottom = () => byId("task-spacer-bottom");
    const tasksEmpty = () => byId("tasks-empty");
    const tasksSubtitle = () => byId("tasks-subtitle");

    const detailPane = () => byId("detail-pane");
    const detailForm = () => byId("detail-form");
    const detailId = () => byId("detail-id");
    const detailTitle = () => byId("detail-title-input");
    const detailDesc = () => byId("detail-description");
    const detailStatus = () => byId("detail-status");
    const detailPriority = () => byId("detail-priority");
    const detailDue = () => byId("detail-due");
    const detailTZ = () => byId("detail-timezone");
    const detailEstimate = () => byId("detail-estimate");
    const detailTracked = () => byId("detail-tracked");
    const detailLabels = () => byId("detail-labels");
    const detailNotes = () => byId("detail-notes");
    const subtaskList = () => byId("subtask-list");
    const dependencyList = () => byId("dependency-list");
    const metaCreated = () => byId("meta-created");
    const metaUpdated = () => byId("meta-updated");
    const metaOrder = () => byId("meta-order");

    const filterStatus = () => byId("filter-status");
    const filterPriority = () => byId("filter-priority");
    const filterLabels = () => byId("filter-labels");
    const filterDue = () => byId("filter-date");

    const sortSelect = () => byId("sort-select");
    const groupSelect = () => byId("group-select");

    const globalSearch = () => byId("global-search");

    const themeSelect = () => byId("theme-select");
    const settingsTheme = () => byId("settings-theme");
    const motionIntensity = () => byId("motion-intensity");

    const storageHealth = () => byId("storage-health");
    const dbVersion = () => byId("db-version");
    const dbLastBackup = () => byId("db-last-backup");

    const kanbanBoard = () => byId("kanban-board");
    const kanbanCols = () => {
      const root = document.getElementById("kanban-board");
      return root ? root.querySelector(".kanban-columns") : null;
    };

    const calendarTitle = () => byId("calendar-title");
    const calendarGrid = () => byId("calendar-grid");

    const insightsCanvas = () => byId("insights-canvas");
    const insightsLegend = () => byId("insights-legend");
    const insightsMetrics = () => byId("insights-metrics");

    const commandOverlay = () => byId("command-overlay");
    const commandPalette = () => byId("command-palette");
    const commandInput = () => byId("command-input");
    const commandResults = () => byId("command-results");

    const dataOverlay = () => byId("data-overlay");
    const dataModalTitle = () => byId("data-modal-title");
    const dataTextarea = () => byId("data-textarea");
    const importMode = () => byId("import-mode");
    const importValidate = () => byId("import-validate");

    const toastRegion = () => byId("toast-region");
    const srAnnouncer = () => byId("sr-announcer");

    const tplTaskCard = () => byId("tpl-task-card");
    const tplLabelChip = () => byId("tpl-label-chip");
    const tplSubtaskRow = () => byId("tpl-subtask-row");
    const tplKanbanCol = () => byId("tpl-kanban-column");
    const tplCommandItem = () => byId("tpl-command-item");

    return Object.freeze({
      byId,
      root,

      sidebar,
      navToggle,

      viewTasks,
      viewKanban,
      viewCalendar,
      viewInsights,
      viewSettings,

      taskScroller,
      taskList,
      spacerTop,
      spacerBottom,
      tasksEmpty,
      tasksSubtitle,

      detailPane,
      detailForm,
      detailId,
      detailTitle,
      detailDesc,
      detailStatus,
      detailPriority,
      detailDue,
      detailTZ,
      detailEstimate,
      detailTracked,
      detailLabels,
      detailNotes,
      subtaskList,
      dependencyList,
      metaCreated,
      metaUpdated,
      metaOrder,

      filterStatus,
      filterPriority,
      filterLabels,
      filterDue,

      sortSelect,
      groupSelect,

      globalSearch,

      themeSelect,
      settingsTheme,
      motionIntensity,

      storageHealth,
      dbVersion,
      dbLastBackup,

      kanbanBoard,
      kanbanCols,

      calendarTitle,
      calendarGrid,

      insightsCanvas,
      insightsLegend,
      insightsMetrics,

      commandOverlay,
      commandPalette,
      commandInput,
      commandResults,

      dataOverlay,
      dataModalTitle,
      dataTextarea,
      importMode,
      importValidate,

      toastRegion,
      srAnnouncer,

      tplTaskCard,
      tplLabelChip,
      tplSubtaskRow,
      tplKanbanCol,
      tplCommandItem,
    });
  })();

  /* =========================
     Engine Dependencies
  ========================= */
  const Motion = () => App.MotionEngine || null;
  const Storage = () => App.StorageEngine || null;
  const Tasks = () => App.TaskEngine || null;

  /* =========================
     UI State
  ========================= */
  const State = {
    inited: false,
    destroyed: false,
    ready: false,

    // view
    view: "tasks", // tasks|kanban|calendar|insights|settings

    // filters/search
    searchQuery: "",
    filter: {
      status: "all", // all|todo|doing|blocked|done
      priority: "all", // all|p0..p3
      labels: "", // csv string
      due: "all", // all|overdue|today|week|month|nodue
    },
    sort: "order", // order|dueAt|priority|updatedAt|createdAt
    group: "none", // none|status|priority|due

    // bulk selection & focus
    bulk: false,
    focus: false,
    selected: new Set(),

    // sidebar/detail open flags
    sidebarOpen: true,
    sidebarCollapsed: false,
    detailOpen: false,

    // detail currently open task
    activeTaskId: null,

    // virtualization
    virtual: {
      rowH: 104,
      gap: 12,
      overscan: 8,
      start: 0,
      end: 0,
      total: 0,
      cache: new Map(), // id -> element
      pool: [],
      mountedIds: [],
      lastScrollTop: 0,
      lastClientH: 0,
    },

    // derived data
    filteredIds: [],
    filteredTasks: [],

    // command palette
    command: {
      open: false,
      items: [],
      activeIndex: 0,
      query: "",
    },

    // data transfer modal
    dataModal: {
      open: false,
      mode: "export", // export|import
    },

    // calendar
    calendar: {
      monthAnchor: unixNow(), // timestamp within desired month
      selectedDateKey: null,
    },

    // insights
    insights: {
      range: "30d",
      rafStop: null,
      lastDrawKey: "",
    },

    // undo/redo
    history: {
      undo: [],
      redo: [],
      cap: 60,
      applying: false,
    },

    cleanupFns: [],
  };

  const announce = (msg) => {
    const el = El.srAnnouncer();
    if (!el) return;
    try {
      el.textContent = "";
      // force SR to re-announce
      setTimeout(() => {
        try {
          el.textContent = String(msg || "");
        } catch {
          /* noop */
        }
      }, 20);
    } catch {
      /* noop */
    }
  };

  /* =========================
     Theme / Mode / Contrast / Motion prefs
  ========================= */
  const Prefs = (() => {
    const applyTheme = (theme) => {
      const t = String(theme || "neutral");
      setRootAttr("data-theme", t);
      setLS("app.theme", t);
      // Sync selects if present
      const a = El.themeSelect();
      const b = El.settingsTheme();
      if (a && a.value !== t) a.value = t;
      if (b && b.value !== t) b.value = t;
    };

    const toggleMode = () => {
      const cur = getRootAttr("data-mode") || "dark";
      const next = cur === "dark" ? "light" : "dark";
      setRootAttr("data-mode", next);
      setLS("app.mode", next);
    };

    const toggleContrast = () => {
      const cur = getRootAttr("data-contrast") || "normal";
      const next = cur === "high" ? "normal" : "high";
      setRootAttr("data-contrast", next);
      setLS("app.contrast", next);
    };

    const toggleMotion = () => {
      const cur = getRootAttr("data-motion") || "full";
      const next = cur === "reduced" ? "full" : "reduced";
      setRootAttr("data-motion", next);
      setLS("app.motion", next);
      const m = Motion();
      if (m && isFn(m.init)) {
        // MotionEngine reads dataset; re-init is idempotent.
        m.init();
      }
    };

    const setMotionIntensity = (v) => {
      const n = clamp(parseFloat(v), 0, 1);
      setLS("app.motionIntensity", String(n));
      setRootAttr("data-motion-intensity", String(n));
      try {
        ROOT.style.setProperty("--motion-intensity", String(n));
      } catch {
        /* noop */
      }
      const m = Motion();
      if (m && isFn(m.setIntensity)) m.setIntensity(n);
    };

    const hydrate = () => {
      const theme = getLS("app.theme");
      if (theme) applyTheme(theme);

      const mode = getLS("app.mode");
      if (mode) setRootAttr("data-mode", mode);

      const contrast = getLS("app.contrast");
      if (contrast) setRootAttr("data-contrast", contrast);

      const motion = getLS("app.motion");
      if (motion) setRootAttr("data-motion", motion);

      const mi = getLS("app.motionIntensity");
      if (mi) setMotionIntensity(parseFloat(mi));
      else {
        const attr = getRootAttr("data-motion-intensity");
        if (attr) setMotionIntensity(parseFloat(attr));
      }
    };

    return Object.freeze({
      hydrate,
      applyTheme,
      toggleMode,
      toggleContrast,
      toggleMotion,
      setMotionIntensity,
    });
  })();

  /* =========================
     Derived Data: filters/sort/group/search
  ========================= */
  const Derive = (() => {
    const dueBucket = (t, nowTs) => {
      const dueAt = t.dueAt;
      if (!isNum(dueAt)) return "nodue";
      if (dueAt < nowTs - 60 * 1000) return "overdue";

      // today/week/month computed in local timezone of task
      const tz = t.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const keyNow = toISODateKey(nowTs, tz);
      const keyDue = toISODateKey(dueAt, tz);
      if (keyDue === keyNow) return "today";

      // week: within next 7 days
      const in7 = nowTs + 7 * 86400000;
      if (dueAt <= in7) return "week";

      // month: within next 31 days
      const in31 = nowTs + 31 * 86400000;
      if (dueAt <= in31) return "month";

      return "later";
    };

    const priorityLabel = (p) => {
      const n = clamp(isNum(p) ? Math.trunc(p) : 1, 0, 3);
      return n === 3 ? "P0" : n === 2 ? "P1" : n === 1 ? "P2" : "P3";
    };

    const statusLabel = (s) => {
      const v = String(s || "").toLowerCase();
      if (v === "todo") return "To do";
      if (v === "doing" || v === "in_progress") return "In progress";
      if (v === "blocked") return "Blocked";
      if (v === "done") return "Done";
      if (v === "archived") return "Archived";
      return "To do";
    };

    const normalizeStatusFilter = (s) => {
      const v = String(s || "all").toLowerCase();
      if (v === "in_progress") return "doing";
      if (v === "todo" || v === "doing" || v === "blocked" || v === "done") return v;
      return "all";
    };

    const normalizePriorityFilter = (p) => {
      const v = String(p || "all").toLowerCase();
      if (v === "p0") return 3;
      if (v === "p1") return 2;
      if (v === "p2") return 1;
      if (v === "p3") return 0;
      return null;
    };

    const labelsFilterSet = (csv) => {
      const s = String(csv || "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      return new Set(s.slice(0, 32));
    };

    const apply = () => {
      const T = Tasks();
      if (!T || !isFn(T.getSortedIds) || !isFn(T.getTask)) return { ids: [], tasks: [] };

      const ids = T.getSortedIds();
      const q = State.searchQuery || "";
      const nowTs = unixNow();

      const fs = normalizeStatusFilter(State.filter.status);
      const fp = normalizePriorityFilter(State.filter.priority);
      const fl = labelsFilterSet(State.filter.labels);
      const fd = String(State.filter.due || "all").toLowerCase();

      const out = [];
      const outTasks = [];

      for (let i = 0; i < ids.length; i++) {
        const t = T.getTask(ids[i]);
        if (!t) continue;
        if (t.deletedAt != null && isNum(t.deletedAt) && t.deletedAt > 0) continue; // UI hides deleted by default

        if (fs !== "all" && String(t.status) !== fs) continue;
        if (fp != null && clamp(t.priority, 0, 3) !== fp) continue;

        if (fd !== "all") {
          const b = dueBucket(t, nowTs);
          if (fd === "nodue") {
            if (b !== "nodue") continue;
          } else if (fd === "overdue") {
            if (b !== "overdue") continue;
          } else if (fd === "today") {
            if (b !== "today") continue;
          } else if (fd === "week") {
            if (!(b === "today" || b === "week")) continue;
          } else if (fd === "month") {
            if (!(b === "today" || b === "week" || b === "month")) continue;
          }
        }

        if (fl.size) {
          let ok = true;
          for (const lab of fl) {
            if (!t.labels || !t.labels.includes(lab)) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
        }

        if (q) {
          const text = T.buildSearchText ? T.buildSearchText(t) : `${t.title || ""} ${t.description || ""} ${(t.labels || []).join(" ")}`;
          if (!Fuzzy.tokensOk(text, q)) continue;
          const s = Fuzzy.score(text, q);
          if (s === -Infinity) continue;
          // store score temporarily
          outTasks.push({ t, s });
          continue;
        }

        out.push(t.id);
        outTasks.push({ t, s: 0 });
      }

      let scored = outTasks;

      // sorting
      const sortKey = State.sort || "order";
      if (q) {
        scored = scored.slice(0);
        scored.sort((a, b) => b.s - a.s);
      } else if (sortKey === "dueAt") {
        scored = scored.slice(0);
        scored.sort((a, b) => {
          const da = isNum(a.t.dueAt) ? a.t.dueAt : Number.POSITIVE_INFINITY;
          const db = isNum(b.t.dueAt) ? b.t.dueAt : Number.POSITIVE_INFINITY;
          if (da !== db) return da - db;
          return (a.t.order || 0) - (b.t.order || 0);
        });
      } else if (sortKey === "priority") {
        scored = scored.slice(0);
        scored.sort((a, b) => {
          const pa = clamp(a.t.priority, 0, 3);
          const pb = clamp(b.t.priority, 0, 3);
          if (pa !== pb) return pb - pa;
          return (a.t.order || 0) - (b.t.order || 0);
        });
      } else if (sortKey === "updatedAt") {
        scored = scored.slice(0);
        scored.sort((a, b) => (b.t.updatedAt || 0) - (a.t.updatedAt || 0));
      } else if (sortKey === "createdAt") {
        scored = scored.slice(0);
        scored.sort((a, b) => (b.t.createdAt || 0) - (a.t.createdAt || 0));
      } else {
        // order already in sortedIds; keep stable if no query and no extra sorts
        if (!q) {
          // respect TaskEngine order, but we already iterated in that order; keep as is
        } else {
          // q already handled above
        }
      }

      const idsOut = [];
      const tasksOut = [];
      for (let i = 0; i < scored.length; i++) {
        idsOut.push(scored[i].t.id);
        tasksOut.push(scored[i].t);
      }

      return { ids: idsOut, tasks: tasksOut };
    };

    return Object.freeze({ apply, priorityLabel, statusLabel, dueBucket });
  })();

  /* =========================
     Virtualized List Renderer
  ========================= */
  const VirtualList = (() => {
    const measureRowHeight = () => {
      // Use a stable row height: prefer computed from a rendered card if exists.
      const list = El.taskList();
      if (!list) return;
      const any = list.querySelector(".task-card");
      if (!any) return;
      try {
        const r = any.getBoundingClientRect();
        const h = Math.max(72, Math.round(r.height));
        if (Math.abs(h - State.virtual.rowH) > 6) State.virtual.rowH = h;
      } catch {
        /* noop */
      }
    };

    const recycleAll = () => {
      const list = El.taskList();
      if (!list) return;
      const mounted = State.virtual.mountedIds.slice(0);
      for (let i = 0; i < mounted.length; i++) {
        const id = mounted[i];
        const el = State.virtual.cache.get(id);
        if (el && el.parentNode === list) {
          try {
            list.removeChild(el);
          } catch {
            /* noop */
          }
          State.virtual.pool.push(el);
        }
      }
      State.virtual.mountedIds = [];
    };

    const getCardElement = () => {
      // pool reuse
      const pooled = State.virtual.pool.pop();
      if (pooled) return pooled;

      const tpl = El.tplTaskCard();
      if (!tpl || !tpl.content) return null;
      const node = tpl.content.firstElementChild ? tpl.content.firstElementChild.cloneNode(true) : null;
      if (!node) return null;
      return node;
    };

    const fillCard = (el, task) => {
      if (!el || !task) return;

      // identity
      el.dataset.taskId = task.id;
      el.setAttribute("data-task-id", task.id);

      // status for CSS hooks
      el.dataset.status = task.status || "";
      el.dataset.taskStatus = task.status || "";

      // done style hook
      if (task.status === "done") el.classList.add("is-done");
      else el.classList.remove("is-done");

      // selection hook
      const sel = State.selected.has(task.id);
      el.toggleAttribute("data-selected", sel);
      el.setAttribute("aria-selected", sel ? "true" : "false");

      // slots
      const title = el.querySelector('[data-slot="title"]');
      if (title) title.textContent = String(task.title || "Untitled");

      const desc = el.querySelector('[data-slot="description"]');
      if (desc) desc.textContent = String(task.description || "");

      const priority = el.querySelector('[data-slot="priority"]');
      if (priority) priority.textContent = Derive.priorityLabel(task.priority);

      const status = el.querySelector('[data-slot="status"]');
      if (status) status.textContent = Derive.statusLabel(task.status);

      const due = el.querySelector('[data-slot="due"]');
      if (due) due.textContent = isNum(task.dueAt) ? formatDueHuman(task.dueAt, task.timezone) : "No due";

      const estimate = el.querySelector('[data-slot="estimate"]');
      if (estimate) estimate.textContent = `Est ${formatMinutes(task.estimateMinutes || 0)}`;

      const tracked = el.querySelector('[data-slot="tracked"]');
      if (tracked) tracked.textContent = `Trk ${formatMinutes(task.trackedMinutes || 0)}`;

      const labelsHost = el.querySelector('[data-slot="labels"]');
      if (labelsHost) {
        // Diff labels
        const labs = isArr(task.labels) ? task.labels.slice(0, 18) : [];
        labelsHost.textContent = "";
        if (labs.length) {
          const tpl = El.tplLabelChip();
          for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            let node = null;
            if (tpl && tpl.content && tpl.content.firstElementChild) node = tpl.content.firstElementChild.cloneNode(true);
            else {
              node = document.createElement("span");
              node.className = "label-chip";
              node.setAttribute("role", "listitem");
            }
            node.textContent = lab;
            node.dataset.label = lab;
            labelsHost.appendChild(node);
          }
        }
      }

      // progress (simple: tracked/estimate if estimate exists; else 0)
      const progEl = el.querySelector('[data-slot="progress"]');
      if (progEl) {
        const est = clamp(Math.trunc(task.estimateMinutes || 0), 0, 1_000_000_000);
        const trk = clamp(Math.trunc(task.trackedMinutes || 0), 0, 1_000_000_000);
        const p = est > 0 ? clamp(trk / est, 0, 1) : task.status === "done" ? 1 : 0;
        try {
          progEl.style.width = `${Math.round(p * 100)}%`;
        } catch {
          /* noop */
        }
      }

      // tabindex for list navigation
      el.tabIndex = -1;
    };

    const updateEmptyState = (count) => {
      const empty = El.tasksEmpty();
      if (!empty) return;
      const show = !count;
      empty.hidden = !show;
    };

    const updateSubtitle = (count, total) => {
      const el = El.tasksSubtitle();
      if (!el) return;
      const q = State.searchQuery ? `Search: “${State.searchQuery}”` : "Ready.";
      const s = `${count} shown • ${total} total • ${q}`;
      el.textContent = s;
    };

    const computeRange = () => {
      const scroller = El.taskScroller();
      if (!scroller) return { start: 0, end: 0 };

      const top = scroller.scrollTop || 0;
      const ch = scroller.clientHeight || 0;

      State.virtual.lastScrollTop = top;
      State.virtual.lastClientH = ch;

      const row = State.virtual.rowH + State.virtual.gap;
      const total = State.filteredIds.length;

      const start = clamp(Math.floor(top / row) - State.virtual.overscan, 0, Math.max(0, total - 1));
      const visible = Math.ceil(ch / row) + State.virtual.overscan * 2;
      const end = clamp(start + visible, 0, total);

      return { start, end };
    };

    const render = () => {
      const scroller = El.taskScroller();
      const list = El.taskList();
      const topSpacer = El.spacerTop();
      const bottomSpacer = El.spacerBottom();
      if (!scroller || !list || !topSpacer || !bottomSpacer) return;

      const total = State.filteredIds.length;
      State.virtual.total = total;

      updateEmptyState(total);
      updateSubtitle(total, (Tasks() && Tasks()._debug && Tasks()._debug.getCacheSize ? Tasks()._debug.getCacheSize() : total));

      if (!total) {
        recycleAll();
        try {
          topSpacer.style.height = "0px";
          bottomSpacer.style.height = "0px";
        } catch {
          /* noop */
        }
        return;
      }

      const { start, end } = computeRange();
      State.virtual.start = start;
      State.virtual.end = end;

      const row = State.virtual.rowH + State.virtual.gap;

      const topH = start * row;
      const botH = Math.max(0, (total - end) * row);

      // update spacers
      try {
        topSpacer.style.height = `${topH}px`;
        bottomSpacer.style.height = `${botH}px`;
      } catch {
        /* noop */
      }

      // compute needed ids
      const need = State.filteredIds.slice(start, end);

      const needSet = new Set(need);
      const mounted = State.virtual.mountedIds.slice(0);

      // detach unneeded
      for (let i = 0; i < mounted.length; i++) {
        const id = mounted[i];
        if (needSet.has(id)) continue;
        const el = State.virtual.cache.get(id);
        if (el && el.parentNode === list) {
          try {
            list.removeChild(el);
          } catch {
            /* noop */
          }
          State.virtual.pool.push(el);
        }
      }

      // attach needed in correct order
      const frag = document.createDocumentFragment();
      const T = Tasks();
      for (let i = 0; i < need.length; i++) {
        const id = need[i];
        let el = State.virtual.cache.get(id);
        if (!el) {
          el = getCardElement();
          if (!el) continue;
          State.virtual.cache.set(id, el);
        }

        const t = T ? T.getTask(id) : null;
        if (t) fillCard(el, t);

        frag.appendChild(el);
      }

      // Replace list content for this window (fast, stable because only a small set)
      // This avoids position-based insert overhead and prevents layout thrash.
      try {
        list.textContent = "";
        list.appendChild(frag);
      } catch {
        /* noop */
      }

      State.virtual.mountedIds = need.slice(0);

      // Measure row height opportunistically (after render)
      requestAnimationFrame(() => measureRowHeight());
    };

    const scrollToTask = (id) => {
      const scroller = El.taskScroller();
      if (!scroller) return false;
      const idx = State.filteredIds.indexOf(id);
      if (idx < 0) return false;

      const row = State.virtual.rowH + State.virtual.gap;
      const targetTop = idx * row;

      try {
        scroller.scrollTop = Math.max(0, targetTop - row * 1);
      } catch {
        /* noop */
      }
      render();
      return true;
    };

    const focusCard = (id) => {
      const list = El.taskList();
      if (!list) return;
      const el = list.querySelector(`.task-card[data-task-id="${CSS.escape(id)}"]`);
      if (el) {
        try {
          el.focus({ preventScroll: true });
        } catch {
          /* noop */
        }
      }
    };

    const attach = () => {
      const scroller = El.taskScroller();
      if (!scroller) return;

      const onScroll = throttleRAF(() => {
        render();
      });

      scroller.addEventListener("scroll", onScroll, { passive: true });
      State.cleanupFns.push(() => {
        try {
          scroller.removeEventListener("scroll", onScroll);
        } catch {
          /* noop */
        }
      });

      const onResize = throttleRAF(() => render());
      g.addEventListener("resize", onResize, { passive: true });
      State.cleanupFns.push(() => {
        try {
          g.removeEventListener("resize", onResize);
        } catch {
          /* noop */
        }
      });
    };

    return Object.freeze({ attach, render, scrollToTask, focusCard, recycleAll });
  })();

  /* =========================
     Detail Pane
  ========================= */
  const Detail = (() => {
    const setOpen = (open) => {
      State.detailOpen = !!open;
      setRootAttr("data-detail", State.detailOpen ? "open" : "closed");
    };

    const close = () => {
      State.activeTaskId = null;
      setOpen(false);
      const form = El.detailForm();
      if (form) form.reset();
    };

    const openTask = (id) => {
      const T = Tasks();
      const t = T ? T.getTask(id) : null;
      if (!t) return false;

      State.activeTaskId = id;
      setOpen(true);

      // populate form
      const setVal = (el, v) => {
        if (!el) return;
        try {
          el.value = v == null ? "" : String(v);
        } catch {
          /* noop */
        }
      };

      const idEl = El.detailId();
      setVal(idEl, t.id);

      setVal(El.detailTitle(), t.title || "");
      setVal(El.detailDesc(), t.description || "");
      setVal(El.detailStatus(), (t.status === "in_progress" ? "in_progress" : t.status) || "todo");
      // priority mapping to p0..p3 (TaskEngine uses 0..3 where 3=urgent => p0)
      const pr = clamp(Math.trunc(t.priority || 1), 0, 3);
      const pLabel = pr === 3 ? "p0" : pr === 2 ? "p1" : pr === 1 ? "p2" : "p3";
      setVal(El.detailPriority(), pLabel);

      // dueAt -> datetime-local
      const dueEl = El.detailDue();
      if (dueEl) {
        try {
          if (isNum(t.dueAt)) {
            const d = new Date(t.dueAt);
            const pad = (n) => String(n).padStart(2, "0");
            const s = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
            dueEl.value = s;
          } else {
            dueEl.value = "";
          }
        } catch {
          /* noop */
        }
      }

      const tzEl = El.detailTZ();
      if (tzEl) tzEl.textContent = `Timezone: ${t.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"}`;

      setVal(El.detailEstimate(), isNum(t.estimateMinutes) ? String(t.estimateMinutes) : "0");
      setVal(El.detailTracked(), isNum(t.trackedMinutes) ? String(t.trackedMinutes) : "0");

      const labels = isArr(t.labels) ? t.labels.join(", ") : "";
      setVal(El.detailLabels(), labels);

      setVal(El.detailNotes(), t.notes || "");

      const created = El.metaCreated();
      const updated = El.metaUpdated();
      const order = El.metaOrder();
      if (created) created.textContent = new Date(t.createdAt || unixNow()).toLocaleString();
      if (updated) updated.textContent = new Date(t.updatedAt || unixNow()).toLocaleString();
      if (order) order.textContent = String(t.order || 0);

      renderSubtasks(t);
      renderDependencies(t);

      // focus first field
      requestAnimationFrame(() => {
        const ti = El.detailTitle();
        if (ti) {
          try {
            ti.focus({ preventScroll: true });
            ti.select?.();
          } catch {
            /* noop */
          }
        }
      });

      return true;
    };

    const renderDependencies = (t) => {
      const host = El.dependencyList();
      if (!host) return;
      host.textContent = "";
      const deps = isArr(t.dependencies) ? t.dependencies.slice(0, 64) : [];
      for (let i = 0; i < deps.length; i++) {
        const chip = document.createElement("span");
        chip.className = "chip";
        chip.textContent = deps[i];
        chip.dataset.depId = deps[i];
        chip.setAttribute("role", "listitem");
        chip.setAttribute("title", "Click to open dependency");
        chip.dataset.action = "dependency:open";
        host.appendChild(chip);
      }
      if (!deps.length) {
        const p = document.createElement("p");
        p.className = "muted";
        p.textContent = "No dependencies.";
        host.appendChild(p);
      }
    };

    const renderSubtasks = (t) => {
      const host = El.subtaskList();
      if (!host) return;
      host.textContent = "";

      const tpl = El.tplSubtaskRow();
      const renderRow = (sub, parentId) => {
        const node = tpl && tpl.content && tpl.content.firstElementChild ? tpl.content.firstElementChild.cloneNode(true) : document.createElement("div");
        if (!node.classList.contains("subtask-row")) node.className = "subtask-row";

        node.dataset.subtaskId = sub.id;
        if (parentId) node.dataset.parentSubtaskId = parentId;

        const toggle = node.querySelector(".subtask-toggle");
        if (toggle) {
          toggle.textContent = sub.status === "done" ? "✓" : "";
          toggle.dataset.action = "subtask:toggle";
          toggle.setAttribute("aria-label", "Toggle subtask completion");
        }

        const input = node.querySelector(".subtask-input");
        if (input) {
          input.value = sub.title || "";
          input.dataset.action = "subtask:edit";
        }

        const remove = node.querySelector('[data-action="subtask:remove"]') || node.querySelector(".icon-btn");
        if (remove) {
          remove.dataset.action = "subtask:remove";
          remove.setAttribute("aria-label", "Remove subtask");
        }

        if (sub.deletedAt) {
          node.style.opacity = "0.55";
        }

        host.appendChild(node);

        // Depth 2 children render inline beneath (indent)
        if (isArr(sub.subtasks) && sub.subtasks.length) {
          for (let i = 0; i < sub.subtasks.length; i++) {
            const child = sub.subtasks[i];
            const childNode = renderRow(child, sub.id);
            if (childNode) {
              childNode.style.marginInlineStart = "18px";
            }
          }
        }

        return node;
      };

      const subs = isArr(t.subtasks) ? t.subtasks.slice(0, 200) : [];
      if (!subs.length) {
        const p = document.createElement("p");
        p.className = "muted";
        p.textContent = "No subtasks.";
        host.appendChild(p);
        return;
      }

      for (let i = 0; i < subs.length; i++) renderRow(subs[i], null);
    };

    const commitDebounced = debounce(450, async () => {
      const id = State.activeTaskId;
      if (!id) return;
      const T = Tasks();
      if (!T || !isFn(T.updateTask)) return;

      const titleEl = El.detailTitle();
      const descEl = El.detailDesc();
      const statusEl = El.detailStatus();
      const priEl = El.detailPriority();
      const dueEl = El.detailDue();
      const estEl = El.detailEstimate();
      const trkEl = El.detailTracked();
      const labEl = El.detailLabels();
      const notesEl = El.detailNotes();

      const title = titleEl ? String(titleEl.value || "").trim() : "";
      const description = descEl ? String(descEl.value || "") : "";
      const notes = notesEl ? String(notesEl.value || "") : "";

      const statusRaw = statusEl ? String(statusEl.value || "todo") : "todo";
      const status = statusRaw === "in_progress" ? "doing" : statusRaw;

      const pRaw = priEl ? String(priEl.value || "p2") : "p2";
      const priority = pRaw === "p0" ? 3 : pRaw === "p1" ? 2 : pRaw === "p2" ? 1 : 0;

      const dueAt = dueEl ? parseDateTimeLocalToTs(dueEl.value, null) : null;
      const estimateMinutes = clamp(parseInt(String(estEl ? estEl.value : "0"), 10) || 0, 0, 1_000_000_000);
      const trackedMinutes = clamp(parseInt(String(trkEl ? trkEl.value : "0"), 10) || 0, 0, 1_000_000_000);

      const labels = (labEl ? String(labEl.value || "") : "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 32);

      const patch = {
        title: title || "Untitled",
        description,
        notes,
        status,
        priority,
        dueAt: dueAt == null ? null : dueAt,
        estimateMinutes,
        trackedMinutes,
        labels,
      };

      const r = await T.updateTask(id, patch);
      if (!r || !r.ok) {
        const err = (r && r.error) || { name: "Error", message: "Update failed" };
        Toasts.push("warning", "Update blocked", err.message || "Could not update task.", err);
        // Re-render detail from current cache to keep form consistent
        openTask(id);
        return;
      }

      // update meta
      const t = T.getTask(id);
      if (t) {
        const updated = El.metaUpdated();
        if (updated) updated.textContent = new Date(t.updatedAt || unixNow()).toLocaleString();
      }

      // refresh list row without full rebuild
      VirtualList.render();
      Kanban.render();
      Calendar.render();
      Insights.scheduleDraw();
    });

    const saveNow = async () => {
      // same as debounced, but immediate
      try {
        commitDebounced.cancel?.();
      } catch {
        /* noop */
      }
      await new Promise((r) => setTimeout(r, 0));
      commitDebounced();
    };

    return Object.freeze({
      openTask,
      close,
      setOpen,
      renderSubtasks,
      renderDependencies,
      commitDebounced,
      saveNow,
    });
  })();

  /* =========================
     Toast System
  ========================= */
  const Toasts = (() => {
    const push = (variant, title, message, detail) => {
      const region = El.toastRegion();
      if (!region) return null;

      const id = uid();
      const el = document.createElement("div");
      el.className = "toast";
      el.dataset.variant = String(variant || "info");
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");

      const header = document.createElement("div");
      header.className = "toast-header";

      const tt = document.createElement("div");
      tt.className = "toast-title";
      tt.textContent = String(title || "Notice");

      const close = document.createElement("button");
      close.className = "icon-btn";
      close.type = "button";
      close.setAttribute("aria-label", "Dismiss notification");
      close.dataset.action = "toast:dismiss";
      close.dataset.toastId = id;

      const closeIconWrap = document.createElement("span");
      closeIconWrap.className = "icon";
      closeIconWrap.setAttribute("aria-hidden", "true");
      const closeSvgNS = "http://www.w3.org/2000/svg";
      const closeSvg = document.createElementNS(closeSvgNS, "svg");
      closeSvg.setAttribute("width", "18");
      closeSvg.setAttribute("height", "18");
      closeSvg.setAttribute("viewBox", "0 0 18 18");
      closeSvg.setAttribute("focusable", "false");
      closeSvg.setAttribute("aria-hidden", "true");
      const closePath = document.createElementNS(closeSvgNS, "path");
      closePath.setAttribute("d", "M4.2 4.2l9.6 9.6M13.8 4.2l-9.6 9.6");
      closePath.setAttribute("stroke", "currentColor");
      closePath.setAttribute("stroke-width", "1.6");
      closePath.setAttribute("stroke-linecap", "round");
      closeSvg.appendChild(closePath);
      closeIconWrap.appendChild(closeSvg);
      close.appendChild(closeIconWrap);

      header.appendChild(tt);
      header.appendChild(close);

      const body = document.createElement("div");
      body.className = "toast-body";
      body.textContent = String(message || "");

      el.appendChild(header);
      el.appendChild(body);

      if (detail) {
        const pre = document.createElement("pre");
        pre.className = "toast-body mono";
        pre.style.marginTop = "0";
        pre.style.paddingTop = "0";
        pre.style.opacity = "0.85";
        pre.textContent = (() => {
          try {
            return JSON.stringify(detail, null, 2);
          } catch {
            return String(detail);
          }
        })();
        el.appendChild(pre);
      }

      el.dataset.toastId = id;
      region.appendChild(el);

      const m = Motion();
      if (m && isFn(m.animateInPlace)) {
        m.animateInPlace(el, { fromOpacity: 0, toOpacity: 1, fromY: 12, toY: 0, fromScale: 0.99, toScale: 1, duration: 420 });
      } else {
        el.classList.add("is-visible");
      }

      // auto dismiss
      const ttl = variant === "danger" ? 8000 : variant === "warning" ? 7200 : 5200;
      const timer = setTimeout(() => dismiss(id), ttl);

      const dismiss = (toastId) => {
        if (!toastId) return;
        const node = region.querySelector(`.toast[data-toast-id="${CSS.escape(toastId)}"]`);
        if (!node) return;
        clearTimeout(timer);

        const m2 = Motion();
        if (m2 && isFn(m2.tween) && !m2.isReducedMotion()) {
          m2.tween({
            duration: 260,
            easing: m2.easing ? m2.easing.out : (t) => t,
            onUpdate: (p) => {
              const op = 1 - p;
              const y = lerp(0, 12, p);
              m2.frame.write(() => {
                try {
                  node.style.opacity = String(op);
                  node.style.transform = `translate3d(0, ${y}px, 0)`;
                } catch {
                  /* noop */
                }
              });
            },
            onComplete: () => {
              try {
                if (node.parentNode) node.parentNode.removeChild(node);
              } catch {
                /* noop */
              }
            },
          });
        } else {
          try {
            if (node.parentNode) node.parentNode.removeChild(node);
          } catch {
            /* noop */
          }
        }
      };

      // store dismiss function on element
      el.__dismiss = dismiss;

      return id;
    };

    const dismiss = (toastId) => {
      const region = El.toastRegion();
      if (!region) return;
      const node = region.querySelector(`.toast[data-toast-id="${CSS.escape(String(toastId || ""))}"]`);
      if (node && node.__dismiss) node.__dismiss(toastId);
      else if (node && node.parentNode) node.parentNode.removeChild(node);
    };

    const attachStorageToasts = () => {
      const S = Storage();
      if (!S || !isFn(S.on)) return;
      const off = S.on(
        "toast",
        safe((p) => {
          if (!p) return;
          push(p.variant || "info", p.title || "Notice", p.message || "", p.detail || null);
        })
      );
      State.cleanupFns.push(off);
    };

    return Object.freeze({ push, dismiss, attachStorageToasts });
  })();

  /* =========================
     Undo/Redo System
  ========================= */
  const History = (() => {
    const cap = () => State.history.cap;

    const clearRedo = () => {
      State.history.redo.length = 0;
    };

    const push = (entry) => {
      if (State.history.applying) return;
      if (!entry || !entry.type) return;
      State.history.undo.push(entry);
      if (State.history.undo.length > cap()) State.history.undo.shift();
      clearRedo();
    };

    const snapshotTask = (id) => {
      const T = Tasks();
      if (!T) return null;
      const t = T.getTask(id);
      if (!t) return null;
      // shallow copy enough because TaskEngine tasks are frozen and immutable
      return t;
    };

    const pushUpdate = (id, before, after, reason) => {
      push({ type: "update", id, before, after, reason: reason || "update", ts: unixNow() });
    };

    const pushCreate = (id, createdTask) => {
      push({ type: "create", id, created: createdTask, ts: unixNow() });
    };

    const pushDelete = (id, before) => {
      push({ type: "delete", id, before, ts: unixNow() });
    };

    const pushReorder = (beforeIds, afterIds) => {
      push({ type: "reorder", beforeIds: beforeIds.slice(0), afterIds: afterIds.slice(0), ts: unixNow() });
    };

    const applyEntry = async (entry, dir) => {
      // dir: 'undo' | 'redo'
      const T = Tasks();
      if (!T) return { ok: false, error: { name: "Error", message: "TaskEngine unavailable" } };

      State.history.applying = true;
      try {
        if (entry.type === "update") {
          const id = entry.id;
          const target = dir === "undo" ? entry.before : entry.after;
          if (!target) return { ok: false };
          const patch = {
            title: target.title,
            description: target.description,
            notes: target.notes,
            status: target.status,
            priority: target.priority,
            dueAt: target.dueAt,
            timezone: target.timezone,
            labels: target.labels,
            dependencies: target.dependencies,
            estimateMinutes: target.estimateMinutes,
            trackedMinutes: target.trackedMinutes,
            order: target.order,
            deletedAt: target.deletedAt,
            subtasks: target.subtasks,
            attachments: target.attachments,
            recurrence: target.recurrence,
          };
          const r = await T.updateTask(id, patch);
          return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || { name: "Error", message: "Update failed" } };
        }

        if (entry.type === "create") {
          if (dir === "undo") {
            const r = await T.softDeleteTask(entry.id);
            return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || { name: "Error", message: "Delete failed" } };
          } else {
            // redo: recreate by creating with same id and payload (best-effort)
            const created = entry.created;
            if (!created) return { ok: false };
            const r = await T.createTask(created);
            return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || { name: "Error", message: "Create failed" } };
          }
        }

        if (entry.type === "delete") {
          if (dir === "undo") {
            const r = await T.restoreTask(entry.id);
            return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || { name: "Error", message: "Restore failed" } };
          } else {
            const r = await T.softDeleteTask(entry.id);
            return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || { name: "Error", message: "Delete failed" } };
          }
        }

        if (entry.type === "reorder") {
          const ids = dir === "undo" ? entry.beforeIds : entry.afterIds;
          const r = await T.reorder(ids, { includeDeleted: false });
          return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || { name: "Error", message: "Reorder failed" } };
        }

        return { ok: false, error: { name: "Error", message: "Unknown history entry" } };
      } finally {
        State.history.applying = false;
      }
    };

    const undo = async () => {
      const entry = State.history.undo.pop();
      if (!entry) return { ok: false, empty: true };
      const r = await applyEntry(entry, "undo");
      if (r.ok) State.history.redo.push(entry);
      else State.history.undo.push(entry);
      return r;
    };

    const redo = async () => {
      const entry = State.history.redo.pop();
      if (!entry) return { ok: false, empty: true };
      const r = await applyEntry(entry, "redo");
      if (r.ok) State.history.undo.push(entry);
      else State.history.redo.push(entry);
      return r;
    };

    return Object.freeze({
      push,
      pushUpdate,
      pushCreate,
      pushDelete,
      pushReorder,
      snapshotTask,
      undo,
      redo,
    });
  })();

  /* =========================
     Kanban Renderer + Drag
  ========================= */
  const Kanban = (() => {
    const COLS = Object.freeze([
      { key: "todo", title: "To do" },
      { key: "doing", title: "In progress" },
      { key: "blocked", title: "Blocked" },
      { key: "done", title: "Done" },
    ]);

    const render = () => {
      const host = El.kanbanCols();
      if (!host) return;

      host.textContent = "";

      const T = Tasks();
      if (!T) return;

      // group tasks by status from current derived set (filters/search apply in Kanban too)
      const derived = Derive.apply();
      const tasks = derived.tasks;

      const by = new Map();
      for (let i = 0; i < COLS.length; i++) by.set(COLS[i].key, []);

      for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        const k = t.status === "in_progress" ? "doing" : t.status;
        if (!by.has(k)) by.set(k, []);
        by.get(k).push(t);
      }

      // sort within columns by order
      for (const k of by.keys()) {
        by.get(k).sort((a, b) => (a.order || 0) - (b.order || 0));
      }

      const tpl = El.tplKanbanCol();

      for (let i = 0; i < COLS.length; i++) {
        const col = COLS[i];
        const node = tpl && tpl.content && tpl.content.firstElementChild ? tpl.content.firstElementChild.cloneNode(true) : document.createElement("section");
        if (!node.classList.contains("kanban-col")) node.className = "kanban-col";
        node.dataset.col = col.key;

        const title = node.querySelector('[data-slot="title"]');
        if (title) title.textContent = col.title;

        const count = node.querySelector('[data-slot="count"]');
        const items = by.get(col.key) || [];
        if (count) count.textContent = String(items.length);

        const body = node.querySelector('[data-slot="body"]');
        if (body) {
          body.dataset.colBody = col.key;
          body.setAttribute("role", "list");
          body.setAttribute("aria-label", `${col.title} cards`);

          // render cards as compact task-cards (reuse template + class)
          for (let j = 0; j < items.length; j++) {
            const t = items[j];
            const el = VirtualListCardFactory.make(t);
            el.classList.add("kanban-card");
            el.dataset.kanban = "true";
            el.style.cursor = "grab";
            body.appendChild(el);
          }
        }

        host.appendChild(node);
      }
    };

    // Small helper to create consistent card elements for Kanban without reusing virtual cache.
    const VirtualListCardFactory = (() => {
      const make = (task) => {
        const tpl = El.tplTaskCard();
        const el = tpl && tpl.content && tpl.content.firstElementChild ? tpl.content.firstElementChild.cloneNode(true) : document.createElement("article");
        if (!el.classList.contains("task-card")) el.className = "task-card";
        // Fill using virtual fill logic by calling internal method: emulate
        // Minimal fill (avoid label templates cost)
        el.dataset.taskId = task.id;
        el.setAttribute("data-task-id", task.id);
        el.dataset.status = task.status || "";
        el.dataset.taskStatus = task.status || "";
        el.classList.toggle("is-done", task.status === "done");
        el.setAttribute("aria-selected", State.selected.has(task.id) ? "true" : "false");

        const title = el.querySelector('[data-slot="title"]');
        if (title) title.textContent = String(task.title || "Untitled");
        const desc = el.querySelector('[data-slot="description"]');
        if (desc) desc.textContent = String(task.description || "");
        const priority = el.querySelector('[data-slot="priority"]');
        if (priority) priority.textContent = Derive.priorityLabel(task.priority);
        const status = el.querySelector('[data-slot="status"]');
        if (status) status.textContent = Derive.statusLabel(task.status);

        const due = el.querySelector('[data-slot="due"]');
        if (due) due.textContent = isNum(task.dueAt) ? formatDueHuman(task.dueAt, task.timezone) : "No due";
        const estimate = el.querySelector('[data-slot="estimate"]');
        if (estimate) estimate.textContent = `Est ${formatMinutes(task.estimateMinutes || 0)}`;
        const tracked = el.querySelector('[data-slot="tracked"]');
        if (tracked) tracked.textContent = `Trk ${formatMinutes(task.trackedMinutes || 0)}`;

        const labelsHost = el.querySelector('[data-slot="labels"]');
        if (labelsHost) {
          labelsHost.textContent = "";
          const labs = isArr(task.labels) ? task.labels.slice(0, 8) : [];
          for (let i = 0; i < labs.length; i++) {
            const chip = document.createElement("span");
            chip.className = "label-chip";
            chip.textContent = labs[i];
            chip.dataset.label = labs[i];
            labelsHost.appendChild(chip);
          }
        }

        const progEl = el.querySelector('[data-slot="progress"]');
        if (progEl) {
          const est = clamp(Math.trunc(task.estimateMinutes || 0), 0, 1_000_000_000);
          const trk = clamp(Math.trunc(task.trackedMinutes || 0), 0, 1_000_000_000);
          const p = est > 0 ? clamp(trk / est, 0, 1) : task.status === "done" ? 1 : 0;
          try {
            progEl.style.width = `${Math.round(p * 100)}%`;
          } catch {
            /* noop */
          }
        }

        el.tabIndex = -1;
        return el;
      };

      return Object.freeze({ make });
    })();

    // Drag controller for kanban cards
    const Drag = (() => {
      const dragState = {
        active: false,
        id: null,
        fromCol: null,
        ghost: null,
        offsetX: 0,
        offsetY: 0,
        lastOverCol: null,
      };

      const findCard = (target) => {
        if (!target || target.nodeType !== 1) return null;
        const el = target.closest ? target.closest('.task-card[data-task-id]') : null;
        if (!el) return null;
        // only kanban view cards
        if (el.dataset.kanban !== "true") return null;
        return el;
      };

      const findColBody = (target) => {
        if (!target || target.nodeType !== 1) return null;
        const el = target.closest ? target.closest("[data-col-body]") : null;
        return el || null;
      };

      const makeGhost = (cardEl) => {
        const ghost = cardEl.cloneNode(true);
        ghost.setAttribute("aria-hidden", "true");
        ghost.style.position = "fixed";
        ghost.style.left = "0";
        ghost.style.top = "0";
        ghost.style.width = `${cardEl.getBoundingClientRect().width}px`;
        ghost.style.pointerEvents = "none";
        ghost.style.zIndex = "998";
        ghost.style.opacity = "0.9";
        ghost.style.transform = "translate3d(-9999px,-9999px,0) scale3d(1,1,1)";
        ghost.style.willChange = "transform";
        ghost.classList.add("is-dragging");
        document.body.appendChild(ghost);
        return ghost;
      };

      const start = (e, cardEl) => {
        if (!e || !cardEl) return;
        const id = cardEl.dataset.taskId;
        if (!id) return;

        const body = findColBody(cardEl);
        const fromCol = body ? body.dataset.colBody : null;

        const r = cardEl.getBoundingClientRect();
        dragState.active = true;
        dragState.id = id;
        dragState.fromCol = fromCol;
        dragState.ghost = makeGhost(cardEl);
        dragState.offsetX = e.clientX - r.left;
        dragState.offsetY = e.clientY - r.top;

        // mark original
        cardEl.classList.add("is-dragging");
        cardEl.style.opacity = "0.45";
        cardEl.style.transform = "translate3d(0,0,0) scale3d(0.99,0.99,1)";

        const m = Motion();
        if (m && !m.isReducedMotion() && isFn(m.spring)) {
          m.spring({
            from: 0.99,
            to: 1.01,
            stiffness: 520,
            damping: 34,
            mass: 1,
            precision: 0.002,
            onUpdate: (s) => {
              m.frame.write(() => {
                try {
                  if (dragState.ghost) dragState.ghost.style.transform = `translate3d(${e.clientX - dragState.offsetX}px, ${e.clientY - dragState.offsetY}px, 0) scale3d(${s}, ${s}, 1)`;
                } catch {
                  /* noop */
                }
              });
            },
          });
        }
      };

      const move = (e) => {
        if (!dragState.active || !dragState.ghost) return;
        const x = e.clientX - dragState.offsetX;
        const y = e.clientY - dragState.offsetY;

        const m = Motion();
        if (m && isFn(m.frame) && m.frame.write) {
          m.frame.write(() => {
            try {
              dragState.ghost.style.transform = `translate3d(${x}px, ${y}px, 0) scale3d(1.01, 1.01, 1)`;
            } catch {
              /* noop */
            }
          });
        } else {
          try {
            dragState.ghost.style.transform = `translate3d(${x}px, ${y}px, 0)`;
          } catch {
            /* noop */
          }
        }

        const over = findColBody(document.elementFromPoint(e.clientX, e.clientY));
        dragState.lastOverCol = over ? over.dataset.colBody : null;

        // highlight target column
        const cols = document.querySelectorAll("[data-col-body]");
        for (let i = 0; i < cols.length; i++) {
          cols[i].style.outline = "";
        }
        if (over) {
          over.style.outline = "2px solid color-mix(in oklch, var(--color-accent) 28%, transparent)";
          over.style.outlineOffset = "6px";
        }
      };

      const end = async (e) => {
        if (!dragState.active) return;

        const id = dragState.id;
        const targetCol = dragState.lastOverCol || dragState.fromCol;

        // cleanup outlines
        const cols = document.querySelectorAll("[data-col-body]");
        for (let i = 0; i < cols.length; i++) {
          cols[i].style.outline = "";
          cols[i].style.outlineOffset = "";
        }

        // cleanup original card visuals
        const orig = document.querySelector(`.task-card[data-task-id="${CSS.escape(id)}"][data-kanban="true"]`);
        if (orig) {
          orig.classList.remove("is-dragging");
          orig.style.opacity = "";
          orig.style.transform = "";
        }

        if (dragState.ghost && dragState.ghost.parentNode) {
          try {
            dragState.ghost.parentNode.removeChild(dragState.ghost);
          } catch {
            /* noop */
          }
        }

        dragState.active = false;
        dragState.id = null;
        dragState.fromCol = null;
        dragState.ghost = null;
        dragState.lastOverCol = null;

        if (!id || !targetCol) return;

        const T = Tasks();
        if (!T) return;

        // update status if changed
        const t = T.getTask(id);
        if (!t) return;

        const normalizedTarget = targetCol === "doing" ? "doing" : targetCol;
        if (t.status !== normalizedTarget) {
          const before = t;
          const res = await T.updateTask(id, { status: normalizedTarget });
          if (!res || !res.ok) {
            Toasts.push("warning", "Move blocked", (res && res.error && res.error.message) || "Could not move card.", res && res.error);
            return;
          }
          History.pushUpdate(id, before, T.getTask(id), "kanban:move");
        }

        render();
        VirtualList.render();
        Calendar.render();
        Insights.scheduleDraw();
      };

      const attach = () => {
        const onDown = safe((e) => {
          if (!e || e.button !== 0) return;
          const card = findCard(e.target);
          if (!card) return;
          // prevent dragging from inside inputs/buttons
          if (e.target && e.target.closest && e.target.closest("button, input, textarea, select")) return;

          e.preventDefault?.();
          card.setPointerCapture?.(e.pointerId);

          start(e, card);
        });

        const onMove = safe((e) => {
          if (!dragState.active) return;
          move(e);
        });

        const onUp = safe((e) => {
          if (!dragState.active) return;
          end(e);
        });

        document.addEventListener("pointerdown", onDown, { capture: true });
        document.addEventListener("pointermove", onMove, { passive: true });
        document.addEventListener("pointerup", onUp, { passive: true });
        document.addEventListener("pointercancel", onUp, { passive: true });

        State.cleanupFns.push(() => {
          try {
            document.removeEventListener("pointerdown", onDown, true);
            document.removeEventListener("pointermove", onMove);
            document.removeEventListener("pointerup", onUp);
            document.removeEventListener("pointercancel", onUp);
          } catch {
            /* noop */
          }
        });
      };

      return Object.freeze({ attach });
    })();

    const attach = () => {
      Drag.attach();
    };

    return Object.freeze({ render, attach });
  })();

  /* =========================
     Calendar View
  ========================= */
  const Calendar = (() => {
    const getMonthParts = (ts) => {
      const d = new Date(ts);
      return { year: d.getFullYear(), month: d.getMonth() }; // month 0-11
    };

    const monthLabel = (year, month) => {
      try {
        const fmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "long" });
        return fmt.format(new Date(year, month, 1));
      } catch {
        return `${year}-${String(month + 1).padStart(2, "0")}`;
      }
    };

    const daysInMonth = (year, month) => new Date(year, month + 1, 0).getDate();
    const firstWeekday = (year, month) => new Date(year, month, 1).getDay(); // 0 Sun

    const render = () => {
      const grid = El.calendarGrid();
      const title = El.calendarTitle();
      if (!grid || !title) return;

      const { year, month } = getMonthParts(State.calendar.monthAnchor);
      title.textContent = monthLabel(year, month);

      grid.textContent = "";

      // gather tasks due by day (respect filters/search)
      const derived = Derive.apply();
      const tasks = derived.tasks;

      const byDay = new Map();
      for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        if (!isNum(t.dueAt)) continue;
        const d = new Date(t.dueAt);
        if (d.getFullYear() !== year || d.getMonth() !== month) continue;
        const day = d.getDate();
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(t);
      }

      const totalDays = daysInMonth(year, month);
      const startW = firstWeekday(year, month);

      // pad leading blanks
      const cells = [];
      for (let i = 0; i < startW; i++) cells.push(null);
      for (let day = 1; day <= totalDays; day++) cells.push(day);
      while (cells.length % 7 !== 0) cells.push(null);

      for (let i = 0; i < cells.length; i++) {
        const day = cells[i];
        const cell = document.createElement("section");
        cell.setAttribute("role", "gridcell");
        cell.tabIndex = -1;
        cell.style.padding = "12px";
        cell.style.display = "grid";
        cell.style.gap = "8px";
        cell.style.minHeight = "120px";
        cell.dataset.action = "calendar:cell";
        cell.dataset.day = day == null ? "" : String(day);

        const head = document.createElement("div");
        head.style.display = "flex";
        head.style.alignItems = "center";
        head.style.justifyContent = "space-between";
        head.style.gap = "8px";

        const label = document.createElement("div");
        label.style.fontFamily = "var(--app-font-mono)";
        label.style.opacity = day == null ? "0.45" : "0.92";
        label.textContent = day == null ? "" : String(day);

        const badge = document.createElement("span");
        badge.className = "pill";
        const items = day == null ? [] : byDay.get(day) || [];
        badge.textContent = day == null ? "" : items.length ? `${items.length}` : "—";
        badge.style.opacity = day == null ? "0.35" : items.length ? "1" : "0.55";

        head.appendChild(label);
        head.appendChild(badge);

        cell.appendChild(head);

        const list = document.createElement("div");
        list.style.display = "grid";
        list.style.gap = "8px";
        list.style.alignContent = "start";

        if (day != null && items.length) {
          items.sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
          for (let j = 0; j < Math.min(4, items.length); j++) {
            const t = items[j];
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "ghost-btn";
            btn.style.justifyContent = "flex-start";
            btn.style.minHeight = "36px";
            btn.style.paddingInline = "10px";
            btn.style.borderRadius = "14px";
            btn.dataset.action = "task:open";
            btn.dataset.taskId = t.id;
            btn.setAttribute("aria-label", `Open task: ${t.title}`);

            const text = document.createElement("div");
            text.style.minWidth = "0";
            text.style.overflow = "hidden";
            text.style.textOverflow = "ellipsis";
            text.style.whiteSpace = "nowrap";
            text.textContent = t.title;

            btn.appendChild(text);
            list.appendChild(btn);
          }

          if (items.length > 4) {
            const more = document.createElement("div");
            more.className = "muted";
            more.textContent = `+${items.length - 4} more…`;
            list.appendChild(more);
          }
        } else if (day != null) {
          const empty = document.createElement("div");
          empty.className = "muted";
          empty.textContent = "No due items";
          empty.style.opacity = "0.65";
          list.appendChild(empty);
        }

        cell.appendChild(list);

        // highlight today
        const today = new Date();
        if (day != null && today.getFullYear() === year && today.getMonth() === month && today.getDate() === day) {
          cell.style.boxShadow = "0 0 0 2px color-mix(in oklch, var(--color-accent) 26%, transparent) inset, var(--shadow-md)";
        }

        grid.appendChild(cell);
      }
    };

    const prevMonth = () => {
      const d = new Date(State.calendar.monthAnchor);
      d.setMonth(d.getMonth() - 1);
      State.calendar.monthAnchor = d.getTime();
      render();
    };

    const nextMonth = () => {
      const d = new Date(State.calendar.monthAnchor);
      d.setMonth(d.getMonth() + 1);
      State.calendar.monthAnchor = d.getTime();
      render();
    };

    const today = () => {
      State.calendar.monthAnchor = unixNow();
      render();
    };

    return Object.freeze({ render, prevMonth, nextMonth, today });
  })();

  /* =========================
     Insights Dashboard (Canvas)
  ========================= */
  const Insights = (() => {
    const getRangeDays = () => {
      const r = State.insights.range;
      if (r === "7d") return 7;
      if (r === "90d") return 90;
      return 30;
    };

    const computeSeries = () => {
      const T = Tasks();
      if (!T) return null;

      const days = getRangeDays();
      const end = unixNow();
      const start = end - days * 86400000;

      // build buckets by day key (local timezone is per task; normalize to local machine for insights)
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const buckets = new Map();

      for (let i = 0; i < days; i++) {
        const ts = start + i * 86400000;
        buckets.set(toISODateKey(ts, tz), { dayKey: toISODateKey(ts, tz), created: 0, done: 0, total: 0 });
      }

      const ids = T.getSortedIds();
      for (let i = 0; i < ids.length; i++) {
        const t = T.getTask(ids[i]);
        if (!t) continue;
        if (t.deletedAt) continue;

        if (isNum(t.createdAt) && t.createdAt >= start && t.createdAt <= end) {
          const k = toISODateKey(t.createdAt, tz);
          const b = buckets.get(k);
          if (b) b.created++;
        }

        if (t.status === "done" && isNum(t.updatedAt) && t.updatedAt >= start && t.updatedAt <= end) {
          const k = toISODateKey(t.updatedAt, tz);
          const b = buckets.get(k);
          if (b) b.done++;
        }

        if (isNum(t.updatedAt) && t.updatedAt >= start && t.updatedAt <= end) {
          const k = toISODateKey(t.updatedAt, tz);
          const b = buckets.get(k);
          if (b) b.total++;
        }
      }

      const series = Array.from(buckets.values());
      return { series, days, start, end };
    };

    const draw = () => {
      const canvas = El.insightsCanvas();
      const legend = El.insightsLegend();
      const metrics = El.insightsMetrics();
      if (!canvas || !legend || !metrics) return;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // responsive sizing (no forced reflow loops)
      const rect = canvas.getBoundingClientRect();
      const dpr = clamp(g.devicePixelRatio || 1, 1, 2);
      const w = Math.max(640, Math.round(rect.width));
      const h = Math.max(380, Math.round(rect.height || 560));
      const pxW = Math.round(w * dpr);
      const pxH = Math.round(h * dpr);

      const key = `${pxW}x${pxH}:${State.insights.range}:${State.searchQuery}:${State.filter.status}:${State.filter.priority}:${State.filter.labels}:${State.filter.due}`;
      if (State.insights.lastDrawKey === key) {
        // Still update metrics/legend lightly because tasks might have changed without a key change; but avoid heavy redraw if possible.
      }

      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // palette from CSS vars (computed once)
      const cs = getComputedStyle(ROOT);
      const grid = cs.getPropertyValue("--viz-grid") || "rgba(255,255,255,0.12)";
      const axis = cs.getPropertyValue("--viz-axis") || "rgba(255,255,255,0.55)";
      const stroke = cs.getPropertyValue("--viz-stroke") || "rgba(120,180,255,0.8)";
      const fill = cs.getPropertyValue("--viz-fill") || "rgba(120,180,255,0.16)";

      const data = computeSeries();
      if (!data) return;
      const series = data.series;

      // compute max
      let maxV = 1;
      let totalDone = 0;
      let totalCreated = 0;
      let totalTouched = 0;

      for (let i = 0; i < series.length; i++) {
        const s = series[i];
        maxV = Math.max(maxV, s.done, s.created, s.total);
        totalDone += s.done;
        totalCreated += s.created;
        totalTouched += s.total;
      }

      // layout
      const padL = 54;
      const padR = 18;
      const padT = 24;
      const padB = 36;

      const chartW = w - padL - padR;
      const chartH = h - padT - padB;

      // grid lines
      ctx.save();
      ctx.strokeStyle = grid.trim();
      ctx.lineWidth = 1;
      ctx.globalAlpha = 1;

      const lines = 4;
      for (let i = 0; i <= lines; i++) {
        const y = padT + (chartH * i) / lines;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + chartW, y);
        ctx.stroke();
      }
      ctx.restore();

      // axes labels
      ctx.save();
      ctx.fillStyle = axis.trim();
      ctx.font = "12px var(--app-font-mono)";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (let i = 0; i <= lines; i++) {
        const v = Math.round((maxV * (lines - i)) / lines);
        const y = padT + (chartH * i) / lines;
        ctx.fillText(String(v), padL - 10, y);
      }
      ctx.restore();

      // draw done line + fill
      const n = series.length;
      const stepX = chartW / Math.max(1, n - 1);

      const toY = (v) => padT + chartH - (v / maxV) * chartH;
      const toX = (i) => padL + i * stepX;

      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = toX(i);
        const y = toY(series[i].done);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      // fill under
      ctx.lineTo(toX(n - 1), padT + chartH);
      ctx.lineTo(toX(0), padT + chartH);
      ctx.closePath();
      ctx.fillStyle = fill.trim();
      ctx.fill();
      ctx.restore();

      // stroke line
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = toX(i);
        const y = toY(series[i].done);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = stroke.trim();
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.stroke();
      ctx.restore();

      // bar chart for created (subtle)
      ctx.save();
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = axis.trim();
      const barW = Math.max(2, Math.min(10, stepX * 0.4));
      for (let i = 0; i < n; i++) {
        const v = series[i].created;
        if (!v) continue;
        const x = toX(i) - barW / 2;
        const y = toY(v);
        const hh = padT + chartH - y;
        ctx.fillRect(x, y, barW, hh);
      }
      ctx.restore();

      // x-axis labels (sparse)
      ctx.save();
      ctx.fillStyle = axis.trim();
      ctx.font = "11px var(--app-font-mono)";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";

      const stride = n <= 14 ? 2 : n <= 40 ? 5 : 10;
      for (let i = 0; i < n; i += stride) {
        const k = series[i].dayKey;
        const label = k.slice(5); // MM-DD
        ctx.fillText(label, toX(i), padT + chartH + 10);
      }
      ctx.restore();

      // legend
      legend.textContent = "";
      const mkLegend = (name, hint) => {
        const pill = document.createElement("span");
        pill.className = "pill";
        pill.textContent = `${name} • ${hint}`;
        legend.appendChild(pill);
      };
      mkLegend("Done", `${totalDone} total`);
      mkLegend("Created", `${totalCreated} total`);
      mkLegend("Touched", `${totalTouched} updates`);

      // metrics cards
      metrics.textContent = "";
      const mkMetric = (title, value, sub) => {
        const box = document.createElement("div");
        const h2 = document.createElement("div");
        h2.className = "h3";
        h2.textContent = title;
        const v = document.createElement("div");
        v.style.fontSize = "1.5rem";
        v.style.fontWeight = "var(--app-font-weight-bold)";
        v.style.letterSpacing = "var(--app-letter-tight)";
        v.textContent = value;
        const p = document.createElement("div");
        p.className = "muted";
        p.textContent = sub;
        box.appendChild(h2);
        box.appendChild(v);
        box.appendChild(p);
        metrics.appendChild(box);
      };

      mkMetric("Completion", String(totalDone), `${getRangeDays()} day window`);
      mkMetric("Creation", String(totalCreated), "New tasks created");
      const pct = totalCreated ? Math.round((totalDone / Math.max(1, totalCreated)) * 100) : 0;
      mkMetric("Velocity", `${pct}%`, "Done vs Created");

      State.insights.lastDrawKey = key;
    };

    const scheduleDraw = throttleRAF(() => {
      draw();
    });

    const setRange = (r) => {
      State.insights.range = r === "7d" || r === "90d" ? r : "30d";
      scheduleDraw();
    };

    const attach = () => {
      // motion-aware sampling: redraw on animation frames only when visible and in insights view
      const tick = () => {
        if (State.view !== "insights") return;
        scheduleDraw();
      };

      const m = Motion();
      if (m && isFn(m.frame) && isFn(m.frame.after)) {
        // use a ticker to draw at low rate (every ~500ms) to avoid heavy continuous rendering
        let last = 0;
        const stop = m.frame && m.frame.nextFrame
          ? m.frame.nextFrame
          : null;

        const cancel = m.frame && m.frame.after
          ? m.frame.after
          : null;

        // Use MotionEngine's internal RAF scheduling if possible
        if (m && isFn(m.tween) && isFn(m.frame.write)) {
          // Custom ticker via MotionEngine (safe)
          const stopTicker = m.cancelAll
            ? null
            : null;

          // We'll use window RAF throttle (simple and safe)
          const rafLoop = () => {
            if (State.destroyed) return;
            if (State.view === "insights") {
              const t = now();
              if (t - last > 520) {
                last = t;
                scheduleDraw();
              }
            }
            requestAnimationFrame(rafLoop);
          };
          requestAnimationFrame(rafLoop);
        } else {
          // fallback
          const rafLoop = () => {
            if (State.destroyed) return;
            tick();
            requestAnimationFrame(rafLoop);
          };
          requestAnimationFrame(rafLoop);
        }
      } else {
        const onVis = safe(() => {
          if (document.visibilityState === "visible" && State.view === "insights") scheduleDraw();
        });
        document.addEventListener("visibilitychange", onVis, { passive: true });
        State.cleanupFns.push(() => {
          try {
            document.removeEventListener("visibilitychange", onVis);
          } catch {
            /* noop */
          }
        });
      }

      // draw once
      scheduleDraw();
    };

    return Object.freeze({ attach, scheduleDraw, setRange });
  })();

  /* =========================
     Command Palette
  ========================= */
  const Command = (() => {
    const buildItems = () => {
      const items = [];

      const add = (id, title, subtitle, kbd, run) => {
        items.push({ id, title, subtitle, kbd, run });
      };

      add("new_task", "New task", "Create a new task", "N", async () => Actions.createTask());
      add("focus_mode", "Toggle focus mode", "Hide distractions", "F", async () => Actions.toggleFocus());
      add("bulk_mode", "Toggle bulk mode", "Select multiple tasks", "B", async () => Actions.toggleBulk());
      add("view_tasks", "Go to Tasks", "List view", "G T", async () => Actions.switchView("tasks"));
      add("view_kanban", "Go to Kanban", "Board view", "G K", async () => Actions.switchView("kanban"));
      add("view_calendar", "Go to Calendar", "Due date grid", "G C", async () => Actions.switchView("calendar"));
      add("view_insights", "Go to Insights", "Dashboard", "G I", async () => Actions.switchView("insights"));
      add("view_settings", "Go to Settings", "Preferences", "G S", async () => Actions.switchView("settings"));

      add("theme_toggle", "Toggle light/dark", "Switch theme mode", "Alt+M", async () => Prefs.toggleMode());
      add("contrast_toggle", "Toggle high contrast", "AAA contrast", "Alt+C", async () => Prefs.toggleContrast());
      add("motion_toggle", "Toggle reduced motion", "Respect reduced-motion", "Alt+R", async () => Prefs.toggleMotion());

      add("data_export", "Export data", "Copy or download JSON", "", async () => Actions.openDataModal("export"));
      add("data_import", "Import data", "Merge or replace from JSON", "", async () => Actions.openDataModal("import"));
      add("data_reset", "Reset database", "Soft reset with backups", "", async () => Actions.resetData());

      add("undo", "Undo", "Revert last change", "Ctrl/Cmd+Z", async () => Actions.undo());
      add("redo", "Redo", "Re-apply last undone change", "Ctrl/Cmd+Shift+Z", async () => Actions.redo());

      return items;
    };

    const open = () => {
      State.command.open = true;
      State.command.items = buildItems();
      State.command.activeIndex = 0;
      State.command.query = "";

      const overlay = El.commandOverlay();
      if (overlay) overlay.hidden = false;

      const input = El.commandInput();
      if (input) {
        input.value = "";
        requestAnimationFrame(() => {
          try {
            input.focus({ preventScroll: true });
          } catch {
            /* noop */
          }
        });
      }

      render();
      announce("Command palette opened.");
    };

    const close = () => {
      State.command.open = false;
      const overlay = El.commandOverlay();
      if (overlay) overlay.hidden = true;
      announce("Command palette closed.");
    };

    const render = () => {
      const host = El.commandResults();
      if (!host) return;
      host.textContent = "";

      const q = String(State.command.query || "").trim();
      const items = State.command.items.slice(0);

      let view = items;
      if (q) {
        const scored = [];
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const s = Fuzzy.score(`${it.title} ${it.subtitle}`, q);
          if (s === -Infinity) continue;
          scored.push({ it, s });
        }
        scored.sort((a, b) => b.s - a.s);
        view = scored.map((x) => x.it);
      }

      if (!view.length) {
        const empty = document.createElement("div");
        empty.className = "muted";
        empty.textContent = "No commands found.";
        host.appendChild(empty);
        return;
      }

      State.command.activeIndex = clamp(State.command.activeIndex, 0, view.length - 1);

      const tpl = El.tplCommandItem();

      for (let i = 0; i < view.length; i++) {
        const it = view[i];
        const node = tpl && tpl.content && tpl.content.firstElementChild ? tpl.content.firstElementChild.cloneNode(true) : document.createElement("div");
        if (!node.classList.contains("command-item")) node.className = "command-item";
        node.dataset.commandId = it.id;
        node.setAttribute("role", "option");
        node.setAttribute("aria-selected", i === State.command.activeIndex ? "true" : "false");
        node.dataset.action = "command:execute";
        node.dataset.commandId = it.id;

        const t = node.querySelector('[data-slot="title"]') || node.querySelector(".command-item-title");
        if (t) t.textContent = it.title;

        const sub = node.querySelector('[data-slot="subtitle"]') || node.querySelector(".command-item-sub");
        if (sub) sub.textContent = it.subtitle;

        const k = node.querySelector('[data-slot="kbd"]') || node.querySelector(".command-item-kbd");
        if (k) k.textContent = it.kbd || "";

        host.appendChild(node);
      }
    };

    const setQuery = (q) => {
      State.command.query = String(q || "");
      State.command.activeIndex = 0;
      render();
    };

    const moveActive = (dir) => {
      const host = El.commandResults();
      if (!host) return;

      const items = host.querySelectorAll(".command-item");
      if (!items || !items.length) return;

      const max = items.length - 1;
      State.command.activeIndex = clamp(State.command.activeIndex + dir, 0, max);

      for (let i = 0; i < items.length; i++) {
        items[i].setAttribute("aria-selected", i === State.command.activeIndex ? "true" : "false");
      }

      const active = items[State.command.activeIndex];
      if (active && active.scrollIntoView) {
        try {
          active.scrollIntoView({ block: "nearest" });
        } catch {
          /* noop */
        }
      }
    };

    const executeById = async (id) => {
      const items = State.command.items;
      const it = items.find((x) => x.id === id) || null;
      if (!it) return false;
      close();
      try {
        await it.run();
      } catch (e) {
        Toasts.push("warning", "Command failed", "The command could not be executed.", normalizeError(e));
      }
      return true;
    };

    const executeActive = async () => {
      const host = El.commandResults();
      if (!host) return false;
      const items = host.querySelectorAll(".command-item");
      if (!items || !items.length) return false;
      const active = items[State.command.activeIndex];
      if (!active) return false;
      const id = active.dataset.commandId;
      return executeById(id);
    };

    return Object.freeze({ open, close, render, setQuery, moveActive, executeById, executeActive });
  })();

  /* =========================
     Data Modal (Export/Import)
  ========================= */
  const DataModal = (() => {
    const open = async (mode) => {
      State.dataModal.open = true;
      State.dataModal.mode = mode === "import" ? "import" : "export";

      const overlay = El.dataOverlay();
      if (overlay) overlay.hidden = false;

      const title = El.dataModalTitle();
      if (title) title.textContent = State.dataModal.mode === "import" ? "Import" : "Export";

      const ta = El.dataTextarea();
      if (ta) ta.value = "";

      if (State.dataModal.mode === "export") {
        const S = Storage();
        if (S && isFn(S.exportJSONString)) {
          const json = await S.exportJSONString({ includeBackup: false, pretty: true });
          if (ta) ta.value = json;
        }
      }

      requestAnimationFrame(() => {
        try {
          ta?.focus?.({ preventScroll: true });
        } catch {
          /* noop */
        }
      });
    };

    const close = () => {
      State.dataModal.open = false;
      const overlay = El.dataOverlay();
      if (overlay) overlay.hidden = true;
    };

    const fillExport = async () => {
      const ta = El.dataTextarea();
      if (!ta) return;
      const S = Storage();
      if (!S || !isFn(S.exportJSONString)) return;
      const json = await S.exportJSONString({ includeBackup: false, pretty: true });
      ta.value = json;
      Toasts.push("success", "Export ready", "Data export populated.", null);
    };

    const download = () => {
      const ta = El.dataTextarea();
      if (!ta) return;
      const text = String(ta.value || "");
      const blob = new Blob([text], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `elite_tasks_export_${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
          if (a.parentNode) a.parentNode.removeChild(a);
        } catch {
          /* noop */
        }
      }, 0);
      Toasts.push("success", "Downloaded", "Export JSON downloaded.", null);
    };

    const importFromTextarea = async () => {
      const ta = El.dataTextarea();
      const S = Storage();
      if (!ta || !S || !isFn(S.importData)) return;

      const mode = El.importMode() ? El.importMode().value : "merge";
      const validate = El.importValidate() ? El.importValidate().value : "strict";

      const payload = String(ta.value || "");
      const r = await S.importData(payload, { mode, validate, snapshot: true });
      if (!r || !r.ok) {
        Toasts.push("warning", "Import failed", (r && r.error && r.error.message) || "Could not import data.", r && r.error);
        return;
      }

      // reload task cache via TaskEngine
      const T = Tasks();
      if (T && isFn(T.init)) {
        // TaskEngine is already initialized; it listens to storage changes.
      }

      Toasts.push("success", "Import complete", `Imported ${r.imported}, updated ${r.updated}, skipped ${r.skipped}.`, { errors: r.errors });
      close();
    };

    return Object.freeze({ open, close, fillExport, importFromTextarea, download });
  })();

  /* =========================
     Actions (wired via data-action)
  ========================= */
  const Actions = (() => {
    const switchView = async (view) => {
      const v = String(view || "tasks");
      if (State.view === v) return;

      const from = State.view;
      State.view = v;

      // toggle hidden
      const map = {
        tasks: El.viewTasks(),
        kanban: El.viewKanban(),
        calendar: El.viewCalendar(),
        insights: El.viewInsights(),
        settings: El.viewSettings(),
      };

      for (const k in map) {
        const el = map[k];
        if (!el) continue;
        el.hidden = k !== v;
      }

      // nav active state
      try {
        const navItems = document.querySelectorAll(".nav-item");
        for (let i = 0; i < navItems.length; i++) {
          const it = navItems[i];
          const vv = it.dataset.view;
          if (!vv) continue;
          const active = vv === v;
          it.classList.toggle("is-active", active);
          if (active) it.setAttribute("aria-current", "page");
          else it.removeAttribute("aria-current");
        }
      } catch {
        /* noop */
      }

      // motion transition between views
      const m = Motion();
      if (m && isFn(m.transitionView) && !m.isReducedMotion()) {
        try {
          await m.transitionView(v, {});
        } catch {
          // fallback: ignore
        }
      }

      // render view-specific
      if (v === "tasks") VirtualList.render();
      if (v === "kanban") Kanban.render();
      if (v === "calendar") Calendar.render();
      if (v === "insights") Insights.scheduleDraw();

      announce(`Switched to ${v} view.`);
    };

    const toggleSidebar = () => {
      // mobile off-canvas uses data-sidebar="open"
      const isMobile = matchMedia("(max-width: 860px)").matches;
      if (isMobile) {
        State.sidebarOpen = !State.sidebarOpen;
        setRootAttr("data-sidebar", State.sidebarOpen ? "open" : "closed");
        const btn = El.navToggle();
        if (btn) btn.setAttribute("aria-expanded", State.sidebarOpen ? "true" : "false");
        return;
      }

      // desktop collapse/expand
      State.sidebarCollapsed = !State.sidebarCollapsed;
      setRootAttr("data-sidebar", State.sidebarCollapsed ? "collapsed" : "open");
      const btn = El.navToggle();
      if (btn) btn.setAttribute("aria-expanded", State.sidebarCollapsed ? "false" : "true");
    };

    const toggleFocus = () => {
      State.focus = !State.focus;
      setRootAttr("data-focus", State.focus ? "on" : "off");
      setLS("app.focus", State.focus ? "on" : "off");
      announce(State.focus ? "Focus mode on." : "Focus mode off.");
    };

    const toggleBulk = () => {
      State.bulk = !State.bulk;
      setLS("app.bulk", State.bulk ? "on" : "off");
      if (!State.bulk) State.selected.clear();
      VirtualList.render();
      Kanban.render();
      announce(State.bulk ? "Bulk mode on." : "Bulk mode off.");
    };

    const createTask = async () => {
      const T = Tasks();
      if (!T || !isFn(T.createTask)) return;

      const res = await T.createTask({ title: "New task", description: "", status: "todo", priority: 1, labels: [] });
      if (!res || !res.ok) {
        Toasts.push("warning", "Create failed", (res && res.error && res.error.message) || "Could not create task.", res && res.error);
        return;
      }

      const t = res.task;
      History.pushCreate(t.id, t);

      // ensure tasks view, then scroll to it
      await switchView("tasks");
      DeriveAndRender();
      VirtualList.scrollToTask(t.id);
      VirtualList.focusCard(t.id);
      Detail.openTask(t.id);

      Toasts.push("success", "Created", "New task created.", null);
    };

    const openTask = (id) => {
      const tid = String(id || "");
      if (!tid) return;
      Detail.openTask(tid);
      // on mobile, ensure detail drawer open
      if (matchMedia("(max-width: 980px)").matches) {
        Detail.setOpen(true);
      }
    };

    const toggleDone = async (id) => {
      const T = Tasks();
      if (!T || !isFn(T.toggleDone)) return;
      const before = T.getTask(id);
      const r = await T.toggleDone(id);
      if (!r || !r.ok) {
        Toasts.push("warning", "Blocked", (r && r.error && r.error.message) || "Could not toggle done.", r && r.error);
        return;
      }
      const after = T.getTask(id);
      History.pushUpdate(id, before, after, "toggleDone");
      DeriveAndRender();
      if (State.activeTaskId === id) Detail.openTask(id);
    };

    const deleteTask = async (id) => {
      const T = Tasks();
      if (!T || !isFn(T.softDeleteTask)) return;
      const before = T.getTask(id);
      const r = await T.softDeleteTask(id);
      if (!r || !r.ok) {
        Toasts.push("warning", "Delete blocked", (r && r.error && r.error.message) || "Could not delete task.", r && r.error);
        return;
      }
      History.pushDelete(id, before);
      if (State.activeTaskId === id) Detail.close();
      DeriveAndRender();
      Toasts.push("success", "Deleted", "Task moved to soft delete.", null);
    };

    const duplicateTask = async (id) => {
      const T = Tasks();
      if (!T || !isFn(T.createTask)) return;
      const t = T.getTask(id);
      if (!t) return;

      const res = await T.createTask({
        title: `${t.title} (Copy)`,
        description: t.description,
        status: t.status,
        priority: t.priority,
        labels: t.labels,
        notes: t.notes,
        dueAt: t.dueAt,
        estimateMinutes: t.estimateMinutes,
      });

      if (!res || !res.ok) {
        Toasts.push("warning", "Duplicate failed", (res && res.error && res.error.message) || "Could not duplicate task.", res && res.error);
        return;
      }

      History.pushCreate(res.task.id, res.task);
      DeriveAndRender();
      VirtualList.scrollToTask(res.task.id);
      Toasts.push("success", "Duplicated", "Task duplicated.", null);
    };

    const undo = async () => {
      const r = await History.undo();
      if (!r || !r.ok) {
        if (r && r.empty) Toasts.push("info", "Nothing to undo", "No undo steps available.", null);
        else Toasts.push("warning", "Undo failed", (r && r.error && r.error.message) || "Undo failed.", r && r.error);
        return;
      }
      DeriveAndRender();
      Toasts.push("success", "Undone", "Last action reverted.", null);
    };

    const redo = async () => {
      const r = await History.redo();
      if (!r || !r.ok) {
        if (r && r.empty) Toasts.push("info", "Nothing to redo", "No redo steps available.", null);
        else Toasts.push("warning", "Redo failed", (r && r.error && r.error.message) || "Redo failed.", r && r.error);
        return;
      }
      DeriveAndRender();
      Toasts.push("success", "Redone", "Action re-applied.", null);
    };

    const openCommand = () => Command.open();
    const closeCommand = () => Command.close();

    const openDataModal = (mode) => DataModal.open(mode);
    const closeDataModal = () => DataModal.close();

    const exportToTextarea = () => DataModal.fillExport();
    const downloadExport = () => DataModal.download();
    const importFromTextarea = () => DataModal.importFromTextarea();

    const resetData = async () => {
      const S = Storage();
      if (!S || !isFn(S.reset)) return;
      const r = await S.reset({ hard: false, preserveBackup: true, reason: "ui:reset" });
      if (!r || !r.ok) {
        Toasts.push("warning", "Reset failed", (r && r.error && r.error.message) || "Could not reset storage.", r && r.error);
        return;
      }
      // TaskEngine listens to changes; force refresh render
      DeriveAndRender(true);
      Toasts.push("success", "Reset complete", "Local database reset completed.", null);
    };

    const applyFilters = () => {
      DeriveAndRender();
    };

    const setSort = (s) => {
      State.sort = String(s || "order");
      setLS("app.sort", State.sort);
      DeriveAndRender();
    };

    const setGroup = (g) => {
      State.group = String(g || "none");
      setLS("app.group", State.group);
      DeriveAndRender();
    };

    const setFilterValue = (key, value) => {
      State.filter[key] = String(value || "all");
      setLS(`app.filter.${key}`, State.filter[key]);
      DeriveAndRender();
    };

    const setSearch = (q) => {
      State.searchQuery = String(q || "");
      DeriveAndRender();
    };

    const selectToggle = (id) => {
      if (!State.bulk) return openTask(id);
      if (State.selected.has(id)) State.selected.delete(id);
      else State.selected.add(id);
      VirtualList.render();
      Kanban.render();
      announce(`${State.selected.size} selected.`);
    };

    const bulkDelete = async () => {
      if (!State.bulk || !State.selected.size) return;
      const ids = Array.from(State.selected);
      for (let i = 0; i < ids.length; i++) {
        await deleteTask(ids[i]);
      }
      State.selected.clear();
      DeriveAndRender();
    };

    const detailClose = () => Detail.close();

    const motionIntensity = (v) => {
      Prefs.setMotionIntensity(v);
      Toasts.push("info", "Motion updated", `Intensity set to ${Math.round(clamp(parseFloat(v), 0, 1) * 100)}%.`, null);
    };

    const insightsRange = (r) => {
      Insights.setRange(r);
      Toasts.push("info", "Range updated", `Insights range: ${r}`, null);
    };

    const calendarPrev = () => Calendar.prevMonth();
    const calendarNext = () => Calendar.nextMonth();
    const calendarToday = () => Calendar.today();

    return Object.freeze({
      switchView,
      toggleSidebar,
      toggleFocus,
      toggleBulk,
      createTask,
      openTask,
      toggleDone,
      deleteTask,
      duplicateTask,
      undo,
      redo,
      openCommand,
      closeCommand,
      openDataModal,
      closeDataModal,
      exportToTextarea,
      downloadExport,
      importFromTextarea,
      resetData,
      applyFilters,
      setSort,
      setGroup,
      setFilterValue,
      setSearch,
      selectToggle,
      bulkDelete,
      detailClose,
      motionIntensity,
      insightsRange,
      calendarPrev,
      calendarNext,
      calendarToday,
    });
  })();

  /* =========================
     Derive + Render Orchestration
  ========================= */
  const DeriveAndRender = (force) => {
    const derived = Derive.apply();
    State.filteredIds = derived.ids;
    State.filteredTasks = derived.tasks;

    // Keep selection valid
    if (State.selected.size) {
      const keep = new Set(State.filteredIds);
      const nextSel = new Set();
      for (const id of State.selected) {
        if (keep.has(id)) nextSel.add(id);
      }
      State.selected = nextSel;
    }

    if (State.view === "tasks") VirtualList.render();
    if (State.view === "kanban") Kanban.render();
    if (State.view === "calendar") Calendar.render();
    if (State.view === "insights") Insights.scheduleDraw();

    // tasks empty / subtitle handled by VirtualList
  };

  /* =========================
     Delegated Event Handling
  ========================= */
  const Events = (() => {
    const actionFrom = (target) => {
      if (!target || target.nodeType !== 1) return null;
      // Prefer data-action attribute
      const el = target.closest ? target.closest("[data-action]") : null;
      if (!el) return null;
      const act = el.dataset.action;
      if (!act) return null;
      return { el, act };
    };

    const handleAction = safe(async (e, el, act) => {
      const T = Tasks();

      // global prevent if disabled
      if (el && (el.disabled || el.getAttribute("aria-disabled") === "true")) return;

      // map actions
      if (act === "nav:toggle") return Actions.toggleSidebar();

      if (act === "view:switch") return Actions.switchView(el.dataset.view);

      if (act === "task:create") return Actions.createTask();

      if (act === "task:open") {
        const id = el.dataset.taskId || el.closest(".task-card")?.dataset?.taskId;
        if (id) return Actions.openTask(id);
      }

      if (act === "task:toggleDone") {
        const id = el.closest(".task-card")?.dataset?.taskId || el.dataset.taskId;
        if (id) return Actions.toggleDone(id);
      }

      if (act === "task:more") {
        const id = el.closest(".task-card")?.dataset?.taskId || el.dataset.taskId;
        if (!id) return;
        // minimal: toggle bulk selection if bulk, else open detail
        return Actions.selectToggle(id);
      }

      if (act === "detail:close") return Actions.detailClose();
      if (act === "task:delete") {
        const id = State.activeTaskId;
        if (id) return Actions.deleteTask(id);
      }
      if (act === "task:duplicate") {
        const id = State.activeTaskId;
        if (id) return Actions.duplicateTask(id);
      }
      if (act === "task:save") return Detail.saveNow();

      if (act === "filters:reset") {
        State.filter = { status: "all", priority: "all", labels: "", due: "all" };
        setLS("app.filter.status", "all");
        setLS("app.filter.priority", "all");
        setLS("app.filter.labels", "");
        setLS("app.filter.due", "all");

        const fs = El.filterStatus();
        const fp = El.filterPriority();
        const fl = El.filterLabels();
        const fd = El.filterDue();
        if (fs) fs.value = "all";
        if (fp) fp.value = "all";
        if (fl) fl.value = "";
        if (fd) fd.value = "all";

        DeriveAndRender();
        Toasts.push("success", "Filters reset", "Filters cleared.", null);
        return;
      }

      if (act === "focus:toggle") return Actions.toggleFocus();
      if (act === "bulk:toggle") return Actions.toggleBulk();

      if (act === "undo") return Actions.undo();
      if (act === "redo") return Actions.redo();

      if (act === "mode:toggle") return Prefs.toggleMode();
      if (act === "contrast:toggle") return Prefs.toggleContrast();
      if (act === "motion:toggle") return Prefs.toggleMotion();

      if (act === "theme:set") {
        const v = el.value || el.dataset.value;
        return Prefs.applyTheme(v);
      }

      if (act === "motion:intensity") {
        const v = el.value;
        return Actions.motionIntensity(v);
      }

      if (act === "sort:set") {
        const v = el.value;
        return Actions.setSort(v);
      }

      if (act === "group:set") {
        const v = el.value;
        return Actions.setGroup(v);
      }

      if (act === "filters:set") {
        const filterKey = el.dataset.filter;
        if (filterKey) return Actions.setFilterValue(filterKey, el.value);
      }

      if (act === "filters:labels") return Actions.setFilterValue("labels", el.value);

      if (act === "search:input") return Actions.setSearch(el.value);

      if (act === "command:open") return Actions.openCommand();
      if (act === "command:close") return Actions.closeCommand();
      if (act === "command:input") return Command.setQuery(el.value);
      if (act === "command:execute") return Command.executeById(el.dataset.commandId);

      if (act === "data:export") return Actions.openDataModal("export");
      if (act === "data:import") return Actions.openDataModal("import");
      if (act === "data:reset") return Actions.resetData();
      if (act === "data:close") return Actions.closeDataModal();
      if (act === "data:exportToTextarea") return Actions.exportToTextarea();
      if (act === "data:download") return Actions.downloadExport();
      if (act === "data:importFromTextarea") return Actions.importFromTextarea();

      if (act === "toast:dismiss") return Toasts.dismiss(el.dataset.toastId);

      if (act === "calendar:prev") return Actions.calendarPrev();
      if (act === "calendar:next") return Actions.calendarNext();
      if (act === "calendar:today") return Actions.calendarToday();

      if (act === "insights:range") return Actions.insightsRange(el.dataset.range);
      if (act === "insights:refresh") return Insights.scheduleDraw();

      if (act === "subtask:add") {
        const id = State.activeTaskId;
        if (!id || !T) return;
        const r = await T.addSubtask(id, { title: "New subtask", status: "todo" });
        if (!r || !r.ok) {
          Toasts.push("warning", "Subtask blocked", (r && r.error && r.error.message) || "Could not add subtask.", r && r.error);
          return;
        }
        Detail.openTask(id);
        DeriveAndRender();
        return;
      }

      if (act === "subtask:toggle") {
        const taskId = State.activeTaskId;
        const row = el.closest(".subtask-row");
        if (!taskId || !row || !T) return;
        const sid = row.dataset.subtaskId;
        const parent = row.dataset.parentSubtaskId || null;

        const task = T.getTask(taskId);
        if (!task) return;

        // find subtask current status (depth 1 or 2)
        const find = (subs, parentId) => {
          if (!isArr(subs)) return null;
          for (let i = 0; i < subs.length; i++) {
            const s = subs[i];
            if (!s) continue;
            if (!parentId && s.id === sid) return { s, parentId: null };
            if (parentId && s.id === parentId && isArr(s.subtasks)) {
              for (let j = 0; j < s.subtasks.length; j++) {
                const c = s.subtasks[j];
                if (c && c.id === sid) return { s: c, parentId };
              }
            }
          }
          return null;
        };

        const found = parent ? find(task.subtasks, parent) : find(task.subtasks, null);
        if (!found) return;

        const nextStatus = found.s.status === "done" ? "todo" : "done";
        const before = task;

        const r = await T.updateSubtask(taskId, sid, { status: nextStatus }, { parentSubtaskId: parent });
        if (!r || !r.ok) {
          Toasts.push("warning", "Subtask blocked", (r && r.error && r.error.message) || "Could not toggle subtask.", r && r.error);
          return;
        }

        History.pushUpdate(taskId, before, T.getTask(taskId), "subtask:toggle");
        Detail.openTask(taskId);
        DeriveAndRender();
        return;
      }

      if (act === "subtask:edit") {
        // inline edit on input blur/enter handled by input events; here we debounce commit
        Detail.commitDebounced();
        return;
      }

      if (act === "subtask:remove") {
        const taskId = State.activeTaskId;
        const row = el.closest(".subtask-row");
        if (!taskId || !row || !T) return;
        const sid = row.dataset.subtaskId;
        const parent = row.dataset.parentSubtaskId || null;
        const before = T.getTask(taskId);
        const r = await T.softDeleteSubtask(taskId, sid, { parentSubtaskId: parent });
        if (!r || !r.ok) {
          Toasts.push("warning", "Subtask blocked", (r && r.error && r.error.message) || "Could not remove subtask.", r && r.error);
          return;
        }
        History.pushUpdate(taskId, before, T.getTask(taskId), "subtask:remove");
        Detail.openTask(taskId);
        DeriveAndRender();
        return;
      }

      if (act === "dependency:add") {
        // prompt-based add (no blocking UI)
        const taskId = State.activeTaskId;
        if (!taskId || !T) return;
        const input = prompt("Add dependency task id:");
        if (!input) return;
        const depId = String(input).trim();
        if (!depId) return;

        const before = T.getTask(taskId);
        const current = before && isArr(before.dependencies) ? before.dependencies.slice(0) : [];
        current.push(depId);

        const r = await T.updateTask(taskId, { dependencies: current });
        if (!r || !r.ok) {
          Toasts.push("warning", "Dependency blocked", (r && r.error && r.error.message) || "Could not add dependency.", r && r.error);
          return;
        }

        History.pushUpdate(taskId, before, T.getTask(taskId), "dependency:add");
        Detail.openTask(taskId);
        DeriveAndRender();
        return;
      }

      if (act === "dependency:open") {
        const depId = el.dataset.depId;
        if (depId) Actions.openTask(depId);
        return;
      }
    });

    const attach = () => {
      const onClick = safe((e) => {
        const a = actionFrom(e.target);
        if (!a) return;
        // allow default for selects/inputs
        handleAction(e, a.el, a.act);
      });

      const onInput = safe((e) => {
        const a = actionFrom(e.target);
        if (!a) return;
        if (a.act === "detail:edit") return Detail.commitDebounced();
        if (a.act === "filters:labels") return Actions.setFilterValue("labels", a.el.value);
        if (a.act === "search:input") return Actions.setSearch(a.el.value);
        if (a.act === "command:input") return Command.setQuery(a.el.value);
        if (a.act === "motion:intensity") return Actions.motionIntensity(a.el.value);
      });

      const onChange = safe((e) => {
        const a = actionFrom(e.target);
        if (!a) return;
        if (a.act === "filters:set") return Actions.setFilterValue(a.el.dataset.filter, a.el.value);
        if (a.act === "theme:set") return Prefs.applyTheme(a.el.value);
        if (a.act === "sort:set") return Actions.setSort(a.el.value);
        if (a.act === "group:set") return Actions.setGroup(a.el.value);
        if (a.act === "detail:edit") return Detail.commitDebounced();
      });

      document.addEventListener("click", onClick, { capture: true });
      document.addEventListener("input", onInput, { capture: true });
      document.addEventListener("change", onChange, { capture: true });

      State.cleanupFns.push(() => {
        try {
          document.removeEventListener("click", onClick, true);
          document.removeEventListener("input", onInput, true);
          document.removeEventListener("change", onChange, true);
        } catch {
          /* noop */
        }
      });

      // keyboard shortcuts
      const onKeyDown = safe(async (e) => {
        // command palette
        const meta = e.metaKey;
        const ctrl = e.ctrlKey;

        // Escape closes overlays/detail
        if (e.key === "Escape") {
          if (State.command.open) {
            e.preventDefault();
            Command.close();
            return;
          }
          if (State.dataModal.open) {
            e.preventDefault();
            DataModal.close();
            return;
          }
          if (State.detailOpen) {
            e.preventDefault();
            Detail.close();
            return;
          }
          return;
        }

        // Ctrl/Cmd+K or "/" focus search/command
        if ((ctrl || meta) && e.key.toLowerCase() === "k") {
          e.preventDefault();
          Command.open();
          return;
        }

        if (!ctrl && !meta && e.key === "/") {
          const t = e.target;
          if (t && t.nodeType === 1 && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
          e.preventDefault();
          const s = El.globalSearch();
          if (s) {
            s.focus();
            s.select?.();
          }
          return;
        }

        // Undo/redo
        if ((ctrl || meta) && e.key.toLowerCase() === "z") {
          e.preventDefault();
          if (e.shiftKey) return Actions.redo();
          return Actions.undo();
        }

        // New task
        if (!ctrl && !meta && !e.altKey && e.key.toLowerCase() === "n") {
          const t = e.target;
          if (t && t.nodeType === 1 && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
          e.preventDefault();
          return Actions.createTask();
        }

        // Focus / Bulk
        if (!ctrl && !meta && !e.altKey && e.key.toLowerCase() === "f") {
          const t = e.target;
          if (t && t.nodeType === 1 && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
          e.preventDefault();
          return Actions.toggleFocus();
        }

        if (!ctrl && !meta && !e.altKey && e.key.toLowerCase() === "b") {
          const t = e.target;
          if (t && t.nodeType === 1 && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
          e.preventDefault();
          return Actions.toggleBulk();
        }

        // Alt toggles
        if (e.altKey && e.key.toLowerCase() === "m") {
          e.preventDefault();
          return Prefs.toggleMode();
        }
        if (e.altKey && e.key.toLowerCase() === "c") {
          e.preventDefault();
          return Prefs.toggleContrast();
        }
        if (e.altKey && e.key.toLowerCase() === "r") {
          e.preventDefault();
          return Prefs.toggleMotion();
        }

        // Command palette nav
        if (State.command.open) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            return Command.moveActive(1);
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            return Command.moveActive(-1);
          }
          if (e.key === "Enter") {
            e.preventDefault();
            return Command.executeActive();
          }
        }
      });

      document.addEventListener("keydown", onKeyDown, { capture: true });
      State.cleanupFns.push(() => {
        try {
          document.removeEventListener("keydown", onKeyDown, true);
        } catch {
          /* noop */
        }
      });

      // list navigation + selection
      const onPointerDown = safe((e) => {
        const card = e.target && e.target.closest ? e.target.closest(".task-card[data-task-id]") : null;
        if (!card) return;
        if (card.dataset.kanban === "true") return; // Kanban has its own drag
        if (e.target && e.target.closest && e.target.closest("button, input, textarea, select")) return;

        const id = card.dataset.taskId;
        if (!id) return;

        // Bulk selection toggle on click
        if (State.bulk) {
          e.preventDefault?.();
          Actions.selectToggle(id);
        }
      });

      document.addEventListener("pointerdown", onPointerDown, { capture: true });
      State.cleanupFns.push(() => {
        try {
          document.removeEventListener("pointerdown", onPointerDown, true);
        } catch {
          /* noop */
        }
      });
    };

    return Object.freeze({ attach });
  })();

  /* =========================
     Storage Health UI
  ========================= */
  const HealthUI = (() => {
    const render = (health) => {
      const el = El.storageHealth();
      const ver = El.dbVersion();
      const backup = El.dbLastBackup();

      if (ver) {
        const s = health && health.version ? `Schema: v${health.version}` : "Schema: —";
        ver.textContent = s;
      }

      if (backup) {
        const t = health && health.lastBackupAt ? new Date(health.lastBackupAt).toLocaleString() : "—";
        backup.textContent = `Backup: ${t}`;
      }

      if (!el) return;

      const mode = health && health.mode ? health.mode : "unknown";
      const degraded = !!(health && health.degraded);
      const recovered = !!(health && health.recovered);
      const taskCount = health && isNum(health.taskCount) ? health.taskCount : 0;

      let msg = `Storage: ${mode.toUpperCase()} • Tasks: ${taskCount}`;
      if (degraded) msg += " • Degraded";
      if (recovered) msg += " • Recovered";

      el.textContent = msg;
    };

    const attach = () => {
      const S = Storage();
      if (!S || !isFn(S.on) || !isFn(S.getHealth)) return;

      render(S.getHealth());

      const off = S.on("health", safe((h) => render(h)));
      State.cleanupFns.push(off);
    };

    return Object.freeze({ attach });
  })();

  /* =========================
     Init / Destroy
  ========================= */
  const init = async (opts) => {
    if (State.inited || State.destroyed) return App.UIEngine;
    State.inited = true;

    // Preferences
    Prefs.hydrate();

    // Restore view/filter settings
    const v = getLS("app.view");
    if (v) State.view = v;

    const bulk = getLS("app.bulk");
    State.bulk = bulk === "on";

    const focus = getLS("app.focus");
    State.focus = focus === "on";
    setRootAttr("data-focus", State.focus ? "on" : "off");

    State.sort = getLS("app.sort") || State.sort;
    State.group = getLS("app.group") || State.group;

    State.filter.status = getLS("app.filter.status") || State.filter.status;
    State.filter.priority = getLS("app.filter.priority") || State.filter.priority;
    State.filter.labels = getLS("app.filter.labels") || State.filter.labels;
    State.filter.due = getLS("app.filter.due") || State.filter.due;

    // hydrate control values
    const fs = El.filterStatus();
    const fp = El.filterPriority();
    const fl = El.filterLabels();
    const fd = El.filterDue();
    if (fs) fs.value = State.filter.status;
    if (fp) fp.value = State.filter.priority;
    if (fl) fl.value = State.filter.labels;
    if (fd) fd.value = State.filter.due;

    const ss = El.sortSelect();
    const gs = El.groupSelect();
    if (ss) ss.value = State.sort;
    if (gs) gs.value = State.group;

    const themeSel = El.themeSelect();
    const settingsTheme = El.settingsTheme();
    const curTheme = getRootAttr("data-theme") || "neutral";
    if (themeSel) themeSel.value = curTheme;
    if (settingsTheme) settingsTheme.value = curTheme;

    const mi = El.motionIntensity();
    if (mi) mi.value = String(clamp(parseFloat(getRootAttr("data-motion-intensity") || "1"), 0, 1));

    // Ensure engines exist
    const S = Storage();
    const T = Tasks();
    const M = Motion();

    if (M && isFn(M.init)) M.init();

    if (S && isFn(S.init)) {
      // Storage likely already initialized in bootstrap, but safe.
      await S.init().catch(() => void 0);
    }

    if (T && isFn(T.init)) {
      // TaskEngine initialized in bootstrap, but safe.
      await T.init({ storage: S }).catch(() => void 0);
    }

    // Attach listeners
    Events.attach();
    Toasts.attachStorageToasts();
    HealthUI.attach();

    // Renderers
    VirtualList.attach();
    Kanban.attach();
    Insights.attach();

    // Listen for TaskEngine changes
    if (T && isFn(T.on)) {
      const off = T.on(
        "change",
        safe(() => {
          // When TaskEngine changes, re-derive and render
          DeriveAndRender();
          // keep detail in sync
          if (State.activeTaskId) {
            const t = T.getTask(State.activeTaskId);
            if (!t || t.deletedAt) {
              Detail.close();
            } else {
              Detail.openTask(State.activeTaskId);
            }
          }
        })
      );
      State.cleanupFns.push(off);

      const off2 = T.on(
        "validation",
        safe((p) => {
          if (!p || p.ok) return;
          Toasts.push("warning", "Validation", "Dependency validation detected issues.", p);
        })
      );
      State.cleanupFns.push(off2);
    }

    // Initial derive + render
    DeriveAndRender(true);

    // Set initial view
    await Actions.switchView(State.view);

    // Close overlays by default
    const cmd = El.commandOverlay();
    if (cmd) cmd.hidden = true;
    const dat = El.dataOverlay();
    if (dat) dat.hidden = true;

    // Sidebar state
    setRootAttr("data-sidebar", matchMedia("(max-width: 860px)").matches ? "closed" : "open");

    State.ready = true;
    return App.UIEngine;
  };

  const destroy = () => {
    if (State.destroyed) return;
    State.destroyed = true;

    // cleanup listeners
    const fns = State.cleanupFns.splice(0, State.cleanupFns.length);
    for (let i = 0; i < fns.length; i++) safe(fns[i])();

    // clear caches
    State.virtual.cache.clear();
    State.virtual.pool.length = 0;
    State.virtual.mountedIds.length = 0;

    State.selected.clear();
    State.ready = false;
  };

  /* =========================
     Public API
  ========================= */
  App.UIEngine = Object.freeze({
    __isUIEngine: true,
    init,
    destroy,
    isReady: () => !!State.ready,

    // Expose safe UI controls for bootstrap
    render: () => DeriveAndRender(true),
    openTask: (id) => Actions.openTask(id),
    switchView: (v) => Actions.switchView(v),

    // Expose toast for other engines
    toast: (variant, title, message, detail) => Toasts.push(variant, title, message, detail),

    // Expose command
    openCommand: () => Command.open(),

    // Debug
    _debug: Object.freeze({
      getState: () => ({
        view: State.view,
        searchQuery: State.searchQuery,
        filter: { ...State.filter },
        sort: State.sort,
        group: State.group,
        bulk: State.bulk,
        focus: State.focus,
        selectedCount: State.selected.size,
        activeTaskId: State.activeTaskId,
        virtual: { ...State.virtual, cacheSize: State.virtual.cache.size, poolSize: State.virtual.pool.length },
      }),
    }),
  });
})();