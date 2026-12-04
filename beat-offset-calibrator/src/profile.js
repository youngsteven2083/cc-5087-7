'use strict';

// 校准档（Calibration Profile）：把一次节拍偏移校准的结果连同转换参考钟
// （采样率/帧率）、带拍位回指的偏移残差记录持久化到归档目录。
//
// 归档规则：记录以文件/profileId 为身份，绝不按“输入器名称”去重——
// 输入器名称相同而延迟不同的两份旧校准结果必须同时保留、可分别重开。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const scenarios = require('./scenarios');
const calib = require('./calibrator');
const review = require('./review');
const mig = require('./migration');

const DEFAULT_CALIB_DIR = path.join(__dirname, '..', 'config', 'calibrations');

function round4(x) { return Math.round(x * 1e4) / 1e4; }

// 把校准匹配组织成“可回指拍位”的残差记录：每条都带 beatIndex/beatTime。
function buildResidualRecords(matches, calibration = {}) {
  const inlierSet = new Set((calibration.inlierResiduals ?? []).map((r) => round4(Number(r))));
  return (matches ?? []).map((m) => {
    const residual = round4(Number(m.residual));
    return {
      beatIndex: m.beatIndex,
      beatTimeMs: round4(Number(m.beatTime)),
      tapTimeMs: m.tapTime === null || m.tapTime === undefined ? null : round4(Number(m.tapTime)),
      residualMs: residual,
      inlier: inlierSet.size ? inlierSet.has(residual) : true,
      ambiguous: !!m.ambiguous,
    };
  }).sort((a, b) => a.beatIndex - b.beatIndex);
}

// 偏移残差分布：直方图每个柱都携带 items（拍位 + 残差），可从分布回指对应拍位。
function buildBeatReferencedDistribution(residualRecords, { binMs = 10, rangePad = 20 } = {}) {
  const records = residualRecords ?? [];
  const residuals = records.map((r) => r.residualMs);
  if (!residuals.length) {
    return { binMs, bins: [], mean: null, median: null, records: [] };
  }
  const lo = Math.floor((Math.min(...residuals) - rangePad) / binMs) * binMs;
  const hi = Math.ceil((Math.max(...residuals) + rangePad) / binMs) * binMs;
  const bins = [];
  for (let edge = lo; edge < hi; edge += binMs) {
    const items = records
      .filter((r) => r.residualMs >= edge && r.residualMs < edge + binMs)
      .map((r) => ({ beatIndex: r.beatIndex, residualMs: r.residualMs }));
    bins.push({
      edge,
      label: `${edge}..${edge + binMs}`,
      count: items.length,
      beatIndices: items.map((i) => i.beatIndex),
      items,
    });
  }
  const sorted = [...residuals].sort((a, b) => a - b);
  const median = sorted.length % 2 ? sorted[Math.floor(sorted.length / 2)]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const mean = residuals.reduce((a, b) => a + b, 0) / residuals.length;
  return { binMs, bins, mean: round4(mean), median: round4(median), records };
}

// 漏拍对应关系复查：漏拍只产生空拍，后续击打必须仍归属原来的拍号/拍点，
// 不允许因为跳过一拍而把后续对应整体平移。
function verifyBeatCorrespondence({ beats, matches, missedBeats }) {
  const beatList = beats ?? [];
  const matchList = matches ?? [];
  const byBeat = new Map(matchList.map((m) => [m.beatIndex, m]));
  const missedSet = new Set((missedBeats ?? []).map((b) => Number(b.beatIndex)));

  const rows = beatList.map((beatTime, beatIndex) => {
    const m = byBeat.get(beatIndex);
    const axisOk = !m || Math.abs(Number(m.beatTime) - Number(beatTime)) < 1e-6;
    return {
      beatIndex,
      cueMs: round4(Number(beatTime)),
      matched: !!m,
      tapMs: m && m.tapTime !== undefined && m.tapTime !== null ? round4(Number(m.tapTime)) : null,
      residualMs: m ? round4(Number(m.residual)) : null,
      state: missedSet.has(beatIndex) ? 'missed' : m ? 'matched' : 'unmatched',
      correspondenceOk: axisOk && (!m || m.beatIndex === beatIndex),
    };
  });

  const shiftedMatches = matchList
    .filter((m) => m.beatIndex < 0 || m.beatIndex >= beatList.length
      || Math.abs(Number(m.beatTime) - Number(beatList[m.beatIndex])) > 1e-6)
    .map((m) => ({ beatIndex: m.beatIndex, beatTime: m.beatTime }));

  // 对每个漏拍，其后所有“非漏拍”的匹配拍号必须恰好是原拍号序列（无折叠平移）
  const missEffects = [...missedSet].sort((a, b) => a - b).map((missIndex) => {
    const expectedAfter = beatList
      .map((_, i) => i)
      .filter((i) => i > missIndex && !missedSet.has(i));
    const actualAfter = matchList
      .filter((m) => m.beatIndex > missIndex)
      .map((m) => m.beatIndex)
      .sort((a, b) => a - b);
    const noShift = JSON.stringify(actualAfter) === JSON.stringify(expectedAfter);
    const postRows = rows.filter((r) => r.beatIndex > missIndex && r.state === 'matched');
    const postMeanResidual = postRows.length
      ? round4(postRows.reduce((a, r) => a + r.residualMs, 0) / postRows.length) : null;
    return { missBeatIndex: missIndex, expectedAfter, actualAfter, noShift, postMeanResidual };
  });

  const noShiftAfterMiss = missEffects.every((e) => e.noShift);
  const ok = shiftedMatches.length === 0 && rows.every((r) => r.correspondenceOk) && noShiftAfterMiss;
  return {
    ok,
    missedIndices: [...missedSet].sort((a, b) => a - b),
    shiftedMatches,
    noShiftAfterMiss,
    missEffects,
    rows,
  };
}

function fingerprintTaps(taps) {
  const list = (taps ?? []).map((t) => round4(Number(t)));
  const hash = crypto.createHash('sha1').update(list.join(',')).digest('hex').slice(0, 12);
  return { count: list.length, firstMs: list[0] ?? null, lastMs: list[list.length - 1] ?? null, hash };
}

function tapsIdentical(a, b) {
  const fa = fingerprintTaps(a), fb = fingerprintTaps(b);
  return fa.hash === fb.hash && fa.count === fb.count;
}

// 把一次校准结果装配成 v2 校准档（记录采样率参考钟 + 拍位回指残差）
function buildCalibrationProfile({
  name = '校准档',
  calibration,
  beats = [],
  taps = [],
  sampleRate = 48000,
  frameRate = 60,
  inputter = null,
  source = null,
}) {
  if (!calibration || typeof calibration.offsetMs !== 'number') {
    throw new Error('校准档需要校准器交付的 offsetMs');
  }
  const offsetMs = Number(calibration.offsetMs);
  const offsetSamples = mig.msToSamples(offsetMs, sampleRate);
  const residualRecords = buildResidualRecords(calibration.matches ?? [], calibration);
  const distribution = buildBeatReferencedDistribution(residualRecords);

  return {
    format: mig.PROFILE_FORMAT,
    schemaVersion: mig.SAMPLE_SCHEMA_VERSION,
    profileId: `prof_${crypto.randomUUID()}`,
    name,
    savedAt: new Date().toISOString(),
    unit: mig.COMPENSATION_UNIT_SAMPLES,
    conversionStrategy: mig.SELECTED_CONVERSION_STRATEGY,
    inputter: inputter ?? { name: '本地校准输入器', id: null },
    referenceClock: { frameRate: Number(frameRate), sampleRate: Number(sampleRate) },
    firstNoteOffset: mig.validateFirstNoteOffset({ firstNoteOffsetMs: beats.length ? Number(beats[0]) : 0, beats }),
    compensation: {
      basis: 'calibrated-combined-offset',
      offsetMs: round4(offsetMs),
      offsetSamples,
      jitterMs: calibration.jitterMs ?? null,
      confidenceInterval: calibration.confidenceInterval ?? null,
      n: calibration.n ?? residualRecords.length,
    },
    // 校准交付的是合并时差，作为单区段采样补偿保存；重开时按本档参考钟还原
    segments: [{
      segmentId: 'calibrated',
      startBeatIndex: 0,
      endBeatIndex: Math.max(0, beats.length - 1),
      startMs: 0,
      endMs: null,
      frameRate: Number(frameRate),
      sampleRate: Number(sampleRate),
      outputLatencyFrames: null,
      inputLatencyFrames: null,
      outputLatencySamples: offsetSamples,
      inputLatencySamples: 0,
      outputLatencyMs: round4(offsetMs),
      inputLatencyMs: 0,
      fixedLatencyMs: round4(offsetMs),
      source: 'calibration',
    }],
    beats: beats.map((b) => round4(Number(b))),
    taps: taps.map((t) => round4(Number(t))),
    residualRecords,
    distribution,
    calibration: stripMatches(calibration),
    source,
    migration: { status: 'created', sourceSchemaVersion: mig.SAMPLE_SCHEMA_VERSION, at: new Date().toISOString() },
  };
}

function stripMatches(calibration) {
  // 归档里保留统计结论，匹配明细已由 residualRecords 承载
  const { matches, ambiguous, ...rest } = calibration;
  return rest;
}

// 用相同（确定性种子的）敲击时刻回放练习场景，并产出可回指拍位的分布与漏拍复查
function replayPractice(options = {}) {
  const {
    scenario = 'missed-beat',
    overrides = {},
    method = 'grid-mad',
    options: calibOptions = {},
    taps: explicitTaps,
    beatTimes: explicitBeats,
    sampleRate = 48000,
    frameRate = 60,
    archive = null,
    save = false,
    profileName = null,
  } = options;

  let sc;
  if (Array.isArray(explicitTaps) && Array.isArray(explicitBeats)) {
    sc = { kind: scenario, params: overrides, beats: explicitBeats, taps: explicitTaps, events: [] };
  } else {
    sc = scenarios.runScenario(scenario, overrides);
  }

  let calibration;
  if (method === 'joint-dp') {
    calibration = calib.jointCalibration(sc.taps, sc.beats, calibOptions);
    calibration.matches = calibration.path.filter((p) => p.kind === 'match').map((p) => ({
      beatIndex: p.beatIndex, beatTime: sc.beats[p.beatIndex], tapTime: p.tapTime, residual: p.residual,
    }));
    calibration.inlierResiduals = calibration.matches.map((m) => m.residual);
    calibration.outlierResiduals = [];
  } else if (method === 'two-step') {
    calibration = calib.twoStepCalibration(sc.taps, sc.beats, calibOptions);
  } else if (method === 'drift') {
    calibration = calib.estimateDrift(sc.taps, sc.beats, calibOptions);
  } else {
    calibration = calib.estimateFixedDelay(sc.taps, sc.beats, calibOptions);
  }

  const residualRecords = buildResidualRecords(calibration.matches ?? [], calibration);
  const distribution = buildBeatReferencedDistribution(residualRecords);
  const correspondence = verifyBeatCorrespondence({
    beats: sc.beats,
    matches: calibration.matches ?? [],
    missedBeats: calibration.missedBeats ?? [],
  });
  const fingerprint = fingerprintTaps(sc.taps);

  const profile = buildCalibrationProfile({
    name: profileName ?? `练习回放：${sc.kind}`,
    calibration,
    beats: sc.beats,
    taps: sc.taps,
    sampleRate,
    frameRate,
    source: { kind: 'practice-replay', scenario: sc.kind, overrides, method },
  });
  profile.residualRecords = residualRecords;
  profile.distribution = distribution;
  profile.correspondence = correspondence;
  profile.tapFingerprint = fingerprint;

  let savedProfile = null;
  if (save && archive) savedProfile = archive.saveProfile(profile);

  return {
    scenario: sc.kind,
    params: sc.params,
    tapFingerprint: fingerprint,
    taps: sc.taps,
    beats: sc.beats,
    calibration,
    residualRecords,
    distribution,
    correspondence,
    profile: savedProfile ?? profile,
  };
}

// 校准档归档：profiles/ 存迁后/新建 v2 档，legacy/ 存旧格式校准结果原件
class CalibrationArchive {
  constructor(rootDir = DEFAULT_CALIB_DIR) {
    this.rootDir = rootDir;
    this.profilesDir = path.join(rootDir, 'profiles');
    this.legacyDir = path.join(rootDir, 'legacy');
    fs.mkdirSync(this.profilesDir, { recursive: true });
    fs.mkdirSync(this.legacyDir, { recursive: true });
  }

  listJsonFiles(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.json'))
      .sort()
      .map((f) => path.join(dir, f));
  }

  // 两份输入器名称相同而延迟不同的旧结果都会在这里出现；不按名称合并。
  listLegacyRecords() {
    return this.listJsonFiles(this.legacyDir).map((file) => {
      const rec = mig.readJsonFile(file);
      const id = mig.identifyVersion(rec);
      return {
        file: path.basename(file),
        path: file,
        recognized: id.recognized,
        format: id.format,
        schemaVersion: id.schemaVersion,
        generation: id.generation,
        isLegacy: id.isLegacy,
        isMigrated: id.isMigrated,
        recordId: id.recordId ?? rec.recordId ?? null,
        inputterName: id.inputterName,
        delayMs: id.delayMs,
        sampleRate: Number(rec.audioSampleRate ?? rec.sampleRate ?? rec.device?.audioSampleRate ?? rec.referenceClock?.sampleRate ?? null) || null,
        segmentCount: Array.isArray(rec.sampleRateSegments) ? rec.sampleRateSegments.length
          : Array.isArray(rec.rateSegments) ? rec.rateSegments.length : 1,
        savedAt: rec.savedAt ?? rec.createdAt ?? null,
      };
    });
  }

  legacyPath(fileName) {
    const base = path.basename(String(fileName)); // 防目录穿越
    const p = path.join(this.legacyDir, base);
    if (!p.startsWith(this.legacyDir)) throw new Error('非法的旧记录路径');
    return p;
  }

  readLegacy(fileNameOrPath) {
    const file = path.isAbsolute(String(fileNameOrPath)) ? fileNameOrPath : this.legacyPath(fileNameOrPath);
    const rec = mig.readJsonFile(file);
    const identification = mig.identifyVersion(rec);
    const profile = mig.migrateRecord(rec, { fileName: path.basename(file) });
    return { file, identification, record: rec, profile, validation: profile.firstNoteOffset };
  }

  importLegacy(fileNameOrPath, { save = false } = {}) {
    const bundle = this.readLegacy(fileNameOrPath);
    let saved = null;
    if (save) saved = this.saveProfile(bundle.profile);
    return {
      fileName: path.basename(bundle.file),
      identification: bundle.identification,
      validation: bundle.validation,
      profile: bundle.profile,
      saved: saved ? { profileId: saved.profileId, file: path.basename(this.profileFile(saved.profileId)) } : null,
    };
  }

  profileFile(profileId) {
    const safe = String(profileId).replace(/[^a-zA-Z0-9_.-]/g, '_');
    return path.join(this.profilesDir, `${safe}.json`);
  }

  saveProfile(profile) {
    const normalized = profile.format === mig.PROFILE_FORMAT ? profile : mig.migrateRecord(profile);
    if (!normalized.profileId) normalized.profileId = `prof_${crypto.randomUUID()}`;
    const file = this.profileFile(normalized.profileId);
    fs.writeFileSync(file, JSON.stringify(normalized, null, 2) + '\n');
    return normalized;
  }

  loadProfile(profileIdOrFile) {
    const file = path.isAbsolute(String(profileIdOrFile)) && fs.existsSync(profileIdOrFile)
      ? profileIdOrFile
      : this.profileFile(profileIdOrFile);
    const rec = mig.readJsonFile(file);
    // 再次打开已迁数据：版本识别必须落到 v2，不触发二次迁移
    const identification = mig.identifyVersion(rec);
    return { file, record: rec, identification };
  }

  listProfiles() {
    return this.listJsonFiles(this.profilesDir).map((file) => {
      const rec = mig.readJsonFile(file);
      const id = mig.identifyVersion(rec);
      return {
        file: path.basename(file),
        profileId: rec.profileId ?? path.basename(file, '.json'),
        name: rec.name ?? null,
        savedAt: rec.savedAt ?? null,
        schemaVersion: id.schemaVersion,
        generation: id.generation,
        inputterName: rec.inputter?.name ?? id.inputterName ?? null,
        sampleRate: rec.referenceClock?.sampleRate ?? null,
        offsetMs: rec.compensation?.offsetMs ?? rec.compensation?.fixedLatencyMs ?? null,
        n: rec.compensation?.n ?? rec.residualRecords?.length ?? null,
      };
    }).sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
  }
}

// 打开一条“有固定延迟的校准音”（旧文件或已迁档），重算残差分布并附复看数据
function openCalibrationTone({ archive, file, profileId, record, calibrationOptions = {} } = {}) {
  let bundle;
  if (record && typeof record === 'object') {
    const identification = mig.identifyVersion(record);
    const profile = mig.migrateRecord(record);
    bundle = { file: null, identification, record, profile, validation: profile.firstNoteOffset };
  } else if (profileId && archive) {
    const loaded = archive.loadProfile(profileId);
    bundle = { file: loaded.file, identification: loaded.identification, record: loaded.record, profile: loaded.record, validation: loaded.record.firstNoteOffset };
  } else if (file && archive) {
    bundle = archive.readLegacy(file);
  } else if (file) {
    const parsed = mig.readJsonFile(file);
    const identification = mig.identifyVersion(parsed);
    const profile = mig.migrateRecord(parsed, { fileName: path.basename(file) });
    bundle = { file, identification, record: parsed, profile, validation: profile.firstNoteOffset };
  } else {
    throw new Error('打开校准音需要 file / profileId / record 之一');
  }

  const p = bundle.profile;
  let recalibration = null;
  let reviewData = null;
  if (p.beats.length >= 2 && p.taps.length >= 2) {
    // 旧固定延迟校准音的记录延迟可能大于实时校准的 150ms 对齐窗；
    // 重开复查时按档内记录延迟放宽窗口（显式 calibrationOptions.windowMs 优先）。
    const recordedDelay = bundle.identification.delayMs ?? p.compensation?.fixedLatencyMs ?? 0;
    const windowMs = calibrationOptions.windowMs
      ?? Math.max(calib.DEFAULT_WINDOW_MS, Math.ceil(recordedDelay + 60));
    const opts = { ...calibrationOptions, windowMs };
    recalibration = calib.estimateFixedDelay(p.taps, p.beats, opts);
    reviewData = review.buildReview({
      beats: p.beats,
      taps: p.taps,
      calibration: recalibration,
      name: p.name ?? 'fixed-delay-tone',
    });
  }
  const residualRecords = buildResidualRecords(recalibration?.matches ?? p.residualRecords ?? [], recalibration ?? {});
  const distribution = buildBeatReferencedDistribution(residualRecords);
  const correspondence = recalibration
    ? verifyBeatCorrespondence({ beats: p.beats, matches: recalibration.matches ?? [], missedBeats: recalibration.missedBeats ?? [] })
    : null;

  return {
    fileName: bundle.file ? path.basename(bundle.file) : null,
    identification: bundle.identification,
    validation: bundle.validation,
    migration: {
      strategy: mig.SELECTED_CONVERSION_STRATEGY,
      referenceClock: p.referenceClock,
      compensation: p.compensation,
      segments: p.segments,
      migration: p.migration,
    },
    profile: p,
    recalibration,
    review: reviewData,
    residualRecords,
    distribution,
    correspondence,
  };
}

module.exports = {
  DEFAULT_CALIB_DIR,
  buildResidualRecords,
  buildBeatReferencedDistribution,
  verifyBeatCorrespondence,
  fingerprintTaps,
  tapsIdentical,
  buildCalibrationProfile,
  replayPractice,
  CalibrationArchive,
  openCalibrationTone,
};
