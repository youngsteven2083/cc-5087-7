'use strict';

// 输入判定器：接收校准器交付的延迟估计/置信区间，将击打归入命中窗口；
// 歧义节拍不强行结算，退回请求补敲。
const { matchTapsToBeats } = require('./calibrator');

// 常见判定窗（毫秒），窗口关于“校准后的目标时刻”对称
const JUDGE_WINDOWS = {
  perfect: 40,
  good: 80,
  miss: 150,
};

class Judge {
  constructor(calibration, options = {}) {
    if (!calibration || typeof calibration.offsetMs !== 'number') {
      throw new Error('判定器需要校准器交付的延迟估计');
    }
    this.offsetMs = calibration.offsetMs;
    this.ci = calibration.confidenceInterval;
    this.jitterMs = calibration.jitterMs;
    this.windows = { ...JUDGE_WINDOWS, ...(options.windows ?? {}) };
    this.ambiguousBandMs = options.ambiguousBandMs ?? 12;
  }

  // 校准后的目标时刻：拍点 + 估计设备延迟（玩家应在此刻敲下）
  targetTime(beatTime) { return beatTime + this.offsetMs; }

  judge(taps, beatTimes) {
    const aligned = matchTapsToBeats(taps, beatTimes, {
      windowMs: this.windows.miss,
      ambiguousBandMs: this.ambiguousBandMs,
    });

    const verdicts = aligned.matches.map((m) => {
      const error = m.tapTime - this.targetTime(m.beatTime); // 相对校准目标的误差
      let grade = 'miss';
      if (Math.abs(error) <= this.windows.perfect) grade = 'perfect';
      else if (Math.abs(error) <= this.windows.good) grade = 'good';
      return {
        beatIndex: m.beatIndex, beatTime: m.beatTime, tapTime: m.tapTime,
        rawResidual: m.residual, adjustedErrorMs: round(error),
        grade, ambiguous: m.ambiguous,
        confidenceCovered: this.ci
          ? m.residual >= this.ci.low && m.residual <= this.ci.high
          : null,
      };
    });

    const retapRequests = [
      ...aligned.ambiguous.map((m) => ({
        reason: 'ambiguous-nearby-beats',
        beatIndex: m.beatIndex,
        beatTime: m.beatTime,
        detail: '击打位于相邻拍点的歧义带内，请求补敲确认',
      })),
      ...aligned.missedBeats
        .filter((b) => !aligned.ambiguous.some((m) => m.beatIndex === b.beatIndex))
        .map((b) => ({
          reason: 'no-input-in-window',
          beatIndex: b.beatIndex,
          beatTime: b.beatTime,
          detail: '命中窗口内无击打，请求补敲',
        })),
    ];

    const summary = {
      perfect: verdicts.filter((v) => v.grade === 'perfect').length,
      good: verdicts.filter((v) => v.grade === 'good').length,
      miss: verdicts.length - verdicts.filter((v) => v.grade !== 'miss').length,
      retapRequested: retapRequests.length,
      extraTaps: aligned.unmatchedTaps,
    };

    return { verdicts, retapRequests, summary, calibration: { offsetMs: this.offsetMs, ci: this.ci } };
  }
}

function round(x) { return Math.round(x * 1e4) / 1e4; }

module.exports = { Judge, JUDGE_WINDOWS };
