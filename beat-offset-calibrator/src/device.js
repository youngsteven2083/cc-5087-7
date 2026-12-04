'use strict';

// 设备配置：v1 延迟以“整帧”记录（写明帧率与音频采样率）；
// 迁移后 v2 延迟以音频“采样数”为记录单位，并随档保存转换参考钟。
// 切换设备后写回磁盘并可读回；旧整帧档仍可直接读取。
const fs = require('node:fs');
const path = require('node:path');

const CONFIG_DIR = path.join(__dirname, '..', 'config');
const DEVICE_FILE = path.join(CONFIG_DIR, 'devices.json');
const STATE_FILE = path.join(CONFIG_DIR, 'state.json');

class DeviceConfig {
  constructor(cfg) {
    this.id = String(cfg.id);
    this.name = String(cfg.name);
    this.frameRate = Number(cfg.frameRate);           // 显示/合成帧率 Hz
    this.audioSampleRate = Number(cfg.audioSampleRate ?? cfg.sampleRate); // 音频采样率 Hz（转换参考钟）
    this.inputJitterMs = Number(cfg.inputJitterMs ?? 0); // 输入抖动（标准差，毫秒，独立变量）
    this.note = String(cfg.note ?? '');

    // 格式版本：v1 延迟按整帧记录；v2 延迟以音频采样数为记录单位（帧字段保留作出处）
    this.schemaVersion = Number(cfg.schemaVersion ?? cfg.version ?? 1);
    this.compensationUnit = String(cfg.compensationUnit ?? cfg.latencyUnit
      ?? (this.schemaVersion >= 2 && cfg.outputLatencySamples != null ? 'samples' : 'frames'));
    this.referenceClock = { frameRate: this.frameRate, sampleRate: this.audioSampleRate };

    this._outputLatencyMs = null;
    this._inputLatencyMs = null;
    this._outputLatencySamples = null;
    this._inputLatencySamples = null;

    const sampleCanonical = this.compensationUnit === 'samples'
      && (cfg.outputLatencySamples != null || cfg.inputLatencySamples != null);

    if (sampleCanonical) {
      // 迁后档：采样数是事实来源，毫秒由档内保存的参考采样率还原
      this._outputLatencySamples = Math.round(Number(cfg.outputLatencySamples ?? 0));
      this._inputLatencySamples = Math.round(Number(cfg.inputLatencySamples ?? 0));
      this._outputLatencyMs = round(this._outputLatencySamples / this.audioSampleRate * 1000, 3);
      this._inputLatencyMs = round(this._inputLatencySamples / this.audioSampleRate * 1000, 3);
      this.outputLatencyFrames = Math.round(Number(cfg.outputLatencyFrames
        ?? this._outputLatencyMs / this.frameMs));
      this.inputLatencyFrames = Math.round(Number(cfg.inputLatencyFrames
        ?? this._inputLatencyMs / this.frameMs));
    } else {
      // 旧档：整帧是事实来源，采样数在设备读取处按当前采样率派生（换算策略 A）
      this.outputLatencyFrames = Math.round(Number(cfg.outputLatencyFrames)); // 输出固定延迟（整帧）
      this.inputLatencyFrames = Math.round(Number(cfg.inputLatencyFrames ?? 0)); // 输入采集延迟（整帧）
    }
  }

  get frameMs() { return 1000 / this.frameRate; }

  get outputLatencyMs() {
    return this._outputLatencyMs != null
      ? this._outputLatencyMs
      : this.outputLatencyFrames * this.frameMs;
  }
  get inputLatencyMs() {
    return this._inputLatencyMs != null
      ? this._inputLatencyMs
      : this.inputLatencyFrames * this.frameMs;
  }

  // 音频域采样数：v2 直接采用记录值（换算策略 B，参考钟随档保存）；
  // v1 在设备读取处用当前采样率把整帧折算到整采样（策略 A）。
  get outputLatencySamples() {
    return this._outputLatencySamples != null
      ? this._outputLatencySamples
      : Math.round((this.outputLatencyFrames / this.frameRate) * this.audioSampleRate);
  }
  get inputLatencySamples() {
    return this._inputLatencySamples != null
      ? this._inputLatencySamples
      : Math.round((this.inputLatencyFrames / this.frameRate) * this.audioSampleRate);
  }

  // 校准要估计的设备固定时偏（输出 + 输入的确定性部分）
  get fixedLatencyMs() { return this.outputLatencyMs + this.inputLatencyMs; }

  toJSON() {
    return {
      schemaVersion: this.schemaVersion,
      compensationUnit: this.compensationUnit,
      id: this.id, name: this.name, frameRate: this.frameRate,
      audioSampleRate: this.audioSampleRate,
      referenceClock: { ...this.referenceClock },
      outputLatencyFrames: this.outputLatencyFrames,
      inputLatencyFrames: this.inputLatencyFrames,
      inputJitterMs: this.inputJitterMs, note: this.note,
      outputLatencyMs: round(this.outputLatencyMs, 3),
      inputLatencyMs: round(this.inputLatencyMs, 3),
      outputLatencySamples: this.outputLatencySamples,
      inputLatencySamples: this.inputLatencySamples,
      fixedLatencyMs: round(this.fixedLatencyMs, 3),
    };
  }
}

function round(x, digits = 3) {
  const k = 10 ** digits;
  return Math.round(x * k) / k;
}

function defaultDevices() {
  return [
    new DeviceConfig({
      id: 'generic-60fps', name: '通用设备 60Hz / 48kHz',
      frameRate: 60, audioSampleRate: 48000,
      outputLatencyFrames: 4, inputLatencyFrames: 2, inputJitterMs: 8,
      note: '浏览器 AudioContext 常见量级：输出 4 帧 + 输入 2 帧',
    }),
    new DeviceConfig({
      id: 'high-refresh-120', name: '高刷设备 120Hz / 48kHz',
      frameRate: 120, audioSampleRate: 48000,
      outputLatencyFrames: 3, inputLatencyFrames: 1, inputJitterMs: 5,
      note: '高帧率下整帧更短，固定延迟更低',
    }),
    new DeviceConfig({
      id: 'mobile-30fps', name: '移动设备 30Hz / 44.1kHz',
      frameRate: 30, audioSampleRate: 44100,
      outputLatencyFrames: 3, inputLatencyFrames: 2, inputJitterMs: 15,
      note: '移动端蓝牙/省电模式常见，抖动偏大',
    }),
  ];
}

class DeviceStore {
  constructor(deviceFile = DEVICE_FILE, stateFile = STATE_FILE) {
    this.deviceFile = deviceFile;
    this.stateFile = stateFile;
    this.devices = new Map();
    this.currentId = null;
    this.load();
  }

  load() {
    let list = null;
    try {
      list = JSON.parse(fs.readFileSync(this.deviceFile, 'utf8')).devices;
    } catch {
      list = null;
    }
    if (!Array.isArray(list) || !list.length) {
      this.devices = new Map(defaultDevices().map((d) => [d.id, d]));
      this.persistDevices();
    } else {
      this.devices = new Map(list.map((d) => [d.id, new DeviceConfig(d)]));
    }
    const firstId = this.devices.keys().next().value;
    try {
      this.currentId = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')).currentId;
    } catch {
      this.currentId = firstId;
      this.persistState();
    }
    if (!this.devices.has(this.currentId)) {
      this.currentId = firstId;
      this.persistState();
    }
  }

  persistDevices() {
    fs.mkdirSync(path.dirname(this.deviceFile), { recursive: true });
    const payload = { devices: [...this.devices.values()].map((d) => d.toJSON()) };
    fs.writeFileSync(this.deviceFile, JSON.stringify(payload, null, 2) + '\n');
  }

  persistState() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify({ currentId: this.currentId }, null, 2) + '\n');
  }

  list() { return [...this.devices.values()]; }
  get(id) { return this.devices.get(id) ?? null; }
  current() { return this.devices.get(this.currentId) ?? null; }

  select(id) {
    if (!this.devices.has(id)) throw new Error(`未知设备: ${id}`);
    this.currentId = id;
    this.persistState();
    return this.current();
  }

  save(cfg) {
    const dev = new DeviceConfig(cfg);
    this.devices.set(dev.id, dev);
    this.persistDevices();
    return dev;
  }
}

module.exports = { DeviceConfig, DeviceStore, defaultDevices, round };
