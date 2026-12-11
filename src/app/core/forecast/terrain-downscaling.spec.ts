import { describe, expect, it } from 'vitest';
import { TERRAIN_MODE_CODE } from '../rendering/scalar-field.layer';
import { FORECAST_LAYERS, LEVEL_KM, forecastLayerById, resolveLayer } from './forecast-layers';
import { FORECAST_MODELS } from './forecast-models';
import { sampleTile } from './terrain-tiles';
import { decodeTerrainPixel, nearestModelKm } from './terrain.service';

describe('250 m downscaling registry', () => {
  it('gives every near-surface layer that the terrain affects a downscaling mode the shader knows', () => {
    const modes = Object.fromEntries(FORECAST_LAYERS.map(l => [l.id, l.terrain]));
    expect(modes).toMatchObject({
      temp: 'temperature', tmin24: 'temperature', tmax24: 'temperature', feels: 'temperature', dew: 'dewpoint', humidity: 'humidity', wind: 'wind', gust: 'wind',
      raintot: 'rain',
    });
    expect(modes['tcwv']).toBeNull();
    for (const l of FORECAST_LAYERS) if (l.terrain) expect(TERRAIN_MODE_CODE[l.terrain]).toBeGreaterThan(0);
    expect(new Set(Object.values(TERRAIN_MODE_CODE)).size).toBe(Object.keys(TERRAIN_MODE_CODE).length);
  });

  it('marks pressure-level layers with their height, so ground above the level can be shown as underground', () => {
    const t850 = resolveLayer(forecastLayerById('temp')!, 850);
    expect(t850.levelHeightM).toBe(LEVEL_KM[850] * 1000);
    expect(t850.terrain).toBeNull();
    expect(forecastLayerById('temp')!.levelHeightM).toBeUndefined();
  });

  it('matches every model to the model-ground terrain closest to its native grid', () => {
    const available = [9, 10, 13, 15, 28, 55];
    expect(nearestModelKm(available, 9)).toBe(9);
    expect(nearestModelKm(available, 25)).toBe(28);
    expect(nearestModelKm(available, 70)).toBe(55);
    for (const m of FORECAST_MODELS) expect(available).toContain(nearestModelKm(available, m.groundKm));
  });

  it('draws every model against a ground of the size of its published picture, which the terrain has an image for', () => {
    // pipeline/build_terrain.py writes these (MODEL_KMS); the published terrain/index.json lists the same four
    const published = [9, 10, 13, 28];
    const ground = Object.fromEntries(FORECAST_MODELS.map(m => [m.id, nearestModelKm(published, m.groundKm)]));
    expect(ground).toEqual({
      blend: 9,
      ecmwf_ifs: 9,
      ukmo: 10,
      gfs: 28,
      aifs: 28,
      icon: 28,
    });
    for (const m of FORECAST_MODELS) expect(m.groundKm).toBeGreaterThanOrEqual(m.gridKm);  // a picture is never finer than its model
  });

  it('decodes 250 m terrain RGBA pixels with elevation, land fraction, and WorldCover class', () => {
    expect(decodeTerrainPixel(0, 0, 0, 0, 4000)).toEqual({ z: 0, land: 0 });
    const mid = decodeTerrainPixel(128, 0, 255, 0, 4000);
    expect(mid.z).toBeCloseTo(2000.03, 1);
    expect(mid.land).toBe(1);

    const n = 450;
    const rgba = new Uint8ClampedArray(n * n * 4);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const z = x >= n / 2 ? 1200 : 0;
        const q = Math.round((z / 4000) * 65535);
        const o = (y * n + x) * 4;
        rgba[o] = q >> 8;
        rgba[o + 1] = q & 255;
        rgba[o + 2] = x >= n / 2 ? 255 : 0;
        rgba[o + 3] = x >= n / 2 ? 10 : 0;
      }
    }
    const sea = sampleTile(rgba, n, 0.5, 0.25, 4000);
    expect(sea.z).toBe(0);
    expect(sea.land).toBe(0);
    const peak = sampleTile(rgba, n, 0.5, 0.75, 4000);
    expect(peak.z).toBeCloseTo(1200, 1);
    expect(peak.land).toBe(1);
    expect(peak.lulc).toBe(10);
  });
});
