'use strict';

// 校准用到的纯统计工具：位置/散布、MAD 离群、OLS、置信区间、确定性 RNG。

function sum(xs) { return xs.reduce((a, b) => a + b, 0); }
function mean(xs) { return xs.length ? sum(xs) / xs.length : NaN; }

function variance(xs) {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return sum(xs.map((x) => (x - m) ** 2)) / (xs.length - 1);
}
function stdev(xs) { return Math.sqrt(variance(xs)); }

function median(xs) {
  const a = [...xs].sort((p, q) => p - q);
  const n = a.length;
  if (!n) return NaN;
  const mid = n >> 1;
  return n % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// 中位数绝对偏差（乘 1.4826 后对正态数据一致估计标准差）
function mad(xs) {
  const med = median(xs);
  const dev = xs.map((x) => Math.abs(x - med));
  return 1.4826 * median(dev);
}

// 残差的稳健位置（中位数）与尺度（MAD）
function robustLocation(xs) {
  return { center: median(xs), scale: mad(xs) };
}

// 普通最小二乘 y = a + b*x，返回截距/斜率与标准误
function linearRegression(xs, ys) {
  const n = xs.length;
  if (n < 2) throw new Error('回归至少需要 2 个点');
  const mx = mean(xs), my = mean(ys);
  let sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    sxx += dx * dx;
    sxy += dx * (ys[i] - my);
  }
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const resid = ys.map((y, i) => y - (intercept + slope * xs[i]));
  const s2 = n > 2 ? sum(resid.map((r) => r * r)) / (n - 2) : 0;
  return {
    intercept, slope,
    interceptSE: Math.sqrt(s2 * (1 / n + mx * mx / sxx)),
    slopeSE: Math.sqrt(s2 / sxx),
    residualStd: Math.sqrt(s2),
    residuals: resid,
  };
}

// t 分布双侧临界值简表（df -> t_{0.975}），df 超出表则趋近正态 1.96
const T_TABLE = {
  1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447,
  7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228, 11: 2.201, 12: 2.179,
  13: 2.160, 14: 2.145, 15: 2.131, 16: 2.120, 17: 2.110, 18: 2.093,
  19: 2.093, 20: 2.086, 21: 2.080, 22: 2.074, 23: 2.069, 24: 2.064,
  25: 2.060, 26: 2.056, 27: 2.052, 28: 2.048, 29: 2.045, 30: 2.042,
};
function tCritical(df, confidence = 0.95) {
  if (confidence !== 0.95) throw new Error('当前仅内置 95% 临界值');
  if (df <= 0) return NaN;
  return T_TABLE[Math.min(df, 30)] ?? 1.96;
}

// 置信区间（半宽）
function confidenceHalfWidth(se, df, confidence = 0.95) {
  const t = tCritical(df, confidence);
  return Number.isNaN(t) ? NaN : t * se;
}

// 确定性 RNG：mulberry32
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 标准正态（Box-Muller），返回可重复的生成函数
function gaussian(rand) {
  let spare = null;
  return function next() {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0, v = 0;
    while (u === 0) u = rand();
    while (v === 0) v = rand();
    const mag = Math.sqrt(-2 * Math.log(u));
    spare = mag * Math.sin(2 * Math.PI * v);
    return mag * Math.cos(2 * Math.PI * v);
  };
}

module.exports = {
  sum, mean, variance, stdev, median, mad, robustLocation,
  linearRegression, tCritical, confidenceHalfWidth,
  mulberry32, gaussian,
};
