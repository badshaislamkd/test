/* motion.engine.js — App.MotionEngine
   Cinematic Motion System (Enterprise-Grade)
   - RAF scheduler with read/write phases
   - Spring physics engine
   - FLIP animations (reorder, layout shifts)
   - Stagger/timeline utilities
   - Shared element transition engine (morph + crossfade)
   - Velocity-aware easing
   - Motion intensity controller + reduced-motion detection
   - Cancelable animation lifecycle
   - Interaction FX: buttons, scroll, cards, reveals, view transitions
*/
(function () {
  "use strict";

  const g = window;
  const App = (g.App = g.App || {});
  if (App.MotionEngine && App.MotionEngine.__isMotionEngine) return;

  /* =========================
     Internal Utilities
  ========================= */
  const hasPerf = !!(g.performance && typeof g.performance.now === "function");
  const now = () => (hasPerf ? g.performance.now() : Date.now());

  const clamp = (v, min, max) => (v < min ? min : v > max ? max : v);
  const lerp = (a, b, t) => a + (b - a) * t;

  const isFiniteNumber = (n) => typeof n === "number" && Number.isFinite(n);

  const safe = (fn) => {
    if (typeof fn !== "function") return () => void 0;
    return function safeWrapped() {
      try {
        return fn.apply(this, arguments);
      } catch {
        return void 0;
      }
    };
  };

  const uid = (() => {
    const cryptoObj = g.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
      return () => cryptoObj.randomUUID();
    }
    let c = 0;
    return () => {
      c = (c + 1) >>> 0;
      return `m_${c.toString(16)}_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
    };
  })();

  const cssSupports = (() => {
    const CSS_ = g.CSS;
    const supports = (p, v) => !!(CSS_ && typeof CSS_.supports === "function" && CSS_.supports(p, v));
    return Object.freeze({
      oklch: supports("color", "oklch(0.7 0.1 250)"),
      colorMix: supports("color", "color-mix(in oklch, white 10%, transparent)"),
      waapi: !!(g.Element && Element.prototype && typeof Element.prototype.animate === "function"),
      io: "IntersectionObserver" in g,
      ro: "ResizeObserver" in g,
    });
  })();

  const ROOT = document.documentElement;

  const getDataset = (el, key) => {
    try {
      return el && el.dataset ? el.dataset[key] : undefined;
    } catch {
      return undefined;
    }
  };

  const setRootAttr = (name, value) => {
    try {
      if (value === null || value === undefined) ROOT.removeAttribute(name);
      else ROOT.setAttribute(name, String(value));
    } catch {
      /* noop */
    }
  };

  const setRootStyle = (prop, value) => {
    try {
      ROOT.style.setProperty(prop, value);
    } catch {
      /* noop */
    }
  };

  const parseUnitFloat = (v, fallback) => {
    const n = typeof v === "string" ? parseFloat(v) : typeof v === "number" ? v : NaN;
    return Number.isFinite(n) ? n : fallback;
  };

  /* =========================
     Frame Scheduler (Read/Write/After + Tickers)
  ========================= */
  const Frame = (() => {
    let rafId = 0;

    const reads = [];
    const writes = [];
    const afters = [];
    const tickers = new Map();

    const flushQueue = (q) => {
      if (!q.length) return;
      const items = q.splice(0, q.length);
      for (let i = 0; i < items.length; i++) safe(items[i])();
    };

    const requestFlush = () => {
      if (rafId) return;
      rafId = g.requestAnimationFrame(flush);
    };

    const flush = (ts) => {
      rafId = 0;

      // Phase 1: Reads (layout reads should be scheduled here)
      flushQueue(reads);

      // Phase 2: Tickers (per-frame updates; should schedule writes rather than forcing sync reads)
      if (tickers.size) {
        // Copy to avoid mutation issues while iterating
        const snapshot = Array.from(tickers.entries());
        for (let i = 0; i < snapshot.length; i++) {
          const [id, fn] = snapshot[i];
          try {
            const keep = fn(ts);
            if (keep === false) tickers.delete(id);
          } catch {
            tickers.delete(id);
          }
        }
      }

      // Phase 3: Writes (DOM mutations)
      flushQueue(writes);

      // Phase 4: After (cleanup, low-priority)
      flushQueue(afters);

      if (reads.length || writes.length || afters.length || tickers.size) requestFlush();
    };

    const read = (fn) => {
      if (typeof fn !== "function") return;
      reads.push(fn);
      requestFlush();
    };

    const write = (fn) => {
      if (typeof fn !== "function") return;
      writes.push(fn);
      requestFlush();
    };

    const after = (fn) => {
      if (typeof fn !== "function") return;
      afters.push(fn);
      requestFlush();
    };

    const addTicker = (fn) => {
      if (typeof fn !== "function") return () => void 0;
      const id = uid();
      tickers.set(id, fn);
      requestFlush();
      return () => tickers.delete(id);
    };

    const nextFrame = () =>
      new Promise((resolve) => {
        g.requestAnimationFrame(() => resolve());
      });

    return Object.freeze({
      read,
      write,
      after,
      addTicker,
      request: requestFlush,
      nextFrame,
    });
  })();

  /* =========================
     Easing (Velocity-Aware)
  ========================= */
  const Easing = (() => {
    const linear = (t) => t;

    const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
    const easeInCubic = (t) => t * t * t;
    const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

    const easeOutQuint = (t) => 1 - Math.pow(1 - t, 5);
    const easeInQuint = (t) => Math.pow(t, 5);
    const easeInOutQuint = (t) => (t < 0.5 ? 16 * Math.pow(t, 5) : 1 - Math.pow(-2 * t + 2, 5) / 2);

    // Soft snap (for micro interactions)
    const snap = (t) => {
      const c1 = 1.70158;
      const c3 = c1 + 1;
      return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
    };

    // Velocity-aware: increases exponent with velocity for snappier finish
    const velocityOut = (velocityPxPerS) => {
      const v = Math.abs(velocityPxPerS);
      const k = clamp(v / 2800, 0, 1);
      const exp = lerp(3.0, 5.1, k);
      return (t) => 1 - Math.pow(1 - t, exp);
    };

    const velocityInOut = (velocityPxPerS) => {
      const v = Math.abs(velocityPxPerS);
      const k = clamp(v / 2800, 0, 1);
      const exp = lerp(3.0, 4.6, k);
      return (t) => (t < 0.5 ? 0.5 * Math.pow(2 * t, exp) : 1 - 0.5 * Math.pow(2 * (1 - t), exp));
    };

    return Object.freeze({
      linear,
      out: easeOutCubic,
      in: easeInCubic,
      inOut: easeInOutCubic,
      outQuint: easeOutQuint,
      inQuint: easeInQuint,
      inOutQuint: easeInOutQuint,
      snap,
      velocityOut,
      velocityInOut,
    });
  })();

  /* =========================
     Motion State
  ========================= */
  const State = {
    inited: false,
    destroyed: false,

    reduced: false,
    intensity: 1,

    // dynamic signals
    lastScrollVelocity: 0,
    lastPrimaryScrollTop: 0,

    // observers/listeners cleanup
    cleanupFns: [],

    // active animation controllers
    active: new Map(),
  };

  const isReducedMotion = () => !!State.reduced || State.intensity <= 0.001;

  const getIntensity = () => State.intensity;

  const setIntensity = (value) => {
    const v = clamp(parseUnitFloat(value, State.intensity), 0, 1);
    State.intensity = v;
    setRootAttr("data-motion-intensity", String(v));
    setRootStyle("--motion-intensity", String(v));
    return v;
  };

  const syncReducedMotion = () => {
    // Prefer user preference; fall back to dataset; ensure dataset reflects reduced preference.
    const datasetMotion = ROOT.getAttribute("data-motion");
    const reducedByDataset = datasetMotion === "reduced";
    State.reduced = !!State.reduced || reducedByDataset;

    if (State.reduced) setRootAttr("data-motion", "reduced");
  };

  const initReducedMotionListener = () => {
    let mql = null;
    try {
      mql = g.matchMedia ? g.matchMedia("(prefers-reduced-motion: reduce)") : null;
    } catch {
      mql = null;
    }

    const apply = () => {
      const prefers = !!(mql && mql.matches);
      State.reduced = prefers || ROOT.getAttribute("data-motion") === "reduced";
      if (prefers) setRootAttr("data-motion", "reduced");
    };

    apply();

    if (!mql) return;

    const onChange = safe(() => apply());
    try {
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange, { passive: true });
        State.cleanupFns.push(() => {
          try {
            mql.removeEventListener("change", onChange);
          } catch {
            /* noop */
          }
        });
      } else if (typeof mql.addListener === "function") {
        mql.addListener(onChange);
        State.cleanupFns.push(() => {
          try {
            mql.removeListener(onChange);
          } catch {
            /* noop */
          }
        });
      }
    } catch {
      /* noop */
    }
  };

  /* =========================
     Cancelable Animation Lifecycle
  ========================= */
  class AnimationController {
    constructor(label) {
      this.id = uid();
      this.label = label || "animation";
      this._abort = new AbortController();
      this.signal = this._abort.signal;
      this._stop = null;
      this._done = false;

      /** @type {Promise<{status:'finished'|'canceled', reason?:any}>} */
      this.finished = new Promise((resolve) => {
        this._resolve = resolve;
      });
    }

    _attachStop(stopFn) {
      this._stop = typeof stopFn === "function" ? stopFn : null;
    }

    cancel(reason) {
      if (this._done) return;
      this._done = true;
      try {
        this._abort.abort(reason);
      } catch {
        /* noop */
      }
      try {
        if (this._stop) this._stop();
      } catch {
        /* noop */
      }
      this._resolve({ status: "canceled", reason });
      State.active.delete(this.id);
    }

    _finish() {
      if (this._done) return;
      this._done = true;
      try {
        if (this._stop) this._stop();
      } catch {
        /* noop */
      }
      this._resolve({ status: "finished" });
      State.active.delete(this.id);
    }
  }

  const trackController = (ctl) => {
    if (!ctl || !ctl.id) return ctl;
    State.active.set(ctl.id, ctl);
    return ctl;
  };

  const cancelAll = () => {
    const snapshot = Array.from(State.active.values());
    for (let i = 0; i < snapshot.length; i++) {
      try {
        snapshot[i].cancel(new DOMException("Canceled", "AbortError"));
      } catch {
        /* noop */
      }
    }
    State.active.clear();
  };

  /* =========================
     Tween + Spring Engines
  ========================= */
  const scaleDuration = (ms) => {
    // Keep motion usable across intensity range; intensity=0 => effectively no motion.
    const i = clamp(State.intensity, 0, 1);
    const k = 0.65 + i * 0.35;
    return Math.max(1, Math.round(ms * k));
  };

  const tween = (opts) => {
    const o = opts || {};
    const duration = Math.max(0, parseUnitFloat(o.duration, 320));
    const delay = Math.max(0, parseUnitFloat(o.delay, 0));
    const easing = typeof o.easing === "function" ? o.easing : Easing.out;
    const onUpdate = typeof o.onUpdate === "function" ? o.onUpdate : null;
    const onComplete = typeof o.onComplete === "function" ? o.onComplete : null;

    const ctl = trackController(new AnimationController("tween"));

    if (o.signal && o.signal.aborted) {
      ctl.cancel(o.signal.reason);
      return ctl;
    }

    if (o.signal && typeof o.signal.addEventListener === "function") {
      const abortHandler = () => ctl.cancel(o.signal.reason);
      try {
        o.signal.addEventListener("abort", abortHandler, { once: true });
        ctl.finished.then(() => {
          try {
            o.signal.removeEventListener("abort", abortHandler);
          } catch {
            /* noop */
          }
        });
      } catch {
        /* noop */
      }
    }

    if (isReducedMotion() || State.intensity <= 0.001) {
      if (onUpdate) safe(onUpdate)(1, 1);
      if (onComplete) safe(onComplete)();
      ctl._finish();
      return ctl;
    }

    const startAt = now() + delay;
    const dur = scaleDuration(duration);

    const stop = Frame.addTicker((ts) => {
      if (ctl.signal.aborted) return false;
      if (ts < startAt) return true;

      const t = dur <= 1 ? 1 : clamp((ts - startAt) / dur, 0, 1);
      const p = easing(t);
      if (onUpdate) safe(onUpdate)(p, t);

      if (t >= 1) {
        if (onComplete) safe(onComplete)();
        ctl._finish();
        return false;
      }
      return true;
    });

    ctl._attachStop(stop);
    return ctl;
  };

  const spring = (opts) => {
    const o = opts || {};
    const from = parseUnitFloat(o.from, 0);
    const to = parseUnitFloat(o.to, 1);

    const stiffness = parseUnitFloat(o.stiffness, parseUnitFloat(getComputedStyle(ROOT).getPropertyValue("--spring-stiffness-2"), 520));
    const damping = parseUnitFloat(o.damping, parseUnitFloat(getComputedStyle(ROOT).getPropertyValue("--spring-damping-2"), 36));
    const mass = parseUnitFloat(o.mass, parseUnitFloat(getComputedStyle(ROOT).getPropertyValue("--spring-mass-2"), 1));

    const delay = Math.max(0, parseUnitFloat(o.delay, 0));
    const precision = Math.max(1e-6, parseUnitFloat(o.precision, 0.001));
    const onUpdate = typeof o.onUpdate === "function" ? o.onUpdate : null;
    const onComplete = typeof o.onComplete === "function" ? o.onComplete : null;

    const ctl = trackController(new AnimationController("spring"));

    if (o.signal && o.signal.aborted) {
      ctl.cancel(o.signal.reason);
      return ctl;
    }

    if (o.signal && typeof o.signal.addEventListener === "function") {
      const abortHandler = () => ctl.cancel(o.signal.reason);
      try {
        o.signal.addEventListener("abort", abortHandler, { once: true });
        ctl.finished.then(() => {
          try {
            o.signal.removeEventListener("abort", abortHandler);
          } catch {
            /* noop */
          }
        });
      } catch {
        /* noop */
      }
    }

    if (isReducedMotion() || State.intensity <= 0.001) {
      if (onUpdate) safe(onUpdate)(to, 0);
      if (onComplete) safe(onComplete)();
      ctl._finish();
      return ctl;
    }

    const startAt = now() + delay;

    let x = from; // current
    let v = parseUnitFloat(o.velocity, 0); // current velocity
    let last = 0;

    const stop = Frame.addTicker((ts) => {
      if (ctl.signal.aborted) return false;
      if (ts < startAt) return true;

      if (!last) last = ts;
      let dt = (ts - last) / 1000;
      last = ts;

      // Clamp dt to maintain stability after tab inactivity.
      dt = clamp(dt, 0, 0.05);

      const k = stiffness;
      const c = damping;
      const m = mass;

      const displacement = x - to;
      const a = (-k * displacement - c * v) / m;

      v += a * dt;
      x += v * dt;

      if (onUpdate) safe(onUpdate)(x, v);

      const done = Math.abs(v) < precision && Math.abs(displacement) < precision;
      if (done) {
        if (onUpdate) safe(onUpdate)(to, 0);
        if (onComplete) safe(onComplete)();
        ctl._finish();
        return false;
      }

      return true;
    });

    ctl._attachStop(stop);
    return ctl;
  };

  /* =========================
     Transform Helpers (GPU-Only)
  ========================= */
  const composeTransform = (x, y, sx, sy, rx, ry, rz) => {
    const tx = isFiniteNumber(x) ? x : 0;
    const ty = isFiniteNumber(y) ? y : 0;
    const scx = isFiniteNumber(sx) ? sx : 1;
    const scy = isFiniteNumber(sy) ? sy : 1;
    const rxx = isFiniteNumber(rx) ? rx : 0;
    const ryy = isFiniteNumber(ry) ? ry : 0;
    const rzz = isFiniteNumber(rz) ? rz : 0;
    return `translate3d(${tx}px, ${ty}px, 0) rotateX(${rxx}deg) rotateY(${ryy}deg) rotateZ(${rzz}deg) scale3d(${scx}, ${scy}, 1)`;
  };

  const withWillChange = (el, prop) => {
    if (!el || !el.style) return;
    try {
      if (!el.style.willChange) el.style.willChange = prop;
      else if (!el.style.willChange.includes(prop)) el.style.willChange = `${el.style.willChange}, ${prop}`;
    } catch {
      /* noop */
    }
  };

  const clearWillChange = (el) => {
    if (!el || !el.style) return;
    try {
      el.style.willChange = "";
    } catch {
      /* noop */
    }
  };

  const animateInPlace = (el, opts) => {
    const o = opts || {};
    if (!el || !el.style) return trackController(new AnimationController("noop"));

    const fromOpacity = parseUnitFloat(o.fromOpacity, 0);
    const toOpacity = parseUnitFloat(o.toOpacity, 1);

    const fromY = parseUnitFloat(o.fromY, 10);
    const toY = parseUnitFloat(o.toY, 0);

    const fromScale = parseUnitFloat(o.fromScale, 0.985);
    const toScale = parseUnitFloat(o.toScale, 1);

    const duration = parseUnitFloat(o.duration, 360);
    const delay = parseUnitFloat(o.delay, 0);

    const easing = typeof o.easing === "function" ? o.easing : Easing.out;

    // Set initial state (write)
    Frame.write(() => {
      try {
        withWillChange(el, "transform, opacity");
        el.style.opacity = String(fromOpacity);
        el.style.transform = composeTransform(0, fromY, fromScale, fromScale, 0, 0, 0);
      } catch {
        /* noop */
      }
    });

    // Animate to final
    const ctl = tween({
      duration,
      delay,
      easing,
      onUpdate: (p) => {
        const op = lerp(fromOpacity, toOpacity, p);
        const y = lerp(fromY, toY, p);
        const s = lerp(fromScale, toScale, p);

        Frame.write(() => {
          try {
            el.style.opacity = String(op);
            el.style.transform = composeTransform(0, y, s, s, 0, 0, 0);
          } catch {
            /* noop */
          }
        });
      },
      onComplete: () => {
        Frame.write(() => {
          try {
            el.style.opacity = "";
            el.style.transform = "";
            clearWillChange(el);
          } catch {
            /* noop */
          }
        });
      },
      signal: o.signal,
    });

    return ctl;
  };

  /* =========================
     FLIP Engine
  ========================= */
  const FLIP = (() => {
    const capture = (elements) => {
      const list = Array.isArray(elements) ? elements : elements ? Array.from(elements) : [];
      const map = new Map();
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!el || el.nodeType !== 1) continue;
        try {
          const r = el.getBoundingClientRect();
          if (!r || !isFiniteNumber(r.left)) continue;
          map.set(el, { left: r.left, top: r.top, width: r.width, height: r.height });
        } catch {
          /* noop */
        }
      }
      return map;
    };

    const play = (firstMap, lastMap, opts) => {
      const o = opts || {};
      const duration = parseUnitFloat(o.duration, 360);
      const easing = typeof o.easing === "function" ? o.easing : Easing.out;
      const staggerEach = Math.max(0, parseUnitFloat(o.staggerEach, 0));

      const controllers = [];

      const entries = Array.from(firstMap.entries());
      // Sort by top to keep reorder visually coherent
      entries.sort((a, b) => {
        const ra = a[1];
        const rb = b[1];
        return (ra.top || 0) - (rb.top || 0);
      });

      for (let i = 0; i < entries.length; i++) {
        const [el, first] = entries[i];
        const last = lastMap.get(el);
        if (!last) continue;

        const dx = first.left - last.left;
        const dy = first.top - last.top;

        const sx = last.width ? first.width / last.width : 1;
        const sy = last.height ? first.height / last.height : 1;

        if (!isFiniteNumber(dx) || !isFiniteNumber(dy) || !isFiniteNumber(sx) || !isFiniteNumber(sy)) continue;

        Frame.write(() => {
          try {
            withWillChange(el, "transform");
            el.style.transformOrigin = "0 0";
            el.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale3d(${sx}, ${sy}, 1)`;
          } catch {
            /* noop */
          }
        });

        const delay = staggerEach ? i * staggerEach : 0;

        const ctl = tween({
          duration,
          delay,
          easing,
          onUpdate: (p) => {
            const x = lerp(dx, 0, p);
            const y = lerp(dy, 0, p);
            const scx = lerp(sx, 1, p);
            const scy = lerp(sy, 1, p);

            Frame.write(() => {
              try {
                el.style.transform = `translate3d(${x}px, ${y}px, 0) scale3d(${scx}, ${scy}, 1)`;
              } catch {
                /* noop */
              }
            });
          },
          onComplete: () => {
            Frame.write(() => {
              try {
                el.style.transform = "";
                el.style.transformOrigin = "";
                clearWillChange(el);
              } catch {
                /* noop */
              }
            });
          },
          signal: o.signal,
        });

        controllers.push(ctl);
      }

      return controllers;
    };

    const flip = (elements, mutateDomFn, opts) => {
      const o = opts || {};
      const list = Array.isArray(elements) ? elements : elements ? Array.from(elements) : [];
      const first = capture(list);

      safe(mutateDomFn)();

      const last = capture(list);
      return play(first, last, o);
    };

    return Object.freeze({ capture, play, flip });
  })();

  /* =========================
     Stagger / Timeline
  ========================= */
  const staggerIn = (elements, opts) => {
    const o = opts || {};
    const list = Array.isArray(elements) ? elements : elements ? Array.from(elements) : [];

    const each = Math.max(0, parseUnitFloat(o.each, 36));
    const duration = parseUnitFloat(o.duration, 420);
    const easing = typeof o.easing === "function" ? o.easing : Easing.out;

    const fromY = parseUnitFloat(o.fromY, 10);
    const fromScale = parseUnitFloat(o.fromScale, 0.985);

    const controllers = [];
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (!el || el.nodeType !== 1) continue;

      const delay = i * each;
      controllers.push(
        animateInPlace(el, {
          fromOpacity: 0,
          toOpacity: 1,
          fromY,
          toY: 0,
          fromScale,
          toScale: 1,
          duration,
          delay,
          easing,
          signal: o.signal,
        })
      );
    }

    return controllers;
  };

  /* =========================
     Shared Element Transition Engine
  ========================= */
  const Shared = (() => {
    const overlayRootId = "app-shared-overlay-root";

    const ensureOverlayRoot = () => {
      let root = document.getElementById(overlayRootId);
      if (root) return root;

      root = document.createElement("div");
      root.id = overlayRootId;
      root.setAttribute("aria-hidden", "true");
      root.style.position = "fixed";
      root.style.inset = "0";
      root.style.zIndex = "999";
      root.style.pointerEvents = "none";
      root.style.contain = "layout paint style";
      root.style.transform = "translate3d(0,0,0)";
      document.body.appendChild(root);
      return root;
    };

    const stripIds = (node) => {
      try {
        if (!node || node.nodeType !== 1) return;
        if (node.id) node.id = "";
        const els = node.querySelectorAll ? node.querySelectorAll("[id]") : [];
        for (let i = 0; i < els.length; i++) {
          els[i].id = "";
        }
      } catch {
        /* noop */
      }
    };

    const parsePx = (v) => {
      if (typeof v !== "string") return 0;
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : 0;
    };

    const getRadiusPx = (el) => {
      try {
        const cs = getComputedStyle(el);
        // Read first corner radius (top-left). If percentage or complex, fall back to 16.
        const br = cs.borderTopLeftRadius || "16px";
        if (br.includes("%")) return 16;
        return clamp(parsePx(br), 0, 64);
      } catch {
        return 16;
      }
    };

    const morph = (fromEl, toEl, opts) => {
      const o = opts || {};
      const duration = parseUnitFloat(o.duration, 420);
      const easing = typeof o.easing === "function" ? o.easing : Easing.out;
      const blurPx = clamp(parseUnitFloat(o.blurPx, 10), 0, 22);

      const ctl = trackController(new AnimationController("shared-morph"));

      if (!fromEl || !toEl || fromEl.nodeType !== 1 || toEl.nodeType !== 1) {
        ctl._finish();
        return ctl;
      }

      if (isReducedMotion()) {
        // Minimal: ensure toEl visible
        Frame.write(() => {
          try {
            toEl.style.opacity = "";
            toEl.style.visibility = "";
            fromEl.style.opacity = "";
            fromEl.style.visibility = "";
          } catch {
            /* noop */
          }
        });
        ctl._finish();
        return ctl;
      }

      let fromRect = null;
      let toRect = null;

      Frame.read(() => {
        try {
          fromRect = fromEl.getBoundingClientRect();
          toRect = toEl.getBoundingClientRect();
        } catch {
          fromRect = null;
          toRect = null;
        }
      });

      Frame.after(() => {
        if (ctl.signal.aborted) return;

        if (!fromRect || !toRect || !isFiniteNumber(fromRect.left) || !isFiniteNumber(toRect.left)) {
          ctl._finish();
          return;
        }

        const root = ensureOverlayRoot();

        const clone = fromEl.cloneNode(true);
        stripIds(clone);

        const fromRadius = getRadiusPx(fromEl);
        const toRadius = getRadiusPx(toEl);

        const dx = fromRect.left - toRect.left;
        const dy = fromRect.top - toRect.top;
        const sx = toRect.width ? fromRect.width / toRect.width : 1;
        const sy = toRect.height ? fromRect.height / toRect.height : 1;

        // Hide real elements but preserve layout
        const prevFromVis = fromEl.style.visibility;
        const prevToVis = toEl.style.visibility;
        const prevFromOpacity = fromEl.style.opacity;
        const prevToOpacity = toEl.style.opacity;

        Frame.write(() => {
          try {
            fromEl.style.visibility = "hidden";
            toEl.style.visibility = "hidden";
            fromEl.style.opacity = "0";
            toEl.style.opacity = "0";
          } catch {
            /* noop */
          }
        });

        // Style clone to appear as a floating shared element
        clone.style.position = "fixed";
        clone.style.left = `${toRect.left}px`;
        clone.style.top = `${toRect.top}px`;
        clone.style.width = `${toRect.width}px`;
        clone.style.height = `${toRect.height}px`;
        clone.style.margin = "0";
        clone.style.transformOrigin = "0 0";
        clone.style.borderRadius = `${fromRadius}px`;
        clone.style.pointerEvents = "none";
        clone.style.contain = "layout paint style";
        clone.style.willChange = "transform, opacity, filter, border-radius";
        clone.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale3d(${sx}, ${sy}, 1)`;
        clone.style.opacity = "1";

        // Optional depth blur during morph
        const allowBlur = State.intensity >= 0.55;
        clone.style.filter = allowBlur ? `blur(${blurPx}px)` : "";

        root.appendChild(clone);

        const anim = tween({
          duration,
          easing,
          onUpdate: (p) => {
            const x = lerp(dx, 0, p);
            const y = lerp(dy, 0, p);
            const scx = lerp(sx, 1, p);
            const scy = lerp(sy, 1, p);
            const r = lerp(fromRadius, toRadius, p);

            Frame.write(() => {
              try {
                clone.style.transform = `translate3d(${x}px, ${y}px, 0) scale3d(${scx}, ${scy}, 1)`;
                clone.style.borderRadius = `${r}px`;
                if (allowBlur) clone.style.filter = `blur(${lerp(blurPx, 0, p)}px)`;
                clone.style.opacity = String(lerp(1, 1, p));
              } catch {
                /* noop */
              }
            });
          },
          onComplete: () => {
            Frame.write(() => {
              try {
                // Reveal target
                toEl.style.visibility = prevToVis || "";
                toEl.style.opacity = prevToOpacity || "";

                // Restore source (caller will typically hide its view; keep safe)
                fromEl.style.visibility = prevFromVis || "";
                fromEl.style.opacity = prevFromOpacity || "";

                // Remove clone
                if (clone && clone.parentNode) clone.parentNode.removeChild(clone);
              } catch {
                /* noop */
              }
            });
          },
          signal: ctl.signal,
        });

        ctl._attachStop(() => anim.cancel(new DOMException("Canceled", "AbortError")));

        ctl.finished.then((r) => {
          if (r && r.status === "canceled") {
            Frame.write(() => {
              try {
                if (clone && clone.parentNode) clone.parentNode.removeChild(clone);
                fromEl.style.visibility = prevFromVis || "";
                fromEl.style.opacity = prevFromOpacity || "";
                toEl.style.visibility = prevToVis || "";
                toEl.style.opacity = prevToOpacity || "";
              } catch {
                /* noop */
              }
            });
          }
        });

        anim.finished.then(() => ctl._finish());
      });

      return ctl;
    };

    return Object.freeze({ morph });
  })();

  /* =========================
     Button FX (Delegated)
     - Gradient shift (overlay sheen)
     - Glow bloom (CSS + overlay)
     - Border sweep (CSS)
     - Ripple physics (spring-driven)
     - Spring rebound
  ========================= */
  const ButtonFX = (() => {
    const INTERACTIVE_SEL =
      "button.icon-btn, button.ghost-btn, button.primary-btn, button.danger-btn, button.pill-btn, .nav-item, button";

    const isDisabled = (el) => {
      if (!el) return true;
      if (el.disabled) return true;
      const aria = el.getAttribute && el.getAttribute("aria-disabled");
      return aria === "true";
    };

    const findHost = (target) => {
      if (!target || target.nodeType !== 1) return null;
      const el = target.closest ? target.closest(INTERACTIVE_SEL) : null;
      if (!el || el.nodeType !== 1) return null;
      return el;
    };

    const ensureSheenLayer = (host) => {
      try {
        if (!host || !host.appendChild) return null;
        if (host.__fxSheenLayer) return host.__fxSheenLayer;

        // Only for high-value controls; avoid mutating every generic button.
        const isPremium =
          host.classList.contains("primary-btn") ||
          host.classList.contains("danger-btn") ||
          host.classList.contains("ghost-btn") ||
          host.classList.contains("pill-btn") ||
          host.classList.contains("icon-btn");

        if (!isPremium) return null;

        const layer = document.createElement("span");
        layer.setAttribute("aria-hidden", "true");
        layer.style.position = "absolute";
        layer.style.inset = "-2px";
        layer.style.borderRadius = "inherit";
        layer.style.pointerEvents = "none";
        layer.style.overflow = "hidden";
        layer.style.transform = "translate3d(0,0,0)";
        layer.style.opacity = "0";
        layer.style.willChange = "transform, opacity";

        const sheen = document.createElement("span");
        sheen.setAttribute("aria-hidden", "true");
        sheen.style.position = "absolute";
        sheen.style.inset = "-40%";
        sheen.style.transform = "translate3d(-18%, 0, 0) rotate(14deg)";
        sheen.style.willChange = "transform, opacity";
        sheen.style.opacity = "0.0";
        sheen.style.filter = "blur(10px)";
        sheen.style.mixBlendMode = "screen";

        // Theme-aware gradient; fall back if color-mix unsupported
        if (cssSupports.colorMix) {
          sheen.style.background =
            "linear-gradient(105deg, transparent 0%, color-mix(in oklch, var(--color-accent) 14%, transparent) 40%, color-mix(in oklch, var(--color-accent-2) 10%, transparent) 55%, transparent 72%)";
        } else {
          sheen.style.background =
            "linear-gradient(105deg, transparent 0%, rgba(255,255,255,0.08) 42%, rgba(255,255,255,0.06) 56%, transparent 72%)";
        }

        layer.appendChild(sheen);

        // Insert as first child so it paints behind content
        host.insertBefore(layer, host.firstChild);

        host.__fxSheenLayer = { layer, sheen };
        return host.__fxSheenLayer;
      } catch {
        return null;
      }
    };

    const ensureRippleHost = (host) => {
      try {
        if (!host || !host.appendChild) return null;
        let r = host.querySelector && host.querySelector(":scope > .fx-ripple");
        if (r) return r;

        r = document.createElement("span");
        r.className = "fx-ripple";
        r.setAttribute("aria-hidden", "true");

        // Ensure host is positioned (most are already)
        const cs = getComputedStyle(host);
        if (cs.position === "static") host.style.position = "relative";

        host.appendChild(r);
        return r;
      } catch {
        return null;
      }
    };

    const springRebound = (host) => {
      if (!host || !host.style) return;
      if (isReducedMotion()) return;

      // Delay one frame so :active styles settle.
      Frame.after(() => {
        if (!host.isConnected) return;
        if (isDisabled(host)) return;

        const base = (() => {
          try {
            const t = getComputedStyle(host).transform;
            return t && t !== "none" ? t : "";
          } catch {
            return "";
          }
        })();

        const startScale = 0.985;
        const ctl = spring({
          from: startScale,
          to: 1,
          stiffness: 760,
          damping: 44,
          mass: 1,
          precision: 0.001,
          onUpdate: (s) => {
            const sc = clamp(s, 0.92, 1.08);
            Frame.write(() => {
              try {
                withWillChange(host, "transform");
                host.style.transform = base ? `${base} scale3d(${sc}, ${sc}, 1)` : `scale3d(${sc}, ${sc}, 1)`;
              } catch {
                /* noop */
              }
            });
          },
          onComplete: () => {
            Frame.write(() => {
              try {
                host.style.transform = "";
                clearWillChange(host);
              } catch {
                /* noop */
              }
            });
          },
        });

        // Cancel if host disconnected
        Frame.after(() => {
          if (!host.isConnected) ctl.cancel(new DOMException("Canceled", "AbortError"));
        });
      });
    };

    const rippleAt = (host, clientX, clientY) => {
      if (!host || isDisabled(host) || isReducedMotion()) return;

      let rect = null;
      try {
        rect = host.getBoundingClientRect();
      } catch {
        rect = null;
      }
      if (!rect) return;

      const rippleHost = ensureRippleHost(host);
      if (!rippleHost) return;

      const x = clamp(clientX - rect.left, 0, rect.width);
      const y = clamp(clientY - rect.top, 0, rect.height);

      // Create a dot (actual element) so we can spring it
      const dot = document.createElement("span");
      dot.setAttribute("aria-hidden", "true");
      dot.style.position = "absolute";
      dot.style.left = `${x}px`;
      dot.style.top = `${y}px`;
      dot.style.width = "18px";
      dot.style.height = "18px";
      dot.style.borderRadius = "999px";
      dot.style.transform = "translate3d(-50%, -50%, 0) scale3d(0.2, 0.2, 1)";
      dot.style.opacity = String(0.0);
      dot.style.willChange = "transform, opacity";
      dot.style.pointerEvents = "none";

      if (cssSupports.colorMix) {
        dot.style.background =
          "radial-gradient(circle, color-mix(in oklch, var(--color-accent) 26%, transparent), transparent 64%)";
      } else {
        dot.style.background = "radial-gradient(circle, rgba(255,255,255,0.18), transparent 64%)";
      }

      rippleHost.appendChild(dot);

      const maxDim = Math.max(rect.width, rect.height);
      const targetScale = clamp((maxDim / 18) * (1.2 + 0.4 * State.intensity), 6, 18);

      // Spring expansion
      const expand = spring({
        from: 0.2,
        to: targetScale,
        stiffness: 520,
        damping: 36,
        mass: 1,
        precision: 0.001,
        onUpdate: (s) => {
          const sc = clamp(s, 0.2, targetScale * 1.2);
          Frame.write(() => {
            try {
              dot.style.opacity = String(clamp(0.28 * State.intensity + 0.08, 0.08, 0.4));
              dot.style.transform = `translate3d(-50%, -50%, 0) scale3d(${sc}, ${sc}, 1)`;
            } catch {
              /* noop */
            }
          });
        },
      });

      // Fade out after a short moment
      const fadeDelay = Math.round(70 + 120 * (1 - State.intensity));
      const fade = tween({
        duration: 260,
        delay: fadeDelay,
        easing: Easing.outQuint,
        onUpdate: (p) => {
          const op = lerp(clamp(0.28 * State.intensity + 0.08, 0.08, 0.4), 0, p);
          Frame.write(() => {
            try {
              dot.style.opacity = String(op);
            } catch {
              /* noop */
            }
          });
        },
        onComplete: () => {
          Frame.write(() => {
            try {
              if (dot && dot.parentNode) dot.parentNode.removeChild(dot);
            } catch {
              /* noop */
            }
          });
        },
      });

      // Cleanup on cancel
      expand.finished.then((r) => {
        if (r && r.status === "canceled") {
          try {
            if (dot && dot.parentNode) dot.parentNode.removeChild(dot);
          } catch {
            /* noop */
          }
        }
      });
      fade.finished.then((r) => {
        if (r && r.status === "canceled") {
          try {
            if (dot && dot.parentNode) dot.parentNode.removeChild(dot);
          } catch {
            /* noop */
          }
        }
      });
    };

    const showSheen = (host, clientX, clientY) => {
      if (!host || isDisabled(host) || isReducedMotion()) return;
      const ref = ensureSheenLayer(host);
      if (!ref) return;

      let rect = null;
      try {
        rect = host.getBoundingClientRect();
      } catch {
        rect = null;
      }
      if (!rect) return;

      const x = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      const tx = lerp(-18, 18, x);

      Frame.write(() => {
        try {
          ref.layer.style.opacity = String(clamp(0.65 * State.intensity, 0, 0.8));
          ref.sheen.style.opacity = String(clamp(0.8 * State.intensity, 0, 0.9));
          ref.sheen.style.transform = `translate3d(${tx}%, 0, 0) rotate(14deg)`;
        } catch {
          /* noop */
        }
      });
    };

    const hideSheen = (host) => {
      const ref = host && host.__fxSheenLayer ? host.__fxSheenLayer : null;
      if (!ref) return;

      Frame.write(() => {
        try {
          ref.layer.style.opacity = "0";
          ref.sheen.style.opacity = "0";
        } catch {
          /* noop */
        }
      });
    };

    const attach = () => {
      const onPointerDown = safe((e) => {
        if (!e) return;
        const host = findHost(e.target);
        if (!host) return;
        if (isDisabled(host)) return;

        // Ripple
        rippleAt(host, e.clientX, e.clientY);

        // Sheen follows pointer
        showSheen(host, e.clientX, e.clientY);
      });

      const onPointerMove = safe((e) => {
        if (!e) return;
        const host = findHost(e.target);
        if (!host) return;
        if (isDisabled(host)) return;

        // Only track when hovering (desktop)
        if (e.pointerType === "mouse") showSheen(host, e.clientX, e.clientY);
      });

      const onPointerUp = safe((e) => {
        if (!e) return;
        const host = findHost(e.target);
        if (!host) return;
        if (isDisabled(host)) return;

        springRebound(host);
      });

      const onPointerEnter = safe((e) => {
        if (!e) return;
        const host = findHost(e.target);
        if (!host) return;
        if (isDisabled(host)) return;
        if (e.pointerType === "mouse") showSheen(host, e.clientX, e.clientY);
      });

      const onPointerLeave = safe((e) => {
        if (!e) return;
        const host = findHost(e.target);
        if (!host) return;
        hideSheen(host);
      });

      const onKeyDown = safe((e) => {
        if (!e) return;
        const t = e.target && e.target.nodeType === 1 ? e.target : null;
        if (!t) return;

        const host = findHost(t);
        if (!host || isDisabled(host)) return;

        const key = e.key;
        // Keyboard ripple center
        if (key === "Enter" || key === " ") {
          const rect = host.getBoundingClientRect ? host.getBoundingClientRect() : null;
          if (rect) rippleAt(host, rect.left + rect.width / 2, rect.top + rect.height / 2);
        }
      });

      document.addEventListener("pointerdown", onPointerDown, { passive: true, capture: true });
      document.addEventListener("pointermove", onPointerMove, { passive: true, capture: true });
      document.addEventListener("pointerup", onPointerUp, { passive: true, capture: true });
      document.addEventListener("pointercancel", onPointerUp, { passive: true, capture: true });
      document.addEventListener("pointerenter", onPointerEnter, { passive: true, capture: true });
      document.addEventListener("pointerleave", onPointerLeave, { passive: true, capture: true });
      document.addEventListener("keydown", onKeyDown, { passive: true, capture: true });

      State.cleanupFns.push(() => {
        try {
          document.removeEventListener("pointerdown", onPointerDown, true);
          document.removeEventListener("pointermove", onPointerMove, true);
          document.removeEventListener("pointerup", onPointerUp, true);
          document.removeEventListener("pointercancel", onPointerUp, true);
          document.removeEventListener("pointerenter", onPointerEnter, true);
          document.removeEventListener("pointerleave", onPointerLeave, true);
          document.removeEventListener("keydown", onKeyDown, true);
        } catch {
          /* noop */
        }
      });
    };

    return Object.freeze({ attach });
  })();

  /* =========================
     Card Tilt (Hover) + Safe Rect Cache
  ========================= */
  const CardTilt = (() => {
    const tiltMap = new WeakMap();

    const MAX_TILT = () => lerp(4, 9, clamp(State.intensity, 0, 1));

    const getState = (el) => {
      let s = tiltMap.get(el);
      if (!s) {
        s = {
          rect: null,
          x: 0,
          y: 0,
          pending: false,
          cleanup: null,
        };
        tiltMap.set(el, s);
      }
      return s;
    };

    const measureRect = (el, s) => {
      try {
        s.rect = el.getBoundingClientRect();
      } catch {
        s.rect = null;
      }
    };

    const applyTilt = (el, s) => {
      s.pending = false;
      if (!el || !el.isConnected || !s.rect) return;

      const max = MAX_TILT();
      const rx = clamp((-s.y + 0.5) * max * 2, -max, max);
      const ry = clamp((s.x - 0.5) * max * 2, -max, max);

      // Set CSS variables used by components.css hover transform
      try {
        el.style.setProperty("--tilt-x", `${rx.toFixed(3)}deg`);
        el.style.setProperty("--tilt-y", `${ry.toFixed(3)}deg`);
        el.style.setProperty("--tilt-z", `0deg`);
      } catch {
        /* noop */
      }
    };

    const scheduleApply = (el, s) => {
      if (s.pending) return;
      s.pending = true;
      Frame.write(() => applyTilt(el, s));
    };

    const resetTilt = (el) => {
      if (!el || !el.style) return;
      try {
        el.style.setProperty("--tilt-x", "0deg");
        el.style.setProperty("--tilt-y", "0deg");
        el.style.setProperty("--tilt-z", "0deg");
      } catch {
        /* noop */
      }
    };

    const attach = () => {
      const onEnter = safe((e) => {
        if (isReducedMotion()) return;
        if (!e || e.pointerType !== "mouse") return;
        const el = e.target && e.target.closest ? e.target.closest(".task-card") : null;
        if (!el) return;

        const s = getState(el);
        Frame.read(() => measureRect(el, s));
      });

      const onMove = safe((e) => {
        if (isReducedMotion()) return;
        if (!e || e.pointerType !== "mouse") return;
        const el = e.target && e.target.closest ? e.target.closest(".task-card") : null;
        if (!el) return;

        const s = getState(el);
        if (!s.rect) {
          Frame.read(() => measureRect(el, s));
          return;
        }

        const r = s.rect;
        const nx = clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1);
        const ny = clamp((e.clientY - r.top) / Math.max(1, r.height), 0, 1);

        s.x = nx;
        s.y = ny;
        scheduleApply(el, s);
      });

      const onLeave = safe((e) => {
        if (!e) return;
        const el = e.target && e.target.closest ? e.target.closest(".task-card") : null;
        if (!el) return;
        resetTilt(el);
      });

      document.addEventListener("pointerenter", onEnter, { passive: true, capture: true });
      document.addEventListener("pointermove", onMove, { passive: true, capture: true });
      document.addEventListener("pointerleave", onLeave, { passive: true, capture: true });

      State.cleanupFns.push(() => {
        try {
          document.removeEventListener("pointerenter", onEnter, true);
          document.removeEventListener("pointermove", onMove, true);
          document.removeEventListener("pointerleave", onLeave, true);
        } catch {
          /* noop */
        }
      });

      // Keep rects accurate on resize
      if (cssSupports.ro) {
        const ro = new ResizeObserver(
          safe((entries) => {
            if (!entries) return;
            for (let i = 0; i < entries.length; i++) {
              const target = entries[i] && entries[i].target ? entries[i].target : null;
              if (!target || !target.classList || !target.classList.contains("task-card")) continue;
              const s = getState(target);
              Frame.read(() => measureRect(target, s));
            }
          })
        );

        Frame.after(() => {
          try {
            const cards = document.querySelectorAll(".task-card");
            for (let i = 0; i < cards.length; i++) ro.observe(cards[i]);
          } catch {
            /* noop */
          }
        });

        State.cleanupFns.push(() => {
          try {
            ro.disconnect();
          } catch {
            /* noop */
          }
        });
      }
    };

    return Object.freeze({ attach, resetTilt });
  })();

  /* =========================
     Scroll FX
     - Velocity detection
     - Parallax (subtle)
     - Dynamic header shadow + sheen
     - Scroll progress indicator (transform-only)
     - Scroll reveal (stagger)
  ========================= */
  const ScrollFX = (() => {
    const trackers = new Map();

    const progressEl = () => document.getElementById("scroll-progress");
    const topbarEl = () => document.querySelector(".app-topbar");
    const brandMarkEl = () => document.querySelector(".brand-mark");

    const ensureProgressTransformMode = () => {
      const el = progressEl();
      if (!el) return;
      try {
        el.style.width = "100%";
        el.style.transformOrigin = "0 0";
        if (!el.__progressTransformMode) {
          el.style.transform = "scale3d(0,1,1)";
          el.__progressTransformMode = true;
        }
      } catch {
        /* noop */
      }
    };

    const pickShadowToken = (elev, speed) => {
      const v = Math.abs(speed);
      const boost = clamp(v / 2800, 0, 1) * 0.25;
      const e = clamp(elev + boost, 0, 1);

      if (e < 0.16) return "var(--shadow-sm)";
      if (e < 0.58) return "var(--shadow-md)";
      return "var(--shadow-lg)";
    };

    const updateTopbar = (scrollTop, velocityPxS) => {
      // Use token-based switches, no hard-coded shadow values.
      const elev = clamp(scrollTop / 28, 0, 1);
      const shadow = pickShadowToken(elev, velocityPxS);

      // Shine increases slightly with velocity and decreases with depth.
      const v = Math.abs(velocityPxS);
      const kV = clamp(v / 2600, 0, 1);
      const shine = clamp(0.30 + 0.55 * kV * State.intensity - 0.18 * elev, 0.12, 0.90);

      setRootStyle("--topbar-shadow", shadow);
      setRootStyle("--topbar-shine-opacity", String(shine));
    };

    const updateProgress = (scrollTop, scrollHeight, clientHeight) => {
      const el = progressEl();
      if (!el) return;

      const denom = Math.max(1, scrollHeight - clientHeight);
      const p = clamp(scrollTop / denom, 0, 1);

      Frame.write(() => {
        try {
          el.style.transform = `scale3d(${p}, 1, 1)`;
          el.style.opacity = String(scrollHeight > clientHeight + 2 ? 0.95 : 0.0);
        } catch {
          /* noop */
        }
      });
    };

    const applyParallax = (scrollTop, velocityPxS) => {
      if (isReducedMotion()) return;
      const brand = brandMarkEl();
      if (!brand) return;

      const depth = clamp(parseUnitFloat(getComputedStyle(ROOT).getPropertyValue("--motion-parallax"), 0.6), 0, 1);
      const y = -scrollTop * 0.03 * depth;
      const wobble = clamp(velocityPxS / 1400, -1, 1) * 2.2 * State.intensity;

      Frame.write(() => {
        try {
          withWillChange(brand, "transform");
          brand.style.transform = `translate3d(0, ${y + wobble}px, 0)`;
        } catch {
          /* noop */
        }
      });
    };

    const getVelocity = (prevTop, nextTop, dtMs) => {
      const dt = Math.max(1, dtMs) / 1000;
      return (nextTop - prevTop) / dt;
    };

    const ensureTracker = (el) => {
      if (!el) return null;
      let t = trackers.get(el);
      if (t) return t;

      t = {
        lastTop: 0,
        lastTs: 0,
        velocity: 0,
        pending: false,
      };
      trackers.set(el, t);
      return t;
    };

    const onScroll = safe((e) => {
      const el = e && e.target && e.target.nodeType === 1 ? e.target : null;
      if (!el) return;

      const t = ensureTracker(el);
      if (!t) return;

      if (t.pending) return;
      t.pending = true;

      Frame.addTicker((ts) => {
        t.pending = false;

        let top = 0;
        let sh = 0;
        let ch = 0;

        try {
          top = el.scrollTop || 0;
          sh = el.scrollHeight || 0;
          ch = el.clientHeight || 0;
        } catch {
          return false;
        }

        const prevTop = t.lastTop;
        const prevTs = t.lastTs || ts;
        const vel = getVelocity(prevTop, top, ts - prevTs);

        t.lastTop = top;
        t.lastTs = ts;
        t.velocity = vel;

        State.lastScrollVelocity = vel;
        State.lastPrimaryScrollTop = top;

        ensureProgressTransformMode();
        updateProgress(top, sh, ch);
        updateTopbar(top, vel);
        applyParallax(top, vel);

        return false; // single tick
      });

      Frame.request();
    });

    // Reveal observer (stagger on entry)
    const revealObserved = new WeakSet();
    let io = null;

    const revealCandidatesSelector =
      ".task-card, .panel, .sidebar-card, .kanban-col, .calendar-grid > *, .insights-metrics > *";

    const revealElements = (elements, baseDelayMs) => {
      if (isReducedMotion()) return;

      const list = Array.isArray(elements) ? elements : elements ? Array.from(elements) : [];
      const delay0 = Math.max(0, parseUnitFloat(baseDelayMs, 0));
      const each = Math.max(0, Math.round(24 + 26 * State.intensity));

      // Sort by visual position
      list.sort((a, b) => {
        try {
          return a.getBoundingClientRect().top - b.getBoundingClientRect().top;
        } catch {
          return 0;
        }
      });

      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!el || el.nodeType !== 1) continue;
        if (revealObserved.has(el)) continue;
        revealObserved.add(el);

        animateInPlace(el, {
          fromOpacity: 0,
          toOpacity: 1,
          fromY: 12,
          toY: 0,
          fromScale: 0.985,
          toScale: 1,
          duration: 460,
          delay: delay0 + i * each,
          easing: Easing.out,
        });
      }
    };

    const initRevealObserver = () => {
      if (!cssSupports.io) return;

      io = new IntersectionObserver(
        safe((entries) => {
          if (!entries || !entries.length) return;
          const batch = [];
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (!entry || !entry.isIntersecting) continue;
            const el = entry.target;
            if (!el || el.nodeType !== 1) continue;
            if (revealObserved.has(el)) continue;
            batch.push(el);
          }
          if (batch.length) revealElements(batch, 0);
        }),
        {
          root: null,
          threshold: 0.12,
          rootMargin: "40px 0px 60px 0px",
        }
      );

      const observeAll = () => {
        if (!io) return;
        let nodes = [];
        try {
          nodes = Array.from(document.querySelectorAll(revealCandidatesSelector));
        } catch {
          nodes = [];
        }
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          if (!el || revealObserved.has(el)) continue;
          io.observe(el);
        }
      };

      // Initial observe
      Frame.after(observeAll);

      // Observe new content via MutationObserver
      const mo = new MutationObserver(
        safe((mutations) => {
          if (!mutations) return;
          const added = [];
          for (let i = 0; i < mutations.length; i++) {
            const m = mutations[i];
            if (!m || !m.addedNodes) continue;
            for (let j = 0; j < m.addedNodes.length; j++) {
              const n = m.addedNodes[j];
              if (!n || n.nodeType !== 1) continue;
              const el = n;
              if (el.matches && el.matches(revealCandidatesSelector)) added.push(el);
              if (el.querySelectorAll) {
                const sub = el.querySelectorAll(revealCandidatesSelector);
                for (let k = 0; k < sub.length; k++) added.push(sub[k]);
              }
            }
          }
          if (!added.length || !io) return;
          for (let i = 0; i < added.length; i++) {
            const el = added[i];
            if (!el || revealObserved.has(el)) continue;
            io.observe(el);
          }
        })
      );

      try {
        mo.observe(document.body, { childList: true, subtree: true });
      } catch {
        /* noop */
      }

      State.cleanupFns.push(() => {
        try {
          mo.disconnect();
        } catch {
          /* noop */
        }
      });

      State.cleanupFns.push(() => {
        try {
          if (io) io.disconnect();
        } catch {
          /* noop */
        }
        io = null;
      });
    };

    const attach = () => {
      ensureProgressTransformMode();

      // Attach scroll listeners to known scrollers (safe even if some are missing).
      const candidates = [
        document.getElementById("task-scroller"),
        document.getElementById("kanban-board"),
        document.getElementById("calendar-grid"),
        document.querySelector(".view-insights .view-body"),
        document.querySelector(".view-settings .view-body"),
        document.querySelector(".sidebar-panels"),
      ].filter(Boolean);

      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        try {
          el.addEventListener("scroll", onScroll, { passive: true });
          State.cleanupFns.push(() => {
            try {
              el.removeEventListener("scroll", onScroll);
            } catch {
              /* noop */
            }
          });
        } catch {
          /* noop */
        }
      }

      // As a fallback, listen on capture for scroll events from any overflow container.
      // This keeps progress/shadow reactive even when UIEngine changes active scrollers.
      document.addEventListener("scroll", onScroll, { passive: true, capture: true });
      State.cleanupFns.push(() => {
        try {
          document.removeEventListener("scroll", onScroll, true);
        } catch {
          /* noop */
        }
      });

      initRevealObserver();
    };

    return Object.freeze({
      attach,
      revealElements,
      getLastVelocity: () => State.lastScrollVelocity,
    });
  })();

  /* =========================
     View Transitions
     - Crossfade + depth blur
     - Shared element morph (data-shared-id matching)
     - Stagger entrance for target view
  ========================= */
  const ViewTransitions = (() => {
    const findVisibleView = () => {
      try {
        return document.querySelector(".view:not([hidden])");
      } catch {
        return null;
      }
    };

    const findViewById = (viewId) => {
      if (!viewId) return null;
      const id = viewId.startsWith("view-") ? viewId : `view-${viewId}`;
      try {
        return document.getElementById(id);
      } catch {
        return null;
      }
    };

    const collectSharedPairs = (fromView, toView) => {
      if (!fromView || !toView) return [];
      let fromEls = [];
      let toEls = [];
      try {
        fromEls = Array.from(fromView.querySelectorAll("[data-shared-id]"));
        toEls = Array.from(toView.querySelectorAll("[data-shared-id]"));
      } catch {
        return [];
      }

      const toMap = new Map();
      for (let i = 0; i < toEls.length; i++) {
        const el = toEls[i];
        const id = el && el.getAttribute ? el.getAttribute("data-shared-id") : null;
        if (!id) continue;
        toMap.set(id, el);
      }

      const pairs = [];
      for (let i = 0; i < fromEls.length; i++) {
        const el = fromEls[i];
        const id = el && el.getAttribute ? el.getAttribute("data-shared-id") : null;
        if (!id) continue;
        const target = toMap.get(id);
        if (target) pairs.push([el, target]);
      }
      return pairs;
    };

    const transition = async (toViewId, opts) => {
      const o = opts || {};
      const fromView = o.fromViewEl || findVisibleView();
      const toView = o.toViewEl || findViewById(toViewId);

      if (!toView || toView === fromView) return;

      // Ensure toView present
      Frame.write(() => {
        try {
          toView.hidden = false;
        } catch {
          /* noop */
        }
      });

      if (isReducedMotion()) {
        Frame.write(() => {
          try {
            if (fromView) fromView.hidden = true;
            toView.hidden = false;
          } catch {
            /* noop */
          }
        });
        return;
      }

      const duration = parseUnitFloat(o.duration, 420);
      const easing = typeof o.easing === "function" ? o.easing : Easing.out;
      const blurPx = clamp(parseUnitFloat(o.blurPx, 10), 0, 18);

      const allowBlur = State.intensity >= 0.55;

      // Prepare styles (write)
      Frame.write(() => {
        try {
          withWillChange(toView, "opacity, transform, filter");
          toView.style.opacity = "0";
          toView.style.transform = "translate3d(0, 10px, 0)";
          if (allowBlur) toView.style.filter = `blur(${blurPx}px)`;
          toView.style.pointerEvents = "none";

          if (fromView) {
            withWillChange(fromView, "opacity, transform, filter");
            fromView.style.pointerEvents = "none";
          }
        } catch {
          /* noop */
        }
      });

      // Let styles commit
      await Frame.nextFrame();

      // Shared element morphs (optional)
      const pairs = collectSharedPairs(fromView, toView);
      const morphControllers = [];
      for (let i = 0; i < pairs.length; i++) {
        const [a, b] = pairs[i];
        morphControllers.push(Shared.morph(a, b, { duration: duration, easing, blurPx: blurPx }));
      }

      // Crossfade views
      const inCtl = tween({
        duration,
        easing,
        onUpdate: (p) => {
          const op = p;
          const y = lerp(10, 0, p);
          Frame.write(() => {
            try {
              toView.style.opacity = String(op);
              toView.style.transform = `translate3d(0, ${y}px, 0)`;
              if (allowBlur) toView.style.filter = `blur(${lerp(blurPx, 0, p)}px)`;
            } catch {
              /* noop */
            }
          });

          if (fromView) {
            const out = 1 - p;
            const y2 = lerp(0, -8, p);
            Frame.write(() => {
              try {
                fromView.style.opacity = String(out);
                fromView.style.transform = `translate3d(0, ${y2}px, 0)`;
                if (allowBlur) fromView.style.filter = `blur(${lerp(0, blurPx, p)}px)`;
              } catch {
                /* noop */
              }
            });
          }
        },
      });

      await inCtl.finished;

      // Finish and cleanup
      Frame.write(() => {
        try {
          if (fromView) {
            fromView.hidden = true;
            fromView.style.opacity = "";
            fromView.style.transform = "";
            fromView.style.filter = "";
            fromView.style.pointerEvents = "";
            clearWillChange(fromView);
          }

          toView.hidden = false;
          toView.style.opacity = "";
          toView.style.transform = "";
          toView.style.filter = "";
          toView.style.pointerEvents = "";
          clearWillChange(toView);
        } catch {
          /* noop */
        }
      });

      // Stagger in visible content of destination view
      const targets = [];
      try {
        targets.push(...toView.querySelectorAll(".panel, .task-card, .kanban-col, .calendar-grid > *, .insights-metrics > *"));
      } catch {
        /* noop */
      }
      if (targets.length) staggerIn(targets.slice(0, 24), { each: 24, duration: 520, fromY: 12, fromScale: 0.985 });

      // Ensure morphs are done; cancel any stragglers safely
      for (let i = 0; i < morphControllers.length; i++) {
        try {
          const r = await morphControllers[i].finished;
          if (r && r.status === "canceled") {
            /* noop */
          }
        } catch {
          /* noop */
        }
      }
    };

    return Object.freeze({ transition });
  })();

  /* =========================
     Public Init / Destroy
  ========================= */
  const init = (opts) => {
    if (State.inited || State.destroyed) return App.MotionEngine;

    State.inited = true;

    // Intensity: prefer dataset, then CSS var, fallback 1.
    const dsIntensity = getDataset(ROOT, "motionIntensity");
    setIntensity(parseUnitFloat(dsIntensity, parseUnitFloat(ROOT.getAttribute("data-motion-intensity"), 1)));

    initReducedMotionListener();
    syncReducedMotion();

    // Ensure topbar tokens exist
    setRootStyle("--topbar-shadow", "var(--shadow-md)");

    // Attach systems
    ButtonFX.attach();
    CardTilt.attach();
    ScrollFX.attach();

    // Optional: initial reveal for already-visible sections (fast, non-blocking)
    Frame.after(() => {
      if (isReducedMotion()) return;
      let initial = [];
      try {
        initial = Array.from(document.querySelectorAll(".panel, .sidebar-card")).slice(0, 16);
      } catch {
        initial = [];
      }
      if (initial.length) ScrollFX.revealElements(initial, 0);
    });

    // Keep system resilient if called multiple times
    if (opts && typeof opts.intensity === "number") setIntensity(opts.intensity);

    return App.MotionEngine;
  };

  const destroy = () => {
    if (State.destroyed) return;
    State.destroyed = true;

    cancelAll();

    const fns = State.cleanupFns.splice(0, State.cleanupFns.length);
    for (let i = 0; i < fns.length; i++) safe(fns[i])();

    State.inited = false;
  };

  /* =========================
     Public API
  ========================= */
  App.MotionEngine = Object.freeze({
    __isMotionEngine: true,

    // Lifecycle
    init,
    destroy,

    // Motion controls
    isReducedMotion,
    getIntensity,
    setIntensity,

    // Frame scheduler (for other engines: read/write separation)
    frame: Object.freeze({
      read: Frame.read,
      write: Frame.write,
      after: Frame.after,
      nextFrame: Frame.nextFrame,
    }),

    // Easing
    easing: Easing,

    // Core animators
    tween,
    spring,

    // Helpers
    animateInPlace,

    // FLIP
    flip: FLIP.flip,
    captureFlip: FLIP.capture,
    playFlip: FLIP.play,

    // Stagger
    staggerIn,

    // Shared transitions
    sharedMorph: Shared.morph,

    // View transitions
    transitionView: ViewTransitions.transition,

    // Telemetry
    getScrollVelocity: ScrollFX.getLastVelocity,

    // Safety
    cancelAll,

    // Capability flags
    supports: cssSupports,
  });
})();