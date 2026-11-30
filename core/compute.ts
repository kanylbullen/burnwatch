/**
 * Burn-rate + forecast math.
 *
 * Input is a time series of `used_percentage` samples for one rate-limit
 * window, all sharing the same `resets_at`. Percentage climbs monotonically
 * inside a window and drops to ~0 when the window rolls over.
 *
 * Gaps in the series are *meaningful*: samples only arrive while Claude Code
 * is running, and usage only accrues while it runs. So a 6-hour gap is 6 hours
 * of genuinely zero burn, not missing data. Every rate below is therefore
 * computed against wall-clock elapsed time, never against sample count.
 */

export type Sample = {
  ts: number; // epoch seconds
  pct: number; // 0-100
  resets_at: number; // epoch seconds
};

export type Verdict = "speed_up" | "on_pace" | "runs_out" | "unknown";

export type WindowState = {
  pct: number;
  resets_at: number;
  resets_in_s: number;
  /** Nominal window length, so clients can place an even-pace reference mark. */
  window_length_s: number;
  /** Observed burn over the lookback, in percentage points per hour. */
  rate_pct_per_h: number;
  /** Burn needed from now to land exactly on 100% at reset. */
  required_pct_per_h: number;
  /** rate / required. <1 means you will not use the whole allowance. */
  pace_ratio: number;
  verdict: Verdict;
  /** Only when verdict === "speed_up": multiplier needed to max out. */
  speed_up_x: number | null;
  /** Only when verdict === "runs_out": epoch seconds the allowance hits 100%. */
  runs_out_at: number | null;
  /** Only when verdict === "runs_out": how long before reset it runs dry. */
  early_by_s: number | null;
  /** Percentage points accrued since local midnight. */
  used_today_pct: number | null;
  samples: number;
  /**
   * Seconds since the percentage last moved. This is an idleness signal, not a
   * health signal — collectors keep reporting through a flat stretch, and those
   * repeats are deduped away. For liveness use `last_contact_s` on the reply.
   */
  last_change_s: number;
};

const H = 3600;

/**
 * Shortest span that can support a rate. Two readings seconds apart at the
 * start of a window would otherwise divide a real delta by almost nothing and
 * forecast an immediate run-out.
 */
const MIN_SPAN_S = 300;

/**
 * Forces the series to climb, by carrying a running maximum forward.
 *
 * Usage inside a window only ever increases, but readings arrive from many
 * machines and a lagging one reports a percentage from minutes ago. Taken at
 * face value that dip drags the current reading backwards, halves the measured
 * burn and can cancel a run-out warning.
 */
function monotonic(samples: Sample[]): Sample[] {
  let high = -Infinity;
  return samples.map((s) => {
    high = Math.max(high, s.pct);
    return high === s.pct ? s : { ...s, pct: high };
  });
}

/**
 * How far the percentage must fall, below the highest reading so far, to be a
 * reset and not a lagging machine. A lagging reading is minutes old and a few
 * points low; a reset zeroes the usage, whether or not `resets_at` moves.
 */
export const RESET_DROP = 10;

/**
 * The readings that still count: everything from the last reset on, without
 * the stale readings around it. Returns them, and whether a reset was found.
 *
 * A drop of more than RESET_DROP below the highest reading is either a reset
 * or a machine reporting a figure it cached before the latest climb, and only
 * the readings after it can tell which. A drop that brings a new `resets_at`
 * is a reset at once, since a cached figure cannot carry a boundary it never
 * saw. One that keeps the boundary is a reset when the next reading, or the
 * one after it, is also down there; otherwise it is dropped. Until a reading
 * follows, a lone drop is held back, so the display waits for a second reading
 * after a real reset rather than lurching on a stale one.
 *
 * After a reset, a reading that jumps more than RESET_DROP back up to the old
 * level is a figure cached from before the reset and is dropped too. Usage
 * climbs gradually, so a genuine return to that level never jumps.
 *
 * Judged across every `resets_at`, because a reset does not promise a later
 * boundary. If it keeps the old one, the running maximum would otherwise hold
 * the old figure for the rest of the window; if it moves the boundary earlier,
 * "furthest in the future" would keep choosing the dead window.
 */
function sinceReset(sorted: Sample[]): { series: Sample[]; reset: boolean } {
  let series: Sample[] = [];
  let reset = false;
  let high = -Infinity;
  let highResetsAt = NaN;
  let cutoff = Infinity;
  sorted.forEach((s, i) => {
    const prev = series[series.length - 1];
    if (s.pct >= cutoff && prev !== undefined && s.pct > prev.pct + RESET_DROP) {
      return; // cached before the reset
    }
    const floor = high - RESET_DROP;
    if (s.pct < floor) {
      const lasting = s.resets_at !== highResetsAt ||
        sorted.slice(i + 1, i + 3).some((t) => t.pct < floor);
      if (!lasting) return; // a lagging machine
      reset = true;
      cutoff = floor;
      high = s.pct;
      highResetsAt = s.resets_at;
      series = [s];
      return;
    }
    if (s.pct >= high) {
      high = s.pct;
      highResetsAt = s.resets_at;
    }
    series.push(s);
  });
  return { series, reset };
}

/** Newest sample at or before `at`. Assumes the series is already monotonic. */
function sampleAt(samples: Sample[], at: number): Sample | null {
  let found: Sample | null = null;
  for (const s of samples) {
    if (s.ts <= at) found = s;
    else break;
  }
  return found;
}

/**
 * Average burn over the lookback window, in points/hour.
 *
 * Measures to `now`, not to the newest sample: the quiet hours after you stop
 * coding are part of your pace, and ending the span at the last sample would
 * report a burst rate that never decays while you are away.
 *
 * When the series does not reach a full lookback back, it measures across
 * whatever span is actually observed. Anchoring instead at the window's 0%
 * start would average a recent burst over days of history and forecast far
 * too slow a burn.
 *
 * The anchor is dated by when its reading was actually taken, never by the
 * start of the lookback. With sparse samples the newest reading at-or-before
 * that boundary can be hours older than the boundary itself, and pretending
 * otherwise divides a delta accumulated over that whole stretch by the
 * lookback alone — inflating the pace and inventing run-out warnings.
 */
function burnRate(samples: Sample[], now: number, lookbackS: number): number {
  if (samples.length === 0) return 0;
  const latest = samples[samples.length - 1];

  const anchor = sampleAt(samples, now - lookbackS) ?? samples[0];
  const elapsed = now - anchor.ts;
  if (elapsed < MIN_SPAN_S) return 0;

  const delta = latest.pct - anchor.pct;
  // The series is monotonic by construction, so this cannot go negative — but
  // stay defensive rather than emit a negative rate if that ever changes.
  if (delta < 0) return 0;
  return (delta / elapsed) * H;
}

/** Start of the local day containing `ts`, as epoch seconds. */
export function localMidnight(ts: number, timeZone: string): number {
  const d = new Date(ts * 1000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  // Seconds elapsed in the local day, subtracted from the instant itself.
  const secsIntoDay = (g("hour") % 24) * H + g("minute") * 60 + g("second");
  return ts - secsIntoDay;
}

export type ComputeOpts = {
  now: number;
  timeZone: string;
  /** How far back to measure current pace. */
  lookbackS: number;
  /** Window length, used to infer where the current window started. */
  windowLengthS: number;
  /** Below this pace ratio the verdict is "speed_up" rather than "on_pace". */
  onPaceLow: number;
  /** Above this ratio it is "runs_out". */
  onPaceHigh: number;
};

export function computeWindow(
  all: Sample[],
  opts: ComputeOpts,
): WindowState | null {
  if (all.length === 0) return null;

  const { now, lookbackS } = opts;
  // A reading taken after its own window ended describes a window that no
  // longer exists: a machine that had not caught up with the rollover. Left
  // in, it would look like the old level returning and the next live reading
  // like a reset.
  const everything = all
    .filter((s) => s.resets_at > s.ts)
    .sort((a, b) => a.ts - b.ts);
  const { series: sorted, reset } = sinceReset(everything);
  if (sorted.length === 0) return null;

  // The current window is the one reaching furthest into the future, not the
  // one named by the newest sample: a lagging machine can deliver an old
  // window's `resets_at` with a fresh timestamp, and taking that at face value
  // would resurrect a dead window and discard the real history.
  const currentResetsAt = Math.max(...sorted.map((s) => s.resets_at));

  // Past its reset the window no longer exists, and no reading has arrived for
  // its successor. Publishing the old percentage here is what made the widget
  // show a stale figure with "0M TO RESET" all night, and — once the required
  // pace divided by a zero remainder — announce MAXED OUT at any percentage.
  // Having no reading is the truth, and the clients already render it.
  if (currentResetsAt <= now) return null;

  const samples = monotonic(
    sorted.filter((s) => s.resets_at === currentResetsAt),
  );
  const latest = samples[samples.length - 1];
  const windowStart = currentResetsAt - opts.windowLengthS;

  const resetsInS = currentResetsAt - now;
  const remainingPct = Math.max(0, 100 - latest.pct);

  const rate = burnRate(samples, now, lookbackS);
  const requiredRate = resetsInS > 0 ? (remainingPct / resetsInS) * H : Infinity;

  const paceRatio = requiredRate > 0 && Number.isFinite(requiredRate)
    ? rate / requiredRate
    : rate > 0
    ? Infinity
    : 0;

  let verdict: Verdict;
  let speedUpX: number | null = null;
  let runsOutAt: number | null = null;
  let earlyByS: number | null = null;

  if (remainingPct <= 0) {
    verdict = "runs_out";
    runsOutAt = now;
    earlyByS = resetsInS;
  } else if (rate <= 0) {
    verdict = "speed_up";
    speedUpX = null; // Cannot scale a zero pace into a finite multiplier.
  } else if (paceRatio > opts.onPaceHigh) {
    verdict = "runs_out";
    const hoursTo100 = remainingPct / rate;
    runsOutAt = Math.round(now + hoursTo100 * H);
    earlyByS = Math.max(0, latest.resets_at - runsOutAt);
  } else if (paceRatio < opts.onPaceLow) {
    verdict = "speed_up";
    speedUpX = requiredRate / rate;
  } else {
    verdict = "on_pace";
  }

  // Today's accrual.
  //
  // The old code read a missing sample at midnight as "the window stood at 0%",
  // which is only true when the window opened today. Whenever the series simply
  // did not reach that far back — a fresh install, a restart, a gap — it
  // reported the entire window total as today's, and the widget claimed
  // "+60% USED TODAY" for something closer to 4%.
  const midnight = localMidnight(now, opts.timeZone);
  let usedToday: number | null;
  if (windowStart >= midnight || (reset && sorted[0].ts >= midnight)) {
    // The window opened, or was reset, after midnight, so everything counted
    // in it was spent today.
    usedToday = latest.pct;
  } else {
    const atMidnight = sampleAt(samples, midnight);
    usedToday =
      atMidnight === null ? null : Math.max(0, latest.pct - atMidnight.pct);
  }

  return {
    pct: latest.pct,
    resets_at: latest.resets_at,
    resets_in_s: resetsInS,
    window_length_s: opts.windowLengthS,
    rate_pct_per_h: round(rate, 4),
    required_pct_per_h: Number.isFinite(requiredRate)
      ? round(requiredRate, 4)
      : 0,
    pace_ratio: Number.isFinite(paceRatio) ? round(paceRatio, 4) : 0,
    verdict,
    speed_up_x: speedUpX === null ? null : round(speedUpX, 2),
    runs_out_at: runsOutAt,
    early_by_s: earlyByS,
    used_today_pct: usedToday === null ? null : round(usedToday, 2),
    samples: samples.length,
    last_change_s: Math.max(0, now - latest.ts),
  };
}

function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
