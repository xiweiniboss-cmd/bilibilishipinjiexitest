import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../_worker.js';
import { sqliteD1, testRequest } from './helpers/d1.mjs';
const dispatch = request => worker.fetch(testRequest(request), { PARSE_DB: sqliteD1() }, {waitUntil(){}});

const source = 'https://v.bilivideo.com/test.mp4';
const url = new URL('https://example.com/api/ytdl?download=1');
url.searchParams.set('url',source);
const get = (range='bytes=5-8') => dispatch(new Request(url,{
  headers:{Range:range,'If-Range':'"v1"',Cookie:'private=1'}
}));

test('single range and If-Range survive the download proxy without forwarding cookies',async t=>{
  let upstream;
  t.mock.method(globalThis,'fetch', async (_,init)=>{
    upstream = new Headers(init.headers);
    return new Response('test',{status:206,headers:{ETag:'"v1"','Content-Range':'bytes 5-8/9',
      'Content-Type':'video/mp4','Set-Cookie':'should-not-leak=1','Content-Length':'4'}});
  });
  const r = await get();
  assert.equal(r.status,206);
  assert.equal(upstream.get('Range'),'bytes=5-8');
  assert.equal(upstream.get('If-Range'),'"v1"');
  assert.equal(upstream.get('Accept-Encoding'),'identity');
  assert.equal(upstream.has('cookie'),false);
  assert.equal(r.headers.get('ETag'),'"v1"');
  assert.equal(r.headers.get('Content-Range'),'bytes 5-8/9');
  assert.equal(r.headers.has('Set-Cookie'),false);
  assert.equal(await r.text(),'test');
});

test('proxy drops invalid ranges, does not advertise encoded offsets, and handles upstream failures',async t=>{
  let headers;
  t.mock.method(globalThis,'fetch',async (_,init)=>{
    headers = new Headers(init.headers);
    return new Response('test',{headers:{ETag:'"v1"','Content-Encoding':'gzip','Content-Length':'4'}});
  });
  const r = await get('bytes=-');
  assert.equal(r.status,200);
  assert.equal(headers.has('range'),false);
  assert.equal(headers.has('if-range'),false);
  assert.equal(r.headers.has('etag'),false);
  assert.equal(r.headers.has('content-length'),false);
  await r.body.cancel();
  globalThis.fetch.mock.mockImplementation(async ()=>{throw Error('offline');});
  assert.equal((await get()).status,502);
});

test('416 retains valid total size and releases the error body', async t=>{
  let cancelled = false;
  t.mock.method(globalThis,'fetch',async ()=>new Response(new ReadableStream({
    cancel(){cancelled=true;}
  }),{status:416,headers:{'Content-Range':'bytes */2'}}));
  const r = await get();
  assert.equal(r.status,416);
  assert.equal(r.headers.get('content-range'),'bytes */2');
  assert.equal(cancelled,true);
});

function mediaGate(env = { PARSE_DB: sqliteD1() }) {
  const request = (path, headers = {}, method = 'GET') => {
    const target = new URL(url);
    target.pathname = path;
    return worker.fetch(new Request(target, {
      method, headers: { 'cf-connecting-ip': '2001:db8:2:3::1', ...headers },
    }), env, { waitUntil() {} });
  };
  return { request, db: env.PARSE_DB?.db };
}

test('preview and attachment share four live slots per network until EOF or cancel', async t => {
  const { request, db } = mediaGate();
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream()));
  const held = await Promise.all(Array.from({ length: 4 }, (_, i) => request(i % 2 ? '/api/ytdl' : '/api/dl')));
  assert.deepEqual(held.map(r => r.status), [200, 200, 200, 200]);
  const denied = await request('/api/ytdl', { 'cf-connecting-ip': '2001:db8:2:3:ffff::2' });
  assert.equal(denied.status, 429);
  assert.ok(Number(denied.headers.get('Retry-After')) > 0);
  assert.equal(calls.mock.callCount(), 4);
  await held.pop().body.cancel();
  calls.mock.mockImplementation(async () => new Response('ok'));
  assert.equal(await (await request('/api/dl')).text(), 'ok');
  await Promise.all(held.map(response => response.body.cancel()));
  assert.equal(db.prepare("SELECT sum(n) AS n FROM rate_counter WHERE k LIKE 'bili_media:%'").get().n, 0);
});

test('rolling minute includes HEAD requests and completed transfers across both routes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const { request } = mediaGate();
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response(null));
  for (let i = 0; i < 60; i++) {
    const response = await request(i % 2 ? '/api/ytdl' : '/api/dl', {}, 'HEAD');
    assert.equal(response.status, 200);
  }
  t.mock.timers.tick(59999);
  assert.equal((await request('/api/ytdl', {}, 'HEAD')).status, 429);
  assert.equal(calls.mock.callCount(), 60);
  t.mock.timers.tick(1);
  assert.equal((await request('/api/dl', {}, 'HEAD')).status, 200);
});

test('no cross-site hotlinking, no unmetered fallback and no oversized transfers', async t => {
  const { request, db } = mediaGate();
  const calls = t.mock.method(globalThis, 'fetch', async () =>
    new Response('ignored', { headers: { 'Content-Length': String(2 * 1024 ** 3 + 1) } }));
  for (const path of ['/api/dl', '/api/ytdl']) {
    assert.equal((await request(path, { Origin: 'https://other.example' })).status, 403);
    assert.equal((await request(path, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await mediaGate({}).request(path)).status, 503);
    assert.equal((await request(path)).status, 413);
  }
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(db.prepare("SELECT sum(n) AS n FROM rate_counter WHERE k LIKE 'bili_media:%'").get().n, 0);
});

test('partial media must match the requested offset and identify the exact bytes', async t => {
  let cancelled = 0;
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const headers of [
    { 'Content-Range': 'bytes 5-8/9', 'Content-Encoding': 'gzip' },
    { 'Content-Range': 'bytes 4-7/9' },
    { 'Content-Range': 'bytes 5-8/9', 'Content-Length': '3' },
    { 'Content-Range': 'bytes 5-9/9' },
    {},
  ]) {
    fetch.mock.mockImplementation(async () => new Response(new ReadableStream({
      cancel() { cancelled++; },
    }), { status: 206, headers: { 'Content-Type': 'video/mp4', ...headers } }));
    const response = await get('bytes=5-8');
    if (response.status !== 502) await response.body?.cancel();
    assert.equal(response.status, 502);
    assert.equal(response.headers.has('content-range'), false);
  }
  assert.equal(cancelled, 5);
  fetch.mock.mockImplementation(async () => new Response('test', {status:206, headers:{
    'Content-Range':'bytes 5-8/9', 'Content-Type':'video/mp4', 'Content-Length':'4',
  }}));
  const suffix = await get('bytes=-4');
  assert.equal(suffix.status, 206);
  assert.equal(await suffix.text(), 'test');
});
