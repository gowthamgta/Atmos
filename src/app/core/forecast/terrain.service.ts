import { Injectable, signal } from '@angular/core';
import { ForecastGrid, gridPosition } from './forecast.model';
import { PointTerrain, terrainDelta } from './terrain-correction';
import { TerrainLevel } from './terrain-tiles';
import { PAGES } from './forecast-models';
import { getAdaptiveGlobalZ } from '../rendering/global-terrain-tile-gpu';

/** The terrain files: local /terrain proxy in dev/preview, published on GitHub Pages in production. */
export const TERRAIN_BASE = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
  ? '/terrain'
  : `${PAGES}/terrain`;

/** Global 0.1° / 0.25° terrain metadata + on-demand AWS Terrarium ~1 km elevation tiles. */
export interface GlobalTerrainMeta {
  min: number;
  max: number;
  fine: ForecastGrid & { file: string };
  model: ForecastGrid & { file: string };
  terrarium?: boolean;
  selfHosted?: boolean;
  maxZ?: number;
  tileLevels?: number[];
  tileBits?: Record<string, string>;
}

/** Public AWS Open Data Mapzen Terrarium tiles (CORS-enabled 256x256 PNGs; elev = R*256 + G + B/256 - 32768 m). */
export const TERRARIUM_URL_TEMPLATE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

/** Decodes elevation (metres) from a Mapzen Terrarium RGB pixel. */
export function decodeTerrariumElev(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

/** Clamps underwater ocean bathymetry (< 0 m over ocean) to 0 m sea level while keeping inland depressions below sea level. */
export function clampGlobalOceanElevation(rawElev: number, coarseLand: number): number {
  return rawElev <= 0 && coarseLand < 0.5 ? 0 : rawElev;
}

/** Decodes a compact base64 row-major bitmask for `(1 << z) x (1 << z)` tiles. */
export function decodeTileBitmask(b64: string): Uint8Array {
  if (typeof atob !== 'function') return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bitmaskHasTile(bytes: Uint8Array, z: number, tx: number, ty: number): boolean {
  const n = 1 << z;
  if (tx < 0 || ty < 0 || tx >= n || ty >= n) return false;
  const idx = ty * n + tx;
  const byteIdx = idx >> 3;
  if (byteIdx >= bytes.length) return false;
  return (bytes[byteIdx] & (1 << (7 - (idx & 7)))) !== 0;
}

/** Contents of terrain/index.json, written by pipeline/build_terrain.py. */
export interface TerrainMeta {
  domain: { latMax: number; latMin: number; lonMin: number; lonMax: number };
  tileDeg: number;
  levels: { id: number; perDeg: number; dir: string }[];
  /** Tiles that have ground (their 270 m and 1.08 km files). A tile not listed is open sea. */
  tiles: string[];
  /** Tiles with a 90 m file: South India only (absent in older builds, where every tile has one). */
  tilesL0?: string[];
  min: number;
  max: number;
  /** The ground smoothed over ~4 km (R,G metres, B unused). */
  smooth: ForecastGrid & { file: string };
  /** The forecast grid the terrain is sampled on, and the ground each model resolution sees (km -> file). */
  grid: ForecastGrid;
  model: Record<string, string>;
  source: string;
  global?: GlobalTerrainMeta;
}

export interface TerrainData {
  meta: TerrainMeta;
  smooth: ImageBitmap | null;
  /** The ground as each model sees it, by native grid (km). */
  models: Map<number, ImageBitmap>;
  /** A 90 m, 270 m or 1.08 km tile (see TerrainService.tileImage). */
  tileImage: (level: TerrainLevel, name: string) => Promise<ImageBitmap>;
  globalFine?: ImageBitmap;
  globalModel?: ImageBitmap;
}

const M_PER_DEG = 111_200;
/** Decoded global Terrarium tiles kept in memory for the click card (~256 KB RGBA each). */
const GLOBAL_TILE_CACHE = 24;

/** The model-ground resolution (km) closest to a model's native grid spacing. */
export function nearestModelKm(available: readonly number[], gridKm: number): number {
  return available.reduce((best, km) => (Math.abs(km - gridKm) < Math.abs(best - gridKm) ? km : best), available[0]);
}

/** Decodes a terrain pixel: metres from R,G (16 bits over [min, max]), land fraction from B. */
export function decodeTerrainPixel(r: number, g: number, b: number, min: number, max: number): { z: number; land: number } {
  return { z: min + ((r * 256 + g) / 65535) * (max - min), land: b / 255 };
}

type Canvas2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
let scratch: Canvas2D | null = null;

function context(): Canvas2D {
  if (!scratch) {
    const canvas: OffscreenCanvas | HTMLCanvasElement =
      typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(2, 2) : Object.assign(document.createElement('canvas'), { width: 2, height: 2 });
    scratch = canvas.getContext('2d', { willReadFrequently: true }) as Canvas2D;
  }
  return scratch;
}

/** Bilinear height and land fraction of a terrain image at lat/lon (reads only the four surrounding pixels). */
function sampleTerrain(bitmap: ImageBitmap, grid: ForecastGrid, lat: number, lon: number, min: number, max: number): { z: number; land: number } {
  const p = gridPosition(grid, lat, lon);
  const x = Math.min(Math.max(p.x, 0), grid.nx - 1);
  const y = Math.min(Math.max(p.y, 0), grid.ny - 1);
  const x0 = Math.min(Math.floor(x), grid.nx - 2);
  const y0 = Math.min(Math.floor(y), grid.ny - 2);
  const fx = x - x0;
  const fy = y - y0;
  const c = context();
  c.clearRect(0, 0, 2, 2);
  c.drawImage(bitmap, x0, y0, 2, 2, 0, 0, 2, 2);
  const px = c.getImageData(0, 0, 2, 2).data;
  let z = 0;
  let land = 0;
  for (let k = 0; k < 4; k++) {
    const ox = k & 1;
    const oy = k >> 1;
    const o = k * 4;
    const w = (ox ? fx : 1 - fx) * (oy ? fy : 1 - fy);
    const d = decodeTerrainPixel(px[o], px[o + 1], px[o + 2], min, max);
    z += d.z * w;
    land += d.land * w;
  }
  return { z, land };
}

/** Slope (m/m, rising to the east and to the north) of a terrain image, by central differences one grid step apart. */
function slopeOf(bitmap: ImageBitmap, grid: ForecastGrid, lat: number, lon: number, min: number, max: number): [number, number] {
  const s = grid.step;
  const z = (la: number, lo: number) => sampleTerrain(bitmap, grid, la, lo, min, max).z;
  const dx = 2 * s * M_PER_DEG * Math.cos((lat * Math.PI) / 180);
  const dy = 2 * s * M_PER_DEG;
  return [(z(lat, lon + s) - z(lat, lon - s)) / dx, (z(lat + s, lon) - z(lat - s, lon)) / dy];
}

/** A decoded 90 m or global 1 km tile, kept in memory for the click card. */
interface CpuTile {
  rgba: Uint8ClampedArray;
  n: number;
}

const GLOBAL_DEM_PX = 256;

/** Web Mercator tile coordinates and pixel fraction (0..1) for global DEM tiles. */
export function globalTileCoords(lat: number, lon: number, z = 8): { tx: number; ty: number; fx: number; fy: number } {
  const n = 1 << z;
  const cLat = Math.min(Math.max(lat, -85), 85);
  const ux = ((lon + 180) / 360) * n;
  const latR = (cLat * Math.PI) / 180;
  const uy = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
  const tx = ((Math.floor(ux) % n) + n) % n;
  const ty = Math.min(Math.max(Math.floor(uy), 0), n - 1);
  return { tx, ty, fx: ux - Math.floor(ux), fy: Math.min(Math.max(uy - Math.floor(uy), 0), 1) };
}

/** Samples bilinear height, ocean-clamped land fraction, and metric slopes from a decoded 256x256 Mapzen Terrarium tile. */
export function sampleTerrariumGlobalTile(
  rgba: Uint8ClampedArray,
  fx: number,
  fy: number,
  lat: number,
  coarseLand: number,
  z = 8,
): { z: number; land: number; slope: [number, number] } {
  const px = fx * (GLOBAL_DEM_PX - 1);
  const py = fy * (GLOBAL_DEM_PX - 1);
  const at = (ix: number, iy: number): number => {
    const cx = Math.min(Math.max(ix, 0), GLOBAL_DEM_PX - 1);
    const cy = Math.min(Math.max(iy, 0), GLOBAL_DEM_PX - 1);
    const o = (cy * GLOBAL_DEM_PX + cx) * 4;
    return clampGlobalOceanElevation(decodeTerrariumElev(rgba[o], rgba[o + 1], rgba[o + 2]), coarseLand);
  };
  const i0 = Math.floor(px);
  const j0 = Math.floor(py);
  const rx = px - i0;
  const ry = py - j0;
  const zVal =
    (at(i0, j0) * (1 - rx) + at(i0 + 1, j0) * rx) * (1 - ry) +
    (at(i0, j0 + 1) * (1 - rx) + at(i0 + 1, j0 + 1) * rx) * ry;
  const land = zVal > 1.5
    ? 1
    : zVal <= 0
      ? (coarseLand >= 0.5 ? coarseLand : 0)
      : Math.max(coarseLand, Math.min(1, zVal / 1.5));
  const mPerPx = Math.max(15, (156543.03 / (1 << z)) * Math.cos((lat * Math.PI) / 180));
  const gx = (at(i0 + 1, j0) - at(i0 - 1, j0)) / (2 * mPerPx);
  const gy = (at(i0, j0 - 1) - at(i0, j0 + 1)) / (2 * mPerPx);
  return { z: zVal, land, slope: [gx, gy] };
}

/**
 * Loads global base terrain (0.1° and 0.25° Copernicus/ETOPO grids) once and streams ~1 km Mapzen Terrarium
 * elevation tiles on demand for global downscaling in both the shader and click card.
 */
@Injectable({ providedIn: 'root' })
export class TerrainService {
  readonly data = signal<TerrainData | null>(null);

  private loadPromise: Promise<TerrainData | null> | null = null;
  private readonly globalTiles = new Map<string, CpuTile>();
  private readonly globalPending = new Map<string, Promise<void>>();

  async prepareGlobalAt(lat: number, lon: number, z = 8): Promise<void> {
    if (typeof fetch === 'undefined' || typeof createImageBitmap === 'undefined') return;
    const { tx, ty } = globalTileCoords(lat, lon, z);
    const key = `${z}_${tx}_${ty}`;
    if (this.globalTiles.has(key)) {
      const hit = this.globalTiles.get(key)!;
      this.globalTiles.delete(key);
      this.globalTiles.set(key, hit);
      return;
    }
    const pending = this.globalPending.get(key);
    if (pending) return pending;

    const job = (async () => {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 6000) : null;
      try {
        const metaG = this.data()?.meta.global;
        const url = metaG?.selfHosted
          ? `${TERRAIN_BASE}/tiles/${z}/${tx}/${ty}.webp`
          : TERRARIUM_URL_TEMPLATE.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
        const res = await fetch(url, { mode: 'cors', signal: controller?.signal });
        if (!res.ok) return;
        const bitmap = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        try {
          let rgba: Uint8ClampedArray | null = null;
          if (typeof OffscreenCanvas !== 'undefined') {
            const c = new OffscreenCanvas(bitmap.width, bitmap.height);
            const ctx = c.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(bitmap, 0, 0);
              rgba = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
            }
          } else if (typeof document !== 'undefined') {
            const c = document.createElement('canvas');
            c.width = bitmap.width;
            c.height = bitmap.height;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(bitmap, 0, 0);
              rgba = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
            }
          }
          if (!rgba) return;
          this.globalTiles.set(key, { rgba, n: bitmap.width });
          while (this.globalTiles.size > GLOBAL_TILE_CACHE) {
            const oldest = this.globalTiles.keys().next().value;
            if (oldest === undefined) break;
            this.globalTiles.delete(oldest);
          }
        } finally {
          bitmap.close?.();
        }
      } catch {
        // Offline or network failure: pointTerrain gracefully falls back to globalFine (0.1°).
      } finally {
        if (timer) clearTimeout(timer);
        this.globalPending.delete(key);
      }
    })();

    this.globalPending.set(key, job);
    return job;
  }

  ensureLoaded(): Promise<TerrainData | null> {
    if (this.data()) return Promise.resolve(this.data());
    if (this.loadPromise) return this.loadPromise;
    if (typeof fetch === 'undefined' || typeof createImageBitmap === 'undefined') return Promise.resolve(null);

    this.loadPromise = (async () => {
      try {
        const res = await fetch(`${TERRAIN_BASE}/index.json`, { cache: 'no-cache' });
        if (!res.ok) throw new Error(String(res.status));
        const rawMeta = (await res.json()) as Partial<TerrainMeta>;
        const gMeta = rawMeta.global;
        if (!gMeta?.fine?.file || !gMeta?.model?.file) throw new Error('missing global terrain metadata');

        const loadBitmap = async (file: string): Promise<ImageBitmap> => {
          const r = await fetch(`${TERRAIN_BASE}/${file}`);
          if (!r.ok) throw new Error(`${file}: ${r.status}`);
          return createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        };

        const [globalFine, globalModel] = await Promise.all([loadBitmap(gMeta.fine.file), loadBitmap(gMeta.model.file)]);
        const meta: TerrainMeta = {
          domain: rawMeta.domain ?? { latMax: 20, latMin: 2, lonMin: 70, lonMax: 99 },
          tileDeg: rawMeta.tileDeg ?? 1,
          levels: rawMeta.levels ?? [],
          tiles: rawMeta.tiles ?? [],
          tilesL0: rawMeta.tilesL0,
          min: rawMeta.min ?? gMeta.min,
          max: rawMeta.max ?? gMeta.max,
          smooth: rawMeta.smooth ?? gMeta.fine,
          grid: rawMeta.grid ?? gMeta.model,
          model: rawMeta.model ?? {},
          source: rawMeta.source ?? 'Mapzen Terrarium global DEM',
          global: gMeta,
        };
        const loaded: TerrainData = {
          meta,
          smooth: null,
          models: new Map(),
          tileImage: () => Promise.reject(new Error('Regional terrain tiles removed')),
          globalFine,
          globalModel,
        };
        this.data.set(loaded);
        return loaded;
      } catch {
        this.loadPromise = null;
        return null;
      }
    })();

    return this.loadPromise;
  }

  /** Regional 90 m tiles are removed; returns false. */
  hasTile(_name: string): boolean {
    return false;
  }

  /** Regional tile names (empty since global Terrarium streaming replaced static regional tiles). */
  tileNames(): ReadonlySet<string> {
    return new Set();
  }

  /** A regional tile (removed in favor of global ~1 km Terrarium tiles). */
  tileImage(_level: TerrainLevel, _name: string): Promise<ImageBitmap> {
    return Promise.reject(new Error('Regional terrain tiles removed'));
  }

  /** Model-ground image for a field drawn against a ground of groundKm km. */
  modelGround(data: TerrainData, groundKm: number): { km: number; bitmap: ImageBitmap } {
    if (data.models.size === 0) return { km: groundKm, bitmap: data.globalModel ?? data.globalFine! };
    const km = nearestModelKm([...data.models.keys()], groundKm);
    return { km, bitmap: data.models.get(km)! };
  }

  /**
   * The ground at a point as the physical downscaling formulas need it: compares ~1 km Terrarium DEM
   * (with global 0.1° fallback) against the active model's grid orography (0.1° Day 1 vs 0.25° Days 2–10).
   */
  pointTerrain(lat: number, lon: number, groundKm: number, _field?: ForecastGrid): PointTerrain | null {
    const d = this.data();
    const gMeta = d?.meta.global;
    if (!d?.globalFine || !d?.globalModel || !gMeta) return null;

    const normLon = ((((lon + 180) % 360) + 360) % 360) - 180;
    const fineCoarse = sampleTerrain(d.globalFine, gMeta.fine, lat, normLon, gMeta.min, gMeta.max);
    const modelSample = groundKm < 18
      ? fineCoarse
      : sampleTerrain(d.globalModel, gMeta.model, lat, normLon, gMeta.min, gMeta.max);

    let fineZ = fineCoarse.z;
    let fineLand = fineCoarse.land;
    const coarseFineSlope = slopeOf(d.globalFine, gMeta.fine, lat, normLon, gMeta.min, gMeta.max);
    const modelSlope = groundKm < 18
      ? coarseFineSlope
      : slopeOf(d.globalModel, gMeta.model, lat, normLon, gMeta.min, gMeta.max);
    let slope: [number, number] = coarseFineSlope;

    for (const z of [8, 6, 5]) {
      const { tx, ty, fx, fy } = globalTileCoords(lat, normLon, z);
      const tile = this.globalTiles.get(`${z}_${tx}_${ty}`);
      if (!tile) continue;
      const s = sampleTerrariumGlobalTile(tile.rgba, fx, fy, lat, fineCoarse.land, z);
      fineZ = s.z;
      fineLand = s.land;
      slope = s.slope;
      break;
    }

    return {
      fine: fineZ,
      model: modelSample.z,
      dz: terrainDelta(fineZ, modelSample.z),
      tpi: fineZ - fineCoarse.z,
      landFine: fineLand,
      landModel: modelSample.land,
      slope,
      modelSlope,
      fineSlope: slope,
      lulc: 0,
    };
  }

  /** Preloads the global ~1 km DEM tile for the click inspector. */
  prepareAt(lat: number, lon: number): Promise<void> {
    return this.prepareGlobalAt(lat, lon, getAdaptiveGlobalZ(8));
  }
}

