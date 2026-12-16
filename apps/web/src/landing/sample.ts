// The landing page's sample year: a synthetic contribution calendar, labelled "Sample" wherever it is drawn. It is
// generated, never read from any account, so the page claims nothing about a real person.

export const SAMPLE_WEEKS = 53;
export const SAMPLE_DAYS = 7;

export interface SampleYear {
  /** levels[week][day], 0 (none) to 4 (most). */
  levels: number[][];
  /** The single busiest day, drawn as the year's record. */
  record: { week: number; day: number };
}

/** A fixed, plausible year: quieter weekends, a slow August, a busy autumn. Same output on every call. */
export function sampleYear(): SampleYear {
  let seed = 0x2f5486;
  const next = () => {
    // xorshift32: deterministic, no Math.random, so server and test renders agree.
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
  const levels: number[][] = [];
  for (let w = 0; w < SAMPLE_WEEKS; w += 1) {
    const season = w >= 30 && w <= 34 ? 0.35 : w >= 36 && w <= 48 ? 1.25 : 1;
    const week: number[] = [];
    for (let d = 0; d < SAMPLE_DAYS; d += 1) {
      const weekend = d === 0 || d === 6 ? 0.4 : 1;
      const v = next() * season * weekend;
      week.push(v < 0.25 ? 0 : v < 0.5 ? 1 : v < 0.72 ? 2 : v < 0.9 ? 3 : 4);
    }
    levels.push(week);
  }
  const record = { week: 41, day: 3 };
  (levels[record.week] as number[])[record.day] = 4;
  return { levels, record };
}
