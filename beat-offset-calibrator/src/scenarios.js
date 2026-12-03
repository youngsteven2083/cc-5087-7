'use strict';

// 可复现场景：所有随机数走 mulberry32 种子，回归用例据此推导期望值。
const { idealBeats, driftingBeats } = require('./clock');
const { mulberry32, gaussian, mean, stdev, round } = require('./model');

const R = (x, d = 4) => Math.round(x * 10 ** d) / 10 ** d;

// 基础玩家：跟随拍点，叠加固定偏移（设备/玩家）与输入抖动
function simulatePlayer(beatTimes, {
  fixedOffsetMs = 0, playerBiasMs = 0, jitterMs = 0, seed = 1, missIndices = [], extraJitter = 0,
} = {}) {
  const rand = mulberry32(seed);
  const noise = gaussian(rand);
  const taps = [];
  const events = [];
  beatTimes.forEach((b, i) => {
    if (missIndices.includes(i)) {
      events.push({ beatIndex: i, kind: 'miss' });
      return;
    }
    const j = jitterMs * noise() + extraJitter * noise();
    const tap = R(b + fixedOffsetMs + playerBiasMs + j);
    taps.push(tap);
    events.push({ beatIndex: i, kind: 'tap', tapTime: tap });
  });
  return { taps, events };
}

function fixedDelayScenario(opts = {}) {
  const params = { bpm: 120, count: 16, fixedOffsetMs: 80, jitterMs: 8, seed: 101, ...opts };
  const beats = idealBeats({ bpm: params.bpm, count: params.count });
  const { taps, events } = simulatePlayer(beats, params);
  return { kind: 'fixed-delay', params, beats, taps, events };
}

function clockDriftScenario(opts = {}) {
  // 校准器掌握名义 BPM 参考轴；实际提示声由漂移时钟播放（设备慢=拍点渐晚），
  // 玩家跟随实际提示声，因此相对名义轴的残差呈现斜率=slopePpm 的线性漂移。
  const params = { bpm: 120, count: 48, slopePpm: 400, fixedOffsetMs: 60, jitterMs: 4, seed: 202, ...opts };
  const referenceBeats = idealBeats({ bpm: params.bpm, count: params.count });
  const actualBeats = driftingBeats({ bpm: params.bpm, count: params.count, slopePpm: params.slopePpm });
  const { taps, events } = simulatePlayer(actualBeats, params);
  return {
    kind: 'clock-drift', params,
    beats: referenceBeats,          // 校准器的名义参考轴
    actualBeats,                    // 实际播放轴（漂移后）
    taps, events,
  };
}

function playerEarlyScenario(opts = {}) {
  // 玩家固定抢拍：与设备延迟符号相反，残差均值只给出二者之和（不可单独识别）
  const params = { bpm: 100, count: 16, fixedOffsetMs: 80, playerBiasMs: -35, jitterMs: 7, seed: 303, ...opts };
  const beats = idealBeats({ bpm: params.bpm, count: params.count });
  const { taps, events } = simulatePlayer(beats, params);
  return { kind: 'player-early', params, beats, taps, events };
}

function missedBeatScenario(opts = {}) {
  const params = { bpm: 120, count: 16, fixedOffsetMs: 80, jitterMs: 5, seed: 404, missIndices: [7], ...opts };
  const beats = idealBeats({ bpm: params.bpm, count: params.count });
  const { taps, events } = simulatePlayer(beats, params);
  return { kind: 'missed-beat', params, beats, taps, events };
}

function segmentDelayScenario(opts = {}) {
  // 参考拍点等间隔；从 cutIndex 起实际侧插入整段等量延迟（如一次缓冲卡顿），
  // 提示声与击键整体后移，因此相对参考轴的残差在后半段跳变 shiftMs。
  const params = {
    bpm: 120, count: 16, cutIndex: 8, shiftMs: 60,
    fixedOffsetMs: 80, jitterMs: 5, seed: 505, ...opts,
  };
  const beats = idealBeats({ bpm: params.bpm, count: params.count });
  const shiftedBeats = beats.map((b, i) => R(b + (i >= params.cutIndex ? params.shiftMs : 0)));
  const { taps, events } = simulatePlayer(shiftedBeats, params);
  return {
    kind: 'segment-delay', params,
    beats,            // 参考轴（等间隔，无跳变）
    shiftedBeats,     // 实际播放轴（后半段整体平移）
    taps, events,
  };
}

function missedThenHeldoutScenario(opts = {}) {
  // 插入一次漏拍 + 留出末尾节拍：验证校准没把漏拍当成设备慢
  const params = {
    bpm: 120, count: 20, trainCount: 16, missIndex: 7,
    fixedOffsetMs: 80, jitterMs: 5, seed: 606, ...opts,
  };
  const beats = idealBeats({ bpm: params.bpm, count: params.count });
  const { taps, events } = simulatePlayer(beats, { ...params, missIndices: [params.missIndex] });
  const trainBeats = beats.slice(0, params.trainCount);
  const heldBeats = beats.slice(params.trainCount);
  const trainTaps = taps.filter((t) => t < beats[params.trainCount]);
  const heldTaps = taps.filter((t) => t >= beats[params.trainCount]);
  return {
    kind: 'missed-heldout', params, beats, taps, events,
    trainBeats, heldBeats, trainTaps, heldTaps,
  };
}

function ambiguousScenario(opts = {}) {
  // 两次击打各夹在相邻拍点正中间（到两拍等距，均为半个周期）。
  // 在 windowMs=300 的匹配窗口内，两个候选近等距，匹配器无法唯一归属，判定器退回补敲。
  const params = { bpm: 120, count: 8, fixedOffsetMs: 0, seed: 707, windowMs: 300, ...opts };
  const beats = idealBeats({ bpm: params.bpm, count: params.count });
  const period = 60000 / params.bpm;
  const taps = [];
  beats.forEach((b, i) => {
    if (i === 2 || i === 3) return; // 这两拍改用夹点敲击
    taps.push(R(b + params.fixedOffsetMs));
  });
  taps.push(R(beats[2] + period / 2)); // 到拍 2、3 等距（各 250ms）
  taps.push(R(beats[4] + period / 2)); // 到拍 4、5 等距
  taps.sort((a, b) => a - b);
  return { kind: 'ambiguous', params, beats, taps, events: [] };
}

function outlierTapScenario(opts = {}) {
  // 一个离群多敲，应进 MAD 离群集而不污染整体偏移
  const params = { bpm: 120, count: 16, fixedOffsetMs: 80, jitterMs: 6, seed: 808, outlierAt: 10, outlierShiftMs: 220, ...opts };
  const beats = idealBeats({ bpm: params.bpm, count: params.count });
  const { taps, events } = simulatePlayer(beats, params);
  const extra = R(beats[params.outlierAt] + params.fixedOffsetMs + params.outlierShiftMs);
  taps.push(extra);
  taps.sort((a, b) => a - b);
  return { kind: 'outlier-tap', params, beats, taps, events: [...events, { kind: 'extra', tapTime: extra }] };
}

const SCENARIOS = {
  'fixed-delay': fixedDelayScenario,
  'clock-drift': clockDriftScenario,
  'player-early': playerEarlyScenario,
  'missed-beat': missedBeatScenario,
  'segment-delay': segmentDelayScenario,
  'missed-heldout': missedThenHeldoutScenario,
  'ambiguous': ambiguousScenario,
  'outlier-tap': outlierTapScenario,
};

function runScenario(name, overrides = {}) {
  const fn = SCENARIOS[name];
  if (!fn) throw new Error(`未知场景: ${name}`);
  return fn(overrides);
}

// 给报告用的样本统计
function describeResiduals(residuals) {
  if (!residuals.length) return null;
  return {
    n: residuals.length,
    mean: R(mean(residuals)),
    stdev: R(stdev(residuals)),
    min: R(Math.min(...residuals)),
    max: R(Math.max(...residuals)),
  };
}

module.exports = {
  simulatePlayer,
  fixedDelayScenario, clockDriftScenario, playerEarlyScenario,
  missedBeatScenario, segmentDelayScenario, missedThenHeldoutScenario,
  ambiguousScenario, outlierTapScenario,
  runScenario, SCENARIOS, describeResiduals,
};
