// reactapp/src/handFim.ts
// OWP HAND-FIM (FIMserv) preview — the pure rules behind the preview wizard,
// mirrored from the desktop app (sdmlua/FIMsim core/FIMserv_api.py and
// gui/mode_fimserv.py, desktop 1.2.3). Nothing here talks to the portal: the
// preview runs in the browser only. When the real HAND-FIM job lands, the
// server must apply the same date rules (fimcore validate_discharge_window).
import type { Feature, Polygon, MultiPolygon, Position } from 'geojson';

export type HandSource = 'retrospective' | 'analysis_assim' | 'forecast';
export type HandPeriod = 'range' | 'specific';
export type ForecastRange = 'shortrange' | 'mediumrange' | 'longrange';
export type ForecastAgg = 'maximum' | 'median' | 'minimum';

/** One AOI's streamflow choices — the desktop's per-AOI streamflow card. */
export interface HandCard {
  source: HandSource;
  period: HandPeriod;
  start: string;          // 'YYYY-MM-DDTHH:MM' (UTC), from <input type=datetime-local>
  end: string;
  specific: string[];     // 'YYYY-MM-DD HH:00:00' — what fimserve accepts
  perTimestep: boolean;   // also save one flood map per timestep
  stepHours: number;
  forecastRange: ForecastRange;
  forecastLatest: boolean;
  forecastDate: string;   // 'YYYY-MM-DD'
  forecastHour: number;
  forecastAgg: ForecastAgg;
}

// NWM coverage — same bounds as the desktop (and fimcore's bdy.py).
export const RETRO_START = '1979-02-01';
export const RETRO_END = '2023-01-31';
export const ANA_START = '2018-09-17';
export const FORECAST_ARCHIVE_START = '2018-09-17';
export const FORECAST_MAX_AHEAD_DAYS = 30;

export const SOURCE_LABELS: Record<HandSource, string> = {
  retrospective: 'Retrospective (1979-02-01 → 2023-01-31)',
  analysis_assim: 'Analysis & Assimilation (2018-09-17 → today)',
  forecast: 'Forecast (2018-09-17 onward, up to 30 days ahead)',
};

export const STEP_HOURS = [1, 3, 6, 12, 24] as const;

export function defaultCard(): HandCard {
  return {
    source: 'retrospective',
    period: 'range',
    start: '2020-05-20T00:00',
    end: '2020-05-22T00:00',
    specific: [],
    perTimestep: true,
    stepHours: 6,
    forecastRange: 'mediumrange',
    forecastLatest: true,
    forecastDate: '2024-06-01',
    forecastHour: 0,
    forecastAgg: 'maximum',
  };
}

/** Parse a UTC date/time string ('YYYY-MM-DD', 'YYYY-MM-DDTHH:MM', or with a
 *  space) into epoch ms; NaN when unparseable. */
export function utcMs(value: string): number {
  const v = value.trim().replace(' ', 'T');
  if (!v) return NaN;
  return Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(v) ? v : (v.length <= 10 ? `${v}T00:00Z` : `${v}Z`));
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The times a card asks for: the two ends of a range, or the specific list. */
function wantedTimes(card: HandCard): number[] {
  const raw = card.period === 'specific' ? card.specific : [card.start, card.end];
  return raw.map(utcMs).filter((t) => !Number.isNaN(t));
}

/** Why the card's dates have no NWM data — or null when they are fine.
 *  Port of the desktop's validate_discharge_window (same wording). */
export function coverageProblem(card: HandCard, nowMs: number = Date.now()): string | null {
  if (card.source === 'forecast') {
    if (card.forecastLatest) return null;
    const f = utcMs(card.forecastDate);
    if (Number.isNaN(f)) return 'Pick a forecast date.';
    if (f < utcMs(FORECAST_ARCHIVE_START)) {
      return `NWM forecast data is not available for ${day(f)}. The forecast archive `
        + `starts ${FORECAST_ARCHIVE_START}. For earlier dates choose Retrospective `
        + `(${RETRO_START} to ${RETRO_END}).`;
    }
    const horizon = nowMs + FORECAST_MAX_AHEAD_DAYS * 86400e3;
    if (f > horizon) {
      return `NWM forecast data is not available for ${day(f)}: forecasts only reach `
        + `about ${FORECAST_MAX_AHEAD_DAYS} days ahead (to ${day(horizon)}).`;
    }
    return null;
  }

  if (card.period === 'range') {
    const [s, e] = [utcMs(card.start), utcMs(card.end)];
    if (Number.isNaN(s) || Number.isNaN(e)) return 'Pick a start and an end date.';
    if (e <= s) return 'The end must be after the start.';
  } else if (card.specific.length === 0) {
    return 'Add at least one date/time.';
  }
  const wanted = wantedTimes(card);
  const lo = Math.min(...wanted);
  const hi = Math.max(...wanted);

  if (card.source === 'analysis_assim') {
    if (lo < utcMs(ANA_START)) {
      return `NWM Analysis & Assimilation data is not available for ${day(lo)}. `
        + `It starts ${ANA_START}. For earlier dates choose Retrospective `
        + `(${RETRO_START} to ${RETRO_END}).`;
    }
    if (hi > nowMs) {
      return `${day(hi)} is in the future — Analysis & Assimilation only covers the `
        + 'past (up to about the present hour). For what is still to come choose Forecast.';
    }
    return null;
  }

  // retrospective
  const retroEnd = utcMs(RETRO_END) + 86400e3 - 1;   // the whole last day
  if (hi > retroEnd || lo < utcMs(RETRO_START)) {
    const bad = hi > retroEnd ? hi : lo;
    let hint = '';
    if (bad > retroEnd) {
      hint = bad > nowMs
        ? ` ${day(bad)} is in the future — the retrospective record only covers the past.`
        : ` For dates after ${RETRO_END} switch the source to Analysis & Assimilation or Forecast.`;
      const d = new Date(bad);
      d.setUTCFullYear(d.getUTCFullYear() - 10);   // common slip: typed 203x for 202x
      if (d.getTime() >= utcMs(RETRO_START) && d.getTime() <= retroEnd) {
        hint += ` (Did you mean ${day(d.getTime())}?)`;
      }
    }
    return `NWM retrospective data is not available for ${day(bad)}. `
      + `Coverage is ${RETRO_START} to ${RETRO_END}.${hint}`;
  }
  return null;
}

/** Snap a datetime-local value to the top of the hour in fimserve's format
 *  ('YYYY-MM-DD HH:00:00'). NWM is hourly: 00:15 has no timestep and gives a
 *  blank flood map; fimserve accepts only '%Y-%m-%d' or '%Y-%m-%d %H:%M:%S'. */
export function snapToHour(value: string): string | null {
  const t = utcMs(value);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString().slice(0, 13).replace('T', ' ') + ':00:00';
}

/** Number of per-timestep maps a range makes, and the desktop's rough time
 *  estimate (~1 min per timestep, measured on a 2-HUC8 AOI). */
export function timestepEstimate(card: HandCard): { steps: number; text: string } | null {
  if (card.source === 'forecast' || card.period !== 'range' || !card.perTimestep) return null;
  const secs = (utcMs(card.end) - utcMs(card.start)) / 1000;
  if (!(secs > 0)) return null;
  const steps = Math.floor(secs / 3600 / card.stepHours) + 1;
  const mins = steps;
  const time = mins >= 90 ? `${(mins / 60).toFixed(1)} hours` : `${mins} min`;
  return {
    steps,
    text: `${steps} timestep map(s). Rough estimate ≈ ${time} in total, plus the one-off `
      + 'HAND download. A longer interval cuts this down.',
  };
}

/** One-line summary for a card header. */
export function cardSummary(card: HandCard): string {
  if (card.source === 'forecast') {
    const when = card.forecastLatest ? 'latest run'
      : `${card.forecastDate} ${String(card.forecastHour).padStart(2, '0')}Z`;
    return `Forecast · ${card.forecastRange} · ${when}`;
  }
  const src = card.source === 'retrospective' ? 'Retrospective' : 'Analysis & Assimilation';
  if (card.period === 'specific') return `${src} · ${card.specific.length} time(s)`;
  return `${src} · ${card.start.replace('T', ' ')} → ${card.end.replace('T', ' ')}`;
}

/** USGS Watershed Boundary Dataset — the HUC8 layer (public, CORS-open). */
export const WBD_HUC8_URL = 'https://hydro.nationalmap.gov/arcgis/rest/services/wbd/MapServer/4/query';

/** Form body for the HUC8s an AOI touches — what the desktop resolves with
 *  fimserve.getIntersectedHUC8ID. POSTed (a real AOI can have thousands of
 *  vertices, too long for a URL); coordinates rounded to ~0.1 m. Simplified
 *  outlines, WGS84 GeoJSON. */
export function huc8QueryBody(geom: Polygon | MultiPolygon): URLSearchParams {
  const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
  const rings = (geom.type === 'Polygon' ? geom.coordinates : geom.coordinates.flat())
    .map((ring) => ring.map((p) => [r6(p[0]), r6(p[1])]));
  return new URLSearchParams({
    geometry: JSON.stringify({ rings, spatialReference: { wkid: 4326 } }),
    geometryType: 'esriGeometryPolygon',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: 'huc8,name,areasqkm,states',
    returnGeometry: 'true',
    outSR: '4326',
    maxAllowableOffset: '0.002',
    f: 'geojson',
  });
}

/** The features of a WBD answer. ArcGIS reports many failures as HTTP 200
 *  with {"error": {...}} — surface those instead of "no HUC8 found". */
export function wbdFeatures(body: unknown): Feature[] {
  const b = body as { error?: { message?: string }; features?: unknown };
  if (b && typeof b === 'object' && b.error) {
    throw new Error(b.error.message || 'USGS returned an error');
  }
  if (!b || !Array.isArray(b.features)) throw new Error('unexpected answer from USGS');
  return b.features as Feature[];
}

/** A Polygon whose rings are closed-able lists (4+) of finite WGS84 pairs —
 *  anything else would crash the area/bounds math. */
export function isValidPolygon(g: unknown): g is Polygon {
  const p = g as Polygon;
  return !!p && p.type === 'Polygon' && Array.isArray(p.coordinates) && p.coordinates.length > 0
    && p.coordinates.every((ring) => Array.isArray(ring) && ring.length >= 4 && ring.every((pt) =>
      Array.isArray(pt) && pt.length >= 2
      && Number.isFinite(pt[0]) && Math.abs(pt[0]) <= 180
      && Number.isFinite(pt[1]) && Math.abs(pt[1]) <= 90));
}

/** The desktop's run, stage by stage (gui/mode_fimserv.py _fim_start_card). */
export const RUN_STAGES = [
  { title: 'Download HAND data', detail: 'OWP HAND rasters and rating curves for each HUC8 (one-off, cached; can be several GB per HUC8).' },
  { title: 'Get NWM discharge', detail: 'Streamflow for every reach in the HUC8 from the record chosen above.' },
  { title: 'Generate the flood map', detail: 'fimserve runs OWP inundation mapping: flood extent (and depth) per HUC8.' },
  { title: 'Mosaic and clip to the AOI', detail: 'HUC8 maps are merged and clipped back to your study area.' },
] as const;

/** The bounding box (as a Polygon) around polygon features — for zooming the
 *  map out to the HUC8s. null when there is nothing to frame. */
export function bboxPolygon(features: Feature[]): Polygon | null {
  // plain loops: spreading every HUC vertex into Math.min can overflow the stack
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  const visit = (rings: Position[][]) => {
    for (const ring of rings) {
      for (const [x, y] of ring) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  };
  for (const f of features) {
    const g = f.geometry;
    if (g?.type === 'Polygon') visit(g.coordinates);
    else if (g?.type === 'MultiPolygon') g.coordinates.forEach(visit);
  }
  if (!Number.isFinite(x0)) return null;
  return { type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] };
}

/** HUC2 regions 01–18 are the conterminous US, which is what OWP HAND data
 *  covers; Alaska (19), Hawaii (20), the Caribbean (21) and the Pacific
 *  islands (22) are outside it. */
export function inConus(huc8: string): boolean {
  if (!/^\d{8}$/.test(huc8)) return false;
  const region = Number(huc8.slice(0, 2));
  return region >= 1 && region <= 18;
}

export interface HucRow {
  code: string;
  name: string;
  areaSqKm: number;
  /** names of the study areas that touch this HUC8 */
  areas: string[];
  conus: boolean;
}

/** One row per distinct HUC8 across the study areas, sorted by code. HAND data
 *  is downloaded once per HUC8 even when several areas share it. */
export function hucRows(areas: { name: string; features: Feature[] }[]): HucRow[] {
  const rows = new Map<string, HucRow>();
  for (const a of areas) {
    for (const f of a.features) {
      const code = String(f.properties?.huc8 ?? '');
      if (!code) continue;
      const row = rows.get(code) ?? {
        code, name: String(f.properties?.name ?? ''), areaSqKm: Number(f.properties?.areasqkm ?? 0),
        areas: [], conus: inConus(code),
      };
      if (!row.areas.includes(a.name)) row.areas.push(a.name);
      rows.set(code, row);
    }
  }
  return [...rows.values()].sort((x, y) => x.code.localeCompare(y.code));
}

/** NWM short range is hourly out to 18 h (fimcore FIMserv_api.py notes 18
 *  forecast-hour maps). Medium and long range depend on the forecast run. */
const SHORT_RANGE_HOURS = 18;

/** Whether a card yields a FloodMaps/ series (one map per timestep) plus a
 *  maximum-extent overview, as fimcore's generate_fim_mode builds it. */
export function hasTimesteps(card: HandCard): boolean {
  if (card.source === 'forecast') return true;
  if (card.period === 'specific') return card.specific.length >= 2;
  return timestepEstimate(card) !== null;
}

/** Flood maps one card produces for its area, counting the overview map;
 *  null when it is only known at run time (medium / long range forecasts:
 *  one per forecast hour). */
export function mapCount(card: HandCard): number | null {
  if (card.source === 'forecast') {
    return card.forecastRange === 'shortrange' ? SHORT_RANGE_HOURS + 1 : null;
  }
  if (card.period === 'specific') {
    const n = card.specific.length;
    return n >= 2 ? n + 1 : n;
  }
  const est = timestepEstimate(card);
  return 1 + (est ? est.steps : 0);
}

/** fimcore's per-timestep slug: 2020-05-20_0000 (FIMserv_api._stamp_to_slug). */
function slug(ms: number): string {
  const d = new Date(ms).toISOString();
  return `${d.slice(0, 10)}_${d.slice(11, 13)}${d.slice(14, 16)}`;
}

/** Example output files of one area's run, named as fimcore's FIMserv_api
 *  writes them (extent family; depth rasters are optional). */
export function exampleOutputs(hucs: string[], card: HandCard): string[] {
  const out = hucs.map((h) => `output/flood_${h}/${h}_inundation/  (fimserve's working rasters for HUC8 ${h})`);
  const series = hasTimesteps(card);
  // with a timestep series the overview is the cell-wise maximum, not a mosaic
  if (hucs.length > 1 && !series) out.push('mosaicked_allhuc_extent.tif  (all HUC8s merged)');
  out.push(series
    ? 'clipped_extent_FIM.tif  (overview: the maximum flood extent, clipped to your area)'
    : 'clipped_extent_FIM.tif  (the flood map, clipped to your area)');
  if (series) {
    if (card.source === 'forecast') {
      out.push('FloodMaps/FIM_<forecast hour>.tif  (one per forecast hour)');
    } else {
      const first = utcMs(card.period === 'specific' ? card.specific[0] : card.start);
      const suffix = card.source === 'analysis_assim' ? '_AnA' : '';
      if (!Number.isNaN(first)) out.push(`FloodMaps/FIM_${slug(first)}${suffix}.tif  (one per timestep)`);
    }
    out.push('FloodMaps/index.csv  (time, file and flooded km² for every timestep)');
  }
  return out;
}

/** Whether a card is complete enough to run (coverageProblem also catches
 *  an empty list of specific times). */
export function cardReady(card: HandCard, nowMs: number = Date.now()): boolean {
  return coverageProblem(card, nowMs) === null;
}
