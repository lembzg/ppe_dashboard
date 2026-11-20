/*
 * The safety score of a window (a day, a shift, a week...): 100 minus the
 * severity points of every violation in it, floored at 0. A site's baseline
 * (score_configs.baseline_score, default 100) is the points it can absorb before
 * scoring 0, so the score is scaled to stay out of 100:
 *
 *   score = round(100 * max(0, baseline - points) / baseline)
 *
 * With the default baseline of 100 that is simply max(0, 100 - points).
 * supabase/migrations/*_benchmark.sql computes the same score in SQL.
 */
export const DEFAULT_BASELINE = 100;

export function scoreOf(points, baseline = DEFAULT_BASELINE) {
  return Math.round((100 * Math.max(0, baseline - points)) / baseline);
}
