import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MAT_DIALOG_DATA, MatDialogModule } from '@angular/material/dialog';
import { formatDateTime } from '../../core/domain/format';
import { DoneEarlierCandidates, openStartedBefore } from '../../core/domain/models';
import { I18n } from '../../core/i18n/i18n.service';

export interface DoneEarlierData {
  readonly atMillis: number;
  readonly candidates: DoneEarlierCandidates;
  readonly use24Hour: boolean;
  readonly loadCandidates: (atMillis: number) => Promise<DoneEarlierCandidates>;
}

/** The edited moment and the visible ticked ids. */
export type DoneEarlierResult = {
  readonly atMillis: number;
  readonly openIds: string[];
  readonly completedIds: string[];
};

/**
 * Second step of "mark done earlier": with the moment picked, tick everything
 * that was done at it. Open tasks get completed there; completions already
 * recorded get moved there — the Done tapped this morning for last night's work.
 * Nothing starts ticked, since a stray confirm would close tasks still owed.
 */
@Component({
  selector: 'app-done-earlier-dialog',
  imports: [
    FormsModule,
    MatFormFieldModule,
    MatInputModule,
    MatButtonModule,
    MatCheckboxModule,
    MatDialogModule,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2 mat-dialog-title>{{ s().doneEarlierAt(format(atMillis())) }}</h2>
    <mat-dialog-content>
      <mat-form-field appearance="outline" class="field">
        <mat-label>{{ s().completionTime }}</mat-label>
        <input
          matInput
          type="datetime-local"
          [ngModel]="momentValue()"
          (ngModelChange)="changeMoment($event)"
        />
      </mat-form-field>
      <mat-form-field appearance="outline" class="field">
        <mat-label>{{ s().remindersStartedBefore }}</mat-label>
        <input
          matInput
          type="datetime-local"
          [attr.aria-description]="s().anyStartTime"
          [ngModel]="cutoffValue()"
          (ngModelChange)="cutoffValue.set($event)"
        />
        <mat-hint>{{ s().remindersStartedBeforeHint }}</mat-hint>
      </mat-form-field>
      @if (visibleOpen().length === 0 && candidates().completed.length === 0) {
        <p>{{ s().nothingToMark }}</p>
      }
      @if (visibleOpen().length > 0) {
        <h3 class="section">{{ s().doneEarlierOpen }}</h3>
        @for (task of visibleOpen(); track task.id) {
          <mat-checkbox
            class="row"
            [checked]="openPicked().has(task.id)"
            (change)="toggle(openPicked, task.id)"
          >
            {{ task.title }}
          </mat-checkbox>
        }
      }
      @if (candidates().completed.length > 0) {
        <h3 class="section">{{ s().doneEarlierAlreadyDone }}</h3>
        @for (done of candidates().completed; track done.id) {
          <mat-checkbox
            class="row"
            [checked]="completedPicked().has(done.id)"
            (change)="toggle(completedPicked, done.id)"
          >
            {{ done.title }}
            <span class="supporting">{{ s().doneAtTime(format(done.completedAtMillis)) }}</span>
          </mat-checkbox>
        }
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button matButton mat-dialog-close>{{ s().cancel }}</button>
      <button
        matButton="filled"
        [disabled]="count() === 0 || loading() || !valid()"
        [mat-dialog-close]="result()"
      >
        {{ s().markNDone(count()) }}
      </button>
    </mat-dialog-actions>
  `,
  styles: `
    .field {
      display: block;
      margin-bottom: 16px;
    }
    .section {
      margin: 16px 0 4px;
      font: var(--mat-sys-title-small);
      color: var(--mat-sys-on-surface-variant);
    }
    .row {
      display: block;
    }
    .supporting {
      display: block;
      font: var(--mat-sys-body-small);
      color: var(--mat-sys-on-surface-variant);
    }
  `,
})
export class DoneEarlierDialog {
  readonly s = inject(I18n).strings;
  readonly data = inject<DoneEarlierData>(MAT_DIALOG_DATA);

  readonly atMillis = signal(this.data.atMillis);
  readonly momentValue = signal(localDateTime(this.data.atMillis));
  readonly cutoffValue = signal('');
  readonly candidates = signal(this.data.candidates);
  readonly loading = signal(false);
  readonly valid = computed(
    () =>
      Number.isFinite(Date.parse(this.momentValue())) &&
      (!this.cutoffValue() || Number.isFinite(Date.parse(this.cutoffValue()))),
  );
  readonly visibleOpen = computed(() =>
    openStartedBefore(
      this.candidates(),
      this.cutoffValue() ? Date.parse(this.cutoffValue()) : null,
    ),
  );
  readonly openPicked = signal<ReadonlySet<string>>(new Set());
  readonly completedPicked = signal<ReadonlySet<string>>(new Set());
  readonly result = computed<DoneEarlierResult>(() => ({
    atMillis: this.atMillis(),
    openIds: this.visibleOpen()
      .filter((task) => this.openPicked().has(task.id))
      .map((task) => task.id),
    completedIds: this.candidates()
      .completed.filter((task) => this.completedPicked().has(task.id))
      .map((task) => task.id),
  }));
  readonly count = computed(() => this.result().openIds.length + this.result().completedIds.length);
  private request = 0;

  async changeMoment(value: string): Promise<void> {
    this.momentValue.set(value);
    const request = ++this.request;
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return;
    this.loading.set(true);
    try {
      const candidates = await this.data.loadCandidates(at);
      if (request !== this.request) return;
      this.atMillis.set(at);
      this.candidates.set(candidates);
      this.loading.set(false);
    } catch {
      // Keep confirmation disabled until a subsequent refresh succeeds.
      if (request === this.request) this.loading.set(true);
    }
  }

  format(millis: number): string {
    return formatDateTime(millis, this.data.use24Hour, undefined, this.s());
  }

  toggle(picked: ReturnType<typeof signal<ReadonlySet<string>>>, id: string): void {
    const next = new Set(picked());
    if (!next.delete(id)) next.add(id);
    picked.set(next);
  }
}

function localDateTime(millis: number): string {
  const date = new Date(millis);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
