import { recurrenceOf } from '../domain/models';
import { MultipleRings } from '../domain/multiple-rings';
import { BadgerScenario, MINUTE } from '../testing/badger-scenario';

// Ported from MultipleRingsScenarios.kt. "The next nag waits for the last ring"
// stays Android-only: the web has no minimum gap between notifications.
describe('multiple rings', () => {
  let badger: BadgerScenario;

  const fixedFive: MultipleRings = { mode: 'fixed', fixedCount: 5, dynamicMin: 1, dynamicMax: 5 };
  const dynamicTwoToFour: MultipleRings = {
    mode: 'dynamic',
    fixedCount: 3,
    dynamicMin: 2,
    dynamicMax: 4,
  };

  const rings = () => badger.alarms.shownReminders.map((r) => r.rings);

  async function snoozeAndFireAgain(id: string): Promise<void> {
    await badger.whenSnoozed(id, 60);
    badger.whenTimeAdvancesMinutes(60);
    await badger.whenReminderFires(id);
  }

  beforeEach(() => {
    badger = new BadgerScenario();
  });

  it('a fresh install rings each nag once', async () => {
    await badger.givenLocalSettings(60, 15);
    badger.givenOffline();
    const task = await badger.whenTaskCreated('water plants');
    badger.whenTimeAdvancesMinutes(60);

    await badger.whenReminderFires(task.id);

    expect(rings()).toEqual([1]);
  });

  it('fixed rings every nag the chosen number of times, however often it is snoozed', async () => {
    await badger.givenLocalSettings(60, 15);
    await badger.givenMultipleRings(fixedFive);
    badger.givenOffline();
    const task = await badger.whenTaskCreated('water plants');
    badger.whenTimeAdvancesMinutes(60);

    await badger.whenReminderFires(task.id);
    await snoozeAndFireAgain(task.id);
    await snoozeAndFireAgain(task.id);

    expect(rings()).toEqual([5, 5, 5]);
  });

  it('dynamic rings the minimum on the first nag', async () => {
    await badger.givenLocalSettings(60, 15);
    await badger.givenMultipleRings(dynamicTwoToFour);
    badger.givenOffline();
    const task = await badger.whenTaskCreated('water plants');
    badger.whenTimeAdvancesMinutes(60);

    await badger.whenReminderFires(task.id);

    expect(rings()).toEqual([2]);
  });

  it('dynamic adds a ring per snooze and stops at the maximum', async () => {
    await badger.givenLocalSettings(60, 15);
    await badger.givenMultipleRings(dynamicTwoToFour);
    badger.givenOffline();
    const task = await badger.whenTaskCreated('water plants');
    badger.whenTimeAdvancesMinutes(60);

    await badger.whenReminderFires(task.id);
    await snoozeAndFireAgain(task.id);
    await snoozeAndFireAgain(task.id);
    await snoozeAndFireAgain(task.id);

    expect(rings()).toEqual([2, 3, 4, 4]);
  });

  it('a nag repeating unanswered does not count as a snooze', async () => {
    await badger.givenLocalSettings(60, 15);
    await badger.givenMultipleRings(dynamicTwoToFour);
    badger.givenOffline();
    const task = await badger.whenTaskCreated('water plants');
    badger.whenTimeAdvancesMinutes(60);

    await badger.whenReminderFires(task.id);
    badger.whenTimeAdvancesMinutes(15);
    await badger.whenReminderFires(task.id);

    expect(rings()).toEqual([2, 2]);
  });

  it('the next occurrence of a repeating task starts over at the minimum', async () => {
    const day = 24 * 60;
    await badger.givenMultipleRings(dynamicTwoToFour);
    badger.givenOffline();
    const startAt = badger.clock.now() + 60 * MINUTE;
    const task = await badger.whenTaskCreated('water plants', startAt, recurrenceOf(1, 'days'));
    badger.whenTimeAdvancesMinutes(60);
    await badger.whenReminderFires(task.id);
    await snoozeAndFireAgain(task.id);

    await badger.whenTaskCompleted(task.id);
    const [next] = await badger.taskDao.getActive();
    badger.whenTimeAdvancesMinutes(day - 60);
    await badger.whenReminderFires(next.id);

    expect(rings()).toEqual([2, 3, 2]);
  });

  it('the snooze count survives a sync', async () => {
    await badger.givenLocalSettings(60, 15);
    await badger.givenMultipleRings(dynamicTwoToFour);
    const task = await badger.givenSyncedTask('water plants');
    await badger.whenSnoozed(task.id, 1);

    await badger.whenSyncRuns();
    badger.whenTimeAdvancesMinutes(1);
    await badger.whenReminderFires(task.id);

    expect(rings()).toEqual([3]);
  });

  it('the test notification rings like a first nag', async () => {
    await badger.givenMultipleRings(dynamicTwoToFour);
    badger.givenOffline();

    await badger.whenTestNotificationRequested();
    await badger.whenMultipleRingsChosen(fixedFive);
    await badger.whenTestNotificationRequested();

    expect(badger.alarms.testNotificationRings).toEqual([2, 5]);
  });

  it('choosing multiple rings stays on this device', async () => {
    badger.givenOnline();

    await badger.whenMultipleRingsChosen(fixedFive);
    await badger.whenSyncRuns();

    expect(await badger.settingsStore.isSettingsDirty()).toBe(false);
    badger.thenNothingPushed();
  });

  it('a settings pull leaves multiple rings alone', async () => {
    await badger.givenMultipleRings(dynamicTwoToFour);
    badger.server.settings = {
      initialDelayMinutes: 45,
      repeatIntervalMinutes: 20,
      waitMinutes: [120, 480],
      defaultWaitIndex: 1,
      quietHours: [],
    };

    await badger.whenSyncRuns();

    expect((await badger.settingsStore.current()).multipleRings).toEqual(dynamicTwoToFour);
  });
});
