import { DestroyRef, Injectable, inject } from '@angular/core';
import { SwUpdate } from '@angular/service-worker';

/** A new release found this soon after the page opened is put in place at once: the viewer has hardly started, and would otherwise use the old one. */
const JUST_OPENED_MS = 15_000;

/**
 * Puts a new release of the app in place without getting in the way: the service worker downloads it in the background. Found in the first
 * seconds after the page opened (the usual case: the worker serves the release it has, then finds the new one), the page reloads into it at
 * once; later, the next time the page is out of sight (another app or tab in front), never while it is being looked at.
 */
@Injectable({ providedIn: 'root' })
export class AppUpdateService {
  private readonly updates = inject(SwUpdate);

  private readonly destroy = inject(DestroyRef);

  start(): void {
    if (!this.updates.isEnabled) return;
    let ready = false;
    let reloading = false;
    let checking = false;
    let lastCheck = -Infinity;
    const reload = () => {
      if (!ready || reloading || !navigator.onLine) return;
      reloading = true;
      // A fresh navigation picks up the prepared version, including its lazy chunks.
      location.reload();
    };
    const check = async () => {
      if (checking || ready || !navigator.onLine || performance.now() - lastCheck < 60_000) return;
      checking = true;
      lastCheck = performance.now();
      try {
        await this.updates.checkForUpdate();
      } catch {
        lastCheck = -Infinity; // Allow a retry when connectivity returns.
      } finally {
        checking = false;
      }
    };
    const subscription = this.updates.versionUpdates.subscribe(event => {
      if (event.type !== 'VERSION_READY') return;
      ready = true;
      if (performance.now() < JUST_OPENED_MS || document.hidden) reload();
    });
    // Android may suspend timers in the background. Check on return, without
    // interrupting the current forecast if a new release finishes downloading.
    const onVisibility = () => {
      if (document.hidden) reload();
      else void check();
    };
    const onOnline = () => {
      if (document.hidden && ready) reload();
      else void check();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    const timer = setInterval(check, 6 * 3_600_000);
    this.destroy.onDestroy(() => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      subscription.unsubscribe();
    });
  }
}
