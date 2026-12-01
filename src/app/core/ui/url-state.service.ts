import { Injectable, effect, inject, signal, untracked } from '@angular/core';
import { ForecastCatalogService } from '../forecast/forecast-catalog.service';
import { ForecastInspectorService } from '../forecast/forecast-inspector.service';
import { FORECAST_MODELS } from '../forecast/forecast-models';
import { ForecastStateService } from '../forecast/forecast-state.service';
import { forecastLayerById, supportsLevels } from '../forecast/forecast-layers';
import { MapLayerService } from '../services/map-layer.service';
import { OVERLAYS, ViewState, formatViewState, parseViewState } from './view-state';

const WRITE_DELAY_MS = 400;
const SAVED_KEY = 'atmosiq-view';

/**
 * Keeps the address in step with the view, and applies an address when the page opens (a shared link): the layer, model, altitude, chosen place,
 * map position and overlays. The map reads its first position from here; it reports every move back.
 */
@Injectable({ providedIn: 'root' })
export class UrlStateService {
  private readonly state = inject(ForecastStateService);
  private readonly catalog = inject(ForecastCatalogService);
  private readonly inspector = inject(ForecastInspectorService);
  private readonly mapLayers = inject(MapLayerService);

  /** Where the map is (or should start), from the address first. */
  readonly camera = signal<{ lat: number; lon: number; zoom: number } | null>(null);

  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // a link wins; with none, the view of the last visit (windy.com opens where it was left)
    const fromLink = parseViewState(typeof location === 'undefined' ? '' : location.hash);
    this.restore(Object.keys(fromLink).length ? fromLink : this.saved());

    if (typeof window !== 'undefined') {
      window.addEventListener('hashchange', () => {
        const h = parseViewState(location.hash);
        if (Object.keys(h).length) this.restore(h);
      });
    }
    effect(() => {
      // everything that goes into the address is read here, so a change to any of them writes it again
      const view: ViewState = {
        layer: this.observedLayer() ?? this.state.activeLayerId() ?? undefined,
        model: this.catalog.activeModelId(),
        level: String(this.state.level()),
        overlays: this.overlaysOn(),
      };
      const sel = this.inspector.selected();
      if (sel) view.place = { lat: sel.lat, lon: sel.lon, ...(this.inspector.label() ? { name: this.inspector.label()! } : {}) };
      const cam = this.camera();
      if (cam) view.camera = cam;
      untracked(() => this.scheduleWrite(view));
    });
  }

  setCamera(camera: { lat: number; lon: number; zoom: number }): void {
    this.camera.set(camera);
  }

  private observedLayer(): string | null {
    return this.mapLayers.activeLayers()[0]?.id ?? null;
  }

  private overlaysOn(): string[] {
    const on: Record<(typeof OVERLAYS)[number], boolean> = {
      particles: this.state.windParticles(),
      isobars: this.state.isobars(),
      cyclones: this.state.cyclones(),
      districts: this.state.districtLines(),
      relief: this.state.relief(),
    };
    return OVERLAYS.filter(o => on[o]);
  }

  private scheduleWrite(view: ViewState): void {
    if (this.timer) clearTimeout(this.timer);
    const scheduledHash = typeof location === 'undefined' ? '' : location.hash;
    this.timer = setTimeout(() => {
      this.timer = null;
      // Never overwrite the URL or saved state if an external navigation / Back button changed location.hash while waiting.
      if (typeof location !== 'undefined' && location.hash !== scheduledHash) return;
      const text = formatViewState(view);
      try {
        localStorage.setItem(SAVED_KEY, text);
      } catch {
        /* storage blocked: the view is just not remembered */
      }
      try {
        history.replaceState(null, '', `${location.pathname}${location.search}#${text}`);
      } catch {
        /* an address that cannot be changed (a sandboxed frame): the view just is not in it */
      }
    }, WRITE_DELAY_MS);
  }

  /** The view of the last visit, as saved in this browser (nothing when there is none). */
  private saved(): ViewState {
    try {
      return parseViewState(localStorage.getItem(SAVED_KEY) ?? '');
    } catch {
      return {};
    }
  }

  /** Applies a view read from the address. Anything the app does not know is left out; the rest of the app starts as usual. */
  private restore(view: ViewState): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (view.camera) this.camera.set(view.camera);
    if (view.model && FORECAST_MODELS.some(m => m.id === view.model) && view.model !== this.catalog.activeModelId()) this.state.selectModel(view.model);
    if (view.layer) {
      if (view.layer === 'radar') this.state.selectRadar();
      else if (view.layer === 'satellite') this.state.selectSatellite();
      else if (forecastLayerById(view.layer) && view.layer !== this.state.activeLayerId()) this.state.toggleLayer(view.layer);
    }
    const layer = forecastLayerById(this.state.activeLayerId());
    if (view.level && (!layer || supportsLevels(layer))) this.state.level.set(view.level === 'surface' ? 'surface' : (Number(view.level) as never));
    if (view.overlays) {
      const has = (o: string) => view.overlays!.includes(o);
      this.state.windParticles.set(has('particles'));
      this.state.isobars.set(has('isobars'));
      this.state.cyclones.set(has('cyclones'));
      this.state.districtLines.set(has('districts'));
      this.state.relief.set(has('relief'));
    }
    if (view.place) {
      this.inspector.skipHome(); // the link names a place: the card does not open on the home place instead
      this.inspector.select(view.place.lat, view.place.lon, view.place.name ?? null);
    }
  }
}
