import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ForecastCatalogService } from '../../core/forecast/forecast-catalog.service';
import { layerAvailableAt } from '../../core/forecast/forecast-layers';
import { ForecastStateService } from '../../core/forecast/forecast-state.service';
import { MapLayerService } from '../../core/services/map-layer.service';
import { PanelService } from '../../core/ui/panel.service';
import { IconComponent } from '../../shared/icon.component';
import { IconName } from '../../shared/icons';
import { AltitudePickerComponent } from '../altitude/altitude-picker.component';

interface RailItem {
  id: string;
  label: string;
  short: string;
  icon: IconName;
  layerId?: string;
  observed?: 'radar' | 'satellite';
}

const RAIL: readonly RailItem[] = [
  { id: 'radar', label: 'Weather radar', short: 'Radar', icon: 'radar', observed: 'radar' },
  { id: 'satellite', label: 'Satellite', short: 'Satellite', icon: 'satellite', observed: 'satellite' },
  { id: 'wind', label: 'Wind', short: 'Wind', icon: 'wind', layerId: 'wind' },
  { id: 'temp', label: 'Temperature', short: 'Temp', icon: 'thermometer', layerId: 'temp' },
  { id: 'cape', label: 'Thunderstorms', short: 'Storms', icon: 'bolt', layerId: 'cape' },
];

/**
 * Floating quick-layer dock:
 * - On desktop: a translucent vertical liquid glass dock on the right edge with hover labels + altitude control.
 * - On mobile (< 700px): a clean horizontal scrollable liquid chip bar under the search box so the coastline and map stay wide open,
 *   plus a single altitude level orb cleanly below the Menu button.
 */
@Component({
  selector: 'app-layer-rail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AltitudePickerComponent, IconComponent],
  template: `
    <nav class="rail" [class.alt-open]="panels.open() === 'altitude'" aria-label="Quick layers">
      <div class="dock">
        @for (item of items(); track item.id) {
          <button
            type="button"
            class="item"
            [class.active]="item.active"
            [attr.aria-pressed]="item.active"
            [disabled]="item.disabled"
            [attr.aria-label]="item.label"
            [title]="item.label"
            (click)="select(item.raw)"
          >
            <span class="label">{{ item.label }}</span>
            <span class="dot"><app-icon [name]="item.icon" [size]="18" /></span>
            <span class="chip-txt">{{ item.short }}</span>
          </button>
        }
      </div>
      @if (state.forecastActive()) {
        <div class="alt-wrap">
          <app-altitude-picker />
        </div>
      }
    </nav>
  `,
  styles: [`
    :host { display: contents; }
    .rail {
      position: fixed;
      top: calc(env(safe-area-inset-top, 0px) + var(--gutter) + var(--hit) + 10px);
      right: var(--gutter);
      z-index: var(--z-ui);
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      pointer-events: none;
    }
    .rail.alt-open {
      z-index: calc(var(--z-card) + 10);
    }
    .dock {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 5px;
      border-radius: 14px;
      background: var(--liquid-bg);
      backdrop-filter: var(--liquid-blur);
      -webkit-backdrop-filter: var(--liquid-blur);
      border: 1px solid var(--liquid-border);
      box-shadow: var(--liquid-specular), var(--liquid-shadow);
      pointer-events: auto;
    }
    .alt-wrap {
      pointer-events: auto;
    }
    .item {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      width: var(--hit);
      height: var(--hit);
      padding: 0;
      border: 0;
      border-radius: 9px;
      background: transparent;
      color: var(--text-primary);
      text-shadow: var(--text-halo);
      cursor: pointer;
      transition: transform 0.2s var(--spring), background var(--t-fast), color var(--t-fast);
    }
    .dot {
      display: grid;
      place-items: center;
      width: 100%;
      height: 100%;
      border-radius: 9px;
      border: 1px solid var(--liquid-border-soft);
      background: var(--liquid-pill-bg);
      box-shadow: var(--liquid-specular);
      transition: transform 0.2s var(--spring), background var(--t-fast), color var(--t-fast), box-shadow var(--t-fast);
    }
    .chip-txt { display: none; }
    .item:hover:not(:disabled):not(.active) .dot {
      background: var(--liquid-pill-hover);
      transform: scale(1.06);
    }
    .item:active:not(:disabled) .dot {
      transform: scale(0.88);
    }
    .item.active .dot {
      background: var(--liquid-active);
      border-color: rgba(255, 255, 255, 0.56);
      color: var(--on-accent);
      box-shadow: var(--liquid-active-shadow);
    }
    .item:disabled { opacity: 0.35; cursor: not-allowed; }

    /* Desktop hover pill floating leftward */
    .label {
      position: absolute;
      right: calc(100% + 10px);
      top: 50%;
      transform: translate(6px, -50%);
      padding: 5px 12px;
      border-radius: 14px;
      background: var(--liquid-bg);
      backdrop-filter: var(--liquid-blur);
      -webkit-backdrop-filter: var(--liquid-blur);
      border: 1px solid var(--liquid-border);
      box-shadow: var(--liquid-specular), var(--liquid-shadow);
      color: var(--text-primary);
      font-size: var(--fs-s);
      font-weight: var(--fw-medium);
      white-space: nowrap;
      opacity: 0;
      pointer-events: none;
      transition: opacity var(--t-fast), transform 0.2s var(--spring);
    }
    @media (hover: hover) {
      .item:hover:not(:disabled) .label {
        opacity: 1;
        transform: translate(0, -50%);
      }
    }
    .item.active:hover .label {
      background: var(--liquid-active);
      border-color: rgba(255, 255, 255, 0.38);
      color: var(--on-accent);
      box-shadow: var(--liquid-active-shadow);
    }

    .dot { border-color: transparent; }
    @media (min-width: 1000px) and (min-height: 740px) {
      .dock { gap: 2px; }
      .item {
        width: 68px;
        height: 49px;
        flex-direction: column;
        gap: 4px;
        text-shadow: none;
      }
      .item .dot, .item.active .dot, .item:hover:not(:disabled):not(.active) .dot {
        width: auto;
        height: auto;
        background: transparent;
        border: none;
        box-shadow: none;
      }
      .label { display: none; }
      .chip-txt { display: block; font-size: var(--fs-xs); font-weight: var(--fw-medium); }
      .item:hover:not(:disabled) { background: var(--surface-3); }
      .item.active, .item.active:hover {
        background: var(--liquid-active);
        color: var(--on-accent);
        box-shadow: var(--liquid-active-shadow);
      }
    }
    @media (min-width: 701px) and (max-height: 620px) {
      .rail {
        max-height: calc(100dvh - env(safe-area-inset-top, 0px) - var(--gutter) - var(--hit) - var(--stack-h) - 24px);
      }
      .dock { overflow-y: auto; scrollbar-width: thin; }
      .item { flex-shrink: 0; }
      .label { display: none; }
    }
    @media (max-width: 700px) {
      /* On mobile: horizontal readable crystal liquid pill ribbon under the search bar so the coastline & map stay clear */
      .rail {
        top: calc(env(safe-area-inset-top, 0px) + var(--gutter) + var(--hit) + 6px);
        left: var(--gutter);
        right: calc(var(--gutter) + var(--hit) + 8px);
        flex-direction: row;
        align-items: center;
      }
      .dock {
        flex: 1;
        min-width: 0;
        flex-direction: row;
        gap: 2px;
        padding: 3px;
        border-radius: 13px;
        overflow-x: auto;
        scroll-snap-type: x proximity;
        scrollbar-width: none;
      }
      .dock::-webkit-scrollbar { display: none; }
      .item {
        flex: none;
        scroll-snap-align: start;
        width: auto;
        height: 34px;
        padding: 0 9px;
        gap: 6px;
        border-radius: 10px;
        border: 1px solid transparent;
      }
      .dot {
        width: auto;
        height: auto;
        border: 0 !important;
        background: transparent !important;
        box-shadow: none !important;
      }
      .chip-txt {
        display: inline;
        font-size: var(--fs-s);
        font-weight: var(--fw-medium);
        white-space: nowrap;
      }
      .item.active {
        background: var(--liquid-active);
        border-color: rgba(255, 255, 255, 0.5);
        color: var(--on-accent);
        box-shadow: var(--liquid-active-shadow);
      }
      .item.active .dot,
      .item.active .chip-txt { color: var(--on-accent); }
      .label { display: none; }
      .alt-wrap {
        position: fixed;
        top: calc(env(safe-area-inset-top, 0px) + var(--gutter) + var(--hit) + 6px);
        right: var(--gutter);
      }
      .rail.alt-open .dock {
        visibility: hidden;
        pointer-events: none;
      }
    }
  `]
})
export class LayerRailComponent {
  protected readonly state = inject(ForecastStateService);
  protected readonly panels = inject(PanelService);
  private readonly mapLayers = inject(MapLayerService);
  private readonly catalog = inject(ForecastCatalogService);

  protected readonly items = computed(() => {
    const activeLayer = this.state.activeLayerId();
    const vars = this.catalog.manifest()?.vars;
    const obsActive = (id: string) => this.mapLayers.layers().some(l => l.id === id && l.active);
    return RAIL.map(raw => {
      const layer = raw.layerId ? this.state.layers.find(l => l.id === raw.layerId) : undefined;
      const active = raw.observed ? obsActive(raw.observed) : activeLayer === raw.layerId;
      const disabled = !!raw.layerId && (!layer || !layerAvailableAt(layer, 'surface', vars));
      return { id: raw.id, label: raw.label, short: raw.short, icon: raw.icon, active, disabled, raw };
    });
  });

  protected select(item: RailItem): void {
    if (item.observed === 'radar') {
      if (this.mapLayers.layers().some(l => l.id === 'radar' && l.active)) this.mapLayers.deactivateAll();
      else this.state.selectRadar();
    } else if (item.observed === 'satellite') {
      if (this.mapLayers.layers().some(l => l.id === 'satellite' && l.active)) this.mapLayers.deactivateAll();
      else this.state.selectSatellite();
    } else if (item.layerId) {
      this.state.toggleLayer(item.layerId);
    }
  }
}
