/* Clipper — video editor UI (timeline, teks, auto subtitle, template, export 4K). */
"use strict";

const ED = {
  clipId: null,
  clip: null,
  job: null,
  projectClips: [],
  source: null,
  spec: null,
  meta: null,
  summary: null,
  transcriptAvailable: false,
  dirty: false,
  saving: false,
  liveSourceMode: true,
  safeZone: "off",
  playbackRate: 1,
  time: 0,
  playing: false,
  tab: "text",
  selectedText: null,
  selectedSegment: 0,
  zoom: 1,
  saveTimer: null,
  lastRenderStatus: "",
};

/* ------------------------------------------------------------------ */
/* util                                                              */
/* ------------------------------------------------------------------ */
const edEl = (id) => document.getElementById(id);

function edFmt(t, withMs) {
  const s = Math.max(0, Number(t) || 0);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (withMs) return `${m}:${sec.toFixed(2).padStart(5, "0")}`;
  return `${m}:${Math.floor(sec).toString().padStart(2, "0")}`;
}

function edDeepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function specDuration(spec) {
  return (spec.segments || []).reduce(
    (sum, s) => sum + Math.max(0.05, (Number(s.end) - Number(s.start)) / Math.max(0.5, Number(s.speed) || 1)),
    0
  );
}

function segmentsWithOut(segments) {
  let cursor = 0;
  return (segments || []).map((seg) => {
    const dur = Math.max(0.05, (Number(seg.end) - Number(seg.start)) / Math.max(0.5, Number(seg.speed) || 1));
    const item = { ...seg, outStart: cursor, outEnd: cursor + dur, outDur: dur };
    cursor += dur;
    return item;
  });
}

function outToSrc(t, segments) {
  for (const seg of segmentsWithOut(segments)) {
    if (t >= seg.outStart && t <= seg.outEnd) {
      return Number(seg.start) + (t - seg.outStart) * Math.max(0.5, Number(seg.speed) || 1);
    }
  }
  const list = segmentsWithOut(segments);
  return list.length ? Number(list[list.length - 1].end) : 0;
}

/* ------------------------------------------------------------------ */
/* muat state                                                        */
/* ------------------------------------------------------------------ */
async function loadEditor(clipId) {
  const data = await api(`/api/clips/${clipId}/editor`);
  ED.clipId = clipId;
  ED.clip = data.clip;
  ED.job = data.job;
  ED.projectClips = data.project_clips || [];
  ED.source = data.source;
  ED.spec = data.spec;
  ED.meta = data.meta;
  ED.transcriptAvailable = !!data.transcript_available;
  ED.hookReport = data.hook_report || null;
  ED.summary = data.summary;
  ED.dirty = false;
  ED.liveSourceMode = true;
  ED.time = 0;
  ED.selectedText = null;
  ED.selectedSegment = 0;
  ED.lastRenderStatus = data.clip.status;
}

/* ------------------------------------------------------------------ */
/* simpan (auto)                                                     */
/* ------------------------------------------------------------------ */
function scheduleSave(immediate) {
  ED.dirty = true;
  updateSaveBadge();
  clearTimeout(ED.saveTimer);
  ED.saveTimer = setTimeout(() => saveSpec(), immediate ? 0 : 650);
}

async function saveSpec() {
  if (!ED.spec || ED.saving) return;
  ED.saving = true;
  updateSaveBadge();
  try {
    const res = await api(`/api/clips/${ED.clipId}/spec`, { method: "PUT", body: { spec: ED.spec } });
    ED.spec = res.spec;
    ED.summary = res.summary;
    ED.dirty = false;
    refreshChrome();
  } catch (err) {
    toast("Gagal menyimpan: " + err.message, "bad");
  } finally {
    ED.saving = false;
    updateSaveBadge();
  }
}

function updateSaveBadge() {
  const badge = edEl("ed-save-state");
  if (!badge) return;
  if (ED.saving) badge.innerHTML = `<span class="spinner"></span> menyimpan…`;
  else if (ED.dirty) badge.textContent = "● belum disimpan";
  else badge.textContent = "✓ tersimpan";
  badge.className = "tiny " + (ED.dirty ? "warn" : "dim");
}

/* ------------------------------------------------------------------ */
/* render halaman                                                    */
/* ------------------------------------------------------------------ */
async function renderEditor(clipId) {
  stopPolling();
  if (ED.dirty && ED.clipId && ED.clipId !== clipId) await saveSpec();
  await loadEditor(clipId);
  const view = $("#view");
  const clip = ED.clip;
  const backMode = clip.is_manual ? "manual" : "ai";
  const allProjectClips = ED.projectClips || [];
  view.innerHTML = `
    <div class="ed-page" id="ed-page-dropzone">
      <div class="ed-topbar">
        <div class="row" style="gap:8px;min-width:0;flex-wrap:wrap">
          <a class="btn small ghost" href="#/project/${esc(clip.job_id)}?mode=${backMode}">← Project (${clip.is_manual ? "Manual" : "AI"})</a>
          <button class="btn small ghost" data-ed="open-mode-modal" title="Pilih Mode Render Hook AI atau Edit Manual">⇄ Pilih Mode</button>
          ${
            allProjectClips.length > 0
              ? `<select class="select" id="ed-clip-switcher" style="width:auto;max-width:220px;padding:7px 28px 7px 10px" title="Pindah antar clip di project ini">
                   ${allProjectClips
                     .map(
                       (pc) => `<option value="${esc(pc.id)}" ${pc.id === clip.id ? "selected" : ""}>
                         ${pc.is_manual ? "✂ Manual:" : "🪄 AI:"} ${esc((pc.title || "Clip").slice(0, 28))} (${edFmt(pc.duration)})
                       </option>`
                     )
                     .join("")}
                 </select>`
              : ""
          }
          <button class="btn small ghost" data-ed="new-manual-clip" title="Tambah potongan clip manual baru dari video full ini">+ Clip Manual</button>
          <button class="btn small ghost" data-ed="drop-local-video" title="Buka / Drag & Drop file video full lokal dari komputer">📂 Buka Video Lokal</button>
          <input type="file" id="ed-local-video-input" accept="video/*,.mkv,.webm,.mov,.mp4" hidden />
          <div style="min-width:0">
            <input class="ed-title-input" id="ed-title" value="${esc(clip.title)}" maxlength="100" />
            <div class="tiny dim" id="ed-meta-line"></div>
          </div>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <span id="ed-save-state" class="tiny dim">✓ tersimpan</span>
          <select class="select" id="ed-template" style="width:auto;padding:8px 34px 8px 12px">
            <option value="">Template…</option>
            ${ED.meta.templates.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("")}
          </select>
          <button class="btn small ghost" id="ed-cam-btn" data-ed="cam-toggle"
            title="Kamera mengikuti pembicara / gameplay. Klik untuk menyalakan/mematikan.">🎯 <span id="ed-cam-label">Kamera</span></button>
          <button class="btn small" data-ed="auto-subtitle">✨ Auto subtitle</button>
          <select class="select" id="ed-resolution" style="width:auto;padding:8px 34px 8px 12px">
            ${ED.meta.resolutions.map((r) => `<option value="${r.height}" ${Number(ED.spec.output.height) === r.height ? "selected" : ""}>${esc(r.label)}</option>`).join("")}
          </select>
          <button class="btn small primary" data-ed="render">Render</button>
          <a class="btn small ghost" id="ed-download" href="/api/clips/${esc(clip.id)}/download" ${clip.has_file ? "" : "hidden"}>Unduh</a>
          <button class="btn small ghost" data-ed="cover-hd" title="Ambil frame saat ini sebagai PNG 1080×1920">📸 Cover HD</button>
          <button class="btn small yt" data-ed="upload-yt" ${clip.has_file ? "" : "disabled"}
            title="Upload hasil render ini ke YouTube Shorts">Upload YT</button>
          <button class="btn small tt" data-ed="upload-tiktok" ${clip.has_file ? "" : "disabled"}
            title="Kirim clip hasil render ini ke TikTok">TikTok</button>
        </div>
      </div>

      <div class="ed-grid">
        <div class="ed-left">
          <div class="ed-opencut-bar">
            <div class="row" style="gap:6px;flex-wrap:wrap">
              <button class="btn small ${ED.spec.layout === "gameplay" ? "primary" : "ghost"}" data-ed="quick-layout" data-layout="gameplay">
                🎮 Gameplay (Atas Game · Bawah Host)
              </button>
              <button class="btn small ${ED.spec.layout === "crop" ? "primary" : "ghost"}" data-ed="quick-layout" data-layout="crop">
                🎙 Fokus Host / Podcast (9:16)
              </button>
              <button class="btn small ${ED.spec.layout === "split" ? "primary" : "ghost"}" data-ed="quick-layout" data-layout="split">
                🗣 Split 2 Pembicara
              </button>
              <button class="btn small ${ED.spec.layout === "fit" ? "primary" : "ghost"}" data-ed="quick-layout" data-layout="fit">
                🖼 Video Utuh + Blur
              </button>
            </div>
            ${
              clip.has_file
                ? `<button class="btn small ghost" data-ed="toggle-preview-source" id="ed-preview-mode-btn" title="Ganti antara Kanvas Interaktif dan Hasil Render MP4">
                     ${ED.liveSourceMode ? "🎯 Mode Kanvas Interaktif" : "🎞 Memutar Hasil Render (.mp4)"}
                   </button>`
                : `<span class="tiny dim">🖱 Geser kamera langsung pakai mouse di preview · Scroll = Zoom wajah host</span>`
            }
          </div>

          <div class="ed-preview-options">
            <label class="tiny dim">Safe Zone Preview
              <select class="select" id="ed-safe-zone" aria-label="Safe zone preview">
                <option value="off" ${ED.safeZone === "off" ? "selected" : ""}>Off</option>
                <option value="tiktok" ${ED.safeZone === "tiktok" ? "selected" : ""}>TikTok</option>
                <option value="reels" ${ED.safeZone === "reels" ? "selected" : ""}>Reels</option>
                <option value="shorts" ${ED.safeZone === "shorts" ? "selected" : ""}>Shorts</option>
              </select>
            </label>
            <span class="tiny dim">Garis menunjukkan area aman untuk teks/UI platform.</span>
          </div>

          <div class="ed-preview-wrap">
            <div class="ed-preview" id="ed-preview">
              <video id="ed-video" playsinline preload="auto"></video>
              <div class="ed-split-wrap" id="ed-split-wrap" hidden>
                <video id="ed-video-top" muted playsinline preload="auto"></video>
                <div class="ed-split-divider"></div>
                <video id="ed-video-bottom" muted playsinline preload="auto"></video>
              </div>
              <div id="ed-top-hud" class="ed-zone-hud top" hidden>🎮 Gameplay (Atas) · Drag kiri/kanan</div>
              <div id="ed-gp-divider" class="ed-gp-divider" hidden title="Tarik ke atas/bawah untuk atur tinggi Gameplay vs Host">
                <span class="ed-gp-divider-pill">⇅ Batas Atas Game / Bawah Host</span>
              </div>
              <div id="ed-cam-wrap" class="ed-cam-wrap" hidden>
                <video id="ed-video-cam" muted playsinline preload="auto"></video>
                <div class="ed-cam-hud" id="ed-cam-hud">
                  <span class="ed-cam-badge">🎯 Host di Bawah · Drag = Geser · Scroll = Zoom</span>
                  <i class="ed-cam-handle tl" data-cam-handle="tl"></i>
                  <i class="ed-cam-handle tr" data-cam-handle="tr"></i>
                  <i class="ed-cam-handle bl" data-cam-handle="bl"></i>
                  <i class="ed-cam-handle br" data-cam-handle="br"></i>
                </div>
              </div>
              <div id="ed-snap-v" class="ed-snap-line v" hidden></div>
              <div id="ed-snap-h" class="ed-snap-line h" hidden></div>
              <div class="ed-overlay" id="ed-overlay">
                <div class="ed-caption" id="ed-caption"></div>
                <div id="ed-texts"></div>
                <img id="ed-logo" alt="" hidden />
              </div>
              <div class="ed-safe-zone" id="ed-safe-zone-overlay" hidden>
                <div class="ed-safe-frame" id="ed-safe-frame"><span id="ed-safe-label">Safe zone</span></div>
              </div>
              <div class="ed-render-badge" id="ed-render-badge" hidden></div>
            </div>
          </div>

          ${ED.source && ED.source.warning ? `<div class="ed-warn">⚠ ${esc(ED.source.warning)}</div>` : ""}

          <div class="ed-transport">
            <button class="btn small ghost" data-ed="play">▶</button>
            <select class="select ed-speed-select" id="ed-playback-rate" aria-label="Kecepatan preview" title="Kecepatan playback preview">
              ${[1, 1.25, 1.5, 2].map((rate) => `<option value="${rate}" ${Number(ED.playbackRate) === rate ? "selected" : ""}>${rate}x</option>`).join("")}
            </select>
            <span class="mono tiny" id="ed-time">0:00 / 0:00</span>
            <div class="ed-seek" id="ed-seek"><i></i></div>
            <button class="btn small ghost" data-ed="mark-in" title="Set awal segmen ke playhead">⇤ Awal</button>
            <button class="btn small ghost" data-ed="seg-split" title="Potong (Split) segmen tepat di posisi playhead">✂ Potong</button>
            <button class="btn small ghost" data-ed="mark-out" title="Set akhir segmen ke playhead">Akhir ⇥</button>
          </div>

          <div class="ed-full-timeline-box" id="ed-full-timeline"></div>
          <div class="ed-timeline" id="ed-timeline"></div>
          <div class="tiny dim" style="margin-top:6px">
            <b>Timeline Video Full (Gaya OpenCut):</b> Tarik gagang kuning kiri/kanan pada batang <b>Video Full</b> di atas untuk mengambil bagian mana saja dari seluruh durasi video (${edFmt(ED.source && ED.source.duration)}), atau geser fokus kamera langsung di layar preview.
          </div>
          <div id="ed-duration-gate"></div>
        </div>

        <div class="ed-right">
          <div class="ed-tabs">
            ${[
              ["layout", "Layout & Kamera"],
              ["text", "Teks"],
              ["caption", "Caption"],
              ["meaning", "Arti Indo"],
              ["export", "Export & 4K"],
            ]
              .map(([id, label]) => `<button class="ed-tab ${ED.tab === id ? "active" : ""}" data-ed-tab="${id}">${label}</button>`)
              .join("")}
          </div>
          <div class="ed-panel" id="ed-panel"></div>
        </div>
      </div>
    </div>
  `;

  bindEditorEvents();
  bindOpenCutPreviewInteractions();
  renderPreviewSource();
  renderTimeline();
  renderPanel();
  refreshChrome();
  updateEditorRenderControls();
}

function edUpdateCamLabel() {
  const label = edEl("ed-cam-label");
  if (!label || !ED.spec) return;
  const info = ((ED.clip && ED.clip.meta) || {}).framing || {};
  if (ED.spec.layout === "gameplay" || info.kind === "gameplay") {
    const corner = (ED.spec.gameplay && ED.spec.gameplay.corner) || (info.facecam && info.facecam.corner) || "pojok";
    label.textContent = `Gameplay · host ${corner}`;
    return;
  }
  if (ED.spec.layout === "split") {
    label.textContent = "Split 2 Pembicara";
    return;
  }
  const on = !!info.ok && ED.spec.framing && ED.spec.framing.mode === "auto";
  if (!info.ok) label.textContent = "Deteksi pembicara";
  else if (on) label.textContent = `Ikuti pembicara${info.moves ? " · " + info.moves + "×" : ""}`;
  else label.textContent = "Kamera: tengah";
}

function refreshChrome() {
  if (!ED.spec) return;
  edUpdateCamLabel();
  const dur = specDuration(ED.spec);
  const res = ED.spec.output;
  const meta = edEl("ed-meta-line");
  if (meta) {
    meta.textContent =
      `Video Full ${edFmt(ED.source && ED.source.duration)} · Clip ${edFmt(dur)} (${ED.spec.segments.length} segmen) · ${res.width}×${res.height} · ` +
      `${(ED.spec.subtitles || []).filter((s) => !s.hidden).length} caption`;
  }
  const timeLabel = edEl("ed-time");
  if (timeLabel) timeLabel.textContent = `${edFmt(ED.time)} / ${edFmt(dur)}`;
  const gate = edEl("ed-duration-gate");
  if (gate) gate.innerHTML = durationGateHtml(dur);
  $$('[data-ed="quick-layout"]').forEach((btn) => {
    const active = btn.dataset.layout === ED.spec.layout;
    btn.classList.toggle("primary", active);
    btn.classList.toggle("ghost", !active);
  });
  const modeBtn = edEl("ed-preview-mode-btn");
  if (modeBtn) {
    modeBtn.textContent = ED.liveSourceMode ? "🎯 Mode Kanvas Interaktif" : "🎞 Memutar Hasil Render (.mp4)";
  }
  updateSaveBadge();
}

/* Clipper memakai clip 1–3 menit; beri tahu kalau di luar itu + jalan pintas. */
function durationGateHtml(dur) {
  if (!(dur > 0)) return "";
  const low = 60;
  const high = 180;
  if (dur >= low && dur <= high) {
    return `<div class="tiny dim" style="margin-top:6px">Durasi clip ${edFmt(dur)} — pas untuk Shorts / Reels / TikTok (1–3 menit).</div>`;
  }
  const short = dur < low;
  return `<div class="ed-warn" style="margin-top:8px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      <span>⚠ Durasi ${edFmt(dur)} ${short ? "kurang dari 1 menit" : "lebih dari 3 menit"} — rekomendasi Shorts 1–3 menit (opsional untuk Edit Manual).</span>
      <button class="btn small" data-ed="fix-duration" data-target="${short ? low : high}">
        ${short ? "Panjangkan ke 1 menit" : "Pendekkan ke 3 menit"}
      </button>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* preview                                                           */
/* ------------------------------------------------------------------ */
const ED_SAFE_ZONES = {
  tiktok: { top: 0.10, right: 0.08, bottom: 0.20, left: 0.08, label: "TikTok · area aman" },
  reels: { top: 0.10, right: 0.10, bottom: 0.19, left: 0.10, label: "Reels · area aman" },
  shorts: { top: 0.08, right: 0.08, bottom: 0.16, left: 0.08, label: "Shorts · area aman" },
};

function updateSafeZoneOverlay() {
  const overlay = edEl("ed-safe-zone-overlay");
  const frame = edEl("ed-safe-frame");
  const label = edEl("ed-safe-label");
  const zone = ED_SAFE_ZONES[ED.safeZone];
  if (!overlay || !frame) return;
  overlay.hidden = !zone;
  if (!zone) return;
  frame.style.inset = `${zone.top * 100}% ${zone.right * 100}% ${zone.bottom * 100}% ${zone.left * 100}%`;
  if (label) label.textContent = zone.label;
}

function updateGameplayPreviewLayout() {
  const video = edEl("ed-video");
  const camWrap = edEl("ed-cam-wrap");
  const camVideo = edEl("ed-video-cam");
  const divider = edEl("ed-gp-divider");
  const topHud = edEl("ed-top-hud");
  const splitWrap = edEl("ed-split-wrap");
  const splitTop = edEl("ed-video-top");
  const splitBottom = edEl("ed-video-bottom");
  if (!video || !ED.spec) return;
  updateSafeZoneOverlay();

  const useRenderedFile = Boolean(ED.clip && ED.clip.has_file && !ED.dirty && !ED.liveSourceMode);
  if (useRenderedFile) {
    video.style.display = "";
    video.style.height = "100%";
    video.style.objectFit = "contain";
    video.style.objectPosition = "50% 50%";
    if (camWrap) camWrap.hidden = true;
    if (divider) divider.hidden = true;
    if (topHud) topHud.hidden = true;
    if (splitWrap) splitWrap.hidden = true;
    if (camVideo && !camVideo.paused) camVideo.pause();
    [splitTop, splitBottom].forEach((item) => { if (item && !item.paused) item.pause(); });
    updateSafeZoneOverlay();
    return;
  }

  video.style.display = "";
  if (splitWrap) splitWrap.hidden = true;
  if (ED.spec.layout !== "split") {
    [splitTop, splitBottom].forEach((item) => { if (item && !item.paused) item.pause(); });
  }
  if (ED.spec.layout === "split") {
    const splitSpec = ED.spec.split || {};
    const ratio = Math.max(0.42, Math.min(0.58, Number(splitSpec.split ?? 0.5)));
    const leftX = Math.max(0.08, Math.min(0.48, Number(splitSpec.left_x ?? 0.28)));
    const leftY = Math.max(0.12, Math.min(0.88, Number(splitSpec.left_y ?? 0.42)));
    const rightX = Math.max(0.52, Math.min(0.92, Number(splitSpec.right_x ?? 0.72)));
    const rightY = Math.max(0.12, Math.min(0.88, Number(splitSpec.right_y ?? 0.42)));
    video.style.display = "none";
    if (splitWrap) splitWrap.hidden = false;
    const splitDivider = splitWrap && splitWrap.querySelector(".ed-split-divider");
    if (splitDivider) splitDivider.style.top = `${(ratio * 100).toFixed(2)}%`;
    if (splitTop && splitBottom) {
      splitTop.style.top = "0";
      splitTop.style.height = `${(ratio * 100).toFixed(2)}%`;
      splitTop.style.objectPosition = `${(leftX * 100).toFixed(1)}% ${(leftY * 100).toFixed(1)}%`;
      splitBottom.style.top = `${(ratio * 100).toFixed(2)}%`;
      splitBottom.style.height = `${((1 - ratio) * 100).toFixed(2)}%`;
      splitBottom.style.objectPosition = `${(rightX * 100).toFixed(1)}% ${(rightY * 100).toFixed(1)}%`;
      const src = video.dataset.src || "";
      [splitTop, splitBottom].forEach((item) => {
        if (src && item.dataset.src !== src) { item.dataset.src = src; item.src = src; }
        item.muted = true;
        item.playbackRate = ED.playbackRate || 1;
        if (Math.abs((item.currentTime || 0) - (video.currentTime || 0)) > 0.2) {
          try { item.currentTime = video.currentTime || 0; } catch (err) {}
        }
        if (!video.paused) item.play().catch(() => {});
        else if (!item.paused) item.pause();
      });
    }
    if (camWrap) camWrap.hidden = true;
    if (divider) divider.hidden = true;
    if (topHud) topHud.hidden = true;
    if (camVideo && !camVideo.paused) camVideo.pause();
    updateSafeZoneOverlay();
    return;
  }

  if (ED.spec.layout === "gameplay") {
    const gp = ED.spec.gameplay || {};
    const split = Math.max(0.45, Math.min(0.75, Number(gp.split || 0.62)));
    const gameX = Math.max(0, Math.min(1, Number(gp.game_x ?? 0.56)));
    const camX = Math.max(0.04, Math.min(0.96, Number(gp.cam_x ?? 0.16)));
    const camY = Math.max(0.06, Math.min(0.94, Number(gp.cam_y ?? 0.78)));
    const camScale = Math.max(0.16, Math.min(0.65, Number(gp.cam_scale ?? 0.26)));

    video.style.height = (split * 100).toFixed(2) + "%";
    video.style.objectFit = "cover";
    video.style.objectPosition = `${(gameX * 100).toFixed(1)}% 50%`;

    if (topHud) topHud.hidden = false;
    if (divider) {
      divider.hidden = false;
      divider.style.top = `calc(${(split * 100).toFixed(2)}% - 1.5px)`;
    }
    if (camWrap && camVideo) {
      camWrap.hidden = false;
      camWrap.style.height = ((1 - split) * 100).toFixed(2) + "%";
      const src = `/api/jobs/${ED.clip.job_id}/source`;
      if (camVideo.dataset.src !== src) {
        camVideo.dataset.src = src;
        camVideo.src = src;
      }
      const zoom = Math.max(1.4, Math.min(5.2, 1 / camScale));
      const tx = (0.5 - camX) * 100 * zoom;
      const ty = (0.47 - camY) * 100 * zoom;
      camVideo.style.transformOrigin = "50% 50%";
      camVideo.style.transform = `translate(${tx.toFixed(1)}%, ${ty.toFixed(1)}%) scale(${zoom.toFixed(2)})`;
    }
    return;
  }

  if (camWrap) camWrap.hidden = true;
  if (divider) divider.hidden = true;
  if (topHud) topHud.hidden = true;
  if (camVideo && !camVideo.paused) camVideo.pause();

  if (ED.spec.layout === "crop") {
    const focus = Math.max(0, Math.min(1, Number(ED.spec.crop_focus ?? 0.5)));
    video.style.height = "100%";
    video.style.objectFit = "cover";
    video.style.objectPosition = `${(focus * 100).toFixed(1)}% 50%`;
  } else {
    video.style.height = "100%";
    video.style.objectFit = "contain";
    video.style.objectPosition = "50% 50%";
  }
}

function renderPreviewSource() {
  const video = edEl("ed-video");
  if (!video) return;
  const useRenderedFile = Boolean(ED.clip.has_file && !ED.dirty && !ED.liveSourceMode);
  const src = useRenderedFile
    ? `/api/clips/${ED.clipId}/video?v=${Math.round(Date.now() / 1000)}`
    : `/api/jobs/${ED.clip.job_id}/source`;
  if (video.dataset.src !== src) {
    video.dataset.src = src;
    video.src = src;
  }
  [edEl("ed-video-top"), edEl("ed-video-bottom")].forEach((item) => {
    if (!item) return;
    if (item.dataset.src !== src) {
      item.dataset.src = src;
      item.src = src;
    }
    item.muted = true;
    item.playbackRate = ED.playbackRate || 1;
  });
  const preview = edEl("ed-preview");
  if (preview) preview.classList.toggle("no-video", !!(ED.source && !ED.source.has_video));
  video.muted = false;
  video.volume = 0.85;
  video.playbackRate = ED.playbackRate || 1;
  updateGameplayPreviewLayout();
  // posisi awal = awal segmen pertama
  seekTo(ED.time || 0);
}

function seekTo(outTime) {
  const video = edEl("ed-video");
  const camVideo = edEl("ed-video-cam");
  if (!video || !ED.spec) return;
  const dur = specDuration(ED.spec);
  const t = Math.max(0, Math.min(dur, outTime));
  ED.time = t;
  const srcTime = outToSrc(t, ED.spec.segments);
  if (Math.abs((video.currentTime || 0) - srcTime) > 0.15) {
    try {
      video.currentTime = srcTime;
    } catch (err) {}
  }
  if (camVideo && !camVideo.closest("[hidden]") && Math.abs((camVideo.currentTime || 0) - srcTime) > 0.2) {
    try {
      camVideo.currentTime = srcTime;
    } catch (err) {}
  }
  const splitWrap = edEl("ed-split-wrap");
  if (splitWrap && !splitWrap.hidden) {
    [edEl("ed-video-top"), edEl("ed-video-bottom")].forEach((item) => {
      if (item && Math.abs((item.currentTime || 0) - srcTime) > 0.2) {
        try { item.currentTime = srcTime; } catch (err) {}
      }
    });
  }
  renderOverlay();
  updatePlayhead();
  refreshChrome();
}

function setPlayheadLabel() {}

function updatePlayhead() {
  const seek = edEl("ed-seek");
  const dur = specDuration(ED.spec);
  if (seek && dur > 0) {
    const fill = seek.querySelector("i");
    if (fill) fill.style.width = ((ED.time / dur) * 100).toFixed(2) + "%";
  }
  const marker = edEl("ed-playhead");
  const timeline = edEl("ed-timeline");
  if (marker && timeline && dur > 0) {
    marker.style.left = ((ED.time / dur) * 100).toFixed(2) + "%";
  }
  const fullMarker = edEl("ed-full-playhead");
  const srcDur = Math.max(0.1, Number(ED.source && ED.source.duration) || dur || 1);
  if (fullMarker && ED.spec) {
    const srcTime = outToSrc(ED.time, ED.spec.segments);
    fullMarker.style.left = Math.max(0, Math.min(100, (srcTime / srcDur) * 100)).toFixed(2) + "%";
  }
  const timeLabel = edEl("ed-time");
  if (timeLabel) timeLabel.textContent = `${edFmt(ED.time)} / ${edFmt(dur)}`;
}

/* timing kata yang rapat & berurutan — harus sama dengan _snap_word_times() di
   app/editor.py supaya preview == hasil render (tidak ada frame kosong). */
function edSnapWordTimes(words, start, end) {
  const lo = Number(start) || 0;
  const hi = Math.max(lo, Number(end) || lo);
  const starts = words.map((w) => Math.min(Math.max(Number(w.start) || lo, lo), hi));
  for (let i = 1; i < starts.length; i += 1) {
    if (starts[i] < starts[i - 1]) starts[i] = starts[i - 1];
  }
  return words.map((w, i) => {
    let wEnd = i + 1 < starts.length ? starts[i + 1] : hi;
    if (wEnd <= starts[i]) wEnd = Math.min(hi, starts[i] + 0.12);
    return { text: w.text, start: starts[i], end: Math.min(hi + 0.5, wEnd + 0.03) };
  });
}

function renderOverlay() {
  if (!ED.spec) return;
  updateGameplayPreviewLayout();
  const t = ED.time;
  const caps = ED.spec.captions || {};
  const capBox = edEl("ed-caption");
  const textsBox = edEl("ed-texts");
  const logo = edEl("ed-logo");
  if (!capBox || !textsBox) return;

  // caption
  let activeLine = null;
  if (caps.enabled) {
    activeLine = (ED.spec.subtitles || []).find((line) => !line.hidden && t >= line.start && t <= line.end);
  }
  if (activeLine) {
    const rawWords = activeLine.words && activeLine.words.length
      ? activeLine.words
      : [{ text: activeLine.text, start: activeLine.start, end: activeLine.end }];
    // samakan dengan hasil render: timing tiap kata disambung supaya tidak berkedip
    const words = edSnapWordTimes(rawWords, activeLine.start, activeLine.end);
    capBox.innerHTML = words
      .map((w) => {
        const isActive = caps.word_level !== false && t >= w.start && t <= w.end;
        let text = caps.uppercase ? String(w.text).toUpperCase() : w.text;
        return `<span class="${isActive ? "on" : ""}">${esc(text)}</span>`;
      })
      .join(" ");
    capBox.hidden = false;
    capBox.style.bottom = `${(1 - Number(caps.y || 0.76)) * 100}%`;
    capBox.style.fontSize = `${Number(caps.size || 86) * 0.075}vw`;
    capBox.style.webkitTextStroke = `${Math.max(1, Number(caps.stroke || 9) * 0.09)}vh ${caps.stroke_color || "#000"}`;
    capBox.style.color = caps.color || "#fff";
    capBox.querySelectorAll(".on").forEach((el) => {
      el.style.color = caps.highlight || "#FFE02B";
    });
  } else {
    capBox.hidden = true;
  }

  // teks overlay
  textsBox.innerHTML = (ED.spec.texts || [])
    .filter((item) => t >= item.start && t <= item.end)
    .map((item) => {
      const style = [
        `left:${Number(item.x) * 100}%`,
        `top:${Number(item.y) * 100}%`,
        `transform:translate(-50%,-50%) rotate(${Number(item.rotation) || 0}deg) scale(${animScale(item, t)})`,
        `font-size:${Number(item.size || 80) * 0.07}vw`,
        `color:${item.color || "#fff"}`,
        `font-weight:${item.bold ? 800 : 600}`,
        `-webkit-text-stroke:${Math.max(0, Number(item.stroke || 8) * 0.08)}vh ${item.stroke_color || "#000"}`,
        item.box
          ? `background:${item.box_color || "#000"};opacity:1;padding:0.4em 0.6em;border-radius:0.15em;`
          : "",
        `--box-opacity:${Number(item.box_opacity ?? 0.55)}`,
      ].join(";");
      const text = item.uppercase ? String(item.text).toUpperCase() : item.text;
      return `<div class="ed-text" style="${style}">${esc(text)}</div>`;
    })
    .join("");
  textsBox.querySelectorAll(".ed-text").forEach((el) => {
    const item = ED.spec.texts.find((x) => String(x.text).toUpperCase() === el.textContent);
    if (item && item.box) el.style.background = hexToRgba(item.box_color || "#000", Number(item.box_opacity ?? 0.55));
  });

  // logo
  const logoSpec = ED.spec.logo || {};
  if (logoSpec.path && (Number(logoSpec.end) === 0 || (t >= Number(logoSpec.start) && t <= Number(logoSpec.end)))) {
    logo.hidden = false;
    logo.src = `/api/clips/${ED.clipId}/assets/${logoSpec.path.split("/").pop()}`;
    logo.style.left = `${Number(logoSpec.x) * 100}%`;
    logo.style.top = `${Number(logoSpec.y) * 100}%`;
    logo.style.width = `${Number(logoSpec.width) * 100}%`;
    logo.style.opacity = String(Number(logoSpec.opacity ?? 1));
  } else {
    logo.hidden = true;
  }
}

function animScale(item, t) {
  if (item.anim === "pop") {
    const progress = Math.min(1, Math.max(0, (t - item.start) / 0.22));
    return (0.55 + 0.45 * progress).toFixed(3);
  }
  return 1;
}

function hexToRgba(hex, alpha) {
  const value = String(hex || "#000000").replace("#", "");
  const full = value.length === 3 ? value.split("").map((c) => c + c).join("") : value;
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return `rgba(${r},${g},${b},${alpha})`;
}

/* ------------------------------------------------------------------ */
/* OpenCut Full-Video Scrubber & Direct Canvas Interactions            */
/* ------------------------------------------------------------------ */
function renderFullVideoTimeline() {
  const box = edEl("ed-full-timeline");
  if (!box || !ED.spec) return;
  const srcDur = Math.max(1, Number(ED.source && ED.source.duration) || specDuration(ED.spec) || 60);
  const segs = ED.spec.segments || [];
  const activeSeg = segs[ED.selectedSegment] || segs[0] || { start: 0, end: 30 };

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((p) => ({
    pct: (p * 100).toFixed(1),
    label: edFmt(p * srcDur),
  }));

  box.innerHTML = `
    <div class="ed-full-tl-head">
      <span class="tiny">
        <b>🎞 Peta Video Full (0:00 → ${edFmt(srcDur)}):</b>
        Segmen aktif <span class="mono">${edFmt(activeSeg.start, true)} – ${edFmt(activeSeg.end, true)}</span>
        (durasi ${edFmt(Math.max(0, activeSeg.end - activeSeg.start))})
      </span>
      <div class="row" style="gap:6px">
        <button class="btn small ghost" data-ed="seg-expand-left" title="Perluas awal segmen 5 detik ke kiri">−5s Awal</button>
        <button class="btn small ghost" data-ed="seg-expand-right" title="Perluas akhir segmen 5 detik ke kanan">+5s Akhir</button>
        <button class="btn small ghost" data-ed="seg-full-video" title="Gunakan seluruh durasi video full">Pakai Full Video</button>
      </div>
    </div>
    <div class="ed-full-tl-track" id="ed-full-tl-track">
      <div class="ed-full-tl-ruler">
        ${ticks.map((t) => `<span style="left:${t.pct}%">${t.label}</span>`).join("")}
      </div>
      ${segs
        .map((seg, idx) => {
          const leftPct = Math.max(0, Math.min(100, (Number(seg.start) / srcDur) * 100));
          const widthPct = Math.max(0.8, Math.min(100 - leftPct, ((Number(seg.end) - Number(seg.start)) / srcDur) * 100));
          const isSel = idx === ED.selectedSegment;
          return `
            <div class="ed-full-tl-window ${isSel ? "sel" : ""}" data-full-seg="${idx}"
                 style="left:${leftPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%">
              <i class="ed-trim-handle left" data-trim-side="left" data-trim-seg="${idx}" title="Tarik untuk geser titik AWAL dari video full"></i>
              <div class="ed-trim-body" data-trim-side="body" data-trim-seg="${idx}" title="Tarik untuk menggeser posisi segmen di sepanjang video full">
                <span>#${idx + 1} · ${edFmt(seg.start)}–${edFmt(seg.end)}</span>
              </div>
              <i class="ed-trim-handle right" data-trim-side="right" data-trim-seg="${idx}" title="Tarik untuk geser titik AKHIR dari video full"></i>
            </div>
          `;
        })
        .join("")}
      <div class="ed-full-playhead" id="ed-full-playhead"></div>
    </div>
  `;

  bindFullTimelineInteractions(srcDur);
}

function bindFullTimelineInteractions(srcDur) {
  const track = edEl("ed-full-tl-track");
  if (!track) return;

  let dragState = null;

  track.addEventListener("pointerdown", (e) => {
    const handle = e.target.closest("[data-trim-side]");
    const rect = track.getBoundingClientRect();
    if (!rect.width) return;

    if (handle) {
      e.preventDefault();
      e.stopPropagation();
      const idx = Number(handle.dataset.trimSeg || 0);
      const side = handle.dataset.trimSide;
      ED.selectedSegment = idx;
      const seg = ED.spec.segments[idx];
      if (!seg) return;
      try {
        track.setPointerCapture(e.pointerId);
      } catch (err) {}
      dragState = {
        pointerId: e.pointerId,
        idx,
        side,
        startX: e.clientX,
        origStart: Number(seg.start),
        origEnd: Number(seg.end),
        widthPx: rect.width,
      };
      return;
    }

    // Klik langsung di area kosong batang Video Full → lompat ke detik tersebut
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const clickedSrcTime = ratio * srcDur;
    const seg = ED.spec.segments[ED.selectedSegment];
    if (seg && clickedSrcTime >= seg.start && clickedSrcTime <= seg.end) {
      const segsOut = segmentsWithOut(ED.spec.segments);
      const curOut = segsOut[ED.selectedSegment];
      if (curOut) {
        const localOut = curOut.outStart + (clickedSrcTime - seg.start) / Math.max(0.5, Number(seg.speed) || 1);
        seekTo(localOut);
      }
    } else if (seg) {
      // Geser jendela segmen aktif ke titik yang diklik di video full
      const dur = Math.max(2, Number(seg.end) - Number(seg.start));
      const newStart = Math.max(0, Math.min(srcDur - dur, clickedSrcTime - dur / 2));
      seg.start = Number(newStart.toFixed(2));
      seg.end = Number(Math.min(srcDur, newStart + dur).toFixed(2));
      ED.liveSourceMode = true;
      scheduleSave();
      renderTimeline();
      renderPanel();
      seekTo(0);
    }
  });

  track.addEventListener("pointermove", (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const seg = ED.spec.segments[dragState.idx];
    if (!seg) return;
    const deltaSec = ((e.clientX - dragState.startX) / Math.max(1, dragState.widthPx)) * srcDur;
    if (dragState.side === "left") {
      const nextStart = Math.max(0, Math.min(dragState.origEnd - 1.0, dragState.origStart + deltaSec));
      seg.start = Number(nextStart.toFixed(2));
    } else if (dragState.side === "right") {
      const nextEnd = Math.max(dragState.origStart + 1.0, Math.min(srcDur, dragState.origEnd + deltaSec));
      seg.end = Number(nextEnd.toFixed(2));
    } else if (dragState.side === "body") {
      const len = Math.max(1.0, dragState.origEnd - dragState.origStart);
      const nextStart = Math.max(0, Math.min(srcDur - len, dragState.origStart + deltaSec));
      seg.start = Number(nextStart.toFixed(2));
      seg.end = Number((nextStart + len).toFixed(2));
    }
    ED.liveSourceMode = true;
    const video = edEl("ed-video");
    if (video) {
      try {
        video.currentTime = dragState.side === "right" ? seg.end : seg.start;
      } catch (err) {}
    }
    renderFullVideoTimeline();
    updatePlayhead();
    refreshChrome();
  });

  const finishDrag = (e) => {
    if (!dragState || (e && e.pointerId !== dragState.pointerId)) return;
    try {
      track.releasePointerCapture(dragState.pointerId);
    } catch (err) {}
    dragState = null;
    scheduleSave();
    renderTimeline();
    renderPanel();
  };

  track.addEventListener("pointerup", finishDrag);
  track.addEventListener("pointercancel", finishDrag);
}

function bindOpenCutPreviewInteractions() {
  const preview = edEl("ed-preview");
  const video = edEl("ed-video");
  const divider = edEl("ed-gp-divider");
  const camWrap = edEl("ed-cam-wrap");
  const snapV = edEl("ed-snap-v");
  const snapH = edEl("ed-snap-h");
  if (!preview || !video) return;

  let ptrState = null;

  const showSnap = (vOn, hOn) => {
    if (snapV) snapV.hidden = !vOn;
    if (snapH) snapH.hidden = !hOn;
  };

  // Scroll wheel di atas panel Host (bawah) = Zoom In / Out wajah host secara langsung
  if (camWrap) {
    camWrap.addEventListener(
      "wheel",
      (e) => {
        if (!ED.spec || ED.spec.layout !== "gameplay") return;
        e.preventDefault();
        ED.liveSourceMode = true;
        if (!ED.spec.gameplay) {
          ED.spec.gameplay = { cam_x: 0.16, cam_y: 0.78, cam_scale: 0.28, game_x: 0.56, split: 0.62 };
        }
        const cur = Number(ED.spec.gameplay.cam_scale ?? 0.28);
        const delta = e.deltaY > 0 ? 0.02 : -0.02;
        ED.spec.gameplay.cam_scale = Number(Math.max(0.16, Math.min(0.6, cur + delta)).toFixed(3));
        updateGameplayPreviewLayout();
        scheduleSave();
        if (ED.tab === "layout") renderPanel();
      },
      { passive: false }
    );
  }

  preview.addEventListener("pointerdown", (e) => {
    if (!ED.spec) return;
    if (e.target.closest(".ed-render-badge")) return;
    if (!["gameplay", "crop"].includes(ED.spec.layout)) return;

    const rect = preview.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    ED.liveSourceMode = true;
    const handleEl = e.target.closest("[data-cam-handle]");
    const onDivider = e.target.closest("#ed-gp-divider");
    const onCamWrap = e.target.closest("#ed-cam-wrap");

    if (ED.spec.layout === "gameplay") {
      if (!ED.spec.gameplay) {
        ED.spec.gameplay = { cam_x: 0.16, cam_y: 0.78, cam_scale: 0.28, game_x: 0.56, split: 0.62, corner: "kiri bawah" };
      }
      const gp = ED.spec.gameplay;
      let mode = "top-game";
      if (onDivider) mode = "divider";
      else if (handleEl) mode = "cam-scale";
      else if (onCamWrap) mode = "bottom-cam";

      e.preventDefault();
      try {
        preview.setPointerCapture(e.pointerId);
      } catch (err) {}
      ptrState = {
        pointerId: e.pointerId,
        mode,
        startX: e.clientX,
        startY: e.clientY,
        rect,
        origGameX: Number(gp.game_x ?? 0.56),
        origCamX: Number(gp.cam_x ?? 0.16),
        origCamY: Number(gp.cam_y ?? 0.78),
        origCamScale: Number(gp.cam_scale ?? 0.28),
        origSplit: Number(gp.split ?? 0.62),
      };
    } else if (ED.spec.layout === "crop") {
      e.preventDefault();
      try {
        preview.setPointerCapture(e.pointerId);
      } catch (err) {}
      ptrState = {
        pointerId: e.pointerId,
        mode: "crop-focus",
        startX: e.clientX,
        startY: e.clientY,
        rect,
        origFocus: Number(ED.spec.crop_focus ?? 0.5),
      };
    }
  });

  preview.addEventListener("pointermove", (e) => {
    if (!ptrState || e.pointerId !== ptrState.pointerId || !ED.spec) return;
    const dx = (e.clientX - ptrState.startX) / Math.max(1, ptrState.rect.width);
    const dy = (e.clientY - ptrState.startY) / Math.max(1, ptrState.rect.height);

    if (ptrState.mode === "divider") {
      let nextSplit = Math.max(0.48, Math.min(0.72, ptrState.origSplit + dy));
      if (Math.abs(nextSplit - 0.62) < 0.015) {
        nextSplit = 0.62;
        showSnap(false, true);
      } else {
        showSnap(false, false);
      }
      ED.spec.gameplay.split = Number(nextSplit.toFixed(2));
      if (ED.spec.captions) ED.spec.captions.y = ED.spec.gameplay.split;
    } else if (ptrState.mode === "top-game") {
      let nextGameX = Math.max(0, Math.min(1, ptrState.origGameX - dx * 0.85));
      if (Math.abs(nextGameX - 0.5) < 0.025) {
        nextGameX = 0.5;
        showSnap(true, false);
      } else {
        showSnap(false, false);
      }
      ED.spec.gameplay.game_x = Number(nextGameX.toFixed(3));
    } else if (ptrState.mode === "bottom-cam") {
      const scale = Math.max(0.16, Number(ED.spec.gameplay.cam_scale || 0.28));
      const nextCamX = Math.max(0.04, Math.min(0.96, ptrState.origCamX - dx * scale * 1.35));
      const nextCamY = Math.max(0.06, Math.min(0.94, ptrState.origCamY - dy * scale * 1.8));
      ED.spec.gameplay.cam_x = Number(nextCamX.toFixed(3));
      ED.spec.gameplay.cam_y = Number(nextCamY.toFixed(3));
      ED.spec.gameplay.corner = `${nextCamX < 0.5 ? "kiri" : "kanan"} ${nextCamY < 0.5 ? "atas" : "bawah"}`;
    } else if (ptrState.mode === "cam-scale") {
      const nextScale = Math.max(0.16, Math.min(0.6, ptrState.origCamScale - dy * 0.6));
      ED.spec.gameplay.cam_scale = Number(nextScale.toFixed(3));
    } else if (ptrState.mode === "crop-focus") {
      let nextFocus = Math.max(0, Math.min(1, ptrState.origFocus - dx * 0.85));
      if (Math.abs(nextFocus - 0.5) < 0.025) {
        nextFocus = 0.5;
        showSnap(true, false);
      } else {
        showSnap(false, false);
      }
      ED.spec.crop_focus = Number(nextFocus.toFixed(3));
      if (ED.spec.framing) ED.spec.framing.mode = "manual";
    }

    renderOverlay();
    refreshChrome();
    syncMinimapBoxes();
  });

  const endPreviewDrag = (e) => {
    if (!ptrState || (e && e.pointerId !== ptrState.pointerId)) return;
    try {
      preview.releasePointerCapture(ptrState.pointerId);
    } catch (err) {}
    ptrState = null;
    showSnap(false, false);
    scheduleSave();
    if (ED.tab === "layout") renderPanel();
  };

  preview.addEventListener("pointerup", endPreviewDrag);
  preview.addEventListener("pointercancel", endPreviewDrag);
}

function syncMinimapBoxes() {
  const camBox = edEl("ed-minimap-cam");
  const gameBox = edEl("ed-minimap-game");
  if (!ED.spec || !ED.spec.gameplay) return;
  const gp = ED.spec.gameplay;
  const camScale = Math.max(0.16, Math.min(0.6, Number(gp.cam_scale ?? 0.28)));
  const camX = Math.max(0.04, Math.min(0.96, Number(gp.cam_x ?? 0.16)));
  const camY = Math.max(0.06, Math.min(0.94, Number(gp.cam_y ?? 0.78)));
  const gameX = Math.max(0, Math.min(1, Number(gp.game_x ?? 0.56)));
  if (camBox) {
    const wPct = camScale * 100;
    const hPct = camScale * 100;
    camBox.style.width = `${wPct.toFixed(1)}%`;
    camBox.style.height = `${hPct.toFixed(1)}%`;
    camBox.style.left = `${Math.max(0, Math.min(100 - wPct, camX * 100 - wPct / 2)).toFixed(1)}%`;
    camBox.style.top = `${Math.max(0, Math.min(100 - hPct, camY * 100 - hPct / 2)).toFixed(1)}%`;
  }
  if (gameBox) {
    const gw = 52;
    gameBox.style.width = `${gw}%`;
    gameBox.style.left = `${Math.max(0, Math.min(100 - gw, gameX * (100 - gw))).toFixed(1)}%`;
  }
}

/* ------------------------------------------------------------------ */
/* timeline                                                          */
/* ------------------------------------------------------------------ */
function renderTimeline() {
  renderFullVideoTimeline();
  const box = edEl("ed-timeline");
  if (!box) return;
  const segments = segmentsWithOut(ED.spec.segments);
  const total = Math.max(0.1, segments.reduce((s, x) => s + x.outDur, 0));
  box.innerHTML = `
    <div class="ed-track">
      ${segments
        .map((seg, idx) => {
          const width = (seg.outDur / total) * 100;
          return `<div class="ed-seg ${idx === ED.selectedSegment ? "sel" : ""}" data-seg="${idx}"
            style="width:${width}%">
            <span class="ed-seg-label">${idx + 1}</span>
            <span class="ed-seg-time">${edFmt(seg.start, true)}→${edFmt(seg.end, true)}</span>
            ${Number(seg.speed) !== 1 ? `<span class="ed-seg-speed">${seg.speed}×</span>` : ""}
          </div>`;
        })
        .join("")}
      <div class="ed-playhead" id="ed-playhead"></div>
    </div>
    <div class="ed-seg-editor" id="ed-seg-editor"></div>
  `;
  renderSegmentEditor();
  updatePlayhead();
  box.querySelectorAll("[data-seg]").forEach((el) => {
    el.addEventListener("click", () => {
      ED.selectedSegment = Number(el.dataset.seg);
      renderTimeline();
    });
  });
}

function renderSegmentEditor() {
  const box = edEl("ed-seg-editor");
  if (!box) return;
  const idx = ED.selectedSegment;
  const seg = ED.spec.segments[idx];
  if (!seg) {
    box.innerHTML = `<div class="tiny dim">Belum ada segmen.</div>`;
    return;
  }
  box.innerHTML = `
    <div class="ed-seg-row">
      <span class="tiny dim">Segmen ${idx + 1}</span>
      <label class="tiny">awal <input class="input ed-mini" type="number" step="0.1" min="0" value="${Number(seg.start).toFixed(2)}" data-seg-field="start" /></label>
      <label class="tiny">akhir <input class="input ed-mini" type="number" step="0.1" min="0" value="${Number(seg.end).toFixed(2)}" data-seg-field="end" /></label>
      <label class="tiny">kecepatan
        <select class="select ed-mini" data-seg-field="speed">
          ${[0.5, 0.75, 1, 1.25, 1.5, 2].map((v) => `<option value="${v}" ${Number(seg.speed) === v ? "selected" : ""}>${v}×</option>`).join("")}
        </select>
      </label>
      <button class="btn small ghost" data-ed="seg-split">✂ Pecah di playhead</button>
      <button class="btn small ghost" data-ed="seg-add">+ Segmen</button>
      <button class="btn small ghost danger" data-ed="seg-remove" ${ED.spec.segments.length <= 1 ? "disabled" : ""}>Hapus</button>
    </div>
  `;
  box.querySelectorAll("[data-seg-field]").forEach((el) => {
    el.addEventListener("change", () => {
      const field = el.dataset.segField;
      const value = Number(el.value);
      const segs = ED.spec.segments;
      if (field === "speed") segs[idx].speed = Math.min(2, Math.max(0.5, value || 1));
      else if (field === "start") segs[idx].start = Math.max(0, Math.min(value, segs[idx].end - 0.2));
      else if (field === "end") segs[idx].end = Math.max(segs[idx].start + 0.2, Math.min(value, ED.source.duration || 99999));
      scheduleSave();
      renderTimeline();
      renderPanel();
    });
  });
}

/* ------------------------------------------------------------------ */
/* panel kanan                                                       */
/* ------------------------------------------------------------------ */
function panelMeaningHtml() {
  const meaning = ((ED.clip && ED.clip.meta) || {}).ai_meaning;
  const generatedAt = Number(meaning && meaning.generated_at) || 0;
  const timeLabel = generatedAt
    ? new Date(generatedAt * 1000).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" })
    : "";
  return `
    <div class="ed-meaning-panel">
      <h3 style="margin:0 0 8px">Pahami inti clip</h3>
      <p class="tiny dim" style="line-height:1.7;margin:0 0 12px">
        AI merangkum maksud ucapan dalam Bahasa Indonesia supaya kamu bisa mengecek konteks sebelum memilih atau mengunggah clip.
        Ini ringkasan, bukan subtitle/terjemahan kata demi kata, dan tidak mengubah video.
      </p>
      ${meaning && meaning.summary ? `
        <div class="ed-meaning-result">${esc(meaning.summary).replace(/\n/g, "<br>")}</div>
        <div class="tiny dim" style="margin-top:8px">
          Dibuat dengan ${esc(meaning.provider || "AI")} ${timeLabel ? `· ${esc(timeLabel)}` : ""}
        </div>` : `
        <div class="empty tiny" style="padding:16px 8px">
          ${ED.transcriptAvailable ? "Belum ada ringkasan. Tekan tombol di bawah untuk membuatnya." : "Transkrip belum tersedia untuk clip ini. Jalankan analisis/transkripsi dulu."}
        </div>`}
      <button class="btn primary" style="margin-top:12px" data-ed="meaning-generate" ${ED.transcriptAvailable ? "" : "disabled"}>
        ${meaning && meaning.summary ? "Buat ulang ringkasan" : "Buat ringkasan AI"}
      </button>
      <div class="ed-meaning-privacy tiny dim" style="margin-top:12px;line-height:1.7">
        Gemini memakai layanan online; teks transkrip clip dikirim ke Google saat dipilih. Ollama memproses lewat endpoint yang kamu atur (biasanya lokal).
        Provider dipilih otomatis dari Pengaturan → AI lokal / Gemini. Kalau tidak ada yang aktif, atur salah satunya dulu.
      </div>
    </div>
  `;
}

function renderPanel() {
  const panel = edEl("ed-panel");
  if (!panel) return;
  if (ED.tab === "text") panel.innerHTML = panelTextHtml();
  else if (ED.tab === "caption") panel.innerHTML = panelCaptionHtml();
  else if (ED.tab === "layout") panel.innerHTML = panelLayoutHtml();
  else if (ED.tab === "meaning") panel.innerHTML = panelMeaningHtml();
  else panel.innerHTML = panelExportHtml();
  bindPanelEvents();
}

function fieldRow(label, inputHtml, hint) {
  return `<div class="ed-field"><label class="tiny">${label}</label>${inputHtml}${hint ? `<span class="tiny dim">${hint}</span>` : ""}</div>`;
}

function panelTextHtml() {
  const texts = ED.spec.texts || [];
  return `
    <div class="row" style="justify-content:space-between;margin-bottom:10px">
      <span class="tiny dim">${texts.length} teks overlay</span>
      <button class="btn small" data-ed="text-add">+ Tambah teks</button>
    </div>
    ${texts.length ? "" : `<div class="empty tiny">Belum ada teks. Tambahkan hook, judul, atau call-to-action.</div>`}
    <div class="ed-list">
      ${texts
        .map((item, idx) => {
          const open = ED.selectedText === item.id;
          return `<div class="ed-item ${open ? "open" : ""}">
            <div class="ed-item-head" data-ed-text="${esc(item.id)}">
              <span class="ed-item-title">${esc(item.text).slice(0, 40)}</span>
              <span class="tiny dim">${edFmt(item.start)}–${edFmt(item.end)}</span>
              <span class="ed-caret">${open ? "▾" : "▸"}</span>
            </div>
            ${open ? textEditorHtml(item, idx) : ""}
          </div>`;
        })
        .join("")}
    </div>
  `;
}

function hookStylePickerHtml(item) {
  const styles = (ED.meta && ED.meta.hook_styles) || [];
  const current = item.hook_style || "highlight";
  const report = ED.hookReport || {};
  const speech = report.speech_text || "";
  const mismatch = report.match && report.match.ok === false;
  return `
    <div class="ed-hook-box">
      <div class="tiny dim" style="margin-bottom:6px">Gaya hook di video</div>
      <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:8px">
        ${styles
          .map(
            (st) => `<button class="btn small ${st.id === current ? "primary" : "ghost"}"
              data-ed="hook-style" data-style="${esc(st.id)}"
              title="${esc(st.desc)}">${esc(st.label)}</button>`
          )
          .join("")}
      </div>
      ${
        speech
          ? `<div class="tiny" style="margin-bottom:6px">
               Diucapkan: “${esc(speech)}”
               ${mismatch ? '<span class="tag err">teks ≠ ucapan</span>' : '<span class="tag up">teks = ucapan ✓</span>'}
             </div>`
          : `<div class="tiny dim" style="margin-bottom:6px">Belum ada transkrip — teks tidak bisa disinkronkan.</div>`
      }
      <button class="btn small ghost" data-ed="hook-from-speech">Ambil teks dari ucapan</button>
      <div class="tiny dim" style="margin-top:6px">
        3 gaya di atas semuanya memakai kata yang diucapkan; tiap kata menyala tepat saat diucapkan.
      </div>
    </div>
  `;
}

function textEditorHtml(item) {
  const t = ED.time;
  const isHook = item.id === "hook";
  return `
    <div class="ed-item-body">
      ${isHook ? hookStylePickerHtml(item) : ""}
      ${fieldRow("Isi teks", `<textarea class="input" rows="2" data-text-field="text">${esc(item.text)}</textarea>`)}
      <div class="ed-two">
        ${fieldRow("Mulai (detik)", `<input class="input" type="number" step="0.1" min="0" data-text-field="start" value="${Number(item.start).toFixed(2)}" />`)}
        ${fieldRow("Selesai", `<input class="input" type="number" step="0.1" min="0" data-text-field="end" value="${Number(item.end).toFixed(2)}" />`)}
      </div>
      <div class="row" style="gap:6px;margin:-2px 0 8px">
        <button class="btn small ghost" data-ed="text-start-here">awal = playhead (${edFmt(t)})</button>
        <button class="btn small ghost" data-ed="text-end-here">akhir = playhead</button>
      </div>
      <div class="ed-two">
        ${fieldRow("Posisi X", `<input type="range" min="0" max="1" step="0.01" data-text-field="x" value="${Number(item.x)}" />`)}
        ${fieldRow("Posisi Y", `<input type="range" min="0" max="1" step="0.01" data-text-field="y" value="${Number(item.y)}" />`)}
      </div>
      <div class="ed-two">
        ${fieldRow("Ukuran", `<input type="range" min="24" max="140" step="1" data-text-field="size" value="${Number(item.size)}" />`)}
        ${fieldRow("Rotasi", `<input type="range" min="-30" max="30" step="1" data-text-field="rotation" value="${Number(item.rotation || 0)}" />`)}
      </div>
      <div class="ed-two">
        ${fieldRow("Warna", `<input class="input ed-color" type="color" data-text-field="color" value="${esc(item.color)}" />`)}
        ${fieldRow("Warna garis", `<input class="input ed-color" type="color" data-text-field="stroke_color" value="${esc(item.stroke_color || "#0B0B10")}" />`)}
      </div>
      <div class="ed-two">
        ${fieldRow("Tebal garis", `<input type="range" min="0" max="20" step="1" data-text-field="stroke" value="${Number(item.stroke || 0)}" />`)}
        ${fieldRow("Animasi", `<select class="select" data-text-field="anim">
          ${[["pop", "Pop"], ["fade", "Fade"], ["none", "Tanpa"]]
            .map(([v, l]) => `<option value="${v}" ${item.anim === v ? "selected" : ""}>${l}</option>`)
            .join("")}
        </select>`)}
      </div>
      <label class="switch tiny" style="margin:4px 0">
        <input type="checkbox" data-text-field="box" ${item.box ? "checked" : ""} />
        <span class="track"></span><span>Kotak latar</span>
      </label>
      ${item.box ? `<div class="ed-two">
        ${fieldRow("Warna kotak", `<input class="input ed-color" type="color" data-text-field="box_color" value="${esc(item.box_color || "#000000")}" />`)}
        ${fieldRow("Transparansi", `<input type="range" min="0" max="1" step="0.05" data-text-field="box_opacity" value="${Number(item.box_opacity ?? 0.55)}" />`)}
      </div>` : ""}
      <div class="row" style="gap:14px;margin-top:4px">
        <label class="switch tiny"><input type="checkbox" data-text-field="uppercase" ${item.uppercase ? "checked" : ""} /><span class="track"></span><span>HURUF BESAR</span></label>
        <label class="switch tiny"><input type="checkbox" data-text-field="bold" ${item.bold ? "checked" : ""} /><span class="track"></span><span>Tebal</span></label>
      </div>
      <button class="btn small ghost danger" style="margin-top:10px" data-ed="text-remove">Hapus teks</button>
    </div>
  `;
}

function subEditorHtml(line, idx) {
  return `
    <div class="ed-sub-edit">
      ${fieldRow("Teks baris ini (koreksi kalau salah dengar)",
        `<input class="input" data-sub-field="text" data-idx="${idx}" value="${esc(line.text)}" />`)}
      <div class="ed-two">
        ${fieldRow("Mulai", `<input class="input" type="number" step="0.05" min="0" data-sub-field="start" data-idx="${idx}" value="${Number(line.start).toFixed(2)}" />`)}
        ${fieldRow("Selesai", `<input class="input" type="number" step="0.05" min="0" data-sub-field="end" data-idx="${idx}" value="${Number(line.end).toFixed(2)}" />`)}
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap">
        <button class="btn small ghost" data-ed="sub-nudge" data-idx="${idx}" data-delta="-0.1">−0.1s</button>
        <button class="btn small ghost" data-ed="sub-nudge" data-idx="${idx}" data-delta="0.1">+0.1s</button>
        <button class="btn small ghost" data-ed="sub-nudge" data-idx="${idx}" data-delta="-0.5">−0.5s</button>
        <button class="btn small ghost" data-ed="sub-nudge" data-idx="${idx}" data-delta="0.5">+0.5s</button>
      </div>
      <div class="tiny dim" style="margin-top:4px">
        Kata karaoke di baris ini ikut dibagi ulang saat teks diubah, jadi highlight tetap jalan.
      </div>
    </div>
  `;
}

function panelCaptionHtml() {
  const caps = ED.spec.captions || {};
  const lines = ED.spec.subtitles || [];
  return `
    <label class="switch" style="margin-bottom:12px">
      <input type="checkbox" data-caption-field="enabled" ${caps.enabled ? "checked" : ""} />
      <span class="track"></span><span class="tiny">Caption aktif</span>
    </label>
    ${fieldRow("Gaya caption", `<select class="select" data-caption-style>
      ${ED.meta.caption_styles
        .map((s) => `<option value="${s.id}" ${caps.style === s.id ? "selected" : ""}>${esc(s.label)}</option>`)
        .join("")}
    </select>`)}
    <button class="btn small ghost" style="margin:-4px 0 12px" data-ed="caption-default-style">⭐ Jadikan Default Style</button>
    <div class="ed-two">
      ${fieldRow("Kata / baris", `<input class="input" type="number" min="1" max="12" data-caption-field="words_per_line" value="${Number(caps.words_per_line || 3)}" />`)}
      ${fieldRow("Ukuran", `<input type="range" min="36" max="140" step="1" data-caption-field="size" value="${Number(caps.size || 86)}" />`)}
    </div>
    ${fieldRow("Posisi vertikal", `<input type="range" min="0.1" max="0.95" step="0.01" data-caption-field="y" value="${Number(caps.y || 0.76)}" />`)}
    <div class="ed-two">
      ${fieldRow("Warna teks", `<input class="input ed-color" type="color" data-caption-field="color" value="${esc(caps.color || "#FFFFFF")}" />`)}
      ${fieldRow("Highlight", `<input class="input ed-color" type="color" data-caption-field="highlight" value="${esc(caps.highlight || "#FFE02B")}" />`)}
    </div>
    <div class="ed-two">
      ${fieldRow("Garis luar", `<input type="range" min="0" max="20" step="1" data-caption-field="stroke" value="${Number(caps.stroke || 9)}" />`)}
      ${fieldRow("Warna garis", `<input class="input ed-color" type="color" data-caption-field="stroke_color" value="${esc(caps.stroke_color || "#0B0B10")}" />`)}
    </div>
    <div class="row" style="gap:14px;margin:6px 0 12px">
      <label class="switch tiny"><input type="checkbox" data-caption-field="uppercase" ${caps.uppercase ? "checked" : ""} /><span class="track"></span><span>HURUF BESAR</span></label>
      <label class="switch tiny"><input type="checkbox" data-caption-field="word_level" ${caps.word_level !== false ? "checked" : ""} /><span class="track"></span><span>Highlight per kata</span></label>
    </div>
    <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:12px">
      <button class="btn small primary" data-ed="auto-subtitle">✨ Generate dari transkrip</button>
      <button class="btn small ghost" data-ed="sub-shift" data-delta="-0.2">−0.2s</button>
      <button class="btn small ghost" data-ed="sub-shift" data-delta="0.2">+0.2s</button>
      <button class="btn small ghost danger" data-ed="sub-clear">Kosongkan</button>
    </div>
    <div class="row" style="justify-content:space-between;margin-bottom:6px">
      <span class="tiny dim">${lines.filter((l) => !l.hidden).length} baris · ${lines.length} total</span>
      <span class="tiny dim">klik baris untuk edit</span>
    </div>
    <div class="ed-subs" id="ed-subs">
      ${lines
        .map((line, idx) => {
          const open = ED.selectedSub === idx;
          const low = Number(line.conf || 1) < 0.55;
          return `
        <div class="ed-sub ${line.hidden ? "hidden" : ""} ${open ? "open" : ""}">
          <span class="ed-sub-time mono tiny" data-ed="sub-open" data-idx="${idx}">${edFmt(line.start, true)}</span>
          <span class="ed-sub-text" data-ed="sub-open" data-idx="${idx}">${esc(line.text)}
            ${low ? '<span class="tag err" title="Whisper kurang yakin dengan kata di baris ini — koreksi di sini">ragu</span>' : ""}
          </span>
          <button class="ed-sub-btn" data-ed="sub-toggle" data-idx="${idx}" title="Sembunyikan">${line.hidden ? "◌" : "◉"}</button>
          ${open ? subEditorHtml(line, idx) : ""}
        </div>`;
        })
        .join("") || `<div class="empty tiny">Belum ada caption. Klik “Generate dari transkrip”.</div>`}
    </div>
  `;
}

function panelLayoutHtml() {
  const spec = ED.spec;
  const bg = spec.background || {};
  const logo = spec.logo || {};
  const gp = spec.gameplay || { cam_x: 0.16, cam_y: 0.78, cam_scale: 0.28, game_x: 0.56, split: 0.62 };
  const camScale = Math.max(0.16, Math.min(0.6, Number(gp.cam_scale ?? 0.28)));
  const camX = Math.max(0.04, Math.min(0.96, Number(gp.cam_x ?? 0.16)));
  const camY = Math.max(0.06, Math.min(0.94, Number(gp.cam_y ?? 0.78)));
  const gameX = Math.max(0, Math.min(1, Number(gp.game_x ?? 0.56)));
  const camW = camScale * 100;
  const camH = camScale * 100;
  const camLeft = Math.max(0, Math.min(100 - camW, camX * 100 - camW / 2));
  const camTop = Math.max(0, Math.min(100 - camH, camY * 100 - camH / 2));
  const gameW = 52;
  const gameLeft = Math.max(0, Math.min(100 - gameW, gameX * (100 - gameW)));

  return `
    ${fieldRow("Layout video", `<select class="select" data-spec="layout">
      ${[
        ["gameplay", "Gameplay (Atas Game · Bawah Host Berbicara)"],
        ["split", "Split 2 Pembicara (Atas Pembicara 1 · Bawah Pembicara 2)"],
        ["crop", "Crop penuh 9:16 (Fokus Pembicara / Podcast)"],
        ["fit", "Video utuh + background (Fokus Topik)"],
        ["black", "Letterbox hitam"],
      ]
        .map(([v, l]) => `<option value="${v}" ${spec.layout === v ? "selected" : ""}>${l}</option>`)
        .join("")}
    </select>`)}
    ${
      spec.layout === "gameplay"
        ? `
    <div class="ed-hook-box" style="margin-bottom:10px">
      <div class="tiny" style="margin-bottom:8px">
        <b>Mode Gameplay Interaktif (Gaya OpenCut):</b><br/>
        • <b>Panel Atas (62%):</b> Gameplay utuh<br/>
        • <b>Panel Bawah (38%):</b> Fokus wajah Host/YouTuber yang berbicara<br/>
        Geser kotak langsung di layar Preview kiri atau di peta sumber 16:9 di bawah:
      </div>

      <div class="ed-minimap" id="ed-minimap" title="Klik / tarik kotak biru ke arah wajah Host, atau kotak ungu ke area Gameplay">
        <div class="ed-minimap-label">Peta Sumber 16:9 (Tarik Kotak Fokus)</div>
        <div class="ed-minimap-game" id="ed-minimap-game" data-minimap-drag="game"
             style="left:${gameLeft.toFixed(1)}%;width:${gameW}%">
          <span>🎮 Gameplay (Atas)</span>
        </div>
        <div class="ed-minimap-cam" id="ed-minimap-cam" data-minimap-drag="cam"
             style="left:${camLeft.toFixed(1)}%;top:${camTop.toFixed(1)}%;width:${camW.toFixed(1)}%;height:${camH.toFixed(1)}%">
          <span>🎯 Host (Bawah)</span>
        </div>
      </div>

      <div class="row" style="gap:6px;flex-wrap:wrap;margin:8px 0">
        <button class="btn small ghost" data-gp-preset="0.16,0.78,0.56,kiri bawah">Host Kiri Bawah</button>
        <button class="btn small ghost" data-gp-preset="0.16,0.22,0.56,kiri atas">Host Kiri Atas</button>
        <button class="btn small ghost" data-gp-preset="0.84,0.78,0.44,kanan bawah">Host Kanan Bawah</button>
        <button class="btn small ghost" data-gp-preset="0.84,0.22,0.44,kanan atas">Host Kanan Atas</button>
        <button class="btn small ghost" data-gp-preset="0.50,0.78,0.50,tengah bawah">Host Tengah Bawah</button>
      </div>
      <div class="ed-two">
        ${fieldRow("Fokus Host X (kiri–kanan)", `<input type="range" min="0.04" max="0.96" step="0.01" data-gameplay="cam_x" value="${Number(gp.cam_x ?? 0.16)}" />`)}
        ${fieldRow("Fokus Host Y (atas–bawah)", `<input type="range" min="0.06" max="0.94" step="0.01" data-gameplay="cam_y" value="${Number(gp.cam_y ?? 0.78)}" />`)}
      </div>
      <div class="ed-two">
        ${fieldRow("Zoom Wajah Host", `<input type="range" min="0.16" max="0.60" step="0.01" data-gameplay="cam_scale" value="${Number(gp.cam_scale ?? 0.28)}" />`, "Kecil = makin zoom dekat ke wajah host")}
        ${fieldRow("Rasio Atas Game / Bawah Host", `<input type="range" min="0.48" max="0.72" step="0.01" data-gameplay="split" value="${Number(gp.split ?? 0.62)}" />`, "Default 62% atas game · 38% bawah host")}
      </div>
      ${fieldRow("Fokus Horizontal Gameplay (Atas)", `<input type="range" min="0" max="1" step="0.01" data-gameplay="game_x" value="${Number(gp.game_x ?? 0.56)}" />`)}
    </div>`
        : spec.layout === "split"
          ? `<div class="ed-hook-box" style="margin-bottom:10px">
              <div class="tiny" style="margin-bottom:8px"><b>Split 2 Pembicara:</b> Pembicara 1 di panel atas, Pembicara 2 di bawah. Tarik fokus tiap panel lewat slider; divider emas dan caption berada di tengah.</div>
              ${fieldRow("Rasio panel atas / bawah", `<input type="range" min="0.42" max="0.58" step="0.01" data-split="split" value="${Number((spec.split || {}).split ?? 0.5)}" />`, "Default 50% / 50%")}
              <div class="ed-two">
                ${fieldRow("Pembicara 1 · fokus X", `<input type="range" min="0.08" max="0.48" step="0.01" data-split="left_x" value="${Number((spec.split || {}).left_x ?? 0.28)}" />`)}
                ${fieldRow("Pembicara 1 · fokus Y", `<input type="range" min="0.12" max="0.88" step="0.01" data-split="left_y" value="${Number((spec.split || {}).left_y ?? 0.42)}" />`)}
              </div>
              <div class="ed-two">
                ${fieldRow("Pembicara 2 · fokus X", `<input type="range" min="0.52" max="0.92" step="0.01" data-split="right_x" value="${Number((spec.split || {}).right_x ?? 0.72)}" />`)}
                ${fieldRow("Pembicara 2 · fokus Y", `<input type="range" min="0.12" max="0.88" step="0.01" data-split="right_y" value="${Number((spec.split || {}).right_y ?? 0.42)}" />`)}
              </div>
            </div>`
          : fieldRow("Fokus crop horizontal (bisa juga digeser pakai mouse di preview)", `<input type="range" min="0" max="1" step="0.01" data-spec="crop_focus" value="${Number(spec.crop_focus)}" />`, "0% kiri · 50% tengah · 100% kanan")
    }
    ${fieldRow("Jenis background", `<select class="select" data-bg="type">
      ${[["blur", "Blur video"], ["gradient", "Gradien warna"], ["color", "Warna solid"]]
        .map(([v, l]) => `<option value="${v}" ${bg.type === v ? "selected" : ""}>${l}</option>`)
        .join("")}
    </select>`)}
    <div class="ed-two">
      ${fieldRow("Warna 1", `<input class="input ed-color" type="color" data-bg="color1" value="${esc(bg.color1 || "#0B0B12")}" />`)}
      ${fieldRow("Warna 2 (gradien)", `<input class="input ed-color" type="color" data-bg="color2" value="${esc(bg.color2 || "#7C5CFF")}" />`)}
    </div>
    <div class="ed-two">
      ${fieldRow("Blur", `<input type="range" min="0" max="60" step="1" data-bg="blur" value="${Number(bg.blur ?? 30)}" />`)}
      ${fieldRow("Redupkan", `<input type="range" min="0" max="0.7" step="0.02" data-bg="darken" value="${Number(bg.darken ?? 0.12)}" />`)}
    </div>
    <div class="ed-divider"></div>
    <h3 class="tiny" style="margin-bottom:8px">Logo / watermark sendiri (opsional)</h3>
    <div class="row" style="gap:8px;margin-bottom:8px">
      <input type="file" id="ed-logo-file" accept="image/png,image/jpeg,image/webp" hidden />
      <button class="btn small" data-ed="logo-upload">${logo.path ? "Ganti logo" : "Unggah logo"}</button>
      ${logo.path ? `<button class="btn small ghost danger" data-ed="logo-remove">Hapus</button>` : ""}
    </div>
    ${logo.path ? `<div class="ed-two">
      ${fieldRow("Posisi X", `<input type="range" min="0" max="1" step="0.01" data-logo="x" value="${Number(logo.x)}" />`)}
      ${fieldRow("Posisi Y", `<input type="range" min="0" max="1" step="0.01" data-logo="y" value="${Number(logo.y)}" />`)}
    </div>
    <div class="ed-two">
      ${fieldRow("Ukuran", `<input type="range" min="0.05" max="1" step="0.01" data-logo="width" value="${Number(logo.width)}" />`)}
      ${fieldRow("Opacity", `<input type="range" min="0.1" max="1" step="0.05" data-logo="opacity" value="${Number(logo.opacity)}" />`)}
    </div>` : `<div class="tiny dim">Tanpa watermark. Logo hanya kalau kamu unggah sendiri. Export dari Clipper tidak pernah menambahkan watermark.</div>`}
    <div class="ed-divider"></div>
    <h3 class="tiny" style="margin-bottom:8px">Transisi</h3>
    <div class="ed-two">
      ${fieldRow("Fade in (detik)", `<input class="input" type="number" min="0" max="3" step="0.1" data-out="fade_in" value="${Number(spec.output.fade_in || 0)}" />`)}
      ${fieldRow("Fade out (detik)", `<input class="input" type="number" min="0" max="3" step="0.1" data-out="fade_out" value="${Number(spec.output.fade_out || 0)}" />`)}
    </div>
  `;
}

function panelExportHtml() {
  const out = ED.spec.output;
  const dur = specDuration(ED.spec);
  const scale = Number(out.height) / 1920;
  const est = Math.round(dur * (1.4 * Math.pow(scale, 1.8) + 0.6) + 12);
  const clip = ED.clip;
  const rendering = clip.status === "queued" || clip.status === "rendering";
  const queued = clip.status === "queued";
  const cancelPending = rendering && (clip.message || "").toLowerCase().startsWith("membatalkan");
  return `
    ${fieldRow("Resolusi", `<select class="select" data-out="height">
      ${ED.meta.resolutions.map((r) => `<option value="${r.height}" ${Number(out.height) === r.height ? "selected" : ""}>${esc(r.label)}</option>`).join("")}
    </select>`, "4K = upscale dari sumber (detail tidak bertambah, tapi tajam & lolos syarat platform 4K)")}
    <div class="ed-two">
      ${fieldRow("FPS", `<select class="select" data-out="fps">
        ${[24, 25, 30, 50, 60].map((f) => `<option value="${f}" ${Number(out.fps) === f ? "selected" : ""}>${f} fps</option>`).join("")}
      </select>`)}
      ${fieldRow("Kualitas (CRF)", `<input class="input" type="number" min="14" max="32" data-out="crf" value="${Number(out.crf)}" />`)}
    </div>
    <label class="switch tiny" style="margin:6px 0"><input type="checkbox" data-out="sharpen" ${out.sharpen ? "checked" : ""} /><span class="track"></span><span>Pertajam (unsharp) saat upscale</span></label>
    <label class="switch tiny" style="margin:6px 0"><input type="checkbox" data-out="normalize" ${out.normalize ? "checked" : ""} /><span class="track"></span><span>Normalisasi audio −14 LUFS</span></label>
    <div class="ed-divider"></div>
    <h3 class="tiny" style="margin-bottom:8px">Metadata upload YouTube</h3>
    ${fieldRow("Deskripsi", `<textarea class="input" rows="3" data-clip-meta="description">${esc(clip.description || "")}</textarea>`)}
    ${fieldRow("Hashtag", `<input class="input" data-clip-meta="hashtags" value="${esc(clip.hashtags || "")}" />`)}
    ${fieldRow("Hook (teks overlay pertama)", `<input class="input" data-clip-meta="hook" value="${esc(clip.hook || "")}" />`)}
    ${(() => {
      const f = (clip.meta || {}).framing || {};
      const isGameplay = spec.layout === "gameplay" || f.kind === "gameplay";
      const on = f.ok && spec.framing && spec.framing.mode === "auto";
      const moves = Number(f.moves || 0);
      const corner = (spec.gameplay && spec.gameplay.corner) || (f.facecam && f.facecam.corner) || "pojok";
      const label = isGameplay
        ? `mode gameplay aktif · gameplay di atas, host di bawah (${corner})`
        : !f.ok
          ? "fokus topik & hook video (kamera di tengah)"
          : on
            ? `kamera mengikuti pembicara${moves ? " · " + moves + "× pindah" : ""}`
            : "kamera tetap di tengah (auto-framing dimatikan)";
      return `<div class="field">
        <label>Kamera / framing</label>
        <div class="tiny dim" style="margin-bottom:8px">${esc(label)}</div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn small ghost" data-ed="detect-speaker">Deteksi pembicara / gameplay</button>
          ${
            f.ok && !isGameplay
              ? `<button class="btn small ghost" data-ed="toggle-framing">${on ? "Matikan auto-framing" : "Nyalakan auto-framing"}</button>`
              : ""
          }
        </div>
      </div>`;
    })()}
    <div class="ed-divider"></div>
    <div class="ed-export-summary">
      <div class="stat"><span class="v">${edFmt(dur)}</span><span class="k">durasi</span></div>
      <div class="stat"><span class="v">${out.width}×${out.height}</span><span class="k">resolusi</span></div>
      <div class="stat"><span class="v">≈ ${est}s</span><span class="k">estimasi render</span></div>
    </div>
    <div class="row" style="gap:8px;margin-top:14px;flex-wrap:wrap">
      <button class="btn primary" data-ed="render" ${rendering ? "disabled" : ""}>
        ${rendering ? `<span class="spinner"></span> ${queued ? "Menunggu render…" : "Merender…"}` : "Render video"}
      </button>
      ${rendering ? `<button class="btn ghost danger" data-ed="cancel-render" ${cancelPending ? "disabled" : ""}>${cancelPending ? "Membatalkan…" : queued ? "Batalkan antrean" : "Batalkan render"}</button>` : ""}
      <button class="btn ghost" data-ed="download-srt">Unduh subtitle (.srt)</button>
      ${clip.has_file ? `<a class="btn ghost" href="/api/clips/${esc(clip.id)}/download">Unduh video</a>` : ""}
      <button class="btn ghost" data-ed="upload-yt" ${clip.has_file ? "" : "disabled"}>Upload ke Shorts</button>
    </div>
    <div class="tiny dim" style="margin-top:12px">
      Export tanpa watermark, tanpa batas. File disimpan di folder <span class="mono">data/clips/</span>.
    </div>
  `;
}

/* ------------------------------------------------------------------ */
/* binding                                                           */
/* ------------------------------------------------------------------ */
function bindEditorEvents() {
  const video = edEl("ed-video");

  video.addEventListener("timeupdate", () => {
    if (!ED.spec) return;
    const segments = segmentsWithOut(ED.spec.segments);
    const srcTime = video.currentTime;
    // cari segmen aktif menurut waktu sumber
    let active = segments.find((s) => srcTime >= s.start && srcTime <= s.end);
    if (!active) {
      const next = segments.find((s) => s.start > srcTime);
      if (next) {
        video.currentTime = next.start + 0.02;
        return;
      }
      const last = segments[segments.length - 1];
      if (last && srcTime >= last.end) {
        video.pause();
        ED.playing = false;
        ED.time = segments.reduce((sum, s) => sum + s.outDur, 0);
        renderOverlay();
        updatePlayhead();
        return;
      }
      return;
    }
    ED.time = active.outStart + (srcTime - active.start) / Math.max(0.5, Number(active.speed) || 1);
    const camVideo = edEl("ed-video-cam");
    if (camVideo && !camVideo.closest("[hidden]") && Math.abs((camVideo.currentTime || 0) - srcTime) > 0.25) {
      try {
        camVideo.currentTime = srcTime;
      } catch (err) {}
    }
    const splitWrap = edEl("ed-split-wrap");
    if (splitWrap && !splitWrap.hidden) {
      [edEl("ed-video-top"), edEl("ed-video-bottom")].forEach((item) => {
        if (item && Math.abs((item.currentTime || 0) - srcTime) > 0.25) {
          try { item.currentTime = srcTime; } catch (err) {}
        }
      });
    }
    renderOverlay();
    updatePlayhead();
  });

  video.addEventListener("play", () => {
    ED.playing = true;
    const btn = document.querySelector('[data-ed="play"]');
    if (btn) btn.textContent = "❚❚";
    const camVideo = edEl("ed-video-cam");
    if (camVideo && !camVideo.closest("[hidden]")) {
      camVideo.currentTime = video.currentTime;
      camVideo.playbackRate = ED.playbackRate || 1;
      camVideo.play().catch(() => {});
    }
    const splitWrap = edEl("ed-split-wrap");
    if (splitWrap && !splitWrap.hidden) {
      [edEl("ed-video-top"), edEl("ed-video-bottom")].forEach((item) => {
        if (!item) return;
        item.currentTime = video.currentTime;
        item.playbackRate = ED.playbackRate || 1;
        item.play().catch(() => {});
      });
    }
  });
  video.addEventListener("pause", () => {
    ED.playing = false;
    const btn = document.querySelector('[data-ed="play"]');
    if (btn) btn.textContent = "▶";
    const camVideo = edEl("ed-video-cam");
    if (camVideo && !camVideo.paused) camVideo.pause();
    [edEl("ed-video-top"), edEl("ed-video-bottom")].forEach((item) => {
      if (item && !item.paused) item.pause();
    });
  });

  const rateSelect = edEl("ed-playback-rate");
  if (rateSelect) {
    rateSelect.addEventListener("change", () => {
      ED.playbackRate = [1, 1.25, 1.5, 2].includes(Number(rateSelect.value)) ? Number(rateSelect.value) : 1;
      [video, edEl("ed-video-cam"), edEl("ed-video-top"), edEl("ed-video-bottom")].forEach((item) => {
        if (item) item.playbackRate = ED.playbackRate;
      });
    });
  }
  const safeZoneSelect = edEl("ed-safe-zone");
  if (safeZoneSelect) {
    safeZoneSelect.addEventListener("change", () => {
      ED.safeZone = ED_SAFE_ZONES[safeZoneSelect.value] ? safeZoneSelect.value : "off";
      updateSafeZoneOverlay();
    });
  }

  const title = edEl("ed-title");
  if (title) {
    const handler = debounce(async () => {
      try {
        await api(`/api/clips/${ED.clipId}`, { method: "PATCH", body: { title: title.value } });
        ED.clip.title = title.value;
        toast("Judul tersimpan", "ok");
      } catch (err) {
        toast(err.message, "bad");
      }
    }, 800);
    title.addEventListener("input", handler);
  }

  const seek = edEl("ed-seek");
  if (seek) {
    seek.addEventListener("click", (e) => {
      const rect = seek.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      video.pause();
      seekTo(ratio * specDuration(ED.spec));
    });
  }

  const template = edEl("ed-template");
  if (template) {
    template.addEventListener("change", async () => {
      if (!template.value) return;
      try {
        const res = await api(`/api/clips/${ED.clipId}/spec/template`, {
          method: "POST",
          body: { template: template.value },
        });
        ED.spec = res.spec;
        ED.summary = res.summary;
        ED.dirty = true;
        renderTimeline();
        renderPanel();
        refreshChrome();
        renderOverlay();
        toast("Template diterapkan — klik Render untuk menyimpan hasil", "ok");
      } catch (err) {
        toast(err.message, "bad");
      } finally {
        template.value = "";
      }
    });
  }

  const res = edEl("ed-resolution");
  if (res) {
    res.addEventListener("change", () => {
      ED.spec.output.height = Number(res.value);
      ED.spec.output.width = Math.round((Number(res.value) * 9) / 16 / 2) * 2;
      scheduleSave(true);
      renderPanel();
      refreshChrome();
      toast(Number(res.value) >= 3840 ? "Export 4K dipilih (render lebih lama)" : "Resolusi diperbarui");
    });
  }

  $$("[data-ed-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      ED.tab = btn.dataset.edTab;
      $$("[data-ed-tab]").forEach((b) => b.classList.toggle("active", b === btn));
      renderPanel();
    });
  });

  const switcher = edEl("ed-clip-switcher");
  if (switcher) {
    switcher.addEventListener("change", () => {
      if (switcher.value && switcher.value !== ED.clipId) {
        location.hash = "#/editor/" + switcher.value;
      }
    });
  }

  const localInput = edEl("ed-local-video-input");
  if (localInput) {
    localInput.addEventListener("change", () => {
      const f = localInput.files && localInput.files[0];
      if (f) uploadLocalVideoToManualEditor(f);
      localInput.value = "";
    });
  }

  const dropzone = edEl("ed-page-dropzone");
  if (dropzone) {
    ["dragenter", "dragover"].forEach((ev) =>
      dropzone.addEventListener(ev, (e) => {
        if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
        e.preventDefault();
        dropzone.classList.add("ed-drag-over");
      })
    );
    ["dragleave", "drop"].forEach((ev) =>
      dropzone.addEventListener(ev, (e) => {
        dropzone.classList.remove("ed-drag-over");
      })
    );
    dropzone.addEventListener("drop", (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f || !/\.(mp4|mkv|mov|webm|flv|ts|m4v)$/i.test(f.name || "")) return;
      e.preventDefault();
      uploadLocalVideoToManualEditor(f);
    });
  }
}

function uploadLocalVideoToManualEditor(file) {
  toast(`Mengunggah video full "${file.name}" ke Editor Manual…`, "ok");
  const form = new FormData();
  form.append("file", file);
  form.append("title", file.name.replace(/\.[^.]+$/, ""));
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/jobs/upload");
  xhr.onload = async () => {
    if (xhr.status >= 200 && xhr.status < 300) {
      try {
        const job = JSON.parse(xhr.responseText);
        if (job && job.id) {
          await openProjectModeModal(job.id, job);
        }
      } catch (err) {
        toast("Gagal membaca respons upload", "bad");
      }
    } else {
      toast("Upload video gagal", "bad");
    }
  };
  xhr.onerror = () => toast("Koneksi upload terputus", "bad");
  xhr.send(form);
}

async function applySubEdit(el) {
  const idx = Number(el.dataset.idx);
  const field = el.dataset.subField;
  const line = (ED.spec.subtitles || [])[idx];
  if (!line) return;
  const body = { action: "edit", index: idx };
  if (field === "text") body.text = el.value;
  else body[field] = Number(el.value);
  try {
    const res = await api(`/api/clips/${ED.clipId}/subtitles`, { method: "POST", body });
    ED.spec = res.spec;
    ED.summary = res.summary;
    ED.dirty = false;
    renderPanel();
    renderOverlay();
    refreshChrome();
    toast("Caption diperbarui", "ok");
  } catch (err) {
    toast("Gagal menyimpan caption: " + err.message, "bad");
  }
}

function bindPanelEvents() {
  // teks
  $$("[data-ed-text]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.edText;
      ED.selectedText = ED.selectedText === id ? null : id;
      renderPanel();
    });
  });
  $$("[data-text-field]").forEach((el) => {
    el.addEventListener("input", () => applyTextField(el));
    el.addEventListener("change", () => applyTextField(el));
  });
  // caption
  $$("[data-caption-field]").forEach((el) => {
    el.addEventListener("change", () => applyCaptionField(el));
  });
  const styleSel = document.querySelector("[data-caption-style]");
  if (styleSel) {
    styleSel.addEventListener("change", () => {
      const style = ED.meta.caption_styles.find((s) => s.id === styleSel.value);
      if (!style) return;
      Object.assign(ED.spec.captions, {
        style: style.id,
        size: style.size,
        uppercase: style.uppercase,
        color: style.color,
        highlight: style.highlight,
        stroke: style.stroke,
        stroke_color: style.stroke_color,
        y: style.y,
        words_per_line: style.words_per_line,
      });
      scheduleSave();
      renderPanel();
      renderOverlay();
    });
  }
  // editor baris caption (koreksi salah dengar)
  $$("[data-sub-field]").forEach((el) => {
    const commit = () => applySubEdit(el);
    el.addEventListener("change", commit);
    if (el.dataset.subField === "text") el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); commit(); }
    });
  });
  // layout/spec
  $$("[data-spec]").forEach((el) => {
    el.addEventListener("input", () => {
      const key = el.dataset.spec;
      ED.spec[key] = el.type === "range" ? Number(el.value) : el.value;
      if (key === "layout" && ED.spec.layout === "gameplay") {
        if (!ED.spec.gameplay) {
          ED.spec.gameplay = { cam_x: 0.16, cam_y: 0.78, cam_scale: 0.32, game_x: 0.56, split: 0.62, corner: "kiri bawah" };
        }
        if (ED.spec.captions) ED.spec.captions.y = Number((ED.spec.gameplay.split || 0.62).toFixed(2));
      } else if (key === "layout" && ED.spec.layout === "split") {
        if (!ED.spec.split) ED.spec.split = { left_x: 0.28, left_y: 0.42, right_x: 0.72, right_y: 0.42, split: 0.5 };
        if (ED.spec.captions) ED.spec.captions.y = Number(ED.spec.split.split || 0.5);
      }
      scheduleSave();
      renderOverlay();
      refreshChrome();
      if (key === "layout") renderPanel();
    });
  });
  $$("[data-gameplay]").forEach((el) => {
    el.addEventListener("input", () => {
      if (!ED.spec.gameplay) {
        ED.spec.gameplay = { cam_x: 0.16, cam_y: 0.78, cam_scale: 0.32, game_x: 0.56, split: 0.62, corner: "kiri bawah" };
      }
      const key = el.dataset.gameplay;
      ED.spec.gameplay[key] = Number(el.value);
      if (key === "split" && ED.spec.captions) {
        ED.spec.captions.y = Number(Number(el.value).toFixed(2));
      }
      scheduleSave();
      renderOverlay();
      refreshChrome();
    });
  });
  $$("[data-split]").forEach((el) => {
    el.addEventListener("input", () => {
      if (!ED.spec.split) ED.spec.split = { left_x: 0.28, left_y: 0.42, right_x: 0.72, right_y: 0.42, split: 0.5 };
      const key = el.dataset.split;
      ED.spec.split[key] = Number(el.value);
      if (key === "split" && ED.spec.captions) ED.spec.captions.y = Number(el.value);
      ED.liveSourceMode = true;
      scheduleSave();
      renderOverlay();
      refreshChrome();
    });
  });
  $$("[data-gp-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const parts = String(btn.dataset.gpPreset || "").split(",");
      if (parts.length < 3) return;
      if (!ED.spec.gameplay) ED.spec.gameplay = { cam_scale: 0.28, split: 0.62 };
      ED.spec.gameplay.cam_x = Number(parts[0]);
      ED.spec.gameplay.cam_y = Number(parts[1]);
      ED.spec.gameplay.game_x = Number(parts[2]);
      ED.spec.gameplay.corner = parts[3] || "";
      ED.liveSourceMode = true;
      scheduleSave();
      renderPanel();
      renderOverlay();
      refreshChrome();
      toast(`Kamera Host diatur ke ${parts[3] || "pojok"}`, "ok");
    });
  });

  // Interaksi drag langsung pada Peta Sumber 16:9 (#ed-minimap)
  const minimap = edEl("ed-minimap");
  if (minimap) {
    let mmDrag = null;
    minimap.addEventListener("pointerdown", (e) => {
      if (!ED.spec || ED.spec.layout !== "gameplay") return;
      const rect = minimap.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      e.preventDefault();
      ED.liveSourceMode = true;
      if (!ED.spec.gameplay) {
        ED.spec.gameplay = { cam_x: 0.16, cam_y: 0.78, cam_scale: 0.28, game_x: 0.56, split: 0.62 };
      }
      const boxEl = e.target.closest("[data-minimap-drag]");
      const targetKind = boxEl ? boxEl.dataset.minimapDrag : "cam";
      try {
        minimap.setPointerCapture(e.pointerId);
      } catch (err) {}
      mmDrag = { pointerId: e.pointerId, kind: targetKind, rect };
      const rx = Math.max(0.04, Math.min(0.96, (e.clientX - rect.left) / rect.width));
      const ry = Math.max(0.06, Math.min(0.94, (e.clientY - rect.top) / rect.height));
      if (targetKind === "cam") {
        ED.spec.gameplay.cam_x = Number(rx.toFixed(3));
        ED.spec.gameplay.cam_y = Number(ry.toFixed(3));
        ED.spec.gameplay.corner = `${rx < 0.5 ? "kiri" : "kanan"} ${ry < 0.5 ? "atas" : "bawah"}`;
      } else {
        ED.spec.gameplay.game_x = Number(Math.max(0, Math.min(1, rx)).toFixed(3));
      }
      syncMinimapBoxes();
      renderOverlay();
      refreshChrome();
    });
    minimap.addEventListener("pointermove", (e) => {
      if (!mmDrag || e.pointerId !== mmDrag.pointerId || !ED.spec || !ED.spec.gameplay) return;
      const rx = Math.max(0.04, Math.min(0.96, (e.clientX - mmDrag.rect.left) / mmDrag.rect.width));
      const ry = Math.max(0.06, Math.min(0.94, (e.clientY - mmDrag.rect.top) / mmDrag.rect.height));
      if (mmDrag.kind === "cam") {
        ED.spec.gameplay.cam_x = Number(rx.toFixed(3));
        ED.spec.gameplay.cam_y = Number(ry.toFixed(3));
        ED.spec.gameplay.corner = `${rx < 0.5 ? "kiri" : "kanan"} ${ry < 0.5 ? "atas" : "bawah"}`;
      } else {
        ED.spec.gameplay.game_x = Number(Math.max(0, Math.min(1, rx)).toFixed(3));
      }
      syncMinimapBoxes();
      renderOverlay();
      refreshChrome();
    });
    const endMm = (e) => {
      if (!mmDrag || (e && e.pointerId !== mmDrag.pointerId)) return;
      try {
        minimap.releasePointerCapture(mmDrag.pointerId);
      } catch (err) {}
      mmDrag = null;
      scheduleSave();
      renderPanel();
    };
    minimap.addEventListener("pointerup", endMm);
    minimap.addEventListener("pointercancel", endMm);
  }
  $$("[data-bg]").forEach((el) => {
    el.addEventListener("input", () => {
      ED.spec.background[el.dataset.bg] = el.type === "range" ? Number(el.value) : el.value;
      scheduleSave();
    });
  });
  $$("[data-logo]").forEach((el) => {
    el.addEventListener("input", () => {
      ED.spec.logo[el.dataset.logo] = Number(el.value);
      scheduleSave();
      renderOverlay();
    });
  });
  $$("[data-out]").forEach((el) => {
    el.addEventListener("change", () => {
      const key = el.dataset.out;
      if (el.type === "checkbox") ED.spec.output[key] = el.checked;
      else if (el.type === "number" || el.type === "range") ED.spec.output[key] = Number(el.value);
      else ED.spec.output[key] = el.value;
      if (key === "height") ED.spec.output.width = Math.round((Number(el.value) * 9) / 16 / 2) * 2;
      scheduleSave(true);
      refreshChrome();
      if (key === "height") renderPanel();
    });
  });
  // metadata clip (deskripsi/hashtag/hook)
  $$("[data-clip-meta]").forEach((el) => {
    const handler = debounce(async () => {
      try {
        await api(`/api/clips/${ED.clipId}`, { method: "PATCH", body: { [el.dataset.clipMeta]: el.value } });
        ED.clip[el.dataset.clipMeta] = el.value;
        toast("Metadata tersimpan", "ok");
      } catch (err) {
        toast(err.message, "bad");
      }
    }, 900);
    el.addEventListener("input", handler);
  });
  // subtitle list
  $$(".ed-sub").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-ed]")) return;
      const idx = Number(el.dataset.sub);
      const line = ED.spec.subtitles[idx];
      if (!line) return;
      const text = prompt("Teks caption:", line.text);
      if (text === null) return;
      line.text = text;
      scheduleSave();
      renderPanel();
      renderOverlay();
    });
  });
}

function applyTextField(el) {
  const item = (ED.spec.texts || []).find((t) => t.id === ED.selectedText);
  if (!item) return;
  const field = el.dataset.textField;
  let value;
  if (el.type === "checkbox") value = el.checked;
  else if (el.type === "range" || el.type === "number") value = Number(el.value);
  else value = el.value;
  item[field] = value;
  scheduleSave();
  renderOverlay();
  refreshChrome();
  if (["box", "anim"].includes(field)) renderPanel();
}

function applyCaptionField(el) {
  const field = el.dataset.captionField;
  let value;
  if (el.type === "checkbox") value = el.checked;
  else if (el.type === "number") value = Number(el.value);
  else value = el.value;
  ED.spec.captions[field] = value;
  scheduleSave();
  renderOverlay();
  refreshChrome();
}

/* ------------------------------------------------------------------ */
/* aksi tombol editor                                                */
/* ------------------------------------------------------------------ */
async function editorAction(action, target) {
  const spec = ED.spec;
  if (!spec) return;

  if (action === "open-mode-modal") {
    if (ED.clip && ED.clip.job_id && typeof openProjectModeModal === "function") {
      await openProjectModeModal(ED.clip.job_id);
    }
    return;
  } else if (action === "meaning-generate") {
    if (!ED.transcriptAvailable) throw new Error("Transkrip belum tersedia untuk clip ini.");
    if (ED.dirty) await saveSpec();
    if (ED.dirty) throw new Error("Perubahan editor belum tersimpan. Coba lagi sebentar.");
    const label = target.textContent.trim();
    target.disabled = true;
    target.innerHTML = `<span class="spinner"></span> Membuat ringkasan…`;
    try {
      const result = await api(`/api/clips/${encodeURIComponent(ED.clipId)}/meaning`, { method: "POST", body: {} });
      ED.clip.meta = { ...(ED.clip.meta || {}), ai_meaning: result.meaning };
      renderPanel();
      toast("Arti Indonesia siap", "ok");
    } catch (err) {
      target.disabled = false;
      target.textContent = label;
      throw err;
    }
    return;
  } else if (action === "caption-default-style") {
    const styleId = spec.captions && spec.captions.style;
    const style = (ED.meta.caption_styles || []).find((item) => item.id === styleId);
    if (!style || typeof saveSettings !== "function") return;
    const saved = await saveSettings({
      caption_style: style.id,
      caption_color: style.color,
      caption_highlight: style.highlight,
      caption_uppercase: Boolean(style.uppercase),
      caption_words: Number(style.words_per_line || 3),
    });
    if (saved) toast("Preset caption ini disimpan sebagai default", "ok");
    return;
  } else if (action === "cover-hd") {
    const video = edEl("ed-video");
    const rendered = Boolean(ED.clip && ED.clip.has_file && !ED.dirty && !ED.liveSourceMode);
    let timestamp = Number(video && video.currentTime) || 0;
    if (!rendered && timestamp < 0.01) timestamp = outToSrc(ED.time, spec.segments);
    const query = `t=${encodeURIComponent(timestamp.toFixed(3))}${rendered ? "" : "&original=1"}`;
    await saveCoverBlob(`/api/clips/${encodeURIComponent(ED.clipId)}/cover?${query}`, `${ED.clipId}_cover.png`);
    toast("Cover HD 1080×1920 diunduh", "ok");
    return;
  } else if (action === "new-manual-clip") {
    if (!ED.clip || !ED.clip.job_id) return;
    if (ED.dirty) await saveSpec();
    const curSrc = outToSrc(ED.time, spec.segments) || 0;
    const res = await api(`/api/jobs/${encodeURIComponent(ED.clip.job_id)}/start-manual`, {
      method: "POST",
      body: { create_new: true, start: Number(curSrc.toFixed(2)), duration: 45 },
    });
    if (res && res.active_clip_id) {
      toast("Potongan manual baru ditambahkan", "ok");
      location.hash = "#/editor/" + res.active_clip_id;
    }
    return;
  } else if (action === "drop-local-video") {
    const inp = edEl("ed-local-video-input");
    if (inp) inp.click();
    return;
  } else if (action === "quick-layout") {
    const nextLayout = (target && target.dataset && target.dataset.layout) || "gameplay";
    spec.layout = nextLayout;
    ED.liveSourceMode = true;
    if (nextLayout === "gameplay") {
      if (!spec.gameplay) {
        spec.gameplay = { cam_x: 0.16, cam_y: 0.78, cam_scale: 0.28, game_x: 0.56, split: 0.62, corner: "kiri bawah" };
      }
      if (spec.captions) spec.captions.y = Number((spec.gameplay.split || 0.62).toFixed(2));
    } else if (nextLayout === "split") {
      if (!spec.split) spec.split = { left_x: 0.28, left_y: 0.42, right_x: 0.72, right_y: 0.42, split: 0.5 };
      if (spec.captions) spec.captions.y = Number(spec.split.split || 0.5);
    }
    scheduleSave();
    renderPreviewSource();
    renderOverlay();
    renderPanel();
    refreshChrome();
    return;
  } else if (action === "toggle-preview-source") {
    ED.liveSourceMode = !ED.liveSourceMode;
    renderPreviewSource();
    renderOverlay();
    refreshChrome();
    toast(
      ED.liveSourceMode
        ? "Mode Kanvas Interaktif aktif — silakan drag & zoom kamera langsung di preview"
        : "Memutar file hasil render (.mp4)",
      "ok"
    );
    return;
  } else if (action === "seg-expand-left" || action === "seg-expand-right" || action === "seg-full-video") {
    const seg = spec.segments[ED.selectedSegment];
    if (!seg) return;
    const srcDur = Math.max(2, Number(ED.source && ED.source.duration) || 120);
    if (action === "seg-expand-left") {
      seg.start = Number(Math.max(0, Number(seg.start) - 5).toFixed(2));
    } else if (action === "seg-expand-right") {
      seg.end = Number(Math.min(srcDur, Number(seg.end) + 5).toFixed(2));
    } else if (action === "seg-full-video") {
      seg.start = 0;
      seg.end = Number(Math.min(srcDur, Math.max(60, srcDur)).toFixed(2));
    }
    ED.liveSourceMode = true;
    scheduleSave();
    renderTimeline();
    renderPanel();
    refreshChrome();
    return;
  } else if (action === "play") {
    const video = edEl("ed-video");
    if (!video) return;
    if (video.paused) {
      if (ED.time >= specDuration(spec) - 0.1) seekTo(0);
      video.play().catch(() => toast("Preview tidak bisa diputar (format sumber)", "bad"));
    } else video.pause();
  } else if (action === "mark-in" || action === "mark-out") {
    const seg = spec.segments[ED.selectedSegment];
    if (!seg) return;
    const srcTime = outToSrc(ED.time, spec.segments);
    if (action === "mark-in") seg.start = Math.min(Number(srcTime.toFixed(2)), seg.end - 0.3);
    else seg.end = Math.max(Number(srcTime.toFixed(2)), seg.start + 0.3);
    scheduleSave();
    renderTimeline();
  } else if (action === "upload-tiktok") {
    if (!ED.clip || !ED.clip.has_file) {
      toast("Render dulu clip ini, lalu kirim ke TikTok", "bad");
      return;
    }
    const res = await api(`/api/clips/${ED.clipId}/upload`, { method: "POST", body: { target: "tiktok" } });
    toast("Masuk antrean TikTok — jendela browser akan terbuka", "ok");
    return res;
  } else if (action === "detect-speaker") {
    toast("Mendeteksi pembicara / gameplay…", "ok");
    const res = await api(`/api/clips/${ED.clipId}/framing`, { method: "POST" });
    await loadEditor(ED.clipId);
    if (res.framing && res.framing.kind === "gameplay") {
      const fc = res.framing.facecam || {};
      ED.spec.layout = "gameplay";
      ED.spec.gameplay = {
        cam_x: fc.x ?? 0.16,
        cam_y: fc.y ?? 0.78,
        cam_scale: fc.scale ?? 0.32,
        game_x: fc.game_x ?? 0.56,
        split: 0.62,
        corner: fc.corner || "pojok",
      };
      if (ED.spec.captions) ED.spec.captions.y = 0.62;
      ED.dirty = true;
      renderPanel();
      await refreshChrome();
      toast(`${res.summary} — layout gameplay dinyalakan`, "ok");
    } else if (res.framing && res.framing.ok) {
      ED.spec.framing = { mode: "auto", segments: res.framing.segments, faces: res.framing.faces,
                          coverage: res.framing.coverage, moves: res.framing.moves };
      ED.dirty = true;
      renderPanel();
      await refreshChrome();
      toast(`${res.summary} — auto-framing dinyalakan`, "ok");
    } else {
      toast(res.summary || "Fokus topik & hook video (kamera di tengah)", "ok");
    }
    return res;
  } else if (action === "cam-toggle") {
    // Satu tombol: sudah menyala → matikan; sudah ada hasil deteksi → nyalakan
    // tanpa hitung ulang; belum pernah dideteksi → jalankan deteksi sekarang.
    const cur = (ED.spec && ED.spec.framing) || { mode: "center", segments: [] };
    const known = ((ED.clip && ED.clip.meta) || {}).framing || null;
    if (cur.mode === "auto") {
      ED.spec.framing = { mode: "center", segments: [], moves: 0, faces: cur.faces || 0,
                          coverage: cur.coverage || 0 };
      ED.dirty = true;
      await refreshChrome();
      toast("Auto-framing dimatikan — kamera kembali ke tengah", "ok");
      return ED.spec.framing;
    }
    if (known && known.ok && (known.segments || []).length) {
      ED.spec.framing = { mode: "auto", segments: known.segments, faces: known.faces || 0,
                          coverage: known.coverage || 0, moves: known.moves || 0 };
      ED.dirty = true;
      await refreshChrome();
      toast("Auto-framing dinyalakan — kamera mengikuti pembicara", "ok");
      return ED.spec.framing;
    }
    return editorAction("detect-speaker", target);
  } else if (action === "toggle-framing") {
    const current = (ED.spec && ED.spec.framing) || { mode: "center", segments: [] };
    const meta = (ED.clip && ED.clip.meta) || {};
    const source = (meta.framing && meta.framing.segments) || [];
    ED.spec.framing = current.mode === "auto"
      ? { mode: "center", segments: [] }
      : { mode: "auto", segments: source, faces: (meta.framing || {}).faces || 0,
          coverage: (meta.framing || {}).coverage || 0 };
    ED.dirty = true;
    await refreshChrome();
    toast(ED.spec.framing.mode === "auto" ? "Auto-framing dinyalakan" : "Auto-framing dimatikan", "ok");
    return ED.spec.framing;
  } else if (action === "fix-duration") {
    const wanted = Number(target.dataset.target) || 60;
    const sourceDur = Number(ED.source && ED.source.duration) || 0;
    let dur = specDuration(spec);
    if (dur < wanted) {
      // panjangkan dari segmen terakhir (atau tambah segmen baru kalau sudah mentok)
      let guard = 0;
      while (dur < wanted - 0.05 && guard < 40) {
        guard += 1;
        const seg = spec.segments[spec.segments.length - 1];
        const speed = Math.max(0.5, Number(seg.speed) || 1);
        const need = (wanted - dur) * speed;
        const room = sourceDur ? sourceDur - Number(seg.end) : need;
        if (room > 0.2) {
          seg.end = Number((Number(seg.end) + Math.min(need, room)).toFixed(2));
        } else if (sourceDur) {
          // mulai segmen baru sesudah segmen terakhir (kalau masih ada sisa video)
          const nextStart = Number(seg.end);
          if (nextStart >= sourceDur - 0.2) break;
          const nextEnd = Math.min(sourceDur, nextStart + need);
          spec.segments.push({ start: Number(nextStart.toFixed(2)), end: Number(nextEnd.toFixed(2)), speed: 1 });
        } else {
          break;
        }
        dur = specDuration(spec);
      }
    } else {
      // pendekkan: potong dari segmen terakhir, buang segmen yang habis
      let guard = 0;
      while (dur > wanted + 0.05 && guard < 60) {
        guard += 1;
        const seg = spec.segments[spec.segments.length - 1];
        if (!seg) break;
        const speed = Math.max(0.5, Number(seg.speed) || 1);
        const over = (dur - wanted) * speed;
        const length = Number(seg.end) - Number(seg.start);
        if (length - over >= 0.5) {
          seg.end = Number((Number(seg.end) - over).toFixed(2));
        } else if (spec.segments.length > 1) {
          spec.segments.pop();
        } else {
          seg.end = Number((Number(seg.start) + 0.5).toFixed(2));
          break;
        }
        dur = specDuration(spec);
      }
    }
    scheduleSave();
    renderTimeline();
    renderPanel();
    refreshChrome();
    const after = specDuration(spec);
    if (wanted >= 60 && after < 59.5 && ED.source && ED.source.duration) {
      toast(
        `Video sumber cuma ${edFmt(ED.source.duration)} — tidak bisa mencapai 1 menit. ` +
          "Pakai video yang lebih panjang atau turunkan kecepatan segmen.",
        "bad"
      );
    }
  } else if (action === "seg-add") {
    const last = spec.segments[spec.segments.length - 1];
    const start = Math.min((ED.source.duration || 60) - 1, Number(last ? last.end : 0) + 0.5);
    spec.segments.push({ start: Number(start.toFixed(2)), end: Number(Math.min(start + 8, ED.source.duration || start + 8).toFixed(2)), speed: 1 });
    ED.selectedSegment = spec.segments.length - 1;
    scheduleSave();
    renderTimeline();
    renderPanel();
  } else if (action === "seg-remove") {
    if (spec.segments.length <= 1) return;
    spec.segments.splice(ED.selectedSegment, 1);
    ED.selectedSegment = Math.max(0, ED.selectedSegment - 1);
    scheduleSave();
    renderTimeline();
    renderPanel();
  } else if (action === "seg-split") {
    const idx = ED.selectedSegment;
    const seg = spec.segments[idx];
    const splitSrc = outToSrc(ED.time, spec.segments);
    if (!seg || splitSrc <= seg.start + 0.3 || splitSrc >= seg.end - 0.3) {
      toast("Playhead harus di dalam segmen untuk memecah", "bad");
      return;
    }
    spec.segments.splice(idx, 1, { ...seg, end: Number(splitSrc.toFixed(2)) },
      { ...seg, start: Number(splitSrc.toFixed(2)) });
    scheduleSave();
    renderTimeline();
    renderPanel();
  } else if (action === "hook-style" || action === "hook-from-speech") {
    const style = action === "hook-from-speech"
      ? ((ED.spec.texts.find((t) => t.id === "hook") || {}).hook_style || "highlight")
      : (target && target.dataset ? target.dataset.style : "highlight");
    try {
      const res = await api(`/api/clips/${ED.clipId}/hook-overlay`, {
        method: "POST",
        body: { style, source: "speech", enabled: true },
      });
      ED.spec = res.spec;
      ED.summary = res.summary;
      ED.hookReport = res.report || ED.hookReport;
      ED.clip = { ...ED.clip, meta: { ...(ED.clip.meta || {}), dirty: true } };
      ED.dirty = false;
      ED.selectedText = "hook";
      renderOverlay();
      renderPanel();
      await refreshChrome();
      const words = (res.hook && res.hook.words ? res.hook.words.length : 0);
      toast(`Hook "${(res.hook && res.hook.text) || ""}" · ${style} · ${words} kata sinkron`, "ok");
    } catch (err) {
      toast("Gagal memasang hook: " + err.message, "bad");
    }
  } else if (action === "text-add") {
    const start = Number(ED.time.toFixed(2));
    const item = {
      id: "t" + Date.now().toString().slice(-6),
      text: "TEKS BARU",
      start,
      end: Number(Math.min(specDuration(spec), start + 3).toFixed(2)),
      x: 0.5, y: 0.3, size: 72, color: "#FFFFFF", stroke: 8, stroke_color: "#0B0B10",
      box: false, box_color: "#000000", box_opacity: 0.55, bold: true, uppercase: true,
      rotation: 0, anim: "pop", align: "center",
    };
    spec.texts.push(item);
    ED.selectedText = item.id;
    scheduleSave();
    renderPanel();
    renderOverlay();
  } else if (action === "text-remove") {
    spec.texts = spec.texts.filter((t) => t.id !== ED.selectedText);
    ED.selectedText = null;
    scheduleSave();
    renderPanel();
    renderOverlay();
  } else if (action === "text-start-here" || action === "text-end-here") {
    const item = spec.texts.find((t) => t.id === ED.selectedText);
    if (!item) return;
    if (action === "text-start-here") item.start = Number(ED.time.toFixed(2));
    else item.end = Math.max(item.start + 0.3, Number(ED.time.toFixed(2)));
    scheduleSave();
    renderPanel();
    renderOverlay();
  } else if (action === "auto-subtitle") {
    await runAutoSubtitle();
  } else if (action === "sub-shift") {
    const delta = Number(target.dataset.delta || 0);
    try {
      const res = await api(`/api/clips/${ED.clipId}/subtitles`, {
        method: "POST",
        body: { action: "shift", seconds: delta },
      });
      ED.spec = res.spec;
      renderOverlay();
      renderPanel();
      refreshChrome();
      toast(`Caption digeser ${delta > 0 ? "+" : ""}${delta}s`, "ok");
    } catch (err) {
      toast(err.message, "bad");
    }
  } else if (action === "sub-open") {
    const idx = Number(target.dataset.idx);
    ED.selectedSub = ED.selectedSub === idx ? null : idx;
    renderPanel();
  } else if (action === "sub-nudge") {
    const idx = Number(target.dataset.idx);
    const delta = Number(target.dataset.delta || 0.1);
    try {
      const res = await api(`/api/clips/${ED.clipId}/subtitles`, {
        method: "POST",
        body: { action: "nudge", index: idx, seconds: delta },
      });
      ED.spec = res.spec;
      ED.selectedSub = idx;
      renderPanel();
      renderOverlay();
      toast(`Baris ${idx + 1} digeser ${delta > 0 ? "+" : ""}${delta}s`, "ok");
    } catch (err) {
      toast(err.message, "bad");
    }
  } else if (action === "sub-clear") {
    spec.subtitles = [];
    scheduleSave();
    renderPanel();
    renderOverlay();
  } else if (action === "sub-toggle") {
    const idx = Number(target.dataset.idx);
    if (spec.subtitles[idx]) {
      spec.subtitles[idx].hidden = !spec.subtitles[idx].hidden;
      scheduleSave();
      renderPanel();
      renderOverlay();
    }
  } else if (action === "logo-upload") {
    const input = edEl("ed-logo-file");
    if (input) input.click();
  } else if (action === "logo-remove") {
    spec.logo = { path: "", x: 0.5, y: 0.93, width: 0.22, opacity: 1, start: 0, end: 0 };
    scheduleSave();
    renderPanel();
    renderOverlay();
  } else if (action === "download-srt") {
    const lines = (spec.subtitles || []).filter((l) => !l.hidden);
    if (!lines.length) {
      toast("Belum ada caption", "bad");
      return;
    }
    const rows = lines.map((l, i) => `${i + 1}\n${srtTs(l.start)} --> ${srtTs(l.end)}\n${l.text}\n`);
    downloadText(rows.join("\n"), `${(ED.clip.title || "clip").slice(0, 40)}.srt`);
  } else if (action === "upload-yt") {
    try {
      await api(`/api/clips/${ED.clipId}/upload`, { method: "POST", body: {} });
      toast("Upload ke YouTube dimulai", "ok");
    } catch (err) {
      toast(err.message, "bad");
    }
  } else if (action === "cancel-render") {
    target.disabled = true;
    target.textContent = "Membatalkan…";
    try {
      const res = await api(`/api/clips/${ED.clipId}/cancel`, { method: "POST" });
      if (res.cancel_requested) {
        ED.clip = { ...ED.clip, message: "Membatalkan render…" };
        updateEditorRenderControls();
        $$('[data-ed="cancel-render"]').forEach((button) => {
          button.disabled = true;
          button.textContent = "Membatalkan…";
        });
        showRenderBadge("Membatalkan render…", -1);
        toast("Pembatalan render diminta", "ok");
      } else if (res.state === "finishing") {
        target.textContent = "Hampir selesai…";
        toast("Render hampir selesai; pembatalan sudah tidak tersedia.", "warn");
      } else {
        target.disabled = false;
        target.textContent = "Batalkan render";
        toast("Render sudah berhenti", "warn");
      }
    } catch (err) {
      target.disabled = false;
      target.textContent = "Batalkan render";
      toast(err.message, "bad");
    }
  } else if (action === "render") {
    await renderFromEditor();
  }
}

function srtTs(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const ms = Math.round((s % 1) * 1000);
  const total = Math.floor(s);
  return `${String(Math.floor(total / 3600)).padStart(2, "0")}:${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

function downloadText(text, filename) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function runAutoSubtitle() {
  const btn = document.querySelector('[data-ed="auto-subtitle"]');
  if (btn) {
    btn.dataset.label = btn.textContent.trim();
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span>`;
  }
  try {
    const res = await api(`/api/clips/${ED.clipId}/subtitles`, {
      method: "POST",
      body: { action: "regenerate", words_per_line: ED.spec.captions.words_per_line, word_level: true },
    });
    ED.spec = res.spec;
    ED.summary = res.summary;
    ED.dirty = false;
    ED.tab = "caption";
    $$("[data-ed-tab]").forEach((b) => b.classList.toggle("active", b.dataset.edTab === "caption"));
    renderPanel();
    renderTimeline();
    renderOverlay();
    refreshChrome();
    toast(`${(ED.spec.subtitles || []).length} baris caption dibuat dari transkrip`, "ok");
  } catch (err) {
    toast(err.message, "bad");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = btn.dataset.label || "✨ Auto subtitle";
    }
  }
}

async function renderFromEditor() {
  const btns = $$('[data-ed="render"]');
  btns.forEach((btn) => {
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> Merender…`;
  });
  try {
    await saveSpec();
    const res = await api(`/api/clips/${ED.clipId}/render`, { method: "POST" });
    const queued = Boolean(res.queued);
    ED.clip = {
      ...ED.clip,
      status: queued ? "queued" : "rendering",
      progress: 0,
      message: queued ? "Menunggu render…" : "Render sudah berjalan…",
    };
    renderPanel();
    updateEditorRenderControls();
    showRenderBadge(ED.clip.message, 0);
    pollRenderStatus();
  } catch (err) {
    toast(err.message, "bad");
    btns.forEach((btn) => {
      btn.disabled = false;
      btn.innerHTML = ED.clip.has_file ? "Render ulang" : "Render";
    });
    renderPanel();
    updateEditorRenderControls();
  }
}

function updateEditorRenderControls() {
  const topbar = document.querySelector(".ed-topbar");
  const render = topbar && topbar.querySelector('[data-ed="render"]');
  if (!render || !ED.clip) return;
  const queued = ED.clip.status === "queued";
  const rendering = queued || ED.clip.status === "rendering";
  render.disabled = rendering;
  render.innerHTML = rendering
    ? `<span class="spinner"></span> ${queued ? "Antrean" : (Math.round((ED.clip.progress || 0) * 100) || "Merender…")}`
    : (ED.clip.has_file ? "Render ulang" : "Render");

  let cancel = topbar.querySelector('[data-ed="cancel-render"]');
  if (rendering) {
    if (!cancel) {
      render.insertAdjacentHTML("afterend", `<button class="btn small ghost danger" data-ed="cancel-render">Batalkan render</button>`);
      cancel = topbar.querySelector('[data-ed="cancel-render"]');
    }
    const cancelling = (ED.clip.message || "").toLowerCase().startsWith("membatalkan");
    cancel.disabled = cancelling;
    cancel.textContent = cancelling ? "Membatalkan…" : queued ? "Batalkan antrean" : "Batalkan render";
  } else if (cancel) {
    cancel.remove();
  }
}

function showRenderBadge(text, progress) {
  const badge = edEl("ed-render-badge");
  if (!badge) return;
  badge.hidden = false;
  badge.innerHTML = `<div>${esc(text)}</div>${
    progress >= 0 ? `<div class="bar thin"><i style="width:${progress}%"></i></div>` : ""
  }`;
}

function pollRenderStatus() {
  stopPolling();
  state.poll = setInterval(async () => {
    try {
      const clip = await api(`/api/clips/${ED.clipId}`);
      const pct = Math.round((clip.progress || 0) * 100);
      if (clip.status === "queued" || clip.status === "rendering") {
        const queued = clip.status === "queued";
        ED.clip = {
          ...ED.clip,
          status: clip.status,
          progress: clip.progress || 0,
          message: clip.message || (queued ? "Menunggu render…" : "Merender…"),
        };
        updateEditorRenderControls();
        showRenderBadge(ED.clip.message, pct);
        $$('[data-ed="render"]').forEach((btn) => {
          btn.disabled = true;
          btn.innerHTML = queued
            ? `<span class="spinner"></span> Antrean`
            : `<span class="spinner"></span> ${pct}%`;
        });
        $$('[data-ed="cancel-render"]').forEach((cancelBtn) => {
          const cancelling = (clip.message || "").toLowerCase().startsWith("membatalkan");
          cancelBtn.disabled = cancelling;
          cancelBtn.textContent = cancelling ? "Membatalkan…" : queued ? "Batalkan antrean" : "Batalkan render";
        });
      } else {
        stopPolling();
        const badge = edEl("ed-render-badge");
        if (clip.status === "rendered") {
          ED.clip = { ...ED.clip, has_file: true, status: "rendered", progress: 1, message: clip.message || "Clip siap", error: "" };
          ED.liveSourceMode = false;
          showRenderBadge("✓ Render selesai", 100);
          setTimeout(() => {
            if (badge) badge.hidden = true;
          }, 2500);
          toast("Render selesai — siap diunduh atau diupload ke YT / TikTok!", "ok");
          ED.clip.has_file = true;
          renderPreviewSource();
          renderPanel();
          updateEditorRenderControls();
          refreshChrome();
          const dl = edEl("ed-download");
          if (dl) dl.hidden = false;
          $$('[data-ed="render"]').forEach((b) => {
            b.disabled = false;
            b.innerHTML = "Render ulang";
          });
          $$('[data-ed="upload-yt"], [data-ed="upload-tiktok"]').forEach((b) => {
            b.disabled = false;
          });
        } else if (clip.status === "cancelled") {
          ED.clip = { ...ED.clip, status: "cancelled", progress: 0, message: clip.message || "Render dibatalkan", error: "" };
          showRenderBadge("Render dibatalkan", -1);
          renderPanel();
          updateEditorRenderControls();
          refreshChrome();
          setTimeout(() => {
            if (badge) badge.hidden = true;
          }, 3000);
          toast("Render dibatalkan", "warn");
        } else if (clip.status === "error") {
          ED.clip = { ...ED.clip, status: "error", message: clip.message || "Render gagal", error: clip.error || "" };
          showRenderBadge("✗ " + (clip.error || "Render gagal"), 100);
          toast(clip.error || "Render gagal", "bad");
          renderPanel();
          updateEditorRenderControls();
          refreshChrome();
        }
      }
    } catch (err) {
      stopPolling();
    }
  }, 1500);
}

/* ------------------------------------------------------------------ */
/* route entry                                                       */
/* ------------------------------------------------------------------ */
async function renderEditorRoute(clipId) {
  const view = $("#view");
  view.innerHTML = `<div class="empty"><div class="spinner"></div> Memuat editor…</div>`;
  try {
    await renderEditor(clipId);
    if (ED.clip.status === "queued" || ED.clip.status === "rendering") {
      const queued = ED.clip.status === "queued";
      showRenderBadge(ED.clip.message || (queued ? "Menunggu render…" : "Merender…"), Math.round((ED.clip.progress || 0) * 100));
      pollRenderStatus();
    }
    const upload = edEl("ed-logo-file");
    if (upload) {
      upload.addEventListener("change", async () => {
        const file = upload.files && upload.files[0];
        if (!file) return;
        const form = new FormData();
        form.append("file", file);
        try {
          const res = await fetch(`/api/clips/${ED.clipId}/assets`, { method: "POST", body: form });
          const data = await res.json();
          if (!res.ok) throw new Error(data.detail || "Upload logo gagal");
          ED.spec.logo = { ...ED.spec.logo, path: data.path, start: 0, end: 0 };
          scheduleSave(true);
          renderPanel();
          renderOverlay();
          toast("Logo ditambahkan", "ok");
        } catch (err) {
          toast(err.message, "bad");
        }
      });
    }
  } catch (err) {
    view.innerHTML = `<div class="card"><h2>Gagal membuka editor</h2><p class="sub">${esc(err.message)}</p>
      <a class="btn" href="#/projects">← Kembali</a></div>`;
  }
}

/* delegasi klik khusus editor */
document.addEventListener("click", async (e) => {
  const tab = e.target.closest("[data-ed-tab]");
  if (tab) return; // ditangani bindEditorEvents
  const btn = e.target.closest("[data-ed]");
  if (!btn) return;
  e.preventDefault();
  try {
    await editorAction(btn.dataset.ed, btn);
  } catch (err) {
    toast(err.message, "bad");
  }
});
