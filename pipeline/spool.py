"""
On-disk retry queue for reports to the ingest function.

Each job is one JSON file in spool/pending/. A job is delivered by a handler
that may raise; network errors, timeouts and 5xx/408/429 responses keep the job
for another attempt with exponential backoff, while other 4xx responses (a wrong
key, a bad payload) move it to spool/failed/ so it doesn't block the queue.
Jobs survive restarts, so a device that was offline reports everything once it
is back. Delivery is idempotent on the backend (sessions and incidents are
upserted), so retrying a half-delivered job is safe.
"""
from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path

import requests

BACKOFF_START_S = 30
BACKOFF_MAX_S = 30 * 60


def is_retryable(error: Exception) -> bool:
    if isinstance(error, (requests.ConnectionError, requests.Timeout)):
        return True
    if isinstance(error, requests.HTTPError) and error.response is not None:
        status = error.response.status_code
        return status >= 500 or status in (408, 429)
    return False


class Spool:
    def __init__(self, root: str | Path):
        self.pending = Path(root) / "pending"
        self.failed = Path(root) / "failed"
        self.pending.mkdir(parents=True, exist_ok=True)
        self.failed.mkdir(parents=True, exist_ok=True)

    def enqueue(self, job: dict) -> Path:
        job = {"attempts": 0, "next_attempt_at": 0, "last_error": None, **job}
        job.setdefault("id", time.strftime("%Y%m%dT%H%M%S") + "_" + uuid.uuid4().hex[:8])
        path = self.pending / f"{job['id']}.json"
        self.save(path, job)
        return path

    @staticmethod
    def save(path: Path, job: dict) -> None:
        # Write then rename, so a power cut never leaves a half-written job.
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(job, indent=2))
        os.replace(temporary, path)

    def __len__(self) -> int:
        return sum(1 for _ in self.pending.glob("*.json"))

    def process(self, handler, now: float | None = None) -> dict:
        """Runs handler(job, save) on every job that is due, oldest first.
        handler calls save(job) to record progress within a job. Stops at the
        first retryable failure, since the next job would most likely fail too."""
        counts = {"delivered": 0, "failed": 0, "waiting": 0}
        for path in sorted(self.pending.glob("*.json")):
            job = json.loads(path.read_text())
            if job.get("next_attempt_at", 0) > (now if now is not None else time.time()):
                counts["waiting"] += 1
                continue
            try:
                handler(job, lambda updated: self.save(path, updated))
            except Exception as error:  # noqa: BLE001 - every failure is recorded on the job
                job = json.loads(path.read_text())
                job["attempts"] = job.get("attempts", 0) + 1
                job["last_error"] = f"{type(error).__name__}: {error}"
                if is_retryable(error):
                    delay = min(BACKOFF_MAX_S, BACKOFF_START_S * 2 ** (job["attempts"] - 1))
                    job["next_attempt_at"] = time.time() + delay
                    self.save(path, job)
                    print(f"[spool] {job['id']} not delivered ({job['last_error']}); retry in {delay}s")
                    counts["waiting"] = len(self)
                    return counts
                self.save(self.failed / path.name, job)
                path.unlink()
                counts["failed"] += 1
                print(f"[spool] {job['id']} failed permanently: {job['last_error']} (kept in {self.failed})")
                continue
            path.unlink()
            counts["delivered"] += 1
        return counts
