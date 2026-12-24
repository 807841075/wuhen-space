'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const embedded = require('../embedded-assets');

describe('内嵌页面与磁盘文件一致', () => {
  it('首页、样式和脚本与 public/ 相同', () => {
    assert.equal(embedded['/index.html'], fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8'));
    assert.equal(embedded['/style.css'], fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8'));
    assert.equal(embedded['/app.js'], fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8'));
  });

  it('作为请求处理函数加载时，首页可以直接返回', async () => {
    const handler = require('../server.js');
    assert.equal(typeof handler, 'function');
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      const body = await res.text();
      assert.equal(res.status, 200);
      assert.match(body, /无痕空间/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
