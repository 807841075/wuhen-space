'use strict';

/**
 * 静态托管、响应头、无痕硬约束（8.5）与前端代码级核对。
 * 说明：当前环境未安装 Chromium（ms-playwright 下无浏览器），未做真实浏览器 E2E，
 * 前端交互以代码级断言核对，报告中如实标注。
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, startServer, request, delay, uniqueId } = require('./helpers');
const { SseClient } = require('./sse-client');

const PUBLIC_DIR = path.join(ROOT, 'public');
const read = (p) => fs.readFileSync(p, 'utf8');

const serverSrc = read(path.join(ROOT, 'server.js'));
const appSrc = read(path.join(PUBLIC_DIR, 'app.js'));
const htmlSrc = read(path.join(PUBLIC_DIR, 'index.html'));
const cssSrc = read(path.join(PUBLIC_DIR, 'style.css'));

let srv;
let port;

function listWorkspaceFiles(dir, base = dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (
      rel === 'tests' ||
      rel.startsWith('tests/') ||
      rel === 'node_modules' ||
      rel.startsWith('node_modules/') ||
      rel === '.git' ||
      rel.startsWith('.git/')
    ) {
      continue;
    }
    if (entry.isDirectory()) listWorkspaceFiles(full, base, acc);
    else acc.push(rel);
  }
  return acc.sort();
}

describe('静态托管 / 无痕约束 / 前端代码级核对', () => {
  before(async () => {
    srv = await startServer();
    port = srv.port;
  });

  after(async () => {
    if (srv) await srv.stop();
  });

  /* ---------------- 1. 进入页 ---------------- */

  it('进入页 GET /：200 + no-store + 输入框/发送按钮/在线人数/无痕声明齐全，无登录页/房间列表', async () => {
    const res = await request(port, { path: '/' });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');

    const html = res.raw;
    // 输入框 / 发送按钮 / 顶栏在线人数
    assert.ok(html.includes('<textarea'), '应含输入框 textarea');
    assert.ok(html.includes('id="input"'));
    assert.ok(html.includes('id="send-btn"'));
    assert.ok(html.includes('发送'));
    assert.ok(html.includes('id="presence-text"'));
    assert.ok(html.includes('在线 0 人'));
    assert.ok(html.includes('id="self-nick"'));
    assert.ok(html.includes('id="conn-dot"'));
    assert.ok(html.includes('id="mode-text"'));
    assert.ok(html.includes('id="copy-link-btn"'));
    assert.ok(html.includes('id="room-url"'));
    assert.ok(html.includes('复制'));
    assert.ok(html.includes('消息大约 60 秒后消散'));
    assert.ok(html.includes('消息发出后约 60 秒消散'));
    assert.ok(html.includes('id="ttl-hint"'));
    assert.ok(!html.includes('ack-overlay'));
    assert.ok(!html.includes('我已知悉'));
    assert.ok(html.includes('id="nick-panel"'));
    assert.ok(html.includes('换一个'));
    assert.ok(html.includes('id="message-list"'));
    assert.ok(html.includes('id="input-row"'));
    assert.ok(html.includes('id="banner"'));
    assert.ok(html.includes('id="composer-hint"'));
    // 无痕声明文案（8.5 约束：截图/录屏拦不住、无痕≠不可截屏）
    assert.ok(html.includes('本空间不留记录，消息看完即消散'));
    assert.ok(html.includes('截图、录屏拦不住'));
    // 无登录页 / 引导页 / 房间列表
    const lower = html.toLowerCase();
    for (const bad of ['登录', '房间列表', 'room-list', 'type="password"', 'login', 'signin', 'signup']) {
      assert.ok(!lower.includes(bad.toLowerCase()), `页面不应出现「${bad}」`);
    }
    // 不引用外部资源
    assert.ok(!/<script[^>]+src=["']https?:/i.test(html), '不应引用外部脚本');
    assert.ok(!/<link[^>]+href=["']https?:/i.test(html), '不应引用外部样式');
  });

  it('静态资源：/style.css 与 /app.js 均 200 + 正确 MIME + no-store；public 下仅一个 HTML 页面', async () => {
    const css = await request(port, { path: '/style.css' });
    assert.equal(css.status, 200);
    assert.match(css.headers['content-type'], /text\/css/);
    assert.equal(css.headers['cache-control'], 'no-store');
    assert.equal(css.raw, cssSrc);

    const js = await request(port, { path: '/app.js' });
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /javascript/);
    assert.equal(js.headers['cache-control'], 'no-store');
    assert.equal(js.raw, appSrc);

    const htmlFiles = fs.readdirSync(PUBLIC_DIR).filter((f) => f.endsWith('.html'));
    assert.deepEqual(htmlFiles, ['index.html'], '应只有一个页面（无登录页/引导页）');

    const missing = await request(port, { path: '/nope.html' });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['cache-control'], 'no-store');
  });

  it('8.5-7 所有响应均带 Cache-Control: no-store（静态 / JSON / 404 / 405 / SSE）', async () => {
    const checks = [
      ['/', 'GET'],
      ['/style.css', 'GET'],
      ['/app.js', 'GET'],
      ['/api/presence', 'GET'],
      ['/api/unknown', 'GET'],
      ['/nope', 'GET'],
      ['/api/send', 'POST'],
      ['/api/pong', 'POST'],
    ];
    for (const [p, method] of checks) {
      const res = await request(port, { path: p, method, body: method === 'POST' ? {} : null });
      assert.equal(res.headers['cache-control'], 'no-store', `${method} ${p} 应带 no-store`);
    }

    const sse = new SseClient(port, { userId: uniqueId('hdr'), nick: '头部检查' });
    try {
      await sse.connected;
      assert.equal(sse.statusCode, 200);
      assert.match(sse.headers['content-type'], /text\/event-stream/);
      assert.equal(sse.headers['cache-control'], 'no-store');
    } finally {
      sse.close();
    }
  });

  it('8.5-3 无历史/导出/搜索接口：全部返回 JSON 404（4040）', async () => {
    const paths = [
      '/api/history',
      '/api/messages',
      '/api/export',
      '/api/search',
      '/api/rooms',
      '/api/room',
      '/api/archive',
      '/api/messages?since=0',
      '/api/export?format=json',
      '/api/search?q=test',
    ];
    for (const p of paths) {
      const res = await request(port, { path: p });
      assert.equal(res.status, 404, `${p} 应返回 404`);
      assert.match(res.headers['content-type'], /application\/json/);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.code, 4040);
    }
  });

  /* ---------------- 2. TC-06 本地无存储 ---------------- */

  it('TC-06 本地无存储（静态扫描）：不写 localStorage / sessionStorage / Cookie，不存消息/昵称', () => {
    // index.html 不得出现任何存储 / 外发 API
    assert.ok(
      !/localStorage|sessionStorage|indexedDB|document\.cookie|serviceWorker|sendBeacon|XMLHttpRequest|new WebSocket/i.test(
        htmlSrc
      ),
      'index.html 不应出现存储或外发 API'
    );

    const lines = appSrc.split('\n');
    const isCommentLine = (l) => {
      const t = l.trim();
      return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*');
    };
    const remaining = lines.filter((l) => !isCommentLine(l));
    const hits = remaining.filter((l) =>
      /localStorage|sessionStorage|indexedDB|document\.cookie|serviceWorker/i.test(l)
    );
    assert.deepEqual(hits, [], `不应使用本地存储，命中：\n${hits.join('\n')}`);
    assert.ok(!appSrc.includes('ephemeral_ack_v1'), '去掉进门提示后不应再保留确认标记');
    assert.equal((appSrc.match(/\.setItem\([^)]*\)/g) || []).length, 0, '不应再写入任何本地存储');

    // 不向外部回传数据
    assert.ok(!/https?:\/\//.test(appSrc), 'app.js 不应包含外部 URL');
    assert.ok(!/sendBeacon|new WebSocket|XMLHttpRequest/i.test(appSrc), 'app.js 不应有信标/WS/XHR 外发');

    // 消息文本只通过 textContent 渲染，innerHTML 仅用于清空
    const innerHtmlLines = lines.filter((l) => l.includes('innerHTML'));
    assert.ok(innerHtmlLines.length > 0);
    for (const l of innerHtmlLines) {
      assert.match(l, /innerHTML\s*=\s*''\s*;/, `innerHTML 只能用于清空: ${l.trim()}`);
    }
  });

  /* ---------------- 3. TC-07 服务端无存 ---------------- */

  it('TC-07 服务端无落盘/无数据库（静态扫描 server.js + package.json 零依赖）', () => {
    const forbidden = [
      /fs\.write/i,
      /writeFile/,
      /appendFile/,
      /createWriteStream/,
      /createReadStream/,
      /fs\.open/i,
      /fs\.mkdir/i,
      /mkdirSync/,
      /fs\.rm/i,
      /unlink/,
      /rename/,
      /copyFile/,
      /sqlite/i,
      /leveldb/i,
      /mongodb/i,
      /mongoose/i,
      /redis/i,
      /sequelize/i,
      /prisma/i,
    ];
    for (const re of forbidden) {
      assert.ok(!re.test(serverSrc), `server.js 不应包含 ${re}`);
    }
    assert.match(serverSrc, /fs\.readFile\(/, '静态托管应只读文件（fs.readFile）');

    const requires = [...serverSrc.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]).sort();
    assert.deepEqual(requires, ['./embedded-assets', 'crypto', 'fs', 'http', 'path'], '只允许使用 Node 内置模块和内嵌页面副本');

    const pkg = JSON.parse(read(path.join(ROOT, 'package.json')));
    assert.equal(pkg.dependencies, undefined, '不应有第三方依赖');
    assert.equal(pkg.devDependencies, undefined, '不应有第三方开发依赖');
  });

  it('8.5-2 日志不泄露（静态）：console 调用只输出错误码与固定启动提示', () => {
    const calls = serverSrc.match(/console\.\w+\([^\n]*/g) || [];
    assert.ok(calls.length > 0);
    for (const line of calls) {
      assert.ok(
        !/\b(text|nick|avatar|body|raw|message|msg|userId|nickname)\b/.test(line),
        `console 调用不应包含用户数据: ${line}`
      );
      assert.match(line, /relay_error code=|无痕中继已启动/, `console 调用应为固定格式: ${line}`);
    }
    const methods = [...serverSrc.matchAll(/console\.(\w+)\(/g)].map((m) => m[1]);
    for (const m of methods) {
      assert.ok(['error', 'log'].includes(m), `不应使用 console.${m}`);
    }
  });

  it('8.5-2 日志不泄露（运行期）：抓取服务进程 stdout/stderr，不含消息正文与昵称', async () => {
    const token = `TOK${uniqueId('x').replace(/-/g, '')}`;
    const nickToken = `昵称${token.slice(-6)}`;

    const res = await request(port, {
      method: 'POST',
      path: '/api/send',
      body: { msgId: uniqueId('log'), text: `日志检查-${token}`, ttl: 10, nick: nickToken, userId: uniqueId('log') },
    });
    assert.equal(res.json.ok, true);

    // 同时触发错误路径，确认错误日志同样不打正文/昵称
    await request(port, { method: 'POST', path: '/api/send', body: '{bad-json' });
    await request(port, {
      method: 'POST',
      path: '/api/send',
      body: { msgId: uniqueId('log'), text: `只读-${token}`, readonly: true, nick: nickToken, userId: uniqueId('log') },
    });
    await request(port, { path: `/api/unknown-${token}` });
    await delay(300);

    const logs = srv.logs();
    assert.ok(logs.length > 0, '应能抓到服务启动日志');
    assert.ok(!logs.includes(token), '日志不应包含消息正文 token');
    assert.ok(!logs.includes(nickToken), '日志不应包含昵称');
  });

  it('TC-07 运行期无落盘：收发消息后工作区无新增/变更文件，且没有任何文件包含消息正文', async () => {
    const token = `NODISK${uniqueId('k').replace(/-/g, '')}`;
    const snapshot = () => {
      const map = {};
      for (const rel of listWorkspaceFiles(ROOT)) {
        map[rel] = fs.statSync(path.join(ROOT, rel)).size;
      }
      return map;
    };
    const beforeMap = snapshot();

    const c = new SseClient(port, { userId: uniqueId('disk'), nick: '落盘检查' });
    try {
      await c.connected;
      for (let i = 0; i < 3; i += 1) {
        const r = await request(port, {
          method: 'POST',
          path: '/api/send',
          body: {
            msgId: uniqueId('disk'),
            text: `不落盘检查-${token}-${i}`,
            ttl: 10,
            nick: '落盘检查',
            userId: uniqueId('disk-u'),
          },
        });
        assert.equal(r.json.ok, true);
      }
      await delay(300);
    } finally {
      c.close();
    }

    const afterMap = snapshot();
    assert.deepEqual(Object.keys(afterMap), Object.keys(beforeMap), '不应新增文件');
    assert.deepEqual(afterMap, beforeMap, '已有文件大小不应变化');

    for (const rel of Object.keys(afterMap)) {
      const content = fs.readFileSync(path.join(ROOT, rel));
      assert.ok(!content.includes(token), `${rel} 不应包含消息正文`);
    }
  });

  /* ---------------- 4. 边缘：路径穿越 ---------------- */

  it('路径穿越防护：越界 / 编码绕过路径一律 404，不泄露仓库源码', async () => {
    const attempts = [
      '/..%2f..%2fpackage.json',
      '/..%2fserver.js',
      '/..%2fREADME.md',
      '/%2e%2e/%2e%2e/package.json',
      '/..%5c..%5cpackage.json',
      '/server.js',
      '/public/../server.js',
      '/style.css%00.js',
      '/....//package.json',
    ];
    for (const p of attempts) {
      let res = null;
      try {
        res = await request(port, { path: p });
      } catch (err) {
        assert.fail(`请求 ${p} 抛出异常: ${err.message}`);
      }
      assert.equal(res.status, 404, `${p} 应返回 404，实际 ${res.status}`);
      assert.ok(!res.raw.includes('"name": "ephemeral-space"'), `${p} 不应泄露 package.json`);
      assert.ok(!res.raw.includes('relay_error'), `${p} 不应泄露 server.js`);
      assert.ok(!res.raw.includes('# 无痕空间'), `${p} 不应泄露 README.md`);
    }
  });

  /* ---------------- 5. 前端行为（代码级核对，未做真实浏览器 E2E） ---------------- */

  it('输入框隐藏系统默认控件：无调整手柄、无数字步进箭头、无滚动条按钮', () => {
    assert.match(cssSrc, /textarea\s*\{[^}]*resize:\s*none/s, 'textarea 应禁止调整大小');
    assert.match(cssSrc, /\.input\s*\{[^}]*resize:\s*none/s, '消息输入框应禁止调整大小');
    assert.match(cssSrc, /\.input\s*\{[^}]*overflow:\s*hidden/s, '消息输入框默认不露出滚动条');
    assert.match(cssSrc, /::-webkit-resizer/, '应隐藏 textarea 调整手柄');
    assert.match(cssSrc, /::-webkit-inner-spin-button/, '应隐藏数字输入上下箭头');
    assert.match(cssSrc, /::-webkit-outer-spin-button/, '应隐藏数字输入外侧箭头');
    assert.match(cssSrc, /\.input::-webkit-scrollbar-button/, '应隐藏输入框滚动条上下箭头');
    assert.match(cssSrc, /appearance:\s*none/, '应去掉系统默认控件外观');
    assert.match(appSrc, /overflowY = el\.scrollHeight > 120 \? 'auto' : 'hidden'/, '未写满时输入框保持隐藏滚动');
  });

  it('输入框焦点态保持浅色纸面，不变成黑色块，右侧仍无上下箭头', () => {
    assert.match(cssSrc, /\.input:focus(?:-visible)?\s*,\s*\.input:focus-visible\s*\{[^}]*outline:\s*none/s, '消息输入框焦点不应再画黑色描边');
    assert.doesNotMatch(
      cssSrc,
      /(?:^|,)\s*\.input:focus-visible\s*(?:,|\{)[^}]*outline:\s*2px solid var\(--ink\)/s,
      '消息输入框不应再套用墨色焦点描边'
    );
    assert.match(
      cssSrc,
      /\.input-row:focus-within\s*\{[^}]*background:\s*var\(--paper\)/s,
      '输入条获得焦点时应保持浅色纸面'
    );
    assert.match(
      cssSrc,
      /\.input-row:focus-within\s*\{[^}]*inset 0 0 0 1px rgba\(81,\s*75,\s*68,\s*0\.28\)/s,
      '焦点态应用克制的浅色内描边'
    );
    assert.doesNotMatch(
      cssSrc,
      /\.input-row:focus-within\s*\{[^}]*background:\s*(?:#000|#1c1916|#1e2b25|var\(--ink\)|var\(--action\)|black)/s,
      '焦点态不应把输入条填成黑色'
    );
    assert.match(cssSrc, /::-webkit-inner-spin-button/, '焦点改动后仍应隐藏数字输入上下箭头');
    assert.match(cssSrc, /::-webkit-outer-spin-button/, '焦点改动后仍应隐藏数字输入外侧箭头');
    assert.match(cssSrc, /\.input::-webkit-scrollbar-button/, '焦点改动后仍应隐藏输入框滚动条上下箭头');
  });

  it('前端代码级：Enter 发送 / Shift+Enter 换行 / 中文输入法合成态不误发', () => {
    assert.match(appSrc, /e\.key === 'Enter' && !e\.shiftKey/, '应只在非 Shift+Enter 时发送');
    assert.match(appSrc, /e\.isComposing \|\| e\.keyCode === 229/, '应兼容中文输入法合成态');
    assert.match(appSrc, /e\.preventDefault\(\);\s*sendMessage\(\);/, '发送时应阻止默认换行并调用 sendMessage');
    // 确认备用：没有在 Shift+Enter 分支里调用 preventDefault 阻止换行
    const keydownBlock = appSrc.slice(appSrc.indexOf("dom.input.addEventListener('keydown'"), appSrc.indexOf("dom.input.addEventListener('input'"));
    assert.ok(keydownBlock.length > 0);
    assert.ok(!/shiftKey/.test(keydownBlock.replace(/!e\.shiftKey/, '')), 'Shift+Enter 不应被拦截');
  });

  it('前端代码级：倒计时基于 ts + ttl；占位「消息已消散」3 秒后移除（与服务端 expire 共用幂等移除）', () => {
    assert.match(appSrc, /rec\.ts \+ total - now/, 'updateCountdown 应按 ts + ttl*1000 计算剩余时间');
    assert.match(appSrc, /rec\.ts \+ rec\.ttl \* 1000 - now/, 'tick 应按 ts + ttl 判定到期');
    assert.match(appSrc, /const PLACEHOLDER_MS = 3000;/, '占位停留应为 3 秒');
    assert.ok(appSrc.includes("'消息已消散'"), '应包含占位文案「消息已消散」');
    assert.match(appSrc, /,\s*PLACEHOLDER_MS\);/, '移除定时器应使用 PLACEHOLDER_MS');
    assert.match(appSrc, /function dissolveMessage/, '应有消散逻辑');
    assert.match(appSrc, /function handleExpire/, '应处理服务端 expire 事件');
    assert.match(appSrc, /dissolveMessage\(String\(data\.msgIds\[i\]\)\)/, 'expire 事件应复用 dissolveMessage（幂等）');
    assert.match(appSrc, /addEventListener\('expire'/, '应订阅 SSE expire 事件');
    assert.match(appSrc, /const TICK_MS = 500;/, '倒计时每 0.5 秒刷新一次');
  });

  it('前端代码级：断线提示「已断开，重连中」与重连后「已重连，之前的消息不会补回」', () => {
    assert.ok(appSrc.includes('连接中断，正在重试（第 '), '应有自动重连横幅文案');
    assert.ok(appSrc.includes('已断开，重连中…'), '点击「立即重试」应显示「已断开，重连中…」');
    assert.ok(appSrc.includes('已重连，之前的消息不会补回'), '重连成功应提示不会补回历史');
    assert.match(appSrc, /new EventSource\(/, '应使用 EventSource 接入 SSE');
    assert.match(appSrc, /function scheduleReconnect/, '应有重连调度');
  });

  it('前端代码级：发送失败标灰且点击可重发（沿用同一 msgId 幂等）', () => {
    assert.match(appSrc, /rec\.el\.classList\.add\('failed'\)/, '失败应加 failed 样式类');
    assert.ok(appSrc.includes('发送失败，点击重发'), '失败消息应有重发提示');
    assert.match(appSrc, /function onMessageClick/, '应支持点击失败消息重发');
    assert.match(appSrc, /rec\.status !== 'failed'/, '只允许重发失败状态的消息');
    assert.match(appSrc, /msgId: rec\.msgId/, '重发应沿用同一 msgId');
    assert.match(appSrc, /deliver\(rec\)/, '点击后应重新投递');
    assert.match(cssSrc, /\.msg\.failed\s*\{/, 'CSS 应有失败态（标灰）样式');
    assert.match(cssSrc, /\.msg\.pending\s*\{/, 'CSS 应有发送中样式');
  });

  it('前端代码级：打开即进房，无进门确认；仅查看模式隐藏输入框并带 readonly:true', () => {
    assert.ok(!htmlSrc.includes('ack-overlay'), '页面不应再有进门确认遮罩');
    assert.ok(!htmlSrc.includes('我已知悉'), '页面不应再要求确认');
    assert.ok(!appSrc.includes('ephemeral_ack_v1'), '不应再读写确认标记');
    assert.match(appSrc, /assignNickAndStart\(\);/, '打开页面应直接分配昵称进房');
    assert.ok(!htmlSrc.includes('nick-overlay'), '页面不应再出现手输昵称遮罩');
    assert.ok(!htmlSrc.includes('给自己起个临时昵称'), '页面不应再要求手输昵称');
    assert.ok(!appSrc.includes('askNickOrStart'), '启动流程不应再走手输昵称');
    assert.ok(!appSrc.includes('nick-overlay'), '前端不应再操作昵称遮罩');

    // 仅查看模式（TC-10 前端）
    assert.match(appSrc, /key === 'role' && value === 'view'/, '应识别 #role=view');
    assert.ok(appSrc.includes("'仅查看模式'"), '顶栏应显示「仅查看模式」');
    assert.match(appSrc, /dom\.inputRow\.hidden = state\.readonly/, '只读模式应隐藏输入区');
    assert.match(appSrc, /readonly: state\.readonly/, '发送请求应带 readonly 标记');
    assert.match(appSrc, /if \(state\.readonly\) return;/, '只读模式应阻止前端发送');
    assert.ok(htmlSrc.includes('id="input-row"'), '输入区应有可隐藏的容器');
  });

  it('前端代码级：切走立刻离席且保留未消散消息 / 退出即清 / bfcache 恢复重载', () => {
    assert.match(appSrc, /addEventListener\('visibilitychange'/, '应监听 visibilitychange');
    assert.match(
      appSrc,
      /function onHidden\(\) \{[\s\S]{0,420}state\.suppressReconnect = true;[\s\S]{0,80}postPresence\(\{ away: true \}\);[\s\S]{0,40}disconnectStream\(\);/,
      'onHidden 应立刻标为切走并断开连接，使人数马上减少'
    );
    assert.match(appSrc, /function shutdown\(\) \{[\s\S]{0,160}postPresence\(\{ leave: true \}/, '真正离开应提示离开');
    assert.ok(!/function onHidden\(\) \{\s*clearMessages\(\);/.test(appSrc), '切走时不应立刻清空消息');
    assert.match(appSrc, /function onVisible\(\) \{[\s\S]{0,240}connect\(\);/, '回到页面应重新接入');
    assert.match(appSrc, /function markPresenceUnknown\(/, '断线时人数不得停在旧数字');
    assert.match(appSrc, /在线 — 人/, '人数未知时应改口，不停在旧数字');
    assert.match(appSrc, /addEventListener\('pagehide', shutdown\)/, 'pagehide 应清理');
    assert.match(appSrc, /addEventListener\('beforeunload', shutdown\)/, 'beforeunload 应清理');
    assert.match(
      appSrc,
      /function shutdown\(\) \{\s*state\.suppressReconnect = true;\s*postPresence\(\{ leave: true \}, true\);\s*disconnectStream\(\);\s*clearMessages\(\);/,
      'shutdown 应提示离开、断开连接并清空消息'
    );
    assert.match(appSrc, /e\.persisted[\s\S]{0,120}location\.reload\(\)/, 'bfcache 恢复应强制重载');
  });

  it('前端代码级：>50 人暂停发送、空白/超长/限流提示、心跳 /api/pong 均存在', () => {
    assert.match(appSrc, /const MAX_ONLINE = 50;/, '50 人上限常量');
    assert.match(appSrc, /state\.onlineCount > MAX_ONLINE/, '人数判断逻辑');
    assert.ok(appSrc.includes('当前人多，已暂停发送'), '应有人多暂停提示');
    assert.ok(appSrc.includes('不能发送空白消息，说点什么吧'), '应有空白消息提示');
    assert.ok(appSrc.includes('已截断到 500 字'), '应有截断提示');
    assert.match(appSrc, /const MAX_LEN = 500;/);
    assert.match(appSrc, /const RATE_LIMIT_MS = 500;/, '前端限流窗口 0.5 秒');
    assert.ok(appSrc.includes("'发送太快，稍等半秒再发'"), '应有完整限流提示');
    assert.ok(!appSrc.includes("'慢一点'"), '限流提示不应再只写「慢一点」');
    assert.match(appSrc, /const PONG_INTERVAL_MS = 25000;/, '心跳间隔 25 秒');
    assert.ok(appSrc.includes("'/api/pong'"), '应调用 /api/pong 心跳');
    assert.match(appSrc, /code === 4002/, '应处理 4002');
    assert.match(appSrc, /code === 4003/, '应处理 4003');
    assert.match(appSrc, /code === 4001/, '应处理 4001');
  });

  it('前端代码级：自动昵称来自金庸词表；#nick= 直达；不回写 hash；长度 12 字', () => {
    const pool = ['郭靖', '黄蓉', '令狐冲', '小龙女', '杨过', '张无忌', '赵敏', '周芷若', '乔峰', '段誉', '虚竹', '王语嫣', '韦小宝', '胡斐', '程灵素', '陈家洛', '袁承志', '狄云', '石破天', '阿朱'];
    assert.match(appSrc, /const NICK_POOL = \[/);
    assert.match(appSrc, /const MAX_NICK_LEN = 12;/);
    for (const name of pool) {
      assert.ok(appSrc.includes("'" + name + "'"), `词表应包含 ${name}`);
      assert.ok(Array.from(name).length <= 12, `${name} 不应超过 12 字`);
    }
    assert.match(appSrc, /function pickAutoNick\(/);
    assert.match(appSrc, /NICK_POOL\[idx\]/);
    assert.match(appSrc, /function assignNick\(/);
    assert.match(appSrc, /state\.presetNick = sanitizeNick\(decoded\)/);
    assert.match(appSrc, /你是 ' \+ state\.nick/);
    assert.match(appSrc, /function focusComposer\(/);
    assert.match(appSrc, /dom\.input\.focus\(\)/);
    assert.ok(!/location\.hash\s*=/.test(appSrc), '自动昵称不得回写到 URL hash');
    assert.ok(!/history\.(replaceState|pushState)/.test(appSrc), '不得用 History API 写入昵称');
    assert.ok(htmlSrc.includes('把顶栏的房间地址发给对方'));
    assert.match(appSrc, /function copyRoomLink\(/);
    assert.ok(!appSrc.includes('state.onlineCount <= 1'), '复制按钮不应再因人数变成 2 而隐藏');
    assert.match(appSrc, /id="room-url"|dom\.roomUrl/, '顶栏应固定显示房间地址');
    assert.ok(appSrc.includes("'刚才的消息已消散，还可以继续说'"), '消散后空状态应改口');
    assert.match(appSrc, /function applyNick\(/);
    assert.match(appSrc, /function openNickPanel\(/);
    assert.ok(appSrc.includes('称呼不能为空') || htmlSrc.includes('称呼不能为空'));
  });
});
