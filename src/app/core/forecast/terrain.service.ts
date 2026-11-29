import { Injectable, signal } from '@angular/core';
import { ForecastGrid, gridPosition } from './forecast.model';
import { PointTerrain, terrainDelta } from './terrain-correction';
import { TerrainLevel, sampleTile, tileNameAt } from './terrain-tiles';
import { PAGES } from './forecast-models';
import { groundAtFieldNodes, sameLattice } from './terrain-ground';
import { getAdaptiveGlobalZ } from '../rendering/global-terrain-tile-gpu';

/** The terrain files: local /terrain proxy in dev/preview, published on GitHub Pages in production. */
export const TERRAIN_BASE = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
  ? '/terrain'
  : `${PAGES}/terrain`;

/** Global 0.1° / 0.25° terrain metadata + self-hosted Copernicus 500 m tile bitmasks. */
export interface GlobalTerrainMeta {
  min: number;
  max: number;
  fine: ForecastGrid & { file: string };
  model: ForecastGrid & { file: string };
  selfHosted?: boolean;
  maxZ?: number;
  tileLevels?: number[];
  tileBits?: Record<string, string>;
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
  smooth: ImageBitmap;
  /** The ground as each model sees it, by native grid (km). */
  models: Map<number, ImageBitmap>;
  /** A 90 m, 270 m or 1.08 km tile (see TerrainService.tileImage). */
  tileImage: (level: TerrainLevel, name: string) => Promise<ImageBitmap>;
  globalFine?: ImageBitmap;
  globalModel?: ImageBitmap;
}

const M_PER_DEG = 111_200;
/** Decoded tiles kept in memory for the click card (about 6 MB each as RGBA at 90 m, less at 270 m). */
const CPU_TILE_CACHE = 6;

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

function globalTileCoords(lat: number, lon: number, z = 8): { tx: number; ty: number; fx: number; fy: number } {
  const n = 1 << z;
  const cLat = Math.min(Math.max(lat, -85), 85);
  const ux = ((lon + 180) / 360) * n;
  const latR = (cLat * Math.PI) / 180;
  const uy = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
  const tx = ((Math.floor(ux) % n) + n) % n;
  const ty = Math.min(Math.max(Math.floor(uy), 0), n - 1);
  return { tx, ty, fx: ux - Math.floor(ux), fy: Math.min(Math.max(uy - Math.floor(uy), 0), 1) };
}

function sampleGlobalTile(rgba: Uint8ClampedArray, fx: number, fy: number, lat: number, z = 8, min = 0, max = 9000): { z: number; land: number; slope: [number, number] } {
  const px = fx * (GLOBAL_DEM_PX - 1);
  const py = fy * (GLOBAL_DEM_PX - 1);
  const at = (ix: number, iy: number): { z: number; l: number } => {
    const cx = Math.min(Math.max(ix, 0), GLOBAL_DEM_PX - 1);
    const cy = Math.min(Math.max(iy, 0), GLOBAL_DEM_PX - 1);
    const o = (cy * GLOBAL_DEM_PX + cx) * 4;
    return { z: decodeTerrainPixel(rgba[o], rgba[o + 1], rgba[o + 2], min, max).z, l: rgba[o + 2] / 255 };
  };
  const i0 = Math.floor(px), j0 = Math.floor(py);
  const rx = px - i0, ry = py - j0;
  const a = at(i0, j0), b = at(i0 + 1, j0), c = at(i0, j0 + 1), d = at(i0 + 1, j0 + 1);
  const zVal = (a.z * (1 - rx) + b.z * rx) * (1 - ry) + (c.z * (1 - rx) + d.z * rx) * ry;
  const land = (a.l * (1 - rx) + b.l * rx) * (1 - ry) + (c.l * (1 - rx) + d.l * rx) * ry;
  const mPerPx = Math.max(15, (156543.03 / (1 << z)) * Math.cos((lat * Math.PI) / 180));
  const gx = (at(i0 + 1, j0).z - at(i0 - 1, j0).z) / (2 * mPerPx);
  const gy = (at(i0, j0 - 1).z - at(i0, j0 + 1).z) / (2 * mPerPx);
  return { z: zVal, land, slope: [gx, gy] };
}

/**
 * Loads the terrain once: the index, the smoothed ground and the model-ground grids (all small). The 90 m tiles load on
 * demand: the map asks for the tiles on screen (see ScalarFieldLayer), and the click card for the one under the cursor.
 */
@Injectable({ providedIn: 'root' })
export class TerrainService {
  readonly data = signal<TerrainData | null>(null);

  /** Terrain tiles removed by user request; mathematical downscaling formulas preserved. */
  prepareGlobalAt(_lat: number, _lon: number, _z = 8): Promise<void> {
    return Promise.resolve();
  }

  ensureLoaded(): Promise<TerrainData | null> {
    return Promise.resolve(null);
  }

  /** Whether a tile has ground in it (a tile without ground is open sea). */
  hasTile(_name: string): boolean {
    return false;
  }

  /** Tile names with ground. */
  tileNames(): ReadonlySet<string> {
    return new Set();
  }

  /** A 90 m, 270 m or 1.08 km tile as an image. */
  tileImage(_level: TerrainLevel, _name: string): Promise<ImageBitmap> {
    return Promise.reject(new Error('Terrain DEM tiles removed'));
  }

  /** Model-ground image for a field drawn against a ground of groundKm km. */
  modelGround(data: TerrainData, groundKm: number): { km: number; bitmap: ImageBitmap } {
    const km = nearestModelKm([...data.models.keys()], groundKm);
    return { km, bitmap: data.models.get(km)! };
  }

  /**
   * The ground at a point as the corrections need it.
   * With raster DEM tiles removed, returns null to use model surface or station elevation directly.
   */
  pointTerrain(_lat: number, _lon: number, _groundKm: number, _field?: ForecastGrid): PointTerrain | null {
    return null;
  }

  /**
   * Loads the tile under a point for the click card (no-op since raster tiles are removed).
   */
  prepareAt(_lat: number, _lon: number): Promise<void> {
    return Promise.resolve();
  }
}

