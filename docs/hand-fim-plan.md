# OWP HAND-FIM in FIMsim web: plan

Status: **preview shipped, wizard not built.** The preview is at `/preview/hand-fim`
and is linked from a "Preview" card under Flood Modeling on the Project step. It runs
only in the browser: nothing is saved and the Generate button is turned off. This
document plans the real version.

Reference implementation: the desktop's HAND-FIM mode (sdmlua/FIMsim 1.2.3,
`gui/mode_fimserv.py` + `core/FIMserv_api.py`), built on
[fimserve](https://github.com/sdmlua/fimserve). This corresponds to SCOPE1 from the
2026-09-24 meeting.

## What the desktop does

Three tabs: **Project → AOI → FIM**.

1. **AOI.** The user uploads one or more AOIs of any shape. fimserve's
   `getIntersectedHUC8ID` finds the HUC8 watersheds each AOI touches; there is no
   separate HUC8 entry mode any more.
2. **FIM**, one card per AOI:
   - **Streamflow record**
     - Retrospective, 1979-02-01 → 2023-01-31
     - Analysis & Assimilation, 2018-09-17 → now, needs fimserve 0.2.11 or newer
     - Forecast: short, medium or long range; the latest run or a chosen date and
       hour; aggregation (max/median/min) for medium and long range
   - **Period**
     - A duration. The map is the period's maximum, and you can optionally save one
       map per timestep every 1, 3, 6, 12 or 24 h.
     - Or specific hours, snapped to the hour. NWM is hourly, so 00:15 would give a
       blank map.
   - **Run**, per AOI:
     1. Download HAND data for each HUC8 (once, cached, several GB each)
     2. Get NWM discharge
     3. `runOWPHANDFIM`
     4. Mosaic the HUC8 maps and clip them to the AOI
3. **Guard rails.** The desktop refuses dates outside the NWM record
   (`validate_discharge_window`) and project paths that break fimserve's unquoted
   `aws s3 sync` (`check_project_path`). It also flags empty discharge and dry maps.

## What already exists

| Piece | Where | State |
|-------|-------|-------|
| Preview wizard (UI, date rules, HUC8 lookup) | `reactapp/src/HandFimPreview.tsx`, `handFim.ts` | This branch |
| HAND-FIM engine synced to desktop 1.2.3 | fimcore `sync/fimserv-desktop-1.2.3` (`FIMserv_api.py`, `deps.py`, `requirements-fimserv.txt`) | Branch pushed, PR to open |
| AOI → HUC8 codes | `services.py` AOI lookup fills `Aoi.huc8_codes` from `ref_huc8` | On `main` |
| Shared download cache pattern | `StepJobType.prestage_shared_cache` / `poststage_shared_cache` (BE11, 3DEP tiles) | On `main` |

## Decisions to make first

1. **Worker environment.** fimserve pins teehr, and teehr needs `zarr<3` and
   `s3fs<2026`; FIMsim runs on zarr 3 and s3fs 2026.
   - The desktop installs fimserve with `--no-deps` (`requirements-fimserv.txt`).
   - The same must happen on the Dask workers, and must never go through pip
     resolution, or every NWM download breaks.
   - The alternative is a separate worker environment just for HAND-FIM.
   - `aws` (awscli) must be on the workers' PATH: fimserve shells out to it.
2. **Where HAND data lives.** HUC8 HAND data is several GB each. Per-user storage
   (quota 5 GB default, 25 GB locally) can't hold it.
   - It belongs in the shared cache (`_shared_cache/hand_huc8/<huc8>/`), outside
     user quotas, with eviction in `scripts/maintenance.py` like the 3DEP tiles.
   - The portal needs disk sized for it: about 3–6 GB per HUC8 that users touch.
3. **Limits** (new settings in `guards.py`):
   - the maximum number of HUC8s per AOI (suggest 3)
   - the maximum number of timestep maps per run (each is about 1 minute; the run
     must fit `FIMSIM_RUN_TIMEOUT_S`)
   - the maximum number of A&A hours (one 11 MB NOAA file each)
4. **Concurrency.** fimserve writes relative to the working directory. fimcore runs
   every fimserve call under a per-process lock (`FIMservAPI._CWD_LOCK`). That is
   safe with process-based workers (`FIMSIM_THREADS=1`). Two HAND-FIM jobs in one
   worker process would take turns.
5. **NWM key.** Not needed. Retrospective reads the public NWM zarr on S3; A&A and
   Forecast read NOAA's public bucket.

## Tickets

Each is 16 h or less. Model id: `hand-fim`. Step keys start with `h` (`t` is reserved
for TRITON detection in `models.TRITON_STEP_KEYS`).

| Ticket | Title | Est. | Notes |
|--------|-------|------|-------|
| HF-1 BE | Worker environment for fimserve | 8 h | Install `requirements-fimserv.txt` with `--no-deps` on the Dask workers. Check zarr, s3fs and fsspec versions are unchanged, `aws` is on PATH, and `fimserve_has_ana()` returns True. Add a startup check that logs `FIMSERVE_FIX_HINT`. Also check once whether `import fimserve` (teehr → sedona/pyspark) changes `os.environ` or writes files in the working directory: it runs outside fimcore's `_workdir()` lock. Document it in Developer's Guide §3 and §9 |
| HF-2 BE | Shared HAND HUC8 cache | 12 h | Pre-stage and post-stage `output/flood_<huc8>/` HAND data through `_shared_cache/hand_huc8/` (BE11 pattern). Validate, then skip. Evict in `maintenance.py`. Keep it out of the per-user quota |
| HF-3 BE | `hand-fim` model + `hsf` Streamflow step | 12 h | Add to `MODELS`/`STEP_KEYS` with a migration. Write a job type whose `check_values` mirrors `validate_discharge_window` (one card per AOI: source, period, times, forecast options). The job fetches discharge per HUC8 (`streamflow_mode`) |
| HF-4 BE | `hrun` Run step | 16 h | `download_huc8_mode` → `generate_fim_mode` (depth optional) → mosaic and clip to the AOI. `collect()` uploads the extent rasters, per-timestep maps and index. Progress lines; HF limits in `guards.check_run_submit`. Always pass absolute AOI paths: fimserve resolves a relative path against the project folder and fimcore's fallback against the process CWD |
| HF-5 FE | Real HAND-FIM wizard | 12 h | `steps.ts` `HAND_FIM_STEPS` (`anyAoiShape: true`); the Streamflow card from the preview's `CardBody`, posting to `hsf`; HUC8s from `aoi.huc8_codes` instead of the WBD call. Replace the preview card with a real model option |
| HF-6 FE | HAND-FIM results | 12 h | Extent overlay, timestep picker for per-timestep maps, downloads (`resultsKind`). Docs page section |
| HF-7 fimcore | Sync `hand.py` with the desktop | 6 h | CONUS-only HAND coverage (Alaska, Hawaii and the Caribbean return 404), a GEOS-safe HUC6 lookup and failed-download reporting. This also affects the live HAND DEM source. Keep fimcore's no-TLS-bypass rule |
| HF-8 | Acceptance | 8 h | Neuse, Hurricane Matthew (2016-10-08 → 10-12, Retrospective) against the desktop's output. One A&A run (2024). One Forecast "latest run" |

Total: about 86 h. Order: HF-1 → HF-2 → HF-3 → HF-4 → HF-5 → HF-6 → HF-8. HF-7 can
run in parallel.

## Risks

- **fimserve upstream.** It clones OWP's inundation-mapping scripts and runs them as a
  subprocess. Missing subprocess deps (geocube, odc-geo) only fail at the last step.
  The pinned list in `requirements-fimserv.txt` comes from the desktop's
  clean-machine installer check.
- **Disk.** One busy week of HAND-FIM on new HUC8s can add tens of GB to the shared
  cache. Size the volume and the eviction policy before launch.
- **Run time.** Per-timestep maps are about 1 minute each (desktop measurement, on 2
  HUC8s). A 10-day duration at 1 h steps is about 4 h, so the HF limits must refuse
  it, or default to 6 h steps.
