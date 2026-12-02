package com.relentlessbadger.app.scenario

import com.relentlessbadger.app.data.MultipleRings
import com.relentlessbadger.app.data.Recurrence
import com.relentlessbadger.app.data.RecurUnit
import com.relentlessbadger.app.data.RingMode
import com.relentlessbadger.app.data.SettingsDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class MultipleRingsScenarios : ScenarioTest() {

    private val fixedFive = MultipleRings(mode = RingMode.Fixed, fixedCount = 5)
    private val dynamicTwoToFour = MultipleRings(mode = RingMode.Dynamic, dynamicMin = 2, dynamicMax = 4)

    private suspend fun BadgerScenario.snoozeAndFireAgain(id: String) {
        whenSnoozed(id, 60)
        whenTimeAdvancesMinutes(60)
        whenReminderFires(id)
    }

    @Test
    fun `a fresh install rings each nag once`() = scenario {
        givenLocalSettings(60, 15)
        givenOffline()
        val task = whenTaskCreated("water plants")
        whenTimeAdvancesMinutes(60)

        whenReminderFires(task.id)

        assertEquals(1, alarms.shownReminders.single().rings)
    }

    @Test
    fun `fixed rings every nag the chosen number of times, however often it is snoozed`() = scenario {
        givenLocalSettings(60, 15)
        givenMultipleRings(fixedFive)
        givenOffline()
        val task = whenTaskCreated("water plants")
        whenTimeAdvancesMinutes(60)

        whenReminderFires(task.id)
        snoozeAndFireAgain(task.id)
        snoozeAndFireAgain(task.id)

        assertEquals(listOf(5, 5, 5), alarms.shownReminders.map { it.rings })
    }

    @Test
    fun `dynamic rings the minimum on the first nag`() = scenario {
        givenLocalSettings(60, 15)
        givenMultipleRings(dynamicTwoToFour)
        givenOffline()
        val task = whenTaskCreated("water plants")
        whenTimeAdvancesMinutes(60)

        whenReminderFires(task.id)

        assertEquals(2, alarms.shownReminders.single().rings)
    }

    @Test
    fun `dynamic adds a ring per snooze and stops at the maximum`() = scenario {
        givenLocalSettings(60, 15)
        givenMultipleRings(dynamicTwoToFour)
        givenOffline()
        val task = whenTaskCreated("water plants")
        whenTimeAdvancesMinutes(60)

        whenReminderFires(task.id)
        snoozeAndFireAgain(task.id)
        snoozeAndFireAgain(task.id)
        snoozeAndFireAgain(task.id)

        assertEquals(listOf(2, 3, 4, 4), alarms.shownReminders.map { it.rings })
    }

    @Test
    fun `a nag repeating unanswered does not count as a snooze`() = scenario {
        givenLocalSettings(60, 15)
        givenMultipleRings(dynamicTwoToFour)
        givenOffline()
        val task = whenTaskCreated("water plants")
        whenTimeAdvancesMinutes(60)

        whenReminderFires(task.id)
        whenTimeAdvancesMinutes(15)
        whenReminderFires(task.id)

        assertEquals(listOf(2, 2), alarms.shownReminders.map { it.rings })
    }

    @Test
    fun `the next occurrence of a repeating task starts over at the minimum`() = scenario {
        val day = 24 * 60
        givenMultipleRings(dynamicTwoToFour)
        givenOffline()
        val startAt = clock.now() + 60 * BadgerScenario.MINUTE
        val task = whenTaskCreated("water plants", startAt, Recurrence(1, RecurUnit.DAYS))
        whenTimeAdvancesMinutes(60)
        whenReminderFires(task.id)
        snoozeAndFireAgain(task.id)

        whenTaskCompleted(task.id)
        val next = taskDao.getActive().single()
        whenTimeAdvancesMinutes(day - 60)
        whenReminderFires(next.id)

        assertEquals(listOf(2, 3, 2), alarms.shownReminders.map { it.rings })
    }

    @Test
    fun `the snooze count survives a sync`() = scenario {
        givenLocalSettings(60, 15)
        givenMultipleRings(dynamicTwoToFour)
        val task = givenSyncedTask("water plants")
        whenSnoozed(task.id, 1)

        whenSyncRuns()
        whenTimeAdvancesMinutes(1)
        whenReminderFires(task.id)

        assertEquals(3, alarms.shownReminders.single().rings)
    }

    @Test
    fun `the test notification rings like a first nag`() = scenario {
        givenMultipleRings(dynamicTwoToFour)
        givenOffline()

        whenTestNotificationRequested()
        whenMultipleRingsChosen(fixedFive)
        whenTestNotificationRequested()

        assertEquals(listOf(2, 5), alarms.testNotificationRings)
    }

    @Test
    fun `the next nag waits for the last ring before the gap starts`() = scenario {
        givenLocalSettings(60, 15)
        givenNotificationGapSeconds(5)
        givenMultipleRings(fixedFive)
        givenOffline()
        val first = whenTaskCreated("water plants")
        val second = whenTaskCreated("feed cat")
        whenTimeAdvancesMinutes(60)
        val firedAt = clock.now()

        whenReminderFires(first.id)
        whenTimeAdvancesSeconds(5)
        whenReminderFires(second.id)

        // Five rings a second apart end four seconds in; the gap runs from there.
        assertEquals(listOf(first.id), alarms.shownReminders.map { it.task.id })
        thenAlarmScheduledAt(second.id, firedAt + 9_000L)
    }

    @Test
    fun `choosing multiple rings stays on this device`() = scenario {
        givenOnline()

        whenMultipleRingsChosen(fixedFive)
        whenSyncRuns()

        assertFalse(settingsStore.isSettingsDirty())
        thenNothingPushed()
    }

    @Test
    fun `a settings pull leaves multiple rings alone`() = scenario {
        givenMultipleRings(dynamicTwoToFour)
        server.settings = SettingsDto(45, 20, listOf(120, 480), 1)

        whenSyncRuns()

        assertEquals(dynamicTwoToFour, settingsStore.current().multipleRings)
    }
}
