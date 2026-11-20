"""HTTP client for the ingest edge function (supabase/functions/ingest)."""
from urllib.parse import urlsplit, urlunsplit

import requests

from config import load_config


class IngestClient:
    def __init__(self, base_url, serial, key, timeout=30.0):
        self.base_url = base_url.rstrip("/")
        self.serial = serial
        self.key = key
        self.timeout = timeout

    def _post(self, route, body):
        response = requests.post(
            self.base_url + route,
            headers={"x-device-serial": self.serial, "x-device-key": self.key},
            json=body,
            timeout=self.timeout,
        )
        response.raise_for_status()
        return response.json()

    # Reports a session's metadata and incidents. Returns the saved incidents' ids.
    def report_session(self, session_id, started_at, ended_at, people_observed, incidents, recording=None):
        return self._post("/session", {
            "session_id": session_id,
            "started_at": started_at,
            "ended_at": ended_at,
            "people_observed": people_observed,
            "incidents": incidents,
            "recording": recording,
        })

    # Registers an incident's clip and uploads the file through the signed URL it returns.
    def upload(self, incident_id, video_path, duration_s):
        upload_details = self._post("/clip", {"incident_id": incident_id, "duration_s": duration_s})
        with open(video_path, "rb") as video:
            upload_response = requests.put(
                self._public_url(upload_details["signed_url"]),
                data=video,
                headers={"content-type": "video/mp4", "x-upsert": "true"},
                timeout=self.timeout,
            )
        upload_response.raise_for_status()
        return upload_details["path"]

    # Storage signs the URL with the host the function reaches it on. That is the
    # public project URL when hosted, but Docker's internal kong:8000 on a local
    # stack, so send the upload to the same host as INGEST_URL instead.
    def _public_url(self, signed_url):
        base = urlsplit(self.base_url)
        signed = urlsplit(signed_url)
        return urlunsplit((base.scheme, base.netloc, signed.path, signed.query, ""))

    # Marks the device online on the dashboard for the next 10 minutes.
    def heartbeat(self):
        return self._post("/heartbeat", {})


if __name__ == "__main__":
    settings = load_config()
    client = IngestClient(
        base_url=settings["INGEST_URL"],
        serial=settings["DEVICE_SERIAL"],
        key=settings["DEVICE_KEY"],
    )
    print(client.heartbeat())
