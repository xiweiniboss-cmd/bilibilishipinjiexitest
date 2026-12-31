import { permitted } from './helpers/permit.mjs';
// 分享域名白名单：B站 官方短链备用域名要认，冒充域名要拒。运行：node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { sqliteD1 } from './helpers/d1.mjs';
import worker from '../_worker.js';

async function parse(t, text, method = 'GET') {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ endpoint: String(url), body: init?.body });
    return Response.json({ code: 2000, data: { resources: [{ url: 'https://upos-sz.bilivideo.com/a.mp4' }] } });
  });
  const d1 = sqliteD1();
  t.after(() => d1.db.close());
  const env = { TURNSTILE_DISABLED: '1', PARSE_DB: d1, ...permitted, REDFOX_API_KEY: 'fake' };
  const jobs = [];
  const ctx = { waitUntil(p) { jobs.push(p); } };
  const url = new URL('https://bilibilishipinjiexi.pages.dev/api/parse');
  const init = { method, headers: { 'cf-connecting-ip': '198.51.100.5' } };
  if (method === 'POST') {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify({ text });
  } else url.searchParams.set('url', text);
  const r = await worker.fetch(new Request(url, init), env, ctx);
  while (jobs.length) await jobs.shift();
  const logs = d1.db.prepare('SELECT count(*) n FROM parse_log').get().n;
  return { status: r.status, body: await r.text(), calls, logs };
}

async function accepted(t, text, expected, method) {
  const { status, body, calls, logs } = await parse(t, text, method);
  assert.equal(status, 200, body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].endpoint, 'https://redfox.hk/story/api/parseWork/videoDownload/bilibili');
  assert.equal(JSON.parse(calls[0].body).url, expected);
  assert.equal(logs, 1);
}
const REJECT = '只支持 B站 链接';

for (const link of [
  'https://b23.tv/aB12cD3',
  'https://bili2233.cn/aB12cD3',
  'https://bili22.cn/aB12cD3',
  'https://bili23.cn/aB12cD3',
  'https://bili33.cn/aB12cD3',
  'https://www.bilibili.com/video/BV1GJ411x7h7',
]) {
  test('接受 ' + link, t => accepted(t, '【标题】 ' + link, link));
}

for (const [text, expected, method] of [
  ['看看 https://b23.tv/xyz。', 'https://b23.tv/xyz'],
  ['（http://b23.tv/xyz）', 'https://b23.tv/xyz', 'POST'],
  ['分享「https://b23.tv/xyz」！', 'https://b23.tv/xyz'],
  ['https://b23.tv/xyz，快来看', 'https://b23.tv/xyz'],
  ['(https://b23.tv/xyz).', 'https://b23.tv/xyz'],
  ['https://www.bilibili.com/video/BV1GJ411x7h7/?p=3&t=1&v=a%2Bb%EF%BC%89#reply。', 'https://www.bilibili.com/video/BV1GJ411x7h7/?p=3&t=1&v=a%2Bb%EF%BC%89#reply'],
  ['https://b23.tv/xy?q=(a+b)', 'https://b23.tv/xy?q=(a+b)'],
  ['分享 BV1qW4y1a7fU?p=2，第二讲', 'https://www.bilibili.com/video/BV1qW4y1a7fU?p=2'],
  ['av170001?t=20&p=3', 'https://www.bilibili.com/video/av170001?p=3', 'POST'],
  ['这个视频 BV1GJ411x7h7 好看', 'https://www.bilibili.com/video/BV1GJ411x7h7'],
  ['看这个bv1GJ411x7h7吧', 'https://www.bilibili.com/video/BV1GJ411x7h7', 'POST'],
  ['【AV170001】很好看', 'https://www.bilibili.com/video/av170001'],
  ['av170001', 'https://www.bilibili.com/video/av170001'],
  ['BV1GJ411x7h7 https://b23.tv/other?p=2。', 'https://b23.tv/other?p=2'],
]) test('实际传给解析接口 ' + text, t => accepted(t, text, expected, method));

for (const link of [
  'https://bili22.cn.evil.example/x',
  'https://notbili33.cn/x',
  'https://bili23.cn-evil.com/x',
  'https://acg.tv/x',
  'https://bili24.cn/x',
  'https://evil.example/?u=https://b23.tv/x',
  'https://example.org/video/BV1GJ411x7h7',
  'https://x@b23.tv/BV1GJ411x7h7',
  'https://b23.tv:8443/BV1GJ411x7h7',
  'https://example.org/ BV1GJ411x7h7',
  'ftp://example.org/video/BV1GJ411x7h7',
  'example.org/?v=BV1GJ411x7h7',
  'example.org/path#av170001',
  'https://b23.tv。example.org/BV1GJ411x7h7',
  'xBV1GJ411x7h7', 'BV1GJ411x7h7z', 'BV1GJ411x7h', 'clip_BV1GJ411x7h7',
  'av0', 'av12345678901234567', 'nav170001', 'av123abc',
]) {
  test('拒绝不合法的域名或编号 ' + link, async t => {
    const r = await parse(t, link);
    assert.equal(r.status, 400, r.body.slice(0, 160));
    assert.ok(r.body.includes(REJECT), r.body.slice(0, 160));
    assert.equal(r.calls.length, 0);
    assert.equal(r.logs, 0);
  });
}

test('拒绝时的提示写出新的短链域名', async t => {
  const r = await parse(t, 'https://bili24.cn/x');
  const j = JSON.parse(r.body);
  for (const d of ['bilibili.com', 'b23.tv', 'bili2233.cn', 'bili22.cn', 'bili23.cn', 'bili33.cn']) assert.ok(j.error.includes(d), d + ' 不在提示里：' + j.error);
});
