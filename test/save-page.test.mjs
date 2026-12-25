import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { page, response, limit, flush } from './helpers/save-fixture.mjs';

const html = readFileSync('index.html','utf8');
function section(from, to) {
  const start = html.indexOf(from), end = html.indexOf(to,start);
  assert.ok(start >= 0 && end > start);
  return html.slice(start,end);
}
const source = 'https://media.test/one';
function setup(...responses) {
  const p = page(...responses);
  const c = p.context;
  Object.assign(c, {$:p.get, dlHint:p.get('dlHint'), parseBtn:p.get('parseBtn'),
    setParseBtn(){},resetParseBtn(){},hideError(){},showError(err){ p.error = err; }});
  runInNewContext(section('  function resetParseBtn(', '  function resLabel('), c);
  p.download = () => c.downloadResource(source,'v.mp4',2048);
  return p;
}

test('page keeps a reusable save button through cancellation and close, discard clears it',async () => {
  const p = setup(response());
  p.download();
  await flush();
  await p.click('share');
  p.click('close');
  assert.equal(p.get('saveBtn').style.display,'block');
  p.context.window.__saveFile();
  await p.click('share');
  assert.equal(p.shared.length,2);
  assert.equal(p.shared[0],p.shared[1]);
  assert.equal(p.requests.length,1);
  p.click('discard');
  assert.equal(p.context._pendingFile,null);
  assert.equal(p.get('saveBtn').style.display,'none');
});

test('pagehide releases pending video and ignores late sharing callbacks',async () => {
  const p = setup(response());
  p.download();
  await flush();
  let reject;
  p.context.navigator.share = () => new Promise((_,no)=>{reject=no;});
  const share = p.click('share');
  p.hide();
  reject(new DOMException('cancel','AbortError'));
  await share;
  p.context.window.__saveFile();
  assert.equal(p.context._pendingFile,null);
  assert.equal(p.boxes.length,1);
});

for (const length of [null,limit,limit+1]) test('small size estimate, actual length '+length,async () => {
  const large = response(length,[limit,1]);
  const p = setup(large);
  p.download();
  await flush();
  assert.equal(p.context._pendingFile,null);
  assert.equal(p.boxes.length,0);
  assert.equal(p.links.length,1);
  const url = new URL(p.links[0],'https://site.test');
  assert.equal(url.origin,'https://site.test');
  assert.equal(url.pathname,'/api/ytdl');
  assert.equal(url.searchParams.get('url'),source);
  assert.equal(large.state.reads,length > limit ? 0 : 2);
  assert.equal(large.state.cancels,1);
  assert.equal(large.state.releases,length > limit ? 0 : 1);
  p.tick(2000);
  assert.equal(p.timers.size,0);
});

test('100 MiB exactly with or without length is accepted', async () => {
  for (const n of [limit,null]) {
    const media = response(n,[limit-1,1]);
    const p = setup(media);
    p.download();
    await flush();
    assert.equal(p.context._pendingFile?.size,limit);
    assert.equal(media.state.releases,1);
    assert.equal(p.timers.size,0);
  }
});

test('truncation, interruption and timeout leave no complete file or live reader',async () => {
  for (const bad of [response(4096,[2048]),response(2048,[2048,'error']),response(null,[2048,'hang'])]) {
    const p = setup(bad);
    p.download();
    await flush();
    p.tick(45000);
    await flush();
    p.tick(3000);
    assert.equal(p.boxes.length,0);
    assert.ok(p.error);
    assert.doesNotMatch(p.get('dlProgTxt').textContent,/100%|完成/);
    assert.equal(bad.state.releases,1);
    assert.equal(p.timers.size,0);
  }
});

test('new task cancels an in-flight read and a late callback cannot replace it',async () => {
  const bad = response(null,[4096,'hang']);
  const p = setup(bad,response());
  p.download();
  await flush();
  p.download();
  await flush();
  assert.equal(bad.state.cancels,1);
  assert.equal(bad.state.releases,1);
  assert.equal(p.context._pendingFile?.size,2048);
  assert.equal(p.boxes.length,1);
  assert.equal(p.timers.size,0);
});

test('rendering a new result invalidates the previous save action',async () => {
  const p = setup(response());
  const c = p.context;
  Object.assign(c,{resultBox:p.get('result'),result:p.get('result'),mediaBox:p.get('media'),
    resList:p.get('resList'), dlBtn:p.get('dlBtn'), clearPrevTimer(){}, fileName:()=> 'new.mp4'});
  c.dlHint.getAttribute = () => '';
  p.download();
  await flush();
  await p.click('share');
  p.click('close');
  runInNewContext(section('  function renderResult(d){','\n  }') + '\n  }',c);
  c.renderResult({title:'next'});
  c.window.__saveFile();
  await flush();
  assert.equal(p.boxes.length,1);
  assert.equal(p.shared.length,1);
  assert.equal(c._pendingFile,null);
});

test('probe finishes after click, retry still saves the unknown-length file',async()=>{
  const p = setup(response(null,[2048]));
  const trigger = p.get('quality');
  p.context.downloadResource(source,'v.mp4',undefined,trigger);
  await flush();
  await p.click('share');
  p.click('close');
  p.context.downloadResource(source,'v.mp4',2048,trigger);
  await p.click('share');
  assert.equal(p.shared[0],p.shared[1]);
  assert.equal(p.requests.length,1);
  p.context.downloadResource(source,'other.mp4',limit+1);
  assert.ok(trigger.next.removed);
  assert.match(p.links[0],/^\/api\/ytdl/);
});

test('the original download action reopens the completed file, discard removes the reuse key',async()=>{
  const p=setup(response(),response());
  p.download();
  await flush();
  await p.click('share');
  p.click('close');
  p.download();
  await flush();
  await p.click('share');
  assert.equal(p.requests.length,1);
  assert.equal(p.shared[0],p.shared[1]);
  p.click('discard');
  p.download();
  await flush();
  assert.equal(p.requests.length,2);
  assert.equal(p.timers.size,0);
});

test('rendering quality rows is passive and a size click probes only its own resource', async () => {
  const media = response(1, [], 206);
  media.headers.set('Content-Range', 'bytes 0-0/2048');
  media.headers.set('ETag', '"video"');
  const p = setup(media);
  const c = p.context;
  const covers = [], rows = [];
  Object.assign(c, {
    resultBox: p.get('result'), mediaBox: { appendChild(node) { covers.push(node); } },
    resList: { appendChild(node) { rows.push(node); } }, clearPrevTimer() {}, watchPreview() {},
  });
  c.document.createElement = () => ({ children: [], appendChild(node) { this.children.push(node); } });
  runInNewContext(section('  function resLabel(', '\n  };') + '\n  };', c);
  const resources = [0, 1, 2].map(i => ({ type: 'video', url: source + i }));
  const cover = 'https://img.hdslb.com/example.jpg';
  c.renderResult({ resources, cover });
  await flush();
  assert.equal(p.requests.length, 0);
  assert.equal(covers.length, 0);
  assert.equal(p.get('preview').poster, cover);
  const check = rows[1].children.find(button => button.textContent === '查看大小');
  await Promise.all([check.onclick(), check.onclick()]);
  assert.equal(p.requests.length, 1);
  assert.equal(p.requests[0].opts.headers.Range, 'bytes=0-0');
  assert.equal(new URL(p.requests[0].url, 'https://site.test').searchParams.get('url'), resources[1].url);
  assert.equal(resources[1]._size, 2048);
  assert.equal(resources[1]._etag, '"video"');
  c.renderResult({ resources: [{ type: 'audio', url: source }], cover });
  assert.equal(covers.length, 1);
  assert.equal(covers[0].referrerPolicy, 'no-referrer');
});

test('preparing or cancelling a download leaves the parse control untouched', async () => {
  const p = setup(response(null, ['hang']));
  const trigger = p.get('quality');
  p.context.setParseBtn = () => assert.fail('unexpected parse control update');
  p.context.downloadResource(source, 'v.mp4', 2048, trigger);
  assert.equal(trigger.disabled, true);
  await flush();
  p.context.clearMedia();
  assert.equal(trigger.disabled, false);
  await flush();
});
