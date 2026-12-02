package com.relentlessbadger.app.notify

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import com.relentlessbadger.app.data.Language
import com.relentlessbadger.app.data.NotificationSound
import com.relentlessbadger.app.data.SoundStream
import com.relentlessbadger.app.db.OpenTaskEntity

/**
 * Everything the business logic needs from the platform's alarm/notification
 * machinery, behind an interface so scenario tests can record instead of
 * touching AlarmManager.
 */
interface ReminderScheduler {
    fun canScheduleExact(): Boolean

    /**
     * Arms the task's alarm for [atMillis]. The time is passed explicitly rather
     * than read off the entity because the two can differ: a paused app keeps
     * the task's intended fire time in the database while arming the alarm for
     * the end of the pause.
     */
    fun schedule(taskId: String, atMillis: Long)

    fun cancel(taskId: String)

    /** Clears the currently shown reminder without touching the scheduled alarm. */
    fun dismissNotification(taskId: String)

    /**
     * [defaultWaitMinutes] backs the notification's one-tap Wait button; [sound]
     * is what it rings with, on [stream]; [language] is what it reads in. It is
     * posted [rings] times, a ring interval apart, and only returns after the
     * last one, so a caller inside a broadcast keeps the device awake throughout.
     */
    suspend fun showReminder(
        task: OpenTaskEntity,
        defaultWaitMinutes: Int,
        sound: NotificationSound,
        stream: SoundStream,
        language: Language,
        rings: Int,
    )

    /** Posts the reminder-shaped notification behind the Advanced settings button, [rings] times. */
    suspend fun showTestNotification(
        defaultWaitMinutes: Int,
        sound: NotificationSound,
        stream: SoundStream,
        language: Language,
        rings: Int,
    )
}

class AlarmReminderScheduler(private val context: Context) : ReminderScheduler {

    private val alarmManager: AlarmManager
        get() = context.getSystemService(AlarmManager::class.java)

    override fun canScheduleExact(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager.canScheduleExactAlarms()

    override fun schedule(taskId: String, atMillis: Long) {
        val pendingIntent = reminderIntent(taskId)
        if (canScheduleExact()) {
            alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMillis, pendingIntent)
        } else {
            alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMillis, pendingIntent)
        }
    }

    override fun cancel(taskId: String) {
        alarmManager.cancel(reminderIntent(taskId))
        Notifications.cancel(context, taskId)
    }

    override fun dismissNotification(taskId: String) {
        Notifications.cancel(context, taskId)
    }

    override suspend fun showReminder(
        task: OpenTaskEntity,
        defaultWaitMinutes: Int,
        sound: NotificationSound,
        stream: SoundStream,
        language: Language,
        rings: Int,
    ) {
        Notifications.showReminder(context, task, defaultWaitMinutes, sound, stream, language, rings)
    }

    override suspend fun showTestNotification(
        defaultWaitMinutes: Int,
        sound: NotificationSound,
        stream: SoundStream,
        language: Language,
        rings: Int,
    ) {
        Notifications.showTestNotification(context, defaultWaitMinutes, sound, stream, language, rings)
    }

    private fun reminderIntent(taskId: String): PendingIntent =
        PendingIntent.getBroadcast(
            context,
            taskId.hashCode(),
            Intent(context, ReminderReceiver::class.java).putExtra(Notifications.EXTRA_TASK_ID, taskId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
}
