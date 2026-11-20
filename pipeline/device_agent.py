"""
Device agent: runs inference on footage and reports incidents to the ingest function.

    python device_agent.py                      process the video in CAMERA_SOURCE once
    python device_agent.py --run-dir outputs/x  report an existing inference run
    python device_agent.py --live               record CAMERA_SOURCE (a camera or stream)
                                                in segments and process each one

Every report goes through the on-disk queue in spool/ (spool.py), so a device
that loses its connection keeps working and reports once it is back. In live
mode a background thread also sends a heartbeat every HEARTBEAT_INTERVAL_S, so
the dashboard shows the camera online while it records.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from clips import ClipError, cut_clip
from config import load_config
from ingest_client import IngestClient
from spool import Spool

PIPELINE_DIR = Path(__file__).resolve().parent
# Scenario event types the backend has violation codes for. inference.py also
# tracks vest state, but doesn't emit vest events yet.
VIOLATION_CODES = {"PERSON_VEHICLE_PROXIMITY": "person_near_vehicle"}
ANNOTATED_VIDEO = "annotated_scenario_tracker.mp4"


def log(message: str) -> None:
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {message}", flush=True)


def resolve(path: str | Path) -> Path:
    path = Path(path)
    return (path if path.is_absolute() else PIPELINE_DIR / path).resolve()


# ── Inference ────────────────────────────────────────────────────────────────

def run_inference(video_path: Path, settings: dict) -> Path:
    run_name = datetime.now().strftime("run_%Y%m%d_%H%M%S_%f")
    subprocess.run(
        [
            sys.executable, str(PIPELINE_DIR / "inference.py"),
            "--model", settings["MODEL"],
            "--video", str(video_path),
            "--calibration", settings["CALIBRATION"],
            "--run-name", run_name,
            "--device", settings.get("GPU") or "cpu",
        ],
        cwd=PIPELINE_DIR,
        check=True,
    )
    return PIPELINE_DIR / "outputs" / run_name


# ── Building a report from an inference run ──────────────────────────────────

def recording_started_at(video_path: Path, settings: dict, use_override: bool = True) -> datetime:
    """The recording's start: RECORDING_STARTED_AT if set (file mode only), else the
    _YYYYMMDDHHMMSS local timestamp at the end of the file name."""
    start_value = settings.get("RECORDING_STARTED_AT") if use_override else None
    if start_value:
        started_at = datetime.fromisoformat(start_value.replace("Z", "+00:00"))
        if started_at.utcoffset() is None:
            raise ValueError("RECORDING_STARTED_AT must include a timezone offset")
    else:
        match = re.search(r"_(\d{14})$", video_path.stem)
        if not match:
            raise ValueError("Set RECORDING_STARTED_AT in device.env, including timezone")
        started_at = datetime.strptime(match[1], "%Y%m%d%H%M%S").replace(
            tzinfo=ZoneInfo(settings.get("CAMERA_TIMEZONE") or "Europe/London")
        )
    return started_at.astimezone(timezone.utc)


def people_observed(run_dir: Path, fps: float) -> int:
    """People tracked for at least a second of the recording."""
    track_frames = Counter()
    with open(run_dir / "frame_scenario_state.jsonl", encoding="utf-8") as file:
        for line in file:
            if line.strip():
                track_frames.update({p["track_id"] for p in json.loads(line)["persons"]
                                     if p.get("track_id") is not None})
    min_frames = max(1, round(fps))
    return sum(count >= min_frames for count in track_frames.values())


def build_job(run_dir: Path, video_path: Path, started_at: datetime, with_clips: bool) -> dict:
    """Turns an inference run into a queue job: the session report, plus a clip
    per incident cut now, so the annotated video isn't needed once queued."""
    with open(run_dir / "scenario_events.json", encoding="utf-8") as file:
        events = json.load(file)["events"]
    with open(run_dir / "scenario_summary.json", encoding="utf-8") as file:
        summary = json.load(file)

    # Each run is one session; keep its id so reporting the run again updates it.
    identity_path = run_dir / "session_id.txt"
    if identity_path.exists():
        session_id = identity_path.read_text().strip()
    else:
        session_id = str(uuid.uuid4())
        identity_path.write_text(session_id)

    incidents = []
    clips = []
    for index, event in enumerate(events):
        code = VIOLATION_CODES.get(event["event_type"])
        if code is None or event.get("person_track_id") is None:
            continue
        start_s = event["start_timestamp_s"]
        end_s = event["end_timestamp_s"] if event.get("end_timestamp_s") is not None else start_s
        incidents.append({
            "episode_id": event["event_id"],
            "track_id": event["person_track_id"],
            "violations": [{
                "code": code,
                "first_seen_at": (started_at + timedelta(seconds=start_s)).isoformat(),
                "last_seen_at": (started_at + timedelta(seconds=end_s)).isoformat(),
                "confidence": event["maximum_confidence"],
            }],
        })
        if with_clips:
            clip_path = run_dir / "clips" / f"event_{index}.mp4"
            try:
                duration_s = cut_clip(run_dir / ANNOTATED_VIDEO, start_s, end_s, clip_path)
            except ClipError as error:
                log(f"No clip for {event['event_id']}: {error}")
                continue
            clips.append({"episode_id": event["event_id"], "path": str(clip_path), "duration_s": duration_s})

    duration_s = float(summary["video"]["duration_s"])
    return {
        "run_dir": str(run_dir),
        "session": {
            "session_id": session_id,
            "started_at": started_at.isoformat(),
            "ended_at": (started_at + timedelta(seconds=duration_s)).isoformat(),
            "people_observed": people_observed(run_dir, float(summary["video"]["fps"])),
            "incidents": incidents,
            "recording": video_path.name,
        },
        "clips": clips,
        "uploaded": [],
    }


# ── Delivering a queued job ──────────────────────────────────────────────────

def deliver(client: IngestClient, job: dict, save) -> None:
    """Reports the session, then uploads each clip not uploaded yet. Raises on
    failure; the spool keeps the job and retries it later."""
    run_dir = Path(job["run_dir"])
    result = client.report_session(**job["session"])
    (run_dir / "report_response.json").write_text(json.dumps(result, indent=2))
    if any("episode_id" not in row for row in result["incidents"]):
        raise RuntimeError("Deploy the episode migration and updated ingest function first")
    incident_ids = {row["episode_id"]: row["id"] for row in result["incidents"]}
    if result.get("skipped_codes"):
        log(f"Backend skipped unconfigured violation codes: {result['skipped_codes']}")

    for clip in job["clips"]:
        incident_id = incident_ids.get(clip["episode_id"])
        if incident_id is None or clip["episode_id"] in job["uploaded"]:
            continue
        client.upload(incident_id=incident_id, video_path=clip["path"], duration_s=clip["duration_s"])
        job["uploaded"].append(clip["episode_id"])
        save(job)
    log(f"Reported session {job['session']['session_id']}: "
        f"{len(incident_ids)} incidents, {len(job['uploaded'])} clips")


def process_queue(spool: Spool, client: IngestClient, force: bool = False) -> None:
    # force retries every job now, ignoring its backoff.
    counts = spool.process(lambda job, save: deliver(client, job, save), now=float("inf") if force else None)
    if counts["waiting"]:
        log(f"{counts['waiting']} report(s) queued for retry")


# ── File mode ────────────────────────────────────────────────────────────────

def run_once(args, settings: dict, client: IngestClient, spool: Spool) -> None:
    video_path = resolve(settings["CAMERA_SOURCE"])
    if args.run_dir:
        run_dir = args.run_dir.resolve()
    else:
        run_dir = run_inference(video_path, settings)

    with open(run_dir / "scenario_summary.json", encoding="utf-8") as file:
        source_path = resolve(json.load(file)["inputs"]["video_path"])
    if source_path != video_path:
        raise ValueError("The selected results do not match CAMERA_SOURCE")

    started_at = recording_started_at(video_path, settings)
    spool.enqueue(build_job(run_dir, video_path, started_at, with_clips=not args.metadata_only))
    process_queue(spool, client)
    if len(spool):
        log(f"Not delivered yet; run the agent again (or --flush) to retry. Queue: {spool.pending}")
    log(f"Results: {run_dir}")


# ── Live mode ────────────────────────────────────────────────────────────────

def capture_command(source: str, segment_dir: Path, serial: str, segment_s: int) -> list[str]:
    command = ["ffmpeg", "-nostdin", "-loglevel", "error"]
    is_stream = re.match(r"^(rtsp|rtmp|https?|udp|tcp|srt)://", source)
    if source.startswith("rtsp://"):
        command += ["-rtsp_transport", "tcp"]
    if source.startswith("/dev/video"):
        command += ["-f", "v4l2"]
    command += ["-i", source]
    if is_stream:
        # Network cameras already send H.264: store it as is.
        command += ["-c:v", "copy"]
    else:
        command += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"]
    command += [
        "-an", "-f", "segment", "-segment_time", str(segment_s), "-reset_timestamps", "1", "-strftime", "1",
        str(segment_dir / f"{serial}_%Y%m%d%H%M%S.mp4"),
    ]
    return command


class Heartbeat(threading.Thread):
    def __init__(self, client: IngestClient, interval_s: float):
        super().__init__(daemon=True)
        self.client = client
        self.interval_s = interval_s
        self.stopped = threading.Event()

    def run(self) -> None:
        failing = False
        while not self.stopped.is_set():
            try:
                self.client.heartbeat()
                if failing:
                    log("Heartbeat delivered again")
                failing = False
            except Exception as error:  # noqa: BLE001 - offline is expected; keep trying
                if not failing:
                    log(f"Heartbeat failed ({type(error).__name__}); retrying every {self.interval_s:.0f}s")
                failing = True
            self.stopped.wait(self.interval_s)


def completed_segments(segment_dir: Path, capture_running: bool) -> list[Path]:
    """Segments ffmpeg has finished writing: all but the newest while it records."""
    segments = sorted(segment_dir.glob("*.mp4"))
    return segments[:-1] if capture_running and segments else segments


def process_segment(segment: Path, settings: dict, spool: Spool, keep: bool) -> None:
    try:
        started_at = recording_started_at(segment, settings, use_override=False)
        run_dir = run_inference(segment, settings)
        job = build_job(run_dir, segment, started_at, with_clips=True)
    except Exception:
        failed_dir = segment.parent / "failed"
        failed_dir.mkdir(exist_ok=True)
        shutil.move(str(segment), failed_dir / segment.name)
        raise
    spool.enqueue(job)
    if not keep:
        # The clips are cut and the report is queued: the footage isn't needed any more.
        segment.unlink()
        (run_dir / ANNOTATED_VIDEO).unlink(missing_ok=True)
    else:
        done_dir = segment.parent / "done"
        done_dir.mkdir(exist_ok=True)
        shutil.move(str(segment), done_dir / segment.name)


def run_live(settings: dict, client: IngestClient, spool: Spool) -> None:
    segment_s = int(settings.get("CAPTURE_SEGMENT_S") or 300)
    heartbeat_s = float(settings.get("HEARTBEAT_INTERVAL_S") or 60)
    keep = (settings.get("KEEP_SEGMENTS") or "").lower() in ("1", "true", "yes")
    segment_dir = resolve(settings.get("CAPTURE_DIR") or "captures")
    segment_dir.mkdir(parents=True, exist_ok=True)
    command = capture_command(settings["CAMERA_SOURCE"], segment_dir, settings["DEVICE_SERIAL"], segment_s)
    # Segment names carry the camera's local time, which the report converts back.
    capture_env = {**os.environ, "TZ": settings.get("CAMERA_TIMEZONE") or "Europe/London"}

    heartbeat = Heartbeat(client, heartbeat_s)
    heartbeat.start()
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())

    capture = None
    restart_at = 0.0
    log(f"Recording {settings['CAMERA_SOURCE']} in {segment_s}s segments to {segment_dir}")
    try:
        while not stopping.is_set():
            if capture is None or capture.poll() is not None:
                if capture is not None:
                    log(f"Capture stopped (exit {capture.returncode}); restarting in 10s")
                    capture = None
                    restart_at = time.time() + 10
                if time.time() >= restart_at:
                    # Own session: a stop signal sent to the agent's process group (Ctrl+C,
                    # timeout, systemd) reaches only the agent, which then stops ffmpeg cleanly.
                    capture = subprocess.Popen(command, env=capture_env, start_new_session=True)

            for segment in completed_segments(segment_dir, capture is not None and capture.poll() is None):
                log(f"Processing {segment.name}")
                try:
                    process_segment(segment, settings, spool, keep)
                except Exception as error:  # noqa: BLE001 - one bad segment mustn't stop recording
                    log(f"Could not process {segment.name}: {error}")
            process_queue(spool, client)
            stopping.wait(5)
    except KeyboardInterrupt:
        pass
    finally:
        heartbeat.stopped.set()
        if capture is not None and capture.poll() is None:
            # SIGINT lets ffmpeg finish the segment it is writing.
            capture.send_signal(signal.SIGINT)
            try:
                capture.wait(timeout=30)
            except subprocess.TimeoutExpired:
                capture.kill()
        log("Stopped. Unprocessed segments are picked up on the next start.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--live", action="store_true", help="Record CAMERA_SOURCE continuously in segments")
    mode.add_argument("--run-dir", type=Path, help="Report an existing inference run instead of running inference")
    mode.add_argument("--flush", action="store_true", help="Only retry reports waiting in the queue")
    parser.add_argument("--metadata-only", action="store_true", help="Report incidents without cutting or uploading clips")
    args = parser.parse_args()

    settings = load_config()
    client = IngestClient(base_url=settings["INGEST_URL"], serial=settings["DEVICE_SERIAL"], key=settings["DEVICE_KEY"])
    spool = Spool(resolve(settings.get("SPOOL_DIR") or "spool"))

    if args.live:
        run_live(settings, client, spool)
    elif args.flush:
        process_queue(spool, client, force=True)
        log(f"{len(spool)} report(s) still queued")
    else:
        run_once(args, settings, client, spool)


if __name__ == "__main__":
    main()
