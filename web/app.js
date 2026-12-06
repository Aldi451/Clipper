/* Clipper — frontend tanpa framework, full offline. */
"use strict";

function loadProjectModes() {
  try {
    const saved = JSON.parse(localStorage.getItem("clipper.project-modes") || "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter(([, mode]) => mode === "ai" || mode === "manual"));
  } catch (err) {
    return {};
  }
}

const state = {
  health: null,
  settings: {},
  route: "new",
  param: "",
  job: null,
  clips: [],
  clipView: { jobId: "", filter: "all", sort: "score", selected: new Set() },
  projectMode: loadProjectModes(),
  modeModalPoll: null,
  poll: null,
  yt: null,
  editing: null,
  busy: {},
  viral: {
    config: null,
    items: [],
    selected: new Set(),
    query: "",
    filters: { region: "ID", days: 30, min_views: 100000, min_duration: 240, max_duration: 0, sort: "score", only_unused: false, use_api: true, category: "" },
    estimate: { dailyClips: 2, avgEligibleViews: 2500, ratePerThousand: 1, activeDays: 30, usdIdr: 16000 },
    loading: false,
    notes: [],
    backend: "",
  },
};

function setProjectMode(jobId, mode) {
  if (!jobId || (mode !== "ai" && mode !== "manual")) return;
  state.projectMode[jobId] = mode;
  try {
    localStorage.setItem("clipper.project-modes", JSON.stringify(state.projectMode));
  } catch (err) {}
}

function projectRouteHash(jobId) {
  const mode = state.projectMode[jobId];
  return `#/project/${encodeURIComponent(jobId)}${mode ? `?mode=${encodeURIComponent(mode)}` : ""}`;
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/* ------------------------------------------------------------------ */
/* util                                                               */
/* ------------------------------------------------------------------ */
function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtTime(seconds, withMs = false) {
  const s = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const base = (h ? String(h) + ":" : "") + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0");
  return withMs ? base + "." + String(Math.floor((s % 1) * 10)) : base;
}

function fmtDur(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (s < 60) return s + " detik";
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return m + " mnt" + (rest ? " " + rest + " dtk" : "");
}

function fmtViews(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(1).replace(".0", "") + " M";
  if (v >= 1e6) return (v / 1e6).toFixed(1).replace(".0", "") + " jt";
  if (v >= 1e3) return (v / 1e3).toFixed(1).replace(".0", "") + " rb";
  return String(v);
}

function fmtAge(publishedAt) {
  const ts = Number(publishedAt) || 0;
  if (!ts) return "tanggal ?";
  const hours = Math.max(0, (Date.now() / 1000 - ts) / 3600);
  if (hours < 1) return Math.round(hours * 60) + " mnt lalu";
  if (hours < 24) return Math.round(hours) + " jam lalu";
  const days = Math.round(hours / 24);
  if (days < 30) return days + " hari lalu";
  const months = Math.round(days / 30);
  if (months < 12) return months + " bln lalu";
  return Math.round(months / 12) + " thn lalu";
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

let _lastToast = { msg: "", kind: "", at: 0 };

function toast(message, kind = "") {
  const root = $("#toasts");
  if (!root) return;
  // buang toast kembar (mis. beberapa polling melaporkan hal yang sama) supaya
  // notifikasi tidak membanjiri pojok kanan bawah
  const now = Date.now();
  if (_lastToast.msg === message && _lastToast.kind === kind && now - _lastToast.at < 1200) return;
  _lastToast = { msg: message, kind, at: now };
  // maksimal 3 notifikasi tampil bersamaan
  while (root.children.length >= 3) root.firstElementChild.remove();
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    el.style.transition = "0.25s";
    setTimeout(() => el.remove(), 300);
  }, 4200);
}

async function api(path, options = {}) {
  const opts = { method: options.method || "GET", headers: {} };
  if (options.body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, opts);
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (err) {
      data = { detail: text };
    }
  }
  if (!res.ok) {
    const detail = data && (data.detail || data.message);
    const err = new Error(typeof detail === "string" ? detail : "Permintaan gagal (" + res.status + ")");
    if (data && typeof data === "object") {
      err.help = data.help || null;
    }
    throw err;
  }
  return data;
}

function debounce(fn, wait = 500) {
  let timer = null;
  return function (...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), wait);
  };
}

function stopPolling() {
  if (state.poll) {
    clearInterval(state.poll);
    state.poll = null;
  }
}

function startPolling(fn, interval = 1600) {
  stopPolling();
  state.poll = setInterval(fn, interval);
}

/* ------------------------------------------------------------------ */
/* health & settings                                                  */
/* ------------------------------------------------------------------ */
async function loadHealth() {
  try {
    state.health = await api("/api/health");
    applyHealth();
  } catch (err) {
    console.warn(err);
  }
}

function applyHealth() {
  const h = state.health;
  if (!h) return;
  const ff = $("#chip-ffmpeg");
  const wh = $("#chip-whisper");
  const yt = $("#chip-youtube");
  if (ff) {
    const dot = $(".dot", ff);
    dot.className = "dot " + (h.ffmpeg ? "on" : "off");
    ff.title = h.ffmpeg ? "ffmpeg siap: " + h.ffmpeg_path : "ffmpeg tidak ditemukan";
  }
  if (wh) {
    const dot = $(".dot", wh);
    const lib = !!h.whisper;
    const modelReady = !!h.whisper_model_ready;
    dot.className = "dot " + (modelReady ? "on" : lib ? "warn" : "off");
    wh.title = !lib
      ? "Library faster-whisper belum terpasang (clip dipotong otomatis)"
      : modelReady
        ? `Whisper siap: library + model ${h.whisper_model} terunduh`
        : `Library terpasang, model ${h.whisper_model} belum diunduh — unduh di Pengaturan`;
    const state = $("#chip-whisper-state");
    if (state) state.textContent = !lib ? "(tanpa library)" : modelReady ? "" : "(model belum)";
  }
  if (yt) {
    const dot = $(".dot", yt);
    dot.className = "dot " + (h.youtube ? "on" : "off");
    yt.title = h.youtube ? "YouTube terhubung" : "YouTube belum terhubung";
  }
  const tk = $("#chip-tiktok");
  if (tk) {
    const dot = $(".dot", tk);
    dot.className = "dot " + (h.tiktok_login ? "on" : h.tiktok ? "warn" : "off");
    tk.title = h.tiktok_login
      ? "TikTok siap upload (sudah login)"
      : h.tiktok
        ? "TikTok siap, belum login"
        : "Dukungan TikTok belum dipasang";
  }
  const version = $("#app-version");
  if (version) version.textContent = h.version || "—";
}

async function loadSettings() {
  try {
    state.settings = await api("/api/settings");
  } catch (err) {
    console.warn(err);
  }
}

async function saveSettings(patch) {
  try {
    state.settings = await api("/api/settings", { method: "PATCH", body: patch });
    return true;
  } catch (err) {
    toast("Gagal simpan pengaturan: " + err.message, "bad");
    return false;
  }
}

const saveSettingsDebounced = debounce((patch) => saveSettings(patch), 600);

/* ------------------------------------------------------------------ */
/* router                                                             */
/* ------------------------------------------------------------------ */
function parseRoute() {
  const rawHash = location.hash.replace(/^#\/?/, "");
  const [pathPart, queryPart] = rawHash.split("?");
  const parts = (pathPart || "").split("/").filter(Boolean);
  if (!parts.length) return { route: "new", param: "" };
  if (parts[0] === "project" && parts[1]) {
    if (queryPart) {
      const qs = new URLSearchParams(queryPart);
      const m = qs.get("mode");
      if (m === "ai" || m === "manual") setProjectMode(parts[1], m);
    }
    return { route: "project", param: parts[1] };
  }
  if (parts[0] === "editor" && parts[1]) return { route: "editor", param: parts[1] };
  if (["new", "viral", "projects", "youtube", "tiktok", "settings"].includes(parts[0])) {
    return { route: parts[0], param: "" };
  }
  return { route: "new", param: "" };
}

async function renderRoute() {
  stopPolling();
  closeModal();
  const { route, param } = parseRoute();
  state.route = route;
  state.param = param;
  $$(".nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === route));
  const view = $("#view");
  view.innerHTML = `<div class="empty"><div class="spinner"></div> Memuat…</div>`;
  try {
    if (route === "new") await renderNew();
    else if (route === "viral") await renderViral();
    else if (route === "projects") await renderProjects();
    else if (route === "project") await renderProject(param);
    else if (route === "editor") await renderEditorRoute(param);
    else if (route === "youtube") await renderYouTube();
    else if (route === "tiktok") await renderTikTok();
    else if (route === "settings") await renderSettings();
  } catch (err) {
    view.innerHTML = `<div class="card"><h2>Terjadi kesalahan</h2><p class="sub">${esc(err.message)}</p>
      <button class="btn" onclick="location.reload()">Muat ulang</button></div>`;
  }
}

window.addEventListener("hashchange", renderRoute);

/* ------------------------------------------------------------------ */
/* view: buat clip                                                    */
/* ------------------------------------------------------------------ */
function quickSettingsHtml() {
  const s = state.settings;
  return `
    <div class="field">
      <label>Maks. jumlah clip</label>
      <input class="input" type="number" min="1" max="20" data-setting="target_clips" value="${esc(s.target_clips)}" />
    </div>
    <div class="field">
      <label>Skor minimum (0–100)</label>
      <input class="input" type="number" min="0" max="100" step="5" data-setting="min_clip_score" value="${esc(s.min_clip_score ?? 55)}" />
      <span class="tiny dim">0 = nonaktif; hasil bisa lebih sedikit</span>
    </div>
    <div class="field">
      <label>Durasi min (detik)</label>
      <input class="input" type="number" min="5" max="180" data-setting="min_clip_seconds" value="${esc(s.min_clip_seconds)}" />
    </div>
    <div class="field">
      <label>Durasi maks (detik)</label>
      <input class="input" type="number" min="10" max="180" data-setting="max_clip_seconds" value="${esc(s.max_clip_seconds)}" />
    </div>
    <div class="field">
      <label>Gaya video</label>
      <select class="select" data-setting="layout">
        <option value="fit" ${s.layout === "fit" ? "selected" : ""}>Otomatis / Blur background</option>
        <option value="crop" ${s.layout === "crop" ? "selected" : ""}>Crop penuh 9:16 (fokus pembicara)</option>
        <option value="gameplay" ${s.layout === "gameplay" ? "selected" : ""}>Gameplay (atas game, bawah host)</option>
      </select>
    </div>
  `;
}

async function renderNew() {
  const view = $("#view");
  view.innerHTML = `
    <section class="hero">
      <h1>Video panjang jadi <span class="g">Shorts otomatis</span>.</h1>
      <p class="sub">
        Tempel link YouTube / TikTok / Instagram / X, atau lampirkan file dari komputer.
        Clipper transkripsi lokal, cari momen paling menarik, bikin caption karaoke 9:16,
        lalu kirim ke YouTube Shorts kamu — semua jalan di mesin sendiri, tanpa biaya.
      </p>

      <div class="url-bar">
        <input class="input" id="url-input" placeholder="https://www.youtube.com/watch?v=…  atau  https://vt.tiktok.com/…" spellcheck="false" />
        <button class="btn primary" id="btn-url">Buat Clip →</button>
      </div>

      <div class="drop" id="drop">
        <div class="ico-lg">⬆</div>
        <div class="big">Tarik &amp; lepas video di sini</div>
        <div class="hint">atau klik untuk pilih file · mp4, mov, mkv, webm, mp3 · tanpa batas durasi</div>
        <div id="upload-progress" style="display:none;margin-top:16px;max-width:420px;margin-inline:auto">
          <div class="bar"><i style="width:0%"></i></div>
          <div class="hint" id="upload-label" style="margin-top:6px"></div>
        </div>
        <input type="file" id="file-input" accept="video/*,audio/*,.mkv,.webm,.mov,.flv,.ts" hidden />
      </div>

      <div class="row" style="margin-top:12px;justify-content:center">
        <span class="tiny dim">Belum tahu mau clip apa?</span>
        <a class="tiny" href="#/viral">🔥 Cari video yang sedang viral →</a>
      </div>

      <div class="card tight" style="margin-top:16px">
        <div class="card-title" style="margin-bottom:10px">
          <h3 style="font-size:13px;color:var(--muted);text-transform:uppercase;letter-spacing:.07em">Pengaturan cepat</h3>
          <a href="#/settings" class="tiny">Lainnya →</a>
        </div>
        <div class="quick" id="quick">${quickSettingsHtml()}</div>
      </div>
    </section>

    <section class="card" style="margin-top:18px">
      <div class="card-title">
        <h2>Project terakhir</h2>
        <a href="#/projects" class="tiny">Lihat semua →</a>
      </div>
      <div id="recent"><div class="empty"><div class="spinner"></div></div></div>
    </section>
  `;

  const input = $("#file-input");
  const drop = $("#drop");

  drop.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    if (input.files && input.files[0]) uploadFile(input.files[0]);
    input.value = "";
  });
  ["dragenter", "dragover"].forEach((ev) =>
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add("drag");
    })
  );
  ["dragleave", "drop"].forEach((ev) =>
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.remove("drag");
    })
  );
  drop.addEventListener("drop", (e) => {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) uploadFile(file);
  });

  $("#btn-url").addEventListener("click", submitUrl);
  $("#url-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitUrl();
  });

  $$("#quick [data-setting]").forEach((el) => {
    el.addEventListener("change", () => {
      const raw = el.value;
      const value = el.type === "number" ? Number(raw) : raw;
      saveSettings({ [el.dataset.setting]: value });
      if (el.dataset.setting === "layout") toast("Gaya video disimpan");
    });
  });

  loadRecent();
  startPolling(loadRecent, 3500);
}

async function submitUrl() {
  const el = $("#url-input");
  const url = (el.value || "").trim();
  if (!url) {
    el.focus();
    return;
  }
  const btn = $("#btn-url");
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span> Menyiapkan…`;
  try {
    const job = await api("/api/jobs/url", { method: "POST", body: { url } });
    el.value = "";
    btn.disabled = false;
    btn.innerHTML = "Buat Clip →";
    toast("Mengunduh video full — silakan pilih Mode Editing", "ok");
    await loadRecent();
    await openProjectModeModal(job.id, job);
  } catch (err) {
    toast(err.message, "bad");
    btn.disabled = false;
    btn.innerHTML = "Buat Clip →";
  }
}

function uploadFile(file) {
  const bar = $("#upload-progress");
  const fill = $("#upload-progress .bar > i");
  const label = $("#upload-label");
  if (!bar) return;
  bar.style.display = "block";
  fill.style.width = "0%";
  label.textContent = "Mengunggah " + file.name + " (" + (file.size / 1048576).toFixed(1) + " MB)…";

  const form = new FormData();
  form.append("file", file);
  form.append("title", file.name.replace(/\.[^.]+$/, ""));

  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/jobs/upload");
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    const pct = (e.loaded / e.total) * 100;
    fill.style.width = pct.toFixed(1) + "%";
    label.textContent = "Mengunggah " + pct.toFixed(0) + "% · " + (e.loaded / 1048576).toFixed(1) + " / " + (e.total / 1048576).toFixed(1) + " MB";
  };
  xhr.onload = async () => {
    fill.style.width = "100%";
    if (xhr.status >= 200 && xhr.status < 300) {
      let job = null;
      try {
        job = JSON.parse(xhr.responseText);
      } catch (err) {}
      label.textContent = "Upload selesai — pilih Mode Editing…";
      toast("File video full siap — pilih Render Hook AI atau Edit Manual", "ok");
      await loadRecent();
      if (job && job.id) await openProjectModeModal(job.id, job);
    } else {
      let msg = "Upload gagal";
      try {
        msg = JSON.parse(xhr.responseText).detail || msg;
      } catch (err) {}
      toast(msg, "bad");
      label.textContent = msg;
    }
    setTimeout(() => {
      bar.style.display = "none";
    }, 1500);
  };
  xhr.onerror = () => {
    toast("Koneksi upload terputus", "bad");
    label.textContent = "Gagal upload";
  };
  xhr.send(form);
}

function statusTag(job) {
  if (job.status === "done" && job.stage === "siap_pilih" && !job.clip_count) {
    return `<span class="tag run">Siap Dipilih</span>`;
  }
  const map = {
    queued: ["Antrean", ""],
    running: ["Diproses", "run"],
    done: ["Selesai", "done"],
    cancelled: ["Dibatalkan", ""],
    error: ["Gagal", "err"],
  };
  const [label, cls] = map[job.status] || [job.status, ""];
  return `<span class="tag ${cls}">${esc(label)}</span>`;
}

function jobCardHtml(job) {
  const progress = Math.round((job.progress || 0) * 100);
  const thumb = job.thumb_clip
    ? `<img src="/api/clips/${esc(job.thumb_clip)}/thumb?v=${Math.round(job.updated_at || 0)}" onerror="this.remove()" />`
    : `<span>${job.kind === "url" ? "🔗" : "🎬"}</span>`;
  const aiCount = Number(job.ai_clip_count || 0);
  const manualCount = Number(job.manual_clip_count || 0);
  return `
    <div class="project" data-action="open-job" data-id="${esc(job.id)}" title="Klik untuk membuka project">
      <div class="pthumb">${thumb}</div>
      <div class="pbody">
        <div class="ptitle">${esc(job.title || job.source || "Tanpa judul")}</div>
        <div class="meta-row">
          ${statusTag(job)}
          ${aiCount ? `<span class="tag" style="border-color:rgba(124,92,255,.45);color:#c4b5fd">🪄 ${aiCount} AI</span>` : ""}
          ${manualCount ? `<span class="tag" style="border-color:rgba(0,210,255,.45);color:#67e8f9">✂ ${manualCount} Manual</span>` : ""}
          ${!aiCount && !manualCount && job.clip_count ? `<span>${job.clip_count} clip</span>` : ""}
          ${job.uploaded_count ? `<span class="tag up">${job.uploaded_count} upload</span>` : ""}
          ${job.duration ? `<span>${fmtDur(job.duration)}</span>` : ""}
        </div>
        ${
          job.status === "running" || job.status === "queued"
            ? `<div class="bar thin"><i style="width:${progress}%"></i></div>
               <div class="tiny dim">${esc(job.message || job.stage || "")}</div>`
            : `<div class="tiny dim">${new Date(job.created_at * 1000).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" })} · Klik untuk membuka project</div>`
        }
      </div>
    </div>`;
}

async function loadRecent() {
  const box = $("#recent");
  if (!box) return;
  try {
    const jobs = await api("/api/jobs?limit=6");
    state.jobs = jobs;
    if (!jobs.length) {
      box.innerHTML = `<div class="empty"><div class="big">✂️</div>Belum ada project. Tempel link atau lampirkan video di atas.</div>`;
      return;
    }
    box.innerHTML = `<div class="projects">${jobs.map(jobCardHtml).join("")}</div>`;
  } catch (err) {
    box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

/* ------------------------------------------------------------------ */
/* view: video viral                                                  */
/* ------------------------------------------------------------------ */
function viralBackendLabel(backends) {
  if (!backends) return "";
  if (backends.api_available && backends.prefer_api) {
    return backends.api_key ? "YouTube API (API key)" : "YouTube API (akun terhubung)";
  }
  if (backends.ytdlp) return "yt-dlp (tanpa login)";
  return "tidak ada backend";
}

function viralCardHtml(item) {
  const selected = state.viral.selected.has(item.id);
  const scoreClass = item.score >= 70 ? "hot" : item.score >= 45 ? "warm" : "";
  return `
    <article class="viral-card ${selected ? "selected" : ""}" data-viral="${esc(item.id)}">
      <div class="vc-thumb" data-action="viral-open" data-url="${esc(item.url)}">
        <img loading="lazy" src="${esc(item.thumbnail)}" alt="" onerror="this.style.opacity=.15" />
        <span class="vc-dur">${esc(fmtTime(item.duration))}</span>
        <span class="vc-score ${scoreClass}" title="Skor viral">${Math.round(item.score)}</span>
        <label class="vc-check" title="Pilih untuk diproses sekaligus">
          <input type="checkbox" data-action="viral-select" data-id="${esc(item.id)}" ${selected ? "checked" : ""} />
        </label>
        ${item.used_job_id ? `<span class="vc-used">sudah diproses</span>` : ""}
      </div>
      <div class="vc-body">
        <div class="vc-title" title="${esc(item.title)}">${esc(item.title)}</div>
        <div class="tiny dim vc-channel">${esc(item.channel || "—")}</div>
        <div class="meta-row">
          <span>${esc(fmtViews(item.views))} views</span>
          <span>·</span>
          <span>${esc(fmtAge(item.published_at))}</span>
          <span>·</span>
          <span title="views per jam">${esc(fmtViews(item.vph))}/jam</span>
          ${item.query ? `<span class="tag" style="text-transform:none">${esc(item.query)}</span>` : `<span class="tag">trending</span>`}
        </div>
        <div class="clip-actions">
          <button class="btn small primary" data-action="viral-clip" data-id="${esc(item.id)}">Buat clip</button>
          <a class="btn small ghost" href="${esc(item.url)}" target="_blank" rel="noopener">Buka ↗</a>
          ${item.used_job_id ? `<a class="btn small ghost" href="#/project/${esc(item.used_job_id)}">Lihat project</a>` : ""}
        </div>
      </div>
    </article>`;
}

function viralFilterBar() {
  const f = state.viral.filters;
  const cfg = state.viral.config || { regions: [], categories: [] };
  return `
    <div class="grid-3" style="margin-top:14px">
      <div class="field">
        <label>Negara / region trending</label>
        <select class="select" data-viral-filter="region">
          ${(cfg.regions || []).map((r) => `<option value="${esc(r.code)}" ${f.region === r.code ? "selected" : ""}>${esc(r.label)}</option>`).join("")}
        </select>
      </div>
      <div class="field">
        <label>Rentang waktu</label>
        <select class="select" data-viral-filter="days">
          ${[[7, "7 hari terakhir"], [14, "14 hari"], [30, "30 hari"], [90, "3 bulan"], [365, "1 tahun"]]
            .map(([v, label]) => `<option value="${v}" ${Number(f.days) === v ? "selected" : ""}>${label}</option>`)
            .join("")}
        </select>
      </div>
      <div class="field">
        <label>Minimal views</label>
        <select class="select" data-viral-filter="min_views">
          ${[[0, "Semua"], [10000, "10 rb"], [50000, "50 rb"], [100000, "100 rb"], [500000, "500 rb"], [1000000, "1 juta"], [5000000, "5 juta"]]
            .map(([v, label]) => `<option value="${v}" ${Number(f.min_views) === v ? "selected" : ""}>${label}</option>`)
            .join("")}
        </select>
      </div>
      <div class="field">
        <label>Durasi video</label>
        <select class="select" data-viral-filter="duration_preset">
          ${[
            ["long", "Video panjang (≥ 4 menit)"],
            ["medium", "Sedang (1–4 menit)"],
            ["short", "Shorts (≤ 3 menit)"],
            ["all", "Semua durasi"],
          ]
            .map(([v, label]) => {
              const active = v === "long" ? Number(f.min_duration) >= 240 && !Number(f.max_duration)
                : v === "short" ? Number(f.max_duration) === 180
                : v === "medium" ? Number(f.min_duration) === 60 && Number(f.max_duration) === 240
                : !Number(f.min_duration) && !Number(f.max_duration);
              return `<option value="${v}" ${active ? "selected" : ""}>${label}</option>`;
            })
            .join("")}
        </select>
      </div>
      <div class="field">
        <label>Kategori</label>
        <select class="select" data-viral-filter="category">
          ${(cfg.categories || []).map((c) => `<option value="${esc(c.id)}" ${f.category === c.id ? "selected" : ""}>${esc(c.label)}</option>`).join("")}
        </select>
      </div>
      <div class="field">
        <label>Sumber pencarian</label>
        <label class="switch" style="margin-top:6px">
          <input type="checkbox" data-viral-filter="use_api" ${f.use_api ? "checked" : ""} ${cfg.backends && cfg.backends.api_available ? "" : "disabled"} />
          <span class="track"></span>
          <span class="tiny">${cfg.backends && cfg.backends.api_available ? "Pakai YouTube API resmi (akurat, pakai kuota)" : "API belum aktif — memakai yt-dlp"}</span>
        </label>
      </div>
    </div>`;
}

function viralEarningsEstimateHtml() {
  const values = state.viral.estimate;
  return `
    <div class="card viral-estimate-card">
      <div class="card-title">
        <h2>Simulasi pendapatan dari views</h2>
        <span class="tag">Kalkulator ilustrasi</span>
      </div>
      <p class="hint" style="margin-top:0">
        Isi angka campaign yang kamu ikuti sendiri. Hasilnya hanya hitungan matematis berdasarkan eligible views dan tarif—bukan janji atau prediksi pendapatan.
      </p>
      <div class="grid-3">
        <div class="field">
          <label>Clip diunggah per hari</label>
          <input class="input" type="number" min="0" max="100" step="1" data-estimate="dailyClips" value="${values.dailyClips}" />
        </div>
        <div class="field">
          <label>Eligible views rata-rata per clip</label>
          <input class="input" type="number" min="0" max="1000000" step="100" data-estimate="avgEligibleViews" value="${values.avgEligibleViews}" />
        </div>
        <div class="field">
          <label>Tarif campaign per 1.000 views (USD)</label>
          <input class="input" type="number" min="0" max="1000" step="0.1" data-estimate="ratePerThousand" value="${values.ratePerThousand}" />
        </div>
        <div class="field">
          <label>Hari aktif per bulan</label>
          <input class="input" type="number" min="1" max="31" step="1" data-estimate="activeDays" value="${values.activeDays}" />
        </div>
        <div class="field">
          <label>Kurs simulasi (Rp per USD)</label>
          <input class="input" type="number" min="1" max="1000000" step="100" data-estimate="usdIdr" value="${values.usdIdr}" />
        </div>
      </div>
      <p class="tiny dim" style="margin:0 0 8px">Kurs awal hanya angka contoh, bukan nilai kurs live. Ubah sesuai kurs yang ingin kamu pakai.</p>
      <div class="grid-3" style="margin-top:8px">
        <div class="stat"><span class="v" id="viral-estimate-views">—</span><span class="k">eligible views / bulan</span></div>
        <div class="stat"><span class="v" id="viral-estimate-usd">—</span><span class="k">simulasi USD / bulan</span></div>
        <div class="stat"><span class="v" id="viral-estimate-idr">—</span><span class="k">simulasi Rupiah / bulan</span></div>
      </div>
      <p class="tiny dim" style="margin-bottom:0">
        Platform/campaign bisa punya syarat, batas views, moderasi, pajak, dan kurs aktual sendiri. Views yang tidak memenuhi syarat atau clip yang ditolak tidak dihitung.
      </p>
    </div>`;
}

function updateViralEarningsEstimate() {
  const values = state.viral.estimate;
  const views = Math.max(0, Number(values.dailyClips) || 0)
    * Math.max(0, Number(values.avgEligibleViews) || 0)
    * Math.max(0, Number(values.activeDays) || 0);
  const usd = views / 1000 * Math.max(0, Number(values.ratePerThousand) || 0);
  const idr = usd * Math.max(0, Number(values.usdIdr) || 0);
  const numberId = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
  const numberUsd = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const viewsEl = $("#viral-estimate-views");
  const usdEl = $("#viral-estimate-usd");
  const idrEl = $("#viral-estimate-idr");
  if (viewsEl) viewsEl.textContent = numberId.format(Math.round(views));
  if (usdEl) usdEl.textContent = "$" + numberUsd.format(usd);
  if (idrEl) idrEl.textContent = "Rp " + numberId.format(Math.round(idr));
}

async function renderViral() {
  const view = $("#view");
  const [config, cached] = await Promise.all([
    api("/api/discover/config"),
    api("/api/discover?limit=60&sort=" + encodeURIComponent(state.viral.filters.sort)),
  ]);
  state.viral.config = config;
  if (!state.viral.items.length) state.viral.items = cached;
  const f = state.viral.filters;
  if (config.defaults) {
    // pakai default dari pengaturan kalau belum pernah cari
    if (!state.viral.touched) {
      f.region = config.defaults.region || f.region;
      f.days = Number(config.defaults.days) || f.days;
      if (Number.isFinite(Number(config.defaults.min_views))) f.min_views = Number(config.defaults.min_views);
      if (Number.isFinite(Number(config.defaults.min_duration))) f.min_duration = Number(config.defaults.min_duration);
      f.max_duration = Number(config.defaults.max_duration) || 0;
      f.use_api = config.defaults.use_api !== false;
    }
  }

  const backends = config.backends || {};
  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Video viral <span class="g">siap di-clip</span></h1>
        <p class="sub">
          Cari video yang sedang ramai (trending + pencarian "paling banyak ditonton"), lalu
          satu klik untuk dijadikan bahan clip. Video hanya diunduh saat kamu klik <b>Buat clip</b>.
        </p>
      </div>
      <span class="tag ${backends.api_available ? "done" : ""}">${esc(viralBackendLabel(backends))}</span>
    </div>

    <div class="card tight">
      <div class="url-bar" style="margin-top:0">
        <input class="input" id="viral-q" placeholder="Kata kunci, mis: podcast indonesia, motivasi hidup, ceramah… (pisahkan dengan koma)"
          value="${esc(state.viral.query || config.defaults && config.defaults.queries || "")}" />
        <button class="btn primary" id="viral-search">🔥 Cari viral</button>
      </div>
      <div class="pill-row" id="viral-presets" style="margin-top:10px">
        ${(config.presets || []).slice(0, 14).map((p) =>
          `<button class="chip-btn" data-action="viral-preset" data-query="${esc(p.query)}">${esc(p.label)}</button>`
        ).join("")}
      </div>
      ${viralFilterBar()}
      <div class="row" style="margin-top:14px;justify-content:space-between">
        <div class="row">
          <button class="btn small ghost" data-action="viral-trending">Ambil trending sekarang</button>
          <span class="tiny dim" id="viral-status">${state.viral.notes.length ? esc(state.viral.notes[state.viral.notes.length - 1]) : ""}</span>
        </div>
        <span class="tiny dim">Skor viral = kecepatan views/jam + total views + engagement</span>
      </div>
    </div>

    <div class="notice tiny">
      <b>Catatan hak cipta:</b> mengunggah ulang video orang lain apa adanya bisa melanggar hak cipta dan
      berisiko klaim/strike. Pakai clip sebagai bahan komentar, reaksi, atau potongan transformatif,
      dan sebutkan sumbernya di deskripsi.
    </div>

    ${viralEarningsEstimateHtml()}

    <div class="row" style="justify-content:space-between;margin:18px 0 10px;gap:10px">
      <h2 style="font-size:16px;margin:0">Hasil <span class="tiny dim" id="viral-count">${state.viral.items.length} video</span></h2>
      <div class="row">
        <select class="select" id="viral-sort" style="width:auto;padding:8px 34px 8px 12px">
          ${[["score", "Skor viral"], ["vph", "Views/jam"], ["views", "Total views"], ["recent", "Terbaru"], ["new", "Baru ditemukan"]]
            .map(([v, label]) => `<option value="${v}" ${state.viral.filters.sort === v ? "selected" : ""}>${label}</option>`)
            .join("")}
        </select>
        <label class="switch tiny">
          <input type="checkbox" id="viral-only-unused" ${state.viral.filters.only_unused ? "checked" : ""} />
          <span class="track"></span><span>Belum diproses</span>
        </label>
        <button class="btn small primary" data-action="viral-clip-batch" ${state.viral.selected.size ? "" : "disabled"}>
          Buat clip terpilih${state.viral.selected.size ? ` (${state.viral.selected.size})` : ""}
        </button>
        <button class="btn small ghost danger" data-action="viral-clear">Bersihkan daftar</button>
      </div>
    </div>

    <div id="viral-results">
      ${state.viral.loading ? `<div class="empty"><div class="spinner"></div><div style="margin-top:10px">Mencari video viral… (bisa 10–60 detik)</div></div>` : ""}
      ${
        !state.viral.loading && state.viral.items.length
          ? `<div class="viral-grid">${state.viral.items.map(viralCardHtml).join("")}</div>`
          : !state.viral.loading
            ? `<div class="card"><div class="empty"><div class="big">🔥</div>
                Belum ada hasil. Tulis kata kunci lalu <b>Cari viral</b>, atau ambil trending sekarang.
                <div style="margin-top:14px"><button class="btn primary" data-action="viral-trending">Ambil trending sekarang</button></div>
              </div></div>`
            : ""
      }
    </div>
  `;

  const input = $("#viral-q");
  if (input) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") runViralSearch();
    });
  }
  $("#viral-search")?.addEventListener("click", () => runViralSearch());
  $("#viral-sort")?.addEventListener("change", async (e) => {
    state.viral.filters.sort = e.target.value;
    await refreshViralList();
  });
  $("#viral-only-unused")?.addEventListener("change", async (e) => {
    state.viral.filters.only_unused = e.target.checked;
    await refreshViralList();
  });
  $$("[data-viral-filter]").forEach((el) => {
    el.addEventListener("change", () => {
      const key = el.dataset.viralFilter;
      state.viral.touched = true;
      if (key === "duration_preset") {
        const presets = {
          long: { min_duration: 240, max_duration: 0 },
          medium: { min_duration: 60, max_duration: 240 },
          short: { min_duration: 0, max_duration: 180 },
          all: { min_duration: 0, max_duration: 0 },
        };
        Object.assign(state.viral.filters, presets[el.value] || presets.all);
      } else if (key === "use_api") {
        state.viral.filters.use_api = el.checked;
      } else if (["days", "min_views", "region"].includes(key)) {
        state.viral.filters[key] = key === "region" ? el.value : Number(el.value);
      } else {
        state.viral.filters[key] = el.value;
      }
    });
  });
  $$('[data-estimate]').forEach((el) => {
    el.addEventListener("input", () => {
      const key = el.dataset.estimate;
      const bounds = {
        dailyClips: [0, 100],
        avgEligibleViews: [0, 1000000],
        ratePerThousand: [0, 1000],
        activeDays: [1, 31],
        usdIdr: [1, 1000000],
      }[key];
      if (!bounds) return;
      const raw = el.value === "" ? bounds[0] : Number(el.value);
      const bounded = Number.isFinite(raw) ? Math.max(bounds[0], Math.min(bounds[1], raw)) : bounds[0];
      const value = key === "activeDays" ? Math.round(bounded) : bounded;
      state.viral.estimate[key] = value;
      updateViralEarningsEstimate();
    });
    el.addEventListener("change", () => {
      el.value = String(state.viral.estimate[el.dataset.estimate]);
    });
  });
  updateViralEarningsEstimate();
}

function setViralStatus(text) {
  const el = $("#viral-status");
  if (el) el.textContent = text || "";
}

async function runViralSearch() {
  const f = state.viral.filters;
  const qInput = $("#viral-q");
  const queries = (qInput ? qInput.value : state.viral.query || "")
    .split(",")
    .map((q) => q.trim())
    .filter(Boolean);
  state.viral.query = queries.join(", ");
  state.viral.touched = true;
  state.viral.loading = true;
  state.viral.notes = [];
  const resultsBox = $("#viral-results");
  if (resultsBox) resultsBox.innerHTML = `<div class="empty"><div class="spinner"></div><div style="margin-top:10px">Mencari video viral… (bisa 10–60 detik)</div></div>`;
  const btn = $("#viral-search");
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> Mencari…`;
  }
  setViralStatus("Menghubungi YouTube…");
  try {
    const res = await api("/api/discover/search", {
      method: "POST",
      body: {
        queries,
        region: f.region,
        days: f.days,
        min_views: f.min_views,
        min_duration: f.min_duration,
        max_duration: f.max_duration,
        limit: Number(state.viral.config?.defaults?.limit || 24),
        include_trending: true,
        category: f.category,
        use_api: f.use_api,
        enrich: true,
      },
    });
    state.viral.items = res.items || [];
    state.viral.notes = res.notes || [];
    state.viral.backend = res.backend || "";
    state.viral.selected.clear();
    await renderViral();
    const last = state.viral.notes[state.viral.notes.length - 1] || "";
    toast(last || (state.viral.items.length + " video ditemukan"), state.viral.items.length ? "ok" : "bad");
  } catch (err) {
    toast(err.message, "bad");
    state.viral.loading = false;
    if (resultsBox) {
      resultsBox.innerHTML = `<div class="card"><div class="empty"><div class="big">😵</div>
        ${esc(err.message)}<div style="margin-top:14px"><button class="btn" onclick="location.reload()">Muat ulang</button></div></div></div>`;
    }
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = "🔥 Cari viral";
    }
  }
}

async function fetchViralTrending() {
  const f = state.viral.filters;
  const btn = document.querySelector('[data-action="viral-trending"]');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> Mengambil…`;
  }
  setViralStatus("Mengambil trending YouTube…");
  try {
    const res = await api("/api/discover/trending", {
      method: "POST",
      body: {
        region: f.region,
        limit: Number(state.viral.config?.defaults?.limit || 24),
        category: f.category,
        days: f.days,
        use_api: f.use_api,
        enrich: true,
      },
    });
    if (res.items && res.items.length) {
      const known = new Set(state.viral.items.map((i) => i.id));
      state.viral.items = [...res.items.filter((i) => !known.has(i.id)), ...state.viral.items];
    }
    state.viral.notes = res.notes || [];
    await renderViral();
    toast((res.items || []).length + " video trending ditambahkan", "ok");
  } catch (err) {
    toast(err.message, "bad");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = "Ambil trending sekarang";
    }
  }
}

async function refreshViralList() {
  const f = state.viral.filters;
  const params = new URLSearchParams({
    sort: f.sort,
    min_views: String(f.min_views || 0),
    min_duration: String(f.min_duration || 0),
    max_duration: String(f.max_duration || 0),
    only_unused: f.only_unused ? "true" : "false",
    limit: "60",
  });
  try {
    state.viral.items = await api("/api/discover?" + params.toString());
    state.viral.selected.clear();
    await renderViral();
  } catch (err) {
    toast(err.message, "bad");
  }
}

async function viralMakeClip(id, button) {
  if (button) {
    button.dataset.label = button.textContent.trim();
    button.disabled = true;
    button.innerHTML = `<span class="spinner"></span>`;
  }
  try {
    const res = await api("/api/discover/" + id + "/clip", { method: "POST", body: {} });
    toast("Video masuk project — menyiapkan video full dulu…", "ok");
    location.hash = projectRouteHash(res.job.id);
  } catch (err) {
    toast(err.message, "bad");
    if (button) {
      button.disabled = false;
      button.innerHTML = button.dataset.label || "Buat clip";
    }
  }
}

/* ------------------------------------------------------------------ */
/* view: semua project                                                */
/* ------------------------------------------------------------------ */
async function renderProjects() {
  const view = $("#view");
  const jobs = await api("/api/jobs?limit=100");
  state.jobs = jobs;
  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Project</h1>
        <p class="sub">Semua video yang pernah diproses. Data disimpan lokal di folder <span class="mono">data/</span>.</p>
      </div>
      <button class="btn primary" data-action="new-job">+ Project baru</button>
    </div>
    ${
      jobs.length
        ? `<div class="projects">${jobs.map(jobCardHtml).join("")}</div>`
        : `<div class="card"><div class="empty"><div class="big">🎬</div>Belum ada project.<br /><br /><button class="btn primary" data-action="new-job">Mulai dari link atau file</button></div></div>`
    }
  `;
  startPolling(async () => {
    try {
      const fresh = await api("/api/jobs?limit=100");
      const snapshot = JSON.stringify(fresh.map((j) => [j.id, j.status, Math.round(j.progress * 100), j.clip_count]));
      if (snapshot !== JSON.stringify(state.jobs.map((j) => [j.id, j.status, Math.round(j.progress * 100), j.clip_count]))) {
        state.jobs = fresh;
        await renderProjects();
      }
    } catch (err) {}
  }, 3000);
}

/* ------------------------------------------------------------------ */
/* view: detail project                                               */
/* ------------------------------------------------------------------ */
function clipStatusTag(clip) {
  const map = {
    suggested: ["Siap dirender", ""],
    queued: ["Menunggu render", "run"],
    rendering: ["Merender", "run"],
    rendered: ["Siap upload", "done"],
    uploading: ["Upload", "run"],
    uploaded: ["Terupload", "up"],
    cancelled: ["Dibatalkan", ""],
    error: ["Error", "err"],
  };
  const [label, cls] = map[clip.status] || [clip.status, ""];
  return `<span class="tag ${cls}">${esc(label)}</span>`;
}

function hookMeta(clip) {
  const meta = clip.meta || {};
  return meta.hook || null;
}

function hookGradeTag(clip) {
  const info = hookMeta(clip);
  if (!info || !info.grade) return "";
  const cls = info.grade === "Kuat" ? "up" : info.grade === "Lemah" ? "err" : "run";
  return `<span class="tag ${cls}" title="${esc((info.reasons || []).join(" · "))}">hook ${Math.round(
    info.score || 0
  )} · ${esc(info.grade)}</span>`;
}

function hookSpeechInfo(clip) {
  const info = (clip.meta || {}).hook_speech;
  return info && typeof info === "object" ? info : null;
}

function hookSpeechBadge(clip) {
  const info = hookSpeechInfo(clip);
  if (!info || !info.speech_text) return "";
  if (info.ok) {
    return `<span class="tag up" title="Teks hook ada di ucapan clip ini">teks = ucapan ✓</span>`;
  }
  return `<span class="tag err" title="Teks hook tidak ditemukan di ucapan: ${esc(
    info.speech_text
  )}">teks ≠ ucapan</span>`;
}

function hookSpeechBoxHtml(clip) {
  const info = hookSpeechInfo(clip);
  if (!info || !info.speech_text) return "";
  const same = String(info.speech_text || "").trim().toLowerCase() === String(clip.hook || "").trim().toLowerCase();
  return `<div class="field">
    <label>Yang benar-benar diucapkan di awal clip</label>
    <div class="tiny" style="margin-bottom:6px">“${esc(info.speech_text)}”</div>
    ${
      same
        ? '<div class="tiny up">Hook sudah sama dengan ucapan — aman dipakai sebagai teks di video.</div>'
        : `<button class="btn small ghost" data-action="hook-speech" data-id="${esc(clip.id)}"
             data-text="${esc(info.speech_text)}">Pakai ucapan ini sebagai hook</button>
           <div class="tiny dim" style="margin-top:6px">Teks di video akan sama persis dengan suara.</div>`
    }
  </div>`;
}

function framingBadge(clip) {
  const info = (clip.meta || {}).framing;
  if (!info) return "";
  if (info.kind === "gameplay") {
    const corner = (info.facecam && info.facecam.corner) || "pojok";
    return `<span class="tag up" title="Video gameplay terdeteksi — atas gameplay, bawah facecam host (${esc(
      corner
    )})">🎮 gameplay: atas game · bawah host</span>`;
  }
  if (!info.ok) {
    return `<span class="tag" title="${esc(info.reason || "")}">fokus topik &amp; hook</span>`;
  }
  const moves = Number(info.moves || 0);
  return `<span class="tag up" title="Wajah terdeteksi di ${Math.round(
    (info.coverage || 0) * 100
  )}% frame">kamera: ikuti pembicara${moves ? " · " + moves + "× pindah" : ""}</span>`;
}

function hookVariantsHtml(clip) {
  const info = hookMeta(clip);
  if (!info || !info.variants || !info.variants.length) return "";
  const rows = info.variants
    .map(
      (v, i) => `<button class="hook-opt" data-action="use-hook" data-id="${esc(clip.id)}"
        data-text="${esc(v.text)}" title="${esc((v.reasons || []).join(" · "))}">
        <span class="hook-opt-head">
          <b>${v.score ? Math.round(v.score) : "-"}</b>
          <span class="tiny dim">${esc(v.style || "")}${v.grade ? " · " + esc(v.grade) : ""}</span>
          ${i === 0 ? '<span class="tiny up">disarankan</span>' : ""}
        </span>
        <span class="hook-opt-text">${esc(v.text)}</span>
      </button>`
    )
    .join("");
  return `<div class="field">
    <label>Pilihan hook (klik untuk pakai)</label>
    <div class="hook-opts">${rows}</div>
    <div class="tiny dim" style="margin-top:6px">
      Skor dari sinyal: frasa pemicu, pertanyaan, angka, superlatif, sapaan, dan pembuka yang tidak lemah.
    </div>
  </div>`;
}

const CLIP_WORKFLOW_STATUSES = ["draft", "review", "approved", "posted"];
const CLIP_VIEW_FILTERS = [
  ["all", "Semua"],
  ["priority", "⭐ Prioritas"],
  ["draft", "Draft"],
  ["review", "Review"],
  ["approved", "Approved"],
  ["posted", "Posted"],
];

function clipWorkflowStatus(clip) {
  const meta = (clip && clip.meta) || {};
  const status = String(meta.workflow_status || "").toLowerCase();
  if (CLIP_WORKFLOW_STATUSES.includes(status)) return status;
  if (clip && (clip.status === "uploaded" || clip.yt_url || clip.tk_url || meta.tk_posted)) return "posted";
  return "draft";
}

function clipIsStarred(clip) {
  return Boolean((clip && clip.meta && clip.meta.starred) || false);
}

function filterAndSortClips(clips, view = state.clipView) {
  let result = (clips || []).slice();
  const filter = view && view.filter || "all";
  if (filter === "priority") result = result.filter(clipIsStarred);
  else if (CLIP_WORKFLOW_STATUSES.includes(filter)) {
    result = result.filter((clip) => clipWorkflowStatus(clip) === filter);
  }
  if ((view && view.sort) === "time") {
    result.sort((a, b) => Number(a.start || 0) - Number(b.start || 0) || Number(a.idx || 0) - Number(b.idx || 0));
  } else {
    result.sort((a, b) => Number(b.score || 0) - Number(a.score || 0) || Number(a.start || 0) - Number(b.start || 0));
  }
  return result;
}

function currentModeClips() {
  const job = state.job;
  if (!job) return [];
  const mode = state.projectMode[job.id] || "ai";
  return (job.clips || state.clips || []).filter((clip) => isClipManual(clip) === (mode === "manual"));
}

function visibleModeClips() {
  return filterAndSortClips(currentModeClips(), state.clipView);
}

function filteredZipUrl(jobId, clips) {
  const ids = (clips || []).filter((clip) => clip.has_file).map((clip) => clip.id);
  if (!ids.length) return "";
  return `/api/jobs/${encodeURIComponent(jobId)}/export.zip?ids=${encodeURIComponent(ids.join(","))}`;
}

function clipViewToolbarHtml(jobId, allClips, visibleClips) {
  const selectedCount = visibleClips.filter((clip) => state.clipView.selected.has(clip.id)).length;
  const selectedAll = visibleClips.length > 0 && selectedCount === visibleClips.length;
  const readyCount = visibleClips.filter((clip) => clip.has_file).length;
  const zipUrl = filteredZipUrl(jobId, visibleClips);
  return `<div class="clip-toolbar card tight">
    <div class="clip-filter-row" role="group" aria-label="Filter clip">
      ${CLIP_VIEW_FILTERS.map(([id, label]) => `<button class="clip-filter-pill ${state.clipView.filter === id ? "active" : ""}" data-clip-filter="${id}">${label}</button>`).join("")}
    </div>
    <div class="clip-toolbar-actions">
      <label class="clip-sort-label tiny dim">Urutkan
        <select class="select" data-clip-sort aria-label="Urutkan clip">
          <option value="score" ${state.clipView.sort === "score" ? "selected" : ""}>Skor viral</option>
          <option value="time" ${state.clipView.sort === "time" ? "selected" : ""}>Waktu video</option>
        </select>
      </label>
      <span id="clip-visible-count" class="tiny dim">${visibleClips.length} dari ${allClips.length} clip</span>
      <button class="btn small ghost" data-action="select-visible-clips">${selectedAll ? "Batal pilih terlihat" : "Pilih semua terlihat"}</button>
      <span id="clip-selected-count" class="tiny dim">${selectedCount} dipilih</span>
      <button class="btn small ghost" data-action="batch-star" ${selectedCount ? "" : "disabled"}>⭐ Star terpilih</button>
      <button class="btn small" data-action="batch-approve" ${selectedCount ? "" : "disabled"}>✅ Approve</button>
      <button class="btn small ghost" data-action="clear-clip-selection" ${selectedCount ? "" : "disabled"}>Bersihkan</button>
      <a class="btn small primary clip-zip-link" id="clip-zip-download" href="${esc(zipUrl || "#")}" ${zipUrl ? "" : 'aria-disabled="true" tabindex="-1"'}>
        📦 ZIP hasil filter (${readyCount})
      </a>
    </div>
  </div>`;
}

function updateProjectClipView() {
  const list = $("#clip-list");
  if (!list || !state.job) return;
  const allClips = currentModeClips();
  const visibleClips = filterAndSortClips(allClips, state.clipView);
  list.innerHTML = visibleClips.length
    ? visibleClips.map(clipCardHtml).join("")
    : `<div class="clip-filter-empty">Tidak ada clip pada filter ini.</div>`;
  $("#clip-visible-count").textContent = `${visibleClips.length} dari ${allClips.length} clip`;
  const selectedCount = visibleClips.filter((clip) => state.clipView.selected.has(clip.id)).length;
  const selectedAll = visibleClips.length > 0 && selectedCount === visibleClips.length;
  const count = $("#clip-selected-count");
  if (count) count.textContent = `${selectedCount} dipilih`;
  const selectBtn = $('[data-action="select-visible-clips"]');
  if (selectBtn) selectBtn.textContent = selectedAll ? "Batal pilih terlihat" : "Pilih semua terlihat";
  $$('[data-action="batch-star"], [data-action="batch-approve"], [data-action="clear-clip-selection"]').forEach((btn) => {
    btn.disabled = selectedCount === 0;
  });
  const zip = $("#clip-zip-download");
  if (zip) {
    const readyCount = visibleClips.filter((clip) => clip.has_file).length;
    const url = filteredZipUrl(state.job.id, visibleClips);
    zip.href = url || "#";
    zip.textContent = `📦 ZIP hasil filter (${readyCount})`;
    zip.setAttribute("aria-disabled", url ? "false" : "true");
    zip.tabIndex = url ? 0 : -1;
  }
  $$('[data-clip-filter]').forEach((btn) => btn.classList.toggle("active", btn.dataset.clipFilter === state.clipView.filter));
  bindClipFieldHandlers();
}

function clipCardHtml(clip) {
  const ttOn = !state.settings || state.settings.tt_enabled !== false;
  const starred = clipIsStarred(clip);
  const workflow = clipWorkflowStatus(clip);
  const selected = state.clipView.selected.has(clip.id);
  const thumb = clip.thumb
    ? `<img src="/api/clips/${esc(clip.id)}/thumb?v=${Math.round(clip.updated_at)}" onerror="this.style.display='none'" />`
    : `<span>${clip.status === "rendered" || clip.status === "uploaded" ? "🎞️" : "✂️"}</span>`;
  const renderActive = clip.status === "queued" || clip.status === "rendering";
  const active = renderActive || clip.status === "uploading";
  const cancelling = (clip.message || "").toLowerCase().startsWith("membatalkan");
  const progress = Math.round((clip.progress || 0) * 100);
  const score = Number(clip.score || 0);
  const scoreText = score > 0 && score <= 100 ? Math.round(score) : Math.round(Math.min(100, score / 1.2));
  return `
    <article class="clip" data-clip="${esc(clip.id)}">
      <div class="clip-head">
        <div class="clip-thumb" data-action="quick-edit" data-id="${esc(clip.id)}">
          ${thumb}<div class="play">▶</div>
        </div>
        <div class="clip-info">
          <textarea class="clip-title" rows="2" data-field="title" data-id="${esc(clip.id)}"
            placeholder="Judul clip…">${esc(clip.title)}</textarea>
          <div class="clip-curation-row">
            <label class="clip-select-label" title="Pilih clip untuk aksi batch">
              <input type="checkbox" data-clip-select="${esc(clip.id)}" ${selected ? "checked" : ""} />
              <span>Pilih</span>
            </label>
            <button class="btn small ghost clip-star ${starred ? "is-starred" : ""}" data-action="toggle-star" data-id="${esc(clip.id)}" aria-pressed="${starred}">
              ${starred ? "⭐ Prioritas" : "☆ Prioritas"}
            </button>
            <label class="clip-workflow-label tiny dim">Status
              <select class="select clip-workflow-select" data-clip-workflow data-id="${esc(clip.id)}" aria-label="Status workflow">
                <option value="draft" ${workflow === "draft" ? "selected" : ""}>Draft</option>
                <option value="review" ${workflow === "review" ? "selected" : ""}>Review</option>
                <option value="approved" ${workflow === "approved" ? "selected" : ""}>Approved</option>
                <option value="posted" ${workflow === "posted" ? "selected" : ""}>Posted</option>
              </select>
            </label>
          </div>
          <div class="meta-row">
            <span class="score">skor ${scoreText}</span>
            ${hookGradeTag(clip)}
            ${hookSpeechBadge(clip)}
            ${framingBadge(clip)}
            <span>${fmtTime(clip.start)} → ${fmtTime(clip.start + clip.duration)}</span>
            <span>${fmtDur(clip.duration)}</span>
          </div>
          <div class="pill-row">${clipStatusTag(clip)}${clip.meta && clip.meta.dirty ? '<span class="tag">perlu render ulang</span>' : ""}${clip.yt_url ? `<a class="tag up" href="${esc(clip.yt_url)}" target="_blank" rel="noopener">buka di YT ↗</a>` : ""}${clip.tk_url ? `<a class="tag up" href="${esc(clip.tk_url)}" target="_blank" rel="noopener">buka di TikTok ↗</a>` : clip.meta && clip.meta.tk_posted ? '<span class="tag up">TikTok ✓</span>' : ""}</div>
          <div class="tiny dim">${esc(clip.hook || "")}</div>
        </div>
      </div>
      <div class="clip-body">
        ${active || clip.error ? `<div class="status-line"><span>${esc(clip.message || "")}</span><span>${active ? progress + "%" : ""}</span></div>
          <div class="bar thin ${clip.status === "error" ? "err" : ""}"><i style="width:${clip.status === "error" ? 100 : progress}%"></i></div>
          ${clip.error ? `<div class="tiny" style="color:#fca5a5">${esc(clip.error)}</div>` : ""}` : ""}
        <div class="clip-actions">
          <button class="btn small" data-action="edit" data-id="${esc(clip.id)}">✂ Editor</button>
          <button class="btn small ghost" data-action="quick-edit" data-id="${esc(clip.id)}">Detail</button>
          <button class="btn small" data-action="render" data-id="${esc(clip.id)}" ${active ? "disabled" : ""}>
            ${clip.has_file ? "Render ulang" : "Render"}
          </button>
          ${renderActive ? `<button class="btn small ghost danger" data-action="cancel-render" data-id="${esc(clip.id)}" ${cancelling ? "disabled" : ""}>${cancelling ? "Membatalkan…" : clip.status === "queued" ? "Batalkan antrean" : "Batalkan render"}</button>` : ""}
          <button class="btn small yt" data-action="upload" data-id="${esc(clip.id)}" ${!clip.has_file || active ? "disabled" : ""}>Upload YT</button>
          ${ttOn ? `<button class="btn small tt" data-action="upload-tt" data-id="${esc(clip.id)}" ${!clip.has_file || active ? "disabled" : ""}>TikTok</button>` : ""}
          ${clip.has_file ? `<a class="btn small ghost" href="/api/clips/${esc(clip.id)}/download">Unduh</a>` : ""}
          <button class="btn small ghost" data-action="detect-speaker" data-id="${esc(clip.id)}"
            title="Deteksi wajah pembicara supaya kamera fokus ke dia">Kamera</button>
          <button class="btn small ghost danger" data-action="delete-clip" data-id="${esc(clip.id)}">Hapus</button>
        </div>
      </div>
    </article>`;
}


function needsCookies(message) {
  const low = String(message || "").toLowerCase();
  return ["batas umur", "dibatasi umur", "cookies", "login", "private", "bot"].some((k) => low.includes(k));
}



function isClipManual(clip) {
  if (!clip) return false;
  if (clip.is_manual === true) return true;
  const meta = clip.meta || {};
  return Boolean(meta.manual || meta.origin === "manual");
}

function projectSourceReady(job) {
  if (!job) return false;
  const meta = job.meta || {};
  const clipCount = Number(job.ai_clip_count || 0) + Number(job.manual_clip_count || 0);
  const hasClips = clipCount > 0 || (Array.isArray(job.clips) && job.clips.length > 0);
  const hasSource = typeof job.has_source === "boolean" ? job.has_source : Boolean(job.source_path);
  const hasDuration = Number(job.duration || 0) > 3;

  if (meta.prepared || hasClips) return true;
  if (job.status === "cancelled") return false;
  if (job.status === "error") return hasSource && hasDuration;

  const preparingStages = ["antre", "memuat", "download", "probe"];
  if (["queued", "running"].includes(job.status) && preparingStages.includes(job.stage || "") && !hasDuration) {
    return false;
  }
  return hasSource || job.status === "done";
}

function renderModeModalContent(job) {
  const sourceReady = projectSourceReady(job);
  const prepareCancelled = !sourceReady && job.status === "cancelled";
  const prepareFailed = !sourceReady && job.status === "error";
  const cancelPending = (job.message || "").toLowerCase().startsWith("membatalkan");
  const aiCount = Number(job.ai_clip_count || 0);
  const manualCount = Number(job.manual_clip_count || 0);
  const aiRendered = Number(job.ai_rendered_count || 0);
  const manualRendered = Number(job.manual_rendered_count || 0);
  const running = job.status === "running" || job.status === "queued";
  const pct = Math.round((job.progress || 0) * 100);
  const isDownloading = running && ["memuat", "download", "probe"].includes(job.stage || "");
  const isAiRunning = running && !isDownloading;

  return `
    <div class="modal-back">
      <div class="modal mode-modal">
        <div class="mode-modal-head">
          <div>
            <h2 class="mode-modal-title">${sourceReady ? `Pilih Mode Editing: ${esc(job.title || job.source || "Project")}` : prepareCancelled ? "Persiapan dibatalkan" : prepareFailed ? "Video belum siap" : "Menyiapkan video full…"}</h2>
            <p class="mode-modal-sub">
              ${sourceReady
                ? `Tentukan bagaimana Anda ingin mengedit klip untuk proyek ini.${job.duration ? ` · Durasi video full: <b>${fmtDur(job.duration)}</b>` : ""}`
                : prepareCancelled
                  ? "Persiapan video dihentikan. Kamu bisa mencoba lagi kapan saja."
                  : prepareFailed
                    ? "Unduhan atau pemeriksaan video gagal. Perbaiki lalu coba siapkan ulang project."
                    : "Video sumber sedang disiapkan. Opsi edit muncul setelah videonya siap."}
            </p>
          </div>
          <button class="btn small ghost" data-action="close-modal" title="Tutup">✕</button>
        </div>

        ${
          running
            ? `<div class="mode-modal-status">
                <div class="status-line">
                  <span><span class="spinner"></span> ${esc(job.message || job.stage || "Menyiapkan video full…")}</span>
                  <span class="mono">${pct}%</span>
                </div>
                <div class="bar thin"><i style="width:${pct}%"></i></div>
                ${!sourceReady ? `<div class="row" style="justify-content:center;margin-top:10px">
                  <button class="btn small ghost danger" data-action="cancel-job" data-id="${esc(job.id)}" ${cancelPending ? "disabled" : ""}>${cancelPending ? "Membatalkan…" : "Batalkan persiapan"}</button>
                </div>` : ""}
              </div>`
            : ""
        }

        ${sourceReady && job.source_path ? `
          <div class="row" style="justify-content:center;margin:12px 0">
            <a class="btn small ghost" href="/api/jobs/${esc(job.id)}/source" target="_blank" rel="noopener">▶ Tonton video sumber full</a>
          </div>` : ""}

        ${!sourceReady ? `
          <div class="card tight" style="margin:12px 0;text-align:center">
            ${prepareFailed || prepareCancelled
              ? `<p class="tiny" style="color:${prepareCancelled ? "var(--muted)" : "#fca5a5"};margin:0 0 12px">${esc(job.error || (prepareCancelled ? "Persiapan video dibatalkan." : "Unduhan atau pemeriksaan video gagal."))}</p>
                 <div class="row" style="justify-content:center">
                   <button class="btn small" data-action="retry-job" data-id="${esc(job.id)}">Coba siapkan ulang</button>
                   <button class="btn small ghost" data-action="close-modal">Tutup</button>
                 </div>`
              : `<div class="tiny dim">${esc(job.message || "Menyiapkan video full…")} Opsi edit akan muncul setelah video siap.</div>`}
          </div>` : ""}

        <div class="mode-cards-grid" style="${sourceReady ? "" : "display:none"}">
          <div class="mode-card mode-card-ai" data-action="choose-mode-ai" data-id="${esc(job.id)}">
            <div class="mode-card-icon ai">
              <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <path d="m15 4-1 1 4 4 1-1a2.83 2.83 0 1 0-4-4Z"/>
                <path d="m13 6-8.5 8.5a2.12 2.12 0 1 0 3 3L16 9"/>
                <path d="M9 3v2"/><path d="M3 9h2"/><path d="M19 13v2"/><path d="M18 14h2"/>
              </svg>
            </div>
            <h3 class="mode-card-title ai">Render Hook AI Otomatis</h3>
            <p class="mode-card-desc">
              AI mencari momen viral, pasang hook otomatis, subtitle karaoke, dan auto-framing
            </p>
            <div class="mode-card-badges">
              ${
                aiCount > 0
                  ? `<span class="tag up">✓ ${aiCount} Clip AI tersimpan${aiRendered ? ` · ${aiRendered} siap upload` : ""}</span>`
                  : isAiRunning
                    ? `<span class="tag run">Sedang memproses AI (${pct}%)</span>`
                    : `<span class="tag">Deteksi Hook &amp; Auto-Framing</span>`
              }
            </div>
            <button class="mode-cta-btn ai" data-action="choose-mode-ai" data-id="${esc(job.id)}">
              ${aiCount > 0 ? `Lanjutkan Hasil AI (${aiCount} Clip)` : isAiRunning ? "Lihat Proses AI" : "Mulai Proses AI"}
            </button>
          </div>

          <div class="mode-card mode-card-manual" data-action="choose-mode-manual" data-id="${esc(job.id)}">
            <div class="mode-card-icon manual">
              <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="4" width="18" height="12" rx="2"/>
                <path d="M3 8h18"/><path d="m7 4-2 4"/><path d="m13 4-2 4"/><path d="m19 4-2 4"/>
                <circle cx="7.5" cy="19.5" r="2"/><circle cx="16.5" cy="19.5" r="2"/>
                <path d="M9.2 18.5 16 14"/><path d="M14.8 18.5 8 14"/>
              </svg>
            </div>
            <h3 class="mode-card-title manual">Edit Manual Full Video (Gaya OpenCut)</h3>
            <p class="mode-card-desc">
              Buka video utuh di timeline multi-track, geser fokus kamera host di bawah &amp; gameplay di atas secara bebas
            </p>
            <div class="mode-card-badges">
              ${
                manualCount > 0
                  ? `<span class="tag up">✓ ${manualCount} Clip Manual tersimpan${manualRendered ? ` · ${manualRendered} siap upload` : ""}</span>`
                  : `<span class="tag">Full Video · Drag Kamera &amp; Timeline</span>`
              }
            </div>
            <button class="mode-cta-btn manual" data-action="choose-mode-manual" data-id="${esc(job.id)}">
              ${manualCount > 0 ? `Lanjutkan Project Manual (${manualCount} Clip)` : "Buka Editor Manual"}
            </button>
            ${
              manualCount > 0
                ? `<button class="btn small ghost" style="margin-top:8px;width:100%" data-action="open-manual-editor-direct" data-id="${esc(job.id)}">
                     🎬 Langsung Buka di Kanvas Editor OpenCut →
                   </button>`
                : ""
            }
          </div>
        </div>

        <div class="tiny dim" style="text-align:center;margin-top:14px;${sourceReady ? "" : "display:none"}">
          💡 Hasil <b>Render Hook AI</b> dan hasil <b>Edit Manual</b> disimpan terpisah di project ini — memilih salah satu <b>tidak akan menghapus</b> hasil mode lainnya.
        </div>
      </div>
    </div>
  `;
}

async function openProjectModeModal(jobId, initialJob = null) {
  if (state.modeModalPoll) {
    clearInterval(state.modeModalPoll);
    state.modeModalPoll = null;
  }
  const root = $("#modal-root");
  if (!root) return;
  let job = initialJob;
  if (!job || job.ai_clip_count === undefined) {
    root.innerHTML = `<div class="modal-back"><div class="modal mode-modal"><div class="empty"><div class="spinner"></div><div style="margin-top:8px">Memuat pilihan mode project…</div></div></div></div>`;
    try {
      job = await api("/api/jobs/" + encodeURIComponent(jobId));
    } catch (err) {
      closeModal();
      toast(err.message, "bad");
      return;
    }
  }
  root.innerHTML = renderModeModalContent(job);

  if (job.status === "running" || job.status === "queued") {
    state.modeModalPoll = setInterval(async () => {
      const modalEl = $(".mode-modal", root);
      if (!modalEl) {
        clearInterval(state.modeModalPoll);
        state.modeModalPoll = null;
        return;
      }
      try {
        const fresh = await api("/api/jobs/" + encodeURIComponent(jobId));
        root.innerHTML = renderModeModalContent(fresh);
        if (fresh.status !== "running" && fresh.status !== "queued") {
          clearInterval(state.modeModalPoll);
          state.modeModalPoll = null;
        }
      } catch (err) {}
    }, 1600);
  }
}

function captureFocusedClipField() {
  const active = document.activeElement;
  if (!active || !active.matches || !active.matches(".clip [data-field]")) return null;
  const card = active.closest(".clip");
  if (!card) return null;
  const snapshot = {
    clipId: card.dataset.clip,
    field: active.dataset.field,
    value: active.value,
  };
  try {
    snapshot.selectionStart = active.selectionStart;
    snapshot.selectionEnd = active.selectionEnd;
    snapshot.selectionDirection = active.selectionDirection;
  } catch (err) {}
  return snapshot;
}

function restoreFocusedClipField(snapshot) {
  if (!snapshot) return;
  const field = $$(".clip [data-field]").find(
    (el) => el.dataset.id === snapshot.clipId && el.dataset.field === snapshot.field
  );
  if (!field) return;
  field.value = snapshot.value;
  try {
    field.focus({ preventScroll: true });
  } catch (err) {
    field.focus();
  }
  if (Number.isInteger(snapshot.selectionStart) && Number.isInteger(snapshot.selectionEnd)) {
    try {
      field.setSelectionRange(
        snapshot.selectionStart,
        snapshot.selectionEnd,
        snapshot.selectionDirection || "none"
      );
    } catch (err) {}
  }
}

async function renderProject(jobId, jobSnapshot = null) {
  const view = $("#view");
  const focusedField = captureFocusedClipField();
  const job = jobSnapshot || await api("/api/jobs/" + encodeURIComponent(jobId));
  const allClips = job.clips || [];
  state.job = job;
  state.clips = allClips;
  if (state.clipView.jobId !== jobId) {
    state.clipView = { jobId, filter: "all", sort: "score", selected: new Set() };
  }

  const aiClips = allClips.filter((c) => !isClipManual(c));
  const manualClips = allClips.filter((c) => isClipManual(c));
  const sourceReady = projectSourceReady(job);

  let activeMode = state.projectMode[jobId];
  if (activeMode !== "ai" && activeMode !== "manual") {
    if (manualClips.length > 0 && aiClips.length === 0) activeMode = "manual";
    else activeMode = "ai";
    if (sourceReady) setProjectMode(jobId, activeMode);
  }

  const clips = activeMode === "manual" ? manualClips : aiClips;
  const visibleClips = filterAndSortClips(clips, state.clipView);
  const running = job.status === "running" || job.status === "queued";
  const cancelPending = (job.message || "").toLowerCase().startsWith("membatalkan");
  const pct = Math.round((job.progress || 0) * 100);
  const dirtyCount = clips.filter((c) => c.meta && c.meta.dirty && c.status !== "uploaded").length;
  let ttOn = true;
  if (!state.settings || Object.keys(state.settings).length === 0) {
    state.settings = await api("/api/settings").catch(() => ({}));
  }
  ttOn = state.settings.tt_enabled !== false;

  view.innerHTML = `
    <div class="page-head">
      <div style="min-width:0">
        <div class="tiny dim" style="margin-bottom:6px"><a href="#/projects">← Daftar Project</a></div>
        <h1 style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:min(60vw,600px)">${esc(job.title || job.source || "Project")}</span>
          ${statusTag(job)}
        </h1>
        <p class="sub">
          ${job.kind === "url" ? "Dari link · " : "File · "}
          ${job.duration ? fmtDur(job.duration) + " · " : ""}
          ${job.width ? job.width + "×" + job.height : ""}
          ${job.meta && job.meta.language ? " · bahasa: " + esc(job.meta.language) : ""}
        </p>
      </div>
      <div class="row">
        <button class="btn" data-action="render-all" data-mode="${activeMode}" style="${sourceReady ? "" : "display:none"}" ${!clips.length || running ? "disabled" : ""}>Render semua (${clips.length})</button>
        ${clips.length ? `<button class="btn ghost" data-action="detect-all-speakers" style="${sourceReady ? "" : "display:none"}" ${running ? "disabled" : ""}
          title="Deteksi wajah pembicara / gameplay untuk semua clip di project ini">Deteksi pembicara ${clips.length} clip</button>` : ""}
        ${activeMode === "ai" && clips.length ? `<button class="btn ghost" data-action="hooks-from-speech-all" style="${sourceReady ? "" : "display:none"}" ${running ? "disabled" : ""}
          title="Ganti hook semua clip dengan kata yang benar-benar diucapkan (paling anti-melenceng)">Hook dari ucapan ${clips.length} clip</button>` : ""}
        ${activeMode === "ai" && clips.length ? `<button class="btn ghost" data-action="refresh-hooks" style="${sourceReady ? "" : "display:none"}" ${running ? "disabled" : ""}
          title="Hitung ulang kekuatan hook & variannya untuk semua clip di project ini">Perbarui hook ${clips.length} clip</button>` : ""}
        ${dirtyCount ? `<button class="btn ghost" data-action="render-dirty" data-mode="${activeMode}" style="${sourceReady ? "" : "display:none"}" ${running ? "disabled" : ""}>Render ulang ${dirtyCount} clip berubah</button>` : ""}
        <button class="btn yt" data-action="upload-all" data-mode="${activeMode}" style="${sourceReady ? "" : "display:none"}" ${!clips.some((c) => c.has_file) ? "disabled" : ""}>Upload YT</button>
        ${ttOn ? `<button class="btn tt" data-action="upload-all-tt" data-mode="${activeMode}" style="${sourceReady ? "" : "display:none"}" ${!clips.some((c) => c.has_file) ? "disabled" : ""}>Upload TikTok</button>` : ""}
        <button class="btn ghost danger" data-action="delete-job" data-id="${esc(job.id)}">Hapus project</button>
      </div>
    </div>

    <div class="mode-switch-bar" style="${sourceReady ? "" : "display:none"}">
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button class="mode-switch-tab ${activeMode === "ai" ? "active ai" : ""}" data-action="switch-project-mode" data-id="${esc(job.id)}" data-mode="ai">
          🪄 Render Hook AI Otomatis <span class="badge">${aiClips.length}</span>
        </button>
        <button class="mode-switch-tab ${activeMode === "manual" ? "active manual" : ""}" data-action="switch-project-mode" data-id="${esc(job.id)}" data-mode="manual">
          🎬 Edit Manual Full Video (OpenCut) <span class="badge">${manualClips.length}</span>
        </button>
      </div>
      <div class="row" style="gap:8px">
        ${
          activeMode === "manual"
            ? `<button class="btn small primary" data-action="open-manual-editor-direct" data-id="${esc(job.id)}">
                 ✂ Buka Kanvas Editor Full Video (OpenCut)
               </button>
               <button class="btn small ghost" data-action="create-manual-clip-open" data-id="${esc(job.id)}">
                 + Potongan Manual Baru
               </button>`
            : `<button class="btn small ghost" data-action="start-ai-rerun" data-id="${esc(job.id)}" ${running ? "disabled" : ""}>
                 ${aiClips.length ? "↻ Analisa Ulang Hook AI" : "🪄 Mulai Proses Hook AI"}
               </button>`
        }
      </div>
    </div>

    ${
      running || job.error || !sourceReady
        ? `<div class="card tight" style="margin-bottom:16px">
            <div class="status-line">
              <span>${esc(job.message || job.stage || "Memproses…")}</span>
              <span class="mono">${pct}%</span>
            </div>
            <div class="bar ${job.status === "error" ? "err" : ""}"><i style="width:${job.status === "error" ? 100 : pct}%"></i></div>
            ${!sourceReady && running ? `<div class="row" style="margin-top:10px">
              <button class="btn small ghost danger" data-action="cancel-job" data-id="${esc(job.id)}" ${cancelPending ? "disabled" : ""}>${cancelPending ? "Membatalkan…" : "Batalkan persiapan"}</button>
            </div>` : ""}
            ${job.error || job.status === "cancelled" ? `<p class="tiny" style="color:${job.status === "cancelled" ? "var(--muted)" : "#fca5a5"};margin:10px 0 0">${esc(job.error || "Persiapan video dibatalkan.")}</p>
              <div class="row" style="margin-top:10px">
                <button class="btn small" data-action="retry-job" data-id="${esc(job.id)}">${job.status === "cancelled" ? "Coba siapkan ulang" : "Coba lagi"}</button>
                ${needsCookies(job.error) ? `<a class="btn small ghost" href="#/settings">Atur cookies / unduhan</a>` : ""}
              </div>` : ""}
          </div>`
        : ""
    }
    ${
      !running && job.status === "done" && job.meta?.quality_gate?.rejected
        ? `<div class="card tight" style="margin-bottom:16px">
            <div class="row" style="justify-content:space-between;gap:12px">
              <div class="tiny dim">${esc(job.message || "")}</div>
              <a class="tiny" href="#/settings">Ubah skor minimum →</a>
            </div>
          </div>`
        : ""
    }

    <div class="card tight" style="margin-bottom:18px;${sourceReady ? "" : "display:none"}">
      <div class="row" style="justify-content:space-between">
        <div class="row" style="gap:18px">
          <div class="stat"><span class="v">${clips.length}</span><span class="k">${activeMode === "manual" ? "clip manual" : "clip AI"}</span></div>
          <div class="stat"><span class="v">${clips.filter((c) => c.has_file).length}</span><span class="k">dirender</span></div>
          <div class="stat"><span class="v">${clips.filter((c) => c.status === "uploaded").length}</span><span class="k">terupload</span></div>
        </div>
        <div class="row">
          ${
            activeMode === "manual"
              ? `<button class="btn small" data-action="create-manual-clip-open" data-id="${esc(job.id)}">+ Buat Clip Manual di OpenCut</button>`
              : `<button class="btn small ghost" data-action="add-manual">+ Clip manual</button>`
          }
          ${job.source_path ? `<a class="btn small ghost" href="/api/jobs/${esc(job.id)}/source" target="_blank" rel="noopener">Lihat video full sumber</a>` : ""}
        </div>
      </div>
    </div>

    ${sourceReady && clips.length ? clipViewToolbarHtml(job.id, clips, visibleClips) : ""}

    <div id="clips" style="${sourceReady ? "" : "display:none"}">
      ${
        clips.length
          ? `<div class="clips" id="clip-list">${visibleClips.length ? visibleClips.map(clipCardHtml).join("") : '<div class="clip-filter-empty">Tidak ada clip pada filter ini.</div>'}</div>`
          : activeMode === "manual"
            ? `<div class="card"><div class="empty">
                 <div class="big">🎬</div>
                 <div style="max-width:460px;margin:0 auto 12px">
                   Belum ada potongan di <b>Edit Manual Full Video</b> untuk project ini.
                   Klik tombol di bawah untuk membuka <b>Video Full (${job.duration ? fmtDur(job.duration) : "utuh"})</b> di Editor gaya OpenCut.
                 </div>
                 <button class="btn primary" data-action="open-manual-editor-direct" data-id="${esc(job.id)}">
                   ✂ Buka Video Full di Editor Manual (OpenCut)
                 </button>
               </div></div>`
            : `<div class="card"><div class="empty">
                 <div class="big">🪄</div>
                 <div style="max-width:460px;margin:0 auto 12px">
                   ${
                     running
                       ? "Sedang mencari momen viral & menyusun Hook AI…"
                       : "Mode Render Hook AI belum dijalankan untuk project ini (atau belum ada clip AI)."
                   }
                 </div>
                 ${
                   running
                     ? ""
                     : `<button class="btn primary" data-action="choose-mode-ai" data-id="${esc(job.id)}">
                          🪄 Mulai Proses Render Hook AI Otomatis
                        </button>`
                 }
               </div></div>`
      }
    </div>
  `;

  bindClipFieldHandlers();
  restoreFocusedClipField(focusedField);

  if (allClips.some((c) => ["queued", "rendering", "uploading"].includes(c.status)) || running) {
    startPolling(async () => {
      if (state.route !== "project" || state.param !== jobId) return;
      const fresh = await api("/api/jobs/" + encodeURIComponent(jobId));
      const signature = (j) =>
        JSON.stringify([
          j.status,
          Math.round((j.progress || 0) * 100),
          j.message,
          (j.clips || []).map((c) => [
            c.id,
            c.status,
            Math.round((c.progress || 0) * 100),
            c.message,
            c.error,
          ]),
        ]);
      if (signature(fresh) !== signature(state.job)) {
        state.job = fresh;
        state.clips = fresh.clips;
        await renderProject(jobId, fresh);
      }
    }, 1700);
  }
}

function bindClipFieldHandlers() {
  $$("[data-field]").forEach((el) => {
    const handler = debounce(async () => {
      const id = el.dataset.id;
      const field = el.dataset.field;
      try {
        await api("/api/clips/" + id, { method: "PATCH", body: { [field]: el.value } });
        toast("Tersimpan", "ok");
      } catch (err) {
        toast("Gagal simpan: " + err.message, "bad");
      }
    }, 700);
    el.addEventListener("input", handler);
    el.addEventListener("blur", () => {
      if (el.scrollHeight > el.clientHeight) el.style.height = el.scrollHeight + "px";
    });
  });
}

/* ------------------------------------------------------------------ */
/* modal editor                                                       */
/* ------------------------------------------------------------------ */
function closeModal() {
  if (state.modeModalPoll) {
    clearInterval(state.modeModalPoll);
    state.modeModalPoll = null;
  }
  const root = $("#modal-root");
  if (root) root.innerHTML = "";
  state.editing = null;
}

const NICHE_HASHTAGS = {
  general: ["#shorts", "#viral", "#fyp"],
  gaming: ["#shorts", "#gaming", "#gameplay", "#gamer"],
  "ai-tech": ["#shorts", "#AI", "#teknologi", "#tech"],
  business: ["#shorts", "#bisnis", "#cuan", "#investasi"],
  motivation: ["#shorts", "#motivasi", "#inspirasi", "#sukses"],
  podcast: ["#shorts", "#podcast", "#podcastindonesia", "#obrolan"],
  entertainment: ["#shorts", "#hiburan", "#komedi", "#lucu"],
};

const PREVIEW_SAFE_ZONES = {
  tiktok: { top: 0.10, right: 0.08, bottom: 0.20, left: 0.08, label: "TikTok · area aman" },
  reels: { top: 0.10, right: 0.10, bottom: 0.19, left: 0.10, label: "Reels · area aman" },
  shorts: { top: 0.08, right: 0.08, bottom: 0.16, left: 0.08, label: "Shorts · area aman" },
};

function mergeNicheHashtags(existing, niche) {
  const source = [
    ...String(existing || "").split(/[\s,]+/).filter(Boolean),
    ...(NICHE_HASHTAGS[niche] || NICHE_HASHTAGS.general),
  ];
  const seen = new Set();
  return source.filter((tag) => {
    const normalized = tag.toLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  }).join(" ");
}

function updateMobileFeedCounter() {
  const input = $("#edit-title");
  const counter = $("#mobile-feed-counter");
  if (!input || !counter) return;
  const count = Array.from(input.value || "").length;
  const level = count <= 60 ? "safe" : count <= 100 ? "warn" : "over";
  const label = level === "safe" ? "🟢 Aman" : level === "warn" ? "🟡 Rawan" : "🔴 Terpotong";
  counter.className = `mobile-feed-counter tiny ${level}`;
  counter.textContent = `${label} · ${count} karakter (≤60 Aman · 61–100 Rawan · >100 Terpotong)`;
}

function applyPreviewSafeZone(select, overlay, frame, label) {
  if (!select || !overlay || !frame) return;
  const zone = PREVIEW_SAFE_ZONES[select.value];
  overlay.hidden = !zone;
  if (!zone) return;
  frame.style.inset = `${zone.top * 100}% ${zone.right * 100}% ${zone.bottom * 100}% ${zone.left * 100}%`;
  if (label) label.textContent = zone.label;
}

async function saveCoverBlob(url, filename) {
  const response = await fetch(url);
  if (!response.ok) {
    let detail = "Gagal membuat cover HD";
    try { const body = await response.json(); detail = body.detail || detail; } catch (err) {}
    throw new Error(detail);
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 3000);
}

async function copyAllClipMeta() {
  const title = (($("#edit-title") && $("#edit-title").value) || "").trim();
  const description = (($("#edit-desc") && $("#edit-desc").value) || "").trim();
  const niche = (($("#edit-niche") && $("#edit-niche").value) || "general");
  const tags = mergeNicheHashtags((($("#edit-tags") && $("#edit-tags").value) || "").trim(), niche);
  const text = [title, description, tags].filter(Boolean).join("\n\n");
  if (!text) throw new Error("Tidak ada metadata untuk disalin");
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
  } else {
    const temporary = document.createElement("textarea");
    temporary.value = text;
    temporary.style.position = "fixed";
    temporary.style.opacity = "0";
    document.body.appendChild(temporary);
    temporary.select();
    const copied = document.execCommand("copy");
    temporary.remove();
    if (!copied) throw new Error("Clipboard tidak diizinkan oleh browser");
  }
  toast("Judul, deskripsi, dan hashtag niche disalin", "ok");
}

async function openClipEditor(clipId) {
  const root = $("#modal-root");
  root.innerHTML = `<div class="modal-back"><div class="modal"><div class="empty"><div class="spinner"></div></div></div></div>`;
  let clip;
  try {
    clip = await api("/api/clips/" + clipId);
  } catch (err) {
    root.innerHTML = "";
    toast(err.message, "bad");
    return;
  }
  state.editing = clip;
  if (!state.editorMeta || !state.editorMeta.hook_styles) {
    // meta editor (gaya hook, resolusi, template) butuh sekali muat saja
    try {
      state.editorMeta = await api("/api/editor/meta");
    } catch (err) {
      state.editorMeta = state.editorMeta || {};
    }
  }
  const job = state.job && state.job.id === clip.job_id ? state.job : await api("/api/jobs/" + clip.job_id);
  const hasFile = clip.has_file;
  const src = hasFile ? `/api/clips/${clip.id}/video?v=${Math.round(clip.updated_at)}` : `/api/jobs/${clip.job_id}/source#t=${clip.start},${clip.start + clip.duration}`;
  const focus = (clip.meta && typeof clip.meta.focus === "number") ? clip.meta.focus : Number(state.settings.crop_focus || 0.5);
  const captionsOn = clip.meta && clip.meta.captions !== undefined ? !!clip.meta.captions : true;
  const ytHref = clip.yt_url ? `<a class="btn small yt" href="${esc(clip.yt_url)}" target="_blank" rel="noopener">Lihat di YouTube ↗</a>` : "";

  root.innerHTML = `
    <div class="modal-back" data-close="1">
      <div class="modal">
        <div class="modal-head">
          <div>
            <h2>Edit clip</h2>
            <p class="sub">${fmtTime(clip.start)} → ${fmtTime(clip.start + clip.duration)} · ${fmtDur(clip.duration)} · skor ${Math.round(clip.score)}</p>
          </div>
          <div class="row">
            ${ytHref}
            <button class="modal-close" data-action="close-modal">×</button>
          </div>
        </div>
        <div class="editor">
          <div>
            <div class="phone" id="preview-box">
              <video id="preview" controls playsinline src="${src}"></video>
              <div class="clip-safe-zone" id="clip-safe-overlay" hidden>
                <div class="clip-safe-frame" id="clip-safe-frame"><span id="clip-safe-label">Safe zone</span></div>
              </div>
            </div>
            <div class="clip-preview-tools">
              <label class="tiny dim">Safe Zone
                <select class="select" id="clip-safe-zone-select" aria-label="Safe zone preview">
                  <option value="off">Off</option><option value="tiktok">TikTok</option>
                  <option value="reels">Reels</option><option value="shorts">Shorts</option>
                </select>
              </label>
              <button class="btn small ghost" data-action="clip-cover-hd" data-id="${esc(clip.id)}">📸 Cover HD</button>
              <button class="btn small ghost" data-action="preview-clip" data-id="${esc(clip.id)}">Putar potongan</button>
            </div>
          </div>
          <div class="field-stack">
            <div class="field">
              <label>Judul / caption YouTube</label>
              <textarea class="input" id="edit-title" rows="2">${esc(clip.title)}</textarea>
              <div id="mobile-feed-counter" class="mobile-feed-counter tiny" aria-live="polite"></div>
            </div>
            <div class="field">
              <label>Hook overlay (muncul 5 detik pertama)</label>
              <input class="input" id="edit-hook" value="${esc(clip.hook)}" maxlength="60" />
            </div>
            ${hookSpeechBoxHtml(clip)}
            ${hookVariantsHtml(clip)}
            <div class="field">
              <label>Gaya hook di dalam video</label>
              <select class="input" id="edit-hook-style">
                ${((state.editorMeta && state.editorMeta.hook_styles) || []).map((st) => {
                  const current = (state.settings && state.settings.hook_style) || "highlight";
                  return `<option value="${esc(st.id)}" ${st.id === current ? "selected" : ""}>${esc(
                    st.label
                  )} — ${esc(st.desc)}</option>`;
                }).join("") || '<option value="highlight">Sorot kata</option>'}
              </select>
              <div class="tiny dim" style="margin-top:6px">
                Teks hook diambil dari kata yang diucapkan (bukan judul), jadi tidak mungkin beda dengan suara.
              </div>
              <button class="btn small" style="margin-top:8px" data-action="hook-overlay" data-id="${esc(clip.id)}">
                Pasang hook di video (3 gaya)
              </button>
              <button class="btn small ghost" style="margin-top:6px" data-action="hook-remove" data-id="${esc(clip.id)}">
                Hapus teks hook dari video
              </button>
            </div>
            <div class="grid-2">
              <div class="field">
                <label>Mulai (detik)</label>
                <input class="input" id="edit-start" type="number" step="0.5" min="0" value="${Number(clip.start).toFixed(1)}" />
              </div>
              <div class="field">
                <label>Durasi (detik)</label>
                <input class="input" id="edit-dur" type="number" step="0.5" min="3" value="${Number(clip.duration).toFixed(1)}" />
              </div>
            </div>
            <div class="field">
              <label>Fokus crop horizontal (untuk gaya crop) — <span id="focus-val">${Math.round(focus * 100)}%</span></label>
              <input type="range" id="edit-focus" min="0" max="1" step="0.01" value="${focus}" />
              <div class="tiny dim">0% = kiri · 50% = tengah · 100% = kanan</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="edit-captions" ${captionsOn ? "checked" : ""} />
              <span class="track"></span>
              <span class="tiny">Caption karaoke untuk clip ini</span>
            </label>
            <div class="field">
              <label>Deskripsi</label>
              <textarea class="input" id="edit-desc" rows="4">${esc(clip.description)}</textarea>
            </div>
            <div class="field">
              <label>Hashtag</label>
              <input class="input" id="edit-tags" value="${esc(clip.hashtags)}" />
            </div>
            <div class="field meta-copy-box">
              <label>Niche hashtag untuk salinan metadata</label>
              <select class="select" id="edit-niche">
                <option value="general">Umum</option>
                <option value="gaming">Gaming</option>
                <option value="ai-tech">AI &amp; Tech</option>
                <option value="business">Bisnis &amp; Cuan</option>
                <option value="motivation">Motivasi</option>
                <option value="podcast">Podcast</option>
                <option value="entertainment">Hiburan</option>
              </select>
              <button class="btn small primary" style="margin-top:8px" data-action="copy-all-meta" data-id="${esc(clip.id)}">
                📋 Copy All Meta
              </button>
              <div class="tiny dim" style="margin-top:6px">Menyalin judul, deskripsi, dan hashtag clip + niche yang dipilih.</div>
            </div>
            <div class="row">
              <button class="btn primary" data-action="save-clip" data-id="${esc(clip.id)}">Simpan &amp; render</button>
              <button class="btn" data-action="save-only" data-id="${esc(clip.id)}">Simpan saja</button>
              <button class="btn yt" data-action="upload" data-id="${esc(clip.id)}" ${!hasFile ? "disabled" : ""}>Upload ke Shorts</button>
              ${hasFile ? `<a class="btn ghost" href="/api/clips/${esc(clip.id)}/download">Unduh</a>` : ""}
            </div>
            <div class="tiny dim">Render memakai pengaturan global (gaya video, caption, fps) + pengaturan khusus clip ini.</div>
          </div>
        </div>
      </div>
    </div>
  `;

  const video = $("#preview");
  const startInput = $("#edit-start");
  const durInput = $("#edit-dur");
  const playRange = () => {
    const start = Number(startInput.value) || 0;
    const dur = Number(durInput.value) || 30;
    video.currentTime = Math.max(0, start);
    video.play().catch(() => {});
    state.editing._rangeEnd = start + dur;
  };
  video.addEventListener("timeupdate", () => {
    if (!hasFile && state.editing && state.editing._rangeEnd && video.currentTime > state.editing._rangeEnd) {
      video.pause();
      video.currentTime = Number(startInput.value) || 0;
    }
  });
  $("#edit-focus").addEventListener("input", (e) => {
    $("#focus-val").textContent = Math.round(Number(e.target.value) * 100) + "%";
  });
  const titleField = $("#edit-title");
  if (titleField) titleField.addEventListener("input", updateMobileFeedCounter);
  updateMobileFeedCounter();
  const safeZoneSelect = $("#clip-safe-zone-select");
  if (safeZoneSelect) {
    safeZoneSelect.addEventListener("change", () => applyPreviewSafeZone(
      safeZoneSelect, $("#clip-safe-overlay"), $("#clip-safe-frame"), $("#clip-safe-label")
    ));
  }

}

function collectEditorValues() {
  const clip = state.editing;
  if (!clip) return null;
  return {
    title: $("#edit-title").value.trim(),
    hook: $("#edit-hook").value.trim(),
    description: $("#edit-desc").value,
    hashtags: $("#edit-tags").value.trim(),
    start: Number($("#edit-start").value) || 0,
    duration: Math.max(3, Number($("#edit-dur").value) || 30),
    focus: Number($("#edit-focus").value),
    captions: $("#edit-captions").checked,
  };
}

async function saveEditor(renderAfter) {
  const values = collectEditorValues();
  if (!values) return;
  const clip = state.editing;
  try {
    await api("/api/clips/" + clip.id, { method: "PATCH", body: values });
    if (renderAfter) await api("/api/clips/" + clip.id + "/render", { method: "POST" });
    toast(renderAfter ? "Clip masuk antrean render" : "Perubahan tersimpan", "ok");
    closeModal();
    if (state.route === "project") await renderProject(clip.job_id);
  } catch (err) {
    toast(err.message, "bad");
  }
}

/* ------------------------------------------------------------------ */
/* view: tiktok                                                       */
/* ------------------------------------------------------------------ */
async function renderTikTok(quiet = false) {
  const view = $("#view");
  const [tt, settings, ready] = await Promise.all([
    api("/api/tiktok/status"),
    api("/api/settings"),
    api("/api/tiktok/clips").catch(() => ({ clips: [] })),
  ]);
  state.tt = tt;
  state.settings = settings;
  state.ttClips = (ready && ready.clips) || [];
  if (quiet) {
    // jangan timpa seluruh halaman saat memantau pemasangan / upload
    const box = $("#tt-progress");
    if (box) box.innerHTML = ttProgressHtml(tt);
    const card = $("#tt-upload-card");
    if (card) card.innerHTML = ttUploadCardHtml(state.ttClips, tt, settings);
    if (!tt.installing && !state.ttUploading) {
      await renderTikTok();
      return;
    }
    return;
  }

  const browserLabel = tt.browser
    ? `${tt.browser === "msedge" ? "Microsoft Edge" : tt.browser === "chrome" ? "Google Chrome" : tt.browser} (sudah terpasang)`
    : tt.chromium
      ? "Chromium bawaan Playwright"
      : "belum ada";

  const session = tt.session || {};
  const serviceBanner = session.interactive === false
    ? `<div class="card" style="border-color:#f87171;background:rgba(248,113,113,0.08)">
        <div class="card-title"><h2>⚠ Clipper jalan sebagai Windows service</h2>
          <span class="tag err">tanpa desktop</span></div>
        <p class="hint">
          Login TikTok butuh <b>jendela browser di layar</b>, dan service Windows tidak punya desktop —
          jadi jendela login tidak akan pernah muncul dari sini. Upload tetap bisa berjalan
          (tanpa jendela) asalkan login sudah pernah dilakukan.
        </p>
        <p class="hint" style="margin-top:8px"><b>Cara login:</b></p>
        <ol class="hint" style="margin:6px 0 10px 18px;padding:0">
          <li>Jalankan <span class="mono">run.bat</span> (service boleh tetap jalan).</li>
          <li>Di Clipper yang dibuka run.bat, klik <b>Buka TikTok &amp; login</b> → login di jendela yang muncul.</li>
          <li>Tutup Clipper itu. Login tersimpan di folder profil yang sama, jadi service ikut memakainya.</li>
        </ol>
        <div class="tiny dim">Sesi: user "${esc(String(session.user || "?"))}" · session id ${esc(String(session.session_id ?? "?"))}</div>
      </div>`
    : "";

  const depsCard = ttDepsHtml(tt);
  // Playwright rusak TIDAK boleh menyembunyikan jalur login manual:
  // "Buka Chrome manual" + "Cek login" berjalan tanpa Playwright sama sekali.
  const depsBroken = !!(tt.deps && tt.deps.ok === false);

  const setup = !tt.installed && !depsBroken
    ? `<div class="card">
        <div class="card-title"><h2>1 · Pasang dukungan TikTok</h2><span class="tag">sekali saja</span></div>
        <p class="hint">
          Upload TikTok memakai <b>browser di komputer ini</b> (bukan server orang lain), jadi tidak perlu
          API key, tidak perlu daftar aplikasi, dan tetap gratis. Yang dipasang hanya paket kecil
          <span class="mono">playwright</span>.
        </p>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn tt" data-action="tt-setup">Pasang dukungan TikTok</button>
          <button class="btn ghost" data-action="tt-recheck">Periksa ulang</button>
        </div>
        ${ttDiagHtml(tt)}
      </div>`
    : !tt.ready && !depsBroken
      ? `<div class="card">
          <div class="card-title"><h2>1 · Pilih browser</h2><span class="tag err">belum siap</span></div>
          <p class="hint">
            Playwright sudah terpasang, tapi Clipper belum menemukan browser yang bisa dipakai.
            Kalau komputer ini punya <b>Microsoft Edge</b> (semua Windows 10/11 punya), tekan
            <b>Periksa ulang</b>. Kalau tidak ada, unduh browser khusus Clipper (±130 MB, sekali saja).
          </p>
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <button class="btn tt" data-action="tt-browser" ${tt.installing ? "disabled" : ""}>
              Unduh browser Clipper</button>
            <button class="btn ghost" data-action="tt-recheck" ${tt.installing ? "disabled" : ""}>Periksa ulang</button>
            <button class="btn ghost" data-action="tt-test-browser" ${tt.installing ? "disabled" : ""}>Tes buka browser</button>
            <button class="btn ghost" data-action="tt-test-window" ${tt.installing ? "disabled" : ""}>Tes jendela</button>
          </div>
          <div id="tt-test-result"></div>
          ${ttDiagHtml(tt)}
        </div>`
      : `<div class="card">
          <div class="card-title"><h2>1 · Browser & sesi</h2>
            <span class="tag ${tt.logged_in ? "done" : ""}">${tt.logged_in ? "login tersimpan" : "belum login"}</span>
          </div>
          <div class="kv-list">
            <div class="kv"><span>Browser</span><b>${esc(browserLabel)}</b></div>
            <div class="kv"><span>Profil login</span><b class="mono">${esc(tt.profile)}</b></div>
          </div>
          <div class="row" style="margin-top:14px">
            <button class="btn tt" data-action="tt-login" ${tt.login_window ? "disabled" : ""}>
              ${tt.login_window ? "Jendela login terbuka…" : tt.logged_in ? "Buka TikTok Studio" : "Buka TikTok & login"}
            </button>
            <button class="btn ghost" data-action="tt-recheck">Periksa ulang</button>
            <button class="btn ghost" data-action="tt-test-browser" title="Coba buka browser sekarang dan laporkan penyebabnya kalau gagal">Tes buka browser</button>
            <button class="btn ghost" data-action="tt-test-window" title="Uji persis seperti saat login: jendela browser terlihat di layar">Tes jendela</button>
            <button class="btn ghost" data-action="tt-open-chrome" title="Buka Chrome biasa dengan profil Clipper — paling anti-gagal kalau jendela otomatis diblokir">Buka Chrome manual</button>
            <button class="btn ghost" data-action="tt-check-login" title="Periksa apakah login sudah tersimpan">Cek login</button>
            ${tt.logged_in ? `<button class="btn ghost danger" data-action="tt-logout">Hapus sesi</button>` : ""}
          </div>
          <div id="tt-test-result"></div>
          <div id="tt-login-live">${ttLoginLiveHtml(tt)}</div>
          <p class="hint" style="margin-top:12px">
            Jendela browser TikTok akan terbuka di layar kamu. Login sekali di sana (email/kode atau scan QR),
            lalu jendela menutup sendiri. Cookie disimpan lokal di profil di atas.
            <br /><b>Kalau jendela otomatis tidak muncul/tertutup sendiri</b>: pakai
            <b>Buka Chrome manual</b> → login di Chrome biasa → <b>tutup jendelanya</b> → <b>Cek login</b>.
          </p>
        </div>`;

  stopLoginWatch();
  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>TikTok</h1>
        <p class="sub">Upload clip langsung ke TikTok lewat browser di komputer ini — gratis, tanpa API berbayar.</p>
      </div>
      <span class="tag ${tt.ready && tt.logged_in ? "done" : tt.ready ? "run" : "err"}">
        ${tt.ready && tt.logged_in ? "siap upload" : tt.ready ? "siap, belum login" : "belum dipasang"}
      </span>
    </div>

    ${serviceBanner}
    ${depsCard}

    <div id="tt-progress">${ttProgressHtml(tt)}</div>

    <div id="tt-upload-card">${ttUploadCardHtml(state.ttClips, tt, settings)}</div>

    ${setup}

    <div class="card">
      <div class="card-title"><h2>2 · Default upload TikTok</h2><span class="tiny dim">berlaku untuk semua clip</span></div>
      <div class="grid-3">
        <div class="field">
          <label>Visibilitas</label>
          <select class="select" data-setting="tt_privacy">
            <option value="public" ${settings.tt_privacy === "public" ? "selected" : ""}>Semua orang</option>
            <option value="friends" ${settings.tt_privacy === "friends" ? "selected" : ""}>Teman</option>
            <option value="private" ${settings.tt_privacy === "private" ? "selected" : ""}>Hanya saya</option>
          </select>
        </div>
        <div class="field">
          <label>Hashtag default</label>
          <input class="input" data-setting="tt_hashtags" value="${esc(settings.tt_hashtags || "")}" />
        </div>
        <div class="field">
          <label>Waktu tunggu login (detik)</label>
          <input class="input" type="number" min="60" max="1800" data-setting="tt_login_wait" value="${Number(settings.tt_login_wait || 300)}" />
        </div>
      </div>
      <div class="row" style="margin-top:14px;gap:22px;flex-wrap:wrap">
        <label class="switch">
          <input type="checkbox" data-setting="tt_enabled" ${settings.tt_enabled ? "checked" : ""} />
          <span class="track"></span>
          <span>Aktifkan tombol TikTok</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="tt_auto_post" ${settings.tt_auto_post ? "checked" : ""} />
          <span class="track"></span>
          <span>Tekan Post otomatis</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="tt_auto_upload" ${settings.tt_auto_upload ? "checked" : ""} />
          <span class="track"></span>
          <span>Upload ke TikTok setelah YouTube</span>
        </label>
      </div>
      <p class="hint" style="margin-top:12px">
        Kalau <b>Tekan Post otomatis</b> dimatikan, Clipper hanya mengisi video + caption lalu kamu yang
        menekan Post sendiri (berguna untuk menambahkan suara/efek dulu).
      </p>
    </div>

    <div class="card">
      <div class="card-title"><h2>Cara pakai</h2></div>
      <ol class="tiny muted" style="padding-left:18px;line-height:1.9;margin:0">
        <li>Login sekali di halaman ini.</li>
        <li>Buka <b>Project</b> → pilih clip → klik <b>TikTok</b> (atau <b>Upload TikTok</b> untuk semua clip).</li>
        <li>Jendela browser terbuka sendiri, video diunggah, caption terisi, lalu Post ditekan.</li>
        <li>Link video muncul di kartu clip begitu TikTok selesai memproses.</li>
      </ol>
      <p class="hint" style="margin-top:12px">
        Catatan: TikTok membatasi upload lewat browser untuk beberapa akun baru (perlu verifikasi).
        Kalau itu terjadi, Clipper menampilkan pesan + tangkapan layar terakhir supaya jelas apa yang
        diminta TikTok.
      </p>
    </div>
  `;

  state.ttUploading = (state.ttClips || []).some((c) => c.status === "uploading");
  if (tt.installing || state.ttUploading) {
    startPolling(() => renderTikTok(true), 2500);
  }
  if (tt.login && tt.login.running) startLoginWatch();
}


function ttUploadCardHtml(clips, tt, settings) {
  const off = settings.tt_enabled === false;
  const blocked = !tt.ready || off;
  const rows = (clips || [])
    .map(
      (c) => `<div class="tt-row" data-clip-row="${esc(c.id)}">
        <div class="tt-row-main">
          <b>${esc(c.title)}</b>
          <span class="tiny dim">${esc(c.project || "")} · ${fmtDur(c.duration)}</span>
        </div>
        <div class="row" style="gap:6px">
          ${c.tk_url ? `<a class="tag up" href="${esc(c.tk_url)}" target="_blank" rel="noopener">sudah di TikTok ↗</a>` : ""}
          <button class="btn small tt" data-action="upload-tt" data-id="${esc(c.id)}"
            ${blocked ? "disabled" : ""}>Upload ke TikTok</button>
        </div>
      </div>`
    )
    .join("");

  let note;
  if (off) {
    note = `<p class="hint">Tombol TikTok sedang dimatikan di Pengaturan.</p>
      <button class="btn small" data-action="tt-enable">Nyalakan sekarang</button>`;
  } else if (!tt.ready) {
    note = `<p class="hint">Dukungan TikTok belum siap: pasang dulu di kartu <b>1 · Pasang dukungan TikTok</b>
      di bawah, lalu login. Setelah itu tombol di daftar ini aktif.</p>`;
  } else if (!tt.logged_in) {
    note = `<p class="hint">Belum login TikTok. Klik <b>Buka TikTok & login</b> di kartu
      <b>1 · Browser & sesi</b> di bawah — cukup sekali.</p>`;
  } else if (!clips || !clips.length) {
    note = `<p class="hint">Belum ada clip yang dirender. Buka <a href="#/projects">Project</a> → Render,
      lalu kembali ke sini.</p>`;
  } else {
    note = `<p class="hint">Pilih clip hasil render di bawah, lalu kirim. Jendela browser TikTok
      akan terbuka sendiri untuk mengunggah.</p>`;
  }

  return `<div class="card">
    <div class="card-title">
      <h2>Upload ke TikTok</h2>
      <span class="tag ${tt.ready && tt.logged_in ? "done" : tt.ready ? "run" : "err"}">
        ${tt.ready && tt.logged_in ? "siap" : tt.ready ? "belum login" : "belum dipasang"}
      </span>
    </div>
    ${note}
    ${rows ? `<div class="tt-list">${rows}</div>` : ""}
  </div>`;
}

let ttLoginTimer = null;

function stopLoginWatch() {
  if (ttLoginTimer) {
    clearInterval(ttLoginTimer);
    ttLoginTimer = null;
  }
}

function startLoginWatch() {
  stopLoginWatch();
  let ticks = 0;
  ttLoginTimer = setInterval(async () => {
    ticks += 1;
    if (state.route !== "tiktok" || ticks > 600) {
      stopLoginWatch();
      return;
    }
    try {
      const live = await api("/api/tiktok/login-state");
      const box = $("#tt-login-live");
      if (box) box.innerHTML = ttLoginLiveHtml({ login: live, logged_in: live.logged_in });
      if (live.logged_in && !live.running) {
        stopLoginWatch();
        toast("Login TikTok berhasil ✓", "ok");
        await renderTikTok();
      } else if (!live.running) {
        stopLoginWatch();
      }
    } catch (err) {
      stopLoginWatch();
    }
  }, 2000);
}

function ttLoginLiveHtml(tt) {
  const live = tt.login || {};
  if (!live.running) {
    if (tt.logged_in) {
      return `<div class="tiny up" style="margin-top:10px">✓ Sesi TikTok tersimpan — siap upload.</div>`;
    }
    const found = live.profile_cookies || [];
    const foundHtml = found.length
      ? `<div class="tiny" style="margin-top:10px;color:#fbbf24">
           Cookie TikTok terbaca di profil Clipper: <span class="mono">${esc(found.join(", "))}</span> —
           tapi belum ada <span class="mono">sessionid</span>, artinya login belum selesai.
           Buka <b>Buka Chrome manual</b>, login sampai masuk beranda TikTok, lalu tutup jendelanya.
         </div>`
      : "";
    return live.step === "selesai"
      ? `<div class="tiny" style="margin-top:10px;color:#fca5a5">
           Jendela login terakhir sudah ditutup tanpa mendeteksi login.
           ${live.url ? `URL terakhir: <span class="mono">${esc(live.url)}</span>` : ""}
           Coba <b>Buka Chrome manual</b> lalu <b>Cek login</b>.
         </div>`
      : foundHtml;
  }
  return `<div class="tiny dim" style="margin-top:10px">
      <span class="spinner"></span> ${esc(live.step || "menunggu login")}
      · ${Math.round(live.elapsed || 0)} dtk
      ${live.url ? `· <span class="mono">${esc(String(live.url).slice(0, 60))}</span>` : ""}
      ${(live.cookies || []).length ? `· cookie: ${esc((live.cookies || []).join(", "))}` : ""}
    </div>`;
}

function ttTestResultHtml(res) {
  const picked = ((res.status || {}).browser_pick || {}).label || "";
  const rows = (res.results || [])
    .map(
      (r) => `<div class="kv"><span>${r.ok ? "✓" : "✕"} ${esc(r.mode)}</span>
        <b class="${r.ok ? "up" : ""}" style="${r.ok ? "" : "color:#fca5a5"};font-weight:500;text-align:right">
          ${r.ok ? "bisa dibuka" : esc((r.error || "").slice(0, 160))}
        </b>
        ${r.ok
          ? r.mode === picked
            ? '<span class="tag up" style="margin-left:8px">dipakai</span>'
            : `<button class="btn small ghost" style="margin-left:8px" data-action="tt-pick-browser"
                 data-label="${esc(r.mode)}" title="Selalu pakai browser ini">Pakai ini</button>`
          : ""}
      </div>`
    )
    .join("");
  const usage = res.profile_in_use
    ? `<div class="tiny" style="color:#fca5a5;margin-top:8px">
         Profil login TikTok Clipper sedang dipakai proses browser lain.
       </div>
       <button class="btn small ghost" style="margin-top:8px" data-action="tt-reclaim"
         title="Hanya menutup browser yang memakai profil Clipper, browser lain tidak disentuh">
         Tutup browser yang memakai profil Clipper
       </button>`
    : "";
  return `<div class="card" style="margin-top:12px;background:rgba(255,255,255,0.03)">
    <div class="card-title"><h2>Tes buka browser</h2>
      <span class="tag ${res.ok ? "up" : "err"}">${res.ok ? "berhasil" : "gagal"}</span>
    </div>
    <div class="kv-list">${rows || '<div class="tiny dim">Tidak ada hasil.</div>'}</div>
    ${usage}
    ${res.hint ? `<p class="hint" style="margin-top:10px">💡 ${esc(res.hint)}</p>` : ""}
    ${res.fatal ? `<p class="hint" style="color:#fca5a5">${esc(res.fatal)}</p>` : ""}
    <div class="tiny dim" style="margin-top:8px">
      Detail lengkap disimpan di <span class="mono">${esc(res.log || "")}</span> — kirim file itu
      kalau masih gagal supaya bisa saya periksa.
    </div>
    ${picked ? `<div class="tiny up" style="margin-top:6px">Browser utama: ${esc(picked)}</div>` : ""}
  </div>`;
}

function ttDepsHtml(tt) {
  const d = (tt && tt.deps) || {};
  if (!d || d.ok !== false) return "";
  const steps = (state.ttFixSteps || [])
    .map((s) => `<div class="mono tiny">${s.ok ? "✓" : "✕"} ${esc(s.cmd)}</div>
       <pre class="mono diag-cmd">${esc(String(s.out || "").slice(0, 900))}</pre>`)
    .join("");
  return `<div class="card" style="border-color:#f87171;background:rgba(248,113,113,0.08)">
    <div class="card-title"><h2>⚠ Playwright rusak di komputer ini</h2>
      <span class="tag err">perlu perbaikan</span></div>
    <p class="hint">
      Clipper tidak bisa membuka browser TikTok dari sisi Python. Pesan aslinya:
    </p>
    <pre class="mono diag-cmd">${esc(d.error || "tidak diketahui")}</pre>
    <div class="kv-list" style="margin-top:8px">
      <div class="kv"><span>greenlet</span><b class="mono">${esc(d.greenlet || "tidak terpasang")}</b></div>
      <div class="kv"><span>playwright</span><b class="mono">${esc(d.playwright || "tidak terpasang")}</b></div>
      <div class="kv"><span>Python</span><b class="mono">${esc(d.python || "?")}</b></div>
      <div class="kv"><span>VCRUNTIME140.dll</span><b>${d.vc_runtime ? "ada" : "TIDAK ADA"}</b></div>
    </div>
    <p class="hint" style="margin-top:10px">
      ${d.vc_runtime === false
        ? "Penyebabnya kemungkinan <b>Microsoft Visual C++ Redistributable</b> belum terpasang. Pasang dulu (gratis, dari situs Microsoft), lalu klik tombol di bawah."
        : "Klik tombol di bawah — Clipper memasang ulang <b>greenlet</b> dan <b>playwright</b> dengan Python miliknya sendiri (butuh internet, sekali saja)."}
    </p>
    <div class="row" style="margin-top:10px">
      <button class="btn tt" data-action="tt-fix-playwright">Perbaiki otomatis</button>
      <button class="btn ghost" data-action="tt-recheck">Periksa ulang</button>
    </div>
    ${steps}
    <p class="hint" style="margin-top:10px">
      <b>Tombol "Buka Chrome manual" + "Cek login" tetap bisa dipakai sekarang</b> —
      jalur itu tidak memakai Playwright sama sekali.
    </p>
  </div>`;
}

function ttDiagHtml(tt) {
  const d = (tt && tt.diag) || {};
  if (tt && tt.ready) return "";
  if (!tt.diag) {
    // backend masih versi lama: tampilan baru tapi kode server belum diperbarui
    return `<div class="notice-warn">
      <b>Kode Clipper masih versi lama.</b>
      <p class="hint" style="margin:6px 0 0">
        Halaman ini sudah versi baru, tapi server Clipper yang jalan masih versi lama.
        Perbaikan pemasangan TikTok ikut di versi baru, jadi ini harus diperbarui dulu:
      </p>
      <ol class="hint" style="margin:8px 0 0 18px;line-height:1.9">
        <li>Tutup jendela Clipper (dan jendela hitam yang ikut terbuka).</li>
        <li>Double-click <b>update.bat</b> di folder Clipper (kalau belum ada, lihat README bagian <b>Memperbarui Clipper</b>).</li>
        <li>Setelah selesai, jalankan <b>run.bat</b> lagi, lalu tekan <b>Periksa ulang</b>.</li>
      </ol>
      <p class="hint" style="margin-top:10px">Versi server yang sedang jalan: <b>${esc((state.health && state.health.version) || "?")}</b></p>
    </div>`;
  }
  const row = (label, value, mono) =>
    `<div class="kv"><span>${label}</span><b class="${mono ? "mono" : ""}" style="word-break:break-all">${esc(
      value || "—"
    )}</b></div>`;
  const browsers = (d.browsers || []).map((b) => `${b.channel}: ${b.path}`).join("\n");
  return `<details class="diag">
    <summary>Kenapa belum siap? (detail teknis)</summary>
    <div class="kv-list" style="margin-top:10px">
      ${row("Paket Playwright", d.playwright_ok ? "terpasang" : "tidak bisa dipakai")}
      ${row("Pesan error", d.playwright_error || "—", true)}
      ${row("Browser ditemukan", browsers || "tidak ada")}
      ${row("Chromium Clipper", d.chromium ? "ada" : "belum diunduh")}
      ${row("Python", `${d.python_version || "?"} · ${d.python || "?"}`, true)}
      ${row("Folder paket", d.user_site || "—", true)}
    </div>
    <p class="hint" style="margin-top:10px">
      Kalau mau coba manual, buka Command Prompt lalu jalankan perintah ini (sekali saja):
    </p>
    <pre class="mono diag-cmd">${esc(d.install_command || "")}</pre>
  </details>`;
}

function ttProgressHtml(tt) {
  if (!tt.installing && !tt.login_window && !(tt.log || []).length) return "";
  const lines = (tt.log || []).map((line) => `<div class="mono tiny">${esc(line)}</div>`).join("");
  return `<div class="card">
    <div class="card-title"><h2>${tt.installing ? "Memasang…" : "Aktivitas"}</h2>
      ${tt.installing ? '<span class="tag run">berjalan</span>' : ""}</div>
    ${tt.message ? `<p class="hint">${esc(tt.message)}</p>` : ""}
    ${tt.installing ? '<div class="bar"><i style="width:100%"></i></div>' : ""}
    <div style="max-height:170px;overflow:auto;margin-top:10px">${lines || ""}</div>
  </div>`;
}

/* ------------------------------------------------------------------ */
/* view: youtube                                                      */
/* ------------------------------------------------------------------ */
async function renderYouTube() {
  const view = $("#view");
  const tkHealth = state.health || {};
  const [yt, settings] = await Promise.all([api("/api/youtube/status"), api("/api/settings")]);
  state.yt = yt;
  state.settings = settings;
  let channel = null;
  if (yt.connected) {
    try {
      channel = await api("/api/youtube/channel");
    } catch (err) {
      channel = null;
    }
  }

  const connectionCard = yt.connected
    ? `<div class="card">
        <div class="card-title"><h2>Akun terhubung</h2><button class="btn small ghost danger" data-action="yt-disconnect">Putuskan</button></div>
        <div class="row" style="gap:16px">
          <div style="width:56px;height:56px;border-radius:50%;overflow:hidden;background:#1b1b2b;display:grid;place-items:center;font-size:22px">
            ${channel && channel.avatar ? `<img src="${esc(channel.avatar)}" style="width:100%;height:100%;object-fit:cover" />` : "▶"}
          </div>
          <div>
            <h3>${esc((channel && channel.title) || yt.channel || "Channel YouTube")}</h3>
            <div class="tiny dim">
              ${channel ? Number(channel.subscribers || 0).toLocaleString("id-ID") + " subscriber · " + Number(channel.videos || 0).toLocaleString("id-ID") + " video" : "Terhubung"}
            </div>
            ${yt.testing_mode_warning ? `<div class="tiny" style="color:#fbbf24;margin-top:6px">
              Token login sudah ${yt.token_age_days} hari. Kalau OAuth app masih status Testing, Google mematikannya di hari ke-7 —
              kalau upload mulai gagal, klik “Login dengan kode” lagi.
            </div>` : ""}
          </div>
        </div>
      </div>`
    : `<div class="card">
        <div class="card-title"><h2>Hubungkan YouTube</h2><span class="tag">belum terhubung</span></div>
        <div class="grid-2">
          <div>
            <h3 style="margin-bottom:8px">1 · Buat OAuth client (sekali saja)</h3>
            <ol class="tiny muted" style="padding-left:18px;line-height:1.9;margin:0 0 12px">
              <li>Buka <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">Google Cloud Console</a>, buat project baru.</li>
              <li>Aktifkan <b>YouTube Data API v3</b> di menu Library.</li>
              <li>Menu <b>OAuth consent screen</b> → tipe External → tambahkan email kamu sebagai test user.</li>
              <li>Menu <b>Credentials</b> → Create credentials → OAuth client ID → tipe <b>TVs and Limited Input devices</b>.</li>
              <li>Salin <b>Client ID</b> dan <b>Client secret</b> ke kolom di bawah.</li>
            </ol>
            <details class="yt-help">
              <summary>Muncul <b>Error 403: access_denied</b> / “has not completed the Google verification process”?</summary>
              <div class="tiny muted" style="margin-top:8px;line-height:1.8">
                Artinya OAuth app-mu masih berstatus <b>Testing</b> dan akun yang dipakai
                <b> belum terdaftar sebagai test user</b> — bukan bug Clipper, dan Clipper tidak bisa
                melewatinya (Google yang memblokir sebelum halaman izin tampil).
                <ol style="padding-left:18px;margin:8px 0">
                  <li>Buka <a href="https://console.cloud.google.com/apis/credentials/consent" target="_blank" rel="noopener">APIs &amp; Services → OAuth consent screen</a>.</li>
                  <li>Pastikan <b>Publishing status = Testing</b>, <b>User type = External</b>.</li>
                  <li>Bagian <b>Test users</b> → <b>+ ADD USERS</b> → masukkan email Google yang kamu pakai (harus sama dengan akun channel YouTube-nya).</li>
                  <li>Simpan (±1 menit), lalu login lagi. Kalau browser masih memakai akun Google lain, pakai mode Incognito.</li>
                </ol>
                <div>
                  Catatan: selama app masih <b>Testing</b>, Google mematikan refresh token setiap
                  <b> 7 hari</b> — jadi sesekali perlu login ulang. Kalau mau tanpa login ulang,
                  klik <b>Publish app</b> (untuk akun sendiri cukup lewati layar peringatan;
                  verifikasi hanya perlu kalau dipakai orang lain).
                </div>
                <div style="margin-top:6px">
                  Akun pemilik project <b>tidak otomatis</b> jadi test user — tetap harus
                  ditambahkan sendiri. Login via browser menunggu maksimal <b>5 menit</b>; halaman
                  <i>Access blocked</i> tidak pernah mengirim balik apa pun ke Clipper, jadi
                  pakai tombol <b>Login dengan kode</b> kalau browser bermasalah.
                </div>
              </div>
            </details>
            <div class="field">
              <label>Client ID</label>
              <input class="input" id="yt-client-id" placeholder="xxxx.apps.googleusercontent.com" value="${esc(settings.yt_client_id || "")}" spellcheck="false" />
            </div>
            <div class="field" style="margin-top:10px">
              <label>Client secret</label>
              <input class="input" id="yt-client-secret" type="password" placeholder="GOCSPX-…" value="" spellcheck="false" />
            </div>
            <div class="row" style="margin-top:10px">
              <button class="btn" data-action="yt-save-client">Simpan kredensial</button>
              <span class="tiny dim">${yt.client_configured ? "Kredensial sudah tersimpan" : "Belum ada kredensial"}</span>
            </div>
            <details style="margin-top:12px">
              <summary class="tiny dim" style="cursor:pointer">atau tempel isi file client_secret.json</summary>
              <textarea class="input mono tiny" id="yt-json" rows="4" placeholder='{"installed":{"client_id":"…","client_secret":"…"}}' style="margin-top:8px"></textarea>
              <button class="btn small" data-action="yt-save-json" style="margin-top:8px">Impor JSON</button>
            </details>
          </div>
          <div>
            <h3 style="margin-bottom:8px">2 · Login</h3>
            <p class="tiny muted" style="margin-top:0">
              Login pakai kode (cocok kalau Clipper jalan di server/HP lain). Kode berlaku ±15 menit.
            </p>
            <button class="btn primary" data-action="yt-device" ${yt.client_configured ? "" : "disabled"}>Login dengan kode</button>
            <div id="yt-device-box" style="margin-top:12px"></div>
            <div class="divider"></div>
            <p class="tiny muted" style="margin-top:0">
              Kalau Clipper jalan di komputer ini dan client bertipe <b>Desktop app</b>, bisa langsung buka browser:
            </p>
            <button class="btn ghost small" data-action="yt-browser" ${yt.client_has_secret ? "" : "disabled"}>Login via browser</button>
            <div class="tiny dim" style="margin-top:14px;line-height:1.7">
              Tipe client harus cocok: <b>“TVs and Limited Input devices”</b> untuk login pakai kode,
              <b>“Desktop app”</b> untuk login via browser. Salah tipe → error
              <span class="mono">invalid_client</span>.
            </div>
          </div>
        </div>
      </div>`;

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>YouTube Shorts</h1>
        <p class="sub">Upload otomatis ke channel kamu. Video vertikal ≤ 3 menit otomatis dianggap Shorts, dan <span class="mono">#Shorts</span> ditambahkan sendiri.</p>
      </div>
      <span class="tag ${yt.connected ? "done" : ""}">${yt.connected ? "siap upload" : "belum login"}</span>
    </div>

    ${connectionCard}

    <div class="card">
      <div class="card-title"><h2>Default upload</h2><span class="tiny dim">berlaku untuk semua clip</span></div>
      <div class="grid-3">
        <div class="field">
          <label>Visibilitas</label>
          <select class="select" data-setting="yt_privacy">
            <option value="public" ${settings.yt_privacy === "public" ? "selected" : ""}>Public</option>
            <option value="unlisted" ${settings.yt_privacy === "unlisted" ? "selected" : ""}>Unlisted</option>
            <option value="private" ${settings.yt_privacy === "private" ? "selected" : ""}>Private</option>
          </select>
        </div>
        <div class="field">
          <label>Kategori</label>
          <select class="select" data-setting="yt_category">
            ${[
              ["24", "Entertainment"],
              ["22", "People & Blogs"],
              ["27", "Education"],
              ["28", "Science & Technology"],
              ["10", "Music"],
              ["20", "Gaming"],
              ["23", "Comedy"],
              ["26", "Howto & Style"],
              ["17", "Sports"],
            ]
              .map(([v, label]) => `<option value="${v}" ${String(settings.yt_category) === v ? "selected" : ""}>${label}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Hashtag default</label>
          <input class="input" data-setting="yt_hashtags" value="${esc(settings.yt_hashtags)}" />
        </div>
      </div>
      <div class="row" style="margin-top:14px;gap:22px">
        <label class="switch">
          <input type="checkbox" data-setting="yt_auto_upload" ${settings.yt_auto_upload ? "checked" : ""} />
          <span class="track"></span>
          <span>Upload otomatis setelah render</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="auto_render" ${settings.auto_render ? "checked" : ""} />
          <span class="track"></span>
          <span>Render otomatis setelah analisis</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="yt_notify_subscribers" ${settings.yt_notify_subscribers ? "checked" : ""} />
          <span class="track"></span>
          <span>Notif ke subscriber</span>
        </label>
      </div>
      <p class="hint" style="margin-top:12px">
        Kalau "render otomatis" + "upload otomatis" dua-duanya nyala, alurnya full otomatis: tempel link → clip → upload.
      </p>
    </div>

    <div class="card">
      <div class="card-title">
        <h2>Default upload TikTok</h2>
        <span class="tag ${tkHealth.tiktok ? (tkHealth.tiktok_login ? "done" : "run") : ""}">
          ${tkHealth.tiktok_login ? "siap upload" : tkHealth.tiktok ? "belum login" : "belum dipasang"}
        </span>
      </div>
      <div class="grid-3">
        <div class="field">
          <label>Visibilitas</label>
          <select class="select" data-setting="tt_privacy">
            <option value="public" ${settings.tt_privacy === "public" ? "selected" : ""}>Semua orang</option>
            <option value="friends" ${settings.tt_privacy === "friends" ? "selected" : ""}>Teman</option>
            <option value="private" ${settings.tt_privacy === "private" ? "selected" : ""}>Hanya saya</option>
          </select>
        </div>
        <div class="field">
          <label>Hashtag default</label>
          <input class="input" data-setting="tt_hashtags" value="${esc(settings.tt_hashtags || "")}" />
        </div>
        <div class="field">
          <label>Waktu tunggu login (detik)</label>
          <input class="input" type="number" min="60" max="1800" data-setting="tt_login_wait" value="${Number(settings.tt_login_wait || 300)}" />
        </div>
      </div>
      <div class="row" style="margin-top:14px;gap:22px;flex-wrap:wrap">
        <label class="switch">
          <input type="checkbox" data-setting="tt_enabled" ${settings.tt_enabled ? "checked" : ""} />
          <span class="track"></span>
          <span>Aktifkan tombol TikTok</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="tt_auto_post" ${settings.tt_auto_post ? "checked" : ""} />
          <span class="track"></span>
          <span>Tekan Post otomatis</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="tt_auto_upload" ${settings.tt_auto_upload ? "checked" : ""} />
          <span class="track"></span>
          <span>Upload TikTok setelah YouTube</span>
        </label>
      </div>
      <p class="hint" style="margin-top:12px">
        Upload TikTok memakai browser di komputer ini (gratis, tanpa API).
        Pasang & login sekali di halaman <a href="#/tiktok">TikTok</a>.
      </p>
    </div>
  `;

  bindSettingInputs();
  // Polling hanya perlu saat menunggu persetujuan. Kalau sudah terhubung atau
  // idle, tidak ada yang perlu ditanya — dulu ini memicu loop toast tanpa henti.
  if (!yt.connected && yt.state === "waiting") pollDeviceStatus();
}

function whisperModelsHtml(m) {
  if (!m) return `<div class="tiny dim">Status model Whisper tidak tersedia.</div>`;
  const d = m.download || {};
  const badge = !m.available
    ? `<span class="tag err">library belum terpasang</span>`
    : m.current_ready
      ? `<span class="tag done">library ✓ · model ${esc(m.current)} siap offline</span>`
      : `<span class="tag run">library ✓ · model ${esc(m.current)} belum diunduh</span>`;
  const chips = (m.models || [])
    .map(
      (x) =>
        `<span class="tag ${x.downloaded ? "done" : ""}" title="${x.size_mb} MB">${esc(x.name)}${x.downloaded ? " ✓" : ""}</span>`
    )
    .join(" ");
  const buttons = (m.models || [])
    .filter((x) => !x.downloaded)
    .map(
      (x) =>
        `<button class="btn small ghost" data-action="whisper-download" data-model="${esc(x.name)}">Unduh ${esc(x.name)} · ${x.size_mb} MB</button>`
    )
    .join(" ");
  return `
    <div style="margin-top:10px">${badge}</div>
    <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:10px">${chips}</div>
    <div class="row" style="gap:8px;flex-wrap:wrap;margin-top:10px">
      ${buttons}
      <button class="btn small ghost" data-action="whisper-refresh">Cek ulang</button>
    </div>
    ${d.running ? `<div class="bar thin" style="margin-top:10px"><i style="width:100%"></i></div>
      <div class="tiny dim" style="margin-top:6px">${esc(d.message || "Mengunduh…")} — butuh internet sekali, setelah itu offline.</div>` : ""}
    ${!d.running && d.error ? `<div class="tiny" style="color:#fca5a5;margin-top:6px">${esc(d.error)}</div>` : ""}
    ${!d.running && d.done ? `<div class="tiny" style="color:#6ee7b7;margin-top:6px">${esc(d.message || "Model siap")}</div>` : ""}
    <div class="tiny dim" style="margin-top:8px">Folder model: <span class="mono">${esc(m.models_dir || "models/")}</span></div>
  `;
}

function captionPresetSettings(styleId) {
  const style = ((state.editorMeta && state.editorMeta.caption_styles) || []).find((item) => item.id === styleId);
  if (!style) return { caption_style: styleId };
  return {
    caption_style: style.id,
    caption_color: style.color,
    caption_highlight: style.highlight,
    caption_uppercase: Boolean(style.uppercase),
    caption_words: Number(style.words_per_line || 3),
  };
}

function bindSettingInputs() {
  $$("[data-setting]").forEach((el) => {
    el.addEventListener("change", async () => {
      const key = el.dataset.setting;
      let value;
      if (el.type === "checkbox") value = el.checked;
      else if (el.type === "number") value = Number(el.value);
      else value = el.value;
      const patch = key === "caption_style" ? captionPresetSettings(value) : { [key]: value };
      const saved = await saveSettings(patch);
      if (saved) {
        if (key === "gemini_api_key") {
          el.value = "";
          el.placeholder = "Key tersimpan · tempel untuk mengganti";
          const keyStatus = $("#gemini-key-status");
          if (keyStatus) { keyStatus.textContent = "API key tersimpan"; keyStatus.className = "tag done"; }
        }
        toast("Pengaturan disimpan", "ok");
      }
    });
  });
}

function ytErrorBox(status) {
  const help = status && status.help;
  const msg = (status && status.message) || "Login gagal";
  if (!help) return `<div class="tiny" style="color:#fca5a5">${esc(msg)}</div>`;
  const steps = (help.steps || []).map((s) => `<li>${esc(s)}</li>`).join("");
  return `<div class="yt-error">
      <div class="yt-error-title">${esc(help.title || "Login gagal")}</div>
      <div class="tiny muted" style="margin-top:6px;line-height:1.7">${esc(msg)}</div>
      ${steps ? `<ol class="tiny muted" style="padding-left:18px;margin:10px 0;line-height:1.8">${steps}</ol>` : ""}
      ${help.link ? `<a class="btn small ghost" href="${esc(help.link)}" target="_blank" rel="noopener">${esc(help.link_label || "Buka Google Cloud Console")} ↗</a>` : ""}
    </div>`;
}

let _ytPollSeq = 0;
let _ytConnectedNotified = false;

const ytSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollDeviceStatus() {
  // Setiap panggilan membatalkan loop sebelumnya → dijamin hanya satu loop aktif.
  const myToken = ++_ytPollSeq;
  while (myToken === _ytPollSeq) {
    const box = $("#yt-device-box");
    if (!box) return; // pengguna sudah pindah halaman
    let status;
    try {
      status = await api("/api/youtube/status");
    } catch (err) {
      /* jaringan putus sesaat: coba lagi */
      await ytSleep(4000);
      continue;
    }
    if (myToken !== _ytPollSeq) return;
    state.yt = status;
    if (status.state === "waiting") {
      if (box) {
        box.innerHTML = `
          <div class="code-box">${esc(status.user_code)}</div>
          <div class="tiny muted" style="margin-top:10px">
            Buka <a href="${esc(status.url)}" target="_blank" rel="noopener">${esc(status.url)}</a>, masukkan kode di atas,
            lalu izinkan akses. Halaman ini otomatis lanjut setelah kamu setuju.
          </div>
          <div style="margin-top:10px">
            <button class="btn small ghost" data-action="yt-device-check">Cek status login sekarang</button>
          </div>`;
      }
      await ytSleep(4000);
    } else if (status.state === "connected" || status.connected) {
      // notifikasi cukup SEKALI per sesi login
      if (!_ytConnectedNotified) {
        _ytConnectedNotified = true;
        toast("YouTube terhubung 🎉", "ok");
      }
      await renderYouTube();
      loadHealth();
      return;
    } else if (status.state === "error" || status.state === "expired") {
      if (box) box.innerHTML = ytErrorBox(status);
      return;
    } else {
      return; // idle: tidak ada yang perlu dipantau
    }
  }
}

/* ------------------------------------------------------------------ */
/* view: pengaturan                                                   */
/* ------------------------------------------------------------------ */

function cookiesCard(cookies, settings) {
  const st = cookies || { configured: false, count: 0, domains: [], youtube: false };
  const status = st.configured
    ? `<span class="tag done">terpasang</span> <span class="tiny dim">${st.count} cookie · ${esc((st.domains || []).join(", ") || "-")}${st.auth_cookies ? " · cookie login ✓" : " · tanpa cookie login"}</span>`
    : `<span class="tag">belum ada</span> <span class="tiny dim">video terbatas umur akan gagal diunduh</span>`;
  let warn = "";
  if (st.configured && !st.youtube) {
    warn = `<div class="tiny" style="color:#fbbf24;margin-top:6px">Cookies ini tidak berisi domain youtube.com — ekspor ulang dari tab YouTube yang sudah login.</div>`;
  } else if (st.configured && !st.auth_cookies) {
    warn = `<div class="tiny" style="color:#fbbf24;margin-top:6px">Cookies terpasang, tapi tidak ada cookie login (SID/HSID/SSID). Pastikan kamu sudah login YouTube di browser sebelum mengekspor.</div>`;
  }
  const browser = (settings.ytdlp_cookies_browser || "");
  return `
    <div class="cookie-box">
      <div class="cookie-head">
        <div>
          <h3 style="margin:0 0 4px">Cookies untuk video terbatas usia</h3>
          <div>${status}</div>
          ${warn}
        </div>
        <div class="row" style="gap:8px">
          <button class="btn small" data-action="cookies-upload">Unggah cookies.txt</button>
          <button class="btn small ghost" data-action="cookies-paste">Tempel</button>
          ${st.configured ? `<button class="btn small ghost danger" data-action="cookies-clear">Hapus</button>` : ""}
        </div>
      </div>
      <input type="file" id="cookies-file" accept=".txt,.json,text/plain,application/json" hidden />
      <div id="cookies-paste-wrap" hidden style="margin-top:10px">
        <textarea class="input mono tiny" id="cookies-text" rows="5" spellcheck="false"
          placeholder="# Netscape HTTP Cookie File&#10;.youtube.com	TRUE	/	TRUE	1799999999	SID	xxxx"></textarea>
        <div class="row" style="margin-top:8px">
          <button class="btn small primary" data-action="cookies-save-text">Simpan cookies</button>
          <span class="tiny dim">Tempel isi cookies.txt atau JSON dari ekstensi.</span>
        </div>
      </div>
      <div class="tiny dim" style="margin-top:10px;line-height:1.7">
        <b>Video "Sign in to confirm your age"</b> butuh cookies dari akun yang sudah login (dan berusia 18+).
        Langkah: login YouTube di browser → pasang ekstensi <b>“Get cookies.txt LOCALLY”</b> →
        ekspor <span class="mono">youtube.com</span> sebagai cookies.txt → unggah di sini.
        ${browser ? `Sekarang Clipper juga membaca cookies langsung dari browser <b>${esc(browser)}</b>.` : ""}
        <br />Cookies disimpan lokal di <span class="mono">data/cookies.txt</span> (tidak dikirim ke mana pun).
      </div>
    </div>`;
}


async function renderSettings() {
  const view = $("#view");
  const [settings, health, viralConfig, editorMeta, cookies, models] = await Promise.all([
    api("/api/settings"),
    api("/api/health"),
    api("/api/discover/config").catch(() => null),
    api("/api/editor/meta").catch(() => null),
    api("/api/settings/cookies").catch(() => null),
    api("/api/analyze/models").catch(() => null),
  ]);
  state.settings = settings;
  state.cookies = cookies;
  if (viralConfig) state.viral.config = viralConfig;
  if (editorMeta) state.editorMeta = editorMeta;
  const s = settings;
  const raw = health.data || {};
  const pinfo = health.paths || {};
  const data = {
    dir: raw.data_dir || "",
    env: !!raw.env_override,
    uploads: raw.uploads || 0,
    clips: raw.clips || 0,
    models: raw.models || 0,
    stored: pinfo.stored || 0,
    broken: pinfo.broken || 0,
    ok: !pinfo.broken,
  };

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Pengaturan</h1>
        <p class="sub">Semua proses jalan lokal. Perubahan langsung dipakai untuk clip berikutnya.</p>
      </div>
      <span class="tag ${health.whisper ? "done" : "err"}">${health.whisper ? "Whisper siap" : "Whisper belum ada"}</span>
    </div>

    <div class="card">
      <div class="card-title">
        <h2>Folder data</h2>
        <span class="tag ${data.ok ? "done" : "err"}">${data.ok ? "terbaca" : "perlu diperbaiki"}</span>
      </div>
      <div class="kv-list">
        <div class="kv"><span>Lokasi data</span><b class="mono">${esc(data.dir || "-")}</b></div>
        <div class="kv"><span>Sumber lokasi</span><b>${data.env ? "CLIPPER_DATA_DIR" : "folder Clipper/data"}</b></div>
        <div class="kv"><span>Isi folder</span><b>${data.uploads} upload · ${data.clips} clip · ${data.models} model</b></div>
        <div class="kv"><span>Path di database</span><b>${data.stored ? `${data.stored - data.broken}/${data.stored} file ketemu` : "belum ada data"}</b></div>
      </div>
      ${
        data.broken
          ? `<p class="hint" style="margin-top:12px">
               ${data.broken} path di database masih menunjuk folder lama (mis. setelah pindah C: ke D:).
               File-nya biasanya sudah ikut tersalin — klik <b>Perbaiki path</b> agar Clipper menemukannya.
             </p>
             <button class="btn ghost" data-action="fix-paths">Perbaiki path</button>`
          : `<p class="hint" style="margin-top:12px">
               Clipper membaca semua media dari folder ini. Kalau folder data ada di tempat lain,
               jalankan <span class="mono">run.bat --data-dir D:\Clipper\data</span>.
             </p>`
      }
    </div>

    <div class="card">
      <div class="card-title">
        <h2>Upload TikTok</h2>
        <span class="tag ${health.tiktok ? (health.tiktok_login ? "done" : "run") : ""}">
          ${health.tiktok_login ? "siap upload" : health.tiktok ? "belum login" : "belum dipasang"}
        </span>
      </div>
      <div class="row" style="gap:22px;flex-wrap:wrap">
        <label class="switch">
          <input type="checkbox" data-setting="tt_enabled" ${s.tt_enabled ? "checked" : ""} />
          <span class="track"></span>
          <span>Aktifkan tombol TikTok</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="tt_auto_post" ${s.tt_auto_post ? "checked" : ""} />
          <span class="track"></span>
          <span>Tekan Post otomatis</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="tt_auto_upload" ${s.tt_auto_upload ? "checked" : ""} />
          <span class="track"></span>
          <span>Upload TikTok setelah YouTube</span>
        </label>
      </div>
      <p class="hint" style="margin-top:12px">
        Upload TikTok memakai browser di komputer ini — gratis, tanpa API.
        Visibilitas & hashtag diatur di halaman <a href="#/tiktok">TikTok</a>.
      </p>
    </div>

    <div class="card">
      <div class="card-title"><h2>Analisis & transkripsi</h2><span class="tiny dim">gratis, offline setelah model terunduh</span></div>
      <div class="grid-3">
        <div class="field">
          <label>Model Whisper</label>
          <select class="select" data-setting="whisper_model">
            ${["tiny", "base", "small", "medium", "large-v3"]
              .map((m) => `<option value="${m}" ${s.whisper_model === m ? "selected" : ""}>${m}${m === "small" ? " (seimbang)" : m === "large-v3" ? " (paling akurat)" : ""}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Bahasa audio</label>
          <select class="select" data-setting="language">
            ${[
              ["auto", "Deteksi otomatis"],
              ["id", "Indonesia"],
              ["en", "Inggris"],
              ["ms", "Melayu"],
              ["ja", "Jepang"],
              ["ko", "Korea"],
              ["zh", "Mandarin"],
              ["ar", "Arab"],
              ["es", "Spanyol"],
            ]
              .map(([v, l]) => `<option value="${v}" ${s.language === v ? "selected" : ""}>${l}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Perangkat</label>
          <select class="select" data-setting="whisper_device">
            <option value="auto" ${s.whisper_device === "auto" ? "selected" : ""}>Otomatis</option>
            <option value="cpu" ${s.whisper_device === "cpu" ? "selected" : ""}>CPU</option>
            <option value="cuda" ${s.whisper_device === "cuda" ? "selected" : ""}>GPU (CUDA)</option>
          </select>
        </div>
        <div class="field">
          <label>Maks. jumlah clip per video</label>
          <input class="input" type="number" min="1" max="20" data-setting="target_clips" value="${s.target_clips}" />
        </div>
        <div class="field">
          <label>Skor minimum momen (0–100)</label>
          <input class="input" type="number" min="0" max="100" step="5" data-setting="min_clip_score" value="${s.min_clip_score ?? 55}" />
          <span class="tiny dim">0 = nonaktif</span>
        </div>
        <div class="field">
          <label>Durasi minimum (detik)</label>
          <input class="input" type="number" min="60" max="180" step="5" data-setting="min_clip_seconds" value="${s.min_clip_seconds}" />
        </div>
        <div class="field">
          <label>Durasi maksimum (detik)</label>
          <input class="input" type="number" min="60" max="180" step="5" data-setting="max_clip_seconds" value="${s.max_clip_seconds}" />
        </div>
      </div>
      <p class="hint" style="margin-top:12px">
        Jumlah clip adalah batas maksimum. Skor minimum menyaring kandidat bertranskrip memakai skor lokal
        atau gabungan AI + lokal; kalau tidak ada transkrip, fallback audio tetap jalan karena skalanya berbeda.
      </p>
      <label class="switch" style="margin-top:14px">
        <input type="checkbox" data-setting="prefer_whisper" ${s.prefer_whisper ? "checked" : ""} />
        <span class="track"></span>
        <span class="tiny">Selalu pakai Whisper (walau video sudah punya subtitle) — lebih akurat, lebih lambat</span>
      </label>
      <p class="hint" style="margin-top:12px">
        Kalau video punya subtitle, Clipper langsung memakainya (cepat, tanpa unduh model).
        <b>Library</b> Whisper sudah ikut terpasang bersama Clipper; <b>model</b> bahasa diunduh
        terpisah (sekali, butuh internet) lalu transkripsi jalan 100% offline dari
        <span class="mono">models/</span>.
      </p>
      <div id="whisper-models" style="margin-top:6px">${whisperModelsHtml(models)}</div>
    </div>

    <div class="card">
      <div class="card-title"><h2>Tampilan video & caption</h2></div>
      <div class="grid-3">
        <div class="field">
          <label>Preset subtitle viral</label>
          <select class="select" id="default-caption-style" data-setting="caption_style">
            ${((state.editorMeta && state.editorMeta.caption_styles) || [])
              .map((style) => `<option value="${esc(style.id)}" ${s.caption_style === style.id ? "selected" : ""}>${esc(style.label)}</option>`)
              .join("")}
          </select>
          <button class="btn small ghost" style="margin-top:8px" data-action="save-caption-default">⭐ Jadikan Default Style</button>
        </div>
        <div class="field">
          <label>Gaya video</label>
          <select class="select" data-setting="layout">
            <option value="fit" ${s.layout === "fit" ? "selected" : ""}>Otomatis / Blur background</option>
            <option value="crop" ${s.layout === "crop" ? "selected" : ""}>Crop penuh 9:16 (fokus pembicara)</option>
            <option value="gameplay" ${s.layout === "gameplay" ? "selected" : ""}>Gameplay (atas game, bawah host)</option>
            <option value="split" ${s.layout === "split" ? "selected" : ""}>Split 2 Pembicara</option>
          </select>
        </div>
        <div class="field">
          <label>FPS</label>
          <select class="select" data-setting="fps">
            ${[24, 25, 30, 60].map((f) => `<option value="${f}" ${Number(s.fps) === f ? "selected" : ""}>${f} fps</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label>Kualitas (CRF: kecil = bagus)</label>
          <input class="input" type="number" min="16" max="30" data-setting="crf" value="${s.crf}" />
        </div>
        <div class="field">
          <label>Kata per baris caption</label>
          <select class="select" data-setting="caption_words">
            ${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${Number(s.caption_words) === n ? "selected" : ""}>${n} kata</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label>Warna teks</label>
          <input class="input" type="color" data-setting="caption_color" value="${esc(s.caption_color)}" style="padding:4px;height:42px" />
        </div>
        <div class="field">
          <label>Warna highlight</label>
          <input class="input" type="color" data-setting="caption_highlight" value="${esc(s.caption_highlight)}" style="padding:4px;height:42px" />
        </div>
        <div class="field">
          <label>Font caption</label>
          <input class="input" data-setting="caption_font" value="${esc(s.caption_font)}" />
        </div>
      </div>
      <div class="row" style="margin-top:14px;gap:22px">
        <label class="switch">
          <input type="checkbox" data-setting="captions" ${s.captions ? "checked" : ""} />
          <span class="track"></span><span>Caption karaoke</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="caption_uppercase" ${s.caption_uppercase ? "checked" : ""} />
          <span class="track"></span><span>HURUF BESAR</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="auto_framing" ${s.auto_framing ? "checked" : ""} />
          <span class="track"></span>
          <span>Deteksi otomatis (Gameplay: atas game + bawah host · Podcast: ikuti pembicara)</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="hook_overlay" ${s.hook_overlay ? "checked" : ""} />
          <span class="track"></span><span>Hook di video untuk clip manual</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="ai_hook_overlay" ${s.ai_hook_overlay !== false ? "checked" : ""} />
          <span class="track"></span><span>Hook otomatis di video clip AI</span>
        </label>
        <label class="switch">
          <input type="checkbox" data-setting="normalize_audio" ${s.normalize_audio ? "checked" : ""} />
          <span class="track"></span><span>Normalisasi audio</span>
        </label>
      </div>
      <div class="grid-3" style="margin-top:14px">
        <div class="field">
          <label>Gaya hook di dalam video</label>
          <select class="select" data-setting="hook_style">
            ${((state.editorMeta && state.editorMeta.hook_styles) || []).map(
              (st) => `<option value="${esc(st.id)}" ${s.hook_style === st.id ? "selected" : ""}>${esc(st.label)}</option>`
            ).join("") || '<option value="highlight">Sorot kata</option>'}
          </select>
          <div class="tiny dim">Kapsul · Sorot kata · Ketik. Semua memakai kata yang diucapkan, per kata sinkron.</div>
        </div>
        <div class="field">
          <label>Lama hook tampil (detik)</label>
          <input class="input" type="number" min="1" max="10" step="0.5" data-setting="hook_seconds" value="${Number(s.hook_seconds || 4.5)}" />
        </div>
        <div class="field">
          <label>Maksimal kata di hook</label>
          <input class="input" type="number" min="4" max="20" step="1" data-setting="hook_words" value="${Number(s.hook_words || 12)}" />
        </div>
      </div>
      <p class="hint" style="margin-top:12px">
        Judul/hook tetap dipakai sebagai caption & judul unggahan (di luar video). Kalau kamu
        menyalakan hook di dalam video, teksnya diambil dari <b>kata yang benar-benar diucapkan</b>
        di awal clip — bukan dari judul — supaya tidak pernah beda dengan suara. Kalau clip lama
        masih punya teks judul menempel di gambar, hapus sekali di sini:
      </p>
      <button class="btn small ghost" data-action="strip-hooks" style="margin-top:8px">
        Hapus teks judul dari semua clip lama
      </button>
      <div class="grid-3" style="margin-top:14px">
        <div class="field">
          <label>Resolusi export default</label>
          <select class="select" data-setting="export_height">
            ${[[1920, "1080p (Full HD)"], [2560, "1440p (2K)"], [3840, "4K (2160×3840)"]]
              .map(([v, l]) => `<option value="${v}" ${Number(s.export_height) === v ? "selected" : ""}>${l}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Template editor default</label>
          <select class="select" data-setting="default_template">
            <option value="">Ikut gaya global di atas</option>
            ${(state.editorMeta && state.editorMeta.templates ? state.editorMeta.templates : [])
              .map((t) => `<option value="${t.id}" ${s.default_template === t.id ? "selected" : ""}>${esc(t.name)}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Upscale</label>
          <label class="switch" style="margin-top:6px">
            <input type="checkbox" data-setting="export_sharpen" ${s.export_sharpen ? "checked" : ""} />
            <span class="track"></span><span class="tiny">Pertajam (unsharp) saat upscale</span>
          </label>
        </div>
      </div>
      <p class="hint" style="margin-top:12px">
        Font harus tersedia di sistem untuk hasil terbaik. Install "Inter" (gratis) atau pakai
        <span class="mono">Arial</span> / <span class="mono">DejaVu Sans</span>.
      </p>
    </div>

    <div class="card">
      <div class="card-title"><h2>AI lokal (opsional)</h2><span class="tag ${health && s.llm_enabled ? "run" : ""}">Ollama</span></div>
      <p class="hint" style="margin-top:0">
        Kalau punya <a href="https://ollama.com" target="_blank" rel="noopener">Ollama</a> jalan lokal, judul & hook bisa dibuat AI.
        Tanpa ini pun Clipper tetap jalan (pakai scoring heuristik).
      </p>
      <div class="grid-3" style="margin-top:12px">
        <div class="field">
          <label>URL Ollama</label>
          <input class="input" data-setting="llm_url" value="${esc(s.llm_url)}" />
        </div>
        <div class="field">
          <label>Model</label>
          <input class="input" data-setting="llm_model" value="${esc(s.llm_model)}" />
        </div>
        <div class="field">
          <label>Aktifkan</label>
          <label class="switch" style="margin-top:6px">
            <input type="checkbox" data-setting="llm_enabled" ${s.llm_enabled ? "checked" : ""} />
            <span class="track"></span><span>Pakai LLM untuk judul</span>
          </label>
        </div>
      </div>
    </div>

    <div class="card gemini-settings-card">
      <div class="card-title">
        <h2>Google Gemini · AI Studio</h2>
        <span class="tag ${s.gemini_api_key_configured ? "done" : ""}" id="gemini-key-status">${s.gemini_api_key_configured ? "API key tersimpan" : "API key belum diatur"}</span>
      </div>
      <p class="hint" style="margin-top:0">
        Opsional: Gemini membantu menyaring momen viral. Buat key dari Google AI Studio lalu tempel di sini.
        Key disimpan lokal dan tidak pernah ditampilkan kembali oleh API.
      </p>
      <div class="grid-3">
        <div class="field">
          <label>Model Gemini</label>
          <select class="select" data-setting="gemini_model">
            ${["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"]
              .map((model) => `<option value="${model}" ${s.gemini_model === model ? "selected" : ""}>${model}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Google AI Studio API Key</label>
          <input class="input mono" id="gemini-api-key" type="password" autocomplete="new-password"
            placeholder="${s.gemini_api_key_configured ? "Key tersimpan · tempel untuk mengganti" : "Tempel API key AI Studio"}" spellcheck="false" />
        </div>
        <div class="field">
          <label>Aktifkan Gemini</label>
          <label class="switch" style="margin-top:6px">
            <input type="checkbox" data-setting="gemini_enabled" ${s.gemini_enabled ? "checked" : ""} />
            <span class="track"></span><span>Refine skor viral dengan Gemini</span>
          </label>
        </div>
      </div>
      <div class="row" style="margin-top:12px">
        <button class="btn small primary" data-action="gemini-key-save">Simpan API Key</button>
        <button class="btn small ghost" data-action="gemini-key-clear" ${s.gemini_api_key_configured ? "" : "disabled"}>Hapus API Key</button>
        <span class="tiny dim">Tanpa key, Clipper tetap memakai Ollama / heuristik lokal.</span>
      </div>
    </div>

    <div class="card">
      <div class="card-title"><h2>Pencarian video viral</h2><span class="tiny dim">tab 🔥 Viral</span></div>
      <p class="hint" style="margin-top:0">
        Dipakai untuk menyarankan video yang sedang ramai. Kalau API resmi aktif (login YouTube atau API key),
        data views/engagement paling akurat; kalau tidak, Clipper memakai yt-dlp tanpa login.
      </p>
      <div class="grid-3" style="margin-top:12px">
        <div class="field">
          <label>Region default</label>
          <select class="select" data-setting="discover_region">
            ${(state.viral.config && state.viral.config.regions ? state.viral.config.regions : [{ code: "ID", label: "Indonesia" }])
              .map((r) => `<option value="${esc(r.code)}" ${s.discover_region === r.code ? "selected" : ""}>${esc(r.label)}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Rentang waktu (hari)</label>
          <input class="input" type="number" min="1" max="365" data-setting="discover_days" value="${s.discover_days}" />
        </div>
        <div class="field">
          <label>Minimal views</label>
          <input class="input" type="number" min="0" step="1000" data-setting="discover_min_views" value="${s.discover_min_views}" />
        </div>
        <div class="field">
          <label>Durasi minimum (detik, 0 = semua)</label>
          <input class="input" type="number" min="0" data-setting="discover_min_duration" value="${s.discover_min_duration}" />
        </div>
        <div class="field">
          <label>Durasi maksimum (0 = tanpa batas)</label>
          <input class="input" type="number" min="0" data-setting="discover_max_duration" value="${s.discover_max_duration}" />
        </div>
        <div class="field">
          <label>Jumlah hasil</label>
          <input class="input" type="number" min="4" max="60" data-setting="discover_limit" value="${s.discover_limit}" />
        </div>
      </div>
      <div class="field" style="margin-top:12px">
        <label>Kata kunci default (pisahkan dengan koma)</label>
        <input class="input" data-setting="discover_queries" value="${esc(s.discover_queries)}" />
      </div>
      <div class="grid-2" style="margin-top:12px">
        <div class="field">
          <label>YouTube API key (opsional, gratis)</label>
          <input class="input mono" data-setting="discover_api_key" placeholder="AIza…" value="${esc(s.discover_api_key || "")}" spellcheck="false" />
          <span class="hint">Biar pencarian viral jalan tanpa login YouTube. Buat di Google Cloud Console → Credentials → API key.</span>
        </div>
        <div class="field">
          <label>Mode</label>
          <label class="switch" style="margin-top:6px">
            <input type="checkbox" data-setting="discover_use_api" ${s.discover_use_api ? "checked" : ""} />
            <span class="track"></span><span class="tiny">Pakai API resmi kalau tersedia (akurat, kuota 10.000/hari)</span>
          </label>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title"><h2>Ambil video dari link</h2><span class="tiny dim">yt-dlp</span></div>
      <div class="grid-2">
        <div class="field">
          <label>Cookies browser (untuk video private / perlu login)</label>
          <select class="select" data-setting="ytdlp_cookies_browser">
            ${[
              ["", "Tidak pakai cookies"],
              ["chrome", "Chrome"],
              ["firefox", "Firefox"],
              ["edge", "Edge"],
              ["brave", "Brave"],
              ["safari", "Safari"],
            ]
              .map(([v, l]) => `<option value="${v}" ${s.ytdlp_cookies_browser === v ? "selected" : ""}>${l}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Proxy (opsional)</label>
          <input class="input" data-setting="ytdlp_proxy" placeholder="http://127.0.0.1:8080" value="${esc(s.ytdlp_proxy)}" />
        </div>
        <div class="field">
          <label>Client YouTube</label>
          <select class="select" data-setting="ytdlp_player_client">
            ${[
              ["auto", "Auto — coba default, lalu TV kalau dibatasi umur"],
              ["default", "Default (web)"],
              ["tv", "TV (sering lolos batas umur)"],
            ]
              .map(([v, l]) => `<option value="${v}" ${(s.ytdlp_player_client || "auto") === v ? "selected" : ""}>${l}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label>Format unduhan</label>
          <select class="select" data-setting="ytdlp_format">
            ${[
              ["video1080", "Video maks 1080p (disarankan)"],
              ["video720", "Video maks 720p (hemat kuota)"],
              ["best", "Best — tanpa batas resolusi"],
            ]
              .map(([v, l]) => `<option value="${v}" ${(s.ytdlp_format || "video1080") === v ? "selected" : ""}>${l}</option>`)
              .join("")}
          </select>
          <div class="tiny dim" style="margin-top:6px">
            Semua pilihan selalu mengunduh track video + audio. Kalau hasilnya hanya suara,
            coba "Best".
          </div>
        </div>
      </div>

      ${cookiesCard(state.cookies, s)}
    </div>

    <div class="card">
      <div class="card-title"><h2>Diagnostik</h2><span class="tag ${health.ffmpeg ? "done" : "err"}">${health.ffmpeg ? "sehat" : "ffmpeg hilang"}</span></div>
      <div class="grid-3">
        <div class="stat"><span class="v">${health.ffmpeg ? "✓" : "✗"}</span><span class="k">ffmpeg</span></div>
        <div class="stat"><span class="v">${health.whisper ? "✓" : "✗"}</span><span class="k">faster-whisper</span></div>
        <div class="stat"><span class="v">${health.ytdlp ? esc(health.ytdlp_version) : "✗"}</span><span class="k">yt-dlp</span></div>
        <div class="stat"><span class="v">${health.ytdlp_runtime_ready ? "✓" : "✗"}</span><span class="k">EJS + Deno</span></div>
        ${health.ytdlp_outdated ? `<div class="tiny" style="color:#fbbf24;grid-column:1/-1;line-height:1.7">
          yt-dlp ${esc(health.ytdlp_version || "tidak tersedia")} perlu diperbarui. YouTube sering mengubah halamannya,
          sehingga unduhan bisa gagal dengan pesan seperti “The page needs to be reloaded”.
          Perbarui dengan <span class="mono">python -m pip install -U &quot;yt-dlp[default,deno]&gt;=2026.10.21&quot;</span>
          (Windows: <span class="mono">.venv\\Scripts\\python -m pip install -U &quot;yt-dlp[default,deno]&gt;=2026.10.21&quot;</span>).
          run.bat / run.sh memeriksa dan memperbarui runtime YouTube kalau diperlukan.
        </div>` : ""}
        ${health.ytdlp && !health.ytdlp_runtime_ready ? `<div class="tiny" style="color:#fbbf24;grid-column:1/-1;line-height:1.7">
          Runtime JS untuk extractor YouTube belum lengkap (butuh yt-dlp-ejs + Deno).
          Jalankan <span class="mono">run.bat</span> / <span class="mono">run.sh</span> untuk memasangnya otomatis.
        </div>` : ""}
        ${health.ffmpeg && !health.ffmpeg_ytdlp ? `<div class="tiny" style="color:#fbbf24;grid-column:1/-1;line-height:1.7">
          yt-dlp tidak tahu lokasi ffmpeg, jadi unduhan video+audio bisa gagal dengan pesan
          “ffmpeg is not installed”. Perbaiki dengan:
          <span class="mono">pip install -U imageio-ffmpeg</span> lalu restart Clipper.
        </div>` : ""}
        <div class="stat"><span class="v">${health.cpu}</span><span class="k">core CPU</span></div>
        <div class="stat"><span class="v">${health.youtube ? "✓" : "—"}</span><span class="k">youtube</span></div>
      </div>
      <p class="hint mono" style="margin-top:12px;word-break:break-all">ffmpeg: ${esc(health.ffmpeg_path || "tidak ditemukan")}</p>
      <p class="hint">Kalau ada yang ✗, jalankan <span class="mono">pip install -r requirements.txt</span> lalu restart Clipper.</p>
    </div>
  `;

  bindSettingInputs();
  if (models && models.download && models.download.running) {
    startPolling(async () => {
      try {
        const fresh = await api("/api/analyze/models");
        const box = $("#whisper-models");
        if (box) box.innerHTML = whisperModelsHtml(fresh);
        if (!fresh.download.running) {
          stopPolling();
          loadHealth();
        }
      } catch (err) {}
    }, 2000);
  }
}

async function handleViralAction(e, action, id, target) {
  if (action === "viral-clip") {
    e.preventDefault();
    await viralMakeClip(id, target);
  } else if (action === "viral-clip-batch") {
    const ids = Array.from(state.viral.selected);
    if (!ids.length) return;
    target.dataset.label = target.textContent.trim();
    target.disabled = true;
    target.innerHTML = `<span class="spinner"></span> Memproses…`;
    try {
      const res = await api("/api/discover/clip-batch", { method: "POST", body: { ids } });
      toast(res.count + " video masuk antrean clip", "ok");
      state.viral.selected.clear();
      if (res.jobs && res.jobs.length === 1) location.hash = "#/project/" + res.jobs[0];
      else location.hash = "#/projects";
    } catch (err) {
      toast(err.message, "bad");
      target.disabled = false;
      target.innerHTML = "Buat clip terpilih";
    }
  } else if (action === "viral-trending") {
    e.preventDefault();
    await fetchViralTrending();
  } else if (action === "viral-preset") {
    e.preventDefault();
    const q = target.dataset.query || "";
    const input = $("#viral-q");
    if (input) input.value = q;
    state.viral.query = q;
    await runViralSearch();
  } else if (action === "viral-select") {
    // jangan preventDefault: state checkbox diurus browser
    const discoveryId = target.dataset.id;
    if (target.checked) state.viral.selected.add(discoveryId);
    else state.viral.selected.delete(discoveryId);
    const card = target.closest(".viral-card");
    if (card) card.classList.toggle("selected", target.checked);
    const batchBtn = document.querySelector('[data-action="viral-clip-batch"]');
    if (batchBtn) {
      const count = state.viral.selected.size;
      batchBtn.disabled = count === 0;
      batchBtn.textContent = count ? `Buat clip terpilih (${count})` : "Buat clip terpilih";
    }
  } else if (action === "viral-open") {
    e.preventDefault();
    const url = target.dataset.url;
    if (url) window.open(url, "_blank", "noopener");
  } else if (action === "viral-clear") {
    e.preventDefault();
    if (!confirm("Hapus daftar video viral yang tersimpan?")) return;
    await api("/api/discover", { method: "DELETE" });
    state.viral.items = [];
    state.viral.selected.clear();
    await renderViral();
    toast("Daftar viral dibersihkan", "ok");
  }
}

/* ------------------------------------------------------------------ */
/* aksi global                                                        */
/* ------------------------------------------------------------------ */
document.addEventListener("click", async (e) => {
  const filterTarget = e.target.closest("[data-clip-filter]");
  if (filterTarget) {
    e.preventDefault();
    if (state.clipView) state.clipView.filter = filterTarget.dataset.clipFilter || "all";
    updateProjectClipView();
    return;
  }
  const zipLink = e.target.closest("#clip-zip-download");
  if (zipLink && zipLink.getAttribute("aria-disabled") === "true") {
    e.preventDefault();
    return;
  }
  const target = e.target.closest("[data-action]");
  if (!target) {
    if (e.target.classList && e.target.classList.contains("modal-back")) closeModal();
    return;
  }
  const action = target.dataset.action;
  const id = target.dataset.id;

  if (action.startsWith("viral-")) {
    await handleViralAction(e, action, id, target);
    return;
  }

  try {
    if (action === "clip-cover-hd") {
      const clip = state.editing;
      const video = $("#preview");
      const hasFile = Boolean(clip && clip.has_file);
      let timestamp = Number(video && video.currentTime) || 0;
      if (!hasFile && clip && timestamp < Number(clip.start || 0)) timestamp = Number(clip.start || 0);
      const query = `t=${encodeURIComponent(timestamp.toFixed(3))}${hasFile ? "" : "&original=1"}`;
      await saveCoverBlob(`/api/clips/${encodeURIComponent(id)}/cover?${query}`, `${id}_cover.png`);
      toast("Cover HD 1080×1920 diunduh", "ok");
      return;
    } else if (action === "copy-all-meta") {
      await copyAllClipMeta();
      return;
    } else if (action === "save-caption-default") {
      const select = $("#default-caption-style");
      if (!select) return;
      if (await saveSettings(captionPresetSettings(select.value))) toast("Preset subtitle disimpan sebagai default", "ok");
      return;
    } else if (action === "gemini-key-save") {
      const input = $("#gemini-api-key");
      const key = input && input.value.trim();
      if (!key) {
        toast("Tempel API key terlebih dahulu", "warn");
        return;
      }
      if (await saveSettings({ gemini_api_key: key })) {
        input.value = "";
        input.placeholder = "Key tersimpan · tempel untuk mengganti";
        toast("Gemini API key disimpan lokal", "ok");
        await renderSettings();
      }
      return;
    } else if (action === "gemini-key-clear") {
      if (!confirm("Hapus Google Gemini API key yang tersimpan?")) return;
      if (await saveSettings({ gemini_api_key: "" })) {
        const input = $("#gemini-api-key");
        if (input) input.value = "";
        toast("Gemini API key dihapus", "ok");
        await renderSettings();
      }
      return;
    } else if (action === "select-visible-clips") {
      const visible = visibleModeClips();
      const allSelected = visible.length > 0 && visible.every((clip) => state.clipView.selected.has(clip.id));
      visible.forEach((clip) => {
        if (allSelected) state.clipView.selected.delete(clip.id);
        else state.clipView.selected.add(clip.id);
      });
      updateProjectClipView();
      return;
    } else if (action === "clear-clip-selection") {
      state.clipView.selected.clear();
      updateProjectClipView();
      return;
    } else if (action === "toggle-star") {
      const clip = (state.job && state.job.clips || []).find((item) => item.id === id);
      if (!clip) return;
      const nextStarred = !clipIsStarred(clip);
      await api("/api/clips/" + encodeURIComponent(id), {
        method: "PATCH",
        body: { starred: nextStarred },
      });
      await renderProject(clip.job_id);
      toast(nextStarred ? "Clip ditandai prioritas" : "Prioritas clip dihapus", "ok");
      return;
    } else if (action === "batch-star" || action === "batch-approve") {
      const jobId = state.job && state.job.id;
      const ids = visibleModeClips().filter((clip) => state.clipView.selected.has(clip.id)).map((clip) => clip.id);
      if (!jobId || !ids.length) {
        toast("Pilih minimal satu clip yang terlihat", "warn");
        return;
      }
      const res = await api(`/api/jobs/${encodeURIComponent(jobId)}/clips/batch-meta`, {
        method: "POST",
        body: { ids, action: action === "batch-star" ? "star" : "approve" },
      });
      toast(action === "batch-star" ? `${res.updated} clip ditandai prioritas` : `${res.updated} clip disetujui`, "ok");
      await renderProject(jobId);
      return;
    } else if (action === "open-job") {
      e.preventDefault();
      location.hash = projectRouteHash(id);
    } else if (action === "choose-mode-ai") {
      e.preventDefault();
      const jobId = id || (state.job && state.job.id);
      if (!jobId) return;
      const btn = target.classList.contains("mode-cta-btn") ? target : target.querySelector(".mode-cta-btn");
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner"></span> Menyiapkan AI…`;
      }
      const res = await api("/api/jobs/" + encodeURIComponent(jobId) + "/start-ai", {
        method: "POST",
        body: { force: false },
      });
      setProjectMode(jobId, "ai");
      closeModal();
      if (res.already_exists) {
        toast(`Membuka ${res.ai_clip_count} clip hasil Render Hook AI yang tersimpan`, "ok");
      } else {
        toast("Memulai proses Render Hook AI Otomatis…", "ok");
      }
      if (state.route === "project" && state.param === jobId) {
        await renderProject(jobId);
      } else {
        location.hash = "#/project/" + jobId + "?mode=ai";
      }
    } else if (action === "start-ai-rerun") {
      e.preventDefault();
      const jobId = id || (state.job && state.job.id);
      if (!jobId) return;
      const hasAi = (state.clips || []).some((c) => !isClipManual(c));
      if (hasAi && !confirm("Analisa ulang akan memperbarui daftar clip Hook AI (clip Edit Manual tidak akan dihapus). Lanjutkan?")) {
        return;
      }
      await api("/api/jobs/" + encodeURIComponent(jobId) + "/start-ai", {
        method: "POST",
        body: { force: true },
      });
      setProjectMode(jobId, "ai");
      toast("Memulai analisa ulang Render Hook AI…", "ok");
      await renderProject(jobId);
    } else if (action === "choose-mode-manual" || action === "open-manual-editor-direct" || action === "create-manual-clip-open") {
      e.preventDefault();
      const jobId = id || (state.job && state.job.id);
      if (!jobId) return;
      const createNew = action === "create-manual-clip-open";
      const forceEditor = action === "open-manual-editor-direct" || createNew;
      const btn = target.classList.contains("mode-cta-btn") ? target : target.querySelector(".mode-cta-btn");
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner"></span> Menyiapkan Editor Manual…`;
      }
      const res = await api("/api/jobs/" + encodeURIComponent(jobId) + "/start-manual", {
        method: "POST",
        body: { create_new: createNew },
      });
      setProjectMode(jobId, "manual");
      closeModal();
      const targetClipId = (res.clip && res.clip.id) || res.active_clip_id;
      if ((res.created || forceEditor) && targetClipId) {
        toast(createNew ? "Potongan manual baru dibuat — membuka Editor OpenCut" : "Membuka Full Video di Editor Manual (Gaya OpenCut)", "ok");
        location.hash = "#/editor/" + targetClipId;
      } else {
        toast(`Membuka ${res.manual_clip_count || 1} clip Edit Manual yang tersimpan (siap lanjut edit / upload)`, "ok");
        if (state.route === "project" && state.param === jobId) {
          await renderProject(jobId);
        } else {
          location.hash = "#/project/" + jobId + "?mode=manual";
        }
      }
    } else if (action === "switch-project-mode") {
      e.preventDefault();
      const jobId = id || (state.job && state.job.id);
      const nextMode = target.dataset.mode === "manual" ? "manual" : "ai";
      if (!jobId) return;
      setProjectMode(jobId, nextMode);
      location.hash = projectRouteHash(jobId);
    } else if (action === "new-job") {
      location.hash = "#/new";
    } else if (action === "edit") {
      e.preventDefault();
      location.hash = "#/editor/" + id;
    } else if (action === "quick-edit") {
      e.preventDefault();
      await openClipEditor(id);
    } else if (action === "close-modal") {
      closeModal();
    } else if (action === "preview-clip") {
      const video = $("#preview");
      const start = Number($("#edit-start").value) || 0;
      const dur = Number($("#edit-dur").value) || 30;
      state.editing._rangeEnd = start + dur;
      video.currentTime = Math.max(0, start);
      video.play().catch(() => {});
    } else if (action === "cancel-job") {
      target.disabled = true;
      target.textContent = "Membatalkan…";
      try {
        const res = await api(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" });
        if (res.cancel_requested) {
          toast("Pembatalan persiapan video diminta", "ok");
        } else {
          toast(res.state === "finishing" ? "Persiapan hampir selesai; pembatalan sudah tidak tersedia." : "Proses sudah berhenti.", "warn");
          if (res.state === "finishing") target.textContent = "Hampir selesai…";
          else target.disabled = false;
        }
      } catch (err) {
        target.disabled = false;
        target.textContent = "Batalkan persiapan";
        throw err;
      }
    } else if (action === "cancel-render") {
      target.disabled = true;
      target.textContent = "Membatalkan…";
      try {
        const res = await api(`/api/clips/${encodeURIComponent(id)}/cancel`, { method: "POST" });
        if (res.cancel_requested) {
          toast("Pembatalan render diminta", "ok");
        } else {
          toast(res.state === "finishing" ? "Render hampir selesai; pembatalan sudah tidak tersedia." : "Render sudah berhenti.", "warn");
          if (res.state === "finishing") target.textContent = "Hampir selesai…";
          else target.disabled = false;
        }
      } catch (err) {
        target.disabled = false;
        target.textContent = "Batalkan render";
        throw err;
      }
    } else if (action === "render") {
      target.dataset.label = target.textContent.trim();
      target.disabled = true;
      target.innerHTML = `<span class="spinner"></span>`;
      const res = await api("/api/clips/" + id + "/render", { method: "POST" });
      toast(res.queued ? "Render masuk antrean" : "Render clip ini sudah berjalan", "ok");
      if (state.route === "project") await renderProject(state.param);
    } else if (action === "upload") {
      target.dataset.label = target.textContent.trim();
      target.disabled = true;
      target.innerHTML = `<span class="spinner"></span>`;
      await api("/api/clips/" + id + "/upload", { method: "POST", body: {} });
      toast("Upload ke YouTube dimulai", "ok");
      closeModal();
      if (state.route === "project") renderProject(state.param);
    } else if (action === "delete-clip") {
      if (!confirm("Hapus clip ini? File hasil render juga dihapus.")) return;
      await api("/api/clips/" + id, { method: "DELETE" });
      toast("Clip dihapus", "ok");
      if (state.route === "project") renderProject(state.param);
    } else if (action === "delete-job") {
      if (!confirm("Hapus project ini beserta semua clip & file sumbernya?")) return;
      await api("/api/jobs/" + id, { method: "DELETE" });
      toast("Project dihapus", "ok");
      location.hash = "#/projects";
    } else if (action === "retry-job") {
      const res = await api("/api/jobs/" + id + "/retry", { method: "POST" });
      toast(res.stage === "prepare" ? "Mencoba menyiapkan ulang video…" : "Mencoba ulang analisis…", "ok");
      if (state.route === "new" && $("#modal-root")?.innerHTML) {
        await openProjectModeModal(id);
      } else {
        await renderProject(id);
      }
    } else if (action === "detect-speaker") {
      toast("Mendeteksi host / gameplay… (beberapa detik)", "ok");
      const res = await api("/api/clips/" + id + "/framing", { method: "POST" });
      const curClip = (state.clips || []).find((c) => c.id === id);
      if (curClip && curClip.has_file) {
        await api("/api/clips/" + id + "/render", { method: "POST" });
        toast((res.summary || "Analisa selesai") + " — merender ulang video…", "ok");
      } else {
        toast(res.summary || "Analisa selesai", res.framing && res.framing.ok ? "ok" : "warn");
      }
      if (state.job) await renderProject(state.job.id);
    } else if (action === "detect-all-speakers") {
      toast("Mendeteksi host / gameplay untuk semua clip…", "ok");
      const res = await api("/api/jobs/" + encodeURIComponent(state.job.id) + "/framing", { method: "POST" });
      await api("/api/jobs/" + encodeURIComponent(state.job.id) + "/render", {
        method: "POST",
        body: { only_dirty: true },
      });
      toast(`${res.detected} dari ${res.clips} clip terdeteksi — merender ulang otomatis…`, "ok");
      await renderProject(state.job.id);
    } else if (action === "refresh-hooks") {
      const res = await api("/api/jobs/" + encodeURIComponent(state.job.id) + "/hooks/refresh", { method: "POST" });
      toast(`${res.updated} dari ${res.clips} hook diperbarui`, "ok");
      await renderProject(state.job.id);
    } else if (action === "render-dirty") {
      const mode = (target && target.dataset && target.dataset.mode) || (state.job && state.projectMode[state.job.id]) || "";
      const res = await api("/api/jobs/" + state.job.id + "/render", {
        method: "POST",
        body: { only_dirty: true, mode },
      });
      toast(res.queued + " clip masuk antrean render ulang", "ok");
      await renderProject(state.job.id);
    } else if (action === "render-all") {
      const mode = (target && target.dataset && target.dataset.mode) || (state.job && state.projectMode[state.job.id]) || "";
      const res = await api("/api/jobs/" + state.job.id + "/render", { method: "POST", body: { mode } });
      toast(
        res.queued
          ? `${res.queued} clip masuk antrean render`
          : "Tidak ada clip baru yang bisa dijadwalkan untuk render",
        res.queued ? "ok" : "warn"
      );
      await renderProject(state.job.id);
    } else if (action === "whisper-download") {
      const model = target.dataset.model || "";
      await api("/api/analyze/models/download", { method: "POST", body: { model } });
      toast(`Mengunduh model ${model}…`, "ok");
      await renderSettings();
    } else if (action === "whisper-refresh") {
      await renderSettings();
    } else if (action === "strip-hooks") {
      if (!confirm("Hapus teks judul/hook dari dalam video untuk semua clip lama?")) return;
      const res = await api("/api/clips/strip-hooks", { method: "POST", body: {} });
      toast(
        res.clips ? `${res.clips} clip dibersihkan (${res.texts} teks dibuang)` : "Tidak ada teks judul di dalam video",
        "ok"
      );
    } else if (action === "tt-setup") {
      target.disabled = true;
      target.innerHTML = `<span class="spinner"></span> Memasang…`;
      await api("/api/tiktok/setup", { method: "POST", body: { browser: true } });
      toast("Memasang dukungan TikTok…", "ok");
      await renderTikTok();
    } else if (action === "tt-recheck") {
      const res = await api("/api/tiktok/recheck", { method: "POST" });
      toast(
        res && res.ready ? "Siap! Browser ditemukan." : "Masih belum siap — lihat detail teknis di kartu 1.",
        res && res.ready ? "ok" : "bad"
      );
      await renderTikTok();
    } else if (action === "tt-test-browser" || action === "tt-test-window") {
      const headless = action === "tt-test-browser";
      const box = $("#tt-test-result");
      if (box) box.innerHTML = `<div class="tiny dim" style="margin-top:10px"><span class="spinner"></span> ${headless ? "Menguji browser…" : "Membuka jendela uji (lihat layar)…"}</div>`;
      target.disabled = true;
      try {
        const res = await api("/api/tiktok/browser-test", { method: "POST", body: { headless } });
        if (box) box.innerHTML = ttTestResultHtml(res);
        toast(res.ok ? "Browser bisa dibuka" : "Browser gagal dibuka — lihat detailnya di bawah", res.ok ? "ok" : "bad");
        if (res.status) state.tiktok = res.status;
      } catch (err) {
        if (box) box.innerHTML = `<div class="tiny" style="color:#fca5a5;margin-top:10px">${esc(err.message)}</div>`;
      } finally {
        target.disabled = false;
      }
    } else if (action === "tt-pick-browser") {
      const label = (target && target.dataset ? target.dataset.label : "") || "";
      try {
        const res = await api("/api/tiktok/browser-pick", { method: "POST", body: { label } });
        if (res.status) state.tiktok = res.status;
        toast(`Browser utama: ${label}`, "ok");
        renderTikTok();
      } catch (err) {
        toast("Gagal menyimpan pilihan browser: " + err.message, "bad");
      }
    } else if (action === "tt-reclaim") {
      try {
        const res = await api("/api/tiktok/reclaim", { method: "POST" });
        if (res.status) state.tiktok = res.status;
        toast(
          res.ok
            ? `Profil bebas dipakai (${res.killed} proses browser ditutup) — coba login lagi`
            : "Masih ada proses browser yang memakai profil. Tutup semua jendela Edge/Chrome lalu ulangi.",
          res.ok ? "ok" : "bad"
        );
        renderTikTok();
      } catch (err) {
        toast("Gagal: " + err.message, "bad");
      }
    } else if (action === "tt-browser") {
      await api("/api/tiktok/browser", { method: "POST" });
      toast("Mengunduh browser (±130 MB)…", "ok");
      await renderTikTok();
    } else if (action === "tt-login") {
      try {
        const res = await api("/api/tiktok/login", { method: "POST" });
        const live = (res && res.login) || {};
        if (live.running) {
          toast("Jendela login dibuka — silakan login di jendela itu", "ok");
          startLoginWatch();
        } else {
          toast(
            (res && res.message) || "Jendela login tidak terbuka. Lihat pesan di bawah tombol.",
            "bad"
          );
        }
      } catch (err) {
        toast("Gagal membuka jendela login: " + err.message, "bad");
      }
      await renderTikTok();
    } else if (action === "tt-open-chrome") {
      try {
        const res = await api("/api/tiktok/open-chrome", { method: "POST" });
        if (res.already_open) {
          toast(res.message || "Chrome dengan profil Clipper sudah terbuka — pakai jendela itu.", "ok");
        } else {
          toast(
            `Chrome dibuka (pid ${res.pid}). Login di sana, TUTUP jendelanya, lalu klik "Cek login".`,
            "ok"
          );
        }
      } catch (err) {
        toast("Gagal membuka Chrome: " + err.message, "bad");
      }
    } else if (action === "tt-check-login") {
      toast("Memeriksa login…", "ok");
      try {
        const res = await api("/api/tiktok/check-login", { method: "POST" });
        if (res.logged_in) {
          toast("Login TikTok terdeteksi ✓ — siap upload", "ok");
        } else {
          // tampilkan alasan lengkap, bukan sepotong: ini yang bikin user bingung
          toast((res.reason || "Belum login.").slice(0, 400), "bad");
        }
        if (res.status) state.tiktok = res.status;
        await renderTikTok();
      } catch (err) {
        toast("Gagal memeriksa login: " + err.message, "bad");
      }
    } else if (action === "tt-fix-playwright") {
      toast("Memasang ulang greenlet + playwright… (bisa 1–3 menit)", "ok");
      state.ttFixSteps = [];
      try {
        const res = await api("/api/tiktok/fix-playwright", { method: "POST" });
        state.ttFixSteps = res.steps || [];
        toast(res.message || (res.ok ? "Selesai" : "Masih gagal"), res.ok ? "ok" : "bad");
        if (res.status) state.tiktok = res.status;
        await renderTikTok();
      } catch (err) {
        toast("Perbaikan gagal: " + err.message, "bad");
      }
    } else if (action === "tt-logout") {
      await api("/api/tiktok/logout", { method: "POST" });
      toast("Sesi TikTok dihapus", "ok");
      await renderTikTok();
    } else if (action === "tt-refresh") {
      await renderTikTok();
    } else if (action === "tt-enable") {
      await api("/api/settings", { method: "PATCH", body: { tt_enabled: true } });
      toast("Tombol TikTok dinyalakan", "ok");
      await renderTikTok();
    } else if (action === "use-hook") {
      const text = (target && target.dataset ? target.dataset.text : "") || "";
      if (!text) return;
      const box = $("#edit-hook");
      if (box) box.value = text;
      await api("/api/clips/" + id, { method: "PATCH", body: { hook: text } });
      toast("Hook dipakai: " + text.slice(0, 40), "ok");
    } else if (action === "hook-speech") {
      const text = (target && target.dataset ? target.dataset.text : "") || "";
      if (!text) {
        toast("Belum ada transkrip untuk clip ini", "bad");
        return;
      }
      await api("/api/clips/" + id, { method: "PATCH", body: { hook: text } });
      toast("Hook diganti dengan kata yang diucapkan", "ok");
      if (state.job) renderProject(state.job.id);
    } else if (action === "hook-from-speech-all") {
      const res = await api("/api/jobs/" + encodeURIComponent(state.job.id) + "/hooks/from-speech", {
        method: "POST",
      });
      toast(`${res.updated} dari ${res.clips} hook sekarang sama dengan ucapan`, "ok");
      renderProject(state.job.id);
    } else if (action === "hook-overlay" || action === "hook-remove") {
      const styleEl = $("#edit-hook-style");
      const style = styleEl ? styleEl.value : (state.settings && state.settings.hook_style) || "highlight";
      const body = action === "hook-remove" ? { enabled: false } : { style, source: "speech" };
      try {
        const res = await api("/api/clips/" + id + "/hook-overlay", { method: "POST", body });
        if (action === "hook-remove") {
          toast("Teks hook dihapus dari video", "ok");
        } else {
          const item = res.hook || {};
          const words = (item.words || []).length;
          toast(`Hook "${(item.text || "").slice(0, 34)}" terpasang (${style}, ${words} kata sinkron)`, "ok");
        }
        if (state.settings) state.settings.hook_style = style;
        if (state.job) renderProject(state.job.id);
      } catch (err) {
        toast("Gagal memasang hook: " + err.message, "bad");
      }
    } else if (action === "upload-tt") {
      await api("/api/clips/" + id + "/upload", { method: "POST", body: { target: "tiktok" } });
      toast("Masuk antrean upload TikTok — jendela browser akan terbuka", "ok");
      if (state.route === "tiktok") await renderTikTok();
      else if (state.job) renderProject(state.job.id);
    } else if (action === "upload-all-tt") {
      const mode = (target && target.dataset && target.dataset.mode) || (state.job && state.projectMode[state.job.id]) || "";
      const res = await api("/api/clips/upload-all", { method: "POST", body: { job_id: state.job.id, target: "tiktok", mode } });
      toast(res.queued + " clip masuk antrean TikTok", "ok");
      renderProject(state.job.id);
    } else if (action === "upload-all") {
      const mode = (target && target.dataset && target.dataset.mode) || (state.job && state.projectMode[state.job.id]) || "";
      const res = await api("/api/clips/upload-all", { method: "POST", body: { job_id: state.job.id, mode } });
      toast(res.queued + " clip masuk antrean upload", "ok");
      renderProject(state.job.id);
    } else if (action === "add-manual") {
      const start = prompt("Mulai dari detik ke berapa?", "0");
      if (start === null) return;
      const duration = prompt("Durasi clip (detik)?", "30");
      if (duration === null) return;
      await api("/api/jobs/" + state.job.id + "/clips", {
        method: "POST",
        body: { start: Number(start), duration: Number(duration) },
      });
      toast("Clip manual ditambahkan", "ok");
      renderProject(state.job.id);
    } else if (action === "fix-paths") {
      target.disabled = true;
      target.innerHTML = `<span class="spinner"></span>`;
      const res = await api("/api/data/repair", { method: "POST" });
      if (res.ok && !res.report.broken_paths) toast("Semua file ketemu: " + res.message, "ok");
      else toast(res.message || "Sebagian file belum ketemu", res.ok ? "warn" : "err");
      await renderSettings();
    } else if (action === "save-clip") {
      await saveEditor(true);
    } else if (action === "save-only") {
      await saveEditor(false);
    } else if (action === "cookies-upload") {
      const input = $("#cookies-file");
      if (input) {
        input.value = "";
        input.click();
      }
    } else if (action === "cookies-paste") {
      const wrap = $("#cookies-paste-wrap");
      if (wrap) wrap.hidden = !wrap.hidden;
    } else if (action === "cookies-save-text") {
      const text = (($("#cookies-text") && $("#cookies-text").value) || "").trim();
      if (!text) {
        toast("Isi cookies dulu", "bad");
        return;
      }
      const res = await api("/api/settings/cookies/text", { method: "POST", body: { text } });
      toast("Cookies disimpan (" + (res.count || 0) + " cookie)", "ok");
      await renderSettings();
      loadHealth();
    } else if (action === "cookies-clear") {
      if (!confirm("Hapus cookies yang tersimpan?")) return;
      await api("/api/settings/cookies", { method: "DELETE" });
      toast("Cookies dihapus", "ok");
      await renderSettings();
      loadHealth();
    } else if (action === "yt-save-client") {
      const clientId = ($("#yt-client-id") && $("#yt-client-id").value.trim()) || "";
      const secret = ($("#yt-client-secret") && $("#yt-client-secret").value.trim()) || "";
      if (!clientId) {
        toast("Isi Client ID dulu", "bad");
        return;
      }
      await api("/api/youtube/client", { method: "POST", body: { client_id: clientId, client_secret: secret } });
      toast("Kredensial YouTube disimpan", "ok");
      await renderYouTube();
    } else if (action === "yt-save-json") {
      const raw = ($("#yt-json") && $("#yt-json").value) || "";
      await api("/api/youtube/client", { method: "POST", body: { client: raw } });
      toast("Kredensial diimpor", "ok");
      await renderYouTube();
    } else if (action === "yt-device") {
      let status;
      try {
        status = await api("/api/youtube/login/device", { method: "POST" });
      } catch (err) {
        const box = $("#yt-device-box");
        if (box) box.innerHTML = ytErrorBox({ message: err.message, help: err.help || null });
        throw err;
      }
      state.yt = status;
      if (status.connected) {
        _ytConnectedNotified = true;
        toast("Sudah terhubung", "ok");
        await renderYouTube();
      } else {
        const box = $("#yt-device-box");
        if (box) {
          box.innerHTML = `<div class="code-box">${esc(status.user_code)}</div>
            <div class="tiny muted" style="margin-top:10px">Buka
              <a href="${esc(status.url)}" target="_blank" rel="noopener">${esc(status.url)}</a>,
              masukkan kode di atas lalu izinkan. Halaman ini lanjut otomatis.</div>
            <div style="margin-top:10px">
              <button class="btn small ghost" data-action="yt-device-check">Sudah disetujui di browser? Cek sekarang</button>
            </div>`;
        }
        pollDeviceStatus();
      }
    } else if (action === "yt-device-check") {
      const status = await api("/api/youtube/login/device/check", { method: "POST" });
      state.yt = status;
      if (status.connected || status.state === "connected") {
        _ytConnectedNotified = true; // jangan sampai polling memberi toast yang sama
        _ytPollSeq++;                // hentikan loop polling yang masih jalan
        toast("YouTube terhubung 🎉", "ok");
        await renderYouTube();
        loadHealth();
      } else {
        toast(status.message || "Google belum menerima persetujuan. Selesaikan di browser dulu.");
        const box = $("#yt-device-box");
        if (box && status.state === "waiting") pollDeviceStatus();
      }
    } else if (action === "yt-browser") {
      toast("Browser dibuka di mesin Clipper. Selesaikan login di sana…");
      const status = await api("/api/youtube/login/browser", { method: "POST" });
      state.yt = status;
      await renderYouTube();
      loadHealth();
    } else if (action === "yt-disconnect") {
      if (!confirm("Putuskan akun YouTube?")) return;
      await api("/api/youtube/disconnect", { method: "POST" });
      _ytConnectedNotified = false; // login berikutnya boleh memberi notifikasi lagi
      _ytPollSeq++;                 // hentikan loop polling yang mungkin masih jalan
      toast("Akun diputuskan", "ok");
      await renderYouTube();
      loadHealth();
    }
  } catch (err) {
    toast(err.message, "bad");
    if (target.tagName === "BUTTON") {
      target.disabled = false;
      target.innerHTML = target.dataset.label || "Coba lagi";
    }
  }
});

/* baca file: sebagian browser (Safari/Edge lama) belum punya File.text() */
function readFileText(file) {
  if (file && typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Gagal membaca file cookies"));
      reader.readAsText(file);
    } catch (err) {
      reject(new Error("Browser ini tidak bisa membaca file — coba pakai tombol Tempel"));
    }
  });
}

async function importCookiesFile(file) {
  if (!file) return;
  try {
    const text = await readFileText(file);
    const res = await api("/api/settings/cookies/text", { method: "POST", body: { text } });
    toast("Cookies diimpor (" + (res.count || 0) + " cookie)", "ok");
    await renderSettings();
    loadHealth();
  } catch (err) {
    toast("Gagal impor cookies: " + (err.message || err), "bad");
  }
}

/* unggah cookies.txt: lewat tombol file picker */
document.addEventListener("change", async (e) => {
  const el = e.target;
  if (!el) return;
  if (el.matches && el.matches("[data-clip-select]")) {
    const clipId = el.dataset.clipSelect;
    if (el.checked) state.clipView.selected.add(clipId);
    else state.clipView.selected.delete(clipId);
    updateProjectClipView();
    return;
  }
  if (el.matches && el.matches("[data-clip-sort]")) {
    state.clipView.sort = el.value === "time" ? "time" : "score";
    updateProjectClipView();
    return;
  }
  if (el.matches && el.matches("[data-clip-workflow]")) {
    const clipId = el.dataset.id;
    const jobId = state.job && state.job.id;
    try {
      await api("/api/clips/" + encodeURIComponent(clipId), {
        method: "PATCH", body: { workflow_status: el.value },
      });
      toast("Status workflow diperbarui", "ok");
      if (jobId) await renderProject(jobId);
    } catch (err) {
      toast("Gagal mengubah status: " + err.message, "bad");
      if (jobId) await renderProject(jobId);
    }
    return;
  }
  if (el.id !== "cookies-file") return;
  await importCookiesFile(el.files && el.files[0]);
});

/* unggah cookies.txt: drag & drop ke kartu cookies */
document.addEventListener("dragover", (e) => {
  const box = e.target && e.target.closest && e.target.closest(".cookie-box");
  if (!box) return;
  e.preventDefault();
  box.classList.add("drop");
});
document.addEventListener("dragleave", (e) => {
  const box = e.target && e.target.closest && e.target.closest(".cookie-box");
  if (box) box.classList.remove("drop");
});
document.addEventListener("drop", async (e) => {
  const box = e.target && e.target.closest && e.target.closest(".cookie-box");
  if (!box) return;
  e.preventDefault();
  box.classList.remove("drop");
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  await importCookiesFile(file);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeModal();
});

/* ------------------------------------------------------------------ */
/* boot                                                               */
/* ------------------------------------------------------------------ */
(async function boot() {
  await Promise.all([loadHealth(), loadSettings()]);
  if (!location.hash) location.hash = "#/new";
  await renderRoute();
  setInterval(loadHealth, 15000);
})();
