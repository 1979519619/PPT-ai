'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createLocalOCR } = require('../app/m1/local-ocr');
const { createOcrSession } = require('../app/m1/ocr-session');

const inputs = [{ id: '0', png: 'test-a' }, { id: '1', png: 'test-b' }];
const cancellation = { name: 'AbortError' };

function fixture(t, options = {}) {
  const children = [], logs = [];
  const session = createOcrSession({
    start() {
      const child = new EventEmitter();
      children.push(child);
      child.killed = false;
      child.kill = () => { child.killed = true; };
      child.requests = [];
      child.stdin = Object.assign(new EventEmitter(), {
        destroy() {},
        write(frame) {
          assert.ok(frame.endsWith('\n'));
          child.requests.push(JSON.parse(frame));
        }
      });
      child.stdout = new EventEmitter();
      child.frame = (overrides = {}) => {
        const request = child.requests.at(-1);
        return Buffer.from(JSON.stringify({
          version: 2, requestId: request.requestId, ok: true,
          regions: request.regions.map(({ id }) => ({ id, lines: [{ text: '课堂\n翻译' }] })),
          ...overrides
        }) + '\n');
      };
      child.send = chunk => child.stdout.emit('data', chunk);
      return child;
    },
    log: line => logs.push(line),
    ...options
  });
  t.after(() => session.dispose());
  return { ...session, children, logs };
}

test('reopening translation renews the idle deadline without starting a second process or sending data', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  assert.equal(f.prepare(), true);
  t.mock.timers.tick(59000);
  assert.equal(f.prepare(), true);
  assert.equal(f.children.length, 1);
  const child = f.children[0];
  assert.deepEqual(child.requests, []);
  assert.equal(child.killed, false);
  t.mock.timers.tick(59000);
  assert.equal(child.killed, false);
  t.mock.timers.tick(1000);
  assert.equal(child.killed, true);
  f.dispose();
  assert.equal(f.prepare(), false);
  assert.equal(f.children.length, 1);
});

test('prepared OCR engine serves the first request and never retires while busy', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { timeoutMs: 120000 });
  f.prepare();
  t.mock.timers.tick(59000);
  const first = f.run(inputs);
  assert.equal(f.prepare(), true);
  t.mock.timers.tick(61000);
  assert.equal(f.children.length, 1);
  const child = f.children[0];
  assert.equal(child.killed, false);
  assert.equal(child.requests.length, 1);
  child.send(child.frame());
  assert.equal((await first).requestId, 1);
  t.mock.timers.tick(60000);
  assert.equal(child.killed, true);
});

test('failed OCR warm-up never throws and permits a fresh launch after startup errors', async t => {
  t.mock.method(require('node:fs'), 'existsSync', () => false);
  const ocr = createLocalOCR();
  assert.equal(ocr.prepare(), false);
  ocr.dispose();
  const bad = fixture(t, { start() { throw new Error('private path'); } });
  assert.equal(bad.prepare(), false);

  const f = fixture(t);
  f.prepare();
  f.children[0].emit('error', new Error('private path'));
  assert.ok(f.children[0].killed);
  assert.equal(f.prepare(), true);
  const first = f.run(inputs);
  const failed = f.children[1];
  failed.send(failed.frame({ ok: false, code: 'ocr-initialize-engine' }));
  await assert.rejects(first, /识别未完成/);
  assert.ok(failed.killed);
  const next = f.run(inputs);
  f.children[2].send(f.children[2].frame());
  assert.equal((await next).requestId, 2);
  assert.deepEqual(f.logs, ['OCR_FAILURE code=ocr-initialize-engine']);
});

test('OCR refuses more than 48 MiB of base64 before encoding or starting a process', async t => {
  t.mock.method(require('node:fs'), 'existsSync', () => true);
  const ocr = createLocalOCR();
  t.after(() => ocr.dispose());
  const bounds = { x: 0, y: 0, width: 4096, height: 3072 };
  const png = { length: 36 * 1024 * 1024 + 1, toString() { assert.fail('unexpected encoding'); } };
  const image = { getSize: () => bounds, crop: () => ({ toPNG: () => png }) };
  const result = await ocr.recognize({ image, bounds, regions: [{ id: 0, rect: bounds }] });
  assert.match(result.diagnostic, /画面过大/);
  assert.equal(result.regions[0].text, '');
});

test('OCR starts lazily, reuses one engine, parses split UTF-8, retires after 60s idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  assert.equal(f.children.length, 0);
  const first = f.run(inputs);
  const child = f.children[0];
  assert.deepEqual(child.requests[0], { version: 2, requestId: 1, regions: inputs });
  const frame = child.frame(), split = frame.indexOf('课') + 1;
  child.send(frame.subarray(0, split));
  child.send(frame.subarray(split, -1));
  child.send(frame.subarray(-1));
  assert.equal((await first).regions[0].lines[0].text, '课堂\n翻译');
  t.mock.timers.tick(59000);
  const second = f.run(inputs);
  t.mock.timers.tick(2000);
  assert.equal(child.killed, false);
  child.send(child.frame());
  assert.equal((await second).requestId, 2);
  assert.equal(f.children.length, 1);
  t.mock.timers.tick(60000);
  assert.equal(child.killed, true);
  const third = f.run(inputs);
  f.children[1].send(f.children[1].frame());
  assert.equal((await third).requestId, 3);
  assert.deepEqual(f.logs, []);
});

test('OCR queue is bounded, serialized and cancellable without disturbing active work', async t => {
  const f = fixture(t), ctrl = new AbortController();
  const first = f.run(inputs), queued = f.run(inputs, ctrl.signal);
  const child = f.children[0];
  assert.equal(child.requests.length, 1);
  await assert.rejects(f.run(inputs), /正在处理/);
  ctrl.abort();
  await assert.rejects(queued, cancellation);
  assert.equal(child.killed, false);
  const next = f.run(inputs.slice(1));
  child.send(child.frame());
  assert.equal((await first).regions.length, 2);
  assert.equal(child.requests.length, 2);
  child.send(child.frame());
  assert.deepEqual((await next).regions.map(item => item.id), ['1']);
});

test('aborted OCR process cannot deliver stale output or errors into the next request', async t => {
  const f = fixture(t), ctrl = new AbortController();
  const first = f.run(inputs, ctrl.signal), next = f.run(inputs);
  ctrl.abort();
  await assert.rejects(first, cancellation);
  const [old, current] = f.children;
  assert.ok(old.killed);
  old.send(old.frame());
  old.emit('close', 1);
  old.stdin.emit('error', new Error('late error'));
  current.send(current.frame());
  assert.equal((await next).requestId, 2);
  assert.equal(current.killed, false);
});

test('OCR times out even while waiting, disposes both callers and never restarts after disposal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const first = f.run(inputs);
  t.mock.timers.tick(30000);
  const next = f.run(inputs);
  t.mock.timers.tick(30000);
  await assert.rejects(first, /超时/);
  assert.ok(f.children[0].killed);
  assert.equal(f.children[1].killed, false);
  t.mock.timers.tick(30000);
  await assert.rejects(next, /超时/);
  assert.ok(f.children[1].killed);
  const active = f.run(inputs), queued = f.run(inputs);
  f.dispose();
  await Promise.all([assert.rejects(active, cancellation), assert.rejects(queued, cancellation)]);
  await assert.rejects(f.run(inputs), cancellation);
  assert.equal(f.children.length, 3);
  assert.ok(f.children.every(child => child.killed));
});

test('OCR resets on crash, malformed frames, stale IDs, excess bytes and worker failures', async t => {
  const f = fixture(t);
  for (const fail of [
    child => child.emit('close', 1),
    child => child.stdin.emit('error', new Error('private text')),
    child => child.send(Buffer.from('invalid\n')),
    child => child.send(child.frame({ requestId: 0 })),
    child => child.send(child.frame({ regions: [{ id: '1' }, { id: '0' }] })),
    child => child.send(Buffer.concat([child.frame(), child.frame()])),
    child => { child.send(Buffer.alloc(2 * 1024 * 1024)); child.send(Buffer.from('x')); },
    child => child.send(child.frame({ ok: false, code: 'ocr-load-runtime', error: 'private text' }))
  ]) {
    const call = f.run(inputs);
    const child = f.children.at(-1);
    fail(child);
    await assert.rejects(call, error => !error.message.includes('private text'));
    assert.ok(child.killed);
  }
  const valid = f.run(inputs);
  const fresh = f.children.at(-1);
  fresh.send(fresh.frame());
  assert.ok((await valid).ok);
  assert.deepEqual(f.logs, ['OCR_FAILURE code=ocr-load-runtime']);
});
