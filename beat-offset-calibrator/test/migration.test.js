'use strict';

// 迁移验收用例：整帧补偿 -> 采样数、版本识别、首音偏移校验、
// 同名不同延迟两份旧结果保留、中途切采样率按区段重算、
// 校准档记录采样率、同刻回放与“漏拍不平移后续对应”。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const migration = require('../src/migration');
const profileMod = require('../src/profile');
const { DeviceConfig, DeviceStore } = require('../src/device');
const { AppServer } = require('../src/server');

const LEGACY_DIR = path.join(__dirname, '..', 'config', 'calibrations', 'legacy');
const FILE_A = 'legacy-tone-u01-delay100.json';
const FILE_B = 'legacy-tone-u01-delay166-rateswitch.json';

function tempArchiveRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beat-migrate-'));
  fs.mkdirSync(path.join(root, 'legacy'), { recursive: true });
  for (const f of [FILE_A, FILE_B]) {
    fs.copyFileSync(path.join(LEGACY_DIR, f), path.join(root, 'legacy', f));
  }
  return root;
}

test('版本识别：旧整帧校准音识别为 v1，迁移后为 v2，已迁数据再次打开仍是 v2 且幂等', () => {
  const recA = migration.readJsonFile(path.join(LEGACY_DIR, FILE_A));
  const id1 = migration.identifyVersion(recA);
  assert.equal(id1.recognized, true);
  assert.equal(id1.schemaVersion, 1);
  assert.equal(id1.generation, 'whole-frame');
  assert.equal(id1.isLegacy, true);
  assert.equal(id1.isMigrated, false);
  assert.equal(id1.inputterName, 'USB 麦克风 U-01');
  assert.equal(id1.delayMs, 100);

  const v2 = migration.migrateRecord(recA);
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.unit, 'samples');
  assert.equal(v2.conversionStrategy, 'record-reference-clock');
  assert.equal(v2.referenceClock.sampleRate, 48000);
  assert.equal(v2.compensation.outputLatencySamples, 3200);
  assert.equal(v2.compensation.inputLatencySamples, 1600);

  const id2 = migration.identifyVersion(v2);
  assert.equal(id2.schemaVersion, 2);
  assert.equal(id2.generation, 'sample-count');
  assert.equal(id2.isMigrated, true);

  const again = migration.migrateRecord(v2);
  assert.equal(again.migration.status, 'already-current');
  assert.equal(again.compensation.outputLatencySamples, 3200);
});

test('验收保留：输入器名称相同而延迟不同的两份旧校准结果同时存在、可分别读取', () => {
  const root = tempArchiveRoot();
  const archive = new profileMod.CalibrationArchive(root);
  const list = archive.listLegacyRecords();
  assert.equal(list.length, 2);
  assert.ok(list.every((r) => r.inputterName === 'USB 麦克风 U-01'), '两份记录输入器名称必须相同');
  const delays = list.map((r) => r.delayMs).sort((a, b) => a - b);
  assert.deepEqual(delays, [100, 166.667]);

  const a = archive.readLegacy(FILE_A);
  const b = archive.readLegacy(FILE_B);
  assert.notEqual(a.profile.profileId, b.profile.profileId, '两份结果必须以记录身份区分，不能按输入器名合并');
  assert.equal(a.profile.compensation.fixedLatencyMs, 100);
  assert.equal(b.profile.compensation.fixedLatencyMs, 166.667);
  // 原文件保持旧格式原件，迁移只产出新档
  const rawA = JSON.parse(fs.readFileSync(path.join(root, 'legacy', FILE_A), 'utf8'));
  assert.equal(rawA.schemaVersion, 1);
  assert.ok(rawA.outputLatencyFrames ?? rawA.device.outputLatencyFrames);
});

test('老谱首音偏移：声明值与首拍观测一致通过，不一致判 mismatch', () => {
  const fixture = migration.readJsonFile(path.join(LEGACY_DIR, FILE_A));
  const ok = migration.validateFirstNoteOffset(fixture);
  assert.equal(ok.valid, true);
  assert.equal(ok.status, 'valid');
  assert.equal(ok.discrepancyMs, 0);

  const bad = migration.validateFirstNoteOffset({ firstNoteOffsetMs: 120, beats: [0, 500, 1000] });
  assert.equal(bad.valid, false);
  assert.equal(bad.status, 'mismatch');
  assert.equal(bad.discrepancyMs, -120);

  const aligned = migration.validateFirstNoteOffset({ firstBeatOffsetMs: 120, beats: [120, 620] });
  assert.equal(aligned.valid, true);
});

test('设备中途切采样率：按记录生效区段分别重算采样，而非全段套用一次换算', () => {
  const recB = migration.readJsonFile(path.join(LEGACY_DIR, FILE_B));
  const profile = migration.migrateRecord(recB);
  assert.equal(profile.segments.length, 2);

  const [seg1, seg2] = profile.segments;
  assert.equal(seg1.sampleRate, 48000);
  assert.equal(seg2.sampleRate, 44100);
  // 3 输出帧 + 2 输入帧 @30fps：100ms / 66.667ms
  assert.equal(seg1.outputLatencySamples, 4800);
  assert.equal(seg1.inputLatencySamples, 3200);
  assert.equal(seg2.outputLatencySamples, 4410);
  assert.equal(seg2.inputLatencySamples, 2940);

  // 错误做法：全段用 48k 一次换算，后段会得到 4800/3200
  const naiveOut = migration.framesToSamples(3, 30, 48000);
  const naiveIn = migration.framesToSamples(2, 30, 48000);
  assert.equal(naiveOut, 4800);
  assert.notEqual(naiveOut, seg2.outputLatencySamples);
  assert.notEqual(naiveIn, seg2.inputLatencySamples);

  const atEarly = migration.compensationAt(profile, { beatIndex: 3 });
  const atLate = migration.compensationAt(profile, { beatIndex: 9 });
  assert.equal(atEarly.segmentId, 'rate-48k');
  assert.equal(atEarly.outputLatencySamples, 4800);
  assert.equal(atLate.segmentId, 'rate-44k1');
  assert.equal(atLate.outputLatencySamples, 4410);
  // 毫秒始终由各段保存的参考钟还原，延迟本身不随采样率切换改变
  assert.ok(Math.abs(atLate.fixedLatencyMs - 166.667) < 1e-6);
  assert.equal(migration.samplesToMs(4410, 44100), 100);
});

test('换算落点对照后选定“随校准记录保存转换参考钟”', () => {
  const cmp = migration.compareConversionStrategies();
  assert.equal(cmp.selected, 'record-reference-clock');
  assert.equal(cmp.options.length, 2);
  assert.equal(cmp.selectedStrategy.midRateSwitchCorrect, true);
  assert.equal(cmp.options.find((o) => o.id === 'device-read-site').reopenStable, false);
});

test('设备配置迁为 v2 采样数正；DeviceConfig 新旧格式都可读回', () => {
  const migrated = migration.migrateDeviceConfig({
    id: 'dev-x', name: '测试设备', frameRate: 60, audioSampleRate: 48000,
    outputLatencyFrames: 4, inputLatencyFrames: 2, inputJitterMs: 8,
  });
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.compensationUnit, 'samples');
  assert.equal(migrated.outputLatencySamples, 3200);
  assert.equal(migrated.inputLatencySamples, 1600);

  const v2 = new DeviceConfig(migrated);
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.outputLatencySamples, 3200);
  assert.equal(v2.inputLatencySamples, 1600);
  assert.ok(Math.abs(v2.outputLatencyMs - 66.667) < 0.01);
  assert.ok(Math.abs(v2.fixedLatencyMs - 100) < 0.01);
  assert.equal(Number.isInteger(v2.outputLatencyFrames), true); // 整帧出处保留

  const v1 = new DeviceConfig({ id: 'old', name: '旧设备', frameRate: 60, audioSampleRate: 48000, outputLatencyFrames: 4, inputLatencyFrames: 2 });
  assert.equal(v1.schemaVersion, 1);
  assert.equal(v1.compensationUnit, 'frames');
  assert.equal(v1.outputLatencySamples, 3200);
  assert.equal(v1.inputLatencySamples, 1600);

  // 随项目附带的 devices.json 已迁移为 v2 采样档，且旧测试要求的整帧整数仍在
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'devices.json'), 'utf8')).devices;
  assert.ok(shipped.length >= 3);
  for (const d of shipped) {
    assert.equal(d.schemaVersion, 2);
    assert.equal(d.compensationUnit, 'samples');
    assert.ok(Number.isInteger(d.outputLatencySamples));
    assert.ok(Number.isInteger(d.outputLatencyFrames));
    const cfg = new DeviceConfig(d);
    assert.equal(cfg.outputLatencySamples, d.outputLatencySamples);
  }
  const store = new DeviceStore();
  assert.equal(store.currentId, 'generic-60fps');
  assert.equal(store.current().outputLatencySamples, 3200);
});

test('节奏演奏台重开转换后的校准音：偏移残差分布可复查且记录回指拍位', () => {
  const root = tempArchiveRoot();
  const archive = new profileMod.CalibrationArchive(root);
  const openedA = profileMod.openCalibrationTone({ archive, file: FILE_A });
  assert.equal(openedA.identification.schemaVersion, 1); // 打开的是旧原件，识别为 v1 并即时迁移
  assert.equal(openedA.validation.valid, true);
  assert.ok(Math.abs(openedA.recalibration.offsetMs - 100) < 6, `A 重开偏移 ${openedA.recalibration.offsetMs}`);
  assert.equal(openedA.residualRecords.length, 12);
  assert.deepEqual(openedA.residualRecords.map((r) => r.beatIndex), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.ok(openedA.distribution.bins.every((b) => b.items.every((i) => Number.isInteger(i.beatIndex))));

  const openedB = profileMod.openCalibrationTone({ archive, file: FILE_B });
  assert.ok(Math.abs(openedB.recalibration.offsetMs - 166.667) < 10, `B 重开偏移 ${openedB.recalibration.offsetMs}`);
  assert.equal(openedB.migration.segments[1].outputLatencySamples, 4410);

  // 先把 B 的迁移档存入归档，再以 profileId 重开：必须识别为 v2，不重复迁移
  const imported = archive.importLegacy(FILE_B, { save: true });
  assert.equal(imported.profile.profileId, 'legacy-tone-u01-delay166-rateswitch');
  const reopened = profileMod.openCalibrationTone({ archive, profileId: 'legacy-tone-u01-delay166-rateswitch' });
  assert.equal(reopened.identification.schemaVersion, 2);
  assert.equal(reopened.identification.isMigrated, true);
  // 归档中保存的就是迁移档本身：再次打开按 v2 识别，区段采样不被二次换算
  assert.equal(reopened.profile.migration.status, 'migrated');
  assert.equal(reopened.profile.segments[1].outputLatencySamples, 4410);
  assert.ok(Math.abs(reopened.recalibration.offsetMs - 166.667) < 10);
});

test('相同敲击时刻回放练习场景：指纹一致，分布记录回指拍位；漏拍不平移后续对应', () => {
  const run1 = profileMod.replayPractice({ scenario: 'missed-beat' });
  const run2 = profileMod.replayPractice({ scenario: 'missed-beat' });
  assert.equal(run1.tapFingerprint.hash, run2.tapFingerprint.hash);
  assert.deepEqual(run1.taps, run2.taps, '固定种子回放必须得到相同敲击时刻');

  const r = run1;
  assert.equal(r.correspondence.missedIndices[0], 7);
  assert.equal(r.correspondence.ok, true);
  assert.equal(r.correspondence.noShiftAfterMiss, true);
  const effect = r.correspondence.missEffects[0];
  // 漏拍（第 7 拍）之后的对应拍号必须原样为 8..15，不能折叠成 7..14
  assert.deepEqual(effect.expectedAfter, [8, 9, 10, 11, 12, 13, 14, 15]);
  assert.deepEqual(effect.actualAfter, effect.expectedAfter, '漏拍后后续拍位不得整体平移');
  assert.ok(Math.abs(r.calibration.offsetMs - 80) < 6, `漏拍场景偏移 ${r.calibration.offsetMs}`);

  // 每条分布记录都能回指对应拍位，且直方图柱内带拍位
  assert.equal(r.residualRecords.length, 15);
  for (const rec of r.residualRecords) {
    assert.ok(Number.isInteger(rec.beatIndex) && rec.beatIndex >= 0 && rec.beatIndex < 16);
    assert.equal(rec.beatTimeMs, r.beats[rec.beatIndex]);
  }
  const binBeats = r.distribution.bins.flatMap((b) => b.beatIndices).sort((a, b) => a - b);
  assert.deepEqual(binBeats, r.residualRecords.map((x) => x.beatIndex).sort((a, b) => a - b));
});

test('校准档持久化：同时记录采样率参考钟，读回版本正确', () => {
  const root = tempArchiveRoot();
  const archive = new profileMod.CalibrationArchive(root);
  const replay = profileMod.replayPractice({
    scenario: 'fixed-delay', archive, save: true, sampleRate: 44100, frameRate: 30,
  });
  const profileId = replay.profile.profileId;
  const list = archive.listProfiles();
  assert.equal(list.length, 1);
  assert.equal(list[0].sampleRate, 44100);

  const loaded = archive.loadProfile(profileId);
  assert.equal(loaded.identification.schemaVersion, 2);
  assert.equal(loaded.record.referenceClock.sampleRate, 44100);
  const expectedSamples = Math.round(Math.abs(replay.calibration.offsetMs) / 1000 * 44100);
  assert.equal(loaded.record.compensation.offsetSamples, replay.profile.compensation.offsetSamples);
  assert.ok(Math.abs(loaded.record.compensation.offsetSamples - expectedSamples) <= 1);
  assert.equal(loaded.record.residualRecords.length, replay.residualRecords.length);
  assert.ok(loaded.record.residualRecords.every((x) => Number.isInteger(x.beatIndex)));
});

test('HTTP 端到端：新接口与图形入口页面可用', async () => {
  const app = new AppServer({ calibrationDir: path.join(__dirname, '..', 'config', 'calibrations') });
  const addr = await app.listen(0);
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const legacy = await fetch(`${base}/api/legacy/records`).then((r) => r.json());
    assert.equal(legacy.records.length, 2);
    assert.equal(legacy.strategy.selected, 'record-reference-clock');

    const migrated = await fetch(`${base}/api/legacy/migrate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: FILE_B }),
    }).then((r) => r.json());
    assert.equal(migrated.identification.schemaVersion, 1);
    assert.equal(migrated.profile.segments[1].outputLatencySamples, 4410);

    const opened = await fetch(`${base}/api/calibration-tone/open`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: FILE_A }),
    }).then((r) => r.json());
    assert.ok(Math.abs(opened.recalibration.offsetMs - 100) < 6);
    assert.equal(opened.residualRecords[0].beatIndex, 0);

    const replay = await fetch(`${base}/api/practice/replay`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario: 'missed-beat' }),
    }).then((r) => r.json());
    assert.equal(replay.correspondence.ok, true);
    assert.deepEqual(replay.correspondence.missedIndices, [7]);

    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.ok(html.includes('data-tab="offset-cal"'), '图形入口必须保留并新增节拍偏移校准页签');
    assert.ok(html.includes('节奏演奏台'), '页面必须包含节奏演奏台');
    assert.ok(html.includes('偏移残差分布'), '页面必须包含偏移残差分布核对区');
    const appJs = await fetch(`${base}/app.js`).then((r) => r.text());
    assert.ok(appJs.includes('/api/practice/replay'));
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});
