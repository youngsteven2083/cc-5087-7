#!/usr/bin/env node
'use strict';

// 独立图形入口：启动本地服务器并尝试打开浏览器。
const { spawn } = require('node:child_process');
const { AppServer } = require('../src/server');

const port = Number(process.env.PORT ?? 5173);

function openBrowser(url) {
  const platform = process.platform;
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'start' : 'xdg-open';
  const args = platform === 'win32' ? ['', url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', shell: platform === 'win32' });
    child.on('error', () => {});
    child.unref();
  } catch { /* 无头环境下忽略，用户可手动访问 */ }
}

(async () => {
  const app = new AppServer();
  const addr = await app.listen(port);
  const url = `http://localhost:${addr.port}`;
  console.log('节拍偏移校准器已启动：');
  console.log(`  图形入口  ${url}`);
  console.log('  按 Ctrl+C 退出');
  if (!process.env.NO_BROWSER) openBrowser(url);
})();
