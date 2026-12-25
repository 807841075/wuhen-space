'use strict';

/**
 * 无痕空间 · 轻量中继（方案 C 降级：自建服务端侧无落盘 + 客户端仅内存 + TTL）
 *
 * 硬约束（见 README）：
 * - 零第三方依赖，仅使用 Node 内置模块。
 * - 纯内存：不写任何磁盘文件（无日志文件、无快照、无数据库）。
 * - 不记录消息正文与昵称；仅 console.error 输出错误码与时间戳。
 * - 不提供历史消息接口；SSE 连接建立时不回放任何历史。
 * - 所有响应带 Cache-Control: no-store。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EMBEDDED_ASSETS = require('./embedded-assets');

/* ------------------------------------------------------------------ */
/* 配置                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 解析监听端口：
 * - 未设置 / 空字符串 → 3000
 * - 合法整数 0–65535 采用原值（含 0：表示让操作系统分配空闲端口）
 * - 其他非法值回退 3000
 * @param {string|undefined} raw
 * @returns {number}
 */
function parsePort(raw) {
  if (raw === undefined || raw === null) return 3000;
  const text = String(raw).trim();
  if (text === '') return 3000;
  if (!/^\d+$/.test(text)) return 3000;
  const parsed = Number.parseInt(text, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) return 3000;
  return parsed;
}

const PORT = parsePort(process.env.PORT);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const DEFAULT_ROOM = 'lobby';
const MAX_TEXT_LEN = 500;
const TTL_MIN_SEC = 10;
const TTL_MAX_SEC = 300;
const TTL_DEFAULT_SEC = 60;
const RATE_LIMIT_MS = 500;
const PRESENCE_TIMEOUT_MS = 60000;
const SWEEP_INTERVAL_MS = 1000;
const PING_INTERVAL_MS = 15000;
const LEAVE_GRACE_MS = 700;
const MAX_RING_SIZE = 200;
const MAX_DEDUP_SIZE = 2000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_MSGID_LEN = 128;
const MAX_USERID_LEN = 64;
const MAX_NICK_LEN = 16;
const MAX_AVATAR_LEN = 4;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** 所有响应共用头：禁止任何中间层/浏览器缓存（无痕硬约束）。 */
const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/* ------------------------------------------------------------------ */
/* 内存数据结构                                                         */
/* ------------------------------------------------------------------ */

/**
 * @typedef {Object} Message
 * @property {string} msgId
 * @property {string} roomId
 * @property {string} userId
 * @property {string} nick
 * @property {string} avatar
 * @property {string} text
 * @property {number} ts   毫秒时间戳
 * @property {number} ttl  秒
 */

/**
 * @typedef {Object} Room
 * @property {string} roomId
 * @property {Map<string, {nick: string, lastSeen: number, streamId: string, away: boolean, leaveTimer: ReturnType<typeof setTimeout>|null}>} members
 * @property {Message[]} ring
 * @property {Map<string, {res: import('http').ServerResponse, userId: string, nick: string, streamId: string}>} streams
 * @property {Map<string, {ok: true, ts: number, ttl: number, truncated: boolean}>} dedup
 */

/** @type {Map<string, Room>} */
const rooms = new Map();

/** 限流表：rateKey -> 上次成功受理时间戳（仅内存）。 @type {Map<string, number>} */
const rateLimits = new Map();

/** 取得（或惰性创建）房间。MVP 只有一个默认房间。 */
function getRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      roomId,
      members: new Map(),
      ring: [],
      streams: new Map(),
      dedup: new Map(),
    };
    rooms.set(roomId, room);
  }
  return room;
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                             */
/* ------------------------------------------------------------------ */

/** 仅输出错误码与时间戳，绝不输出消息正文/昵称。 */
function logError(code) {
  console.error(`[${new Date().toISOString()}] relay_error code=${code}`);
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  const headers = Object.assign({}, COMMON_HEADERS, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.writeHead(statusCode, headers);
  res.end(body);
}

function sendText(res, statusCode, text) {
  if (res.writableEnded) return;
  const body = Buffer.from(String(text), 'utf8');
  const headers = Object.assign({}, COMMON_HEADERS, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
  });
  res.writeHead(statusCode, headers);
  res.end(body);
}

/** 读取请求体（UTF-8），超过上限直接拒绝。 */
function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        fail(new Error('BODY_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => fail(err));
    req.on('aborted', () => fail(new Error('REQUEST_ABORTED')));
  });
}

function sanitizeNick(value) {
  if (typeof value !== 'string') return '匿名';
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const limited = Array.from(cleaned).slice(0, MAX_NICK_LEN).join('');
  return limited || '匿名';
}

function sanitizeAvatar(value, fallbackNick) {
  let s = typeof value === 'string' ? value.trim() : '';
  // eslint-disable-next-line no-control-regex
  s = Array.from(s.replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, MAX_AVATAR_LEN).join('');
  if (!s) s = Array.from(fallbackNick)[0] || '匿';
  return s;
}

function clampTtl(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return TTL_DEFAULT_SEC;
  return Math.min(TTL_MAX_SEC, Math.max(TTL_MIN_SEC, Math.round(n)));
}

/* ------------------------------------------------------------------ */
/* SSE 广播                                                             */
/* ------------------------------------------------------------------ */

function formatEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function writeToClient(client, payload) {
  try {
    if (client.res.writableEnded || client.res.destroyed) return;
    client.res.write(payload);
  } catch (err) {
    try {
      client.res.destroy();
    } catch (e) {
      /* 忽略 */
    }
  }
}

/** 向房间内所有 SSE 连接广播事件。 */
function broadcast(room, event, data) {
  if (room.streams.size === 0) return;
  const payload = formatEvent(event, data);
  for (const client of room.streams.values()) {
    writeToClient(client, payload);
  }
}

/** 向房间内除指定 stream 之外的所有连接广播。 */
function broadcastExcept(room, exceptStreamId, event, data) {
  if (room.streams.size === 0) return;
  const payload = formatEvent(event, data);
  for (const client of room.streams.values()) {
    if (client.streamId === exceptStreamId) continue;
    writeToClient(client, payload);
  }
}

function presentCount(room) {
  let count = 0;
  for (const member of room.members.values()) {
    if (member && !member.away && member.streamId) count += 1;
  }
  return count;
}

function clearLeaveTimer(member) {
  if (member && member.leaveTimer) {
    clearTimeout(member.leaveTimer);
    member.leaveTimer = null;
  }
}

function closeMemberStream(room, member) {
  if (!member || !member.streamId) return;
  const client = room.streams.get(member.streamId) || null;
  room.streams.delete(member.streamId);
  member.streamId = '';
  if (client) {
    try {
      client.res.end();
    } catch (err) {
      /* 忽略 */
    }
  }
}

/** 切走页面：立刻减人数，但不提示离开。 */
function markAway(room, userId) {
  const member = room.members.get(userId);
  if (!member) return;
  clearLeaveTimer(member);
  member.away = true;
  member.lastSeen = Date.now();
  closeMemberStream(room, member);
  broadcast(room, 'presence', { count: presentCount(room) });
}

/** 将成员摘除（关闭、离开、心跳超时等）并通知其他人。 */
function dropMember(room, userId, silent) {
  const member = room.members.get(userId);
  if (!member) return;
  clearLeaveTimer(member);
  room.members.delete(userId);
  closeMemberStream(room, member);
  broadcast(room, 'presence', { count: presentCount(room) });
  if (!silent) {
    broadcast(room, 'notice', { kind: 'leave', text: `${member.nick} 离开了空间` });
  }
}

/* ------------------------------------------------------------------ */
/* API: POST /api/send                                                  */
/* ------------------------------------------------------------------ */

async function handleSend(req, res) {
  const room = getRoom(DEFAULT_ROOM);

  let raw = '';
  try {
    raw = await readBody(req, MAX_BODY_BYTES);
  } catch (err) {
    return sendJson(res, 200, { ok: false, code: 4001, message: '请求体读取失败或过大' });
  }

  let body = null;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch (err) {
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 200, { ok: false, code: 4001, message: '请求格式错误' });
  }

  // 仅查看模式下服务端侧兜底拒绝（TC-10）
  if (body.readonly === true) {
    return sendJson(res, 200, { ok: false, code: 4003, message: '当前为仅查看模式，无发言权限' });
  }

  const now = Date.now();
  const userIdRaw = typeof body.userId === 'string' ? body.userId.trim().slice(0, MAX_USERID_LEN) : '';
  const userId = userIdRaw || `anon-${crypto.randomUUID().slice(0, 8)}`;

  let msgId = typeof body.msgId === 'string' ? body.msgId.trim().slice(0, MAX_MSGID_LEN) : '';
  if (!msgId) msgId = crypto.randomUUID();

  // 同 msgId 幂等：直接返回首次结果，不重复入队/广播
  const cached = room.dedup.get(msgId);
  if (cached) {
    return sendJson(res, 200, cached);
  }

  // 文本校验：空/纯空格 → 4001；超长 → 截断到 500 字并标记 truncated
  if (typeof body.text !== 'string') {
    return sendJson(res, 200, { ok: false, code: 4001, message: '消息内容不能为空' });
  }
  let text = body.text.replace(/\r\n/g, '\n').trim();
  if (!text) {
    return sendJson(res, 200, { ok: false, code: 4001, message: '消息内容不能为空' });
  }
  const codePoints = Array.from(text);
  let truncated = false;
  if (codePoints.length > MAX_TEXT_LEN) {
    text = codePoints.slice(0, MAX_TEXT_LEN).join('');
    truncated = true;
  }

  // 单客户端 0.5 秒 1 条限流
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  const rateKey = userIdRaw ? `u:${userIdRaw}` : `ip:${ip}`;
  const lastSentAt = rateLimits.get(rateKey) || 0;
  if (now - lastSentAt < RATE_LIMIT_MS) {
    return sendJson(res, 200, { ok: false, code: 4002, message: '发送太快了，慢一点' });
  }
  rateLimits.set(rateKey, now);

  const nick = sanitizeNick(body.nick);
  const avatar = sanitizeAvatar(body.avatar, nick);
  const ttl = clampTtl(body.ttl);

  /** @type {Message} */
  const message = {
    msgId,
    roomId: room.roomId,
    userId,
    nick,
    avatar,
    text,
    ts: now,
    ttl,
  };

  room.ring.push(message);
  if (room.ring.length > MAX_RING_SIZE) {
    room.ring.splice(0, room.ring.length - MAX_RING_SIZE);
  }

  const result = { ok: true, ts: now, ttl, truncated };
  room.dedup.set(msgId, result);

  broadcast(room, 'message', message);
  return sendJson(res, 200, result);
}

/* ------------------------------------------------------------------ */
/* API: GET /api/stream (SSE)                                           */
/* ------------------------------------------------------------------ */

function handleStream(req, res, url) {
  const room = getRoom(DEFAULT_ROOM);

  let userId = (url.searchParams.get('userId') || '').trim().slice(0, MAX_USERID_LEN);
  if (!userId) userId = `anon-${crypto.randomUUID().slice(0, 8)}`;
  const nick = sanitizeNick(url.searchParams.get('nick'));
  const streamId = crypto.randomUUID();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const client = { streamId, userId, nick, res };
  const prevMember = room.members.get(userId);
  const isNewMember = !prevMember;

  if (prevMember) clearLeaveTimer(prevMember);

  // 同一 userId 的旧连接先摘除，避免幽灵在线占用名额
  if (prevMember && prevMember.streamId) {
    const oldClient = room.streams.get(prevMember.streamId);
    room.streams.delete(prevMember.streamId);
    if (oldClient) {
      try {
        oldClient.res.end();
      } catch (err) {
        /* 忽略 */
      }
    }
  }

  room.streams.set(streamId, client);
  room.members.set(userId, { nick, lastSeen: Date.now(), streamId, away: false, leaveTimer: null });

  try {
    res.write('retry: 1500\n\n');
  } catch (err) {
    /* 忽略 */
  }

  // 不回放任何历史消息：仅推送当前在线人数（含自己）与一次加入提示
  broadcast(room, 'presence', { count: presentCount(room) });
  if (isNewMember) {
    broadcastExcept(room, streamId, 'notice', { kind: 'join', text: `${nick} 进入了空间` });
  }

  let closed = false;
  /** 连接断开时先减人数；若只是切走，稍后的 away 会取消离开提示。 */
  const onClose = () => {
    if (closed) return;
    closed = true;
    room.streams.delete(streamId);
    const member = room.members.get(userId);
    if (member && member.streamId === streamId) {
      member.streamId = '';
      broadcast(room, 'presence', { count: presentCount(room) });
      if (member.away) return;
      clearLeaveTimer(member);
      member.leaveTimer = setTimeout(() => {
        const current = room.members.get(userId);
        if (!current || current.away || current.streamId) return;
        dropMember(room, userId);
      }, LEAVE_GRACE_MS);
    }
  };

  req.on('close', onClose);
  req.on('error', onClose);
  res.on('close', onClose);
  res.on('error', onClose);
}

/* ------------------------------------------------------------------ */
/* API: POST /api/pong                                                  */
/* ------------------------------------------------------------------ */

async function handlePong(req, res) {
  let raw = '';
  try {
    raw = await readBody(req, 4 * 1024);
  } catch (err) {
    raw = '';
  }
  let body = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch (err) {
    body = {};
  }
  if (!body || typeof body !== 'object') body = {};

  const userId = typeof body.userId === 'string' ? body.userId.trim().slice(0, MAX_USERID_LEN) : '';
  const room = rooms.get(DEFAULT_ROOM);
  if (room && userId) {
    if (body.leave === true) {
      dropMember(room, userId);
    } else if (body.away === true) {
      markAway(room, userId);
    } else {
      const member = room.members.get(userId);
      if (member) member.lastSeen = Date.now();
    }
  }
  return sendJson(res, 200, { ok: true });
}

/* ------------------------------------------------------------------ */
/* 定时任务：过期扫描 + 心跳超时 + SSE 保活                               */
/* ------------------------------------------------------------------ */

function sweep(now) {
  for (const room of rooms.values()) {
    // 1) 过期消息：ts + ttl 到期后从环中移除并广播 expire
    if (room.ring.length > 0) {
      const alive = [];
      const expiredIds = [];
      for (const msg of room.ring) {
        if (msg.ts + msg.ttl * 1000 <= now) expiredIds.push(msg.msgId);
        else alive.push(msg);
      }
      if (expiredIds.length > 0) {
        room.ring = alive;
        broadcast(room, 'expire', { msgIds: expiredIds });
      }
    }

    // 2) 60 秒无心跳视为离线
    for (const userId of Array.from(room.members.keys())) {
      const member = room.members.get(userId);
      if (member && now - member.lastSeen > PRESENCE_TIMEOUT_MS) {
        dropMember(room, userId, member.away === true);
      }
    }

    // 3) 幂等表容量保护（按插入顺序淘汰最旧）
    if (room.dedup.size > MAX_DEDUP_SIZE) {
      const overflow = room.dedup.size - MAX_DEDUP_SIZE;
      let removed = 0;
      for (const key of room.dedup.keys()) {
        room.dedup.delete(key);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  // 4) 限流表清理
  for (const [key, ts] of Array.from(rateLimits.entries())) {
    if (now - ts > 60000) rateLimits.delete(key);
  }
}

function keepAliveAll() {
  for (const room of rooms.values()) {
    for (const client of room.streams.values()) {
      try {
        if (client.res.writableEnded || client.res.destroyed) continue;
        client.res.write(': keep-alive\n\n');
      } catch (err) {
        /* 忽略，交给 close 事件清理 */
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* 静态文件                                                             */
/* ------------------------------------------------------------------ */

/** 将 URL 路径解析为 public/ 下的绝对路径；越界返回 null。 */
function resolveStaticPath(pathname) {
  let rel = '';
  try {
    rel = decodeURIComponent(pathname);
  } catch (err) {
    return null;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.indexOf('\0') !== -1) return null;
  rel = rel.replace(/\\/g, '/');
  const normalized = path.posix.normalize(rel);
  const filePath = path.resolve(PUBLIC_DIR, `.${normalized}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) return null;
  return filePath;
}

function embeddedKey(pathname) {
  let rel = '';
  try {
    rel = decodeURIComponent(pathname);
  } catch (err) {
    return null;
  }
  if (rel === '/' || rel === '') return '/index.html';
  if (rel.indexOf('\0') !== -1) return null;
  const normalized = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (!normalized.startsWith('/') || normalized.includes('..')) return null;
  return normalized;
}

function sendStaticBody(req, res, filePath, data) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = Object.assign({}, COMMON_HEADERS, {
    'Content-Type': contentType,
    'Content-Length': data.length,
  });
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(data);
}

function serveEmbedded(req, res, pathname) {
  const key = embeddedKey(pathname);
  const text = key && Object.prototype.hasOwnProperty.call(EMBEDDED_ASSETS, key)
    ? EMBEDDED_ASSETS[key]
    : null;
  if (typeof text !== 'string') return sendText(res, 404, '404 Not Found');
  sendStaticBody(req, res, key, Buffer.from(text, 'utf8'));
}

function serveStatic(req, res, pathname) {
  const filePath = resolveStaticPath(pathname);
  if (!filePath) return sendText(res, 404, '404 Not Found');

  fs.readFile(filePath, (err, data) => {
    if (err) return serveEmbedded(req, res, pathname);
    sendStaticBody(req, res, filePath, data);
  });
}

/* ------------------------------------------------------------------ */
/* HTTP 入口                                                            */
/* ------------------------------------------------------------------ */

function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (err) {
    logError(4001);
    return sendJson(res, 400, { ok: false, code: 4001, message: '请求不合法' });
  }

  const pathname = url.pathname;

  try {
    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/send') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 4001, message: '仅支持 POST' });
        }
        handleSend(req, res).catch((err) => {
          logError(5000);
          if (!res.headersSent) sendJson(res, 500, { ok: false, code: 5000, message: '中继异常' });
          else if (!res.writableEnded) res.end();
        });
        return;
      }

      if (pathname === '/api/stream') {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 4001, message: '仅支持 GET' });
        }
        handleStream(req, res, url);
        return;
      }

      if (pathname === '/api/presence') {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 4001, message: '仅支持 GET' });
        }
        const room = rooms.get(DEFAULT_ROOM);
        return sendJson(res, 200, { count: room ? presentCount(room) : 0 });
      }

      if (pathname === '/api/pong') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 4001, message: '仅支持 POST' });
        }
        handlePong(req, res).catch((err) => {
          logError(5000);
          if (!res.headersSent) sendJson(res, 500, { ok: false, code: 5000, message: '中继异常' });
          else if (!res.writableEnded) res.end();
        });
        return;
      }

      // 不存在的 API：JSON 404（不暴露任何历史查询能力）
      return sendJson(res, 404, { ok: false, code: 4040, message: '接口不存在' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, '405 Method Not Allowed');
    }
    serveStatic(req, res, pathname);
  } catch (err) {
    logError(5000);
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, code: 5000, message: '中继异常' });
    } else if (!res.writableEnded) {
      try {
        res.end();
      } catch (e) {
        /* 忽略 */
      }
    }
  }
}

const server = http.createServer(handleRequest);

/* ------------------------------------------------------------------ */
/* 定时器与启动                                                         */
/* ------------------------------------------------------------------ */

const sweepTimer = setInterval(() => {
  try {
    sweep(Date.now());
  } catch (err) {
    logError(5000);
  }
}, SWEEP_INTERVAL_MS);

const pingTimer = setInterval(() => {
  try {
    keepAliveAll();
  } catch (err) {
    logError(5000);
  }
}, PING_INTERVAL_MS);

if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
if (typeof pingTimer.unref === 'function') pingTimer.unref();

process.on('uncaughtException', () => {
  logError(5000);
});
process.on('unhandledRejection', () => {
  logError(5000);
});

server.on('error', (err) => {
  logError(5000);
  // 监听失败（如端口占用）直接退出，避免僵尸进程
  if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
    process.exit(1);
  }
});

// 直接运行时才监听端口。被托管环境当作请求处理函数加载时，不能再 listen，
// 否则打开首页会失败。
if (require.main === module) {
  server.listen(PORT, HOST, () => {
    // PORT=0 时由系统分配端口，必须用 server.address().port 输出真实端口
    const address = server.address();
    const actualPort = address && typeof address === 'object' ? address.port : PORT;
    // 仅启动提示一行，不含任何用户数据
    // eslint-disable-next-line no-console
    console.log(`[ephemeral-space] 无痕中继已启动 http://${HOST}:${actualPort} （纯内存，不落盘；重启即清空）`);
  });
}

function shutdown() {
  try {
    clearInterval(sweepTimer);
    clearInterval(pingTimer);
  } catch (err) {
    /* 忽略 */
  }
  for (const room of rooms.values()) {
    for (const client of room.streams.values()) {
      try {
        client.res.end();
      } catch (err) {
        /* 忽略 */
      }
    }
  }
  server.close(() => process.exit(0));
  // 兜底：0.5 秒内未关闭则强制退出
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = handleRequest;
module.exports.server = server;
module.exports.handleRequest = handleRequest;
