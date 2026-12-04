'use strict';

// 生成随项目附带的两份“旧格式（整帧补偿）有固定延迟校准音”结果：
//   1) 输入器名称相同（USB 麦克风 U-01），固定延迟 100ms（60fps / 48kHz，4+2 帧）；
//   2) 同一输入器名称，固定延迟 166.667ms（30fps，3+2 帧），且会话中途
//      采样率由 48kHz 切到 44.1kHz——迁移时必须按生效区段分别重算采样。
// 敲击时刻由项目确定性场景模型生成（固定种子），重跑本脚本得到相同数据。
const fs = require('node:fs');
const path = require('node:path');
const { simulatePlayer } = require('../src/scenarios');
const calib = require('../src/calibrator');

const outDir = path.join(__dirname, '..', 'config', 'calibrations', 'legacy');
fs.mkdirSync(outDir, { recursive: true });

const R = (x) => Math.round(x * 1e4) / 1e4;
const bpm = 120;
const count = 12;
const period = 60000 / bpm;
const beats = Array.from({ length: count }, (_, i) => R(i * period)); // 首音偏移 0ms

const inputter = { name: 'USB 麦克风 U-01', id: 'usb-mic-u01', kind: 'audio-input' };

function buildTaps({ offsetMs, jitterMs, seed, missIndices = [] }) {
  const { taps, events } = simulatePlayer(beats, {
    fixedOffsetMs: offsetMs, jitterMs, seed, missIndices,
  });
  return { taps: taps.map(R), events };
}

function oldResult(taps, windowMs = 300) {
  const r = calib.estimateFixedDelay(taps, beats, { windowMs });
  return {
    method: 'grid-mad',
    offsetMs: r.offsetMs,
    offsetMedian: r.offsetMedian,
    jitterMs: r.jitterMs,
    confidenceInterval: r.confidenceInterval,
    n: r.n,
    missedBeats: r.missedBeats.map((b) => b.beatIndex),
  };
}

const tapsA = buildTaps({ offsetMs: 100, jitterMs: 8, seed: 1101 });
const recordA = {
  format: 'beat-offset-calibrator/calibration-tone',
  schemaVersion: 1,
  kind: 'fixed-delay-tone',
  recordId: 'legacy-tone-u01-delay100',
  savedAt: '2026-01-12T08:15:00.000Z',
  appVersion: '0.9.0',
  inputDeviceName: inputter.name,
  inputter,
  firstNoteOffsetMs: 0,
  firstBeatOffsetMs: 0,
  device: {
    id: 'generic-60fps',
    name: '通用设备 60Hz / 48kHz',
    frameRate: 60,
    audioSampleRate: 48000,
    outputLatencyFrames: 4,
    inputLatencyFrames: 2,
    inputJitterMs: 8,
  },
  tone: {
    bpm, count,
    firstBeatOffsetMs: 0,
    fixedDelayMs: 100,
    outputDelayMs: 66.667,
    inputDelayMs: 33.333,
  },
  beats,
  taps: tapsA.taps,
  events: tapsA.events,
  result: oldResult(tapsA.taps),
};

const tapsB = buildTaps({ offsetMs: 166.667, jitterMs: 5, seed: 1202 });
const recordB = {
  format: 'beat-offset-calibrator/calibration-tone',
  schemaVersion: 1,
  kind: 'fixed-delay-tone',
  recordId: 'legacy-tone-u01-delay166-rateswitch',
  savedAt: '2026-02-03T19:40:00.000Z',
  appVersion: '0.9.0',
  inputDeviceName: inputter.name,
  inputter,
  firstNoteOffsetMs: 0,
  firstBeatOffsetMs: 0,
  device: {
    id: 'mobile-30fps',
    name: '移动设备 30Hz（会话中采样率切换）',
    frameRate: 30,
    audioSampleRate: 48000,
    outputLatencyFrames: 3,
    inputLatencyFrames: 2,
    inputJitterMs: 15,
  },
  // 旧档按“记录的生效区段”保存采样率切换：前 6 拍 48kHz，后 6 拍切 44.1kHz
  sampleRateSegments: [
    {
      segmentId: 'rate-48k',
      startBeatIndex: 0, endBeatIndex: 5,
      frameRate: 30, sampleRate: 48000,
      outputLatencyFrames: 3, inputLatencyFrames: 2,
    },
    {
      segmentId: 'rate-44k1',
      startBeatIndex: 6, endBeatIndex: 11,
      frameRate: 30, sampleRate: 44100,
      outputLatencyFrames: 3, inputLatencyFrames: 2,
    },
  ],
  tone: {
    bpm, count,
    firstBeatOffsetMs: 0,
    fixedDelayMs: 166.667,
    outputDelayMs: 100,
    inputDelayMs: 66.667,
  },
  beats,
  taps: tapsB.taps,
  events: tapsB.events,
  result: oldResult(tapsB.taps),
};

fs.writeFileSync(path.join(outDir, 'legacy-tone-u01-delay100.json'), JSON.stringify(recordA, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'legacy-tone-u01-delay166-rateswitch.json'), JSON.stringify(recordB, null, 2) + '\n');
console.log('wrote 2 legacy records to', outDir);
console.log('A calibrated offset:', recordA.result.offsetMs, 'B:', recordB.result.offsetMs);
