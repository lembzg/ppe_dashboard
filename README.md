# PPE Safety Dashboard

## Summary

A workplace-safety monitoring system. A detection pipeline on a Jetson Orin Nano records a camera (or processes a video file), runs a YOLO model over the footage, turns persistent detections into incidents and reports them, with short video clips, to a Supabase backend. Site managers see the incidents in a React dashboard as they arrive: a safety score, breakdowns by shift and zone, an incident log with clip playback, CSV export, scheduled CSV reports, a cross-organisation benchmark, and a configuration area for sites, zones, cameras, shifts, violation types and users. Data is separated per organisation by Postgres row-level security.

The system targets two violations: a missing high-vis vest (`ppe_no_vest`) and a person near a moving vehicle (`person_near_vehicle`). The pipeline currently reports only `person_near_vehicle`: vest state is computed and drawn on the annotated video, but no vest event is created. Proximity alerts are test events for now, because a block marked `TEST ONLY` in `pipeline/inference.py` bypasses the geometry, rider and motion checks.

The safety score of a window (a day, shift, zone, week or month) is 100 minus the severity points of its violations, floored at 0. Each site can set a points budget ("Points to zero", default 100) that scales it: score = 100 × max(0, budget − points) / budget.

[`docs/architecture.md`](docs/architecture.md) has the full design write-up: data model, security model, every page, design rationale and known limitations.

## Tech stack

| Layer | Technology | Used for |
| --- | --- | --- |
| Frontend | React 19 (`react`, `react-dom` ^19.3.1) | Single-page dashboard. Hash routing, the SVG trend chart, tables and menus are hand-written: there is no router, chart or UI library. |
| Frontend | Vite 8 (`vite` ^8.3.4, `@vitejs/plugin-react` ^6.1.2) | Dev server and build. `base` is `/ppe_dashboard/` for GitHub Pages. |
| Frontend | `@supabase/supabase-js` ^2.118.0 | Auth, database queries, signed clip URLs and calls to the `admin-users` function. |
| Backend | Supabase Postgres 17 | All data: organisations, sites, zones, devices, shifts, violation types, incidents, violations, clips, sessions, daily people counts. |
| Backend | Postgres row-level security | Per-organisation isolation and admin/customer roles, enforced on every query. |
| Backend | Supabase Auth | Email and password sign-in, invite links. |
| Backend | Supabase Storage | Private `incident-clips` bucket for MP4 clips and `reports` bucket for report CSVs, accessed through signed URLs. |
| Backend | Supabase Edge Functions (Deno 2, TypeScript) | `ingest` for devices, `admin-users` for user management, `reports` for scheduled CSV reports. All use `npm:@supabase/supabase-js@2.118.0`. |
| Backend | Supabase Realtime | Pushes new incidents, violations and clips to the dashboard, filtered by row-level security. |
| Backend | `pg_cron`, `pg_net`, Vault | Hourly job that asks the `reports` function to generate due reports; Vault holds its URL and secret. |
| Pipeline | Python 3 | Device agent (file and live modes, retry queue, heartbeat), inference and ingest client. |
| Pipeline | `ultralytics` 8.4.176 (YOLO), BoT-SORT | Detection and tracking. Pinned because BoT-SORT behaviour can change between releases. |
| Pipeline | OpenCV, NumPy (via `ultralytics`), `lap` 0.5.13 | Video I/O, drawing, geometry; `lap` for the tracker's assignment step. |
| Pipeline | ffmpeg and ffprobe | Recording the camera in segments (live mode) and cutting H.264 clips the browser can play (`pipeline/clips.py`). |
| Pipeline | `requests` (>=2.32), `python-dotenv`, `tqdm` | Calls to the `ingest` function; reading `pipeline/device.env`; progress bars in `inference.py`. |
| Hardware | NVIDIA Jetson Orin Nano | Runs the pipeline on site. |
| Hosting | GitHub Pages | Frontend, built and deployed by `.github/workflows/deploy.yml` (Node 24) on every push to `main`. |
| Hosting | Hosted Supabase | Database, auth, storage and edge functions. The project URL is in `frontend/src/config.js`. |

## Architecture

```mermaid
flowchart LR
    subgraph Site
        J["Jetson Orin Nano<br/>device_agent.py --live<br/>ffmpeg segments, inference.py, clips.py<br/>spool/ retry queue"]
    end
    subgraph Supabase
        I["Edge function<br/>ingest"]
        A["Edge function<br/>admin-users"]
        R["Edge function<br/>reports"]
        C["pg_cron (hourly)"]
        RT["Realtime"]
        DB[("Postgres<br/>+ row-level security")]
        S[("Storage<br/>incident-clips, reports (private)")]
        AU["Auth"]
    end
    B["React dashboard<br/>(GitHub Pages)"]

    J -- "POST /ingest/session, /clip, /heartbeat<br/>x-device-serial, x-device-key" --> I
    I -- "service role" --> DB
    I -- "signed upload URL" --> J
    J -- "PUT clip (signed URL)" --> S
    B -- "supabase-js, publishable key + user JWT" --> DB
    B -- "signed download URL" --> S
    B -- "sign-in" --> AU
    B -- "POST /admin-users/invite, /remove<br/>user JWT" --> A
    A -- "service role" --> DB
    A -- "service role" --> AU
    C -- "POST /reports/run<br/>x-cron-secret" --> R
    B -- "POST /reports/run-now<br/>user JWT" --> R
    R -- "service role: CSV" --> S
    DB -- "inserts" --> RT
    RT -- "new incidents (RLS)" --> B
```

- **Detection to incident.** `device_agent.py` runs `inference.py` over the video in `CAMERA_SOURCE`. The tracker writes event episodes to `scenario_events.json`. The agent turns each `PERSON_VEHICLE_PROXIMITY` episode into an incident with code `person_near_vehicle` and posts the session (start, end, people observed, incidents) to `POST /ingest/session`. The function maps codes to the organisation's violation types (unknown codes are skipped and returned as `skipped_codes`), assigns each incident to a shift in the site's timezone and upserts on `(device_id, session_id, episode_id)`, so retries don't duplicate.
- **Clips.** For each saved incident the agent cuts a clip from the annotated video and calls `POST /ingest/clip`, which records the `incident_clips` row and returns a signed upload URL for `<serial>/<incident_id>.mp4`. The agent PUTs the file straight to Storage; the video never passes through the function.
- **Device authentication.** Every request carries `x-device-serial` and `x-device-key`. The key is 32 random bytes generated in the admin's browser and shown once; only its SHA-256 hash is stored in `devices.key_hash`, and the function compares hashes in constant time. JWT verification is off for `ingest` (`supabase/config.toml`).
- **Live mode on the device.** `device_agent.py --live` records the camera with ffmpeg in segments (default 5 minutes) and reports each finished segment as a session. Reports are written to `pipeline/spool/` first and retried with backoff while the device is offline, and a background thread sends a heartbeat every minute so the camera shows online.
- **Dashboard reads.** The browser queries Postgres directly through `supabase-js` with the publishable key and the user's session. Row-level security limits every member to their own organisation, makes configuration tables writable by admins only, and makes incidents, violations and clips read-only to all users: only the service role (the `ingest` function) writes them. Clips play through 1-hour signed download URLs.
- **Push.** The dashboard subscribes to inserts on `incidents`, `violations` and `incident_clips` through Supabase Realtime, which applies the same row-level security, and reloads its data when one arrives. The "Live" badge shows whether that subscription is connected.
- **Scheduled reports.** Every hour `pg_cron` calls the `reports` function, which writes a CSV of each report's site incidents for the period that just ended (previous day, Monday to Sunday, or calendar month) to the private `reports` bucket. Members download them from the Reports page. Nothing is emailed.
- **Benchmark.** The `benchmark()` SQL function compares the organisation's mean daily score with the quartiles of every site on the platform that reported footage in the last 30 days. It returns aggregates only, and only once at least 5 sites contribute.
- **Why `admin-users` exists.** Creating and deleting auth users needs the service-role key, which must never reach the browser. The function checks the caller's JWT, requires an admin profile and acts only within that admin's organisation. Invites return a link for the admin to send, so no SMTP provider is needed.

## Running locally

### Prerequisites

| Tool | Version | Needed for |
| --- | --- | --- |
| Node.js | 24 (from `.github/workflows/deploy.yml`) | Frontend |
| Supabase CLI | Not pinned in the repo; any recent version that supports Postgres 17 and Deno 2 edge functions (`supabase/config.toml`). | Local Supabase, migrations, functions |
| Docker | Any version the Supabase CLI supports | `supabase start` |
| Python | 3.9 or later (`zoneinfo`); not pinned in the repo. The Colab notebooks the pipeline was ported from ran on Python 3.13. | Pipeline |
| ffmpeg and ffprobe | Any recent build with `libx264` | Clip cutting in the pipeline |

### Supabase

From the repository root:

```sh
supabase start
```

This starts the local stack in Docker and applies every migration in `supabase/migrations/` on first start. It prints the local API URL, the publishable (anon) key and the service-role key; `supabase status` prints them again. The ports are set in `supabase/config.toml` so they don't clash with other local projects:

| Service | Port |
| --- | --- |
| API (REST, Auth, Storage, Functions) | `54331` |
| Postgres | `54332` |
| Shadow database (for `db diff`) | `54330` |
| Studio | `54333` |
| Local mail testing UI | `54334` |
| Analytics | `54337` |
| Edge function inspector | `8083` |

To wipe the local database and re-apply all migrations:

```sh
supabase db reset
```

`supabase/config.toml` enables seeding from `supabase/seed.sql`, but that file does not exist, so the database starts empty.

Serve the edge functions:

```sh
supabase functions serve
```

They are then available at `http://127.0.0.1:54331/functions/v1/ingest`, `.../admin-users` and `.../reports`. All read `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`, which the CLI provides locally and the platform provides on the hosted project. The service-role key bypasses row-level security: use it only in edge functions and never in `frontend/`.

The `reports` function also needs `REPORTS_CRON_SECRET`, a random string shared with the hourly cron job. Locally, put it in a file outside the repo and pass it to `serve`:

```sh
echo "REPORTS_CRON_SECRET=$(openssl rand -hex 32)" > ../reports.env
supabase functions serve --env-file ../reports.env
```

On the hosted project, set it with `supabase secrets set REPORTS_CRON_SECRET=<secret>`. Then give the cron job the same secret and the URL to call, in the SQL editor (Studio locally, the dashboard when hosted):

```sql
select vault.create_secret('<secret>', 'reports_cron_secret');
-- Hosted: https://<project-ref>.supabase.co. Locally: http://kong:8000, the API as the database container sees it.
select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
```

Until both Vault secrets exist the job does nothing; admins can still generate a report with "Run now" on the Reports page. To trigger the job by hand: `curl -X POST <api-url>/functions/v1/reports/run -H "x-cron-secret: <secret>"`.

Create the first admin. Nothing in the app creates an organisation, and the dashboard refuses to load until the user has a profile and the organisation has at least one site, so the first admin is set up by hand:

1. Open Studio at `http://127.0.0.1:54333`, go to Authentication, add a user with an email and password and auto-confirm it.
2. In Studio's SQL editor, run (with your email):

   ```sql
   with org as (
     insert into organisations (name) values ('Example Ltd') returning id
   ), site as (
     insert into sites (org_id, name, timezone)
     select id, 'Main site', 'Europe/London' from org
     returning org_id
   )
   insert into profiles (id, org_id, email, role)
   select u.id, site.org_id, u.email, 'admin'
   from auth.users u, site
   where u.email = 'admin@example.com';
   ```

3. Sign in to the dashboard with that user. Further users are invited from the Configuration page.

### Frontend

```sh
cd frontend
npm ci
npm run dev
```

The dev server runs at `http://localhost:5173/ppe_dashboard/`. To build into `frontend/dist/` and serve the build:

```sh
npm run build
npm run preview
```

The Supabase project is set in `frontend/src/config.js` (`supabaseUrl`, `supabaseKey`). It points at the hosted project by default. To use the local stack, change it to:

```js
export default {
  supabaseUrl: 'http://127.0.0.1:54331',
  supabaseKey: '<publishable (anon) key printed by supabase start>',
};
```

Don't commit that change: GitHub Pages builds from `main`. The publishable key is meant to be public; row-level security protects the data.

Invite links from `admin-users` redirect to the page the admin is on. Supabase Auth only accepts redirect URLs listed in `supabase/config.toml` (`site_url` and `additional_redirect_urls`); the Vite dev server URL `http://localhost:5173/ppe_dashboard/` is in that list, so local invite links land on the dashboard. If you serve the frontend from another URL, add it there and restart Supabase. On the hosted project, the GitHub Pages URL must be in the Auth redirect allow list in the Supabase dashboard.

Demo mode: add `?asOf=YYYY-MM-DD` to the URL, for example `http://localhost:5173/ppe_dashboard/?asOf=2026-10-12#/overview`. The dashboard renders as at 23:59 on that day in the site's timezone, stops the 60-second refresh, and shows "Demo" with a "Go live" link instead of "Live". Use it to show incidents from recorded footage at their recording date.

### Pipeline

```sh
cd pipeline
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp device.env.example device.env
```

`requirements.txt` installs PyTorch through `ultralytics`, which gives a CPU-only build on the Jetson. To use the GPU, install NVIDIA's PyTorch and torchvision wheels for your JetPack version first (see NVIDIA's "Installing PyTorch for Jetson Platform" guide), then install `requirements.txt`; pip keeps the existing `torch` because `ultralytics` doesn't pin it. Check with `.venv/bin/python -c "import torch; print(torch.cuda.is_available())"`.

Fill in `pipeline/device.env`. Relative paths are resolved against `pipeline/`. `device.env` is gitignored; `device.env.example` documents every key.

| Key | Required | Meaning | Example |
| --- | --- | --- | --- |
| `INGEST_URL` | Yes | Base URL of the `ingest` function. The client appends `/session`, `/clip`, `/heartbeat`. | `http://127.0.0.1:54331/functions/v1/ingest` or `https://<project-ref>.supabase.co/functions/v1/ingest` |
| `DEVICE_SERIAL` | Yes | Camera serial as entered on the Configuration page. | `FMDC1_00` |
| `DEVICE_KEY` | Yes | Key shown once when the camera was added or its key replaced. | 43 base64url characters |
| `CAMERA_SOURCE` | Yes | Video file to process. | `videos/FMDC1_00_20261012202913.mp4` |
| `MODEL` | Yes | YOLO weights. Must exist. | `best.pt` |
| `CALIBRATION` | Yes | Height calibration lookup. Must exist. | `y_pixel_to_height_scale_lookup.json` |
| `GPU` | No | Passed to `inference.py --device`. Default `cpu`. | `0` |
| `CAMERA_TIMEZONE` | No | Timezone of the timestamp in the video file name. Default `Europe/London`. | `Europe/London` |
| `RECORDING_STARTED_AT` | No | Recording start with an offset. Overrides the file name. | `2026-10-12T20:29:13+01:00` |

Unless `RECORDING_STARTED_AT` is set, the `CAMERA_SOURCE` file name must end in `_YYYYMMDDHHMMSS`, the local start time of the recording.

To get a serial and key: on the dashboard's Configuration page, add a zone, add a camera in that zone and copy the `DEVICE_SERIAL` and `DEVICE_KEY` lines it shows once into `device.env`. Add a violation type with code `person_near_vehicle` as well, or the backend skips every incident.

Run inference on a video without reporting anything:

```sh
.venv/bin/python inference.py \
    --model best.pt \
    --video path/to/video.mp4 \
    --calibration y_pixel_to_height_scale_lookup.json \
    --run-name first_test \
    --device cpu
```

Results go to `outputs/first_test/`: the annotated video, a per-frame state log, `scenario_events.json` and `scenario_summary.json`. A run name can't be reused. Use `--device 0` for the first GPU (the default).

Run the device agent on a video file in `CAMERA_SOURCE`: it runs inference, reports the session and uploads one clip per incident:

```sh
.venv/bin/python device_agent.py
```

Or run it on a camera: set `CAMERA_SOURCE` to an `rtsp://` URL or a device such as `/dev/video0` and start live mode, which records 5-minute segments (`CAPTURE_SEGMENT_S`), processes each one, sends a heartbeat every minute and runs until stopped:

```sh
.venv/bin/python device_agent.py --live
```

Every report is queued in `pipeline/spool/` and retried with backoff if the backend can't be reached. To retry the queue now:

```sh
.venv/bin/python device_agent.py --flush
```

Report an existing run's incidents again without inference or clip upload:

```sh
.venv/bin/python device_agent.py --run-dir outputs/first_test --metadata-only
```

The run's video must match `CAMERA_SOURCE`. The session id is kept in `outputs/<run>/session_id.txt`, so reporting the same run twice updates the session instead of creating a second one.

Send one heartbeat by hand, which shows the camera as online on the dashboard for 10 minutes:

```sh
.venv/bin/python ingest_client.py
```

The agent needs migration `20261104170000_incident_episodes.sql` and the matching `ingest` function; it stops with an error if the response has no `episode_id`s. See [`pipeline/README.md`](pipeline/README.md) for the output files, live mode settings, running it as a systemd service, the retry queue, the pathway segmentation options and the pipeline's limitations.

## Repo layout

| Path | What it is |
| --- | --- |
| `frontend/` | React + Vite dashboard. |
| `supabase/` | Supabase CLI project: local config, SQL migrations, edge functions. |
| `pipeline/` | Python detection pipeline and device agent for the Jetson, with the model weights and calibration file. |
| `notebooks/` | The Google Colab notebooks the pipeline was ported from. Reference only. |
| `docs/` | `architecture.md`: the full design write-up. |
| `.github/workflows/deploy.yml` | Builds `frontend/` and deploys it to GitHub Pages on push to `main`. |
| `.mcp.json` | Supabase MCP server config for coding agents, pointing at the hosted project. |
| `.gitignore` | Secrets (`.env`, `device.env`), Supabase CLI state, Python and Node build output, OS and editor files. `pipeline/.gitignore` also ignores `outputs/`, `captures/` and `spool/`. |
| `README.md` | This file. |

```text
frontend/
  index.html                  page shell, loads the Inter and JetBrains Mono fonts
  vite.config.js              base path /ppe_dashboard/
  src/
    config.js                 Supabase URL and publishable key
    main.jsx                  React entry point
    App.jsx                   auth gate, sign-in, set-password, data loading, site choice, Realtime, ?asOf=
    Dashboard.jsx             app shell, hash routing, period switch, zone scope, CSV export
    lib/
      supabase.js             Supabase client
      loadData.js             queries Supabase, converts to site-local time, builds the dataset
      model.js                every derived figure, and scoping to one zone
      score.js                the safety score formula
      exportCsv.js            CSV building and download for Export
      dates.js, format.js     date and number helpers
      deviceKeys.js           device key generation and SHA-256 hashing
    components/               Sidebar, Topbar, Scope menus, KPI tiles, TrendChart, incident Drawer,
                              EditableTable, shared UI and icons, DashboardContext
    pages/                    Overview, Incidents, Shifts, Zones, Reports (site comparison, benchmark,
                              scheduled reports), Configuration
    styles.css                all styles
supabase/
  config.toml                 local ports, auth settings, verify_jwt = false for all three functions
  migrations/
    20261017152910_initial_schema.sql         tables, incident-clips bucket
    20261017153002_rls_policies.sql           row-level security, private helper functions
    20261017154241_site_daily_stats.sql       people observed per site per day
    20261017221151_device_sessions.sql        one row per reported session, stats refresh function
    20261019014444_delete_violation_type.sql  admin-only delete of a type and its history
    20261104170000_incident_episodes.sql      incidents keyed by episode instead of track
    20261119100000_realtime_incidents.sql     incident tables published to Realtime
    20261119100100_scheduled_reports.sql      reports tables and bucket, hourly pg_cron job
    20261119100200_benchmark.sql              benchmark() function, baseline check
  functions/
    ingest/index.ts           device endpoints: /session, /clip, /heartbeat
    admin-users/index.ts      user endpoints: /invite, /remove
    reports/index.ts          report endpoints: /run (cron), /run-now (admin)
pipeline/
  device_agent.py             entry point: file and live modes, incident building, report, clip upload, heartbeat
  spool.py                    on-disk retry queue for reports
  inference.py                YOLO + BoT-SORT scenario tracker, writes outputs/<run-name>/
  clips.py                    ffmpeg clip cutting
  ingest_client.py            HTTP client for the ingest function
  config.py                   loads and validates device.env
  device.env.example          template for device.env
  best.pt                     YOLO weights: Person, Safety_Vest, Vehicle; image size 960
  y_pixel_to_height_scale_lookup.json   per-camera height calibration
  requirements.txt            pinned ultralytics and lap, requests, python-dotenv, tqdm
```
