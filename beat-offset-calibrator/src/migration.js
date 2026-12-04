'use strict';

// 旧设备配置“整帧补偿” -> 采样数迁移。
//
// 旧格式（v1）：延迟以显示/合成帧率下的整帧记录（outputLatencyFrames /
// inputLatencyFrames），另写 frameRate 与 audioSampleRate；校准音结果是
// 带固定延迟的 calibration-tone 记录。
// 新格式（v2）：补偿以音频采样数为记录单位，校准档同时保存“转换参考钟”
// （frameRate + sampleRate）；设备中途切换采样率时，按记录的生效区段
// 分别用该区段自己的采样率重算采样，而不是全段套用一次换算。
//
// 两种换算落点已对照并选定第二种：
//   A. 在设备读取处换算（DeviceConfig 的 samples getter，用当前采样率）——
//      适合当次实时会话，但旧档在别的时间/设备重开时会被新采样率改写；
//   B. 随校准记录保存转换参考钟（本模块）——迁移结果自描述，重开与再迁移
//      都按档内参考钟还原，版本可识别、迁移幂等。

const fs = require('node:fs');

const LEGACY_TONE_FORMAT = 'beat-offset-calibrator/calibration-tone';
const PROFILE_FORMAT = 'beat-offset-calibrator/calibration-profile';
const LEGACY_SCHEMA_VERSION = 1; // 整帧补偿旧格式
const SAMPLE_SCHEMA_VERSION = 2;  // 采样数 + 参考钟 + 生效区段

const COMPENSATION_UNIT_SAMPLES = 'samples';
const COMPENSATION_UNIT_FRAMES = 'frames';

// 对照后选定的实现：随校准记录保存转换参考钟。
const SELECTED_CONVERSION_STRATEGY = 'record-reference-clock';

const CONVERSION_STRATEGIES = {
  'device-read-site': {
    id: 'device-read-site',
    name: '在设备读取处换算采样',
    description: 'DeviceConfig 读取延迟时，用设备当前 audioSampleRate 把整帧折算为采样数。',
    referenceClockPersisted: false,
    reopenStable: false,
    midRateSwitchCorrect: false,
    risk: '旧校准档重开时若设备采样率已变化，会用新钟换算旧帧，补偿被静默改写。',
  },
  'record-reference-clock': {
    id: 'record-reference-clock',
    name: '随校准记录保存转换参考钟',
    description: '迁移时把每个生效区段的 frameRate/sampleRate 写入校准档，采样数按区段重算并随档持久化。',
    referenceClockPersisted: true,
    reopenStable: true,
    midRateSwitchCorrect: true,
    risk: '无：重开已迁数据按档内版本与参考钟识别，不重复换算。',
  },
};

function round4(x) { return Math.round(x * 1e4) / 1e4; }
function round3(x) { return Math.round(x * 1e3) / 1e3; }
function intOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}
function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function firstNumber(...values) {
  for (const v of values) {
    const n = numOrNull(v);
    if (n !== null) return n;
  }
  return null;
}
function asObject(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }

// 整帧 -> 采样数：samples = frames / frameRate * sampleRate
function framesToSamples(frames, frameRate, sampleRate) {
  const f = Number(frames), fps = Number(frameRate), rate = Number(sampleRate);
  if (![f, fps, rate].every(Number.isFinite) || fps <= 0 || rate <= 0) return null;
  return Math.round((f / fps) * rate);
}

// 采样数 -> 毫秒（必须使用记录中保存的参考采样率，而不是当前设备率）
function samplesToMs(samples, sampleRate) {
  const s = Number(samples), rate = Number(sampleRate);
  if (![s, rate].every(Number.isFinite) || rate <= 0) return null;
  return (s / rate) * 1000;
}

function msToSamples(ms, sampleRate) {
  const m = Number(ms), rate = Number(sampleRate);
  if (![m, rate].every(Number.isFinite) || rate <= 0) return null;
  return Math.round((m / 1000) * rate);
}

// ---------- 版本识别 ----------

// 识别一条校准音/校准档记录的格式版本。兼容多种字段命名与嵌套位置。
function identifyVersion(input) {
  const rec = typeof input === 'string' ? JSON.parse(input) : input;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    throw new Error('校准记录必须是 JSON 对象');
  }

  const format = typeof rec.format === 'string' ? rec.format : '';
  const schemaVersion = firstNumber(rec.schemaVersion, rec.version, rec.formatVersion, rec.profileVersion);
  const unit = String(rec.compensationUnit ?? rec.latencyUnit ?? rec.unit ?? '').toLowerCase();
  const compensation = asObject(rec.compensation);
  const device = asObject(rec.device);
  const referenceClock = asObject(rec.referenceClock);
  const segments = Array.isArray(rec.segments) ? rec.segments
    : Array.isArray(rec.sampleRateSegments) ? rec.sampleRateSegments
      : Array.isArray(rec.rateSegments) ? rec.rateSegments : null;

  const frameFields = [
    rec.outputLatencyFrames, rec.inputLatencyFrames, rec.latencyFrames, rec.frameCompensation,
    device.outputLatencyFrames, device.inputLatencyFrames, device.latencyFrames,
    compensation.outputLatencyFrames, compensation.inputLatencyFrames,
  ].some((v) => intOrNull(v) !== null);

  const sampleFields = [
    rec.outputLatencySamples, rec.inputLatencySamples,
    compensation.outputLatencySamples, compensation.inputLatencySamples,
  ].some((v) => intOrNull(v) !== null);

  const hasReferenceClock = referenceClock.sampleRate != null || referenceClock.audioSampleRate != null
    || firstNumber(rec.sampleRate, rec.audioSampleRate) !== null;
  const segmentSampleClock = !!segments && segments.some((s) => asObject(s).sampleRate != null || asObject(s).audioSampleRate != null);

  const profileFormat = format.includes('calibration-profile');
  const toneFormat = format.includes('calibration-tone') || rec.kind === 'fixed-delay-tone'
    || rec.toneKind === 'fixed-delay' || rec.kind === 'fixed-delay';

  // 明确的 v2 采样档
  if (schemaVersion === SAMPLE_SCHEMA_VERSION
      && (unit === COMPENSATION_UNIT_SAMPLES || sampleFields || hasReferenceClock || profileFormat)) {
    return result(rec, format, SAMPLE_SCHEMA_VERSION, 'sample-count', false, true,
      'schemaVersion=2 且补偿以采样数/参考钟记录');
  }
  // 没有版本号但已具备迁后形态（采样字段 + 参考钟/区段）：仍是已迁数据
  if (schemaVersion === null && (sampleFields || unit === COMPENSATION_UNIT_SAMPLES)
      && (hasReferenceClock || segmentSampleClock || profileFormat)) {
    return result(rec, format, SAMPLE_SCHEMA_VERSION, 'sample-count', false, true,
      '无版本号但含采样补偿与转换参考钟，按已迁移 v2 识别');
  }
  // 旧版整帧校准音
  if (schemaVersion === LEGACY_SCHEMA_VERSION || toneFormat || frameFields) {
    return result(rec, format || LEGACY_TONE_FORMAT, LEGACY_SCHEMA_VERSION, 'whole-frame', true, false,
      frameFields ? '含整帧延迟字段，按旧格式 v1 整帧补偿识别' : '旧校准音格式标记，按 v1 识别');
  }
  return {
    recognized: false, format: format || null, schemaVersion: null, generation: 'unknown',
    isLegacy: false, isMigrated: false, unit: unit || null, reasons: ['无法识别的校准记录格式'],
  };

  function result(r, fmt, sv, generation, isLegacy, isMigrated, reason) {
    return {
      recognized: true,
      format: fmt || (isMigrated ? PROFILE_FORMAT : LEGACY_TONE_FORMAT),
      schemaVersion: sv,
      generation,
      unit: generation === 'sample-count' ? COMPENSATION_UNIT_SAMPLES : COMPENSATION_UNIT_FRAMES,
      isLegacy, isMigrated,
      hasReferenceClock: hasReferenceClock || segmentSampleClock,
      hasSegments: !!segments && segments.length > 1,
      reasons: [reason],
      recordId: r.recordId ?? r.profileId ?? r.id ?? null,
      inputterName: extractInputterName(r),
      delayMs: extractFixedDelayMs(r),
    };
  }
}

// 版本识别的别名（任务用语“版本识别”）
const detectVersion = identifyVersion;
const detectFormat = identifyVersion;

function extractInputterName(rec) {
  const inputter = asObject(rec.inputter);
  const inputDevice = asObject(rec.inputDevice);
  return firstString(
    rec.inputterName, rec.inputDeviceName, rec.inputName, rec.inputDeviceLabel,
    typeof rec.inputter === 'string' ? rec.inputter : null,
    typeof rec.inputDevice === 'string' ? rec.inputDevice : null,
    inputter.name, inputter.label, inputDevice.name, inputDevice.label,
  );
}
function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

// 旧档里记录的固定延迟（毫秒），用于“同名不同延迟”两份结果的区分与保留
function extractFixedDelayMs(rec) {
  const tone = asObject(rec.tone);
  const device = asObject(rec.device);
  const compensation = asObject(rec.compensation);
  const result = asObject(rec.result);
  const direct = firstNumber(
    rec.fixedLatencyMs, rec.fixedDelayMs, rec.delayMs,
    tone.fixedDelayMs, tone.fixedLatencyMs,
    compensation.fixedLatencyMs, compensation.fixedDelayMs,
    result.offsetMs, result.offset,
  );
  if (direct !== null) return round4(direct);
  const fps = firstNumber(rec.frameRate, device.frameRate);
  const outF = firstNumber(rec.outputLatencyFrames, device.outputLatencyFrames, compensation.outputLatencyFrames, rec.latencyFrames);
  const inF = firstNumber(rec.inputLatencyFrames, device.inputLatencyFrames, compensation.inputLatencyFrames);
  if (fps && (outF !== null || inF !== null)) {
    return round4(((outF ?? 0) + (inF ?? 0)) * (1000 / fps));
  }
  const latencyMs = firstNumber(rec.latencyMs, rec.compensationMs, device.latencyMs);
  if (latencyMs !== null) return round4(latencyMs);
  return null;
}

// ---------- 老谱首音偏移校验 ----------

// 校验旧校准音/老谱记录中“首音偏移”的声明值与首个拍点观测值是否一致。
// declared：记录写明的首音相对时间轴零点的偏移（lead-in）；
// observed：beats/notes 的第一个提示声时刻。
function validateFirstNoteOffset(record, opts = {}) {
  const rec = typeof record === 'string' ? JSON.parse(record) : record;
  const toleranceMs = numOrNull(opts.toleranceMs ?? rec.firstNoteToleranceMs) ?? 1;

  const declaredMs = firstNumber(
    rec.firstNoteOffsetMs, rec.firstBeatOffsetMs, rec.firstCueOffsetMs, rec.startOffsetMs, rec.leadInMs,
    rec.firstNoteOffset, rec.firstBeatOffset, rec.firstNoteTimeMs, rec.firstBeatTimeMs,
    asObject(rec.tone).firstBeatOffsetMs, asObject(rec.tone).firstNoteOffsetMs,
    asObject(rec.tone).firstBeatOffset, asObject(rec.tone).firstNoteOffset,
    asObject(rec.chart).firstNoteOffsetMs, asObject(rec.chart).firstBeatOffsetMs,
    asObject(rec.chart).firstOffsetMs, asObject(rec.chart).firstNoteOffset,
  );

  const beatList = extractBeatList(rec);
  const observedMs = beatList.length ? round4(Number(beatList[0])) : null;

  const checks = [];
  checks.push({
    check: 'first-note-offset-present',
    ok: declaredMs !== null || observedMs !== null,
    detail: `声明首音偏移=${declaredMs ?? '—'}ms，首拍观测=${observedMs ?? '—'}ms`,
  });

  let discrepancyMs = null;
  if (declaredMs !== null && observedMs !== null) {
    discrepancyMs = round4(observedMs - declaredMs);
    checks.push({
      check: 'first-note-offset-match',
      ok: Math.abs(discrepancyMs) <= toleranceMs,
      detail: `偏差 ${discrepancyMs}ms，容差 ±${toleranceMs}ms`,
    });
  }

  // 可选交叉校验：固定延迟校准音的首个“实际发声”时刻 = 首拍 + 输出延迟
  const tone = asObject(rec.tone);
  const firstSoundedMs = firstNumber(rec.firstSoundedMs, tone.firstSoundedMs);
  const outputDelayMs = firstNumber(tone.outputDelayMs, rec.outputDelayMs,
    asObject(rec.device).outputLatencyMs);
  if (firstSoundedMs !== null && observedMs !== null && outputDelayMs !== null) {
    const expected = round4(observedMs + outputDelayMs);
    const d = round4(firstSoundedMs - expected);
    checks.push({
      check: 'first-tone-sounded-delay',
      ok: Math.abs(d) <= toleranceMs + 1,
      detail: `首音实际发声 ${firstSoundedMs}ms，期望 ${expected}ms（首拍+输出延迟 ${outputDelayMs}ms），偏差 ${d}ms`,
    });
  }

  const mismatch = checks.some((c) => !c.ok);
  const unverifiable = declaredMs === null && observedMs === null;
  return {
    status: mismatch ? 'mismatch' : unverifiable ? 'unverifiable' : 'valid',
    valid: !mismatch,
    declaredOffsetMs: declaredMs,
    observedOffsetMs: observedMs,
    discrepancyMs,
    toleranceMs,
    checks,
  };
}

function extractBeatList(rec) {
  if (Array.isArray(rec.beats)) return rec.beats.map(Number).filter(Number.isFinite);
  if (Array.isArray(rec.beatTimes)) return rec.beatTimes.map(Number).filter(Number.isFinite);
  if (Array.isArray(rec.notes)) return rec.notes.map((n) => Number(asObject(n).cueMs ?? n.timeMs ?? n.beatTime)).filter(Number.isFinite);
  const chart = asObject(rec.chart);
  if (Array.isArray(chart.notes)) return chart.notes.map((n) => Number(asObject(n).cueMs ?? n.timeMs)).filter(Number.isFinite);
  return [];
}

// ---------- 生效区段与分段重算 ----------

// 把一条旧记录里的区段描述归一化为带采样数的区段。
// 关键：每个区段用“记录中该生效区段自己的”采样率换算，不借用全段单一 rates。
function normalizeSegment(raw, { index = 0, fallback = {} } = {}) {
  const s = asObject(raw);
  const frameRate = numOrNull(s.frameRate ?? s.fps ?? fallback.frameRate) ?? fallback.frameRate;
  const sampleRate = numOrNull(s.sampleRate ?? s.audioSampleRate ?? s.rate ?? fallback.sampleRate) ?? fallback.sampleRate;
  const outputFrames = intOrNull(s.outputLatencyFrames ?? s.outFrames ?? s.outputFrames ?? fallback.outputLatencyFrames);
  const inputFrames = intOrNull(s.inputLatencyFrames ?? s.inFrames ?? s.inputFrames ?? fallback.inputLatencyFrames);

  const outSamples = framesToSamples(outputFrames ?? 0, frameRate, sampleRate);
  const inSamples = framesToSamples(inputFrames ?? 0, frameRate, sampleRate);
  const outMs = frameRate ? round3((outputFrames ?? 0) * (1000 / frameRate)) : null;
  const inMs = frameRate ? round3((inputFrames ?? 0) * (1000 / frameRate)) : null;

  return {
    segmentId: s.segmentId ?? s.id ?? `segment-${index + 1}`,
    startBeatIndex: intOrNull(s.startBeatIndex ?? s.startBeat ?? s.fromBeat),
    endBeatIndex: intOrNull(s.endBeatIndex ?? s.endBeat ?? s.toBeat),
    startMs: numOrNull(s.startMs ?? s.fromMs),
    endMs: numOrNull(s.endMs ?? s.toMs),
    frameRate,
    sampleRate,
    outputLatencyFrames: outputFrames,
    inputLatencyFrames: inputFrames,
    outputLatencyMs: outMs,
    inputLatencyMs: inMs,
    outputLatencySamples: outSamples === null ? null : Math.round(outSamples),
    inputLatencySamples: inSamples === null ? null : Math.round(inSamples),
    fixedLatencyMs: (outMs !== null && inMs !== null) ? round4(outMs + inMs) : null,
  };
}

// 按记录的生效区段重算采样；旧档没有区段数组时退化为单区段（用设备块/顶层钟）。
function buildSegments(rec) {
  const device = asObject(rec.device);
  const fallback = {
    frameRate: numOrNull(rec.frameRate ?? device.frameRate) ?? 60,
    sampleRate: numOrNull(rec.audioSampleRate ?? rec.sampleRate ?? device.audioSampleRate ?? device.sampleRate) ?? 48000,
    outputLatencyFrames: intOrNull(rec.outputLatencyFrames ?? device.outputLatencyFrames ?? rec.latencyFrames) ?? 0,
    inputLatencyFrames: intOrNull(rec.inputLatencyFrames ?? device.inputLatencyFrames) ?? 0,
  };

  const rawSegments = Array.isArray(rec.sampleRateSegments) ? rec.sampleRateSegments
    : Array.isArray(rec.rateSegments) ? rec.rateSegments
      : Array.isArray(rec.segments) && rec.segments.some((s) => asObject(s).sampleRate != null || asObject(s).audioSampleRate != null)
        ? rec.segments : null;

  if (rawSegments && rawSegments.length) {
    return rawSegments.map((s, i) => normalizeSegment(s, { index: i, fallback }));
  }
  return [normalizeSegment({
    segmentId: 'segment-full',
    startBeatIndex: 0,
    endBeatIndex: null,
    frameRate: fallback.frameRate,
    sampleRate: fallback.sampleRate,
    outputLatencyFrames: fallback.outputLatencyFrames,
    inputLatencyFrames: fallback.inputLatencyFrames,
  }, { index: 0, fallback })];
}

// 按拍位或时间点选取当时生效的区段
function segmentAt(segments, query = {}) {
  const list = Array.isArray(segments) ? segments : [];
  if (!list.length) return null;
  const beatIndex = intOrNull(query.beatIndex);
  const timeMs = numOrNull(query.timeMs);

  if (beatIndex !== null) {
    const hit = list.find((s) => {
      const start = s.startBeatIndex ?? 0;
      const end = s.endBeatIndex ?? Number.POSITIVE_INFINITY;
      return beatIndex >= start && beatIndex <= end;
    });
    if (hit) return hit;
  }
  if (timeMs !== null) {
    const hit = list.find((s) => {
      const start = s.startMs ?? Number.NEGATIVE_INFINITY;
      const end = s.endMs ?? Number.POSITIVE_INFINITY;
      return timeMs >= start && timeMs <= end;
    });
    if (hit) return hit;
  }
  return list[0];
}

// 某拍位/时刻的补偿：采样数与毫秒都由该区段保存的参考钟还原
function compensationAt(profileOrSegments, query = {}) {
  const segments = Array.isArray(profileOrSegments) ? profileOrSegments : profileOrSegments?.segments;
  const seg = segmentAt(segments, query);
  if (!seg) return null;
  return {
    segmentId: seg.segmentId,
    frameRate: seg.frameRate,
    sampleRate: seg.sampleRate,
    outputLatencySamples: seg.outputLatencySamples,
    inputLatencySamples: seg.inputLatencySamples,
    outputLatencyMs: seg.outputLatencyMs ?? (seg.outputLatencySamples != null ? round4(samplesToMs(seg.outputLatencySamples, seg.sampleRate)) : null),
    inputLatencyMs: seg.inputLatencyMs ?? (seg.inputLatencySamples != null ? round4(samplesToMs(seg.inputLatencySamples, seg.sampleRate)) : null),
    fixedLatencyMs: seg.fixedLatencyMs
      ?? (seg.outputLatencySamples != null && seg.inputLatencySamples != null
        ? round4(samplesToMs(seg.outputLatencySamples + seg.inputLatencySamples, seg.sampleRate))
        : null),
  };
}

// ---------- 记录迁移（v1 -> v2，幂等） ----------

function migrateRecord(input, opts = {}) {
  const rec = typeof input === 'string' ? JSON.parse(input) : input;
  const id = identifyVersion(rec);

  // 已经是迁后的 v2：规范化后原样返回，不重复换算（再次打开正确识别版本）
  if (id.isMigrated) {
    return {
      ...rec,
      format: rec.format ?? PROFILE_FORMAT,
      schemaVersion: SAMPLE_SCHEMA_VERSION,
      unit: COMPENSATION_UNIT_SAMPLES,
      migration: { status: 'already-current', sourceSchemaVersion: SAMPLE_SCHEMA_VERSION, at: nowIso() },
      firstNoteOffset: rec.firstNoteOffset ?? validateFirstNoteOffset(rec),
    };
  }
  if (!id.recognized) {
    throw new Error(`无法识别的校准记录格式：${id.format ?? '未知'}（${id.reasons.join('；')}）`);
  }

  const validation = validateFirstNoteOffset(rec, opts);
  const segments = buildSegments(rec);
  const primary = segments[0];
  const device = asObject(rec.device);
  const tone = asObject(rec.tone);

  const profile = {
    format: PROFILE_FORMAT,
    schemaVersion: SAMPLE_SCHEMA_VERSION,
    profileId: opts.profileId ?? rec.recordId ?? rec.profileId ?? `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    recordId: rec.recordId ?? null,
    name: firstString(rec.name, tone.name, device.name) ?? `校准档 ${id.inputterName ?? '未命名输入器'}`,
    savedAt: rec.savedAt ?? rec.createdAt ?? nowIso(),
    migratedAt: nowIso(),
    unit: COMPENSATION_UNIT_SAMPLES,
    conversionStrategy: SELECTED_CONVERSION_STRATEGY,
    inputter: {
      name: id.inputterName ?? '未命名输入器',
      id: firstString(asObject(rec.inputter).id, asObject(rec.inputDevice).id, rec.inputDeviceId) ?? null,
    },
    source: {
      format: id.format,
      schemaVersion: LEGACY_SCHEMA_VERSION,
      kind: rec.kind ?? 'fixed-delay-tone',
      fileName: opts.fileName ?? rec.fileName ?? null,
    },
    // 随校准记录保存的转换参考钟（主钟=首区段；多区段时以 segments 内各区段钟为准）
    referenceClock: { frameRate: primary.frameRate, sampleRate: primary.sampleRate },
    firstNoteOffset: validation,
    // 单段汇总视图（多段时首段；逐拍请用 compensationAt(profile,{beatIndex})）
    compensation: {
      basis: 'frame-migration',
      outputLatencySamples: primary.outputLatencySamples,
      inputLatencySamples: primary.inputLatencySamples,
      outputLatencyMs: primary.outputLatencyMs,
      inputLatencyMs: primary.inputLatencyMs,
      fixedLatencyMs: primary.fixedLatencyMs,
      segmentCount: segments.length,
    },
    segments,
    tone: rec.tone ?? null,
    device: rec.device ?? null,
    beats: Array.isArray(rec.beats) ? rec.beats.map(Number) : (Array.isArray(rec.beatTimes) ? rec.beatTimes.map(Number) : []),
    taps: Array.isArray(rec.taps) ? rec.taps.map(Number) : [],
    events: Array.isArray(rec.events) ? rec.events : [],
    legacyResult: rec.result ?? null,
    migration: { status: 'migrated', sourceSchemaVersion: LEGACY_SCHEMA_VERSION, at: nowIso() },
  };
  return profile;
}

// 迁移设备配置对象（DeviceConfig 实例或普通 JSON）为采样数为正的 v2 设备档
function migrateDeviceConfig(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const frameRate = numOrNull(c.frameRate) ?? 60;
  const sampleRate = numOrNull(c.audioSampleRate ?? c.sampleRate) ?? 48000;
  const outFrames = intOrNull(c.outputLatencyFrames) ?? 0;
  const inFrames = intOrNull(c.inputLatencyFrames ?? c.inputLatencyFrames) ?? 0;
  const segments = Array.isArray(c.sampleRateSegments) ? c.sampleRateSegments : null;

  const migrated = migrateRecord({
    format: LEGACY_TONE_FORMAT,
    schemaVersion: LEGACY_SCHEMA_VERSION,
    kind: 'fixed-delay-tone',
    recordId: c.id ?? c.recordId ?? null,
    name: c.name ?? c.id ?? '设备配置',
    inputter: { name: c.name ?? c.id ?? '设备' },
    device: { ...c, frameRate, audioSampleRate: sampleRate },
    frameRate, audioSampleRate: sampleRate,
    outputLatencyFrames: outFrames,
    inputLatencyFrames: inFrames,
    sampleRateSegments: segments,
  });

  return {
    format: PROFILE_FORMAT,
    schemaVersion: SAMPLE_SCHEMA_VERSION,
    id: String(c.id ?? migrated.profileId),
    name: String(c.name ?? c.id ?? '设备'),
    frameRate,
    audioSampleRate: sampleRate,
    compensationUnit: COMPENSATION_UNIT_SAMPLES,
    outputLatencySamples: migrated.compensation.outputLatencySamples,
    inputLatencySamples: migrated.compensation.inputLatencySamples,
    outputLatencyMs: migrated.compensation.outputLatencyMs,
    inputLatencyMs: migrated.compensation.inputLatencyMs,
    fixedLatencyMs: migrated.compensation.fixedLatencyMs,
    // 保留整帧出处，便于回溯
    outputLatencyFrames: outFrames,
    inputLatencyFrames: inFrames,
    inputJitterMs: numOrNull(c.inputJitterMs) ?? 0,
    note: c.note ?? '',
    referenceClock: migrated.referenceClock,
    segments: migrated.segments,
    migration: migrated.migration,
  };
}

function compareConversionStrategies() {
  return {
    options: Object.values(CONVERSION_STRATEGIES),
    selected: SELECTED_CONVERSION_STRATEGY,
    selectedStrategy: CONVERSION_STRATEGIES[SELECTED_CONVERSION_STRATEGY],
    rationale: '旧校准结果需要在原项目图形入口中重开并复查残差分布；采样换算必须可复现。'
      + '在设备读取处换算依赖“当前采样率”，设备中途切率或换设备重开都会改写旧补偿；'
      + '随校准档保存转换参考钟并按生效区段重算采样，才能保证同名不同延迟的两份旧结果'
      + '各自稳定、已迁数据再次打开时版本可识别且不被二次换算。',
  };
}

// ---------- 文件读取 ----------

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readCalibrationFile(file, opts = {}) {
  const rec = readJsonFile(file);
  const identification = identifyVersion(rec);
  const profile = migrateRecord(rec, { ...opts, fileName: opts.fileName ?? pathBase(file) });
  return { file, identification, profile, validation: profile.firstNoteOffset };
}

function pathBase(p) { return String(p).split(/[\\/]/).pop(); }
function nowIso() { return new Date().toISOString(); }

module.exports = {
  // 常量
  LEGACY_TONE_FORMAT, PROFILE_FORMAT,
  LEGACY_SCHEMA_VERSION, SAMPLE_SCHEMA_VERSION,
  COMPENSATION_UNIT_SAMPLES, COMPENSATION_UNIT_FRAMES,
  SELECTED_CONVERSION_STRATEGY, CONVERSION_STRATEGIES,
  // 版本识别
  identifyVersion, detectVersion, detectFormat,
  // 首音偏移
  validateFirstNoteOffset,
  // 换算
  framesToSamples, samplesToMs, msToSamples,
  // 区段
  normalizeSegment, buildSegments, segmentAt, compensationAt,
  // 迁移
  migrateRecord, migrateLegacyRecord: migrateRecord,
  migrateDeviceConfig,
  compareConversionStrategies,
  // 文件
  readJsonFile, readCalibrationFile,
  round4, round3,
};
