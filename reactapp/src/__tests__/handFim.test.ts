import { describe, expect, it } from 'vitest';
import type { Feature, Polygon } from 'geojson';
import {
  bboxPolygon, cardReady, cardSummary, coverageProblem, defaultCard, exampleOutputs, huc8QueryBody,
  hucRows, inConus, isValidPolygon, mapCount, snapToHour, timestepEstimate, wbdFeatures,
  type HandCard,
} from '../handFim';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const card = (over: Partial<HandCard> = {}): HandCard => ({ ...defaultCard(), ...over });

describe('coverageProblem (desktop validate_discharge_window)', () => {
  it('accepts the default retrospective range', () => {
    expect(coverageProblem(card(), NOW)).toBeNull();
  });

  it('rejects a retrospective date after the record, suggesting the decade slip', () => {
    const msg = coverageProblem(card({ start: '2030-05-20T00:00', end: '2030-05-22T00:00' }), NOW);
    expect(msg).toMatch(/not available for 2030-05-22/);
    expect(msg).toMatch(/in the future/);
    expect(msg).toMatch(/Did you mean 2020-05-22/);
  });

  it('points a post-2023 past date at A&A / Forecast', () => {
    const msg = coverageProblem(card({ start: '2024-06-01T00:00', end: '2024-06-02T00:00' }), NOW);
    expect(msg).toMatch(/switch the source/);
  });

  it('accepts the last retrospective day', () => {
    expect(coverageProblem(card({ start: '2023-01-30T00:00', end: '2023-01-31T23:00' }), NOW)).toBeNull();
  });

  it('rejects an end before the start', () => {
    expect(coverageProblem(card({ end: '2020-05-19T00:00' }), NOW)).toMatch(/after the start/);
  });

  it('A&A: before 2018-09-17 and future times are refused', () => {
    expect(coverageProblem(card({ source: 'analysis_assim', start: '2018-01-01T00:00', end: '2018-01-02T00:00' }), NOW))
      .toMatch(/starts 2018-09-17/);
    expect(coverageProblem(card({ source: 'analysis_assim', start: '2026-12-17T00:00', end: '2026-12-20T00:00' }), NOW))
      .toMatch(/in the future/);
    expect(coverageProblem(card({ source: 'analysis_assim', start: '2024-06-01T00:00', end: '2024-06-02T00:00' }), NOW))
      .toBeNull();
  });

  it('specific times need at least one entry and are range-checked', () => {
    expect(coverageProblem(card({ period: 'specific' }), NOW)).toMatch(/at least one/);
    expect(coverageProblem(card({ period: 'specific', specific: ['1970-01-01 00:00:00'] }), NOW))
      .toMatch(/not available for 1970-01-01/);
  });

  it('forecast: latest run always ok; archive start and 30-day horizon enforced', () => {
    expect(coverageProblem(card({ source: 'forecast' }), NOW)).toBeNull();
    const manual = { source: 'forecast' as const, forecastLatest: false };
    expect(coverageProblem(card({ ...manual, forecastDate: '2017-01-01' }), NOW)).toMatch(/archive/);
    expect(coverageProblem(card({ ...manual, forecastDate: '2027-03-01' }), NOW)).toMatch(/30 days ahead/);
    expect(coverageProblem(card({ ...manual, forecastDate: '2024-06-01' }), NOW)).toBeNull();
  });
});

describe('helpers', () => {
  it('snapToHour gives fimserve\'s exact format', () => {
    expect(snapToHour('2016-10-09T15:45')).toBe('2016-10-09 15:00:00');
    expect(snapToHour('nope')).toBeNull();
  });

  it('timestepEstimate counts maps like the desktop', () => {
    expect(timestepEstimate(card())?.steps).toBe(9);           // 48 h every 6 h → 9
    expect(timestepEstimate(card({ perTimestep: false }))).toBeNull();
    expect(timestepEstimate(card({ stepHours: 1, end: '2020-05-25T00:00' }))?.text).toMatch(/hours/);
  });

  it('cardSummary names the record', () => {
    expect(cardSummary(card())).toMatch(/^Retrospective/);
    expect(cardSummary(card({ source: 'forecast' }))).toBe('Forecast · mediumrange · latest run');
  });

  it('huc8QueryBody asks WBD for an intersect in WGS84 GeoJSON, rounded', () => {
    const body = huc8QueryBody({ type: 'Polygon', coordinates: [[[0.123456789, 0], [1, 0], [1, 1], [0.123456789, 0]]] });
    expect(body.get('spatialRel')).toBe('esriSpatialRelIntersects');
    expect(body.get('f')).toBe('geojson');
    const rings = JSON.parse(body.get('geometry')!).rings;
    expect(rings).toHaveLength(1);
    expect(rings[0][0][0]).toBe(0.123457);
  });

  it('wbdFeatures surfaces ArcGIS errors sent with HTTP 200', () => {
    expect(() => wbdFeatures({ error: { code: 400, message: 'Invalid geometry' } })).toThrow('Invalid geometry');
    expect(() => wbdFeatures({})).toThrow(/unexpected/);
    expect(wbdFeatures({ type: 'FeatureCollection', features: [] })).toEqual([]);
  });

  it('isValidPolygon rejects shapes that would crash the area math', () => {
    expect(isValidPolygon({ type: 'Polygon', coordinates: [] })).toBe(false);
    expect(isValidPolygon({ type: 'Polygon', coordinates: [[[0, 0], [1, 0]]] })).toBe(false);
    expect(isValidPolygon({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], ['a', 0]]] })).toBe(false);
    expect(isValidPolygon({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 91], [0, 0]]] })).toBe(false);
    expect(isValidPolygon({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] })).toBe(true);
  });

  it('bboxPolygon frames polygons and multipolygons, null when empty', () => {
    const sq = (x: number): Polygon => ({ type: 'Polygon', coordinates: [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 0]]] });
    const box = bboxPolygon([
      { type: 'Feature', properties: {}, geometry: sq(0) },
      { type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: [sq(5).coordinates] } },
    ]);
    expect(box?.coordinates[0][2]).toEqual([6, 1]);
    expect(bboxPolygon([])).toBeNull();
  });
});

const huc = (code: string, name = 'W', areasqkm = 100): Feature => ({
  type: 'Feature', geometry: null as unknown as Polygon, properties: { huc8: code, name, areasqkm },
});

describe('five-step helpers', () => {
  it('inConus: regions 01-18 only, and only 8-digit codes', () => {
    expect(inConus('03020201')).toBe(true);
    expect(inConus('18010101')).toBe(true);
    expect(inConus('19020101')).toBe(false);   // Alaska
    expect(inConus('20010000')).toBe(false);   // Hawaii
    expect(inConus('0302020')).toBe(false);
  });

  it('hucRows: one row per HUC8, listing every area that touches it, sorted', () => {
    const rows = hucRows([
      { name: 'A', features: [huc('03020202'), huc('03020201', 'Upper Neuse', 6271)] },
      { name: 'B', features: [huc('03020201', 'Upper Neuse', 6271)] },
    ]);
    expect(rows.map((r) => r.code)).toEqual(['03020201', '03020202']);
    expect(rows[0]).toMatchObject({ name: 'Upper Neuse', areaSqKm: 6271, areas: ['A', 'B'], conus: true });
  });

  it('mapCount: counts the overview, as fimcore generate_fim_mode builds it', () => {
    // 2020-05-20 00:00 to 05-22 00:00 every 6 h = 9 timesteps, plus the max overview
    expect(mapCount(card())).toBe(10);
    expect(mapCount(card({ perTimestep: false }))).toBe(1);
    // one specific time IS the map; two or more get a FloodMaps series + overview
    expect(mapCount(card({ period: 'specific', specific: ['2020-05-21 00:00:00'] }))).toBe(1);
    expect(mapCount(card({ period: 'specific', specific: ['2020-05-21 00:00:00', '2020-05-21 06:00:00'] }))).toBe(3);
    // short range: 18 forecast hours + overview; medium/long only known at run time
    expect(mapCount(card({ source: 'forecast', forecastRange: 'shortrange' }))).toBe(19);
    expect(mapCount(card({ source: 'forecast', forecastRange: 'mediumrange' }))).toBeNull();
  });

  it('exampleOutputs: one map, no series -> mosaic + clipped, no FloodMaps', () => {
    const out = exampleOutputs(['03020201', '03020202'], card({ perTimestep: false }));
    expect(out.some((f) => f.startsWith('mosaicked_allhuc_extent.tif'))).toBe(true);
    expect(out.some((f) => f.startsWith('clipped_extent_FIM.tif'))).toBe(true);
    expect(out.some((f) => f.startsWith('FloodMaps/'))).toBe(false);
  });

  it('exampleOutputs: a series -> FloodMaps/FIM_<slug>.tif + index, max overview, no mosaic', () => {
    const out = exampleOutputs(['03020201', '03020202'], card());
    expect(out.some((f) => f.startsWith('mosaicked_allhuc_extent.tif'))).toBe(false);
    expect(out.some((f) => f.startsWith('FloodMaps/FIM_2020-05-20_0000.tif'))).toBe(true);
    expect(out.some((f) => f.startsWith('FloodMaps/index.csv'))).toBe(true);

    const ana = exampleOutputs(['03020201'], card({ source: 'analysis_assim', start: '2024-06-01T05:00', end: '2024-06-02T05:00' }));
    expect(ana.some((f) => f.startsWith('FloodMaps/FIM_2024-06-01_0500_AnA.tif'))).toBe(true);

    const fc = exampleOutputs(['03020201'], card({ source: 'forecast' }));
    expect(fc.some((f) => f.startsWith('FloodMaps/FIM_<forecast hour>.tif'))).toBe(true);
  });

  it('cardReady: false on bad dates or no specific times', () => {
    expect(cardReady(card(), NOW)).toBe(true);
    expect(cardReady(card({ end: '2020-05-19T00:00' }), NOW)).toBe(false);
    expect(cardReady(card({ period: 'specific', specific: [] }), NOW)).toBe(false);
  });
});
