package com.relentlessbadger.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalContext
import java.util.Calendar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.relentlessbadger.app.data.DoneEarlierCandidates

/**
 * Second step of "mark done earlier": with the moment picked, tick everything
 * that was done at it. Open tasks get completed there; completions already
 * recorded get moved there — the Done tapped this morning for last night's work.
 * Nothing starts ticked, since a stray confirm would close tasks still owed.
 */
@Composable
internal fun DoneEarlierDialog(
    atMillis: Long,
    candidates: DoneEarlierCandidates,
    use24Hour: Boolean,
    loadCandidates: suspend (Long) -> DoneEarlierCandidates,
    onDismiss: () -> Unit,
    onConfirm: (atMillis: Long, openIds: List<String>, completedIds: List<String>) -> Unit,
) {
    val s = LocalStrings.current
    var moment by remember { mutableStateOf(atMillis) }
    var cutoff by remember { mutableStateOf<Long?>(null) }
    var currentCandidates by remember { mutableStateOf(candidates) }
    var loadedMoment by remember { mutableStateOf(atMillis) }
    LaunchedEffect(moment) {
        if (moment != loadedMoment) {
            currentCandidates = loadCandidates(moment)
            loadedMoment = moment
        }
    }
    val openPicked = remember { mutableStateListOf<String>() }
    val completedPicked = remember { mutableStateListOf<String>() }
    val visibleOpen = currentCandidates.openStartedBefore(cutoff)
    val selectedOpen = visibleOpen.map { it.id }.filter { it in openPicked }
    val selectedCompleted = currentCandidates.completed.map { it.id }.filter { it in completedPicked }
    val count = selectedOpen.size + selectedCompleted.size

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(s.doneEarlierAt(formatDateTime(moment, use24Hour, s))) },
        text = {
            Column(Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState())) {
                MomentFields(s.completionTime, moment, use24Hour) { moment = it }
                MomentFields(s.remindersStartedBefore, cutoff, use24Hour, moment) { cutoff = it }
                Text(s.remindersStartedBeforeHint, style = MaterialTheme.typography.bodySmall)
                if (cutoff != null) {
                    TextButton(onClick = { cutoff = null }) { Text(s.clear) }
                }
                if (visibleOpen.isEmpty() && currentCandidates.completed.isEmpty()) {
                    Text(s.nothingToMark, style = MaterialTheme.typography.bodyMedium)
                }
                if (visibleOpen.isNotEmpty()) {
                    TaskSectionHeader(s.doneEarlierOpen)
                    visibleOpen.forEach { task ->
                        CheckRow(
                            title = task.title,
                            supporting = null,
                            checked = task.id in openPicked,
                            onToggle = { openPicked.toggle(task.id) },
                        )
                    }
                }
                if (currentCandidates.completed.isNotEmpty()) {
                    TaskSectionHeader(s.doneEarlierAlreadyDone)
                    currentCandidates.completed.forEach { done ->
                        CheckRow(
                            title = done.title,
                            supporting = s.doneAtTime(formatDateTime(done.completedAtMillis, use24Hour, s)),
                            checked = done.id in completedPicked,
                            onToggle = { completedPicked.toggle(done.id) },
                        )
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = count > 0 && loadedMoment == moment,
                onClick = { onConfirm(moment, selectedOpen, selectedCompleted) },
            ) { Text(s.markNDone(count)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(s.cancel) }
        },
    )
}

@Composable
private fun CheckRow(title: String, supporting: String?, checked: Boolean, onToggle: () -> Unit) {
    ListItem(
        headlineContent = { Text(title, maxLines = 2, overflow = TextOverflow.Ellipsis) },
        supportingContent = supporting?.let { { Text(it) } },
        leadingContent = { Checkbox(checked = checked, onCheckedChange = { onToggle() }) },
        // The dialog's own surface shows through, rather than a list-coloured band.
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = Modifier.clickable(onClick = onToggle),
    )
}

private fun MutableList<String>.toggle(id: String) {
    if (!remove(id)) add(id)
}

/** Date and time can each be adjusted directly without replaying the two-step flow. */
@Composable
private fun MomentFields(label: String, millis: Long?, use24Hour: Boolean, fallbackMillis: Long = System.currentTimeMillis(), onChanged: (Long) -> Unit) {
    val context = LocalContext.current
    val s = LocalStrings.current
    val calendar = Calendar.getInstance().apply { timeInMillis = millis ?: fallbackMillis }
    Text(label, style = MaterialTheme.typography.labelLarge)
    Text(millis?.let { formatDateTime(it, use24Hour, s) } ?: s.anyStartTime, style = MaterialTheme.typography.bodyMedium)
    Row {
        TextButton(onClick = {
            android.app.DatePickerDialog(context, { _, year, month, day ->
                val changed = calendar.clone() as Calendar
                changed.set(year, month, day)
                onChanged(changed.timeInMillis)
            }, calendar.get(Calendar.YEAR), calendar.get(Calendar.MONTH), calendar.get(Calendar.DAY_OF_MONTH)).show()
        }) { Text(s.date) }
        TextButton(onClick = {
            android.app.TimePickerDialog(context, { _, hour, minute ->
                val changed = calendar.clone() as Calendar
                changed.set(Calendar.HOUR_OF_DAY, hour)
                changed.set(Calendar.MINUTE, minute)
                changed.set(Calendar.SECOND, 0)
                changed.set(Calendar.MILLISECOND, 0)
                onChanged(changed.timeInMillis)
            }, calendar.get(Calendar.HOUR_OF_DAY), calendar.get(Calendar.MINUTE), use24Hour).show()
        }) { Text(s.time) }
    }
}
