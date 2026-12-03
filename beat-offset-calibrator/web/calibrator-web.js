'use strict';

// 浏览器端同构校准逻辑：与 src/calibrator.js 同算法，
// 实时敲击在本地直接结算，避免网络往返污染时间戳。
(function (global) {
  const DEFAULT_WINDOW_MS = 150;
  const DEFAULT_AMBIG_BAND_MS = 12;
  const DEFAULT_MAD_K = 3;

  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  const mean = (xs) => (xs.length ? sum(xs) / xs.length : NaN);
  function stdev(xs) {
    if (xs.length < 2) return NaN;
    const m = mean(xs);
    return Math.sqrt(sum(xs.map((x) => (x - m) ** 2)) / (xs.length - 1));
  }
  function median(xs) {
    const a = [...xs].sort((p, q) => p - q);
    const n = a.length, mid = n >> 1;
    return n % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
  }
  function mad(xs) {
    const med = median(xs);
    return 1.4826 * median(xs.map((x) => Math.abs(x - med)));
  }

  const T_TABLE = { 1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228 };
  function tCritical(df) { return T_TABLE[Math.min(df, 10)] ?? (df >= 30 ? 1.96 : 2.04); }

  function matchTapsToBeats(taps, beatTimes, opts = {}) {
    const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
    const ambigBand = opts.ambiguousBandMs ?? DEFAULT_AMBIG_BAND_MS;
    const candidates = [], unmatchedTaps = [];
    for (const tapTime of taps) {
      const dists = beatTimes
        .map((beatTime, beatIndex) => ({ beatIndex, beatTime, d: tapTime - beatTime, abs: Math.abs(tapTime - beatTime) }))
        .sort((a, b) => a.abs - b.abs);
      const nearest = dists[0], second = dists[1];
      if (!nearest || nearest.abs > windowMs) { unmatchedTaps.push(tapTime); continue; }
      const ambiguous = !!second && second.abs <= windowMs && Math.abs(nearest.abs - second.abs) <= ambigBand;
      candidates.push({ beatIndex: nearest.beatIndex, beatTime: nearest.beatTime, tapTime, residual: r4(nearest.d), ambiguous });
    }
    const byBeat = new Map(), extra = [];
    for (const c of candidates) {
      if (!byBeat.has(c.beatIndex)) byBeat.set(c.beatIndex, c);
      else {
        const prev = byBeat.get(c.beatIndex);
        if (Math.abs(c.residual) < Math.abs(prev.residual)) { extra.push(prev.tapTime); byBeat.set(c.beatIndex, c); }
        else extra.push(c.tapTime);
      }
    }
    const matches = [...byBeat.values()].sort((a, b) => a.beatIndex - b.beatIndex);
    const used = new Set(matches.map((m) => m.beatIndex));
    const missedBeats = beatTimes.map((beatTime, beatIndex) => ({ beatIndex, beatTime })).filter((b) => !used.has(b.beatIndex));
    return { matches, unambiguous: matches.filter((m) => !m.ambiguous), ambiguous: matches.filter((m) => m.ambiguous), unmatchedTaps: [...unmatchedTaps, ...extra], missedBeats };
  }

  function splitOutliers(residuals, k = DEFAULT_MAD_K) {
    if (residuals.length < 3) return { inliers: [...residuals], outliers: [], center: mean(residuals), scale: NaN };
    const center = median(residuals), scale = mad(residuals);
    const inliers = [], outliers = [];
    for (const r of residuals) {
      if (scale > 1e-9 && Math.abs(r - center) > k * scale) outliers.push(r);
      else if (!(scale > 1e-9) && r !== center) outliers.push(r);
      else inliers.push(r);
    }
    return { inliers, outliers, center, scale };
  }

  function estimateFixedDelay(taps, beatTimes, opts = {}) {
    const aligned = matchTapsToBeats(taps, beatTimes, opts);
    const pool = aligned.unambiguous.length ? aligned.unambiguous : aligned.matches;
    const residuals = pool.map((m) => m.residual);
    const { inliers, outliers, center, scale } = splitOutliers(residuals);
    const n = inliers.length;
    const offsetMs = mean(inliers);
    const jitterMs = stdev(inliers);
    const se = n > 1 ? jitterMs / Math.sqrt(n) : NaN;
    const half = n > 1 ? tCritical(n - 1) * se : NaN;
    return {
      method: 'grid-mad', n,
      offsetMs: r4(offsetMs), offsetMedian: r4(median(inliers)),
      jitterMs: Number.isNaN(jitterMs) ? null : r4(jitterMs),
      confidenceInterval: Number.isNaN(half) ? null : { level: 0.95, low: r4(offsetMs - half), high: r4(offsetMs + half), halfWidth: r4(half), standardError: r4(se), df: n - 1 },
      robustCenter: r4(center), robustScale: Number.isNaN(scale) ? null : r4(scale),
      inlierResiduals: inliers.map(r4), outlierResiduals: outliers.map(r4),
      matches: pool, ambiguous: aligned.ambiguous, unmatchedTaps: aligned.unmatchedTaps, missedBeats: aligned.missedBeats,
    };
  }

  function buildHistogram(residuals, binMs = 10) {
    if (!residuals.length) return { binMs, bins: [], mean: null };
    const lo = Math.floor((Math.min(...residuals) - 20) / binMs) * binMs;
    const hi = Math.ceil((Math.max(...residuals) + 20) / binMs) * binMs;
    const bins = [];
    for (let edge = lo; edge < hi; edge += binMs) {
      bins.push({ edge, label: `${edge}..${edge + binMs}`, count: residuals.filter((r) => r >= edge && r < edge + binMs).length });
    }
    return { binMs, bins, mean: r4(mean(residuals)), median: r4(median(residuals)), stdev: r4(stdev(residuals)) };
  }

  global.WebCalib = { matchTapsToBeats, estimateFixedDelay, buildHistogram, median, mean, stdev, r4 };
})(window);
