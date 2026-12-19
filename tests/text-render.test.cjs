'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../app/m1/text-render.js'), 'utf8');

// Instrument ordering and reuse. Actual font metrics are browser-specific.
function renderer() {
  const events = [], markup = [];
  class Box {
    style = {};
    set innerHTML(html) { markup.push(html); this.content = html; }
    cloneNode(deep) {
      assert.equal(deep, true);
      return Object.assign(new Box(), this, { style: { ...this.style } });
    }
    getBoundingClientRect() {
      events.push('read:' + this.style.fontSize);
      return { height: parseFloat(this.style.fontSize) * 1.3 };
    }
    get scrollHeight() { return 18; }
    get scrollWidth() { return parseFloat(this.style.fontSize) * 5; }
    get clientWidth() { return parseFloat(this.style.width); }
  }
  const root = {
    replaceChildren(fragment) {
      events.push(fragment ? 'mount:' + fragment.nodes.length : 'clear');
      this.nodes = fragment?.nodes || [];
    },
    getBoundingClientRect() { events.push('layout'); }
  };
  const document = {
    getElementById: () => root,
    createDocumentFragment: () => ({
      nodes: [], get firstChild() { return this.nodes[0]; },
      appendChild(element) { this.nodes.push(element); }
    }),
    createElement(tag) {
      if (tag === 'div') return new Box();
      assert.equal(tag, 'canvas');
      events.push('canvas');
      return { getContext: () => ({
        measureText(sample) {
          events.push('ink:' + sample);
          return { actualBoundingBoxAscent: parseFloat(this.font.split(' ')[1]), actualBoundingBoxDescent: 2 };
        }
      }) };
    },
    fonts: { get ready() { return Promise.resolve().then(() => events.push('fonts')); } }
  };
  const window = { katex: { renderToString(value, options) {
    assert.equal(options.trust, false);
    events.push('math:' + value);
    return '<span>' + value + '</span>';
  } } };
  vm.runInNewContext(source, { window, document });
  return { measure: window.PPTText.measureBatch, document, events, root, markup };
}

test('math and markup are parsed once per paragraph, layout precedes font readiness and size reads', async () => {
  const { measure, events, root, markup } = renderer();
  const results = await measure([
    { id: 'a', text: '<b> $x$', width: 100, fontSizes: [7, 12, 25, 129] },
    { id: 'b', text: '字', width: 90, fontSizes: [16.5] }
  ]);
  assert.deepEqual(markup, ['&lt;b&gt; <span>x</span>', '字']);
  assert.deepEqual(events, ['math:x', 'mount:3', 'layout', 'fonts', 'canvas',
    'ink:<b>$x$', 'read:12px', 'ink:<b>$x$', 'read:25px', 'ink:字', 'read:16.5px', 'clear']);
  assert.deepEqual(structuredClone(results), [
    { id: 'a', measurements: [
      { fontSize: 12, width: 100, height: 19, overflow: false, glyphHeight: 14 },
      { fontSize: 25, width: 100, height: 34, overflow: true, glyphHeight: 27 }
    ] },
    { id: 'b', measurements: [{ fontSize: 16.5, width: 90, height: 23, overflow: false, glyphHeight: 18.5 }] }
  ]);
  assert.equal(root.nodes.length, 0);
});

test('calibration uses the same canvas metrics without parsing math or mounting sample nodes', async () => {
  const { measure, events } = renderer();
  const [result] = await measure([{ id: 1, text: ' $x$ ', width: 80, glyphOnly: true, fontSizes: [32] }]);
  assert.deepEqual(structuredClone(result), { id: '1', measurements: [{ fontSize: 32, glyphHeight: 34 }] });
  assert.deepEqual(events, ['fonts', 'canvas', 'ink:$x$', 'clear']);
});

test('font failure clears all mounted text before the next batch', async () => {
  const { document, measure, root } = renderer();
  document.fonts = { ready: Promise.reject(new Error('font error')) };
  await assert.rejects(measure([{ id: 1, text: 'private', width: 90, fontSizes: [16] }]), /font error/);
  assert.equal(root.nodes.length, 0);
});
