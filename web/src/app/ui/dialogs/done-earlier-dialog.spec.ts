import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA } from '@angular/material/dialog';
import { DoneEarlierCandidates } from '../../core/domain/models';
import { BadgerScenario, MINUTE } from '../../core/testing/badger-scenario';
import { I18n } from '../../core/i18n/i18n.service';
import { stringsOf } from '../../core/i18n/strings';
import { DoneEarlierDialog } from './done-earlier-dialog';

describe('done earlier selection', () => {
  it('preserves checks while editing time and never submits hidden items', async () => {
    const badger = new BadgerScenario();
    const start = badger.clock.now();
    const early = await badger.whenTaskCreated('early', start + MINUTE);
    const late = await badger.whenTaskCreated('late', start + 10 * MINUTE);
    badger.whenTimeAdvancesMinutes(60);
    const candidates = await badger.repository.doneEarlierCandidates(start + 30 * MINUTE);
    TestBed.configureTestingModule({
      providers: [
        { provide: I18n, useValue: { strings: signal(stringsOf('en')) } },
        {
          provide: MAT_DIALOG_DATA,
          useValue: {
            atMillis: start + 30 * MINUTE,
            candidates,
            use24Hour: true,
            loadCandidates: (at: number) => badger.repository.doneEarlierCandidates(at),
          },
        },
      ],
    });
    const dialog = TestBed.runInInjectionContext(() => new DoneEarlierDialog());
    dialog.toggle(dialog.openPicked, early.id);
    dialog.toggle(dialog.openPicked, late.id);
    await dialog.changeMoment('2026-01-01T00:35:00Z');
    expect(dialog.result().atMillis).toBe(start + 35 * MINUTE);
    expect(dialog.count()).toBe(2);
    dialog.cutoffValue.set('2026-01-01T00:05:00Z');
    expect(dialog.result().openIds).toEqual([early.id]);
    expect(dialog.count()).toBe(1);
    dialog.cutoffValue.set('');
    expect(dialog.count()).toBe(2);
    await dialog.changeMoment('');
    expect(dialog.valid()).toBe(false);
  });

  it('ignores an older refresh that finishes after the newest edit', async () => {
    const pending: ((value: DoneEarlierCandidates) => void)[] = [];
    TestBed.configureTestingModule({
      providers: [
        { provide: I18n, useValue: { strings: signal(stringsOf('en')) } },
        {
          provide: MAT_DIALOG_DATA,
          useValue: {
            atMillis: 0,
            candidates: { open: [], completed: [] },
            use24Hour: true,
            loadCandidates: () =>
              new Promise<DoneEarlierCandidates>((resolve) => pending.push(resolve)),
          },
        },
      ],
    });
    const dialog = TestBed.runInInjectionContext(() => new DoneEarlierDialog());
    const first = dialog.changeMoment('2026-01-01T00:30:00Z');
    const second = dialog.changeMoment('2026-01-01T00:35:00Z');
    expect(dialog.loading()).toBe(true);
    pending[1]({ open: [], completed: [] });
    await second;
    pending[0]({ open: [], completed: [] });
    await first;
    expect(dialog.result().atMillis).toBe(Date.parse('2026-01-01T00:35:00Z'));
    expect(dialog.loading()).toBe(false);
  });
});
