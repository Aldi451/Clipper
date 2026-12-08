"""API + server Clipper (FastAPI). Jalankan: python run.py"""
from __future__ import annotations

import json
import math
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask

from . import analyze, db, discover, editor, framing, ingest, media, paths, pipeline, speech, tiktok, transcribe, youtube
from .config import (
    APP_NAME, ASSET_DIR, MAX_UPLOAD_BYTES, VERSION, WEB_DIR, WORK_DIR,
    ensure_dirs, ffmpeg_exe, ffmpeg_for_ytdlp, load_settings, update_settings,
)
from .fsutil import safe_rmtree, safe_unlink


def create_app() -> FastAPI:
    ensure_dirs()
    db.init_db()
    db.reset_jobs_on_startup()

    app = FastAPI(title=APP_NAME, version=VERSION, docs_url="/api/docs", redoc_url=None)

    # ------------------------------------------------------------------ #
    # info & settings
    # ------------------------------------------------------------------ #
    _data_cache: dict[str, Any] = {"at": 0.0, "value": None}

    def _data_report() -> dict[str, Any]:
        from . import repair

        now = time.time()
        if _data_cache["value"] is None or now - _data_cache["at"] > 10:
            try:
                _data_cache["value"] = repair.data_folder_report()
            except Exception:  # noqa: BLE001
                _data_cache["value"] = {"stored_paths": 0, "broken_paths": 0}
            _data_cache["at"] = now
        return _data_cache["value"]

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        ffmpeg_ok, ffmpeg_path, ffmpeg_ytdlp = True, "", ""
        try:
            ffmpeg_path = ffmpeg_exe()
        except Exception:
            ffmpeg_ok = False
        # yt-dlp hanya tahu lokasi ffmpeg kalau kita kirim lewat `ffmpeg_location`.
        # Kalau kosong, unduhan video+audio gagal ("ffmpeg is not installed").
        try:
            ffmpeg_ytdlp = ffmpeg_for_ytdlp() or ""
        except Exception:
            ffmpeg_ytdlp = ""
        try:
            import yt_dlp  # type: ignore

            ytdlp_version = getattr(yt_dlp.version, "__version__", "?")
        except Exception:
            ytdlp_version = ""
        try:
            from importlib.metadata import version as package_version

            ytdlp_ejs_version = package_version("yt-dlp-ejs")
        except Exception:
            ytdlp_ejs_version = ""
        try:
            from importlib.metadata import version as package_version

            deno_version = package_version("deno")
        except Exception:
            deno_version = ""
        try:
            import faster_whisper  # type: ignore  # noqa: F401

            whisper_ok = True
        except Exception:
            whisper_ok = False
        try:
            ejs_tuple = tuple(int(part) for part in ytdlp_ejs_version.split(".")[:3])
            deno_tuple = tuple(int(part) for part in deno_version.split(".")[:3])
            ytdlp_runtime_ready = ejs_tuple >= (0, 8, 0) and deno_tuple >= (2, 9, 8)
        except (TypeError, ValueError):
            ytdlp_runtime_ready = False

        # yt-dlp berbasis tanggal rilis. Versi di bawah baseline perlu diperbarui;
        # di Python 3.11+ beri peringatan juga kalau rilisnya lebih tua dari 45 hari.
        minimum_ytdlp = (2026, 10, 21)
        ytdlp_minimum_ok = False
        ytdlp_age_days = None
        try:
            parts = ytdlp_version.split(".")
            if len(parts) >= 3:
                from datetime import date

                version_tuple = tuple(int(part) for part in parts[:3])
                ytdlp_minimum_ok = version_tuple >= minimum_ytdlp
                released = date(*version_tuple)
                ytdlp_age_days = (date.today() - released).days
        except Exception:
            ytdlp_age_days = None

        return {
            "app": APP_NAME,
            "version": VERSION,
            "ffmpeg": ffmpeg_ok,
            "ffmpeg_path": ffmpeg_path,
            # lokasi yang dikirim ke yt-dlp; kosong = merge video+audio akan gagal
            "ffmpeg_ytdlp": ffmpeg_ytdlp,
            "ytdlp": bool(ytdlp_version),
            "ytdlp_version": ytdlp_version,
            "ytdlp_age_days": ytdlp_age_days,
            "ytdlp_outdated": bool(
                ytdlp_version and (
                    not ytdlp_minimum_ok
                    or (
                        sys.version_info >= (3, 11)
                        and ytdlp_age_days is not None
                        and ytdlp_age_days > 45
                    )
                )
            ),
            "ytdlp_ejs_version": ytdlp_ejs_version,
            "deno_version": deno_version,
            "ytdlp_runtime_ready": ytdlp_runtime_ready,
            "whisper": whisper_ok,
            "whisper_model": transcribe.current_model(),
            "whisper_model_ready": transcribe.model_downloaded(transcribe.current_model()),
            "youtube": youtube.is_connected(),
            "cookies": ingest.cookie_summary().get("configured", False),
            "tiktok": tiktok.ready(),
            "tiktok_login": tiktok.logged_in(),
            # ringkasan folder data: memudahkan memastikan Clipper melihat data yang benar
            "data": paths.data_summary(),
            # berapa path media di DB yang masih menunjuk folder lama
            "paths": {
                "stored": _data_report()["stored_paths"],
                "broken": _data_report()["broken_paths"],
            },
            "jobs": len(db.list_jobs(limit=100000)),
            "clips": len(db.list_clips()),
            "cpu": os.cpu_count() or 1,
            "busy": pipeline.busy_state(),
        }

    @app.get("/api/data")
    def get_data_info() -> dict[str, Any]:
        """Info folder data + berapa path media yang masih menunjuk folder lama."""
        from . import repair

        return {"ok": True, **repair.data_folder_report(), "summary": paths.data_summary()}

    @app.post("/api/data/repair")
    def repair_data_paths() -> dict[str, Any]:
        """Tulis ulang path absolut lama di database ke folder data sekarang."""
        from . import repair

        ok, message = repair.relocate_paths()
        _data_cache["value"] = None  # paksa /api/health menghitung ulang
        return {"ok": ok, "message": message, "report": repair.data_folder_report()}

    @app.get("/api/settings")
    def get_settings() -> dict[str, Any]:
        settings = load_settings()
        settings.pop("yt_client_secret", None)
        gemini_key = str(settings.pop("gemini_api_key", "") or "").strip()
        settings["gemini_api_key_configured"] = bool(gemini_key)
        return settings

    @app.patch("/api/settings")
    def patch_settings(patch: dict[str, Any] = Body(...)) -> dict[str, Any]:
        saved = update_settings(patch)
        saved.pop("yt_client_secret", None)
        gemini_key = str(saved.pop("gemini_api_key", "") or "").strip()
        saved["gemini_api_key_configured"] = bool(gemini_key)
        return saved

    # ------------------------------------------------------------------ #
    # cookies yt-dlp (video terbatas usia / perlu login)
    # ------------------------------------------------------------------ #
    @app.get("/api/settings/cookies")
    def get_cookies() -> dict[str, Any]:
        return ingest.cookie_summary()

    @app.post("/api/settings/cookies")
    def upload_cookies(file: UploadFile = File(...)) -> Any:
        raw = file.file.read()
        if len(raw) > 2 * 1024 * 1024:
            raise HTTPException(413, "File cookies terlalu besar (maks 2 MB)")
        try:
            text = raw.decode("utf-8", "replace")
            summary = ingest.save_cookies(text)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        return {"ok": True, **summary}

    @app.post("/api/settings/cookies/text")
    def paste_cookies(payload: dict[str, Any] = Body(...)) -> Any:
        try:
            summary = ingest.save_cookies(str(payload.get("text") or ""))
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        return {"ok": True, **summary}

    @app.delete("/api/settings/cookies")
    def remove_cookies() -> dict[str, Any]:
        return {"ok": True, **ingest.clear_cookies()}

    # ------------------------------------------------------------------ #
    # project / job
    # ------------------------------------------------------------------ #
    def _enrich_job_summary(job: dict[str, Any], clips: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        if clips is None:
            clips = db.list_clips(job["id"])
        for clip in clips:
            clip["has_file"] = bool(clip.get("file")) and paths.media_exists(clip["file"])
            clip["is_manual"] = pipeline.is_manual_clip(clip)
        ai_clips = [c for c in clips if not c.get("is_manual")]
        manual_clips = [c for c in clips if c.get("is_manual")]
        job["clip_count"] = len(clips)
        job["ai_clip_count"] = len(ai_clips)
        job["manual_clip_count"] = len(manual_clips)
        job["ai_rendered_count"] = sum(1 for c in ai_clips if c.get("has_file"))
        job["manual_rendered_count"] = sum(1 for c in manual_clips if c.get("has_file"))
        job["uploaded_count"] = sum(1 for c in clips if c["status"] == "uploaded")
        job["thumb"] = next((c["thumb"] for c in clips if c.get("thumb")), "")
        job["thumb_clip"] = next((c["id"] for c in clips if c.get("thumb")), "")
        src_path = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / job["id"],))
        job["has_source"] = bool(src_path and src_path.exists())
        return job

    @app.get("/api/jobs")
    def api_jobs(limit: int = 50) -> list[dict[str, Any]]:
        jobs = db.list_jobs(limit=max(1, min(200, limit)))
        for job in jobs:
            _enrich_job_summary(job)
        return jobs

    @app.get("/api/jobs/{job_id}")
    def api_job(job_id: str) -> dict[str, Any]:
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        clips = db.list_clips(job_id)
        _enrich_job_summary(job, clips)
        job["clips"] = clips
        job["settings_snapshot"] = {
            k: load_settings().get(k) for k in ("min_clip_seconds", "max_clip_seconds", "target_clips")
        }
        return job

    @app.post("/api/jobs/url")
    def create_from_url(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        url = str(payload.get("url") or "").strip()
        if not ingest.is_url(url):
            raise HTTPException(400, "Link tidak valid (harus diawali http/https)")
        job = db.create_job("url", source=url, title=str(payload.get("title") or "").strip())
        if payload.get("auto_ai"):
            pipeline.start_analysis(job["id"])
        else:
            pipeline.start_prepare(job["id"])
        return _enrich_job_summary(job, [])

    @app.post("/api/jobs/local")
    def create_from_local(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        raw = str(payload.get("path") or "").strip().strip('"')
        path = Path(raw).expanduser().resolve()
        if not path.exists() or not path.is_file():
            raise HTTPException(400, f"File tidak ditemukan di server: {path}")
        job = db.create_job("local", source=str(path), source_path=str(path),
                            title=str(payload.get("title") or path.stem))
        if payload.get("auto_ai"):
            pipeline.start_analysis(job["id"])
        else:
            pipeline.start_prepare(job["id"])
        return _enrich_job_summary(job, [])

    @app.post("/api/jobs/upload")
    def create_from_upload(
        file: UploadFile = File(...),
        title: str = "",
    ) -> dict[str, Any]:
        ext = Path(file.filename or "").suffix.lower()
        if ext and ext not in ingest.ALLOWED_EXT:
            raise HTTPException(400, f"Format {ext} belum didukung")
        saved = ingest.save_upload(file.file, file.filename or "video.mp4")
        if saved.stat().st_size > MAX_UPLOAD_BYTES:
            safe_unlink(saved)
            raise HTTPException(413, "File terlalu besar")
        job = db.create_job("upload", source=file.filename or saved.name,
                            source_path=str(saved), title=title.strip() or saved.stem)
        pipeline.start_prepare(job["id"])
        return _enrich_job_summary(job, [])

    @app.post("/api/jobs/{job_id}/start-ai")
    def start_job_ai(job_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        force = bool(payload.get("force"))
        clips = db.list_clips(job_id)
        ai_clips = [c for c in clips if not pipeline.is_manual_clip(c)]
        manual_clips = [c for c in clips if pipeline.is_manual_clip(c)]
        if ai_clips and not force:
            for c in ai_clips:
                c["has_file"] = bool(c.get("file")) and paths.media_exists(c["file"])
                c["is_manual"] = False
            return {
                "ok": True,
                "already_exists": True,
                "started": False,
                "ai_clip_count": len(ai_clips),
                "manual_clip_count": len(manual_clips),
                "clips": ai_clips,
            }
        db.update_job(
            job_id,
            status="queued",
            stage="antre",
            progress=0.02,
            error="",
            message="Menyiapkan Render Hook AI…",
        )
        pipeline.start_analysis(job_id)
        return {
            "ok": True,
            "already_exists": False,
            "started": True,
            "ai_clip_count": len(ai_clips),
            "manual_clip_count": len(manual_clips),
        }

    @app.post("/api/jobs/{job_id}/start-manual")
    def start_job_manual(job_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        create_new = bool(payload.get("create_new"))
        clips = db.list_clips(job_id)
        manual_clips = [c for c in clips if pipeline.is_manual_clip(c)]
        ai_clips = [c for c in clips if not pipeline.is_manual_clip(c)]
        if manual_clips and not create_new:
            for c in manual_clips:
                c["has_file"] = bool(c.get("file")) and paths.media_exists(c["file"])
                c["is_manual"] = True
            return {
                "ok": True,
                "already_exists": True,
                "created": False,
                "manual_clip_count": len(manual_clips),
                "ai_clip_count": len(ai_clips),
                "active_clip_id": manual_clips[0]["id"],
                "clips": manual_clips,
            }

        source_path = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / job_id,))
        dur_total = float(job.get("duration") or 0.0)
        if source_path and source_path.exists() and dur_total <= 0:
            try:
                info = media.probe(source_path)
                dur_total = float(info.duration or 0.0)
                db.update_job(job_id, duration=info.duration, width=info.width, height=info.height)
                job["duration"] = info.duration
                job["width"] = info.width
                job["height"] = info.height
            except Exception:
                pass

        req_start = max(0.0, float(payload.get("start") or 0.0))
        default_dur = min(60.0, max(15.0, dur_total - req_start)) if dur_total > 0 else 60.0
        req_dur = max(2.0, float(payload.get("duration") or default_dur))
        if dur_total > 0 and req_start + req_dur > dur_total:
            req_dur = max(2.0, dur_total - req_start)

        framing_meta: dict[str, Any] = {}
        if source_path and source_path.exists() and framing.available():
            try:
                source_meta = (job.get("meta") or {}).get("source_meta") or {}
                ctx = {
                    **(source_meta if isinstance(source_meta, dict) else {}),
                    "job_title": str(job.get("title") or ""),
                }
                framing_meta = framing.analyze(source_path, req_start, min(req_dur, 45.0), context=ctx)
            except Exception:
                framing_meta = {}

        idx_num = len(manual_clips) + 1
        base_title = str(payload.get("title") or "").strip() or (
            f"{(job.get('title') or 'Video')[:56]} · Manual #{idx_num}"
        )
        clip = db.create_clip(
            job_id,
            idx=len(clips),
            start=round(req_start, 3),
            duration=round(req_dur, 3),
            score=100.0,
            title=base_title,
            hook=base_title[:48],
            hashtags=load_settings().get("yt_hashtags", "#Shorts"),
            description=base_title,
            status="suggested",
            meta={
                "manual": True,
                "origin": "manual",
                "framing": framing_meta,
                "caption": True,
            },
        )
        transcript = transcribe.load_transcript(job_id)
        spec = editor.load_or_create_spec(clip, transcript, dur_total, load_settings())
        clip = db.update_clip(clip["id"], spec=json.dumps(spec, ensure_ascii=False)) or clip
        clip["has_file"] = False
        clip["is_manual"] = True
        return {
            "ok": True,
            "already_exists": False,
            "created": True,
            "manual_clip_count": len(manual_clips) + 1,
            "ai_clip_count": len(ai_clips),
            "active_clip_id": clip["id"],
            "clip": clip,
            "clips": [*manual_clips, clip],
        }

    @app.post("/api/jobs/{job_id}/retry")
    def retry_job(job_id: str) -> dict[str, Any]:
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        db.update_job(job_id, status="queued", stage="antre", progress=0.0, error="", message="")
        prepared = bool((job.get("meta") or {}).get("prepared"))
        if prepared:
            pipeline.start_analysis(job_id)
        else:
            pipeline.start_prepare(job_id)
        return {"ok": True, "stage": "analysis" if prepared else "prepare"}

    @app.post("/api/jobs/{job_id}/cancel")
    def cancel_job(job_id: str) -> dict[str, Any]:
        if not db.get_job(job_id):
            raise HTTPException(404, "Project tidak ditemukan")
        outcome = pipeline.cancel_job(job_id)
        return {"ok": True, "cancel_requested": outcome == "requested", "state": outcome}

    @app.post("/api/jobs/{job_id}/render")
    def render_all(job_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        only_dirty = bool(payload.get("only_dirty"))
        mode = str(payload.get("mode") or "").strip().lower() or None
        queued = pipeline.render_job_all(job_id, only_dirty=only_dirty, mode=mode)
        return {"ok": True, "queued": queued, "clips": len(db.list_clips(job_id))}

    @app.get("/api/jobs/{job_id}/export.zip")
    def export_job_zip(job_id: str, ids: str | None = None) -> Response:
        """Unduh seluruh render project, atau hanya clip yang dipilih di UI."""
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        clips = db.list_clips(job_id)
        if ids is not None:
            requested = list(dict.fromkeys(part.strip() for part in ids.split(",") if part.strip()))
            if not requested:
                raise HTTPException(400, "Pilih minimal satu clip untuk diunduh")
            by_id = {clip["id"]: clip for clip in clips}
            invalid = [clip_id for clip_id in requested if clip_id not in by_id]
            if invalid:
                raise HTTPException(400, "Ada clip pilihan yang bukan bagian dari project ini")
            clips = [by_id[clip_id] for clip_id in requested]

        ready: list[tuple[dict[str, Any], Path]] = []
        for clip in clips:
            resolved = paths.resolve_media_path(
                clip.get("file"), (WORK_DIR / job_id,)
            )
            if resolved is not None and resolved.is_file():
                ready.append((clip, resolved))
        if not ready:
            raise HTTPException(404, "Belum ada clip hasil render untuk diunduh")

        job_dir = WORK_DIR / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(prefix="clips_", suffix=".zip", dir=str(job_dir))
        os.close(fd)
        archive_path = Path(temp_name)
        used_names: set[str] = set()
        try:
            with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_STORED) as archive:
                for clip, media_path in ready:
                    title = re.sub(r"[^\w. -]+", "_", str(clip.get("title") or "clip"))
                    title = title.strip(" ._")[:70] or "clip"
                    arcname = f"{int(clip.get('idx') or 0) + 1:02d}_{title}.mp4"
                    if arcname in used_names:
                        arcname = f"{int(clip.get('idx') or 0) + 1:02d}_{title}_{clip['id']}.mp4"
                    used_names.add(arcname)
                    archive.write(media_path, arcname)
        except Exception:
            safe_unlink(archive_path)
            raise

        job_title = re.sub(r"[^\w. -]+", "_", str(job.get("title") or "clips"))
        filename = f"{job_title.strip(' ._')[:70] or 'clips'}.zip"
        return FileResponse(
            archive_path,
            media_type="application/zip",
            filename=filename,
            background=BackgroundTask(safe_unlink, archive_path),
        )

    @app.delete("/api/jobs/{job_id}")
    def delete_job(job_id: str) -> dict[str, Any]:
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        for clip in db.list_clips(job_id):
            for key in ("file", "thumb"):
                if clip.get(key):
                    safe_unlink(paths.resolve_media_path(clip[key], (WORK_DIR / job_id,))
                                or clip[key])
            srt = (clip.get("meta") or {}).get("srt")
            if srt:
                safe_unlink(paths.resolve_media_path(srt, (WORK_DIR / job_id,)) or srt)
        # path sumber bisa menunjuk folder/berkas di lokasi lama → cari yang sekarang
        source_path = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / job_id,)) \
            or job.get("source_path")
        db.delete_job(job_id)
        safe_rmtree(WORK_DIR / job_id)
        if source_path:
            p = Path(source_path)
            if p.is_dir():
                safe_rmtree(p)
            else:
                safe_unlink(p)
        return {"ok": True}

    @app.get("/api/jobs/{job_id}/transcript")
    def job_transcript(job_id: str) -> dict[str, Any]:
        data = transcribe.load_transcript(job_id)
        if not data:
            raise HTTPException(404, "Transkrip belum tersedia")
        return data

    # ------------------------------------------------------------------ #
    # clips
    # ------------------------------------------------------------------ #
    @app.get("/api/clips")
    def all_clips(job_id: str | None = None) -> list[dict[str, Any]]:
        clips = db.list_clips(job_id)
        for clip in clips:
            clip["has_file"] = bool(clip.get("file")) and paths.media_exists(clip["file"])
        return clips

    @app.post("/api/jobs/{job_id}/clips")
    def add_manual_clip(job_id: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        try:
            start = max(0.0, float(payload.get("start") or 0))
            duration = max(2.0, float(payload.get("duration") or 30))
        except (TypeError, ValueError):
            raise HTTPException(400, "start/duration tidak valid")
        title = str(payload.get("title") or "").strip() or f"Clip manual {start:.0f}s"
        clip = db.create_clip(
            job_id, idx=len(db.list_clips(job_id)), start=start, duration=duration,
            score=float(payload.get("score") or 100.0), title=title,
            hook=title[:48], hashtags=load_settings().get("yt_hashtags", "#Shorts"),
            description=title, status="suggested", meta={"manual": True, "origin": "manual", "caption": True},
        )
        transcript = transcribe.load_transcript(job_id)
        spec = editor.load_or_create_spec(clip, transcript, float(job.get("duration") or 0), load_settings())
        clip = db.update_clip(clip["id"], spec=json.dumps(spec, ensure_ascii=False)) or clip
        clip["has_file"] = False
        clip["is_manual"] = True
        return clip

    @app.get("/api/clips/{clip_id}")
    def get_clip(clip_id: str) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        clip["has_file"] = bool(clip.get("file")) and paths.media_exists(clip["file"])
        return clip

    @app.post("/api/jobs/{job_id}/clips/batch-meta")
    def batch_clip_meta(job_id: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        if not db.get_job(job_id):
            raise HTTPException(404, "Project tidak ditemukan")
        raw_ids = payload.get("ids")
        if not isinstance(raw_ids, list) or not raw_ids:
            raise HTTPException(400, "Pilih minimal satu clip")
        ids = list(dict.fromkeys(str(value).strip() for value in raw_ids if str(value).strip()))
        if not ids or len(ids) > 500:
            raise HTTPException(400, "Jumlah clip pilihan tidak valid")

        changes: dict[str, Any] = {}
        action = str(payload.get("action") or "").strip().lower()
        if "starred" in payload:
            if not isinstance(payload["starred"], bool):
                raise HTTPException(400, "starred harus bernilai true atau false")
            changes["starred"] = payload["starred"]
        elif action in ("star", "unstar"):
            changes["starred"] = action == "star"

        workflow_status = payload.get("workflow_status")
        if workflow_status is None and action == "approve":
            workflow_status = "approved"
        if workflow_status is not None:
            workflow_status = str(workflow_status).strip().lower()
            if workflow_status not in {"draft", "review", "approved", "posted"}:
                raise HTTPException(400, "workflow_status harus draft, review, approved, atau posted")
            changes["workflow_status"] = workflow_status
        if not changes:
            raise HTTPException(400, "Tidak ada perubahan metadata yang diminta")

        clips_by_id = {clip["id"]: clip for clip in db.list_clips(job_id)}
        missing = [clip_id for clip_id in ids if clip_id not in clips_by_id]
        if missing:
            raise HTTPException(400, "Ada clip pilihan yang bukan bagian dari project ini")
        for clip_id in ids:
            meta = dict(clips_by_id[clip_id].get("meta") or {})
            meta.update(changes)
            db.update_clip(clip_id, meta=meta)
        return {
            "ok": True,
            "updated": len(ids),
            "clips": [db.get_clip(clip_id) for clip_id in ids],
        }

    @app.patch("/api/clips/{clip_id}")
    def patch_clip(clip_id: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        patch: dict[str, Any] = {}
        for key in ("title", "hook", "description", "hashtags"):
            if key in payload:
                patch[key] = str(payload[key])[:5000]
        for key in ("start", "duration"):
            if key in payload:
                try:
                    patch[key] = round(max(0.0, float(payload[key])), 3)
                except (TypeError, ValueError):
                    raise HTTPException(400, f"{key} tidak valid")
        meta = dict(clip.get("meta") or {})
        if "focus" in payload:
            try:
                meta["focus"] = max(0.0, min(1.0, float(payload["focus"])))
                patch["meta"] = meta
            except (TypeError, ValueError):
                pass
        if "captions" in payload:
            meta["captions"] = bool(payload["captions"])
            patch["meta"] = meta
        if "starred" in payload:
            if not isinstance(payload["starred"], bool):
                raise HTTPException(400, "starred harus bernilai true atau false")
            meta["starred"] = payload["starred"]
            patch["meta"] = meta
        if "workflow_status" in payload:
            workflow_status = str(payload["workflow_status"] or "").strip().lower()
            if workflow_status not in {"draft", "review", "approved", "posted"}:
                raise HTTPException(400, "workflow_status harus draft, review, approved, atau posted")
            meta["workflow_status"] = workflow_status
            patch["meta"] = meta
        # perubahan yang memengaruhi hasil video → tandai perlu render ulang
        rerender_keys = {"start", "duration", "hook", "focus", "captions"}
        if rerender_keys & set(patch) and clip.get("file"):
            meta = dict(patch.get("meta") or clip.get("meta") or {})
            if meta.get("dirty") is not True:
                meta["dirty"] = True
                patch["meta"] = meta
        if "hook" in patch and patch["hook"] != (clip.get("hook") or ""):
            # hook berubah → nilai ulang kekuatannya dan cocokkan dengan ucapan
            job = db.get_job(clip["job_id"]) or {}
            merged = {**clip, **patch}
            hook_text = patch["hook"].strip()
            meta = dict(patch.get("meta") or meta)
            if hook_text:
                info = analyze.hook_assessment(hook_text)
                info["variants"] = analyze.hook_variants(hook_text, limit=4)
                meta["hook"] = info
                features = dict(meta.get("features") or {})
                features["hook_score"] = float(info.get("score") or 0.0)
                meta["features"] = features
            meta["hook_speech"] = _hook_speech_report(job, merged, hook_text)
            patch["meta"] = meta
        if patch:
            db.update_clip(clip_id, **patch)
        return db.get_clip(clip_id)  # type: ignore[return-value]

    @app.delete("/api/clips/{clip_id}")
    def delete_clip(clip_id: str) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        for key in ("file", "thumb"):
            if clip.get(key):
                safe_unlink(paths.resolve_media_path(clip[key], (WORK_DIR / clip["job_id"],))
                            or clip[key])
        srt = (clip.get("meta") or {}).get("srt")
        if srt:
            safe_unlink(paths.resolve_media_path(srt, (WORK_DIR / clip["job_id"],)) or srt)
        db.delete_clip(clip_id)
        return {"ok": True}

    @app.post("/api/clips/{clip_id}/cancel")
    def cancel_clip_render(clip_id: str) -> dict[str, Any]:
        if not db.get_clip(clip_id):
            raise HTTPException(404, "Clip tidak ditemukan")
        outcome = pipeline.cancel_render(clip_id)
        return {"ok": True, "cancel_requested": outcome == "requested", "state": outcome}

    @app.post("/api/clips/{clip_id}/render")
    def render_clip(clip_id: str) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        if clip["status"] == "uploaded":
            raise HTTPException(400, "Clip ini sudah terupload")
        queued = pipeline.start_render(clip_id)
        return {"ok": True, "queued": queued, "already_running": not queued}

    @app.post("/api/clips/{clip_id}/upload")
    def upload_clip(clip_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        if not clip.get("file") or not paths.media_exists(
            clip["file"], (WORK_DIR / clip.get("job_id", ""),)
        ):
            raise HTTPException(400, "Render clip dulu sebelum upload")
        target = str(payload.get("target") or "youtube").lower()
        if target not in ("youtube", "tiktok", "both"):
            raise HTTPException(400, "Target upload tidak dikenal")
        if target in ("youtube", "both") and not youtube.is_connected():
            raise HTTPException(400, "Hubungkan akun YouTube dulu di tab YouTube")
        if target in ("tiktok", "both") and not tiktok.ready():
            raise HTTPException(
                400, "Dukungan TikTok belum siap — buka halaman TikTok di Clipper lalu pasang dulu"
            )
        if payload.get("privacy"):
            update_settings({"yt_privacy": str(payload["privacy"])})
        pipeline.start_upload(clip_id, target)
        return {"ok": True, "target": target}

    @app.post("/api/clips/upload-all")
    def upload_all(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        job_id = payload.get("job_id")
        target = str(payload.get("target") or "youtube").lower()
        mode = str(payload.get("mode") or "").strip().lower() or None
        if target not in ("youtube", "tiktok", "both"):
            raise HTTPException(400, "Target upload tidak dikenal")
        if target in ("youtube", "both") and not youtube.is_connected():
            raise HTTPException(400, "Hubungkan akun YouTube dulu di tab YouTube")
        if target in ("tiktok", "both") and not tiktok.ready():
            raise HTTPException(400, "Dukungan TikTok belum siap — pasang dulu di halaman TikTok")
        clips = db.list_clips(job_id)
        queued = 0
        for clip in clips:
            if mode == "ai" and pipeline.is_manual_clip(clip):
                continue
            if mode == "manual" and not pipeline.is_manual_clip(clip):
                continue
            if not clip.get("file") or not paths.media_exists(clip["file"]):
                continue
            done = clip.get("yt_id") if target == "youtube" else clip.get("tk_id") if target == "tiktok" else (
                clip.get("yt_id") and clip.get("tk_id"))
            if done:
                continue
            pipeline.start_upload(clip["id"], target)
            queued += 1
        return {"ok": True, "queued": queued, "target": target}

    # ------------------------------------------------------------------ #
    # media streaming (support Range supaya bisa di-seek di browser)
    # ------------------------------------------------------------------ #
    def _stream(path: Path, request: Request, download_name: str | None = None) -> Response:
        if not path.exists():
            raise HTTPException(404, "File tidak ditemukan")
        size = path.stat().st_size
        media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        range_header = request.headers.get("range") or request.headers.get("Range")
        headers: dict[str, str] = {"Accept-Ranges": "bytes", "Cache-Control": "no-store"}
        if download_name:
            headers["Content-Disposition"] = f'attachment; filename="{download_name}"'
        start, end = 0, size - 1
        if range_header:
            m = re.match(r"bytes=(\d*)-(\d*)", range_header)
            if m:
                g1, g2 = m.groups()
                if g1:
                    start = int(g1)
                if g2:
                    end = min(int(g2), size - 1)
                elif g1:
                    end = size - 1
                if start > end or start >= size:
                    return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
                length = end - start + 1
                headers["Content-Range"] = f"bytes {start}-{end}/{size}"
                headers["Content-Length"] = str(length)

                def chunked():  # type: ignore[no-untyped-def]
                    with path.open("rb") as fh:
                        fh.seek(start)
                        remaining = length
                        while remaining > 0:
                            data = fh.read(min(1024 * 512, remaining))
                            if not data:
                                break
                            remaining -= len(data)
                            yield data

                return StreamingResponse(chunked(), status_code=206, media_type=media_type, headers=headers)
        headers["Content-Length"] = str(size)
        return FileResponse(path, media_type=media_type, headers=headers)

    @app.get("/api/clips/{clip_id}/video")
    def clip_video(clip_id: str, request: Request) -> Response:
        clip = db.get_clip(clip_id)
        if not clip or not clip.get("file"):
            raise HTTPException(404, "Video belum dirender")
        resolved = paths.resolve_media_path(clip["file"], (WORK_DIR / clip.get("job_id", ""),))
        if resolved is None:
            raise HTTPException(404, "File video clip tidak ditemukan (folder data mungkin dipindah — "
                                     "jalankan repair.bat)")
        return _stream(resolved, request)

    @app.get("/api/clips/{clip_id}/download")
    def clip_download(clip_id: str) -> Response:
        clip = db.get_clip(clip_id)
        if not clip or not clip.get("file"):
            raise HTTPException(404, "Video belum dirender")
        safe = re.sub(r"[^\w\-. ]+", "_", clip.get("title") or "clip")
        resolved = paths.resolve_media_path(clip["file"], (WORK_DIR / clip.get("job_id", ""),))
        if resolved is None:
            raise HTTPException(404, "File video clip tidak ditemukan — jalankan repair.bat")
        return FileResponse(resolved, media_type="video/mp4",
                            filename=f"{safe[:60] or 'clip'}.mp4")

    @app.get("/api/clips/{clip_id}/thumb")
    def clip_thumb(clip_id: str) -> Response:
        clip = db.get_clip(clip_id)
        thumb = paths.resolve_media_path(clip.get("thumb") if clip else None,
                                         (WORK_DIR / (clip or {}).get("job_id", ""),))
        if not clip or thumb is None:
            raise HTTPException(404, "Thumbnail belum ada")
        return FileResponse(thumb, media_type="image/jpeg")

    @app.get("/api/clips/{clip_id}/cover")
    def clip_cover(clip_id: str, t: float = 0.0, original: bool = False) -> Response:
        """Ambil frame cover 1080×1920 dari hasil render atau video sumber."""
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        if not math.isfinite(t) or t < 0:
            raise HTTPException(400, "Timestamp harus berupa angka positif")

        input_path: Path | None = None
        timestamp = float(t)
        if not original:
            input_path = paths.resolve_media_path(
                clip.get("file"), (WORK_DIR / clip.get("job_id", ""),)
            )
        if input_path is None:
            job = db.get_job(clip["job_id"]) or {}
            input_path = paths.resolve_media_path(
                job.get("source_path"), (WORK_DIR / clip["job_id"],)
            )
            if input_path is None:
                raise HTTPException(404, "Video render maupun sumber tidak ditemukan")
            if not original:
                timestamp += max(0.0, float(clip.get("start") or 0.0))
        if not input_path.is_file():
            raise HTTPException(404, "File video tidak ditemukan")

        job_dir = WORK_DIR / clip["job_id"]
        job_dir.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(
            prefix=f"cover_{clip_id[:32]}_", suffix=".png", dir=str(job_dir)
        )
        os.close(fd)
        cover_path = Path(temp_name)
        try:
            ffmpeg = ffmpeg_exe()
        except Exception as exc:  # noqa: BLE001
            safe_unlink(cover_path)
            raise HTTPException(500, f"ffmpeg tidak tersedia: {exc}") from exc
        command = [
            ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
            "-ss", f"{timestamp:.3f}", "-i", str(input_path),
            "-frames:v", "1", "-an",
            "-vf", "scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,"
                   "crop=1080:1920,setsar=1",
            "-c:v", "png", str(cover_path),
        ]
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=90, check=False)
        except subprocess.TimeoutExpired:
            safe_unlink(cover_path)
            raise HTTPException(504, "Pembuatan cover terlalu lama")
        except Exception as exc:  # noqa: BLE001
            safe_unlink(cover_path)
            raise HTTPException(500, f"Gagal menjalankan ffmpeg: {exc}") from exc
        if result.returncode != 0 or not cover_path.exists() or cover_path.stat().st_size <= 0:
            safe_unlink(cover_path)
            detail = (result.stderr or "Tidak ada frame pada timestamp ini").strip()[-500:]
            raise HTTPException(422, f"Gagal mengambil frame cover: {detail}")
        return FileResponse(
            cover_path,
            media_type="image/png",
            filename=f"{clip_id}_cover.png",
            background=BackgroundTask(safe_unlink, cover_path),
        )

    @app.get("/api/jobs/{job_id}/source")
    def job_source(job_id: str, request: Request) -> Response:
        job = db.get_job(job_id)
        if not job or not job.get("source_path"):
            raise HTTPException(404, "Sumber tidak ditemukan")
        resolved = paths.resolve_media_path(job["source_path"], (WORK_DIR / job_id,))
        if resolved is None:
            raise HTTPException(404, "File sumber tidak ditemukan (folder data mungkin dipindah — "
                                     "jalankan repair.bat)")
        return _stream(resolved, request)

    # ------------------------------------------------------------------ #
    # video editor (timeline, teks, subtitle, template, export 4K)
    # ------------------------------------------------------------------ #
    @app.get("/api/editor/meta")
    def editor_meta() -> dict[str, Any]:
        payload = editor.templates_payload()
        payload["fonts"] = [
            "Inter", "Arial", "Helvetica", "DejaVu Sans", "Roboto", "Montserrat",
            "Poppins", "Impact", "Oswald", "Bebas Neue", "Verdana", "Georgia",
        ]
        return payload

    @app.get("/api/clips/{clip_id}/editor")
    def clip_editor_state(clip_id: str) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        job = db.get_job(clip["job_id"])
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        settings = load_settings()
        source_path = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / job["id"],))
        if source_path is None:
            raise HTTPException(400, "File sumber sudah tidak ada — jalankan repair.bat atau "
                                     "analisis ulang project")
        info = media.probe(source_path)
        transcript = transcribe.load_transcript(job["id"])
        if settings.get("auto_framing", True):
            try:
                from . import framing as framing_module

                cur_framing = ((clip.get("meta") or {}).get("framing") or {})
                if (
                    framing_module.available()
                    and int(cur_framing.get("detector_v") or 0) < framing_module.DETECTOR_VERSION
                ):
                    ctx = _clip_framing_context(job, clip)
                    f_res = framing_module.analyze(
                        source_path, clip.get("start") or 0, clip.get("duration") or 0, context=ctx,
                    )
                    _store_framing(clip, f_res)
                    clip = db.get_clip(clip_id) or clip
            except Exception:
                pass
        spec = editor.load_or_create_spec(clip, transcript, float(info.duration or 0), settings)
        project_clips = db.list_clips(job["id"])
        for pc in project_clips:
            pc["has_file"] = bool(pc.get("file")) and paths.media_exists(pc["file"])
            pc["is_manual"] = pipeline.is_manual_clip(pc)
        return {
            "clip": {
                **clip,
                "has_file": bool(clip.get("file")) and paths.media_exists(clip["file"]),
                "is_manual": pipeline.is_manual_clip(clip),
            },
            "job": {"id": job["id"], "title": job.get("title"), "duration": job.get("duration") or info.duration},
            "project_clips": project_clips,
            "source": {
                "duration": info.duration, "width": info.width, "height": info.height,
                "has_audio": info.has_audio, "fps": info.fps,
                "has_video": info.has_video,
                "has_real_video": info.has_real_video,
                "attached_pic": info.attached_pic,
                "warning": editor.source_warning(info),
            },
            "spec": spec,
            "summary": editor.summarize(spec),
            "hook_report": editor.hook_report(clip, transcript, spec["segments"]),
            "transcript_available": bool(transcript and transcript.get("segments")),
            "meta": editor.templates_payload(),
        }

    @app.put("/api/clips/{clip_id}/spec")
    def save_clip_spec(clip_id: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        job = db.get_job(clip["job_id"])
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        source_path = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / job["id"],))
        duration = float(job.get("duration") or 0)
        if source_path is not None:
            try:
                duration = media.probe(source_path).duration or duration
            except Exception:
                pass
        spec = editor.normalize_spec(payload.get("spec") if isinstance(payload, dict) else payload,
                                     clip, load_settings(), duration)
        first, last = spec["segments"][0], spec["segments"][-1]
        db.update_clip(
            clip_id,
            spec=json.dumps(spec, ensure_ascii=False),
            start=round(first["start"], 3),
            duration=round(editor.spec_duration(spec), 3),
            meta={**((db.get_clip(clip_id) or {}).get("meta") or {}), "dirty": True,
                  "edited": True, "last_end": round(last["end"], 3)},
        )
        return {"ok": True, "spec": spec, "summary": editor.summarize(spec)}

    @app.post("/api/clips/{clip_id}/spec/template")
    def apply_clip_template(clip_id: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        template_id = str(payload.get("template") or "")
        if not editor.template_by_id(template_id):
            raise HTTPException(400, "Template tidak dikenal")
        job = db.get_job(clip["job_id"]) or {}
        source_path = paths.resolve_media_path(job.get("source_path"),
                                               (WORK_DIR / clip["job_id"],))
        duration = 0.0
        if source_path is not None:
            try:
                duration = media.probe(source_path).duration
            except Exception:
                duration = float(job.get("duration") or 0)
        spec = editor.load_or_create_spec(clip, transcribe.load_transcript(clip["job_id"]), duration)
        spec = editor.normalize_spec(editor.apply_template(spec, template_id), clip,
                                     load_settings(), duration)
        db.update_clip(clip_id, spec=json.dumps(spec, ensure_ascii=False),
                       meta={**(clip.get("meta") or {}), "dirty": True, "edited": True})
        return {"ok": True, "spec": spec, "summary": editor.summarize(spec)}

    @app.post("/api/clips/{clip_id}/meaning")
    def clip_meaning(clip_id: str) -> dict[str, Any]:
        """Jelaskan inti transkrip clip dalam Bahasa Indonesia memakai AI opsional."""
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        job = db.get_job(clip.get("job_id") or "")
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        transcript = transcribe.load_transcript(job["id"])
        if not transcript or not (transcript.get("segments") or []):
            raise HTTPException(400, "Transkrip belum tersedia. Jalankan analisis/transkripsi dulu.")

        source_path = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / job["id"],))
        source_duration = float(job.get("duration") or 0)
        if source_path is not None:
            try:
                source_duration = media.probe(source_path).duration or source_duration
            except Exception:
                pass
        settings = load_settings()
        spec = editor.load_or_create_spec(clip, transcript, source_duration, settings)
        selected = spec.get("segments") or []
        words = editor._words_from_transcript(transcript, selected)  # noqa: SLF001
        text = " ".join(str(word.get("text") or "").strip() for word in words).strip()
        if not text:
            # Subtitle hasil impor kadang hanya punya teks per segmen, tanpa timing per kata.
            source_segments = transcript.get("segments") or []
            chunks: list[str] = []
            for item in source_segments:
                try:
                    start, end = float(item.get("start") or 0), float(item.get("end") or 0)
                except (TypeError, ValueError):
                    continue
                if any(end > float(part.get("start") or 0) and start < float(part.get("end") or 0)
                       for part in selected):
                    value = str(item.get("text") or "").strip()
                    if value:
                        chunks.append(value)
            text = " ".join(chunks).strip()
        if not text:
            raise HTTPException(400, "Tidak ada ucapan pada bagian clip yang dipilih.")

        try:
            meaning = analyze.explain_clip_in_indonesian(text, settings)
        except analyze.ClipMeaningError as exc:
            raise HTTPException(502, str(exc)) from exc
        record = {**meaning, "generated_at": time.time()}
        meta = dict(clip.get("meta") or {})
        meta["ai_meaning"] = record
        db.update_clip(clip_id, meta=meta)
        return {"ok": True, "meaning": record}

    @app.post("/api/clips/{clip_id}/subtitles")
    def clip_subtitles(clip_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        job = db.get_job(clip["job_id"]) or {}
        source_path = paths.resolve_media_path(job.get("source_path"),
                                               (WORK_DIR / clip["job_id"],))
        duration = 0.0
        if source_path is not None:
            try:
                duration = media.probe(source_path).duration
            except Exception:
                duration = float(job.get("duration") or 0)
        transcript = transcribe.load_transcript(clip["job_id"])
        spec = editor.load_or_create_spec(clip, transcript, duration)
        action = str(payload.get("action") or "regenerate")

        if action == "regenerate":
            if not transcript or not transcript.get("segments"):
                raise HTTPException(
                    400,
                    "Transkrip belum tersedia untuk project ini (Whisper belum jalan / video tanpa audio).",
                )
            spec["subtitles"] = editor.generate_subtitles(
                transcript, spec["segments"],
                int(payload.get("words_per_line") or spec["captions"].get("words_per_line", 3)),
                bool(payload.get("word_level", spec["captions"].get("word_level", True))),
            )
            spec["captions"]["enabled"] = True
        elif action == "shift":
            shift = max(-30.0, min(30.0, float(payload.get("seconds") or 0)))
            for line in spec.get("subtitles") or []:
                line["start"] = round(max(0.0, float(line.get("start", 0)) + shift), 3)
                line["end"] = round(max(0.2, float(line.get("end", 0)) + shift), 3)
                for word in line.get("words") or []:
                    word["start"] = round(max(0.0, float(word.get("start", 0)) + shift), 3)
                    word["end"] = round(max(0.2, float(word.get("end", 0)) + shift), 3)
            spec["subtitles"] = sorted(spec.get("subtitles") or [], key=lambda s: s["start"])
        elif action == "clear":
            spec["subtitles"] = []
        elif action == "set_words_per_line":
            spec["captions"]["words_per_line"] = int(payload.get("words_per_line") or 3)
        elif action in ("edit", "nudge"):
            lines = spec.get("subtitles") or []
            try:
                index = int(payload.get("index"))
            except (TypeError, ValueError):
                raise HTTPException(400, "Baris caption tidak valid")
            if index < 0 or index >= len(lines):
                raise HTTPException(400, "Baris caption tidak ditemukan")
            line = dict(lines[index])
            if action == "nudge":
                delta = max(-2.0, min(2.0, float(payload.get("seconds") or 0.1)))
                line["start"] = round(max(0.0, float(line.get("start", 0)) + delta), 3)
                line["end"] = round(max(0.15, float(line.get("end", 0)) + delta), 3)
                for word in line.get("words") or []:
                    word["start"] = round(max(0.0, float(word.get("start", 0)) + delta), 3)
                    word["end"] = round(max(0.1, float(word.get("end", 0)) + delta), 3)
            else:
                text = str(payload.get("text") or "").strip()
                if text:
                    old_text = str(line.get("text") or "")
                    line["text"] = text[:300]
                    # teks berubah → sebar ulang waktu kata di dalam baris ini
                    # supaya karaoke tetap jalan (bukan menampilkan kata lama)
                    if text != old_text:
                        line["words"] = editor.redistribute_words(
                            text, float(line.get("start", 0)), float(line.get("end", 0))
                        )
                        line.pop("conf", None)
                for field in ("start", "end"):
                    if payload.get(field) is not None:
                        line[field] = round(max(0.0, float(payload[field])), 3)
                if line.get("end", 0) <= line.get("start", 0):
                    line["end"] = round(float(line.get("start", 0)) + 0.4, 3)
            lines[index] = line
            spec["subtitles"] = lines
        else:
            raise HTTPException(400, f"Aksi subtitle '{action}' tidak dikenal")

        spec = editor.normalize_spec(spec, clip, load_settings(), duration)
        db.update_clip(clip_id, spec=json.dumps(spec, ensure_ascii=False),
                       meta={**(clip.get("meta") or {}), "dirty": True, "edited": True})
        return {"ok": True, "spec": spec, "summary": editor.summarize(spec)}

    @app.post("/api/clips/{clip_id}/hook-overlay")
    def set_hook_overlay(clip_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        """Pasang/ganti teks hook di dalam video, sinkron dengan ucapan.

        ``source = "speech"`` (default) memakai kata yang benar-benar diucapkan
        di awal clip, ``"title"`` memakai hook clip tapi waktunya ditempelkan ke
        kata yang cocok. ``enabled = false`` menghapus teks hook dari video.
        """
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        job = db.get_job(clip["job_id"]) or {}
        source_path = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / clip["job_id"],))
        duration = float(job.get("duration") or 0)
        if source_path is not None:
            try:
                duration = media.probe(source_path).duration or duration
            except Exception:
                pass
        settings = load_settings()
        transcript = transcribe.load_transcript(clip["job_id"])
        spec = editor.load_or_create_spec(clip, transcript, duration, settings)

        enabled = payload.get("enabled", True)
        texts = [item for item in (spec.get("texts") or [])
                 if not (isinstance(item, dict) and item.get("id") == "hook")]
        report: dict[str, Any] = {}
        if enabled:
            source = str(payload.get("source") or "speech")
            if source not in ("speech", "title"):
                source = "speech"
            entry = editor.build_hook_text(
                clip, transcript, spec["segments"], settings,
                style=str(payload.get("style") or settings.get("hook_style") or "highlight"),
                source=source,
                seconds=payload.get("seconds"),
            )
            if entry is None:
                raise HTTPException(400, "Belum ada transkrip/ucapan yang bisa dijadikan teks hook")
            texts.insert(0, entry)
            report = editor.hook_report(clip, transcript, spec["segments"])
            if payload.get("style"):
                update_settings({"hook_style": str(payload["style"])})
        spec["texts"] = texts
        spec = editor.normalize_spec(spec, clip, settings, duration)
        db.update_clip(clip_id, spec=json.dumps(spec, ensure_ascii=False),
                       meta={**(clip.get("meta") or {}), "dirty": True, "edited": True})
        hook_item = next((t for t in spec["texts"] if t.get("id") == "hook"), None)
        return {"ok": True, "spec": spec, "summary": editor.summarize(spec),
                "hook": hook_item, "report": report}

    @app.get("/api/clips/{clip_id}/hook-check")
    def check_hook(clip_id: str) -> dict[str, Any]:
        """Cocokkan teks hook clip dengan kata yang benar-benar diucapkan."""
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        job = db.get_job(clip["job_id"]) or {}
        source_path = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / clip["job_id"],))
        duration = float(job.get("duration") or 0)
        if source_path is not None:
            try:
                duration = media.probe(source_path).duration or duration
            except Exception:
                pass
        transcript = transcribe.load_transcript(clip["job_id"])
        spec = editor.load_or_create_spec(clip, transcript, duration)
        report = editor.hook_report(clip, transcript, spec["segments"])
        report["hook_item"] = next((t for t in (spec.get("texts") or [])
                                    if isinstance(t, dict) and t.get("id") == "hook"), None)
        return {"ok": True, "clip_id": clip_id, **report}

    @app.post("/api/clips/{clip_id}/assets")
    def upload_clip_asset(clip_id: str, file: UploadFile = File(...)) -> dict[str, Any]:
        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        ext = Path(file.filename or "logo.png").suffix.lower()
        if ext not in (".png", ".jpg", ".jpeg", ".webp"):
            raise HTTPException(400, "Logo harus PNG/JPG/WebP")
        ASSET_DIR.mkdir(parents=True, exist_ok=True)
        target = ASSET_DIR / f"{clip_id}_{int(time.time())}{ext}"
        with target.open("wb") as out:
            shutil.copyfileobj(file.file, out)
        if target.stat().st_size > 8 * 1024 * 1024:
            safe_unlink(target)
            raise HTTPException(413, "Logo terlalu besar (maks 8 MB)")
        # PNG transparan paling aman untuk overlay
        return {"ok": True, "path": str(target), "url": f"/api/clips/{clip_id}/assets/{target.name}"}

    @app.get("/api/clips/{clip_id}/assets/{name}")
    def get_clip_asset(clip_id: str, name: str) -> Response:
        safe = Path(name).name
        path = ASSET_DIR / safe
        if not path.exists() or not safe.startswith(clip_id):
            raise HTTPException(404, "Aset tidak ditemukan")
        return FileResponse(path)

    # ------------------------------------------------------------------ #
    # youtube
    # ------------------------------------------------------------------ #
    @app.get("/api/youtube/status")
    def yt_status() -> dict[str, Any]:
        status = youtube.device_status()
        client_id, secret = youtube.client_credentials()
        status["client_configured"] = bool(client_id)
        status["client_has_secret"] = bool(secret)
        return status

    @app.get("/api/youtube/channel")
    def yt_channel() -> dict[str, Any]:
        if not youtube.is_connected():
            raise HTTPException(400, "Belum terhubung")
        try:
            return youtube.channel_info()
        except Exception as exc:
            raise HTTPException(502, f"Gagal ambil channel: {exc}")

    @app.post("/api/youtube/client")
    def yt_client(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        raw = payload.get("client") or ""
        if not raw and payload.get("client_id"):
            raw = f"{payload.get('client_id')}:{payload.get('client_secret') or ''}"
        try:
            return youtube.import_client_secret(str(raw))
        except youtube.YouTubeError as exc:
            raise HTTPException(400, str(exc))

    @app.post("/api/youtube/login/device")
    def yt_login_device() -> Any:
        try:
            return youtube.start_device_auth()
        except youtube.YouTubeError as exc:
            return JSONResponse(
                {"detail": str(exc), "help": youtube.help_for(str(exc))}, status_code=400
            )

    @app.post("/api/youtube/login/device/check")
    def yt_login_device_check() -> Any:
        """Cek sekali sekarang — untuk kasus Google sudah 'Success' tapi Clipper diam."""
        try:
            return youtube.check_device_once()
        except youtube.YouTubeError as exc:
            return JSONResponse(
                {"detail": str(exc), "help": youtube.help_for(str(exc))}, status_code=400
            )

    @app.post("/api/youtube/login/browser")
    def yt_login_browser() -> Any:
        try:
            return youtube.local_browser_auth()
        except youtube.YouTubeError as exc:
            return JSONResponse(
                {"detail": str(exc), "help": youtube.help_for(str(exc))}, status_code=400
            )
        except Exception as exc:
            return JSONResponse(
                {"detail": f"Login browser gagal: {exc}"}, status_code=500
            )

    @app.post("/api/youtube/disconnect")
    def yt_disconnect() -> dict[str, Any]:
        youtube.disconnect()
        return {"ok": True}

    # ------------------------------------------------------------------ #
    # tiktok (upload lewat browser sendiri — gratis, tanpa API)
    # ------------------------------------------------------------------ #
    def _tt_guard(fn) -> Any:
        try:
            return fn()
        except tiktok.TikTokError as exc:
            return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.get("/api/tiktok/status")
    def tt_status() -> dict[str, Any]:
        info = tiktok.status()
        info["enabled"] = bool(load_settings().get("tt_enabled"))
        return info

    @app.get("/api/tiktok/clips")
    def tt_clips() -> dict[str, Any]:
        """Clip yang sudah dirender dan siap dikirim ke TikTok."""
        rows: list[dict[str, Any]] = []
        for clip in db.list_clips():
            if not clip.get("file") or not paths.media_exists(clip["file"]):
                continue
            job = db.get_job(clip["job_id"]) or {}
            rows.append({
                "id": clip["id"],
                "job_id": clip["job_id"],
                "title": clip.get("title") or "Clip",
                "project": job.get("title") or job.get("source") or "",
                "duration": clip.get("duration") or 0,
                "status": clip.get("status") or "",
                "tk_url": clip.get("tk_url") or "",
                "yt_url": clip.get("yt_url") or "",
                "thumb": bool(clip.get("thumb")),
                "updated_at": clip.get("updated_at") or 0,
            })
        rows.sort(key=lambda r: r["updated_at"], reverse=True)
        return {"ok": True, "clips": rows[:60], "total": len(rows)}

    @app.post("/api/tiktok/setup")
    def tt_setup(payload: dict[str, Any] = Body(default={})) -> Any:
        with_browser = bool(payload.get("browser", True))
        return _tt_guard(lambda: tiktok.install(with_browser=with_browser))

    @app.post("/api/tiktok/recheck")
    def tt_recheck() -> Any:
        """Periksa ulang Playwright/browser tanpa memasang apa pun."""
        return _tt_guard(tiktok.recheck)

    @app.post("/api/tiktok/browser")
    def tt_browser() -> Any:
        return _tt_guard(tiktok.install_browser)

    @app.post("/api/tiktok/browser-test")
    def tt_browser_test(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        """Tes buka browser sungguhan dan laporkan hasil per cara.

        ``{"headless": false}`` menguji persis seperti saat login (jendela
        terlihat). Read-only: profil sementara, tidak menyentuh login user.
        """
        headless = bool(payload.get("headless", True))
        result = tiktok.diagnose_browser(headless=headless)
        tiktok._say(  # noqa: SLF001 - tampilkan ringkas di log halaman TikTok
            ("Tes jendela: " if not headless else "Tes browser: ")
            + ("berhasil — " if result.get("ok") else "gagal — ")
            + "; ".join(
                f"{item['mode']}: {'OK' if item['ok'] else item['error'][:70]}"
                for item in result.get("results", [])
            )[:400]
        )
        result["status"] = tiktok.status()
        return result

    @app.post("/api/tiktok/browser-pick")
    def tt_browser_pick(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        """Ingat browser yang terbukti bisa dipakai (dipilih dari hasil tes)."""
        label = str(payload.get("label") or "").strip()
        if not label:
            raise HTTPException(400, "label browser kosong")
        extra: dict[str, Any] = {}
        for mode_label, mode_extra in tiktok._launch_modes():  # noqa: SLF001
            if mode_label == label:
                extra = dict(mode_extra)
                break
        tiktok.set_browser_pick(label, extra)
        tiktok._say(f"Browser utama diset: {label}")  # noqa: SLF001
        return {"ok": True, "pick": tiktok.browser_pick(), "status": tiktok.status()}

    @app.delete("/api/tiktok/browser-pick")
    def tt_browser_pick_clear() -> dict[str, Any]:
        try:
            tiktok._pick_file().unlink()  # noqa: SLF001
        except OSError:
            pass
        return {"ok": True}

    @app.get("/api/tiktok/login-state")
    def tt_login_state() -> dict[str, Any]:
        """Progres jendela login (dipantau UI tiap 2 detik)."""
        return {"ok": True, **tiktok.login_state(), "logged_in": tiktok.logged_in()}

    @app.post("/api/tiktok/open-chrome")
    def tt_open_chrome() -> Any:
        """Jalur cadangan: buka Chrome/Edge biasa dengan profil Clipper."""
        return _tt_guard(tiktok.open_manual_browser)

    @app.post("/api/tiktok/check-login")
    def tt_check_login() -> Any:
        """Periksa apakah login sudah tersimpan (tanpa jendela)."""
        return _tt_guard(tiktok.check_login_now)

    @app.get("/api/tiktok/deps")
    def tt_deps() -> dict[str, Any]:
        """Kesehatan Playwright/greenlet (UI menawarkan perbaikan kalau rusak)."""
        return {"ok": True, **tiktok.playwright_health(refresh=True)}

    @app.post("/api/tiktok/fix-playwright")
    def tt_fix_playwright() -> Any:
        """Pasang ulang greenlet + playwright (jalur sembuh sekali klik)."""
        return _tt_guard(tiktok.repair_playwright)

    @app.post("/api/tiktok/reclaim")
    def tt_reclaim() -> Any:
        """Tutup proses browser yang masih memegang profil login Clipper."""
        return _tt_guard(tiktok.reclaim_profile)

    @app.post("/api/tiktok/login")
    def tt_login() -> Any:
        return _tt_guard(tiktok.open_login_window)

    @app.post("/api/tiktok/logout")
    def tt_logout() -> dict[str, Any]:
        tiktok.logout()
        return {"ok": True}

    @app.get("/api/tiktok/last-shot")
    def tt_last_shot() -> Response:
        if not tiktok.SCREENSHOT_FILE.exists():
            raise HTTPException(404, "Belum ada tangkapan layar")
        return FileResponse(tiktok.SCREENSHOT_FILE, media_type="image/png")

    # ------------------------------------------------------------------ #
    # video viral (buat bahan clip / re-upload)
    # ------------------------------------------------------------------ #
    @app.get("/api/discover/config")
    def discover_config() -> dict[str, Any]:
        settings = load_settings()
        return {
            "regions": [{"code": c, "label": label} for c, label in discover.REGIONS],
            "categories": [{"id": i, "label": label} for i, label in discover.CATEGORIES],
            "presets": discover.suggestion_queries(settings.get("discover_region") or "ID"),
            "backends": discover.backends(),
            "defaults": {
                "region": settings.get("discover_region"),
                "days": settings.get("discover_days"),
                "min_views": settings.get("discover_min_views"),
                "min_duration": settings.get("discover_min_duration"),
                "max_duration": settings.get("discover_max_duration"),
                "limit": settings.get("discover_limit"),
                "queries": settings.get("discover_queries"),
                "use_api": settings.get("discover_use_api"),
            },
        }

    @app.get("/api/discover")
    def discover_list(
        sort: str = "score",
        q: str = "",
        platform: str = "",
        min_views: int = 0,
        min_duration: float = 0,
        max_duration: float = 0,
        only_unused: bool = False,
        limit: int = 60,
    ) -> list[dict[str, Any]]:
        return db.list_discoveries(
            limit=limit, sort=sort, query=q, platform=platform,
            min_views=min_views, min_duration=min_duration,
            max_duration=max_duration, only_unused=only_unused,
        )

    @app.post("/api/discover/search")
    def discover_search(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        params = discover.SearchParams.from_payload(payload or {})
        try:
            return discover.search(params)
        except discover.DiscoverError as exc:
            raise HTTPException(400, str(exc))
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(500, f"Pencarian gagal: {exc}")

    @app.post("/api/discover/trending")
    def discover_trending(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        payload = payload or {}
        settings = load_settings()
        try:
            return discover.trending_now(
                region=str(payload.get("region") or settings.get("discover_region") or "ID"),
                limit=int(payload.get("limit") or settings.get("discover_limit") or 24),
                min_views=int(payload.get("min_views") or 0),
                category=str(payload.get("category") or ""),
                days=int(payload.get("days") or settings.get("discover_days") or 30),
                use_api=bool(payload.get("use_api", True)),
                enrich=bool(payload.get("enrich", False)),
            )
        except discover.DiscoverError as exc:
            raise HTTPException(400, str(exc))
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(500, f"Gagal mengambil trending: {exc}")

    def _job_from_discovery(item: dict[str, Any]) -> dict[str, Any]:
        url = item.get("url") or ""
        if not url and item.get("ext_id") and (item.get("platform") or "youtube") == "youtube":
            url = f"https://www.youtube.com/watch?v={item['ext_id']}"
        if not url:
            raise HTTPException(400, "URL video tidak tersedia")
        job = db.create_job(
            "url",
            source=url,
            title=item.get("title") or "",
            meta={
                "discovery_id": item["id"],
                "channel": item.get("channel", ""),
                "views": item.get("views", 0),
                "viral_score": item.get("score", 0),
                "original_url": url,
            },
        )
        db.mark_discovery_used(item["id"], job["id"])
        pipeline.start_prepare(job["id"])
        return job

    @app.post("/api/discover/{discovery_id}/clip")
    def discover_make_clip(discovery_id: str) -> dict[str, Any]:
        item = db.get_discovery(discovery_id)
        if not item:
            raise HTTPException(404, "Video tidak ditemukan di daftar viral")
        job = _job_from_discovery(item)
        return {"ok": True, "job": job}

    @app.post("/api/discover/clip-batch")
    def discover_make_clips(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        ids = payload.get("ids") or []
        if not isinstance(ids, list) or not ids:
            raise HTTPException(400, "Pilih minimal satu video")
        created: list[str] = []
        for discovery_id in ids[:5]:  # batasi supaya CPU tidak penuh
            item = db.get_discovery(str(discovery_id))
            if not item:
                continue
            try:
                job = _job_from_discovery(item)
            except HTTPException:
                continue  # lewati video yang datanya tidak lengkap
            created.append(job["id"])
        if not created:
            raise HTTPException(400, "Tidak ada video valid yang bisa diproses")
        return {"ok": True, "jobs": created, "count": len(created)}

    @app.delete("/api/discover")
    def discover_clear() -> dict[str, Any]:
        db.clear_discoveries()
        return {"ok": True}

    # ------------------------------------------------------------------ #
    # util
    # ------------------------------------------------------------------ #
    @app.get("/api/llm/status")
    def llm_status() -> dict[str, Any]:
        settings = load_settings()
        return {"enabled": bool(settings.get("llm_enabled")),
                "available": analyze.ollama_available(settings)}

    def _store_framing(clip: dict[str, Any], result: dict[str, Any]) -> None:
        """Simpan hasil deteksi pembicara / gameplay ke meta clip *dan* ke spec editor.

        Spec ikut diubah supaya membuka editor setelah deteksi langsung
        menampilkan "Ikuti pembicara" atau "Mode Gameplay" (bukan harus klik lagi).
        """
        meta = dict(clip.get("meta") or {})
        meta["framing"] = result
        features = dict(meta.get("features") or {})
        features["framing_moves"] = float(result.get("moves") or 0)
        if result.get("kind") == "gameplay":
            features["gameplay"] = 1.0
        meta["features"] = features
        fields: dict[str, Any] = {"meta": meta}
        raw_spec = clip.get("spec")
        if raw_spec:
            try:
                spec = json.loads(raw_spec) if isinstance(raw_spec, str) else dict(raw_spec)
            except (ValueError, TypeError):
                spec = None
            if isinstance(spec, dict) and spec:
                spec["framing_v"] = int(result.get("detector_v") or 0)
                spec["framing"] = editor._framing_from_meta(result)  # noqa: SLF001
                spec["gameplay"] = editor._gameplay_from_meta(result)  # noqa: SLF001
                if result.get("kind") == "split":
                    spec["split"] = editor._split_from_meta(result)  # noqa: SLF001
                    spec["layout"] = "split"
                    spec.setdefault("captions", {})["y"] = 0.50
                elif result.get("kind") == "gameplay":
                    spec["layout"] = "gameplay"
                    spec.setdefault("captions", {})["y"] = round(
                        float(spec["gameplay"].get("split") or 0.62), 2
                    )
                elif result.get("ok") and spec.get("layout") == "fit":
                    spec["layout"] = "crop"
                elif not result.get("ok") and spec.get("layout") == "crop" and not spec.get("template"):
                    spec["layout"] = "fit"
                fields["spec"] = json.dumps(spec, ensure_ascii=False)
                meta["dirty"] = True
                fields["meta"] = meta
        db.update_clip(clip["id"], **fields)

    def _clip_framing_context(job: dict[str, Any], clip: dict[str, Any]) -> dict[str, Any]:
        job_meta = (job.get("meta") or {}) if isinstance(job, dict) else {}
        src_meta = job_meta.get("source_meta") if isinstance(job_meta.get("source_meta"), dict) else {}
        if not src_meta and job.get("id"):
            src_meta = ingest.load_source_meta(WORK_DIR / str(job["id"]))
        clip_meta = (clip.get("meta") or {}) if isinstance(clip, dict) else {}
        return {
            **src_meta,
            "job_title": str(job.get("title") or ""),
            "clip_title": str(clip.get("title") or ""),
            "hook": str(clip.get("hook") or ""),
            "transcript": str(clip_meta.get("transcript") or "")[:1500],
        }

    @app.post("/api/clips/{clip_id}/framing")
    def analyze_framing(clip_id: str) -> dict[str, Any]:
        """Deteksi pembicara / gameplay untuk satu clip → simpan hasilnya di meta clip."""
        from . import framing as framing_module

        clip = db.get_clip(clip_id)
        if not clip:
            raise HTTPException(404, "Clip tidak ditemukan")
        if not framing_module.available():
            raise HTTPException(
                400,
                "Deteksi wajah belum tersedia. Jalankan run.bat sekali (memasang "
                "opencv-python-headless), lalu coba lagi.",
            )
        job = db.get_job(clip["job_id"]) or {}
        source = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / clip["job_id"],))
        if source is None:
            raise HTTPException(400, "File sumber tidak ditemukan — jalankan repair.bat atau analisis ulang")

        ctx = _clip_framing_context(job, clip)
        result = framing_module.analyze(
            source, clip.get("start") or 0, clip.get("duration") or 0, context=ctx,
        )
        _store_framing(clip, result)
        return {"ok": True, "clip_id": clip_id, "framing": result,
                "summary": framing_module.summary(result)}

    @app.post("/api/jobs/{job_id}/framing")
    def analyze_framing_job(job_id: str) -> dict[str, Any]:
        """Deteksi pembicara / gameplay untuk semua clip di satu project (satu klik)."""
        from . import framing as framing_module

        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        if not framing_module.available():
            raise HTTPException(
                400,
                "Deteksi wajah belum tersedia. Jalankan run.bat sekali, lalu coba lagi.",
            )
        source = paths.resolve_media_path(job.get("source_path"), (WORK_DIR / job_id,))
        if source is None:
            raise HTTPException(400, "File sumber tidak ditemukan")

        results: list[dict[str, Any]] = []
        for clip in db.list_clips(job_id):
            ctx = _clip_framing_context(job, clip)
            result = framing_module.analyze(
                source, clip.get("start") or 0, clip.get("duration") or 0, context=ctx,
            )
            _store_framing(clip, result)
            results.append({
                "id": clip["id"], "title": clip.get("title", ""),
                "ok": bool(result.get("ok")), "kind": result.get("kind", ""),
                "moves": int(result.get("moves") or 0),
                "summary": framing_module.summary(result),
            })
        detected = sum(1 for item in results if item["ok"])
        return {"ok": True, "clips": len(results), "detected": detected, "results": results}

    def _hook_speech_report(job: dict[str, Any], clip: dict[str, Any],
                            hook_text: str) -> dict[str, Any]:
        """Ringkas apakah hook baru cocok dengan ucapan clip (untuk badge UI)."""
        transcript = transcribe.load_transcript(job.get("id") or "")
        if not transcript or not transcript.get("segments"):
            return {}
        segments = editor.normalize_segments(
            [{"start": float(clip.get("start") or 0),
              "end": float(clip.get("start") or 0) + float(clip.get("duration") or 30),
              "speed": 1.0}],
            clip, float(job.get("duration") or 0),
        )
        spoken = speech.words_in_output(transcript, segments)
        check = speech.verify_text(hook_text, spoken)
        return {"ok": check["ok"], "ratio": check["ratio"],
                "speech_text": speech.hook_from_speech(spoken)["text"]}

    @app.post("/api/jobs/{job_id}/hooks/refresh")
    def refresh_hooks(job_id: str) -> dict[str, Any]:
        """Hitung ulang hook semua clip di project dengan mesin penilai terbaru.

        Berguna untuk project lama yang hook-nya masih hasil aturan lama
        ("6 kata pertama judul"), supaya semuanya ikut di-level-up.
        """
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        clips = db.list_clips(job_id)
        if not clips:
            return {"ok": True, "updated": 0, "clips": 0}

        used: list[list[str]] = []
        updated = 0
        results: list[dict[str, Any]] = []
        for clip in clips:
            meta = dict(clip.get("meta") or {})
            source = str(meta.get("transcript") or "").strip() or str(clip.get("title") or "")
            if not source:
                continue
            hook_text, info = analyze.choose_hook(source[:1200], used)
            if not hook_text:
                continue
            if hook_text != (clip.get("hook") or ""):
                updated += 1
            meta["hook"] = info
            features = dict(meta.get("features") or {})
            features["hook_score"] = float(info.get("score") or 0.0)
            meta["features"] = features
            meta["hook_speech"] = _hook_speech_report(job, clip, hook_text)
            db.update_clip(clip["id"], hook=hook_text, meta=meta)
            results.append({"id": clip["id"], "hook": hook_text, "score": info.get("score"),
                            "grade": info.get("grade")})
        return {"ok": True, "clips": len(clips), "updated": updated, "hooks": results}

    @app.post("/api/jobs/{job_id}/hooks/from-speech")
    def hooks_from_speech(job_id: str) -> dict[str, Any]:
        """Ganti hook semua clip dengan kata yang **benar-benar diucapkan**.

        Ini jawaban untuk kasus "video bilang Saya, teksnya Ada": teks diambil
        verbatim dari transkrip di awal clip, jadi tidak mungkin meleset.
        """
        job = db.get_job(job_id)
        if not job:
            raise HTTPException(404, "Project tidak ditemukan")
        transcript = transcribe.load_transcript(job_id)
        if not transcript or not transcript.get("segments"):
            raise HTTPException(400, "Transkrip belum tersedia untuk project ini")
        clips = db.list_clips(job_id)
        updated = 0
        results: list[dict[str, Any]] = []
        for clip in clips:
            segments = editor.normalize_segments(
                [{"start": float(clip.get("start") or 0),
                  "end": float(clip.get("start") or 0) + float(clip.get("duration") or 30),
                  "speed": 1.0}],
                clip, float(job.get("duration") or 0),
            )
            spoken = speech.words_in_output(transcript, segments)
            pick = speech.hook_from_speech(spoken)
            if not pick["text"]:
                results.append({"id": clip["id"], "ok": False, "hook": clip.get("hook") or ""})
                continue
            hook_text = pick["text"][:90]
            meta = dict(clip.get("meta") or {})
            info = analyze.hook_assessment(hook_text)
            meta["hook"] = info
            meta["hook_speech"] = {"ok": True, "ratio": 1.0, "speech_text": hook_text, "source": "speech"}
            features = dict(meta.get("features") or {})
            features["hook_score"] = float(info.get("score") or 0.0)
            meta["features"] = features
            if hook_text != (clip.get("hook") or ""):
                updated += 1
            db.update_clip(clip["id"], hook=hook_text, meta=meta)
            results.append({"id": clip["id"], "ok": True, "hook": hook_text,
                            "score": info.get("score"), "grade": info.get("grade")})
        # teks hook di dalam video (kalau ada) ikut dibuat ulang supaya sinkron
        return {"ok": True, "clips": len(clips), "updated": updated, "hooks": results}

    @app.post("/api/clips/strip-hooks")
    def strip_hooks(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        """Hapus teks judul/hook dari dalam video untuk clip yang sudah punya spec."""
        job_id = payload.get("job_id") or None
        clip_id = payload.get("clip_id") or None
        clips = [db.get_clip(clip_id)] if clip_id else db.list_clips(job_id)
        changed, texts_removed = 0, 0
        for clip in clips:
            if not clip or not clip.get("spec"):
                continue
            try:
                spec = json.loads(clip["spec"])
            except (json.JSONDecodeError, TypeError):
                continue
            if not isinstance(spec, dict):
                continue
            new_spec, removed = editor.strip_hook_overlays(spec, clip.get("hook") or "")
            if not removed:
                continue
            db.update_clip(
                clip["id"],
                spec=json.dumps(new_spec, ensure_ascii=False),
                meta={**(clip.get("meta") or {}), "dirty": True},
            )
            changed += 1
            texts_removed += removed
        return {"ok": True, "clips": changed, "texts": texts_removed}

    @app.get("/api/analyze/models")
    def whisper_models() -> dict[str, Any]:
        return transcribe.models_status()

    @app.post("/api/analyze/models/download")
    def whisper_download(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        model = str(payload.get("model") or transcribe.current_model())
        return transcribe.start_download(model)

    @app.middleware("http")
    async def no_stale_ui(request: Request, call_next):
        """UI (html/js/css) harus selalu dicek ulang, supaya setelah update Clipper
        browser tidak memakai app.js lama yang membuat halaman terlihat "tidak berubah"."""
        response = await call_next(request)
        path = request.url.path
        if not path.startswith("/api/") and (
            path in ("/", "/index.html")
            or path.endswith((".js", ".css", ".html"))
        ):
            response.headers["Cache-Control"] = "no-cache, must-revalidate"
        return response

    @app.exception_handler(Exception)
    async def unhandled(request: Request, exc: Exception) -> JSONResponse:  # pragma: no cover
        return JSONResponse(status_code=500, content={"detail": str(exc)[:500]})

    # static UI
    if WEB_DIR.exists():
        app.mount("/", StaticFiles(directory=str(WEB_DIR), html=True), name="web")

    return app
