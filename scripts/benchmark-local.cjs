'use strict';

// Run with Node. The Electron child uses an isolated profile, test slides drawn
// in memory and the existing local models. No classroom data or cloud calls.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const appDir = path.join(root, 'app');
const baseline = '7b831ba5d5da551482d9bde8db8535a04d34382c';
const modes = ['all', 'layout', 'ocr'];

function launch(mode) {
  assert(modes.includes(mode), 'Expected all, layout or ocr');
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  const dir = fs.mkdtempSync(path.join(work, 'benchmark-'));
  try {
    const files = ['screen-layout.js', 'text-render.js', 'text-measurer.js',
      'local-ocr.js', 'ocr-lines.js', 'ocr-worker.py'];
    for (const file of files) {
      let src = execFileSync('git', ['show', baseline + ':app/m1/' + file], { cwd: root, encoding: 'utf8' });
      // Redirect only resource paths in this detached copy of the baseline.
      if (file === 'local-ocr.js') src = src.replace("path.resolve(__dirname, '..', 'ocr-runtime')",
        JSON.stringify(path.join(appDir, 'ocr-runtime')));
      if (file === 'text-measurer.js') src = src.replace("path.join(__dirname, 'text-measure.html')",
        JSON.stringify(path.join(appDir, 'm1', 'text-measure.html')));
      fs.writeFileSync(path.join(dir, file), src);
    }
    const env = { ...process.env, TEMP: dir, TMP: dir, PPT_BENCH_DIR: dir, PPT_BENCH_MODE: mode };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('../app/node_modules/electron'), ['--user-data-dir=' + path.join(dir, 'profile'),
      '--disable-gpu', __filename], { env, cwd: root, windowsHide: true, stdio: 'inherit' });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, 'Electron benchmark failed');
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
    console.log('Baseline', baseline.slice(0, 7), 'vs working tree |', report.host);
    console.table(report.rows);
    // Classification is by throughput on a fixed workload, including cold
    // starts in every OCR sequence. Other timings are reported separately.
    for (const row of report.rows.filter(r => r.gate)) {
      if (row.speedup < 2) { console.error('Below 2x:', row.task); process.exitCode = 1; }
    }
  } finally {
    if (path.dirname(dir) === work && path.basename(dir).startsWith('benchmark-') && !fs.lstatSync(dir).isSymbolicLink()) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

async function benchmark(dir, mode) {
  const { app, BrowserWindow, nativeImage } = require('electron');
  const { performance } = require('node:perf_hooks');
  const rows = [];
  function median(samples) {
    const sorted = [...samples].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  const round = n => +n.toFixed(3);
  function report(task, times, gate = false) {
    const [before, after] = times.map(median);
    rows.push({ task, n: times[0].length, before_ms: round(before), after_ms: round(after),
      speedup: Math.floor(before / after * 1000) / 1000, gate });
  }
  await app.whenReady();
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false,
    contextIsolation: true, backgroundThrottling: false } });
  const contents = window.webContents;
  await contents.loadFile(path.join(appDir, 'm1', 'text-measure.html'));
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  const labels = ['Linear algebra', 'Energy and motion', 'Classroom example', 'The speed of light', 'Review questions'];
  const regions = labels.map((_, id) => ({ id, rect: { x: 74, y: 42 + id * 198, width: 650, height: 72 },
    glyphHeight: 34, confidence: 1 }));
  const translations = ['线性代数', '能量与运动', '课堂例题', '光速', '复习问题'].map((text, index) => ({ index, text }));
  const png = await contents.executeJavaScript('(' + function draw(titles) {
    const canvas = document.createElement('canvas');
    canvas.width = 1920; canvas.height = 1080;
    const c = canvas.getContext('2d');
    c.fillStyle = '#fafafa'; c.fillRect(0, 0, 1920, 1080);
    c.fillStyle = '#182c49'; c.font = '44px Arial';
    titles.forEach((label, i) => c.fillText(label, 84, 92 + i * 198));
    c.fillStyle = '#3373ae'; c.fillRect(1100, 90, 690, 16);
    for (let i = 0; i < 6; i++) c.fillRect(1100 + i * 100, 500 - 51 * i, 66, 90 + 51 * i);
    return canvas.toDataURL('image/png');
  } + ')(' + JSON.stringify(labels) + ')');
  const image = nativeImage.createFromDataURL(png);
  assert.deepEqual(image.getSize(1), { width: 1920, height: 1080 });
  const targets = [dir, path.join(appDir, 'm1')].map((folder, i) => {
    const layout = require(path.join(folder, 'screen-layout.js'));
    // Both versions use the same CSS, local fonts and Electron. Override only
    // the renderer script in the baseline's own isolated measuring window.
    class MeasureWindow extends BrowserWindow {
      async loadFile(file) {
        await super.loadFile(file);
        if (!i) await this.webContents.executeJavaScript(fs.readFileSync(path.join(folder, 'text-render.js'), 'utf8'));
      }
    }
    const measurer = require(path.join(folder, 'text-measurer.js')).createTextMeasurer({ BrowserWindow: MeasureWindow });
    const ocr = require(path.join(folder, 'local-ocr.js'));
    const plan = (sources, texts) => layout.planTranslations({ image, screenBounds: bounds,
      regions: sources, translations: texts, measure: measurer.measure });
    return { layout, plan, measurer, ocr };
  });
  async function compare(name, count, run) {
    const times = [[], []];
    for (let n = -3; n < count; n++) {
      const outputs = [];
      for (const i of n % 2 ? [0, 1] : [1, 0]) {
        const start = performance.now();
        outputs[i] = await run(targets[i]);
        if (n >= 0) times[i].push(performance.now() - start);
      }
      assert.deepEqual(outputs[1], outputs[0], name + ' outputs changed');
    }
    report(name, times, true);
  }
  try {
    if (mode !== 'ocr') {
      await compare('answer position', 21, ({ layout }) => {
        const rect = layout.findBlankRect(image, { width: 560, height: 196 }, regions, bounds);
        assert(rect); return rect;
      });
      await compare('blank crop', 41, ({ layout }) => layout.isBlankRect(image,
        { x: 1100, y: 740, width: 560, height: 196 }, bounds));
      await compare('occupied crop', 41, ({ layout }) => layout.isBlankRect(image,
        { x: 74, y: 42, width: 560, height: 196 }, bounds));
      const math = translations.map(item => ({ ...item, text: item.text + ' $a^2+b^2=c^2$' }));
      await compare('5 translations + math', 21, async ({ plan }) => {
        const layout = await plan(regions, math);
        assert.equal(layout.cards.length, 5); return layout;
      });
    }
    if (mode !== 'layout') {
      const cold = [[], []], next = [[], []], series = [[], []], prepared = [];
      for (let n = 0; n < 5; n++) {
        const results = [[], []];
        for (const i of n % 2 ? [1, 0] : [0, 1]) {
          const client = targets[i].ocr.createLocalOCR();
          try {
            assert(client.available(), 'Prepare the local OCR runtime first');
            let total = 0;
            for (const region of regions) {
              const start = performance.now();
              const result = await client.recognize({ image, bounds, regions: [region], snapshotId: region.id });
              const ms = performance.now() - start;
              (region.id === 0 ? cold : next)[i].push(ms);
              total += ms;
              assert(result.regions[0]?.text?.length, result.diagnostic || result.regions[0]?.error);
              results[i].push(result);
            }
            series[i].push(total);
          } finally { client.dispose(); }
        }
        assert.deepEqual(results[1], results[0], 'OCR output changed');
        // Model the delay from opening the translation tool to finishing
        // a selection. Separately report the wait *after* selection, never
        // include this head start in the cold or five-call throughput gate.
        const primed = targets[1].ocr.createLocalOCR();
        try {
          assert(primed.prepare());
          await new Promise(resolve => setTimeout(resolve, 2500));
          const start = performance.now();
          const result = await primed.recognize({ image, bounds, regions: [regions[0]], snapshotId: 0 });
          prepared.push(performance.now() - start);
          assert.deepEqual(result, results[0][0], 'Priming changed OCR output');
        } finally { primed.dispose(); }
      }
      report('OCR first', cold);
      report('OCR after 2.5s selection', [cold[0], prepared]);
      report('OCR subsequent', next, true);
      report('OCR 5 calls incl. first', series, true);
    }
    const host = require('node:os').cpus()[0].model + ' | Electron ' + process.versions.electron;
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ host, rows }));
  } finally {
    targets.forEach(t => t.measurer.dispose());
    window.destroy();
  }
}

if (process.versions.electron) {
  const { app } = require('electron');
  benchmark(process.env.PPT_BENCH_DIR, process.env.PPT_BENCH_MODE)
    .then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else launch(process.argv[2] || 'all');
