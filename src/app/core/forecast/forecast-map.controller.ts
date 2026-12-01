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
import { GlobalForecastService } from './global-forecast.service';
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
  private readonly globalForecast = inject(GlobalForecastService);
  private readonly lowPower = inject(LowPowerService);

  private map: MapLibreMap | null = null;
  private globalLayer: ScalarFieldLayer | null = null;
  private layer: ScalarFieldLayer | null = null;
  private globalToken = 0;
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

  /** Mount the layers below `beforeId` (so boundaries and labels stay on top). */
  attach(map: MapLibreMap, beforeId?: string): void {
    this.detach();
    this.map = map;
    void this.terrain.ensureLoaded().catch(() => null);
    // Start loading global manifest only when a regional model is active (global model already loads via FieldLoaderService).
    if (this.catalog.model().id !== 'global') void this.globalForecast.ensureManifest();
    this.globalLayer = new ScalarFieldLayer('forecast-global-layer');
    map.addLayer(this.globalLayer, beforeId);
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
    this.globalToken++;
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
    for (const l of [this.globalLayer, this.layer, this.windLayer]) {
      if (this.map && l && this.map.getLayer(l.id)) this.map.removeLayer(l.id);
    }
    for (const bmp of this.rainRangeCache.values()) bmp.close();
    this.rainRangeCache.clear();
    this.globalLayer = null;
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
      // the value of the layer at the pin, in a bubble to its right (windy.com's picker)
      const label = document.createElement('span');
      label.style.cssText =
        'position:absolute;left:20px;top:50%;transform:translateY(-50%);padding:2px 9px;border-radius:12px;background:rgba(26,33,46,.94);color:#fff;font:600 13px -apple-system,system-ui,"Segoe UI",Roboto,sans-serif;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.6);font-variant-numeric:tabular-nums;';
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
      const nearRight = this.map.project([sel.lon, sel.lat]).x > this.map.getCanvas().clientWidth - 220;
      this.pinLabel.style.left = nearRight ? 'auto' : '20px';
      this.pinLabel.style.right = nearRight ? '20px' : 'auto';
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
      this.globalLayer?.setLayer(null);
      return;
    }
    const consensusLayer = def.id === 'extreme' && manifest ? !manifest.vars['extreme'] : false; // multi-model consensus when the model lacks extreme
    const rangeLayer = def.id === 'raintot';               // the rain between two chosen times
    const rangeStart = this.state.rangeStartMs();          // read here so the layer redraws when the slider moves
    const rangeEnd = this.state.rangeEndMs();
    const terrain = this.terrain.data();
    const relief = this.state.relief() ? RELIEF_STRENGTH : 0;
    layer.setTerrain(terrain, null);
    layer.setRelief(relief);
    layer.setLite(isPhone() || this.lowPower.lowPower());
    const isGlobal = !manifest || manifest.model === 'global' || manifest.grid.step * manifest.grid.nx >= 359;
    if (this.globalLayer) {
      if (isGlobal) {
        this.globalLayer.setLayer(null);
      } else {
        this.globalLayer.setTerrain(terrain, null);
        this.globalLayer.setRelief(relief);
        this.globalLayer.setLite(isPhone() || this.lowPower.lowPower());
        void this.updateGlobalLayer(def, time ?? Date.now(), rangeStart, rangeEnd, ++this.globalToken);
      }
    }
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

  private async updateGlobalLayer(def: ForecastLayerDef, time: number, start: number | null, end: number | null, my: number): Promise<void> {
    const gLayer = this.globalLayer;
    if (!gLayer) return;
    const gMan = await this.globalForecast.ensureManifest();
    if (my !== this.globalToken || !this.globalLayer) return;
    if (!gMan) {
      gLayer.setLayer(null);
      return;
    }
    if (def.id === 'raintot') {
      await this.renderRainRange(gLayer, def, gMan, gMan.steps.map(s => Date.parse(s.valid)), h => this.globalForecast.getField('raintot', h), start, end, () => my === this.globalToken && !!this.globalLayer);
      return;
    }
    const info = gMan.vars[def.varId];
    const info2 = def.varId2 ? gMan.vars[def.varId2] : undefined;
    if (!info || (def.varId2 && !info2)) {
      gLayer.setLayer(null);
      return;
    }
    const gTimes = gMan.steps.map(s => Date.parse(s.valid));
    const { a, b, mix } = bracketSteps(gTimes, time);
    const hA = gMan.steps[a].h;
    const hB = gMan.steps[b].h;
    const varIds = def.varId2 ? [def.varId, def.varId2] : [def.varId];
    const bitmaps = await Promise.all(varIds.flatMap(v => [this.globalForecast.getField(v, hA), this.globalForecast.getField(v, hB)]));
    if (my !== this.globalToken || !this.globalLayer || bitmaps.some(bmp => !bmp)) {
      if (my === this.globalToken) gLayer.setLayer(null);
      return;
    }
    const prefix = `${gMan.model}/${gMan.run}`;
    const frame = (v: string, h: number, bitmap: ImageBitmap) => ({ key: `${prefix}/${v}/${h}`, bitmap, grid: stepGrid(gMan, h) });
    gLayer.setGrid(gMan.grid);
    gLayer.setLayer(def, [info.min, info.max], info2 ? [info2.min, info2.max] : undefined);
    gLayer.setFrames(
      frame(def.varId, hA, bitmaps[0]!),
      frame(def.varId, hB, bitmaps[1]!),
      mix,
      def.varId2 ? frame(def.varId2, hA, bitmaps[2]!) : null,
      def.varId2 ? frame(def.varId2, hB, bitmaps[3]!) : null,
      time
    );
  }

  /**
   * The other layers' pictures for the time on show, fetched in the background once the map's own are in and the browser is idle (low
   * priority, one at a time), so switching to another layer only puts pictures already decoded onto the GPU instead of downloading them
   * (the owner, 3 Nov 2026: a layer should show within 30 ms of being picked). Once per run and time; the derived layers (the rain period,
   * the probability of rain) are left out: they are worked out, not fetched.
   */
  private prefetchOtherLayers(manifest: ForecastManifest, steps: readonly number[]): void {
    const key = `${manifest.model}/${manifest.run}/${steps.join(',')}`;
    if (key === this.prefetchedFor) return;
    this.prefetchedFor = key;
    const varIds = [...new Set(FORECAST_LAYERS.filter(l => (l.id !== 'extreme' || manifest.vars['extreme'])).flatMap(l => (l.varId2 ? [l.varId, l.varId2] : [l.varId])))]
      .filter(v => manifest.vars[v]);
    const idle = (cb: () => void) => {
      const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(cb, { timeout: 2000 });
      else setTimeout(cb, 200);
    };
    const next = (i: number): void => {
      if (i >= varIds.length || this.prefetchedFor !== key) return;
      idle(() => {
        Promise.all(steps.map(h => this.loader.get(varIds[i], h, 'low'))).catch(() => undefined).finally(() => next(i + 1));
      });
    };
    setTimeout(() => next(0), 1500); // after the first pictures and the wind are in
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
  private windCacheFrame: { regData: any; globData: any } | null = null;

  /** Feeds the particle layer both regional 1km wind and 25km global wind steps around the selected time. */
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
    const targetTime = time ?? Date.now();
    if (manifest && time !== null && validTimes.length > 0 && manifest.vars[uVar] && manifest.vars[vVar]) {
      const { a, b, mix } = bracketSteps(validTimes, time);
      const hA = manifest.steps[a].h;
      const hB = manifest.steps[b].h;
      const key = `${manifest.model}/${manifest.run}.${manifest.build ?? ''}|${uVar}|${vVar}|${hA}|${hB}`;
      if (key === this.windCacheKey && this.windCacheFrame) {
        const { regData, globData } = this.windCacheFrame;
        const nextReg = regData ? { ...regData, mix } : null;
        const nextGlob = globData ? { ...globData, mix } : undefined;
        wind.setWind(nextReg ? { ...nextReg, global: nextGlob } : { ...nextGlob, global: nextGlob });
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

    const loadGlobal = async () => {
      if (this.catalog.model().id === 'global' || (manifest && (manifest.model === 'global' || manifest.grid.step * manifest.grid.nx >= 359))) return undefined;
      const gMan = await this.globalForecast.ensureManifest();
      if (!gMan || !gMan.vars[uVar] || !gMan.vars[vVar]) return undefined;
      const gTimes = gMan.steps.map(s => Date.parse(s.valid));
      if (gTimes.length === 0) return undefined;
      const { a, b, mix } = bracketSteps(gTimes, targetTime);
      const hA = gMan.steps[a].h;
      const hB = gMan.steps[b].h;
      const u = gMan.vars[uVar];
      const v = gMan.vars[vVar];
      const uMin = u.min ?? (u as any)?.lo ?? -30;
      const uMax = u.max ?? (u as any)?.hi ?? 30;
      const vMin = v.min ?? (v as any)?.lo ?? -30;
      const vMax = v.max ?? (v as any)?.hi ?? 30;
      const [uA, uB, vA, vB] = await Promise.all([
        this.globalForecast.getField(uVar, hA), this.globalForecast.getField(uVar, hB),
        this.globalForecast.getField(vVar, hA), this.globalForecast.getField(vVar, hB),
      ]);
      if (!uA || !uB || !vA || !vB) return undefined;
      const gA = stepGrid(gMan, hA);
      const gB = stepGrid(gMan, hB);
      const sUA = decodeStridedFieldBitmap(uA, gA, uMin, uMax, 720);
      let dUB = decodeStridedFieldBitmap(uB, gB, uMin, uMax, 720).values;
      const sVA = decodeStridedFieldBitmap(vA, gA, vMin, vMax, 720);
      let dVB = decodeStridedFieldBitmap(vB, gB, vMin, vMax, 720).values;
      let dUA = sUA.values;
      let dVA = sVA.values;
      if (dUB.length !== dUA.length) {
        dUB = dUA;
        dVB = dVA;
      }
      return {
        grid: sUA.grid,
        uA: dUA,
        uB: dUB,
        vA: dVA,
        vB: dVB,
        mix,
      };
    };

    let regData: any = null;
    let globData: any = null;
    const applyWind = () => {
      if (my !== this.windToken || !this.windLayer) return;
      if (!regData && !globData) {
        wind.setVisible(false);
        wind.setWind(null);
        return;
      }
      if (regData?.key) {
        this.windCacheKey = regData.key;
        this.windCacheFrame = { regData, globData };
      }
      const frame = regData ? { ...regData, global: globData } : { ...globData, global: globData };
      wind.setWind(frame);
      wind.setVisible(true);
    };

    void loadGlobal().catch(() => undefined).then(g => {
      if (my !== this.windToken || !this.windLayer) return;
      if (g) {
        globData = g;
        applyWind();
      }
    });
    void loadRegional().catch(() => null).then(r => {
      if (my !== this.windToken || !this.windLayer) return;
      if (r) {
        regData = r;
        applyWind();
      }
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

