package com.relentlessbadger.app.ui

import android.content.Context
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.relentlessbadger.app.AppContainer
import com.relentlessbadger.app.BuildConfig
import com.relentlessbadger.app.auth.GoogleSignIn
import com.relentlessbadger.app.data.BatchConclusion
import com.relentlessbadger.app.data.ConcludedTask
import com.relentlessbadger.app.data.DoneEarlierCandidates
import com.relentlessbadger.app.data.InvalidServerUrlException
import com.relentlessbadger.app.data.LanguagePreference
import com.relentlessbadger.app.data.LoginRequest
import com.relentlessbadger.app.data.NotificationSound
import com.relentlessbadger.app.data.MultipleRings
import com.relentlessbadger.app.data.SoundStream
import com.relentlessbadger.app.data.QuietRange
import com.relentlessbadger.app.data.Recurrence
import com.relentlessbadger.app.data.SettingsDto
import com.relentlessbadger.app.data.deviceLanguageTag
import com.relentlessbadger.app.data.resolveLanguage
import com.relentlessbadger.app.db.CompletedTaskEntity
import com.relentlessbadger.app.db.OpenTaskEntity
import com.relentlessbadger.app.diagnostics.CrashLogSummary
import com.relentlessbadger.app.fuzzy.Fuzzy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.LocalDate
import java.time.YearMonth
import java.time.ZoneId

class AppViewModel(private val container: AppContainer) : ViewModel() {

    val session = container.session.sessionFlow
        .stateIn(viewModelScope, SharingStarted.Eagerly, null)

    /**
     * The label table for the language in force. Resolved on every read rather
     * than cached: with "device default" chosen, a device language switch has to
     * show through, and this view model outlives the activity that notices it.
     */
    val strings: Strings
        get() = Strings.of(resolveLanguage(session.value?.language ?: LanguagePreference.System, deviceLanguageTag()))

    private val s: Strings get() = strings

    val openTasks: StateFlow<List<OpenTaskEntity>> = container.repository.openTasks()
        .stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    /** Month shown in the calendar tab. */
    private val calendarMonthFlow = MutableStateFlow(YearMonth.now())
    val calendarMonth = calendarMonthFlow.asStateFlow()

    var selectedCalendarDate by mutableStateOf<LocalDate>(LocalDate.now())

    /** Cancelled tasks are history, but not achievements — opt in to see them. */
    var showCancelledInCalendar by mutableStateOf(false)

    /** Day whose overview is open on top of the tabs, null when none is. */
    var dayOverviewDate by mutableStateOf<LocalDate?>(null)

    /**
     * Completions on [date], for the day overview's optional "Done" section.
     * Scoped to the one day rather than reusing [completedInMonth]: the Today
     * report's day need not fall in the month the calendar happens to be showing.
     */
    fun completedOnDay(date: LocalDate): Flow<List<CompletedTaskEntity>> {
        val zone = ZoneId.systemDefault()
        return container.repository.completedTasksBetween(
            date.atStartOfDay(zone).toInstant().toEpochMilli(),
            date.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli(),
        )
    }

    fun showCalendarMonth(month: YearMonth) {
        calendarMonthFlow.value = month
        val today = LocalDate.now()
        selectedCalendarDate = if (YearMonth.from(today) == month) today else month.atDay(1)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    val completedInMonth: StateFlow<List<CompletedTaskEntity>> = calendarMonthFlow
        .flatMapLatest { month ->
            val zone = ZoneId.systemDefault()
            container.repository.completedTasksBetween(
                month.atDay(1).atStartOfDay(zone).toInstant().toEpochMilli(),
                month.plusMonths(1).atDay(1).atStartOfDay(zone).toInstant().toEpochMilli(),
            )
        }
        .stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    var quickAddText by mutableStateOf("")

    /** Optional absolute time (epoch millis) for the next task's first reminder. */
    var quickAddFirstWarningAtMillis by mutableStateOf<Long?>(null)

    /** Optional recurrence rule for the next task; requires a first-reminder time. */
    var quickAddRecurrence by mutableStateOf<Recurrence?>(null)

    /** Task whose schedule is being edited in the dialog, if any. */
    var editingTask by mutableStateOf<OpenTaskEntity?>(null)

    /**
     * Task whose wait options are being picked in the anchorless dialog, if any.
     * The row's own snooze button uses a dropdown with local state instead; this
     * is for the reminder notification's "Other…" action, which has no anchor.
     */
    var waitPickerTask by mutableStateOf<OpenTaskEntity?>(null)

    /**
     * Task waiting on an exact date and time. Hosted at the MainScreen top level
     * so scrolling its row out of the list can't dispose the picker.
     */
    var exactWaitTask by mutableStateOf<OpenTaskEntity?>(null)

    /** Task waiting on a typed duration; hosted here for the same reason as [exactWaitTask]. */
    var durationWaitTask by mutableStateOf<OpenTaskEntity?>(null)

    /**
     * Task being closed as done at some earlier moment. Hosted here for the same
     * reason as [exactWaitTask]: the picker outlives its row.
     */
    var donePreviouslyTask by mutableStateOf<OpenTaskEntity?>(null)

    var titleHistory by mutableStateOf<List<String>>(emptyList())
        private set
    val suggestions by derivedStateOf {
        if (quickAddText.isBlank()) emptyList()
        else Fuzzy.rank(quickAddText, titleHistory).filterNot { it.equals(quickAddText, ignoreCase = true) }
    }

    /** Title just removed from suggestions, awaiting its undo snackbar. */
    var dismissedSuggestion by mutableStateOf<String?>(null)

    /** Task just concluded, awaiting its undo snackbar. */
    var concludedTask by mutableStateOf<ConcludedTask?>(null)

    /** Several things just marked done at one earlier moment, awaiting their undo snackbar. */
    var batchConclusion by mutableStateOf<BatchConclusion?>(null)

    /**
     * The "mark done earlier" flow: picking the moment, then ticking what was
     * done at it. Hosted here for the same reason as [exactWaitTask].
     */
    var doneEarlierPicking by mutableStateOf(false)
    var doneEarlierAtMillis by mutableStateOf<Long?>(null)
        private set
    var doneEarlierCandidates by mutableStateOf<DoneEarlierCandidates?>(null)
        private set

    /**
     * Bumped when a task is added, scrolling the list back to the top. A new task
     * fires soonest, so it sorts to the very top — off-screen, and easy to think
     * the add silently failed. Deliberately the only trigger: the list otherwise
     * holds its scroll position through every movement, whether the user acted or
     * a nag fired in the background. Acting on a visible task only reorders rows
     * at or below it, so the view is already right.
     */
    var taskListResetToken by mutableIntStateOf(0)
        private set

    var busy by mutableStateOf(false)
        private set
    var errorMessage by mutableStateOf<String?>(null)

    val devLoginAvailable: Boolean get() = BuildConfig.GOOGLE_WEB_CLIENT_ID.isBlank()

    fun signInWithGoogle(activityContext: Context, baseUrl: String) {
        signIn(baseUrl) { GoogleSignIn.getIdToken(activityContext, BuildConfig.GOOGLE_WEB_CLIENT_ID) }
    }

    /** Backend dev-bypass login for LAN testing before Google OAuth is configured. */
    fun signInAsDev(baseUrl: String) {
        signIn(baseUrl) { "dev-token" }
    }

    private fun signIn(baseUrl: String, idTokenProvider: suspend () -> String) {
        if (baseUrl.isBlank()) {
            errorMessage = s.enterServerUrl
            return
        }
        launchBusy {
            container.session.saveBaseUrl(baseUrl)
            val idToken = idTokenProvider()
            val response = container.apiClient.api().login(LoginRequest(idToken))
            container.session.saveLogin(response.token, response.email, response.settings)
            refresh()
        }
    }

    /**
     * Syncs with the backend. Being offline is normal now, so connectivity
     * errors are only surfaced when the user explicitly asked ([interactive]);
     * everything else (e.g. a rejected session) is always shown.
     */
    fun refresh(interactive: Boolean = false) {
        viewModelScope.launch {
            try {
                container.repository.sync()
            } catch (e: Exception) {
                if (interactive || e !is java.io.IOException) {
                    errorMessage = e.friendly(s)
                }
            }
            titleHistory = container.repository.titles()
        }
    }

    fun addTask(title: String = quickAddText) {
        val trimmed = title.trim()
        if (trimmed.isEmpty()) return
        val firstWarningAtMillis = quickAddFirstWarningAtMillis
        val recurrence = quickAddRecurrence
        if (recurrence != null && firstWarningAtMillis == null) {
            // The UI routes through the date picker first; this is a backstop.
            errorMessage = s.pickStartForRepeating
            return
        }
        quickAddText = ""
        quickAddFirstWarningAtMillis = null
        quickAddRecurrence = null
        launchBusy {
            container.repository.addTask(trimmed, firstWarningAtMillis, recurrence)
            resetTaskList()
            titleHistory = container.repository.titles()
        }
    }

    /** Drops a title from autocomplete. Not [launchBusy]: it mustn't block adding. */
    fun dismissSuggestion(title: String) {
        viewModelScope.launch {
            container.repository.dismissTitle(title)
            titleHistory = container.repository.titles()
            dismissedSuggestion = title
        }
    }

    fun undoDismissSuggestion(title: String) {
        viewModelScope.launch {
            container.repository.restoreTitle(title)
            titleHistory = container.repository.titles()
        }
    }

    /** [atMillis] closes the task as done at an earlier moment; null means now. */
    fun completeTask(id: String, atMillis: Long? = null) {
        viewModelScope.launch {
            concludedTask = container.repository.completeTask(id, atMillis)
        }
    }

    fun cancelTask(id: String) {
        viewModelScope.launch {
            concludedTask = container.repository.cancelTask(id)
        }
    }

    fun pickDoneEarlierAt(atMillis: Long) {
        doneEarlierPicking = false
        viewModelScope.launch {
            doneEarlierCandidates = container.repository.doneEarlierCandidates(atMillis)
            doneEarlierAtMillis = atMillis
        }
    }

    fun closeDoneEarlier() {
        doneEarlierAtMillis = null
        doneEarlierCandidates = null
    }

    suspend fun loadDoneEarlierCandidates(atMillis: Long) = container.repository.doneEarlierCandidates(atMillis)

    fun markDoneEarlier(atMillis: Long, openIds: Collection<String>, completedIds: Collection<String>) {
        closeDoneEarlier()
        viewModelScope.launch {
            batchConclusion = container.repository.completeTasksAt(atMillis, openIds, completedIds)
        }
    }

    fun undoBatchConclusion(batch: BatchConclusion) {
        viewModelScope.launch {
            container.repository.undoBatchConclusion(batch)
        }
    }

    fun undoConclusion(concluded: ConcludedTask) {
        viewModelScope.launch {
            container.repository.undoConclusion(concluded)
        }
    }

    fun beginEditSchedule(task: OpenTaskEntity) {
        editingTask = task
    }

    fun saveSchedule(
        id: String,
        firstWarningAtMillis: Long?,
        repeatIntervalMinutes: Int,
        recurrence: Recurrence?,
    ) {
        editingTask = null
        launchBusy {
            container.repository.editSchedule(id, firstWarningAtMillis, repeatIntervalMinutes, recurrence)
        }
    }

    /**
     * Opens the wait picker for a task named by the reminder notification's
     * "Other…" action. Silently does nothing if the task is already gone — it
     * was completed elsewhere while the notification lingered.
     */
    fun openWaitPicker(id: String) {
        viewModelScope.launch {
            waitPickerTask = container.repository.openTask(id)
        }
    }

    /** Starts a scheduled task nagging now, moving its series on to the next date. */
    fun advanceTask(id: String) {
        viewModelScope.launch {
            container.repository.advanceTask(id)
        }
    }

    fun snoozeTask(id: String, minutes: Int) {
        viewModelScope.launch {
            container.repository.snoozeTask(id, minutes)
        }
    }

    fun snoozeFor(id: String, durationMillis: Long) {
        viewModelScope.launch {
            container.repository.snoozeFor(id, durationMillis)
        }
    }

    fun snoozeUntil(id: String, atMillis: Long) {
        viewModelScope.launch {
            container.repository.snoozeUntil(id, atMillis)
        }
    }

    private fun resetTaskList() {
        taskListResetToken++
    }

    fun pauseNotifications(minutes: Int) {
        viewModelScope.launch {
            container.repository.pauseNotifications(minutes)
        }
    }

    fun pauseNotificationsUntil(atMillis: Long) {
        viewModelScope.launch {
            container.repository.pauseNotificationsUntil(atMillis)
        }
    }

    fun resumeNotifications() {
        viewModelScope.launch {
            container.repository.resumeNotifications()
        }
    }

    /**
     * Commits everything the Settings screen holds in one go, whether from its
     * Apply button or from leaving the screen. Sound, stream and language stay
     * on the device; the rest syncs.
     */
    fun saveSettings(
        initialDelayMinutes: Int,
        repeatIntervalMinutes: Int,
        waitMinutes: List<Int>,
        defaultWaitIndex: Int,
        quietHours: List<QuietRange>,
        minNotificationGapSeconds: Int,
        notificationSound: NotificationSound,
        soundStream: SoundStream,
        language: LanguagePreference,
        multipleRings: MultipleRings,
        onDone: () -> Unit,
    ) {
        launchBusy {
            container.repository.updateSettings(
                SettingsDto(
                    initialDelayMinutes, repeatIntervalMinutes, waitMinutes, defaultWaitIndex,
                    quietHours.map { it.toString() },
                ),
            )
            // Saved separately: these stay on the device instead of syncing.
            container.repository.updateNotificationGapSeconds(minNotificationGapSeconds)
            container.repository.updateNotificationSound(notificationSound)
            container.repository.updateSoundStream(soundStream)
            container.repository.updateLanguage(language)
            container.repository.updateMultipleRings(multipleRings)
            onDone()
        }
    }

    fun changeServerUrl(url: String) {
        launchBusy {
            container.repository.changeServer(url)
        }
    }

    fun signOut() {
        launchBusy {
            container.repository.signOut()
            container.session.clear()
            quickAddText = ""
            quickAddFirstWarningAtMillis = null
            quickAddRecurrence = null
            editingTask = null
            titleHistory = emptyList()
        }
    }

    fun showTestNotification() {
        launchBusy {
            container.repository.showTestNotification()
        }
    }

    fun canScheduleExactAlarms(): Boolean = container.scheduler.canScheduleExact()

    var crashLogSummary by mutableStateOf(CrashLogSummary(0, null))
        private set

    fun refreshCrashLog() {
        viewModelScope.launch {
            crashLogSummary = withContext(Dispatchers.IO) { container.crashLog.summary() }
        }
    }

    suspend fun crashLogText(): String = withContext(Dispatchers.IO) { container.crashLog.read() }

    fun clearCrashLog() {
        viewModelScope.launch {
            withContext(Dispatchers.IO) { container.crashLog.clear() }
            refreshCrashLog()
        }
    }

    private fun launchBusy(block: suspend () -> Unit) {
        viewModelScope.launch {
            busy = true
            try {
                block()
            } catch (e: Exception) {
                errorMessage = e.friendly(s)
            } finally {
                busy = false
            }
        }
    }

    companion object {
        fun factory(container: AppContainer): ViewModelProvider.Factory = viewModelFactory {
            initializer { AppViewModel(container) }
        }
    }
}

private fun Exception.friendly(s: Strings): String = when (this) {
    is java.net.ConnectException, is java.net.SocketTimeoutException -> s.cannotReachServer
    is retrofit2.HttpException -> when (code()) {
        401 -> s.sessionRejected
        else -> s.serverError(code())
    }
    is InvalidServerUrlException -> if (blank) s.enterServerUrl else s.invalidServerUrl
    else -> message ?: s.somethingWentWrong
}
