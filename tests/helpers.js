'use strict';

/**
 * 测试辅助：以子进程方式拉起 server.js，提供 HTTP 请求与端口工具。
 * 零第三方依赖，仅使用 Node 内置模块。
 */

const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 生成带前缀的唯一 id，避免各用例之间限流键 / msgId / userId 冲突。 */
function uniqueId(prefix) {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

/** 向操作系统要一个当前空闲的高端端口。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 原始 HTTP 请求（agent: false，避免 keep-alive 连接拖住服务进程关闭）。
 * body 为 string/Buffer 时原样发送（用于非法 JSON 等场景），否则 JSON 序列化。
 */
function request(port, opts = {}) {
  const or = opts || {};
  const method = or.method || 'GET';
  const reqPath = or.path || '/';
  const headers = or.headers || {};
  const timeoutMs = or.timeoutMs || 8000;

  return new Promise((resolve, reject) => {
    let payload = null;
    if (or.body !== null && or.body !== undefined) {
      payload = Buffer.isBuffer(or.body)
        ? or.body
        : Buffer.from(typeof or.body === 'string' ? or.body : JSON.stringify(or.body), 'utf8');
    }
    const finalHeaders = Object.assign(
      payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
      headers
    );
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers: finalHeaders, agent: false, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch (err) {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`请求超时: ${method} ${reqPath}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 启动一个独立的中继子进程，等待就绪后返回控制句柄。
 * - `port` 省略：自动取一个空闲高端口（PORT=该端口）。
 * - `port: 0`：传递 PORT=0，让系统分配端口，从启动日志解析实际端口。
 * - `port: 其他数字`：按指定端口启动（占用时会抛错）。
 * @param {{port?: number, env?: Record<string,string>}} [options]
 */
async function startServer(options = {}) {
  const opts = options || {};
  const requestedPort = opts.port === undefined ? await freePort() : opts.port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(requestedPort), HOST: '127.0.0.1' }, opts.env || {}),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (d) => {
    logs += d.toString();
  });
  child.stderr.on('data', (d) => {
    logs += d.toString();
  });

  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const exited = await Promise.race([exitPromise.then(() => true), delay(2500).then(() => false)]);
    if (!exited && child.exitCode === null) {
      child.kill('SIGKILL');
      await Promise.race([exitPromise, delay(1000)]);
    }
  };

  // 等待服务就绪
  const deadline = Date.now() + 5000;
  let ready = false;
  let port = requestedPort;
  const logPortRe = /无痕中继已启动 http:\/\/[^:\s]+:(\d+)/;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`服务提前退出（code=${child.exitCode}），日志: ${logs}`);
    }
    if (requestedPort === 0) {
      // 端口由系统分配：必须从启动日志解析
      const m = logs.match(logPortRe);
      if (m) {
        port = Number.parseInt(m[1], 10);
        ready = true;
        break;
      }
    } else {
      try {
        const res = await request(port, { path: '/api/presence', timeoutMs: 500 });
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch (err) {
        /* 尚未监听，继续轮询 */
      }
    }
    await delay(50);
  }
  if (!ready) {
    await stop();
    throw new Error(`服务未在 5 秒内就绪（requestedPort=${requestedPort}），日志: ${logs}`);
  }

  return {
    port,
    requestedPort,
    proc: child,
    logs: () => logs,
    stop,
  };
}

module.exports = { ROOT, delay, uniqueId, freePort, request, startServer };
