(function () {
  "use strict";
  const NS = "zhvi-helper";
  const C = {
    BG: `${NS}-btn-group`,
    T: `${NS}-translate-btn`,
    RY: `${NS}-retry-btn`,
    RS: `${NS}-restore-btn`,
    BUSY: `${NS}-btn-busy`,
    TOAST: `${NS}-toast`,
    TOAST_SHOW: `${NS}-toast--show`,
    AUTO: `${NS}-auto-toggle`,
    AUTO_ON: `${NS}-auto-toggle--active`,
    HISTORY_LIMIT: 8,
    AUTO_CONCURRENCY: 4,
    AUTO_DEBOUNCE: 140,
    AUTO_MIN_RETRY: 900,
    AUTO_FAIL_BACKOFF: 6000,
    AUTO_RESTORE_COOLDOWN: 15000,
    AUTO_ERR_TOAST_COOLDOWN: 5000,
    VIEWPORT_MARGIN: 280,
    TIME_BASE_SHORT: 18000,
    TIME_BASE_LONG: 32000,
    TIME_PER_K: 4000,
    TIME_MAX: 120000,
    RETRY_MSG: 1,
    SHORT_SENTENCE: 72,
    SPLIT_MIN: 90,
    SPLIT_MAX: 220
  };
  const SKIP = [`.${C.BG}`, `.${C.AUTO}`, `.${C.TOAST}`].join(",");
  const EDITABLE = [
    "[contenteditable='true']",
    "[contenteditable='plaintext-only']",
    "textarea:not([readonly]):not([disabled])",
    "input[type='text']:not([readonly]):not([disabled])",
    "input[type='search']:not([readonly]):not([disabled])",
    "input[type='email']:not([readonly]):not([disabled])",
    "input[type='url']:not([readonly]):not([disabled])",
    "input[type='tel']:not([readonly]):not([disabled])",
    "[role='textbox']"
  ].join(",");

  const tracked = new Map();
  const cache = new Map();
  const autoQueue = [];
  const autoQueueSet = new Set();
  const autoLastSig = new WeakMap();
  const autoNextAt = new WeakMap();
  const autoManualLock = new WeakSet();
  let toastEl = null;
  let toastTimer = null;
  let autoBtn = null;
  let runtimeDead = false;
  let autoEnabled = false;
  let autoWorkers = 0;
  let autoSweepTimer = null;
  let syncQueued = false;
  let lastAutoErrToastAt = 0;
  let io = null;
  let mo = null;
  let lastUrl = window.location.href;

  const hasRt = () => {
    try {
      return Boolean(chrome?.runtime?.id);
    } catch {
      return false;
    }
  };
  const isCtxDead = (e) =>
    String(e instanceof Error ? e.message : e || "")
      .toLowerCase()
      .includes("extension context invalidated");
  const hasZh = (s) => /[\u3400-\u9fff]/.test(String(s || ""));
  const norm = (s) =>
    String(s || "").replace(/\u00a0/g, " ").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
  const isShort = (t) => {
    const s = String(t || "").trim();
    if (!s || s.length > C.SHORT_SENTENCE || /\n/.test(s)) return false;
    return (s.match(/[。！？!?]/g) || []).length <= 1;
  };
  const isVisible = (el) => {
    if (!(el instanceof HTMLElement)) return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8;
  };
  const nearViewport = (el) => {
    const r = el.getBoundingClientRect();
    return (
      r.bottom >= -C.VIEWPORT_MARGIN &&
      r.top <= window.innerHeight + C.VIEWPORT_MARGIN &&
      r.right >= -C.VIEWPORT_MARGIN &&
      r.left <= window.innerWidth + C.VIEWPORT_MARGIN
    );
  };
  function isValid(el) {
    if (!(el instanceof HTMLElement) || !document.contains(el)) return false;
    if (el.closest(SKIP)) return false;
    const p = el.parentElement;
    if (p) {
      const pe = p.closest(EDITABLE);
      if (pe && pe !== el) return false;
    }
    if (el.hasAttribute("disabled") || el.hasAttribute("readonly")) return false;
    if (el.getAttribute("aria-disabled") === "true") return false;
    if (el instanceof HTMLInputElement && el.type === "hidden") return false;
    return isVisible(el);
  }
  function toast(msg, err) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = C.TOAST;
      document.documentElement.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.toggle(`${C.TOAST}--error`, Boolean(err));
    toastEl.classList.add(C.TOAST_SHOW);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl && toastEl.classList.remove(C.TOAST_SHOW), 1800);
  }
  function killRt(msg) {
    if (runtimeDead) return;
    runtimeDead = true;
    autoEnabled = false;
    clearAuto();
    renderAutoBtn();
    toast(msg || "扩展上下文失效，请刷新页面。", true);
  }
  function splitByLen(text, maxLen) {
    const src = String(text || "").trim();
    if (!src) return [];
    if (src.length <= maxLen) return [src];
    const out = [];
    let rest = src;
    while (rest.length > maxLen) {
      let cut = rest.lastIndexOf("。", maxLen);
      if (cut < 0) cut = rest.lastIndexOf("！", maxLen);
      if (cut < 0) cut = rest.lastIndexOf("？", maxLen);
      if (cut < 0) cut = rest.lastIndexOf("；", maxLen);
      if (cut < 0) cut = rest.lastIndexOf(".", maxLen);
      if (cut < 0) cut = rest.lastIndexOf("!", maxLen);
      if (cut < 0) cut = rest.lastIndexOf("?", maxLen);
      cut = cut < Math.floor(maxLen * 0.45) ? maxLen : cut + 1;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out.filter(Boolean);
  }
  function splitPara(text) {
    const src = String(text || "").replace(/\r/g, "").trim();
    if (!src) return [];
    if (src.length < C.SPLIT_MIN) return [src];
    const ps = src.split(/\n+/).map((x) => x.trim()).filter(Boolean);
    if (ps.length <= 1) return splitByLen(src, C.SPLIT_MAX);
    const out = [];
    for (const p of ps) out.push(...(p.length <= C.SPLIT_MAX ? [p] : splitByLen(p, C.SPLIT_MAX)));
    return out.filter(Boolean);
  }
  function expandItems(items) {
    const expanded = [];
    const plan = new Map();
    for (const it of items) {
      const parts = splitPara(String(it.text ?? ""));
      if (parts.length <= 1) {
        expanded.push({ id: it.id, text: String(it.text ?? "") });
        plan.set(it.id, { k: "single", ids: [it.id] });
        continue;
      }
      const ids = [];
      for (let i = 0; i < parts.length; i += 1) {
        const pid = `${it.id}__p${i}`;
        ids.push(pid);
        expanded.push({ id: pid, text: parts[i] });
      }
      plan.set(it.id, { k: "parts", ids });
    }
    return { expanded, plan };
  }
  function mergeExpanded(items, plan, map) {
    const out = {};
    for (const s of items) {
      const p = plan.get(s.id);
      if (!p) continue;
      if (p.k === "single") out[s.id] = String(map[p.ids[0]] ?? "").trim();
      else out[s.id] = p.ids.map((id) => String(map[id] ?? "").trim()).join("\n\n").trim();
    }
    return out;
  }
  function timeoutMs(items) {
    const long = (Array.isArray(items) ? items : []).some((it) => !isShort(it?.text ?? ""));
    const base = long ? C.TIME_BASE_LONG : C.TIME_BASE_SHORT;
    const chars = (Array.isArray(items) ? items : []).reduce((n, it) => n + String(it?.text ?? "").length, 0);
    return Math.min(C.TIME_MAX, base + Math.ceil(chars / 1000) * C.TIME_PER_K);
  }
  function normOut(t) {
    return String(t || "")
      .replace(/\u00a0/g, " ")
      .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
      .replace(/([:;!?])([^\s])/g, "$1 $2")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }
  const isZhChar = (ch) => /[\u3400-\u9fff]/.test(ch);
  function splitMixedByChinese(text) {
    const source = String(text ?? "");
    if (!source) return [];
    const parts = [];
    let buffer = "";
    let currentZh = null;
    for (const ch of source) {
      const zh = isZhChar(ch);
      if (currentZh === null) {
        currentZh = zh;
        buffer = ch;
        continue;
      }
      if (zh === currentZh) {
        buffer += ch;
      } else {
        parts.push({ text: buffer, isZh: currentZh });
        buffer = ch;
        currentZh = zh;
      }
    }
    if (buffer) parts.push({ text: buffer, isZh: Boolean(currentZh) });
    return parts;
  }
  function buildChineseOnlyRequestItems(sourceItems) {
    const requestItems = [];
    const planBySourceId = new Map();
    for (const source of sourceItems) {
      const sid = String(source.id);
      const parts = splitMixedByChinese(source.text);
      const planParts = [];
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (part.isZh && part.text.trim()) {
          const reqId = `${sid}__c${i}`;
          requestItems.push({ id: reqId, text: part.text });
          planParts.push({ isZh: true, reqId, raw: part.text });
        } else {
          planParts.push({ isZh: false, reqId: "", raw: part.text });
        }
      }
      planBySourceId.set(sid, planParts);
    }
    return { requestItems, planBySourceId };
  }
  function rebuildChineseOnlyResult(sourceItems, planBySourceId, translatedMap) {
    const merged = {};
    for (const source of sourceItems) {
      const sid = String(source.id);
      const planParts = planBySourceId.get(sid) || [{ isZh: false, reqId: "", raw: String(source.text ?? "") }];
      let out = "";
      for (const part of planParts) {
        if (part.isZh && part.reqId) {
          const translated = normOut(translatedMap?.[part.reqId] ?? "");
          out += translated || String(part.raw ?? "");
        } else {
          out += String(part.raw ?? "");
        }
      }
      merged[sid] = out;
    }
    return merged;
  }
  function reqOnce(items, opts = {}) {
    const t = timeoutMs(items);
    return new Promise((resolve, reject) => {
      if (runtimeDead || !hasRt()) return reject(new Error("Extension runtime unavailable."));
      let done = false;
      const tm = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error(`Translation request timed out after ${t}ms`));
      }, t);
      try {
        chrome.runtime.sendMessage(
          {
            type: "zhvi.translate",
            items,
            forceFresh: Boolean(opts.forceFresh),
            context: String(opts.context || ""),
            preferSingleRequest: Boolean(opts.preferSingleRequest)
          },
          (resp) => {
            if (done) return;
            done = true;
            clearTimeout(tm);
            let rtErr = null;
            try {
              rtErr = chrome.runtime.lastError;
            } catch (e) {
              if (isCtxDead(e)) killRt("扩展已更新，请刷新页面。");
              return reject(e instanceof Error ? e : new Error(String(e)));
            }
            if (rtErr) {
              const e = new Error(rtErr.message);
              if (isCtxDead(e)) killRt("扩展已更新，请刷新页面。");
              return reject(e);
            }
            if (!resp || resp.ok !== true || !resp.translations || typeof resp.translations !== "object") {
              return reject(new Error(resp?.error || "Translation request failed."));
            }
            resolve(resp.translations);
          }
        );
      } catch (e) {
        clearTimeout(tm);
        if (isCtxDead(e)) killRt("扩展已更新，请刷新页面。");
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }
  async function req(items, opts = {}) {
    let last = null;
    for (let i = 0; i <= C.RETRY_MSG; i += 1) {
      try {
        return await reqOnce(items, opts);
      } catch (e) {
        last = e;
        const m = String(e instanceof Error ? e.message : e || "").toLowerCase();
        if (i < C.RETRY_MSG && (m.includes("timeout") || m.includes("timed out"))) {
          await new Promise((r) => setTimeout(r, 300 * (i + 1)));
          continue;
        }
        throw e;
      }
    }
    throw last || new Error("Translation request failed.");
  }

  function nodePath(root, node) {
    const p = [];
    let cur = node;
    while (cur && cur !== root) {
      const pa = cur.parentNode;
      if (!pa) return null;
      const idx = Array.prototype.indexOf.call(pa.childNodes, cur);
      if (idx < 0) return null;
      p.push(idx);
      cur = pa;
    }
    if (cur !== root) return null;
    p.reverse();
    return p;
  }
  function resolvePath(root, path) {
    if (!Array.isArray(path)) return null;
    let cur = root;
    for (const idx of path) {
      if (!cur || !cur.childNodes || idx < 0 || idx >= cur.childNodes.length) return null;
      cur = cur.childNodes[idx];
    }
    return cur;
  }
  function collectPayload(target) {
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
      const raw = target.value;
      if (!norm(raw) || !hasZh(raw)) return { kind: "value", segments: [] };
      return { kind: "value", segments: [{ id: "0", text: raw }] };
    }
    const segments = [];
    const w = document.createTreeWalker(target, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (p.closest(SKIP)) return NodeFilter.FILTER_REJECT;
        const tag = p.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return NodeFilter.FILTER_REJECT;
        const raw = node.nodeValue || "";
        if (!raw.trim() || !hasZh(raw)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let cur = w.nextNode();
    while (cur) {
      const raw = cur.nodeValue || "";
      const m = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
      const pre = m ? m[1] : "";
      const core = m ? m[2] : raw;
      const suf = m ? m[3] : "";
      const path = nodePath(target, cur);
      if (core.trim() && path) segments.push({ id: String(segments.length), path, prefix: pre, core, suffix: suf });
      cur = w.nextNode();
    }
    return { kind: "nodes", segments };
  }
  function collectFromSnapshot(snap) {
    if (!snap) return { payload: { kind: "nodes", segments: [] }, root: null };
    if (snap.kind === "value") {
      const raw = String(snap.value ?? "");
      if (!norm(raw) || !hasZh(raw)) return { payload: { kind: "value", segments: [] }, root: null };
      return { payload: { kind: "value", segments: [{ id: "0", text: raw }] }, root: null };
    }
    const root = document.createElement("div");
    root.innerHTML = String(snap.html ?? "");
    return { payload: collectPayload(root), root };
  }
  function getContext(target, snapData) {
    const root = snapData?.root || target;
    const raw = root instanceof HTMLElement ? root.innerText || root.textContent || "" : root?.textContent || "";
    return norm(raw);
  }
  function makeSnapshot(target, payload) {
    if (payload.kind === "value") {
      return {
        kind: "value",
        value: target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement ? target.value : ""
      };
    }
    return { kind: "nodes", html: target.innerHTML };
  }
  function applySnapshot(target, snap) {
    if (!snap) return false;
    if (snap.kind === "value") {
      if (!(target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement)) return false;
      target.value = snap.value;
      dispatchInput(target);
      return true;
    }
    if (snap.kind === "nodes") {
      target.innerHTML = snap.html;
      return true;
    }
    return false;
  }
  function dispatchInput(target) {
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
    try {
      target.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true }));
    } catch {
      target.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    }
    target.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
  }
  async function resolveWithCache(items, useCache) {
    const out = {};
    const { expanded, plan } = expandItems(items);
    const byText = new Map();
    for (const it of expanded) {
      if (useCache && cache.has(it.text)) out[it.id] = cache.get(it.text);
      else {
        if (!byText.has(it.text)) byText.set(it.text, []);
        byText.get(it.text).push(it.id);
      }
    }
    const pending = Array.from(byText.keys()).map((text, i) => ({ id: `u${i}`, text }));
    if (pending.length) {
      const tr = await req(pending, { forceFresh: !useCache });
      for (const p of pending) {
        const txt = normOut(tr[p.id] ?? "");
        cache.set(p.text, txt);
        for (const id of byText.get(p.text) || []) out[id] = txt;
      }
    }
    return mergeExpanded(items, plan, out);
  }
  async function resolveWithContext(items, opts = {}) {
    const out = {};
    const { expanded, plan } = expandItems(items);
    const pending = [];
    for (const it of expanded) {
      if (!opts.forceFresh && opts.useCache && cache.has(it.text)) out[it.id] = cache.get(it.text);
      else pending.push(it);
    }
    if (pending.length) {
      const tr = await req(pending, {
        forceFresh: Boolean(opts.forceFresh),
        context: String(opts.contextText || ""),
        preferSingleRequest: true
      });
      for (const p of pending) {
        const txt = normOut(tr[p.id] ?? "");
        out[p.id] = txt;
        cache.set(p.text, txt);
      }
    }
    return mergeExpanded(items, plan, out);
  }
  const sigOf = (target) => {
    const raw =
      target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target.value : target.textContent || "";
    const s = norm(raw);
    return !s ? "" : s.length > 5000 ? `${s.slice(0, 5000)}::len=${s.length}` : s;
  };
  const clearAuto = () => {
    autoQueue.length = 0;
    autoQueueSet.clear();
  };
  function removeAutoTarget(target) {
    autoQueueSet.delete(target);
    for (let i = autoQueue.length - 1; i >= 0; i -= 1) if (autoQueue[i]?.target === target) autoQueue.splice(i, 1);
  }
  function skipAuto(target, sig) {
    if (!sig) return true;
    if (autoLastSig.get(target) === sig) return true;
    return Date.now() < (autoNextAt.get(target) || 0);
  }
  function btn(label, title, cls, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.addEventListener("click", onClick);
    return b;
  }
  function setBusy(ui, busy) {
    ui.busy = busy;
    ui.translateBtn.disabled = busy;
    ui.retryBtn.disabled = busy;
    ui.restoreBtn.disabled = busy || ui.history.length === 0;
    ui.group.classList.toggle(C.BUSY, busy);
  }
  function pushHistory(ui, target, snap) {
    ui.history.push({ target, snapshot: snap });
    if (ui.history.length > C.HISTORY_LIMIT) ui.history.shift();
    ui.restoreBtn.disabled = ui.busy || ui.history.length === 0;
  }
  function createGroup(target) {
    const g = document.createElement("div");
    g.className = C.BG;
    const t = btn("译", "翻译为越南语", C.T, (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleTranslate(target);
    });
    const ry = btn("重", "重新翻译（忽略缓存）", C.RY, (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleRetranslate(target);
    });
    const rs = btn("还", "恢复上一次翻译", C.RS, (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleRestore(target);
    });
    g.appendChild(t);
    g.appendChild(ry);
    g.appendChild(rs);
    document.documentElement.appendChild(g);
    return { group: g, translateBtn: t, retryBtn: ry, restoreBtn: rs, history: [], lastSourceSnapshot: null, busy: false, inView: false };
  }
  function renderAutoBtn() {
    if (!autoBtn) return;
    autoBtn.disabled = runtimeDead;
    autoBtn.classList.toggle(C.AUTO_ON, autoEnabled && !runtimeDead);
    autoBtn.textContent = runtimeDead ? "自动译:失效" : autoEnabled ? "自动译:开" : "自动译:关";
  }
  function queueSync() {
    if (syncQueued) return;
    syncQueued = true;
    requestAnimationFrame(() => {
      syncQueued = false;
      syncTargets();
      placeGroups();
      if (autoEnabled && !runtimeDead) scheduleAutoSweep();
    });
  }
  function disableAuto(opts = {}) {
    const wasEnabled = autoEnabled;
    autoEnabled = false;
    clearAuto();
    renderAutoBtn();
    if (wasEnabled && opts.withToast) toast(opts.withToast);
  }
  function handleUrlChanged() {
    const next = window.location.href;
    if (next === lastUrl) return;
    lastUrl = next;
    disableAuto({ withToast: "页面已切换，自动翻译已关闭。" });
    queueSync();
  }
  function watchUrlChange() {
    window.addEventListener("popstate", handleUrlChanged, true);
    window.addEventListener("hashchange", handleUrlChanged, true);
    const rawPushState = history.pushState;
    const rawReplaceState = history.replaceState;
    if (typeof rawPushState === "function") {
      history.pushState = function (...args) {
        const result = rawPushState.apply(this, args);
        handleUrlChanged();
        return result;
      };
    }
    if (typeof rawReplaceState === "function") {
      history.replaceState = function (...args) {
        const result = rawReplaceState.apply(this, args);
        handleUrlChanged();
        return result;
      };
    }
  }
  function ensureAutoBtn() {
    if (autoBtn) return;
    autoBtn = document.createElement("button");
    autoBtn.type = "button";
    autoBtn.className = C.AUTO;
    autoBtn.addEventListener("click", () => {
      if (runtimeDead) return toast("扩展已更新，请刷新页面。", true);
      autoEnabled = !autoEnabled;
      renderAutoBtn();
      clearAuto();
      toast(autoEnabled ? "自动翻译已开启。" : "自动翻译已关闭。");
      if (autoEnabled) scheduleAutoSweep();
    });
    renderAutoBtn();
    document.documentElement.appendChild(autoBtn);
  }
  function enqueueAuto(target, signature, payload) {
    if (autoQueueSet.has(target)) return;
    autoQueueSet.add(target);
    autoQueue.push({ target, signature, payload });
    autoNextAt.set(target, Date.now() + C.AUTO_MIN_RETRY);
  }
  function maybeQueueAuto(target) {
    const ui = tracked.get(target);
    if (!ui || ui.busy || !isValid(target) || !document.contains(target)) return;
    if (autoManualLock.has(target)) return;
    const sig = sigOf(target);
    if (skipAuto(target, sig)) return;
    const payload = collectPayload(target);
    if (!payload.segments.length) return autoLastSig.set(target, sig);
    enqueueAuto(target, sig, payload);
  }
  function scheduleAutoSweep() {
    if (!autoEnabled || runtimeDead) return;
    if (autoSweepTimer) clearTimeout(autoSweepTimer);
    autoSweepTimer = setTimeout(() => {
      autoSweepTimer = null;
      if (!autoEnabled || runtimeDead) return;
      for (const [target, ui] of tracked) {
        if (!ui.inView && !nearViewport(target)) continue;
        maybeQueueAuto(target);
      }
      pumpAutoWorkers();
    }, C.AUTO_DEBOUNCE);
  }
  function pumpAutoWorkers() {
    if (!autoEnabled || runtimeDead) return;
    while (autoWorkers < C.AUTO_CONCURRENCY && autoQueue.length) {
      autoWorkers += 1;
      runAutoWorker()
        .catch(() => {})
        .finally(() => {
          autoWorkers -= 1;
          if (autoEnabled && !runtimeDead && autoQueue.length) pumpAutoWorkers();
        });
    }
  }
  async function runAutoWorker() {
    while (autoEnabled && !runtimeDead && autoQueue.length) {
      const it = autoQueue.shift();
      if (!it) return;
      autoQueueSet.delete(it.target);
      if (!document.contains(it.target) || !isValid(it.target)) continue;
      if (autoManualLock.has(it.target)) continue;
      const ui = tracked.get(it.target);
      if (!ui || ui.busy) continue;
      const ok = await handleTranslate(it.target, { silent: true, payload: it.payload, signature: it.signature });
      if (ok) {
        autoLastSig.set(it.target, sigOf(it.target) || it.signature);
        autoNextAt.set(it.target, Date.now() + C.AUTO_MIN_RETRY);
      } else {
        autoNextAt.set(it.target, Date.now() + C.AUTO_FAIL_BACKOFF);
      }
    }
  }
  function track(target) {
    if (tracked.has(target)) return;
    const ui = createGroup(target);
    tracked.set(target, ui);
    setBusy(ui, false);
    if (io) io.observe(target);
  }
  function untrack(target) {
    const ui = tracked.get(target);
    if (ui) ui.group.remove();
    if (io) try { io.unobserve(target); } catch {}
    removeAutoTarget(target);
    tracked.delete(target);
  }
  function syncTargets() {
    const nodes = document.querySelectorAll(EDITABLE);
    for (const n of nodes) if (isValid(n)) track(n);
    for (const [t] of tracked) if (!isValid(t)) untrack(t);
  }
  function placeGroups() {
    for (const [target, ui] of tracked) {
      if (!document.contains(target) || !isVisible(target)) {
        ui.group.style.display = "none";
        continue;
      }
      const r = target.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) {
        ui.group.style.display = "none";
        continue;
      }
      ui.group.style.display = "inline-flex";
      ui.group.style.left = `${Math.min(window.innerWidth - 44, Math.max(2, r.right - 38))}px`;
      ui.group.style.top = `${Math.min(window.innerHeight - 22, Math.max(2, r.top + 2))}px`;
    }
  }
  function onIntersect(entries) {
    for (const e of entries) {
      const t = e.target;
      const ui = tracked.get(t);
      if (!ui) continue;
      ui.inView = Boolean(e.isIntersecting);
      if (autoEnabled && ui.inView) maybeQueueAuto(t);
    }
    if (autoEnabled) pumpAutoWorkers();
  }
  function observe() {
    io = new IntersectionObserver(onIntersect, { root: null, rootMargin: `${C.VIEWPORT_MARGIN}px`, threshold: 0.01 });
    mo = new MutationObserver(() => {
      queueSync();
      if (autoEnabled) scheduleAutoSweep();
    });
    mo.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["style", "class", "contenteditable", "readonly", "disabled", "aria-disabled"]
    });
    window.addEventListener("scroll", () => {
      queueSync();
      if (autoEnabled) scheduleAutoSweep();
    }, { passive: true, capture: true });
    window.addEventListener("resize", () => {
      queueSync();
      if (autoEnabled) scheduleAutoSweep();
    });
    setInterval(() => {
      handleUrlChanged();
      queueSync();
      if (autoEnabled) scheduleAutoSweep();
    }, 1200);
    watchUrlChange();
  }
  async function handleTranslate(target, opts = {}) {
    const ui = tracked.get(target);
    if (!ui || ui.busy) return false;
    const silent = Boolean(opts.silent);
    const forceFresh = Boolean(opts.forceFresh);
    const srcSnap = opts.sourceSnapshot || null;
    const snapData = srcSnap ? collectFromSnapshot(srcSnap) : null;
    const payload = snapData ? snapData.payload : opts.payload || collectPayload(target);
    const tableSafeSnap =
      !snapData &&
      payload?.kind === "nodes" &&
      target instanceof HTMLElement &&
      Boolean(target.querySelector("table"));
    const writeData = tableSafeSnap ? collectFromSnapshot({ kind: "nodes", html: target.innerHTML }) : snapData;
    const usePayload = writeData ? writeData.payload : payload;
    if (!usePayload?.segments?.length) {
      if (!silent) toast("这个区域没有可翻译的中文文本。", true);
      return false;
    }
    const hs = makeSnapshot(target, payload);
    pushHistory(ui, target, hs);
    if (!srcSnap) ui.lastSourceSnapshot = hs;
    setBusy(ui, true);
    try {
      const srcItems =
        usePayload.kind === "value"
          ? usePayload.segments.map((x) => ({ id: x.id, text: x.text }))
          : usePayload.segments.map((x) => ({ id: x.id, text: x.core }));
      const chinesePlan = buildChineseOnlyRequestItems(srcItems);
      const reqItems = chinesePlan.requestItems;
      if (!reqItems.length) {
        if (!silent) toast("这个区域没有可翻译的中文文本。", true);
        return false;
      }
      const reqTranslated =
        usePayload.kind === "nodes" && reqItems.length > 1
          ? await resolveWithContext(reqItems, {
              forceFresh,
              useCache: !forceFresh,
              contextText: getContext(target, writeData)
            })
          : await resolveWithCache(reqItems, !forceFresh);
      const tr = rebuildChineseOnlyResult(srcItems, chinesePlan.planBySourceId, reqTranslated);
      if (usePayload.kind === "value") {
        if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
          target.value = String(tr["0"] ?? "");
          dispatchInput(target);
        }
      } else {
        const root = writeData?.root || target;
        for (const seg of usePayload.segments) {
          const n = resolvePath(root, seg.path);
          if (!n || n.nodeType !== Node.TEXT_NODE) continue;
          const tx = String(tr[seg.id] ?? "");
          if (!tx) continue;
          n.nodeValue = `${seg.prefix}${tx}${seg.suffix}`;
        }
        if (writeData?.root) target.innerHTML = writeData.root.innerHTML;
      }
      const sig = opts.signature || sigOf(target);
      if (sig) autoLastSig.set(target, sig);
      if (!silent) toast(`翻译完成：${srcItems.length}段。`);
      return true;
    } catch (e) {
      ui.history.pop();
      ui.restoreBtn.disabled = ui.busy || ui.history.length === 0;
      if (isCtxDead(e)) killRt("扩展已更新，请刷新页面。");
      const msg = e instanceof Error ? e.message : String(e);
      if (silent) {
        if (Date.now() - lastAutoErrToastAt > C.AUTO_ERR_TOAST_COOLDOWN) {
          lastAutoErrToastAt = Date.now();
          toast(`自动译失败：${msg}`, true);
        }
      } else toast(`翻译失败：${msg}`, true);
      return false;
    } finally {
      setBusy(ui, false);
      queueSync();
    }
  }
  function handleRetranslate(target) {
    const ui = tracked.get(target);
    if (!ui || ui.busy) return;
    if (!ui.lastSourceSnapshot) return toast("没有可重译的原文，请先执行一次翻译。", true);
    handleTranslate(target, { forceFresh: true, sourceSnapshot: ui.lastSourceSnapshot });
  }
  function handleRestore(target) {
    const ui = tracked.get(target);
    if (!ui || ui.busy) return;
    if (!ui.history.length) return toast("没有可恢复的翻译记录。", true);
    const entry = ui.history.pop();
    ui.restoreBtn.disabled = ui.busy || ui.history.length === 0;
    const rt = entry.target && document.contains(entry.target) ? entry.target : target;
    if (!applySnapshot(rt, entry.snapshot)) return toast("恢复失败：原节点已变化或不可用。", true);
    removeAutoTarget(rt);
    autoManualLock.add(rt);
    const sg = sigOf(rt);
    if (sg) autoLastSig.set(rt, sg);
    autoNextAt.set(rt, Date.now() + C.AUTO_RESTORE_COOLDOWN);
    toast("已恢复，当前区域已切换为手动模式。");
    queueSync();
  }
  function init() {
    ensureAutoBtn();
    autoEnabled = false;
    renderAutoBtn();
    queueSync();
    if (autoEnabled && !runtimeDead) scheduleAutoSweep();
  }
  observe();
  init();
})();
