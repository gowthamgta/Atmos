import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl';
import { mercatorUnitX, mercatorUnitY } from '../forecast/forecast.model';
import type { GeoBounds } from '../satellite/satellite.config';
import type { CustomChannel } from '../satellite/own-products';
import { windyInfraredTable } from '../satellite/satellite-image';
import { PendingProgram } from './gl-program';

/**
 * Our own satellite products drawn in the browser from a frame's data pack (pipeline/himawari_rgb.py): a lossless PNG of brightness
 * temperatures, red 10.4 um, green 6.2 um, blue 7.3 um, kelvin = minK + value / 255 x spanK (0 = no data), Mercator rows over its bounds.
 * The colours are worked out per pixel here, so switching between modes or changing the custom recipe needs nothing new from the network:
 *
 * 0  Infrared: the cloud-top temperature in Windy's infrared colours (satellite-image.ts windyInfraredTable: the colours the agreed infrared
 *    picture was matched to Windy with, for the measured temperature), read from a table texture
 * 1  WV difference: 6.2 minus 7.3 um. Large negative = a dry upper troposphere (brown, orange); near zero = moist upper air or thick cloud
 *    (white, blue); positive = moisture above the 7.3 um level, overshooting tops (violet)
 * 2  Custom RGB: each colour from a band or a difference, with the WMO formula ((v - min) / (max - min)) ^ (1 / gamma)
 *
 * The temperatures are read with a bilinear filter of the decoded kelvin that leaves out empty texels, so no false cold edge appears where
 * the data ends. Two frames fade into each other while the loop plays.
 */
const VERTEX = `#version 300 es
uniform mat4 u_matrix;
in vec2 a_pos;
out vec2 v_merc;
void main() {
  v_merc = a_pos;
  gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D u_a;
uniform sampler2D u_b;
uniform vec4 u_box;
uniform ivec2 u_size;
uniform float u_mixB;
uniform int u_hasB;
uniform float u_opacity;
uniform int u_mode;
uniform float u_minK;
uniform float u_spanK;
uniform ivec3 u_src;
uniform vec2 u_rangeR;
uniform vec2 u_rangeG;
uniform vec2 u_rangeB;
uniform vec3 u_gamma;
uniform sampler2D u_lut;   // Windy's infrared colours over minK .. minK + spanK (RGBA, alpha included)
uniform float u_feather;   // > 0: fade out smoothly inside this box's edge (map units)
uniform vec4 u_hole;       // mercator box of a stacked high-res layer above this one
uniform float u_holeFeather; // > 0 when there is a regional layer above this one
in vec2 v_merc;
out vec4 o;

// the three temperatures (kelvin) at a texel, and whether it has data
vec4 texK(sampler2D t, ivec2 q) {
  int qx = (u_box.z - u_box.x > 0.99) ? ((q.x % u_size.x + u_size.x) % u_size.x) : clamp(q.x, 0, u_size.x - 1);
  vec3 v = texelFetch(t, ivec2(qx, clamp(q.y, 0, u_size.y - 1)), 0).rgb;
  float ok = v.r > 0.5 / 255.0 ? 1.0 : 0.0;
  return vec4(u_minK + v * u_spanK, ok);
}

vec4 bicubicWeights(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return vec4(
    -0.5 * t3 + t2 - 0.5 * t,
    1.5 * t3 - 2.5 * t2 + 1.0,
    -1.5 * t3 + 2.0 * t2 + 0.5 * t,
    0.5 * t3 - 0.5 * t2
  );
}

// Smooth Catmull-Rom 4x4 over valid texels (with bilinear fallback near data edges so there is zero ringing or blocky zooming)
vec4 sampleK(sampler2D t, vec2 px) {
  vec2 p = px - 0.5;
  ivec2 i = ivec2(floor(p));
  vec2 f = p - vec2(i);
  vec2 s = f * f * (3.0 - 2.0 * f);
  vec4 a = texK(t, i), b = texK(t, i + ivec2(1, 0)), c = texK(t, i + ivec2(0, 1)), d = texK(t, i + ivec2(1, 1));
  float wa = (1.0 - s.x) * (1.0 - s.y) * a.w, wb = s.x * (1.0 - s.y) * b.w, wc = (1.0 - s.x) * s.y * c.w, wd = s.x * s.y * d.w;
  float wLin = wa + wb + wc + wd;
  if (wLin < 1e-4) return vec4(0.0);
  vec4 lin = vec4((a.rgb * wa + b.rgb * wb + c.rgb * wc + d.rgb * wd) / wLin, min(1.0, wLin * 1.5));
  if (a.w < 0.5 || b.w < 0.5 || c.w < 0.5 || d.w < 0.5) return lin;

  vec4 wx = bicubicWeights(f.x);
  vec4 wy = bicubicWeights(f.y);
  vec3 sum = vec3(0.0);
  float allOk = 1.0;
  for (int j = 0; j < 4; j++) {
    for (int k = 0; k < 4; k++) {
      vec4 v = texK(t, i + ivec2(k - 1, j - 1));
      if (v.w < 0.5) { allOk = 0.0; break; }
      sum += v.rgb * (wx[k] * wy[j]);
    }
    if (allOk < 0.5) break;
  }
  if (allOk < 0.5) return lin;
  return vec4(clamp(sum, vec3(u_minK), vec3(u_minK + u_spanK)), 1.0);
}

vec3 lerp3(vec3 a, vec3 b, float t) { return mix(a, b, clamp(t, 0.0, 1.0)); }

vec3 wvDiff(float d) {
  if (d < -30.0) return vec3(0.42, 0.24, 0.10);
  if (d < -20.0) return lerp3(vec3(0.42, 0.24, 0.10), vec3(0.85, 0.55, 0.25), (d + 30.0) / 10.0);
  if (d < -10.0) return lerp3(vec3(0.85, 0.55, 0.25), vec3(0.88, 0.86, 0.80), (d + 20.0) / 10.0);
  if (d < -3.0) return lerp3(vec3(0.88, 0.86, 0.80), vec3(0.55, 0.75, 1.0), (d + 10.0) / 7.0);
  if (d < 1.0) return lerp3(vec3(0.55, 0.75, 1.0), vec3(0.1, 0.3, 0.9), (d + 3.0) / 4.0);
  return lerp3(vec3(0.1, 0.3, 0.9), vec3(0.6, 0.2, 0.85), (d - 1.0) / 3.0);
}

float quantity(int s, vec3 k) {
  if (s == 0) return k.r;
  if (s == 1) return k.g;
  if (s == 2) return k.b;
  if (s == 3) return k.g - k.b;
  return k.r - k.b;
}

float wmo(float v, vec2 range, float gamma) {
  float x = clamp((v - range.x) / (range.y - range.x), 0.0, 1.0);
  return pow(x, 1.0 / max(gamma, 0.05));
}

vec4 shade(vec4 s) {
  if (s.a <= 0.0) return vec4(0.0);
  if (u_mode == 0) {
    vec4 c = texture(u_lut, vec2(clamp((s.r - u_minK) / u_spanK, 0.0, 1.0), 0.5));
    return vec4(c.rgb * c.a * s.a, c.a * s.a);
  }
  vec3 rgb;
  if (u_mode == 1) rgb = wvDiff(s.g - s.b);
  else rgb = vec3(wmo(quantity(u_src.x, s.rgb), u_rangeR, u_gamma.x), wmo(quantity(u_src.y, s.rgb), u_rangeG, u_gamma.y), wmo(quantity(u_src.z, s.rgb), u_rangeB, u_gamma.z));
  return vec4(rgb * s.a, s.a);
}

float edgeMask(vec2 p, vec4 box, float feather) {
  vec2 lo = min(box.xy, box.zw);
  vec2 hi = max(box.xy, box.zw);
  vec2 d = min(p - lo, hi - p);
  return smoothstep(0.0, feather, min(d.x, d.y));
}

void main() {
  float mx = (u_box.z - u_box.x > 0.99) ? (v_merc.x - floor(v_merc.x)) : v_merc.x;
  vec2 uv = vec2((mx - u_box.x) / (u_box.z - u_box.x), (v_merc.y - u_box.y) / (u_box.w - u_box.y));
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) discard;
  vec2 px = uv * vec2(u_size);
  vec4 c = shade(sampleK(u_a, px));
  if (u_hasB == 1) c = mix(c, shade(sampleK(u_b, px)), u_mixB);
  vec2 wrapped = vec2(fract(v_merc.x), v_merc.y);
  if (u_feather > 0.0) c *= edgeMask(wrapped, u_box, u_feather);
  if (u_holeFeather > 0.0) c *= 1.0 - edgeMask(wrapped, u_hole, u_holeFeather);
  o = c * u_opacity;
}`;

export interface SatelliteDataFrame {
  key: string;
  url: string;
}

interface Slot {
  bitmap: ImageBitmap | null;
  texture: WebGLTexture | null;
  w: number;
  h: number;
}

export interface DataLayerStyle {
  mode: 0 | 1 | 2;
  custom: readonly CustomChannel[];
}

export class SatelliteDataLayer implements CustomLayerInterface {
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  constructor(
    readonly id: string = 'satellite-data-layer',
    private readonly featherFraction: number = 0,
  ) {}

  private map: MapLibreMap | null = null;
  private pending: PendingProgram | null = null;
  private program: WebGLProgram | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private readonly slots = new Map<string, Slot>();
  private frames: readonly SatelliteDataFrame[] = [];
  private bounds: GeoBounds | null = null;
  private scale = { minK: 180, spanK: 140 };
  private position = 0;
  private opacity = 1;
  private style: DataLayerStyle = { mode: 0, custom: [] };
  private lut: WebGLTexture | null = null;
  private lutFor = '';
  private holeBox: GeoBounds | null = null;
  private holeFeatherFraction = 0;

  setWindow(bounds: GeoBounds | null, featherFraction = 0.05): void {
    this.holeBox = bounds;
    this.holeFeatherFraction = bounds ? featherFraction : 0;
    this.map?.triggerRepaint();
  }

  setFrames(frames: readonly SatelliteDataFrame[], bounds: GeoBounds, minK: number, spanK: number): void {
    this.frames = frames;
    this.scale = { minK, spanK };
    if (bounds !== this.bounds) {
      this.bounds = bounds;
      this.writeQuad();
    }
    const keep = new Set(frames.map(f => f.key));
    for (const [key, slot] of this.slots) {
      if (keep.has(key)) continue;
      slot.bitmap?.close();
      if (slot.texture && this.gl) this.gl.deleteTexture(slot.texture);
      this.slots.delete(key);
    }
    for (const f of frames) if (!this.slots.has(f.key)) void this.load(f);
    this.map?.triggerRepaint();
  }

  setPosition(position: number, opacity: number): void {
    this.position = position;
    this.opacity = opacity;
    this.map?.triggerRepaint();
  }

  setStyle(style: DataLayerStyle): void {
    this.style = style;
    this.map?.triggerRepaint();
  }

  private async load(frame: SatelliteDataFrame): Promise<void> {
    const slot: Slot = { bitmap: null, texture: null, w: 0, h: 0 };
    this.slots.set(frame.key, slot);
    try {
      const blob = await (await fetch(frame.url)).blob();
      // the bytes as they are: no colour management or premultiplication may touch the temperatures
      const bitmap = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (this.slots.get(frame.key) !== slot) {
        bitmap.close();
        return;
      }
      slot.bitmap = bitmap;
      this.map?.triggerRepaint();
    } catch {
      // the next refresh of the list tries again
      this.slots.delete(frame.key);
    }
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.gl = gl;
    this.pending = new PendingProgram(gl, VERTEX, FRAGMENT, 'satellite data');
    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    this.writeQuad();
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    for (const slot of this.slots.values()) slot.texture = null;
  }

  private writeQuad(): void {
    const gl = this.gl;
    const b = this.bounds;
    if (!gl || !this.vbo || !b) return;
    const x0 = mercatorUnitX(b.west), x1 = mercatorUnitX(b.east), y0 = mercatorUnitY(b.north), y1 = mercatorUnitY(b.south);
    const isGlobal = b.east - b.west >= 359.5;
    const verts: number[] = [];
    for (const dx of isGlobal ? [-2, -1, 0, 1, 2] : [-1, 0, 1]) {
      const a = x0 + dx;
      const c = x1 + dx;
      verts.push(a, y0, c, y0, a, y1, a, y1, c, y0, c, y1);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
  }

  onRemove(_map: MapLibreMap, gl: WebGL2RenderingContext): void {
    for (const slot of this.slots.values()) {
      slot.bitmap?.close();
      if (slot.texture) gl.deleteTexture(slot.texture);
    }
    this.slots.clear();
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.vao) gl.deleteVertexArray(this.vao);
    const handle = this.program ?? this.pending?.handle;
    if (handle) gl.deleteProgram(handle);
    if (this.lut) gl.deleteTexture(this.lut);
    this.lut = null;
    this.lutFor = '';
    this.pending = null;
    this.program = this.vbo = this.vao = null;
    this.map = null;
    this.gl = null;
  }

  private textureOf(gl: WebGL2RenderingContext, frame: SatelliteDataFrame): { texture: WebGLTexture; w: number; h: number } | null {
    const slot = this.slots.get(frame.key);
    if (!slot) return null;
    if (!slot.texture && slot.bitmap) {
      const { width, height } = slot.bitmap;
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, slot.bitmap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      slot.w = width;
      slot.h = height;
      slot.texture = tex;
      slot.bitmap.close();
      slot.bitmap = null;
    }
    return slot.texture ? { texture: slot.texture, w: slot.w, h: slot.h } : null;
  }

  /** Windy's infrared colours for this data's temperature scale, made once. */
  private lutTexture(gl: WebGL2RenderingContext): WebGLTexture {
    const key = `${this.scale.minK}|${this.scale.spanK}`;
    if (!this.lut || this.lutFor !== key) {
      if (this.lut) gl.deleteTexture(this.lut);
      this.lut = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, this.lut);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, windyInfraredTable(this.scale.minK, this.scale.spanK, 256));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.lutFor = key;
    }
    return this.lut;
  }

  render(gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.program) {
      const p = this.pending?.ready();
      if (!p) {
        if (this.pending) this.map?.triggerRepaint();
        return;
      }
      this.program = p;
      for (const name of ['u_matrix', 'u_a', 'u_b', 'u_box', 'u_size', 'u_mixB', 'u_hasB', 'u_opacity', 'u_mode', 'u_minK', 'u_spanK', 'u_src',
        'u_rangeR', 'u_rangeG', 'u_rangeB', 'u_gamma', 'u_lut', 'u_feather', 'u_hole', 'u_holeFeather']) {
        this.uniforms[name] = gl.getUniformLocation(p, name);
      }
    }
    const n = this.frames.length;
    const b = this.bounds;
    if (n === 0 || !b || this.opacity <= 0.001) return;
    const base = Math.min(Math.max(Math.floor(this.position), 0), n - 1);
    const frac = Math.min(Math.max(this.position - base, 0), 1);
    const a = this.textureOf(gl, this.frames[base]);
    if (!a) return;
    const next = frac > 0.001 && base + 1 < n ? this.textureOf(gl, this.frames[base + 1]) : null;
    const u = this.uniforms;
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, a.texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, next ? next.texture : a.texture);
    gl.uniformMatrix4fv(u['u_matrix'], false, options.defaultProjectionData.mainMatrix as unknown as Float32List);
    gl.uniform1i(u['u_a'], 0);
    gl.uniform1i(u['u_b'], 1);
    gl.uniform4f(u['u_box'], mercatorUnitX(b.west), mercatorUnitY(b.north), mercatorUnitX(b.east), mercatorUnitY(b.south));
    gl.uniform2i(u['u_size'], a.w, a.h);
    gl.uniform1f(u['u_mixB'], next ? frac : 0);
    gl.uniform1i(u['u_hasB'], next ? 1 : 0);
    gl.uniform1f(u['u_opacity'], this.opacity);
    gl.uniform1i(u['u_mode'], this.style.mode);
    gl.uniform1f(u['u_minK'], this.scale.minK);
    gl.uniform1f(u['u_spanK'], this.scale.spanK);
    const c = this.style.custom;
    const ch = (i: number) => c[i] ?? { source: 0, min: 180, max: 320, gamma: 1 };
    gl.uniform3i(u['u_src'], ch(0).source, ch(1).source, ch(2).source);
    gl.uniform2f(u['u_rangeR'], ch(0).min, ch(0).max);
    gl.uniform2f(u['u_rangeG'], ch(1).min, ch(1).max);
    gl.uniform2f(u['u_rangeB'], ch(2).min, ch(2).max);
    gl.uniform3f(u['u_gamma'], ch(0).gamma, ch(1).gamma, ch(2).gamma);
    const boxW = mercatorUnitX(b.east) - mercatorUnitX(b.west);
    gl.uniform1f(u['u_feather'], this.featherFraction > 0 ? boxW * this.featherFraction : 0);
    const h = this.holeBox;
    if (h && this.holeFeatherFraction > 0) {
      const hw = mercatorUnitX(h.east) - mercatorUnitX(h.west);
      gl.uniform4f(u['u_hole'], mercatorUnitX(h.west), mercatorUnitY(h.north), mercatorUnitX(h.east), mercatorUnitY(h.south));
      gl.uniform1f(u['u_holeFeather'], hw * this.holeFeatherFraction);
    } else {
      gl.uniform4f(u['u_hole'], 0, 0, 0, 0);
      gl.uniform1f(u['u_holeFeather'], 0);
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTexture(gl));
    gl.uniform1i(u['u_lut'], 2);
    const isGlobal = b.east - b.west >= 359.5;
    gl.drawArrays(gl.TRIANGLES, 0, isGlobal ? 30 : 18);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
  }
}
