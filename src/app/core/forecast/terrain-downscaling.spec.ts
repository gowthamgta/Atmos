import { describe, expect, it } from 'vitest';
import { TERRAIN_MODE_CODE } from '../rendering/scalar-field.layer';
import { FORECAST_LAYERS, LEVEL_KM, forecastLayerById, resolveLayer } from './forecast-layers';
import { FORECAST_MODELS } from './forecast-models';
import {
  clampGlobalOceanElevation,
  decodeTerrariumElev,
  nearestModelKm,
  sampleTerrariumGlobalTile,
} from './terrain.service';

describe('90 m downscaling registry', () => {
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
    expect(ground).toEqual({ global: 28 });
    for (const m of FORECAST_MODELS) expect(m.groundKm).toBeGreaterThanOrEqual(m.gridKm);  // a picture is never finer than its model
  });

  it('decodes Mapzen Terrarium RGB elevation accurately across sea level, basins, and summits', () => {
    expect(decodeTerrariumElev(128, 0, 0)).toBe(0);
    expect(decodeTerrariumElev(162, 144, 0)).toBe(8848);
    expect(decodeTerrariumElev(126, 112, 0)).toBe(-400);
    expect(decodeTerrariumElev(135, 208, 128)).toBeCloseTo(2000.5, 4);
  });

  it('clamps open-ocean bathymetry to sea level while keeping inland basins and small islands', () => {
    expect(clampGlobalOceanElevation(-4200, 0.05)).toBe(0);
    expect(clampGlobalOceanElevation(-400, 0.9)).toBe(-400);
    expect(clampGlobalOceanElevation(45, 0)).toBe(45);
  });

  it('samples bilinear elevation, land fraction, and metric slope from a Terrarium tile', () => {
    const rgba = new Uint8ClampedArray(256 * 256 * 4);
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        // West half: sea floor (-1200 m); East half: rising eastward slope (0..2550 m)
        const elev = x < 128 ? -1200 : (x - 128) * 20;
        const v = elev + 32768;
        const o = (y * 256 + x) * 4;
        rgba[o] = Math.floor(v / 256);
        rgba[o + 1] = Math.floor(v % 256);
        rgba[o + 2] = 0;
        rgba[o + 3] = 255;
      }
    }

    // Open sea: bathymetry clamped to 0 m and land fraction 0
    const sea = sampleTerrariumGlobalTile(rgba, 0.25, 0.5, 10, 0.0, 8);
    expect(sea.z).toBe(0);
    expect(sea.land).toBe(0);
    expect(sea.slope).toEqual([0, 0]);

    // Oceanic island peak resolved even where coarse 0.1° mask is 0
    const island = sampleTerrariumGlobalTile(rgba, 0.75, 0.5, 10, 0.0, 8);
    expect(island.z).toBeGreaterThan(1000);
    expect(island.land).toBe(1);
    expect(island.slope[0]).toBeGreaterThan(0);

    // Below-sea-level inland basin retains its negative elevation
    const basin = sampleTerrariumGlobalTile(rgba, 0.25, 0.5, 31, 0.95, 8);
    expect(basin.z).toBe(-1200);
    expect(basin.land).toBe(0.95);
  });
});
