package com.relentlessbadger.app.notify

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.net.Uri
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.relentlessbadger.app.MainActivity
import com.relentlessbadger.app.R
import com.relentlessbadger.app.data.Language
import com.relentlessbadger.app.data.RING_INTERVAL_MILLIS
import com.relentlessbadger.app.data.NotificationSound
import com.relentlessbadger.app.data.SoundStream
import com.relentlessbadger.app.db.OpenTaskEntity
import com.relentlessbadger.app.ui.Strings
import com.relentlessbadger.app.ui.formatDuration
import kotlinx.coroutines.delay

object Notifications {
    const val CHANNEL_ID = "task_reminders"
    const val EXTRA_TASK_ID = "taskId"
    const val EXTRA_SNOOZE_MINUTES = "snoozeMinutes"

    /** Tells MainActivity to open the wait picker for [EXTRA_TASK_ID] on launch. */
    const val EXTRA_SHOW_WAIT_PICKER = "showWaitPicker"

    /**
     * Stands in for a task id on the notification fired by the Advanced
     * settings button. No task ever carries it, which is the point: it keeps
     * the test notification out of every taskId-keyed path.
     */
    const val TEST_NOTIFICATION_ID = "badger-test-notification"

    /**
     * A channel's sound is fixed once it exists — only the user can change it
     * from system settings — so each sound gets its own channel and switching
     * sound switches channel. The system default keeps the original id, so
     * installs that never touch the setting keep whatever the user tuned there.
     *
     * The channels for other sounds are deleted, leaving a single "Reminders"
     * entry in system settings. Deleting a channel takes its notifications with
     * it, so changing the sound clears the drawer; the nags return on their next
     * repeat, which is a fair price for a setting touched once in a blue moon.
     *
     * The audio usage is just as fixed, so [stream] is part of the id too. Alarm
     * and media usage follow their own volume rather than the ringer, which is
     * what lets them ring on vibrate; alarms also go to the speaker when
     * headphones are in, and on most builds through Do Not Disturb whenever
     * alarms are allowed. The system default has to name its sound explicitly
     * off the notification stream, since leaving it unset means notification usage.
     */
    fun ensureChannel(context: Context, sound: NotificationSound, stream: SoundStream): String {
        // Silent has nothing to play on any stream.
        val effective = if (sound == NotificationSound.Silent) SoundStream.Notification else stream
        val id = channelIdFor(sound, effective)
        val manager = context.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(id) == null) {
            val channel = NotificationChannel(
                id,
                context.getString(R.string.notification_channel_name),
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = context.getString(R.string.notification_channel_description)
                if (effective != SoundStream.Notification || sound != NotificationSound.SystemDefault) {
                    setSound(soundUri(context, sound), audioAttributesFor(effective))
                }
            }
            manager.createNotificationChannel(channel)
        }
        manager.notificationChannels
            .filter { it.id.startsWith(CHANNEL_ID) && it.id != id }
            .forEach { manager.deleteNotificationChannel(it.id) }
        return id
    }

    /** Shared with the settings preview, so it plays on the stream the channel will. */
    fun audioAttributesFor(stream: SoundStream): AudioAttributes = AudioAttributes.Builder()
        .setUsage(
            when (stream) {
                SoundStream.Notification -> AudioAttributes.USAGE_NOTIFICATION
                SoundStream.Alarm -> AudioAttributes.USAGE_ALARM
                SoundStream.Media -> AudioAttributes.USAGE_MEDIA
            },
        )
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()

    private fun channelIdFor(sound: NotificationSound, stream: SoundStream): String {
        val base = if (stream == SoundStream.Notification) CHANNEL_ID else "${CHANNEL_ID}_${stream.storageKey}"
        return when (sound) {
            NotificationSound.SystemDefault -> base
            NotificationSound.Silent -> "${base}_silent"
            is NotificationSound.BuiltIn -> "${base}_builtin_${sound.key}"
            is NotificationSound.Custom -> "${base}_custom_${Integer.toHexString(sound.uri.hashCode())}"
        }
    }

    /**
     * What [sound] plays, or null for silence. Also used to preview a choice in
     * settings, so the preview is exactly what the channel will ring with.
     */
    fun soundUri(context: Context, sound: NotificationSound): Uri? = when (sound) {
        NotificationSound.Silent -> null
        NotificationSound.SystemDefault -> Settings.System.DEFAULT_NOTIFICATION_URI
        is NotificationSound.BuiltIn ->
            BUILT_IN_SOUND_RES[sound.key]?.let { Uri.parse("android.resource://${context.packageName}/$it") }
        is NotificationSound.Custom -> Uri.parse(sound.uri)
    }

    // Referenced by id rather than resolved by name, so resource shrinking can
    // see the sounds are used and keeps them.
    private val BUILT_IN_SOUND_RES = mapOf(
        "simple-01" to R.raw.badger_notification_simple_01,
        "simple-02" to R.raw.badger_notification_simple_02,
        "decorative-01" to R.raw.badger_notification_decorative_01,
        "decorative-02" to R.raw.badger_notification_decorative_02,
        "ambient" to R.raw.badger_notification_ambient,
        "high-intensity" to R.raw.badger_notification_high_intensity,
    )

    /**
     * Android shows at most three action buttons, so the reminder offers a
     * one-tap snooze by [defaultWaitMinutes], an "Other…" button that opens the
     * app on the full list of configured waits, and Done.
     */
    suspend fun showReminder(
        context: Context,
        task: OpenTaskEntity,
        defaultWaitMinutes: Int,
        sound: NotificationSound,
        stream: SoundStream,
        language: Language,
        rings: Int,
    ) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
        val s = Strings.of(language)

        val openApp = PendingIntent.getActivity(
            context,
            0,
            Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val doneIntent = PendingIntent.getBroadcast(
            context,
            task.id.hashCode(),
            Intent(context, ReminderActionReceiver::class.java).putExtra(EXTRA_TASK_ID, task.id),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val waitIntent = snoozeIntent(context, task.id, defaultWaitMinutes, task.id.hashCode() + 1)
        val otherIntent = PendingIntent.getActivity(
            context,
            task.id.hashCode() + 2,
            Intent(context, MainActivity::class.java)
                .putExtra(EXTRA_TASK_ID, task.id)
                .putExtra(EXTRA_SHOW_WAIT_PICKER, true),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(context, ensureChannel(context, sound, stream))
            .setSmallIcon(R.drawable.ic_notification)
            // "Badger: water plants": on a watch or a crowded shade the title is
            // often all that shows, so the task goes in it. The body repeats it
            // because watch bridges (the QCY app) silently drop a notification
            // whose text is empty — never leave the body blank.
            .setContentTitle(s.notificationTitle(task.title))
            .setContentText(task.title)
            .setContentIntent(openApp)
            .addAction(0, s.waitFor(formatDuration(defaultWaitMinutes, s)), waitIntent)
            .addAction(0, s.notificationOther, otherIntent)
            .addAction(0, s.notificationDone, doneIntent)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .build()

        ring(context, task.id.hashCode(), notification, rings)
    }

    /**
     * The debug twin of [showReminder]: same channel (so the same sound), icon, priority and action
     * buttons, so what lands on the watch is representative of a real nag. The
     * buttons only dismiss it — there is no task behind them to complete.
     */
    suspend fun showTestNotification(
        context: Context,
        defaultWaitMinutes: Int,
        sound: NotificationSound,
        stream: SoundStream,
        language: Language,
        rings: Int,
    ) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
        val s = Strings.of(language)

        val dismiss = PendingIntent.getBroadcast(
            context,
            TEST_NOTIFICATION_ID.hashCode(),
            Intent(context, TestNotificationReceiver::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(context, ensureChannel(context, sound, stream))
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(s.notificationTitle(s.testNotificationText))
            .setContentText(s.testNotificationText)
            .setContentIntent(dismiss)
            .setAutoCancel(true)
            .addAction(0, s.waitFor(formatDuration(defaultWaitMinutes, s)), dismiss)
            .addAction(0, s.notificationOther, dismiss)
            .addAction(0, s.notificationDone, dismiss)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .build()

        ring(context, TEST_NOTIFICATION_ID.hashCode(), notification, rings)
    }

    /**
     * Posts [notification] [rings] times, [RING_INTERVAL_MILLIS] apart. Only the
     * first post sounds and vibrates on the phone; the rest are posted as
     * alert-once updates, which the phone takes silently but a watch bridge
     * (the QCY app ignores alert flags) still forwards — one buzz on the wrist
     * per post, without the phone ringing over and over. Stops early once the
     * notification is gone: the user tapped Done or Wait, or swiped it away,
     * and more rings would just bring back a nag they already answered.
     */
    private suspend fun ring(context: Context, id: Int, notification: Notification, rings: Int) {
        val manager = NotificationManagerCompat.from(context)
        val quietRepeat = notification.clone().apply { flags = flags or Notification.FLAG_ONLY_ALERT_ONCE }
        for (ring in 0 until rings.coerceAtLeast(1)) {
            if (ring > 0) {
                delay(RING_INTERVAL_MILLIS)
                if (!isShowing(context, id)) return
            }
            try {
                manager.notify(id, if (ring == 0) notification else quietRepeat)
            } catch (_: SecurityException) {
                // POST_NOTIFICATIONS revoked mid-flight; nothing else to do.
                return
            }
        }
    }

    private fun isShowing(context: Context, id: Int): Boolean =
        context.getSystemService(NotificationManager::class.java).activeNotifications.any { it.id == id }

    fun cancel(context: Context, taskId: String) {
        NotificationManagerCompat.from(context).cancel(taskId.hashCode())
    }

    private fun snoozeIntent(context: Context, taskId: String, minutes: Int, requestCode: Int): PendingIntent =
        PendingIntent.getBroadcast(
            context,
            requestCode,
            Intent(context, SnoozeActionReceiver::class.java)
                .putExtra(EXTRA_TASK_ID, taskId)
                .putExtra(EXTRA_SNOOZE_MINUTES, minutes),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
}
