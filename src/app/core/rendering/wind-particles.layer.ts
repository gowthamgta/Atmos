import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl';
import { AdaptiveCount, INSTANCE_FLOATS, ParticleSystem, ViewState, WindFrame } from '../forecast/particle-system';
import { PendingProgram } from './gl-program';

/**
 * Each particle is an instanced liquid silk ribbon of TAIL_SEGMENTS pieces: a teardrop luminous head tapering along its curved path.
 * Velocity bends smoothly from earlier (tail) to current (head), with a pearlescent glassy filament edge at 60 FPS in a single draw call.
 */
const VERTEX = `#version 300 es
uniform mat4 u_matrix;
uniform vec2 u_css;       // map size in CSS pixels
uniform float u_tail;     // tail length in seconds of travel
uniform float u_half;     // half line width in CSS pixels, with the softened edge
in vec2 a_corner;         // x: 0 head .. 1 tail; y: -1 / +1 side
in vec2 a_pos;            // mercator position of the head (per instance)
in vec2 a_vel;            // screen velocity in px/s, y down (per instance)
in float a_alpha;         // (per instance)
in vec2 a_prev;           // the earlier screen velocity (per instance)
out float v_alpha;
out float v_side;         // distance from centerline in CSS pixels
out float v_half;         // local tapered half-width in CSS pixels
out float v_lum;          // subtle fluid brightness modulation
void main() {
  vec4 clip = u_matrix * vec4(a_pos, 0.0, 1.0);
  float t = a_corner.x;
  vec2 along = -u_tail * (a_vel * t + (a_prev - a_vel) * (0.5 * t * t));
  vec2 d = mix(a_vel, a_prev, t);
  float speed = length(d);
  vec2 dir = speed > 0.001 ? d / speed : vec2(1.0, 0.0);
  vec2 perp = vec2(-dir.y, dir.x);
  // Liquid teardrop taper: gently rounded droplet near the head (t=0..0.18), silky thread toward the tail (t=1)
  float taper = mix(1.0, 0.22, t) * (1.0 + 0.18 * smoothstep(0.32, 0.0, t));
  float halfT = u_half * taper;
  vec2 offsetPx = along + perp * halfT * a_corner.y;
  vec2 ndc = vec2(offsetPx.x / (u_css.x * 0.5), -offsetPx.y / (u_css.y * 0.5));
  gl_Position = clip + vec4(ndc * clip.w, 0.0, 0.0);
  float tailFade = pow(1.0 - t, 1.35);
  v_alpha = a_alpha * tailFade;
  v_side = halfT * a_corner.y;
  v_half = halfT;
  v_lum = clamp(length(a_vel) / 85.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
in float v_alpha;
in float v_side;
in float v_half;
in float v_lum;
out vec4 outColor;
void main() {
  float dist = abs(v_side);
  float edge = 1.0 - smoothstep(max(0.05, v_half - 1.15), v_half, dist);
  float core = smoothstep(v_half * 0.65, 0.0, dist);
  float a = v_alpha * edge * (0.72 + 0.28 * core);
  // Subtle crystal pearl tint: crisp sky-ice core over translucent outer aura
  vec3 tint = mix(vec3(0.88, 0.96, 1.0), vec3(1.0), 0.5 + 0.35 * core + 0.15 * v_lum);
  outColor = vec4(tint * a, a);
}`;

/** Pieces of each tail (smooth liquid spline curvature). */
const TAIL_SEGMENTS = 8;
/** The ribbon's corners: (t, side) from the head (t = 0) to the tail (t = 1), as a triangle strip. */
const RIBBON = new Float32Array(Array.from({ length: TAIL_SEGMENTS + 1 }, (_, k) => [k / TAIL_SEGMENTS, -1, k / TAIL_SEGMENTS, 1]).flat());

const TAIL_SECONDS = 0.42; // longer fluid silk trails (curving gently across synoptic & mesoscale flows)
const LINE_WIDTH_CSS_PX = 1.65;
const MIN_COUNT = 2000;

/** MapLibre custom layer animating wind as particle streaks over the map. */
export class WindParticlesLayer implements CustomLayerInterface {
  readonly id: string;
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  private map: MapLibreMap | null = null;
  private pending: PendingProgram | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private cornerBuf: WebGLBuffer | null = null;
  private instanceBuf: WebGLBuffer | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private system: ParticleSystem;
  private instances: Float32Array;
  private readonly budget: AdaptiveCount;
  private wind: WindFrame | null = null;
  private visible = false;
  private needsReset = true;
  private lastTime = 0;

  constructor(idOrCount: string | number = 'forecast-wind-particles', maxCount = 16000) {
    if (typeof idOrCount === 'number') {
      this.id = 'forecast-wind-particles';
      maxCount = idOrCount;
    } else {
      this.id = idOrCount;
    }
    this.system = new ParticleSystem(maxCount);
    this.instances = new Float32Array(maxCount * INSTANCE_FLOATS);
    this.budget = new AdaptiveCount(Math.min(MIN_COUNT, Math.max(500, Math.floor(maxCount * 0.4))), maxCount);
  }

  /** The smoothed time between frames, for the performance meter. */
  get frameMs(): number {
    return this.budget.frameMs;
  }

  /** Current particle budget (reduced automatically on slow devices). */
  get particleCount(): number {
    return this.system.count;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.lastTime = 0;
    this.budget.reset();
    this.map?.triggerRepaint();
  }

  /** New wind data (or just a new time blend of the same data). */
  setWind(wind: WindFrame | null): void {
    const prevGrid = this.wind?.global?.grid ?? this.wind?.grid;
    const nextGrid = wind?.global?.grid ?? wind?.grid;
    const gridChanged = !this.wind || !wind || prevGrid !== nextGrid;
    this.wind = wind;
    if (gridChanged) this.needsReset = true;
    this.map?.triggerRepaint();
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.program = null;
    this.pending = new PendingProgram(gl, VERTEX, FRAGMENT, 'wind-particles', ['a_corner', 'a_pos', 'a_vel', 'a_alpha', 'a_prev']);

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    this.cornerBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuf);
    gl.bufferData(gl.ARRAY_BUFFER, RIBBON, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.instanceBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.instances.byteLength, gl.DYNAMIC_DRAW);
    const stride = INSTANCE_FLOATS * 4;
    const layout: [number, number, number][] = [[1, 2, 0], [2, 2, 8], [3, 1, 16], [4, 2, 20]];
    for (const [loc, size, offset] of layout) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindVertexArray(null);
  }

  onRemove(_map: MapLibreMap, gl: WebGL2RenderingContext): void {
    if (this.cornerBuf) gl.deleteBuffer(this.cornerBuf);
    if (this.instanceBuf) gl.deleteBuffer(this.instanceBuf);
    if (this.vao) gl.deleteVertexArray(this.vao);
    const handle = this.program ?? this.pending?.handle;
    if (handle) gl.deleteProgram(handle);
    this.pending = null;
    this.cornerBuf = this.instanceBuf = this.vao = this.program = null;
    this.uniforms = {};
    this.map = null;
  }

  render(gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    const map = this.map;
    if (!map || !this.visible || !this.wind) return;
    if (!this.program) {
      const ready = this.pending?.ready();
      if (!ready) {
        map.triggerRepaint();
        return;
      }
      this.program = ready;
      for (const name of ['u_matrix', 'u_css', 'u_tail', 'u_half']) this.uniforms[name] = gl.getUniformLocation(ready, name);
    }

    const now = performance.now();
    // the real time between frames (up to a tenth of a second: a slower device's flow keeps its speed instead of crawling; a longer gap is a
    // hidden tab or a pause)
    const dt = this.lastTime ? Math.min((now - this.lastTime) / 1000, 0.1) : 0;
    this.lastTime = now;
    const next = this.budget.update(now, dt * 1000, this.system.count);
    if (next !== null) this.system.setCount(next);

    const b = map.getBounds();
    const view: ViewState = { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth(), zoom: map.getZoom() };
    if (this.needsReset) {
      this.system.reset(view, this.wind.global?.grid ?? this.wind.grid);
      this.needsReset = false;
    }
    this.system.step(dt, this.wind, view);
    const n = this.system.writeInstances(this.instances, view);
    if (n === 0) {
      map.triggerRepaint();
      return;
    }

    const canvas = map.getCanvas();
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.instances, 0, n * INSTANCE_FLOATS);
    gl.uniformMatrix4fv(this.uniforms['u_matrix'], false, options.defaultProjectionData.mainMatrix as unknown as Float32List);
    gl.uniform2f(this.uniforms['u_css'], canvas.clientWidth, canvas.clientHeight);
    gl.uniform1f(this.uniforms['u_tail'], TAIL_SECONDS);
    gl.uniform1f(this.uniforms['u_half'], LINE_WIDTH_CSS_PX / 2 + 0.6); // the soft edge lies outside the line's own width
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, RIBBON.length / 2, n);
    gl.bindVertexArray(null);

    map.triggerRepaint(); // keep animating
  }
}
