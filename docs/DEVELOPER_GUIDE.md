# FIMsim GUI — Developer's Guide

> **Handoff version, December 2026.** Written by the original developer for whoever
> works on the FIMsim GUI next. Where this guide and the code disagree, the code wins:
> please fix the guide.

This guide explains how the pieces fit together and links to the detailed design
docs in `docs/` instead of repeating them. It is one file on purpose.

## Contents

1. [Start here](#1-start-here)
2. [Architecture](#2-architecture)
3. [Local setup](#3-local-setup)
4. [Daily workflow](#4-daily-workflow)
5. [Code tour](#5-code-tour)
6. [Recipes](#6-recipes)
7. [Models](#7-models)
8. [Data sources and external services](#8-data-sources-and-external-services)
9. [Deploying and operating on the CIROH portal](#9-deploying-and-operating-on-the-ciroh-portal)
10. [Test cases and acceptance](#10-test-cases-and-acceptance)
11. [State at handoff](#11-state-at-handoff)
12. [Gotchas and lessons learned](#12-gotchas-and-lessons-learned)
13. [Glossary and contacts](#13-glossary-and-contacts)

---

## 1. Start here

**What it is.** FIMsim GUI is a Tethys web app for the CIROH Tethys Portal
(tethys.ciroh.org) that sets up and runs 2D flood inundation simulations in the
browser. A user creates a project, draws or uploads an Area of Interest (AOI), and the
app downloads and prepares every input (DEM, land cover / Manning's n, flowlines,
streamflow), writes the model input files, and either runs the model on the server or
hands back a ready-to-run input deck.

**Where it fits.** It is the web version of the **FIMsim desktop app** (written by the
desktop FIMsim author at the UA lab) and part of the CIROH FIM ecosystem with
**FIMeval GUI** (scores flood maps against benchmarks) and **FIMbench GUI**
(benchmark data).

**Where things live**

| What | Where |
|------|-------|
| This app | `Aquaveo/tethysapp-fimsim-gui` |
| Shared engine (data prep, model decks, ARC wrapper) | `Aquaveo/fimcore`, installed editable into the env |
| Desktop FIMsim (reference implementation) | `pnikrou/FIMsim` (the lab's fork is `sdmlua/FIMsim`) |
| Design docs, ticket history | `docs/` in this repo |
| Test data (desktop author's test cases) | Shared Box folder "FIMsim". Ask the desktop FIMsim author for access |
| Task board | Aquaveo's OpenProject. Ask the project lead |
| Deployment primer (for whoever runs the servers) | Published page "FIMsim Deployment Primer". Ask the project lead for the link |

**The short version:** read §2, set up §3, then open a project in the app and follow
one model end to end while reading §5. Before changing anything, read §12.

## 2. Architecture

- **Backend:** Tethys 4 (Django) app in `tethysapp/fimsim_gui/`. A catch-all home
  controller serves the React app; everything else is a JSON API under
  `/apps/fimsim-gui/api/…` (`controllers.py`).
- **Frontend:** React + TypeScript single-page app (Vite) in `reactapp/`. It is built
  into `tethysapp/fimsim_gui/public/frontend/`, which Tethys serves as static files.
- **Database:** the app's persistent store (`primary_db`, PostGIS, SQLAlchemy models in
  `models.py`): projects, AOIs, step runs (`StepRun`), plus HUC and state reference
  layers.
- **Jobs:** each wizard step runs as a Tethys **DaskJob** on a Dask cluster
  (`dask_primary` scheduler setting). Workers import `fimcore` and the app package,
  write progress into `StepRun` rows, and upload outputs to storage. See
  [`docs/dev-jobs.md`](dev-jobs.md).
- **Storage:** django-storages, with MinIO/S3 in dev and on the portal (`storage.py`).
  Keys are per user: `<user>/<project_id>/<aoi_id>/<step>/…`.
- **Models and steps:** a model is an ordered list of steps. Each step is a
  *job type* (`job_types/`) with `defaults()`, `check_values()`, `execute()` and
  `collect()`. `collect()` picks the files that become previews and downloads.

```
Browser (React SPA) ──JSON──▶ Tethys/Django controllers ──▶ PostGIS (StepRun rows)
        ▲                               │ submit                      ▲
        │ presigned download links      ▼                             │ progress
        │                        Dask scheduler ──▶ workers (fimcore, LISFLOOD-FP, NenCarta)
        │                                                  │
        └──────────────────── MinIO / S3 storage ◀─────────┘ inputs and outputs
```

**The portal records work; the workers do it.** When a user says a step is stuck, the
answer is almost always on the Dask side.

**What happens when a user clicks Run on a step**

1. The browser posts the step's settings to
   `api/projects/<id>/steps/<step>/submit/`.
2. The controller strips server-only keys, validates the config (`validate_config`),
   runs the guards (`guards.py`: concurrency, storage quota, grid size, run time),
   writes a `StepRun` row with status `queued`, and submits a DaskJob.
3. A worker runs `jobs.run_step_job`: it restores the AOI's workspace from storage,
   calls the job type's `execute()`, then uploads the workspace and outputs back and
   marks the row `succeeded` or `failed`.
4. Progress goes into `StepRun.progress` as the job runs. `StepPanel.tsx` polls
   `api/stepruns/<id>/` every 2.5 s. `runProgress.ts` turns those rows into the
   progress bar, and shows a banner after 3 failed polls in a row.
5. Outputs are listed by `api/stepruns/<id>/outputs/` and downloaded through short-lived
   presigned S3 links.

## 3. Local setup

Developed on WSL2 (Ubuntu) with a conda env named `tethys`.

1. **Env and packages**
   ```bash
   conda activate tethys
   pip install -e .                                # this app
   pip install -e ~/tethysdev/fimcore --no-deps    # engine
   pip install pynhd pygeoogc openpyxl             # fimcore deps not in the base env
   tethys install -d
   tethys syncstores fimsim_gui                    # tables + reference layers
   ```
   **A2F** also needs the ARC stack (NenCarta and its `flood-mapping` CLI). The pinned
   commits are in fimcore's `pyproject.toml` under the `arc` extra:
   ```bash
   pip install "arc @ git+https://github.com/MikeFHS/automated-rating-curve@67308c177082a27431898d8bf5956f82a1b1e98c" \
               "curve2flood @ git+https://github.com/MikeFHS/curve2flood@a3b2f9263f81e4b00751b6787c84a6ef5179608b" \
               "nencarta @ git+https://github.com/jlgutenson/nencarta@d3b5a52cf3c1d72719c8b223185e92bb849c85d1" \
               geoglows progress
   flood-mapping --help     # must work; the A2F Run step checks for it
   ```
   **LISFLOOD-FP 8.0.3** is built from source (CMake; source in
   `~/tethysdev/lisflood-fp/`). Point the `lisflood_binary_path` setting at the
   built executable.
2. **MinIO** in Docker, with data in `~/tethysdev/minio_data`:
   ```bash
   docker run -d --name minio -p 9000:9000 -p 9001:9001 \
     -e MINIO_ROOT_USER=<user> -e MINIO_ROOT_PASSWORD=<password> \
     -v ~/tethysdev/minio_data:/data minio/minio server /data --console-address :9001
   ```
   Create the bucket (`fimsim`) in the console at `http://localhost:9001`.
   **Use your own credentials.** Pick your own MinIO user and password and create your
   own access keys in the console. Keys are never handed over between developers: the
   previous developer's keys only opened a MinIO on their own laptop.
   PostGIS for the persistent store runs in Docker too (port 5433 locally).
3. **Dask scheduler** (one time): register it and link it to the app.
   ```bash
   tethys schedulers create-dask -n dask_local -e tcp://127.0.0.1:8786 -t 3600 -b 5 -d 127.0.0.1:8787
   tethys link dask:dask_local fimsim_gui:ss_scheduler:dask_primary
   ```
4. **App settings** (Tethys admin → Installed Apps → FIMsim GUI, or
   `tethys app_settings set fimsim_gui <name> <value>`):
   - storage: `minio_endpoint_url`, `s3_public_endpoint_url`, `minio_access_key`,
     `minio_secret_key`, `s3_bucket`
   - limits: `max_dem_cells`, `max_aoi_area_km2`, `max_concurrent_jobs`,
     `storage_quota_gb`, `retention_days` (blank means the default in `guards.py`)
   - `lisflood_binary_path`
   - the secret `nwm_api_key`: the CIROH NWM API key. It must never be logged or sent
     to the browser. Blank means A2F offers GEOGLOWS only. Locally, leave it blank or
     use a key of your own; the portal's key is set by the portal admin.
5. **Each session**: three terminals, all from the repo root.
   ```bash
   ./tethysapp/fimsim_gui/scripts/start_scheduler.sh 2>&1 | tee /tmp/fimsim_scheduler.log
   ./tethysapp/fimsim_gui/scripts/start_worker.sh    2>&1 | tee /tmp/fimsim_worker.log
   tethys manage start
   ```
   Stop the cluster with `pkill -f "dask worker" ; pkill -f "dask scheduler"`.
   Port 8786 is also used by the FIMeval GUI's cluster, so run only one at a time.
   The `/tmp/*.log` files are only copies of the terminal output (`tee`).
6. **Frontend build:** `npm --prefix reactapp run build` from the repo root, then
   hard-refresh the browser. For frontend work, `npm --prefix reactapp run dev` gives
   hot reload.

App URL: `http://localhost:8000/apps/fimsim-gui/` · Dask dashboard: `http://127.0.0.1:8787`

## 4. Daily workflow

- Branch off `main` and open a PR to `main`. Keep each PR to one feature or fix. The
  project lead reviews and merges.
- **CI** (`.github/workflows/ci.yml`) runs on every PR:
  - frontend: `npm ci`, `npm run lint`, `npm test`, `npm run build` (in `reactapp/`)
  - backend: `flake8 tethysapp/fimsim_gui` (100-character lines, see `.flake8`)
- Run the same checks locally before pushing. CI has gone red on small lint issues
  before.
- **Backend tests** (not in CI, because they need the geospatial stack and fimcore):
  - `python -m pytest tethysapp/fimsim_gui/tests` runs every `test_*.py` file. They run
    without a portal (`conftest.py` configures Django).
  - `tests/tests.py` (sign-in tests) needs the portal database. Run it with
    `tethys test -f tethysapp.fimsim_gui`.
  - The MinIO round-trip tests in `test_storage.py` are skipped unless the
    `FIMSIM_TEST_MINIO_*` environment variables are set.
- **fimcore** has its own tests (`pytest` in `~/tethysdev/fimcore`) and no CI. Its
  flake8 output is long and almost all of it is old code synced from the desktop
  app, so lint only the files you change.
- **After editing `jobs.py`, `job_types/` or fimcore, restart the Dask scheduler AND
  workers.** They keep the old code in memory (§12).

## 5. Code tour

**Backend (`tethysapp/fimsim_gui/`)**

| File | What it does |
|------|--------------|
| `app.py` | App class: settings, persistent store, scheduler |
| `controllers.py` | Home page and JSON API (projects, AOIs, steps, submit, status, cancel, outputs, downloads); `_setting()` reads app settings |
| `models.py` | SQLAlchemy models (Project, Aoi, StepRun, reference layers), `STEP_KEYS`, `MODELS` |
| `jobs.py` | Submitting a step to Dask and the worker-side wrapper (`run_step_job`); `job_env_for()` passes the NWM key |
| `job_types/__init__.py` | `REGISTRY`: step key → job type |
| `job_types/registry.py` | `StepJobType` base class and config validation helpers |
| `job_types/steps.py` | LISFLOOD-FP input steps (terrain, roughness, boundaries, flow, settings) |
| `job_types/run_sim.py` | LISFLOOD-FP run step, its time limit, and result collection |
| `job_types/steps_triton.py` | TRITON deck steps (tdem, tfric, tbc, thyg, tcfg) |
| `job_types/steps_a2f.py` | ARC-Curve2Flood steps (adem, aflow, astream, arun) |
| `job_types/steps_tools.py` | "Preparing Input Data" tools (DEM, LULC & Manning, Flowline, Streamflow) |
| `job_types/previews.py` | Map previews and depth overlays shared across models |
| `guards.py` | Limits checked before a run is accepted; stale-run reaper and retention clean-up |
| `prepared.py` | Reusing files made by the input-prep tools inside a model |
| `ingest.py`, `dem_upload.py` | AOI and user-DEM uploads |
| `storage.py` | Storage service (MinIO/S3) |
| `geo_env.py` | GDAL/PROJ environment checks |
| `scripts/start_*.sh` | Dask scheduler and worker launchers |

Repo-root `scripts/`: `build_frontend.sh` (run by `tethys install`) and
`maintenance.py` (stale runs and retention, §9).

**Frontend (`reactapp/src/`)**

| File | What it does |
|------|--------------|
| `steps.ts` | Models, their steps, categories |
| `stepFields.ts` | The form fields for every step |
| `StepPanel.tsx` | Renders a step: fields, run button, progress, previews |
| `AoiStep.tsx`, `AoiMap.tsx` | AOI upload/draw |
| `ResultsStep.tsx` | Results map and downloads |
| `PreparedPicker.tsx` | Picking files from the input-prep tools |
| `runProgress.ts` | Progress states and the polling-problem banner |
| `api.ts` | API client |
| `Docs.tsx` | In-app documentation page |
| `__tests__/` | Frontend tests (Vitest) |

## 6. Recipes

Each recipe ends the same way: add tests, run the checks in §4, restart Dask if job
code changed, and update `Docs.tsx` if users will see the change.

**Add a step to an existing model**
1. `models.py`: add the step key to `STEP_KEYS`. The key must be 16 characters or
   fewer (`StepRun.step_key`). Prefixes mean something: `t…` is TRITON only and
   `a…` is A2F, so pick a key that fits the model.
2. Write the job type in the model's `job_types/` file. Subclass `StepJobType` (or
   `UniformStepJobType` when the step is a plain fimcore orchestrator call) and set:
   - `step_key`, and `requires` (steps that must have succeeded first)
   - `defaults()` (every accepted config key), `check_values()` (range checks)
   - `execute()`, and `collect()` if the default outputs aren't right
   - `clean_patterns` for files the step regenerates (otherwise stale copies win)
   - `server_only_keys` for anything the browser must never set
3. Add it to `REGISTRY` in `job_types/__init__.py`.
4. Frontend: add the id to `StepId` and to the model's list in `steps.ts`, then add
   its fields in `stepFields.ts`. Field names must match the keys in `defaults()`,
   because unknown keys are rejected at submit.
5. Tests: a backend test for `validate_config` and `execute` (see `test_triton.py` or
   `test_a2f_steps.py`), and a frontend test if the fields have logic.

**Add a new model**
1. `models.py`: add the model id to `MODELS` (and to `TOOL_MODELS` if it is a
   one-step tool). Pick a step-key prefix that no other model uses.
2. Add its job types and register them (recipe above).
3. `steps.ts`: add the model to `MODELS` with its category and step list. The rail,
   panels and API wiring all key off that list, so no new components are needed.
4. Add guards for anything expensive (recipe below), a section in `Docs.tsx`, and a
   design doc in `docs/` (see `design-a2f.md` for the shape).
5. If it runs a new program, the program must be installed on every worker. Add it to
   the deployment notes (§9).

**Add an app setting**
1. `app.py`: add a `CustomSetting` with `required=False` and a description that says
   what blank means.
2. Read it with `_setting(name, default)` in `controllers.py`. That reads on every
   request, so a change applies without a restart. Keep the default next to the code
   that uses it (the limits use `guards.DEFAULT_*`).
3. Workers do not read settings. Pass the value into the job from the controller, as
   a server-only config key (like `solver_path`) or a job argument.
4. **Secret setting:** use `SecretCustomSetting`. Never put the value in a `StepRun`
   config, a log line or an API response. Pass it to the worker as an environment
   variable the way `jobs.job_env_for()` passes the NWM key, and scrub it from any
   file a job writes.
5. Add it to the settings list in §3 and in the deployment primer.

**Add a guard**
1. `guards.py`: write a function that returns a user-facing reason string when the
   run must be refused, or `None` when it's fine. Put the default limit in a
   `DEFAULT_*` constant.
2. Call it from the submit controller in `controllers.py`, next to the existing
   guards (search for `guard_reason`). Use the step key to decide when it applies.
3. Test it in `test_guards.py`: one case just under the limit and one just over.

## 7. Models

| Model | Runs on the server? | Steps | Notes |
|-------|---------------------|-------|-------|
| **LISFLOOD-FP** | Yes (CPU) | Terrain → Roughness → Boundaries → Flow Data → Settings → Run | Run time is estimated in `guards.py` before submit. Runs are limited to 6 h (`FIMSIM_RUN_TIMEOUT_S`) |
| **TRITON** | No, input deck download only | Terrain → Roughness → Boundaries → Flow Data → Config → Downloads | Needs a GPU. Running it on HPC is planned: GitHub issue #15 (sub-issues #7–#14) |
| **ARC-Curve2Flood (A2F)** | Yes | DEM → Flowline → Streamflow → Run | Uses NenCarta (the desktop engine). GEOGLOWS works without a key; NWM needs the CIROH key. See [`docs/design-a2f.md`](design-a2f.md) |
| **OWP HAND-FIM** | Not yet: browser-only preview at `/preview/hand-fim` | AOI → Streamflow and Flood Map | Built on fimserve. The engine is synced to desktop 1.2.3 in fimcore; the wizard is planned in [`docs/hand-fim-plan.md`](hand-fim-plan.md) (tickets HF-1 to HF-8, about 86 h) |

Plus the four **Preparing Input Data** tools (DEM, LULC & Manning's n, Flowline,
Streamflow Data), whose outputs can be reused in the models. See
[`docs/design-input-prep.md`](design-input-prep.md) and
[`docs/design-input-prep-round2.md`](design-input-prep-round2.md).

Scope: FIMsim is **fluvial (riverine) only**, with one upstream inflow on the main
stem in v1.

## 8. Data sources and external services

| Data | Source | Notes |
|------|--------|-------|
| DEM | USGS 3DEP (1/3″ ≈ 10 m) | Users can also upload GeoTIFFs |
| Land cover | Esri Sentinel-2 (10 m, global) or NLCD (30 m, USA) | Mapped to Manning's n |
| Flowlines | NHDPlus (USGS services) or GEOGLOWS v2 streams | USGS services have short outages. GEOGLOWS reaches are read over HTTP from the public bucket and kept whole when they cross the AOI edge |
| Streamflow | NWM retrospective / forecast, USGS gages, GEOGLOWS, or a series from the Streamflow Data tool | NWM event flows need no key |
| Return periods (A2F) | CIROH NWM API (`nwm-api.ciroh.org`) | **Needs a key.** Requested from CIROH in NGIAB-CloudInfra issue #606. The alternative under discussion with the desktop author is a local recurrence table in NenCarta |

The workers need outbound internet for all of these.

## 9. Deploying and operating on the CIROH portal

Production infrastructure (the portal host, the Dask cluster, storage) is owned by
Aquaveo's deployment owner, not by the app developer. The "FIMsim Deployment Primer"
page has the full checklist: components, settings, first install, the update rules
and a troubleshooting table. Ask the project lead for the link. The essentials:

**What a server needs.** The portal and the workers must run the **same code**,
because the workers import this app and fimcore directly.

| Component | Set up with |
|-----------|-------------|
| Tethys portal | `tethys install` (builds the frontend via `scripts/build_frontend.sh`) |
| PostGIS store `primary_db` | `tethys syncstores fimsim_gui` |
| S3 storage | `minio_*`, `s3_bucket`, `s3_public_endpoint_url` settings |
| Dask scheduler and workers | `scripts/start_scheduler.sh`, `scripts/start_worker.sh` (2 workers × 6 GB by default) |
| LISFLOOD-FP 8.0.3 | Built from source; path in `lisflood_binary_path`, which must exist on every worker |
| ARC stack (A2F) | The `arc` extra pins in fimcore (§3); `flood-mapping` on every worker |

**Environment variables**

| Variable | Read by | Controls | Default |
|----------|---------|----------|---------|
| `FIMSIM_RUN_TIMEOUT_S` | portal and workers | Longest a LISFLOOD-FP run may take | 21600 (6 h) |
| `FIMSIM_JOB_TIMEOUT_S` | portal | Longest any job may take in Dask | 25200 (7 h) |
| `FIMSIM_WORKERS`, `FIMSIM_THREADS`, `FIMSIM_WORKER_MEMORY` | worker script | Worker count, threads, memory each | 2, 1, 6GB |
| `FIMSIM_SCHEDULER` | worker script | Scheduler address | `tcp://127.0.0.1:8786` |
| `FIMSIM_SCHEDULER_PORT`, `FIMSIM_ALLOWED_FAILURES` | scheduler script | Port; worker crashes allowed per job | 8786, 1 |
| `FIMSIM_REFERENCE_DATA_DIR` | portal | HUC/state layers, if fimcore can't provide them | from fimcore |

**What each kind of update needs**

| What changed | What to do |
|--------------|------------|
| Frontend only | Rebuild; users hard-refresh. No restart |
| Portal Python (controllers, models, settings) | Restart the portal |
| Job code (`jobs.py`, `job_types/`) or fimcore | Restart the Dask scheduler **and** workers, then the portal |
| New tables | `tethys syncstores fimsim_gui` (it does not add columns to existing tables) |

Restarting workers kills the jobs running on them, and a LISFLOOD-FP run can take
hours. Check the Dask dashboard first.

**Routine operations**
- **Maintenance script**, on a schedule: `tethys manage shell < scripts/maintenance.py`
  marks runs failed when their worker died (no sign of life for 3 h) and deletes
  outputs older than `retention_days` or replaced by a re-run. It is safe to run
  repeatedly.
- **Logs:** scheduler and worker output goes wherever they were started (locally the
  `tee`'d `/tmp/fimsim_*.log`). Each job's progress and, on failure, its last log lines
  are saved in its `StepRun` row. Users see only the latest progress line while it
  runs and the tail when it fails.
- **NWM key:** set the `nwm_api_key` secret in the Tethys admin. No restart is needed:
  it is sent to the worker with each A2F job.
- **Limits** (`storage_quota_gb`, `max_concurrent_jobs`, …) apply on the next submit,
  with no restart.

**Launch steps once the NWM key arrives** (NGIAB-CloudInfra #606)
1. Merge and deploy sign-in (PR #18) first: CIROH's key policy asks for login on every
   page. Restart the portal.
2. If CIROH grants the key on the promise of a per-user limit, build that limit first
   (about 4 h, see §11).
3. Set the `nwm_api_key` secret in the Tethys admin. No restart is needed.
4. Check that A2F's Streamflow step now offers NWM sources, not only GEOGLOWS.
5. Run the A2F acceptance case, ARC TC3 with NWM (§10, board item BE31), and compare it
   with the desktop's output.
6. Check that the key appears in no worker log, `StepRun` row or browser response.
7. Announce the launch.

If the key does not come: CIROH is checking whether the NWM data can be read without a
key, or fetched once and stored in a table the app reads. Either way, A2F keeps working
with GEOGLOWS meanwhile.

**Open questions for the deployment owner** (record the answers in this section):
how the CIROH portal is hosted and restarted; where the Dask cluster runs and how big
it is; where LISFLOOD-FP and the ARC stack are installed on the workers; production
storage and its browser-facing address; whether the maintenance cron is set up;
whether FIMsim and FIMeval share one Dask cluster; and whether the per-user storage
quota of 5 GB is enough (two full demo runs filled it locally).

**Never edit code on the server.** Every change goes through a PR, so what runs on
the portal always matches `main`.

## 10. Test cases and acceptance

The desktop author's test cases (shared Box folder; local copy in
`~/tethysdev/fimsim-test-data`):

| Case | Model | Area | Event | Flow source |
|------|-------|------|-------|-------------|
| 1 | LISFLOOD-FP | Neuse River, NC (`AOI_1`) | 2016-10-05 → 2016-10-20 (Matthew) | USGS gage 02089000 |
| 2 | TRITON | Village Creek, TX (`AOI_2`) | 2017-08-24 → 2017-09-10 (Harvey) | NWM retrospective |
| ARC TC3 | A2F | Big Sioux River, IA (`T2_04`) | 2019-09-19 | NWM 17:00 (desktop) / GEOGLOWS daily (web, no key) |
| Lumber (ARC TC4, input-prep acceptance) | LISFLOOD-FP, tools, A2F | Lumber River, NC (`AOI_3`) | 2016-10-01 → 2016-10-19 | USGS gage 02134170 (peak ≈ 410 m³/s) |

Run the Neuse case at **30 m**. At 10 m (293 km²) it does not finish within the 6-hour
limit; it reached 238 of 379 outputs in December 2026. At 30 m it takes about an hour.
A Lumber run at 30 m took 80 minutes.

The A2F web run with GEOGLOWS succeeded on 2026-11-18 (about 18 km² flooded). The
NWM acceptance run of TC3 is still open because it needs the key.

## 11. State at handoff

*As of 17 December 2026.*

**Done and merged to `main`:** LISFLOOD-FP end to end; TRITON decks;
ARC-Curve2Flood (PR #6, with fimcore PR #1); Preparing Input Data tools and reuse
(PRs #3–#5).

**In flight**
- **Sign-in / sign-out:** PR #18 (open). Login required on the home page, plus
  "Signed in as" and Sign out in the sidebar; ported from FIMeval. All API endpoints
  already require login on `main`; this closes the home page too, which CIROH's key
  policy also asks for. Deploy needs a portal restart.
- **GEOGLOWS stream network outside the AOI:** fimcore PR #2 (open) drops reaches
  that never touch the AOI and keeps crossing reaches whole, so NenCarta keeps the
  topology. Reaches still stick out past the AOI edge on the map. Trimming them for
  display only (about 1 h) waits on whether the UA lab wants it.
- **A2F with NWM:** blocked on the CIROH NWM API key (NGIAB-CloudInfra #606; CIROH
  asked whether the app is public-facing, answered 2026-12-03) or on a local
  recurrence table option in NenCarta. CIROH was pinged again on 2026-12-17 and the
  portal's backend developer was added to the issue. Board item BE31 (acceptance)
  waits on this.
- **TRITON on HPC:** CIROH resource request NGIAB-CloudInfra #611 and this repo's
  issue #15 (sub-issues #7–#14). Led by the GPU/HPC lead. Open: the CIROH lab PI's
  agreement, the NSF ACCESS ID, and which cluster (Anvil was suggested; CIROH says any
  HPC would work). #8 and #10 don't need a cluster and can start any time.

- **OWP HAND-FIM:** PR #17 (open) adds a browser-only preview at `/preview/hand-fim`
  with the same five steps as the other wizards (Project, AOI, HUC8 / HAND Data,
  Streamflow, Run). Nothing runs: the Generate button is disabled. fimcore PR #3
  (open) brings `FIMserv_api.py` up to desktop FIMsim 1.2.3 (Analysis & Assimilation,
  fimserve 0.2.13). Never `pip install fimserve` with dependency resolution: use
  `requirements-fimserv.txt` with `--no-deps`. Next steps:
  [`docs/hand-fim-plan.md`](hand-fim-plan.md); tickets HF-1 to HF-8 are on the
  FIMsim board (task group 25393, FIMSIM-BE32–BE37 and FE79–FE80), unassigned.

**Known issues and follow-ups (not ticketed yet)**
- No full log view. The step panel shows the latest progress line and, on failure,
  the last lines. A "Show log" panel per step would make debugging much easier.
- `src/fimcore/data/geoglows_vpu_index.json` was never committed to fimcore, so
  `find_vpu` always uses the slow fallback (it can take minutes).
- The 6-hour LISFLOOD-FP limit stops 10 m runs on areas around 300 km². The run-time
  guard should warn before submit; the limit may need to be raised on the portal.
- If the NWM key is granted on the promise of a per-user limit, that limit is a new
  ticket (about 4 h).
- fimcore has no CI and a long backlog of flake8 warnings in old code.

## 12. Gotchas and lessons learned

- **Restart Dask after code changes.** Scheduler and workers keep imported modules in
  memory. A task that references new code fails at deserialization and its `StepRun`
  never advances. fimcore is installed editable, so switching fimcore branches counts
  as a code change.
- **PROJ mismatch.** The env mixes conda `proj` with pip `pyproj`/`rasterio` wheels. A
  mismatch makes transforms return `inf`; `run_step_job` checks a known transform at
  start and fails loudly. The worker script sets `PROJ_NETWORK=OFF`.
- **Worker memory.** 5 GB per worker is the floor; less crash-loops (see
  [`docs/dev-jobs.md`](dev-jobs.md)). LISFLOOD-FP runs as a separate process, outside
  the worker's memory limit.
- **Stale "running" rows.** A worker that dies mid-job (often out of memory) leaves its
  `StepRun` running, and the step looks stuck on its last progress line. The
  maintenance script fails it after 3 hours; check the Dask dashboard first.
- **"Your storage is full".** The per-user quota counts everything in that user's
  storage, including old demo projects. Delete old projects or raise
  `storage_quota_gb`.
- **GDAL remote reads.** The DEM step restricts GDAL's `/vsicurl/` to raster
  extensions process-wide. Any other remote read (like GEOGLOWS `.gpkg`) must extend
  `CPL_VSIL_CURL_ALLOWED_EXTENSIONS`, not replace it (see
  `fimcore/geoglows_streams.py`). MinIO presigned links allow GET only, so GDAL reads
  them with `use_head=no`.
- **Never probe the live app with real submits** to debug. That creates real runs and
  can overwrite demo projects.
- **Secrets.** The NWM key must never appear in logs, error messages, configs written
  to disk, or the frontend. The A2F job scrubs it.
- **Dask port 8786** is shared with the FIMeval GUI's cluster.
- **Unknown config keys are rejected.** fimcore's step functions are keyword-only, so
  the API refuses any key the job type doesn't declare. A field added to the frontend
  without a matching `defaults()` key gives a 400 at submit.

## 13. Glossary and contacts

| Term | Meaning |
|------|---------|
| AOI | Area of Interest: the polygon a project simulates |
| A2F | ARC-Curve2Flood: rating-curve flood mapping via NenCarta |
| NenCarta | The ARC wrapper and CLI (`flood-mapping`) the desktop app uses |
| Deck | The set of model input files (e.g. TRITON's `.cfg`, `.hyg`, rasters) |
| StepRun | Database row tracking one run of one step |
| Prepared file | Output of an input-prep tool, reusable in a model |
| VPU | GEOGLOWS processing unit: the regional file the stream network comes from |
| GEOGLOWS | Global streamflow forecasts and retrospective (no key needed) |
| NWM | NOAA National Water Model |
| Guard | A check that refuses a run before it starts (`guards.py`) |

**Contacts (by role).** The project lead can put you in touch with each of these.

| Role | Ask them about | How |
|------|----------------|-----|
| Project lead (Aquaveo) | Priorities, the task board, PR review and merges, introductions | Aquaveo channels; GitHub PR reviews |
| Desktop FIMsim author (UA lab) | Model behaviour, test cases and Box access, NenCarta, desktop parity | Weekly FIM ecosystem meeting (Thursdays, 3 pm CT); GitHub on `pnikrou/FIMsim` |
| CIROH lab PI (UA) | Scope, priorities, the HPC request (the PI must approve it) | Through the project lead or the weekly meeting |
| GPU/HPC lead (Aquaveo) | TRITON on HPC (#15, NGIAB-CloudInfra #611) | GitHub issue #15 |
| Deployment owner (Aquaveo) | Portal hosting, Dask cluster, storage, cron | Through the project lead |
| CIROH infrastructure team | Portal access, API keys (#606), HPC allocations | GitHub issues on `CIROH-UA/NGIAB-CloudInfra` |
