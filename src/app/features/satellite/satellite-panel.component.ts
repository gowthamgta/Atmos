import { ChangeDetectionStrategy, Component, HostListener, computed, effect, inject, signal, untracked } from '@angular/core';
import { IconComponent } from '../../shared/icon.component';
import { LightningKeyComponent } from '../map/lightning-key.component';
import { MapLayerService } from '../../core/services/map-layer.service';
import { SatelliteService } from '../../core/satellite/satellite.service';
import { cloudTopGradient, greyScaleTempFromMeasured } from '../../core/satellite/satellite-image';
import { CUSTOM_PRESETS, CUSTOM_SOURCES, CustomChannel, DEFAULT_CUSTOM as DEFAULT_RECIPE, OWN_KINDS, OWN_SATELLITES, OwnKind, OwnSatellite } from '../../core/satellite/own-products';

const IST_OFFSET_MS = 5.5 * 3_600_000;

function istClock(ms: number): string {
  const d = new Date(ms + IST_OFFSET_MS);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} IST`;
}

const MEASURED_MARKS = [0, -20, -40, -60].map(t => ({ label: `${t}°`, left: ((20 - greyScaleTempFromMeasured(t)) / 105) * 100 }));

/** Controls for the South India live satellite picture (Himawari-9 1 km & Meteosat-9 1.25 km). */
@Component({
  selector: 'app-satellite-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, LightningKeyComponent],
  template: `
    @if (active()) {
      <section class="panel glass-panel" [class.compact]="!expanded()" aria-label="Satellite settings">
        <header>
          <span class="live" [class.off]="failed()" aria-hidden="true"></span>
          <div class="heading">
            <div class="title-row">
              <strong>{{ ownSat().name }}</strong>
            </div>
            <span class="sub">Observed · {{ productLabel() }}</span>
          </div>
          <div class="playback" role="group" aria-label="Playback controls">
            <button type="button" class="btn-step" (click)="sat.step(-1)" [disabled]="noLoop()" aria-label="Previous frame" title="Previous frame">
              <app-icon name="prev" [size]="11" />
            </button>
            <button type="button" class="play" (click)="sat.togglePlay()" [disabled]="noLoop()" [attr.aria-label]="sat.playing() ? 'Pause loop' : 'Play loop'" [title]="sat.playing() ? 'Pause loop' : 'Play loop'">
              <app-icon [name]="sat.playing() ? 'pause' : 'play'" [size]="13" />
            </button>
            <button type="button" class="btn-step" (click)="sat.step(1)" [disabled]="noLoop()" aria-label="Next frame" title="Next frame">
              <app-icon name="next" [size]="11" />
            </button>
            <button type="button" class="btn-step more" (click)="expanded.set(!expanded())" [attr.aria-expanded]="expanded()" [attr.aria-label]="expanded() ? 'Show less' : 'Show more'" [title]="expanded() ? 'Show less' : 'Show more'">
              <app-icon name="chevron" [size]="12" [style.transform]="expanded() ? 'rotate(180deg)' : ''" />
            </button>
          </div>
        </header>

        @if (failed()) {
          <p class="msg">Satellite imagery is unavailable. Automatic retry in a few minutes.</p>
          <button class="retry" type="button" (click)="sat.load()">Retry satellite</button>
        } @else {
          <div class="channel" role="group" aria-label="Satellite">
            @for (s of ownSatellites; track s.id) {
              <button type="button" [class.on]="sat.ownSatellite() === s.id" [attr.aria-pressed]="sat.ownSatellite() === s.id" (click)="sat.setOwnSatellite(s.id)">{{ s.name }}</button>
            }
          </div>
          <div class="channel view3d" role="group" aria-label="Picture">
            <button type="button" [class.on]="sat.source() === 'rgb'" [attr.aria-pressed]="sat.source() === 'rgb'" (click)="pick('rgb')" title="Visible Cloud RGB (1 km Himawari-9 / 1.25 km Meteosat-9)">RGB</button>
            <button type="button" [class.on]="sat.source() === 'infrared'" [attr.aria-pressed]="sat.source() === 'infrared'" (click)="pick('infrared')" title="Cloud-top brightness temperature in Windy colours, day and night">Infrared</button>
          </div>

          <div class="kinds full-only" role="group" aria-label="Product">
            @for (k of extraKinds(); track k.id) {
              <button type="button" class="kind" [class.on]="sat.source() === k.id" [attr.aria-pressed]="sat.source() === k.id" (click)="pick(k.id)" [title]="k.title">{{ k.label }}</button>
            }
          </div>

          @if (sat.source() === 'custom') {
            <div class="presets full-only">
              @for (p of presets; track p.id) {
                <button type="button" class="reset" [class.on]="isPreset(p.recipe)" (click)="sat.setCustom(p.recipe)" [title]="p.title">{{ p.label }}</button>
              }
            </div>
            <div class="custom full-only">
              @for (c of sat.custom(); track $index) {
                <div class="crow">
                  <span class="cname" [class]="'cname c' + $index">{{ ['R', 'G', 'B'][$index] }}</span>
                  <select [value]="c.source" (change)="setCustom($index, 'source', $event)" aria-label="Channel source">
                    @for (src of customSources; track src.id) { <option [value]="src.id">{{ src.label }}</option> }
                  </select>
                  <input type="number" [value]="c.min" (change)="setCustom($index, 'min', $event)" title="Minimum (K)" aria-label="Minimum" />
                  <input type="number" [value]="c.max" (change)="setCustom($index, 'max', $event)" title="Maximum (K)" aria-label="Maximum" />
                  <input type="number" step="0.1" min="0.1" [value]="c.gamma" (change)="setCustom($index, 'gamma', $event)" title="Gamma" aria-label="Gamma" />
                </div>
              }
              <button type="button" class="reset" (click)="resetCustom()">Reset</button>
            </div>
          }

          @if (sat.ownEmpty() === 'night') {
            <p class="hint3d">The RGB needs daylight: switching to infrared at night.</p>
          } @else if (sat.ownEmpty() === 'none') {
            <p class="hint3d">Waiting for the next South India satellite scan.</p>
          }

          <div class="scan">
            <span>{{ timeLabel() }}</span>
            <span class="age">@if (sat.updatedAgoMinutes() !== null) { Updated {{ sat.updatedAgoMinutes()! < 1 ? 'just now' : sat.updatedAgoMinutes() + ' min ago' }} } @else if (sat.ageMinutes() !== null) { {{ sat.ageMinutes() }} min old } @else { Loading… }</span>
          </div>
          <input type="range" class="frames" min="0" [max]="Math.max(count() - 1, 0)" step="0.01" [value]="sat.position()" [disabled]="noLoop()" (input)="onFrame($event)" aria-label="Satellite time" />
          <div class="ends full-only"><span>{{ firstLabel() }}</span><span>{{ lastLabel() }}</span></div>
          @if (sat.loading()) { <div class="loading">Loading pictures…</div> }
          @else if (historyHint()) { <div class="loading">Press play to load the last 4 hours.</div> }
        }

        @if (nightLegend()) {
          <div class="cloud-legend full-only" role="img" aria-label="Cloud-top temperature (°C): the colder the top, the brighter the colour">
            <div class="label">Cloud-top temperature (°C)</div>
            <div class="cloud-bar" [style.background]="gradient"></div>
            <div class="cloud-scale">
              @for (m of legendMarks; track m.label) { <span [style.left.%]="m.left">{{ m.label }}</span> }
            </div>
          </div>
        }

        <div class="hover-readout" aria-live="polite" [title]="readoutTitle()">
          @if (sat.hoverReading(); as h) {
            <span class="hover-dot" [style.background]="h.color"></span>
            <span class="hover-type">{{ h.label }}</span>
            @if (h.measured; as m) {
              <span class="hover-vals">{{ h.tempC > 0 ? '+' : '' }}{{ h.tempC }}°C · {{ m.ir.toFixed(1) }} K</span>
            } @else {
              <span class="hover-vals">≈ {{ h.tempC > 0 ? '+' : '' }}{{ h.tempC }}°C · {{ h.heightKm }} km</span>
            }
          } @else {
            <span class="hover-type idle">Hover the map to read cloud tops</span>
          }
        </div>

        <label class="opacity full-only">
          <span class="label">Opacity <span class="value">{{ opacityPercent() }}%</span></span>
          <input type="range" min="0.2" max="1" step="0.05" [value]="sat.opacity()" (input)="onOpacity($event)" aria-label="Satellite opacity" />
        </label>
        <app-lightning-key class="full-only" />
        <p class="note full-only">{{ ownSat().note }}</p>
      </section>
    }
  `,
  styles: [`
    :host { display: contents; }
    .panel { position: fixed; left: 12px; bottom: 12px; z-index: 900; width: min(316px, calc(100vw - 24px)); padding: 12px 14px; background: var(--liquid-sheet-bg); color: var(--text-primary); font-family: var(--font-body); font-size: 12px; }
    header { display: flex; align-items: center; gap: 10px; }
    .live { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); flex: none; }
    .live.off { background: var(--danger); }
    .heading { flex: 1; min-width: 0; }
    .title-row { display: flex; align-items: center; gap: 6px; }
    .heading strong { display: block; font-size: 14px; white-space: nowrap; }
    .sub { color: var(--text-muted); font-size: 11px; }
    .playback { display: flex; align-items: center; gap: 4px; flex: none; }
    .btn-step { width: 28px; height: 32px; border-radius: 16px; border: 1px solid var(--liquid-border); background: var(--surface-3); box-shadow: var(--liquid-specular); color: var(--text-secondary); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; transition: transform 0.18s var(--spring), background 0.15s, color 0.15s; }
    .btn-step:hover:not(:disabled) { background: var(--surface-4); color: var(--text-primary); }
    .btn-step:active:not(:disabled) { transform: scale(0.92); }
    .btn-step:disabled { opacity: 0.35; cursor: default; }
    .play { width: 34px; height: 32px; border-radius: 16px; border: 1px solid var(--liquid-border); background: var(--surface-3); box-shadow: var(--liquid-specular); color: var(--text-primary); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; transition: transform 0.18s var(--spring), background 0.15s; }
    .play:hover:not(:disabled) { background: var(--surface-4); }
    .play:active:not(:disabled) { transform: scale(0.92); }
    .play:disabled { opacity: 0.4; cursor: default; }
    button:focus-visible, input:focus-visible { outline: 2px solid var(--neon-cyan); outline-offset: 2px; }
    .channel { display: flex; gap: 3px; margin-top: 10px; padding: 3px; border-radius: 14px; border: 1px solid var(--liquid-border-soft); background: var(--liquid-pill-bg); box-shadow: var(--liquid-specular); }
    .channel button { flex: 1; padding: 5px 8px; border: 0; border-radius: 11px; background: transparent; color: var(--text-secondary); font: inherit; font-weight: 600; cursor: pointer; transition: transform 0.18s var(--spring), background var(--t-fast); }
    .channel button:active { transform: scale(0.95); }
    .channel button.on { background: var(--liquid-active); color: var(--on-accent); box-shadow: var(--liquid-active-shadow); }
    .view3d { margin-top: 6px; }
    .kinds { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
    .kind { padding: 5px 10px; border: 1px solid var(--liquid-border-soft); border-radius: 999px; background: var(--liquid-pill-bg); box-shadow: var(--liquid-specular); color: var(--text-secondary); font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; transition: transform 0.18s var(--spring), background var(--t-fast); }
    .kind:hover:not(.on) { background: var(--liquid-pill-hover); color: var(--text-primary); }
    .kind:active { transform: scale(0.94); }
    .kind.on { background: var(--liquid-active); border-color: rgba(255, 255, 255, 0.35); color: var(--on-accent); box-shadow: var(--liquid-active-shadow); }
    .custom { display: grid; gap: 4px; margin-top: 6px; font-size: 12px; }
    .crow { display: grid; grid-template-columns: 16px 1fr 52px 52px 44px; gap: 4px; align-items: center; }
    .crow select, .crow input { min-width: 0; padding: 3px 4px; border: 1px solid var(--surface-4); border-radius: 6px; background: var(--surface-2); color: var(--text-primary); font: inherit; font-size: 12px; }
    .cname { font-weight: 700; text-align: center; }
    .cname.c0 { color: #ef4444; }
    .cname.c1 { color: #22c55e; }
    .cname.c2 { color: #3b82f6; }
    .reset { justify-self: end; padding: 3px 8px; border: 0; border-radius: 6px; background: var(--surface-3); color: var(--text-secondary); font: inherit; font-size: 11px; cursor: pointer; }
    .reset.on { background: var(--accent); color: #fff; }
    .hint3d { margin: 6px 0 0; font-size: 11px; line-height: 1.4; color: var(--text-secondary); }
    .scan { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin: 10px 0 6px; color: var(--text-secondary); }
    .age { font-weight: 600; color: var(--text-primary); }
    .ends { display: flex; justify-content: space-between; font-size: var(--fs-xs); color: var(--text-muted); margin-top: 2px; }
    .retry {
      min-height: var(--hit);
      padding: 0 12px;
      border: 0;
      border-radius: var(--radius-s);
      background: var(--accent);
      color: var(--on-accent);
      cursor: pointer;
    }
    .loading, .msg { margin: 6px 0 0; color: var(--text-secondary); font-size: 11px; }
    .label { display: block; color: var(--text-muted); font-size: 11px; margin-bottom: 4px; }
    .value { color: var(--text-primary); float: right; font-weight: 600; }
    .cloud-legend { margin-top: 8px; }
    .cloud-bar { height: 8px; border-radius: 4px; box-shadow: inset 0 0 0 1px var(--line-strong); }
    .cloud-scale { position: relative; height: 14px; margin-top: 2px; font-size: var(--fs-xs); color: var(--text-secondary); font-variant-numeric: tabular-nums; }
    .cloud-scale span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
    .hover-readout { display: flex; align-items: center; gap: 6px; margin-top: 8px; padding: 0 8px; height: 28px; box-sizing: border-box; border-radius: 8px; background: var(--surface-3); font-size: 11px; }
    .hover-type.idle { color: var(--text-muted); }
    .hover-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
    .hover-type { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text-secondary); }
    .hover-vals { font-weight: 600; color: var(--text-primary); font-variant-numeric: tabular-nums; }
    .opacity { display: block; margin-top: 10px; }
    input[type=range] { width: 100%; margin: 0; accent-color: var(--neon-cyan); cursor: pointer; }
    .note { margin: 10px 0 0; font-size: var(--fs-xs); color: var(--text-muted); }
    .presets { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
    .panel.compact .full-only { display: none; }
    .panel.compact .hover-readout { display: none; }
    @media (pointer: coarse) { .hover-readout { display: none; } }
    @media (max-width: 700px) {
      .panel { bottom: 12px; width: min(296px, calc(100vw - 24px)); padding: 9px 11px; }
      .heading strong { font-size: 13px; }
      .playback { gap: 3px; }
      .play { width: 30px; height: 28px; }
      .btn-step { width: 24px; height: 28px; }
      .scan { margin: 6px 0 4px; }
      .ends, .note, .opacity { display: none; }
    }
  `]
})
export class SatellitePanelComponent {
  protected readonly expanded = signal(typeof window === 'undefined' || window.innerWidth > 700);
  protected readonly presets = CUSTOM_PRESETS;
  protected isPreset(recipe: readonly CustomChannel[]): boolean {
    const c = this.sat.custom();
    return recipe.every((r, i) => c[i] && r.source === c[i].source && r.min === c[i].min && r.max === c[i].max && r.gamma === c[i].gamma);
  }
  protected readonly sat = inject(SatelliteService);
  private readonly layers = inject(MapLayerService);
  protected readonly Math = Math;
  protected readonly gradient = cloudTopGradient();
  protected readonly legendMarks = MEASURED_MARKS;

  protected readonly active = computed(() => this.layers.layers().some(l => l.id === 'satellite' && l.active));
  protected readonly count = computed(() => this.sat.frames().length);
  protected readonly failed = this.sat.failed;
  protected readonly opacityPercent = computed(() => Math.round(this.sat.opacity() * 100));
  protected readonly nightLegend = computed(() => this.sat.current()?.own.kind === 'infrared');
  protected readonly noLoop = computed(() => this.count() < 2 && this.sat.historyRequested());
  protected readonly historyHint = computed(() => this.count() > 0 && !this.sat.historyRequested());
  protected readonly productLabel = computed(() => {
    const f = this.sat.current();
    return f ? (OWN_KINDS.find(k => k.id === f.own.kind)?.label ?? '') : 'loading';
  });
  protected readonly ownSat = computed(() => OWN_SATELLITES[this.sat.ownSatellite()]);
  protected readonly extraKinds = computed(() =>
    OWN_KINDS.filter(k => k.id !== 'rgb' && k.id !== 'infrared' && this.ownSat().kinds.includes(k.id))
  );
  protected readonly ownSatellites = (Object.keys(OWN_SATELLITES) as OwnSatellite[]).map(id => ({ id, name: OWN_SATELLITES[id].name }));
  protected readonly customSources = CUSTOM_SOURCES;
  protected readonly readoutTitle = computed(() => {
    const m = this.sat.hoverReading()?.measured;
    if (m) {
      const c = (k: number) => (Number.isNaN(k) ? '–' : `${(k - 273.15).toFixed(1)} °C (${k.toFixed(1)} K)`);
      return `Measured by ${this.ownSat().name}: ${this.ownSat().ir} µm ${c(m.ir)}, 6.2 µm ${c(m.wv62)}, 7.3 µm ${c(m.wv73)}`;
    }
    return 'Hover the map to read measured cloud-top temperatures';
  });
  protected readonly timeLabel = computed(() => {
    const f = this.sat.current();
    return f ? istClock(f.timeMs) : '';
  });
  protected readonly firstLabel = computed(() => (this.sat.frames()[0] ? istClock(this.sat.frames()[0].timeMs) : ''));
  protected readonly lastLabel = computed(() => {
    const f = this.sat.frames().at(-1);
    return f ? istClock(f.timeMs) : '';
  });

  @HostListener('keydown', ['$event'])
  onKeydown(e: KeyboardEvent): void {
    if (e.target instanceof HTMLInputElement && e.target.type !== 'range') return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.sat.step(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      this.sat.step(1);
    } else if (e.key === ' ' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      this.sat.togglePlay();
    }
  }

  constructor() {
    effect(() => {
      const on = this.active();
      untracked(() => (on ? this.sat.activate() : this.sat.deactivate()));
    });
  }

  protected pick(kind: OwnKind): void {
    if (this.ownSat().kinds.includes(kind)) this.sat.pickKind(kind);
  }

  protected setCustom(i: number, key: keyof CustomChannel, event: Event): void {
    const v = parseFloat((event.target as HTMLInputElement | HTMLSelectElement).value);
    if (!Number.isFinite(v)) return;
    this.sat.setCustom(this.sat.custom().map((c, j) => (j === i ? { ...c, [key]: key === 'gamma' ? Math.max(0.1, v) : v } : c)));
  }

  protected resetCustom(): void {
    this.sat.setCustom(DEFAULT_RECIPE);
  }

  protected onFrame(event: Event): void {
    this.sat.pause();
    this.sat.setFrame(parseFloat((event.target as HTMLInputElement).value));
  }

  protected onOpacity(event: Event): void {
    const value = parseFloat((event.target as HTMLInputElement).value);
    this.sat.opacity.set(value);
    this.layers.setLayerOpacity('satellite', value);
  }
}
