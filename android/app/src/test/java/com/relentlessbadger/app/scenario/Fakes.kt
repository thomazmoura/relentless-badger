package com.relentlessbadger.app.scenario

import com.relentlessbadger.app.data.BadgerApi
import com.relentlessbadger.app.data.CompleteTaskRequest
import com.relentlessbadger.app.data.CreateTaskRequest
import com.relentlessbadger.app.data.DEFAULT_NOTIFICATION_GAP_SECONDS
import com.relentlessbadger.app.data.Language
import com.relentlessbadger.app.data.LanguagePreference
import com.relentlessbadger.app.data.LoginRequest
import com.relentlessbadger.app.data.LoginResponse
import com.relentlessbadger.app.data.MultipleRings
import com.relentlessbadger.app.data.NotificationSound
import com.relentlessbadger.app.data.SoundStream
import com.relentlessbadger.app.data.parseQuietRange
import com.relentlessbadger.app.data.RetimeCompletionRequest
import com.relentlessbadger.app.data.Session
import com.relentlessbadger.app.data.SettingsDto
import com.relentlessbadger.app.data.SettingsStore
import com.relentlessbadger.app.data.TaskDto
import com.relentlessbadger.app.data.TimeSource
import com.relentlessbadger.app.data.UpdateTaskScheduleRequest
import com.relentlessbadger.app.db.OpenTaskEntity
import com.relentlessbadger.app.notify.ReminderScheduler
import com.relentlessbadger.app.sync.SyncScheduler
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.HttpException
import retrofit2.Response
import java.net.ConnectException
import java.time.Instant
import java.util.UUID

fun httpError(code: Int): HttpException =
    HttpException(Response.error<Any>(code, "{}".toResponseBody("application/json".toMediaType())))

/**
 * In-memory stand-in for the backend, mirroring its behavior: per-id
 * idempotent creates, 404 on completing unknown tasks, titles ordered by
 * frequency. `online = false` makes every call fail like a dead network.
 */
class FakeBadgerApi(private val clock: TimeSource) : BadgerApi {

    var online = true
    var unauthorized = false

    /** Server stores the task but the response never reaches the client. */
    var dropCreateResponses = false
    var failCreatesWithServerError = false
    var failTaskPull = false
    var failSettingsPush = false
    var failRetimesWithServerError = false

    var settings = SettingsDto(60, 15, listOf(60, 240), 0)
    val tasks = linkedMapOf<String, TaskDto>()

    val receivedCreates = mutableListOf<CreateTaskRequest>()
    val receivedCompletions = mutableListOf<String>()
    val receivedReopens = mutableListOf<String>()
    val receivedRetimes = mutableListOf<Pair<String, RetimeCompletionRequest>>()
    val receivedDeletes = mutableListOf<String>()
    val receivedSettingsPuts = mutableListOf<SettingsDto>()
    val receivedScheduleUpdates = mutableListOf<Pair<String, UpdateTaskScheduleRequest>>()

    fun openTasks(): List<TaskDto> = tasks.values.filter { it.completedAt == null }

    fun doneTasks(): List<TaskDto> = tasks.values.filter { it.completedAt != null }

    /** A completion that happened elsewhere (e.g. on another device). */
    fun seedCompletedTask(
        title: String,
        completedAtMillis: Long,
        id: String = UUID.randomUUID().toString(),
        createdAtMillis: Long = completedAtMillis,
        seriesId: String? = null,
        cancelled: Boolean = false,
    ): TaskDto {
        val dto = seedOpenTask(
            title,
            id = id,
            createdAtMillis = createdAtMillis,
            seriesId = seriesId,
        ).copy(
            completedAt = Instant.ofEpochMilli(completedAtMillis).toString(),
            cancelled = cancelled,
        )
        tasks[id] = dto
        return dto
    }

    fun seedOpenTask(
        title: String,
        id: String = UUID.randomUUID().toString(),
        createdAtMillis: Long = clock.now(),
        initialDelayMinutes: Int = settings.initialDelayMinutes,
        repeatIntervalMinutes: Int = settings.repeatIntervalMinutes,
        firstWarningAtMillis: Long? = null,
        recurEveryN: Int? = null,
        recurUnit: String? = null,
        recurDaysOfWeek: Int? = null,
        seriesId: String? = null,
    ): TaskDto {
        val dto = TaskDto(
            id = id,
            title = title,
            createdAt = Instant.ofEpochMilli(createdAtMillis).toString(),
            completedAt = null,
            initialDelayMinutes = initialDelayMinutes,
            repeatIntervalMinutes = repeatIntervalMinutes,
            firstWarningAt = firstWarningAtMillis?.let { Instant.ofEpochMilli(it).toString() },
            recurEveryN = recurEveryN,
            recurUnit = recurUnit,
            recurDaysOfWeek = recurDaysOfWeek,
            seriesId = seriesId,
        )
        tasks[id] = dto
        return dto
    }

    private fun gate() {
        if (!online) throw ConnectException("offline")
        if (unauthorized) throw httpError(401)
    }

    override suspend fun login(request: LoginRequest): LoginResponse =
        throw UnsupportedOperationException("not exercised by repository scenarios")

    override suspend fun getSettings(): SettingsDto {
        gate()
        return settings
    }

    override suspend fun updateSettings(settings: SettingsDto): SettingsDto {
        gate()
        if (failSettingsPush) throw httpError(500)
        receivedSettingsPuts += settings
        this.settings = settings
        return settings
    }

    override suspend fun getTasks(status: String): List<TaskDto> {
        gate()
        if (failTaskPull) throw ConnectException("connection dropped mid-sync")
        return if (status == "done") doneTasks() else openTasks()
    }

    override suspend fun createTask(request: CreateTaskRequest): TaskDto {
        gate()
        if (failCreatesWithServerError) throw httpError(500)
        receivedCreates += request
        request.id?.let { id -> tasks[id]?.let { return it } } // idempotent retry
        val dto = TaskDto(
            id = request.id ?: UUID.randomUUID().toString(),
            title = request.title.trim(),
            createdAt = request.createdAt ?: Instant.ofEpochMilli(clock.now()).toString(),
            completedAt = null,
            initialDelayMinutes = request.initialDelayMinutes ?: settings.initialDelayMinutes,
            repeatIntervalMinutes = request.repeatIntervalMinutes ?: settings.repeatIntervalMinutes,
            firstWarningAt = request.firstWarningAt,
            recurEveryN = request.recurEveryN,
            recurUnit = request.recurUnit,
            recurDaysOfWeek = request.recurDaysOfWeek,
            seriesId = request.seriesId,
        )
        tasks[dto.id] = dto
        if (dropCreateResponses) throw ConnectException("response lost")
        return dto
    }

    override suspend fun updateTaskSchedule(id: String, request: UpdateTaskScheduleRequest): TaskDto {
        gate()
        val task = tasks[id] ?: throw httpError(404)
        receivedScheduleUpdates += id to request
        val updated = task.copy(
            firstWarningAt = request.firstWarningAt,
            repeatIntervalMinutes = request.repeatIntervalMinutes,
            recurEveryN = request.recurEveryN,
            recurUnit = request.recurUnit,
            recurDaysOfWeek = request.recurDaysOfWeek,
            seriesId = request.seriesId,
        )
        tasks[id] = updated
        return updated
    }

    override suspend fun completeTask(id: String, request: CompleteTaskRequest): TaskDto {
        gate()
        val task = tasks[id] ?: throw httpError(404)
        receivedCompletions += id
        // Mirrors the server: a re-pushed close neither moves the time nor
        // rewrites how the task was closed.
        if (task.completedAt != null) return task
        val done = task.copy(
            completedAt = request.completedAt ?: Instant.ofEpochMilli(clock.now()).toString(),
            cancelled = request.cancelled,
        )
        tasks[id] = done
        return done
    }

    override suspend fun retimeCompletion(id: String, request: RetimeCompletionRequest): TaskDto {
        gate()
        val task = tasks[id] ?: throw httpError(404)
        // Mirrors the server: there is no completion to move on an open task.
        if (task.completedAt == null) throw httpError(409)
        if (failRetimesWithServerError) throw httpError(500)
        receivedRetimes += id to request
        val moved = task.copy(completedAt = request.completedAt)
        tasks[id] = moved
        return moved
    }

    override suspend fun reopenTask(id: String): TaskDto {
        gate()
        val task = tasks[id] ?: throw httpError(404)
        receivedReopens += id
        // Mirrors the server: the close is undone, and reopening an open task
        // is a no-op rather than an error.
        val reopened = task.copy(completedAt = null, cancelled = false)
        tasks[id] = reopened
        return reopened
    }

    override suspend fun deleteTask(id: String): Response<Unit> {
        gate()
        if (tasks.remove(id) == null) return Response.error(404, "".toResponseBody(null))
        receivedDeletes += id
        return Response.success(Unit)
    }

    override suspend fun getTitles(): List<String> {
        gate()
        return tasks.values
            .groupBy { it.title }
            .entries
            .sortedWith(
                compareByDescending<Map.Entry<String, List<TaskDto>>> { it.value.size }
                    .thenByDescending { entry -> entry.value.maxOf { it.createdAt } },
            )
            .map { it.key }
    }
}

class MutableClock(var nowMillis: Long) : TimeSource {
    override fun now(): Long = nowMillis
    fun advanceMinutes(minutes: Int) {
        nowMillis += minutes * 60_000L
    }

    fun advanceSeconds(seconds: Int) {
        nowMillis += seconds * 1_000L
    }
}

class RecordingReminderScheduler : ReminderScheduler {
    /** taskId -> fire time of the currently armed alarm. */
    val scheduled = linkedMapOf<String, Long>()
    val cancelled = mutableListOf<String>()
    val dismissed = mutableListOf<String>()
    val shownReminders = mutableListOf<ShownReminder>()

    /** The default wait carried by each test notification posted. */
    val testNotifications = mutableListOf<Int>()

    /** The sound each test notification rang with. */
    val testNotificationSounds = mutableListOf<NotificationSound>()

    /** The stream each test notification rang on. */
    val testNotificationStreams = mutableListOf<SoundStream>()

    /** The language each test notification was worded in. */
    val testNotificationLanguages = mutableListOf<Language>()

    /** How many times each test notification rang. */
    val testNotificationRings = mutableListOf<Int>()

    data class ShownReminder(
        val task: OpenTaskEntity,
        val defaultWaitMinutes: Int,
        val sound: NotificationSound,
        val stream: SoundStream,
        val language: Language,
        val rings: Int,
    )

    override fun canScheduleExact(): Boolean = true

    override fun schedule(taskId: String, atMillis: Long) {
        scheduled[taskId] = atMillis
    }

    override fun cancel(taskId: String) {
        scheduled.remove(taskId)
        cancelled += taskId
    }

    override fun dismissNotification(taskId: String) {
        dismissed += taskId
    }

    override suspend fun showReminder(
        task: OpenTaskEntity,
        defaultWaitMinutes: Int,
        sound: NotificationSound,
        stream: SoundStream,
        language: Language,
        rings: Int,
    ) {
        shownReminders += ShownReminder(task, defaultWaitMinutes, sound, stream, language, rings)
    }

    override suspend fun showTestNotification(
        defaultWaitMinutes: Int,
        sound: NotificationSound,
        stream: SoundStream,
        language: Language,
        rings: Int,
    ) {
        testNotificationRings += rings
        testNotifications += defaultWaitMinutes
        testNotificationSounds += sound
        testNotificationStreams += stream
        testNotificationLanguages += language
    }
}

class RecordingSyncScheduler : SyncScheduler {
    var requests = 0
        private set

    override fun requestSync() {
        requests++
    }
}

class FakeSettingsStore : SettingsStore {
    var settings = SettingsDto(60, 15, listOf(60, 240), 0)
    var pauseUntilMillis: Long? = null
    var minNotificationGapSeconds = DEFAULT_NOTIFICATION_GAP_SECONDS
    var lastNotificationAtMillis: Long? = null
    var notificationSound: NotificationSound = NotificationSound.SystemDefault
    var soundStream = SoundStream.Notification
    var language = LanguagePreference.System
    var multipleRings = MultipleRings()
    var dirty = false
    var baseUrl = "http://badger.test"

    override suspend fun current(): Session = Session(
        baseUrl = baseUrl,
        token = "test-jwt",
        email = "test@example.com",
        initialDelayMinutes = settings.initialDelayMinutes,
        repeatIntervalMinutes = settings.repeatIntervalMinutes,
        waitMinutes = settings.waitMinutes,
        defaultWaitIndex = settings.defaultWaitIndex,
        quietHours = settings.quietHours.mapNotNull(::parseQuietRange),
        pauseUntilMillis = pauseUntilMillis,
        minNotificationGapSeconds = minNotificationGapSeconds,
        lastNotificationAtMillis = lastNotificationAtMillis,
        notificationSound = notificationSound,
        soundStream = soundStream,
        language = language,
        multipleRings = multipleRings,
    )

    override suspend fun saveBaseUrl(baseUrl: String) {
        this.baseUrl = baseUrl
    }

    override suspend fun saveSettings(settings: SettingsDto) {
        this.settings = settings
    }

    override suspend fun savePauseUntil(atMillis: Long?) {
        pauseUntilMillis = atMillis
    }

    override suspend fun saveMinNotificationGapSeconds(seconds: Int) {
        minNotificationGapSeconds = seconds
    }

    override suspend fun saveLastNotificationAt(millis: Long) {
        lastNotificationAtMillis = millis
    }

    override suspend fun saveNotificationSound(sound: NotificationSound) {
        notificationSound = sound
    }

    override suspend fun saveSoundStream(stream: SoundStream) {
        soundStream = stream
    }

    override suspend fun saveLanguage(language: LanguagePreference) {
        this.language = language
    }

    override suspend fun saveMultipleRings(rings: MultipleRings) {
        multipleRings = rings
    }

    override suspend fun markSettingsDirty() {
        dirty = true
    }

    override suspend fun clearSettingsDirty() {
        dirty = false
    }

    override suspend fun isSettingsDirty(): Boolean = dirty
}
