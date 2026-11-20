# PPE Safety Dashboard: full project summary

## What it is
A multi-tenant web dashboard for industrial site safety. Cameras running an object-detection model detect safety violations. The target violations are a missing high-vis vest and a person too close to a moving vehicle; the pipeline currently reports only the second (see section 5). The violations are reported to a Supabase backend and shown to site managers as incidents, scores, breakdowns by shift and zone, and video clips. My task was building the dashboard; the focus is the dashboard and its design choices. The safety score is 100 minus the severity points of a window's violations, scaled by a per-site points budget (details in section 4).

## Repository layout
```
ppe_dashboard/
├─ supabase/            backend: config.toml, 9 SQL migrations, 3 edge functions (Deno/TypeScript)
├─ frontend/            React 19 + Vite single-page app (~2,500 lines of JS/JSX)
├─ pipeline/            Python detection pipeline (YOLO + tracker) and device agent that reports to the backend
├─ notebooks/           Colab notebooks the pipeline was ported from
├─ docs/                this document
├─ .github/workflows/   GitHub Pages deploy for the frontend
├─ .mcp.json            Supabase MCP server config for coding agents
└─ README.md            setup and running instructions
```
Run `git log` for the history. An early commit replaced a plain-JS mock (`frontend-mock/`) with the React app.

## Architecture
```
Jetson (device_agent.py)                           Supabase                          Browser
YOLO + BoT-SORT tracker ──HTTPS POST JSON──► ingest edge function ──► Postgres ◄── React dashboard
ffmpeg clip ──────────HTTPS PUT (signed URL)──► Storage bucket ◄──signed URL───┘     │
                                                admin-users edge function ◄──────────┤ (invite/remove users)
                       pg_cron (hourly) ──────► reports edge function ──► Storage ◄──────┘ (CSV downloads)
                                                Realtime ─────────────────────────────────► (new incidents pushed)
```
- No custom backend server. The browser talks directly to Supabase's auto-generated REST API (PostgREST) through `@supabase/supabase-js`. Security is enforced in the database with Row Level Security (RLS).
- Edge functions exist only where the logic needs the service-role key, which bypasses RLS: device ingest, user management and scheduled report generation.
- Cameras make outbound HTTPS calls only, so no inbound ports need to be opened on the site network.

---

## 1. Supabase backend

### Local config (`supabase/config.toml`)
Postgres 17. Custom ports (API 54331, DB 54332, Studio 54333, mail 54334) so it doesn't clash with other local projects. The API returns at most 1000 rows per request (`max_rows = 1000`). Storage file size limit is 50 MiB. Email signup is on, with confirmations off. Realtime pushes new incidents to the dashboard. `additional_redirect_urls` includes the Vite dev server URL so local invite links work. There's also a hosted Supabase project, which the frontend points at.

### Data model (migration `initial_schema`)
Hierarchy:
```
organisations
 ├─ profiles         (id = auth.users.id, org_id, email, role 'admin' | 'customer')
 ├─ violation_types  (code, label, severity_points ≥ 0; unique per org)
 └─ sites            (name, timezone, default Europe/London)
     ├─ shifts           (name, starts_at, ends_at as time; may cross midnight)
     ├─ score_configs    (baseline_score > 0, the points that take the site's score to 0; score_window default 'daily', unused; at most one per site)
     ├─ site_daily_stats (site_id, day, people_observed): added later
     └─ zones            (name, zone_type)
         └─ devices          (serial unique, model, key_hash, last_heartbeat)
             ├─ device_sessions  (one per processed recording / tracker run, people_observed): added later
             └─ incidents        (zone_id, device_id, shift_id, session_id, track_id, episode_id, started_at, ended_at, status open|closed)
                 ├─ violations      (violation_type_id, first_seen_at, last_seen_at, confidence 0–1, vote_ratio 0–1; unique per incident+type)
                 └─ incident_clips  (storage_path unique, duration_s, blurred)
```
- All keys are UUIDs. Times are `timestamptz`. Foreign keys cascade on delete. An incident's shift is set to null if the shift is deleted.
- **One incident = one event episode in one session on one device.** Unique key `(device_id, session_id, episode_id)`, since migration `20261104170000_incident_episodes.sql`. Before that the key was `(device_id, session_id, track_id)`, one incident per tracked person; that migration backfilled existing rows with `episode_id = 'track:<track_id>'`, and the ingest function still uses that value when a client sends no `episode_id`. The same person can now have several incidents in one session. Each violation type appears at most once per incident.
- RLS is enabled on every table.
- A private storage bucket `incident-clips` is created.

### Security: Row Level Security (migration `rls_policies`)
- A `private` schema holds `security definer` helper functions, which the API doesn't expose: `current_org_id()`, `is_admin()`, `site_in_org()`, `zone_in_org()`, `incident_in_org()`. They walk up the hierarchy to the user's org.
- **Every member reads only their own organisation's data** (multi-tenant isolation).
- **Configuration tables** (organisations read-only; profiles, sites, zones, devices, shifts, score_configs, violation_types): members can read, and only admins of that org can insert, update or delete.
- **Incidents, violations, incident_clips: read-only for all users.** No user (not even an admin) can create or edit them. Only the service role, used by the ingest function, writes them. That makes incident records tamper-proof evidence.
- `revoke select (key_hash) on devices` means even logged-in users can't read device key hashes.
- Storage policy: a user can read a clip file only if an `incident_clips` row points at it and that incident belongs to their org.

### People counts (migrations `site_daily_stats` and `device_sessions`)
- `device_sessions`: one row per detection session with `people_observed`. Only the ingest function writes it (RLS enabled, no user policies).
- `site_daily_stats`: people observed per site per local day. Members read it.
- `refresh_site_daily_stats(site, day)`: **recomputes** the day's total as the sum over that day's sessions, in the site's timezone, rather than incrementing it, so a re-reported session is never double-counted. Only the service role can call it.
- Purpose: a denominator (people observed) for compliance rate and the future scoring algorithm.

### Realtime (migration `realtime_incidents`)
- `incidents`, `violations` and `incident_clips` are in the `supabase_realtime` publication. Realtime applies each table's RLS, so a member only receives changes for their own organisation.

### Scheduled reports (migration `scheduled_reports`)
- `scheduled_reports` (org, site, name, frequency `daily`|`weekly`|`monthly`, recipients): members read, admins manage, and the site must be in the admin's org.
- `report_runs` (report, period start and end, storage path, incident count): one row per generated file, unique per report and period. Members read; only the `reports` function writes.
- Private `reports` bucket. Storage policy: a member can read a file only if a `report_runs` row of their org points at it.
- A `pg_cron` job (`generate-scheduled-reports`, at :15 every hour) calls `POST /functions/v1/reports/run` through `pg_net`, with the project URL and a shared secret read from Vault (`project_url`, `reports_cron_secret`). Until both secrets exist the job does nothing.

### Benchmark (migration `benchmark`)
- `benchmark(p_as_of date, p_days int default 30)`: `security definer`, callable by authenticated users. Every site, in any organisation, that reported a device session in the window contributes its mean daily score over the window (the same formula as the dashboard, with its own baseline). Returns the number of contributing sites, the 25th/50th/75th percentiles and the caller's own organisation's mean. The percentiles are null until at least 5 sites contribute, and nothing identifies another organisation's site.
- The same migration requires `score_configs.baseline_score > 0` and defaults `score_window` to `'daily'`.

### Controlled deletion (migration `delete_violation_type`)
- `delete_violation_type(type_id)` is a `security definer` function callable by authenticated users. It checks that the caller is an admin of the type's org, deletes that type's violations, then any incidents left with none, then the type. It returns the counts.
- It exists because admins deliberately have no delete rights on violations or incidents. This is the single audited exception.

### Edge function `ingest` (for devices)
- JWT verification is off. Devices authenticate with the headers `x-device-serial` and `x-device-key`. The function SHA-256 hashes the key and compares it against `devices.key_hash` with a constant-time (`timingSafeEqual`) comparison. It uses the service-role client.
- `POST /ingest/session`: body `{session_id, recording, started_at, ended_at, people_observed, incidents:[{track_id, episode_id?, violations:[{code, first_seen_at, last_seen_at, confidence, vote_ratio}]}]}`.
  - Maps violation codes to the org's `violation_types`. **Unknown codes are skipped, not rejected**, logged, and returned as `skipped_codes`.
  - Rejects with 409 if the session id belongs to another device.
  - Upserts `device_sessions`.
  - Assigns each incident to a **shift using the site's local time**, handling overnight shifts that cross midnight.
  - Rejects duplicate `episode_id`s within one session with 400.
  - **Upserts** incidents (on `device_id, session_id, episode_id`) and violations (on `incident_id, violation_type_id`), so **retries are idempotent**.
  - Calls `refresh_site_daily_stats` and updates the heartbeat.
  - Returns the saved incidents (`id`, `track_id`, `episode_id`) and `skipped_codes`.
- `POST /ingest/clip`: checks that the incident belongs to this device, creates a **signed upload URL** for `<serial>/<incident_id>.mp4`, and upserts the `incident_clips` row (before the upload happens).
- `POST /ingest/heartbeat`: sets `last_heartbeat`.

### Edge function `reports` (scheduled reports)
- `POST /reports/run`: called by `pg_cron` with `x-cron-secret`, compared in constant time with the `REPORTS_CRON_SECRET` function secret. For each report, works out the most recent completed period in the site's timezone (yesterday; last Monday to Sunday; last calendar month) and, if no `report_runs` row exists for it, writes a CSV of the site's incidents in that period to `reports/<org>/<report>/<start>_<end>.csv` and records the run.
- `POST /reports/run-now {report_id}`: called by an admin from the Reports page with their session; regenerates that report's latest period. CORS is enabled.
- CSV columns: local date and time, incident id, violation labels and codes, total points, zone, camera, shift, duration, whether a clip exists.
- Nothing is emailed: recipients are stored for when an email provider is added.

### Edge function `admin-users` (for the Configuration page)
- Creating and deleting auth users needs the service role, which must never reach the browser. The browser sends the admin's JWT; the function verifies the user, checks that their profile role is admin, and acts only within the admin's org. CORS is enabled.
- `POST /invite {email, role, redirect_to}`: validates the input, calls `auth.admin.generateLink({type:'invite'})`, inserts the profile (rolling back the auth user if that fails) and **returns the invite link to the admin instead of emailing it**, so no SMTP provider is needed. Returns 409 if the email already exists.
- `POST /remove {user_id}`: you can't remove yourself, and the user must be in the same org. Deleting the auth user cascades to the profile.

---

## 2. Device authentication: per-camera hashed keys (headline design choice)
- When an admin adds a camera, or clicks "Replace key", the browser generates a **random 256-bit key** (`crypto.getRandomValues`, 32 bytes, base64url, 43 characters).
- Only its **SHA-256 hash** is stored in `devices.key_hash`. The plain key is **shown once** in the UI. It is never stored server-side. The UI shows it as `DEVICE_SERIAL=<serial>` and `DEVICE_KEY=<key>` lines to paste into `pipeline/device.env` on the device.
- Each request sends serial + key. The server hashes the key and compares it in constant time, which defeats timing attacks.
- Why: a database leak can't be used to impersonate cameras. Each device has its own key, so one compromised camera doesn't expose the others. "Replace key" revokes a stolen device instantly. Devices can't do interactive logins.
- Why plain SHA-256 instead of bcrypt: the key is 256 bits of randomness, not a guessable human password, so slow hashing isn't needed.
- Defence in depth: the `key_hash` column is revoked from client roles.
- Known weakness: the key is plaintext in `pipeline/device.env` on the device, so physical theft exposes it. Mitigation: rotate the key.

## 3. Video clips (Supabase Storage)
- Clips live in a private bucket. The database stores only the path.
- Upload: the device asks `/ingest/clip`, receives a one-time **signed upload URL**, and PUTs the MP4 straight to Storage. The video doesn't pass through the function.
- Viewing: the dashboard drawer requests a **signed download URL valid for 1 hour**. Storage RLS only issues it to members of the incident's org.
- Clips are cut by ffmpeg from the annotated video (boxes and states drawn on): H.264, 720p, CRF 28, no audio, faststart, ±2 s padding, max 20 s.
- The `blurred` flag exists. The pipeline currently always sends `false`, so face blurring isn't implemented.
- Known gap: the clip row is written before the upload, so a failed upload leaves a row with no file (the UI shows "Clip unavailable").

---

## 4. Frontend (the dashboard): `frontend/`

### Stack and structure
- React 19 + Vite 8. Only three runtime dependencies: `react`, `react-dom`, `@supabase/supabase-js`. No router, chart or UI library. Hash routing, the SVG trend chart, sparklines, tables and menus are hand-built. Fonts: Inter and JetBrains Mono.
- `config.js` holds the Supabase URL and the **publishable key**, which is safe in the browser because RLS guards the data.
- Files: `App.jsx` (auth gate, site choice, Realtime), `Dashboard.jsx` (shell, routing, zone scope, export), `lib/loadData.js` (Supabase → dataset), `lib/model.js` (all derived figures), `lib/score.js` (the score formula), `lib/exportCsv.js`, `lib/dates.js`, `lib/format.js`, `lib/deviceKeys.js`, `lib/supabase.js`, `components/` (Sidebar, Topbar, Scope, Kpis, TrendChart, Drawer, EditableTable, ui, icons, DashboardContext), `pages/` (6 pages).

### Auth flow (`App.jsx`)
- `onAuthStateChange` tracks the session. No session → **Sign in** form (email/password via `signInWithPassword`).
- Arriving from an invite or password-recovery link (detected from the URL hash before the client clears it) → **Choose a password** form (`auth.updateUser`, min 8 characters, confirmation).
- Signed in → `loadDashboardData()` runs once per user (not on token refreshes) for the chosen site → `<Dashboard>`. Shows loading and error states, including "account has no profile yet" and "no sites set up".
- `?asOf=YYYY-MM-DD` renders the dashboard as of the end of that day (for demos on recorded footage). Realtime and the refresh timer are off in this mode.
- **Real-time**: a Realtime channel listens for inserts and updates on `incidents`, `violations` and `incident_clips`; a burst of changes (an incident, then its violations, then its clip) triggers one background reload 1.5 s after the last one. On (re)subscribing it reloads once to catch up on anything missed. A 60-second timer still reloads to move the clock on and refresh camera online status, since heartbeats aren't pushed.
- The chosen site is kept in `localStorage` (per browser, wrapped in try/catch); switching site keeps the current dashboard on screen until the new one has loaded.

### Data loading (`lib/loadData.js`)
- Fetches the profile (role, org), then in parallel: the organisation, sites with nested zones → devices (serial, heartbeat) and shifts, violation types and `score_configs`.
- Fetches incidents from the first day of the previous month to now, **paginated in pages of 1000** (matches the API row cap), with nested zone, device, violations → types and clips in one query.
- Fetches `site_daily_stats` for people observed.
- Converts every timestamp to the **site's local timezone**. Groups incidents by local date and assigns display ids `EVT-YYYYMMDD-NNNN`. An incident's displayed type and severity is its most severe violation.
- Severity buckets from `severity_points`: ≥15 Critical, ≥8 High, ≥4 Medium, otherwise Low.
- Camera "online" = heartbeat within the last 10 minutes.
- Shows the site chosen in the scope menu (the first site by name if none is chosen) in detail. Every site's today/week/month scores are computed the same way, for the ranking and the site comparison.

### Scoring (`lib/score.js`)
- Score = round(100 × max(0, baseline − points) / baseline), where points is the total `severity_points` of every violation in the window (an incident counts the sum of its violations) and baseline is the site's `score_configs.baseline_score`, default 100. With the default this is max(0, 100 − points). Every window (day, shift, zone, week, month) starts at 100 and counts only the violations inside it. Zone and shift scores apply the same rule to filtered incidents.
- The baseline is a per-site points budget ("Points to zero" on the Configuration page): 200 halves how much each point costs. Keeping the score out of 100 keeps every bar, chart and cross-site ranking comparable.
- The formula lives in one function used by `loadData.js` and `model.js`; the `benchmark` SQL function computes the same thing.

### App shell (`Dashboard.jsx`)
- Hash routes `#/overview`, `#/incidents`, `#/shifts`, `#/zones`, `#/reports`, `#/configuration` (admin only; customers are redirected to Overview and see a locked, disabled nav item).
- The **period switch Today / Week / Month** drives every analytics page. The previous-period comparison is "vs yesterday", "vs same point last week" or "vs same point last month".
- `scopeToZone(data, zone)` narrows the dataset to the zone chosen in the scope menu (its incidents, cameras and the zone itself); site scores and people observed stay site-wide. Then `createDerivations(data)` → `deriveModel(period)`, memoised. It's shared through React Context with `selectedIncidentId`, `openDrawer` and `reloadData`.
- Keyboard and accessibility: Escape closes menus and then the drawer, focus returns to the originating row, there are ARIA roles for menus and the dialog, and `aria-current` on the active nav item.

### Top bar and sidebar
- Scope breadcrumb menus Organisation / Site / Zone. Site loads that site in detail; Zone narrows every page to one zone (and resets the Incidents page's zone filter). A user belongs to one organisation, so that menu only names it.
- Date, period switch, and a "Live" indicator (grey "Connecting" while the Realtime channel isn't subscribed) with "X of Y cameras online" and "Last event HH:MM".
- **Export** downloads the incidents of the current period and scope as CSV (on the Incidents page, with its filters applied). Disabled on Reports and Configuration.
- The sidebar shows the user's initials, email, role and Sign out.

### Pages
1. **Overview**: KPI tiles (safety score with delta and 7-day sparkline; incident count with delta; critical/high counts; leading violation; people observed and **compliance rate** = (people observed − PPE violations) / people observed). Safety score trend chart (Today = step chart through the day, one step per incident, against yesterday; Week/Month = daily points against the previous period, dashed line). Incidents by type (bars, ranked by count, then severity, then recency). Shift and zone score tables. Recent incidents today (5). Site ranking with company average.
2. **Incidents**: the full log for the period, newest first. Filters: severity (segmented buttons), zone, violation type, and clear filters, with a count of "N of M". Columns: time, event id, violation, severity, zone, camera, shift, points deducted, clip icon. Clicking a row opens the **drawer**.
3. **Incident drawer**: plays the private clip via a signed URL (loading, unavailable and "no clip" states; pauses on close), with time, violation, severity, points deducted, zone, camera, shift, and **score after the event** (running score through the day).
4. **Shifts**: a performance table (hours, score, incidents, high-risk count, leading violation, an "in progress" marker for the current shift), a **violations × shift matrix**, and a daily score per shift alongside the site score.
5. **Zones**: a performance table (sorted worst first, with cameras), a **violations × zone matrix**, and a camera table (zone, online/offline, incident count, last event).
6. **Reports**: site comparison ranked by score for today/week/month, with company average and median. **NODE benchmark**: your organisation's mean daily score over the last 30 days against the top quartile, median and bottom quartile of every contributing site on NODE, or "Available once at least 5 sites contribute data". **Scheduled reports**: name, site, frequency, recipients and a download link for the latest generated file; admins add, edit, delete and "Run now".
7. **Configuration** (admin only): `EditableTable` components with inline add, edit and delete, error messages and delete confirmations, for:
   - **Sites** (name, timezone picker, "Points to zero" baseline saved to `score_configs`, zone count)
   - **Zones** per site (name, optional type, camera count)
   - **Cameras** (serial validated `[A-Za-z0-9_-]`, not editable after creation; zone; model; status from the last heartbeat). Adding a camera shows its key once. "New key" / "Replace key" rotates it, and the device stops reporting until updated.
   - **Shifts** (name, start, end, computed length)
   - **Violation types** (label; code validated `^[a-z][a-z0-9_]*$`, not editable after creation; severity points, with the severity derived from them; "PPE" if the code starts with `ppe_`; "Detected: By cameras / Not yet" based on which codes the pipeline emits; recorded count). Deleting a type with history goes through `delete_violation_type`.
   - **Users** (email, role Admin/Customer, invite → link shown once to copy, change role, remove)
   - Friendly error for unique-constraint violations. After any change, the dashboard data reloads in the background.

---

## 5. Detection pipeline (context): `pipeline/`
- Python: `ultralytics` (YOLO, pinned to 8.4.176), `lap`, `requests`, `python-dotenv` (reads `device.env`) and `tqdm` (progress bars in `inference.py`); OpenCV and NumPy come in through `ultralytics`.
- Flat modules, no package:
  - `config.py`: `load_config()` reads `pipeline/device.env` and fails if `INGEST_URL`, `DEVICE_SERIAL`, `DEVICE_KEY`, `CAMERA_SOURCE`, `MODEL` or `CALIBRATION` is missing. `MODEL` and `CALIBRATION` are resolved relative to `pipeline/` and must exist.
  - `inference.py`: the scenario tracker, a port of `notebooks/Inference_Script.ipynb` plus the optional path segmentation from `notebooks/Path_Segmentation_Script.ipynb`. Processes one video file per run and writes `outputs/<run-name>/`: `annotated_scenario_tracker.mp4`, `frame_scenario_state.jsonl`, `scenario_events.json`, `scenario_summary.json`. A run name can't be reused.
  - `clips.py`: `cut_clip()` re-encodes a browser-playable clip with ffmpeg and measures it with ffprobe.
  - `ingest_client.py`: `IngestClient` with `report_session()`, `upload()` (POST `/clip`, then PUT to the signed URL, sent to the `INGEST_URL` host) and `heartbeat()`. Running the file directly sends one heartbeat.
  - `spool.py`: the on-disk retry queue (`spool/pending/`, `spool/failed/`).
  - `device_agent.py`: the entry point. File mode runs `inference.py` on `CAMERA_SOURCE` (or reuses an existing run with `--run-dir`); live mode (`--live`) records the camera into segments and processes each one. Either way it builds incidents from the events, cuts one clip per incident (skipped with `--metadata-only`), queues the report and delivers it. `--flush` retries the queue.
  - There is no separate incidents module; incident building lives in `device_agent.py`.
- **Live mode**: ffmpeg records `CAMERA_SOURCE` (an RTSP or other network stream, copied as is, or a V4L2 device, encoded with libx264) into `captures/<serial>_<YYYYMMDDHHMMSS>.mp4` segments of `CAPTURE_SEGMENT_S` (default 300 s), named in `CAMERA_TIMEZONE`, and is restarted if it exits. Each finished segment is one session. Once its clips are cut and its report queued, the segment and annotated video are deleted unless `KEEP_SEGMENTS=true`. A heartbeat thread posts `/heartbeat` every `HEARTBEAT_INTERVAL_S` (default 60 s). ffmpeg runs in its own session, so a stop signal reaches only the agent, which stops ffmpeg with SIGINT so the last segment is finalised; leftover segments are processed on the next start.
- Recording start time comes from the last 14 digits of the file name, read in `CAMERA_TIMEZONE` (default `Europe/London`): `FMDC1_00_20261012202913.mp4` started 2026-10-12 20:29:13 local time. `RECORDING_STARTED_AT` (ISO 8601 with offset) overrides it.
- The session id is a random UUIDv4 stored in `<run-dir>/session_id.txt`. Re-reporting the same run directory reuses it, so retries update rather than duplicate. Processing the same video again in a new run creates a new session.
- Model: custom YOLO `best.pt` with 3 classes (0 Person, 1 Safety_Vest, 2 Vehicle), image size 960, BoT-SORT tracking (`botsort.yaml`).
- The scenario tracker produces explainable state per person and event episodes:
  - **Vest state**: vests are associated to a person's torso box. Evidence counts only on frames where the person's geometry is usable (not too small, not cut off at the edge). It needs ≥10 valid observations within a 30-frame history; ≥60% vest presence → `VEST_PRESENT`, ≤15% → `VEST_REVIEW`. This state is drawn on the video and logged per frame, but no event is created for it, so missing vests are not reported to the backend yet.
  - **PERSON_VEHICLE_PROXIMITY**: the distance between person and vehicle is estimated from the per-camera calibration lookup (`y_pixel_to_height_scale_lookup.json`, reference person height 176 cm). Threshold 2 m. The condition must persist for 8 of the last 15 frames. The tracker contains vehicle-motion and rider/operator suppression checks, but a block marked `TEST ONLY` in `inference.py` currently bypasses the geometry, rider and motion checks, so alerts are test events. Confidence is a weighted mix of detection, geometry, persistence and motion.
- `device_agent.py` maps `PERSON_VEHICLE_PROXIMITY → person_near_vehicle`. Each event becomes one incident with `episode_id` = the event id and one violation (first/last seen, maximum confidence). Other event types are dropped.
- People observed = person tracks seen for at least one second's worth of frames.
- The agent checks that the run's video matches `CAMERA_SOURCE`, saves the backend response to `<run-dir>/report_response.json`, and prints any `skipped_codes`.
- **Retry queue**: every report is written to `spool/pending/` (write then rename) before delivery. Connection errors, timeouts and 5xx/408/429 keep it with exponential backoff (30 s doubling to 30 min); other 4xx move it to `spool/failed/`. Clips already uploaded are recorded in the job, and the backend upserts, so a half-delivered job is safe to resend.

---

## 6. Key design choices (for the presentation)
1. **Supabase instead of a custom backend**: auth, Postgres, storage, Realtime, cron, an auto API and edge functions out of the box. Effort went into the dashboard. Custom logic only in 3 edge functions.
2. **Security in the database (RLS)**: applies to every query regardless of path. Multi-tenant org isolation. Admin vs customer roles. Incidents are writable only by the service role, which makes them tamper-proof.
3. **Per-camera random keys stored as SHA-256 hashes**: shown once, rotatable, constant-time compare, hash column hidden from clients.
4. **Service-role key never in the browser**: user management goes through an edge function that verifies the caller is an admin.
5. **Invite links instead of emails**: works without an SMTP provider.
6. **One incident per event episode** rather than per frame (per tracked person before migration `20261104170000_incident_episodes.sql`). One violation row per type per incident.
7. **Idempotent ingest**: a session id kept per run directory, upserts on natural keys, and stats recomputed rather than incremented, so retries never duplicate or double-count.
8. **Fault-tolerant ingest**: unknown violation codes are skipped and reported back, rather than failing the batch.
9. **Timezone-correct**: shift assignment and day boundaries use each site's timezone, and overnight shifts are supported.
10. **Clips in object storage with signed URLs**: one-time upload links for devices, 1-hour playback links for viewers, access tied to org membership.
11. **Controlled deletion via a single security-definer function** rather than giving admins broad delete rights.
12. **Lean frontend**: 3 dependencies, hand-built charts and routing, all metrics derived in one module (`model.js`) and the score formula in one function (`score.js`).
13. **Push, not poll, for incidents**: Realtime on the incident tables, filtered by the same RLS as every query.
14. **Offline-tolerant devices**: reports are queued on disk and retried, so a site losing its connection loses no incidents.
15. **Privacy-preserving benchmark**: only aggregates over at least 5 sites leave the database.
16. **`?asOf=` demo mode** for showing recorded footage as if it were live.

## 7. Not done yet / known limitations
- The score ignores exposure: `people_observed` feeds the compliance rate but not the score, so a busy site and a quiet one with the same violations score the same. `score_window` is unused.
- People observed is recorded per site, so with a zone chosen the compliance rate still uses the whole site's head count.
- Scheduled reports are not emailed; recipients are stored only. Report files are never deleted.
- Camera online status refreshes on the 60-second timer, not by push.
- Live mode reports per segment, so incidents arrive up to one segment length plus inference time late, and an event spanning two segments becomes two incidents.
- Clip row written before the upload. No retention or cleanup policy (storage quota). Face blurring not implemented.
- The pipeline reports only `person_near_vehicle`. Vest state is computed but produces no event, so `ppe_no_vest` is never sent, although the Configuration page lists it as "Detected: By cameras". Other types can be configured but are never reported.
- The `TEST ONLY` bypass in `inference.py` disables the geometry, rider and motion checks for proximity alerts.
