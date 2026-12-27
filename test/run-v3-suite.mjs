#!/usr/bin/env node
/**
 * 统一运行 v3.x 全部新增功能与后端加固自动化测试套件
 * 默认目标：https://localhost:6800/（可通过 MR_URL 环境变量覆盖）
 */
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const targetUrl = (process.env.MR_URL || 'https://localhost:6800').replace(/\/+$/, '');

const suites = [
  { file: 'test-backend-hardening.mjs', label: '后端安全/防崩/状态机加固 (v3.8.2)' },
  { file: 'push-api.js', label: 'Web Push 订阅端点与落盘校验' },
  { file: 'test-screen-quality-v314.mjs', label: '共享屏幕 RemoteDesk 风格高分辨率/60fps/SDP码率/H.264/实时状态条 (v3.14.0)' },
  { file: 'test-mail-autoreg-v313.mjs', label: 'Mail 项目自动开通同名 @onkn.cn 邮箱与侧边栏一键直达 (v3.13.0)' },
  { file: 'test-screen-orientation-v312.mjs', label: '共享屏幕横屏自动校正/手动旋转与「查看共享内容」触控修复 (v3.12.0)' },
  { file: 'test-pwa-background-v311.mjs', label: 'PWA 后台语音保活/原生接管/MediaSession/WakeLock (v3.11.0)' },
  { file: 'test-ai-denoise-v310.mjs', label: 'RNNoise 神经网络 AI 降噪引擎与三档无感切换 (v3.10.0)' },
  { file: 'test-audio-devices-v39.mjs', label: '麦克风与扬声器设备选择/热切换/热插拔 (v3.9.0)' },
  { file: 'test-ui-polish-v38.mjs', label: 'UI 逻辑全面优化与左侧单人音量唯一入口 (v3.8.1)' },
  { file: 'test-speaker-and-user-vol-v37.mjs', label: '扬声器 Web Audio 总线与左侧头像单人音量浮层 (v3.7.x)' },
  { file: 'test-screen-pip-v36.mjs', label: '共享屏幕双引擎画中画 PiP (v3.6.0)' },
  { file: 'test-wechat-chat-duo-v34.mjs', label: '微信 1:1 聊天布局与表情/键盘无缝切换 (v3.4–v3.5.4)' },
  { file: 'test-duo-portrait-kb-v331.mjs', label: 'iPhone Duo 竖屏软键盘视口适配 (v3.3.1)' },
  { file: 'test-duo-unfolded-portrait.mjs', label: 'iPhone Duo 展开竖屏分屏聊天 (v3.3)' },
  { file: 'test-leave-and-pull-v33.mjs', label: '频道内拉人与无延迟退出频道 (v3.3.0)' },
  { file: 'test-direct-call-v32.mjs', label: '空闲双方直接语音拉起自动建频道 (v3.2.0)' },
  { file: 'test-chat-v31.mjs', label: '聊天抽屉/被@角标/撤回与手势交互 (v3.1.0)' },
  { file: 'test-duo-landscape-flows.mjs', label: 'iPhone Duo 横屏全流程交互与 HUD (v3.0)' },
  { file: 'test-duo-all-postures.mjs', label: '全机型与 Duo 姿态矩阵回归 (v3.0)' },
];

console.log(`========================================================`);
console.log(`Meeting Room v3.x 自动化测试总套件`);
console.log(`目标地址: ${targetUrl}`);
console.log(`套件数量: ${suites.length}`);
console.log(`========================================================`);

const results = [];
let totalFailed = 0;

for (const s of suites) {
  const fullPath = path.join(__dirname, s.file);
  const t0 = Date.now();
  process.stdout.write(`\n▶ [${s.file}] ${s.label} ... `);
  const run = spawnSync(process.execPath, [fullPath], {
    env: { ...process.env, MR_URL: targetUrl },
    encoding: 'utf-8',
  });
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  const ok = run.status === 0;
  if (!ok) totalFailed++;
  const summaryLine = (run.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /RESULT:|通过,|PASS/i.test(l))
    .pop() || (ok ? 'OK' : `exit ${run.status}`);

  console.log(ok ? `✅ PASS (${sec}s) — ${summaryLine}` : `❌ FAIL (${sec}s) — ${summaryLine}`);
  if (!ok) {
    if (run.stdout) console.log(run.stdout.slice(-1200));
    if (run.stderr) console.error(run.stderr.slice(-1200));
  }
  results.push({ ...s, ok, sec, summaryLine });
}

console.log(`\n========================================================`);
console.log(`总结果: ${results.length - totalFailed}/${results.length} 套件通过`);
console.log(`========================================================`);
process.exit(totalFailed > 0 ? 1 : 0);
