'use strict';

// 校准器：把输入击打对齐到校准音拍点，分离“整体时差（设备固定延迟）”
// 与“离群击打（漏拍/多敲）”，交付延迟估计与置信区间。
const stats = require('./model');
const { estimatePeriod } = require('./clock');

const DEFAULT_WINDOW_MS = 150;       // 命中/对齐窗口
const DEFAULT_AMBIG_BAND_MS = 12;    // 相邻拍距离差小于该值视为歧义，退回补敲
const DEFAULT_MAD_K = 3;             // MAD 离群阈值

// 残差约定：residual = tapTime - beatTime；正值=偏晚（设备慢/玩家晚）
function matchTapsToBeats(taps, beatTimes, opts = {}) {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const ambigBand = opts.ambiguousBandMs ?? DEFAULT_AMBIG_BAND_MS;
  const candidates = [];
  const unmatchedTaps = [];

  // 每个敲击找最近/次近拍：两候选近等距（夹点）即歧义，不强行唯一归属
  for (const tapTime of taps) {
    const dists = beatTimes
      .map((beatTime, beatIndex) => ({ beatIndex, beatTime, d: tapTime - beatTime, abs: Math.abs(tapTime - beatTime) }))
      .sort((a, b) => a.abs - b.abs);
    const nearest = dists[0], second = dists[1];
    if (!nearest || nearest.abs > windowMs) { unmatchedTaps.push(tapTime); continue; }
    const ambiguous = !!second && second.abs <= windowMs && Math.abs(nearest.abs - second.abs) <= ambigBand;
    candidates.push({
      beatIndex: nearest.beatIndex, beatTime: nearest.beatTime,
      tapTime, residual: round4(nearest.d), ambiguous,
    });
  }

  // 同一拍可能被多个敲击命中，保留残差最小者，其余记为多敲
  const byBeat = new Map();
  const extra = [];
  for (const c of candidates) {
    if (!byBeat.has(c.beatIndex)) byBeat.set(c.beatIndex, c);
    else {
      const prev = byBeat.get(c.beatIndex);
      if (Math.abs(c.residual) < Math.abs(prev.residual)) { extra.push(prev.tapTime); byBeat.set(c.beatIndex, c); }
      else extra.push(c.tapTime);
    }
  }
  const matches = [...byBeat.values()].sort((a, b) => a.beatIndex - b.beatIndex);
  const usedBeats = new Set(matches.map((m) => m.beatIndex));
  const missedBeats = beatTimes
    .map((beatTime, beatIndex) => ({ beatIndex, beatTime }))
    .filter((b) => !usedBeats.has(b.beatIndex));

  return {
    matches,
    unambiguous: matches.filter((m) => !m.ambiguous),
    ambiguous: matches.filter((m) => m.ambiguous),
    unmatchedTaps: [...unmatchedTaps, ...extra],
    missedBeats,
  };
}

function round4(x) { return Math.round(x * 1e4) / 1e4; }

// MAD 离群划分：离群击打单独建模，不参与整体时差
function splitOutliers(residuals, k = DEFAULT_MAD_K) {
  if (residuals.length < 3) {
    return { inliers: [...residuals], outliers: [], center: stats.mean(residuals), scale: NaN };
  }
  const { center, scale } = stats.robustLocation(residuals);
  const inliers = [], outliers = [];
  for (const r of residuals) {
    if (scale > 1e-9 && Math.abs(r - center) > k * scale) outliers.push(r);
    else if (!(scale > 1e-9) && r !== center) outliers.push(r);
    else inliers.push(r);
  }
  return { inliers, outliers, center, scale };
}

// 固定延迟估计：整体时差均值 + t 分布 95% 置信区间，输入抖动作为独立变量报告
function estimateFixedDelay(taps, beatTimes, opts = {}) {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const k = opts.madK ?? DEFAULT_MAD_K;
  const confidence = opts.confidence ?? 0.95;
  const aligned = matchTapsToBeats(taps, beatTimes, opts);
  const pool = aligned.unambiguous.length ? aligned.unambiguous : aligned.matches;
  const residuals = pool.map((m) => m.residual);

  const { inliers, outliers, center, scale } = splitOutliers(residuals, k);
  const n = inliers.length;
  const offsetMs = stats.mean(inliers);
  const offsetMedian = stats.median(inliers);
  const jitterMs = stats.stdev(inliers); // 输入抖动：围绕整体偏移的散布
  const se = n > 1 ? jitterMs / Math.sqrt(n) : NaN;
  const df = n - 1;
  const halfWidth = n > 1 ? stats.confidenceHalfWidth(se, df, confidence) : NaN;

  return {
    method: 'grid-mad',
    windowMs,
    n,
    offsetMs: round4(offsetMs),
    offsetMedian: round4(offsetMedian),
    jitterMs: Number.isNaN(jitterMs) ? null : round4(jitterMs),
    confidenceInterval: Number.isNaN(halfWidth) ? null : {
      level: confidence,
      low: round4(offsetMs - halfWidth),
      high: round4(offsetMs + halfWidth),
      halfWidth: round4(halfWidth),
      standardError: round4(se),
      df,
    },
    robustCenter: round4(center),
    robustScale: Number.isNaN(scale) ? null : round4(scale),
    inlierResiduals: inliers.map(round4),
    outlierResiduals: outliers.map(round4),
    matches: pool,
    ambiguous: aligned.ambiguous,
    unmatchedTaps: aligned.unmatchedTaps,
    missedBeats: aligned.missedBeats,
  };
}

// 漂移拟合：残差对拍点时间做 OLS，斜率(ppm)即时钟漂移，截距即起点设备时偏
function estimateDrift(taps, beatTimes, opts = {}) {
  const base = estimateFixedDelay(taps, beatTimes, opts);
  const inlierSet = new Set(base.inlierResiduals);
  const pts = base.matches
    .filter((m) => inlierSet.has(m.residual))
    .map((m) => ({ x: m.beatTime, y: m.residual }));
  if (pts.length < 3) {
    return { ...base, drift: null, note: '有效点不足，无法拟合漂移' };
  }
  const reg = stats.linearRegression(pts.map((p) => p.x), pts.map((p) => p.y));
  const df = pts.length - 2;
  const slopeHalf = stats.confidenceHalfWidth(reg.slopeSE, df);
  return {
    ...base,
    method: 'grid-mad-ols',
    drift: {
      interceptMs: round4(reg.intercept),
      slopePpm: round4(reg.slope * 1e6),
      slopePpmCI: { low: round4((reg.slope - slopeHalf) * 1e6), high: round4((reg.slope + slopeHalf) * 1e6) },
      residualStdMs: round4(reg.residualStd),
      df,
    },
  };
}

// 办法一：先对齐拍号（从中位数拍间距恢复周期与相位），再估设备时偏
function twoStepCalibration(taps, beatTimes, opts = {}) {
  const periodGuess = estimatePeriod(beatTimes);
  // 用击打间隔的中位数恢复周期（漏拍只产生个别 2 倍间隔，不影响中位数）
  const tapGaps = [];
  const sorted = [...taps].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) tapGaps.push(sorted[i] - sorted[i - 1]);
  const recoveredPeriod = stats.median(tapGaps);
  const periodErrorPct = 100 * (recoveredPeriod - periodGuess) / periodGuess;

  // 相位搜索：在一个周期内枚举相位，选落入对齐窗口的击打数最多、残差最小者
  let bestPhase = null, bestScore = Infinity;
  for (let phase = 0; phase < periodGuess; phase += 1) {
    const virtualBeats = beatTimes.map((_, i) => phase + i * recoveredPeriod);
    const aligned = matchTapsToBeats(taps, virtualBeats, opts);
    const pool = aligned.unambiguous.length ? aligned.unambiguous : aligned.matches;
    if (!pool.length) continue;
    const resid = pool.map((m) => m.residual);
    const score = resid.reduce((a, r) => a + r * r, 0) / resid.length
      + aligned.unmatchedTaps.length * periodGuess ** 2;
    if (score < bestScore) { bestScore = score; bestPhase = phase; }
  }

  const calibrated = estimateFixedDelay(taps, beatTimes, opts);
  return {
    ...calibrated,
    method: 'two-step',
    phaseAlignment: {
      truePeriodMs: round4(periodGuess),
      recoveredPeriodMs: round4(recoveredPeriod),
      periodErrorPct: round4(periodErrorPct),
      phaseMs: bestPhase,
    },
  };
}

// 办法二：联合求漏拍位置与固定延迟。DP 状态 (i 拍, j 击打)，
// 在候选延迟网格上最小化 [匹配平方误差 + 漏拍/多敲惩罚]。
function jointCalibration(taps, beatTimes, opts = {}) {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const dMin = opts.delayMinMs ?? -200;
  const dMax = opts.delayMaxMs ?? 500;
  const dStep = opts.delayStepMs ?? 1;
  const lambda = opts.lambda ?? windowMs * windowMs;

  let best = null;
  for (let d = dMin; d <= dMax; d += dStep) {
    const solved = alignWithDP(taps, beatTimes, d, lambda);
    if (!best || solved.cost < best.cost) best = { delayMs: d, ...solved };
  }

  const matchedResiduals = best.path.filter((p) => p.kind === 'match').map((p) => p.residual);
  const n = matchedResiduals.length;
  const offsetMs = stats.mean(matchedResiduals);
  const jitterMs = stats.stdev(matchedResiduals);
  const se = n > 1 ? jitterMs / Math.sqrt(n) : NaN;
  const halfWidth = n > 1 ? stats.confidenceHalfWidth(se, n - 1) : NaN;

  return {
    method: 'joint-dp',
    windowMs, lambda,
    n,
    offsetMs: round4(offsetMs),
    jitterMs: Number.isNaN(jitterMs) ? null : round4(jitterMs),
    confidenceInterval: Number.isNaN(halfWidth) ? null : {
      level: 0.95,
      low: round4(offsetMs - halfWidth),
      high: round4(offsetMs + halfWidth),
      halfWidth: round4(halfWidth),
      standardError: round4(se),
      df: n - 1,
    },
    missedBeats: best.path.filter((p) => p.kind === 'miss').map((p) => ({ beatIndex: p.beatIndex, beatTime: beatTimes[p.beatIndex] })),
    extraTaps: best.path.filter((p) => p.kind === 'extra').map((p) => p.tapTime),
    path: best.path,
    cost: best.cost,
  };
}

function alignWithDP(taps, beats, delayMs, lambda) {
  const nb = beats.length, nt = taps.length;
  const dp = Array.from({ length: nb + 1 }, () => new Float64Array(nt + 1).fill(Infinity));
  const back = Array.from({ length: nb + 1 }, () => new Int8Array(nt + 1)); // 1=match 2=miss 3=extra
  dp[0][0] = 0;
  for (let i = 0; i <= nb; i++) {
    for (let j = 0; j <= nt; j++) {
      if (i === 0 && j === 0) continue;
      let c = Infinity, choice = 0;
      if (i > 0 && j > 0) {
        const r = taps[j - 1] - beats[i - 1] - delayMs;
        const v = dp[i - 1][j - 1] + r * r;
        if (v < c) { c = v; choice = 1; }
      }
      if (i > 0) {
        const v = dp[i - 1][j] + lambda; // 漏掉第 i-1 拍
        if (v < c) { c = v; choice = 2; }
      }
      if (j > 0) {
        const v = dp[i][j - 1] + lambda; // 第 j-1 次击打无对应拍
        if (v < c) { c = v; choice = 3; }
      }
      dp[i][j] = c;
      back[i][j] = choice;
    }
  }
  const path = [];
  let i = nb, j = nt;
  while (i > 0 || j > 0) {
    const choice = back[i][j];
    if (choice === 1) {
      path.push({ kind: 'match', beatIndex: i - 1, tapTime: taps[j - 1], residual: round4(taps[j - 1] - beats[i - 1]) });
      i--; j--;
    } else if (choice === 2) {
      path.push({ kind: 'miss', beatIndex: i - 1 });
      i--;
    } else {
      path.push({ kind: 'extra', tapTime: taps[j - 1] });
      j--;
    }
  }
  path.reverse();
  return { cost: dp[nb][nt], path };
}

// 整段等量延迟检测：沿拍序搜索最显著的均值跳变（两段子均值差）
function detectShiftSegment(taps, beatTimes, opts = {}) {
  const base = estimateFixedDelay(taps, beatTimes, opts);
  const ordered = base.matches
    .filter((m) => base.inlierResiduals.includes(m.residual))
    .sort((a, b) => a.beatIndex - b.beatIndex);
  if (ordered.length < 6) return { detected: false, reason: '有效残差不足', base };

  let best = null;
  for (let k = 3; k <= ordered.length - 3; k++) {
    const left = ordered.slice(0, k).map((m) => m.residual);
    const right = ordered.slice(k).map((m) => m.residual);
    const ml = stats.mean(left), mr = stats.mean(right);
    const pooled = Math.sqrt(stats.variance(left) / left.length + stats.variance(right) / right.length);
    const t = Math.abs(mr - ml) / pooled;
    if (!best || t > best.t) {
      best = { t, cutBeatIndex: ordered[k].beatIndex, beforeMs: ml, afterMs: mr, shiftMs: mr - ml };
    }
  }
  const detected = best.t >= 3;
  return {
    detected,
    cutBeatIndex: best.cutBeatIndex,
    shiftMs: round4(best.shiftMs),
    beforeMs: round4(best.beforeMs),
    afterMs: round4(best.afterMs),
    tStat: round4(best.t),
    base,
  };
}

// 留出节拍验证：用训练拍校准，在从未参与估计的节拍上核对
function heldoutValidate(trainTaps, heldTaps, trainBeats, heldBeats, opts = {}) {
  const calib = estimateFixedDelay(trainTaps, trainBeats, opts);
  const aligned = matchTapsToBeats(heldTaps, heldBeats, opts);
  const heldResiduals = (aligned.unambiguous.length ? aligned.unambiguous : aligned.matches).map((m) => m.residual);
  const errors = heldResiduals.map((r) => r - calib.offsetMs);
  return {
    calibration: calib,
    heldResiduals: heldResiduals.map(round4),
    heldBiasMs: round4(stats.mean(errors)),
    heldRmseMs: round4(Math.sqrt(stats.mean(errors.map((e) => e * e)))),
    missedOnHeld: aligned.missedBeats,
  };
}

module.exports = {
  matchTapsToBeats,
  estimateFixedDelay,
  estimateDrift,
  twoStepCalibration,
  jointCalibration,
  detectShiftSegment,
  heldoutValidate,
  alignWithDP,
  DEFAULT_WINDOW_MS,
  DEFAULT_AMBIG_BAND_MS,
  DEFAULT_MAD_K,
};
