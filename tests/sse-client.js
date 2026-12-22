'use strict';

/**
 * 轻量 SSE 客户端：用于在测试中接收并解析 /api/stream 的事件。
 * 仅用于测试，零第三方依赖。
 */

const http = require('node:http');

class SseClient {
  /**
   * @param {number} port
   * @param {{userId?: string, nick?: string}} [opts]
   */
  constructor(port, opts = {}) {
    this.port = port;
    this.events = [];
    this.comments = [];
    this.retries = [];
    this.buffer = '';
    this.closed = false;
    this.statusCode = null;
    this.headers = null;
    this.res = null;
    this.req = null;

    const qs = new URLSearchParams();
    if (opts.userId) qs.set('userId', opts.userId);
    if (opts.nick) qs.set('nick', opts.nick);
    const path = `/api/stream${qs.toString() ? `?${qs.toString()}` : ''}`;

    this.connected = new Promise((resolve, reject) => {
      this.req = http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        this.res = res;
        this.statusCode = res.statusCode;
        this.headers = res.headers;
        res.setEncoding('utf8');
        res.on('data', (chunk) => this._onChunk(chunk));
        res.on('close', () => {
          this.closed = true;
        });
        res.on('error', () => {});
        resolve(res);
      });
      this.req.on('error', (err) => {
        if (!this.closed) reject(err);
      });
    });
  }

  _onChunk(chunk) {
    this.buffer += chunk.replace(/\r\n/g, '\n');
    let idx;
    while ((idx = this.buffer.indexOf('\n\n')) !== -1) {
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this._onBlock(block);
    }
  }

  _onBlock(block) {
    if (!block.trim()) return;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) {
        this.comments.push(line);
        continue;
      }
      const i = line.indexOf(':');
      const field = i === -1 ? line : line.slice(0, i);
      let value = i === -1 ? '' : line.slice(i + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') dataLines.push(value);
      else if (field === 'retry') this.retries.push(value);
    }
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n');
    let data = raw;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      /* 保留原始字符串 */
    }
    this.events.push({ event, data, raw, at: Date.now() });
  }

  /** 等待满足条件的事件出现（轮询 20ms），超时抛出带事件摘要的错误。 */
  async waitFor(predicate, timeoutMs = 2000, label = 'event') {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) {
        const summary = JSON.stringify(this.events.slice(-8).map((e) => ({ event: e.event, data: e.data })));
        throw new Error(`等待「${label}」超时（${timeoutMs}ms），已收到事件: ${summary}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  messageEvents() {
    return this.events.filter((e) => e.event === 'message');
  }

  close() {
    this.closed = true;
    try {
      if (this.res) this.res.destroy();
    } catch (err) {
      /* 忽略 */
    }
    try {
      if (this.req) this.req.destroy();
    } catch (err) {
      /* 忽略 */
    }
  }
}

module.exports = { SseClient };
