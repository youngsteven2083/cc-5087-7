'use strict';

const $ = (sel) => document.querySelector(sel);
const api = async (path, body) => {
  const res = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error((await res.json()).error || res.status);
  return res.json();
};

const reviewSessions = new Map();

// ---------- 页签 ----------
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${btn.dataset.tab}`));
  });
});

// ---------- 设备 ----------
async function loadDevices(selectId) {
  const data = await fetch('/api/devices').then((r) => r.json());
  const sel = $('#deviceSelect');
  sel.innerHTML = data.devices.map((d) => `<option value="${d.id}"${d.id === data.currentId ? ' selected' : ''}>${d.name}</option>`).join('');
  renderDeviceMeta(data.devices.find((d) => d.id === data.currentId));
  renderDeviceList(data);
}
function renderDeviceMeta(d) {
  $('#deviceMeta').textContent = d
    ? `${d.frameRate}Hz · ${d.audioSampleRate}Hz · 输出 ${d.outputLatencyFrames} 帧 (${d.outputLatencyMs}ms) · 固定延迟 ${d.fixedLatencyMs}ms · 抖动 σ=${d.inputJitterMs}ms`
    : '';
}
$('#deviceSelect').addEventListener('change', async (e) => {
  const d = await api('/api/devices/select', { deviceId: e.target.value });
  renderDeviceMeta(d);
  loadDevices();
});
function renderDeviceList(data) {
  $('#deviceList').innerHTML = data.devices.map((d) => `
    <div class="device-card ${d.id === data.currentId ? 'current' : ''}">
      <h4>${d.name} ${d.id === data.currentId ? '<span class="pill ok">当前</span>' : ''}</h4>
      <dl>
        <dt>帧率</dt><dd>${d.frameRate} Hz（每帧 ${(1000 / d.frameRate).toFixed(2)} ms）</dd>
        <dt>音频采样率</dt><dd>${d.audioSampleRate} Hz</dd>
        <dt>输出延迟</dt><dd>${d.outputLatencyFrames} 帧 = ${d.outputLatencyMs} ms = ${d.outputLatencySamples} 采样</dd>
        <dt>输入延迟</dt><dd>${d.inputLatencyFrames} 帧 = ${d.inputLatencyMs} ms</dd>
        <dt>输入抖动</dt><dd>σ = ${d.inputJitterMs} ms（独立变量）</dd>
        <dt>固定时偏</dt><dd>${d.fixedLatencyMs} ms</dd>
        <dt>备注</dt><dd>${d.note ?? ''}</dd>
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
  $('#calStatus').textContent = '结束。可从残差分布复盘，或到“逐步复看”单独查看分布。';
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
