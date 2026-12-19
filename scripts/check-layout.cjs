'use strict';
// Run with node scripts/check-layout.cjs against a full local Git checkout.
// No capture, OCR, network or filesystem writes. BGRA in both runs.
const path = require('node:path');
const assert = require('node:assert/strict');
const { isDeepStrictEqual, inspect } = require('node:util');
const { execFileSync } = require('node:child_process');
const { compileFunction } = require('node:vm');
const baseline = '7b831ba5d5da551482d9bde8db8535a04d34382c';
const source = execFileSync('git', ['show', baseline + ':app/m1/screen-layout.js'],
  { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
const original = { exports: {} };
compileFunction(source, ['module'])(original);
const before = original.exports;
const after = require('../app/m1/screen-layout');
const seed = 0x62db2026;
let state = seed;
function roll(n) {
  state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
  return (state >>> 0) % n;
}
const choose = a => a[roll(a.length)];

// An independent image implementation. Crop never resamples. Resize deliberately
// uses a fixed nearest-neighbour kernel, identical for the two versions under test.
function image(width, height, pixels, fault = '') {
  if (fault === 'absent') return null;
  const result = {
    getSize: () => ({ width, height }),
    isEmpty: () => fault === 'empty',
    toBitmap() {
      if (fault === 'unreadable') throw Error('Read failed');
      return fault === 'short' ? pixels.subarray(0, -4) : pixels;
    },
    resize({width: w, height: h}) {
      const buf = Buffer.alloc(w * h * 4);
      for (let y = 0; y < h; y++) {
        const sy = Math.floor((y + 0.5) * height / h);
        for (let x = 0; x < w; x++) {
          const sx = Math.floor((x + 0.5) * width / w);
          const index = (sy * width + sx) * 4;
          buf.writeUInt32LE(pixels.readUInt32LE(index), (y * w + x) * 4);
        }
      }
      return image(w, h, buf, fault);
    }
  };
  if (fault !== 'noCrop') result.crop = ({x, y, width: w, height: h}) => {
    if (fault === 'cropThrows') throw Error('Crop failed');
    const buf = Buffer.alloc(w * h * 4);
    for (let row = 0; row < h; row++) {
      const index = ((row + y) * width + x) * 4;
      pixels.copy(buf, row * w * 4, index, index + w * 4);
    }
    return image(w + (fault === 'badCrop' ? 1 : 0), h, buf, fault);
  };
  return result;
}

const patterns = ['black', 'white', 'gray129', 'gray130', 'gray131', 'weakNoise',
  'checker8', 'checker9', 'edge13', 'edge14', 'edge15', 'glyph', 'island',
  'colorEdge', 'stripes', 'gradient', 'noise', 'frame', 'sparse', 'half'];
function raw(pattern, width, height) {
  const b = Buffer.alloc(width * height * 4);
  const tone = { black: 0, white: 255, gray129: 129, gray130: 130, gray131: 131 }[pattern];
  const base = tone ?? choose([44, 119, 126, 130, 181, 235]);
  const left = Math.floor(width * 0.42), top = Math.floor(height * 0.43);
  for (let y = 0, k = 0; y < height; y++) {
    for (let x = 0; x < width; x++, k += 4) {
      let v = base, blue = 0, green = 0;
      switch (pattern) {
        case 'weakNoise': v += roll(11) - 5; break;
        case 'checker8': v += ((x ^ y) & 1) * 8; break;
        case 'checker9': v += ((x ^ y) & 1) * 9; break;
        case 'edge13': case 'edge14': case 'edge15':
          blue = ((x ^ y) & 1) * Number(pattern.slice(-2)); break;
        case 'glyph': if ((y >= top && y < top + 7 && (x === left || x === left + 4)) ||
          (y === top + 3 && x > left && x < left + 4)) v = base > 128 ? 0 : 255; break;
        case 'island': if (x === left && y === top) v += 18; break;
        case 'colorEdge': if ((x >> 2) & 1) { blue = 20; green = -2; } break;
        case 'stripes': if (y % 67 < 6 && x < width * 0.62) v = base > 128 ? 20 : 220; break;
        case 'gradient': v += Math.floor(17 * x / width) - 8; break;
        case 'noise': v = roll(256); break;
        case 'frame': if (x === 0 || y === 0 || x === width - 1 || y === height - 1) v = 0; break;
        case 'sparse': if (roll(4800) === 0) v += 19; break;
        case 'half': if (x >= width / 2) v = 6; break;
      }
      b[k] = v + blue; b[k + 1] = v + green; b[k + 2] = v; b[k + 3] = 255;
    }
  }
  return b;
}

function makeScene(i) {
  const pattern = patterns[i % patterns.length];
  const dpi = [1, 1.25, 1.5, 1.75, 2][(i + Math.floor(i / 20)) % 5];
  const bounds = { x: choose([-1500, -1, 0, 127.5]), y: choose([-271, 0, 16, 80.25]),
    width: 137 + roll(92), height: 99 + roll(79) };
  if (i < 12) Object.assign(bounds, i & 1 ? {width: 704, height: 141} : {width: 151, height: 704});
  const {x, y, width: w, height: h} = bounds;
  const fault = (i >= 320 && i < 341) ? ['absent', 'empty', 'mismatch', 'short',
    'unreadable', 'cropThrows', 'badCrop'][i % 7] : (i % 7 === 2 ? 'noCrop' : '');
  const width = Math.round(w * dpi), height = Math.round(h * dpi) + (fault === 'mismatch' ? 8 : 0);
  const pixels = raw(pattern, width, height);
  const candidate = { x: x + w * 0.25, y: y + h * 0.25, width: w * 0.46, height: h * 0.48 };
  const rects = [candidate, {...bounds}, {x: x + w - 61, y: y + h - 32, width: 61, height: 32}];
  const special = [
    { x: x - 0.01, y, w: 44, h: 28 }, {x, y, width: 7, height: 8},
    { x: x - 1e-7, y, width: 54, height: 30 }, {x, y, width: 8, height: 8},
    { x, y, width: NaN, height: 20 }, { x, y, width: 0.2, height: 0.5 },
    { bbox: candidate }, null, { rect: candidate }
  ];
  rects.push(special[i % special.length]);
  const desired = i % 29 === 0 ? {width: 39, height: 23} : i % 31 === 0 ?
    {width: w - 24, height: h - 24} : {width: 40 + roll(54) + 0.25, height: 24 + roll(24)};
  const excluded = [[], [{bbox: {x: x + w - 60, y: y + h - 40, width: 60, height: 40}}],
    [{rect: {x: x + 2, y: y + 39, width: 86, height: 11}}], [{...bounds}],
    [{x: x - 36, y: y + 4, w: 12, h: 77}, null], [candidate], []][i % 7];
  const regions = [], translations = [];
  for (let j = 0, n = 1 + roll(5); j < n; j++) {
    const id = 'r' + j;
    const rect = {x: x + 6.5 + (j % 2) * Math.floor(w / 2), y: y + 3 + 36 * Math.floor(j / 2),
      width: Math.floor(w * 0.42), height: 15.5};
    const region = { id, rect, glyphHeight: choose([9, 11.5, 14, 16]), confidence: 0.92 };
    if (j > 0 && i % 9 === 2) region.confidence = 0.64;
    if (j > 0 && i % 13 === 1) region.rect.x = x - 1;
    if (i % 11 === 4) { delete region.glyphHeight; region.lines = [rect]; }
    if (i % 13 === 7) region.fontSize = 15;
    regions.push(region);
    translations.unshift({id, index: j, text: j > 0 && i % 17 === 0 ? '' : choose(['好', '文字A', '第一行 第二行'])});
  }
  return {i, pattern, dpi, fault, width, height, pixels, bounds, rects, desired, excluded, regions, translations};
}

async function execute(api, s) {
  const img = image(s.width, s.height, Buffer.from(s.pixels), s.fault);
  const {bounds, rects, desired, excluded, regions, translations} = structuredClone({
    bounds:s.bounds, rects:s.rects, desired:s.desired, excluded:s.excluded,
    regions:s.regions, translations:s.translations
  });
  const isBlankRect = rects.map(r => api.isBlankRect(img, r, bounds));
  const findBlankRect = api.findBlankRect(img, desired, excluded, bounds);
  const calls = [];
  async function measure(requests) {
    calls.push(structuredClone(requests));
    if (s.i % 71 === 31 && calls.length === 2) throw Error('Missing font');
    return requests.map(({id, text, width, fontSizes}) => ({id,
      measurements: fontSizes.map(fontSize => ({
        fontSize, glyphHeight: fontSize * 0.8,
        height: 8 + 1.2 * fontSize * Math.ceil(text.length * fontSize / (width - 8)),
        overflow: s.i % 37 === 23 && fontSize > 11
      }))
    })).reverse();
  }
  const planTranslations = await api.planTranslations({
    regions, translations, screenBounds:bounds, image:img, excluded, measure
  });
  return {isBlankRect, findBlankRect, planTranslations, calls};
}

(async () => {
  const counts = {seed: '0x' + seed.toString(16), scenes: 0, isBlankRect: 0, findBlankRect: 0,
    planTranslations: 0, matched: 0, mismatched: 0, noCrop: 0, dark: 0, light: 0, rejected: 0,
    placements: 0, cards: 0, missing: 0};
  for (let i = 0; i < 360; i++) {
    const s = makeScene(i);
    const expected = await execute(before, s), actual = await execute(after, s);
    counts.scenes++;
    if (s.fault === 'noCrop') counts.noCrop++;
    function compare(name, a, b, index = '') {
      counts[name]++;
      if (isDeepStrictEqual(a, b)) { counts.matched++; return; }
      if (++counts.mismatched <= 4) console.error(inspect({
        i, name, index, pattern:s.pattern, dpi:s.dpi, fault:s.fault, expected:a, actual:b
      }, {depth:6, maxArrayLength:4, compact:true}).slice(0, 2400));
    }
    expected.isBlankRect.forEach((value, j) => {
      counts[value.blank ? value.tone : 'rejected']++;
      compare('isBlankRect', value, actual.isBlankRect[j], j);
    });
    compare('findBlankRect', expected.findBlankRect, actual.findBlankRect);
    compare('planTranslations', expected.planTranslations, actual.planTranslations);
    // The calibration pass needs only glyphs. The preferred font size is
    // measured first and the remaining sizes may be skipped, never changed.
    assert.ok(actual.calls.length <= 3);
    if (expected.calls.length) {
      assert.deepEqual(actual.calls[0], expected.calls[0].map(r => ({...r, glyphOnly: true})));
    }
    if (expected.calls.length >= 2) {
      const all = expected.calls[1];
      assert.deepEqual(actual.calls[1], all.map(r => ({...r, fontSizes: r.fontSizes.slice(0, 1)})));
      for (const request of actual.calls[2] || []) {
        const reference = all.find(r => r.id === request.id);
        assert.deepEqual(request, {...reference, fontSizes: reference.fontSizes.slice(1)});
      }
    }
    if (expected.findBlankRect) counts.placements++;
    counts.cards += expected.planTranslations.cards.length;
    counts.missing += expected.planTranslations.missing.length;
  }
  console.log(JSON.stringify(counts, null, 2));
  assert.ok(counts.dark && counts.light && counts.rejected && counts.placements && counts.cards && counts.missing);
  assert.equal(counts.mismatched, 0, 'Observable layout differences');
})().catch(error => { console.error(error); process.exitCode = 1; });
