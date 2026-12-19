'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isBlankRect, findBlankRect, planTranslations } = require('../app/m1/screen-layout');

function frame(width, height, tone = 245, mark = false) {
  const data = Buffer.alloc(width * height * 4, tone);
  if (mark) data[4 * (Math.floor(height / 2) * width + 12)] -= 15;
  return { getSize: () => ({ width, height }), toBitmap: () => data,
    crop: r => frame(r.width, r.height, tone, mark) };
}
const bounds = { x: 0, y: 0, width: 480, height: 270 };
const options = {
  regions: [20, 240].map((x, id) => ({ id, glyphHeight: 24, rect: { x, y: 30, width: 150, height: 34 } })),
  translations: [{ index: 0, text: 'Hello' }, { index: 1, text: 'World' }],
  image: frame(480, 270), screenBounds: bounds
};
const measurements = requests => requests.map(r => ({ id: r.id, measurements: r.fontSizes.map(fontSize =>
  ({ fontSize, glyphHeight: fontSize, height: 40, overflow: false })) }));

test('RGB-only tiny marks reject both a crop and a map, including a low global edge count', () => {
  const rect = { x: 0, y: 0, width: 180, height: 156 };
  const img = frame(180, 156, 245, true);
  assert.equal(isBlankRect(img, rect, rect).reason, 'not-blank');
  delete img.crop;
  assert.equal(isBlankRect(img, rect, rect).reason, 'not-blank');
});

test('capture scaling and local crop validation must succeed before placement', () => {
  const rect = { x: 5.5, y: 15.25, width: 100.5, height: 50.5 };
  const img = frame(960, 540, 20);
  assert.deepEqual(isBlankRect(img, rect, bounds), { blank: true, tone: 'dark' });
  assert.equal(isBlankRect(frame(960, 530), rect, bounds).reason, 'capture-mismatch');
  img.crop = () => frame(10, 20);
  assert.equal(isBlankRect(img, rect, bounds).reason, 'crop-size-mismatch');
  assert.equal(findBlankRect(img, { width: 160, height: 72 }, [], bounds), null);
});

test('a fitting translation needs a glyph probe and one real size only', async () => {
  const calls = [];
  const result = await planTranslations({ ...options, measure(requests) {
    calls.push(requests); return measurements(requests);
  } });
  assert.deepEqual(result.cards.map(c => c.fontSize), [24, 24]);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].every(r => r.glyphOnly === true));
  assert.ok(calls[1].every(r => !r.glyphOnly && r.fontSizes.length === 1));
});

test('fallback sizes stay batched and in order without losing earlier placements', async () => {
  let calls = 0;
  const result = await planTranslations({ ...options, measure(requests) {
    calls++;
    const results = measurements(requests);
    if (calls === 2) for (const row of results) row.measurements[0].overflow = true;
    if (calls === 3) {
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[0].fontSizes, [23.5, 23, 22, 21.5, 21, 20.5]);
      results[1].measurements[0].overflow = true;
    }
    return results.reverse();
  } });
  assert.equal(calls, 3);
  assert.deepEqual(result.cards.map(c => c.fontSize), [23.5, 23]);
});

test('a failed fallback renderer only affects paragraphs that need it', async () => {
  let calls = 0;
  const result = await planTranslations({ ...options, measure(requests) {
    if (++calls === 3) throw Error('unavailable');
    const results = measurements(requests);
    if (calls === 2) results[1].measurements[0].overflow = true;
    return results;
  } });
  assert.deepEqual(result.cards.map(c => c.id), [0]);
  assert.equal(result.missing[0].code, 'measurement-unavailable');
});

test('cancelling measurement prevents pixel analysis and stale placements', async () => {
  const ctrl = new AbortController();
  let touched = false;
  await assert.rejects(planTranslations({ ...options, signal: ctrl.signal,
    image: { getSize() { touched = true; } },
    measure(requests) { ctrl.abort(); return measurements(requests); }
  }), { name: 'AbortError' });
  assert.equal(touched, false);
});
