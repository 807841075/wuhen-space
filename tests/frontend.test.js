'use strict';

/**
 * 前端启动与进房行为：用最小 DOM 桩加载 public/app.js。
 * 覆盖：打开即进房、自动昵称来自词表、#nick= 直达、刷新后消息为空且不手输。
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

  elements['nick-panel'].hidden = true;
  elements['nick-rename-error'].hidden = true;
  elements['self-nick'].hidden = true;
  elements['empty-state'].hidden = false;
  elements['copy-link-btn'].hidden = false;
  elements['copy-link-btn'].textContent = '复制';
  elements['input-row'].hidden = false;
  elements['banner'].hidden = true;
  elements['banner-retry'].hidden = true;
  elements['composer-hint'].hidden = true;
  elements['presence-text'].textContent = '在线 0 人';
  elements['mode-text'].textContent = '无痕中';
  elements['empty-copy'].textContent =
    '还没有人说话。消息大约 60 秒后消散。把顶栏的房间地址发给对方，就可以在这里见面。';

  const body = createEl('body');
  const docListeners = {};
  const winListeners = {};
  const storage = opts.storage || createStorage();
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
  let presenceCount = typeof opts.presenceCount === 'number' ? opts.presenceCount : 1;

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
      presence.forEach((fn) => fn({ data: JSON.stringify({ count: presenceCount }) }));
    }, 0);
  }

  async function fetchImpl(url, init) {
    if (String(url).includes('/api/send')) {
      const payload = JSON.parse(init.body);
      sent.push(payload);
      if (typeof opts.onSend === 'function') {
        const custom = opts.onSend(payload, sent.length);
        if (custom) return custom;
      }
      return {
        ok: true,
        json: async () => ({ ok: true, ts: Date.now(), ttl: 60, truncated: false }),
      };
    }
    if (String(url).includes('/api/presence')) {
      return { ok: true, json: async () => ({ count: presenceCount }) };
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
    setPresenceCount(count) {
      presenceCount = count;
    },
    async typeAndSend(text) {
      elements.input.value = text;
      elements['send-btn'].click();
      await delay(20);
    },
    emitExpire(msgId) {
      const es = streams[streams.length - 1];
      if (!es) return;
      const list = es.listeners.expire || [];
      list.forEach((fn) => fn({ data: JSON.stringify({ msgIds: [msgId] }) }));
    },
    emitPresence(count) {
      presenceCount = count;
      const es = streams[streams.length - 1];
      if (!es) return;
      const list = es.listeners.presence || [];
      list.forEach((fn) => fn({ data: JSON.stringify({ count }) }));
    },
    hidePage() {
      document.visibilityState = 'hidden';
      (docListeners.visibilitychange || []).forEach((fn) => fn({}));
    },
    showPage() {
      document.visibilityState = 'visible';
      (docListeners.visibilitychange || []).forEach((fn) => fn({}));
    },
    unload() {
      (winListeners.pagehide || []).forEach((fn) => fn({}));
    },
  };
}

describe('前端进房：自动昵称 / #nick= / 刷新', () => {
  it('页面不再包含手输昵称遮罩，也不再有进门确认', () => {
    assert.ok(!htmlSrc.includes('nick-overlay'));
    assert.ok(!htmlSrc.includes('nick-input'));
    assert.ok(!htmlSrc.includes('给自己起个临时昵称'));
    assert.ok(!htmlSrc.includes('ack-overlay'));
    assert.ok(!htmlSrc.includes('我已知悉'));
    assert.ok(!appSrc.includes('nick-overlay'));
    assert.ok(!appSrc.includes('ephemeral_ack_v1'));
    assert.ok(!appSrc.includes('localStorage'));
  });

  it('打开页面直接进房，自动昵称来自词表，顶栏显示「你是 …」，输入框获得焦点', async () => {
    const page = bootPage({ rand: 2 });
    try {
      await delay(80);
      assert.equal(page.elements['self-nick'].hidden, false);
      const shown = page.elements['self-nick'].textContent;
      assert.match(shown, /^你是 /);
      const nick = shown.replace(/^你是 /, '');
      assert.ok(NICK_POOL.includes(nick), `自动昵称应来自词表，实际 ${nick}`);
      assert.equal(nick, '令狐冲');
      assert.equal(page.location.hash, '');
      assert.equal(page.elements.input.focused, true);
      assert.equal(page.elements['room-url'].textContent, 'http://127.0.0.1:3000/');
      assert.deepEqual(Object.keys(page.storage._data), []);
    } finally {
      page.unload();
    }
  });

  it('有效 #nick= 优先于自动分配，清洗后直达进房，不改写 hash', async () => {
    const page = bootPage({ hash: '#nick=' + encodeURIComponent('旁听者'), rand: 0 });
    try {
      await delay(80);
      assert.equal(page.elements['self-nick'].textContent, '你是 旁听者');
      assert.equal(page.location.hash, '#nick=' + encodeURIComponent('旁听者'));
    } finally {
      page.unload();
    }
  });

  it('空的或无效的 #nick= 改为自动分配', async () => {
    const empty = bootPage({ hash: '#nick=', rand: 1 });
    const invalid = bootPage({ hash: '#nick=%20%20', rand: 1 });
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
    const page = bootPage({ hash: '#role=view', rand: 4 });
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
    const page = bootPage({ rand: 0 });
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

  it('人数变成 2 后，顶栏复制仍然可用', async () => {
    const page = bootPage({ rand: 0 });
    try {
      await delay(80);
      page.emitPresence(2);
      assert.equal(page.elements['presence-text'].textContent, '在线 2 人');
      assert.equal(page.elements['copy-link-btn'].hidden, false);
      page.elements['copy-link-btn'].click();
      await delay(20);
      assert.equal(page.copied[0], 'http://127.0.0.1:3000/');
    } finally {
      page.unload();
    }
  });

  it('刷新后消息为空且不再手输：新页面重新自动分配，本地不写任何存储', async () => {
    const storage = createStorage();
    const first = bootPage({ storage, rand: 0 });
    try {
      await delay(80);
      await first.typeAndSend('刷新前的一句话');
      assert.ok(first.elements['message-list'].children.length > 0, '发送后应有消息');
      assert.equal(first.sent[0].nick, '郭靖');
    } finally {
      first.unload();
    }

    const refreshed = bootPage({ storage, rand: 5 });
    try {
      await delay(80);
      assert.equal(refreshed.elements['message-list'].children.length, 0, '刷新后消息应为空');
      assert.equal(refreshed.elements['empty-state'].hidden, false);
      assert.equal(refreshed.elements['self-nick'].textContent, '你是 张无忌');
      assert.deepEqual(Object.keys(storage._data), []);
      assert.equal(refreshed.location.hash, '');
    } finally {
      refreshed.unload();
    }
  });
});

describe('体验优化：消散空状态 / 限流 / 换称呼 / 切走', () => {
  it('从未发言时保持邀请文案，顶栏有房间地址和复制', async () => {
    const page = bootPage({ rand: 0 });
    try {
      await delay(80);
      assert.equal(page.elements['empty-state'].hidden, false);
      assert.equal(
        page.elements['empty-copy'].textContent,
        '还没有人说话。消息大约 60 秒后消散。把顶栏的房间地址发给对方，就可以在这里见面。'
      );
      assert.equal(page.elements['copy-link-btn'].hidden, false);
      assert.equal(page.elements['room-url'].textContent, 'http://127.0.0.1:3000/');
    } finally {
      page.unload();
    }
  });

  it('本轮消息全部消散后，空状态改为还可以继续说', async () => {
    const page = bootPage({ rand: 0 });
    try {
      await delay(80);
      await page.typeAndSend('先说一句');
      assert.ok(page.sent[0] && page.sent[0].msgId);
      page.emitExpire(page.sent[0].msgId);
      await delay(3200);
      assert.equal(page.elements['message-list'].children.length, 0);
      assert.equal(page.elements['empty-state'].hidden, false);
      assert.equal(page.elements['empty-copy'].textContent, '刚才的消息已消散，还可以继续说');
    } finally {
      page.unload();
    }
  });

  it('切走标签页不清空未消散消息，回来后仍在', async () => {
    const page = bootPage({ rand: 0 });
    try {
      await delay(80);
      await page.typeAndSend('切走前的一句');
      assert.ok(page.elements['message-list'].children.length > 0);
      page.hidePage();
      await delay(30);
      assert.ok(page.elements['message-list'].children.length > 0, '切走后消息应仍在');
      page.showPage();
      await delay(30);
      assert.ok(page.elements['message-list'].children.length > 0, '回来后消息应仍在');
      const bubble = page.elements['message-list'].children[0];
      const textEl = bubble.children[1].children[1];
      assert.equal(textEl.textContent, '切走前的一句');
    } finally {
      page.unload();
    }
  });

  it('断线时人数不停留在旧数字', async () => {
    const page = bootPage({ rand: 0, presenceCount: 2 });
    try {
      await delay(80);
      assert.equal(page.elements['presence-text'].textContent, '在线 2 人');
      page.setPresenceCount(1);
      page.hidePage();
      await delay(40);
      assert.equal(page.elements['presence-text'].textContent, '在线 1 人');
    } finally {
      page.unload();
    }
  });

  it('连发被限流时提示稍等半秒，未发出的草稿留在输入框', async () => {
    const page = bootPage({ rand: 0 });
    try {
      await delay(80);
      await page.typeAndSend('第一条');
      page.elements.input.value = '第二条草稿';
      page.elements['send-btn'].click();
      await delay(20);
      assert.equal(page.sent.length, 1, '限流时第二条不应发出');
      assert.equal(page.elements.input.value, '第二条草稿');
      assert.equal(page.elements['composer-hint'].hidden, false);
      assert.equal(page.elements['composer-hint'].textContent, '发送太快，稍等半秒再发');
    } finally {
      page.unload();
    }
  });

  it('服务端 4002 时草稿回到输入框，提示同样完整', async () => {
    const page = bootPage({
      rand: 0,
      onSend(payload, count) {
        if (count === 1) return null;
        return {
          ok: true,
          json: async () => ({ ok: false, code: 4002, message: '发送太快了，慢一点' }),
        };
      },
    });
    try {
      await delay(80);
      await page.typeAndSend('先发出去');
      await delay(520);
      await page.typeAndSend('被服务端限流的草稿');
      assert.equal(page.elements.input.value, '被服务端限流的草稿');
      assert.equal(page.elements['composer-hint'].textContent, '发送太快，稍等半秒再发');
    } finally {
      page.unload();
    }
  });

  it('点顶栏可换一个金庸名字，或保存临时称呼；空名字不能保存；只改内存', async () => {
    const page = bootPage({ rand: 0 });
    try {
      await delay(80);
      assert.equal(page.elements['self-nick'].textContent, '你是 郭靖');
      page.elements['self-nick'].click();
      assert.equal(page.elements['nick-panel'].hidden, false);
      assert.equal(page.elements['nick-rename-input'].value, '郭靖');

      page.elements['nick-rename-input'].value = '   ';
      page.elements['nick-save-btn'].click();
      assert.equal(page.elements['nick-panel'].hidden, false);
      assert.equal(page.elements['nick-rename-error'].hidden, false);
      assert.equal(page.elements['self-nick'].textContent, '你是 郭靖');

      page.elements['nick-reroll-btn'].click();
      const afterReroll = page.elements['self-nick'].textContent.replace(/^你是 /, '');
      assert.ok(NICK_POOL.includes(afterReroll), `换一个应仍来自词表，实际 ${afterReroll}`);
      assert.notEqual(afterReroll, '郭靖');

      page.elements['nick-rename-input'].value = '夜航船';
      page.elements['nick-save-btn'].click();
      assert.equal(page.elements['nick-panel'].hidden, true);
      assert.equal(page.elements['self-nick'].textContent, '你是 夜航船');
      assert.equal(page.location.hash, '');
      assert.deepEqual(Object.keys(page.storage._data), []);
    } finally {
      page.unload();
    }
  });

  it('换称呼后，已发出且尚未消散的消息保持原昵称', async () => {
    const page = bootPage({ rand: 0 });
    try {
      await delay(80);
      await page.typeAndSend('旧名字发出的话');
      const bubble = page.elements['message-list'].children[0];
      const nickEl = bubble.children[1].children[0].children[0];
      assert.equal(nickEl.textContent, '郭靖');

      page.elements['self-nick'].click();
      page.elements['nick-rename-input'].value = '黄蓉';
      page.elements['nick-save-btn'].click();
      assert.equal(page.elements['self-nick'].textContent, '你是 黄蓉');
      assert.equal(nickEl.textContent, '郭靖');

      await delay(520);
      await page.typeAndSend('新名字发出的话');
      assert.equal(page.sent[1].nick, '黄蓉');
    } finally {
      page.unload();
    }
  });
});
