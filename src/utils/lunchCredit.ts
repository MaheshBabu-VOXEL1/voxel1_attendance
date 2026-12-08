/**
 * Lunch break (1:00–3:30 pm). With automatic attendance a person is checked out when they leave the
 * office for lunch and checked in again when they come back; the lunch time in that gap still counts
 * towards the day's hours. Only a gap between two sessions earns it, so someone who leaves for lunch
 * and does not come back is not credited.
 */
export const LUNCH_START_MIN = 13 * 60;
export const LUNCH_END_MIN = 15 * 60 + 30;

/** Minutes of the lunch break that fall inside a gap between two sessions (minutes since midnight). */
export function lunchCreditMinutes(gapStartM: number, gapEndM: number): number {
  return Math.max(0, Math.min(gapEndM, LUNCH_END_MIN) - Math.max(gapStartM, LUNCH_START_MIN));
}
