'use strict';

// 设备配置：延迟以“整帧”记录，同时写明帧率与音频采样率；切换后可从磁盘读回。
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
    this.audioSampleRate = Number(cfg.audioSampleRate); // 音频采样率 Hz
    this.outputLatencyFrames = Math.round(Number(cfg.outputLatencyFrames)); // 输出固定延迟（整帧）
    this.inputLatencyFrames = Math.round(Number(cfg.inputLatencyFrames ?? 0)); // 输入采集延迟（整帧）
    this.inputJitterMs = Number(cfg.inputJitterMs ?? 0); // 输入抖动（标准差，毫秒，独立变量）
    this.note = String(cfg.note ?? '');
  }

  get frameMs() { return 1000 / this.frameRate; }

  get outputLatencyMs() { return this.outputLatencyFrames * this.frameMs; }
  get inputLatencyMs() { return this.inputLatencyFrames * this.frameMs; }

  // 音频域换算：整帧延迟折算到采样数（四舍五入到整采样）
  get outputLatencySamples() {
    return Math.round(this.outputLatencyMs / 1000 * this.audioSampleRate);
  }
  get inputLatencySamples() {
    return Math.round(this.inputLatencyMs / 1000 * this.audioSampleRate);
  }

  // 校准要估计的设备固定时偏（输出 + 输入的确定性部分）
  get fixedLatencyMs() { return this.outputLatencyMs + this.inputLatencyMs; }

  toJSON() {
    return {
      id: this.id, name: this.name, frameRate: this.frameRate,
      audioSampleRate: this.audioSampleRate,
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
