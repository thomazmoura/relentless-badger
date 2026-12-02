package com.relentlessbadger.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.relentlessbadger.app.data.DYNAMIC_MAX_RINGS_RANGE
import com.relentlessbadger.app.data.DYNAMIC_MIN_RINGS_RANGE
import com.relentlessbadger.app.data.FIXED_RINGS_RANGE
import com.relentlessbadger.app.data.MultipleRings
import com.relentlessbadger.app.data.RingMode

/**
 * The Multiple rings picker: off, a fixed count, or a count that grows with
 * each snooze. Every number is picked from a menu of its allowed range, so the
 * setting can never hold a value the ring maths would have to correct.
 */
@Composable
fun MultipleRingsSetting(
    current: MultipleRings,
    onChange: (MultipleRings) -> Unit,
) {
    val s = LocalStrings.current

    PickerRow(
        label = s.multipleRings,
        value = ringModeLabel(current.mode, s),
        options = RingMode.entries,
        optionLabel = { ringModeLabel(it, s) },
        onChosen = { onChange(current.copy(mode = it)) },
    )
    Text(
        s.multipleRingsIntro,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )

    when (current.mode) {
        RingMode.None -> Unit
        RingMode.Fixed -> PickerRow(
            label = s.ringsPerReminder,
            value = current.fixedCount.toString(),
            options = FIXED_RINGS_RANGE.toList(),
            optionLabel = { it.toString() },
            onChosen = { onChange(current.copy(fixedCount = it)) },
        )
        RingMode.Dynamic -> {
            PickerRow(
                label = s.ringsAtFirst,
                value = current.dynamicMin.toString(),
                options = DYNAMIC_MIN_RINGS_RANGE.toList(),
                optionLabel = { it.toString() },
                onChosen = { onChange(current.copy(dynamicMin = it)) },
            )
            PickerRow(
                label = s.ringsAtMost,
                value = current.dynamicMax.toString(),
                options = DYNAMIC_MAX_RINGS_RANGE.toList(),
                optionLabel = { it.toString() },
                onChosen = { onChange(current.copy(dynamicMax = it)) },
            )
            Text(
                s.ringsDynamicHint,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun <T> PickerRow(
    label: String,
    value: String,
    options: List<T>,
    optionLabel: (T) -> String,
    onChosen: (T) -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
    ) {
        Text(label, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
        Box {
            TextButton(onClick = { menuOpen = true }) {
                Text(value)
                Icon(Icons.Filled.ArrowDropDown, contentDescription = null)
            }
            DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                options.forEach { option ->
                    DropdownMenuItem(
                        text = { Text(optionLabel(option)) },
                        onClick = {
                            menuOpen = false
                            onChosen(option)
                        },
                    )
                }
            }
        }
    }
}

private fun ringModeLabel(mode: RingMode, strings: Strings): String = when (mode) {
    RingMode.None -> strings.ringsNone
    RingMode.Fixed -> strings.ringsFixed
    RingMode.Dynamic -> strings.ringsDynamic
}
