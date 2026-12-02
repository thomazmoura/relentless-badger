import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { environment } from '../../environments/environment';
import { BadgerService } from './badger.service';
import { GoogleAuthService } from './auth/google-auth.service';
import { buildMonthEntries, CalendarEntry } from './domain/calendar-entries';
import { friendlyMessage } from './domain/errors';
import { rank } from './domain/fuzzy';
import { LanguagePreference } from './domain/language';
import { MultipleRings } from './domain/multiple-rings';
import { I18n } from './i18n/i18n.service';
import { NotificationSound } from './domain/notification-sound';
import {
  BatchConclusion,
  CompletedTask,
  ConcludedTask,
  DoneEarlierCandidates,
  isSignedIn,
  OpenTask,
  Recurrence,
  SettingsDto,
} from './domain/models';
import {
  atDay,
  dateAt,
  dateKey,
  LocalDate,
  plusDays,
  plusMonths,
  sameYearMonth,
  startOfDay,
  systemZone,
  YearMonth,
  yearMonthOf,
} from './domain/time';
import { BadgerStoreService } from './store.service';

/** How often the task list recomputes countdowns and re-partitions itself. */
const TICK_MILLIS = 15_000;

/**
 * Everything the screens read and every action they can take — the port of
 * AppViewModel. One instance for the whole app, so state survives moving
 * between tabs and in and out of Settings.
 */
@Injectable({ providedIn: 'root' })
export class AppState {
  private readonly badger = inject(BadgerService);
  private readonly storeService = inject(BadgerStoreService);
  private readonly google = inject(GoogleAuthService);
  private readonly i18n = inject(I18n);

  private readonly repository = this.badger.repository;
  readonly zone = systemZone();

  // --- session and tasks ---------------------------------------------------

  readonly session = this.badger.session.session;
  readonly signedIn = computed(() => isSignedIn(this.session()));
  readonly openTasks = this.repository.openTasks();
  readonly syncing = this.badger.sync.syncing;
  readonly notificationPermission = this.badger.reminders.permission;

  /** Ticks so "next nag in 3 min" stays true without a manual refresh. */
  readonly nowMillis = signal(Date.now());

  readonly busy = signal(false);
  readonly errorMessage = signal<string | null>(null);

  /**
   * Bumped whenever the user acts on a task. Open tasks are sorted by next fire
   * time, so acting on one usually moves it — and the list would otherwise stay
   * anchored on the moved row, hiding whatever is about to fire next. Deliberately
   * not bumped by ticks or syncs: a background reorder must not move the viewport
   * out from under someone who is reading.
   */
  readonly taskListResetToken = signal(0);

  /** No Google client id in this build means only the dev bypass can sign in. */
  readonly devLoginAvailable = this.google.devLoginAvailable;
  readonly configuredBaseUrl = environment.apiBaseUrl;

  // --- quick add -----------------------------------------------------------

  readonly quickAddText = signal('');
  readonly quickAddFirstWarningAtMillis = signal<number | null>(null);
  readonly quickAddRecurrence = signal<Recurrence | null>(null);
  readonly titleHistory = signal<string[]>([]);
  /** Title just removed from suggestions, awaiting its undo snackbar. */
  readonly dismissedSuggestion = signal<string | null>(null);
  /** Task just concluded, awaiting its undo snackbar. */
  readonly concludedTask = signal<ConcludedTask | null>(null);

  /** Several things just marked done at one earlier moment, awaiting their undo snackbar. */
  readonly batchConclusion = signal<BatchConclusion | null>(null);

  readonly suggestions = computed(() => {
    const query = this.quickAddText();
    if (query.trim() === '') return [];
    return rank(query, this.titleHistory()).filter(
      (title) => title.toLowerCase() !== query.toLowerCase(),
    );
  });

  // --- dialogs -------------------------------------------------------------

  readonly editingTask = signal<OpenTask | null>(null);
  readonly waitPickerTask = signal<OpenTask | null>(null);
  readonly exactWaitTask = signal<OpenTask | null>(null);

  // --- calendar ------------------------------------------------------------

  readonly calendarMonth = signal<YearMonth>(yearMonthOf(Date.now(), this.zone));
  readonly selectedCalendarDate = signal<LocalDate>(dateAt(Date.now(), this.zone));
  /** Cancelled tasks are history, but not achievements — opt in to see them. */
  readonly showCancelledInCalendar = signal(
    this.storeService.store.currentUi().showCancelledInCalendar,
  );

  private readonly monthStart = computed(() =>
    startOfDay(atDay(this.calendarMonth(), 1), this.zone),
  );
  private readonly monthEnd = computed(() =>
    startOfDay(atDay(plusMonths(this.calendarMonth(), 1), 1), this.zone),
  );
  readonly completedInMonth: () => CompletedTask[] = this.repository.observeCompletedBetween(
    this.monthStart,
    this.monthEnd,
  );

  readonly calendarEntries = computed(() =>
    buildMonthEntries(
      this.openTasks(),
      this.completedInMonth(),
      this.calendarMonth(),
      this.zone,
      this.showCancelledInCalendar(),
    ),
  );

  readonly selectedDayEntries = computed<CalendarEntry[]>(
    () => this.calendarEntries().get(dateKey(this.selectedCalendarDate())) ?? [],
  );

  // --- day overview --------------------------------------------------------

  /**
   * The day the overview shows, null while the Today report has it — that one
   * follows the clock, so it rolls over at midnight on its own.
   */
  readonly overviewDate = signal<LocalDate | null>(null);

  /** The local date right now, re-derived each tick so it rolls over at midnight. */
  readonly today = computed(() => dateAt(this.nowMillis(), this.zone));

  private readonly shownOverviewDate = computed(() => this.overviewDate() ?? this.today());
  private readonly overviewDayStart = computed(() =>
    startOfDay(this.shownOverviewDate(), this.zone),
  );
  private readonly overviewDayEnd = computed(() =>
    startOfDay(plusDays(this.shownOverviewDate(), 1), this.zone),
  );

  /**
   * Completions on the day the overview shows, for its optional "Done"
   * section. Scoped to the one day rather than reusing completedInMonth: the
   * Today report's day need not fall in the month the calendar is showing.
   */
  readonly completedOnOverviewDay: () => CompletedTask[] = this.repository.observeCompletedBetween(
    this.overviewDayStart,
    this.overviewDayEnd,
  );

  constructor() {
    const ticker = setInterval(() => this.nowMillis.set(Date.now()), TICK_MILLIS);
    inject(DestroyRef).onDestroy(() => clearInterval(ticker));
    void this.badger.start();
    void this.loadTitles();
  }

  // --- actions -------------------------------------------------------------

  async signInWithGoogle(buttonHost: HTMLElement, baseUrl: string): Promise<void> {
    await this.signIn(baseUrl, () =>
      this.google.renderButton(buttonHost, this.i18n.strings().locale),
    );
  }

  async signInAsDev(baseUrl: string): Promise<void> {
    await this.signIn(baseUrl, async () => 'dev-token');
  }

  private async signIn(baseUrl: string, idToken: () => Promise<string>): Promise<void> {
    if (baseUrl.trim() === '') {
      this.errorMessage.set(this.i18n.strings().enterServerUrl);
      return;
    }
    await this.runBusy(async () => {
      await this.badger.session.saveBaseUrl(baseUrl);
      const response = await this.badger.api.login({ idToken: await idToken() });
      await this.badger.session.saveLogin(response.token, response.email, response.settings);
      await this.refresh(true);
      // Reminders are the whole point of the app; ask as soon as there is a
      // gesture-adjacent moment to ask in.
      if (this.notificationPermission() === 'default') {
        await this.badger.reminders.requestPermission();
      }
    });
  }

  /** Pull from the server. Connectivity errors only surface when asked for. */
  async refresh(interactive = false): Promise<void> {
    if (!this.signedIn()) return;
    try {
      await this.badger.sync.flush();
    } catch (error) {
      if (interactive) this.errorMessage.set(friendlyMessage(error, this.i18n.strings()));
    }
    await this.loadTitles();
  }

  async addTask(title = this.quickAddText()): Promise<void> {
    const trimmed = title.trim();
    if (trimmed === '') return;
    const firstWarning = this.quickAddFirstWarningAtMillis();
    const recurrence = this.quickAddRecurrence();
    // Cleared before the await so a second tap can't create the task twice.
    this.quickAddText.set('');
    this.quickAddFirstWarningAtMillis.set(null);
    this.quickAddRecurrence.set(null);
    await this.runBusy(async () => {
      if (recurrence !== null && firstWarning === null) {
        throw new Error(this.i18n.strings().pickStartForRepeating);
      }
      await this.repository.addTask(trimmed, firstWarning, recurrence);
      await this.loadTitles();
    });
  }

  async dismissSuggestion(title: string): Promise<void> {
    await this.repository.dismissTitle(title);
    await this.loadTitles();
    this.dismissedSuggestion.set(title);
  }

  async undoDismissSuggestion(title: string): Promise<void> {
    await this.repository.restoreTitle(title);
    await this.loadTitles();
  }

  /** `atMillis` closes the task as done at an earlier moment; undefined means now. */
  async completeTask(id: string, atMillis?: number): Promise<void> {
    await this.runBusy(async () => {
      this.concludedTask.set(await this.repository.completeTask(id, atMillis));
    });
    this.resetTaskList();
  }

  async cancelTask(id: string): Promise<void> {
    await this.runBusy(async () => {
      this.concludedTask.set(await this.repository.cancelTask(id));
    });
    this.resetTaskList();
  }

  /**
   * Concluding from a notification has no screen to offer the undo on, so it
   * takes the plain path — the Android receiver does the same.
   */
  async completeTaskFromReminder(id: string): Promise<void> {
    await this.runBusy(async () => {
      await this.repository.completeTask(id);
    });
    this.resetTaskList();
  }

  doneEarlierCandidates(atMillis: number): Promise<DoneEarlierCandidates> {
    return this.repository.doneEarlierCandidates(atMillis);
  }

  async markDoneEarlier(
    atMillis: number,
    openIds: readonly string[],
    completedIds: readonly string[],
  ): Promise<void> {
    await this.runBusy(async () => {
      this.batchConclusion.set(
        await this.repository.completeTasksAt(atMillis, openIds, completedIds),
      );
    });
    this.resetTaskList();
  }

  async undoBatchConclusion(batch: BatchConclusion): Promise<void> {
    await this.runBusy(() => this.repository.undoBatchConclusion(batch));
    this.resetTaskList();
  }

  async undoConclusion(concluded: ConcludedTask): Promise<void> {
    await this.runBusy(() => this.repository.undoConclusion(concluded));
    this.resetTaskList();
  }

  beginEditSchedule(task: OpenTask): void {
    this.editingTask.set(task);
  }

  async saveSchedule(
    id: string,
    firstWarningAtMillis: number | null,
    repeatIntervalMinutes: number,
    recurrence: Recurrence | null,
  ): Promise<void> {
    this.editingTask.set(null);
    await this.runBusy(() =>
      this.repository.editSchedule(id, firstWarningAtMillis, repeatIntervalMinutes, recurrence),
    );
    this.resetTaskList();
  }

  /** Opened from a reminder's body tap; silently no-ops if the task is gone. */
  async openWaitPicker(id: string): Promise<void> {
    const task = await this.repository.openTask(id);
    if (task) this.waitPickerTask.set(task);
  }

  /** Starts a scheduled task nagging now, moving its series on to the next date. */
  async advanceTask(id: string): Promise<void> {
    await this.runBusy(() => this.repository.advanceTask(id));
    this.resetTaskList();
  }

  async snoozeTask(id: string, minutes: number): Promise<void> {
    this.waitPickerTask.set(null);
    await this.runBusy(() => this.repository.snoozeTask(id, minutes));
    this.resetTaskList();
  }

  async snoozeFor(id: string, durationMillis: number): Promise<void> {
    this.waitPickerTask.set(null);
    await this.runBusy(() => this.repository.snoozeFor(id, durationMillis));
    this.resetTaskList();
  }

  async snoozeUntil(id: string, atMillis: number): Promise<void> {
    this.waitPickerTask.set(null);
    this.exactWaitTask.set(null);
    await this.runBusy(() => this.repository.snoozeUntil(id, atMillis));
    this.resetTaskList();
  }

  /**
   * Commits everything the Settings page holds in one go, whether from its
   * Apply button or from leaving the page. Sound and language stay in this
   * browser; the rest syncs. Resolves false when saving failed and the error is
   * showing.
   */
  async saveSettings(
    settings: SettingsDto,
    sound: NotificationSound,
    language: LanguagePreference,
    multipleRings: MultipleRings,
  ): Promise<boolean> {
    let saved = false;
    await this.runBusy(async () => {
      await this.repository.updateSettings(settings);
      await this.repository.updateNotificationSound(sound);
      await this.repository.updateLanguage(language);
      await this.repository.updateMultipleRings(multipleRings);
      saved = true;
    });
    return saved;
  }

  async changeServerUrl(url: string): Promise<void> {
    await this.runBusy(() => this.repository.changeServer(url));
  }

  async signOut(): Promise<void> {
    await this.runBusy(async () => {
      await this.repository.signOut();
      await this.badger.session.clear();
      this.quickAddText.set('');
      this.quickAddFirstWarningAtMillis.set(null);
      this.quickAddRecurrence.set(null);
      this.editingTask.set(null);
      this.titleHistory.set([]);
    });
  }

  showCalendarMonth(month: YearMonth): void {
    this.calendarMonth.set(month);
    // Landing on the current month should select today, not the 1st.
    const today = dateAt(Date.now(), this.zone);
    this.selectedCalendarDate.set(
      sameYearMonth(month, yearMonthOf(Date.now(), this.zone)) ? today : atDay(month, 1),
    );
  }

  toggleShowCancelled(show: boolean): void {
    this.showCancelledInCalendar.set(show);
    this.storeService.store.patchUi({ showCancelledInCalendar: show });
  }

  async requestNotificationPermission(): Promise<void> {
    await this.badger.reminders.requestPermission();
  }

  async showTestNotification(): Promise<void> {
    await this.repository.showTestNotification();
  }

  private resetTaskList(): void {
    this.taskListResetToken.update((token) => token + 1);
  }

  private async loadTitles(): Promise<void> {
    this.titleHistory.set(await this.repository.titles());
  }

  private async runBusy(block: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    try {
      await block();
    } catch (error) {
      this.errorMessage.set(friendlyMessage(error, this.i18n.strings()));
    } finally {
      this.busy.set(false);
    }
  }
}
