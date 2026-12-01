import { Injectable, signal, computed, effect, inject, untracked, OnDestroy } from '@angular/core';
import {
  IMD_RADAR_STATIONS,
  RadarStationConfig,
  RadarProductKey,
  RadarObservationTiming,
  RadarHoverInfo,
  RadarFieldData,
  ProcessedRadarResult
} from '../domain/models/radar.model';

import { RADAR_FIELD_SIZE, layoutMatches, looksLikeRadar, processRadarPixels } from './radar-process';
import { rainViewerDbzFromRgba } from './radar-field';
import { LOWEST_SWEEP_DEG, beamsOverPlace, isRainAloft } from './radar-beam';
import { HistoryHandle, RadarProcessor, StillResult } from './radar-processor';
import { animationFile, gifFrameTimestamps, historySlots, recentFrames, scanForSlot } from './radar-history';
import { stampEpoch, type StampTime } from './radar-stamp';
import { MosaicSource, RadarCompute } from './radar-compute';
import { decodeRadarGif } from './radar-gif-decode';
import { cachedRadarPicture, keepRadarPicture } from './radar-picture-cache';
import { classifyDbzEcho, inspectRadar } from './radar-inspector';
import { readHiddenStations, writeHiddenStations } from './radar-station-prefs';
import { IMD_WRITE_GAP_MS, LOOK_LEAD_MS, extractRadarIsoTimestamp, pictureNotDue, radarTimingFromDate, scanNotDue } from './radar-timing';
import { TrackingGrid, sampleToGrid, trackingGrid } from './storm-tracking';
import { isPhone, radarMosaicMaxPx } from '../ui/device-profile';
import { MAX_SCAN_AGE_MIN, MOSAIC_KM_PER_PX, isObservationEligible, type MosaicRing, ringKey } from './radar-mosaic';
import { MARSHALL_PALMER_A, lastHourRain, lastHourRainFromSamples } from './radar-sample';
import { MapLayerService } from './map-layer.service';

export interface RainViewerFrame {
  time: number;
  path: string;
}

export interface RainViewerApiResponse {
  version: string;
  generated: number;
  host: string;
  radar: {
    past: RainViewerFrame[];
    nowcast?: RainViewerFrame[];
  };
}

const RAINVIEWER_TILE_MAX_ZOOM = 7;
const MAX_RV_TILE_CACHE = 24;

export { rainViewerDbzFromRgba };

/** Converts lat/lng to Web Mercator slippy-map tile coordinates and pixel offsets (256 px tiles). */
export function rainViewerTileCoords(lat: number, lng: number, z = RAINVIEWER_TILE_MAX_ZOOM): { z: number; x: number; y: number; px: number; py: number } {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const normLng = ((((lng + 180) % 360) + 360) % 360) - 180;
  const n = 2 ** z;
  const fx = ((normLng + 180) / 360) * n;
  const rad = (clampedLat * Math.PI) / 180;
  const fy = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  const x = Math.max(0, Math.min(n - 1, Math.floor(fx)));
  const y = Math.max(0, Math.min(n - 1, Math.floor(fy)));
  const px = Math.max(0, Math.min(255, Math.floor((fx - x) * 256)));
  const py = Math.max(0, Math.min(255, Math.floor((fy - y) * 256)));
  return { z, x, y, px, py };
}

/** What the map shows for the radar: the mosaic's intensity (one byte per pixel) placed by its corners, and its time. */
export interface RadarDisplayFrame {
  field: Uint8Array;
  /** How fully each pixel is drawn (255: in full): an echo older than another radar's scan of the same place is fainter. Absent: all in full. */
  fade?: Uint8Array;
  width: number;
  height: number;
  coordinates: [[number, number], [number, number], [number, number], [number, number]];
  timeMs: number | null;
  tileUrl?: string;
}

/** One step of the one-hour loop: its picture and the intensity on the ~4 km storm-tracking grid. */
export interface RadarHistoryFrame extends RadarDisplayFrame {
  timeMs: number;
  track: Float32Array;
}

/** What the radar panel shows: one product on its own, or every station's stack (`all`). */
export type RadarView = RadarProductKey | 'all';

/**
 * The stack (the owner, 24 Oct 2026: "first ppz for coverage, on top of that caz and on top of that ppi ... circle inside circle"): each
 * station's PPI inside, its CAZ around that and its PPZ outside, each with its own scan time. Listed inside out.
 */
export const STACK_PRODUCTS: readonly RadarProductKey[] = ['ppi', 'caz', 'ppz'];
/**
 * The rings of one station's stack from the products that have a picture to show (`has`): PPI, then CAZ, then PPZ, each drawn from the
 * range of the one inside it (blended with it over RING_BLEND_KM, radar-mosaic.ts); a product that reaches no further than the one inside
 * it is left out.
 */
export function stackRings(station: RadarStationConfig, has: (p: RadarProductKey) => boolean): [RadarProductKey, MosaicRing][] {
  // the owner's order (1 Nov 2026): PPI innermost, CAZ around it, PPZ outside; a product that is missing (or too old: `has` is false) leaves
  // its ring to the next one out, and each product covers only beyond what one before it reaches (Hyderabad's PPZ reaches 150 km, less
  // than its CAZ: its CAZ is kept, not covered by the PPZ)
  const order = STACK_PRODUCTS.filter(p => has(p) && !station.products[p]?.unmeasured);
  const out: [RadarProductKey, MosaicRing][] = [];
  let reach = 0;
  for (const p of order) {
    const km = station.products[p].rangeKm;
    if (km <= reach) continue;
    out.push([p, { product: p, innerKm: reach, outermost: false }]);
    reach = km;
  }
  if (out.length > 0) out[out.length - 1][1].outermost = true;
  return out;
}

/** The product whose picture stands for a station in the stack (its scan time and its online state): CAZ, else PPZ, else PPI. */
export function stackPrimary(station: RadarStationConfig): RadarProductKey | null {
  return (['caz', 'ppz', 'ppi'] as const).find(p => !station.products[p]?.unmeasured) ?? null;
}

const yieldToBrowser = () => new Promise<void>(r => setTimeout(r, 0));

export { RADAR_COLOR_STOPS, sampleRadarColorRamp } from './radar-field';

export { removeRadialInterference } from './radar-process';
export { IMD_WRITE_GAP_MS, pictureNotDue, scanNotDue } from './radar-timing';


@Injectable({ providedIn: 'root' })
export class RadarService implements OnDestroy {
  readonly stations = IMD_RADAR_STATIONS;

  // Active Station & Product Signals
  readonly activeStationId = signal<string>('karaikal');
  readonly activeStation = computed<RadarStationConfig>(() => {
    const id = this.activeStationId();
    return this.stations.find(s => s.id === id) || this.stations[0];
  });

  /**
   * The radars turned off in the panel: left out of the mosaic, the loop and the readout. Their pictures are still fetched, so
   * turning one back on shows it at once. Both can be off (the map then shows no radar). Remembered between visits.
   */
  readonly hiddenStations = signal<ReadonlySet<string>>(readHiddenStations());

  /** The view in the panel: every station's stack (the default), or one product on its own. */
  readonly activeView = signal<RadarView>('all');
  readonly stacked = computed(() => this.activeView() === 'all');
  /** The product on show; for the stack, the CAZ (the loop's animations, the stations' scan times and their online state). */
  readonly activeProduct = computed<RadarProductKey>(() => {
    const v = this.activeView();
    return v === 'all' ? 'caz' : v;
  });
  /** The product whose range the beams and the coverage are worked out to: the stack's outermost (PPZ) in the All view. */
  readonly coverageProduct = computed<RadarProductKey>(() => (this.stacked() ? 'ppz' : this.activeProduct()));
  /** The stack's pictures, by `stationId:product` (every product of the stack, the primary one too). */
  readonly ringResults = signal<Map<string, ProcessedRadarResult>>(new Map());
  readonly transparentMode = signal<boolean>(true);
  readonly radarOpacity = signal<number>(1.0);

  // Dynamic Live Clock & Freshness State
  readonly liveClock = signal<number>(Date.now());
  readonly liveTimeString = computed(() =>
    new Date(this.liveClock()).toLocaleTimeString('en-IN', {
      hour12: true,
      timeZone: 'Asia/Kolkata'
    })
  );

  // Per-Station Observation Timing & Display Signals
  readonly stationTimings = signal<Map<string, RadarObservationTiming>>(new Map());
  // Stations whose latest image is not a radar sweep (e.g. IMD "under maintenance" placeholder)
  readonly unavailableStations = signal<Set<string>>(new Set());
  readonly lastSyncTime = signal<string | null>(null);
  readonly isRefreshing = signal<boolean>(false);
  readonly allRadarResults = signal<Map<string, ProcessedRadarResult>>(new Map());
  readonly compositeMosaic = signal<ProcessedRadarResult | null>(null);
  readonly hoverInfo = signal<RadarHoverInfo | null>(null);

  // ── RainViewer Global Radar Integration ──
  readonly rainViewerData = signal<RainViewerApiResponse | null>(null);

  // ── One-hour loop ──
  readonly history = signal<RadarHistoryFrame[]>([]);
  readonly historyLoading = signal(false);
  /** 0..1 while the loop is being built. */
  readonly historyProgress = signal(1);
  /** Loop position: an index into `history`, or null for the live picture. */
  readonly playIndex = signal<number | null>(null);
  readonly playing = signal(false);
  /** Where the radar's clock is, as one number along the strip: the loop's frames, then the live picture. */
  readonly cursor = computed(() => this.playIndex() ?? this.history().length);
  /** The last position of the strip: the live picture. */
  readonly cursorMax = computed(() => this.history().length);
  /** Loop available for RainViewer global radar. */
  readonly historyAvailable = computed(() => true);

  /** True when global RainViewer tiles are allowed ("Both" radars on and stacked mosaic active). */
  readonly useRainViewer = computed<boolean>(() => this.stacked() && this.hiddenStations().size === 0);

  /** Active tile URL for RainViewer raster tiles in MapLibre GL. */
  readonly activeTileUrl = computed<string | null>(() => {
    if (!this.useRainViewer()) return null;
    const live = this.compositeMosaic();
    if (live?.timing && !isObservationEligible(live.timing, this.liveClock())) return null;
    const pi = this.playIndex();
    if (pi !== null) {
      const h = this.history();
      const f = h[pi];
      if (f && (f as any).tileUrl) return (f as any).tileUrl;
    }
    if (live && (live as any).tileUrl) return (live as any).tileUrl;
    const rv = this.rainViewerData();
    if (rv) {
      const host = rv.host || 'https://tilecache.rainviewer.com';
      const past = rv.radar?.past ?? [];
      if (past.length > 0) {
        const frame = pi !== null && past[pi] ? past[pi] : past[past.length - 1];
        const frameTiming = radarTimingFromDate(new Date(frame.time * 1000), 'rainviewer', false);
        if (!isObservationEligible(frameTiming, this.liveClock())) return null;
        return `${host}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`;
      }
    }
    return null;
  });

  /** The live picture as it is drawn, or null when there is none. */
  readonly liveFrame = computed<RadarDisplayFrame | null>(() => {
    const live = this.compositeMosaic();
    if (live && !isObservationEligible(live.timing, this.liveClock())) return null;
    const tileUrl = this.useRainViewer() ? ((live as any)?.tileUrl ?? this.activeTileUrl()) : undefined;
    if (!live && !tileUrl) return null;
    if (!tileUrl && !live?.displayField?.length) return null;
    return {
      field: live?.displayField ?? new Uint8Array(0),
      fade: live?.displayFade,
      width: live?.fieldData?.cropW ?? 256,
      height: live?.fieldData?.cropH ?? 256,
      coordinates: live?.coordinates ?? [[70, 20], [99, 20], [99, 2], [70, 2]],
      timeMs: live?.timing?.epochMs ?? null,
      tileUrl: tileUrl || undefined,
    };
  });
  /** The picture on the map: a loop frame while one is chosen, otherwise the live composite. */
  readonly displayed = computed<RadarDisplayFrame | null>(() => {
    const i = this.playIndex();
    const frame = i === null ? null : this.history()[i];
    if (frame) return frame;
    return this.liveFrame();
  });
  /** Fixed ~4 km grid over every radar's coverage, for storm tracking (the same for every loop frame). */
  readonly trackGrid = computed<TrackingGrid>(() => {
    const product = this.coverageProduct();
    let s = 90, w = 180, n = -90, e = -180;
    for (const st of this.stations) {
      const [[bs, bw], [bn, be]] = st.products[product].bounds;
      s = Math.min(s, bs); w = Math.min(w, bw); n = Math.max(n, bn); e = Math.max(e, be);
    }
    return trackingGrid(s, w, n, e);
  });
  private historyToken = 0;
  private playTimer: ReturnType<typeof setInterval> | null = null;

  /** When the radar on the map was made: the workflow run's time (its manifest), else, with the app's own pictures, the newest scan's. */
  readonly updatedAtMs = signal<number | null>(null);
  /** Minutes since then (null: nothing yet). */
  readonly updatedAgoMinutes = computed<number | null>(() => {
    const live = this.compositeMosaic();
    const at = live && live === this.workflowComposite ? this.updatedAtMs() : live?.timing?.epochMs ?? null;
    return at ? Math.max(0, Math.floor((this.liveClock() - at) / 60_000)) : null;
  });

  // Active Station Timing & Freshness (Independent per-station tracking)
  readonly activeStationTiming = computed<RadarObservationTiming | null>(() => {
    const id = this.activeStationId();
    return this.stationTimings().get(id) || null;
  });

  readonly activeStationAgeMinutes = computed<number | null>(() => {
    const timing = this.activeStationTiming();
    if (!timing?.epochMs) return null;
    return Math.max(0, Math.floor((this.liveClock() - timing.epochMs) / 60000));
  });

  readonly activeStationFreshness = computed<'fresh' | 'recent' | 'stale' | 'offline' | 'syncing'>(() => {
    if (this.unavailableStations().has(this.activeStationId())) return 'offline';
    const age = this.activeStationAgeMinutes();
    if (age === null) return 'syncing';
    if (age <= 20) return 'fresh';
    if (age <= 45) return 'recent';
    return 'offline';
  });

  readonly observationTiming = this.activeStationTiming;

  readonly displayedStationsCount = computed<number>(() => {
    let count = 0;
    for (const [, res] of this.allRadarResults()) {
      if (res.isDisplayed !== false && res.fieldData) count++;
    }
    return count;
  });

  private autoRefreshTimer: any = null;
  private liveClockTimer: any = null;
  private currentRequestId = 0;
  private mosaicTimer: ReturnType<typeof setTimeout> | null = null;
  // Last processed sweep per station, keyed by a hash of the GIF bytes. IMD writes new pictures
  // about every five minutes, so most 1-minute refreshes can reuse the previous result.
  private sweepCache = new Map<string, { key: string; result: ProcessedRadarResult | null }>();
  /** The scan time read off each picture that prints it (see radar-stamp.ts), kept per picture so an unchanged one is not decoded again. */
  private stampCache = new Map<string, { hash: string; time: StampTime | null }>();
  /**
   * Per station and product (`stationId:product`): when its newest picture was written (the file's Last-Modified time) and
   * when it was last asked for. They decide when the station is asked for again (see pictureNotDue).
   */
  private readonly pictureWrittenAt = new Map<string, number>();
  private readonly pictureFetchedAt = new Map<string, number>();
  /** Decodes the pictures and builds their intensity fields in web workers (see radar-processor.ts). */
  private readonly processor = new RadarProcessor();

  private readonly layers = inject(MapLayerService);
  /**
   * Whether the radars are fetched at all: only while the radar is on the map. Fetching, decoding and composing them every minute slowed the
   * forecast maps down while the radar was not even shown (the owner, 24 Oct 2026: "the numerical models are taking a lot of time to load").
   */
  readonly needed = computed(() => this.layers.layers().some(l => l.id === 'radar' && l.active));

  constructor() {
    // the first fetch, and a fresh one whenever the radar is wanted again (its pictures may be old by then)
    effect(() => {
      if (this.needed()) untracked(() => void this.fetchAllRadarSweeps());
    });
    this.startAutoRefresh();
    this.startLiveClock();
    // each new live picture pushes the one before it into the loop, so the last hour keeps up without downloading the animations again
    effect(() => {
      this.compositeMosaic();
      untracked(() => this.rollHistory());
    });
  }

  /** The live picture before the newest, kept so it can join the loop when the next one arrives. */
  private previousLive: ProcessedRadarResult | null = null;

  private rollHistory(): void {
    const live = this.compositeMosaic();
    const t = live?.timing?.epochMs;
    if (!live?.displayField || !t) return;
    const prev = this.previousLive;
    this.previousLive = live;
    const frames = this.history();
    if (!prev || prev === live || frames.length === 0 || !prev.displayField || !prev.timing?.epochMs) return;
    const prevMs = prev.timing.epochMs;
    if (t <= prevMs || prevMs - frames[frames.length - 1].timeMs < 8 * 60_000) return;
    const next: RadarHistoryFrame = {
      field: prev.displayField,
      width: prev.fieldData.cropW,
      height: prev.fieldData.cropH,
      coordinates: prev.coordinates,
      timeMs: prevMs,
      track: this.toTrack(prev.fieldData),
    };
    const kept = [...frames, next].filter(f => t - f.timeMs <= 70 * 60_000);
    const dropped = frames.length + 1 - kept.length;
    const at = this.playIndex();
    this.history.set(kept);
    if (at !== null) this.playIndex.set(Math.min(Math.max(at - dropped, 0), kept.length - 1));
  }

  private readonly onVisible = (): void => {
    if (document.visibilityState === 'visible' && this.needed()) {
      this.fetchAllRadarSweeps();
    }
  };

  ngOnDestroy(): void {
    this.pause();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible);
    if (this.mosaicTimer) {
      clearTimeout(this.mosaicTimer);
      this.mosaicTimer = null;
    }
    if (this.autoRefreshTimer) {
      clearInterval(this.autoRefreshTimer);
      this.autoRefreshTimer = null;
    }
    if (this.liveClockTimer) {
      clearInterval(this.liveClockTimer);
      this.liveClockTimer = null;
    }
    this.processor.terminate();
    this.compute.terminate();
  }

  private startAutoRefresh(): void {
    if (typeof window === 'undefined') return;

    this.autoRefreshTimer = setInterval(() => {
      if (this.needed()) this.fetchAllRadarSweeps();
    }, 60000); // 1-minute auto sync

    document.addEventListener('visibilitychange', this.onVisible);
  }

  private startLiveClock(): void {
    if (typeof window === 'undefined') return;
    this.liveClockTimer = setInterval(() => {
      this.liveClock.set(Date.now());
      this.checkSweepFreshness();
    }, 1000);
  }

  private checkSweepFreshness(): void {
    const now = this.liveClock();

    // 1. Recalculate dynamic age and freshness categories for each station
    this.stationTimings.update(map => {
      let changed = false;
      const next = new Map(map);
      for (const [stId, timing] of next) {
        if (timing.epochMs) {
          const newAge = Math.max(0, Math.floor((now - timing.epochMs) / 60000));
          const eligible = isObservationEligible(timing, now);
          let freshness: 'fresh' | 'recent' | 'stale' | 'offline' = 'offline';
          if (eligible) {
            freshness = newAge <= 20 ? 'fresh' : (newAge <= 45 ? 'recent' : 'stale');
          }

          if (newAge !== timing.ageMinutes || freshness !== timing.freshness) {
            next.set(stId, {
              ...timing,
              ageMinutes: newAge,
              freshness
            });
            changed = true;
          }
        }
      }
      return changed ? next : map;
    });

    // 2. Map display gating per radar station and ring (strict 45-minute limit)
    let displayGatingChanged = false;
    this.allRadarResults.update(map => {
      let changed = false;
      const next = new Map(map);
      for (const [stId, res] of next) {
        const shouldDisplay = isObservationEligible(res.timing, now);
        if (res.isDisplayed !== shouldDisplay) {
          next.set(stId, {
            ...res,
            isDisplayed: shouldDisplay
          });
          changed = true;
          displayGatingChanged = true;
          if (!shouldDisplay) {
            console.warn(
              `[RadarService] Station "${stId}" observation expired or missing timestamp. Hiding layer from map.`
            );
          }
        }
      }
      return changed ? next : map;
    });

    this.ringResults.update(map => {
      let changed = false;
      const next = new Map(map);
      for (const [key, res] of next) {
        const shouldDisplay = isObservationEligible(res.timing, now);
        if (res.isDisplayed !== shouldDisplay) {
          next.set(key, {
            ...res,
            isDisplayed: shouldDisplay
          });
          changed = true;
          displayGatingChanged = true;
        }
      }
      return changed ? next : map;
    });

    if (displayGatingChanged) {
      this.scheduleMosaic();
    }
  }

  getStationFreshness(stationId: string): 'fresh' | 'recent' | 'stale' | 'offline' | 'syncing' {
    if (this.unavailableStations().has(stationId)) return 'offline';
    const t = this.stationTimings().get(stationId);
    if (!t || t.ageMinutes === undefined) return 'syncing';
    return t.freshness || 'offline';
  }

  getStationAge(stationId: string): number | null {
    const t = this.stationTimings().get(stationId);
    if (!t?.epochMs) return null;
    return Math.max(0, Math.floor((this.liveClock() - t.epochMs) / 60000));
  }

  isStationShown(stationId: string): boolean {
    return !this.hiddenStations().has(stationId);
  }

  /**
   * Turns one radar on or off and rebuilds the mosaic and the loop without it. The map stays where it is: a radar turned on
   * becomes the one the status line is about, one turned off hands that to a radar still on.
   */
  toggleStation(stationId: string): void {
    const hidden = new Set(this.hiddenStations());
    const turningOn = hidden.has(stationId);
    if (turningOn) hidden.delete(stationId);
    else hidden.add(stationId);
    this.hiddenStations.set(hidden);
    writeHiddenStations(hidden);
    if (turningOn) this.activeStationId.set(stationId);
    else if (hidden.has(this.activeStationId())) {
      const next = this.stations.find(s => !hidden.has(s.id));
      if (next) this.activeStationId.set(next.id);
    }
    this.clearHistory();
    this.generateComposite();
  }

  /**
   * Shows one radar alone, or both (null): the owner, 4 Nov 2026 ("keep switch for radars for either turning karaikal or chennai alone").
   * The radars are fetched again: with one alone the app reads that radar's pictures itself (the workflow's picture has both).
   */
  showOnly(stationId: string | null): void {
    const hidden = new Set(stationId ? this.stations.filter(s => s.id !== stationId).map(s => s.id) : []);
    if ([...hidden].sort().join() === [...this.hiddenStations()].sort().join()) return;
    this.hiddenStations.set(hidden);
    writeHiddenStations(hidden);
    if (stationId) this.activeStationId.set(stationId);
    this.clearHover();
    this.clearHistory();
    if (stationId !== null) {
      if (this.compositeMosaic()?.stationId === 'rainviewer-global') {
        this.compositeMosaic.set(null);
        this.previousLive = null;
      }
      this.generateComposite(); // at once from the pictures already here, then fresh ones
    } else if (this.useRainViewer() && this.rainViewerData()) {
      this.applyRainViewerData(this.rainViewerData()!);
    } else {
      this.generateComposite();
    }
    this.fetchAllRadarSweeps();
  }

  /** The radar shown alone, or null when both are on. */
  readonly onlyStation = computed(() => {
    const shown = this.stations.filter(s => !this.hiddenStations().has(s.id));
    return shown.length === 1 ? shown[0].id : null;
  });

  setProduct(product: RadarView): void {
    this.activeView.set(product);
    this.allRadarResults.set(new Map());
    this.ringResults.set(new Map());
    this.forgetPictureTimes();
    this.compositeMosaic.set(null);
    this.clearHistory();
    if (this.needed()) this.fetchAllRadarSweeps();
  }

  setOpacity(opacity: number): void {
    this.radarOpacity.set(Math.max(0.1, Math.min(1.0, opacity)));
  }

  async fetchRadarSweep(): Promise<void> {
    await this.fetchAllRadarSweeps();
  }

  /**
   * Fetches and processes every station's newest scan. A call made while an identical refresh (same product and mode) is still
   * running joins that one instead of downloading every picture again (the constructor, the layer switch and the 1-minute timer
   * often overlap at start-up).
   */
  fetchAllRadarSweeps(): Promise<void> {
    const key = `${this.activeView()}|${this.transparentMode()}|${[...this.hiddenStations()].sort().join()}`;
    const running = this.inFlightSweeps;
    // a run that has hung (a request that never answers) is not joined: a new one starts instead
    if (running?.key === key && Date.now() - running.startedAt < RadarService.SWEEP_JOIN_MAX_MS) return running.done;
    const done = this.runSweepFetch().finally(() => {
      if (this.inFlightSweeps?.done === done) this.inFlightSweeps = null;
    });
    this.inFlightSweeps = { key, done, startedAt: Date.now() };
    return done;
  }

  private inFlightSweeps: { key: string; done: Promise<void>; startedAt: number } | null = null;
  private static readonly SWEEP_JOIN_MAX_MS = 90_000;

  /** The workflow run whose composite is on the map (its manifest's updatedAtEpochMs): the 15.7 MB field is downloaded only for a new one. */
  private compositeRun = 0;
  /** Each station's reach in the workflow's stack (its outermost ring, km), from the manifest. */
  readonly workflowReach = signal<ReadonlyMap<string, number>>(new Map());
  /** That composite as put on the map (the app's own composite, built when the workflow's is missing, replaces it). */
  private workflowComposite: ProcessedRadarResult | null = null;

  /** Where the radar workflow publishes (an old copy kept in the app itself was dropped: it could only ever show a stale radar). */
  private static readonly PREPROCESSED_SOURCES = ['https://gowthamgta.github.io/atmos-radar/'];

  private updateStationTimingsFromManifest(stations: any[]): void {
    this.workflowReach.set(new Map(stations.filter((s: { reachKm?: number }) => (s.reachKm ?? 0) > 0).map((s: { id: string; reachKm: number }) => [s.id, s.reachKm])));
    this.stationTimings.update(m => {
      const next = new Map(m);
      for (const s of stations) {
        if (s.id && s.timing) {
          const age = Math.max(0, Math.floor((Date.now() - s.timing.epochMs) / 60000));
          const eligible = isObservationEligible(s.timing, Date.now());
          s.timing.ageMinutes = age;
          s.timing.freshness = eligible ? (age <= 20 ? 'fresh' : (age <= 45 ? 'recent' : 'stale')) : 'offline';
          next.set(s.id, s.timing);
        }
      }
      return next;
    });
  }

  /**
   * Fetches the preprocessed composite of Karaikal and Chennai published by the background workflow (gowthamgta/atmos-radar).
   * Returns true when the manifest and binary intensity field were loaded and displayed.
   */
  private async tryFetchPreprocessedComposite(requestId: number): Promise<boolean> {
    const cacheBuster = Date.now();

    for (const base of RadarService.PREPROCESSED_SOURCES) {
      try {
        const manifestRes = await fetch(`${base}manifest.json?_t=${cacheBuster}`, { cache: 'no-cache' });
        if (!manifestRes.ok) continue;

        const manifest = await manifestRes.json();
        if (!manifest || !manifest.width || !manifest.height || !manifest.coordinates) continue;

        // the composite is as old as its newest scan, not as the workflow run that made it (a run every 5 minutes can still be
        // composing scans IMD took 40 minutes ago)
        const scanMs = Array.isArray(manifest.stations)
          ? Math.max(0, ...manifest.stations.map((st: { timing?: { epochMs?: number } }) => st.timing?.epochMs ?? 0))
          : 0;
        const timeMs = scanMs || manifest.updatedAtEpochMs;
        if (!timeMs || !isObservationEligible(radarTimingFromDate(new Date(timeMs), 'radar_metadata', false), Date.now())) {
          continue;
        }

        // Always update station timings from manifest so all station cards in UI reflect real IMD scan times & freshness
        if (Array.isArray(manifest.stations)) {
          this.updateStationTimingsFromManifest(manifest.stations);
        }

        // the same run as the one on the map (the app checks every minute, the workflow runs every 5): nothing new to download
        if (manifest.updatedAtEpochMs === this.compositeRun && this.workflowComposite && this.compositeMosaic() === this.workflowComposite) return true;

        const versionParam = manifest.updatedAtEpochMs ? `_v=${manifest.updatedAtEpochMs}` : `_t=${cacheBuster}`;
        const binRes = await fetch(`${base}field.bin?${versionParam}`);
        if (!binRes.ok) continue;

        const binBuf = await binRes.arrayBuffer();
        const totalPx = manifest.width * manifest.height;
        if (binBuf.byteLength < totalPx) continue;

        if (requestId !== this.currentRequestId) return false;

        const displayField = new Uint8Array(binBuf, 0, totalPx);
        const displayFade = binBuf.byteLength >= totalPx * 2 ? new Uint8Array(binBuf, totalPx, totalPx) : undefined;

        // Reconstruct continuous Float32Array intensity field (0..6.0) for liveTrack (the storm tracks)
        const field = new Float32Array(totalPx);
        for (let i = 0; i < totalPx; i++) {
          field[i] = (displayField[i] / 255) * 6.0;
        }

        const result: ProcessedRadarResult = {
          stationId: 'composite-mosaic',
          dataUrl: '',
          displayField,
          displayFade,
          coordinates: manifest.coordinates,
          fieldData: {
            field,
            cropW: manifest.width,
            cropH: manifest.height,
            cx: manifest.width / 2,
            cy: manifest.height / 2,
            radius: Math.hypot(manifest.width, manifest.height) / 2,
            bounds: manifest.bounds,
          },
          timing: radarTimingFromDate(new Date(timeMs), 'radar_metadata', false),
          isDisplayed: true,
        };

        this.compositeMosaic.set(result);
        this.compositeRun = manifest.updatedAtEpochMs;
        this.updatedAtMs.set(manifest.updatedAtEpochMs);
        this.workflowComposite = result;

        return true;
      } catch {
        // Fall back to next source
      }
    }

    return false;
  }

  private async runSweepFetch(): Promise<void> {
    const requestId = ++this.currentRequestId;
    this.isRefreshing.set(true);

    // 1. Primary: Fetch global RainViewer weather radar (Both / All mode only)
    if (this.useRainViewer()) {
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
        const rvRes = await fetch('https://api.rainviewer.com/public/weather-maps.json', {
          signal: controller?.signal,
        }).finally(() => {
          if (timer) clearTimeout(timer);
        });
        if (rvRes.ok) {
          const data = (await rvRes.json()) as RainViewerApiResponse;
          if (requestId === this.currentRequestId && data.radar?.past?.length && this.applyRainViewerData(data)) {
            this.isRefreshing.set(false);
            this.lastSyncTime.set(
              new Date().toLocaleTimeString('en-IN', { hour12: true, timeZone: 'Asia/Kolkata' })
            );
            return;
          }
        }
      } catch {
        // Fallback if network blocked or offline
      }
    }

    // Fetch the preprocessed Karaikal and Chennai composite published by the background workflow
    try {
      // the workflow publishes the All view only (each radar's PPI inside, CAZ around, PPZ outside): a single product is read here
      // (only with both radars on: the workflow's picture has both, so with one turned off the app builds its own from that radar's pictures)
      const loaded = this.stacked() && this.hiddenStations().size === 0 && (await this.tryFetchPreprocessedComposite(requestId));
      if (loaded) {
        if (requestId === this.currentRequestId) {
          this.isRefreshing.set(false);
          this.lastSyncTime.set(
            new Date().toLocaleTimeString('en-IN', { hour12: true, timeZone: 'Asia/Kolkata' })
          );
        }
        return;
      }
    } catch {
      // Fallback
    }

    // Anti-glitch guard: if we already have an active workflow composite that remains eligible, preserve it!
    if (this.workflowComposite && this.compositeMosaic() === this.workflowComposite) {
      if (isObservationEligible(this.workflowComposite.timing, Date.now())) {
        if (requestId === this.currentRequestId) {
          this.isRefreshing.set(false);
        }
        return;
      }
    }

    // Fallback: no fresh composite from the radar workflow (the workflow stopped, GitHub Pages down, or its newest scans too old), so the
    // app reads IMD's pictures itself as it did before the workflow existed
    const isTransparent = this.transparentMode();
    const stacked = this.stacked();

    // one job per picture: the product on show, or every product of each station's stack (its primary one first, then the others)
    type Job = { station: RadarStationConfig; productKey: RadarProductKey; primary: boolean };
    const queue: Job[] = [];
    if (!stacked) {
      for (const station of this.stations) queue.push({ station, productKey: this.activeProduct(), primary: true });
    } else {
      const rest: Job[] = [];
      for (const station of this.stations) {
        const primary = stackPrimary(station);
        if (!primary) continue;
        queue.push({ station, productKey: primary, primary: true });
        for (const p of STACK_PRODUCTS) if (p !== primary && !station.products[p].unmeasured) rest.push({ station, productKey: p, primary: false });
      }
      queue.push(...rest);
    }
    const concurrency = 6;

    const worker = async () => {
      while (queue.length > 0) {
        if (requestId !== this.currentRequestId) break;
        const job = queue.shift();
        if (!job) break;
        const { station, productKey, primary } = job;
        // IMD publishes a new scan about every 5 minutes: while the station's newest scan is younger than the next one is due,
        // downloading the same picture again only costs bandwidth, so the station waits until it is due
        if (this.notDueYet(station, productKey)) continue;
        try {
          const res = await this.processStationSweep(station, productKey, isTransparent, primary);
          if (stacked && requestId === this.currentRequestId) this.setRing(ringKey(station.id, productKey), res);
          if (!primary) continue;
          if (res && requestId === this.currentRequestId) {
            // Unchanged image: same result object, nothing to redraw
            if (this.allRadarResults().get(station.id) === res) continue;
            this.allRadarResults.update(map => {
              const next = new Map(map);
              next.set(station.id, res);
              return next;
            });
            this.scheduleMosaic();
          } else if (res === null && requestId === this.currentRequestId) {
            this.allRadarResults.update(map => {
              if (map.has(station.id)) {
                const next = new Map(map);
                next.delete(station.id);
                return next;
              }
              return map;
            });
            this.scheduleMosaic();
          }
        } catch {
          // Continue to next station
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (requestId === this.currentRequestId) {
      this.isRefreshing.set(false);
      this.lastSyncTime.set(
        new Date().toLocaleTimeString('en-IN', { hour12: true, timeZone: 'Asia/Kolkata' })
      );
    }
  }

  /**
   * Rebuilding the composite takes a good fraction of a second, so station updates arriving close together (one per station
   * on every refresh) are merged into a single rebuild, and rebuilds are spaced at least `MOSAIC_MIN_GAP_MS` apart.
   */
  private static readonly MOSAIC_MIN_GAP_MS = 1500;
  private lastMosaicAt = 0;

  private scheduleMosaic(): void {
    if (this.mosaicTimer) return;
    const wait = Math.max(150, this.lastMosaicAt + RadarService.MOSAIC_MIN_GAP_MS - Date.now());
    this.mosaicTimer = setTimeout(() => {
      this.mosaicTimer = null;
      this.lastMosaicAt = Date.now();
      this.generateComposite();
    }, wait);
  }

  /** FNV-1a hash of the raw image bytes, used to detect unchanged sweeps. */
  private hashBytes(bytes: Uint8Array): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
      hash ^= bytes[i];
      hash = Math.imul(hash, 0x01000193);
    }
    return `${bytes.length}:${(hash >>> 0).toString(16)}`;
  }

  /** Keeps (or drops, for null) one picture of the stack, and asks for the mosaic to be rebuilt when it changed. */
  private setRing(key: string, res: ProcessedRadarResult | null): void {
    const map = this.ringResults();
    if ((map.get(key) ?? null) === res) return;
    const next = new Map(map);
    if (res) next.set(key, res);
    else next.delete(key);
    this.ringResults.set(next);
    this.scheduleMosaic();
  }

  /** The results were dropped (new product or transparency): every station is asked for again, whatever its write time said. */
  private forgetPictureTimes(): void {
    this.pictureWrittenAt.clear();
    this.pictureFetchedAt.clear();
  }

  /** True while the station's next picture is not due yet, so asking for it now would only return the same picture. */
  private notDueYet(station: RadarStationConfig, product: RadarProductKey): boolean {
    const key = `${station.id}:${product}`;
    const written = this.pictureWrittenAt.get(key);
    // no write time from the server: fall back to the scan time read off the picture
    const last = this.stacked() ? this.ringResults().get(key) : this.allRadarResults().get(station.id);
    if (written === undefined) return scanNotDue(last?.timing, Date.now(), IMD_WRITE_GAP_MS - LOOK_LEAD_MS);
    return pictureNotDue(Date.now(), written, this.pictureFetchedAt.get(key) ?? 0);
  }

  async processStationSweep(
    station: RadarStationConfig,
    productKey: RadarProductKey,
    isTransparent: boolean,
    /** False for the stack's other pictures: they do not set the station's scan time nor its online state. */
    primary = true
  ): Promise<ProcessedRadarResult | null> {
    const productConfig = station.products[productKey] || station.products.caz;
    // a product whose picture's layout was never measured is not drawn (it would put the echoes in the wrong place)
    if (productConfig.unmeasured) return null;
    // One address per minute: the proxy caches for 60 s, so the same picture asked for twice in a minute is downloaded once
    const cacheBuster = Math.floor(Date.now() / 60_000);

    const proxies = [
      `/imd-radar/${productConfig.file}`, // our proxy to IMD (Cloudflare Pages function or Netlify rewrite; the dev proxy locally)
      `/api/radar?file=${productConfig.file}`, // the same through the radar function
      productConfig.url // Direct fallback
    ];

    let rawArrayBuf: ArrayBuffer | null = null;
    let sweepHeaderDate: Date | null = null;
    // true when that date is the file's own last-modified time (when IMD wrote the scan), not the response's send time
    let sweepHeaderIsWriteTime = false;
    let binaryTiming: RadarObservationTiming | null = null;

    for (const url of proxies) {
      try {
        const fetchUrl = `${url}${url.includes('?') ? '&' : '?'}_t=${cacheBuster}`;
        const response = await fetch(fetchUrl);
        if (response && response.ok) {
          const buf = await response.arrayBuffer();
          if (buf && buf.byteLength > 1000) {
            const bytes = new Uint8Array(buf);
            // Verify binary GIF magic header 'GIF87a' or 'GIF89a' (ASCII 0x47, 0x49, 0x46)
            if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
              rawArrayBuf = buf;
              binaryTiming = extractRadarIsoTimestamp(buf);
              const lastMod = response.headers.get('last-modified') || response.headers.get('date');
              sweepHeaderIsWriteTime = !!response.headers.get('last-modified');
              if (lastMod) {
                sweepHeaderDate = new Date(lastMod);
              }
              void keepRadarPicture(`${station.id}:${productKey}`, buf, response.headers.get('last-modified'));
              break;
            }
          }
        }
      } catch {
        // Fallback to next proxy
      }
    }

    // IMD cannot be reached: the last good picture kept in the browser, with its own time (too old a one is left out below, as always)
    let fromKept = false;
    if (!rawArrayBuf) {
      const kept = await cachedRadarPicture(`${station.id}:${productKey}`);
      if (!kept) return null;
      rawArrayBuf = kept.bytes;
      binaryTiming = extractRadarIsoTimestamp(kept.bytes);
      sweepHeaderDate = kept.lastModified ? new Date(kept.lastModified) : null;
      sweepHeaderIsWriteTime = !!kept.lastModified;
      fromKept = true;
    }

    // when the picture was written and when it was asked for: the next look is timed from these (see notDueYet)
    const pictureKey = `${station.id}:${productKey}`;
    if (!fromKept) this.pictureFetchedAt.set(pictureKey, Date.now());
    if (sweepHeaderIsWriteTime && sweepHeaderDate && !isNaN(sweepHeaderDate.getTime())) this.pictureWrittenAt.set(pictureKey, sweepHeaderDate.getTime());

    // ── Observation Timestamp Extraction & Per-Station Freshness Calculation ──
    let timing: RadarObservationTiming | null = binaryTiming;
    if (timing && (!timing.epochMs || isNaN(timing.epochMs) || timing.epochMs <= 0 || (new Date(timing.epochMs).getFullYear() < new Date().getFullYear() - 1))) {
      timing = null;
    }
    // No timestamp in the GIF: some pictures print the scan time in their side panel. The server's "last modified" only says
    // when the file was copied, so the printed time wins where there is one (decoded once per new picture).
    const hash = this.hashBytes(new Uint8Array(rawArrayBuf));
    const pixelOptions = { crop: productConfig.crop, palette: productConfig.palette, isTransparent, isXBand: station.band === 'X-Band', square: productKey === 'ppi', rangeKm: productConfig.rangeKm };
    let still: StillResult | null = null;
    if (!timing && productConfig.stampBox) {
      const stampId = `${station.id}:${productKey}`;
      let entry = this.stampCache.get(stampId);
      if (!entry || entry.hash !== hash) {
        // the one decode serves both: the printed time, and the intensity field used below
        still = await this.processor.still(rawArrayBuf, pixelOptions, productConfig.stampBox);
        entry = { hash, time: still.stamp };
        this.stampCache.set(stampId, entry);
      }
      if (entry.time) {
        const served = sweepHeaderDate && !isNaN(sweepHeaderDate.getTime()) ? sweepHeaderDate.getTime() : Date.now();
        const scanned = stampEpoch(entry.time, served);
        // a time that puts the scan most of a day before the file was copied is a misread digit (the file is copied minutes after a scan): not used
        if (served - scanned < 20 * 3_600_000) timing = radarTimingFromDate(new Date(scanned), 'printed_stamp', false);
      }
    }
    if (!timing && sweepHeaderDate && !isNaN(sweepHeaderDate.getTime())) {
      // Upload time, not the scan time printed on the image: marked as approximate
      timing = radarTimingFromDate(sweepHeaderDate, sweepHeaderIsWriteTime ? 'http_last_modified' : 'http_header', true);
    }

    const now = Date.now();
    let ageMinutes: number | undefined;
    let freshness: 'fresh' | 'recent' | 'stale' | 'offline' = 'offline';
    let isDisplayed = false;

    if (timing?.epochMs && !isNaN(timing.epochMs)) {
      ageMinutes = Math.max(0, Math.floor((now - timing.epochMs) / 60000));
      isDisplayed = isObservationEligible(timing, now);
      if (isDisplayed) {
        freshness = ageMinutes <= 20 ? 'fresh' : (ageMinutes <= 45 ? 'recent' : 'stale');
      }
    }

    if (timing) {
      timing.ageMinutes = ageMinutes;
      timing.freshness = freshness;
      if (primary) this.stationTimings.update(m => new Map(m).set(station.id, timing!));
    }

    // Skip decoding if observation is expired (> 45 min) or missing valid timestamp
    if (!isDisplayed || ageMinutes === undefined || ageMinutes > MAX_SCAN_AGE_MIN) {
      console.warn(
        `[RadarService] Skipping station "${station.name}": Sweep is ${ageMinutes != null ? Math.round(ageMinutes) + ' mins old' : 'missing timestamp'}. Offline.`
      );
      return null;
    }

    // Same image as last time: reuse the processed result instead of decoding it again
    const cacheKey = `${productKey}|${isTransparent}|${hash}`;
    const cacheId = `${station.id}:${productKey}`;
    const cached = this.sweepCache.get(cacheId);
    if (cached && cached.key === cacheKey) {
      if (!cached.result || cached.result.isDisplayed === isDisplayed) return cached.result;
      const updated = { ...cached.result, isDisplayed, timing };
      this.sweepCache.set(cacheId, { key: cacheKey, result: updated });
      return updated;
    }
    still ??= await this.processor.still(rawArrayBuf, pixelOptions);
    let processed: ProcessedRadarResult | null;
    if (still.decoded) {
      processed = still.w < 50 || still.h < 50 ? null : this.buildResult(station, productKey, productConfig, still.w, still.h, still.layoutOk, still.field, timing, isDisplayed, primary);
    } else if (still.bytes) {
      // the GIF reader could not decode it: the browser's own decoder, on the main thread
      processed = await this.decodeAndProcessSweep(station, productKey, productConfig, isTransparent, still.bytes, timing, isDisplayed, primary);
    } else {
      processed = null;
    }
    this.sweepCache.set(cacheId, { key: cacheKey, result: processed });
    return processed;
  }

  private async decodeAndProcessSweep(
    station: RadarStationConfig,
    productKey: RadarProductKey,
    productConfig: RadarStationConfig['products'][RadarProductKey],
    isTransparent: boolean,
    rawArrayBuf: ArrayBuffer,
    timing: RadarObservationTiming | null,
    isDisplayed: boolean,
    primary = true,
    predecoded: { rgba: Uint8ClampedArray | Uint8Array; w: number; h: number } | null = null
  ): Promise<ProcessedRadarResult | null> {
    const image = predecoded ?? await decodeRadarGif(rawArrayBuf);
    if (!image || image.w < 50 || image.h < 50) return null;
    const { rgba, w, h } = image;
    return this.processRgba(station, productKey, productConfig, isTransparent, rgba, w, h, timing, isDisplayed, primary);
  }

  /**
   * Turns one decoded radar picture into the station's intensity field on a 1024 x 1024 grid (~0.5 km), for the live
   * still or for a frame of the one-hour loop (`live` false: it does not change the station's online state).
   */
  private processRgba(
    station: RadarStationConfig,
    productKey: RadarProductKey,
    productConfig: RadarStationConfig['products'][RadarProductKey],
    isTransparent: boolean,
    rgba: Uint8ClampedArray | Uint8Array,
    w: number,
    h: number,
    timing: RadarObservationTiming | null,
    isDisplayed: boolean,
    live: boolean
  ): ProcessedRadarResult | null {
    const layoutOk = layoutMatches(productConfig.crop, w, h) && looksLikeRadar(rgba, w, h, productConfig.palette);
    const field = layoutOk
      ? processRadarPixels(rgba, w, h, { crop: productConfig.crop, palette: productConfig.palette, isTransparent, isXBand: station.band === 'X-Band', square: productKey === 'ppi', rangeKm: productConfig.rangeKm })
      : null;
    return this.buildResult(station, productKey, productConfig, w, h, layoutOk, field, timing, isDisplayed, live);
  }

  /**
   * The station's result from its intensity field. Layout check: if the image no longer matches the configured crop it is not
   * a radar sweep (IMD swaps in an "under maintenance" photo) or the product layout has changed. Decoding it anyway would
   * paint photo pixels as fake echoes, so the station is treated as offline instead (`live` only: a loop frame does not
   * change the station's online state).
   */
  private buildResult(
    station: RadarStationConfig,
    productKey: RadarProductKey,
    productConfig: RadarStationConfig['products'][RadarProductKey],
    w: number,
    h: number,
    layoutOk: boolean,
    field: Float32Array | null,
    timing: RadarObservationTiming | null,
    isDisplayed: boolean,
    live: boolean
  ): ProcessedRadarResult | null {
    if (live) this.setStationUnavailable(station.id, !layoutOk);
    if (!layoutOk) {
      if (live) {
        console.warn(
          `[RadarService] Station "${station.name}" ${productKey.toUpperCase()} image is ${w}x${h}, ` +
          `which is not a radar sweep (wrong layout, or no legend colours: IMD's "under maintenance" photo). Treating station as offline.`
        );
      }
      return null;
    }
    if (!field) return null;

    const outSize = RADAR_FIELD_SIZE;
    const fieldDataRecord: RadarFieldData = {
      field,
      cropW: outSize,
      cropH: outSize,
      cx: outSize / 2,
      cy: outSize / 2,
      radius: outSize / 2,
      bounds: productConfig.bounds
    };

    return {
      stationId: station.id,
      dataUrl: '', // stations are only shown through the mosaic
      fieldData: fieldDataRecord,
      timing,
      coordinates: productConfig.maplibreCoordinates,
      isDisplayed
    };
  }


  /** Resolution of the composite: 0.5 km per pixel, capped so a phone's GPU can take it. */
  private static readonly MOSAIC_MAX_PX = radarMosaicMaxPx(isPhone());

  /** The mosaic is made in a worker (radar-compute.ts): it took up to a second of a phone's main thread. */
  readonly compute = new RadarCompute();

  /** The mosaic of the radars that are on (with rain aloft see-through), made off the main thread. */
  private composeMosaic(sources: Iterable<[string, ProcessedRadarResult]>, nowMs?: number, product = this.activeProduct()): Promise<ProcessedRadarResult | null> {
    const hidden = this.hiddenStations();
    const shown: MosaicSource[] = [...sources]
      .filter(([id]) => !hidden.has(id))
      .map(([id, r]) => [id, { fieldData: r.fieldData, timing: r.timing, isDisplayed: r.isDisplayed }]);
    return this.compute.compose({ sources: shown, kmPerPx: MOSAIC_KM_PER_PX, maxPx: RadarService.MOSAIC_MAX_PX, product, nowMs });
  }

  /**
   * The stack's mosaic: each station's pictures that are recent enough to draw, as rings inside one another. A picture that is missing or
   * too old leaves its ground to the ring around it (the PPI's to the CAZ, say), so nothing within a station's reach goes blank for it.
   */
  private composeStack(nowMs: number): Promise<ProcessedRadarResult | null> {
    const hidden = this.hiddenStations();
    const results = this.ringResults();
    const sources: MosaicSource[] = [];
    const rings: [string, MosaicRing][] = [];
    for (const station of this.stations) {
      if (hidden.has(station.id)) continue;
      const usable = (p: RadarProductKey) => {
        const r = results.get(ringKey(station.id, p));
        return !!r?.fieldData && r.isDisplayed !== false && isObservationEligible(r.timing, nowMs);
      };
      for (const [p, ring] of stackRings(station, usable)) {
        const key = ringKey(station.id, p);
        const r = results.get(key)!;
        sources.push([key, { fieldData: r.fieldData, timing: r.timing, isDisplayed: r.isDisplayed }]);
        rings.push([key, ring]);
      }
    }
    return this.compute.compose({ sources, kmPerPx: MOSAIC_KM_PER_PX, maxPx: RadarService.MOSAIC_MAX_PX, product: 'ppz', nowMs, rings });
  }

  /**
   * How far a station's picture on the map reaches (km): its range for the product on show, or in the stack its outermost ring with a
   * picture (its CAZ's range while it has none yet).
   */
  reachKm(station: RadarStationConfig): number {
    if (!this.stacked()) return station.products[this.activeProduct()]?.rangeKm ?? station.operationalRangeKm;
    // the workflow's composite on the map: its stack's reach for the station (the app has no pictures of its own then)
    const fromWorkflow = this.compositeMosaic() === this.workflowComposite ? this.workflowReach().get(station.id) : undefined;
    if (fromWorkflow) return fromWorkflow;
    const results = this.ringResults();
    const now = this.liveClock();
    const rings = stackRings(station, p => {
      const r = results.get(ringKey(station.id, p));
      return !!r?.fieldData && r.isDisplayed !== false && isObservationEligible(r.timing, now);
    });
    return rings.length > 0 ? station.products[rings[rings.length - 1][0]].rangeKm : station.products.caz?.rangeKm ?? station.operationalRangeKm;
  }

  private composeToken = 0;

  /** Rebuilds the live composite from the latest still of every radar (a newer rebuild started meanwhile wins). */
  private async generateComposite(): Promise<void> {
    const my = ++this.composeToken;
    const res = this.stacked() ? await this.composeStack(Date.now()) : await this.composeMosaic([...this.allRadarResults()], Date.now());
    if (my !== this.composeToken) return;
    this.compositeMosaic.set(res);
  }

  /** The live composite on the storm-tracking grid. */
  liveTrack(): { timeMs: number; track: Float32Array } | null {
    const live = this.compositeMosaic();
    if (!live?.fieldData || !live.timing?.epochMs) return null;
    return { timeMs: live.timing.epochMs, track: this.toTrack(live.fieldData) };
  }

  private toTrack(fd: RadarFieldData): Float32Array {
    const [[south, west], [north, east]] = fd.bounds;
    return sampleToGrid({ field: fd.field, width: fd.cropW, height: fd.cropH, south, west, north, east }, this.trackGrid());
  }

  private applyRainViewerData(data: RainViewerApiResponse): boolean {
    const host = data.host || 'https://tilecache.rainviewer.com';
    const past = (data.radar?.past ?? []).filter(f => {
      const t = radarTimingFromDate(new Date(f.time * 1000), 'rainviewer', false);
      return isObservationEligible(t, this.liveClock());
    });
    if (past.length === 0) return false;
    this.rainViewerData.set(data);

    const live = past[past.length - 1];
    const liveMs = live.time * 1000;
    const hist = past.slice(0, -1);

    const historyFrames: RadarHistoryFrame[] = hist.map(f => ({
      field: new Uint8Array(0),
      width: 256,
      height: 256,
      coordinates: [[70, 20], [99, 20], [99, 2], [70, 2]],
      timeMs: f.time * 1000,
      track: new Float32Array(0),
      tileUrl: `${host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`,
    } as any));

    this.history.set(historyFrames);

    const age = Math.max(0, Math.floor((this.liveClock() - liveMs) / 60_000));
    const freshness: 'fresh' | 'recent' | 'stale' = age <= 20 ? 'fresh' : age <= 45 ? 'recent' : 'stale';

    const obsTiming = radarTimingFromDate(new Date(liveMs), 'rainviewer', false);
    obsTiming.ageMinutes = age;
    obsTiming.freshness = freshness;

    const mosaic: ProcessedRadarResult = {
      stationId: 'rainviewer-global',
      dataUrl: '',
      displayField: new Uint8Array(0),
      coordinates: [[70, 20], [99, 20], [99, 2], [70, 2]],
      fieldData: {
        field: new Float32Array(0),
        cropW: 256,
        cropH: 256,
        cx: 128,
        cy: 128,
        radius: 128,
        bounds: [[2, 70], [20, 99]],
      },
      timing: obsTiming,
      isDisplayed: true,
      tileUrl: `${host}${live.path}/256/{z}/{x}/{y}/2/1_1.png`,
    } as any;

    this.compositeMosaic.set(mosaic);
    this.updatedAtMs.set(liveMs);
    return true;
  }

  /**
   * Builds the one-hour loop: downloads each radar's animated GIF, decodes the frames of the last hour with the same
   * clean-up as the live still, and merges them into one composite per 10-minute step.
   */
  async loadHistory(): Promise<void> {
    if (this.useRainViewer() && this.rainViewerData() && this.history().length > 0) return;
    await this.fetchAllRadarSweeps();
    if (this.useRainViewer() && this.rainViewerData() && this.history().length > 0) return;
    const product = this.activeProduct();
    const isTransparent = this.transparentMode();
    if (!this.historyAvailable() || this.historyLoading()) return;
    const token = ++this.historyToken;
    this.historyLoading.set(true);
    this.historyProgress.set(0);
    const opened: HistoryHandle[] = [];       // the animations opened in the workers, closed at the end
    try {
      // 1. each radar's scans in the last hour: the frames of its animation, plus its live still (IMD updates the
      // animations less often than the stills, so the still is often the newest scan)
      type Scan = { timeMs: number; index: number; res?: ProcessedRadarResult };
      const live = this.allRadarResults();
      const sources = (
        await Promise.all(
          this.stations.map(async station => {
            if (this.unavailableStations().has(station.id) || this.hiddenStations().has(station.id)) return null;
            // only the radars that name an animation download one (a few MB each); the others join the loop with their live pictures
            const file = station.animationFile ? animationFile(station.code, product) : null;
            // The Pallikaranai X-band animations are over 20 MB each, so the loop leaves them out (their live
            // stills are still used).
            const bytes = file && station.band !== 'X-Band' && !station.skipAnimation ? await this.fetchRadarFile(file) : null;
            if (token !== this.historyToken) return null;
            let reader: HistoryHandle | null = null;
            let frames: Scan[] = [];
            if (bytes) {
              try {
                frames = recentFrames(gifFrameTimestamps(bytes));
                if (frames.length > 0) reader = await this.processor.open(bytes);
                if (reader) opened.push(reader);
              } catch {
                reader = null;
                frames = [];
              }
              if (token !== this.historyToken && reader) this.processor.close(reader);
            }
            const still = live.get(station.id);
            const stillMs = still?.timing?.epochMs;
            if (still?.fieldData && stillMs && !frames.some(f => Math.abs(f.timeMs - stillMs) < 60_000)) {
              frames.push({ timeMs: stillMs, index: -1, res: still });
            }
            frames.sort((a, b) => a.timeMs - b.timeMs);
            return frames.length > 0 ? { station, reader, frames } : null;
          })
        )
      ).filter((x): x is NonNullable<typeof x> => x !== null);
      if (token !== this.historyToken || sources.length === 0) return;

      // 2. one composite per 10-minute step, each radar contributing its newest scan not after the step. The loop
      // ends just before the newest scans: the live picture itself is its last step.
      const newest = Math.max(...sources.map(src => src.frames.at(-1)!.timeMs));
      const slots = historySlots(newest).slice(0, -1);
      const decoded = new Map<string, ProcessedRadarResult | null>(); // station|time -> field
      const field = async (src: (typeof sources)[number], scan: Scan): Promise<ProcessedRadarResult | null> => {
        if (scan.res) return scan.res;
        if (!src.reader) return null;
        const key = `${src.station.id}|${scan.timeMs}`;
        if (!decoded.has(key)) {
          const config = src.station.products[product];
          const out = await this.processor.frame(src.reader, scan.index, { crop: config.crop, palette: config.palette, isTransparent, isXBand: src.station.band === 'X-Band', square: product === 'ppi' });
          decoded.set(key, out ? this.buildResult(src.station, product, config, src.reader.width, src.reader.height, out.layoutOk, out.field, null, true, false) : null);
        }
        return decoded.get(key)!;
      };
      const frames: RadarHistoryFrame[] = [];
      for (let k = 0; k < slots.length; k++) {
        const entries: [string, ProcessedRadarResult][] = [];
        for (const src of sources) {
          const scan = scanForSlot(src.frames, slots[k]);
          if (!scan) continue;
          const res = await field(src, scan);
          if (res) entries.push([src.station.id, res]);
          await yieldToBrowser(); // let the page draw between frames
          if (token !== this.historyToken) return;
        }
        // drop decoded scans older than every station's scan for this step (later steps only use newer ones)
        for (const key of [...decoded.keys()]) {
          const [id, t] = key.split('|');
          const src = sources.find(x => x.station.id === id);
          const cur = src && scanForSlot(src.frames, slots[k]);
          if (cur && Number(t) < cur.timeMs) decoded.delete(key);
        }
        const composed = entries.length > 0 ? await this.composeMosaic(entries) : null;
        if (composed?.displayField) {
          frames.push({
            field: composed.displayField,
            fade: composed.displayFade,
            width: composed.fieldData.cropW,
            height: composed.fieldData.cropH,
            coordinates: composed.coordinates,
            timeMs: slots[k],
            track: this.toTrack(composed.fieldData),
          });
        }
        this.historyProgress.set((k + 1) / slots.length);
      }
      this.replaceHistory(frames);
    } finally {
      for (const h of opened) this.processor.close(h);
      if (token === this.historyToken) this.historyLoading.set(false);
    }
  }

  private async fetchRadarFile(file: string): Promise<Uint8Array | null> {
    for (const url of [`/imd-radar/${file}`, `https://mausam.imd.gov.in/Radar/${file}`]) {
      try {
        // the loop's animations (several MB each) are background work: they must not slow the live pictures down
        const res = await fetch(`${url}?_t=${Math.floor(Date.now() / 60000)}`, { priority: 'low' });
        if (!res.ok) continue;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return bytes;
      } catch {
        // try the next route
      }
    }
    return null;
  }

  private replaceHistory(frames: RadarHistoryFrame[]): void {
    const old = this.history();
    const wasLive = this.playIndex() === null;
    this.history.set(frames);
    if (!wasLive) this.playIndex.set(frames.length > 0 ? Math.min(this.playIndex()!, frames.length - 1) : null);
    void old; // the loop frames hold plain arrays now: nothing to release by hand
  }

  clearHistory(): void {
    this.historyToken++;
    this.historyLoading.set(false);
    this.pause();
    this.playIndex.set(null);
    this.replaceHistory([]);
  }

  /** Show a loop frame (or null for live). */
  setPlayIndex(i: number | null): void {
    const n = this.history().length;
    this.playIndex.set(i === null || n === 0 ? null : Math.min(Math.max(Math.round(i), 0), n - 1));
  }

  /** Put the radar's clock at a position of the strip: a loop frame, or the live picture (the position after the last loop frame). */
  setCursor(position: number): void {
    const h = this.history().length;
    const i = Math.min(Math.max(Math.round(position), 0), h);
    this.playIndex.set(i < h ? i : null);
  }

  /** Play the last hour and the live picture; it holds on the live picture a moment before starting again. */
  async togglePlay(): Promise<void> {
    if (this.playing()) {
      this.pause();
      return;
    }
    if (this.history().length === 0) await this.loadHistory();
    if (this.history().length < 2) return;
    this.playing.set(true);
    let hold = 0;
    if (this.cursor() === this.history().length) this.setCursor(0);
    this.playTimer = setInterval(() => {
      const c = this.cursor();
      if (c >= this.cursorMax()) {
        if (++hold >= 2) {
          hold = 0;
          this.setCursor(0);
        }
        return;
      }
      hold = 0;
      this.setCursor(c + 1);
    }, 700);
  }

  pause(): void {
    this.playing.set(false);
    if (this.playTimer) clearInterval(this.playTimer);
    this.playTimer = null;
  }

  private setStationUnavailable(stationId: string, unavailable: boolean): void {
    this.unavailableStations.update(set => {
      if (set.has(stationId) === unavailable) return set;
      const next = new Set(set);
      if (unavailable) next.add(stationId);
      else next.delete(stationId);
      return next;
    });
  }

  /**
   * Matches a pixel against a station's exact legend colours (GIF palettes are lossless, so a small
   * tolerance only absorbs encoder rounding). Returns the field value on the shared intensity scale
   * (dBZ = 12 + value * 9.6), or 0 for anything that is not an echo colour.
   */


  // the readout under the pointer (see radar-inspector.ts)
  /** Each radar's a of Z = a R^1.6 as last fitted to the Tamil Nadu gauges (public/data/verification/radar.json); Marshall-Palmer's where there is none. */
  private readonly zrA = signal<Record<string, number>>({});
  private zrAsked = false;

  private loadRainRates(): void {
    if (this.zrAsked) return;
    this.zrAsked = true;
    fetch('/data/verification/radar.json')
      .then(r => (r.ok ? r.json() : null))
      .then((doc: { zr?: Record<string, { a: number; accepted: boolean }> } | null) => {
        const out: Record<string, number> = {};
        for (const [id, z] of Object.entries(doc?.zr ?? {})) if (z.accepted && z.a > 0) out[id] = z.a;
        this.zrA.set(out);
      })
      .catch(() => (this.zrAsked = false));
  }

  private hoverInspectToken = 0;
  private readonly rvTileCache = new Map<string, ImageData | null>();
  private readonly rvTilePending = new Map<string, Promise<ImageData | null>>();

  private decodeRainViewerTile(url: string): Promise<ImageData | null> {
    if (this.rvTileCache.has(url)) return Promise.resolve(this.rvTileCache.get(url) ?? null);
    const pending = this.rvTilePending.get(url);
    if (pending) return pending;
    const job = (async (): Promise<ImageData | null> => {
      try {
        if (typeof fetch === 'undefined' || typeof createImageBitmap === 'undefined') return null;
        const res = await fetch(url, { mode: 'cors' });
        if (!res.ok) return null;
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        try {
          let data: ImageData | null = null;
          if (typeof OffscreenCanvas !== 'undefined') {
            const c = new OffscreenCanvas(bmp.width, bmp.height);
            const ctx = c.getContext('2d');
            if (ctx) {
              ctx.drawImage(bmp, 0, 0);
              data = ctx.getImageData(0, 0, bmp.width, bmp.height);
            }
          } else if (typeof document !== 'undefined') {
            const c = document.createElement('canvas');
            c.width = bmp.width;
            c.height = bmp.height;
            const ctx = c.getContext('2d');
            if (ctx) {
              ctx.drawImage(bmp, 0, 0);
              data = ctx.getImageData(0, 0, bmp.width, bmp.height);
            }
          }
          if (this.rvTileCache.size >= MAX_RV_TILE_CACHE) {
            const oldest = this.rvTileCache.keys().next().value;
            if (oldest !== undefined) this.rvTileCache.delete(oldest);
          }
          this.rvTileCache.set(url, data);
          return data;
        } finally {
          bmp.close?.();
        }
      } catch {
        return null;
      } finally {
        this.rvTilePending.delete(url);
      }
    })();
    this.rvTilePending.set(url, job);
    return job;
  }

  private sampleRainViewerPixelDbz(img: ImageData | null, px: number, py: number): number | null {
    if (!img) return null;
    const sx = Math.min(Math.max(Math.round((px / 256) * img.width), 0), img.width - 1);
    const sy = Math.min(Math.max(Math.round((py / 256) * img.height), 0), img.height - 1);
    const off = (sy * img.width + sx) * 4;
    return rainViewerDbzFromRgba(img.data[off], img.data[off + 1], img.data[off + 2], img.data[off + 3]);
  }

  private rainViewerHoverFromImageData(
    img: ImageData | null,
    px: number,
    py: number,
    lat: number,
    lng: number,
    screenPoint: { x: number; y: number },
    hourMm: number | null = null,
  ): RadarHoverInfo {
    const unavailable = new Set([
      ...this.unavailableStations(),
      ...this.stations.filter(st => this.getStationFreshness(st.id) === 'offline').map(st => st.id),
    ]);
    const product = this.coverageProduct();
    const beams = beamsOverPlace(this.stations, product, lat, lng, id => !this.hiddenStations().has(id) && !unavailable.has(id));
    const nearest = beams[0]?.stationId ?? null;
    const zrCoeff = nearest ? (this.zrA()[nearest] ?? MARSHALL_PALMER_A) : MARSHALL_PALMER_A;
    const beamNote = beams.length > 0
      ? (product === 'caz'
        ? `Column maximum: the strongest echo from the lowest sweep (${LOWEST_SWEEP_DEG}°) upwards`
        : `Lowest sweep (${LOWEST_SWEEP_DEG}°): rain below the beam is not seen`)
      : `RainViewer global radar · Z = ${Math.round(zrCoeff)} R^1.6`;

    if (!img) {
      return {
        x: screenPoint.x,
        y: screenPoint.y,
        lat,
        lng,
        dbz: null,
        label: 'RainViewer Global Radar',
        color: '#38bdf8',
        rate: '',
        beams,
        beamNote,
      };
    }
    const rawDbz = this.sampleRainViewerPixelDbz(img, px, py);
    if (rawDbz === null) {
      return {
        x: screenPoint.x,
        y: screenPoint.y,
        lat,
        lng,
        dbz: null,
        label: 'No echo',
        color: '#94a3b8',
        rate: '',
        beams,
        beamNote,
      };
    }
    const dbz = Math.round(rawDbz);
    const { label, color, rate } = classifyDbzEcho(dbz, zrCoeff, hourMm);
    const aloft = beams.length > 0 && isRainAloft(dbz, Math.min(...beams.map(b => b.centreKm)));
    return {
      x: screenPoint.x,
      y: screenPoint.y,
      lat,
      lng,
      dbz,
      label: aloft ? 'Rain aloft: may not reach the ground' : label,
      color,
      rate,
      beams,
      beamNote,
    };
  }

  private async rainViewerLastHourMm(lat: number, lng: number, z: number, x: number, y: number, px: number, py: number): Promise<number | null> {
    if (this.playIndex() !== null) return null;
    const live = this.liveFrame();
    const rv = this.rainViewerData();
    if (!rv || !live?.timeMs) return null;
    const host = rv.host || 'https://tilecache.rainviewer.com';
    const past = rv.radar?.past ?? [];
    const startMs = live.timeMs - 3_900_000;
    const recent = past.filter(f => f.time * 1000 >= startMs);
    if (recent.length < 3) return null;
    const beams = beamsOverPlace(this.stations, this.coverageProduct(), lat, lng, id => !this.hiddenStations().has(id));
    const zrCoeff = beams[0]?.stationId ? (this.zrA()[beams[0].stationId] ?? MARSHALL_PALMER_A) : MARSHALL_PALMER_A;
    const samples = await Promise.all(
      recent.map(async f => {
        const u = `${host}${f.path}/256/${z}/${x}/${y}/2/1_1.png`;
        const tileImg = await this.decodeRainViewerTile(u);
        return { timeMs: f.time * 1000, dbz: this.sampleRainViewerPixelDbz(tileImg, px, py) };
      })
    );
    return lastHourRainFromSamples(samples, zrCoeff);
  }

  inspectLocation(lat: number, lng: number, screenPoint: { x: number; y: number }): void {
    this.loadRainRates();
    const token = ++this.hoverInspectToken;
    const tileUrl = this.activeTileUrl();
    if (tileUrl) {
      const { z, x, y, px, py } = rainViewerTileCoords(lat, lng, RAINVIEWER_TILE_MAX_ZOOM);
      const url = tileUrl.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
      if (this.rvTileCache.has(url)) {
        const cached = this.rvTileCache.get(url) ?? null;
        this.hoverInfo.set(this.rainViewerHoverFromImageData(cached, px, py, lat, lng, screenPoint));
        if (cached) {
          void this.rainViewerLastHourMm(lat, lng, z, x, y, px, py).then(hourMm => {
            if (token !== this.hoverInspectToken || hourMm === null || hourMm < 0.1) return;
            const cur = this.hoverInfo();
            const pos = cur ? { x: cur.x, y: cur.y } : screenPoint;
            this.hoverInfo.set(this.rainViewerHoverFromImageData(cached, px, py, lat, lng, pos, hourMm));
          });
        }
        return;
      }
      this.hoverInfo.set({
        x: screenPoint.x,
        y: screenPoint.y,
        lat,
        lng,
        dbz: null,
        label: 'Checking RainViewer radar…',
        color: '#38bdf8',
        rate: '',
        beams: [],
        beamNote: 'RainViewer global radar mosaic',
      });
      void this.decodeRainViewerTile(url).then(async img => {
        if (token !== this.hoverInspectToken) return;
        const current = this.hoverInfo();
        const pos = current ? { x: current.x, y: current.y } : screenPoint;
        this.hoverInfo.set(this.rainViewerHoverFromImageData(img, px, py, lat, lng, pos));
        if (img) {
          const hourMm = await this.rainViewerLastHourMm(lat, lng, z, x, y, px, py);
          if (token !== this.hoverInspectToken || hourMm === null || hourMm < 0.1) return;
          const after = this.hoverInfo();
          const afterPos = after ? { x: after.x, y: after.y } : pos;
          this.hoverInfo.set(this.rainViewerHoverFromImageData(img, px, py, lat, lng, afterPos, hourMm));
        }
      });
      return;
    }

    const live = this.liveFrame();
    const frames = live ? [...this.history(), live] : [];
    const input = {
      zrA: this.zrA(),
      lastHourMm: (stationId: string) => (this.playIndex() === null ? lastHourRain(frames, lat, lng, this.zrA()[stationId] ?? MARSHALL_PALMER_A) : null),
      shown: this.displayed(),
      allResults: this.allRadarResults(),
      stations: this.stations,
      hidden: this.hiddenStations(),
      // a radar that is down or whose newest picture is over 3 hours old (not drawn on the map either) is left out of the beam list too
      unavailable: new Set([...this.unavailableStations(), ...this.stations.filter(st => this.getStationFreshness(st.id) === 'offline').map(st => st.id)]),
      product: this.coverageProduct(),
    };
    const inspected = inspectRadar(input, lat, lng, screenPoint);
    this.hoverInfo.set(inspected);
  }

  updateHoverPosition(x: number, y: number): void {
    this.hoverInfo.update(info => (info ? { ...info, x, y } : null));
  }

  clearHover(): void {
    this.hoverInspectToken++;
    this.hoverInfo.set(null);
  }


}
