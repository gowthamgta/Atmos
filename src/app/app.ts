import { Component, computed, effect, inject } from '@angular/core';
import { MapComponent } from './features/map/map.component';
import { AboutComponent } from './features/about/about.component';
import { RadarPanelComponent } from './features/radar/radar-panel.component';
import { RadarBarsComponent } from './features/radar/radar-bars.component';
import { SatellitePanelComponent } from './features/satellite/satellite-panel.component';
import { ForecastLegendComponent } from './features/forecast/forecast-legend.component';
import { MenuPanelComponent } from './features/menu/menu-panel.component';
import { MeteogramComponent } from './features/meteogram/meteogram.component';
import { LayerRailComponent } from './features/menu/layer-rail.component';
import { ForecastTimelineComponent } from './features/forecast/forecast-timeline.component';
import { PlaceCardComponent } from './features/place/place-card.component';
import { MapControlsComponent } from './features/map/map-controls.component';
import { ForecastCatalogService } from './core/forecast/forecast-catalog.service';
import { ForecastStateService } from './core/forecast/forecast-state.service';
import { MapLayerService } from './core/services/map-layer.service';
import { PanelService } from './core/ui/panel.service';
import { UrlStateService } from './core/ui/url-state.service';
import { IconComponent } from './shared/icon.component';
import { ThemeService } from './shared/theme.service';
import { PerfMeterComponent } from './features/perf/perf-meter.component';
import { DataAgeBadgeComponent } from './features/map/data-age-badge.component';
import { AppUpdateService } from './core/ui/app-update.service';

interface GlassChroma {
  tint: string;
  active: string;
  glow: string;
}

const CHROMA_BY_MODE: Record<string, GlassChroma> = {
  wind: { tint: 'rgba(6, 182, 212, 0.14)', active: 'rgba(6, 182, 212, 0.44)', glow: 'rgba(34, 211, 238, 0.42)' },
  gust: { tint: 'rgba(6, 182, 212, 0.14)', active: 'rgba(8, 145, 178, 0.46)', glow: 'rgba(34, 211, 238, 0.42)' },
  temp: { tint: 'rgba(249, 115, 22, 0.14)', active: 'rgba(234, 88, 12, 0.46)', glow: 'rgba(251, 146, 60, 0.42)' },
  feels: { tint: 'rgba(249, 115, 22, 0.14)', active: 'rgba(234, 88, 12, 0.46)', glow: 'rgba(251, 146, 60, 0.42)' },
  tmax24: { tint: 'rgba(245, 158, 11, 0.14)', active: 'rgba(217, 119, 6, 0.46)', glow: 'rgba(251, 191, 36, 0.40)' },
  tmin24: { tint: 'rgba(56, 189, 248, 0.14)', active: 'rgba(14, 165, 233, 0.46)', glow: 'rgba(56, 189, 248, 0.42)' },
  dew: { tint: 'rgba(20, 184, 166, 0.14)', active: 'rgba(13, 148, 136, 0.46)', glow: 'rgba(45, 212, 191, 0.40)' },
  rain: { tint: 'rgba(14, 165, 233, 0.15)', active: 'rgba(37, 99, 235, 0.48)', glow: 'rgba(56, 189, 248, 0.44)' },
  raintot: { tint: 'rgba(14, 165, 233, 0.15)', active: 'rgba(37, 99, 235, 0.48)', glow: 'rgba(56, 189, 248, 0.44)' },
  precip: { tint: 'rgba(14, 165, 233, 0.15)', active: 'rgba(37, 99, 235, 0.48)', glow: 'rgba(56, 189, 248, 0.44)' },
  rh: { tint: 'rgba(45, 212, 191, 0.13)', active: 'rgba(14, 165, 233, 0.45)', glow: 'rgba(56, 189, 248, 0.38)' },
  tcwv: { tint: 'rgba(59, 130, 246, 0.14)', active: 'rgba(37, 99, 235, 0.46)', glow: 'rgba(96, 165, 250, 0.42)' },
  cape: { tint: 'rgba(168, 85, 247, 0.15)', active: 'rgba(147, 51, 234, 0.48)', glow: 'rgba(192, 132, 252, 0.44)' },
  li: { tint: 'rgba(168, 85, 247, 0.15)', active: 'rgba(147, 51, 234, 0.48)', glow: 'rgba(192, 132, 252, 0.44)' },
  extreme: { tint: 'rgba(244, 63, 94, 0.15)', active: 'rgba(225, 29, 72, 0.46)', glow: 'rgba(251, 113, 133, 0.44)' },
  radar: { tint: 'rgba(16, 185, 129, 0.14)', active: 'rgba(5, 150, 105, 0.46)', glow: 'rgba(52, 211, 153, 0.42)' },
  satellite: { tint: 'rgba(56, 189, 248, 0.13)', active: 'rgba(2, 132, 199, 0.46)', glow: 'rgba(125, 211, 252, 0.40)' },
};

const DEFAULT_CHROMA: GlassChroma = {
  tint: 'rgba(96, 165, 250, 0.13)',
  active: 'rgba(37, 99, 235, 0.46)',
  glow: 'rgba(96, 165, 250, 0.38)',
};

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    MapComponent,
    AboutComponent,
    RadarPanelComponent,
    RadarBarsComponent,
    SatellitePanelComponent,
    ForecastLegendComponent,
    MenuPanelComponent,
    MeteogramComponent,
    LayerRailComponent,
    ForecastTimelineComponent,
    PlaceCardComponent,
    MapControlsComponent,
    IconComponent,
    PerfMeterComponent,
    DataAgeBadgeComponent,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  protected readonly catalog = inject(ForecastCatalogService);
  protected readonly panels = inject(PanelService);
  private readonly forecastState = inject(ForecastStateService);
  private readonly mapLayers = inject(MapLayerService);
  // created at the start: the saved theme is applied before the first paint, and a shared link is applied before the map opens
  private readonly theme = inject(ThemeService);
  private readonly urlState = inject(UrlStateService);

  /** Shifts liquid glass tint & active lens highlight cleanly on :root to echo the active weather layer. */
  protected readonly chroma = computed<GlassChroma>(() => {
    const activeObs = this.mapLayers.layers().find(l => l.active)?.id;
    const key = activeObs ?? this.forecastState.activeLayerId() ?? '';
    return CHROMA_BY_MODE[key] ?? DEFAULT_CHROMA;
  });

  constructor() {
    effect(() => {
      const c = this.chroma();
      const s = document.documentElement.style;
      s.setProperty('--glass-tint', c.tint);
      s.setProperty('--glass-active', c.active);
      s.setProperty('--glass-glow', c.glow);
    });
    inject(AppUpdateService).start(); // a new release is put in place the next time the page is out of sight
  }

  protected retry(): void {
    void this.catalog.refresh();
  }
}
