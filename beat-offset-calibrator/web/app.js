'use strict';

const $ = (sel) => document.querySelector(sel);
const api = async (path, body) => {
  const res = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error((await res.json()).error || res.status);
  return res.json();
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const reviewSessions = new Map();
let currentDevice = null;
let strategyInfo = null;
let legacyRecords = [];
let toneBundle = null;      // 最近一次在节奏演奏台打开的校准音
let lastLiveBundle = null;  // 校准关卡最近一次实时会话，用于进入节拍偏移校准

// ---------- 页签 ----------
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${btn.dataset.tab}`));
    if (btn.dataset.tab === 'offset-cal' && !legacyRecords.length) loadLegacyRecords();
  });
});

// ---------- 设备 ----------
async function loadDevices(selectId) {
  const data = await fetch('/api/devices').then((r) => r.json());
  const sel = $('#deviceSelect');
  sel.innerHTML = data.devices.map((d) => `<option value="${d.id}"${d.id === data.currentId ? ' selected' : ''}>${d.name}</option>`).join('');
  currentDevice = data.devices.find((d) => d.id === data.currentId) ?? null;
  renderDeviceMeta(currentDevice);
  renderDeviceList(data);
}
function renderDeviceMeta(d) {
  $('#deviceMeta').textContent = d
    ? `${d.schemaVersion === 2 ? 'v2 采样数' : 'v1 整帧'} · ${d.frameRate}Hz · 参考钟 ${d.audioSampleRate}Hz · 输出 ${d.outputLatencySamples} 采样（${d.outputLatencyFrames}帧/${d.outputLatencyMs}ms）· 固定延迟 ${d.fixedLatencyMs}ms · 抖动 σ=${d.inputJitterMs}ms`
    : '';
}
$('#deviceSelect').addEventListener('change', async (e) => {
  const d = await api('/api/devices/select', { deviceId: e.target.value });
  currentDevice = d;
  renderDeviceMeta(d);
  loadDevices();
});
function renderDeviceList(data) {
  $('#deviceList').innerHTML = data.devices.map((d) => `
    <div class="device-card ${d.id === data.currentId ? 'current' : ''}">
      <h4>${esc(d.name)} ${d.id === data.currentId ? '<span class="pill ok">当前</span>' : ''}
        <span class="version-badge ${d.schemaVersion === 2 ? 'v2' : 'v1'}">${d.schemaVersion === 2 ? 'v2 采样数' : 'v1 整帧'}</span>
      </h4>
      <dl>
        <dt>帧率</dt><dd>${d.frameRate} Hz（每帧 ${(1000 / d.frameRate).toFixed(2)} ms）</dd>
        <dt>音频采样率</dt><dd>${d.audioSampleRate} Hz（转换参考钟，随档保存）</dd>
        <dt>输出延迟</dt><dd>${d.outputLatencySamples} 采样 = ${d.outputLatencyMs} ms = ${d.outputLatencyFrames} 帧</dd>
        <dt>输入延迟</dt><dd>${d.inputLatencySamples} 采样 = ${d.inputLatencyMs} ms = ${d.inputLatencyFrames} 帧</dd>
        <dt>输入抖动</dt><dd>σ = ${d.inputJitterMs} ms（独立变量）</dd>
        <dt>固定时偏</dt><dd>${d.fixedLatencyMs} ms</dd>
        <dt>备注</dt><dd>${esc(d.note ?? '')}</dd>
      </dl>
      <button onclick="window.selectDevice('${d.id}')">切换到此设备</button>
    </div>`).join('');
  $('#deviceRaw').textContent = JSON.stringify(data, null, 2);
}
window.selectDevice = async (id) => { await api('/api/devices/select', { deviceId: id }); loadDevices(); };
$('#saveDevice').addEventListener('click', async () => {
  await api('/api/devices', {
    id: $('#dId').value.trim(), name: $('#dName').value.trim(),
    frameRate: Number($('#dFps').value), audioSampleRate: Number($('#dRate').value),
    outputLatencyFrames: Number($('#dOutFrames').value), inputLatencyFrames: Number($('#dInFrames').value),
    inputJitterMs: Number($('#dJitter').value), note: '图形端自定义',
  });
  loadDevices();
});

// ---------- 校准关卡（Web Audio） ----------
let audioCtx = null, session = null, schedulerTimer = null;
function ensureAudio() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}
function clickAt(ctx, when, freq = 880, dur = 0.05, gainVal = 0.25) {
  const osc = ctx.createOscillator(), gain = ctx.createGain();
  osc.type = 'sine'; osc.frequency.value = freq;
  gain.gain.setValueAtTime(gainVal, when);
  gain.gain.exponentialRampToValueAtTime(0.0001, when + dur);
  osc.connect(gain).connect(ctx.destination);
  osc.start(when); osc.stop(when + dur + 0.02);
}

$('#calStart').addEventListener('click', startCalibration);
$('#calStop').addEventListener('click', stopCalibration);
$('#enterOffsetCal').addEventListener('click', enterOffsetCalFromLive);

function startCalibration() {
  const ctx = ensureAudio();
  const bpm = Number($('#calBpm').value);
  const count = Number($('#calCount').value);
  const outputDelayMs = Number($('#calOutputDelay').value);
  const jitterSigma = Number($('#calJitter').value);
  const period = 60000 / bpm;
  const t0 = ctx.currentTime + 0.3;

  // 参考拍点（无延迟的“理想提示声时间”），实际声音在 outputDelayMs 后发出
  const refBeats = Array.from({ length: count }, (_, i) => (t0 * 1000) + i * period);
  refBeats.forEach((b, i) => clickAt(ctx, (b + outputDelayMs) / 1000, i === 0 ? 1100 : 880));

  session = { bpm, count, period, outputDelayMs, jitterSigma, refBeats, taps: [], startedAt: performance.now(), flash: [] };
  $('#flashRow').innerHTML = refBeats.map(() => '<span></span>').join('');
  $('#calStart').disabled = true; $('#calStop').disabled = false;
  $('#calStatus').textContent = `播放中：${count} 拍 @ ${bpm}BPM，输出延迟 ${outputDelayMs}ms，请跟随敲键…`;

  const dots = document.querySelectorAll('#flashRow span');
  let next = 0;
  schedulerTimer = setInterval(() => {
    const now = ctx.currentTime * 1000;
    while (next < count && refBeats[next] + outputDelayMs <= now + 30) {
      dots[next]?.classList.add('on');
      $('#metronome').classList.add('tick');
      setTimeout(() => $('#metronome').classList.remove('tick'), 90);
      setTimeout(() => dots[next]?.classList.remove('on'), 140);
      next++;
    }
    if (next >= count) {
      clearInterval(schedulerTimer);
      setTimeout(finishCalibration, 400);
    }
  }, 25);
}

function stopCalibration() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  if (session) finishCalibration();
  $('#calStart').disabled = false; $('#calStop').disabled = true;
}

document.addEventListener('keydown', (e) => {
  if (!session || e.repeat) return;
  if (e.code !== 'Space' && e.code !== 'KeyF' && e.code !== 'KeyJ') return;
  e.preventDefault();
  const nowMs = audioCtx.currentTime * 1000;
  session.taps.push(WebCalib.r4(nowMs));
  $('#metronome').classList.add('late');
  setTimeout(() => $('#metronome').classList.remove('late'), 80);
});

function finishCalibration() {
  if (!session) return;
  const { refBeats, taps, outputDelayMs } = session;
  const result = WebCalib.estimateFixedDelay(taps, refBeats);
  renderCalibrationResult(result, outputDelayMs);
  storeReview('live', refBeats, taps, result);
  lastLiveBundle = { refBeats, taps: [...taps], result, outputDelayMs };
  $('#calStatus').textContent = '结束。可从残差分布复盘，或点「进入节拍偏移校准」同屏核对版本迁移与分布。';
  $('#calStart').disabled = false; $('#calStop').disabled = true;
  session = null;
}

function renderCalibrationResult(r, knownOutputDelay) {
  const ci = r.confidenceInterval;
  const covered = ci ? knownOutputDelay >= ci.low && knownOutputDelay <= ci.high : null;
  $('#calResult').textContent =
    `有效击打 n=${r.n}，离群 ${r.outlierResiduals.length}，漏拍 ${r.missedBeats.length}\n` +
    `整体偏移估计（输出延迟为独立变量）：${r.offsetMs} ms（中位 ${r.offsetMedian} ms）\n` +
    `输入抖动（另一独立变量）：σ=${r.jitterMs ?? '—'} ms\n` +
    `95% 置信区间：${ci ? `[${ci.low}, ${ci.high}] ms，半宽 ${ci.halfWidth}` : '样本不足'}\n` +
    (knownOutputDelay ? `已知模拟输出延迟 ${knownOutputDelay}ms，${covered ? '落在置信区间内 ✓' : '未落在置信区间内 ✗'}` : '');
  renderHistogram('#calHistogram', r.inlierResiduals, r.outlierResiduals);
}

function renderHistogram(sel, inliers, outliers = [], binMs = 10) {
  const all = [...inliers, ...outliers];
  if (!all.length) { $(sel).innerHTML = '<p class="muted">无残差数据</p>'; return; }
  const h = WebCalib.buildHistogram(all, binMs);
  const max = Math.max(...h.bins.map((b) => b.count));
  const outMin = outliers.length ? Math.min(...outliers) : Infinity;
  const outMax = outliers.length ? Math.max(...outliers) : -Infinity;
  $(sel).innerHTML = h.bins.map((b) => {
    const hasOutlier = outliers.length && b.edge <= outMax && b.edge + binMs > outMin;
    const height = Math.round((b.count / max) * 110);
    return `<div class="hist-col">
      <div class="hist-bar ${hasOutlier ? 'outlier' : ''}" style="height:${height}px"><span class="cnt">${b.count}</span></div>
      <div class="lbl">${b.label}</div>
    </div>`;
  }).join('') + `<p class="muted" style="width:100%">均值 ${h.mean}ms · 中位 ${h.median}ms · 标准差 ${h.stdev ?? '—'}ms（黄色柱含离群击打）</p>`;
}

// ---------- 节拍偏移校准：旧格式版本识别 / 采样迁移 / 同屏核对 ----------
async function loadLegacyRecords() {
  try {
    const data = await fetch('/api/legacy/records').then((r) => r.json());
    legacyRecords = data.records ?? [];
    strategyInfo = data.strategy ?? null;
    const sel = $('#legacySelect');
    sel.innerHTML = legacyRecords.map((r) =>
      `<option value="${esc(r.file)}">${esc(r.inputterName ?? '未命名输入器')}｜延迟 ${r.delayMs ?? '?'}ms｜v${r.schemaVersion}｜${esc(r.file)}</option>`).join('');
    $('#offsetCalStatus').textContent =
      `已载入 ${legacyRecords.length} 份旧校准结果（输入器名称相同的两份按记录分别保留，延迟不同）。选择后先“识别版本并迁移”，再到节奏演奏台重开复查。`;
  } catch (err) {
    $('#offsetCalStatus').textContent = '旧校准结果载入失败：' + err.message;
  }
}
$('#legacyRefresh').addEventListener('click', loadLegacyRecords);

$('#legacyMigrate').addEventListener('click', async () => {
  const file = $('#legacySelect').value;
  $('#offsetCalStatus').textContent = `正在识别并迁移 ${file} …`;
  try {
    const j = await api('/api/legacy/migrate', { file });
    toneBundle = null;
    renderMigrationInfo({ identification: j.identification, validation: j.validation, migration: migrationViewFromProfile(j.profile) });
    $('#offsetHistogram').innerHTML = '<p class="muted">已完成版本识别与分段采样迁移；点「在节奏演奏台重开校准音」复查偏移残差分布。</p>';
    $('#residualTable').innerHTML = '';
    $('#stagePlay').disabled = true;
    $('#offsetCalStatus').textContent =
      `识别结果：${j.identification.generation}（schemaVersion=${j.identification.schemaVersion}）；` +
      `首音偏移校验 ${j.validation.valid ? '通过' : '不一致'}；迁移后 ${j.profile.segments.length} 个生效区段。`;
  } catch (err) {
    $('#offsetCalStatus').textContent = '迁移失败：' + err.message;
  }
});

$('#toneReopen').addEventListener('click', reopenSelectedTone);
async function reopenSelectedTone() {
  const file = $('#legacySelect').value;
  $('#offsetCalStatus').textContent = `在节奏演奏台重开 ${file} …`;
  try {
    const j = await api('/api/calibration-tone/open', { file });
    toneBundle = j;
    renderMigrationInfo({ identification: j.identification, validation: j.validation, migration: j.migration });
    renderBeatHistogram('#offsetHistogram', j.distribution, 'res');
    renderResidualRecords('#residualTable', j.residualRecords);
    buildRhythmStage(j.profile.beats);
    $('#stagePlay').disabled = false;
    $('#stageStatus').textContent = `已重开：${j.profile.beats.length} 拍，校准偏移 ${j.recalibration?.offsetMs ?? '—'}ms`;
    $('#offsetCalStatus').textContent =
      `重开完成：版本 v${j.identification.schemaVersion}（${j.identification.generation}），残差记录 ${j.residualRecords.length} 条均回指拍位；` +
      `漏拍 ${j.correspondence ? j.correspondence.missedIndices.join(',') || '无' : '—'}。`;
  } catch (err) {
    $('#offsetCalStatus').textContent = '重开失败：' + err.message;
  }
}

$('#stagePlay').addEventListener('click', playRhythmStage);
let rhythmTimer = null;
function buildRhythmStage(beats) {
  $('#rhythmFlash').innerHTML = (beats ?? []).map(() => '<span></span>').join('');
  $('#rhythmDot').classList.remove('tick');
}
function playRhythmStage() {
  if (!toneBundle?.profile?.beats?.length) return;
  const ctx = ensureAudio();
  const beats = toneBundle.profile.beats;
  const t0 = ctx.currentTime + 0.25;
  beats.forEach((b, i) => clickAt(ctx, t0 + b / 1000, i === 0 ? 1100 : 880));
  const dots = document.querySelectorAll('#rhythmFlash span');
  const dot = $('#rhythmDot');
  let next = 0;
  if (rhythmTimer) clearInterval(rhythmTimer);
  $('#stageStatus').textContent = '重放中…';
  rhythmTimer = setInterval(() => {
    const nowMs = (ctx.currentTime - t0) * 1000;
    while (next < beats.length && beats[next] <= nowMs + 30) {
      dots[next]?.classList.add('on');
      dot.classList.add('tick');
      setTimeout(() => dot.classList.remove('tick'), 90);
      setTimeout(() => dots[next]?.classList.remove('on'), 140);
      next++;
    }
    if (next >= beats.length) {
      clearInterval(rhythmTimer);
      rhythmTimer = null;
      $('#stageStatus').textContent = '重放结束；右侧为同一批敲击时刻的偏移残差分布。';
    }
  }, 25);
}

function migrationViewFromProfile(p) {
  return { strategy: p.conversionStrategy, referenceClock: p.referenceClock, compensation: p.compensation, segments: p.segments, migration: p.migration };
}

function strategyBoxHtml() {
  if (!strategyInfo) return '';
  const opts = strategyInfo.options ?? [];
  const selected = strategyInfo.selected;
  return `<div class="strategy-box">换算落点对照（已选定实现）：<br>` +
    opts.map((o) => `<div class="${o.id === selected ? 'selected' : ''}">
      ${o.id === selected ? '✅ 选定：' : '○ 备选：'}<b>${esc(o.name)}</b>
      <span class="muted">— ${esc(o.description)}</span>
      ${o.midRateSwitchCorrect ? '<span class="pill ok">支持中途切率</span>' : '<span class="pill warn">切率/重开不稳定</span>'}
    </div>`).join('') +
    `<div class="muted" style="margin-top:4px">${esc(strategyInfo.rationale)}</div></div>`;
}

function segmentTableHtml(segments) {
  const rows = (segments ?? []).map((s) => `<tr>
    <td>${esc(s.segmentId)}</td>
    <td>${s.startBeatIndex ?? 0}..${s.endBeatIndex ?? '末'}</td>
    <td>${s.frameRate ?? '—'}</td>
    <td>${s.sampleRate ?? '—'}</td>
    <td>${s.outputLatencyFrames ?? '—'} / ${s.inputLatencyFrames ?? '—'}</td>
    <td><b>${s.outputLatencySamples ?? '—'}</b> / <b>${s.inputLatencySamples ?? '—'}</b></td>
    <td>${s.fixedLatencyMs ?? '—'}</td>
  </tr>`).join('');
  return `<table class="seg-table"><thead><tr><th>生效区段</th><th>拍位范围</th><th>帧率 Hz</th><th>采样率 Hz</th>
    <th>输出帧/输入帧</th><th>输出采样/输入采样</th><th>固定延迟 ms</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderMigrationInfo({ identification, validation, migration, liveDevice = null }) {
  const id = identification ?? {};
  const sv = id.schemaVersion;
  const badge = sv === 2
    ? '<span class="version-badge v2">v2 采样数 · 已迁移</span>'
    : sv === 1
      ? '<span class="version-badge v1">v1 整帧补偿 · 旧格式</span>'
      : '<span class="version-badge unknown">版本待识别</span>';
  let html = `<div class="kv-line">格式：${esc(id.format ?? '—')} ${badge}</div>`;
  if (id.inputterName) html += `<div class="kv-line">输入器：<b>${esc(id.inputterName)}</b>
    <span class="muted">（同名不同延迟的两份旧结果各自保留，不按名称合并）</span></div>`;
  if (id.delayMs != null) html += `<div class="kv-line">记录固定延迟：<b>${id.delayMs} ms</b></div>`;
  if (validation) {
    html += `<div class="kv-line">老谱首音偏移校验：
      ${validation.valid ? '<span class="grade-perfect">通过 ✓</span>' : '<span class="grade-miss">不一致 ✗</span>'}
      <span class="muted">声明 ${validation.declaredOffsetMs ?? '—'}ms ｜ 首拍观测 ${validation.observedOffsetMs ?? '—'}ms ｜ 偏差 ${validation.discrepancyMs ?? '—'}ms</span></div>`;
  }
  const clock = migration?.referenceClock
    ?? (liveDevice ? { frameRate: liveDevice.frameRate, sampleRate: liveDevice.audioSampleRate } : null);
  if (clock) html += `<div class="kv-line">转换参考钟（随校准档保存）：${clock.frameRate} Hz 帧率 / ${clock.sampleRate} Hz 音频采样</div>`;
  html += strategyBoxHtml();
  const segments = migration?.segments
    ?? (liveDevice ? [{
      segmentId: 'current-device', startBeatIndex: 0, endBeatIndex: null,
      frameRate: liveDevice.frameRate, sampleRate: liveDevice.audioSampleRate,
      outputLatencyFrames: liveDevice.outputLatencyFrames, inputLatencyFrames: liveDevice.inputLatencyFrames,
      outputLatencySamples: liveDevice.outputLatencySamples, inputLatencySamples: liveDevice.inputLatencySamples,
      fixedLatencyMs: liveDevice.fixedLatencyMs,
    }] : []);
  if (segments.length) html += `<div style="margin-top:8px"><b>按生效区段重算的采样补偿：</b></div>${segmentTableHtml(segments)}`;
  $('#migrationInfo').innerHTML = html;
}

function buildBeatDistribution(records, binMs = 10) {
  const residuals = records.map((r) => r.residualMs).filter((x) => Number.isFinite(x));
  if (!residuals.length) return { binMs, bins: [] };
  const lo = Math.floor((Math.min(...residuals) - 20) / binMs) * binMs;
  const hi = Math.ceil((Math.max(...residuals) + 20) / binMs) * binMs;
  const bins = [];
  for (let edge = lo; edge < hi; edge += binMs) {
    const items = records.filter((r) => r.residualMs >= edge && r.residualMs < edge + binMs);
    bins.push({ edge, label: `${edge}..${edge + binMs}`, count: items.length, items });
  }
  return { binMs, bins };
}

function renderBeatHistogram(sel, dist, rowPrefix) {
  const el = $(sel);
  if (!dist?.bins?.length) { el.innerHTML = '<p class="muted">无残差数据</p>'; return; }
  const max = Math.max(...dist.bins.map((b) => b.count));
  el.classList.add('beat-ref');
  el.innerHTML = dist.bins.map((b) => {
    const height = Math.round((b.count / max) * 96);
    const chips = b.items.map((i) => `<span class="beat-chip" data-beat="${i.beatIndex}" data-prefix="${rowPrefix}">#${i.beatIndex}</span>`).join('');
    return `<div class="hist-col">
      <div class="hist-bar" style="height:${height}px"><span class="cnt">${b.count}</span></div>
      <div class="lbl">${b.label}</div>
      <div class="beat-chips">${chips}</div>
    </div>`;
  }).join('') + '<p class="muted" style="width:100%">柱下 <b>#拍位</b> 是该残差回指的对应拍；点击标记可在下表定位该行。</p>';
  el.querySelectorAll('.beat-chip').forEach((chip) => chip.addEventListener('click', () => {
    highlightRow(`${chip.dataset.prefix}-row-${chip.dataset.beat}`);
  }));
}

function highlightRow(id) {
  document.querySelectorAll('.residual-row.highlight').forEach((r) => r.classList.remove('highlight'));
  const row = document.getElementById(id);
  if (row) { row.classList.add('highlight'); row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
}

function renderResidualRecords(sel, records) {
  $(sel).innerHTML = `<table><thead><tr><th>拍位</th><th>提示声 ms</th><th>实际击键 ms</th><th>残差 ms（tap−beat）</th><th>归属</th></tr></thead>
    <tbody>${(records ?? []).map((r) => `<tr id="res-row-${r.beatIndex}" class="residual-row">
      <td><b>#${r.beatIndex}</b></td><td>${r.beatTimeMs}</td><td>${r.tapTimeMs ?? '—'}</td>
      <td>${r.residualMs}</td><td>${r.inlier ? '内点' : '离群'}</td></tr>`).join('')}</tbody></table>`;
}

async function enterOffsetCalFromLive() {
  document.querySelector('.tab[data-tab="offset-cal"]').click();
  await loadLegacyRecords().catch(() => {});
  if (!lastLiveBundle) {
    $('#offsetCalStatus').textContent = '请先在「校准关卡」播放有固定延迟的校准音并敲击；也可直接选择下方旧校准结果。';
    return;
  }
  const b = lastLiveBundle;
  const inlierSet = new Set(b.result.inlierResiduals ?? []);
  const records = (b.result.matches ?? []).map((m) => ({
    beatIndex: m.beatIndex,
    beatTimeMs: WebCalib.r4(m.beatTime),
    tapTimeMs: WebCalib.r4(m.tapTime),
    residualMs: m.residual,
    inlier: inlierSet.has(m.residual),
  }));
  renderMigrationInfo({
    identification: { schemaVersion: 2, format: 'live-graphical-session', inputterName: currentDevice?.name ?? '当前设备', delayMs: b.outputDelayMs },
    validation: null,
    migration: null,
    liveDevice: currentDevice,
  });
  renderBeatHistogram('#offsetHistogram', buildBeatDistribution(records), 'res');
  renderResidualRecords('#residualTable', records);
  $('#stagePlay').disabled = true;
  $('#stageStatus').textContent = '实时会话已在「校准关卡」播放；节奏演奏台用于重开已迁移的旧校准音。';
  $('#offsetCalStatus').textContent =
    `已从固定延迟校准音进入节拍偏移校准：本次偏移 ${b.result.offsetMs}ms（n=${b.result.n}），` +
    `分布记录均带拍位回指；正在把校准档（含采样率 ${currentDevice?.audioSampleRate ?? 48000}Hz 参考钟）保存到归档…`;
  try {
    const saved = await api('/api/profiles', {
      name: `图形端实时校准 ${new Date().toLocaleTimeString()}`,
      taps: b.taps, beatTimes: b.refBeats,
      sampleRate: currentDevice?.audioSampleRate ?? 48000,
      frameRate: currentDevice?.frameRate ?? 60,
    });
    $('#offsetCalStatus').textContent =
      `校准档已保存（${saved.profileId}）：记录采样率 ${saved.referenceClock.sampleRate}Hz、偏移 ${saved.compensation.offsetMs}ms、` +
      `残差记录 ${saved.residualRecords.length} 条可回指拍位。`;
  } catch (err) {
    $('#offsetCalStatus').textContent = '校准档保存失败（分布仍可核对）：' + err.message;
  }
}

// ---------- 练习场景同刻回放 + 漏拍复查 ----------
$('#practiceReplay').addEventListener('click', replayPracticeView);
async function replayPracticeView() {
  const scenario = $('#practiceScenario').value;
  const save = $('#practiceSave').checked;
  $('#correspondenceVerdict').textContent = '回放中（场景带固定种子，敲击时刻可复现）…';
  try {
    const j = await api('/api/practice/replay', { scenario, save });
    const c = j.correspondence;
    const fp = j.tapFingerprint;
    const verdictClass = c.ok ? 'verdict-ok' : 'verdict-bad';
    const missLine = c.missedIndices.length
      ? `检出漏拍拍位：${c.missedIndices.join(', ')}。漏拍后的后续对应拍号序列：` +
        c.missEffects.map((e) => `第 ${e.missBeatIndex} 拍之后实际归属 [${e.actualAfter.join(',')}]，期望 [${e.expectedAfter.join(',')}]，${e.noShift ? '一致（未平移）✓' : '发生平移 ✗'}`).join('；')
      : '本场景无漏拍。';
    $('#correspondenceVerdict').className = `result ${verdictClass}`;
    $('#correspondenceVerdict').textContent =
      `同刻回放指纹：${fp.hash}（${fp.count} 次敲击，首击 ${fp.firstMs}ms / 末击 ${fp.lastMs}ms）——相同种子/相同敲击时刻可重复回放。\n` +
      `校准偏移 ${j.calibration.offsetMs}ms（真值见场景参数），抖动 σ=${j.calibration.jitterMs ?? '—'}ms。\n` +
      `拍位对应复查：${c.ok ? '通过 ✓' : '未通过 ✗'}。${missLine}\n` +
      (save && j.profile?.profileId ? `已保存校准档 ${j.profile.profileId}（采样率参考钟 ${j.profile.referenceClock.sampleRate}Hz）。` : '');
    renderBeatHistogram('#practiceHistogram', j.distribution, 'prac');
    renderPracticeTable('#practiceTable', c.rows);
  } catch (err) {
    $('#correspondenceVerdict').className = 'result verdict-bad';
    $('#correspondenceVerdict').textContent = '回放失败：' + err.message;
  }
}

function renderPracticeTable(sel, rows) {
  $(sel).innerHTML = `<table><thead><tr><th>拍位</th><th>提示声 ms</th><th>状态</th><th>实际击键 ms</th><th>残差 ms</th><th>对应关系</th></tr></thead>
    <tbody>${(rows ?? []).map((r) => `<tr id="prac-row-${r.beatIndex}" class="residual-row">
      <td><b>#${r.beatIndex}</b></td><td>${r.cueMs}</td>
      <td>${r.state === 'missed' ? '<span class="grade-miss">漏拍</span>' : r.state === 'matched' ? '命中' : '无输入'}</td>
      <td>${r.tapMs ?? '—'}</td><td>${r.residualMs ?? '—'}</td>
      <td>${r.correspondenceOk ? '<span class="grade-perfect">对应原拍位</span>' : '<span class="grade-miss">错位</span>'}</td></tr>`).join('')}</tbody></table>`;
}

// ---------- 场景实验 ----------
$('#runScenario').addEventListener('click', async () => {
  const scenario = $('#scenarioSelect').value;
  const method = $('#methodSelect').value;
  const sc = await api('/api/simulate', { scenario });
  const result = await api('/api/calibrate', { scenario, method });
  renderScenarioResult(scenario, sc, method, result);
  const calibLike = result.base ?? result;
  if (calibLike.matches) storeReview(scenario, sc.beats, sc.taps, calibLike);
});

function renderScenarioResult(name, sc, method, r) {
  const lines = [`场景：${name}｜方法：${method}`];
  if (typeof r.offsetMs === 'number') {
    lines.push(`整体偏移估计：${r.offsetMs} ms，输入抖动 σ=${r.jitterMs ?? '—'} ms`);
    if (r.confidenceInterval) lines.push(`95% CI：[${r.confidenceInterval.low}, ${r.confidenceInterval.high}] ms`);
    lines.push(`离群残差：${JSON.stringify(r.outlierResiduals ?? [])}，漏拍：${(r.missedBeats ?? []).map((b) => b.beatIndex).join(',') || '无'}`);
  }
  if (r.drift) lines.push(`漂移：斜率 ${r.drift.slopePpm} ppm（CI [${r.drift.slopePpmCI.low}, ${r.drift.slopePpmCI.high}]），截距 ${r.drift.interceptMs}ms`);
  if (typeof r.shiftMs === 'number') lines.push(`段延迟：${r.detected ? '检出' : '未检出'}，切点拍 ${r.cutBeatIndex}，跳变 ${r.shiftMs}ms（前段 ${r.beforeMs} → 后段 ${r.afterMs}），t=${r.tStat}`);
  if (r.phaseAlignment) lines.push(`拍号对齐：恢复周期 ${r.phaseAlignment.recoveredPeriodMs}ms（误差 ${r.phaseAlignment.periodErrorPct}%），相位 ${r.phaseAlignment.phaseMs}ms`);
  if (typeof r.heldBiasMs === 'number') lines.push(`留出验证：偏差 ${r.heldBiasMs}ms，RMSE ${r.heldRmseMs}ms，留出漏拍 ${r.missedOnHeld.length}`);
  if (r.path) lines.push(`联合 DP：漏拍 ${r.missedBeats.map((b) => b.beatIndex).join(',') || '无'}，多敲 ${r.extraTaps.length}`);
  lines.push('', '场景真值：' + JSON.stringify(sc.params));
  $('#scenarioResult').textContent = lines.join('\n');

  const c = r.base ?? r;
  if (c.inlierResiduals) renderHistogram('#scenarioHistogram', c.inlierResiduals, c.outlierResiduals ?? []);
  if (c.matches) renderTimeline('#scenarioTimeline', sc.beats, c, c.offsetMs);
}

function renderTimeline(sel, beats, c, offsetMs) {
  const byBeat = new Map(c.matches.map((m) => [m.beatIndex, m]));
  const rows = beats.map((beat, i) => {
    const m = byBeat.get(i);
    const target = WebCalib.r4(beat + offsetMs);
    const grade = !m ? '<span class="grade-miss">漏拍/空拍</span>'
      : Math.abs(m.residual - offsetMs) <= 40 ? '<span class="grade-perfect">perfect</span>'
      : Math.abs(m.residual - offsetMs) <= 80 ? '<span class="grade-good">good</span>'
      : '<span class="grade-miss">miss</span>';
    return `<tr><td>${i}</td><td>${WebCalib.r4(beat)}</td><td>${target}</td><td>${m ? WebCalib.r4(m.tapTime) : '—'}</td><td>${m ? m.residual : '—'}</td><td>${m ? WebCalib.r4(m.residual - offsetMs) : '—'}</td><td>${grade}</td></tr>`;
  }).join('');
  $(sel).innerHTML = `<table><thead><tr><th>拍号</th><th>提示声 ms</th><th>目标 ms</th><th>实际击键 ms</th><th>相对提示声移位</th><th>相对窗口中心误差</th><th>判定</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// ---------- 逐步复看 ----------
function storeReview(name, beats, taps, calibration) {
  const residuals = calibration.inlierResiduals ?? [];
  reviewSessions.set(`${name}@${new Date().toLocaleTimeString()}`, {
    summary: {
      offsetMs: calibration.offsetMs, ci: calibration.confidenceInterval,
      jitterMs: calibration.jitterMs, n: calibration.n,
      outliers: (calibration.outlierResiduals ?? []).length,
      missed: (calibration.missedBeats ?? []).length,
    },
    distribution: WebCalib.buildHistogram([...residuals, ...(calibration.outlierResiduals ?? [])]),
    inliers: residuals, outlierResiduals: calibration.outlierResiduals ?? [],
    timeline: { beats, matches: calibration.matches ?? [], offsetMs: calibration.offsetMs },
  });
  refreshReviewSelect();
}
function refreshReviewSelect() {
  $('#reviewSelect').innerHTML = [...reviewSessions.keys()].map((k) => `<option>${k}</option>`).join('');
  renderReview();
}
function renderReview() {
  const key = $('#reviewSelect').value, view = $('#reviewView').value;
  const s = reviewSessions.get(key);
  if (!s) return;
  $('#reviewSummary').textContent = JSON.stringify(s.summary, null, 2);
  $('#reviewHistogram').style.display = view === 'timeline' ? 'none' : 'flex';
  $('#reviewTimeline').style.display = view === 'distribution' ? 'none' : 'block';
  if (view !== 'timeline') renderHistogram('#reviewHistogram', s.inliers, s.outlierResiduals);
  if (view !== 'distribution') renderTimeline('#reviewTimeline', s.timeline.beats, { matches: s.timeline.matches }, s.timeline.offsetMs);
}
$('#reviewView').addEventListener('change', renderReview);
$('#reviewSelect').addEventListener('change', renderReview);
$('#refreshReview').addEventListener('click', refreshReviewSelect);

// ---------- 初始化 ----------
loadDevices().catch((err) => { $('#calStatus').textContent = '设备加载失败：' + err.message; });
loadLegacyRecords().catch((err) => { $('#offsetCalStatus').textContent = '旧校准结果加载失败：' + err.message; });
