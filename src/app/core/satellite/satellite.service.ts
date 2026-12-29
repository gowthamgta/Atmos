import { Injectable, OnDestroy, computed, signal } from '@angular/core';
import type { SatelliteWorkerRequest, SatelliteWorkerResponse, SatelliteDecodeRequest } from './satellite.worker';
import { CustomChannel, DEFAULT_CUSTOM, DataPack, OWN_SATELLITES, OwnIndex, OwnKind, OwnSatellite, autoKind, isDayKind, isShaderKind, readDataPack } from './own-products';
import { isPhone } from '../ui/device-profile';
import { GeoBounds, SATELLITE_BOUNDS, SATELLITE_HRV, SATELLITE_IR, SatelliteProduct, productForTime } from './satellite.config';
import { SatelliteHoverReading, classifyCloudTop, irTempToHeightKm } from './satellite-image';
import type { FlowField } from './satellite-flow';

export interface SatelliteFrame {
  timeMs: number;
  product: SatelliteProduct;
  /** Object URL or remote URL of the finished overlay picture. */
  url: string;
  /** How much cloud is where, for smooth optical-flow motion during playback (satellite-flow.ts). */
  motion?: unknown;
  /** South India regional product metadata and brightness-temperature data pack. */
  own: { kind: OwnKind; satellite: OwnSatellite; bounds: GeoBounds; dataUrl: string; dataBounds?: GeoBounds; minK: number; spanK: number };
}

const STEP_MS = 1100;
const HOLD_MS = 1800;
// Bound the initial load even if a fetch stalls or a worker never responds.
const SATELLITE_TIMEOUT_MS = 25_000;
const satelliteSignal = () => typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
  ? AbortSignal.timeout(SATELLITE_TIMEOUT_MS) : undefined;
const CHECK_MS = 2 * 60_000;
/** Frames newer than this use full 1 km resolution (larger screens, plus the newest 20 min on phones). */
const FULL_DETAIL_MS = 60 * 60_000;
const LOOP_MS = 4 * 3_600_000;
const FIRST_FRAMES = 3;

/**
 * South India Satellite feed (`rgb-h9/` Himawari-9 1 km & `rgb-msg/` Meteosat-9 1.25 km on `70..99°E, 2..20°N`),
 * loading only the regional box with optical-flow playback and on-demand 4-hour history.
 */
@Injectable({ providedIn: 'root' })
export class SatelliteService implements OnDestroy {
  readonly frames = signal<SatelliteFrame[]>([]);
  readonly flows = signal<(FlowField | null)[]>([]);
  private readonly flowCache = new Map<string, Promise<FlowField | null>>();
  private readonly flowDone = new Map<string, FlowField>();
  readonly position = signal(0);
  readonly playing = signal(false);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly opacity = signal(1);
  readonly hoverReading = signal<SatelliteHoverReading | null>(null);
  readonly historyRequested = signal(false);
  readonly active = signal(false);
  readonly source = signal<OwnKind>(autoKind(readOwnSatellite(), isDayNow()));
  private picked: OwnKind | null = null;
  readonly custom = signal<readonly CustomChannel[]>(readCustom());
  readonly ownSatellite = signal<OwnSatellite>(readOwnSatellite());
  readonly ownEmpty = signal<'night' | 'none' | null>(null);

  readonly current = computed<SatelliteFrame | null>(() => this.frames()[Math.round(this.position())] ?? null);
  readonly updatedAtMs = signal<number | null>(null);
  readonly updatedAgoMinutes = computed(() => {
    const at = this.updatedAtMs();
    return at !== null && this.current() ? Math.max(0, Math.round((this.now() - at) / 60_000)) : null;
  });
  readonly ageMinutes = computed(() => {
    const f = this.current();
    return f ? Math.max(0, Math.round((this.now() - f.timeMs) / 60_000)) : null;
  });

  private readonly now = signal(Date.now());
  private workers: Worker[] = [];
  private turn = 0;
  private nextRequest = 1;
  private readonly pending = new Map<number, (r: SatelliteWorkerResponse) => void>();
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private raf = 0;
  private loadToken = 0;
  private playWhenReady = false;
  private lastHoverCoords: { lat: number; lon: number } | null = null;
  private onVisible: (() => void) | null = null;
  private pack: { url: string; pack: DataPack } | null = null;
  private packLoading: string | null = null;
  private readonly ownRgb = new Map<string, Promise<SatelliteFrame | null>>();

  ngOnDestroy(): void {
    this.deactivate();
    if (this.onVisible && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisible);
      this.onVisible = null;
    }
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.pending.clear();
  }

  pickKind(kind: OwnKind): void {
    this.picked = kind;
    this.setSource(kind);
  }

  private wantedKind(): OwnKind {
    const kinds = OWN_SATELLITES[this.ownSatellite()].kinds;
    if (this.picked && kinds.includes(this.picked)) return this.picked;
    return autoKind(this.ownSatellite(), isDayNow());
  }

  setSource(source: OwnKind): void {
    if (this.source() === source) return;
    this.source.set(source);
    this.ownEmpty.set(null);
    if (this.active()) void this.load();
  }

  setOwnSatellite(sat: OwnSatellite): void {
    if (this.ownSatellite() === sat) return;
    this.ownSatellite.set(sat);
    try {
      localStorage.setItem('atmosiq.satellite.ownSatellite', sat);
    } catch {}
    this.pause();
    this.frames.set([]);
    const kind = this.wantedKind();
    if (kind !== this.source()) this.setSource(kind);
    else if (this.active()) void this.load();
  }

  setCustom(custom: readonly CustomChannel[]): void {
    this.custom.set(custom);
    try {
      localStorage.setItem('atmosiq.satellite.custom', JSON.stringify(custom));
    } catch {}
  }

  activate(): void {
    this.active.set(true);
    if (this.checkTimer === null) this.checkTimer = setInterval(() => void this.load(), CHECK_MS);
    if (this.clockTimer === null) this.clockTimer = setInterval(() => this.now.set(Date.now()), 30_000);
    this.now.set(Date.now());
    if (!this.onVisible && typeof document !== 'undefined') {
      this.onVisible = () => {
        if (document.visibilityState === 'visible' && this.active()) void this.load();
      };
      document.addEventListener('visibilitychange', this.onVisible);
    }
    void this.load();
  }

  deactivate(): void {
    this.active.set(false);
    this.pause();
    this.clearHover();
    if (this.checkTimer !== null) clearInterval(this.checkTimer);
    this.checkTimer = null;
    if (this.clockTimer !== null) clearInterval(this.clockTimer);
    this.clockTimer = null;
    this.loadToken++;
    this.loading.set(false);
    this.historyRequested.set(false);
    this.playWhenReady = false;
  }

  inspectAt(lat: number, lon: number): void {
    this.lastHoverCoords = { lat, lon };
    const own = this.current()?.own;
    if (own) this.inspectOwn(own, lat, lon);
    else this.hoverReading.set(null);
  }

  clearHover(): void {
    this.lastHoverCoords = null;
    if (this.hoverReading() !== null) this.hoverReading.set(null);
  }

  private inspectOwn(own: NonNullable<SatelliteFrame['own']>, lat: number, lon: number): void {
    const pack = this.pack?.url === own.dataUrl ? this.pack.pack : null;
    if (!pack) {
      this.hoverReading.set(null);
      if (this.packLoading !== own.dataUrl) {
        this.packLoading = own.dataUrl;
        void this.decodePack(own.dataUrl).then(p => {
          if (this.packLoading !== own.dataUrl) return;
          this.packLoading = null;
          if (p) this.pack = { url: own.dataUrl, pack: { ...p, bounds: own.dataBounds ?? own.bounds, minK: own.minK, spanK: own.spanK } };
          if (p && this.lastHoverCoords) this.inspectAt(this.lastHoverCoords.lat, this.lastHoverCoords.lon);
        });
      }
      return;
    }
    const k = readDataPack(pack, lat, lon);
    if (!k) {
      this.hoverReading.set(null);
      return;
    }
    const tempC = Math.round((k.ir - 273.15) * 10) / 10;
    const { label, color } = classifyCloudTop(tempC);
    this.hoverReading.set({ lat, lon, tempC, heightKm: irTempToHeightKm(tempC), label, color, measured: k });
  }

  private decodePack(url: string): Promise<{ w: number; h: number; rgb: Uint8Array } | null> {
    if (typeof Worker === 'undefined') return Promise.resolve(null);
    if (this.workers.length === 0) this.workers = Array.from({ length: SatelliteService.poolSize() }, () => this.createWorker());
    const worker = this.workers[this.turn++ % this.workers.length];
    const id = this.nextRequest++;
    return new Promise(resolve => {
      this.pending.set(id, r => resolve('pack' in r ? r.pack : null));
      worker.postMessage({ id, decode: url } satisfies SatelliteDecodeRequest);
    });
  }

  private async loadOwn(token: number, kind: OwnKind, satellite: OwnSatellite): Promise<void> {
    const base = OWN_SATELLITES[satellite].base;
    if (this.frames().length === 0) this.loading.set(true);
    this.failed.set(false);
    try {
      const res = await fetch(`${base}index.json?t=${Date.now()}`, { cache: 'no-cache', signal: satelliteSignal() });
      if (token !== this.loadToken) return;
      if (!res.ok) throw new Error(String(res.status));
      const index = (await res.json()) as OwnIndex;
      const published = Date.parse(res.headers.get('last-modified') ?? '');
      if (Number.isFinite(published)) this.updatedAtMs.set(published);
      if (token !== this.loadToken || this.source() !== kind || this.ownSatellite() !== satellite) return;

      // Fall back seamlessly to Himawari-9 if Meteosat-9 is missing or stale (> 75 min) and user hasn't locked MSG
      const newestFrameTime = index.frames?.length ? Date.parse(index.frames[index.frames.length - 1].time) : 0;
      const isStale = !newestFrameTime || (Date.now() - newestFrameTime) > 75 * 60_000;
      if (isStale && satellite === 'msg' && localStorage.getItem('atmosiq.satellite.ownSatellite') !== 'msg') {
        this.setOwnSatellite('h9');
        return;
      }
      const following = this.position() >= this.frames().length - 1;
      let shown: OwnKind = kind;
      if (kind === 'rgb') {
        if (index.frames.some(f => f.files.rgb)) {
          await this.loadOwnRgb(token, index, satellite, base, following);
          return;
        }
        const colour: OwnKind = satellite === 'msg' ? 'natural' : 'truecolor';
        shown = index.frames.some(f => f.files[colour]) ? colour : 'infrared';
      }
      const picture = isShaderKind(shown) ? 'data' : shown;
      const list: SatelliteFrame[] = [];
      for (const f of loopFrames(index.frames, this.historyRequested())) {
        const file = f.files[picture];
        const data = f.files.data;
        const timeMs = Date.parse(f.time);
        if (!file || !data || !Number.isFinite(timeMs)) continue;
        list.push({
          timeMs,
          product: isDayKind(shown) ? SATELLITE_HRV : SATELLITE_IR,
          url: base + file,
          own: { kind: shown, satellite, bounds: index.bounds, dataUrl: base + data, minK: index.data.minK, spanK: index.data.spanK },
        });
      }
      this.setLoop(list, following);
      this.flows.set([]);
      this.ownEmpty.set(list.length === 0 ? (isDayKind(kind) && index.frames.length > 0 ? 'night' : 'none') : null);
    } catch {
      if (token === this.loadToken) this.failed.set(this.frames().length === 0);
    } finally {
      if (token === this.loadToken) this.loading.set(false);
    }
  }

  private async loadOwnRgb(token: number, index: OwnIndex, satellite: OwnSatellite, base: string, following: boolean): Promise<void> {
    const newest = Date.parse(index.frames[index.frames.length - 1]?.time ?? '');
    const items = loopFrames(index.frames, this.historyRequested())
      .map(f => {
        const timeMs = Date.parse(f.time);
        const full = (!isPhone() && newest - timeMs <= FULL_DETAIL_MS) || (newest - timeMs <= 20 * 60_000);
        return { timeMs, file: (full ? f.files.rgb : f.files.rgb_lo) ?? f.files.rgb ?? f.files.rgb_lo, data: f.files.data };
      })
      .filter((f): f is { timeMs: number; file: string; data: string } => Number.isFinite(f.timeMs) && !!f.file && !!f.data);
    if (items.length === 0) {
      this.frames.set([]);
      this.ownEmpty.set(index.frames.length > 0 ? 'night' : 'none');
      return;
    }
    this.ownEmpty.set(null);
    const build = (it: (typeof items)[number]): Promise<SatelliteFrame | null> => {
      const url = base + it.file;
      let p = this.ownRgb.get(url);
      if (!p) {
        p = fetch(url, { signal: satelliteSignal() })
          .then(r => (r.ok ? r.blob() : null))
          .then(blob => (blob ? this.process(blob) : null))
          .then(res => res && {
            timeMs: it.timeMs,
            product: SATELLITE_HRV,
            url: res.url,
            motion: res.motion,
            own: { kind: 'rgb', satellite, bounds: SATELLITE_BOUNDS, dataBounds: index.bounds, dataUrl: base + it.data, minK: index.data.minK, spanK: index.data.spanK },
          } satisfies SatelliteFrame)
          .catch(() => null);
        p.then(f => { if (!f) this.ownRgb.delete(url); });
        this.ownRgb.set(url, p);
      }
      return p;
    };
    const publish = async (): Promise<void> => {
      const built = (await Promise.all(items.map(it => (this.ownRgb.has(base + it.file) ? build(it) : Promise.resolve(null))))).filter((f): f is SatelliteFrame => !!f);
      if (token !== this.loadToken || this.source() !== 'rgb' || this.ownSatellite() !== satellite) return;
      if (!built.length) return; // Keep a usable previous frame during a failed refresh.
      this.loading.set(false);
      this.setLoop(built, following);
      void this.updateFlows(built);
    };
    await build(items[items.length - 1]);
    if (token !== this.loadToken) return;
    await publish();
    for (let i = items.length - 2; i >= 0; i -= 3) {
      await Promise.all(items.slice(Math.max(0, i - 2), i + 1).map(build));
      if (token !== this.loadToken) return;
      await publish();
    }
    if (token !== this.loadToken) return;
    if (!this.frames().length) this.failed.set(true);
    const keep = new Set(items.map(it => base + it.file));
    for (const [url, p] of this.ownRgb) {
      if (keep.has(url) || !url.startsWith(base)) continue;
      this.ownRgb.delete(url);
      void p.then(f => f && URL.revokeObjectURL(f.url));
    }
  }

  async load(): Promise<void> {
    const token = ++this.loadToken;
    const kind = this.wantedKind();
    if (kind !== this.source()) {
      this.source.set(kind);
      this.frames.set([]);
    }
    return this.loadOwn(token, kind, this.ownSatellite());
  }

  requestHistory(): void {
    if (this.historyRequested()) return;
    this.historyRequested.set(true);
    if (this.active()) void this.load();
  }

  private setLoop(list: SatelliteFrame[], following: boolean): void {
    const old = this.frames();
    const shift = old.length > 0 && list.length > 0 ? list.filter(f => f.timeMs < old[0].timeMs).length - old.filter(f => f.timeMs < list[0].timeMs).length : 0;
    const onNewest = old.length > 0 ? this.position() >= old.length - 1 : following;
    this.frames.set(list);
    const top = Math.max(0, list.length - 1);
    this.position.update(p => (onNewest ? top : Math.min(Math.max(p + shift, 0), top)));
    if (this.playWhenReady && list.length >= 2) {
      this.playWhenReady = false;
      this.play();
    }
  }

  private process(picture: Blob): Promise<{ url: string; motion?: unknown } | null> {
    if (typeof Worker === 'undefined') return Promise.resolve(null);
    if (this.workers.length === 0) this.workers = Array.from({ length: SatelliteService.poolSize() }, () => this.createWorker());
    const worker = this.workers[this.turn++ % this.workers.length];
    const id = this.nextRequest++;
    return new Promise(resolve => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, SATELLITE_TIMEOUT_MS);
      this.pending.set(id, r => {
        clearTimeout(timeout);
        resolve('png' in r ? { url: URL.createObjectURL(r.png), motion: r.motion } : null);
      });
      worker.postMessage({ id, picture } satisfies SatelliteWorkerRequest);
    });
  }

  private async updateFlows(list: readonly SatelliteFrame[]): Promise<void> {
    const keyOf = (i: number) => `${list[i].url}|${list[i + 1].url}`;
    const show = () => {
      if (this.frames() !== list) return;
      this.flows.set(list.map((_, i) => (i + 1 < list.length ? this.flowDone.get(keyOf(i)) ?? null : null)));
    };
    show();
    for (const key of [...this.flowCache.keys()]) if (!list.some((_, i) => i + 1 < list.length && keyOf(i) === key)) { this.flowCache.delete(key); this.flowDone.delete(key); }
    for (let i = 0; i + 1 < list.length; i++) {
      const a = list[i];
      const b = list[i + 1];
      if (!a.motion || !b.motion || a.product.id !== b.product.id) continue;
      const key = keyOf(i);
      if (!this.flowCache.has(key)) this.flowCache.set(key, this.flowBetween(a.motion, b.motion));
      const field = await this.flowCache.get(key)!;
      if (field) this.flowDone.set(key, field);
      show();
    }
  }

  private flowBetween(a: unknown, b: unknown): Promise<FlowField | null> {
    if (typeof Worker === 'undefined') return Promise.resolve(null);
    if (this.workers.length === 0) this.workers = Array.from({ length: SatelliteService.poolSize() }, () => this.createWorker());
    const worker = this.workers[this.turn++ % this.workers.length];
    const id = this.nextRequest++;
    return new Promise(resolve => {
      this.pending.set(id, r => resolve('field' in r ? r.field : null));
      worker.postMessage({ id, flow: { a: a as never, b: b as never } });
    });
  }

  private static poolSize(): number {
    const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2;
    return !isPhone() && cores >= 6 ? 2 : 1;
  }

  private createWorker(): Worker {
    const worker = new Worker(new URL('./satellite.worker', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<SatelliteWorkerResponse>) => {
      const done = this.pending.get(e.data.id);
      this.pending.delete(e.data.id);
      done?.(e.data);
    };
    return worker;
  }

  setFrame(i: number): void {
    const n = this.frames().length;
    if (n > 0) this.position.set(Math.min(Math.max(Math.round(i), 0), n - 1));
  }

  step(delta: number): void {
    this.pause();
    const n = this.frames().length;
    if (n === 0) return;
    this.setFrame(Math.round(this.position()) + delta);
  }

  togglePlay(): void {
    if (this.playing()) this.pause();
    else this.play();
  }

  play(): void {
    if (this.playing()) return;
    this.requestHistory();
    if (this.frames().length < 2) {
      this.playWhenReady = true;
      return;
    }
    if (typeof requestAnimationFrame !== 'function') return;
    this.playing.set(true);
    if (this.position() >= this.frames().length - 1) this.position.set(0);
    let last = performance.now();
    let hold = 0;
    const tick = (now: number) => {
      if (!this.playing()) return;
      const dt = Math.min(now - last, 100);
      last = now;
      const top = this.frames().length - 1;
      if (hold > 0) {
        hold -= dt;
        if (hold <= 0) this.position.set(0);
      } else {
        const p = this.position() + dt / STEP_MS;
        if (p >= top) {
          this.position.set(top);
          hold = HOLD_MS;
        } else {
          this.position.set(p);
        }
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  pause(): void {
    this.playing.set(false);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.position.update(p => Math.round(p));
  }
}

function isDayNow(): boolean {
  return productForTime(Date.now()).id === 'hrv';
}

function readCustom(): readonly CustomChannel[] {
  try {
    const v = JSON.parse(localStorage.getItem('atmosiq.satellite.custom') ?? 'null');
    if (Array.isArray(v) && v.length === 3 && v.every(c => [c.source, c.min, c.max, c.gamma].every(x => typeof x === 'number'))) return v;
  } catch {}
  return DEFAULT_CUSTOM;
}

function readOwnSatellite(): OwnSatellite {
  try {
    const pref = localStorage.getItem('atmosiq.satellite.ownSatellite');
    return pref === 'msg' ? 'msg' : 'h9';
  } catch {
    return 'h9';
  }
}

function loopFrames<T extends { time: string }>(frames: readonly T[], history: boolean): T[] {
  if (frames.length === 0) return [];
  if (!history) return frames.slice(-FIRST_FRAMES);
  const newest = Date.parse(frames[frames.length - 1].time);
  let lastKept = Infinity;
  const out: T[] = [];
  for (let i = frames.length - 1; i >= 0; i--) {
    const t = Date.parse(frames[i].time);
    if (newest - t > LOOP_MS) break;
    if (isPhone() && newest - t > FULL_DETAIL_MS && lastKept - t < 29 * 60_000) continue;
    out.unshift(frames[i]);
    lastKept = t;
  }
  return out;
}
