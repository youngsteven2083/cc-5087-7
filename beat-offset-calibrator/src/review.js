'use strict';

// 逐步复看：把偏移残差组织成直方图与逐拍时间线，支持单独选取分布视图。
const stats = require('./model');

function buildHistogram(residuals, { binMs = 10, rangePad = 20 } = {}) {
  if (!residuals.length) return { binMs, bins: [], mean: null, median: null };
  const lo = Math.floor((Math.min(...residuals) - rangePad) / binMs) * binMs;
  const hi = Math.ceil((Math.max(...residuals) + rangePad) / binMs) * binMs;
  const bins = [];
  for (let edge = lo; edge < hi; edge += binMs) {
    bins.push({
      edge,
      label: `${edge}..${edge + binMs}`,
      count: residuals.filter((r) => r >= edge && r < edge + binMs).length,
    });
  }
  return {
    binMs,
    bins,
    mean: round(stats.mean(residuals)),
    median: round(stats.median(residuals)),
    stdev: round(stats.stdev(residuals)),
  };
}

// 逐拍时间线：标出提示声时刻、实际击键、命中窗口、残差，供逐步复看
function buildTimeline(beatTimes, matches, calibration, windows = { perfect: 40, good: 80, miss: 150 }) {
  const offset = calibration?.offsetMs ?? 0;
  const byBeat = new Map(matches.map((m) => [m.beatIndex, m]));
  return beatTimes.map((beatTime, beatIndex) => {
    const target = round(beatTime + offset);
    const m = byBeat.get(beatIndex);
    return {
      beatIndex,
      cueMs: round(beatTime),           // 提示声（校准音拍点）
      targetMs: target,                 // 校准后的击键目标
      window: {
        perfect: [target - windows.perfect, target + windows.perfect],
        good: [target - windows.good, target + windows.good],
        miss: [target - windows.miss, target + windows.miss],
      },
      tapMs: m ? round(m.tapTime) : null, // 实际击键
      residualMs: m ? round(m.residual) : null,
      shiftedByMs: m ? round(m.tapTime - beatTime) : null, // 相对提示声的移位
    };
  });
}

// 一次校准会话的完整复看数据（可单独选取其中的分布部分）
function buildReview({ beats, taps, calibration, name = '' }) {
  const residuals = calibration.inlierResiduals ?? [];
  const allResiduals = (calibration.matches ?? []).map((m) => m.residual);
  return {
    name,
    summary: {
      offsetMs: calibration.offsetMs,
      confidenceInterval: calibration.confidenceInterval,
      jitterMs: calibration.jitterMs,
      n: calibration.n,
      outlierCount: (calibration.outlierResiduals ?? []).length,
      missedCount: (calibration.missedBeats ?? []).length,
    },
    distribution: {
      inlier: buildHistogram(residuals),
      all: buildHistogram(allResiduals),
      inlierResiduals: residuals,
      outlierResiduals: calibration.outlierResiduals ?? [],
    },
    timeline: buildTimeline(beats, calibration.matches ?? [], calibration),
    rawTaps: taps.map(round),
  };
}

function round(x) { return Math.round(x * 1e4) / 1e4; }

module.exports = { buildHistogram, buildTimeline, buildReview };
