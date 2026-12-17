import type { Map as MapLibreMap } from 'maplibre-gl';
import type { TerrainData } from '../forecast/terrain.service';
import { isPhone } from '../ui/device-profile';
import { TileGrid, TileSlots, buildTileMap, resampleTileRgb, terrainLevelForZoom, tileGridOf, tileSlots, tilesInBounds, type TerrainLevel } from '../forecast/terrain-tiles';

/**
 * The 90 m terrain on the GPU, shared by the layers that shade or correct by it (the forecast colours and the radar echoes).
 *
 * Only the 1 x 1 degree tiles on screen are held, in a texture array with a slot per tile at the detail level the zoom wants (see terrain-tiles.ts);
 * a texture saying which slot holds each tile lets a shader find the ground under a pixel. `TERRAIN_TILE_GLSL` is the shader side: put it above the
 * code that calls `tileTerrain` and `tileSlope`, with `precision lowp sampler2DArray;` at the top of the shader.
 */

/** Terrain images: metres = (R * 256 + G) / 65535 over u_demEnc, land fraction = B (no "no data" flag). */
export const TERRAIN_TILE_GLSL = `
uniform sampler2DArray u_tiles; // the 90 m terrain tiles held on the GPU at the detail level in use, one per layer
uniform sampler2D u_tileMap;    // which layer holds each 1 x 1 degree tile (see terrain-tiles.ts)
uniform ivec2 u_tileCount;      // tile columns and rows of the domain
uniform vec2 u_tileOrigin;      // lonMin of tile column 0, and the top (north) edge of tile row 0
uniform float u_tilePx;         // cells per degree at the detail level in use
uniform vec2 u_demEnc;          // terrain value range

const float M_PER_DEG = 111200.0;

float decode(vec4 c, vec2 enc) {
  float q = floor(c.r * 255.0 + 0.5) * 256.0 + floor(c.g * 255.0 + 0.5);
  return enc.x + q / 65535.0 * (enc.y - enc.x);
}

struct TerrainSample {
  vec2 ground;   // x: elevation metres, y: land fraction (0..1)
  vec4 micro;    // x: urban weight, y: forest canopy weight, z: cropland weight, w: water weight (continuous, curvy C1 smooth)
  float lulc;    // dominant categorical class ID at nearest point
  vec2 slope;    // exact analytical slope (m/m, rising east and north)
  float valid;   // 1.0 if valid, 0.0 otherwise
};

vec4 catmullWeights(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return vec4(
    -0.5 * t3 + t2 - 0.5 * t,
    1.5 * t3 - 2.5 * t2 + 1.0,
    -1.5 * t3 + 2.0 * t2 + 0.5 * t,
    0.5 * t3 - 0.5 * t2
  );
}

vec4 catmullDweights(float t) {
  float t2 = t * t;
  return vec4(
    -1.5 * t2 + 2.0 * t - 0.5,
    4.5 * t2 - 5.0 * t,
    -4.5 * t2 + 4.0 * t + 0.5,
    1.5 * t2 - 1.0 * t
  );
}

// Fast 2x2 bilinear or full 4x4 Catmull-Rom sample from tiles held on the GPU.
// Open sea gives (0, 0, 0, 1.0). A tile not on the GPU gives valid=0.0.
TerrainSample tileSampleOpt(float lat, float lon, bool fast) {
  vec2 d = vec2(lon - u_tileOrigin.x, u_tileOrigin.y - lat);
  ivec2 t = ivec2(floor(d));
  if (t.x < 0 || t.y < 0 || t.x >= u_tileCount.x || t.y >= u_tileCount.y)
    return TerrainSample(vec2(0.0), vec4(0.0), 0.0, vec2(0.0), 0.0);
  int slot = int(texelFetch(u_tileMap, t, 0).r * 255.0 + 0.5);
  if (slot == 254) return TerrainSample(vec2(0.0), vec4(0.0), 0.0, vec2(0.0), 1.0);   // open sea
  if (slot > 253) return TerrainSample(vec2(0.0), vec4(0.0), 0.0, vec2(0.0), 0.0);    // not on the GPU

  vec2 g = clamp((d - vec2(t)) * u_tilePx - 0.5, vec2(0.0), vec2(u_tilePx - 1.0));
  ivec2 i1 = ivec2(floor(g));
  vec2 fr = g - vec2(i1);
  ivec2 hi = ivec2(u_tilePx) - 1;

  if (fast) {
    vec2 s = fr * fr * (3.0 - 2.0 * fr);
    vec4 c00 = texelFetch(u_tiles, ivec3(i1, slot), 0);
    vec4 c10 = texelFetch(u_tiles, ivec3(min(i1 + ivec2(1, 0), hi), slot), 0);
    vec4 c01 = texelFetch(u_tiles, ivec3(min(i1 + ivec2(0, 1), hi), slot), 0);
    vec4 c11 = texelFetch(u_tiles, ivec3(min(i1 + ivec2(1, 1), hi), slot), 0);
    float h00 = decode(c00, u_demEnc);
    float h10 = decode(c10, u_demEnc);
    float h01 = decode(c01, u_demEnc);
    float h11 = decode(c11, u_demEnc);

    float w00 = (1.0 - s.x) * (1.0 - s.y);
    float w10 = s.x * (1.0 - s.y);
    float w01 = (1.0 - s.x) * s.y;
    float w11 = s.x * s.y;

    float elev = h00 * w00 + h10 * w10 + h01 * w01 + h11 * w11;
    float land = c00.b * w00 + c10.b * w10 + c01.b * w01 + c11.b * w11;

    vec4 micro = vec4(0.0);
    int k00 = int(c00.a * 255.0 + 0.5);
    int k10 = int(c10.a * 255.0 + 0.5);
    int k01 = int(c01.a * 255.0 + 0.5);
    int k11 = int(c11.a * 255.0 + 0.5);
    if (k00 == 50) micro.x += w00; else if (k00 == 10 || k00 == 95) micro.y += w00; else if (k00 == 40 || k00 == 90) micro.z += w00; else if (k00 == 80) micro.w += w00;
    if (k10 == 50) micro.x += w10; else if (k10 == 10 || k10 == 95) micro.y += w10; else if (k10 == 40 || k10 == 90) micro.z += w10; else if (k10 == 80) micro.w += w10;
    if (k01 == 50) micro.x += w01; else if (k01 == 10 || k01 == 95) micro.y += w01; else if (k01 == 40 || k01 == 90) micro.z += w01; else if (k01 == 80) micro.w += w01;
    if (k11 == 50) micro.x += w11; else if (k11 == 10 || k11 == 95) micro.y += w11; else if (k11 == 40 || k11 == 90) micro.z += w11; else if (k11 == 80) micro.w += w11;

    int kNear = fr.y > 0.5 ? (fr.x > 0.5 ? k11 : k01) : (fr.x > 0.5 ? k10 : k00);
    // Smooth analytical slope directly from the 4 bilinear neighbours (0 extra texture reads, no 2x2 quad staircases)
    float dH_du = mix(h10 - h00, h11 - h01, s.y);
    float dH_dv = mix(h01 - h00, h11 - h10, s.x);
    float cosLat = max(cos(radians(lat)), 0.1);
    vec2 slope = vec2(dH_du / (cosLat * M_PER_DEG), -dH_dv / M_PER_DEG) * u_tilePx;
    return TerrainSample(vec2(max(elev, 0.0), clamp(land, 0.0, 1.0)), micro, float(kNear), slope, 1.0);
  }

  vec4 wx = catmullWeights(fr.x);
  vec4 wy = catmullWeights(fr.y);
  vec4 dwx = catmullDweights(fr.x);
  vec4 dwy = catmullDweights(fr.y);

  float elev = 0.0;
  float land = 0.0;
  vec4 micro = vec4(0.0); // x: urban, y: tree/mangrove, z: crop/wetland, w: water
  float dH_du = 0.0;
  float dH_dv = 0.0;

  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) {
      ivec2 p = clamp(i1 + ivec2(i - 1, j - 1), ivec2(0), hi);
      vec4 c = texelFetch(u_tiles, ivec3(p, slot), 0);
      float h = decode(c, u_demEnc);
      float w = wx[i] * wy[j];
      float dw_u = dwx[i] * wy[j];
      float dw_v = wx[i] * dwy[j];

      elev += h * w;
      land += c.b * w;
      dH_du += h * dw_u;
      dH_dv += h * dw_v;

      float mw = max(w, 0.0);
      int cls = int(c.a * 255.0 + 0.5);
      if (cls == 50) micro.x += mw;
      else if (cls == 10 || cls == 95) micro.y += mw;
      else if (cls == 40 || cls == 90) micro.z += mw;
      else if (cls == 80) micro.w += mw;
    }
  }

  // Dominant nearest class ID for discrete metadata lookups
  ivec2 oNear = ivec2(fr.x > 0.5 ? 1 : 0, fr.y > 0.5 ? 1 : 0);
  float lulc = floor(texelFetch(u_tiles, ivec3(clamp(i1 + oNear, ivec2(0), hi), slot), 0).a * 255.0 + 0.5);

  float cosLat = max(cos(radians(lat)), 0.1);
  vec2 slope = vec2(dH_du / (cosLat * M_PER_DEG), -dH_dv / M_PER_DEG) * u_tilePx;

  return TerrainSample(vec2(max(elev, 0.0), clamp(land, 0.0, 1.0)), micro, lulc, slope, 1.0);
}

TerrainSample tileSample(float lat, float lon) {
  return tileSampleOpt(lat, lon, false);
}

// Backwards-compatible tileTerrain helper: (metres, land fraction, lulc class, valid)
vec4 tileTerrain(float lat, float lon) {
  TerrainSample s = tileSample(lat, lon);
  return vec4(s.ground, s.lulc, s.valid);
}

// Slope (m/m, rising east and north) of the 90 m ground; zero where not held.
vec2 tileSlope(float lat, float lon) {
  return tileSample(lat, lon).slope;
}
`;

/** The uniform names that `TerrainTileGpu.setUniforms` sets: a layer adds them to its own list. */
export const TERRAIN_TILE_UNIFORMS = ['u_tiles', 'u_tileMap', 'u_tileCount', 'u_tileOrigin', 'u_tilePx', 'u_demEnc'];

/** Texture units the tile array and the tile map are bound to (the layers keep their own textures below these). */
export const TILE_ARRAY_UNIT = 12;
export const TILE_MAP_UNIT = 13;

/** Holds the 90 m tiles of the view on the GPU for one layer. Call attach/detach with the layer's onAdd/onRemove, update every frame. */
export class TerrainTileGpu {
  private map: MapLibreMap | null = null;
  private terrain: TerrainData | null = null;
  /** The 90 m tiles of the detail level in use, one per layer of a texture array (see update). */
  private tileTex: WebGLTexture | null = null;
  /** Which layer holds each 1 x 1 degree tile of the domain (one byte each; see buildTileMap). */
  private tileMapTex: WebGLTexture | null = null;
  private tileGrid: TileGrid | null = null;
  private tileLevel: TerrainLevel | null = null;
  private tilePx = 1;
  private slots: TileSlots | null = null;
  private tilesPending = new Set<string>();
  /** When a tile last failed to load: it is asked for again only after a pause (not on every frame). */
  private tilesFailedAt = new Map<string, number>();
  private static readonly TILE_RETRY_MS = 30_000;
  private tilesOnScreen = new Set<string>();
  private tileMapDirty = true;
  private presentCache: ReadonlySet<string> | null = null;
  private presentCacheFor: TerrainData | null = null;
  private l0For: TerrainData | null = null;
  private l0Set: ReadonlySet<string> | null = null;
  private blankTiles: WebGLTexture | null = null;

  /** `name` is how the layer is called in the console when a tile cannot be loaded. */
  constructor(private readonly name: string) {}

  /** The terrain in use (null: none). */
  get data(): TerrainData | null {
    return this.terrain;
  }

  /** Whether the tiles of the view can be read by a shader (a terrain is set and its tile array exists). */
  get ready(): boolean {
    return this.terrain !== null && this.tileTex !== null && this.tileGrid !== null;
  }

  attach(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.tileMapTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tileMapTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([255]));
  }

  detach(gl: WebGL2RenderingContext): void {
    for (const tex of [this.tileMapTex, this.tileTex, this.blankTiles]) if (tex) gl.deleteTexture(tex);
    this.tileMapTex = this.tileTex = this.blankTiles = null;
    this.tilesFailedAt.clear();
    this.slots = null;
    this.tileLevel = null;
    this.map = null;
  }

  /** Provide (or clear) the terrain; new terrain drops the tiles held, and the next frame loads them again. */
  setTerrain(data: TerrainData | null, gl?: WebGL2RenderingContext | null): void {
    if (this.terrain !== data) this.reset(gl ?? null);
    this.terrain = data;
  }

  /**
   * Keeps the 90 m tiles on screen on the GPU: the detail level follows the zoom (see terrainLevelForZoom), each tile on
   * screen that is not held yet is loaded into a free slot, and the tile map is refreshed when a slot changes. A tile
   * that finds no slot (every slot holds a tile on screen) is not drawn: its pixels use the layer's other ground.
   */
  update(gl: WebGL2RenderingContext): void {
    const data = this.terrain;
    if (!data || !data.smooth || !data.meta.tiles?.length || !this.map) return;
    const wantedLevel = terrainLevelForZoom(this.map.getZoom());
    const level = (data.meta.levels.some(l => l.id === wantedLevel) ? wantedLevel : data.meta.levels[0]?.id ?? 1) as TerrainLevel;
    if (level !== this.tileLevel || !this.tileTex) this.switchLevel(gl, data, level);
    if (!this.slots || !this.tileGrid) return;
    const b = this.map.getBounds();
    const bounds = { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
    const visible = tilesInBounds(this.tileGrid, bounds, this.presentTiles(data));
    this.tilesOnScreen = new Set(visible);
    this.slots.touch(visible);
    // a tile that found no free slot is asked for again only once the tiles on screen change (a pan or a zoom): asked for again every frame,
    // with more tiles on screen than slots, it was downloaded thousands of times a minute (measured 3 Nov 2026: 20,000 requests in 90 s)
    const onScreenKey = `${level}|${visible.join(',')}`;
    if (onScreenKey !== this.noRoomFor) {
      this.noRoom.clear();
      this.noRoomFor = onScreenKey;
    }
    for (const name of visible) {
      if (this.slots.has(name) || this.tilesPending.has(name) || this.noRoom.has(name) || this.recentlyFailed(name)) continue;
      this.loadTile(gl, data, name, level);
    }
    // Preload a small batch ahead of a pan only after active on-screen tiles have settled
    if (this.tilesPending.size <= 3) {
      const ahead = tilesInBounds(this.tileGrid, { west: bounds.west - 1, south: bounds.south - 1, east: bounds.east + 1, north: bounds.north + 1 }, this.presentTiles(data));
      let free = Math.min(4, this.slots.freeCount() - this.tilesPending.size);
      for (const name of ahead) {
        if (free <= 0) break;
        if (this.tilesOnScreen.has(name) || this.slots.has(name) || this.tilesPending.has(name) || this.recentlyFailed(name)) continue;
        this.loadTile(gl, data, name, level);
        free--;
      }
    }
    if (this.tileMapDirty) this.uploadTileMap(gl);
  }

  /**
   * Binds the tile array (a blank one when `on` is false: the shader's tile sampler still reads a 2D-array texture) and, when on, the tile map.
   * The caller points `u_tiles` at TILE_ARRAY_UNIT, and `u_tileMap` at TILE_MAP_UNIT when on (else at unit 0).
   */
  bind(gl: WebGL2RenderingContext, on: boolean): void {
    gl.activeTexture(gl.TEXTURE0 + TILE_ARRAY_UNIT);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, on && this.tileTex ? this.tileTex : this.blankTileArray(gl));
    if (on) {
      gl.activeTexture(gl.TEXTURE0 + TILE_MAP_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, this.tileMapTex);
    }
  }

  /** Sets the tile uniforms (see TERRAIN_TILE_GLSL) for a frame drawn with the tiles `on` or without them. */
  setUniforms(gl: WebGL2RenderingContext, u: Record<string, WebGLUniformLocation | null>, on: boolean): void {
    gl.uniform1i(u['u_tiles'], TILE_ARRAY_UNIT);          // always its own unit: a 2D-array texture is bound there
    gl.uniform1i(u['u_tileMap'], on ? TILE_MAP_UNIT : 0);
    const meta = this.terrain?.meta;
    if (on && meta && this.tileGrid) {
      gl.uniform2f(u['u_demEnc'], meta.min, meta.max);
      gl.uniform2i(u['u_tileCount'], this.tileGrid.cols, this.tileGrid.rows);
      gl.uniform2f(u['u_tileOrigin'], this.tileGrid.lonMin, this.tileGrid.latTop);
      gl.uniform1f(u['u_tilePx'], this.tilePx);
    } else {
      gl.uniform2i(u['u_tileCount'], 0, 0);
    }
  }

  // ── tiles ───────────────────────────────────────────────────────────────

  /** Drops the tiles on the GPU (new terrain): the next frame loads them again. */
  private reset(gl: WebGL2RenderingContext | null): void {
    if (gl && this.tileTex) gl.deleteTexture(this.tileTex);
    this.tilesFailedAt.clear();
    this.noRoom.clear();
    this.noRoomFor = '';
    this.tileTex = null;
    this.tileLevel = null;
    this.slots = null;
    this.tilesPending.clear();
    this.tileMapDirty = true;
  }

  /** The tiles that have ground (a tile not in the list is open sea), read once per terrain. */
  private presentTiles(data: TerrainData): ReadonlySet<string> {
    if (this.presentCacheFor !== data) {
      this.presentCache = new Set(data.meta.tiles);
      this.presentCacheFor = data;
    }
    return this.presentCache!;
  }

  /** Tiles on screen that found no free slot, and the tiles on screen they were left out for (see update). */
  private readonly noRoom = new Set<string>();
  private noRoomFor = '';

  private recentlyFailed(name: string): boolean {
    const t = this.tilesFailedAt.get(name);
    return t !== undefined && performance.now() - t < TerrainTileGpu.TILE_RETRY_MS;
  }

  /** Whether a tile has its own 90 m file (South India); the others are drawn at 90 m from their 270 m file. */
  private hasL0(data: TerrainData, name: string): boolean {
    const list = data.meta.tilesL0;
    if (!list) return true;                       // an index without the list: every tile has a 90 m file
    if (this.l0For !== data) {
      this.l0Set = new Set(list);
      this.l0For = data;
    }
    return this.l0Set!.has(name);
  }

  /** A tile's 270 m image, resampled to the size of the 90 m level (see resampleTileRgb). */
  private async detailFromCoarse(coarse: ImageBitmap, maxM: number): Promise<ImageBitmap> {
    const n = coarse.width;
    const canvas = new OffscreenCanvas(n, n);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(coarse, 0, 0);
    const px = ctx.getImageData(0, 0, n, n).data;
    coarse.close();
    const m = this.tilePx;
    return createImageBitmap(new ImageData(resampleTileRgb(px, n, m, maxM), m, m));
  }

  /** A new detail level: a texture array with a slot per tile the level can hold on screen. */
  private switchLevel(gl: WebGL2RenderingContext, data: TerrainData, level: TerrainLevel): void {
    if (this.tileTex) gl.deleteTexture(this.tileTex);
    this.tilesPending.clear();
    this.tilesFailedAt.clear();
    this.tileLevel = level;
    this.tileGrid = tileGridOf(data.meta.domain);
    this.tilePx = data.meta.levels.find(l => l.id === level)?.perDeg ?? 1200;
    const slots = tileSlots(isPhone())[level];
    this.slots = new TileSlots(slots);
    this.tileTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tileTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, this.tilePx, this.tilePx, slots);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.tileMapDirty = true;
  }

  /** Loads one tile and puts it in a free slot (if none is free, it is left out: see update). */
  private loadTile(gl: WebGL2RenderingContext, data: TerrainData, name: string, level: TerrainLevel): void {
    this.tilesPending.add(name);
    // the 90 m level where a tile has no 90 m file: its 270 m file, at the 90 m size
    const image = level === 0 && !this.hasL0(data, name)
      ? data.tileImage(1, name).then(coarse => this.detailFromCoarse(coarse, data.meta.max))
      : data.tileImage(level, name);
    image.then(bitmap => {
      this.tilesPending.delete(name);
      if (this.terrain !== data || this.tileLevel !== level || !this.slots || !this.tileTex) {
        bitmap.close(); // the level or the terrain changed while it loaded
        return;
      }
      const slot = this.slots.assign(name, this.tilesOnScreen);
      if (slot === null) {
        bitmap.close();
        this.noRoom.add(name); // not asked for again while the same tiles are on screen
        return;
      }
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tileTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, slot, this.tilePx, this.tilePx, 1, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      bitmap.close();
      this.tileMapDirty = true;
      this.map?.triggerRepaint();
    }).catch(err => {
      this.tilesPending.delete(name);
      this.tilesFailedAt.set(name, performance.now());
      console.warn(`[${this.name}] terrain tile unavailable`, name, err);
    });
  }

  /** The tile map: which slot each tile sits in (see buildTileMap), uploaded when a slot changed. */
  private uploadTileMap(gl: WebGL2RenderingContext): void {
    const data = this.terrain;
    if (!data || !this.tileGrid || !this.slots) return;
    const map = buildTileMap(this.tileGrid, this.presentTiles(data), this.slots.resident());
    gl.bindTexture(gl.TEXTURE_2D, this.tileMapTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, this.tileGrid.cols, this.tileGrid.rows, 0, gl.RED, gl.UNSIGNED_BYTE, map);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.tileMapDirty = false;
  }

  /** A 1 x 1 blank 2D-array texture: what the tile sampler reads when there is no terrain. */
  private blankTileArray(gl: WebGL2RenderingContext): WebGLTexture {
    if (!this.blankTiles) {
      this.blankTiles = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.blankTiles);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, 1);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    return this.blankTiles;
  }
}
