// reactapp/src/HandFimPreview.tsx
// OWP HAND-FIM (FIMserv) — a browser-only PREVIEW of the desktop's HAND-FIM
// workflow (desktop gui/mode_fimserv.py), laid out like FIMsim's other
// wizards: Project → Area of Interest → HUC8 / HAND Data → Streamflow → Run. Nothing
// is saved and nothing runs on the portal: the AOI lives in component state,
// the HUC8s come straight from the public USGS WBD service, and the Run
// button is disabled. The real wizard (server job types, fimserve on the
// workers) is planned in docs/hand-fim-plan.md.
import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Feature, FeatureCollection, Polygon, Position } from 'geojson';
import AoiMap, { type VectorOverlay } from './AoiMap';
import type { ServerAoi } from './api';
import { NEUSE_AOI } from './exampleAois';
import { areaKm2 } from './geo';
import {
  RUN_STAGES, SOURCE_LABELS, STEP_HOURS, bboxPolygon, cardReady, cardSummary, coverageProblem, defaultCard,
  exampleOutputs, hucRows, inConus, mapCount, WBD_HUC8_URL, huc8QueryBody, isValidPolygon, snapToHour,
  timestepEstimate, wbdFeatures,
  type ForecastAgg, type ForecastRange, type HandCard, type HandSource,
} from './handFim';
import './NewSimulation.css';
import './AoiStep.css';
import './ProjectStep.css';
import './HandFimPreview.css';

const STEPS = [
  { id: 'project', label: 'Project', title: 'Project',
    blurb: 'Name the HAND-FIM project. In the full version everything it makes — HAND data, discharge, flood maps — is stored under it.' },
  { id: 'aoi', label: 'Area of Interest', title: 'Area of Interest',
    blurb: 'Draw or load the study area. HAND-FIM works watershed by watershed, so FIMsim finds the HUC8 basins the area touches; the flood map is clipped back to your area at the end.' },
  { id: 'hand', label: 'HUC8 / HAND Data', title: 'HUC8 Watersheds and HAND Data',
    blurb: 'OWP publishes HAND data per HUC8 watershed. These are the watersheds your areas touch and what FIMsim downloads for each — there is no terrain, roughness or channel data to prepare yourself.' },
  { id: 'flow', label: 'Streamflow', title: 'Streamflow',
    blurb: 'Choose the National Water Model streamflow for each area: a historical record, the hourly assimilated estimate, or a forecast.' },
  { id: 'run', label: 'Run', title: 'Review and Run',
    blurb: 'Check what the run will do and what it will produce, then generate the OWP HAND-FIM flood maps.' },
] as const;

interface PreviewAoi { id: number; name: string; geometry: Polygon; areaKm2: number }
interface HucLookup {
  status: 'loading' | 'done' | 'failed';
  features: Feature[];
  error?: string;
}

/** The map component speaks ServerAoi; a preview AOI fills in the rest. */
function asServerAoi(a: PreviewAoi): ServerAoi {
  return {
    id: a.id, project_id: 0, name: a.name, geometry: a.geometry, source: 'drawn',
    feature_index: 0, area_km2: a.areaKm2, is_rectangular: false, working_crs_epsg: null,
    lookup_status: 'done', lookup_error: null, states: null, huc6_codes: null,
    huc8_codes: null, river_name: null, lookup: null, steps: {},
  };
}

export default function HandFimPreview() {
  const [idx, setIdx] = useState(0);
  const [name, setName] = useState('');
  const [aois, setAois] = useState<PreviewAoi[]>([]);
  const [drawing, setDrawing] = useState(false);
  const [hucs, setHucs] = useState<Record<number, HucLookup>>({});
  const [cards, setCards] = useState<Record<number, HandCard>>({});
  const [open, setOpen] = useState<number | null>(null);
  const [zoomTo, setZoomTo] = useState<ServerAoi | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const step = STEPS[idx];

  const nextId = useRef(1);   // ids stay unique even when one upload adds several AOIs
  const liveIds = useRef(new Set<number>());   // AOIs not removed (guards late lookups)

  // Resolve an AOI's HUC8s (the desktop uses fimserve.getIntersectedHUC8ID).
  const lookupHucs = (id: number, geometry: Polygon) => {
    setHucs((prev) => ({ ...prev, [id]: { status: 'loading', features: [] } }));
    // POST, not GET: a real uploaded AOI can have thousands of vertices
    fetch(WBD_HUC8_URL, { method: 'POST', body: huc8QueryBody(geometry) })
      .then((r) => {
        if (!r.ok) throw new Error(`USGS answered ${r.status}`);
        return r.json() as Promise<unknown>;
      })
      .then((body) => ({ status: 'done', features: wbdFeatures(body) }) as HucLookup)
      .catch((e: unknown): HucLookup => (
        { status: 'failed', features: [], error: e instanceof Error ? e.message : String(e) }))
      // an AOI removed while its lookup was in flight stays removed
      .then((res) => {
        setHucs((prev) => (id in prev ? { ...prev, [id]: res } : prev));
        // zoom out to the whole watersheds — HAND data covers each HUC8
        // entirely — unless the area was removed meanwhile
        const box = bboxPolygon(res.features);
        if (box && liveIds.current.has(id)) setZoomTo(asServerAoi({ id: -id, name: '', geometry: box, areaKm2: 0 }));
      });
  };

  const addAoi = (nm: string, geometry: Polygon) => {
    const id = nextId.current++;
    const area = areaKm2(geometry);   // outside the updater: a bad shape throws HERE
    liveIds.current.add(id);
    setAois((prev) => [...prev, { id, name: nm, geometry, areaKm2: area }]);
    setCards((prev) => ({ ...prev, [id]: defaultCard() }));
    lookupHucs(id, geometry);
  };
  const removeAoi = (id: number) => {
    liveIds.current.delete(id);
    setAois((prev) => prev.filter((a) => a.id !== id));
    setHucs(({ [id]: _gone, ...rest }) => rest);
    setCards(({ [id]: _gone, ...rest }) => rest);
  };

  const hucOverlay = useMemo<VectorOverlay[]>(() => {
    const seen = new Set<string>();
    const features: Feature[] = [];
    for (const h of Object.values(hucs)) {
      for (const f of h.features) {
        const code = String(f.properties?.huc8 ?? '');
        if (seen.has(code)) continue;
        seen.add(code);
        features.push({ ...f, properties: { kind: 'huc8', label: `${code} ${f.properties?.name ?? ''}` } });
      }
    }
    return features.length ? [{ id: 'huc8', data: { type: 'FeatureCollection', features } }] : [];
  }, [hucs]);

  const onDrawComplete = (ring: Position[]) => {
    setDrawing(false);
    addAoi(`Drawn area ${aois.length + 1}`, { type: 'Polygon', coordinates: [ring] });
  };

  const onUpload = async (file: File) => {
    setUploadError(null);
    try {
      const gj = JSON.parse(await file.text()) as FeatureCollection | Feature;
      const feats = gj.type === 'FeatureCollection' ? gj.features : [gj];
      const polys = feats.filter((f) => f.geometry?.type === 'Polygon');
      if (!polys.length) throw new Error('no Polygon features found');
      const bad = polys.findIndex((f) => !isValidPolygon(f.geometry));
      if (bad >= 0) throw new Error(`feature ${bad + 1} is not a valid WGS84 polygon`);
      polys.forEach((f, i) => addAoi(
        String(f.properties?.name ?? `${file.name.replace(/\.\w+$/, '')} ${i + 1}`),
        f.geometry as Polygon));
    } catch (e) {
      setUploadError(`Could not read ${file.name}: ${e instanceof Error ? e.message : String(e)}. `
        + 'The preview reads GeoJSON (WGS84) only.');
    }
  };

  const setCard = (id: number, patch: Partial<HandCard>) =>
    setCards((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));

  const rows = hucRows(aois.map((a) => ({ name: a.name, features: hucs[a.id]?.features ?? [] })));
  const conusCodes = (id: number) => (hucs[id]?.features ?? [])
    .map((f) => String(f.properties?.huc8 ?? '')).filter(inConus).sort();
  const handOk = aois.length > 0 && aois.every((a) => hucs[a.id]?.status === 'done' && conusCodes(a.id).length > 0);
  const flowOk = aois.every((a) => cards[a.id] && cardReady(cards[a.id]));

  // step i is reachable only when every earlier step is complete
  const stepOk = [!!name.trim(), aois.length > 0, handOk, flowOk, true];
  const reachable = (i: number) => stepOk.slice(0, i).every(Boolean);
  const canNext = reachable(idx + 1) && idx < STEPS.length - 1;
  const goTo = (i: number) => {
    // the HAND step frames every HUC8 (HAND data covers each one whole)
    const box = STEPS[i].id === 'hand' ? bboxPolygon(Object.values(hucs).flatMap((h) => h.features)) : null;
    setZoomTo(box ? asServerAoi({ id: -999, name: '', geometry: box, areaKm2: 0 }) : null);
    setIdx(i);
  };
  const counts = aois.map((a) => (cards[a.id] ? mapCount(cards[a.id]) : 0));
  const totalMaps = counts.reduce<number>((n, c) => n + (c ?? 0), 0);
  const someUnknown = counts.some((c) => c === null);

  return (
    <div className="ns-wrap">
      <div className="ns-rail">
        <ol className="ns-stepper" aria-label="HAND-FIM steps">
          {STEPS.map((s, i) => {
            const state = i === idx ? 'active' : i < idx ? 'done' : 'todo';
            return (
              <li key={s.id} className="ns-step-wrap">
                {i > 0 && <span className={'ns-line' + (i <= idx ? ' done' : '')} aria-hidden="true" />}
                <button type="button" className={`ns-step ${state}`}
                  aria-current={state === 'active' ? 'step' : undefined}
                  onClick={() => reachable(i) && goTo(i)}>
                  <span className="ns-dot" aria-hidden="true">{state === 'done' ? '✓' : i + 1}</span>
                  <span className="ns-step-label">{s.label}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </div>

      <section className="ns-card" aria-labelledby="hf-title">
        <div className="hf-banner" role="note">
          <strong>Preview.</strong> This shows how OWP HAND-FIM will work in FIMsim web, following
          the desktop app. Nothing is saved and nothing runs yet. To make HAND-FIM flood maps
          today, use the desktop FIMsim.
        </div>
        <p className="ns-eyebrow">
          <span className="ns-model-badge is-hand">FIMSim (OWP HAND-FIM) · preview</span>
          Step {idx + 1} of {STEPS.length}
          {name.trim() && idx > 0 && <span className="ns-project-tag">{name.trim()}</span>}
        </p>
        <h2 id="hf-title" className="ns-title">{step.title}</h2>
        <p className="ns-blurb">{step.blurb}</p>

        {step.id === 'project' && (
          <div className="hf-project">
            <label className="ps-label" htmlFor="hf-name">New project name</label>
            <input id="hf-name" className="ps-input" value={name} maxLength={120}
              placeholder="e.g. Neuse Hurricane Matthew HAND-FIM"
              onChange={(e) => setName(e.target.value)} />
            <p className="hf-muted">
              Built on <a href="https://github.com/sdmlua/fimserve" target="_blank" rel="noreferrer">fimserve</a>{' '}
              (SDML, University of Alabama), which runs NOAA OWP&apos;s HAND-based inundation mapping
              with National Water Model streamflow.
            </p>
          </div>
        )}

        {step.id === 'aoi' && (
          <>
            <div className="as-actions">
              <button type="button" className="button-secondary" onClick={() => setDrawing(true)} disabled={drawing}>
                Draw an area
              </button>
              <button type="button" className="button-secondary"
                onClick={() => addAoi('Neuse River, NC (example)', NEUSE_AOI.geometry as Polygon)}>
                Use the Neuse example
              </button>
              <label className="button-secondary hf-upload">
                Load GeoJSON
                <input type="file" accept=".geojson,.json,application/geo+json"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) void onUpload(f); e.target.value = ''; }} />
              </label>
            </div>
            {drawing && <p className="hf-muted">Click points on the map; double-click to finish. Any shape is fine for HAND-FIM.</p>}
            {uploadError && <div className="as-error" role="alert">{uploadError}</div>}
            <AoiMap aois={aois.map(asServerAoi)} drawing={drawing} drawMode="polygon"
              onDrawComplete={onDrawComplete} onDrawCancel={() => setDrawing(false)}
              zoomTo={zoomTo} vectorOverlays={hucOverlay} />
            {aois.length > 0 && (
              <ul className="as-cards">
                {aois.map((a) => {
                  const h = hucs[a.id];
                  return (
                    <li key={a.id} className="as-card">
                      <button type="button" className="as-card-main" onClick={() => setZoomTo(asServerAoi(a))}
                        title="Zoom to this area">
                        <span className="as-card-name">{a.name}</span>
                        <span className="as-card-meta">{a.areaKm2.toFixed(1)} km²</span>
                        <span className="hf-hucs">
                          {!h || h.status === 'loading' ? 'Finding HUC8 watersheds…'
                            : h.status === 'failed' ? `HUC8 lookup failed (${h.error})`
                              : h.features.length === 0 ? 'No HUC8 found — is the area in the US?'
                                : h.features.map((f) => (
                                  <span key={String(f.properties?.huc8)} className="hf-huc">
                                    <b>{String(f.properties?.huc8)}</b> {String(f.properties?.name ?? '')}
                                    {' · '}{Number(f.properties?.areasqkm ?? 0).toLocaleString()} km²
                                  </span>
                                ))}
                        </span>
                      </button>
                      <button type="button" className="button-secondary hf-remove" onClick={() => removeAoi(a.id)}>
                        Remove
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {hucOverlay.length > 0 && (
              <p className="hf-muted">
                Dashed outlines are the HUC8 watersheds (USGS Watershed Boundary Dataset). HAND data is
                downloaded for each whole HUC8, then the flood map is clipped to your area.
              </p>
            )}
          </>
        )}

        {step.id === 'hand' && (
          <>
            <AoiMap aois={aois.map(asServerAoi)} drawing={false} drawMode="polygon"
              onDrawComplete={() => undefined} onDrawCancel={() => undefined}
              zoomTo={zoomTo} vectorOverlays={hucOverlay} />
            {aois.filter((a) => hucs[a.id]?.status !== 'done').map((a) => (
              <div key={a.id} className={hucs[a.id]?.status === 'failed' ? 'as-error' : 'hf-muted'} role="status">
                {hucs[a.id]?.status === 'failed'
                  ? <>HUC8 lookup for {a.name} failed ({hucs[a.id]?.error}).{' '}
                    <button type="button" className="button-secondary" onClick={() => lookupHucs(a.id, a.geometry)}>
                      Try again
                    </button></>
                  : `Finding the HUC8 watersheds for ${a.name}…`}
              </div>
            ))}
            {rows.length > 0 && (
              <table className="hf-table">
                <thead>
                  <tr><th>HUC8</th><th>Watershed</th><th>Area</th><th>Used by</th><th>OWP HAND data</th></tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.code}>
                      <td><b className="hf-code">{r.code}</b></td>
                      <td>{r.name}</td>
                      <td>{Math.round(r.areaSqKm).toLocaleString()} km²</td>
                      <td>{r.areas.join(', ')}</td>
                      <td className={r.conus ? 'hf-ok' : 'hf-bad'}>
                        {r.conus ? '✓ Available' : '✗ Outside the conterminous US — no OWP HAND data'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {aois.some((a) => hucs[a.id]?.status === 'done' && conusCodes(a.id).length === 0) && (
              <div className="as-error" role="alert">
                Some areas touch no HUC8 with OWP HAND data. Go back and remove them (HAND-FIM covers the
                conterminous US only).
              </div>
            )}
            <h3 className="hf-h3">Downloaded for each HUC8</h3>
            <ul className="hf-stages">
              <li><b>HAND raster</b> — each cell&apos;s height above the nearest stream (OWP&apos;s terrain product, so no DEM to prepare).</li>
              <li><b>Catchments and reaches</b> — the NWM stream reaches and the land that drains to each.</li>
              <li><b>Synthetic rating curves</b> — water stage for a given discharge on every reach (no Manning&apos;s n to set).</li>
            </ul>
            <p className="hf-muted">
              Fetched once per HUC8 from the OWP FIM data store through fimserve, and reused by later runs
              (can be several GB per HUC8). {rows.length} HUC8{rows.length === 1 ? '' : 's'} for this project.
            </p>
          </>
        )}

        {step.id === 'flow' && (
          <>
            <ul className="hf-cards">
              {aois.map((a) => {
                const c = cards[a.id];
                const problem = coverageProblem(c);
                const est = timestepEstimate(c);
                const isOpen = open === a.id;
                const hucCodes = conusCodes(a.id);
                return (
                  <li key={a.id} className={'hf-card' + (isOpen ? ' is-open' : '')}>
                    <button type="button" className="hf-card-head" onClick={() => setOpen(isOpen ? null : a.id)}
                      aria-expanded={isOpen}>
                      <span aria-hidden="true">{isOpen ? '▼' : '▶'}</span>
                      <b>{a.name}</b>
                      <span className="hf-muted">{hucCodes.length ? `HUC8 ${hucCodes.join(', ')}` : ''}</span>
                      <span className={'hf-status' + (problem ? ' is-bad' : '')}>
                        {problem ? '⚠ check dates' : cardSummary(c)}
                      </span>
                    </button>
                    {isOpen && <CardBody card={c} problem={problem} est={est} onChange={(p) => setCard(a.id, p)} />}
                  </li>
                );
              })}
            </ul>
            {aois.length > 1 && (
              <button type="button" className="button-secondary" onClick={() => {
                const first = cards[aois[0].id];
                setCards(Object.fromEntries(aois.map((a) => [a.id, { ...first, specific: [...first.specific] }])));
              }}>
                Apply the first area&apos;s settings to all
              </button>
            )}
            {!flowOk && <p className="hf-muted">Open the cards marked ⚠ to fix their dates before going on.</p>}
          </>
        )}

        {step.id === 'run' && (
          <>
            <table className="hf-table">
              <thead>
                <tr><th>Area</th><th>HUC8s</th><th>Streamflow</th><th>Flood maps</th></tr>
              </thead>
              <tbody>
                {aois.map((a) => (
                  <tr key={a.id}>
                    <td><b>{a.name}</b><br /><span className="hf-muted">{a.areaKm2.toFixed(1)} km²</span></td>
                    <td>{conusCodes(a.id).join(', ')}</td>
                    <td>{cardSummary(cards[a.id])}</td>
                    <td>{mapCount(cards[a.id]) ?? 'one per forecast hour + overview'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="hf-estimate">
              → {totalMaps} flood map{totalMaps === 1 ? '' : 's'}{someUnknown ? ' plus the forecast hours' : ''} in
              all. Rough time ≈{' '}
              {totalMaps >= 90 ? `${(totalMaps / 60).toFixed(1)} hours` : `${totalMaps} min`} of mapping
              (about 1 min per map, the desktop&apos;s estimate){someUnknown ? ', more for each forecast hour' : ''},
              plus the one-off HAND download.
            </p>

            <h3 className="hf-h3">What Run will do</h3>
            <ol className="hf-stages">
              {RUN_STAGES.map((s, i) => (
                <li key={s.title}>
                  <b>{s.title}.</b> {s.detail}
                  <span className="hf-for-run">
                    {[
                      `${rows.filter((r) => r.conus).length} HUC8(s): ${rows.filter((r) => r.conus).map((r) => r.code).join(', ')}`,
                      [...new Set(aois.map((a) => cardSummary(cards[a.id]).split(' · ')[0]))].join(' + '),
                      `${totalMaps}${someUnknown ? '+' : ''} map(s) across ${aois.length} area(s)`,
                      `${aois.length} area(s), each clipped to its own outline`,
                    ][i]}
                  </span>
                </li>
              ))}
            </ol>

            <h3 className="hf-h3">What you get</h3>
            {aois.map((a) => (
              <details key={a.id} className="hf-outputs" open={aois.length === 1}>
                <summary><b>{a.name}</b></summary>
                <ul>
                  {exampleOutputs(conusCodes(a.id), cards[a.id]).map((f) => <li key={f}><code>{f}</code></li>)}
                </ul>
              </details>
            ))}
            <p className="hf-muted">
              The clipped flood map is shown on the results map and can be downloaded like the other
              models&apos; results.
            </p>
          </>
        )}

        <div className="ns-nav">
          {idx > 0 ? (
            <button type="button" className="button-secondary" onClick={() => goTo(idx - 1)}>← Back</button>
          ) : <Link to="/new" className="button-secondary hf-back">← Back to FIMsim</Link>}
          <div className="ns-nav-right">
            {idx < STEPS.length - 1 ? (
              <button type="button" className="button-primary" disabled={!canNext} onClick={() => goTo(idx + 1)}>
                Next →
              </button>
            ) : (
              <button type="button" className="button-primary" disabled
                title="Preview: running HAND-FIM on the portal comes in the next release">
                Generate flood map (coming soon)
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function CardBody({ card, problem, est, onChange }: {
  card: HandCard;
  problem: string | null;
  est: { steps: number; text: string } | null;
  onChange: (patch: Partial<HandCard>) => void;
}) {
  const [specificInput, setSpecificInput] = useState('2020-05-21T00:00');
  const ana = card.source === 'analysis_assim';
  return (
    <div className="hf-card-body">
      <fieldset className="hf-row">
        <legend>Streamflow record</legend>
        {(Object.keys(SOURCE_LABELS) as HandSource[]).map((s) => (
          <label key={s} className="hf-radio">
            <input type="radio" checked={card.source === s}
              onChange={() => onChange({ source: s, ...(s === 'analysis_assim' ? { perTimestep: true } : {}) })} />
            {SOURCE_LABELS[s]}
          </label>
        ))}
      </fieldset>
      {ana && (
        <p className="hf-muted">
          Analysis &amp; Assimilation is NOAA&apos;s hourly assimilated estimate of the flow at each hour,
          from 2018-09-17 up to about now. One NOAA file (about 11 MB) is downloaded for every hour mapped.
        </p>
      )}

      {card.source !== 'forecast' ? (
        <>
          <label className="hf-row">
            <span>Simulation period</span>
            <select value={card.period} onChange={(e) => onChange({ period: e.target.value as HandCard['period'] })}>
              <option value="range">Duration (start → end date)</option>
              <option value="specific">Specific time(s)</option>
            </select>
          </label>
          {card.period === 'range' ? (
            <>
              <div className="hf-row">
                <label>Start (UTC) <input type="datetime-local" value={card.start}
                  onChange={(e) => onChange({ start: e.target.value })} /></label>
                <label>End (UTC) <input type="datetime-local" value={card.end}
                  onChange={(e) => onChange({ end: e.target.value })} /></label>
              </div>
              <p className="hf-muted">
                {ana
                  ? '★ One flood map per timestep; the overview is the maximum extent across them (Analysis & Assimilation has no whole-period aggregate).'
                  : '★ The map shows the maximum flood extent reached during this period (NWM discharge aggregated to its peak per reach).'}
              </p>
              <div className="hf-row">
                <label className="hf-radio">
                  <input type="checkbox" checked={card.perTimestep} disabled={ana}
                    onChange={(e) => onChange({ perTimestep: e.target.checked })} />
                  Also save one flood map per timestep
                </label>
                <label>every{' '}
                  <select value={card.stepHours} disabled={!card.perTimestep}
                    onChange={(e) => onChange({ stepHours: Number(e.target.value) })}>
                    {STEP_HOURS.map((h) => <option key={h} value={h}>{h} h</option>)}
                  </select>
                </label>
              </div>
              {est && <p className="hf-estimate">→ {est.text}</p>}
            </>
          ) : (
            <>
              <div className="hf-row">
                <label>Date / time (UTC, hourly){' '}
                  <input type="datetime-local" value={specificInput} onChange={(e) => setSpecificInput(e.target.value)} />
                </label>
                <button type="button" className="button-secondary" onClick={() => {
                  const t = snapToHour(specificInput);
                  if (t && !card.specific.includes(t)) onChange({ specific: [...card.specific, t].sort() });
                }}>Add</button>
              </div>
              <ul className="hf-times">
                {card.specific.map((t) => (
                  <li key={t}>{t}{' '}
                    <button type="button" className="hf-x" aria-label={`Remove ${t}`}
                      onClick={() => onChange({ specific: card.specific.filter((x) => x !== t) })}>×</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      ) : (
        <>
          <label className="hf-row"><span>Forecast range</span>
            <select value={card.forecastRange} onChange={(e) => onChange({ forecastRange: e.target.value as ForecastRange })}>
              <option value="shortrange">Short range (18 h)</option>
              <option value="mediumrange">Medium range (10 days)</option>
              <option value="longrange">Long range (30 days)</option>
            </select>
          </label>
          <label className="hf-radio">
            <input type="checkbox" checked={card.forecastLatest}
              onChange={(e) => onChange({ forecastLatest: e.target.checked })} />
            Use the latest available run
          </label>
          {!card.forecastLatest && (
            <div className="hf-row">
              <label>Forecast date <input type="date" value={card.forecastDate}
                onChange={(e) => onChange({ forecastDate: e.target.value })} /></label>
              <label>Hour (UTC){' '}
                <select value={card.forecastHour} onChange={(e) => onChange({ forecastHour: Number(e.target.value) })}>
                  {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}</option>)}
                </select>
              </label>
            </div>
          )}
          <label className="hf-row"><span>Aggregation (medium / long range only)</span>
            <select value={card.forecastAgg} disabled={card.forecastRange === 'shortrange'}
              onChange={(e) => onChange({ forecastAgg: e.target.value as ForecastAgg })}>
              <option value="maximum">maximum</option>
              <option value="median">median</option>
              <option value="minimum">minimum</option>
            </select>
          </label>
        </>
      )}
      {problem && <div className="as-error" role="alert">{problem}</div>}
    </div>
  );
}
