'use strict';

// 回归用例：期望值由带种子的可复现场景解析推导，容差按统计量（标准误）设定。
const { test } = require('node:test');
const assert = require('node:assert/strict');

const scenarios = require('../src/scenarios');
const calib = require('../src/calibrator');
const { Judge } = require('../src/judge');
const { generateBlindChart, settleBlindChart } = require('../src/blindchart');
const { buildHistogram, buildReview } = require('../src/review');
const { DeviceStore } = require('../src/device');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('固定延迟：多次敲击拟合整体偏移，输出延迟与输入抖动作为不同变量', () => {
  const sc = scenarios.runScenario('fixed-delay'); // 真值 offset=80ms, jitter σ=8
  const r = calib.estimateFixedDelay(sc.taps, sc.beats);
  assert.equal(r.method, 'grid-mad');
  // 期望：有限样本均值在真值 ±2.5 个标准误内（se≈jitter/√n=8/4=2）
  assert.ok(Math.abs(r.offsetMs - sc.params.fixedOffsetMs) < 6, `偏移估计 ${r.offsetMs} 偏离真值`);
  assert.ok(r.jitterMs > 4 && r.jitterMs < 14, `抖动估计 ${r.jitterMs} 异常`);
  assert.ok(r.confidenceInterval, '必须交付置信区间');
  assert.equal(r.confidenceInterval.level, 0.95);
  // 关键不变量：置信区间覆盖已知设备固定延迟
  assert.ok(r.confidenceInterval.low <= sc.params.fixedOffsetMs);
  assert.ok(r.confidenceInterval.high >= sc.params.fixedOffsetMs);
  assert.equal(r.outlierResiduals.length, 0);
});

test('漏拍不应平移后续对应：插入一次漏拍，估算偏移不被拖走', () => {
  const clean = scenarios.runScenario('fixed-delay');
  const missed = scenarios.runScenario('missed-beat'); // 第 7 拍漏敲，真值仍 80ms
  const base = calib.estimateFixedDelay(clean.taps, clean.beats);
  const r = calib.estimateFixedDelay(missed.taps, missed.beats);
  assert.ok(Math.abs(r.offsetMs - missed.params.fixedOffsetMs) < 6);
  // 与无漏拍基线相比，漏拍不应把偏移拖离超过一个抖动标准误
  assert.ok(Math.abs(r.offsetMs - base.offsetMs) < 5, `漏拍把偏移从 ${base.offsetMs} 拖到 ${r.offsetMs}`);
  assert.deepEqual(r.missedBeats.map((b) => b.beatIndex), [7]);
});

test('联合 DP 同时求漏拍位置与固定延迟，漏拍不污染设备延迟', () => {
  const sc = scenarios.runScenario('missed-beat');
  const j = calib.jointCalibration(sc.taps, sc.beats);
  assert.deepEqual(j.missedBeats.map((b) => b.beatIndex), [7]);
  assert.equal(j.extraTaps.length, 0);
  assert.ok(Math.abs(j.offsetMs - 80) < 6);
});

test('留出节拍验证：校准没把漏拍当成设备慢', () => {
  const sc = scenarios.runScenario('missed-heldout'); // 训练段含漏拍，末尾 4 拍留出
  const v = calib.heldoutValidate(sc.trainTaps, sc.heldTaps, sc.trainBeats, sc.heldBeats);
  assert.ok(Math.abs(v.calibration.offsetMs - 80) < 6, '训练段偏移估计应贴近真值');
  // 设备没变慢：留出节拍相对校准值的偏差应在抖动量级内，且留出段无漏拍
  assert.ok(Math.abs(v.heldBiasMs) < 8, `留出偏差 ${v.heldBiasMs} 表明漏拍被误当成设备慢`);
  assert.ok(v.heldRmseMs < 12);
  assert.equal(v.missedOnHeld.length, 0);
});

test('整段等量延迟：检测出唯一跳变点且段内偏移仍对应原设备延迟', () => {
  const sc = scenarios.runScenario('segment-delay'); // cut=8, shift=60, base=80
  const det = calib.detectShiftSegment(sc.taps, sc.beats);
  assert.equal(det.detected, true);
  assert.equal(det.cutBeatIndex, 8);
  assert.ok(Math.abs(det.shiftMs - 60) < 10, `跳变幅度 ${det.shiftMs}`);
  assert.ok(Math.abs(det.beforeMs - 80) < 8, '前段应保持原设备延迟');
  assert.ok(Math.abs(det.afterMs - 140) < 10, '后段应为 80+60');
});

test('时钟漂移：OLS 给出 ppm 斜率（区间覆盖真值）且截距还原起点时偏', () => {
  const sc = scenarios.runScenario('clock-drift'); // 真值 slope=400ppm, offset=60
  const d = calib.estimateDrift(sc.taps, sc.beats);
  assert.ok(d.drift, '应返回漂移结果');
  assert.ok(Math.abs(d.drift.slopePpm - 400) < 120, `斜率 ${d.drift.slopePpm}`);
  assert.ok(d.drift.slopePpmCI.low <= 400 && d.drift.slopePpmCI.high >= 400, '斜率 CI 应覆盖真值');
  assert.ok(Math.abs(d.drift.interceptMs - 60) < 8, `截距 ${d.drift.interceptMs}`);
});

test('玩家固定抢拍与设备延迟在残差均值中不可单独识别', () => {
  // 设备 +80，玩家抢拍 -35，期望残差均值约 45；校准只能给出二者之和
  const sc = scenarios.runScenario('player-early');
  const r = calib.estimateFixedDelay(sc.taps, sc.beats);
  const expected = sc.params.fixedOffsetMs + sc.params.playerBiasMs;
  assert.ok(Math.abs(r.offsetMs - expected) < 8, `残差均值应≈设备+玩家=${expected}`);
});

test('离群多敲进入 MAD 离群集，不参与整体偏移', () => {
  const clean = scenarios.runScenario('fixed-delay');
  const sc = scenarios.runScenario('outlier-tap');
  const base = calib.estimateFixedDelay(clean.taps, clean.beats);
  const r = calib.estimateFixedDelay(sc.taps, sc.beats);
  assert.ok(r.outlierResiduals.length >= 1, '离群击打应被识别');
  assert.ok(Math.abs(r.offsetMs - base.offsetMs) < 4, '剔除离群后偏移应与基线一致');
  assert.ok(r.unmatchedTaps.length >= 1 || r.outlierResiduals.length >= 1);
});

test('两种校准办法在无漏拍数据上给出一致的偏移', () => {
  const sc = scenarios.runScenario('fixed-delay');
  const grid = calib.estimateFixedDelay(sc.taps, sc.beats);
  const two = calib.twoStepCalibration(sc.taps, sc.beats);
  const joint = calib.jointCalibration(sc.taps, sc.beats);
  assert.ok(Math.abs(two.offsetMs - grid.offsetMs) < 1e-6);
  assert.ok(Math.abs(joint.offsetMs - grid.offsetMs) < 3);
  // 两阶段法恢复的拍周期误差应极小
  assert.ok(Math.abs(two.phaseAlignment.periodErrorPct) < 1);
});

test('判定器消费延迟估计与置信区间，歧义节拍退回补敲', () => {
  const cal = calib.estimateFixedDelay(scenarios.runScenario('fixed-delay').taps, scenarios.runScenario('fixed-delay').beats);
  const amb = scenarios.runScenario('ambiguous');
  const judge = new Judge(cal, { windows: { perfect: 40, good: 80, miss: 300 } });
  const result = judge.judge(amb.taps, amb.beats);
  assert.ok(result.retapRequests.some((q) => q.reason === 'ambiguous-nearby-beats'), '歧义应请求补敲');
  assert.ok(result.calibration.ci, '判定器应持有校准置信区间');
  // 正常击打经校准后应落在 perfect 窗口
  const normal = scenarios.runScenario('fixed-delay');
  const ok = judge.judge(normal.taps, normal.beats);
  assert.ok(ok.summary.perfect >= 10, `perfect=${ok.summary.perfect}`);
});

test('盲留谱：校准值驱动新谱，提示声→目标→窗口的固定移位可解释', () => {
  const cal = calib.estimateFixedDelay(scenarios.runScenario('fixed-delay').taps, scenarios.runScenario('fixed-delay').beats);
  const chart = generateBlindChart({ bpm: 128, count: 12 });
  // 玩家严格按校准目标敲（提示声 + 估计偏移）
  const taps = chart.notes.filter((n) => n.playable).map((n) => n.cueMs + cal.offsetMs);
  const settled = settleBlindChart(chart, taps, cal);
  assert.equal(settled.summary.accuracy, 1);
  const lane = settled.lanes.find((l) => l.playable);
  assert.equal(lane.cueToTargetShiftMs, cal.offsetMs, '目标应相对提示声平移一个校准偏移');
  assert.ok(lane.explanation.includes(String(Math.round(cal.offsetMs))));
});

test('复看模块可单独选取偏移残差分布', () => {
  const sc = scenarios.runScenario('fixed-delay');
  const cal = calib.estimateFixedDelay(sc.taps, sc.beats);
  const review = buildReview({ beats: sc.beats, taps: sc.taps, calibration: cal, name: 't' });
  assert.ok(review.distribution.inlier.bins.length > 0);
  assert.equal(typeof review.distribution.inlier.mean, 'number');
  assert.equal(review.timeline.length, sc.beats.length);
  const h = buildHistogram(cal.inlierResiduals);
  assert.equal(h.bins.reduce((a, b) => a + b.count, 0), cal.inlierResiduals.length);
});

test('设备配置：整帧记录延迟、帧率/采样率可读回，切换后持久化', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beat-dev-'));
  const store = new DeviceStore(path.join(dir, 'devices.json'), path.join(dir, 'state.json'));
  const d = store.current();
  assert.equal(d.outputLatencyMs, d.outputLatencyFrames * (1000 / d.frameRate));
  assert.equal(d.outputLatencySamples, Math.round(d.outputLatencyMs / 1000 * d.audioSampleRate));
  const before = d.fixedLatencyMs;
  store.select('high-refresh-120');
  // 重新从磁盘加载，验证可读回
  const reloaded = new DeviceStore(path.join(dir, 'devices.json'), path.join(dir, 'state.json'));
  assert.equal(reloaded.currentId, 'high-refresh-120');
  assert.notEqual(reloaded.current().fixedLatencyMs, before);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8'));
  assert.ok(raw.devices.every((x) => Number.isInteger(x.outputLatencyFrames)), '延迟必须按整帧记录');
  assert.ok(raw.devices.every((x) => x.frameRate > 0 && x.audioSampleRate > 0));
});
