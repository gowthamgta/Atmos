import { TestBed } from '@angular/core/testing';
import { SwUpdate } from '@angular/service-worker';
import { Subject } from 'rxjs';
import { afterEach, expect, it, vi } from 'vitest';
import { AppUpdateService } from './app-update.service';

afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
});

it('checks on resume, coalesces quick reconnects and stops on teardown', async () => {
  const checkForUpdate = vi.fn().mockResolvedValue(false);
  const versionUpdates = new Subject();
  TestBed.configureTestingModule({
    providers: [{ provide: SwUpdate, useValue: { isEnabled: true, versionUpdates, checkForUpdate } }],
  });
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const now = vi.spyOn(performance, 'now').mockReturnValue(100_000);
  TestBed.inject(AppUpdateService).start();
  document.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  window.dispatchEvent(new Event('online'));
  expect(checkForUpdate).toHaveBeenCalledTimes(1);
  now.mockReturnValue(170_000);
  window.dispatchEvent(new Event('online'));
  expect(checkForUpdate).toHaveBeenCalledTimes(2);
  TestBed.resetTestingModule();
  expect(versionUpdates.observed).toBe(false);
});
