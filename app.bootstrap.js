/* app.bootstrap.js — Application Bootstrap
   - Global error safety (onerror, onunhandledrejection)
   - Safe async wrapper
   - Engine initialization order:
       1) StorageEngine
       2) TaskEngine
       3) MotionEngine
       4) UIEngine
   - Graceful degradation (storage memory mode, reduced motion)
   - No raw console errors exposed (errors routed to UIEngine toast + safe logging)
*/
(function () {
  "use strict";

  const g = window;
  const App = (g.App = g.App || {});
  if (App.__bootstrapped) return;
  App.__bootstrapped = true;

  /* =========================
     Safe Logging (no raw console errors to user)
  ========================= */
  const safeConsole = (() => {
    const can = typeof console !== "undefined" ? console : null;

    const log = (level, msg, detail) => {
      try {
        if (!can) return;
        const fn = can[level] || can.log;
        // Keep logs minimal; never throw
        fn.call(can, `[App] ${msg}`, detail || "");
      } catch {
        /* noop */
      }
    };

    return Object.freeze({
      info: (m, d) => log("info", m, d),
      warn: (m, d) => log("warn", m, d),
      error: (m, d) => log("error", m, d),
    });
  })();

  const normalizeError = (err) => {
    try {
      if (!err) return { name: "Error", message: "Unknown error" };
      if (typeof err === "string") return { name: "Error", message: err };
      const name = err.name ? String(err.name) : "Error";
      const message = err.message ? String(err.message) : "Unknown error";
      const stack = err.stack ? String(err.stack) : undefined;
      const code = err.code ? String(err.code) : undefined;
      return { name, message, stack, code };
    } catch {
      return { name: "Error", message: "Unknown error" };
    }
  };

  const safeAsync = (fn, { label = "async" } = {}) => {
    return async function () {
      try {
        return await fn.apply(this, arguments);
      } catch (e) {
        handleError(e, { label });
        return null;
      }
    };
  };

  /* =========================
     Error Routing (toasts)
  ========================= */
  let lastToastAt = 0;

  const toast = (variant, title, message, detail) => {
    const ui = App.UIEngine;
    if (ui && ui.toast) {
      ui.toast(variant, title, message, detail);
      return;
    }

    // Fallback: minimal DOM toast if UI not ready
    try {
      const region = document.getElementById("toast-region");
      if (!region) return;
      const el = document.createElement("div");
      el.className = "toast is-visible";
      el.dataset.variant = String(variant || "info");

      const header = document.createElement("div");
      header.className = "toast-header";
      const tt = document.createElement("div");
      tt.className = "toast-title";
      tt.textContent = String(title || "Notice");
      header.appendChild(tt);

      const body = document.createElement("div");
      body.className = "toast-body";
      body.textContent = String(message || "");

      el.appendChild(header);
      el.appendChild(body);

      region.appendChild(el);

      setTimeout(() => {
        try {
          if (el.parentNode) el.parentNode.removeChild(el);
        } catch {
          /* noop */
        }
      }, 6000);
    } catch {
      /* noop */
    }
  };

  const handleError = (err, { label = "error", fatal = false } = {}) => {
    const e = normalizeError(err);

    // Throttle toasts to prevent storms
    const now = Date.now();
    const shouldToast = now - lastToastAt > 900;
    if (shouldToast) lastToastAt = now;

    // Always safe-log
    safeConsole.error(`${label}: ${e.name}`, { message: e.message, code: e.code });

    if (shouldToast) {
      toast(
        fatal ? "danger" : "warning",
        fatal ? "Critical error" : "Recovered error",
        fatal ? "A critical error occurred. Some features may be unavailable." : "An error occurred, but the app recovered.",
        { name: e.name, message: e.message, code: e.code }
      );
    }

    // Emit to engines if they support it
    try {
      const se = App.StorageEngine;
      if (se && se.on && typeof se.on === "function") {
        // StorageEngine emits errors but does not accept them; skip.
      }
    } catch {
      /* noop */
    }

    return e;
  };

  /* =========================
     Global Error Hooks
  ========================= */
  g.onerror = function (message, source, lineno, colno, error) {
    handleError(error || message, { label: "window.onerror", fatal: false });
    // prevent default error overlay in some environments
    return true;
  };

  g.onunhandledrejection = function (event) {
    const reason = event && "reason" in event ? event.reason : event;
    handleError(reason, { label: "unhandledrejection", fatal: false });
    try {
      event.preventDefault && event.preventDefault();
    } catch {
      /* noop */
    }
    return true;
  };

  /* =========================
     Init Order
  ========================= */
  const init = safeAsync(async () => {
    const root = document.documentElement;

    // Establish safe baseline attrs if absent
    if (!root.getAttribute("data-theme")) root.setAttribute("data-theme", "neutral");
    if (!root.getAttribute("data-mode")) root.setAttribute("data-mode", "dark");
    if (!root.getAttribute("data-contrast")) root.setAttribute("data-contrast", "normal");
    if (!root.getAttribute("data-motion")) root.setAttribute("data-motion", "full");
    if (!root.getAttribute("data-motion-intensity")) root.setAttribute("data-motion-intensity", "1");

    // Engine existence checks (defensive)
    const Storage = App.StorageEngine;
    const Task = App.TaskEngine;
    const Motion = App.MotionEngine;
    const UI = App.UIEngine;

    if (!Storage || !Task || !Motion || !UI) {
      toast("danger", "Missing modules", "One or more engines failed to load. Please reload.", {
        storage: !!Storage,
        task: !!Task,
        motion: !!Motion,
        ui: !!UI,
      });
      return;
    }

    // 1) Storage
    const sInit = await Storage.init({
      dbName: "elite_tasks_db",
      version: 3,
      snapshotDebounceMs: 1400,
      // Migrations hook reserved for future schema changes
      migrations: ({ db, tx, oldVersion, newVersion }) => {
        // Defensive: keep empty and safe. Schema is already ensured in StorageEngine.
        // Add migration logic here if you bump DEFAULT_VERSION.
        void db;
        void tx;
        void oldVersion;
        void newVersion;
      },
    }).catch((e) => {
      handleError(e, { label: "Storage.init", fatal: false });
      return { ok: false, error: normalizeError(e) };
    });

    if (!sInit || !sInit.ok) {
      toast("warning", "Storage degraded", "Storage could not be initialized reliably. Running in safe mode.");
    } else if (sInit.result && sInit.result.degraded) {
      toast("warning", "Storage degraded", "IndexedDB is unavailable. Running in memory mode (data may not persist).", sInit.result);
    }

    // 2) Task Engine
    const tInit = await Task.init({
      storage: Storage,
      // sensible domain defaults
      enforceDependencyCompletionForDone: true,
      enforceDependencyCompletionForDoing: false,
      autoRepairOnInit: true,
      autoFixCyclesOnInit: true,
      autoSanitizeDependencies: true,
    }).catch((e) => {
      handleError(e, { label: "TaskEngine.init", fatal: false });
      return { ok: false, error: normalizeError(e) };
    });

    if (!tInit || !tInit.ok) {
      toast("danger", "Task engine failed", "Core task system failed to initialize. The app may be unstable.", tInit && tInit.error);
    }

    // Seed example tasks if empty (non-destructive, only on first run)
    try {
      const existing = Task._debug && Task._debug.getCacheSize ? Task._debug.getCacheSize() : 0;
      if (existing === 0) {
        await Task.createTask({
          title: "Welcome — Cinematic Task System",
          description: "Use Ctrl/Cmd+K for command palette. Try Kanban, Calendar, Insights.",
          status: "todo",
          priority: 1,
          labels: ["onboarding", "cinematic"],
          estimateMinutes: 30,
        });
        await Task.createTask({
          title: "Drag tasks in Kanban",
          description: "Move cards between columns. Motion + glow + shared transitions are enabled.",
          status: "doing",
          priority: 2,
          labels: ["motion", "kanban"],
          estimateMinutes: 20,
        });
        await Task.createTask({
          title: "Complete a recurring task",
          description: "Mark done to generate next occurrence (if recurrence is enabled on a task).",
          status: "todo",
          priority: 0,
          labels: ["recurrence"],
          estimateMinutes: 15,
        });
      }
    } catch (e) {
      handleError(e, { label: "seed", fatal: false });
    }

    // 3) Motion Engine
    try {
      Motion.init();
    } catch (e) {
      handleError(e, { label: "MotionEngine.init", fatal: false });
      root.setAttribute("data-motion", "reduced");
      toast("warning", "Motion reduced", "Motion system failed to initialize; reduced-motion mode enabled.");
    }

    // 4) UI Engine
    const uiInit = await UI.init().catch((e) => {
      handleError(e, { label: "UIEngine.init", fatal: true });
      return null;
    });

    if (!uiInit) {
      toast("danger", "UI failed", "The interface failed to initialize. Please reload.", null);
      return;
    }

    // Hook Storage errors into UI toasts (non-blocking)
    try {
      Storage.on(
        "error",
        safeAsync(async (p) => {
          if (!p) return;
          toast("warning", "Storage error", "A storage operation failed, but the app recovered.", p.error || p);
        }, { label: "Storage.on(error)" })
      );
    } catch {
      /* noop */
    }

    // Hook Task errors into UI toasts
    try {
      Task.on(
        "error",
        safeAsync(async (p) => {
          if (!p) return;
          toast("warning", "Task error", "A task operation failed, but the app recovered.", p.error || p);
        }, { label: "Task.on(error)" })
      );
    } catch {
      /* noop */
    }

    // Initial flush snapshot in background (best-effort)
    try {
      Storage.flush && Storage.flush().catch(() => void 0);
    } catch {
      /* noop */
    }

    toast("success", "Ready", "Elite Task System initialized.", {
      storage: Storage.getHealth ? Storage.getHealth() : null,
      tasks: Task._debug && Task._debug.getCacheSize ? Task._debug.getCacheSize() : null,
      motion: Motion.supports || null,
    });

    // Expose safe helpers (no globals leakage beyond App namespace)
    App.safeAsync = safeAsync;
    App.handleError = handleError;
  }, { label: "bootstrap" });

  /* =========================
     Start
  ========================= */
  if (document.readyState === "complete" || document.readyState === "interactive") {
    init();
  } else {
    document.addEventListener(
      "DOMContentLoaded",
      function () {
        init();
      },
      { passive: true, once: true }
    );
  }
})();