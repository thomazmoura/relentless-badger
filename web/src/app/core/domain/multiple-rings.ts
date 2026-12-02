/**
 * How many times one nag is posted in a row — the port of Android's
 * `data/MultipleRings.kt`. Watch bridges such as the QCY app buzz once per post
 * and ignore everything a notification declares about itself, so re-posting is
 * the only way to make a nag land harder on the wrist.
 */
export type RingMode = 'none' | 'fixed' | 'dynamic';

export const RING_MODES: readonly RingMode[] = ['none', 'fixed', 'dynamic'];

export const FIXED_RINGS_RANGE = { min: 1, max: 10 } as const;
export const DYNAMIC_MIN_RINGS_RANGE = { min: 1, max: 3 } as const;
export const DYNAMIC_MAX_RINGS_RANGE = { min: 3, max: 10 } as const;

/** Gap between two rings of one nag; a second apart lands as separate buzzes. */
export const RING_INTERVAL_MILLIS = 1_000;

/**
 * The multiple-rings setting. Local to this browser, like the sound: how a
 * paired watch buzzes says nothing about any other device.
 */
export interface MultipleRings {
  readonly mode: RingMode;
  readonly fixedCount: number;
  readonly dynamicMin: number;
  readonly dynamicMax: number;
}

export const DEFAULT_MULTIPLE_RINGS: MultipleRings = {
  mode: 'none',
  fixedCount: 3,
  dynamicMin: 1,
  dynamicMax: 5,
};

/** Every whole number in [range], for the settings menus. */
export function ringOptions(range: { readonly min: number; readonly max: number }): number[] {
  return Array.from({ length: range.max - range.min + 1 }, (_, i) => range.min + i);
}

/**
 * How many times a nag rings for a task snoozed [snoozeCount] times in its
 * current occurrence: always fixedCount when fixed; when dynamic, one more per
 * snooze from dynamicMin, never past dynamicMax.
 */
export function ringsFor(rings: MultipleRings, snoozeCount: number): number {
  switch (rings.mode) {
    case 'fixed':
      return clamp(rings.fixedCount, FIXED_RINGS_RANGE);
    case 'dynamic': {
      const min = clamp(rings.dynamicMin, DYNAMIC_MIN_RINGS_RANGE);
      const max = clamp(rings.dynamicMax, DYNAMIC_MAX_RINGS_RANGE);
      return Math.min(min + Math.max(snoozeCount, 0), max);
    }
    default:
      return 1;
  }
}

function clamp(value: number, range: { readonly min: number; readonly max: number }): number {
  return Math.min(Math.max(value, range.min), range.max);
}
