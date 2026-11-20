# Detection pipeline

Runs on the Jetson Orin Nano. `device_agent.py` processes a video file, or records a camera continuously in segments, with `inference.py`; reports the resulting incidents to the `ingest` edge function; and uploads a clip per incident. Reports go through an on-disk retry queue, and in live mode a heartbeat keeps the camera shown online. For the system overview, the backend and the dashboard, see the [root README](../README.md).

`inference.py` is `notebooks/Inference_Script.ipynb` and `notebooks/Path_Segmentation_Script.ipynb` ported into one script. The detection, tracking and event logic is the notebook code unchanged; the Drive paths became command-line options and the Colab-only lines were removed. See the docstring at the top of the file and [`notebooks/README.md`](../notebooks/README.md).

## Files

| Path | What it is | In git |
| --- | --- | --- |
| `best.pt` | YOLO detector weights. Classes: 0 Person, 1 Safety_Vest, 2 Vehicle. Image size 960. | Yes (about 51 MB) |
| `y_pixel_to_height_scale_lookup.json` | Height calibration for one fixed camera: expected person-box height per image row, from a quadratic fit and a 176 cm reference person. Used to turn pixel distances into metres. | Yes |
| `device.env` | Per-device settings and the device key. Copy from `device.env.example`. | No (gitignored) |
| `outputs/` | One folder per run. | No (gitignored) |
| `captures/` | Live mode: recorded segments waiting to be processed, plus `failed/` (and `done/` with `KEEP_SEGMENTS`). | No (gitignored) |
| `spool/` | Retry queue: `pending/` reports not delivered yet, `failed/` reports the backend rejected. | No (gitignored) |
| `config.py` | Loads and validates `device.env`. | Yes |
| `inference.py` | Scenario tracker: detection, tracking, events, annotated video. | Yes |
| `clips.py` | Cuts browser-playable clips with ffmpeg. | Yes |
| `ingest_client.py` | HTTP client for the `ingest` function. | Yes |
| `spool.py` | The on-disk retry queue. | Yes |
| `device_agent.py` | Entry point: file and live modes, inference, reporting, clip upload, heartbeat. | Yes |

`pipeline/.gitignore` also ignores `models/` and `config/`, which older instructions used for the weights and calibration. Nothing in the code reads from them.

## Setup

```sh
cd pipeline
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp device.env.example device.env
```

`ultralytics` is pinned to 8.4.176 because BoT-SORT tracking behaviour can change between releases. Clip cutting needs `ffmpeg` and `ffprobe` on the `PATH`.

Fill in `device.env`. `config.py` requires `INGEST_URL`, `DEVICE_SERIAL`, `DEVICE_KEY`, `CAMERA_SOURCE`, `MODEL` and `CALIBRATION`, and checks that the `MODEL` and `CALIBRATION` files exist. Relative paths are resolved against `pipeline/`. `device.env.example` documents each key and the optional ones (`GPU`, `CAMERA_TIMEZONE`, `RECORDING_STARTED_AT`, `SPOOL_DIR`, and the live mode settings below).

## Running inference on its own

```sh
.venv/bin/python inference.py \
    --model best.pt \
    --video path/to/video.mp4 \
    --calibration y_pixel_to_height_scale_lookup.json \
    --run-name first_test \
    --device cpu
```

`--device` defaults to `0` (first GPU). Optional: `--pathway-annotation path/to/pathway.json` (LabelMe polygon) with `--draw-pathway` to shade the pathway on the output video. The pathway image defaults to the video's first frame; pass `--pathway-image` for a still image. The annotation must match the image size. The pathway mask is not used by any detection or event logic.

Outputs in `outputs/<run-name>/`: `annotated_scenario_tracker.mp4`, `frame_scenario_state.jsonl`, `scenario_events.json`, `scenario_summary.json`, and `path_segmentation/` when a pathway annotation is given. A run name can't be reused, so earlier results are never overwritten.

## Running the device agent

The agent has two modes. Both report the same way:

1. build one incident per `PERSON_VEHICLE_PROXIMITY` event, with code `person_near_vehicle` and the event id as `episode_id`
2. cut a clip per incident from the annotated video (2 s padding, at most 20 s)
3. queue the report in `spool/pending/`, then deliver it: the session and incidents to `POST <INGEST_URL>/session` (response saved to `report_response.json`), then each clip through `/clip`

### File mode

```sh
.venv/bin/python device_agent.py
```

Runs `inference.py` on the video file in `CAMERA_SOURCE` with the device from `GPU` (default `cpu`) into `outputs/run_<timestamp>/` and reports it.

To report from an existing run without inference or clip upload:

```sh
.venv/bin/python device_agent.py --run-dir outputs/first_test --metadata-only
```

The run's video must match `CAMERA_SOURCE`. `--run-dir` without `--metadata-only` also cuts and uploads the clips. `session_id.txt` in the run folder keeps the session id, so reporting the same run again updates the existing session rather than creating a new one.

### Live mode

```sh
.venv/bin/python device_agent.py --live
```

Set `CAMERA_SOURCE` to the camera: an `rtsp://` (or other network) URL, which is stored as H.264 without re-encoding, or a V4L2 device such as `/dev/video0`, which is encoded with libx264. The agent then:

- records the camera with ffmpeg into `captures/<serial>_<YYYYMMDDHHMMSS>.mp4` segments of `CAPTURE_SEGMENT_S` seconds (default 300), named in `CAMERA_TIMEZONE`, and restarts ffmpeg 10 s after it exits (camera offline, stream dropped)
- runs inference on each finished segment and reports it as one session, so incidents reach the dashboard one segment length plus inference time after they happen
- deletes the segment and its annotated video once the clips are cut and the report is queued, unless `KEEP_SEGMENTS=true`; a segment inference fails on moves to `captures/failed/`
- sends a heartbeat every `HEARTBEAT_INTERVAL_S` seconds (default 60) from a background thread
- retries queued reports every few seconds, respecting each one's backoff

Segments left over when the agent stops (Ctrl+C or SIGTERM, which let ffmpeg finish the current segment) are processed on the next start. Inference has to keep up with real time: if a segment takes longer to process than to record, `captures/` grows. Check the processing time per segment on the Jetson, and run inference on the GPU (`GPU=0`) if it falls behind.

To run it as a service, a systemd unit along these lines works (adjust the paths and user):

```ini
[Unit]
Description=PPE device agent
After=network-online.target
Wants=network-online.target

[Service]
User=jetson
WorkingDirectory=/home/jetson/ppe_dashboard/pipeline
ExecStart=/home/jetson/ppe_dashboard/pipeline/.venv/bin/python device_agent.py --live
Restart=always
RestartSec=10
# Signal only the agent; it stops ffmpeg itself so the last segment is finalised.
KillMode=mixed
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
```

### Retry queue

Every report is written to `spool/pending/` before it is sent. Connection errors, timeouts and 5xx, 408 or 429 responses leave it there with exponential backoff (30 s, doubling to at most 30 min), and the queue is retried on the next run (file mode) or continuously (live mode). Any other 4xx response, such as a wrong device key, moves the report to `spool/failed/` with the error recorded in it; fix the cause and move the file back to `pending/` to resend it. Delivery is safe to repeat: the backend upserts sessions and incidents, and clips already uploaded are recorded in the job and skipped.

To retry everything queued now, ignoring the backoff:

```sh
.venv/bin/python device_agent.py --flush
```

### Heartbeat

To send a single heartbeat (marks the camera online for 10 minutes):

```sh
.venv/bin/python ingest_client.py
```

### Recording time

The recording start comes from the last 14 digits of the video's file name (`..._YYYYMMDDHHMMSS.mp4`), read in `CAMERA_TIMEZONE` (default `Europe/London`). In file mode, set `RECORDING_STARTED_AT` to an ISO timestamp with an offset to override it; live mode names its segments itself and ignores it. Historical recordings appear on the dashboard at their recording date; use the dashboard's `?asOf=YYYY-MM-DD` to view that day.

### Backend requirements

- Migration `20261104170000_incident_episodes.sql` must be applied and the matching `ingest` function deployed. The agent stops with an error if the response has no `episode_id`s.
- The organisation needs a violation type with code `person_near_vehicle`. Unknown codes are skipped by the backend and printed by the agent.

## Limitations

- Only proximity events are reported. Vest state (`VEST_PRESENT`, `VEST_REVIEW`, `VEST_UNKNOWN`) is drawn and logged per frame but creates no event, so `ppe_no_vest` is never sent.
- A block marked `TEST ONLY` in `inference.py` bypasses the geometry, rider and motion checks, so proximity alerts are test events.
- Live mode reports per segment, not per frame: an incident reaches the dashboard after its segment ends and is processed.
- An event that spans two segments is reported as two incidents, one per segment.
- The calibration file is specific to one camera position.
