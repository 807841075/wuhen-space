'use strict';

/**
 * 前端启动与进房行为：用最小 DOM 桩加载 public/app.js。
 * 覆盖：不再出现手输昵称遮罩、自动昵称来自词表、#nick= 直达、刷新后消息为空且不手输。
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT, delay } = require('./helpers');

const PUBLIC_DIR = path.join(ROOT, 'public');
const htmlSrc = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
const appSrc = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');

const NICK_POOL = [
  '郭靖',
  '黄蓉',
  '令狐冲',
  '小龙女',
  '杨过',
  '张无忌',
  '赵敏',
  '周芷若',
  '乔峰',
  '段誉',
  '虚竹',
  '王语嫣',
  '韦小宝',
  '胡斐',
  '程灵素',
  '陈家洛',
  '袁承志',
  '狄云',
  '石破天',
  '阿朱',
];

function extractIds(html) {
  return [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
}

function createClassList(el) {
  const set = new Set();
  return {
    add(...names) {
      names.forEach((n) => set.add(n));
      el.className = [...set].join(' ');
    },
    remove(...names) {
      names.forEach((n) => set.delete(n));
      el.className = [...set].join(' ');
    },
    toggle(name, force) {
      const on = force === undefined ? !set.has(name) : Boolean(force);
      if (on) set.add(name);
      else set.delete(name);
      el.className = [...set].join(' ');
      return on;
    },
    contains(name) {
      return set.has(name);
    },
  };
}

function createEl(tag, id) {
  const listeners = {};
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: id || '',
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    className: '',
    title: '',
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    scrollTop: 0,
    scrollHeight: 0,
    focused: false,
    classList: null,
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    replaceChild(next, prev) {
      const idx = el.children.indexOf(prev);
      if (idx >= 0) el.children[idx] = next;
      next.parentNode = el;
      prev.parentNode = null;
      return prev;
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    dispatch(type, event) {
      const list = listeners[type] || [];
      const ev = event || { type, preventDefault() {}, isComposing: false, keyCode: 0 };
      for (const fn of list) fn(ev);
    },
    click() {
      el.dispatch('click', { type: 'click', preventDefault() {} });
    },
    focus() {
      el.focused = true;
    },
    select() {},
    setAttribute(name, value) {
      el[name] = value;
    },
    removeAttribute(name) {
      delete el[name];
    },
  };
  el.classList = createClassList(el);
  Object.defineProperty(el, 'innerHTML', {
    get() {
      return '';
    },
    set(value) {
      if (value === '') {
        el.children.forEach((child) => {
          child.parentNode = null;
        });
        el.children = [];
      }
    },
  });
  return el;
}

function createStorage(seed) {
  const data = Object.assign({}, seed || {});
  return {
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key, value) {
      data[key] = String(value);
    },
    removeItem(key) {
      delete data[key];
    },
    _data: data,
  };
}

function bootPage(options) {
  const opts = options || {};
  const ids = extractIds(htmlSrc);
  const elements = {};
  for (const id of ids) elements[id] = createEl('div', id);

  elements['ack-overlay'].hidden = true;
  elements['self-nick'].hidden = true;
  elements['empty-state'].hidden = false;
  elements['copy-link-btn'].hidden = false;
  elements['copy-link-btn'].textContent = '复制链接';
  elements['input-row'].hidden = false;
  elements['banner'].hidden = true;
  elements['banner-retry'].hidden = true;
  elements['composer-hint'].hidden = true;
  elements['presence-text'].textContent = '在线 0 人';
  elements['mode-text'].textContent = '无痕中';
  elements['empty-copy'].textContent =
    '还没有人说话。消息大约 60 秒后消散。把当前链接发给对方，就可以在这里见面。';

  const body = createEl('body');
  const docListeners = {};
  const winListeners = {};
  const storage = opts.storage || createStorage(opts.acked ? { ephemeral_ack_v1: '1' } : {});
  const location = {
    hash: opts.hash || '',
    origin: 'http://127.0.0.1:3000',
    pathname: '/',
    search: '',
    href: 'http://127.0.0.1:3000/' + (opts.hash || ''),
    reload() {},
  };

  const copied = [];
  const sent = [];
  const streams = [];

  function EventSource(url) {
    this.url = url;
    this.listeners = {};
    streams.push(this);
    this.addEventListener = (type, fn) => {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    };
    this.close = () => {
      this.closed = true;
    };
    setTimeout(() => {
      const open = this.listeners.open || [];
      open.forEach((fn) => fn({}));
      const presence = this.listeners.presence || [];
      presence.forEach((fn) => fn({ data: JSON.stringify({ count: 1 }) }));
    }, 0);
  }

  async function fetchImpl(url, init) {
    if (String(url).includes('/api/send')) {
      const payload = JSON.parse(init.body);
      sent.push(payload);
      return {
        ok: true,
        json: async () => ({ ok: true, ts: Date.now(), ttl: 60, truncated: false }),
      };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  }

  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    body,
    getElementById(id) {
      return elements[id] || null;
    },
    createElement(tag) {
      return createEl(tag);
    },
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    },
    execCommand() {
      return true;
    },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Uint32Array,
    encodeURIComponent,
    decodeURIComponent,
    EventSource,
    fetch: fetchImpl,
    document,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.localStorage = storage;
  sandbox.location = location;
  sandbox.crypto = {
    randomUUID() {
      return '00000000-0000-4000-8000-000000000001';
    },
    getRandomValues(buf) {
      buf[0] = typeof opts.rand === 'number' ? opts.rand : 0;
      return buf;
    },
  };
  sandbox.navigator = {
    clipboard: {
      writeText(text) {
        copied.push(text);
        return Promise.resolve();
      },
    },
  };
  sandbox.addEventListener = (type, fn) => {
    if (!winListeners[type]) winListeners[type] = [];
    winListeners[type].push(fn);
  };

  vm.createContext(sandbox);
  vm.runInContext(appSrc, sandbox);

  return {
    elements,
    storage,
    location,
    copied,
    sent,
    streams,
    clickAck() {
      elements['ack-btn'].click();
    },
    async typeAndSend(text) {
      elements.input.value = text;
      elements['send-btn'].click();
      await delay(20);
    },
    unload() {
      (winListeners.pagehide || []).forEach((fn) => fn({}));
    },
  };
}

describe('前端进房：自动昵称 / #nick= / 刷新', () => {
  it('页面不再包含手输昵称遮罩', () => {
    assert.ok(!htmlSrc.includes('nick-overlay'));
    assert.ok(!htmlSrc.includes('nick-input'));
    assert.ok(!htmlSrc.includes('给自己起个临时昵称'));
    assert.ok(!appSrc.includes('nick-overlay'));
  });

  it('首次确认后直接进房，自动昵称来自词表，顶栏显示「你是 …」，输入框获得焦点', async () => {
    const page = bootPage({ acked: false, rand: 2 });
    try {
      assert.equal(page.elements['ack-overlay'].hidden, false);
      assert.equal(page.elements['self-nick'].hidden, true);
      page.clickAck();
      await delay(80);
      assert.equal(page.storage.getItem('ephemeral_ack_v1'), '1');
      assert.equal(page.elements['ack-overlay'].hidden, true);
      assert.equal(page.elements['self-nick'].hidden, false);
      const shown = page.elements['self-nick'].textContent;
      assert.match(shown, /^你是 /);
      const nick = shown.replace(/^你是 /, '');
      assert.ok(NICK_POOL.includes(nick), `自动昵称应来自词表，实际 ${nick}`);
      assert.equal(nick, '令狐冲');
      assert.equal(page.location.hash, '');
      assert.equal(page.elements.input.focused, true);
      assert.equal(page.storage._data.nick, undefined);
      assert.deepEqual(Object.keys(page.storage._data), ['ephemeral_ack_v1']);
    } finally {
      page.unload();
    }
  });

  it('回访确认标记已在时不再手输，直接自动分配并进房', async () => {
    const page = bootPage({ acked: true, rand: 0 });
    try {
      await delay(80);
      assert.equal(page.elements['ack-overlay'].hidden, true);
      assert.equal(page.elements['self-nick'].textContent, '你是 郭靖');
      assert.equal(page.elements.input.focused, true);
    } finally {
      page.unload();
    }
  });

  it('有效 #nick= 优先于自动分配，清洗后直达进房，不改写 hash', async () => {
    const page = bootPage({ acked: true, hash: '#nick=' + encodeURIComponent('旁听者'), rand: 0 });
    try {
      await delay(80);
      assert.equal(page.elements['self-nick'].textContent, '你是 旁听者');
      assert.equal(page.location.hash, '#nick=' + encodeURIComponent('旁听者'));
      assert.equal(page.elements['ack-overlay'].hidden, true);
    } finally {
      page.unload();
    }
  });

  it('空的或无效的 #nick= 改为自动分配', async () => {
    const empty = bootPage({ acked: true, hash: '#nick=', rand: 1 });
    const invalid = bootPage({ acked: true, hash: '#nick=%20%20', rand: 1 });
    try {
      await delay(80);
      assert.equal(empty.elements['self-nick'].textContent, '你是 黄蓉');
      assert.equal(invalid.elements['self-nick'].textContent, '你是 黄蓉');
    } finally {
      empty.unload();
      invalid.unload();
    }
  });

  it('#role=view 同样免手输，并进入仅查看', async () => {
    const page = bootPage({ acked: true, hash: '#role=view', rand: 4 });
    try {
      await delay(80);
      assert.equal(page.elements['self-nick'].textContent, '你是 杨过');
      assert.equal(page.elements['mode-text'].textContent, '仅查看模式');
      assert.equal(page.elements['input-row'].hidden, true);
    } finally {
      page.unload();
    }
  });

  it('复制链接使用当前房间地址，不附带自动昵称', async () => {
    const page = bootPage({ acked: true, rand: 0 });
    try {
      await delay(80);
      page.elements['copy-link-btn'].click();
      await delay(20);
      assert.equal(page.copied.length, 1);
      assert.equal(page.copied[0], 'http://127.0.0.1:3000/');
      assert.ok(!page.copied[0].includes('郭靖'));
      assert.ok(!page.copied[0].includes('nick='));
    } finally {
      page.unload();
    }
  });

  it('刷新后消息为空且不再手输：新页面重新自动分配，本地仍只有确认标记', async () => {
    const storage = createStorage({ ephemeral_ack_v1: '1' });
    const first = bootPage({ acked: true, storage, rand: 0 });
    try {
      await delay(80);
      await first.typeAndSend('刷新前的一句话');
      assert.ok(first.elements['message-list'].children.length > 0, '发送后应有消息');
      assert.equal(first.sent[0].nick, '郭靖');
    } finally {
      first.unload();
    }

    const refreshed = bootPage({ acked: true, storage, rand: 5 });
    try {
      await delay(80);
      assert.equal(refreshed.elements['message-list'].children.length, 0, '刷新后消息应为空');
      assert.equal(refreshed.elements['empty-state'].hidden, false);
      assert.equal(refreshed.elements['ack-overlay'].hidden, true);
      assert.equal(refreshed.elements['self-nick'].textContent, '你是 张无忌');
      assert.equal(storage.getItem('ephemeral_ack_v1'), '1');
      assert.deepEqual(Object.keys(storage._data), ['ephemeral_ack_v1']);
      assert.equal(refreshed.location.hash, '');
    } finally {
      refreshed.unload();
    }
  });
});
