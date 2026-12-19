'use strict';

// One worker, one request on the wire and at most one waiting caller. The
// deadline includes queueing. No response, text or image cache across calls.
const MAX_INPUT = 48 * 1024 * 1024;
const MAX_OUTPUT = 2 * 1024 * 1024;
const abortError = () => Object.assign(new Error('本次文字识别已取消'), { name: 'AbortError' });
const badFrame = () => new Error('本地文字识别返回格式异常');

function createOcrSession({ start, log = () => {}, timeoutMs = 60000, idleMs = 60000 }) {
  let worker = null, active = null, waiting = null, idleTimer, sequence = 0, disposed = false;

  function stop() {
    clearTimeout(idleTimer);
    const child = worker;
    worker = null; // Late events from this process cannot affect its successor.
    if (!child) return;
    try { child.stdin.destroy(); } catch (_) {}
    try { child.kill(); } catch (_) {}
  }

  function retireWhenIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(stop, idleMs);
    idleTimer.unref();
  }

  function finish(job, error, result) {
    if (job !== active && job !== waiting) return;
    clearTimeout(job.timer);
    job.signal?.removeEventListener('abort', job.cancel);
    job.input = null;
    job.chunks.length = 0;
    if (error) job.reject(error);
    else job.resolve(result);
    if (job === waiting) { waiting = null; return; }

    active = null;
    if (error) stop();
    if (waiting) {
      const next = waiting;
      waiting = null;
      dispatch(next);
    } else if (worker) retireWhenIdle();
  }

  function receive(chunk) {
    const job = active;
    if (!job) { stop(); return; }
    const end = chunk.indexOf(10);
    // The worker cannot legitimately send a second frame before the next write.
    if (end !== -1 && end !== chunk.length - 1) return finish(job, badFrame());
    const bytes = end === -1 ? chunk : chunk.subarray(0, end);
    job.size += bytes.length;
    if (job.size > MAX_OUTPUT) return finish(job, new Error('本地识别结果过大，请缩小选区'));
    job.chunks.push(bytes);
    if (end === -1) return;

    let result;
    try {
      result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(job.chunks, job.size)));
    } catch (_) { return finish(job, badFrame()); }
    if (result?.version !== 2 || result.requestId !== job.id) return finish(job, badFrame());
    if (result.ok !== true) {
      if (typeof result.code === 'string' && /^ocr-[a-z-]{1,50}$/.test(result.code)) log('OCR_FAILURE code=' + result.code);
      return finish(job, new Error(result.code === 'ocr-output-limit' ?
        '本地识别结果过大，请缩小选区' : '本地文字识别未完成，请检查资源是否完整'));
    }
    if (!Array.isArray(result.regions) || result.regions.length !== job.regionIds.length ||
        result.regions.some((item, i) => item?.id !== job.regionIds[i])) return finish(job, badFrame());
    finish(job, null, result);
  }

  function launch() {
    const child = worker = start();
    function failed() {
      if (child !== worker) return;
      if (active) finish(active, new Error('本地文字识别组件已中断，请重试'));
      else stop();
    }
    child.on('error', failed);
    child.on('close', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    child.stdout.on('data', chunk => { if (child === worker) receive(chunk); });
  }

  // Launching starts model initialization, with no request or stdin write.
  // A failed warm-up must not prevent lazy launch on the next real request.
  function prepare() {
    if (disposed) return false;
    if (active) return true;
    try {
      if (!worker) launch();
      // A new selection near the prior deadline gets a full idle interval.
      retireWhenIdle();
      return true;
    } catch (_) { stop(); return false; }
  }

  function dispatch(job) {
    active = job;
    clearTimeout(idleTimer);
    try {
      if (!worker) launch();
      worker.stdin.write(job.input + '\n', 'utf8');
      job.input = null;
    } catch (_) { finish(job, new Error('本地文字识别组件无法启动')); }
  }

  function run(regions, signal) {
    if (disposed || signal?.aborted) return Promise.reject(abortError());
    if (waiting) return Promise.reject(new Error('本地识别正在处理其他选区，请稍后重试'));
    const id = ++sequence;
    const input = JSON.stringify({ version: 2, requestId: id, regions });
    if (Buffer.byteLength(input) > MAX_INPUT) return Promise.reject(new Error('识别画面过大，请缩小选区'));
    return new Promise((resolve, reject) => {
      const job = { id, input, signal, resolve, reject, regionIds: regions.map(region => String(region.id)),
        chunks: [], size: 0 };
      job.cancel = () => finish(job, abortError());
      signal?.addEventListener('abort', job.cancel, { once: true });
      job.timer = setTimeout(() => finish(job, new Error('本地文字识别等待超时，请缩小选区后重试')), timeoutMs);
      if (active) waiting = job;
      else dispatch(job);
    });
  }

  function dispose() {
    disposed = true;
    if (waiting) waiting.cancel();
    if (active) active.cancel();
    stop();
  }

  return { prepare, run, dispose };
}

module.exports = { createOcrSession, abortError, MAX_INPUT };
