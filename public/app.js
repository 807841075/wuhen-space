(function () {
  'use strict';

  /* ================================================================
   * 常量
   * ================================================================ */

  const DEFAULT_TTL = 60;
  const MAX_LEN = 500;
  const MAX_NICK_LEN = 12;
  const RATE_LIMIT_MS = 500;
  const RATE_LOCK_MS = 650;
  const MAX_ONLINE = 50;
  const PONG_INTERVAL_MS = 25000;
  const PRESENCE_POLL_MS = 2000;
  const PLACEHOLDER_MS = 3000;
  const NOTICE_MS = 4000;
  const TICK_MS = 500;
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 5000;
  const HINT_MS = 2500;
  const BANNER_FLASH_MS = 4000;
  const RATE_HINT = '发送太快，稍等半秒再发';
  const EMPTY_INVITE =
    '还没有人说话。消息大约 60 秒后消散。把顶栏的房间地址发给对方，就可以在这里见面。';
  const EMPTY_DISSOLVED = '刚才的消息已消散，还可以继续说';
  const EMPTY_KICKER_INVITE = '房间还很安静';
  const EMPTY_KICKER_DISSOLVED = '这一轮已经散了';

  const AVATAR_COLORS = [
    '#6f675e',
    '#7a6a5c',
    '#5f6b5a',
    '#6a6254',
    '#5c5852',
    '#6d5f58',
    '#58625c',
    '#74685c',
  ];

  // 常见、无攻击性的金庸小说人物名；均不超过 12 字。仅用于本次页面内存中的自动昵称。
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

  /* ================================================================
   * 运行时状态（全部只在 JS 内存里，刷新即空）
   * ================================================================ */

  const state = {
    userId: '',
    nick: '',
    avatar: '',
    readonly: false,
    presetNick: '',
    nickFromHash: false,
    onlineCount: 0,
    /** 人数是否来自当前仍有效的连接或刚拉到的 presence */
    presenceKnown: false,
    connected: false,
    everConnected: false,
    reconnectAttempt: 0,
    reconnectTimer: null,
    es: null,
    /** 主动断开（切走页面 / 退出）后抑制自动重连 */
    suppressReconnect: false,
    pageVisible: true,
    lastSendAt: 0,
    sendLocked: false,
    started: false,
    /** 本轮是否出现过消息；消散后用于切换空状态文案 */
    roundHadMessages: false,
    /** invite：从未发言；dissolved：本轮消息已全部消散 */
    emptyKind: 'invite',
    /** 换称呼后的静默重连，不提示「不会补回」 */
    silentReconnect: false,
    hintTimer: null,
    stickyHintText: '',
    bannerTimer: null,
    pongTimer: null,
    tickTimer: null,
    lockTimer: null,
    presencePollTimer: null,
  };

  /** msgId -> 消息记录（含 DOM 引用），仅内存。 */
  const messages = new Map();

  /** 占位/系统提示的临时定时器，清空消息区时一并清理。 */
  const transientTimers = new Set();

  const dom = {};

  /* ================================================================
   * 工具函数
   * ================================================================ */

  function $(id) {
    return document.getElementById(id);
  }

  function randomId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch (err) {
      return null;
    }
  }

  function firstChar(nick) {
    const chars = Array.from(String(nick || '').trim());
    return chars.length > 0 ? chars[0] : '匿';
  }

  function sanitizeNick(value) {
    const cleaned = String(value || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim();
    return Array.from(cleaned).slice(0, MAX_NICK_LEN).join('');
  }

  function pickAutoNick() {
    const max = NICK_POOL.length;
    let idx = 0;
    try {
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        const buf = new Uint32Array(1);
        window.crypto.getRandomValues(buf);
        idx = buf[0] % max;
      } else {
        idx = Math.floor(Math.random() * max);
      }
    } catch (err) {
      idx = Math.floor(Math.random() * max);
    }
    return NICK_POOL[idx];
  }

  function currentRoomUrl() {
    try {
      const loc = window.location;
      // 只展示/复制当前房间地址。自动昵称从不写入 URL；有效 #nick= / #role=view 仍保留。
      return String(loc.origin || '') + String(loc.pathname || '/') + String(loc.search || '') + String(loc.hash || '');
    } catch (err) {
      return '';
    }
  }

  function colorForNick(nick) {
    const chars = Array.from(String(nick || ''));
    let hash = 0;
    for (let i = 0; i < chars.length; i += 1) {
      hash = (hash * 31 + chars[i].codePointAt(0)) % 1000003;
    }
    return AVATAR_COLORS[hash % AVATAR_COLORS.length];
  }

  /* ================================================================
   * 提示 / 横幅 / 顶栏
   * ================================================================ */

  function showHint(text, ms) {
    if (state.hintTimer) {
      clearTimeout(state.hintTimer);
      state.hintTimer = null;
    }
    dom.composerHint.textContent = text;
    dom.composerHint.hidden = false;
    const delay = typeof ms === 'number' ? ms : HINT_MS;
    state.hintTimer = setTimeout(function () {
      state.hintTimer = null;
      dom.composerHint.textContent = state.stickyHintText;
      dom.composerHint.hidden = state.stickyHintText === '';
    }, delay);
  }

  function setStickyHint(text) {
    state.stickyHintText = text || '';
    if (state.hintTimer) return; // 临时提示显示中，结束后自动回落到 sticky
    dom.composerHint.textContent = state.stickyHintText;
    dom.composerHint.hidden = state.stickyHintText === '';
  }

  function showBanner(text, ms, withRetry, isInfo) {
    if (state.bannerTimer) {
      clearTimeout(state.bannerTimer);
      state.bannerTimer = null;
    }
    dom.bannerText.textContent = text;
    dom.bannerRetry.hidden = !withRetry;
    dom.banner.classList.toggle('is-info', isInfo === true);
    dom.banner.hidden = false;
    if (typeof ms === 'number' && ms > 0) {
      state.bannerTimer = setTimeout(function () {
        state.bannerTimer = null;
        hideBanner();
      }, ms);
    }
  }

  function hideBanner() {
    dom.banner.hidden = true;
    dom.bannerText.textContent = '';
    dom.bannerRetry.hidden = true;
  }

  function setConnDot(status) {
    dom.connDot.classList.remove('live', 'connecting', 'offline');
    dom.connDot.classList.add(status);
  }

  function updatePresenceText() {
    if (!dom.presenceText) return;
    if (!state.presenceKnown) {
      dom.presenceText.textContent = '在线 — 人';
      return;
    }
    dom.presenceText.textContent = '在线 ' + state.onlineCount + ' 人';
  }

  function updateRoomUrl() {
    if (!dom.roomUrl) return;
    const url = currentRoomUrl();
    dom.roomUrl.textContent = url;
    if (typeof dom.roomUrl.setAttribute === 'function') {
      dom.roomUrl.setAttribute('title', url);
    }
  }

  function updateSelfNick() {
    if (!dom.selfNick) return;
    if (state.nick) {
      dom.selfNick.textContent = '你是 ' + state.nick;
      dom.selfNick.hidden = false;
    } else {
      dom.selfNick.textContent = '';
      dom.selfNick.hidden = true;
    }
  }

  function updateEmptyCopy() {
    const dissolved = state.emptyKind === 'dissolved' && state.roundHadMessages;
    if (dom.emptyCopy) {
      dom.emptyCopy.textContent = dissolved ? EMPTY_DISSOLVED : EMPTY_INVITE;
    }
    if (dom.emptyKicker) {
      dom.emptyKicker.textContent = dissolved ? EMPTY_KICKER_DISSOLVED : EMPTY_KICKER_INVITE;
    }
  }

  function updateCopyLinkUi() {
    if (!dom.copyLinkBtn) return;
    // 顶栏复制始终可用，不因人数变成 2 而藏掉
    dom.copyLinkBtn.hidden = false;
  }

  /* ================================================================
   * 消息渲染
   * ================================================================ */

  function updateEmptyState() {
    const empty = dom.messageList.children.length === 0;
    if (empty && state.roundHadMessages) {
      state.emptyKind = 'dissolved';
    }
    dom.emptyState.hidden = !empty;
    if (empty) updateEmptyCopy();
    updateCopyLinkUi();
  }

  function updateCountdown(rec, now) {
    if (!rec.el) return;
    const total = Math.max(1, rec.ttl * 1000);
    const remain = Math.max(0, rec.ts + total - now);
    const ratio = Math.max(0, Math.min(1, remain / total));
    if (rec.barEl) rec.barEl.style.transform = 'scaleX(' + ratio.toFixed(3) + ')';
    if (rec.timeEl) rec.timeEl.textContent = Math.ceil(remain / 1000) + 's';
    if (rec.el.style && typeof rec.el.style.setProperty === 'function') {
      rec.el.style.setProperty('--life', ratio.toFixed(3));
    }
    rec.el.classList.toggle('settling', remain <= 20000 && remain > 10000);
    rec.el.classList.toggle('urgent', remain <= 10000);
  }

  /**
   * 渲染一条消息（乐观渲染与服务端广播共用）。
   * @param {{msgId:string,userId:string,nick:string,avatar:string,text:string,ts:number,ttl:number,status:string}} input
   */
  function addMessage(input) {
    const rec = {
      msgId: input.msgId,
      userId: input.userId || '',
      nick: input.nick || '匿名',
      avatar: input.avatar || firstChar(input.nick),
      text: input.text || '',
      ts: input.ts || Date.now(),
      ttl: input.ttl || DEFAULT_TTL,
      status: input.status || 'sent',
      el: null,
      nickEl: null,
      textEl: null,
      timeEl: null,
      barEl: null,
      avatarEl: null,
    };

    const li = document.createElement('li');
    li.className = 'msg';
    li.dataset.msgId = rec.msgId;
    if (rec.status === 'pending') li.classList.add('pending');
    if (rec.status === 'failed') li.classList.add('failed');
    if (rec.userId && rec.userId === state.userId) li.classList.add('mine');

    const avatarEl = document.createElement('div');
    avatarEl.className = 'avatar';
    avatarEl.style.background = colorForNick(rec.nick);
    avatarEl.textContent = rec.avatar;

    const body = document.createElement('div');
    body.className = 'msg-body';

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const nickEl = document.createElement('span');
    nickEl.className = 'msg-nick';
    nickEl.textContent = rec.nick;
    const timeEl = document.createElement('span');
    timeEl.className = 'msg-time';
    timeEl.textContent = rec.ttl + 's';
    meta.appendChild(nickEl);
    meta.appendChild(timeEl);

    const textEl = document.createElement('div');
    textEl.className = 'msg-text';
    textEl.textContent = rec.text;

    const countEl = document.createElement('div');
    countEl.className = 'countdown';
    const barEl = document.createElement('i');
    barEl.className = 'countdown-bar';
    countEl.appendChild(barEl);

    body.appendChild(meta);
    body.appendChild(textEl);
    body.appendChild(countEl);

    li.appendChild(avatarEl);
    li.appendChild(body);

    li.addEventListener('click', function () {
      onMessageClick(rec.msgId);
    });

    rec.el = li;
    rec.avatarEl = avatarEl;
    rec.nickEl = nickEl;
    rec.textEl = textEl;
    rec.timeEl = timeEl;
    rec.barEl = barEl;

    messages.set(rec.msgId, rec);
    dom.messageList.appendChild(li);
    state.roundHadMessages = true;
    state.emptyKind = 'invite';
    updateCountdown(rec, Date.now());
    updateEmptyState();
    scrollToBottom();
    return rec;
  }

  function scrollToBottom() {
    try {
      dom.messageArea.scrollTop = dom.messageArea.scrollHeight;
    } catch (err) {
      /* 忽略 */
    }
  }

  /** 消息消散：移除消息并显示 3 秒「消息已消散」占位（本地到期与服务端 expire 事件共用，幂等）。 */
  function dissolveMessage(msgId) {
    const rec = messages.get(msgId);
    if (!rec) return;
    messages.delete(msgId);
    const li = rec.el;
    if (li && li.parentNode) {
      const ph = document.createElement('li');
      ph.className = 'msg-placeholder';
      ph.textContent = '消息已消散';
      li.parentNode.replaceChild(ph, li);
      const timer = setTimeout(function () {
        transientTimers.delete(timer);
        if (ph.parentNode) ph.parentNode.removeChild(ph);
        updateEmptyState();
      }, PLACEHOLDER_MS);
      transientTimers.add(timer);
    }
    updateEmptyState();
  }

  function addSystemNotice(text) {
    if (!text) return;
    const li = document.createElement('li');
    li.className = 'system-notice';
    li.textContent = String(text);
    dom.messageList.appendChild(li);
    updateEmptyState();
    scrollToBottom();
    const timer = setTimeout(function () {
      transientTimers.delete(timer);
      if (li.parentNode) li.parentNode.removeChild(li);
      updateEmptyState();
    }, NOTICE_MS);
    transientTimers.add(timer);
  }

  /** 清空消息区（内存 + DOM + 占位定时器）。 */
  function clearMessages() {
    messages.clear();
    transientTimers.forEach(function (t) {
      clearTimeout(t);
    });
    transientTimers.clear();
    dom.messageList.innerHTML = '';
    // 刷新/关闭才清空；切走再回来不走这里
    state.roundHadMessages = false;
    state.emptyKind = 'invite';
    updateEmptyState();
  }

  function tick() {
    const now = Date.now();
    const ids = Array.from(messages.keys());
    for (let i = 0; i < ids.length; i += 1) {
      const rec = messages.get(ids[i]);
      if (!rec) continue;
      const remain = rec.ts + rec.ttl * 1000 - now;
      if (remain <= 0) {
        dissolveMessage(rec.msgId);
      } else {
        updateCountdown(rec, now);
      }
    }
  }

  /* ================================================================
   * 发送
   * ================================================================ */

  function updateSendReady() {
    if (!dom.sendBtn || !dom.input) return;
    const ready = !dom.sendBtn.disabled && String(dom.input.value || '').trim() !== '';
    dom.sendBtn.classList.toggle('is-ready', ready);
    if (dom.inputRow) dom.inputRow.classList.toggle('is-ready', ready);
  }

  function refreshComposerState() {
    const crowded = state.onlineCount > MAX_ONLINE;
    const blocked = state.readonly || crowded;
    dom.inputRow.hidden = state.readonly;
    dom.input.disabled = blocked || state.sendLocked;
    dom.sendBtn.disabled = blocked || state.sendLocked;
    updateSendReady();
    if (crowded && !state.readonly) {
      setStickyHint('当前人多，已暂停发送');
    } else {
      setStickyHint('');
    }
  }

  function lockInputBriefly(text) {
    showHint(text, RATE_LOCK_MS + 400);
    state.sendLocked = true;
    refreshComposerState();
    if (state.lockTimer) clearTimeout(state.lockTimer);
    state.lockTimer = setTimeout(function () {
      state.lockTimer = null;
      state.sendLocked = false;
      refreshComposerState();
      if (!state.readonly && !dom.input.disabled) {
        try {
          dom.input.focus();
        } catch (err) {
          /* 忽略 */
        }
      }
    }, RATE_LOCK_MS);
  }

  function markSent(msgId, data) {
    const rec = messages.get(msgId);
    if (!rec) return;
    rec.status = 'sent';
    if (data && typeof data.ts === 'number') rec.ts = data.ts;
    if (data && typeof data.ttl === 'number') rec.ttl = data.ttl;
    if (rec.el) {
      rec.el.classList.remove('pending', 'failed');
    }
    updateCountdown(rec, Date.now());
  }

  function markFailed(msgId) {
    const rec = messages.get(msgId);
    if (!rec) return;
    rec.status = 'failed';
    if (rec.el) {
      rec.el.classList.remove('pending');
      rec.el.classList.add('failed');
      rec.el.title = '发送失败，点击重发';
    }
  }

  /** 限流未发出：撤掉乐观气泡，把草稿放回输入框。 */
  function restoreUnsentDraft(rec) {
    if (!rec) return;
    messages.delete(rec.msgId);
    if (rec.el && rec.el.parentNode) {
      rec.el.parentNode.removeChild(rec.el);
    }
    rec.el = null;
    if (!dom.input.value) {
      dom.input.value = rec.text || '';
      autoGrow();
    }
    updateEmptyState();
  }

  function onMessageClick(msgId) {
    const rec = messages.get(msgId);
    if (!rec || rec.status !== 'failed') return;
    if (state.readonly) return;
    rec.status = 'pending';
    if (rec.el) {
      rec.el.classList.remove('failed');
      rec.el.classList.add('pending');
      rec.el.removeAttribute('title');
    }
    deliver(rec);
  }

  /**
   * 提交一条消息到中继。同一 msgId 重发时服务端幂等去重，不会产生重复消息。
   * @param {{msgId:string,text:string,ttl:number}} rec
   */
  function deliver(rec) {
    const payload = {
      msgId: rec.msgId,
      text: rec.text,
      ttl: rec.ttl,
      nick: state.nick,
      avatar: state.avatar,
      userId: state.userId,
      readonly: state.readonly,
    };

    return fetch('/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (data) {
            if (res.ok && data && data.ok) {
              markSent(rec.msgId, data);
              if (data.truncated) showHint('已截断到 500 字');
              return;
            }
            const code = data && data.code;
            if (code === 4002) {
              restoreUnsentDraft(rec);
              lockInputBriefly(RATE_HINT);
            } else if (code === 4003) {
              markFailed(rec.msgId);
              showHint('当前为仅查看模式，无发言权限');
            } else if (code === 4001) {
              markFailed(rec.msgId);
              showHint('内容为空或过长，未发送');
            } else {
              markFailed(rec.msgId);
              showHint('发送失败，点击消息可重发');
            }
          });
      })
      .catch(function () {
        markFailed(rec.msgId);
        showHint('发送失败，点击消息可重发');
      });
  }

  function sendMessage() {
    if (state.readonly) return;
    if (state.sendLocked) {
      showHint(RATE_HINT);
      return;
    }
    if (state.onlineCount > MAX_ONLINE) {
      showHint('当前人多，已暂停发送');
      return;
    }

    const raw = dom.input.value;
    const trimmed = raw.trim();
    if (!trimmed) {
      showHint('不能发送空白消息，说点什么吧');
      return;
    }

    const now = Date.now();
    if (now - state.lastSendAt < RATE_LIMIT_MS) {
      lockInputBriefly(RATE_HINT);
      return;
    }

    let text = trimmed;
    let truncated = false;
    const chars = Array.from(text);
    if (chars.length > MAX_LEN) {
      text = chars.slice(0, MAX_LEN).join('');
      truncated = true;
    }

    state.lastSendAt = now;
    dom.input.value = '';
    autoGrow();
    if (!state.stickyHintText) {
      if (state.hintTimer) {
        clearTimeout(state.hintTimer);
        state.hintTimer = null;
      }
      dom.composerHint.textContent = '';
      dom.composerHint.hidden = true;
    }

    const rec = addMessage({
      msgId: randomId(),
      userId: state.userId,
      nick: state.nick,
      avatar: state.avatar,
      text: text,
      ts: now,
      ttl: DEFAULT_TTL,
      status: 'pending',
    });

    if (truncated) showHint('已截断到 500 字');
    deliver(rec);
  }

  function autoGrow() {
    const el = dom.input;
    try {
      el.style.height = 'auto';
      el.style.overflowY = 'hidden';
      const next = Math.min(el.scrollHeight, 120);
      el.style.height = Math.max(46, next) + 'px';
      // 未到上限时不出现滚动条，避免右侧露出系统上下箭头
      el.style.overflowY = el.scrollHeight > 120 ? 'auto' : 'hidden';
      updateSendReady();
    } catch (err) {
      /* 忽略 */
    }
  }

  /* ================================================================
   * SSE 事件处理
   * ================================================================ */

  function handleServerMessage(msg) {
    if (!msg || typeof msg.msgId !== 'string') return;
    const existing = messages.get(msg.msgId);
    if (existing) {
      // 自己的乐观消息：用服务端权威 ts/ttl 校准倒计时，不重复渲染
      existing.ts = typeof msg.ts === 'number' ? msg.ts : existing.ts;
      existing.ttl = typeof msg.ttl === 'number' ? msg.ttl : existing.ttl;
      existing.nick = msg.nick || existing.nick;
      existing.text = typeof msg.text === 'string' ? msg.text : existing.text;
      existing.status = 'sent';
      if (existing.el) {
        existing.el.classList.remove('pending', 'failed');
        existing.el.removeAttribute('title');
        if (existing.nickEl) existing.nickEl.textContent = existing.nick;
        if (existing.textEl) existing.textEl.textContent = existing.text;
        if (typeof msg.userId === 'string' && msg.userId === state.userId) {
          existing.el.classList.add('mine');
        }
      }
      updateCountdown(existing, Date.now());
      return;
    }
    addMessage({
      msgId: msg.msgId,
      userId: msg.userId,
      nick: msg.nick,
      avatar: msg.avatar,
      text: msg.text,
      ts: msg.ts,
      ttl: msg.ttl,
      status: 'sent',
    });
  }

  function handleExpire(data) {
    if (!data || !Array.isArray(data.msgIds)) return;
    for (let i = 0; i < data.msgIds.length; i += 1) {
      dissolveMessage(String(data.msgIds[i]));
    }
  }

  function handlePresence(count) {
    if (typeof count !== 'number' || !isFinite(count)) return;
    state.onlineCount = Math.max(0, Math.floor(count));
    state.presenceKnown = true;
    updatePresenceText();
    refreshComposerState();
    updateCopyLinkUi();
  }

  function markPresenceUnknown() {
    state.presenceKnown = false;
    updatePresenceText();
  }

  function refreshPresenceFromServer() {
    return fetch('/api/presence', { cache: 'no-store' })
      .then(function (res) {
        return res.json().catch(function () {
          return null;
        });
      })
      .then(function (data) {
        if (data && typeof data.count === 'number') handlePresence(data.count);
        else markPresenceUnknown();
      })
      .catch(function () {
        markPresenceUnknown();
      });
  }

  function startPresencePoll() {
    stopPresencePoll();
    refreshPresenceFromServer();
    state.presencePollTimer = setInterval(refreshPresenceFromServer, PRESENCE_POLL_MS);
  }

  function stopPresencePoll() {
    if (state.presencePollTimer) {
      clearInterval(state.presencePollTimer);
      state.presencePollTimer = null;
    }
  }

  function handleNotice(data) {
    if (!data || typeof data.text !== 'string') return;
    addSystemNotice(data.text);
  }

  /* ================================================================
   * 连接管理
   * ================================================================ */

  function connect() {
    if (state.suppressReconnect) return;
    if (!state.pageVisible) return;
    if (state.es) {
      const old = state.es;
      state.es = null;
      try {
        old.close();
      } catch (err) {
        /* 忽略 */
      }
    }
    setConnDot('connecting');

    const url =
      '/api/stream?userId=' +
      encodeURIComponent(state.userId) +
      '&nick=' +
      encodeURIComponent(state.nick);

    let es;
    try {
      es = new EventSource(url);
    } catch (err) {
      scheduleReconnect();
      return;
    }
    state.es = es;

    es.addEventListener('open', function () {
      if (state.es !== es) return;
      onStreamOpen();
    });

    es.addEventListener('message', function (ev) {
      if (state.es !== es) return;
      handleServerMessage(parseJson(ev.data));
    });

    es.addEventListener('expire', function (ev) {
      if (state.es !== es) return;
      handleExpire(parseJson(ev.data));
    });

    es.addEventListener('presence', function (ev) {
      if (state.es !== es) return;
      const data = parseJson(ev.data);
      if (data) handlePresence(data.count);
    });

    es.addEventListener('notice', function (ev) {
      if (state.es !== es) return;
      handleNotice(parseJson(ev.data));
    });

    es.addEventListener('error', function () {
      if (state.es !== es) return;
      onStreamError(es);
    });
  }

  function onStreamOpen() {
    const wasReconnect = state.everConnected;
    state.connected = true;
    state.everConnected = true;
    state.reconnectAttempt = 0;
    setConnDot('live');
    startHeartbeat();
    stopPresencePoll();
    if (wasReconnect) {
      if (state.silentReconnect) {
        state.silentReconnect = false;
        hideBanner();
      } else {
        showBanner('已重连，之前的消息不会补回', BANNER_FLASH_MS, false, true);
      }
    } else {
      hideBanner();
    }
  }

  function onStreamError(es) {
    try {
      es.close();
    } catch (err) {
      /* 忽略 */
    }
    if (state.es === es) state.es = null;
    state.connected = false;
    stopHeartbeat();
    setConnDot('offline');
    markPresenceUnknown();
    startPresencePoll();
    if (state.suppressReconnect) return;
    scheduleReconnect();
  }

  function scheduleReconnect() {
    if (state.suppressReconnect) return;
    state.reconnectAttempt += 1;
    const attempt = state.reconnectAttempt;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * attempt);
    setConnDot('offline');
    showBanner('连接中断，正在重试（第 ' + attempt + ' 次）', 0, true, false);
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(function () {
      state.reconnectTimer = null;
      if (!state.suppressReconnect) connect();
    }, delay);
  }

  function retryNow() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.es) {
      const old = state.es;
      state.es = null;
      try {
        old.close();
      } catch (err) {
        /* 忽略 */
      }
    }
    state.suppressReconnect = false;
    state.reconnectAttempt = 0;
    showBanner('已断开，重连中…', 0, false, false);
    connect();
  }

  function disconnectStream() {
    stopHeartbeat();
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.es) {
      const old = state.es;
      state.es = null;
      try {
        old.close();
      } catch (err) {
        /* 忽略 */
      }
    }
    state.connected = false;
    markPresenceUnknown();
  }

  /* ================================================================
   * 心跳
   * ================================================================ */

  function postPresence(payload, keepalive) {
    if (!state.userId) return;
    const body = Object.assign({ userId: state.userId }, payload || {});
    fetch('/api/pong', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      keepalive: keepalive === true,
    }).catch(function () {
      /* 心跳失败不影响主流程，由 SSE 断线检测兜底 */
    });
  }

  function sendPong() {
    if (!state.pageVisible) {
      postPresence({ away: true });
      return;
    }
    postPresence();
  }

  function startHeartbeat() {
    stopHeartbeat();
    sendPong();
    state.pongTimer = setInterval(sendPong, PONG_INTERVAL_MS);
  }

  function stopHeartbeat() {
    if (state.pongTimer) {
      clearInterval(state.pongTimer);
      state.pongTimer = null;
    }
  }

  /* ================================================================
   * 隐私：页面隐藏 / 退出即清
   * ================================================================ */

  function onHidden() {
    state.pageVisible = false;
    // 切走立刻离席，人数马上减少；不提示离开。消息留在本页内存。
    state.suppressReconnect = true;
    postPresence({ away: true });
    disconnectStream();
    setConnDot('offline');
    startHeartbeat();
    startPresencePoll();
    tick();
  }

  function onVisible() {
    state.pageVisible = true;
    tick();
    if (!state.started) return;
    state.suppressReconnect = false;
    state.reconnectAttempt = 0;
    state.silentReconnect = true;
    connect();
  }

  function shutdown() {
    state.suppressReconnect = true;
    postPresence({ leave: true }, true);
    disconnectStream();
    clearMessages();
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
    stopPresencePoll();
    if (state.lockTimer) {
      clearTimeout(state.lockTimer);
      state.lockTimer = null;
    }
    try {
      dom.input.value = '';
    } catch (err) {
      /* 忽略 */
    }
    state.nick = '';
    state.avatar = '';
    state.userId = '';
    state.nickFromHash = false;
    state.roundHadMessages = false;
    state.emptyKind = 'invite';
    closeNickPanel();
    updateSelfNick();
  }

  /* ================================================================
   * 启动流程：无痕确认 → 分配昵称 → 进房
   * ================================================================ */

  function parseHash() {
    let hash = '';
    try {
      hash = window.location.hash.replace(/^#/, '');
    } catch (err) {
      hash = '';
    }
    if (!hash) return;
    hash.split('&').forEach(function (pair) {
      const idx = pair.indexOf('=');
      const key = idx >= 0 ? pair.slice(0, idx) : pair;
      const value = idx >= 0 ? pair.slice(idx + 1) : '';
      if (key === 'nick') {
        let decoded = value;
        try {
          decoded = decodeURIComponent(value);
        } catch (err) {
          decoded = value;
        }
        state.presetNick = sanitizeNick(decoded);
      } else if (key === 'role' && value === 'view') {
        state.readonly = true;
      }
    });
  }

  function applyModeUi() {
    dom.modeText.textContent = state.readonly ? '仅查看模式' : '无痕中';
    dom.inputRow.hidden = state.readonly;
  }

  function assignNick() {
    if (state.nick) return;
    const preset = sanitizeNick(state.presetNick);
    if (preset) {
      state.nick = preset;
      state.nickFromHash = true;
    } else {
      state.nick = pickAutoNick();
      state.nickFromHash = false;
    }
    state.avatar = firstChar(state.nick);
    updateSelfNick();
  }

  function pickDifferentAutoNick() {
    let next = pickAutoNick();
    if (NICK_POOL.length <= 1) return next;
    let guard = 0;
    while (next === state.nick && guard < 12) {
      next = pickAutoNick();
      guard += 1;
    }
    if (next === state.nick) {
      const idx = NICK_POOL.indexOf(state.nick);
      next = NICK_POOL[(idx + 1 + NICK_POOL.length) % NICK_POOL.length];
    }
    return next;
  }

  function reconnectForNick() {
    if (!state.started || state.suppressReconnect) return;
    state.silentReconnect = true;
    connect();
  }

  function applyNick(raw) {
    const nick = sanitizeNick(raw);
    if (!nick) return false;
    state.nick = nick;
    state.avatar = firstChar(nick);
    state.nickFromHash = false;
    updateSelfNick();
    reconnectForNick();
    return true;
  }

  function setNickRenameError(show) {
    if (!dom.nickRenameError) return;
    dom.nickRenameError.hidden = !show;
  }

  function openNickPanel() {
    if (!dom.nickPanel || !state.nick) return;
    if (dom.nickRenameInput) dom.nickRenameInput.value = state.nick;
    setNickRenameError(false);
    dom.nickPanel.hidden = false;
    setTimeout(function () {
      try {
        if (dom.nickRenameInput) {
          dom.nickRenameInput.focus();
          if (typeof dom.nickRenameInput.select === 'function') dom.nickRenameInput.select();
        }
      } catch (err) {
        /* 忽略 */
      }
    }, 40);
  }

  function closeNickPanel() {
    if (!dom.nickPanel) return;
    dom.nickPanel.hidden = true;
    setNickRenameError(false);
    if (dom.nickRenameInput) dom.nickRenameInput.value = '';
  }

  function saveNickFromPanel() {
    const raw = dom.nickRenameInput ? dom.nickRenameInput.value : '';
    if (!sanitizeNick(raw)) {
      setNickRenameError(true);
      try {
        if (dom.nickRenameInput) dom.nickRenameInput.focus();
      } catch (err) {
        /* 忽略 */
      }
      return;
    }
    applyNick(raw);
    closeNickPanel();
    focusComposer();
  }

  function rerollNickFromPanel() {
    const next = pickDifferentAutoNick();
    if (dom.nickRenameInput) dom.nickRenameInput.value = next;
    setNickRenameError(false);
    applyNick(next);
  }

  function focusComposer() {
    if (state.readonly) return;
    setTimeout(function () {
      try {
        if (!dom.input.disabled) dom.input.focus();
      } catch (err) {
        /* 忽略 */
      }
    }, 60);
  }

  function assignNickAndStart() {
    assignNick();
    startSession();
    focusComposer();
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch (err) {
      /* 忽略 */
    }
    document.body.removeChild(ta);
  }

  function markCopied() {
    if (!dom.copyLinkBtn) return;
    const original = '复制';
    dom.copyLinkBtn.textContent = '已复制';
    setTimeout(function () {
      if (dom.copyLinkBtn) dom.copyLinkBtn.textContent = original;
    }, 1600);
  }

  function copyRoomLink() {
    const url = currentRoomUrl();
    if (!url) return;
    const clipboard = window.navigator && window.navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === 'function') {
      clipboard.writeText(url).then(markCopied).catch(function () {
        fallbackCopy(url);
        markCopied();
      });
      return;
    }
    fallbackCopy(url);
    markCopied();
  }

  function startSession() {
    if (state.started) return;
    state.started = true;
    state.userId = randomId();
    applyModeUi();
    updateSelfNick();
    updateRoomUrl();
    updatePresenceText();
    refreshComposerState();
    updateCopyLinkUi();
    if (!state.tickTimer) {
      state.tickTimer = setInterval(tick, TICK_MS);
    }
    if (state.pageVisible) connect();
    else {
      state.suppressReconnect = true;
      setConnDot('offline');
      startPresencePoll();
    }
  }

  /* ================================================================
   * 初始化
   * ================================================================ */

  function initDom() {
    dom.connDot = $('conn-dot');
    dom.presenceText = $('presence-text');
    dom.selfNick = $('self-nick');
    dom.emptyCopy = $('empty-copy');
    dom.emptyKicker = $('empty-kicker');
    dom.nickPanel = $('nick-panel');
    dom.nickRenameInput = $('nick-rename-input');
    dom.nickRenameError = $('nick-rename-error');
    dom.nickRerollBtn = $('nick-reroll-btn');
    dom.nickSaveBtn = $('nick-save-btn');
    dom.nickCancelBtn = $('nick-cancel-btn');
    dom.modeText = $('mode-text');
    dom.banner = $('banner');
    dom.bannerText = $('banner-text');
    dom.bannerRetry = $('banner-retry');
    dom.messageArea = $('message-area');
    dom.emptyState = $('empty-state');
    dom.copyLinkBtn = $('copy-link-btn');
    dom.roomUrl = $('room-url');
    dom.messageList = $('message-list');
    dom.composer = $('composer');
    dom.inputRow = $('input-row');
    dom.input = $('input');
    dom.sendBtn = $('send-btn');
    dom.composerHint = $('composer-hint');
  }

  function bindEvents() {
    if (dom.copyLinkBtn) {
      dom.copyLinkBtn.addEventListener('click', copyRoomLink);
    }

    if (dom.selfNick) {
      dom.selfNick.addEventListener('click', openNickPanel);
    }
    if (dom.nickRerollBtn) {
      dom.nickRerollBtn.addEventListener('click', rerollNickFromPanel);
    }
    if (dom.nickSaveBtn) {
      dom.nickSaveBtn.addEventListener('click', saveNickFromPanel);
    }
    if (dom.nickCancelBtn) {
      dom.nickCancelBtn.addEventListener('click', function () {
        closeNickPanel();
        focusComposer();
      });
    }
    if (dom.nickRenameInput) {
      dom.nickRenameInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          if (e.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          saveNickFromPanel();
        } else if (e.key === 'Escape') {
          closeNickPanel();
          focusComposer();
        }
      });
      dom.nickRenameInput.addEventListener('input', function () {
        if (sanitizeNick(dom.nickRenameInput.value)) setNickRenameError(false);
      });
    }
    if (dom.nickPanel) {
      dom.nickPanel.addEventListener('click', function (e) {
        if (e.target === dom.nickPanel) {
          closeNickPanel();
          focusComposer();
        }
      });
    }

    dom.sendBtn.addEventListener('click', sendMessage);

    dom.input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        sendMessage();
      }
    });

    dom.input.addEventListener('input', function () {
      autoGrow();
      updateSendReady();
    });

    dom.bannerRetry.addEventListener('click', retryNow);

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') onHidden();
      else onVisible();
    });

    window.addEventListener('pagehide', shutdown);
    window.addEventListener('beforeunload', shutdown);

    // 从 bfcache 恢复时强制重新加载，避免残留任何内存态
    window.addEventListener('pageshow', function (e) {
      if (e.persisted) {
        try {
          window.location.reload();
        } catch (err) {
          /* 忽略 */
        }
      }
    });
  }

  function boot() {
    initDom();
    parseHash();
    bindEvents();
    applyModeUi();
    updateRoomUrl();
    updatePresenceText();
    updateEmptyState();
    refreshComposerState();
    autoGrow();
    state.pageVisible = document.visibilityState !== 'hidden';
    assignNickAndStart();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
