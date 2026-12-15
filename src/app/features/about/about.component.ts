import { ChangeDetectionStrategy, Component, HostListener, computed, inject } from '@angular/core';
import { PanelService } from '../../core/ui/panel.service';
import { IconComponent } from '../../shared/icon.component';

interface Credit {
  name: string;
  what: string;
}

/** Credits for every data source, which the open-data providers ask to be shown. */
const CREDITS: readonly Credit[] = [
  { name: 'Kralveth AI Global', what: 'ECMWF IFS (0.1° Day 1) & ECMWF AIFS (0.25° Days 2–10: 3-hourly to Day 5, 6-hourly to Day 10), ECMWF open data (CC BY 4.0)' },
  { name: 'Point meteograms', what: 'ECMWF IFS/AIFS, NOAA GFS/AIGFS, UK Met Office, DWD ICON, Météo-France, JMA & GEM via Open-Meteo.com' },
  { name: 'Model files', what: 'Republished by Open-Meteo.com (CC BY 4.0)' },
  { name: 'Radar', what: 'RainViewer global weather radar (live mosaic) and India Meteorological Department (IMD) Karaikal & Chennai DWR' },
  { name: 'Satellite', what: 'Global geostationary mosaic (GOES-West, GOES-East, Meteosat-0°, Meteosat-9 © EUMETSAT & Himawari-9 © JMA); cyclone tracks from ECMWF open data' },
  { name: 'Boundaries & places', what: 'geoBoundaries (ODbL), Open-Meteo geocoding (CC BY 4.0), and BigDataCloud reverse geocoding' },
  { name: 'Base map', what: '© OpenFreeMap, © OpenMapTiles, © OpenStreetMap contributors; hillshade © Esri' },
];


@Component({
  selector: 'app-about',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  template: `
    @if (open()) {
      <div class="backdrop" (click)="panels.close('about')" aria-hidden="true"></div>
      <section class="card" role="dialog" aria-label="About Kralveth Weather">
        <header>
          <span class="title-row">
            <img src="icon.svg" alt="" width="22" height="22" class="brand-badge" />
            <strong>About Kralveth Weather</strong>
          </span>
          <button type="button" class="btn-icon" (click)="panels.close('about')" aria-label="Close" title="Close (Esc)"><app-icon name="close" [size]="16" /></button>
        </header>
        <div class="scroll">
          <p>
            A global interactive weather map powered by Kralveth AI (ECMWF IFS 0.1° Day 1 &amp; ECMWF AIFS 0.25° Days 2–10), multi-model
            point meteograms via Open-Meteo, RainViewer global radar (with IMD Karaikal &amp; Chennai DWR fallback), and global
            geostationary satellite imagery. A personal, non-commercial project; forecasts are model output and not a safety warning,
            so follow official national meteorological agencies for alerts.
          </p>
          <h2>Keyboard</h2>
          <ul class="keys">
            <li><kbd>Space</kbd> play or pause</li>
            <li><kbd>←</kbd> <kbd>→</kbd> one hour back or forward</li>
            <li><kbd>Shift</kbd> + <kbd>←</kbd> <kbd>→</kbd> one day</li>
            <li><kbd>Esc</kbd> close a panel</li>
          </ul>
          <h2>Data</h2>
          <ul>
            @for (c of credits; track c.name) {
              <li><span class="name">{{ c.name }}</span><span class="what">{{ c.what }}</span></li>
            }
          </ul>
        </div>
      </section>
    }
  `,
  styles: [`
    :host { display: contents; }
    .backdrop { position: fixed; inset: 0; z-index: 1100; background: var(--scrim); }
    .card {
      position: fixed; z-index: 1101; top: 64px; right: var(--gutter); width: min(400px, calc(100vw - 24px));
      max-height: calc(100dvh - 64px - var(--stack-h) - 10px); display: flex; flex-direction: column; color: var(--text-primary);
      background: var(--liquid-sheet-bg); backdrop-filter: var(--liquid-blur); -webkit-backdrop-filter: var(--liquid-blur);
      border: 1px solid var(--liquid-border); border-radius: 24px; box-shadow: var(--liquid-specular), var(--liquid-shadow);
      contain: layout style; animation: sheet-in var(--t-med) both;
    }
    header { display: flex; justify-content: space-between; align-items: center; padding: 10px 12px 6px 16px; }
    .title-row { display: inline-flex; align-items: center; gap: 8px; }
    .brand-badge { border-radius: 6px; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.16); }
    header strong { font-size: 15px; }
    .scroll { overflow-y: auto; padding: 0 16px 16px; }
    p { margin: 4px 0 14px; font-size: 13px; line-height: 1.55; color: var(--text-secondary); }
    h2 { margin: 0 0 6px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-muted); }
    ul { list-style: none; margin: 0 0 14px; padding: 0; }
    li { display: flex; flex-direction: column; padding: 7px 0; border-top: 1px solid var(--line); font-size: 12px; }
    .keys li { flex-direction: row; align-items: center; gap: 5px; color: var(--text-secondary); }
    kbd { font: 600 11px var(--font-mono); padding: 1px 6px; border-radius: 5px; border: 1px solid var(--line-strong); background: var(--surface-3); color: var(--text-primary); }
    .name { font-weight: 650; }
    .what { color: var(--text-secondary); }
    @media (max-width: 700px) {
      .card { top: auto; bottom: 0; left: 0; right: 0; width: auto; max-height: 82dvh; border-radius: var(--radius-l) var(--radius-l) 0 0; }
    }
  `]
})
export class AboutComponent {
  protected readonly credits = CREDITS;
  protected readonly panels = inject(PanelService);
  protected readonly open = computed(() => this.panels.open() === 'about');

  @HostListener('window:keydown.escape', ['$event'])
  protected onEscape(event: Event): void {
    if (!this.open()) return;
    this.panels.close('about');
    event.preventDefault();
  }
}
