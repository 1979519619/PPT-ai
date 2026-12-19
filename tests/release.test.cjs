'use strict';
// Current contracts, isolated from Electron, native services and real networking.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { StringDecoder } = require('node:string_decoder');
const { reconstructLines } = require('../app/m1/ocr-lines');
const root = path.resolve(__dirname, '..');

function harness(options = {}) {
  const writes = [], logs = [], sent = [], handlers = {}, files = new Map(), handles = new Map();
  const workArea = options.workArea || { x: 0, y: 0, width: 100, height: 100 };
  let windowBounds = { x: 0, y: 0, width: 100, height: 100, ...options.windowBounds };
  let fd = 0;
  const frame = {};
  const window = { isDestroyed: () => false, isVisible: () => false, hide() {}, show() {}, focus() {},
    showInactive() {}, setBounds(value) { windowBounds = {...value}; }, setShape() {},
    getBounds: () => ({...windowBounds}), isMaximized: () => !!options.maximized,
    webContents: { mainFrame: frame, isDestroyed: () => false, isLoading: () => false, send: (...args) => sent.push(args) } };
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47, 0); png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(100, 16); png.writeUInt32BE(100, 20);
  const image = { isEmpty: () => false, getSize: () => ({ width: 100, height: 100 }),
    toPNG: () => png, toDataURL: () => assert.fail('unexpected second PNG encode') };
  const request = options.fetch || (async () => { throw new Error('Unexpected network access'); });
  function BrowserWindow() {}
  BrowserWindow.fromWebContents = () => window;
  const electron = { app: { isPackaged: false, requestSingleInstanceLock: () => true, quit() {}, on() {},
      getPath: () => 'X:/test-profile', getVersion: () => '0.4.0-preview.1', getName: () => 'ppt-ai', whenReady: () => ({ then() {} }) },
    BrowserWindow, ipcMain: { handle: (channel, handler) => { handlers[channel] = handler; } },
    screen: { getPrimaryDisplay: () => ({ id: 1, scaleFactor: 1,
      bounds: { x: 0, y: 0, width: 100, height: 100 }, workArea }) },
    globalShortcut: {}, session: {}, shell: {}, Menu: {}, Tray: function () {}, clipboard: {},
    desktopCapturer: { getSources: async () => {
      options.onCapture?.(); return [{ display_id: '1', thumbnail: image }];
    } },
    nativeImage: { createFromBuffer: () => image }, net: { fetch: request },
    safeStorage: { isEncryptionAvailable: () => options.encryption !== false,
      decryptString: () => { if (options.decryptFails) throw new Error('decryption failed'); return 'test-encrypted-key'; },
      encryptString: () => Buffer.from('encrypted-value') } };
  const fileApi = { mkdirSync() {}, existsSync: () => true, statSync: () => ({ size: 487601967 }),
    readFileSync: name => files.get(name) || JSON.stringify(options.settings || {}),
    appendFileSync: (_name, body) => logs.push(String(body)),
    openSync: name => { handles.set(++fd, name); return fd; }, fsyncSync() {}, closeSync() {},
    writeFileSync: (target, body) => { const name = typeof target === 'number' ? handles.get(target) : target;
      files.set(name, String(body)); writes.push({ name, body: String(body) }); },
    copyFileSync: (from, to) => files.set(to, files.get(from) || JSON.stringify(options.settings || {})),
    renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from); }, unlinkSync: name => files.delete(name) };
  const modules = { electron, fs: fileApi, path, os: { cpus: () => Array(4) }, string_decoder: { StringDecoder },
    child_process: { spawn: () => { throw new Error('Unexpected subprocess'); } },
    'opencc-js': { Converter: () => value => value }, koffi: { load: () => ({ func: () => () => true }) },
    './screen-layout': { findBlankRect: () => null, isBlankRect: () => ({ blank: true }),
      planTranslations: async () => options.layout || { cards: [], missing: [] } },
    './screen-surface': { bindScreenSurface() {}, coverScreen: () => ({ coverageOk: true }) },
    './local-ocr': { createLocalOCR: () => ({ dispose() {} }) },
    './native-text': { extractNativeText: async () => ({ regions: [] }) },
    './text-measurer': { createTextMeasurer: () => ({ dispose() {} }) },
    './managed-asr': { createManagedAsr: () => ({ start: async () => {}, dispose() {}, recognize: async () => ({ text: options.asrText || '这是课堂提问' }) }) } };
  const context = vm.createContext({ require(name) {
    if (!(name in modules)) throw new Error('Unexpected require: ' + name); return modules[name];
  }, __dirname: path.join(root, 'app/m1'), process: { pid: 1, platform: 'win32', env: {}, resourcesPath: 'X:/resources' },
    Buffer, FormData, Blob, AbortController, AbortSignal, TextDecoder, TextEncoder,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, testWindow: window, asSettings: !!options.asSettings });
  const source = fs.readFileSync(path.join(root, 'app/m1/main.js'), 'utf8');
  vm.runInContext(source + `
    pet=testWindow; panel=testWindow; overlay=testWindow;
    if (asSettings) settingsWin=testWindow;
    this.api={getApiKey,handleAsr,handleAsk,captureScreen,installIpc,
      placeTranslation(result) {
        currentJob = { task: 'translate', context: { epoch }, snapshot: { bounds: bounds() },
          ctrl: new AbortController(), regions: [] };
        return placeCompleted(currentJob, result);
      }
    };`, context);
  return { ...context.api, writes, logs, sent, handlers, files, getBounds: window.getBounds,
    event: { sender: window.webContents, senderFrame: frame } };
}

test('compact panel accepts only trusted layout presets and stays in the work area', async () => {
  const options = { workArea: { x: 0, y: 0, width: 1280, height: 640 },
    windowBounds: { x: 720, y: 324, width: 432, height: 296 } };
  const h = harness(options); h.installIpc();
  const fit = h.handlers['m1:panelSize'];
  assert.equal(await fit(h.event, { height: 900 }), false);
  assert.equal((await fit({ ...h.event, senderFrame: {} }, 'translate')).ok, false);
  assert.deepEqual(h.getBounds(), options.windowBounds);
  assert.equal(await fit(h.event, 'translate'), true);
  assert.deepEqual(h.getBounds(), { x: 720, y: 42, width: 432, height: 598 });
  await fit(h.event, 'write');
  assert.equal(h.getBounds().height, 296);
  const maximized = harness({ ...options, maximized: true }); maximized.installIpc();
  await maximized.handlers['m1:panelSize'](maximized.event, 'photo');
  assert.deepEqual(maximized.getBounds(), options.windowBounds);
});

test('only the settings window may change motion, preserving encrypted settings and notifying the UI', async () => {
  const p = harness(); p.installIpc();
  assert.equal((await p.handlers['m1:saveMotion'](p.event, 'gentle')).ok, false);
  assert.equal(p.writes.length, 0);
  const h = harness({ asSettings: true, settings: { apiKeyEnc: 'YQ==', microphoneId: 'test' } }); h.installIpc();
  assert.equal((await h.handlers['m1:saveMotion'](h.event, 'invalid')).ok, false);
  assert.equal(h.writes.length, 0);
  for (const mode of ['gentle','off','system']) {
    assert.equal((await h.handlers['m1:saveMotion'](h.event, mode)).ok, true);
    const saved = JSON.parse(h.writes.at(-1).body);
    assert.deepEqual(saved, { apiKeyEnc: 'YQ==', microphoneId: 'test', motion: mode });
    assert.ok(h.sent.some(([channel, value]) => channel === 'm1:motion' && value === mode));
  }
});

test('encrypted configuration is required and decrypt failures do not leak values', () => {
  assert.equal(harness({ settings: { apiKeyEnc: 'YQ==' } }).getApiKey(), 'test-encrypted-key');
  for (const options of [{}, { settings: { apiKey: 'plaintext-not-supported' } },
    { settings: { apiKeyEnc: 'YQ==' }, encryption: false }, { settings: { apiKeyEnc: 'YQ==' }, decryptFails: true }]) {
    const h = harness(options); assert.equal(h.getApiKey(), ''); assert.ok(!h.logs.join('').includes('plaintext-not-supported'));
  }
});

test('captureScreen returns a memory image and geometry without screenshot files', async () => {
  const h = harness(), capture = await h.captureScreen();
  assert.equal(capture.pixelSize.width, 100); assert.equal(capture.bounds.height, 100);
  assert.equal(capture.image.getSize().height, 100); assert.equal(h.writes.length, 0);
  assert.equal(capture.preview, undefined);
  const lasso = await h.captureScreen({ preview: true });
  assert.equal(lasso.preview, 'data:image/png;base64,' + lasso.image.toPNG().toString('base64'));
  assert.equal(h.writes.length, 0);
});

test('panel-only translations skip capture but overlay candidates require a fresh source check', async () => {
  let count = 0;
  const onCapture = () => count++;
  const panel = harness({ onCapture, layout: { cards: [], missing: [{ id: 0, code: 'no-space-below' }] } });
  const result = { translations: [{ index: 0, text: 'test' }] };
  assert.equal(await panel.placeTranslation(result), 'panel');
  assert.equal(count, 0);
  assert.equal(result.translations[0].placementCode, 'no-space-below');
  const candidate = harness({ onCapture, layout: { cards: [{ id: 0, sourceIndex: 0 }], missing: [] } });
  assert.equal(await candidate.placeTranslation(result), 'panel');
  assert.equal(count, 1);
  assert.equal(result.translations[0].placementCode, 'source-frame-changed');
});

test('ASR returns text without persisting audio or transcription', async () => {
  const text = '这是私密课堂测试文本', h = harness({ asrText: text });
  assert.equal((await h.handleAsr(Buffer.from('test-wave').toString('base64'))).text, text);
  assert.equal(h.writes.length, 0); assert.ok(!h.logs.join('').includes(text));
  assert.equal((await h.handleAsr('bad base64!')).ok, false);
});

test('current request-object limits reject invalid input before networking', async () => {
  const h = harness();
  for (const payload of [{ requestId: 'a', text: '字'.repeat(301) }, { requestId: 'b', text: 'q', imageDataUrls: [null] },
    { requestId: 'c', text: 'q', imageDataUrls: Array(6).fill('data:image/png;base64,YQ==') }]) {
    assert.equal((await h.handleAsk(payload)).ok, false);
  }
});

test('provider error bodies are not exposed to UI or logs', async () => {
  const secret = 'upstream-private-body';
  const h = harness({ settings: { apiKeyEnc: 'YQ==' }, fetch: async () => ({ ok: false, status: 401, text: async () => secret }) });
  assert.equal((await h.handleAsk({ requestId: 'error-case', text: 'q', imageDataUrls: [] })).ok, false);
  assert.ok(!JSON.stringify(h.sent).includes(secret)); assert.ok(!h.logs.join('').includes(secret));
});

test('current request streams an answer without persisting its content', async () => {
  let request;
  const h = harness({ settings: { apiKeyEnc: 'YQ==' }, fetch: async (url, init) => {
    request = { url, init }; let done = false;
    return { ok: true, body: { getReader: () => ({ read: async () => {
      if (done) return { done: true }; done = true;
      return { done: false, value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"私密答案"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n') };
    } }) } };
  } });
  assert.equal((await h.handleAsk({ requestId: 'stream-case', text: '私密问题', imageDataUrls: [] })).ok, true);
  assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
  assert.ok(h.sent.some(([channel, payload]) => channel === 'm1:delta' && payload.text === '私密答案'));
  assert.equal(h.writes.length, 0); assert.ok(!h.logs.join('').includes('私密'));
});

test('atomic Key saving writes encrypted content rather than plaintext', async () => {
  const h = harness(); h.installIpc();
  assert.equal((await h.handlers['m1:saveKey'](h.event, 'sk-example-private-key')).ok, true);
  assert.ok(h.writes.length > 0); assert.ok(!JSON.stringify(h.writes).includes('sk-example-private-key'));
  assert.ok([...h.files.values()].some(value => JSON.parse(value).apiKeyEnc));
});

const fragment = (text, x, y, width, height = 40) => ({ text, rect: { x, y, width, height }, confidence: 0.95 });
test('English x-height differences preserve one left-to-right sentence', () => {
  const value = reconstructLines([fragment('east.', 430, 8, 80), fragment('sun', 95, 21, 65, 27),
    fragment('The', 0, 8, 75), fragment('rises', 180, 21, 95, 27), fragment('in the', 295, 8, 110)]);
  assert.equal(value.lines.length, 1); assert.equal(value.lines[0].text, 'The sun rises in the east.');
});
test('Chinese words and a low period join without invented spaces', () => {
  const value = reconstructLines([fragment('。', 265, 31, 8, 8), fragment('同伴讨论', 135, 0, 120), fragment('请先与', 0, 0, 120)]);
  assert.equal(value.lines.length, 1); assert.equal(value.lines[0].text, '请先与同伴讨论。'); assert.equal(value.glyphHeight, 40);
});
test('separate rows retain their vertical reading order', () => {
  const value = reconstructLines([fragment('Second', 0, 100, 110), fragment('First', 0, 0, 90)]);
  assert.deepEqual(value.lines.map(line => line.text), ['First', 'Second']);
});
