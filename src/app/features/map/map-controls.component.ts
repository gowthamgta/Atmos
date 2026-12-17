import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ForecastStateService } from '../../core/forecast/forecast-state.service';
import { MapHostService } from '../../core/ui/map-host.service';
import { PanelService } from '../../core/ui/panel.service';
import { IconComponent } from '../../shared/icon.component';
import { ModelPillComponent } from '../models/model-pill.component';

/**
 * The bottom-right controls on the map: zoom in/out in a sleek liquid pill, and the active forecast model button.
 */
@Component({
  selector: 'app-map-controls',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, ModelPillComponent],
  template: `
    <div class="stack" [class.modal-open]="panels.open() === 'models'">
      <div class="zoom" role="group" aria-label="Zoom controls">
        <button type="button" (click)="mapHost.zoomIn()" aria-label="Zoom in" title="Zoom in (+)">
          <app-icon name="plus" [size]="17" />
        </button>
        <span class="sep" aria-hidden="true"></span>
        <button type="button" (click)="mapHost.zoomOut()" aria-label="Zoom out" title="Zoom out (-)">
          <app-icon name="minus" [size]="17" />
        </button>
      </div>
      @if (state.forecastActive()) {
        <app-model-pill />
      }
    </div>
  `,
  styles: [`
    :host { display: contents; }
    .stack {
      position: fixed;
      right: var(--gutter);
      bottom: calc(var(--stack-h) + 10px);
      z-index: var(--z-ui);
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      pointer-events: none;
    }
    .stack.modal-open { z-index: var(--z-panel); }
    .stack > * { pointer-events: auto; }
    .zoom {
      display: flex;
      flex-direction: column;
      padding: 3px;
      border-radius: calc(var(--hit) / 2 + 2px);
      background: var(--liquid-bg);
      backdrop-filter: var(--liquid-blur);
      -webkit-backdrop-filter: var(--liquid-blur);
      border: 1px solid var(--liquid-border);
      box-shadow: var(--liquid-specular), var(--liquid-shadow);
    }
    .zoom button {
      display: grid;
      place-items: center;
      width: calc(var(--hit) - 2px);
      height: calc(var(--hit) - 2px);
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: var(--text-primary);
      text-shadow: var(--text-halo);
      cursor: pointer;
      transition: transform 0.18s var(--spring), background var(--t-fast);
    }
    .zoom button:hover { background: var(--liquid-pill-hover); transform: scale(1.06); }
    .zoom button:active { transform: scale(0.9); }
    .sep {
      height: 1px;
      margin: 1px 7px;
      background: var(--line);
    }
    @media (max-width: 700px) {
      /* Sit cleanly above the floating timeline playhead tooltip pill on narrow phones */
      .stack { bottom: calc(var(--stack-h) + 38px); }
    }
    @media (pointer: coarse) {
      .zoom { display: none; }
    }
  `]
})
export class MapControlsComponent {
  protected readonly state = inject(ForecastStateService);
  protected readonly mapHost = inject(MapHostService);
  protected readonly panels = inject(PanelService);
}
