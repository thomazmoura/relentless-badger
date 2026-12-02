package com.relentlessbadger.app.data

/**
 * How many times one nag is posted in a row. Watch bridges such as the QCY app
 * buzz once per post and ignore everything a notification declares about
 * itself (call category, insistent flag), so re-posting is the only way to make
 * a nag land harder on the wrist.
 */
enum class RingMode(val storageKey: String) {
    None("none"),
    Fixed("fixed"),
    Dynamic("dynamic"),
    ;

    companion object {
        fun parse(key: String?): RingMode = entries.firstOrNull { it.storageKey == key } ?: None
    }
}

val FIXED_RINGS_RANGE = 1..10
val DYNAMIC_MIN_RINGS_RANGE = 1..3
val DYNAMIC_MAX_RINGS_RANGE = 3..10

/**
 * Gap between two rings of one nag. A second apart is what the QCY watch was
 * seen to turn into separate buzzes; it is also how long the next nag waits
 * per extra ring before the notification gap starts counting.
 */
const val RING_INTERVAL_MILLIS = 1_000L

/**
 * The multiple-rings setting. Local to the device, like the sound: how a watch
 * paired with this phone buzzes says nothing about any other device.
 */
data class MultipleRings(
    val mode: RingMode = RingMode.None,
    val fixedCount: Int = 3,
    val dynamicMin: Int = 1,
    val dynamicMax: Int = 5,
) {
    /**
     * How many times a nag rings for a task snoozed [snoozeCount] times in its
     * current occurrence: always [fixedCount] when fixed; when dynamic, one more
     * per snooze from [dynamicMin], never past [dynamicMax].
     */
    fun ringsFor(snoozeCount: Int): Int = when (mode) {
        RingMode.None -> 1
        RingMode.Fixed -> fixedCount.coerceIn(FIXED_RINGS_RANGE)
        RingMode.Dynamic -> {
            val min = dynamicMin.coerceIn(DYNAMIC_MIN_RINGS_RANGE)
            val max = dynamicMax.coerceIn(DYNAMIC_MAX_RINGS_RANGE)
            (min + snoozeCount.coerceAtLeast(0)).coerceAtMost(max)
        }
    }
}
