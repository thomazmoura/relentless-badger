import { Signal } from '@angular/core';
import { ApiError, InvalidServerUrlError, NetworkError } from '../domain/errors';
import {
  deviceLanguageTag,
  Language,
  LanguagePreference,
  parseLanguagePreference,
  resolveLanguage,
} from '../domain/language';
import { MultipleRings, ringsFor } from '../domain/multiple-rings';
import {
  BatchConclusion,
  CompletedTask,
  ConcludedTask,
  defaultWaitMinutes,
  DONE_EARLIER_WINDOW_MILLIS,
  DoneEarlierCandidates,
  OpenTask,
  Recurrence,
  Session,
  SettingsDto,
  taskRecurrence,
} from '../domain/models';
import { NotificationSound, parseNotificationSound } from '../domain/notification-sound';
import { computeNextFire, computeNextOccurrence, MINUTE_MILLIS } from '../domain/schedule';
import { parseIsoInstant, toIsoInstant } from '../domain/time';
import { nameUuidFromBytes, randomUuid } from '../domain/uuid';
import { ReminderScheduler } from '../notify/reminder-scheduler';
import { SyncScheduler } from '../sync/sync-scheduler';
import { ApiProvider, TaskDto } from './api';
import { Clock, SYSTEM_CLOCK } from './clock';
import { SettingsStore } from './session-store';
import { CompletedTaskStore, OpenTaskStore, TitleStore } from './task-store';

/**
 * All business logic runs against the local database; the network is only
 * touched inside [sync]. Every mutation commits locally, flags what still needs
 * to reach the API (pendingCreate / pendingDone / settings-dirty) and asks the
 * [SyncScheduler] for a push — so the app is fully usable offline.
 */
export class TaskRepository {
  constructor(
    private readonly apiClient: ApiProvider,
    private readonly dao: OpenTaskStore,
    private readonly titleDao: TitleStore,
    private readonly completedDao: CompletedTaskStore,
    private readonly scheduler: ReminderScheduler,
    private readonly settings: SettingsStore,
    private readonly syncScheduler: SyncScheduler,
    private readonly timeSource: Clock = SYSTEM_CLOCK,
    // Read per call: the browser language can change while the app lives, and
    // a reminder should follow a "device default" choice to the new one.
    private readonly deviceLanguage: () => string = deviceLanguageTag,
  ) {}

  /** The language session asks for, resolving "device default" against the browser now. */
  languageOf(session: Session): Language {
    return resolveLanguage(parseLanguagePreference(session.language), this.deviceLanguage());
  }

  openTasks(): Signal<OpenTask[]> {
    return this.dao.observeActive();
  }

  async openTask(id: string): Promise<OpenTask | null> {
    const task = await this.dao.getById(id);
    return task && !task.pendingDone ? task : null;
  }

  async completedTasksBetween(fromMillis: number, toMillis: number): Promise<CompletedTask[]> {
    return this.completedDao.between(fromMillis, toMillis);
  }

  /** Live version of the above, for the calendar's month window. */
  observeCompletedBetween(
    fromMillis: Signal<number>,
    toMillis: Signal<number>,
  ): Signal<CompletedTask[]> {
    return this.completedDao.observeBetween(fromMillis, toMillis);
  }

  /**
   * Creates the task locally and schedules its first reminder immediately. The
   * id is minted here so a later push (and any retry of it) is idempotent; the
   * row stays flagged pendingCreate until acknowledged. A [recurrence] requires
   * [firstWarningAtMillis]: that time is the first occurrence and anchors the
   * series' cadence and time-of-day.
   */
  async addTask(
    title: string,
    firstWarningAtMillis: number | null = null,
    recurrence: Recurrence | null = null,
  ): Promise<OpenTask> {
    if (recurrence !== null && firstWarningAtMillis === null) {
      throw new Error('a recurring task needs a first occurrence time');
    }
    const now = this.timeSource.now();
    const session = await this.settings.current();
    const id = randomUuid();
    const entity: OpenTask = {
      id,
      title,
      createdAtMillis: now,
      initialDelayMinutes: session.initialDelayMinutes,
      repeatIntervalMinutes: session.repeatIntervalMinutes,
      firstWarningAtMillis,
      nextFireAtMillis: computeNextFire(
        now,
        session.initialDelayMinutes,
        session.repeatIntervalMinutes,
        now,
        firstWarningAtMillis,
      ),
      recurEveryN: recurrence?.everyN ?? null,
      recurUnit: recurrence?.unit ?? null,
      recurDaysOfWeek: recurrence?.unit === 'weeks' ? recurrence.daysOfWeek : null,
      seriesId: recurrence ? id : null,
      pendingDone: false,
      pendingCreate: true,
      pendingUpdate: false,
      pendingReopen: false,
      pendingDelete: false,
      snoozeCount: 0,
    };
    await this.dao.upsert(entity);
    this.scheduler.schedule(entity);
    await this.titleDao.recordUse(title, now);
    this.syncScheduler.requestSync();
    return entity;
  }

  /**
   * Marks the task done locally, so the nagging stops immediately even offline.
   * The row stays flagged pendingDone until a sync pushes it. Completing a
   * recurring task spawns the next occurrence as a fresh pendingCreate row, so
   * recurrence works offline too.
   *
   * `atMillis` backdates the completion for a task that was really done earlier;
   * undefined stamps it now.
   */
  async completeTask(id: string, atMillis?: number): Promise<ConcludedTask | null> {
    return await this.closeTask(id, false, atMillis);
  }

  /**
   * Closes the task without doing it: same effect as [completeTask] — nagging
   * stops, the record is kept, a recurring occurrence still spawns the next one
   * — but flagged so reports can leave it out.
   */
  async cancelTask(id: string): Promise<ConcludedTask | null> {
    return await this.closeTask(id, true);
  }

  /**
   * What can be marked done at `atMillis`: open tasks that already existed then
   * and are nagging now — a scheduled one isn't owed yet, so ticking it would
   * only close it early — and completions within [DONE_EARLIER_WINDOW_MILLIS]
   * of it that could be moved there. Cancelled ones are left out — they were
   * closed as not done, and moving them would not make them done.
   */
  async doneEarlierCandidates(atMillis: number): Promise<DoneEarlierCandidates> {
    const now = this.timeSource.now();
    const at = Math.min(atMillis, now);
    return {
      open: (await this.dao.getActive()).filter(
        (task) => task.createdAtMillis <= at && (task.firstWarningAtMillis ?? 0) <= now,
      ),
      completed: (
        await this.completedDao.between(
          at - DONE_EARLIER_WINDOW_MILLIS,
          Math.min(at + DONE_EARLIER_WINDOW_MILLIS, now + 1),
        )
      ).filter((row) => !row.cancelled),
    };
  }

  /**
   * Marks several things done at one earlier moment: each open task in
   * `openIds` is completed there exactly as [completeTask] would, and each
   * completion in `completedIds` is moved there.
   */
  async completeTasksAt(
    atMillis: number,
    openIds: readonly string[],
    completedIds: readonly string[],
  ): Promise<BatchConclusion> {
    const concluded: ConcludedTask[] = [];
    for (const id of openIds) {
      const result = await this.closeTask(id, false, atMillis);
      if (result) concluded.push(result);
    }
    const retimed: CompletedTask[] = [];
    for (const id of completedIds) {
      const previous = await this.retimeCompletion(id, atMillis);
      if (previous) retimed.push(previous);
    }
    return { concluded, retimed };
  }

  /** Reverses [completeTasksAt]: tasks reopen, moved completions go back. */
  async undoBatchConclusion(batch: BatchConclusion): Promise<void> {
    for (const concluded of batch.concluded) await this.undoConclusion(concluded);
    for (const previous of batch.retimed) {
      await this.retimeCompletion(previous.id, previous.completedAtMillis);
    }
  }

  /**
   * Moves a completion to `atMillis` — the user tapped Done late. Returns the
   * row as it was, for undo, or null when there is no such completion.
   *
   * Flagged even when the completion itself hasn't been pushed yet: that push
   * would carry the new moment anyway, but if an earlier push landed with only
   * its response lost, the server's idempotent complete would keep the old one
   * — the follow-up retime is what repairs it.
   */
  async retimeCompletion(id: string, atMillis: number): Promise<CompletedTask | null> {
    const previous = await this.completedDao.getById(id);
    if (!previous) return null;
    await this.completedDao.upsert({
      ...previous,
      completedAtMillis: Math.min(atMillis, this.timeSource.now()),
      pendingRetime: true,
    });
    this.syncScheduler.requestSync();
    return previous;
  }

  /**
   * Reverses a conclusion made here: the task comes back exactly as
   * `ConcludedTask` snapshotted it, its completion record is dropped, and any
   * occurrence the conclusion spawned is revoked.
   *
   * The snapshot is what makes this work after the completion was already
   * pushed — that flush deletes the open row, and the cached completion keeps
   * only the title and the moment, not the schedule. pendingReopen then carries
   * the reversal to the server, which still believes the task closed.
   */
  async undoConclusion(concluded: ConcludedTask): Promise<void> {
    if (concluded.spawnedId !== null) {
      await this.revokeSpawnedOccurrence(concluded.spawnedId);
    }
    await this.completedDao.delete(concluded.task.id);
    const now = this.timeSource.now();
    const restored: OpenTask = {
      ...concluded.task,
      pendingDone: false,
      pendingDelete: false,
      // A fire time still ahead is a wait the user set before concluding and
      // should survive the undo; only one the clock has run past needs the next
      // slot, or the task would nag the instant it returns.
      nextFireAtMillis:
        concluded.task.nextFireAtMillis > now
          ? concluded.task.nextFireAtMillis
          : computeNextFire(
              concluded.task.createdAtMillis,
              concluded.task.initialDelayMinutes,
              concluded.task.repeatIntervalMinutes,
              now,
              concluded.task.firstWarningAtMillis,
            ),
      // Set even when the completion still looks unpushed: the push may have
      // reached the server with only the response lost, and a reopen the server
      // has nothing to undo is a harmless no-op.
      pendingReopen: true,
    };
    await this.dao.upsert(restored);
    this.scheduler.schedule(restored);
    this.syncScheduler.requestSync();
  }

  /**
   * Takes back the occurrence a conclusion spawned. One the user has since acted
   * on is left alone: an extra occurrence is a smaller surprise than silently
   * destroying work done after the conclusion being undone.
   */
  private async revokeSpawnedOccurrence(id: string): Promise<void> {
    const spawn = await this.dao.getById(id);
    if (spawn === null) return;
    if (spawn.pendingDone || spawn.pendingUpdate) return;
    this.scheduler.cancel(id);
    if (spawn.pendingCreate) {
      // The server never heard about it, so it can just go.
      await this.dao.delete(id);
    } else {
      // Hidden from the list right away; the server copy dies on the next sync,
      // so an undo made offline still takes it back.
      await this.dao.upsert({ ...spawn, pendingDelete: true });
    }
  }

  private async closeTask(
    id: string,
    cancelled: boolean,
    atMillis?: number,
  ): Promise<ConcludedTask | null> {
    const task = await this.dao.getById(id);
    if (task === null) return null;
    const now = this.timeSource.now();
    // Clamped to the task's own lifetime, so no picker — however stale — can
    // claim the task was done before it existed or in the future.
    const completedAtMillis =
      atMillis === undefined ? now : Math.min(Math.max(atMillis, task.createdAtMillis), now);
    // Cached before the open row is flagged (and eventually deleted by the sync
    // flush), so the calendar's history survives the completion. It is also what
    // carries `cancelled` until the push happens.
    await this.completedDao.upsert({
      id: task.id,
      title: task.title,
      completedAtMillis,
      seriesId: task.seriesId,
      cancelled,
    });
    // pendingReopen is deliberately left alone: closing a task whose undo never
    // reached the server has to push the reopen first, or the server's
    // idempotent complete would keep the conclusion being redone.
    await this.dao.markPendingDone(id);
    this.scheduler.cancel(id);
    // spawnNextOccurrence deliberately doesn't see `completedAtMillis`: the next
    // occurrence is anchored after the present moment, so backdating a late
    // completion doesn't spawn one that is already overdue and nagging.
    const recurrence = taskRecurrence(task);
    const spawnedId = recurrence !== null ? await this.spawnNextOccurrence(task, recurrence) : null;
    this.syncScheduler.requestSync();
    return { task, completedAtMillis, cancelled, spawnedId };
  }

  /**
   * The next occurrence's id is derived from the series and its fire time, so a
   * double-complete (or two devices completing the same occurrence) mints the
   * same id and dedupes locally and via the idempotent create.
   */
  private async spawnNextOccurrence(
    done: OpenTask,
    recurrence: Recurrence,
  ): Promise<string | null> {
    const anchor = done.firstWarningAtMillis ?? done.createdAtMillis;
    const nextAt = computeNextOccurrence(anchor, recurrence, this.timeSource.now());
    const seriesId = done.seriesId ?? done.id;
    const nextId = nameUuidFromBytes(`${seriesId}:${nextAt}`);
    // Null, not the id: this close didn't mint it, so an undo of this close has
    // no business taking it back.
    if ((await this.dao.getById(nextId)) !== null) return null;
    const next: OpenTask = {
      ...done,
      id: nextId,
      createdAtMillis: this.timeSource.now(),
      firstWarningAtMillis: nextAt,
      nextFireAtMillis: nextAt,
      seriesId,
      pendingCreate: true,
      pendingDone: false,
      pendingUpdate: false,
      // A new occurrence is a fresh start for dynamic rings.
      snoozeCount: 0,
    };
    await this.dao.upsert(next);
    this.scheduler.schedule(next);
    // No titleDao.recordUse: spawns shouldn't inflate suggestion ranks.
    return nextId;
  }

  /**
   * Rewrites the task's schedule: when it starts nagging, how often it re-nags,
   * and whether it recurs. Takes effect locally right away and stays flagged
   * pendingUpdate until a sync pushes it. Editing the start time of a recurring
   * task re-anchors the whole series.
   */
  async editSchedule(
    id: string,
    firstWarningAtMillis: number | null,
    repeatIntervalMinutes: number,
    recurrence: Recurrence | null,
  ): Promise<void> {
    if (repeatIntervalMinutes < 1) {
      throw new Error('repeat interval must be at least 1 minute');
    }
    if (recurrence !== null && firstWarningAtMillis === null) {
      throw new Error('a recurring task needs a first occurrence time');
    }
    const task = await this.dao.getById(id);
    if (task === null) return;
    const updated: OpenTask = {
      ...task,
      firstWarningAtMillis,
      repeatIntervalMinutes,
      recurEveryN: recurrence?.everyN ?? null,
      recurUnit: recurrence?.unit ?? null,
      recurDaysOfWeek: recurrence?.unit === 'weeks' ? recurrence.daysOfWeek : null,
      seriesId: recurrence ? (task.seriesId ?? task.id) : null,
      nextFireAtMillis: computeNextFire(
        task.createdAtMillis,
        task.initialDelayMinutes,
        repeatIntervalMinutes,
        this.timeSource.now(),
        firstWarningAtMillis,
      ),
      // Always flagged, even while pendingCreate: if a create response was lost,
      // the server already has the old values and a re-pushed create is ignored
      // idempotently — only the follow-up PUT repairs it.
      pendingUpdate: true,
    };
    await this.dao.upsert(updated);
    this.scheduler.schedule(updated);
    this.scheduler.dismissNotification(id);
    this.syncScheduler.requestSync();
  }

  /**
   * Pulls a not-yet-started occurrence to now, so it starts nagging straight
   * away — the mirror image of [snoozeTask]. The series is not re-anchored: the
   * next occurrence is spawned first, off this occurrence's own start time,
   * exactly as completing it would have, so a weekly task moves to next week
   * rather than to a week from today.
   *
   * The advanced row drops the recurrence rule, which now lives on the spawned
   * row — keeping it would spawn a second, conflicting occurrence when this one
   * is completed. Its seriesId stays, so the completion record still ties back
   * to the series.
   *
   * A task that is already nagging is left alone: there is nothing to advance,
   * and re-running it would spawn another occurrence.
   */
  async advanceTask(id: string): Promise<void> {
    const task = await this.dao.getById(id);
    if (task === null) return;
    const now = this.timeSource.now();
    if ((task.firstWarningAtMillis ?? 0) <= now) return;
    const recurrence = taskRecurrence(task);
    if (recurrence !== null) {
      await this.spawnNextOccurrence(task, recurrence);
    }
    const advanced: OpenTask = {
      ...task,
      firstWarningAtMillis: now,
      nextFireAtMillis: computeNextFire(
        task.createdAtMillis,
        task.initialDelayMinutes,
        task.repeatIntervalMinutes,
        now,
        now,
      ),
      recurEveryN: null,
      recurUnit: null,
      recurDaysOfWeek: null,
      pendingUpdate: true,
    };
    await this.dao.upsert(advanced);
    this.scheduler.schedule(advanced);
    this.syncScheduler.requestSync();
  }

  /**
   * Pushes the next nag out by [minutes] from now, reschedules the alarm and
   * clears the current reminder. Purely local: the new fire time lives in the
   * local database and is preserved across syncs, so the server never needs to
   * know.
   */
  async snoozeTask(id: string, minutes: number): Promise<void> {
    await this.snoozeFor(id, minutes * MINUTE_MILLIS);
  }

  /**
   * [snoozeTask] for a wait the user typed rather than picked, which may carry
   * seconds. Measured from the moment it commits, not from when the user started
   * typing.
   */
  async snoozeFor(id: string, durationMillis: number): Promise<void> {
    await this.snoozeUntil(id, this.timeSource.now() + durationMillis);
  }

  /**
   * Silences the task until an exact moment picked by the user, with the same
   * local-only semantics as [snoozeTask]: the task's own schedule (start time,
   * interval, recurrence) is untouched, so this defers the nag without
   * rewriting what the task actually is. A time in the past is ignored — it
   * would fire instantly and look like the snooze did nothing.
   *
   * Every snooze is counted, so dynamic multiple rings can grow louder the more
   * a task is put off.
   */
  async snoozeUntil(id: string, atMillis: number): Promise<void> {
    if (atMillis <= this.timeSource.now()) return;
    const task = await this.dao.getById(id);
    if (task === null) return;
    const next: OpenTask = {
      ...task,
      nextFireAtMillis: atMillis,
      snoozeCount: task.snoozeCount + 1,
    };
    await this.dao.upsert(next);
    this.scheduler.schedule(next);
    this.scheduler.dismissNotification(id);
  }

  /**
   * A reminder fired: show the nag and schedule the next repeat. The chain stops
   * once the task is completed (row removed or pendingDone).
   */
  async onReminderFired(id: string): Promise<void> {
    const task = await this.dao.getById(id);
    if (task === null || task.pendingDone) return;
    const session = await this.settings.current();
    this.scheduler.showReminder(
      task,
      session.waitMinutes[session.defaultWaitIndex] ?? session.waitMinutes[0],
      parseNotificationSound(session.notificationSound),
      this.languageOf(session),
      ringsFor(session.multipleRings, task.snoozeCount),
    );
    const next: OpenTask = {
      ...task,
      nextFireAtMillis: this.timeSource.now() + task.repeatIntervalMinutes * MINUTE_MILLIS,
    };
    await this.dao.upsert(next);
    this.scheduler.schedule(next);
  }

  /**
   * Posts the debug notification from Advanced settings.
   *
   * It is a delivery check, not a nag: nothing is armed, no task is touched and
   * no reminder is recorded as sent, so pressing it can never disturb the
   * schedule.
   */
  async showTestNotification(): Promise<void> {
    const session = await this.settings.current();
    this.scheduler.showTestNotification(
      defaultWaitMinutes(session),
      parseNotificationSound(session.notificationSound),
      this.languageOf(session),
      // As a task that was never snoozed: what a first nag rings like.
      ringsFor(session.multipleRings, 0),
    );
  }

  /**
   * Picks what nags sound like from the next one on. Local, like on Android:
   * never flagged dirty, never pushed, never touched by a pull.
   */
  async updateNotificationSound(sound: NotificationSound): Promise<void> {
    await this.settings.saveNotificationSound(sound);
  }

  /**
   * Switches the language the app and its reminders speak. Local like the
   * sound: never flagged dirty, never pushed, never touched by a pull.
   */
  async updateLanguage(language: LanguagePreference): Promise<void> {
    await this.settings.saveLanguage(language);
  }

  /**
   * Sets how many times each nag rings from the next one on. Local like the
   * sound: never flagged dirty, never pushed, never touched by a pull.
   */
  async updateMultipleRings(rings: MultipleRings): Promise<void> {
    await this.settings.saveMultipleRings(rings);
  }

  /**
   * Re-arms every open task's reminder after a restart. Fire times that passed
   * while the app was closed are nudged one minute out.
   */
  async reArmAlarms(): Promise<void> {
    const now = this.timeSource.now();
    for (const task of await this.dao.getActive()) {
      const next =
        task.nextFireAtMillis <= now ? { ...task, nextFireAtMillis: now + MINUTE_MILLIS } : task;
      await this.dao.upsert(next);
      this.scheduler.schedule(next);
    }
  }

  /**
   * Saves settings locally — they take effect immediately — and flags them dirty
   * until a sync pushes them (last write wins).
   */
  async updateSettings(newSettings: SettingsDto): Promise<void> {
    await this.settings.saveSettings(newSettings);
    await this.settings.markSettingsDirty();
    this.syncScheduler.requestSync();
  }

  /**
   * Points the app at a new server. Keeps the session and all local data;
   * pending work will sync to the new server.
   */
  async changeServer(baseUrl: string): Promise<void> {
    const normalized = baseUrl.trim().replace(/\/+$/, '');
    if (normalized === '') {
      throw new InvalidServerUrlError(true);
    }
    let parsed: URL;
    try {
      parsed = new URL(`${normalized}/`);
    } catch {
      throw new InvalidServerUrlError(false);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new InvalidServerUrlError(false);
    }
    await this.settings.saveBaseUrl(normalized);
    this.syncScheduler.requestSync();
  }

  async titles(): Promise<string[]> {
    return this.titleDao.getRanked();
  }

  /** Hides a title from autocomplete without forgetting it, so sync can't relearn it. */
  async dismissTitle(title: string): Promise<void> {
    await this.titleDao.dismiss(title);
  }

  async restoreTitle(title: string): Promise<void> {
    await this.titleDao.restore(title);
  }

  /**
   * Push local changes, then pull server state. Each phase leaves the data
   * consistent if a later one fails: pending flags survive until their push is
   * acknowledged, and the pull never removes rows with pending changes. Network
   * errors propagate so callers (scheduler/UI) can retry or report.
   */
  async sync(): Promise<void> {
    // Creates first: a reopen or completion for a task the server has never seen
    // would 404. Reopens before completions, so a task concluded, undone and
    // concluded again ends up closed at the latest moment rather than blocked by
    // the server's idempotent complete.
    await this.pushPendingCreates();
    await this.flushPendingReopens();
    await this.pushPendingUpdates();
    await this.flushPendingCompletions();
    await this.flushPendingRetimes();
    await this.flushPendingDeletes();
    await this.pushSettingsIfDirty();

    const remote = await this.apiClient.api().getTasks('open');
    const known = new Map((await this.dao.getAll()).map((task) => [task.id, task]));
    const entities = remote.map((dto) => {
      const local = known.get(dto.id);
      if (local === undefined) return toEntity(dto, this.timeSource.now());
      // Local pending changes win until pushed; otherwise adopt schedule edits
      // made on other devices while preserving the local nag state.
      return local.pendingCreate ||
        local.pendingUpdate ||
        local.pendingDone ||
        local.pendingReopen ||
        local.pendingDelete
        ? local
        : mergeServerSchedule(local, dto, this.timeSource.now());
    });
    await this.dao.upsertAll(entities);
    const remoteIds = new Set(remote.map((dto) => dto.id));
    for (const task of known.values()) {
      if (
        !task.pendingDone &&
        !task.pendingCreate &&
        !task.pendingReopen &&
        !remoteIds.has(task.id)
      ) {
        this.scheduler.cancel(task.id);
      }
    }
    await this.dao.deleteSyncedNotIn([...remoteIds]);

    // Completion history for the calendar. Completions are pushed with the
    // truthful local time, so the server's copy is adopted — that is how a
    // completion moved on another device reaches this one. The full history is
    // small; add a `since` param server-side if it grows.
    const done = await this.apiClient.api().getTasks('done');
    // A conclusion undone here is still on the server's done list until its
    // reopen lands, and a task another device reopened has to lose the
    // completion this one cached — so the open list prunes, and rows still
    // waiting to be reopened are skipped rather than resurrected.
    const reopening = new Set((await this.dao.getPendingReopen()).map((task) => task.id));
    // Not the ones still waiting to be pushed: the server calls those open only
    // because it hasn't been told yet, and their cached row holds the truthful
    // local completion time.
    const closingLocally = new Set((await this.dao.getPendingDone()).map((task) => task.id));
    for (const id of remoteIds) {
      if (!closingLocally.has(id)) await this.completedDao.delete(id);
    }
    await this.completedDao.adoptFromServer(
      done
        .filter((dto): dto is TaskDto & { completedAt: string } => !!dto.completedAt)
        .filter((dto) => !reopening.has(dto.id) && !closingLocally.has(dto.id))
        .map((dto) => ({
          id: dto.id,
          title: dto.title,
          completedAtMillis: parseIsoInstant(dto.completedAt),
          seriesId: dto.seriesId ?? null,
          cancelled: dto.cancelled,
        })),
    );

    await this.titleDao.upsertFromServer(
      await this.apiClient.api().getTitles(),
      this.timeSource.now(),
    );
    await this.pullSettingsIfClean();

    for (const task of await this.dao.getActive()) {
      this.scheduler.schedule(task);
    }
  }

  async signOut(): Promise<void> {
    // Best-effort flush so queued offline work isn't silently dropped.
    try {
      await this.sync();
    } catch {
      // ignored
    }
    for (const task of await this.dao.getAll()) {
      this.scheduler.cancel(task.id);
    }
    await this.dao.clear();
    await this.titleDao.clear();
    await this.completedDao.clear();
  }

  private async pushPendingCreates(): Promise<void> {
    for (const task of await this.dao.getPendingCreate()) {
      try {
        await this.apiClient.api().createTask({
          title: task.title,
          firstWarningAt:
            task.firstWarningAtMillis === null ? null : toIsoInstant(task.firstWarningAtMillis),
          id: task.id,
          createdAt: toIsoInstant(task.createdAtMillis),
          initialDelayMinutes: task.initialDelayMinutes,
          repeatIntervalMinutes: task.repeatIntervalMinutes,
          recurEveryN: task.recurEveryN,
          recurUnit: task.recurUnit,
          recurDaysOfWeek: task.recurDaysOfWeek,
          seriesId: task.seriesId,
        });
        await this.dao.clearPendingCreate(task.id);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.status === 401) throw error;
        if (error.status === 409) {
          // Id taken by another user; give the task a fresh one and let the next
          // sync push it. Practically unreachable.
          const reborn: OpenTask = { ...task, id: randomUuid() };
          await this.dao.delete(task.id);
          this.scheduler.cancel(task.id);
          await this.dao.upsert(reborn);
          this.scheduler.schedule(reborn);
        } else if (error.status >= 400 && error.status <= 499) {
          // Other 4xx would repeat forever; drop the flag instead of wedging
          // sync. 5xx: keep the flag and retry next sync.
          await this.dao.clearPendingCreate(task.id);
        }
      }
    }
  }

  private async pushPendingUpdates(): Promise<void> {
    for (const task of await this.dao.getPendingUpdate()) {
      try {
        await this.apiClient.api().updateTaskSchedule(task.id, {
          firstWarningAt:
            task.firstWarningAtMillis === null ? null : toIsoInstant(task.firstWarningAtMillis),
          repeatIntervalMinutes: task.repeatIntervalMinutes,
          recurEveryN: task.recurEveryN,
          recurUnit: task.recurUnit,
          recurDaysOfWeek: task.recurDaysOfWeek,
          seriesId: task.seriesId,
        });
        await this.dao.clearPendingUpdate(task.id);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.status === 401) throw error;
        // 404: gone remotely (completed/deleted elsewhere) — the edit is moot
        // and the pull will prune the row. Other 4xx would repeat forever; drop
        // the flag instead of wedging sync. 5xx: keep the flag and retry.
        if (error.status >= 400 && error.status <= 499) {
          await this.dao.clearPendingUpdate(task.id);
        }
      }
    }
  }

  private async flushPendingReopens(): Promise<void> {
    for (const task of await this.dao.getPendingReopen()) {
      try {
        await this.apiClient.api().reopenTask(task.id);
        await this.dao.clearPendingReopen(task.id);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.status === 401) throw error;
        // 404: the server has no conclusion to undo (the task never reached it,
        // or was deleted elsewhere) — the reopen is moot and retrying it forever
        // would wedge sync. Other 4xx the same. 5xx: keep the flag and retry.
        if (error.status >= 400 && error.status <= 499) {
          await this.dao.clearPendingReopen(task.id);
        }
      }
    }
  }

  /**
   * Occurrences an undo took back after the server had already been told about
   * them. The local row is kept (hidden) until the delete lands, so an undo made
   * offline still reaches the server later.
   */
  private async flushPendingDeletes(): Promise<void> {
    for (const task of await this.dao.getPendingDelete()) {
      try {
        await this.apiClient.api().deleteTask(task.id);
        await this.dao.delete(task.id);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.status === 401) throw error;
        // 404 means it is already gone; either way the row has done its job.
        if (error.status === 404) await this.dao.delete(task.id);
      }
    }
  }

  private async flushPendingCompletions(): Promise<void> {
    for (const task of await this.dao.getPendingDone()) {
      try {
        // The cached completion row holds the moment the task was actually
        // completed on this device (and whether it was cancelled); without it
        // the server would stamp the completion with the sync time and record
        // it as done.
        const cached = await this.completedDao.getById(task.id);
        await this.apiClient.api().completeTask(task.id, {
          completedAt: cached ? toIsoInstant(cached.completedAtMillis) : null,
          cancelled: cached?.cancelled ?? false,
        });
        await this.dao.delete(task.id);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.status === 401) throw error;
        // Gone on the server already; stop retrying.
        if (error.status === 404) await this.dao.delete(task.id);
      }
    }
  }

  /**
   * Completions the user moved after they reached the server. The flag is
   * cleared only if the row still holds the moment just pushed, so moving it
   * again while the request was in flight is pushed on the next sync.
   */
  private async flushPendingRetimes(): Promise<void> {
    for (const row of await this.completedDao.getPendingRetime()) {
      try {
        await this.apiClient
          .api()
          .retimeCompletion(row.id, { completedAt: toIsoInstant(row.completedAtMillis) });
        await this.completedDao.clearPendingRetime(row.id, row.completedAtMillis);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.status === 401) throw error;
        // 404: deleted elsewhere. 409: reopened elsewhere, so there is no
        // completion to move. Either way the retime is moot, and other 4xx would
        // repeat forever. 5xx: retry next sync.
        if (error.status >= 400 && error.status <= 499) {
          await this.completedDao.clearPendingRetime(row.id, row.completedAtMillis);
        }
      }
    }
  }

  private async pushSettingsIfDirty(): Promise<void> {
    if (!(await this.settings.isSettingsDirty())) return;
    const session = await this.settings.current();
    await this.apiClient.api().updateSettings({
      initialDelayMinutes: session.initialDelayMinutes,
      repeatIntervalMinutes: session.repeatIntervalMinutes,
      waitMinutes: session.waitMinutes,
      defaultWaitIndex: session.defaultWaitIndex,
      quietHours: session.quietHours,
    });
    await this.settings.clearSettingsDirty();
  }

  private async pullSettingsIfClean(): Promise<void> {
    if (await this.settings.isSettingsDirty()) return;
    await this.settings.saveSettings(await this.apiClient.api().getSettings());
  }
}

export function toEntity(dto: TaskDto, nowMillis: number): OpenTask {
  const createdAtMillis = parseIsoInstant(dto.createdAt);
  const firstWarningAtMillis = dto.firstWarningAt ? parseIsoInstant(dto.firstWarningAt) : null;
  return {
    id: dto.id,
    title: dto.title,
    createdAtMillis,
    initialDelayMinutes: dto.initialDelayMinutes,
    repeatIntervalMinutes: dto.repeatIntervalMinutes,
    firstWarningAtMillis,
    nextFireAtMillis: computeNextFire(
      createdAtMillis,
      dto.initialDelayMinutes,
      dto.repeatIntervalMinutes,
      nowMillis,
      firstWarningAtMillis,
    ),
    recurEveryN: dto.recurEveryN ?? null,
    recurUnit: dto.recurUnit ?? null,
    recurDaysOfWeek: dto.recurDaysOfWeek ?? null,
    seriesId: dto.seriesId ?? null,
    pendingDone: false,
    pendingCreate: false,
    pendingUpdate: false,
    pendingReopen: false,
    pendingDelete: false,
    snoozeCount: 0,
  };
}

/**
 * Adopts the server's schedule (start time, nag interval, recurrence) into a
 * local row with no pending changes. The live fire time is only recomputed when
 * the schedule actually changed — an unchanged pull must not clobber a local
 * snooze.
 */
export function mergeServerSchedule(task: OpenTask, dto: TaskDto, nowMillis: number): OpenTask {
  const dtoFirstWarningAtMillis = dto.firstWarningAt ? parseIsoInstant(dto.firstWarningAt) : null;
  const scheduleChanged =
    dtoFirstWarningAtMillis !== task.firstWarningAtMillis ||
    dto.repeatIntervalMinutes !== task.repeatIntervalMinutes;
  return {
    ...task,
    firstWarningAtMillis: dtoFirstWarningAtMillis,
    repeatIntervalMinutes: dto.repeatIntervalMinutes,
    recurEveryN: dto.recurEveryN ?? null,
    recurUnit: dto.recurUnit ?? null,
    recurDaysOfWeek: dto.recurDaysOfWeek ?? null,
    seriesId: dto.seriesId ?? null,
    nextFireAtMillis: scheduleChanged
      ? computeNextFire(
          task.createdAtMillis,
          task.initialDelayMinutes,
          dto.repeatIntervalMinutes,
          nowMillis,
          dtoFirstWarningAtMillis,
        )
      : task.nextFireAtMillis,
  };
}

/** Re-exported so callers don't need to know which module defines them. */
export { NetworkError, ApiError };
