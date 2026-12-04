'use strict';

// 独立图形入口的本地后端：零依赖 HTTP，提供设备切换、场景模拟、
// 校准、判定、盲留谱与复看数据。浏览器仅负责渲染与采集。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const { DeviceStore } = require('./device');
const scenarios = require('./scenarios');
const calib = require('./calibrator');
const { Judge } = require('./judge');
const { generateBlindChart, settleBlindChart } = require('./blindchart');
const { buildReview } = require('./review');
const migration = require('./migration');
const profileStore = require('./profile');

const WEB_DIR = path.join(__dirname, '..', 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

class AppServer {
  constructor(options = {}) {
    this.store = new DeviceStore();
    this.archive = new profileStore.CalibrationArchive(options.calibrationDir ?? profileStore.DEFAULT_CALIB_DIR);
    this.server = http.createServer((req, res) => this.handle(req, res));
  }

  async handle(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return this.api(req, res, url);
      return this.static(req, res, url);
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  static(req, res, url) {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const file = path.normalize(path.join(WEB_DIR, rel));
    if (!file.startsWith(WEB_DIR)) { res.writeHead(403); return res.end('forbidden'); }
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (c) => { data += c; if (data.length > 1e6) reject(new Error('请求体过大')); });
      req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
      req.on('error', reject);
    });
  }

  async api(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    const body = ['POST', 'PUT'].includes(req.method) ? await this.readBody(req) : {};
    let result;

    switch (route) {
      case 'GET /api/devices':
        result = { currentId: this.store.currentId, devices: this.store.list().map((d) => d.toJSON()) };
        break;
      case 'POST /api/devices/select':
        result = this.store.select(body.deviceId).toJSON();
        break;
      case 'POST /api/devices':
        result = this.store.save(body).toJSON();
        break;
      case 'GET /api/scenarios':
        result = { names: Object.keys(scenarios.SCENARIOS) };
        break;
      case 'POST /api/simulate':
        result = scenarios.runScenario(body.scenario, body.overrides ?? {});
        break;
      case 'POST /api/calibrate':
        result = this.runCalibration(body);
        break;
      case 'POST /api/heldout': {
        const sc = scenarios.runScenario('missed-heldout', body.overrides ?? {});
        result = calib.heldoutValidate(sc.trainTaps, sc.heldTaps, sc.trainBeats, sc.heldBeats, body.options ?? {});
        break;
      }
      case 'POST /api/judge': {
        const judge = new Judge(body.calibration, body.options ?? {});
        result = judge.judge(body.taps, body.beatTimes);
        break;
      }
      case 'POST /api/blind-chart': {
        const chart = generateBlindChart(body.chartOptions ?? {});
        result = settleBlindChart(chart, body.taps ?? [], body.calibration, body.options ?? {});
        break;
      }
      case 'POST /api/review': {
        const sc = scenarios.runScenario(body.scenario ?? 'fixed-delay', body.overrides ?? {});
        const calResult = this.runCalibration({
          scenario: body.scenario ?? 'fixed-delay',
          method: body.method ?? 'grid-mad',
          overrides: body.overrides ?? {},
        });
        // shift 等方法把基础校准嵌在 base 中，复看统一取基础校准
        const reviewCalibration = calResult.base ?? calResult;
        result = buildReview({ beats: sc.beats, taps: sc.taps, calibration: reviewCalibration, name: sc.kind });
        break;
      }
      case 'POST /api/live-calibrate':
        // 图形端实时采集的敲击直接送入同一套校准逻辑
        result = this.runCalibration({ ...body, scenario: null, taps: body.taps, beatTimes: body.beatTimes });
        break;
      case 'GET /api/legacy/records':
        // 两份输入器名称相同而延迟不同的旧校准结果在此同时保留
        result = { records: this.archive.listLegacyRecords(), strategy: migration.compareConversionStrategies() };
        break;
      case 'POST /api/legacy/inspect': {
        const rec = body.record ?? {};
        result = {
          identification: migration.identifyVersion(rec),
          firstNoteOffset: migration.validateFirstNoteOffset(rec),
          strategy: migration.SELECTED_CONVERSION_STRATEGY,
        };
        break;
      }
      case 'POST /api/legacy/migrate': {
        const saved = body.save ? this.archive.importLegacy(body.file, { save: true }) : null;
        const bundle = body.record
          ? (() => {
              const identification = migration.identifyVersion(body.record);
              const profile = migration.migrateRecord(body.record);
              return { identification, validation: profile.firstNoteOffset, profile };
            })()
          : this.archive.importLegacy(body.file, { save: false });
        result = { ...bundle, saved };
        break;
      }
      case 'POST /api/calibration-tone/open':
        // 在节奏演奏台重开（转换后的）有固定延迟的校准音，复查偏移残差分布
        result = profileStore.openCalibrationTone({
          archive: this.archive,
          file: body.file,
          profileId: body.profileId,
          record: body.record,
          calibrationOptions: body.calibrationOptions ?? {},
        });
        break;
      case 'GET /api/profiles':
        result = { profiles: this.archive.listProfiles() };
        break;
      case 'POST /api/profiles':
        result = this.saveProfileFromBody(body);
        break;
      case 'POST /api/practice/replay':
        // 用相同（确定性种子）敲击时刻回放练习场景；分布记录回指拍位，
        // 漏拍用对应输出复查“漏拍不平移后续对应”。
        result = profileStore.replayPractice({
          scenario: body.scenario ?? 'missed-beat',
          overrides: body.overrides ?? {},
          method: body.method ?? 'grid-mad',
          options: body.options ?? {},
          taps: body.taps,
          beatTimes: body.beatTimes,
          sampleRate: body.sampleRate ?? 48000,
          frameRate: body.frameRate ?? 60,
          archive: this.archive,
          save: !!body.save,
          profileName: body.name,
        });
        break;
      default:
        if (req.method === 'GET' && url.pathname.startsWith('/api/profiles/')) {
          result = this.archive.loadProfile(decodeURIComponent(url.pathname.slice('/api/profiles/'.length)));
          break;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `未知接口: ${route}` }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  }

  // 图形端把一次校准（实时或场景）存为校准档：记录采样率参考钟与拍位回指残差
  saveProfileFromBody(body) {
    let calibration;
    let beats = body.beatTimes ?? [];
    let taps = body.taps ?? [];
    if (body.scenario) {
      const sc = scenarios.runScenario(body.scenario, body.overrides ?? {});
      beats = sc.beats; taps = sc.taps;
      calibration = this.runCalibration({
        scenario: body.scenario, method: body.method ?? 'grid-mad', overrides: body.overrides ?? {}, options: body.options ?? {},
      });
      if (calibration.base) calibration = calibration.base;
    } else {
      calibration = this.runCalibration({ method: body.method ?? 'grid-mad', taps, beatTimes: beats, options: body.options ?? {} });
      if (calibration.base) calibration = calibration.base;
      if (body.method === 'joint-dp' && calibration.path) {
        calibration.matches = calibration.path.filter((p) => p.kind === 'match').map((p) => ({
          beatIndex: p.beatIndex, beatTime: beats[p.beatIndex], tapTime: p.tapTime, residual: p.residual,
        }));
        calibration.inlierResiduals = calibration.matches.map((m) => m.residual);
        calibration.outlierResiduals = [];
      }
    }
    const currentDevice = this.store.current();
    const sampleRate = Number(body.sampleRate ?? currentDevice?.audioSampleRate ?? 48000);
    const frameRate = Number(body.frameRate ?? currentDevice?.frameRate ?? 60);
    const profile = profileStore.buildCalibrationProfile({
      name: body.name ?? '图形端校准档',
      calibration, beats, taps, sampleRate, frameRate,
      inputter: body.inputter ?? (currentDevice ? { name: currentDevice.name, id: currentDevice.id } : null),
      source: { kind: body.scenario ? 'scenario' : 'live-graphical-entry', scenario: body.scenario ?? null },
    });
    return this.archive.saveProfile(profile);
  }

  runCalibration(body) {
    let taps, beatTimes, opts = body.options ?? {};
    if (body.scenario) {
      const sc = scenarios.runScenario(body.scenario, body.overrides ?? {});
      taps = sc.taps; beatTimes = sc.beats;
    } else {
      taps = body.taps; beatTimes = body.beatTimes;
    }
    switch (body.method) {
      case 'joint-dp': {
        const j = calib.jointCalibration(taps, beatTimes, opts);
        // 适配出 matches，供逐步复看时间线复用同一渲染
        j.matches = j.path.filter((p) => p.kind === 'match').map((p) => ({
          beatIndex: p.beatIndex, beatTime: beatTimes[p.beatIndex], tapTime: p.tapTime, residual: p.residual,
        }));
        j.inlierResiduals = j.matches.map((m) => m.residual);
        j.outlierResiduals = [];
        return j;
      }
      case 'two-step': return calib.twoStepCalibration(taps, beatTimes, opts);
      case 'drift': return calib.estimateDrift(taps, beatTimes, opts);
      case 'shift': return calib.detectShiftSegment(taps, beatTimes, opts);
      default: return calib.estimateFixedDelay(taps, beatTimes, opts);
    }
  }

  listen(port = 5173) {
    return new Promise((resolve) => this.server.listen(port, () => resolve(this.server.address())));
  }
}

module.exports = { AppServer };
