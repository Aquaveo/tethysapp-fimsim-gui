"""FIMsim GUI controllers: the SPA catch-all + the BE6 REST layer.

Family idiom (FIMeval): login-required JSON controllers, ownership checked on
every object access. AOI uploads use direct multipart POST rather than the
presign flow — AOI files are boundaries (KBs–MBs, 30 MB cap), so one round
trip through Django is simpler and lets validation happen before anything
touches storage; the presign path (BE4) stays for genuinely large uploads
(user DEMs, BE7).
"""
import json
import logging
import tempfile
from functools import wraps
from pathlib import Path

from django.http import JsonResponse
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import ensure_csrf_cookie
from geoalchemy2.shape import from_shape
from shapely.geometry import shape
from tethys_sdk.routing import controller

from tethysapp.fimsim_gui.app import App
from tethysapp.fimsim_gui.ingest import (
    IngestError, ingest_aoi_file, ingest_geojson_geometry, single_aoi_problem,
)
from tethysapp.fimsim_gui.models import (
    MODELS, Aoi, Project, get_session_maker, normalize_model, sanitize_name,
)
from tethysapp.fimsim_gui.services import resolve_aoi_context

logger = logging.getLogger(__name__)


@controller(login_required=True)
@never_cache
def home(request):
    """App home page (SPA catch-all): serves the built React bundle.

    Login-gated (as in FIMeval): the workspace is per user, so a missing or
    expired session goes to the portal sign-in instead of loading a shell
    whose API calls would all be refused.  ``never_cache``: the shell names
    the signed-in user, so Back after "Sign out" must re-request it (and be
    redirected) rather than show the old page from the browser cache.
    """
    return App.render(request, 'index.html')


@controller(url='api/csrf', login_required=False, name='api_csrf')
@ensure_csrf_cookie
def api_csrf(request):
    """Bootstrap the CSRF cookie for the SPA (fetch() echoes it as X-CSRFToken)."""
    return JsonResponse({'ok': True})


# ── plumbing ──────────────────────────────────────────────────────────────────

def with_session(fn):
    """Open a DB session for the request; always close it."""
    @wraps(fn)
    def wrapper(request, *args, **kwargs):
        session = get_session_maker(App)()
        try:
            return fn(request, session, *args, **kwargs)
        finally:
            session.close()
    return wrapper


def _owned_project(session, request, project_id):
    project = session.query(Project).get(int(project_id))
    if project is None:
        return None, JsonResponse({'error': 'project not found'}, status=404)
    if project.username != request.user.username:
        return None, JsonResponse({'error': 'access denied'}, status=403)
    return project, None


def _owned_aoi(session, request, aoi_id):
    aoi = session.query(Aoi).get(int(aoi_id))
    if aoi is None:
        return None, JsonResponse({'error': 'AOI not found'}, status=404)
    if aoi.project.username != request.user.username:
        return None, JsonResponse({'error': 'access denied'}, status=403)
    return aoi, None


DEFAULT_MAX_AOI_AREA_KM2 = 1000.0  # Parvaneh's proposal; group decision pending


def _setting(name, default):
    try:
        v = App.get_custom_setting(name)
        return type(default)(v) if v else default
    except Exception:
        return default


def max_aoi_area_km2() -> float:
    """The AOI area cap (km²) — app setting with the family default."""
    return _setting('max_aoi_area_km2', DEFAULT_MAX_AOI_AREA_KM2)


def _parse_feature_indices(raw):
    """A JSON array of feature indices from a form field, or None for 'all'."""
    if not raw:
        return None
    try:
        val = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return None
    return val if isinstance(val, list) else None


def _create_aois(session, request, project, ingest_result, source, source_key=None):
    """Persist ingested features as AOI rows + resolve states/HUCs (PostGIS,
    sync) + submit the network lookup job per AOI."""
    from tethysapp.fimsim_gui.jobs import submit_aoi_lookup

    cap = max_aoi_area_km2()
    too_big = [f for f in ingest_result.features if f.area_km2 > cap]
    if too_big:
        worst = max(f.area_km2 for f in too_big)
        raise IngestError(
            f"Area too large: {worst:,.0f} km² exceeds the {cap:,.0f} km² limit "
            f"({len(too_big)} feature(s)). Large-scale case studies are better "
            f"served by the desktop FIMsim — or split the area into smaller pieces."
        )

    created = []
    for feat in ingest_result.features:
        ctx = resolve_aoi_context(feat.geometry_geojson)
        aoi = Aoi(
            project_id=project.id,
            name=feat.name,
            source=source,
            source_key=source_key,
            geometry=from_shape(shape(feat.geometry_geojson), srid=4326),
            area_km2=feat.area_km2,
            is_rectangular=feat.is_rectangular,
            working_crs_epsg=feat.working_crs_epsg,
            states=ctx['states'],
            huc6_codes=ctx['huc6_codes'],
            huc8_codes=ctx['huc8_codes'],
        )
        session.add(aoi)
        session.flush()
        created.append(aoi)

    for aoi in created:
        try:
            submit_aoi_lookup(aoi, request.user)
        except Exception as exc:  # scheduler down ≠ ingest failure
            logger.warning('lookup submission failed for AOI %s: %s', aoi.id, exc)
            aoi.lookup_status = 'failed'
            aoi.lookup_error = f'lookup could not be submitted: {exc}'
    session.commit()
    return created


# ── projects ──────────────────────────────────────────────────────────────────

@controller(url='api/projects', name='api_projects')
@with_session
def api_projects(request, session):
    """GET: the user's projects, newest first. POST: create one (409 on
    duplicate name)."""
    if request.method == 'POST':
        try:
            body = json.loads(request.body or '{}')
        except json.JSONDecodeError:
            return JsonResponse({'error': 'invalid JSON'}, status=400)
        name = sanitize_name(str(body.get('name', '')))
        if not name:
            return JsonResponse(
                {'error': 'Project name is required (letters, numbers, spaces).'},
                status=400)
        model = normalize_model(body.get('model'))
        if model is None:
            return JsonResponse(
                {'error': f"Unknown model '{body.get('model')}' — "
                          f"choose one of: {', '.join(MODELS)}."}, status=400)
        exists = (session.query(Project)
                  .filter_by(username=request.user.username, name=name).first())
        if exists:
            return JsonResponse(
                {'error': f'You already have a project named "{name}".'}, status=409)
        project = Project(username=request.user.username, name=name, model=model)
        session.add(project)
        session.commit()
        return JsonResponse(project.to_dict(), status=201)

    projects = (session.query(Project)
                .filter_by(username=request.user.username)
                .order_by(Project.created.desc()).all())
    return JsonResponse({'projects': [p.to_dict() for p in projects]})


@controller(url='api/projects/{project_id}', name='api_project')
@with_session
def api_project(request, session, project_id):
    """GET: project with AOIs. DELETE: remove it, its rows (cascade) AND
    its stored files."""
    project, err = _owned_project(session, request, project_id)
    if err:
        return err
    if request.method == 'DELETE':
        from tethysapp.fimsim_gui.storage import build_key, get_storage
        prefix = build_key(request.user.username, project.id)
        session.delete(project)
        session.commit()
        try:  # DB row is gone either way; orphaned files are reaped later
            n = get_storage().delete_prefix(prefix)
        except Exception as exc:
            logger.warning('storage cleanup for %s failed: %s', prefix, exc)
            n = 0
        return JsonResponse({'deleted': True, 'files_removed': n})
    return JsonResponse(project.to_dict(with_aois=True))


# ── AOIs ──────────────────────────────────────────────────────────────────────

@controller(url='api/projects/{project_id}/aois', name='api_project_aois')
@with_session
def api_project_aois(request, session, project_id):
    """GET: the project's AOIs. POST: add AOIs from a file upload
    (multipart) or a drawn GeoJSON geometry — validated by ingest.py."""
    project, err = _owned_project(session, request, project_id)
    if err:
        return err
    if request.method != 'POST':
        return JsonResponse({'aois': [a.to_dict() for a in project.aois]})

    replace = False  # #xi: swap out the project's current study area
    try:
        if request.FILES.get('file'):
            up = request.FILES['file']
            replace = str(request.POST.get('replace', '')).lower() in ('1', 'true')
            with tempfile.NamedTemporaryFile(
                    suffix=Path(up.name).suffix, delete=False) as tmp:
                for chunk in up.chunks():
                    tmp.write(chunk)
                tmp_path = tmp.name
            try:
                result = ingest_aoi_file(tmp_path, up.name, up.size)
                # FE31: preview mode returns the parsed features so the user can
                # pick which to use, WITHOUT creating AOIs or storing the file.
                if str(request.POST.get('preview', '')).lower() in ('1', 'true'):
                    from tethysapp.fimsim_gui.ingest import feature_preview
                    return JsonResponse({
                        'preview': True,
                        'features': [feature_preview(f, i)
                                     for i, f in enumerate(result.features)],
                        'skipped_non_polygon': result.skipped_non_polygon,
                        'warnings': result.warnings,
                    })
                # else create only the selected features (all when unspecified)
                from tethysapp.fimsim_gui.ingest import select_features
                indices = _parse_feature_indices(request.POST.get('feature_indices'))
                result.features = select_features(result.features, indices)
                if not result.features:
                    return JsonResponse(
                        {'error': 'no features selected to create'}, status=400)
                source, source_key = 'upload', None
                # keep the original upload for provenance (ctx: aoi_path)
                from tethysapp.fimsim_gui.storage import build_key, get_storage
                source_key = build_key(request.user.username, project.id,
                                       filename=up.name)
                with open(tmp_path, 'rb') as fh:
                    get_storage().save(source_key, fh)
            finally:
                Path(tmp_path).unlink(missing_ok=True)
        else:
            body = json.loads(request.body or '{}')
            geometry = body.get('geometry')
            if not geometry:
                return JsonResponse(
                    {'error': 'Provide a file upload or a GeoJSON "geometry".'},
                    status=400)
            name = str(body.get('name') or 'Drawn AOI')
            result = ingest_geojson_geometry(geometry, name)
            source, source_key = str(body.get('source') or 'drawn'), None
            replace = bool(body.get('replace'))
    except IngestError as exc:
        return JsonResponse({'error': str(exc)}, status=400)
    except json.JSONDecodeError:
        return JsonResponse({'error': 'invalid JSON'}, status=400)

    # #xi: one study area per project (replace swaps the current one out)
    problem = single_aoi_problem(len(project.aois), len(result.features), replace)
    if problem:
        return JsonResponse({'error': problem}, status=409)
    if replace:
        for old_aoi in list(project.aois):
            _delete_aoi(session, request, old_aoi)
        session.refresh(project)

    try:
        created = _create_aois(session, request, project, result, source, source_key)
    except IngestError as exc:
        return JsonResponse({'error': str(exc)}, status=400)
    return JsonResponse({
        'aois': [a.to_dict() for a in created],
        'skipped_non_polygon': result.skipped_non_polygon,
        'warnings': result.warnings,
    }, status=201)


@controller(url='api/aois/{aoi_id}', name='api_aoi')
@with_session
def api_aoi(request, session, aoi_id):
    """GET: one AOI. DELETE: remove it (cascade) and its stored files."""
    aoi, err = _owned_aoi(session, request, aoi_id)
    if err:
        return err
    if request.method == 'DELETE':
        n = _delete_aoi(session, request, aoi)
        return JsonResponse({'deleted': True, 'files_removed': n})
    return JsonResponse(aoi.to_dict())


def _delete_aoi(session, request, aoi) -> int:
    """Remove one AOI (cascade) and its stored files; returns files removed."""
    from tethysapp.fimsim_gui.storage import (
        build_key, get_storage, is_source_key_orphaned,
    )
    prefix = build_key(request.user.username, aoi.project_id, aoi.id)
    # the uploaded boundary lives at the PROJECT prefix and can back several
    # AOIs — delete it only if no sibling AOI still references it.
    source_key = aoi.source_key
    siblings = [a.source_key for a in aoi.project.aois
                if a.id != aoi.id and a.source_key]
    session.delete(aoi)
    session.commit()
    n = 0
    try:  # DB row is gone either way; orphaned files are reaped later
        storage = get_storage()
        n = storage.delete_prefix(prefix)
        if is_source_key_orphaned(source_key, siblings):
            storage.delete(source_key)
    except Exception as exc:
        logger.warning('storage cleanup for %s failed: %s', prefix, exc)
    return n


@controller(url='api/aois/{aoi_id}/dem', name='api_aoi_dem')
@with_session
def api_aoi_dem(request, session, aoi_id):
    """FIMSIM-BE17: upload user DEM GeoTIFF(s) for an AOI.

    POST one or more `file`s → validate each is a GeoTIFF with a CRS → store
    under the AOI's `user_dem` prefix → return their storage keys. The Terrain
    step passes these keys back as `user_dem_keys`; the DEM job stages them.
    """
    aoi, err = _owned_aoi(session, request, aoi_id)
    if err:
        return err
    if request.method != 'POST':
        return JsonResponse({'error': 'POST required'}, status=405)
    ups = request.FILES.getlist('file')
    if not ups:
        return JsonResponse({'error': 'attach at least one GeoTIFF'}, status=400)

    from tethysapp.fimsim_gui.dem_upload import validate_geotiff
    from tethysapp.fimsim_gui.storage import build_key, get_storage
    storage = get_storage()
    dems = []
    for up in ups:
        with tempfile.NamedTemporaryFile(
                suffix=Path(up.name).suffix or '.tif', delete=False) as tmp:
            for chunk in up.chunks():
                tmp.write(chunk)
            tmp_path = tmp.name
        try:
            reason = validate_geotiff(tmp_path)
            if reason:
                return JsonResponse(
                    {'error': f"'{up.name}': {reason}"}, status=400)
            key = build_key(request.user.username, aoi.project_id, aoi.id,
                            'user_dem', up.name)
            with open(tmp_path, 'rb') as fh:
                storage.save(key, fh)
            dems.append({'key': key, 'name': up.name, 'bytes': up.size})
        finally:
            Path(tmp_path).unlink(missing_ok=True)
    return JsonResponse({'dems': dems})


PREPARED_LIST_LIMIT = 50   # newest tool runs read per listing (header reads)


@controller(url='api/aois/{aoi_id}/prepared', name='api_aoi_prepared')
@with_session
def api_aoi_prepared(request, session, aoi_id):
    """Prepared tool outputs for a modeling step (round 2 of Preparing Input
    Data, docs/design-input-prep-round2.md).

    GET ?kind=dem|manning|lulc|flow|flowline (FIMSIM-BE20, A2F-2) → one row per output file
    of that kind from the user's succeeded, current tool runs (any project),
    newest first, each flagged `covers` (the raster — for a flowline, the
    Flowline tool's area — contains this AOI) and `usable` (GeoTIFF / CSV /
    Shapefile or GeoPackage of all flowlines, readable; HAND is never a
    terrain).

    POST {steprun_id, file, kind} (FIMSIM-BE21) → re-checks the pick, copies
    the file to this AOI's user_<kind>/ prefix and returns the upload shape
    {key, name, bytes, source}; the step passes the key as user_<kind>_keys.
    """
    aoi, err = _owned_aoi(session, request, aoi_id)
    if err:
        return err
    if request.method == 'GET':
        return _list_prepared(session, request, aoi)
    if request.method == 'POST':
        return _pick_prepared(session, request, aoi)
    return JsonResponse({'error': 'GET or POST required'}, status=405)


def _list_prepared(session, request, aoi):
    from geoalchemy2.shape import to_shape
    from tethysapp.fimsim_gui.models import StepRun
    from tethysapp.fimsim_gui.prepared import KIND_STEP, prepared_rows, raster_bounds_4326
    from tethysapp.fimsim_gui.storage import get_storage

    kind = request.GET.get('kind', '')
    if kind not in KIND_STEP:
        return JsonResponse(
            {'error': f"'kind' must be one of {', '.join(KIND_STEP)}"}, status=400)
    runs = (session.query(StepRun).join(Aoi).join(Project)
            .filter(Project.username == request.user.username,
                    StepRun.step_key == KIND_STEP[kind],
                    StepRun.status == 'succeeded',
                    StepRun.superseded.is_(False))
            .order_by(StepRun.finished.desc())
            .limit(PREPARED_LIST_LIMIT).all())
    storage = get_storage()
    rows = prepared_rows(runs, kind, to_shape(aoi.geometry),
                         lambda key: raster_bounds_4326(storage, key),
                         lambda run: to_shape(run.aoi.geometry))
    return JsonResponse({'prepared': rows})


def _pick_prepared(session, request, aoi):
    from geoalchemy2.shape import to_shape
    from tethysapp.fimsim_gui.models import StepRun
    from tethysapp.fimsim_gui.prepared import (
        KIND_STEP, PickError, check_pick, copy_prepared,
    )
    from tethysapp.fimsim_gui.storage import build_key, get_storage

    try:
        body = json.loads(request.body or '{}')
        steprun_id = int(body.get('steprun_id'))
    except (ValueError, TypeError):
        return JsonResponse({'error': "send JSON {steprun_id, file, kind}"}, status=400)
    kind, file = body.get('kind', ''), str(body.get('file') or '')
    if kind not in KIND_STEP:
        return JsonResponse(
            {'error': f"'kind' must be one of {', '.join(KIND_STEP)}"}, status=400)
    run = session.query(StepRun).get(steprun_id)
    try:
        src_key = check_pick(run, request.user.username, file, kind)
        dest_key = build_key(request.user.username, aoi.project_id, aoi.id,
                             f'user_{kind}', file)
        out = copy_prepared(get_storage(), src_key, dest_key, kind, to_shape(aoi.geometry),
                            tool_area=to_shape(run.aoi.geometry))
    except PickError as exc:
        return JsonResponse({'error': exc.message}, status=exc.status)
    out['source'] = {'steprun_id': run.id, 'project': run.aoi.project.name,
                     'aoi': run.aoi.name}
    return JsonResponse(out)


@controller(url='api/aois/{aoi_id}/lookup', name='api_aoi_lookup')
@with_session
def api_aoi_lookup(request, session, aoi_id):
    """Re-submit the network lookup (retry action for FE3's failed state)."""
    from tethysapp.fimsim_gui.jobs import submit_aoi_lookup

    aoi, err = _owned_aoi(session, request, aoi_id)
    if err:
        return err
    if request.method != 'POST':
        return JsonResponse({'error': 'POST required'}, status=405)
    try:
        submit_aoi_lookup(aoi, request.user)
        session.commit()
    except Exception as exc:
        return JsonResponse({'error': f'lookup submission failed: {exc}'}, status=503)
    return JsonResponse(aoi.to_dict(), status=202)


# ── FIMSIM-BE7: step submission, status, cancel ───────────────────────────────

def _owned_steprun(session, request, steprun_id):
    from tethysapp.fimsim_gui.models import StepRun
    run = session.query(StepRun).get(int(steprun_id))
    if run is None:
        return None, JsonResponse({'error': 'step run not found'}, status=404)
    if run.aoi.project.username != request.user.username:
        return None, JsonResponse({'error': 'access denied'}, status=403)
    return run, None


@controller(url='api/limits', name='api_limits')
def api_limits(request):
    """Usage limits, stated once server-side so UI copy can't drift."""
    from tethysapp.fimsim_gui import guards
    return JsonResponse({
        'max_aoi_area_km2': max_aoi_area_km2(),
        'dem_baseline_res_m': 10,
        'max_dem_cells': _setting('max_dem_cells', guards.DEFAULT_MAX_DEM_CELLS),
        'max_concurrent_jobs': _setting('max_concurrent_jobs',
                                        guards.DEFAULT_MAX_CONCURRENT_JOBS),
        'storage_quota_gb': _setting('storage_quota_gb',
                                     guards.DEFAULT_STORAGE_QUOTA_GB),
        'retention_days': _setting('retention_days', guards.DEFAULT_RETENTION_DAYS),
    })


@controller(url='api/steps', name='api_steps')
def api_steps(request):
    """Every step's defaults + prerequisites — the FE panels' schema source."""
    from tethysapp.fimsim_gui.job_types import REGISTRY
    return JsonResponse({
        key: {'defaults': jt.defaults(), 'requires': list(jt.requires)}
        for key, jt in REGISTRY.items()
    })


@controller(url='api/a2f/config', name='api_a2f_config')
def api_a2f_config(request):
    """A2F portal capabilities for the wizard — never the key itself:
    {"nwm_api_key": true} when NWM streamflow is available."""
    from tethysapp.fimsim_gui.jobs import nwm_api_key
    return JsonResponse({'nwm_api_key': bool(nwm_api_key())})


@controller(url='api/projects/{project_id}/steps/{step_key}/submit',
            name='api_step_submit')
@with_session
def api_step_submit(request, session, project_id, step_key):
    """Submit one wizard step for the project's AOIs — one DaskJob per AOI.

    Body: {"config": {...}, "aoi_ids": [..]?, "aoi_configs": {"<id>": {...}}?}
    AOIs failing the dependency guard are reported, never silently skipped.
    """
    from tethysapp.fimsim_gui.job_types import REGISTRY
    from tethysapp.fimsim_gui.job_types.registry import validate_aoi_override
    from tethysapp.fimsim_gui.jobs import (
        prerequisites_missing, submit_step, supersede_step_and_downstream,
    )
    from tethysapp.fimsim_gui.models import StepRun

    if request.method != 'POST':
        return JsonResponse({'error': 'POST required'}, status=405)
    if step_key not in REGISTRY:
        return JsonResponse({'error': f'unknown step "{step_key}"'}, status=404)
    project, err = _owned_project(session, request, project_id)
    if err:
        return err
    try:
        body = json.loads(request.body or '{}')
    except json.JSONDecodeError:
        return JsonResponse({'error': 'invalid JSON'}, status=400)

    base_config = body.get('config') or {}
    aoi_configs = body.get('aoi_configs') or {}
    if not isinstance(base_config, dict) or not isinstance(aoi_configs, dict):
        return JsonResponse({'error': 'config and aoi_configs must be objects'},
                            status=400)

    jt = REGISTRY[step_key]
    # server-only keys (e.g. run's solver_path) must never arrive from a
    # client — accepting them would let a request pick the binary the worker
    # executes
    for cfg in (base_config, *aoi_configs.values()):
        if isinstance(cfg, dict):
            for key in jt.server_only_keys:
                cfg.pop(key, None)
    # validate the shared config up front: one clear 400 with every reason,
    # instead of a per-AOI failure spray after jobs started
    problems = jt.validate_config(base_config)
    if problems:
        return JsonResponse(
            {'error': 'config rejected: ' + '; '.join(problems)}, status=400)
    wanted = body.get('aoi_ids')
    aois = [a for a in project.aois if wanted is None or a.id in wanted]
    if not aois:
        return JsonResponse({'error': 'no AOIs to submit'}, status=400)

    from tethysapp.fimsim_gui import guards
    from tethysapp.fimsim_gui.storage import get_storage

    # project-wide guards: one clear rejection instead of per-AOI spam
    reason = guards.check_concurrency(
        session, request.user.username, len(aois),
        _setting('max_concurrent_jobs', guards.DEFAULT_MAX_CONCURRENT_JOBS))
    if reason is None:
        try:
            reason = guards.check_storage_quota(
                get_storage(), request.user.username,
                _setting('storage_quota_gb', guards.DEFAULT_STORAGE_QUOTA_GB))
        except Exception as exc:
            logger.warning('quota check skipped: %s', exc)
    if reason:
        return JsonResponse({'error': reason}, status=429)

    results = []
    for aoi in aois:
        missing = prerequisites_missing(aoi, step_key)
        if missing:
            results.append({
                'aoi_id': aoi.id, 'submitted': False,
                'reason': (f'requires the {", ".join(missing)} step(s) to have '
                           f'succeeded first'),
            })
            continue
        current = aoi.current_step_run(step_key)
        if current is not None and current.status in ('queued', 'running', 'uploading'):
            results.append({
                'aoi_id': aoi.id, 'submitted': False,
                'reason': 'this step is already running for this AOI',
            })
            continue
        override = aoi_configs.get(str(aoi.id))
        # a non-object override (list/string) would blow up the {**...} merge
        # with a TypeError → a 500; reject this AOI with a reason instead
        override_problem = validate_aoi_override(override)
        if override_problem:
            results.append({'aoi_id': aoi.id, 'submitted': False,
                            'reason': override_problem})
            continue
        merged_config = {**base_config, **(override or {})}
        # per-AOI overlays can introduce their own bad values — reject this
        # AOI with the reasons rather than crashing its worker job
        if str(aoi.id) in aoi_configs:
            problems = jt.validate_config(merged_config)
            if problems:
                results.append({'aoi_id': aoi.id, 'submitted': False,
                                'reason': 'config rejected: ' + '; '.join(problems)})
                continue
        # per-AOI resource prechecks BEFORE anything is superseded or created
        # BE17 / BE21: supplied-input keys (uploaded or picked) must belong to
        # THIS AOI (no cross-AOI or cross-user refs)
        from tethysapp.fimsim_gui.dem_upload import rejected_input_keys
        from tethysapp.fimsim_gui.storage import build_key
        if rejected_input_keys(merged_config,
                               build_key(request.user.username, aoi.project_id, aoi.id)):
            results.append({'aoi_id': aoi.id, 'submitted': False,
                            'reason': 'a supplied input file does not belong to this area'})
            continue
        guard_reason = None
        if step_key in ('dem', 'tdem', 'adem', 'dem_tool', 'lulc_tool', 'flowline_tool'):
            guard_reason = guards.check_dem_submit(
                aoi, jt.merged(merged_config),
                _setting('max_dem_cells', guards.DEFAULT_MAX_DEM_CELLS))
        elif step_key == 'astream':
            from tethysapp.fimsim_gui.jobs import nwm_api_key
            guard_reason = guards.check_a2f_streamflow_submit(
                aoi, jt.merged(merged_config), bool(nwm_api_key()))
        elif step_key == 'arun':
            from tethysapp.fimsim_gui.jobs import nwm_api_key
            guard_reason = guards.check_a2f_run_submit(aoi, bool(nwm_api_key()))
        elif step_key == 'run':
            timeout = float(jt.merged(merged_config).get('solver_timeout_s') or 3600)
            guard_reason = guards.check_run_submit(aoi, merged_config, timeout)
        if guard_reason:
            results.append({'aoi_id': aoi.id, 'submitted': False,
                            'reason': guard_reason})
            continue
        supersede_step_and_downstream(aoi, step_key)
        if step_key == 'run':
            # ALWAYS the app setting — never a client value (stripped above,
            # belt and braces here)
            merged_config['solver_path'] = App.get_custom_setting('lisflood_binary_path')
        run = StepRun(aoi_id=aoi.id, step_key=step_key, config=merged_config)
        session.add(run)
        # FIMSIM-BE19: COMMIT before dispatching — the worker's first act is
        # to SELECT this row, and a warm worker gets there within ~100 ms. A
        # flush alone left the INSERT invisible to it (READ COMMITTED), the
        # worker returned "missing" and the run sat in "queued" forever.
        session.commit()
        try:
            submit_step(run, request.user)
            results.append({'aoi_id': aoi.id, 'submitted': True, 'steprun_id': run.id})
        except Exception as exc:
            logger.error('submit failed for AOI %s step %s: %s', aoi.id, step_key, exc)
            run.status = 'failed'
            run.error = f'submission failed: {exc}'
            results.append({'aoi_id': aoi.id, 'submitted': False,
                            'reason': f'submission failed: {exc}',
                            'steprun_id': run.id})
    session.commit()
    status = 202 if any(r['submitted'] for r in results) else 503
    return JsonResponse({'results': results}, status=status)


@controller(url='api/projects/{project_id}/status', name='api_project_status')
@with_session
def api_project_status(request, session, project_id):
    """The polling payload: every AOI with lookup + current step summaries."""
    project, err = _owned_project(session, request, project_id)
    if err:
        return err
    return JsonResponse({'aois': [a.to_dict() for a in project.aois]})


@controller(url='api/stepruns/{steprun_id}', name='api_steprun')
@with_session
def api_steprun(request, session, steprun_id):
    """One StepRun: status, structured progress events, log tail, manifest
    — the browser's polling endpoint."""
    run, err = _owned_steprun(session, request, steprun_id)
    if err:
        return err
    return JsonResponse(run.to_dict())


@controller(url='api/stepruns/{steprun_id}/cancel', name='api_steprun_cancel')
@with_session
def api_steprun_cancel(request, session, steprun_id):
    """Request cooperative cancellation: flips the row to 'cancelled'; the
    worker's log adapter sees it within ~2 s and aborts the fimcore step."""
    run, err = _owned_steprun(session, request, steprun_id)
    if err:
        return err
    if request.method != 'POST':
        return JsonResponse({'error': 'POST required'}, status=405)
    if run.status not in ('pending', 'queued', 'running', 'uploading'):
        return JsonResponse({'error': f'cannot cancel a {run.status} run'}, status=409)
    run.status = 'cancelled'
    session.commit()
    return JsonResponse(run.to_dict(), status=202)


# ── FIMSIM-BE9 (minimal): outputs with presigned download URLs ────────────────

@controller(url='api/stepruns/{steprun_id}/outputs', name='api_steprun_outputs')
@with_session
def api_steprun_outputs(request, session, steprun_id):
    """The run's manifest, each entry with a short-lived presigned GET URL
    (browser pulls straight from MinIO/S3; local backend returns url: null)."""
    from tethysapp.fimsim_gui.storage import get_storage

    run, err = _owned_steprun(session, request, steprun_id)
    if err:
        return err
    storage = get_storage()
    outputs = []
    for m in (run.manifest or []):
        outputs.append({**m, 'url': storage.presigned_url(m['key'], 3600)})
    return JsonResponse({'steprun_id': run.id, 'outputs': outputs})


@controller(url='api/manning-table', name='api_manning_table')
def api_manning_table(request):
    """Per-class Manning's n reference tables (label, min, max, default) —
    served from fimcore so the UI can't drift from what rasterization uses."""
    from fimcore.nlcd import NLCD_MANNING, SENTINEL2_MANNING

    def rows(table):
        return {
            str(code): {'label': label, 'min': mn, 'max': mx, 'default': avg}
            for code, (label, mn, mx, avg) in table.items()
            if mn is not None
        }
    return JsonResponse({
        'esri': rows(SENTINEL2_MANNING),
        'nlcd': rows(NLCD_MANNING),
        'fallback_default': 0.045,
    })


@controller(url='api/stepruns/{steprun_id}/file/{name}', name='api_steprun_file')
@with_session
def api_steprun_file(request, session, steprun_id, name):
    """Stream one manifest file through Django (same-origin).

    Exists because browser fetch()/MapLibre can't read MinIO presigned URLs
    cross-origin without CORS config on the bucket — the Results overlay
    (PNG + bounds JSON) loads through here. ?dl=1 forces attachment.
    """
    from django.http import FileResponse

    run, err = _owned_steprun(session, request, steprun_id)
    if err:
        return err
    manifest = run.manifest if isinstance(run.manifest, list) else []
    entry = next((m for m in manifest if m['name'] == name), None)
    if entry is None:
        return JsonResponse({'error': 'no such output'}, status=404)
    from tethysapp.fimsim_gui.storage import get_storage
    storage = get_storage()
    if not storage.exists(entry['key']):
        return JsonResponse({'error': 'file no longer stored'}, status=410)
    return FileResponse(
        storage.open(entry['key']),
        content_type=entry.get('content_type') or 'application/octet-stream',
        as_attachment=bool(request.GET.get('dl')),
        filename=entry['name'],
    )


@controller(url='api/aois/{aoi_id}/zip', name='api_aoi_zip')
@with_session
def api_aoi_zip(request, session, aoi_id):
    """Zip the AOI's outputs, foldered by step.

    GET: everything the AOI's current runs produced. POST {"files": [{run_id,
    name}, ...]}: only those selected files (the "Download Selected" button).
    """
    import io
    import zipfile

    from django.http import FileResponse

    aoi, err = _owned_aoi(session, request, aoi_id)
    if err:
        return err
    from tethysapp.fimsim_gui.models import STEP_KEYS, selected_manifest_entries
    from tethysapp.fimsim_gui.storage import get_storage
    storage = get_storage()

    entries = None       # list of (arcname, key); None → the everything path
    if request.method == 'POST':
        try:
            selection = (json.loads(request.body or '{}') or {}).get('files')
        except json.JSONDecodeError:
            return JsonResponse({'error': 'invalid JSON'}, status=400)
        if not isinstance(selection, list) or not selection:
            return JsonResponse({'error': 'no files selected'}, status=400)
        entries = selected_manifest_entries(aoi, selection)

    buf = io.BytesIO()
    n = 0
    seen = set()  # manifests are cumulative — ship each file once, under the
    #               step that first produced it
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as zf:
        if entries is not None:
            for arcname, key in entries:
                if storage.exists(key):
                    with storage.open(key) as fh:
                        zf.writestr(arcname, fh.read())
                        n += 1
        else:
            for step in STEP_KEYS:
                run = aoi.current_step_run(step)
                if not run or not isinstance(run.manifest, list):
                    continue
                for m in run.manifest:
                    if m['name'] in seen or not storage.exists(m['key']):
                        continue
                    seen.add(m['name'])
                    with storage.open(m['key']) as fh:
                        zf.writestr(f"{step}/{m['name']}", fh.read())
                        n += 1
    if not n:
        return JsonResponse({'error': 'no stored outputs for this area yet'}, status=404)
    buf.seek(0)
    suffix = '_selected' if entries is not None else ''
    fname = sanitize_name(f"{aoi.project.name}_{aoi.name}") + suffix + '.zip'
    return FileResponse(buf, as_attachment=True, filename=fname,
                        content_type='application/zip')
