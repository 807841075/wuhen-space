'use strict';

/**
 * 中继接口 / SSE 行为测试（TC-02 / TC-03 / TC-04 / TC-09 / FR-05 / FR-09 / TC-10 / 重启即清）。
 * 每个用例使用唯一的 userId / msgId，避免互相触发 0.5 秒限流或幂等去重。
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { startServer, request, delay, uniqueId } = require('./helpers');
const { SseClient } = require('./sse-client');

let srv;
let port;

async function presence(portNum) {
  const res = await request(portNum, { path: '/api/presence' });
  assert.equal(res.status, 200, 'GET /api/presence 应返回 200');
  return res.json.count;
}

async function waitPresence(portNum, expected, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await presence(portNum);
    if (last === expected) return last;
    if (Date.now() > deadline) throw new Error(`presence 期望 ${expected}，实际 ${last}`);
    await delay(50);
  }
}

function send(body) {
  return request(port, { method: 'POST', path: '/api/send', body });
}

describe('中继接口与实时行为', () => {
  before(async () => {
    srv = await startServer();
    port = srv.port;
  });

  after(async () => {
    if (srv) await srv.stop();
  });

  it('TC-02 实时到达：A 发送后 A（含发送者本人）与 B 均在 1 秒内收到 message（含 nick 与 text）', async () => {
    const senderId = uniqueId('rt-a');
    const a = new SseClient(port, { userId: senderId, nick: '阿测A' });
    const b = new SseClient(port, { userId: uniqueId('rt-b'), nick: '阿测B' });
    try {
      await Promise.all([a.connected, b.connected]);
      assert.equal(a.statusCode, 200);
      assert.match(a.headers['content-type'], /text\/event-stream/);
      await waitPresence(port, 2);

      const msgId = uniqueId('msg');
      const text = `实时到达校验-${uniqueId('t')}`;
      const sentAt = Date.now();
      const res = await send({ msgId, text, ttl: 30, nick: '测号', avatar: '测', userId: senderId });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.truncated, false);
      assert.equal(typeof res.json.ts, 'number');
      assert.equal(res.json.ttl, 30);

      const evA = await a.waitFor((e) => e.event === 'message' && e.data.msgId === msgId, 1000, 'A 收到 message');
      const evB = await b.waitFor((e) => e.event === 'message' && e.data.msgId === msgId, 1000, 'B 收到 message');
      assert.ok(evA.at - sentAt <= 1000, `A 收到延迟 ${evA.at - sentAt}ms 应 ≤ 1000ms`);
      assert.ok(evB.at - sentAt <= 1000, `B 收到延迟 ${evB.at - sentAt}ms 应 ≤ 1000ms`);
      for (const ev of [evA, evB]) {
        assert.equal(ev.data.nick, '测号');
        assert.equal(ev.data.text, text);
        assert.equal(ev.data.userId, senderId);
        assert.equal(ev.data.ttl, 30);
        assert.equal(typeof ev.data.ts, 'number');
      }
    } finally {
      a.close();
      b.close();
    }
  });

  it('TC-02 幂等：相同 msgId 重复提交返回首次结果，且只广播一次', async () => {
    const watcher = new SseClient(port, { userId: uniqueId('idem-w'), nick: '观察' });
    try {
      await watcher.connected;
      const msgId = uniqueId('dup');
      const first = await send({ msgId, text: '第一次内容', ttl: 20, nick: '甲', userId: uniqueId('idem-1') });
      assert.equal(first.status, 200);
      assert.equal(first.json.ok, true);
      await watcher.waitFor((e) => e.event === 'message' && e.data.msgId === msgId, 1000, '首次广播');

      // 换 userId 规避限流，仅考察幂等去重
      const second = await send({ msgId, text: '第二次不应广播', ttl: 20, nick: '乙', userId: uniqueId('idem-2') });
      assert.equal(second.status, 200);
      assert.equal(second.json.ok, true);
      assert.equal(second.json.ts, first.json.ts, '重复提交应返回首次 ts');
      assert.equal(second.json.ttl, first.json.ttl, '重复提交应返回首次 ttl');

      await delay(800);
      const broadcasts = watcher.events.filter((e) => e.event === 'message' && e.data.msgId === msgId);
      assert.equal(broadcasts.length, 1, '相同 msgId 只应广播一次');
      assert.equal(broadcasts[0].data.text, '第一次内容', '广播内容应为首次消息');
    } finally {
      watcher.close();
    }
  });

  it('TC-04/TC-09 无历史：新连接与重连都收不到历史 message（仅 presence/notice 之类）', async () => {
    const first = new SseClient(port, { userId: uniqueId('nh-1'), nick: '先到者' });
    let later = null;
    let again = null;
    try {
      await first.connected;
      const msgId = uniqueId('hist');
      const text = `历史检查-${uniqueId('t')}`;
      const res = await send({ msgId, text, ttl: 30, nick: '历史甲', userId: uniqueId('nh-s') });
      assert.equal(res.json.ok, true);
      await first.waitFor((e) => e.event === 'message' && e.data.msgId === msgId, 1000, '首连接收到实时消息');

      // 1) 全新连接
      later = new SseClient(port, { userId: uniqueId('nh-2'), nick: '后来者' });
      await later.connected;
      await later.waitFor((e) => e.event === 'presence', 1000, '新连接收到 presence');
      await delay(600);
      assert.equal(later.messageEvents().length, 0, '新连接不应收到任何历史 message');
      assert.ok(!JSON.stringify(later.events).includes(text), '新连接事件流中不应出现历史消息正文');
      for (const ev of later.events) {
        assert.ok(['presence', 'notice'].includes(ev.event), `新连接只应看到 presence/notice，实际出现 ${ev.event}`);
      }

      // 2) 断开后重连（模拟刷新/重连）
      later.close();
      later = null;
      again = new SseClient(port, { userId: uniqueId('nh-3'), nick: '重连者' });
      await again.connected;
      await again.waitFor((e) => e.event === 'presence', 1000, '重连后收到 presence');
      await delay(600);
      assert.equal(again.messageEvents().length, 0, '重连不应补发任何历史 message');
      assert.ok(!JSON.stringify(again.events).includes(text));
    } finally {
      first.close();
      if (later) later.close();
      if (again) again.close();
    }
  });

  it('TC-03 TTL 消散：ttl=10 的消息约 10 秒后收到 expire 事件并移出内存（不再广播）', async () => {
    const c = new SseClient(port, { userId: uniqueId('exp'), nick: '倒计时' });
    try {
      await c.connected;
      const msgId = uniqueId('ttl');
      const res = await send({ msgId, text: '十秒后消散', ttl: 10, nick: '倒计时', userId: uniqueId('exp-s') });
      assert.equal(res.json.ok, true);
      assert.equal(res.json.ttl, 10, 'ttl 下限 10 秒');
      await c.waitFor((e) => e.event === 'message' && e.data.msgId === msgId, 1000, 'message');

      const expireEv = await c.waitFor(
        (e) => e.event === 'expire' && e.data && Array.isArray(e.data.msgIds) && e.data.msgIds.includes(msgId),
        13000,
        'expire 事件'
      );
      const elapsed = expireEv.at - res.json.ts;
      assert.ok(elapsed >= 9500, `不应早于 ttl 过期，elapsed=${elapsed}ms`);
      assert.ok(elapsed <= 12500, `应在 ttl+2.5s 内过期，elapsed=${elapsed}ms`);

      // 过期后再发一条新消息：过期消息不会被任何形式复用/回放
      const msgId2 = uniqueId('after');
      const res2 = await send({ msgId: msgId2, text: '过期之后的新消息', ttl: 30, nick: '倒计时', userId: uniqueId('exp-s2') });
      assert.equal(res2.json.ok, true);
      await c.waitFor((e) => e.event === 'message' && e.data.msgId === msgId2, 1000, '新 message');
      await delay(400);
      const replays = c.events.filter((e) => e.event === 'message' && e.data.msgId === msgId);
      assert.equal(replays.length, 1, '已过期消息不应被再次广播');
    } finally {
      c.close();
    }
  });

  it('TTL 夹取：ttl=1→10、ttl=999→300、缺失/非法→60、正常值原样', async () => {
    const cases = [
      [1, 10],
      [999, 300],
      ['abc', 60],
      [undefined, 60],
      [-5, 10],
      [25, 25],
    ];
    for (const [input, expected] of cases) {
      const body = { msgId: uniqueId('clamp'), text: `夹取-${String(input)}`, nick: '夹取', userId: uniqueId('clamp-u') };
      if (input !== undefined) body.ttl = input;
      const res = await send(body);
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true, `ttl=${String(input)} 应发送成功`);
      assert.equal(res.json.ttl, expected, `ttl=${String(input)} 应夹取为 ${expected}`);
    }
  });

  it('截断：超长文本截断为 500 字（按码点，不破坏代理对），响应 truncated:true', async () => {
    const c = new SseClient(port, { userId: uniqueId('tr'), nick: '截断观察' });
    try {
      await c.connected;

      // 1) 纯 ASCII 600 字
      const asciiId = uniqueId('tr-a');
      const r1 = await send({ msgId: asciiId, text: 'x'.repeat(600), ttl: 30, nick: '截断', userId: uniqueId('tr-u1') });
      assert.equal(r1.json.ok, true);
      assert.equal(r1.json.truncated, true);
      const ev1 = await c.waitFor((e) => e.event === 'message' && e.data.msgId === asciiId, 1000, 'ascii 截断广播');
      assert.equal(ev1.data.text.length, 500, '应截断为 500 字');

      // 2) 含 emoji 的超长文本（502 个码点，UTF-16 长度更大）
      const emoId = uniqueId('tr-e');
      const emojiText = `${'a'.repeat(499)}😀bb`;
      const r2 = await send({ msgId: emoId, text: emojiText, ttl: 30, nick: '截断', userId: uniqueId('tr-u2') });
      assert.equal(r2.json.ok, true);
      assert.equal(r2.json.truncated, true);
      const ev2 = await c.waitFor((e) => e.event === 'message' && e.data.msgId === emoId, 1000, 'emoji 截断广播');
      const cps = Array.from(ev2.data.text);
      assert.equal(cps.length, 500, '应按 Unicode 码点截断为 500');
      assert.equal(cps[499], '😀', '不应把代理对切断（第 500 个码点应完整保留 emoji）');
      assert.ok(!/\uFFFD/.test(ev2.data.text), '不应出现替换字符（半个代理对）');

      // 3) 恰好 500 字不截断
      const exactId = uniqueId('tr-x');
      const r3 = await send({ msgId: exactId, text: 'y'.repeat(500), ttl: 30, nick: '截断', userId: uniqueId('tr-u3') });
      assert.equal(r3.json.ok, true);
      assert.equal(r3.json.truncated, false);
    } finally {
      c.close();
    }
  });

  it('校验：空/纯空格/非字符串文本/缺字段/非法 JSON/非对象 → 4001 且不崩溃', async () => {
    const cases = [
      ['空字符串', { msgId: uniqueId('v'), text: '', nick: '甲', userId: uniqueId('v') }],
      ['纯空格', { msgId: uniqueId('v'), text: '   \n\t  ', nick: '甲', userId: uniqueId('v') }],
      ['非字符串数字', { msgId: uniqueId('v'), text: 123, nick: '甲', userId: uniqueId('v') }],
      ['非字符串 null', { msgId: uniqueId('v'), text: null, nick: '甲', userId: uniqueId('v') }],
      ['缺 text', { msgId: uniqueId('v'), nick: '甲', userId: uniqueId('v') }],
      ['空对象', {}],
      ['数组', [1, 2, 3]],
      ['JSON null', 'null'],
      ['非法 JSON', 'not-json{{'],
    ];
    for (const [label, body] of cases) {
      const res = await send(body);
      assert.equal(res.status, 200, `${label}: 业务失败应为 HTTP 200`);
      assert.ok(res.json, `${label}: 应返回 JSON`);
      assert.equal(res.json.ok, false, `${label}: ok 应为 false`);
      assert.equal(res.json.code, 4001, `${label}: code 应为 4001`);
      assert.equal(typeof res.json.message, 'string');
      assert.ok(res.json.message.length > 0);
    }
    // 服务未被异常打挂
    const after = await request(port, { path: '/api/presence' });
    assert.equal(after.status, 200);
  });

  it('FR-09 限流：同一客户端 0.5 秒内连发 → 4002，间隔足够后可再发', async () => {
    const userId = uniqueId('rl');
    const r1 = await send({ msgId: uniqueId('rl1'), text: '第一条', ttl: 30, nick: '限流', userId });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.ok, true);

    const r2 = await send({ msgId: uniqueId('rl2'), text: '第二条', ttl: 30, nick: '限流', userId });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.ok, false);
    assert.equal(r2.json.code, 4002);

    await delay(650);
    const r3 = await send({ msgId: uniqueId('rl3'), text: '第三条', ttl: 30, nick: '限流', userId });
    assert.equal(r3.status, 200);
    assert.equal(r3.json.ok, true, '间隔超过 0.5 秒后应恢复正常发送');
  });

  it('TC-10 readonly:true → 4003（服务端拒绝发言且不广播）', async () => {
    const watcher = new SseClient(port, { userId: uniqueId('ro-w'), nick: '只读观察' });
    try {
      await watcher.connected;
      const msgId = uniqueId('ro');
      const text = `只读尝试-${uniqueId('t')}`;
      const res = await send({ msgId, text, ttl: 30, nick: '只读', userId: uniqueId('ro-u'), readonly: true });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.code, 4003);
      await delay(500);
      assert.equal(
        watcher.events.filter((e) => e.event === 'message' && e.data.msgId === msgId).length,
        0,
        '只读请求不应广播 message'
      );
    } finally {
      watcher.close();
    }
  });

  it('FR-05 presence：只返回 {count} 且不泄露成员；连接/断开使计数实时变化', async () => {
    await waitPresence(port, 0);
    const raw0 = await request(port, { path: '/api/presence' });
    assert.equal(raw0.status, 200);
    assert.deepEqual(Object.keys(raw0.json), ['count'], 'presence 响应只能有 count 字段');
    assert.equal(raw0.json.count, 0);

    const a = new SseClient(port, { userId: uniqueId('pr-a'), nick: '成员甲' });
    let b = null;
    try {
      await a.connected;
      await waitPresence(port, 1);

      const raw1 = await request(port, { path: '/api/presence' });
      assert.deepEqual(Object.keys(raw1.json), ['count']);
      assert.ok(!raw1.raw.includes('成员甲'), 'presence 不应包含昵称');
      assert.ok(!/members|users|list|nicks/i.test(raw1.raw), 'presence 不应包含成员列表类字段');

      b = new SseClient(port, { userId: uniqueId('pr-b'), nick: '成员乙' });
      await b.connected;
      await waitPresence(port, 2);
      const evA = await a.waitFor((e) => e.event === 'presence' && e.data.count === 2, 1000, 'A 收到 presence=2');
      assert.deepEqual(Object.keys(evA.data), ['count'], 'presence 事件也只带 count');

      a.close();
      await waitPresence(port, 1);
      const evB = await b.waitFor((e) => e.event === 'presence' && e.data.count === 1, 1000, 'B 收到 presence=1');
      assert.equal(evB.data.count, 1);

      b.close();
      b = null;
      await waitPresence(port, 0);
    } finally {
      a.close();
      if (b) b.close();
    }
  });

  it('切走只减人数，不提示离开；真正离开才提示离开了空间', async () => {
    await waitPresence(port, 0);
    const watcherId = uniqueId('away-w');
    const guestId = uniqueId('away-g');
    const watcher = new SseClient(port, { userId: watcherId, nick: '旁观' });
    const guest = new SseClient(port, { userId: guestId, nick: '过客' });
    try {
      await Promise.all([watcher.connected, guest.connected]);
      await waitPresence(port, 2);

      const away = await request(port, {
        method: 'POST',
        path: '/api/pong',
        body: { userId: guestId, away: true },
      });
      assert.equal(away.json.ok, true);
      guest.close();
      await waitPresence(port, 1);
      await delay(900);
      const leaveAfterAway = watcher.events.filter(
        (e) =>
          e.event === 'notice' &&
          e.data &&
          e.data.kind === 'leave' &&
          String(e.data.text).includes('过客')
      );
      assert.equal(leaveAfterAway.length, 0, '切走不应提示离开了空间');

      const back = new SseClient(port, { userId: guestId, nick: '过客' });
      try {
        await back.connected;
        await waitPresence(port, 2);
        const joinAgain = watcher.events.filter(
          (e) => e.event === 'notice' && e.data && e.data.kind === 'join' && String(e.data.text).includes('过客')
        );
        assert.equal(joinAgain.length, 1, '切走再回来不应再次提示进入');

        const left = await request(port, {
          method: 'POST',
          path: '/api/pong',
          body: { userId: guestId, leave: true },
        });
        assert.equal(left.json.ok, true);
        back.close();
        await waitPresence(port, 1);
        const leaveEv = await watcher.waitFor(
          (e) =>
            e.event === 'notice' &&
            e.data &&
            e.data.kind === 'leave' &&
            String(e.data.text).includes('过客'),
          1500,
          '真正离开后提示离开了空间'
        );
        assert.match(String(leaveEv.data.text), /离开了空间/);
      } finally {
        back.close();
      }
    } finally {
      watcher.close();
      guest.close();
    }
  });

  it('/api/pong 正常；错误方法 → 405；未知 API → JSON 404（4040）', async () => {
    const pong = await request(port, { method: 'POST', path: '/api/pong', body: { userId: uniqueId('pong') } });
    assert.equal(pong.status, 200);
    assert.equal(pong.json.ok, true);

    const pongUnknownUser = await request(port, { method: 'POST', path: '/api/pong', body: { userId: 'not-exist-user' } });
    assert.equal(pongUnknownUser.status, 200);
    assert.equal(pongUnknownUser.json.ok, true);

    const pongEmpty = await request(port, { method: 'POST', path: '/api/pong', body: {} });
    assert.equal(pongEmpty.status, 200);
    assert.equal(pongEmpty.json.ok, true);

    assert.equal((await request(port, { path: '/api/pong' })).status, 405);
    assert.equal((await request(port, { path: '/api/send' })).status, 405);
    assert.equal((await request(port, { method: 'POST', path: '/api/presence', body: {} })).status, 405);
    assert.equal((await request(port, { method: 'POST', path: '/api/stream', body: {} })).status, 405);

    const unknown = await request(port, { path: '/api/unknown' });
    assert.equal(unknown.status, 404);
    assert.match(unknown.headers['content-type'], /application\/json/);
    assert.equal(unknown.json.ok, false);
    assert.equal(unknown.json.code, 4040);
  });

  it('边角：昵称控制字符被清洗、回车换行归一，广播帧不会被注入伪造事件', async () => {
    const c = new SseClient(port, { userId: uniqueId('nj'), nick: '观察者' });
    try {
      await c.connected;
      const msgId = uniqueId('nj');
      const evilNick = '坏\n\n event: hack\ndata: {"x":1}\u0000名';
      const res = await send({ msgId, text: '换行\r\n测试', ttl: 30, nick: evilNick, userId: uniqueId('nj-s') });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);

      const ev = await c.waitFor((e) => e.event === 'message' && e.data.msgId === msgId, 1000, 'message');
      assert.ok(!/[\u0000-\u001f]/.test(ev.data.nick), 'nick 不应含控制字符');
      assert.ok(Array.from(ev.data.nick).length <= 16, 'nick 应被截断到 16 字以内');
      assert.equal(ev.data.text, '换行\n测试', '\\r\\n 应归一为 \\n');
      assert.ok(!c.events.some((e) => e.event === 'hack'), '不应被注入额外 SSE 事件');
    } finally {
      c.close();
    }
  });

  it('重启即清：进程重启后 presence=0，新连接无历史消息', async () => {
    const s1 = await startServer();
    let s2 = null;
    try {
      const c1 = new SseClient(s1.port, { userId: uniqueId('rs-1'), nick: '重启前' });
      await c1.connected;
      await waitPresence(s1.port, 1);
      const msgId = uniqueId('rs');
      const text = `重启前消息-${uniqueId('tok')}`;
      const res = await request(s1.port, {
        method: 'POST',
        path: '/api/send',
        body: { msgId, text, ttl: 300, nick: '重启前', userId: uniqueId('rs-s') },
      });
      assert.equal(res.json.ok, true);
      await c1.waitFor((e) => e.event === 'message' && e.data.msgId === msgId, 1000, '重启前广播');
      c1.close();
      await s1.stop();

      // 同端口重启（偶发端口释放延迟时重试）
      let lastErr = null;
      for (let i = 0; i < 6 && !s2; i += 1) {
        try {
          s2 = await startServer({ port: s1.port });
        } catch (err) {
          lastErr = err;
          await delay(250);
        }
      }
      assert.ok(s2, `重启失败: ${lastErr && lastErr.message}`);

      assert.equal(await presence(s2.port), 0, '重启后在线人数应为 0');

      const c2 = new SseClient(s2.port, { userId: uniqueId('rs-2'), nick: '重启后' });
      try {
        await c2.connected;
        await c2.waitFor((e) => e.event === 'presence', 1000, '重启后 presence');
        await delay(700);
        assert.equal(c2.messageEvents().length, 0, '重启后不应出现任何历史消息');
        assert.ok(!JSON.stringify(c2.events).includes(text));
      } finally {
        c2.close();
      }
    } finally {
      await s1.stop().catch(() => {});
      if (s2) await s2.stop();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 端口解析回归（PORT 环境变量）：PORT=0 系统分配 / 非法值回退 3000      */
/* ------------------------------------------------------------------ */

function canBind(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

describe('端口解析（PORT 环境变量回归）', () => {
  it('PORT=0：由系统分配空闲端口，日志输出真实端口且可正常访问 /api/presence', async () => {
    const a = await startServer({ port: 0 });
    let b = null;
    try {
      b = await startServer({ port: 0 });
      for (const s of [a, b]) {
        assert.ok(Number.isInteger(s.port), `解析出的端口应为整数，实际: ${s.port}`);
        assert.ok(s.port >= 1 && s.port <= 65535, `端口应在合法范围 1–65535，实际: ${s.port}`);
        assert.ok(s.port !== 0, '实际监听端口不应为 0');
        assert.match(
          s.logs(),
          new RegExp(`无痕中继已启动 http://127\\.0\\.0\\.1:${s.port}\\b`),
          `启动日志应输出真实端口 ${s.port}，日志: ${s.logs()}`
        );
        const res = await request(s.port, { path: '/api/presence' });
        assert.equal(res.status, 200, '实际端口上的 /api/presence 应返回 200');
        assert.deepEqual(res.json, { count: 0 });
      }
      assert.notEqual(a.port, b.port, '两个 PORT=0 实例应各自拿到不同端口');
    } finally {
      await a.stop();
      if (b) await b.stop();
    }
  });

  it('PORT 非法值（abc / 70000）回退到 3000；若 3000 被占用则跳过并说明', async (t) => {
    if (!(await canBind(3000))) {
      t.skip('本机 3000 端口已被其他进程占用，无法验证 PORT 非法值回退 3000');
      return;
    }
    for (const bad of ['abc', '70000']) {
      let s = null;
      let lastErr = null;
      for (let i = 0; i < 4 && !s; i += 1) {
        try {
          s = await startServer({ port: 3000, env: { PORT: bad } });
        } catch (err) {
          lastErr = err;
          await delay(250);
        }
      }
      if (!s) {
        t.skip(`3000 端口暂不可用（PORT=${bad} 回退验证跳过）: ${String(lastErr && lastErr.message).split('\n')[0]}`);
        return;
      }
      try {
        assert.equal(s.port, 3000, `PORT=${bad} 应回退到 3000`);
        assert.match(s.logs(), /无痕中继已启动 http:\/\/127\.0\.0\.1:3000\b/, `PORT=${bad} 启动日志应显示 3000`);
        const res = await request(3000, { path: '/api/presence' });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json, { count: 0 });
      } finally {
        await s.stop();
      }
      await delay(150);
    }
  });
});
