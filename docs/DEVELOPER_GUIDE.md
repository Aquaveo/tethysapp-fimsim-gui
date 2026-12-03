# FIMsim GUI — Developer's Guide

> **Status: first draft (December 2026).** Written as a handoff from the original
> developer. Sections marked **TODO** are still being filled in. Where this guide and
> the code disagree, the code wins — please fix the guide.

This guide is for the next developer on the FIMsim GUI. It is one page on purpose:
it explains how things fit together and links out to the detailed design docs in
`docs/` instead of repeating them.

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

**What it is.** FIMsim GUI is a Tethys web app on the CIROH Tethys Portal
(tethys.ciroh.org) for setting up and running 2D flood inundation simulations in the
browser. A user creates a project, draws or uploads an Area of Interest (AOI), and the
app downloads and prepares every input (DEM, land cover / Manning's n, flowlines,
streamflow), writes the model input files, and either runs the model on the portal or
hands back a ready-to-run input deck.

**Where it fits.** It is the web version of the **FIMsim desktop app** (maintained by
the desktop FIMsim author at the UA lab) and part of the CIROH FIM ecosystem with
**FIMeval GUI** (scores flood maps against benchmarks) and **FIMbench GUI**
(benchmark data).

**Where things live**

| What | Where |
|------|-------|
| This app | `Aquaveo/tethysapp-fimsim-gui` |
| Shared engine (data prep, model decks, ARC wrapper) | `Aquaveo/fimcore` (installed editable into the env) |
| Desktop FIMsim (reference implementation) | `sdmlua/FIMsim` |
| Design docs, ticket history | `docs/` in this repo |
| Test data (desktop author's test cases) | Shared Box folder "FIMsim" — **TODO: who grants access** |
| Task board | Managed by Aquaveo — ask the project lead |

**The 10-minute version:** read §2, run §3, then open a project in the app and follow
one model end to end while reading §5.

## 2. Architecture

- **Backend:** Tethys 4 (Django) app in `tethysapp/fimsim_gui/`. A catch-all home
  controller serves the React app; everything else is a JSON API under
  `/apps/fimsim-gui/api/…` (`controllers.py`).
- **Frontend:** React + TypeScript single-page app (Vite) in `reactapp/`. It is built
  into `tethysapp/fimsim_gui/public/frontend/`, which Tethys serves as static files.
- **Database:** the app's persistent store (`primary_db`, SQLAlchemy models in
  `models.py`): projects, AOIs, step runs (`StepRun`), prepared files.
- **Jobs:** each wizard step runs as a Tethys **DaskJob** on a Dask cluster
  (`dask_primary` scheduler setting). Workers import `fimcore` and the app package,
  write progress into `StepRun` rows, and upload outputs to storage. See
  [`docs/dev-jobs.md`](dev-jobs.md).
- **Storage:** django-storages — MinIO/S3 in dev and on the portal (`storage.py`).
  Keys are per user: `<user_id>/<project_id>/<aoi_id>/…`.
- **Models and steps:** every model is an ordered list of steps; every step is a
  *job type* (`job_types/`) with `defaults()`, `check_values()`, a run function and a
  `collect()` that turns outputs into previews and downloads.

```
Browser (React SPA) ──JSON──▶ Tethys/Django controllers ──▶ DB (StepRun rows)
                                        │ submit
                                        ▼
                                 Dask scheduler ──▶ workers (fimcore, LISFLOOD-FP, NenCarta)
                                                          │
                                                          ▼
                                                   MinIO / S3 storage
```

**TODO:** a real diagram; how the frontend polls step status (`runProgress.ts`).

## 3. Local setup

Developed on WSL2 (Ubuntu) with a conda env named `tethys`.

1. **Env and packages**
   ```bash
   conda activate tethys
   pip install -e .                                # this app
   pip install -e ~/tethysdev/fimcore --no-deps    # engine
   pip install pynhd pygeoogc openpyxl             # fimcore deps not in the base env
   tethys install -d
   ```
   A2F also needs the NenCarta `flood-mapping` CLI in the same env. **TODO:** exact
   install steps (see [`docs/design-a2f.md`](design-a2f.md)).
2. **MinIO** in Docker (container `minio`, ports 9000/9001). **TODO:** the run command
   and bucket creation.
3. **Dask scheduler** (one time): register it and link it to the app.
   ```bash
   tethys schedulers create-dask -n dask_local -e tcp://127.0.0.1:8786 -t 3600 -b 5 -d 127.0.0.1:8787
   tethys link dask:dask_local fimsim_gui:ss_scheduler:dask_primary
   ```
4. **App settings** (Tethys admin → Installed Apps → FIMsim GUI): MinIO endpoint,
   keys and bucket; limits (`max_dem_cells`, `max_aoi_area_km2`,
   `max_concurrent_jobs`, `storage_quota_gb`, `retention_days`);
   `lisflood_binary_path`; secret `nwm_api_key` (the CIROH NWM API key — never logged
   or sent to the browser).
5. **Each session** — three terminals, from the repo root:
   ```bash
   ./tethysapp/fimsim_gui/scripts/start_scheduler.sh 2>&1 | tee /tmp/fimsim_scheduler.log
   ./tethysapp/fimsim_gui/scripts/start_worker.sh    2>&1 | tee /tmp/fimsim_worker.log
   tethys manage start
   ```
   Stop the cluster with `pkill -f "dask worker" ; pkill -f "dask scheduler"`.
   Port 8786 is also used by the FIMeval GUI's cluster, so run only one at a time.
6. **Frontend build:** `npm --prefix reactapp run build` from the repo root, then
   hard-refresh the browser.

App URL: `http://localhost:8000/apps/fimsim-gui/` · Dask dashboard: `http://127.0.0.1:8787`

## 4. Daily workflow

- Branch off `main`, open a PR to `main`. Keep PRs to one feature or fix.
- **CI** (`.github/workflows/ci.yml`) runs on every PR:
  - frontend: `npm ci`, `npm run lint`, `npm test`, `npm run build` (in `reactapp/`)
  - backend: `flake8 tethysapp/fimsim_gui` (100-character lines, see `.flake8`)
- Run the same checks locally before pushing — CI has gone red on small lint nits
  before.
- Backend tests: `pytest tethysapp/fimsim_gui/tests`. **TODO:** note which tests need
  the Tethys test runner (`tethys test -f …`) rather than plain pytest.
- **After editing anything under `jobs.py` or `job_types/`, restart the Dask scheduler
  AND workers** — they keep the old code in memory (see §12).

## 5. Code tour

**Backend (`tethysapp/fimsim_gui/`)**

| File | What it does |
|------|--------------|
| `app.py` | App class: settings, persistent store, scheduler |
| `controllers.py` | Home page + JSON API (projects, AOIs, steps, submit, status, cancel, outputs, downloads) |
| `models.py` | SQLAlchemy models (Project, AOI, StepRun, …) |
| `jobs.py` | Submitting a step to Dask and the worker-side wrapper (`run_step_job`) |
| `job_types/registry.py` | Model → step → job type registry |
| `job_types/steps.py` | LISFLOOD-FP input steps (terrain, roughness, boundaries, flow, settings) |
| `job_types/run_sim.py` | LISFLOOD-FP run step and result collection |
| `job_types/steps_triton.py` | TRITON deck steps (tdem, tfric, tbc, thyg, tcfg) |
| `job_types/steps_a2f.py` | ARC-Curve2Flood steps (adem, aflow, astream, arun) |
| `job_types/steps_tools.py` | "Preparing Input Data" tools (DEM, LULC & Manning, Flowline, Streamflow) |
| `job_types/previews.py` | Map previews / depth overlays shared across models |
| `guards.py` | Limits checked before a run is accepted (area, grid size, run-time estimate) |
| `prepared.py` | Reusing files made by the input-prep tools inside a model |
| `ingest.py`, `dem_upload.py` | AOI and user-DEM uploads |
| `storage.py` | Storage service (MinIO/S3) |
| `geo_env.py` | GDAL/PROJ environment checks |

**Frontend (`reactapp/src/`)**

| File | What it does |
|------|--------------|
| `steps.ts` | Models, their steps, categories |
| `stepFields.ts` | The form fields for every step |
| `StepPanel.tsx` | Renders a step: fields, run button, progress, previews |
| `AoiStep.tsx`, `AoiMap.tsx` | AOI upload/draw |
| `ResultsStep.tsx` | Results map and downloads |
| `PreparedPicker.tsx` | Picking files from the input-prep tools |
| `runProgress.ts` | Polling and progress states |
| `api.ts` | API client |
| `Docs.tsx` | In-app documentation page |
| `__tests__/` | Frontend tests |

## 6. Recipes

**TODO** — short checklists for:
- Adding a step to an existing model (job type → registry → `steps.ts` → `stepFields.ts` → tests)
- Adding a new model
- Adding an app setting (and a secret setting)
- Adding a guard

## 7. Models

| Model | Runs on the portal? | Steps | Notes |
|-------|---------------------|-------|-------|
| **LISFLOOD-FP** | Yes (CPU) | Terrain → Roughness → Boundaries → Flow Data → Settings → Run | Run time estimated in `guards.py` before submit |
| **TRITON** | No — input deck download only | Terrain → Roughness → Boundaries → Flow Data → Config → Downloads | Needs a GPU. Plan to run it on NSF Anvil: GitHub issue #15 (sub-issues #7–#14) |
| **ARC-Curve2Flood (A2F)** | Yes | DEM → Flowline → Streamflow → Run | Uses NenCarta (desktop engine). GEOGLOWS works without a key; NWM needs the CIROH key. See [`docs/design-a2f.md`](design-a2f.md) |

Plus the four **Preparing Input Data** tools (DEM, LULC & Manning's n, Flowline,
Streamflow Data), whose outputs can be reused in the models — see
[`docs/design-input-prep.md`](design-input-prep.md) and
[`docs/design-input-prep-round2.md`](design-input-prep-round2.md).

Scope: FIMsim is **fluvial (riverine) only**, with one upstream inflow on the main
stem in v1.

## 8. Data sources and external services

| Data | Source | Notes |
|------|--------|-------|
| DEM | USGS 3DEP (1/3″ ≈ 10 m) | Users can also upload GeoTIFFs |
| Land cover | Esri Sentinel-2 (10 m, global) or NLCD (30 m, USA) | Mapped to Manning's n |
| Flowlines | NHDPlus (USGS services) or GEOGLOWS v2 streams | USGS services have short outages |
| Streamflow | NWM retrospective / forecast, USGS gages, GEOGLOWS, or a series from the Streamflow Data tool | NWM event flows need no key |
| Return periods (A2F) | CIROH NWM API (`nwm-api.ciroh.org`) | **Needs a key.** Requested from CIROH (NGIAB-CloudInfra issue #606). Alternative under discussion with the desktop author: a local recurrence table in NenCarta |

## 9. Deploying and operating on the CIROH portal

**TODO** — portal deployment steps, who has access, how workers are restarted there,
where logs live, how the NWM key secret is set. Known ops notes:
- Workers must be restarted after any job code change (§12).
- Transient PROJ errors in the web process have caused 500s on the Terrain step
  before; see §12.

## 10. Test cases and acceptance

The desktop author's test cases (shared Box folder, local copy in
`~/tethysdev/fimsim-test-data`):

| Case | Model | Area | Event | Flow source |
|------|-------|------|-------|-------------|
| 1 | LISFLOOD-FP | Neuse River, NC (`AOI_1`) | 2016-10-05 → 2016-10-20 (Matthew) | USGS gage 02089000 |
| 2 | TRITON | Village Creek, TX (`AOI_2`) | 2017-08-24 → 2017-09-10 (Harvey) | NWM retrospective |
| ARC TC3 | A2F | Big Sioux River, IA (`T2_04`) | 2019-09-19 | NWM 17:00 (desktop) / GEOGLOWS daily (web, no key) |

The A2F web run with GEOGLOWS succeeded on 2026-11-18 (about 18 km² flooded). The
NWM acceptance run of TC3 is still open (waits for the key).

## 11. State at handoff

*As of early December 2026.*

**Done and merged to `main`:** LISFLOOD-FP end to end; TRITON decks; ARC-Curve2Flood
(PR #6); Preparing Input Data tools and reuse (PRs #3, #5).

**In flight**
- **Sign-in / sign-out** (branch `feature/sign-in-out`): login required on the home
  page, "Signed in as" + Sign out in the sidebar. Waiting on a manual check, then a PR.
- **GEOGLOWS stream network spills outside the AOI** — fix designed (drop reaches that
  don't intersect the AOI), not yet coded.
- **A2F with NWM** — blocked on the CIROH NWM API key (issue #606) or a local
  recurrence table option in NenCarta.
- **TRITON on HPC (NSF Anvil)** — CIROH resource request NGIAB-CloudInfra #611 and
  this repo's issue #15 (sub-issues #7–#14). Led by the GPU/HPC lead at Aquaveo.

**TODO:** deferred follow-ups and known bugs list.

## 12. Gotchas and lessons learned

- **Restart Dask after code changes.** Scheduler and workers keep imported modules in
  memory; a task that references new code fails at deserialization and its `StepRun`
  never advances.
- **PROJ mismatch.** The env mixes conda `proj` with pip `pyproj`/`rasterio` wheels. A
  mismatch makes transforms return `inf`; `run_step_job` checks a known transform at
  start and fails loudly. The worker script sets `PROJ_NETWORK=OFF`.
- **Worker memory.** 5 GB per worker is the floor; less crash-loops (see
  [`docs/dev-jobs.md`](dev-jobs.md)).
- **Stale "running" rows.** A worker that dies mid-job leaves its `StepRun` running;
  the frontend shows "no update for X min".
- **Never probe the live app with real submits** to debug — it creates real runs and
  can overwrite demo projects.
- **Secrets.** The NWM key must never appear in logs, error messages, configs written
  to disk, or the frontend (the A2F job scrubs it).
- **Dask port 8786** is shared with the FIMeval GUI's cluster.

## 13. Glossary and contacts

| Term | Meaning |
|------|---------|
| AOI | Area of Interest — the polygon a project simulates |
| A2F | ARC-Curve2Flood — rating-curve flood mapping via NenCarta |
| NenCarta | The desktop author's ARC wrapper/CLI (`flood-mapping`) |
| Deck | The set of model input files (e.g. TRITON's `.cfg`, `.hyg`, rasters) |
| StepRun | DB row tracking one run of one step |
| Prepared file | Output of an input-prep tool, reusable in a model |
| GEOGLOWS | Global streamflow forecasts/retrospective (no key) |
| NWM | NOAA National Water Model |

**Contacts (by role)** — **TODO:** fill in how to reach each.
- Project lead (Aquaveo)
- Desktop FIMsim author (UA lab) — model questions, test cases, NenCarta
- CIROH lab PI (UA) — scope and priorities
- GPU/HPC lead (Aquaveo) — TRITON on Anvil
- CIROH infrastructure team — portal, API keys, HPC allocations
