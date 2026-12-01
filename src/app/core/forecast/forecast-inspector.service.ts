import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { inForecastBox } from './derived-fields';
import { DistrictLookupService } from '../geo/district-lookup.service';
import { PlaceSearchService } from '../geo/place-search.service';
import { FieldLoaderService } from './field-loader.service';
import { ForecastCatalogService } from './forecast-catalog.service';
import { ForecastStateService } from './forecast-state.service';
import { GlobalForecastService } from './global-forecast.service';
import { bracketSteps, sampleGrid, stepGrid } from './forecast.model';
import { sampleRg16Bitmap } from './bitmap-sampler';
import { PointForecast, blendTime, buildPointRows, inspectVars, summaryVars } from './point-forecast';
import { lulcLabel } from './terrain-correction';
import { TerrainService } from './terrain.service';
import { ConsensusService } from './consensus.service';
import { HOME } from '../geo/home';
import { UnitsService } from '../units/units.service';
import { INDIA_GRID } from './derived-fields';

/** How often the card is worked out again while only the time changes: dragging the time bar, and playing the forecast. */
export const SCRUB_INTERVAL_MS = 140;
export const PLAY_INTERVAL_MS = 900;
/** The full list of values is much bigger (every variable at two steps), so it follows the time bar more slowly. */
export const DETAIL_INTERVAL_MS = 350;
/** How long new values may take before the old ones are said to be out of date (pictures still downloading): until then a quick update is not announced. */
export const STALE_AFTER_MS = 450;

/** Click-to-inspect: reads the forecast variables at a point, blended to the selected time. */
@Injectable({ providedIn: 'root' })
export class ForecastInspectorService {
  private readonly catalog = inject(ForecastCatalogService);
  private readonly loader = inject(FieldLoaderService);
  private readonly state = inject(ForecastStateService);
  private readonly terrain = inject(TerrainService);
  private readonly districts = inject(DistrictLookupService);
  private readonly placeSearch = inject(PlaceSearchService);
  private readonly consensus = inject(ConsensusService);
  private readonly unitsService = inject(UnitsService);
  private readonly globalForecast = inject(GlobalForecastService);

  /** The clicked location, or null when nothing is selected. */
  readonly selected = signal<{ lat: number; lon: number } | null>(null);
  readonly point = signal<PointForecast | null>(null);
  /** The name of the place when it was chosen by name (a search result); null when the point was clicked on the map. */
  readonly label = signal<string | null>(null);
  /** The full list of values is wanted (the place card has "All values" open). Otherwise only the summary is read. */
  readonly detail = signal(false);
  private homeDone = false;
  readonly busy = signal(false);
  /**
   * The values on the card and in the bubble beside the pin belong to an earlier time or period: the new ones are slow to arrive
   * (the pictures are still downloading) or could not be read. Showing the old number as if it were current is a wrong value, so
   * the card and the bubble say so (see the place card and the map pin).
   */
  private readonly slow = signal(false);
  readonly stale = computed(() => {
    if (this.slow()) return true;
    // the period of the rain total is not written on the card: a value for another period is out of date at once, not after a wait
    const p = this.point()?.period;
    return !!p && this.state.activeLayerId() === 'raintot' && (p.from !== this.state.rangeStartMs() || p.to !== this.state.rangeEndMs());
  });
  /** How many of the variables wanted for the full list have been read (the card says so while it waits). */
  readonly progress = signal<{ done: number; total: number }>({ done: 0, total: 0 });

  private token = 0;
  private lastKey = '';
  private lastRunAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private pointValuesCache: { key: string; values: Record<string, number>; place?: { district: string | null; state: string | null }; ground?: ReturnType<TerrainService['pointTerrain']>; rev?: { name: string; region: string } | null } | null = null;

  constructor() {
    // Recompute whenever the point, the time or the model run changes (e.g. while scrubbing).
    effect(() => {
      const sel = this.selected();
      const time = this.state.timeMs();
      const level = this.state.level();
      const manifest = this.catalog.manifest();
      const layerId = this.state.activeLayerId(); // the rain period and the all-models category are worked out only while their layer is on
      this.state.rangeStartMs(); // dragging the ends of the period moves the card like the time does: rate-limited, not in the key
      this.state.rangeEndMs();
      const detail = this.detail();
      const units = Object.values(this.unitsService.units()).join(','); // the rows are text in the chosen units
      if (!sel) {
        this.cancelPending();
        this.point.set(null);
        this.settle(false);
        return;
      }
      // anything but the time is a new question and is answered at once; the time alone moves a lot (a drag, a play) and is rate-limited
      const key = [sel.lat, sel.lon, level, manifest?.run, manifest?.build, layerId, detail, units].join('|');
      const onlyTime = key === this.lastKey && time !== null;
      this.lastKey = key;
      untracked(() => this.request(onlyTime));
    });
    // the card opens on the home place the first time a forecast is on screen (windy.com starts on a place too), and never again after
    // it has been closed
    effect(() => {
      if (this.homeDone || this.catalog.status() !== 'ready' || !this.state.forecastActive() || this.selected()) return;
      untracked(() => {
        this.homeDone = true;
        this.select(HOME.lat, HOME.lon, HOME.name);
      });
    });
    // Switching every forecast overlay off closes the card.
    effect(() => {
      if (!this.state.forecastActive()) this.close();
    });
  }

  /** A place was chosen another way (a shared link): the card does not open on the home place as well. */
  skipHome(): void {
    this.homeDone = true;
  }

  select(lat: number, lon: number, label: string | null = null): void {
    this.label.set(label);
    this.selected.set({ lat, lon });
  }

  close(): void {
    this.selected.set(null);
    this.label.set(null);
    this.detail.set(false);
  }

  /** Works out the card now, or (when only the time has moved and it was worked out a moment ago) once the interval is over. */
  private request(onlyTime: boolean): void {
    const interval = this.state.playing() ? PLAY_INTERVAL_MS : this.detail() ? DETAIL_INTERVAL_MS : SCRUB_INTERVAL_MS;
    const due = this.lastRunAt + interval - performance.now();
    if (!onlyTime || due <= 0) {
      this.cancelPending();
      this.run();
    } else if (this.timer === null) {
      // one trailing run is enough: it reads the time as it is when it runs
      this.timer = setTimeout(() => {
        this.timer = null;
        this.run();
      }, due);
    }
  }

  private cancelPending(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Starts the clock on a newer answer: if it is not in by then, the numbers on show are marked out of date. */
  private armStale(my: number): void {
    if (this.staleTimer !== null) clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null;
      if (my === this.token) this.slow.set(true);
    }, STALE_AFTER_MS);
  }

  /** The answer is in (not stale), or could not be had (stale: the numbers on show stay marked until a later one succeeds). */
  private settle(stale: boolean): void {
    if (this.staleTimer !== null) clearTimeout(this.staleTimer);
    this.staleTimer = null;
    this.slow.set(stale);
  }

  private run(): void {
    const sel = this.selected();
    this.lastRunAt = performance.now();
    if (sel) void this.compute(sel.lat, sel.lon);
  }

  private async compute(lat: number, lon: number): Promise<void> {
    const manifest = this.catalog.manifest();
    const time = this.state.timeMs();
    if (!manifest || time === null) return;
    const regGrid = manifest.grid;
    const isGlobal = manifest.model === 'global' || regGrid.step * regGrid.nx >= 359;
    const useRegional = !isGlobal && lat <= regGrid.latMax && lat >= regGrid.latMin && lon >= regGrid.lonMin && lon <= regGrid.lonMax && inForecastBox(lat, lon);
    const useCatalogLoader = isGlobal || useRegional;
    const activeManifest = isGlobal ? manifest : (useRegional ? manifest : await this.globalForecast.ensureManifest());
    if (!activeManifest) {
      this.point.set(null); // outside the forecast domain and no global run live yet
      this.settle(false);
      return;
    }
    const g = activeManifest.grid;
    const sampleLon = useRegional ? lon : ((((lon + 180) % 360) + 360) % 360) - 180;
    if (lat > g.latMax || lat < g.latMin) {
      this.point.set(null);
      this.settle(false);
      return;
    }
    const my = ++this.token;
    this.busy.set(true);
    this.armStale(my);
    let answered = false;
    try {
      const times = useCatalogLoader ? this.catalog.validTimes() : activeManifest.steps.map(s => Date.parse(s.valid));
      const { a, b, mix } = bracketSteps(times, time);
      const hA = activeManifest.steps[a].h;
      const hB = activeManifest.steps[b].h;
      const level = this.state.level();
      const detailed = this.detail();
      const wanted = detailed ? inspectVars(level) : summaryVars(this.state.activeLayer());
      const pointCacheKey = `${lat}|${sampleLon}|${time}|${level}|${activeManifest.model}|${activeManifest.run}|${activeManifest.build ?? ''}`;
      const hit = this.pointValuesCache?.key === pointCacheKey ? this.pointValuesCache : null;
      const [place] = hit?.place
        ? [hit.place]
        : await Promise.all([
            this.districts.lookup(lat, lon),
            this.terrain.ensureLoaded().then(() => this.terrain.prepareAt(lat, sampleLon)).catch(() => null),
          ]);
      const values: Record<string, number> = hit ? { ...hit.values } : {};
      const missing = wanted.filter(id => !(id in values));
      let done = wanted.length - missing.length;
      if (detailed) this.progress.set({ done, total: wanted.length });
      await Promise.all(
        missing.map(async id => {
          const info = activeManifest.vars[id];
          if (!info) {
            values[id] = NaN;
          } else {
            const [bmpA, bmpB] = useCatalogLoader
              ? await Promise.all([this.loader.get(id, hA, 'low'), this.loader.get(id, hB, 'low')])
              : await Promise.all([this.globalForecast.getField(id, hA), this.globalForecast.getField(id, hB)]);
            if (!bmpA || !bmpB) {
              values[id] = NaN;
            } else {
              const gA = stepGrid(activeManifest, hA);
              const gB = stepGrid(activeManifest, hB);
              values[id] = blendTime(
                sampleRg16Bitmap(bmpA, gA, lat, sampleLon, info.min, info.max),
                sampleRg16Bitmap(bmpB, gB, lat, sampleLon, info.min, info.max),
                mix
              );
            }
          }
          done++;
          if (detailed && my === this.token) this.progress.set({ done, total: wanted.length });
        })
      );
      if (my !== this.token) return;
      const stepDeg = stepGrid(activeManifest, hA).step;
      const groundKm = stepDeg < 0.15 ? 9 : Math.max(useRegional ? this.catalog.model().groundKm : 28, Math.round(stepDeg * 111));
      const ground = hit?.ground ?? this.terrain.pointTerrain(lat, sampleLon, groundKm, activeManifest.grid);
      const needsReverse = !place.district && !place.state && !this.label() && (ground?.landFine === undefined || ground.landFine >= 0.25);
      const rev = hit ? hit.rev : (needsReverse ? await this.placeSearch.reverse(lat, sampleLon).catch(() => null) : null);
      if (my !== this.token) return;
      this.pointValuesCache = { key: pointCacheKey, values: { ...values }, place, ground, rev };
      // the two layers worked out in the browser: the rain in the chosen period, and the category every model agrees on
      const layerId = this.state.activeLayerId();
      const from = this.state.rangeStartMs();
      const to = this.state.rangeEndMs();
      const totalInfo = activeManifest.vars['raintot'];
      if (layerId === 'raintot' && totalInfo && from !== null && to !== null) {
        const totalAt = async (t: number): Promise<number> => {
          const s = bracketSteps(times, t);
          const h1 = activeManifest.steps[s.a].h;
          const h2 = activeManifest.steps[s.b].h;
          const [x, y] = useCatalogLoader
            ? await Promise.all([this.loader.get('raintot', h1), this.loader.get('raintot', h2)])
            : await Promise.all([this.globalForecast.getField('raintot', h1), this.globalForecast.getField('raintot', h2)]);
          if (!x || !y) return NaN;
          return blendTime(
            sampleRg16Bitmap(x, stepGrid(activeManifest, h1), lat, sampleLon, totalInfo.min, totalInfo.max),
            sampleRg16Bitmap(y, stepGrid(activeManifest, h2), lat, sampleLon, totalInfo.min, totalInfo.max),
            s.mix
          );
        };
        const [atEnd, atStart] = await Promise.all([totalAt(to), totalAt(from)]);
        const diff = atEnd - atStart;
        if (Number.isFinite(diff)) values['rainrange'] = diff < 0.15 ? 0 : Math.max(0, diff);
      }
      if (useRegional && (layerId === 'extreme' || detailed) && !activeManifest.vars['extreme']) {
        const agreed = await this.consensus.compute(time);
        if (agreed) values['extreme'] = sampleGrid(agreed.values, INDIA_GRID, lat, lon);
      }
      if (my !== this.token) return; // a newer request replaced this one
      this.point.set({
        lat,
        lon,
        district: place.district,
        state: place.state,
        placeName: rev?.name ?? null,
        placeRegion: rev?.region ?? null,
        elevationM: ground?.fine ?? null,
        surfaceType: ground?.lulc ? lulcLabel(ground.lulc) : null,
        landFine: ground?.landFine ?? null,
        modelId: activeManifest.model,
        modelLabel: isGlobal ? this.catalog.model().label : (useRegional ? this.catalog.model().label : 'ECMWF 9km / AIFS 25km'),
        run: activeManifest.run,
        timeMs: time,
        rows: buildPointRows(values, ground, level, { timeMs: time, lat, lon }, this.unitsService.units()),
        values: { ...values },
        detailed,
        period: 'rainrange' in values && from !== null && to !== null ? { from, to } : undefined,
      });
      answered = true;
    } catch (err) {
      console.warn('[forecast] inspect failed', err);
    } finally {
      if (my === this.token) {
        this.busy.set(false);
        this.settle(!answered);
      }
    }
  }
}
