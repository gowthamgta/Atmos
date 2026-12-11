import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_ID, FORECAST_MODELS, forecastModelById } from './forecast-models';

describe('forecast model registry', () => {
  it('has unique ids and base URLs, each under the Pages site', () => {
    expect(new Set(FORECAST_MODELS.map(m => m.id)).size).toBe(FORECAST_MODELS.length);
    expect(new Set(FORECAST_MODELS.map(m => m.baseUrl)).size).toBe(FORECAST_MODELS.length);
    for (const m of FORECAST_MODELS) {
      expect(m.baseUrl.endsWith(`/${m.id}`)).toBe(true); // folder name matches the pipeline's MODEL_ID
      expect(m.label).toBeTruthy();
      expect(m.resolution).toBeTruthy();
    }
  });

  it('lists the South India pipeline models by their folder id, with blend as the default', () => {
    expect(forecastModelById(DEFAULT_MODEL_ID).id).toBe('blend');
    expect(forecastModelById(DEFAULT_MODEL_ID).reachHours).toBe(120);
    expect(FORECAST_MODELS.map(m => m.id)).toEqual(['blend', 'ecmwf_ifs', 'ukmo', 'gfs', 'aifs', 'icon']);
  });

  it('falls back to the default model for an unknown id', () => {
    expect(forecastModelById('nope').id).toBe(DEFAULT_MODEL_ID);
  });
});
