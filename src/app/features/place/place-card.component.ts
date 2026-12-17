import { ChangeDetectionStrategy, Component, ElementRef, HostListener, computed, inject, signal } from '@angular/core';
import { ForecastCatalogService } from '../../core/forecast/forecast-catalog.service';
import { ForecastInspectorService } from '../../core/forecast/forecast-inspector.service';
import { FORECAST_MODELS, modelColor } from '../../core/forecast/forecast-models';
import { ForecastStateService } from '../../core/forecast/forecast-state.service';
import { rowsForLayer } from '../../core/forecast/point-forecast';
import { HOME } from '../../core/geo/home';
import { Place, PlaceSearchService } from '../../core/geo/place-search.service';
import { OutlookService } from '../../core/forecast/outlook.service';
import { currentIcon, temperatureBar } from '../../core/forecast/outlook';
import { runLines } from '../../core/forecast/model-runs';
import { ModelRunsService } from '../../core/forecast/model-runs.service';
import { compareAt } from '../../core/meteogram/compare';
import { MeteogramService } from '../../core/meteogram/meteogram.service';
import { PointSeriesService } from '../../core/meteogram/point-series.service';
import { MapHostService } from '../../core/ui/map-host.service';
import { PanelService } from '../../core/ui/panel.service';
import { UnitsService } from '../../core/units/units.service';
import { formatRain, formatTemp, TEMP_LABEL, tempFromC } from '../../core/units/units';
import { IconComponent } from '../../shared/icon.component';

const IST = 'Asia/Kolkata';
const SEARCH_DELAY_MS = 250;
const CONSENSUS_MODEL_IDS = FORECAST_MODELS.filter(m => m.id !== 'blend').map(m => m.id);

/** The first number in a text such as "27.2 °C" (null when there is none). */
export function firstNumber(text: string | undefined): number | null {
  const n = text === undefined ? NaN : parseFloat(text);
  return Number.isFinite(n) ? n : null;
}

/** Formats a temperature difference in the user's chosen unit (°C or °F). */
export function formatTempDelta(deltaC: number, unit: 'C' | 'F'): string {
  const v = unit === 'F' ? deltaC * 1.8 : deltaC;
  const rounded = Math.round(v * 10) / 10;
  if (Math.abs(rounded) < 0.05) return `0.0${TEMP_LABEL[unit]}`;
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toFixed(1)}${TEMP_LABEL[unit]}`;
}

/**
 * Search bar + lightweight liquid place weather card:
 * - On phones (<= 700 px) starts in a slim one-row live peek pill so over 75% of the map stays open, tapping expands full details.
 * - Includes real 250 m Terrain & WorldCover Microclimate Physics breakdown + 5-Model Consensus Trust Meter.
 */
@Component({
  selector: 'app-place-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  template: `
    <div class="wrap" [class.tight]="meteogram.visible()">
      <div class="searchbox">
        <div class="search" [class.open]="showResults()">
          <app-icon name="search" [size]="17" />
          <input
            #box type="search" class="input" placeholder="Search a place" autocomplete="off" spellcheck="false"
            aria-label="Search for a place" role="combobox" aria-autocomplete="list" [attr.aria-expanded]="showResults()" aria-controls="place-results"
            [value]="shownName()" (focus)="onFocus(box)" (input)="onInput($event)" (blur)="onBlur()" (keydown)="onKey($event)"
          />
          <button type="button" class="home" (click)="goHome()" aria-label="Go to the home place, Kallakurichi" title="Home place: Kallakurichi">
            <app-icon name="locate" [size]="17" />
          </button>
        </div>

        @if (showResults()) {
          <ul id="place-results" class="results" role="listbox" aria-label="Places">
            @for (p of suggestions(); track p.lat + ',' + p.lon; let i = $index) {
              <li role="option" [attr.aria-selected]="i === active()" [class.active]="i === active()" (mousedown)="$event.preventDefault(); choose(p)">
                <strong>{{ p.name }}</strong>@if (p.region) { <span>{{ p.region }}</span> }
              </li>
            } @empty {
              <li class="empty">No place found</li>
            }
          </ul>
        }
      </div>

      @if (inspector.selected(); as sel) {
        <section class="card" [class.collapsed]="collapsed()" aria-label="Weather at the chosen place">
          @if (inspector.point(); as p) {
            <header class="card-head">
              <button
                type="button" class="where-btn" (click)="collapsed.set(!collapsed())"
                [attr.aria-expanded]="!collapsed()" [title]="collapsed() ? 'Expand forecast & local physics' : 'Compact view'"
              >
                <span class="where">
                  <strong>{{ title() }}</strong>
                  @if (collapsed()) {
                    <span class="peek-line">
                      <span class="peek-temp">{{ bigTemp() }}</span>
                      <app-icon class="peek-sky" [name]="sky()" [size]="16" />
                      @if (wind(); as w) { <span class="peek-sep">·</span><span class="peek-fact">{{ w }}</span> }
                    </span>
                  } @else if (subtitle()) {
                    <span class="sub">{{ subtitle() }}</span>
                  }
                </span>
              </button>
              <div class="head-actions">
                @if (collapsed()) {
                  <button type="button" class="mini-btn" (click)="meteogram.toggle()" [attr.aria-pressed]="meteogram.visible()" aria-label="Meteogram" title="Open meteogram">
                    <app-icon name="chart" [size]="15" />
                  </button>
                }
                <button
                  type="button" class="mini-btn" (click)="collapsed.set(!collapsed())"
                  [attr.aria-label]="collapsed() ? 'Expand weather card' : 'Minimize weather card'" [title]="collapsed() ? 'Expand' : 'Minimize'"
                >
                  <app-icon name="chevron" [size]="15" [style.transform]="collapsed() ? '' : 'rotate(180deg)'" />
                </button>
                <button type="button" class="mini-btn" (click)="inspector.close()" aria-label="Close the place card" title="Close (Esc)">
                  <app-icon name="close" [size]="15" />
                </button>
              </div>
            </header>

            @if (!collapsed()) {
              <div class="now">
                <span class="temp" [title]="'Temperature at ' + timeLabel()">{{ bigTemp() }}</span>
                <app-icon class="sky" [name]="sky()" [size]="32" />
                <div class="facts">
                  @if (feels(); as f) { <span>Feels {{ f }}</span> }
                  @if (wind(); as w) { <span>{{ w }}</span> }
                  @if (humidity(); as h) { <span>Humidity {{ h }}</span> }
                </div>
              </div>

              @if (activeLayerReadout(); as lr) {
                <div class="layer-readout-box" [class.stale]="inspector.stale()">
                  <div class="layer-readout">
                    <span>{{ lr.label }}</span>
                    <strong [title]="inspector.stale() ? 'Working out the new value' : ''">{{ inspector.stale() ? '…' : lr.text }}</strong>
                  </div>
                  @if (lr.meaning && !inspector.stale()) {
                    <div class="layer-meaning"><span class="meaning-val">{{ lr.meaning }}</span></div>
                  }
                </div>
              }

              <div class="when">
                {{ timeLabel() }} · {{ sel.lat >= 0 ? sel.lat.toFixed(2) + '°N' : (-sel.lat).toFixed(2) + '°S' }}, {{ sel.lon >= 0 ? sel.lon.toFixed(2) + '°E' : (-sel.lon).toFixed(2) + '°W' }}@if (p.elevationM !== null) { · {{ p.elevationM.toFixed(0) }} m }@if (p.surfaceType) { · {{ p.surfaceType }} }
              </div>

              <!-- Unique intelligence strip: 250 m Hyperlocal Physics + 5-Model Trust -->
              @if (physicsBrief() || trustBrief()) {
                <div class="insights">
                  @if (physicsBrief(); as ph) {
                    <button type="button" class="insight-pill" [class.on]="physicsOpen()" (click)="physicsOpen.set(!physicsOpen())" [attr.aria-expanded]="physicsOpen()" title="See how 250 m elevation & 10 m land cover shift the model forecast here">
                      <app-icon name="mountain" [size]="14" />
                      <span class="i-txt">250 m Local: <strong>{{ ph.headline }}</strong></span>
                      <app-icon class="i-chev" name="chevron" [size]="12" [style.transform]="physicsOpen() ? 'rotate(180deg)' : ''" />
                    </button>
                  }
                  @if (trustBrief(); as tr) {
                    <button type="button" class="insight-pill" (click)="openModelCompare()" title="Live agreement across ECMWF, UKMO, GFS, AIFS & ICON. Click to compare models.">
                      <span class="status-dot" [class.ok]="tr.tier === 'ok'" [class.warn]="tr.tier === 'warn'" [class.bad]="tr.tier === 'bad'"></span>
                      <span class="i-txt">{{ tr.headline }}</span>
                      <span class="i-dots" aria-hidden="true">
                        @for (c of tr.colors; track c) { <span class="m-tiny" [style.background]="c"></span> }
                      </span>
                    </button>
                  }
                </div>

                @if (physicsOpen() && physicsBrief(); as ph) {
                  <div class="physics-drawer">
                    <div class="ph-row">
                      <span>Model cell → 250 m ground</span>
                      <strong>{{ ph.elevTransition }}</strong>
                    </div>
                    <div class="ph-row">
                      <span>Elevation lapse shift</span>
                      <strong>{{ ph.elevDelta }}</strong>
                    </div>
                    <div class="ph-row">
                      <span>{{ ph.surfaceName }} microclimate</span>
                      <strong>{{ ph.surfaceDelta }}</strong>
                    </div>
                    @if (ph.windFactor) {
                      <div class="ph-row">
                        <span>Terrain &amp; canopy wind factor</span>
                        <strong>{{ ph.windFactor }}</strong>
                      </div>
                    }
                    @if (ph.tempCompare) {
                      <div class="ph-row accent">
                        <span>Grid temp → Hyperlocal</span>
                        <strong>{{ ph.tempCompare }}</strong>
                      </div>
                    }
                  </div>
                }
              }

              @if (outlook.days().length) {
                <ul class="days" aria-label="Next days">
                  @for (d of outlook.days(); track d.startMs) {
                    <li class="day">
                      <span class="wd">{{ d.weekday }}</span>
                      <app-icon [name]="d.icon" [size]="22" />
                      <span class="range"><strong>{{ temp(d.tmax) }}</strong><span class="slash">/</span>{{ temp(d.tmin) }}</span>
                      <span class="bar" [style.background]="bar(d.tmin, d.tmax)"></span>
                      <span class="rain" [class.dry]="!(d.rainMm !== null && d.rainMm >= 1)">{{ d.rainMm !== null && d.rainMm >= 1 ? rain(d.rainMm) : '·' }}</span>
                    </li>
                  }
                </ul>
              } @else if (outlook.busy()) {
                <div class="note">Loading outlook…</div>
              }

              <div class="actions">
                <button type="button" class="act" (click)="meteogram.toggle()" [attr.aria-pressed]="meteogram.visible()" title="Hourly chart of temperature, rain, wind and gusts, and the models side by side (M)">
                  <app-icon name="chart" [size]="15" />Meteogram
                </button>
                <button type="button" class="act" (click)="toggleValues()" [attr.aria-expanded]="expanded()" title="Every value at this place">
                  All values <app-icon name="chevron" [size]="14" [style.transform]="expanded() ? 'rotate(180deg)' : ''" />
                </button>
              </div>

              @if (expanded()) {
                @if (p.detailed) {
                  <dl class="values" [class.stale]="inspector.stale()">
                    @for (row of p.rows; track row.id) {
                      @if (row.heading) {
                        <div class="heading">{{ row.label }}</div>
                      } @else {
                        <div class="row" [class.on]="row.id === layerRow()">
                          <dt>{{ row.label }}</dt>
                          <dd>{{ row.text }}@if (row.terrainAdjusted) { <span class="adj" title="Adjusted to 250 m terrain & 10 m land cover">250m</span> }</dd>
                        </div>
                      }
                    }
                  </dl>
                } @else {
                  <div class="note busy" role="status"><span class="spinner" aria-hidden="true"></span>Reading every value… {{ inspector.progress().done }} of {{ inspector.progress().total }}</div>
                }
                @if (adjusted()) { <p class="footer">250m: adjusted to 250 m terrain &amp; 10 m WorldCover microclimate.</p> }
              }

              <button type="button" class="runline" (click)="panels.toggle('models')" [attr.aria-expanded]="panels.open() === 'models'" aria-haspopup="dialog" [title]="runTitle()">
                <span class="status-dot" [class.ok]="runTone() === 'ok'" [class.warn]="runTone() === 'warn'" [class.bad]="runTone() === 'bad'"></span>
                <span class="run-text">{{ modelBadgeText() }} · {{ runText() }}</span>
                <span class="run-badge">{{ inspector.point()?.modelId === 'global' ? (globalIsDay1() ? 'Kralveth 9km' : 'Kralveth AI') : runBadge() }}</span>
              </button>
            }
          } @else if (inspector.busy()) {
            <div class="note busy"><span class="spinner" aria-hidden="true"></span>Loading…</div>
          } @else {
            <header class="card-head">
              <div class="where"><strong>Outside the forecast area</strong></div>
              <button type="button" class="mini-btn" (click)="inspector.close()" aria-label="Close"><app-icon name="close" [size]="15" /></button>
            </header>
          }
        </section>
      }
    </div>
  `,
  styles: [`
    :host { display: contents; }
    .wrap {
      position: fixed;
      top: calc(env(safe-area-inset-top, 0px) + var(--gutter));
      left: var(--gutter);
      z-index: var(--z-card);
      width: min(368px, calc(100vw - 2 * var(--gutter)));
      display: flex;
      flex-direction: column;
      gap: 7px;
      max-height: calc(100dvh - var(--left-stack-h) - 56px);
      pointer-events: none;
    }

    .searchbox { position: relative; flex: none; pointer-events: auto; }
    .search {
      display: flex; align-items: center; gap: var(--sp-2); height: var(--hit); padding: 0 4px 0 14px;
      border-radius: calc(var(--hit) / 2);
      background: var(--liquid-bg);
      backdrop-filter: var(--liquid-blur);
      -webkit-backdrop-filter: var(--liquid-blur);
      border: 1px solid var(--liquid-border);
      box-shadow: var(--liquid-specular), var(--liquid-shadow);
      color: var(--text-primary);
      text-shadow: var(--text-halo);
      flex: none;
      transition: border-color var(--t-fast), box-shadow var(--t-fast);
    }
    .search.open { border-radius: 18px 18px 0 0; }
    .input { flex: 1; min-width: 0; height: 100%; border: 0; outline: 0; background: transparent; color: var(--text-primary); font-size: var(--fs-xl); font-weight: var(--fw-normal); text-overflow: ellipsis; text-shadow: var(--text-halo); }
    .input::placeholder { color: var(--text-secondary); }
    .search:focus-within { border-color: var(--accent-line); box-shadow: 0 0 0 2px var(--accent-soft), var(--liquid-specular), var(--liquid-shadow); }
    .home {
      display: grid; place-items: center; width: calc(var(--hit) - 6px); height: calc(var(--hit) - 6px);
      border: 0; border-radius: 50%; background: transparent; color: var(--text-secondary); cursor: pointer;
      flex: none; transition: transform 0.18s var(--spring), background var(--t-fast), color var(--t-fast);
    }
    .home:hover { background: var(--surface-3); color: var(--text-primary); }
    .home:active { transform: scale(0.9); }

    .results {
      position: absolute; top: 100%; left: 0; right: 0; z-index: 5; list-style: none; margin: 0; padding: var(--sp-1) 0 6px;
      border-radius: 0 0 18px 18px; background: var(--liquid-sheet-bg); backdrop-filter: var(--liquid-blur); -webkit-backdrop-filter: var(--liquid-blur);
      border: 1px solid var(--liquid-border); border-top: 0; box-shadow: var(--liquid-specular), var(--liquid-shadow); max-height: 55dvh; overflow-y: auto;
    }
    .results li { display: flex; flex-direction: column; gap: 0; padding: 8px var(--sp-4); min-height: var(--hit); justify-content: center; cursor: pointer; }
    .results li strong { font-size: var(--fs-l); font-weight: var(--fw-strong); }
    .results li span { font-size: var(--fs-s); color: var(--text-muted); }
    .results li:hover, .results li.active { background: var(--surface-3); }
    .results li.empty { color: var(--text-muted); cursor: default; font-size: var(--fs-m); }

    .card {
      padding: 12px 14px 8px;
      border-radius: 24px;
      background: var(--liquid-sheet-bg);
      backdrop-filter: var(--liquid-blur);
      -webkit-backdrop-filter: var(--liquid-blur);
      border: 1px solid var(--liquid-border);
      box-shadow: var(--liquid-specular), var(--liquid-shadow);
      overflow-y: auto;
      min-height: 0;
      animation: sheet-in var(--t-med) both;
      pointer-events: auto;
    }
    .card.collapsed {
      padding: 6px 8px 6px 14px;
      border-radius: 26px;
      overflow: hidden;
    }
    .card-head { display: flex; justify-content: space-between; align-items: center; gap: var(--sp-1); }
    .where-btn { flex: 1; min-width: 0; border: 0; padding: 2px 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
    .where { display: flex; flex-direction: column; min-width: 0; }
    .where strong { display: block; font-size: var(--fs-l); font-weight: var(--fw-strong); line-height: var(--lh-tight); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sub { font-size: var(--fs-xs); color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .peek-line { display: flex; align-items: center; gap: 5px; font-size: var(--fs-s); color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
    .peek-temp { font-weight: var(--fw-strong); color: var(--text-primary); }
    .peek-sky { color: var(--accent-strong); }
    .peek-sep { color: var(--text-muted); }
    .peek-fact { min-width: 0; overflow: hidden; text-overflow: ellipsis; }

    .head-actions { display: flex; align-items: center; gap: 3px; flex: none; }
    .mini-btn {
      display: grid; place-items: center; width: 30px; height: 30px; border: 0; border-radius: 50%;
      background: transparent; color: var(--text-secondary); cursor: pointer;
      transition: transform 0.18s var(--spring), background var(--t-fast), color var(--t-fast);
    }
    .mini-btn:hover { background: var(--surface-3); color: var(--text-primary); }
    .mini-btn:active { transform: scale(0.9); }
    .mini-btn[aria-pressed='true'] { background: var(--accent); color: var(--on-accent); }
    .mini-btn app-icon { transition: transform var(--t-fast); }

    .now { display: flex; align-items: center; gap: 10px; margin-top: 2px; }
    .temp { font-size: 44px; font-weight: 300; line-height: 1; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
    .sky { color: var(--accent-strong); }
    .facts { display: flex; flex-direction: column; gap: 1px; margin-left: var(--sp-1); font-size: var(--fs-s); color: var(--text-secondary); min-width: 0; }
    .facts span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

    .layer-readout-box { margin: 4px 0 2px; display: flex; flex-direction: column; gap: 2px; }
    .layer-readout { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); padding: 4px 10px; border-radius: var(--radius-s); background: var(--accent-soft); font-size: var(--fs-s); color: var(--text-secondary); font-variant-numeric: tabular-nums; }
    .layer-readout strong { color: var(--text-primary); font-weight: var(--fw-strong); }
    .layer-meaning { display: flex; align-items: center; gap: 5px; padding: 3px 10px; border-radius: var(--radius-s); background: var(--surface-3); font-size: var(--fs-xs); line-height: var(--lh-tight); color: var(--text-secondary); }
    .layer-meaning .meaning-val { color: var(--text-primary); }
    .when { margin: 4px 0 6px; font-size: var(--fs-xs); color: var(--text-muted); }

    /* Hyperlocal Physics + Model Trust insights strip */
    .insights { display: flex; flex-wrap: wrap; gap: 5px; margin: 0 0 6px; }
    .insight-pill {
      display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-height: 30px; padding: 4px 11px;
      border-radius: 999px; border: 1px solid var(--liquid-border-soft); background: var(--liquid-pill-bg); box-shadow: var(--liquid-specular);
      color: var(--text-primary); font-size: var(--fs-xs); font-weight: var(--fw-medium); cursor: pointer; text-align: left;
      transition: transform 0.22s var(--spring), background var(--t-fast), border-color var(--t-fast), box-shadow var(--t-fast);
    }
    .insight-pill:hover { background: var(--liquid-pill-hover); transform: translateY(-1px); }
    .insight-pill:active { transform: scale(0.94); }
    .insight-pill.on { border-color: rgba(255, 255, 255, 0.36); background: var(--liquid-active); color: var(--on-accent); box-shadow: var(--liquid-active-shadow); }
    .insight-pill.on .i-chev { color: var(--on-accent); }
    .i-txt { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
    .i-chev { color: var(--text-muted); transition: transform var(--t-fast); }
    .i-dots { display: inline-flex; align-items: center; gap: 2px; margin-left: 2px; }
    .m-tiny { width: 6px; height: 6px; border-radius: 50%; }

    .physics-drawer {
      display: flex; flex-direction: column; gap: 4px; margin: 0 0 8px; padding: 9px 12px;
      border-radius: 16px; background: var(--liquid-pill-bg); border: 1px solid var(--liquid-border-soft); box-shadow: var(--liquid-specular);
      font-size: var(--fs-xs); color: var(--text-secondary); animation: sheet-in var(--t-fast) both;
    }
    .ph-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-variant-numeric: tabular-nums; }
    .ph-row strong { color: var(--text-primary); font-weight: var(--fw-strong); white-space: nowrap; }
    .ph-row.accent { padding-top: 3px; margin-top: 2px; border-top: 1px solid var(--line); }
    .ph-row.accent strong { color: var(--accent-strong); }

    .days { list-style: none; display: grid; grid-template-columns: repeat(5, 1fr); margin: 0; padding: 6px 0 var(--sp-1); border-top: 1px solid var(--line); }
    .day { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 0 2px; font-size: var(--fs-s); font-variant-numeric: tabular-nums; }
    .day + .day { border-left: 1px solid var(--line); }
    .wd { font-size: var(--fs-xs); font-weight: var(--fw-strong); letter-spacing: var(--ls-caps); color: var(--text-muted); }
    .day app-icon { color: var(--text-primary); }
    .range { white-space: nowrap; }
    .range strong { font-weight: var(--fw-strong); }
    .slash { margin: 0 2px; color: var(--text-muted); }
    .bar { width: calc(100% - 6px); height: 4px; border-radius: 2px; }
    .rain { font-size: var(--fs-xs); font-weight: var(--fw-medium); color: var(--s-rain); min-height: 14px; }
    .rain.dry { color: var(--text-muted); font-weight: var(--fw-normal); }

    .actions { display: flex; gap: var(--sp-2); padding: 6px 0; border-top: 1px solid var(--line); }
    .act {
      flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: calc(var(--hit) - 2px); padding: 0 var(--sp-3);
      border: 1px solid var(--liquid-border-soft); border-radius: calc(var(--hit) / 2); background: var(--liquid-pill-bg); box-shadow: var(--liquid-specular);
      color: var(--text-primary); font-size: var(--fs-m); font-weight: var(--fw-medium); cursor: pointer;
      transition: transform 0.22s var(--spring), background var(--t-fast), color var(--t-fast), box-shadow var(--t-fast);
    }
    .act:hover { background: var(--liquid-pill-hover); transform: translateY(-1px); }
    .act:active { transform: scale(0.94); }
    .act[aria-pressed='true'] { background: var(--liquid-active); border-color: rgba(255, 255, 255, 0.35); color: var(--on-accent); box-shadow: var(--liquid-active-shadow); }
    .act app-icon { transition: transform var(--t-fast); }

    .values { margin: var(--sp-1) 0 0; transition: opacity var(--t-fast); }
    .values.stale { opacity: 0.4; }
    .heading { margin-top: var(--sp-2); padding-top: var(--sp-2); border-top: 1px solid var(--line-strong); font-size: var(--fs-s); font-weight: var(--fw-strong); color: var(--text-secondary); }
    .row { display: flex; justify-content: space-between; gap: var(--sp-3); padding: 5px 0; border-top: 1px solid var(--line); font-size: var(--fs-m); }
    .row.on { background: var(--accent-soft); margin: 0 -13px; padding: 5px 13px; }
    dt { color: var(--text-secondary); }
    dd { margin: 0; font-weight: var(--fw-strong); text-align: right; font-variant-numeric: tabular-nums; }
    .adj { margin-left: var(--sp-1); font-size: var(--fs-xs); font-weight: var(--fw-normal); color: var(--accent-strong); }
    .footer { margin: 6px 0 0; font-size: var(--fs-xs); color: var(--text-muted); }

    .runline {
      display: flex; align-items: center; gap: var(--sp-2); width: calc(100% + 26px); margin: var(--sp-1) -13px -6px; padding: 0 13px; min-height: 32px;
      border: 0; border-top: 1px solid var(--line); border-radius: 0 0 18px 18px; background: transparent;
      color: var(--text-secondary); font-size: var(--fs-xs); text-align: left; cursor: pointer; font-variant-numeric: tabular-nums;
    }
    .runline:hover { background: var(--surface-3); color: var(--text-primary); }
    .run-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .run-badge { flex: none; font-weight: var(--fw-medium); }

    .note { padding: var(--sp-2) 0; font-size: var(--fs-s); color: var(--text-muted); }
    .busy { display: flex; align-items: center; gap: var(--sp-2); }
    .spinner { width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--line-strong); border-top-color: var(--accent-strong); animation: spin 0.8s linear infinite; }

    @media (max-width: 700px) {
      .wrap { width: calc(100vw - 2 * var(--gutter)); max-height: calc(100dvh - var(--left-stack-h) - 52px); }
      .wrap:has(.results) { z-index: calc(var(--z-card) + 12); }
      .searchbox { margin-right: calc(var(--hit) + 8px); }
      .input { font-size: var(--fs-l); }
      /* Sit cleanly below the horizontal quick-layer liquid ribbon on phones */
      .card { margin-top: 52px; }
      .card:not(.collapsed) { margin-right: 0; }
      .temp { font-size: 38px; }
      .days { grid-template-columns: repeat(4, 1fr); }
      .day:nth-child(5) { display: none; }
      .when, .runline { display: none; }
      .tight .actions, .tight .now, .tight .insights, .tight .physics-drawer { display: none; }
    }
    .tight .days, .tight .when { display: none; }
  `]
})
export class PlaceCardComponent {
  protected readonly inspector = inject(ForecastInspectorService);
  protected readonly catalog = inject(ForecastCatalogService);
  protected readonly outlook = inject(OutlookService);
  protected readonly meteogram = inject(MeteogramService);
  protected readonly panels = inject(PanelService);
  private readonly state = inject(ForecastStateService);
  private readonly runs = inject(ModelRunsService);
  private readonly search = inject(PlaceSearchService);
  private readonly series = inject(PointSeriesService);
  private readonly mapHost = inject(MapHostService);
  private readonly unitsService = inject(UnitsService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** On phones, start in a slim 1-row liquid summary pill so most of the map remains clear until tapped. */
  protected readonly collapsed = signal(typeof window !== 'undefined' && window.innerWidth <= 700);
  protected readonly physicsOpen = signal(false);
  protected readonly expanded = this.inspector.detail;

  // ---- search
  protected readonly query = signal('');
  protected readonly editing = signal(false);
  protected readonly suggestions = signal<Place[]>([]);
  protected readonly searched = signal(false);
  protected readonly active = signal(-1);
  private timer: ReturnType<typeof setTimeout> | null = null;

  protected readonly showResults = computed(() => this.editing() && this.query().trim().length >= 2 && this.searched());
  protected readonly shownName = computed(() => (this.editing() ? this.query() : this.title()));

  // ---- what the card shows
  protected readonly title = computed(() => {
    const p = this.inspector.point();
    const label = this.inspector.label();
    if (label) return label;
    if (!p) return this.inspector.selected() ? 'Selected point' : '';
    if (p.district) return p.district;
    if (p.state) return p.state;
    if (p.placeName) return p.placeName;
    if (p.landFine !== undefined && p.landFine !== null) return p.landFine >= 0.25 ? 'Land' : 'Open sea';
    return 'Selected point';
  });
  protected readonly subtitle = computed(() => {
    const p = this.inspector.point();
    if (!p) return '';
    if (p.placeRegion) return p.placeRegion;
    return p.state && p.state !== this.title() ? p.state : '';
  });

  private readonly rowText = (id: string) => this.inspector.point()?.rows.find(r => r.id === id)?.text;
  protected readonly bigTemp = computed(() => {
    const n = firstNumber(this.rowText('temp'));
    return n === null ? '–' : `${Math.round(n)}°`;
  });
  protected readonly feels = computed(() => {
    const n = firstNumber(this.rowText('feels'));
    return n === null ? '' : `${Math.round(n)}°`;
  });
  protected readonly wind = computed(() => this.rowText('wind')?.replace(/^–.*/, '') ?? '');
  protected readonly humidity = computed(() => {
    const t = this.rowText('humidity');
    return t && !t.startsWith('–') ? t : '';
  });
  protected readonly sky = computed(() => {
    const p = this.inspector.point();
    return currentIcon(p?.values['precip'] ?? null, p?.values['cloud'] ?? null, p?.timeMs ?? Date.now());
  });
  protected readonly timeLabel = computed(() => {
    const p = this.inspector.point();
    if (!p) return '';
    const day = new Intl.DateTimeFormat('en-IN', { timeZone: IST, weekday: 'short', day: 'numeric', month: 'short' }).format(p.timeMs);
    const time = new Intl.DateTimeFormat('en-IN', { timeZone: IST, hour: '2-digit', minute: '2-digit', hour12: false }).format(p.timeMs);
    return `${day} ${time} IST`;
  });

  private readonly activeRow = computed(() => {
    const p = this.inspector.point();
    return p ? rowsForLayer(p.rows, this.state.activeLayerId(), this.state.level())[0] ?? null : null;
  });
  protected readonly layerRow = computed(() => this.activeRow()?.id ?? '');
  protected readonly activeLayerReadout = computed(() => {
    const r = this.activeRow();
    if (!r || !r.text || r.text.startsWith('–')) return null;
    if (this.state.level() === 'surface' && (r.id === 'temp' || r.id === 'feels' || r.id === 'wind' || r.id === 'humidity')) return null;
    return r;
  });
  protected readonly adjusted = computed(() => this.inspector.point()?.rows.some(r => r.terrainAdjusted) ?? false);

  /** Real-time 250 m Elevation & 10 m WorldCover microclimate shift summary relative to the raw NWP grid cell. */
  protected readonly physicsBrief = computed(() => {
    const p = this.inspector.point();
    const mc = p?.microclimate;
    if (!mc) return null;
    const u = this.unitsService.units();
    const tempUnit = u.temp;
    const absShift = Math.abs(mc.totalTempDeltaC);
    const headline = absShift >= 0.15
      ? `${formatTempDelta(mc.totalTempDeltaC, tempUnit)}`
      : `${Math.round(mc.fineElevationM)} m${mc.surfaceType ? ` · ${mc.surfaceType}` : ''}`;
    const elevTransition = `${Math.round(mc.modelElevationM)} m → ${Math.round(mc.fineElevationM)} m`;
    const elevDelta = formatTempDelta(mc.elevationTempDeltaC, tempUnit);
    const surfaceName = mc.surfaceType ?? 'Open land';
    const surfaceDelta = formatTempDelta(mc.surfaceTempDeltaC, tempUnit);
    const windFactor = mc.windMultiplier !== null && Math.abs(mc.windMultiplier - 1) >= 0.03 ? `${mc.windMultiplier.toFixed(2)}×` : null;
    const tempCompare = mc.rawTempC !== null && mc.localTempC !== null
      ? `${tempFromC(mc.rawTempC, tempUnit).toFixed(1)}${TEMP_LABEL[tempUnit]} → ${tempFromC(mc.localTempC, tempUnit).toFixed(1)}${TEMP_LABEL[tempUnit]}`
      : null;
    return { headline, elevTransition, elevDelta, surfaceName, surfaceDelta, windFactor, tempCompare };
  });

  /** Real-time multi-model consensus confidence computed from the 5 global/regional models at this spot & hour. */
  protected readonly trustBrief = computed(() => {
    const p = this.inspector.point();
    const data = this.series.data();
    const timeMs = this.state.timeMs();
    if (!p || !data || timeMs === null) return null;
    if (`${data.lat.toFixed(2)},${data.lon.toFixed(2)}` !== `${p.lat.toFixed(2)},${p.lon.toFixed(2)}`) return null;
    const table = compareAt(data, CONSENSUS_MODEL_IDS, timeMs);
    const covered = table.rows.filter(r => r.covered);
    if (covered.length < 2) return null;
    const tempSpreadC = table.spread.temp ?? 0;
    const rainSpreadMm = table.spread.rain24h;
    const u = this.unitsService.units();
    const spreadDisp = u.temp === 'F' ? tempSpreadC * 1.8 : tempSpreadC;
    const tier: 'ok' | 'warn' | 'bad' =
      tempSpreadC <= 1.2 && (rainSpreadMm === null || rainSpreadMm <= 4)
        ? 'ok'
        : tempSpreadC <= 2.8 && (rainSpreadMm === null || rainSpreadMm <= 15)
          ? 'warn'
          : 'bad';
    const headline = tier === 'ok'
      ? `${covered.length} models agree (±${(spreadDisp / 2).toFixed(1)}${TEMP_LABEL[u.temp]})`
      : rainSpreadMm !== null && rainSpreadMm > 6
        ? `${covered.length} models · Δ${spreadDisp.toFixed(1)}${TEMP_LABEL[u.temp]} · rain spread`
        : `${covered.length} models · Δ${spreadDisp.toFixed(1)}${TEMP_LABEL[u.temp]}`;
    const colors = covered.map(r => modelColor(r.modelId));
    return { tier, headline, colors };
  });

  // ---- which run these numbers are from
  private readonly runInfo = computed(() => this.runs.active());
  protected readonly runTone = computed(() => (this.inspector.point()?.modelId === 'global' ? 'ok' : this.runInfo()?.tone ?? 'none'));
  protected readonly runBadge = computed(() => this.runInfo()?.badge ?? '');
  private readonly globalLeadHours = computed(() => {
    const p = this.inspector.point();
    if (p?.modelId !== 'global' || !p.run) return null;
    const r = p.run;
    const initMs = Date.UTC(+r.slice(0, 4), +r.slice(4, 6) - 1, +r.slice(6, 8), +r.slice(9, 11));
    return Number.isFinite(initMs) ? Math.round((p.timeMs - initMs) / 3_600_000) : null;
  });
  protected readonly globalIsDay1 = computed(() => {
    const h = this.globalLeadHours();
    return h !== null && h >= 0 && h <= 24;
  });
  protected readonly modelBadgeText = computed(() => {
    const p = this.inspector.point();
    if (p?.modelId === 'global') return this.globalIsDay1() ? 'Kralveth AI 9 km' : 'Kralveth AI 25 km';
    const m = this.catalog.model();
    return `${m.short} ${m.gridKm} km`;
  });
  protected readonly runText = computed(() => {
    const p = this.inspector.point();
    if (p?.modelId === 'global' && p.run) {
      const leadH = this.globalLeadHours();
      return `Run ${p.run.slice(9, 11)}Z${leadH !== null && leadH >= 0 ? ` · +${leadH} h` : ''}`;
    }
    const info = this.runInfo();
    if (!info?.published) return 'run not known';
    const lines = runLines(info, this.state.timeMs(), this.runs.nowMs());
    return `${lines.run.split(' · ')[0]} · ${lines.hour}`;
  });
  protected readonly runTitle = computed(() => {
    const p = this.inspector.point();
    if (p?.modelId === 'global') {
      return this.globalIsDay1()
        ? `ECMWF IFS (0.1°) · Run ${p.run ?? ''} · Day 1 9 km forecast`
        : `ECMWF AIFS (0.25°) · Run ${p.run ?? ''} · Extended 25 km forecast`;
    }
    const info = this.runInfo();
    if (!info?.published) return 'Forecast model';
    const lines = runLines(info, this.state.timeMs(), this.runs.nowMs());
    return `${this.catalog.model().label}. ${lines.run}. ${lines.published}. ${info.detail} Click for all the models.`;
  });

  protected openModelCompare(): void {
    this.meteogram.view.set('compare');
    this.meteogram.open();
  }

  protected toggleValues(): void {
    this.inspector.detail.update(on => !on);
  }

  protected temp(c: number | null): string {
    return formatTemp(c, this.unitsService.units(), 0, false);
  }
  protected rain(mm: number): string {
    return formatRain(mm, this.unitsService.units());
  }
  protected bar(lo: number | null, hi: number | null): string {
    return temperatureBar(lo, hi);
  }

  // ---- search behaviour
  protected onFocus(input: HTMLInputElement): void {
    this.editing.set(true);
    this.query.set(this.title());
    this.searched.set(false);
    this.suggestions.set([]);
    queueMicrotask(() => input.select());
  }

  protected onInput(event: Event): void {
    const text = (event.target as HTMLInputElement).value;
    this.query.set(text);
    this.active.set(-1);
    if (this.timer) clearTimeout(this.timer);
    if (text.trim().length < 2) {
      this.suggestions.set([]);
      this.searched.set(false);
      return;
    }
    this.timer = setTimeout(() => {
      void this.search.search(text).then(places => {
        if (this.query() !== text) return;
        this.suggestions.set(places);
        this.searched.set(true);
      });
    }, SEARCH_DELAY_MS);
  }

  protected onBlur(): void {
    setTimeout(() => this.editing.set(false), 120);
  }

  protected onKey(event: KeyboardEvent): void {
    const n = this.suggestions().length;
    if (event.key === 'ArrowDown' && n) {
      event.preventDefault();
      this.active.set((this.active() + 1) % n);
    } else if (event.key === 'ArrowUp' && n) {
      event.preventDefault();
      this.active.set((this.active() - 1 + n) % n);
    } else if (event.key === 'Enter' && n) {
      event.preventDefault();
      this.choose(this.suggestions()[Math.max(this.active(), 0)]);
    } else if (event.key === 'Escape') {
      event.stopPropagation();
      this.editing.set(false);
      (event.target as HTMLInputElement).blur();
    }
  }

  protected choose(place: Place): void {
    this.inspector.select(place.lat, place.lon, place.name);
    this.mapHost.flyTo(place.lat, place.lon, 9);
    this.editing.set(false);
    this.suggestions.set([]);
    (this.host.nativeElement.ownerDocument.activeElement as HTMLElement | null)?.blur();
  }

  protected goHome(): void {
    this.inspector.select(HOME.lat, HOME.lon, HOME.name);
    this.mapHost.home();
  }

  @HostListener('window:keydown.escape', ['$event'])
  protected onEscape(event: Event): void {
    if (this.editing() || event.defaultPrevented || this.panels.open() !== null) return;
    this.inspector.close();
  }
}
