'use strict';

// 盲留谱：校准完成后才生成、且从未参与校准的新谱面。
// 用校准值把提示声时刻、期望击键时刻、命中窗口统一到同一时间轴，
// 解释“听到提示声 -> 目标击键 -> 窗口边界”之间为何存在固定移位。
const { idealBeats } = require('./clock');
const { Judge } = require('./judge');

function generateBlindChart({
  bpm = 128, count = 12, startMs = 0,
  pattern = null, // 空拍模式：true=演奏，false=空拍（盲留）
  seed = 11,
} = {}) {
  const cues = idealBeats({ bpm, count, startMs });
  const hit = pattern ?? cues.map((_, i) => i % 4 !== 3); // 默认每小节第 4 拍留空
  return {
    bpm, count, seed,
    notes: cues.map((cueMs, beatIndex) => ({
      beatIndex,
      cueMs: round(cueMs),
      playable: hit[beatIndex],
    })),
  };
}

// 用校准值结算盲留谱：明确呈现提示声、目标、窗口、实际击键的移位关系
function settleBlindChart(chart, taps, calibration, options = {}) {
  const judge = new Judge(calibration, options);
  const beatTimes = chart.notes.map((n) => n.cueMs);
  const result = judge.judge(taps, beatTimes);

  const lanes = chart.notes.map((note) => {
    const v = result.verdicts.find((x) => x.beatIndex === note.beatIndex);
    const target = judge.targetTime(note.cueMs);
    const w = judge.windows;
    return {
      beatIndex: note.beatIndex,
      playable: note.playable,
      cueMs: note.cueMs,                                        // 提示声（校准音拍点）
      targetMs: round(target),                                  // 期望击键时刻
      cueToTargetShiftMs: round(target - note.cueMs),           // 提示声 -> 目标的固定移位
      windows: {
        perfect: [round(target - w.perfect), round(target + w.perfect)],
        good: [round(target - w.good), round(target + w.good)],
        miss: [round(target - w.miss), round(target + w.miss)],
      },
      tapMs: v ? v.tapTime : null,                              // 实际击键
      grade: v ? v.grade : (note.playable ? 'miss' : 'blank'),
      adjustedErrorMs: v ? v.adjustedErrorMs : null,
      explanation: note.playable
        ? `提示声在 ${note.cueMs}ms，设备固定延迟估计 ${calibration.offsetMs}ms，` +
          `故窗口中心（目标）移到 ${round(target)}ms；实际击键相对窗口中心 ${v ? v.adjustedErrorMs : '—'}ms`
        : '盲留空拍，无期望击键',
    };
  });

  const playable = lanes.filter((l) => l.playable);
  const accuracy = playable.length
    ? playable.filter((l) => l.grade === 'perfect' || l.grade === 'good').length / playable.length
    : 0;
  return {
    chart,
    calibration: { offsetMs: calibration.offsetMs, ci: calibration.confidenceInterval, jitterMs: calibration.jitterMs },
    lanes,
    retapRequests: result.retapRequests,
    summary: { ...result.summary, accuracy: round(accuracy), playableNotes: playable.length },
  };
}

function round(x) { return Math.round(x * 1e4) / 1e4; }

module.exports = { generateBlindChart, settleBlindChart };
