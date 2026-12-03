'use strict';

// 时钟模型：理想拍点按固定 BPM 生成；漂移时钟以 slope(ppm) 缓慢拉伸/压缩时间。
// 设备“慢”意味着实际拍点比理想时刻更晚到达（slope>0）。
const { round } = require('./device');

function idealBeats({ bpm = 120, count = 16, startMs = 0 }) {
  const period = 60000 / bpm;
  const beats = [];
  for (let i = 0; i < count; i++) beats.push(round(startMs + i * period, 4));
  return beats;
}

// 漂移后时刻：t' = t + slopePpm/1e6 * t（以校准起点为基准）
function applyDrift(timesMs, slopePpm) {
  const s = slopePpm / 1e6;
  return timesMs.map((t) => round(t * (1 + s), 4));
}

// 生成一段时间轴上的等间隔拍点（漂移时钟视角）
function driftingBeats({ bpm = 120, count = 16, startMs = 0, slopePpm = 0 }) {
  return applyDrift(idealBeats({ bpm, count, startMs }), slopePpm);
}

// 从拍点序列反推每拍平均周期（用于“先对齐拍号”阶段）
function estimatePeriod(beatTimes) {
  if (beatTimes.length < 2) return NaN;
  const diffs = [];
  for (let i = 1; i < beatTimes.length; i++) diffs.push(beatTimes[i] - beatTimes[i - 1]);
  return diffs.reduce((a, b) => a + b, 0) / diffs.length;
}

module.exports = { idealBeats, applyDrift, driftingBeats, estimatePeriod };
