/**
 * 启动 QQ 音乐上游（默认方式）：自建服务 `qq-upstream/`。
 *
 * 它替代 QQMusicApi 仓库自带的 FastAPI web 层，只依赖 PyPI 发布版 `qqmusic-api-python`，
 * 因此不再受本地 checkout 停在 dev 分支的影响（详见 qq-upstream/app.py 顶部）。
 * 端口默认 3701（与网易云上游 3700 相邻，读日志时好区分），路径与响应形状与原 web 层保持一致。
 *
 * 解释器选择顺序（越靠前越优先）：
 *   1. `QQ_UPSTREAM_PYTHON` 环境变量；
 *   2. 仓库内专用虚拟环境 `.runtime/qq-upstream-venv`（依赖见 qq-upstream/requirements.txt，
 *      由 `node scripts/bootstrap.mjs` 或手动 `python -m venv` + `pip install -r` 准备）；
 *   3. PATH 上的 `python`（或 `PYTHON` 环境变量指定的解释器）。
 *
 * 刻意**不**复用 QQMusicApi/.venv：那里的 qqmusic_api 是 dev 分支的可编辑安装，
 * 而这次替换的目的就是只依赖发布版。服务启动时会把自己的 SDK 版本与路径打进日志
 * （`/health` 里也有），跑错解释器一眼就能看出来。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';

const isWindows = process.platform === 'win32';
const sakuraRoot = resolve(import.meta.dirname, '..');
const serviceRoot = resolve(sakuraRoot, 'qq-upstream');
const entry = resolve(serviceRoot, 'run.py');

const venvCandidates = [
  resolve(sakuraRoot, '.runtime/qq-upstream-venv/Scripts/python.exe'),
  resolve(sakuraRoot, '.runtime/qq-upstream-venv/bin/python'),
];

const fromEnv = process.env.QQ_UPSTREAM_PYTHON?.trim();
const fromVenv = venvCandidates.find((candidate) => existsSync(candidate));
const python = fromEnv || fromVenv || process.env.PYTHON?.trim() || (isWindows ? 'python.exe' : 'python');

const port = process.env.QQ_UPSTREAM_PORT?.trim() || '3701';
const host = process.env.QQ_UPSTREAM_HOST?.trim() || '127.0.0.1';

if (!existsSync(entry)) {
  console.error(`[sakura] 未找到自建上游入口：${entry}`);
  process.exit(1);
}

// 端口占用预检：上一次的 python 若变成孤儿还占着端口，这里直接说清楚，
// 而不是让 uvicorn 抛一句 EADDRINUSE 埋在日志里、外面看起来「启动成功但没生效」。
await new Promise((done) => {
  const probe = createConnection({ host, port: Number(port) });
  probe.setTimeout(1500);
  probe.once('connect', () => {
    probe.destroy();
    console.error(
      `[sakura] 端口 ${host}:${port} 已被占用 —— 很可能上次的 QQ 上游没退干净（孤儿进程）。\n` +
        `[sakura] 先清理再启动：pkill -f "qq-upstream/run.py"（Windows：taskkill /f /im python.exe 后核对）`,
    );
    process.exit(1);
  });
  probe.once('timeout', () => {
    probe.destroy();
    done();
  });
  probe.once('error', () => {
    probe.destroy();
    done();
  });
});

if (!fromEnv && !fromVenv) {
  console.warn(
    '[sakura] 未找到 .runtime/qq-upstream-venv，将使用 PATH 上的 python —— ' +
      '请确认它装了 qqmusic-api-python==0.9.0（`node scripts/bootstrap.mjs` 可一键准备）。',
  );
}

console.log(`[sakura] 启动自建 QQ 上游：${python} ${entry}`);
console.log(`[sakura] 监听 http://${host}:${port}（解释器来源：${fromEnv ? 'QQ_UPSTREAM_PYTHON' : fromVenv ? '.runtime/qq-upstream-venv' : 'PATH'}）`);

const child = spawn(python, [entry], {
  cwd: serviceRoot,
  stdio: 'inherit',
  windowsHide: true,
  shell: false,
  env: { ...process.env, QQ_UPSTREAM_HOST: host, QQ_UPSTREAM_PORT: port },
});

child.on('error', (error) => {
  console.error('[sakura] 启动失败：', error.message);
  process.exit(1);
});

child.on('exit', (code) => process.exit(code ?? 0));

// 转发信号：本脚本是「启动器」，真正的服务是它 spawn 出来的 python。
//
// 如果只杀启动器（宝塔停项目、pkill、Ctrl-C 都属于这种），python 会变成孤儿
// 继续占着端口 —— 表现就是「重启了服务，但跑的还是旧代码」，而且新进程因为
// 端口被占用起不来，日志里只有一句 EADDRINUSE，很容易被忽略。
// 这里把信号显式转给 python，并等它真正退出后再退出自己，保证不留孤儿。
let stopping = false;

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
      // 给 python 一点时间收尾（关 MQTT 长连接等），超时再强杀。
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 5000).unref();
    }
  });
}
