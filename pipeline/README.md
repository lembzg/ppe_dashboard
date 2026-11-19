# Detection pipeline

Runs on the Jetson Orin Nano. `device_agent.py` processes a video file with `inference.py`, reports the resulting incidents to the `ingest` edge function and uploads a clip per incident. For the system overview, the backend and the dashboard, see the [root README](../README.md).

`inference.py` is `notebooks/Inference_Script.ipynb` and `notebooks/Path_Segmentation_Script.ipynb` ported into one script. The detection, tracking and event logic is the notebook code unchanged; the Drive paths became command-line options and the Colab-only lines were removed. See the docstring at the top of the file and [`notebooks/README.md`](../notebooks/README.md).

## Files

| Path | What it is | In git |
| --- | --- | --- |
| `best.pt` | YOLO detector weights. Classes: 0 Person, 1 Safety_Vest, 2 Vehicle. Image size 960. | Yes (about 51 MB) |
| `y_pixel_to_height_scale_lookup.json` | Height calibration for one fixed camera: expected person-box height per image row, from a quadratic fit and a 176 cm reference person. Used to turn pixel distances into metres. | Yes |
| `device.env` | Per-device settings and the device key. Copy from `device.env.example`. | No (gitignored) |
| `outputs/` | One folder per run. | No (gitignored) |
| `config.py` | Loads and validates `device.env`. | Yes |
| `inference.py` | Scenario tracker: detection, tracking, events, annotated video. | Yes |
| `clips.py` | Cuts browser-playable clips with ffmpeg. | Yes |
| `ingest_client.py` | HTTP client for the `ingest` function. | Yes |
| `device_agent.py` | Entry point: inference, reporting and clip upload. | Yes |

`pipeline/.gitignore` also ignores `models/` and `config/`, which older instructions used for the weights and calibration. Nothing in the code reads from them.

## Setup

```sh
cd pipeline
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt python-dotenv tqdm
cp device.env.example device.env
```

`python-dotenv` (imported by `config.py`) and `tqdm` (imported by `inference.py`) are not in `requirements.txt` and are not pulled in by `ultralytics` 8.4.176, so they are installed explicitly here.

`ultralytics` is pinned to 8.4.176 because BoT-SORT tracking behaviour can change between releases. Clip cutting needs `ffmpeg` and `ffprobe` on the `PATH`.

Fill in `device.env`. `config.py` requires `INGEST_URL`, `DEVICE_SERIAL`, `DEVICE_KEY`, `CAMERA_SOURCE`, `MODEL` and `CALIBRATION`, and checks that the `MODEL` and `CALIBRATION` files exist. Relative paths are resolved against `pipeline/`. `device.env.example` documents each key and the optional ones (`GPU`, `CAMERA_TIMEZONE`, `RECORDING_STARTED_AT`).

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

```sh
.venv/bin/python device_agent.py
```

This runs `inference.py` on `CAMERA_SOURCE` with the device from `GPU` (default `cpu`) into `outputs/run_<timestamp>/`, then:

1. builds one incident per `PERSON_VEHICLE_PROXIMITY` event, with code `person_near_vehicle` and the event id as `episode_id`
2. sends them with the session metadata to `POST <INGEST_URL>/session` and saves the response to `report_response.json`
3. cuts a clip per incident from the annotated video (2 s padding, at most 20 s) and uploads it through `/clip`

To report from an existing run without inference or clip upload:

```sh
.venv/bin/python device_agent.py --run-dir outputs/first_test --metadata-only
```

The run's video must match `CAMERA_SOURCE`. `--run-dir` without `--metadata-only` also cuts and uploads the clips. `session_id.txt` in the run folder keeps the session id, so reporting the same run again updates the existing session rather than creating a new one.

To send a single heartbeat (marks the camera online for 10 minutes):

```sh
.venv/bin/python ingest_client.py
```

### Recording time

The recording start comes from the last 14 digits of the `CAMERA_SOURCE` file name (`..._YYYYMMDDHHMMSS.mp4`), read in `CAMERA_TIMEZONE` (default `Europe/London`). Set `RECORDING_STARTED_AT` to an ISO timestamp with an offset to override it. Historical recordings appear on the dashboard at their recording date; use the dashboard's `?asOf=YYYY-MM-DD` to view that day.

### Backend requirements

- Migration `20261104170000_incident_episodes.sql` must be applied and the matching `ingest` function deployed. The agent stops with an error if the response has no `episode_id`s.
- The organisation needs a violation type with code `person_near_vehicle`. Unknown codes are skipped by the backend and printed by the agent.

## Limitations

- Only proximity events are reported. Vest state (`VEST_PRESENT`, `VEST_REVIEW`, `VEST_UNKNOWN`) is drawn and logged per frame but creates no event, so `ppe_no_vest` is never sent.
- A block marked `TEST ONLY` in `inference.py` bypasses the geometry, rider and motion checks, so proximity alerts are test events.
- One video file per run. There is no live capture loop, no periodic heartbeat and no offline retry queue.
- The calibration file is specific to one camera position.
