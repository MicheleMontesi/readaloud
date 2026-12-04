"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const KIND_LABELS = { pdf: "PDF", docx: "Word", epub: "EPUB", txt: "Testo", md: "Testo", testo: "Testo" };
  const RATE_FACTOR = { "-10%": 0.9, "+0%": 1.0, "+10%": 1.1, "+25%": 1.25 };

  // ------------------------------------------------------------------- stato
  const state = {
    view: "library",
    prevView: "library",
    settings: {},
    voices: [],
    docs: [],
    doc: null,
    idx: 0,
    sidebarTab: "docs",
    sidebarOpen: window.innerWidth > 960,
    isPlaying: false,
    isLoading: false,
    loadedKey: null,
    playToken: 0,
    audioAbort: null,
    audioCache: new Map(), // key -> { url, timings } (max 3 per tenere poca RAM)
    prefetchTimer: null,
    wordSpans: [],
    wordTimeline: [], // [{ start, end, spanIdx }]
    activeWordIdx: -1,
    wordRaf: null,
    autoScrollPaused: false,
    programmaticScrollUntil: 0,
    pendingPdfFile: null,
    pendingPdfPages: 1,
    exportJobId: null,
    exportPoll: null,
    timerMode: "off",
    timerEndsAt: 0,
    timerInterval: null,
    confirmAction: null,
    wakeLock: null,
    storageData: null,
    storageBannerDismissed: false,
    playedSinceStorageCheck: 0,
    liveSource: null,
  };

  function connectLive() {
    if (typeof EventSource === "undefined") return;
    if (state.liveSource && state.liveSource.readyState !== EventSource.CLOSED) return;
    try {
      state.liveSource = new EventSource("/api/live");
    } catch (_) {}
  }

  function disconnectLive(notifyServer = false) {
    if (notifyServer) {
      try {
        if (navigator.sendBeacon) {
          navigator.sendBeacon("/api/bye");
        } else {
          fetch("/api/bye", { method: "POST", headers: { "X-Lettore": "1" }, keepalive: true }).catch(() => {});
        }
      } catch (_) {}
    }
    if (!state.liveSource) return;
    try { state.liveSource.close(); } catch (_) {}
    state.liveSource = null;
  }

  const audio = new Audio();
  const sampleAudio = new Audio();

  // ------------------------------------------------------------------ utilità
  async function api(url, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const headers = Object.assign({}, opts.headers || {});
    if (method !== "GET" && method !== "HEAD") {
      headers["X-Lettore"] = "1";
    }
    let res;
    try {
      res = await fetch(url, Object.assign({}, opts, { method, headers }));
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      throw new Error("Non riesco a comunicare con l'applicazione. Riprova tra un attimo.");
    }
    if (!res.ok) {
      let msg = "Si è verificato un problema imprevisto. Riprova tra un attimo.";
      try {
        const body = await res.json();
        if (body && body.detail) msg = body.detail;
      } catch (_) {}
      throw new Error(msg);
    }
    const ct = res.headers.get("content-type") || "";
    return ct.includes("application/json") ? res.json() : res;
  }

  function toast(message, isError = false) {
    const stack = $("toast-stack");
    const el = document.createElement("div");
    el.className = "toast" + (isError ? " toast-error" : "");
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s ease";
      setTimeout(() => el.remove(), 260);
    }, isError ? 5500 : 3200);
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 MB";
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace(".", ",")} GB`;
  }

  function docPercent(doc) {
    if (!doc || !doc.total) return 0;
    return Math.min(100, Math.round((doc.position / doc.total) * 100));
  }

  function docProgressLabel(doc) {
    if (!doc.total) return "Vuoto";
    if (doc.position >= doc.total) return `Completato · ${doc.total} paragrafi`;
    if (doc.position === 0) return `Non ancora iniziato · ${doc.total} paragrafi`;
    return `Paragrafo ${doc.position + 1} di ${doc.total} — ${docPercent(doc)}%`;
  }

  function estimateRemainingText(doc, idx) {
    if (!doc || !doc.paragraphs || !doc.paragraphs.length) return "";
    let chars = 0;
    for (let i = idx; i < doc.paragraphs.length; i++) {
      chars += doc.paragraphs[i].t.length;
    }
    const speed = Number(state.settings.speed) || 1;
    const base = RATE_FACTOR[state.settings.base_rate] || 1;
    const minutes = chars / (900 * speed * base);
    if (minutes < 1) return "Meno di 1 minuto rimasto";
    const m = Math.round(minutes);
    if (m < 60) return `Circa ${m} ${m === 1 ? "minuto" : "minuti"} rimasti`;
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem ? `Circa ${h} h e ${rem} min rimasti` : `Circa ${h} ${h === 1 ? "ora" : "ore"} rimaste`;
  }

  function clearAudioCache() {
    for (const item of state.audioCache.values()) {
      URL.revokeObjectURL(item.url);
    }
    state.audioCache.clear();
    state.loadedKey = null;
  }

  function rememberAudio(key, blob, timings) {
    if (state.audioCache.has(key)) return state.audioCache.get(key);
    while (state.audioCache.size >= 3) {
      const oldest = state.audioCache.keys().next().value;
      URL.revokeObjectURL(state.audioCache.get(oldest).url);
      state.audioCache.delete(oldest);
    }
    const item = { url: URL.createObjectURL(blob), timings: Array.isArray(timings) ? timings : [] };
    state.audioCache.set(key, item);
    return item;
  }

  function audioKey(docId, idx) {
    return `${docId}|${idx}|${state.settings.voice}|${state.settings.base_rate}`;
  }

  function audioUrl(docId, idx) {
    const q = new URLSearchParams({ voice: state.settings.voice, rate: state.settings.base_rate });
    return `/api/documents/${docId}/audio/${idx}?${q}`;
  }

  function timingsUrl(docId, idx) {
    const q = new URLSearchParams({ voice: state.settings.voice, rate: state.settings.base_rate });
    return `/api/documents/${docId}/timings/${idx}?${q}`;
  }

  // ------------------------------------------------ evidenziazione parole
  const WORD_RE = /([\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*)/gu;

  function normWord(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f'’]/g, "");
  }

  function stopWordSync(clearHighlight = false) {
    if (state.wordRaf != null) {
      cancelAnimationFrame(state.wordRaf);
      state.wordRaf = null;
    }
    if (clearHighlight && state.activeWordIdx >= 0 && state.wordSpans[state.activeWordIdx]) {
      state.wordSpans[state.activeWordIdx].classList.remove("word-active");
      state.activeWordIdx = -1;
    }
  }

  function unwrapWords(el) {
    if (!el || !el.dataset.wrapped) return;
    const i = parseInt(el.dataset.idx, 10);
    if (state.doc && state.doc.paragraphs[i]) {
      el.textContent = state.doc.paragraphs[i].t;
    }
    delete el.dataset.wrapped;
  }

  function prepareParagraphWords(idx, timings) {
    stopWordSync(true);
    state.wordSpans = [];
    state.wordTimeline = [];
    const el = $("reader-column").querySelector(`.para[data-idx="${idx}"]`);
    if (!el || !state.doc || !state.doc.paragraphs[idx]) return;
    const raw = state.doc.paragraphs[idx].t;
    if (!timings || !timings.length) return;

    // Suddivide solo il paragrafo attivo in <span> per ogni parola
    const frag = document.createDocumentFragment();
    const displayNorm = [];
    const spans = [];
    let last = 0;
    WORD_RE.lastIndex = 0;
    let m;
    while ((m = WORD_RE.exec(raw)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(raw.slice(last, m.index)));
      const sp = document.createElement("span");
      sp.className = "w";
      sp.dataset.w = String(spans.length);
      sp.textContent = m[0];
      frag.appendChild(sp);
      spans.push(sp);
      displayNorm.push(normWord(m[0]));
      last = m.index + m[0].length;
    }
    if (last < raw.length) frag.appendChild(document.createTextNode(raw.slice(last)));

    el.textContent = "";
    el.appendChild(frag);
    el.dataset.wrapped = "1";

    // Allinea i tempi delle parole di edge-tts alle parole visualizzate (gestendo anche abbreviazioni/pronunce)
    const timeline = [];
    let di = 0;
    for (let ti = 0; ti < timings.length && di < displayNorm.length; ti++) {
      const [start, dur, spoken] = timings[ti];
      const sn = normWord(spoken);
      if (!sn) continue;
      let match = -1;
      const maxAhead = Math.min(displayNorm.length - 1, di + 6);
      for (let k = di; k <= maxAhead; k++) {
        if (displayNorm[k] === sn) {
          match = k;
          break;
        }
      }
      if (match < 0) {
        for (let k = di; k <= Math.min(displayNorm.length - 1, di + 2); k++) {
          if (displayNorm[k].length >= 2 && (sn.startsWith(displayNorm[k]) || displayNorm[k].startsWith(sn))) {
            match = k;
            break;
          }
        }
      }
      let spanIdx;
      if (match >= 0) {
        spanIdx = match;
        di = match + 1;
      } else {
        spanIdx = di;
        // Se la prossima parola pronunciata corrisponde alla parola successiva del testo, avanza di 1
        const nextSpoken = ti + 1 < timings.length ? normWord(timings[ti + 1][2]) : "";
        if (di + 1 < displayNorm.length && nextSpoken && displayNorm[di + 1] === nextSpoken) {
          di++;
        }
      }
      if (!spans[spanIdx].dataset.ms) {
        spans[spanIdx].dataset.ms = String(start);
      }
      timeline.push({ start, end: start + Math.max(dur, 60), spanIdx });
    }

    state.wordSpans = spans;
    state.wordTimeline = timeline;
  }

  function updateWordHighlight() {
    const tl = state.wordTimeline;
    if (!tl.length) return;
    const ms = audio.currentTime * 1000;
    // Ricerca binaria dell'ultima parola iniziata prima o a ms
    let lo = 0;
    let hi = tl.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (tl[mid].start <= ms + 30) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const nextSpan = best >= 0 ? tl[best].spanIdx : -1;
    if (nextSpan !== state.activeWordIdx) {
      if (state.activeWordIdx >= 0 && state.wordSpans[state.activeWordIdx]) {
        state.wordSpans[state.activeWordIdx].classList.remove("word-active");
      }
      state.activeWordIdx = nextSpan;
      if (nextSpan >= 0 && state.wordSpans[nextSpan]) {
        const sp = state.wordSpans[nextSpan];
        sp.classList.add("word-active");
        if (state.settings.auto_scroll && !state.autoScrollPaused) {
          const r = sp.getBoundingClientRect();
          if (r.top < 76 || r.bottom > window.innerHeight - 115) {
            scrollToParagraph(sp, true);
          }
        }
      }
    }
  }

  function startWordSync() {
    stopWordSync(false);
    if (!state.wordTimeline.length) return;
    const step = () => {
      if (!state.isPlaying) {
        state.wordRaf = null;
        return;
      }
      updateWordHighlight();
      state.wordRaf = requestAnimationFrame(step);
    };
    state.wordRaf = requestAnimationFrame(step);
  }

  // ------------------------------------------------------------- impostazioni
  function applyAppearance() {
    const s = state.settings;
    document.documentElement.dataset.theme = s.theme || "light";
    document.documentElement.style.setProperty("--reader-size", `${s.font_size || 20}px`);
    document.documentElement.style.setProperty(
      "--reader-font",
      s.font_family === "sans" ? "var(--font-sans)" : "var(--font-serif)"
    );

    // Sincronizza popover e pagina impostazioni
    for (const group of [$("pop-theme"), $("set-theme")]) {
      group.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.theme === s.theme));
    }
    for (const group of [$("pop-font-family"), $("set-font-family")]) {
      group.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.font === s.font_family));
    }
    $("pop-font-val").textContent = String(s.font_size || 20);
    $("set-font-val").textContent = String(s.font_size || 20);
    $("player-speed").value = String(s.speed || 1);
    if ($("player-voice").options.length) {
      $("player-voice").value = s.voice;
    }
    $("set-base-rate").value = s.base_rate || "+0%";
    $("set-autoscroll").checked = !!s.auto_scroll;
    $("set-clean-text").checked = !!s.clean_text;
    $("set-replace-urls").checked = !!s.replace_urls;
    const lim = String(s.storage_limit_mb ?? 300);
    if ($("set-storage-limit")) $("set-storage-limit").value = lim;
    if ($("modal-storage-limit")) $("modal-storage-limit").value = lim;
  }

  // ------------------------------------------------ Media Session & Wake Lock
  async function acquireWakeLock() {
    if (!("wakeLock" in navigator) || state.wakeLock) return;
    try {
      const lock = await navigator.wakeLock.request("screen");
      state.wakeLock = lock;
      lock.addEventListener("release", () => {
        if (state.wakeLock === lock) state.wakeLock = null;
      });
    } catch (_) {}
  }

  function releaseWakeLock() {
    if (!state.wakeLock) return;
    const lock = state.wakeLock;
    state.wakeLock = null;
    lock.release().catch(() => {});
  }

  function syncMediaSession() {
    if (!("mediaSession" in navigator)) return;
    if (!state.doc) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = "none";
      return;
    }
    const voiceObj = state.voices.find((v) => v.id === state.settings.voice);
    const total = state.doc.paragraphs.length;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.doc.title,
        artist: voiceObj ? `Voce: ${voiceObj.name}` : "Lettore Vocale",
        album: `Paragrafo ${Math.min(state.idx + 1, total)} di ${total}`,
      });
      navigator.mediaSession.playbackState = state.isPlaying ? "playing" : "paused";
      if (navigator.mediaSession.setPositionState && isFinite(audio.duration) && audio.duration > 0) {
        navigator.mediaSession.setPositionState({
          duration: audio.duration,
          playbackRate: audio.playbackRate || 1,
          position: Math.min(audio.currentTime || 0, audio.duration),
        });
      }
    } catch (_) {}
  }

  function setupMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const handlers = [
      ["play", () => { if (state.doc && !state.isPlaying) togglePlay(); }],
      ["pause", () => { if (state.doc && state.isPlaying) togglePlay(); }],
      ["previoustrack", () => stepParagraph(-1)],
      ["nexttrack", () => stepParagraph(1)],
      ["seekbackward", () => seekRelative(-10)],
      ["seekforward", () => seekRelative(10)],
    ];
    for (const [action, fn] of handlers) {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch (_) {}
    }
  }

  async function saveSettings(patch, opts = {}) {
    const prevVoice = state.settings.voice;
    const prevRate = state.settings.base_rate;
    Object.assign(state.settings, patch);
    applyAppearance();
    try {
      state.settings = await api("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      applyAppearance();
      if ("speed" in patch) {
        audio.playbackRate = Number(state.settings.speed) || 1;
        updatePlayerMeta();
      }
      const voiceChanged =
        state.settings.voice !== prevVoice ||
        state.settings.base_rate !== prevRate ||
        "pronunciations" in patch;
      if (voiceChanged) {
        clearAudioCache();
        updatePlayerMeta();
        if (state.view === "reader" && state.doc && state.isPlaying) {
          playIndex(state.idx);
        }
      }
      if (opts.toast) toast(opts.toast);
    } catch (e) {
      toast(e.message, true);
    }
  }

  // --------------------------------------------------------------- viste
  function setView(name) {
    closePopover();
    if (name === "settings" && state.view !== "settings") {
      state.prevView = state.view;
    }
    state.view = name;

    $("view-library").classList.toggle("hidden", name !== "library");
    $("view-reader").classList.toggle("hidden", name !== "reader");
    $("view-settings").classList.toggle("hidden", name !== "settings");

    const inReader = name === "reader";
    $("btn-sidebar").classList.toggle("hidden", !inReader);
    $("btn-back-library").classList.toggle("hidden", !inReader);
    $("brand-title").classList.toggle("hidden", inReader);
    $("reader-doc-title").classList.toggle("hidden", !inReader);
    $("btn-appearance").classList.toggle("hidden", !inReader);
    $("btn-bookmark").classList.toggle("hidden", !inReader);
    $("btn-export").classList.toggle("hidden", !inReader);
    $("btn-settings").classList.toggle("active", name === "settings");

    if (name === "library") {
      stopPlayback(false);
      loadLibrary();
    } else if (name === "settings") {
      renderSettingsVoices();
      renderPronunciations();
      refreshStorage();
    }
  }

  // --------------------------------------------------------------- libreria
  async function loadLibrary() {
    try {
      state.docs = await api("/api/documents");
      renderLibrary();
      if (state.view === "reader" && state.sidebarTab === "docs") {
        renderSidebar();
      }
    } catch (e) {
      toast(e.message, true);
    }
  }

  function renderLibrary() {
    const list = $("docs-list");
    const empty = $("docs-empty");
    const resume = $("resume-card");
    const count = $("docs-count");

    list.innerHTML = "";
    count.textContent = state.docs.length
      ? `${state.docs.length} ${state.docs.length === 1 ? "documento" : "documenti"}`
      : "";

    if (!state.docs.length) {
      resume.classList.add("hidden");
      empty.classList.remove("hidden");
      return;
    }

    empty.classList.add("hidden");

    // Documento più recente in evidenza per "Riprendi da dove avevi lasciato"
    const latest = state.docs[0];
    resume.classList.remove("hidden");
    $("resume-title").textContent = latest.title;
    $("resume-meta").textContent = docProgressLabel(latest);
    $("resume-bar").style.width = `${docPercent(latest)}%`;
    $("btn-resume").onclick = () => openDocument(latest.id, true);

    for (const d of state.docs) {
      const row = document.createElement("div");
      row.className = "doc-row";
      row.tabIndex = 0;
      row.setAttribute("role", "button");

      const badge = document.createElement("span");
      badge.className = "doc-badge";
      badge.textContent = KIND_LABELS[d.kind] || "Testo";

      const main = document.createElement("div");
      main.className = "doc-row-main";

      const title = document.createElement("div");
      title.className = "doc-row-title";
      title.textContent = d.title;

      const sub = document.createElement("div");
      sub.className = "doc-row-sub num";
      sub.textContent = docProgressLabel(d);

      main.append(title, sub);

      const barWrap = document.createElement("div");
      barWrap.className = "doc-row-bar";
      const track = document.createElement("div");
      track.className = "progress-track";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      fill.style.width = `${docPercent(d)}%`;
      track.appendChild(fill);
      barWrap.appendChild(track);

      const del = document.createElement("button");
      del.type = "button";
      del.className = "icon-btn doc-delete-btn";
      del.title = "Elimina documento";
      del.setAttribute("aria-label", `Elimina ${d.title}`);
      del.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
      del.addEventListener("click", (ev) => {
        ev.stopPropagation();
        askConfirm(
          "Eliminare questo documento?",
          `Vuoi eliminare "${d.title}" dalla libreria? Verranno rimossi anche i suoi segnalibri.`,
          "Elimina",
          true,
          async () => {
            try {
              await api(`/api/documents/${d.id}`, { method: "DELETE" });
              if (state.doc && state.doc.id === d.id) state.doc = null;
              toast("Documento eliminato.");
              loadLibrary();
              refreshStorage();
            } catch (e) {
              toast(e.message, true);
            }
          }
        );
      });

      const open = () => openDocument(d.id, false);
      row.addEventListener("click", open);
      row.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          open();
        }
      });

      row.append(badge, main, barWrap, del);
      list.appendChild(row);
    }
  }

  // ------------------------------------------------------------- caricamento
  function setUploadBusy(busy, text = "Preparazione del documento in corso…") {
    $("upload-busy").classList.toggle("hidden", !busy);
    $("upload-busy-text").textContent = text;
  }

  async function handlePickedFile(file) {
    if (!file) return;
    if (file.name.toLowerCase().endsWith(".pdf")) {
      setUploadBusy(true, "Controllo delle pagine del PDF…");
      try {
        const fd = new FormData();
        fd.append("file", file);
        const info = await api("/api/pdf-info", { method: "POST", body: fd });
        setUploadBusy(false);
        if (info.pages > 1) {
          openPdfModal(file, info.pages);
          return;
        }
      } catch (e) {
        setUploadBusy(false);
        toast(e.message, true);
        return;
      }
    }
    await uploadFile(file, null, null);
  }

  function openPdfModal(file, pages) {
    state.pendingPdfFile = file;
    state.pendingPdfPages = pages;
    $("pdf-summary").textContent = `"${file.name}" contiene ${pages} pagine. Vuoi caricarlo tutto o solo una parte?`;
    document.querySelector('input[name="pdf-mode"][value="all"]').checked = true;
    $("pdf-range-fields").classList.add("hidden");
    $("pdf-from").value = "1";
    $("pdf-from").max = String(pages);
    $("pdf-to").value = String(pages);
    $("pdf-to").max = String(pages);
    openModal("modal-pdf");
  }

  async function uploadFile(file, pageFrom, pageTo) {
    setUploadBusy(true, `Caricamento di "${file.name}" in corso…`);
    try {
      const fd = new FormData();
      fd.append("file", file);
      if (pageFrom != null && pageTo != null) {
        fd.append("page_from", String(pageFrom));
        fd.append("page_to", String(pageTo));
      }
      const created = await api("/api/documents", { method: "POST", body: fd });
      setUploadBusy(false);
      toast(`"${created.title}" è pronto da ascoltare.`);
      await loadLibrary();
      await openDocument(created.id, false);
    } catch (e) {
      setUploadBusy(false);
      toast(e.message, true);
    } finally {
      $("file-input").value = "";
    }
  }

  // ----------------------------------------------------------------- lettore
  async function openDocument(docId, autoPlay = false) {
    stopPlayback(false);
    clearAudioCache();
    hideExportBanner();
    try {
      const doc = await api(`/api/documents/${docId}`);
      state.doc = doc;
      state.idx = doc.position >= doc.total ? 0 : Math.max(0, doc.position);
      state.autoScrollPaused = false;
      $("btn-back-to-reading").classList.add("hidden");
      $("reader-doc-title").textContent = doc.title;

      renderDocumentText();
      setView("reader");
      applySidebarState();
      renderSidebar();
      highlightParagraph(state.idx, true);
      updatePlayerMeta();

      if (autoPlay) {
        playIndex(state.idx);
      }
    } catch (e) {
      toast(e.message, true);
    }
  }

  function renderDocumentText() {
    const col = $("reader-column");
    col.innerHTML = "";
    const frag = document.createDocumentFragment();
    let lastPage = null;

    state.doc.paragraphs.forEach((p, i) => {
      if (p.p != null && p.p !== lastPage) {
        lastPage = p.p;
        const div = document.createElement("div");
        div.className = "page-divider num";
        div.textContent = `Pagina ${p.p}`;
        frag.appendChild(div);
      }
      const el = document.createElement("p");
      el.className = "para" + (p.h ? " heading" : "");
      el.dataset.idx = String(i);
      el.textContent = p.t;
      el.addEventListener("click", (ev) => {
        state.autoScrollPaused = false;
        $("btn-back-to-reading").classList.add("hidden");
        // Se si clicca una parola dentro il paragrafo già caricato, salta subito a quella parola
        const wordEl = ev.target && ev.target.closest ? ev.target.closest(".w") : null;
        if (
          wordEl &&
          wordEl.dataset.ms &&
          state.idx === i &&
          state.doc &&
          state.loadedKey === audioKey(state.doc.id, i) &&
          audio.src
        ) {
          audio.currentTime = parseInt(wordEl.dataset.ms, 10) / 1000;
          updateWordHighlight();
          if (!state.isPlaying) togglePlay();
          return;
        }
        playIndex(i);
      });
      frag.appendChild(el);
    });

    col.appendChild(frag);
  }

  function highlightParagraph(idx, scrollNow = false) {
    stopWordSync(true);
    state.wordSpans = [];
    state.wordTimeline = [];
    const col = $("reader-column");
    col.querySelectorAll(".para.active").forEach((el) => {
      el.classList.remove("active");
      const tag = el.querySelector(".para-loading-tag");
      if (tag) tag.remove();
      unwrapWords(el);
    });
    const el = col.querySelector(`.para[data-idx="${idx}"]`);
    if (!el) return;
    el.classList.add("active");
    if (scrollNow || (state.settings.auto_scroll && !state.autoScrollPaused)) {
      scrollToParagraph(el, !scrollNow);
    }
  }

  function setParagraphLoadingBadge(idx, show) {
    const col = $("reader-column");
    col.querySelectorAll(".para-loading-tag").forEach((t) => t.remove());
    if (!show) return;
    const el = col.querySelector(`.para[data-idx="${idx}"]`);
    if (!el) return;
    const tag = document.createElement("div");
    tag.className = "para-loading-tag";
    tag.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>Preparazione della voce…</span>`;
    el.appendChild(tag);
  }

  function scrollToParagraph(el, smooth = true) {
    state.programmaticScrollUntil = Date.now() + 700;
    const rect = el.getBoundingClientRect();
    const targetTop = window.scrollY + rect.top - Math.max(96, window.innerHeight * 0.28);
    window.scrollTo({ top: Math.max(0, targetTop), behavior: smooth ? "smooth" : "auto" });
  }

  function savePosition(docId, pos) {
    if (state.doc && state.doc.id === docId) {
      state.doc.position = pos;
    }
    const item = state.docs.find((d) => d.id === docId);
    if (item) item.position = pos;
    api(`/api/documents/${docId}/position`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ position: pos }),
    }).catch(() => {});
  }

  // ------------------------------------------------------------- riproduzione
  function updatePlayButton() {
    $("icon-play").classList.toggle("hidden", state.isPlaying || state.isLoading);
    $("icon-pause").classList.toggle("hidden", !state.isPlaying || state.isLoading);
    $("icon-loading").classList.toggle("hidden", !state.isLoading);
    $("btn-play").setAttribute("aria-label", state.isPlaying ? "Metti in pausa" : "Avvia lettura");
  }

  function updatePlayerMeta() {
    if (!state.doc) return;
    const total = state.doc.paragraphs.length;
    const current = Math.min(state.idx + 1, total);
    const pct = total ? Math.round(((state.doc.position >= total ? total : state.idx) / total) * 100) : 0;
    const page = state.doc.paragraphs[state.idx]?.p;
    const pageTxt = page != null ? ` · Pagina ${page}` : "";
    $("player-progress-text").textContent = `Paragrafo ${current} di ${total} — ${pct}%${pageTxt}`;
    $("player-time-left").textContent = estimateRemainingText(state.doc, state.idx);
    $("player-progress-fill").style.width = `${total ? Math.round((current / total) * 100) : 0}%`;
    $("btn-prev").disabled = state.idx <= 0;
    $("btn-next").disabled = state.idx >= total - 1;
  }

  function stopPlayback(resetPosition = false) {
    state.playToken++;
    if (state.audioAbort) {
      state.audioAbort.abort();
      state.audioAbort = null;
    }
    clearTimeout(state.prefetchTimer);
    stopWordSync(resetPosition);
    releaseWakeLock();
    audio.pause();
    state.isPlaying = false;
    state.isLoading = false;
    if (resetPosition) state.loadedKey = null;
    setParagraphLoadingBadge(state.idx, false);
    updatePlayButton();
    syncMediaSession();
  }

  async function fetchAudioAndTimings(docId, idx, signal) {
    const res = await fetch(audioUrl(docId, idx), { signal });
    if (!res.ok) {
      let msg = "Non riesco a preparare la voce in questo momento. Riprova tra un attimo.";
      try {
        const body = await res.json();
        if (body && body.detail) msg = body.detail;
      } catch (_) {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    let timings = [];
    try {
      const tr = await fetch(timingsUrl(docId, idx), { signal });
      if (tr.ok) timings = await tr.json();
    } catch (_) {}
    return { blob, timings };
  }

  function scheduleClientPrefetch(docId, nextIdx) {
    clearTimeout(state.prefetchTimer);
    if (!state.doc || nextIdx >= state.doc.paragraphs.length) return;
    const key = audioKey(docId, nextIdx);
    if (state.audioCache.has(key)) return;
    state.prefetchTimer = setTimeout(async () => {
      if (!state.doc || state.doc.id !== docId) return;
      try {
        const { blob, timings } = await fetchAudioAndTimings(docId, nextIdx);
        if (state.doc && state.doc.id === docId && audioKey(docId, nextIdx) === key) {
          rememberAudio(key, blob, timings);
        }
      } catch (_) {
        // Silenzioso: se c'è un errore verrà mostrato quando servirà quel paragrafo
      }
    }, 350);
  }

  async function playIndex(idx) {
    if (!state.doc) return;
    const total = state.doc.paragraphs.length;
    if (idx < 0 || idx >= total) return;

    sampleAudio.pause();
    const token = ++state.playToken;
    if (state.audioAbort) state.audioAbort.abort();
    clearTimeout(state.prefetchTimer);
    stopWordSync(true);

    state.idx = idx;
    const docId = state.doc.id;
    const key = audioKey(docId, idx);
    savePosition(docId, idx);
    highlightParagraph(idx, false);
    updatePlayerMeta();

    audio.pause();
    state.isPlaying = false;
    state.isLoading = true;
    updatePlayButton();

    let cached = state.audioCache.get(key);
    if (!cached) {
      setParagraphLoadingBadge(idx, true);
      const ctrl = new AbortController();
      state.audioAbort = ctrl;
      try {
        const { blob, timings } = await fetchAudioAndTimings(docId, idx, ctrl.signal);
        if (token !== state.playToken) return;
        cached = rememberAudio(key, blob, timings);
      } catch (e) {
        if (e && e.name === "AbortError") return;
        if (token !== state.playToken) return;
        state.isLoading = false;
        setParagraphLoadingBadge(idx, false);
        updatePlayButton();
        toast(e.message, true);
        return;
      }
    }

    if (token !== state.playToken) return;
    setParagraphLoadingBadge(idx, false);
    prepareParagraphWords(idx, cached.timings);
    audio.src = cached.url;
    audio.currentTime = 0;
    audio.playbackRate = Number(state.settings.speed) || 1;
    state.loadedKey = key;

    try {
      await audio.play();
      if (token !== state.playToken) return;
      audio.playbackRate = Number(state.settings.speed) || 1;
      state.isLoading = false;
      state.isPlaying = true;
      updatePlayButton();
      startWordSync();
      acquireWakeLock();
      syncMediaSession();
      scheduleClientPrefetch(docId, idx + 1);
      if (++state.playedSinceStorageCheck >= 8) {
        state.playedSinceStorageCheck = 0;
        refreshStorage();
      }
    } catch (_) {
      if (token !== state.playToken) return;
      state.isLoading = false;
      state.isPlaying = false;
      updatePlayButton();
      toast("Premi Play per avviare l'ascolto.");
    }
  }

  function togglePlay() {
    if (!state.doc) return;
    if (state.isLoading) {
      stopPlayback(false);
      return;
    }
    if (state.isPlaying) {
      audio.pause();
      stopWordSync(false);
      releaseWakeLock();
      state.isPlaying = false;
      updatePlayButton();
      syncMediaSession();
      return;
    }
    const key = audioKey(state.doc.id, state.idx);
    if (state.loadedKey === key && audio.src && !audio.ended) {
      sampleAudio.pause();
      audio.playbackRate = Number(state.settings.speed) || 1;
      audio.play().then(() => {
        state.isPlaying = true;
        updatePlayButton();
        startWordSync();
        acquireWakeLock();
        syncMediaSession();
      }).catch(() => playIndex(state.idx));
    } else {
      playIndex(state.idx);
    }
  }

  function stepParagraph(delta) {
    if (!state.doc) return;
    const next = Math.max(0, Math.min(state.doc.paragraphs.length - 1, state.idx + delta));
    if (next === state.idx) return;
    state.autoScrollPaused = false;
    $("btn-back-to-reading").classList.add("hidden");
    if (state.isPlaying || state.isLoading) {
      playIndex(next);
    } else {
      state.idx = next;
      state.loadedKey = null;
      savePosition(state.doc.id, next);
      highlightParagraph(next, true);
      updatePlayerMeta();
    }
  }

  function seekRelative(seconds) {
    if (!audio.src || !isFinite(audio.duration)) return;
    const next = Math.max(0, Math.min(audio.duration - 0.1, audio.currentTime + seconds));
    audio.currentTime = next;
    updateWordHighlight();
  }

  audio.addEventListener("loadedmetadata", syncMediaSession);
  audio.addEventListener("seeked", () => {
    updateWordHighlight();
    syncMediaSession();
  });

  audio.addEventListener("ended", () => {
    if (!state.doc) return;
    stopWordSync(true);
    releaseWakeLock();
    state.isPlaying = false;
    updatePlayButton();
    syncMediaSession();

    if (state.timerMode === "paragraph") {
      setSleepTimer("off");
      toast("Timer scaduto: lettura messa in pausa.");
      return;
    }
    if (state.idx + 1 < state.doc.paragraphs.length) {
      playIndex(state.idx + 1);
    } else {
      savePosition(state.doc.id, state.doc.paragraphs.length);
      updatePlayerMeta();
      toast("Hai terminato la lettura del documento.");
    }
  });

  // ------------------------------------------------------------- sleep timer
  function setSleepTimer(mode) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
    state.timerMode = mode;
    $("player-timer").value = mode;
    const badge = $("timer-badge");

    if (mode === "off") {
      badge.classList.add("hidden");
      return;
    }
    if (mode === "paragraph") {
      badge.textContent = "Fine paragrafo";
      badge.classList.remove("hidden");
      return;
    }
    const mins = parseInt(mode, 10);
    state.timerEndsAt = Date.now() + mins * 60 * 1000;
    const tick = () => {
      const rem = Math.max(0, Math.ceil((state.timerEndsAt - Date.now()) / 1000));
      const m = Math.floor(rem / 60);
      const s = rem % 60;
      badge.textContent = `${m}:${String(s).padStart(2, "0")}`;
      if (rem <= 0) {
        clearInterval(state.timerInterval);
        state.timerInterval = null;
        state.timerMode = "off";
        $("player-timer").value = "off";
        badge.classList.add("hidden");
        if (state.isPlaying || state.isLoading) {
          stopPlayback(false);
          toast("Timer scaduto: lettura messa in pausa.");
        }
      }
    };
    badge.classList.remove("hidden");
    tick();
    state.timerInterval = setInterval(tick, 1000);
  }

  // ----------------------------------------------------------------- sidebar
  function applySidebarState() {
    const mobile = window.innerWidth <= 960;
    $("sidebar").classList.toggle("collapsed", !state.sidebarOpen);
    $("view-reader").classList.toggle("sidebar-closed", !state.sidebarOpen || mobile);
    $("sidebar-backdrop").classList.toggle("hidden", !(state.sidebarOpen && mobile));
  }

  function renderSidebar() {
    const body = $("sidebar-body");
    body.innerHTML = "";
    document.querySelectorAll(".sidebar-tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.stab === state.sidebarTab);
    });

    if (state.sidebarTab === "docs") {
      if (!state.docs.length) {
        body.innerHTML = `<div class="side-empty">Nessun altro documento in libreria.</div>`;
        return;
      }
      for (const d of state.docs) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "side-item" + (state.doc && d.id === state.doc.id ? " active" : "");
        btn.innerHTML = `<span class="side-item-text"></span><span class="side-item-meta num">${docPercent(d)}%</span>`;
        btn.querySelector(".side-item-text").textContent = d.title;
        btn.addEventListener("click", () => {
          if (!state.doc || d.id !== state.doc.id) openDocument(d.id, false);
          if (window.innerWidth <= 960) {
            state.sidebarOpen = false;
            applySidebarState();
          }
        });
        body.appendChild(btn);
      }
      return;
    }

    if (state.sidebarTab === "bookmarks") {
      const marks = state.doc ? state.doc.bookmarks : [];
      if (!marks.length) {
        body.innerHTML = `<div class="side-empty">Nessun segnalibro salvato. Premi "Segnalibro" in alto per segnare un punto importante.</div>`;
        return;
      }
      for (const m of marks) {
        const row = document.createElement("div");
        row.className = "side-item";
        const jump = document.createElement("button");
        jump.type = "button";
        jump.className = "side-item";
        jump.style.padding = "0";
        jump.innerHTML = `<span class="side-item-text"></span><span class="side-item-meta num">§${m.idx + 1}</span>`;
        jump.querySelector(".side-item-text").textContent = m.label;
        jump.addEventListener("click", () => {
          state.autoScrollPaused = false;
          $("btn-back-to-reading").classList.add("hidden");
          playIndex(m.idx);
          if (window.innerWidth <= 960) {
            state.sidebarOpen = false;
            applySidebarState();
          }
        });
        const del = document.createElement("button");
        del.type = "button";
        del.className = "icon-btn";
        del.style.width = "28px";
        del.style.height = "28px";
        del.title = "Rimuovi segnalibro";
        del.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
        del.addEventListener("click", async () => {
          try {
            await api(`/api/bookmarks/${m.id}`, { method: "DELETE" });
            state.doc.bookmarks = state.doc.bookmarks.filter((b) => b.id !== m.id);
            renderSidebar();
            toast("Segnalibro rimosso.");
          } catch (e) {
            toast(e.message, true);
          }
        });
        row.append(jump, del);
        body.appendChild(row);
      }
      return;
    }

    // Indice (capitoli del PDF, oppure titoli, oppure elenco pagine)
    if (!state.doc) return;
    let items = [];
    if (state.doc.toc && state.doc.toc.length) {
      items = state.doc.toc.map((t) => ({ title: t.title, idx: t.idx, indent: Math.max(0, (t.level || 1) - 1) }));
    } else {
      const headings = [];
      state.doc.paragraphs.forEach((p, i) => {
        if (p.h) headings.push({ title: p.t, idx: i, indent: 0 });
      });
      if (headings.length) {
        items = headings;
      } else {
        const seen = new Set();
        state.doc.paragraphs.forEach((p, i) => {
          if (p.p != null && !seen.has(p.p)) {
            seen.add(p.p);
            items.push({ title: `Pagina ${p.p}`, idx: i, indent: 0 });
          }
        });
      }
    }

    if (!items.length) {
      body.innerHTML = `<div class="side-empty">Questo documento non ha capitoli o pagine numerate.</div>`;
      return;
    }
    for (const it of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "side-item";
      btn.style.paddingLeft = `${10 + Math.min(it.indent, 3) * 14}px`;
      btn.innerHTML = `<span class="side-item-text"></span>`;
      btn.querySelector(".side-item-text").textContent = it.title;
      btn.addEventListener("click", () => {
        state.autoScrollPaused = false;
        $("btn-back-to-reading").classList.add("hidden");
        state.idx = it.idx;
        highlightParagraph(it.idx, true);
        updatePlayerMeta();
        if (state.isPlaying) playIndex(it.idx);
        if (window.innerWidth <= 960) {
          state.sidebarOpen = false;
          applySidebarState();
        }
      });
      body.appendChild(btn);
    }
  }

  // ------------------------------------------------------------- esportazione
  function hideExportBanner() {
    clearInterval(state.exportPoll);
    state.exportPoll = null;
    state.exportJobId = null;
    $("export-banner").classList.add("hidden");
  }

  async function startExport() {
    if (!state.doc) return;
    try {
      const job = await api(`/api/documents/${state.doc.id}/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ voice: state.settings.voice, rate: state.settings.base_rate }),
      });
      state.exportJobId = job.id;
      $("export-banner").classList.remove("hidden");
      $("btn-export-download").classList.add("hidden");
      $("btn-export-close").classList.add("hidden");
      $("btn-export-cancel").classList.remove("hidden");
      updateExportUI(job);
      clearInterval(state.exportPoll);
      state.exportPoll = setInterval(pollExport, 900);
    } catch (e) {
      toast(e.message, true);
    }
  }

  async function pollExport() {
    if (!state.exportJobId) return;
    try {
      const job = await api(`/api/exports/${state.exportJobId}`);
      updateExportUI(job);
      if (job.state !== "running") {
        clearInterval(state.exportPoll);
        state.exportPoll = null;
        if (job.state === "done") {
          const url = `/api/exports/${job.id}/file`;
          const a = $("btn-export-download");
          a.href = url;
          a.classList.remove("hidden");
          $("btn-export-cancel").classList.add("hidden");
          $("btn-export-close").classList.remove("hidden");
          a.click();
          toast("Il file MP3 è pronto e il download è partito.");
          refreshStorage();
        } else if (job.state === "error") {
          $("btn-export-cancel").classList.add("hidden");
          $("btn-export-close").classList.remove("hidden");
          toast(job.error || "Impossibile preparare il file MP3.", true);
        } else if (job.state === "cancelled") {
          hideExportBanner();
          toast("Preparazione del file MP3 annullata.");
        }
      }
    } catch (_) {}
  }

  function updateExportUI(job) {
    const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
    $("export-bar").style.width = `${pct}%`;
    if (job.state === "done") {
      $("export-status-text").textContent = "File MP3 pronto per l'ascolto anche fuori dal Mac.";
    } else if (job.state === "error") {
      $("export-status-text").textContent = job.error || "Errore durante la preparazione del file MP3.";
    } else {
      $("export-status-text").textContent = `Preparazione del file MP3: ${job.done} di ${job.total} paragrafi (${pct}%)`;
    }
  }

  // ------------------------------------------------ impostazioni: voci/spazio
  function populateVoiceSelect() {
    const sel = $("player-voice");
    sel.innerHTML = "";
    for (const v of state.voices) {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = v.lang === "en" ? `${v.name} (Inglese)` : v.name;
      sel.appendChild(opt);
    }
    sel.value = state.settings.voice;
  }

  function renderSettingsVoices() {
    const box = $("settings-voices");
    box.innerHTML = "";
    for (const v of state.voices) {
      const row = document.createElement("div");
      row.className = "voice-item" + (v.id === state.settings.voice ? " selected" : "");

      const left = document.createElement("label");
      left.className = "voice-radio";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "voice-choice";
      radio.value = v.id;
      radio.checked = v.id === state.settings.voice;
      radio.addEventListener("change", () => {
        saveSettings({ voice: v.id });
        renderSettingsVoices();
      });

      const txt = document.createElement("div");
      txt.innerHTML = `<div class="voice-name"></div><div class="voice-desc"></div>`;
      txt.querySelector(".voice-name").textContent = v.name;
      txt.querySelector(".voice-desc").textContent = v.desc;
      left.append(radio, txt);

      const testBtn = document.createElement("button");
      testBtn.type = "button";
      testBtn.className = "secondary-btn small-btn";
      testBtn.textContent = "Ascolta prova";
      testBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        audio.pause();
        state.isPlaying = false;
        updatePlayButton();
        testBtn.disabled = true;
        testBtn.textContent = "Carico…";
        try {
          const q = new URLSearchParams({ voice: v.id, rate: state.settings.base_rate || "+0%" });
          const res = await fetch(`/api/voice-sample?${q}`);
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.detail || "Impossibile riprodurre la prova voce.");
          }
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          sampleAudio.src = url;
          sampleAudio.onended = () => URL.revokeObjectURL(url);
          await sampleAudio.play();
        } catch (e) {
          toast(e.message, true);
        } finally {
          testBtn.disabled = false;
          testBtn.textContent = "Ascolta prova";
        }
      });

      row.append(left, testBtn);
      box.appendChild(row);
    }
  }

  function renderPronunciations() {
    const list = $("pron-list");
    list.innerHTML = "";
    const pairs = state.settings.pronunciations || [];
    if (!pairs.length) {
      list.innerHTML = `<div class="field-help">Nessuna pronuncia personalizzata inserita.</div>`;
      return;
    }
    pairs.forEach((pair, index) => {
      const row = document.createElement("div");
      row.className = "pron-row";
      const left = document.createElement("div");
      left.className = "pron-pair";
      left.innerHTML = `<span class="pron-src"></span><span class="pron-arrow">→</span><span class="pron-dst"></span>`;
      left.querySelector(".pron-src").textContent = pair[0];
      left.querySelector(".pron-dst").textContent = pair[1];

      const del = document.createElement("button");
      del.type = "button";
      del.className = "icon-btn";
      del.style.width = "28px";
      del.style.height = "28px";
      del.title = "Rimuovi";
      del.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      del.addEventListener("click", () => {
        const next = pairs.filter((_, i) => i !== index);
        saveSettings({ pronunciations: next }).then(renderPronunciations);
      });
      row.append(left, del);
      list.appendChild(row);
    });
  }

  function renderStorageUI(data) {
    state.storageData = data;
    $("storage-size").textContent = formatBytes(data.bytes);

    const diskEl = $("storage-disk-free");
    diskEl.textContent = `${formatBytes(data.disk_free)} liberi`;
    diskEl.classList.toggle("low-disk", !!data.low_disk);

    const barWrap = $("storage-bar-wrap");
    const bar = $("storage-bar");
    const note = $("storage-limit-note");
    if (data.limit_bytes > 0) {
      barWrap.classList.remove("hidden");
      const pct = Math.min(100, Math.round((data.bytes / data.limit_bytes) * 100));
      bar.style.width = `${pct}%`;
      bar.classList.toggle("over-limit", !!data.over_limit);
      note.textContent = data.over_limit
        ? `Hai superato la soglia impostata di ${formatBytes(data.limit_bytes)} (${pct}%).`
        : `${pct}% della soglia impostata (${formatBytes(data.limit_bytes)}).`;
    } else {
      barWrap.classList.add("hidden");
      note.textContent = "Nessun limite di avviso impostato.";
    }

    // Banner discreto on-the-run (non blocca la lettura)
    const banner = $("storage-banner");
    const shouldWarn = (data.over_limit || data.low_disk) && data.bytes > 0;
    if (shouldWarn && !state.storageBannerDismissed) {
      let msg;
      if (data.low_disk) {
        msg = `Sul tuo Mac restano solo ${formatBytes(data.disk_free)} liberi. I file audio temporanei occupano ${formatBytes(data.bytes)}.`;
      } else {
        msg = `I file audio temporanei occupano ${formatBytes(data.bytes)} (soglia impostata: ${formatBytes(data.limit_bytes)}) · Sul Mac hai ${formatBytes(data.disk_free)} liberi.`;
      }
      $("storage-banner-text").textContent = msg;
      banner.classList.remove("hidden");
    } else if (!shouldWarn) {
      banner.classList.add("hidden");
    }
  }

  async function refreshStorage() {
    try {
      const data = await api("/api/storage");
      renderStorageUI(data);
      return data;
    } catch (_) {
      return null;
    }
  }

  function updateStorageModalButton() {
    const checks = [...$("storage-check-list").querySelectorAll('input[type="checkbox"]:checked')];
    const total = checks.reduce((sum, c) => sum + Number(c.dataset.bytes || 0), 0);
    const btn = $("btn-storage-free-selected");
    btn.disabled = checks.length === 0;
    btn.textContent = checks.length > 0 ? `Libera selezionati (${formatBytes(total)})` : "Libera selezionati";
  }

  function renderStorageModal(data) {
    const sum = $("modal-storage-summary");
    const limText = data.limit_bytes > 0 ? formatBytes(data.limit_bytes) : "nessun limite";
    sum.innerHTML =
      `<span>File audio: <strong>${formatBytes(data.bytes)}</strong> (soglia: ${limText})</span>` +
      `<span>Liberi sul Mac: <strong>${formatBytes(data.disk_free)}</strong></span>`;
    $("modal-storage-limit").value = String(data.limit_mb ?? 300);

    const list = $("storage-check-list");
    list.innerHTML = "";

    const openId = state.view === "reader" && state.doc ? state.doc.id : null;
    const rows = [];
    for (const it of data.items || []) {
      rows.push({
        type: "doc",
        id: it.doc_id,
        title: it.title,
        bytes: it.bytes,
        isCurrent: openId === it.doc_id,
        checked: openId !== it.doc_id,
      });
    }
    if (data.other_bytes > 0) {
      rows.push({
        type: "other",
        title: "Altri file temporanei (prove voce)",
        bytes: data.other_bytes,
        isCurrent: false,
        checked: true,
      });
    }

    if (!rows.length) {
      list.innerHTML = `<div class="side-empty">Nessun file audio temporaneo presente sul Mac.</div>`;
      updateStorageModalButton();
      return;
    }

    for (const r of rows) {
      const label = document.createElement("label");
      label.className = "storage-check-row";
      const left = document.createElement("div");
      left.className = "storage-check-left";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = r.checked;
      cb.dataset.type = r.type;
      if (r.type === "doc") cb.dataset.docId = String(r.id);
      cb.dataset.bytes = String(r.bytes);
      cb.addEventListener("change", updateStorageModalButton);

      const info = document.createElement("div");
      info.style.minWidth = "0";
      const titleEl = document.createElement("div");
      titleEl.className = "storage-check-title";
      titleEl.textContent = r.title;
      info.appendChild(titleEl);
      if (r.isCurrent) {
        const tag = document.createElement("div");
        tag.className = "storage-check-tag";
        tag.textContent = "Aperto in questo momento";
        info.appendChild(tag);
      }
      left.append(cb, info);

      const sz = document.createElement("span");
      sz.className = "storage-check-size num";
      sz.textContent = formatBytes(r.bytes);
      label.append(left, sz);
      list.appendChild(label);
    }
    updateStorageModalButton();
  }

  async function openStorageModal() {
    const data = await refreshStorage();
    if (!data) return;
    renderStorageModal(data);
    openModal("modal-storage");
  }

  // ------------------------------------------------------------------ modali
  function openModal(id) {
    $(id).classList.remove("hidden");
  }

  function closeModal(id) {
    $(id).classList.add("hidden");
  }

  function closePopover() {
    $("popover-appearance").classList.add("hidden");
  }

  function askConfirm(title, text, okLabel, isDanger, onConfirm) {
    $("modal-confirm-title").textContent = title;
    $("modal-confirm-text").textContent = text;
    const okBtn = $("btn-confirm-ok");
    okBtn.textContent = okLabel;
    okBtn.classList.toggle("danger-btn", !!isDanger);
    state.confirmAction = onConfirm;
    openModal("modal-confirm");
  }

  // ------------------------------------------------------------------ eventi
  function bindEvents() {
    // Barra superiore
    $("btn-back-library").addEventListener("click", () => setView("library"));
    $("btn-sidebar").addEventListener("click", () => {
      state.sidebarOpen = !state.sidebarOpen;
      applySidebarState();
    });
    $("sidebar-backdrop").addEventListener("click", () => {
      state.sidebarOpen = false;
      applySidebarState();
    });
    $("btn-settings").addEventListener("click", () => {
      setView(state.view === "settings" ? state.prevView : "settings");
    });
    $("btn-close-settings").addEventListener("click", () => setView(state.prevView));

    // Popover Aspetto
    $("btn-appearance").addEventListener("click", (ev) => {
      ev.stopPropagation();
      $("popover-appearance").classList.toggle("hidden");
    });
    document.addEventListener("click", (ev) => {
      const pop = $("popover-appearance");
      if (!pop.classList.contains("hidden") && !pop.contains(ev.target) && ev.target !== $("btn-appearance")) {
        closePopover();
      }
    });

    // Tema, carattere e dimensione (sia popover che impostazioni)
    for (const group of [$("pop-theme"), $("set-theme")]) {
      group.addEventListener("click", (ev) => {
        const btn = ev.target.closest("button[data-theme]");
        if (btn) saveSettings({ theme: btn.dataset.theme });
      });
    }
    for (const group of [$("pop-font-family"), $("set-font-family")]) {
      group.addEventListener("click", (ev) => {
        const btn = ev.target.closest("button[data-font]");
        if (btn) saveSettings({ font_family: btn.dataset.font });
      });
    }
    const bumpFont = (delta) => {
      const next = Math.max(14, Math.min(34, (state.settings.font_size || 20) + delta));
      saveSettings({ font_size: next });
    };
    $("pop-font-dec").addEventListener("click", () => bumpFont(-2));
    $("pop-font-inc").addEventListener("click", () => bumpFont(2));
    $("set-font-dec").addEventListener("click", () => bumpFont(-2));
    $("set-font-inc").addEventListener("click", () => bumpFont(2));

    // Impostazioni: ritmo, toggle, pronunce, spazio
    $("set-base-rate").addEventListener("change", (ev) => saveSettings({ base_rate: ev.target.value }));
    $("set-autoscroll").addEventListener("change", (ev) => saveSettings({ auto_scroll: ev.target.checked }));
    $("set-clean-text").addEventListener("change", (ev) => saveSettings({ clean_text: ev.target.checked }));
    $("set-replace-urls").addEventListener("change", (ev) => saveSettings({ replace_urls: ev.target.checked }));

    $("pron-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const src = $("pron-src").value.trim();
      const dst = $("pron-dst").value.trim();
      if (!src || !dst) return;
      const next = (state.settings.pronunciations || []).filter((p) => p[0].toLowerCase() !== src.toLowerCase());
      next.push([src, dst]);
      $("pron-src").value = "";
      $("pron-dst").value = "";
      saveSettings({ pronunciations: next }, { toast: "Pronuncia salvata." }).then(renderPronunciations);
    });

    $("btn-clear-audio").addEventListener("click", async () => {
      try {
        const res = await api("/api/storage/audio", { method: "DELETE" });
        clearAudioCache();
        renderStorageUI(res);
        toast(res.freed > 0 ? `Liberati ${formatBytes(res.freed)} di spazio.` : "Non c'erano file audio temporanei da rimuovere.");
      } catch (e) {
        toast(e.message, true);
      }
    });

    const onLimitChange = async (ev) => {
      const mb = parseInt(ev.target.value, 10);
      state.storageBannerDismissed = false;
      await saveSettings({ storage_limit_mb: mb });
      const data = await refreshStorage();
      if (data && !$("modal-storage").classList.contains("hidden")) {
        renderStorageModal(data);
      }
    };
    $("set-storage-limit").addEventListener("change", onLimitChange);
    $("modal-storage-limit").addEventListener("change", onLimitChange);
    $("btn-open-storage-modal").addEventListener("click", openStorageModal);
    $("btn-banner-manage").addEventListener("click", openStorageModal);
    $("btn-banner-dismiss").addEventListener("click", () => {
      state.storageBannerDismissed = true;
      $("storage-banner").classList.add("hidden");
    });

    $("btn-storage-free-selected").addEventListener("click", async () => {
      const checks = [...$("storage-check-list").querySelectorAll('input[type="checkbox"]:checked')];
      const docIds = checks.filter((c) => c.dataset.type === "doc").map((c) => parseInt(c.dataset.docId, 10));
      const includeOther = checks.some((c) => c.dataset.type === "other");
      if (!docIds.length && !includeOther) return;
      try {
        const res = await api("/api/storage/audio/clear", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ doc_ids: docIds, include_other: includeOther }),
        });
        if (state.doc && docIds.includes(state.doc.id)) {
          clearAudioCache();
        }
        renderStorageUI(res);
        closeModal("modal-storage");
        toast(`Liberati ${formatBytes(res.freed)} di spazio.`);
      } catch (e) {
        toast(e.message, true);
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        connectLive();
        if (state.isPlaying) acquireWakeLock();
      }
    });

    // Dropzone & Upload
    const dz = $("dropzone");
    const fi = $("file-input");
    $("btn-choose-file").addEventListener("click", (ev) => {
      ev.stopPropagation();
      fi.click();
    });
    $("btn-open-paste").addEventListener("click", (ev) => {
      ev.stopPropagation();
      $("paste-title").value = "";
      $("paste-text").value = "";
      openModal("modal-paste");
      setTimeout(() => $("paste-text").focus(), 40);
    });
    dz.addEventListener("click", () => fi.click());
    dz.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        fi.click();
      }
    });
    dz.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (ev) => {
      ev.preventDefault();
      dz.classList.remove("dragover");
      const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (file) handlePickedFile(file);
    });
    fi.addEventListener("change", () => {
      if (fi.files && fi.files[0]) handlePickedFile(fi.files[0]);
    });

    // Modale Incolla testo
    $("form-paste").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const title = $("paste-title").value.trim();
      const text = $("paste-text").value.trim();
      if (!text) return;
      const btn = $("btn-paste-submit");
      btn.disabled = true;
      try {
        const created = await api("/api/documents/text", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title, text }),
        });
        closeModal("modal-paste");
        toast(`"${created.title}" è pronto da ascoltare.`);
        await loadLibrary();
        await openDocument(created.id, false);
      } catch (e) {
        toast(e.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    // Modale intervallo pagine PDF
    document.querySelectorAll('input[name="pdf-mode"]').forEach((r) => {
      r.addEventListener("change", () => {
        $("pdf-range-fields").classList.toggle("hidden", r.value !== "range" || !r.checked);
      });
    });
    $("form-pdf").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const file = state.pendingPdfFile;
      if (!file) return;
      const mode = document.querySelector('input[name="pdf-mode"]:checked').value;
      let pFrom = null;
      let pTo = null;
      if (mode === "range") {
        pFrom = parseInt($("pdf-from").value, 10) || 1;
        pTo = parseInt($("pdf-to").value, 10) || state.pendingPdfPages;
        if (pFrom < 1 || pTo > state.pendingPdfPages || pFrom > pTo) {
          toast(`Inserisci un intervallo valido tra 1 e ${state.pendingPdfPages}.`, true);
          return;
        }
      }
      closeModal("modal-pdf");
      state.pendingPdfFile = null;
      await uploadFile(file, pFrom, pTo);
    });

    // Segnalibri
    $("btn-bookmark").addEventListener("click", () => {
      if (!state.doc) return;
      $("bm-label").value = "";
      openModal("modal-bookmark");
      setTimeout(() => $("bm-label").focus(), 40);
    });
    $("form-bookmark").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!state.doc) return;
      try {
        const bm = await api(`/api/documents/${state.doc.id}/bookmarks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idx: state.idx, label: $("bm-label").value.trim() }),
        });
        state.doc.bookmarks.push(bm);
        state.doc.bookmarks.sort((a, b) => a.idx - b.idx);
        closeModal("modal-bookmark");
        if (state.sidebarTab === "bookmarks") renderSidebar();
        toast("Segnalibro salvato.");
      } catch (e) {
        toast(e.message, true);
      }
    });

    // Esportazione MP3
    $("btn-export").addEventListener("click", startExport);
    $("btn-export-cancel").addEventListener("click", async () => {
      if (!state.exportJobId) return;
      try {
        await api(`/api/exports/${state.exportJobId}`, { method: "DELETE" });
      } catch (_) {}
      hideExportBanner();
      toast("Preparazione del file MP3 annullata.");
    });
    $("btn-export-close").addEventListener("click", hideExportBanner);

    // Tab sidebar
    document.querySelectorAll(".sidebar-tab").forEach((t) => {
      t.addEventListener("click", () => {
        state.sidebarTab = t.dataset.stab;
        renderSidebar();
      });
    });

    // Player
    $("btn-play").addEventListener("click", togglePlay);
    $("btn-prev").addEventListener("click", () => stepParagraph(-1));
    $("btn-next").addEventListener("click", () => stepParagraph(1));
    $("btn-back10").addEventListener("click", () => seekRelative(-10));
    $("btn-fwd10").addEventListener("click", () => seekRelative(10));
    $("player-speed").addEventListener("change", (ev) => saveSettings({ speed: parseFloat(ev.target.value) }));
    $("player-voice").addEventListener("change", (ev) => saveSettings({ voice: ev.target.value }));
    $("player-timer").addEventListener("change", (ev) => setSleepTimer(ev.target.value));

    // Scorrimento manuale: pausa auto-scroll + pulsante "Torna al punto di lettura"
    window.addEventListener("scroll", () => {
      if (state.view !== "reader" || !state.doc) return;
      if (Date.now() < state.programmaticScrollUntil) return;
      const active = $("reader-column").querySelector(`.para[data-idx="${state.idx}"]`);
      if (!active) return;
      const rect = active.getBoundingClientRect();
      const offscreen = rect.bottom < 70 || rect.top > window.innerHeight - 100;
      if (offscreen) {
        state.autoScrollPaused = true;
        $("btn-back-to-reading").classList.remove("hidden");
      } else {
        state.autoScrollPaused = false;
        $("btn-back-to-reading").classList.add("hidden");
      }
    }, { passive: true });

    $("btn-back-to-reading").addEventListener("click", () => {
      state.autoScrollPaused = false;
      $("btn-back-to-reading").classList.add("hidden");
      const active = $("reader-column").querySelector(`.para[data-idx="${state.idx}"]`);
      if (active) scrollToParagraph(active, true);
    });

    // Chiusura modali
    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll(".modal-backdrop").forEach((bg) => {
      bg.addEventListener("click", (ev) => {
        if (ev.target === bg) bg.classList.add("hidden");
      });
    });

    // Modale conferma
    $("btn-confirm-cancel").addEventListener("click", () => closeModal("modal-confirm"));
    $("btn-confirm-ok").addEventListener("click", () => {
      closeModal("modal-confirm");
      if (state.confirmAction) {
        const fn = state.confirmAction;
        state.confirmAction = null;
        fn();
      }
    });

    // Spegni app
    $("btn-shutdown").addEventListener("click", () => {
      askConfirm(
        "Spegnere Lettore Vocale?",
        "Il punto di lettura è già salvato. Spegnendo l'app liberi tutta la memoria del Mac.",
        "Spegni app",
        false,
        async () => {
          stopPlayback(false);
          disconnectLive();
          try {
            await api("/api/shutdown", { method: "POST" });
          } catch (_) {}
          $("shutdown-screen").classList.remove("hidden");
          setTimeout(() => {
            try { window.close(); } catch (_) {}
          }, 300);
        }
      );
    });

    // Scorciatoie da tastiera nel lettore
    document.addEventListener("keydown", (ev) => {
      const tag = (ev.target && ev.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (ev.key === "Escape") {
        closePopover();
        document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
        return;
      }
      if (state.view !== "reader" || !state.doc) return;
      const anyModal = [...document.querySelectorAll(".modal-backdrop")].some((m) => !m.classList.contains("hidden"));
      if (anyModal) return;

      if (ev.code === "Space") {
        ev.preventDefault();
        togglePlay();
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        stepParagraph(-1);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        stepParagraph(1);
      }
    });

    window.addEventListener("pagehide", () => disconnectLive(true));
    window.addEventListener("pageshow", () => connectLive());

    window.addEventListener("resize", () => {
      if (state.view === "reader") applySidebarState();
    });
  }

  // ------------------------------------------------------------------- avvio
  async function init() {
    bindEvents();
    setupMediaSession();
    connectLive();
    try {
      const [settings, voices] = await Promise.all([api("/api/settings"), api("/api/voices")]);
      state.settings = settings;
      state.voices = voices;
      populateVoiceSelect();
      applyAppearance();
      await loadLibrary();
      refreshStorage();
    } catch (e) {
      toast(e.message, true);
    }
  }

  init();
})();
