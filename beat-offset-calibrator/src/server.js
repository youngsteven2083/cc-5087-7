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

const WEB_DIR = path.join(__dirname, '..', 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

class AppServer {
  constructor() {
    this.store = new DeviceStore();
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
      default:
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `未知接口: ${route}` }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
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
