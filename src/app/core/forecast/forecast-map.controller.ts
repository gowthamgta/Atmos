import { rowsForLayer } from './point-forecast';
import { ConsensusService } from './consensus.service';
import { INDIA_GRID, blendFields, differenceField, encodeFieldBitmap } from './derived-fields';
import { EffectRef, Injectable, Injector, effect, inject } from '@angular/core';
import type { Map as MapLibreMap, MapMouseEvent, Marker } from 'maplibre-gl';
import { maplibre } from '../map/maplibre-lazy';
import { ScalarFieldLayer } from '../rendering/scalar-field.layer';
import { WindParticlesLayer } from '../rendering/wind-particles.layer';
import { isobarGeoJson } from './contours';
import { CycloneData, cycloneGeoJson, loadCyclones } from './cyclone-tracks';
import { LIGHTNING_AGE_COLOURS, LIGHTNING_WINDOW_S, ImdLightning, ageStrokes, imdStrokes, lightningGeoJson, lightningShown, loadImdLightning, loadLightning, markArrivals } from './lightning';
import { MapLayerService } from '../services/map-layer.service';
import type { Stroke } from './lightning';
import { decodeFieldBitmap, decodeStridedFieldBitmap } from './field-decode';
import { LowPowerService } from '../ui/low-power.service';
import { FieldLoaderService } from './field-loader.service';
import { ForecastCatalogService } from './forecast-catalog.service';
import { ForecastInspectorService } from './forecast-inspector.service';
import { ForecastStateService } from './forecast-state.service';
import { TerrainService } from './terrain.service';
import { ForecastManifest, bracketSteps, stepGrid } from './forecast.model';
import { FORECAST_LAYERS, type ForecastLayerDef } from './forecast-layers';
import { isPhone } from '../ui/device-profile';
import { MeteogramService } from '../meteogram/meteogram.service';
import { PerfMeterService } from '../ui/perf-meter.service';

/** How strongly the 90 m relief is shaded into the forecast colours when it is on. */
export const RELIEF_STRENGTH = 0.55;

/**
 * Owns the forecast GL layers on the map (colour field and wind particles): mounts them, and keeps them showing
 * the right field images and blend weight for the selected layer and time. The map component only calls
 * attach()/detach().
 */
@Injectable({ providedIn: 'root' })
export class ForecastMapController {
  private readonly injector = inject(Injector);
  private readonly catalog = inject(ForecastCatalogService);
  private readonly loader = inject(FieldLoaderService);
  private readonly state = inject(ForecastStateService);
  private readonly mapLayers = inject(MapLayerService);
  private readonly terrain = inject(TerrainService);
  private readonly inspector = inject(ForecastInspectorService);
  private readonly consensus = inject(ConsensusService);
  private readonly meteogram = inject(MeteogramService);
  private readonly perf = inject(PerfMeterService);
  private readonly lowPower = inject(LowPowerService);

  private map: MapLibreMap | null = null;
  private layer: ScalarFieldLayer | null = null;
  private windLayer: WindParticlesLayer | null = null;
  private effects: EffectRef[] = [];
  private marker: Marker | null = null;
  private pinLabel: HTMLSpanElement | null = null;
  /** Bumped on every update so slow downloads for an old selection are dropped. */
  private token = 0;
  private windToken = 0;
  private isobarToken = 0;
  private isobarTimer: ReturnType<typeof setTimeout> | null = null;
  private lastIsobarUpdate = 0;
  private readonly rainRangeCache = new Map<string, ImageBitmap>();

  private cycloneLoadedAt = 0;
  private cycloneLoading = false;
  /** The tracks last loaded, drawn again for each time on the bar (the cone starts and the storm marker sits at that time). */
  private cycloneData: CycloneData | null = null;
  private cycloneDrawnFor = '';
  private lightningTimer: ReturnType<typeof setInterval> | null = null;
  private lightningTick: ReturnType<typeof setInterval> | null = null;
  private lightningStrokes: Stroke[] = [];
  private lightningFetchedAt = 0;
  private lightningLoading = false;
  private imdLightning: ImdLightning | null = null;
  private imdTimer: ReturnType<typeof setInterval> | null = null;

  private static readonly CYCLONE_SOURCE = 'forecast-cyclones';
  public static readonly CYCLONE_LAYERS = [
    'forecast-cyclone-motion-arrow',
    'forecast-cyclone-now-label',
    'forecast-cyclone-now-icon',
    'forecast-cyclone-now',
    'forecast-cyclone-labels',
    'forecast-cyclone-points',
    'forecast-cyclone-track',
    'forecast-cyclone-casing',
    'forecast-cyclone-cone-line',
    'forecast-cyclone-cone',
  ];
  private static readonly CYCLONE_IMAGE = 'cyclone-symbol';
  private static readonly LIGHTNING_SOURCE = 'forecast-lightning';
  private static readonly LIGHTNING_LAYER = 'forecast-lightning-bolts';
  private static readonly LIGHTNING_IMAGE = 'lightning-bolt';
  private static readonly LIGHTNING_FLASH = 'forecast-lightning-flash';
  private static readonly LIGHTNING_REFRESH_MS = 5_000;
  private static readonly LIGHTNING_TICK_MS = 1_000;
  /** IMD's map changes every 15 to 30 minutes: looked for every three. */
  private static readonly IMD_LIGHTNING_MS = 180_000;
  private static readonly ISOBAR_SOURCE = 'forecast-isobars';
  private static readonly ISOBAR_MIN_INTERVAL_MS = 150;

  private readonly initialWarmEffect = effect(() => {
    const manifest = this.catalog.manifest();
    const time = this.state.timeMs();
    const validTimes = this.catalog.validTimes();
    const def = this.state.activeLayer();
    if (this.map || !manifest || time === null || validTimes.length === 0 || !def || !manifest.vars[def.varId]) return;
    // Start downloading initial PNGs immediately while MapLibre/tiles initialize so the first frame paints with 0 ms wait.
    const { a, b } = bracketSteps(validTimes, time);
    const hA = manifest.steps[a].h;
    const hB = manifest.steps[b].h;
    const varIds = def.varId2 ? [def.varId, def.varId2] : [def.varId];
    for (const v of varIds) {
      void this.loader.get(v, hA, 'high').catch(() => undefined);
      void this.loader.get(v, hB, 'high').catch(() => undefined);
    }
    if (this.state.windParticles()) {
      const [uVar, vVar] = this.state.windVars();
      if (manifest.vars[uVar] && manifest.vars[vVar]) {
        for (const v of [uVar, vVar]) {
          void this.loader.get(v, hA, 'auto').catch(() => undefined);
          void this.loader.get(v, hB, 'auto').catch(() => undefined);
        }
      }
    }
  }, { injector: this.injector });

  /** Mount the layers below `beforeId` (so boundaries and labels stay on top). */
  attach(map: MapLibreMap, beforeId?: string): void {
    this.detach();
    this.map = map;
    void this.terrain.ensureLoaded().catch(() => null);
    this.layer = new ScalarFieldLayer();
    map.addLayer(this.layer, beforeId);
    // the particle step needs no log, tan or cos per particle (see particle-system.ts), so these counts cost less than 1800 and 11000 did
    this.windLayer = new WindParticlesLayer(window.innerWidth < 700 ? 2200 : 8000);
    map.addLayer(this.windLayer, beforeId); // added second, so the streaks draw over the colour field
    this.perf.probe('streaks', () => String(this.windLayer?.particleCount ?? 0));
    this.addIsobarLayers(map, beforeId);
    this.addCycloneLayers(map);
    this.addLightningLayer(map);
    this.cycloneLoadedAt = 0;
    map.on('click', this.onMapClick);
    this.effects = [
      effect(() => this.update(), { injector: this.injector }),
      effect(() => this.updateWind(), { injector: this.injector }),
      effect(() => this.updateIsobars(), { injector: this.injector }),
      effect(() => this.updateCyclones(), { injector: this.injector }),
      effect(() => this.updateLightning(), { injector: this.injector }),
      effect(() => this.syncMarker(), { injector: this.injector }),
    ];
  }

  detach(): void {
    this.perf.probe('streaks', null);
    this.effects.forEach(e => e.destroy());
    this.effects = [];
    this.map?.off('click', this.onMapClick);
    this.marker?.remove();
    this.marker = null;
    this.token++;
    this.windToken++;
    this.isobarToken++;
    if (this.isobarTimer) clearTimeout(this.isobarTimer);
    this.isobarTimer = null;
    if (this.map) {
      this.removeIsobarLayers(this.map);
      this.removeCycloneLayers(this.map);
      this.removeLightningLayer(this.map);
    }
    this.stopLightning();
    for (const l of [this.layer, this.windLayer]) {
      if (this.map && l && this.map.getLayer(l.id)) this.map.removeLayer(l.id);
    }
    for (const bmp of this.rainRangeCache.values()) bmp.close();
    this.rainRangeCache.clear();
    this.layer = null;
    this.windLayer = null;
    this.windCacheKey = '';
    this.windCacheFrame = null;
    this.map = null;
  }

  /** Clicking the map while a forecast overlay is shown inspects that point. */
  private readonly onMapClick = (e: MapMouseEvent): void => {
    if (this.state.forecastActive()) {
      this.inspector.select(e.lngLat.lat, e.lngLat.lng);
      this.meteogram.noteMapClick();   // the first click on the map opens the meteogram of the place (once; after that it stays as the visitor left it)
    }
  };

  private syncMarker(): void {
    const sel = this.inspector.selected();
    // read here, so the bubble follows the time, the layer, the altitude and the units
    const point = this.inspector.point();
    const stale = this.inspector.stale();
    const layerId = this.state.activeLayerId();
    const level = this.state.level();
    if (!this.map || !sel) {
      this.marker?.remove();
      this.marker = null;
      this.pinLabel = null;
      return;
    }
    if (!this.marker) {
      const el = document.createElement('div');
      el.className = 'forecast-pin';
      el.style.cssText =
        'position:relative;width:14px;height:14px;border-radius:50%;background:#0ea5e9;border:2px solid #fff;box-shadow:0 0 0 3px rgba(56,189,248,.45),0 2px 6px rgba(0,0,0,.6);pointer-events:none;';
      // the value of the layer at the pin, in a translucent crystal glass pill clamped cleanly inside the viewport
      const label = document.createElement('span');
      label.style.cssText =
        'position:absolute;left:18px;top:50%;transform:translateY(-50%);padding:3px 11px;border-radius:14px;background:rgba(12,20,34,.52);backdrop-filter:blur(6px) saturate(1.25);-webkit-backdrop-filter:blur(6px) saturate(1.25);border:1px solid rgba(255,255,255,.38);color:#fff;font:600 13px -apple-system,system-ui,"Segoe UI",Roboto,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:inset 1px 1px 0 rgba(255,255,255,.5),0 6px 18px rgba(0,0,0,.36);text-shadow:0 1px 2px rgba(0,0,0,.6);font-variant-numeric:tabular-nums;';
      el.appendChild(label);
      this.pinLabel = label;
      this.marker = new (maplibre().Marker)({ element: el }).setLngLat([sel.lon, sel.lat]).addTo(this.map);
    } else {
      this.marker.setLngLat([sel.lon, sel.lat]);
    }
    if (this.pinLabel) {
      const row = point ? rowsForLayer(point.rows, layerId, level)[0] : undefined;
      // an out-of-date number (the new one is slow to arrive) is not shown as if it were current
      let text = row && row.text.length <= 28 && !row.text.startsWith('–') ? (stale ? '…' : row.text) : '';
      if (text && row?.meaning && !stale) {
        text = `${text} · ${row.meaning.split('·')[0].trim()}`;
      }
      this.pinLabel.textContent = text;
      this.pinLabel.style.display = text ? '' : 'none';
      const vw = this.map.getCanvas().clientWidth;
      const px = this.map.project([sel.lon, sel.lat]).x;
      const nearRight = vw > 520 ? px > vw - 220 : px > vw * 0.54;
      const room = nearRight ? px - 26 : vw - px - 26;
      this.pinLabel.style.maxWidth = `${Math.max(110, Math.floor(room))}px`;
      this.pinLabel.style.left = nearRight ? 'auto' : '18px';
      this.pinLabel.style.right = nearRight ? '18px' : 'auto';
    }
  }

  private update(): void {
    const layer = this.layer;
    const def = this.state.activeLayer();
    const manifest = this.catalog.manifest();
    const time = this.state.timeMs();
    const validTimes = this.catalog.validTimes();
    if (!layer) return;
    if (!def) {
      layer.setLayer(null);
      return;
    }
    const consensusLayer = def.id === 'extreme' && manifest ? !manifest.vars['extreme'] : false; // multi-model consensus when the model lacks extreme
    const rangeLayer = def.id === 'raintot';               // the rain between two chosen times
    const rangeStart = this.state.rangeStartMs();          // read here so the layer redraws when the slider moves
    const rangeEnd = this.state.rangeEndMs();
    const terrain = this.terrain.data();
    const modelBitmap = terrain ? this.terrain.modelGround(terrain, this.catalog.model().groundKm).bitmap : null;
    const relief = this.state.relief() ? RELIEF_STRENGTH : 0;
    layer.setTerrain(terrain, modelBitmap);
    layer.setRelief(relief);
    layer.setLite(isPhone() || this.lowPower.lowPower());
    if (!manifest || time === null || validTimes.length === 0) {
      layer.setLayer(null);
      return;
    }

    if (consensusLayer) {
      void this.updateConsensus(layer, def, time, ++this.token);
      return;
    }
    if (rangeLayer) {
      void this.updateRainRange(layer, def, manifest, rangeStart, rangeEnd, ++this.token);
      return;
    }

    const info = manifest.vars[def.varId];
    const info2 = def.varId2 ? manifest.vars[def.varId2] : undefined;
    if (!info || (def.varId2 && !info2)) {
      console.warn(`[forecast] variable ${def.varId2 ?? def.varId} missing from run ${manifest.run}`);
      layer.setLayer(null);
      return;
    }

    const my = ++this.token;
    const { a, b, mix } = bracketSteps(validTimes, time);
    const hA = manifest.steps[a].h;
    const hB = manifest.steps[b].h;
    const prefix = `${manifest.model}/${manifest.run}`;
    const varIds = def.varId2 ? [def.varId, def.varId2] : [def.varId];
    const applyBitmaps = (bitmaps: ImageBitmap[]) => {
      const frame = (v: string, h: number, bitmap: ImageBitmap) => ({ key: `${prefix}/${v}/${h}`, bitmap, grid: stepGrid(manifest, h) });
      layer.setGrid(manifest.grid);
      layer.setLayer(def, [info.min, info.max], info2 ? [info2.min, info2.max] : undefined);
      layer.setFrames(
        frame(def.varId, hA, bitmaps[0]),
        frame(def.varId, hB, bitmaps[1]),
        mix,
        def.varId2 ? frame(def.varId2, hA, bitmaps[2]) : null,
        def.varId2 ? frame(def.varId2, hB, bitmaps[3]) : null,
        time
      );
      // the moment a picked layer's data is on the GPU (its picture is on the next frame): what the layer-switch benchmark times
      performance.mark('forecast-layer-shown', { detail: def.id });
      // Warm only the immediate next step so switching layers never competes with large 0.1° prefetch bursts.
      const nextH = manifest.steps[b + 1]?.h;
      if (nextH !== undefined) for (const v of varIds) this.loader.prefetch(v, [nextH]);
      this.prefetchOtherLayers(manifest, [hA, hB]);
    };
    const cached = varIds.flatMap(v => [this.loader.peek(v, hA), this.loader.peek(v, hB)]);
    if (cached.every((bmp): bmp is ImageBitmap => bmp !== null)) {
      applyBitmaps(cached);
      return;
    }
    void Promise.all(varIds.flatMap(v => [this.loader.get(v, hA, 'high'), this.loader.get(v, hB, 'high')]))
      .then(bitmaps => {
        if (my !== this.token || !this.layer) return; // a newer selection replaced this one
        applyBitmaps(bitmaps);
      })
      .catch(err => console.warn('[forecast] field load failed', err));
  }

  /**
   * Pre-fetches and pre-uploads the other layers' pictures for the active time in small background batches once the first
   * picture is on screen, so switching to any layer paints in <16 ms from cached GPU textures without stalls.
   */
  private prefetchOtherLayers(manifest: ForecastManifest, steps: readonly number[]): void {
    const key = `${manifest.model}/${manifest.run}/${steps.join(',')}`;
    if (key === this.prefetchedFor) return;
    this.prefetchedFor = key;
    const priorityOrder = ['u10', 'v10', 't2', 'precip', 'cape', 'feels', 'raintot', 'dew', 'gust', 'rh', 'msl', 'tcwv', 'vis', 'li', 'cin', 'tmin24', 'tmax24'];
    const allVars = [...new Set(FORECAST_LAYERS.filter(l => (l.id !== 'extreme' || manifest.vars['extreme'])).flatMap(l => (l.varId2 ? [l.varId, l.varId2] : [l.varId])))]
      .filter(v => manifest.vars[v]);
    allVars.sort((a, b) => {
      const ia = priorityOrder.indexOf(a);
      const ib = priorityOrder.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    const idle = (cb: () => void) => {
      const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(cb, { timeout: 1200 });
      else setTimeout(cb, 80);
    };
    const prefix = `${manifest.model}/${manifest.run}`;
    const next = (i: number): void => {
      if (i >= allVars.length || this.prefetchedFor !== key) return;
      const batch = allVars.slice(i, i + 3);
      idle(() => {
        Promise.all(batch.flatMap(v => steps.map(h =>
          this.loader.get(v, h, 'low').then(bitmap => {
            if (this.prefetchedFor === key && this.layer) {
              this.layer.preuploadFrame({ key: `${prefix}/${v}/${h}`, bitmap, grid: stepGrid(manifest, h) });
            }
          }).catch(() => undefined)
        ))).finally(() => next(i + 3));
      });
    };
    setTimeout(() => next(0), 450); // start right after first picture settles so quick-dock layers switch instantaneously
  }
  private prefetchedFor = '';

  /** The rain between the two chosen times: the running total at the end minus the one at the start, each blended between its two steps. */
  private updateRainRange(layer: ScalarFieldLayer, def: ForecastLayerDef, manifest: ForecastManifest, start: number | null, end: number | null, my: number): Promise<void> {
    return this.renderRainRange(layer, def, manifest, this.catalog.validTimes(), h => this.loader.get('raintot', h, 'high'), start, end, () => my === this.token && !!this.layer);
  }

  private async renderRainRange(
    layer: ScalarFieldLayer,
    def: ForecastLayerDef,
    manifest: ForecastManifest,
    validTimes: readonly number[],
    loadStep: (h: number) => Promise<ImageBitmap | null>,
    start: number | null,
    end: number | null,
    stillValid: () => boolean
  ): Promise<void> {
    const info = manifest.vars['raintot'];
    if (!info || start === null || end === null || validTimes.length === 0) {
      layer.setLayer(null);
      return;
    }
    const rangeKey = `${manifest.model}/${manifest.run}.${manifest.build ?? ''}/raintot-range/${start}-${end}`;
    const cachedRange = this.rainRangeCache.get(rangeKey);
    if (cachedRange) {
      this.rainRangeCache.delete(rangeKey);
      this.rainRangeCache.set(rangeKey, cachedRange);
      const frame = { key: rangeKey, bitmap: cachedRange, grid: manifest.grid };
      layer.setGrid(manifest.grid);
      layer.setLayer(def, [info.min, info.max]);
      layer.setFrames(frame, frame, 0);
      performance.mark('forecast-layer-shown', { detail: def.id });
      return;
    }
    const minVal = info.min ?? (info as any)?.lo ?? 0;
    const maxVal = info.max ?? (info as any)?.hi ?? 100;
    const totalAt = async (t: number): Promise<Float32Array | null> => {
      const { a, b, mix } = bracketSteps(validTimes, t);
      const [bmpA, bmpB] = await Promise.all([loadStep(manifest.steps[a].h), loadStep(manifest.steps[b].h)]);
      if (!bmpA || !bmpB) return null;
      return blendFields(decodeFieldBitmap(bmpA, minVal, maxVal), decodeFieldBitmap(bmpB, minVal, maxVal), mix);
    };
    try {
      const atStartPromise = (start !== null && start <= validTimes[0])
        ? Promise.resolve(new Float32Array(manifest.grid.nx * manifest.grid.ny))
        : totalAt(start);
      const [atEnd, atStart] = await Promise.all([totalAt(end), atStartPromise]);
      if (!stillValid()) return;
      if (!atEnd || !atStart) {
        layer.setLayer(null);
        return;
      }
      const bitmap = await encodeFieldBitmap(differenceField(atEnd, atStart), manifest.grid, minVal, maxVal);
      if (!stillValid()) {
        bitmap.close();
        return;
      }
      const prevBmp = this.rainRangeCache.get(rangeKey);
      if (prevBmp && prevBmp !== bitmap) prevBmp.close();
      this.rainRangeCache.delete(rangeKey);
      this.rainRangeCache.set(rangeKey, bitmap);
      while (this.rainRangeCache.size > 8) {
        const oldestKey = this.rainRangeCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldestBmp = this.rainRangeCache.get(oldestKey);
        this.rainRangeCache.delete(oldestKey);
        oldestBmp?.close();
      }
      const frame = { key: rangeKey, bitmap, grid: manifest.grid };
      layer.setGrid(manifest.grid);
      layer.setLayer(def, [info.min, info.max]);
      layer.setFrames(frame, frame, 0);
      performance.mark('forecast-layer-shown', { detail: def.id });
    } catch (err) {
      console.warn('[forecast] rain accumulation failed', err);
    }
  }

  /** The multi-model 24 h rain probability layer (`0..100 %`, see ConsensusService). */
  private async updateConsensus(layer: ScalarFieldLayer, def: ForecastLayerDef, time: number, my: number): Promise<void> {
    try {
      const result = await this.consensus.compute(time);
      if (my !== this.token || !this.layer) return;
      if (!result) {
        layer.setLayer(null);
        return;
      }
      const bitmap = await encodeFieldBitmap(result.values, INDIA_GRID, 0, 100);
      if (my !== this.token || !this.layer) return;
      const frame = { key: `consensus/${Math.round(time / 60_000)}/${result.models.join(',')}`, bitmap };
      layer.setGrid(INDIA_GRID);
      layer.setLayer(def, [0, 100]);
      layer.setFrames(frame, frame, 0);
    } catch (err) {
      console.warn('[forecast] consensus failed', err);
    }
  }

  private addIsobarLayers(map: MapLibreMap, beforeId?: string): void {
    map.addSource(ForecastMapController.ISOBAR_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'forecast-isobar-lines',
      type: 'line',
      source: ForecastMapController.ISOBAR_SOURCE,
      layout: { 'line-join': 'round', 'line-cap': 'round', visibility: 'none' },
      paint: {
        'line-color': 'rgba(255, 255, 255, 0.62)',
        'line-width': ['case', ['get', 'major'], 1.7, 0.9],
      },
    }, beforeId);
    map.addLayer({
      id: 'forecast-isobar-labels',
      type: 'symbol',
      source: ForecastMapController.ISOBAR_SOURCE,
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': 320,
        'text-field': ['get', 'label'],
        'text-font': ['Open Sans Regular', 'Arial Unicode MS Regular'],
        'text-size': 11,
        'text-keep-upright': true,
        visibility: 'none',
      },
      paint: {
        'text-color': 'rgba(255, 255, 255, 0.92)',
        'text-halo-color': 'rgba(8, 12, 22, 0.85)',
        'text-halo-width': 1.4,
      },
    }, beforeId);
  }

  /**
   * Forecast tracks of tropical cyclones, drawn on top: the cone of the typical track error from the time on the bar, the track coloured by the
   * storm's IMD class on a dark casing, a point every 12 h with a label each day, and the storm where it is at the time on the bar.
   */
  private addCycloneLayers(map: MapLibreMap): void {
    const source = ForecastMapController.CYCLONE_SOURCE;
    if (!map.hasImage(ForecastMapController.CYCLONE_IMAGE)) map.addImage(ForecastMapController.CYCLONE_IMAGE, this.cycloneImage());
    map.addSource(source, { type: 'geojson', data: cycloneGeoJson(null) });
    const hidden = { visibility: 'none' as const };
    const kind = (k: string) => ['==', ['get', 'kind'], k] as ['==', ['get', string], string];
    map.addLayer({ id: 'forecast-cyclone-cone', type: 'fill', source, filter: kind('cone'), layout: hidden,
      paint: { 'fill-color': '#ffffff', 'fill-opacity': 0.1 } });
    map.addLayer({ id: 'forecast-cyclone-cone-line', type: 'line', source, filter: kind('cone'), layout: { 'line-join': 'round', ...hidden },
      paint: { 'line-color': '#ffffff', 'line-opacity': 0.6, 'line-width': 1.2, 'line-dasharray': [3, 2] } });
    map.addLayer({ id: 'forecast-cyclone-casing', type: 'line', source, filter: kind('segment'), layout: { 'line-join': 'round', 'line-cap': 'round', ...hidden },
      paint: { 'line-color': 'rgba(8, 12, 22, 0.92)', 'line-width': ['case', ['get', 'past'], 7.5, 6.0] } });
    map.addLayer({ id: 'forecast-cyclone-track', type: 'line', source, filter: kind('segment'), layout: { 'line-join': 'round', 'line-cap': 'round', ...hidden },
      paint: { 'line-color': ['get', 'color'], 'line-width': ['case', ['get', 'past'], 4.2, 3.5], 'line-opacity': 0.95 } });
    map.addLayer({ id: 'forecast-cyclone-motion-arrow', type: 'line', source, filter: kind('motion-arrow'), layout: { 'line-join': 'round', 'line-cap': 'round', ...hidden },
      paint: { 'line-color': '#38bdf8', 'line-width': 4.5, 'line-dasharray': [2, 1] } });
    map.addLayer({ id: 'forecast-cyclone-points', type: 'circle', source, filter: kind('point'), layout: hidden,
      paint: { 'circle-color': ['get', 'color'], 'circle-radius': ['case', ['get', 'day'], 6.0, 4.0], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.8,
        'circle-opacity': 0.95, 'circle-stroke-opacity': 0.95 } });
    map.addLayer({ id: 'forecast-cyclone-labels', type: 'symbol', source, filter: ['all', kind('point'), ['!=', ['get', 'label'], '']],
      layout: {
        'text-field': ['get', 'label'], 'text-font': ['Open Sans Regular', 'Arial Unicode MS Regular'], 'text-size': 11.5, 'text-line-height': 1.15,
        // beside the point on whichever side is free, the strongest first where they crowd
        'text-variable-anchor': ['left', 'right', 'top', 'bottom'], 'text-radial-offset': 0.9, 'text-justify': 'auto',
        'symbol-sort-key': ['-', 10, ['get', 'rank']], ...hidden,
      },
      paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(8, 12, 22, 0.92)', 'text-halo-width': 1.6 } });
    map.addLayer({ id: 'forecast-cyclone-now', type: 'circle', source, filter: kind('now'), layout: hidden,
      paint: { 'circle-color': ['get', 'color'], 'circle-radius': 13, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5, 'circle-opacity': 0.95 } });
    map.addLayer({ id: 'forecast-cyclone-now-icon', type: 'symbol', source, filter: kind('now'),
      layout: { 'icon-image': ForecastMapController.CYCLONE_IMAGE, 'icon-size': 0.5, 'icon-allow-overlap': true, 'icon-ignore-placement': true, ...hidden } });
    map.addLayer({ id: 'forecast-cyclone-now-label', type: 'symbol', source, filter: kind('now'),
      layout: {
        'text-field': ['get', 'label'], 'text-font': ['Open Sans Regular', 'Arial Unicode MS Regular'], 'text-size': 12.5,
        'text-line-height': 1.2, 'text-max-width': 24, 'text-justify': 'auto', ...hidden,
        // above or below the storm first (the track mostly runs sideways), on whichever side is free; placed before the daily labels, which move aside
        'text-variable-anchor': ['bottom', 'top', 'left', 'right'], 'text-radial-offset': 1.7,
      },
      paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(8, 12, 22, 0.95)', 'text-halo-width': 1.8 } });
  }

  /** A cyclone's symbol (two curved arms around an eye, white with a dark edge), drawn once for the marker of the storm. */
  private cycloneImage(): ImageData {
    const size = 48;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const c = size / 2;
    ctx.translate(c, c);
    const arm = () => {
      ctx.beginPath();
      ctx.moveTo(4, -6);
      ctx.bezierCurveTo(10, -14, 4, -21, -6, -20);
      ctx.bezierCurveTo(4, -17, 6, -11, 0, -7);
      ctx.closePath();
    };
    for (const pass of [0, 1]) {
      for (const turn of [0, Math.PI]) {
        ctx.save();
        ctx.rotate(turn);
        arm();
        if (pass === 0) {
          ctx.lineWidth = 3;
          ctx.strokeStyle = 'rgba(8, 12, 22, 0.85)';
          ctx.stroke();
        } else {
          ctx.fillStyle = '#ffffff';
          ctx.fill();
        }
        ctx.restore();
      }
    }
    ctx.beginPath();
    ctx.arc(0, 0, 7, 0, Math.PI * 2);
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(8, 12, 22, 0.85)';
    ctx.stroke();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    return ctx.getImageData(0, 0, size, size);
  }

  /** A pink bolt with a dark edge, drawn once for the symbol layer. */
  private boltImage(fill = '#ff7ad9'): ImageData {
    const size = 48;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.beginPath();
    ctx.moveTo(29, 4);
    ctx.lineTo(11, 27);
    ctx.lineTo(23, 27);
    ctx.lineTo(18, 44);
    ctx.lineTo(37, 20);
    ctx.lineTo(25, 20);
    ctx.closePath();
    ctx.lineJoin = 'round';
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(40, 8, 40, 0.9)';
    ctx.stroke();
    ctx.fillStyle = fill;
    ctx.fill();
    return ctx.getImageData(0, 0, size, size);
  }

  /** Lightning strokes as bolts coloured by age (white, yellow, orange, red: see LIGHTNING_AGE_COLOURS), fading a little over the 15 minutes they are shown. */
  private addLightningLayer(map: MapLibreMap): void {
    const source = ForecastMapController.LIGHTNING_SOURCE;
    LIGHTNING_AGE_COLOURS.forEach(([, colour], i) => {
      const name = `${ForecastMapController.LIGHTNING_IMAGE}-${i}`;
      if (!map.hasImage(name)) map.addImage(name, this.boltImage(colour));
    });
    const bolt: unknown[] = ['step', ['get', 'age'], `${ForecastMapController.LIGHTNING_IMAGE}-0`];
    LIGHTNING_AGE_COLOURS.slice(1).forEach(([from], i) => bolt.push(from, `${ForecastMapController.LIGHTNING_IMAGE}-${i + 1}`));
    map.addSource(source, { type: 'geojson', data: lightningGeoJson([]) });
    // no ring around a new strike (the owner asked for none, 23 Oct): the bolt's white colour (its first 2 minutes) marks it as new
    map.addLayer({
      id: ForecastMapController.LIGHTNING_LAYER, type: 'symbol', source,
      layout: {
        'icon-image': bolt as unknown as string, 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 4, 0.3, 8, 0.5, 11, 0.75], 'symbol-sort-key': ['-', ['get', 'age']], visibility: 'none',
      },
      paint: { 'icon-opacity': ['interpolate', ['linear'], ['get', 'age'], 0, 1, LIGHTNING_WINDOW_S, 0.55] },
    });
  }

  private removeLightningLayer(map: MapLibreMap): void {
    for (const id of [ForecastMapController.LIGHTNING_LAYER, ForecastMapController.LIGHTNING_FLASH]) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(ForecastMapController.LIGHTNING_SOURCE)) map.removeSource(ForecastMapController.LIGHTNING_SOURCE);
  }

  /** Draws the strokes as they are now: aged by the time since they were fetched, so the bolts fade and the flashes run between polls. */
  private drawLightning(): void {
    const source = this.map?.getSource(ForecastMapController.LIGHTNING_SOURCE) as { setData?: (d: unknown) => void } | undefined;
    if (!source?.setData) return;
    source.setData(lightningGeoJson(this.strokesNow(true)));
  }

  /** ILDN's strokes aged to now, and IMD's where ILDN has none (for the map no younger than ILDN's oldest class: they are past ones). */
  private strokesNow(forMap: boolean): Stroke[] {
    const now = Date.now();
    const ildn = this.lightningFetchedAt ? ageStrokes(this.lightningStrokes, (now - this.lightningFetchedAt) / 1000) : [];
    const imd = imdStrokes(this.imdLightning, ildn, now);
    return ildn.concat(forMap ? imd.map(s => ({ ...s, ageS: Math.min(s.ageS, LIGHTNING_WINDOW_S - 1) })) : imd);
  }

  private pullImdLightning(): void {
    void loadImdLightning().then(data => {
      if (!data || !this.map) return;
      this.imdLightning = data;
      this.drawLightning();
    });
  }

  private pullLightning(): void {
    if (this.lightningLoading) return;
    this.lightningLoading = true;
    void loadLightning().then(strokes => {
      if (!this.map || !strokes) return;
      const now = Date.now();
      const known = ageStrokes(this.lightningStrokes, (now - this.lightningFetchedAt) / 1000);
      this.lightningStrokes = markArrivals(strokes, known, 0, this.lightningFetchedAt === 0);
      this.lightningFetchedAt = now;
      this.drawLightning();
    }).finally(() => (this.lightningLoading = false));
  }

  private stopLightning(): void {
    if (this.lightningTimer) clearInterval(this.lightningTimer);
    if (this.lightningTick) clearInterval(this.lightningTick);
    if (this.imdTimer) clearInterval(this.imdTimer);
    this.lightningTimer = this.lightningTick = this.imdTimer = null;
    this.imdLightning = null;
    // the next start is a first poll again: its strokes do not all flash
    this.lightningStrokes = [];
    this.lightningFetchedAt = 0;
  }

  /** Shows the bolts while the radar or the satellite is on: fetched now and every five seconds, redrawn every second (nothing runs while it is off). */
  private updateLightning(): void {
    const map = this.map;
    if (!map) return;
    const on = lightningShown(this.mapLayers.layers());
    for (const id of [ForecastMapController.LIGHTNING_LAYER, ForecastMapController.LIGHTNING_FLASH]) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    }
    if (on && !this.lightningTimer) {
      this.pullLightning();
      this.lightningTimer = setInterval(() => this.pullLightning(), ForecastMapController.LIGHTNING_REFRESH_MS);
      this.lightningTick = setInterval(() => this.drawLightning(), ForecastMapController.LIGHTNING_TICK_MS);
      this.pullImdLightning();
      this.imdTimer = setInterval(() => this.pullImdLightning(), ForecastMapController.IMD_LIGHTNING_MS);
    } else if (!on && this.lightningTimer) {
      this.stopLightning();
    }
  }

  private removeCycloneLayers(map: MapLibreMap): void {
    for (const id of ForecastMapController.CYCLONE_LAYERS) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(ForecastMapController.CYCLONE_SOURCE)) map.removeSource(ForecastMapController.CYCLONE_SOURCE);
  }

  private satelliteCyclonesOn = false;
  private satelliteTimeMs: number | null = null;

  setSatelliteCycloneMode(on: boolean, timeMs: number | null): void {
    this.satelliteCyclonesOn = on;
    this.satelliteTimeMs = timeMs;
    this.cycloneDrawnFor = '';
    this.updateCyclones();
    if (on && this.map) {
      ensureCycloneLayersOnTop(this.map);
    }
  }

  /** Shows the tracks while the overlay is on; the file is fetched when first needed and again once it is 30 minutes old. */
  private updateCyclones(): void {
    const map = this.map;
    if (!map) return;
    const on = this.state.cyclones() || this.satelliteCyclonesOn;
    const time = this.satelliteCyclonesOn ? this.satelliteTimeMs : this.state.timeMs();
    for (const id of ForecastMapController.CYCLONE_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    if (!on) return;
    this.drawCyclones(time);
    if (this.cycloneLoading || Date.now() - this.cycloneLoadedAt < 30 * 60_000) return;
    this.cycloneLoading = true;
    void loadCyclones().then(data => {
      // the 30 minutes count from a load that worked: a failed one is tried again the next time the overlay is looked at
      if (data) this.cycloneLoadedAt = Date.now();
      if (!data) return;
      this.cycloneData = data;
      this.cycloneDrawnFor = '';
      const t = this.satelliteCyclonesOn ? this.satelliteTimeMs : this.state.timeMs();
      this.drawCyclones(t);
    }).finally(() => (this.cycloneLoading = false));
  }

  /** The tracks for a time on the bar (each hour once: the cone and the storm's place are worked out for it). */
  private drawCyclones(timeMs: number | null): void {
    const key = `${this.cycloneData?.run ?? ''}|${timeMs === null ? '' : Math.round(timeMs / 3_600_000)}`;
    if (!this.map || !this.cycloneData || key === this.cycloneDrawnFor) return;
    this.cycloneDrawnFor = key;
    (this.map.getSource(ForecastMapController.CYCLONE_SOURCE) as { setData?: (d: unknown) => void } | undefined)?.setData?.(cycloneGeoJson(this.cycloneData, timeMs));
  }

  private removeIsobarLayers(map: MapLibreMap): void {
    for (const id of ['forecast-isobar-labels', 'forecast-isobar-lines']) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(ForecastMapController.ISOBAR_SOURCE)) map.removeSource(ForecastMapController.ISOBAR_SOURCE);
  }

  /** Contours the blended pressure (or height) field and pushes it to the map (at most ~7 times a second). */
  private updateIsobars(): void {
    const map = this.map;
    if (!map) return;
    const manifest = this.catalog.manifest();
    const time = this.state.timeMs();
    const validTimes = this.catalog.validTimes();
    const on = this.state.isobars();
    const visibility = on ? 'visible' : 'none';
    for (const id of ['forecast-isobar-lines', 'forecast-isobar-labels']) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
    }
    // sea-level pressure at the ground; the height of the pressure surface at altitude
    const spec = this.state.contour();
    const info = manifest?.vars[spec.varId];
    if (!on || !manifest || !info || time === null || validTimes.length === 0) return;

    const my = ++this.isobarToken;
    const { a, b, mix } = bracketSteps(validTimes, time);
    const minVal = info.min ?? (info as any)?.lo ?? 0;
    const maxVal = info.max ?? (info as any)?.hi ?? 100;
    const hA = manifest.steps[a].h;
    const hB = manifest.steps[b].h;
    void Promise.all([this.loader.get(spec.varId, hA), this.loader.get(spec.varId, hB)])
      .then(([bmpA, bmpB]) => {
        if (my !== this.isobarToken || !this.map) return;
        const fa = decodeStridedFieldBitmap(bmpA, stepGrid(manifest, hA), minVal, maxVal, 720);
        const fb = decodeStridedFieldBitmap(bmpB, stepGrid(manifest, hB), minVal, maxVal, 720);
        const blended = new Float32Array(fa.values.length);
        for (let i = 0; i < blended.length; i++) {
          const vb = i < fb.values.length ? fb.values[i] : fa.values[i];
          blended[i] = fa.values[i] * (1 - mix) + vb * mix;
        }
        const geojson = isobarGeoJson(blended, fa.grid, spec.step);
        this.pushIsobars(geojson);
      })
      .catch(err => console.warn('[forecast] isobars failed', err));
  }

  private pushIsobars(geojson: ReturnType<typeof isobarGeoJson>): void {
    const apply = () => {
      this.isobarTimer = null;
      this.lastIsobarUpdate = performance.now();
      const source = this.map?.getSource(ForecastMapController.ISOBAR_SOURCE) as { setData?: (d: unknown) => void } | undefined;
      source?.setData?.(geojson);
    };
    if (this.isobarTimer) clearTimeout(this.isobarTimer); // only the newest data matters
    const wait = ForecastMapController.ISOBAR_MIN_INTERVAL_MS - (performance.now() - this.lastIsobarUpdate);
    if (wait <= 0) apply();
    else this.isobarTimer = setTimeout(apply, wait);
  }

  private windCacheKey = '';
  private windCacheFrame: any = null;

  /** Feeds the particle layer South India wind steps around the selected time. */
  private updateWind(): void {
    const wind = this.windLayer;
    if (!wind) return;
    const manifest = this.catalog.manifest();
    const time = this.state.timeMs();
    const validTimes = this.catalog.validTimes();
    const on = this.state.windParticles();
    const [uVar, vVar] = this.state.windVars();
    if (!on) {
      wind.setVisible(false);
      wind.setWind(null);
      return;
    }

    const my = ++this.windToken;
    if (manifest && time !== null && validTimes.length > 0 && manifest.vars[uVar] && manifest.vars[vVar]) {
      const { a, b, mix } = bracketSteps(validTimes, time);
      const hA = manifest.steps[a].h;
      const hB = manifest.steps[b].h;
      const key = `${manifest.model}/${manifest.run}.${manifest.build ?? ''}|${uVar}|${vVar}|${hA}|${hB}`;
      if (key === this.windCacheKey && this.windCacheFrame) {
        wind.setWind({ ...this.windCacheFrame, mix });
        wind.setVisible(true);
        return;
      }
    }

    const loadRegional = async () => {
      if (!manifest || time === null || validTimes.length === 0 || !manifest.vars[uVar] || !manifest.vars[vVar]) return null;
      const { a, b, mix } = bracketSteps(validTimes, time);
      const hA = manifest.steps[a].h;
      const hB = manifest.steps[b].h;
      const u = manifest.vars[uVar];
      const v = manifest.vars[vVar];
      const uMin = u.min ?? (u as any)?.lo ?? -30;
      const uMax = u.max ?? (u as any)?.hi ?? 30;
      const vMin = v.min ?? (v as any)?.lo ?? -30;
      const vMax = v.max ?? (v as any)?.hi ?? 30;
      const [uA, uB, vA, vB] = await Promise.all([
        this.loader.get(uVar, hA), this.loader.get(uVar, hB),
        this.loader.get(vVar, hA), this.loader.get(vVar, hB),
      ]);
      const nextH = manifest.steps[b + 1]?.h;
      if (nextH !== undefined) {
        this.loader.prefetch(uVar, [nextH]);
        this.loader.prefetch(vVar, [nextH]);
      }
      const gA = stepGrid(manifest, hA);
      const gB = stepGrid(manifest, hB);
      const sUA = decodeStridedFieldBitmap(uA, gA, uMin, uMax, 720);
      let dUB = decodeStridedFieldBitmap(uB, gB, uMin, uMax, 720).values;
      const sVA = decodeStridedFieldBitmap(vA, gA, vMin, vMax, 720);
      let dVB = decodeStridedFieldBitmap(vB, gB, vMin, vMax, 720).values;
      let dUA = sUA.values;
      let dVA = sVA.values;
      if (sUA.grid.nx !== gB.nx && dUB.length !== dUA.length) {
        dUB = dUA;
        dVB = dVA;
      }
      return {
        key: `${manifest.model}/${manifest.run}.${manifest.build ?? ''}|${uVar}|${vVar}|${hA}|${hB}`,
        grid: sUA.grid,
        uA: dUA,
        uB: dUB,
        vA: dVA,
        vB: dVB,
        mix,
      };
    };

    void loadRegional()
      .catch(() => null)
      .then(regData => {
        if (my !== this.windToken || !this.windLayer) return;
        if (!regData) {
          wind.setVisible(false);
          wind.setWind(null);
          return;
        }
        if (regData.key) {
          this.windCacheKey = regData.key;
          this.windCacheFrame = regData;
        }
        wind.setWind(regData);
        wind.setVisible(true);
      });
  }
}

export function ensureCycloneLayersOnTop(map: MapLibreMap): void {
  const ordered = [
    'forecast-cyclone-cone',
    'forecast-cyclone-cone-line',
    'forecast-cyclone-casing',
    'forecast-cyclone-track',
    'forecast-cyclone-motion-arrow',
    'forecast-cyclone-points',
    'forecast-cyclone-labels',
    'forecast-cyclone-now',
    'forecast-cyclone-now-icon',
    'forecast-cyclone-now-label',
  ];
  for (const id of ordered) {
    if (map.getLayer(id)) {
      try {
        map.moveLayer(id);
      } catch {}
    }
  }
}

