'use strict';

// Two access patterns over the same BGRA frame. Searches need rectangle sums;
// an exact crop is consumed once and needs only one row of edge counters.
const unavailable = (reason = 'analysis-unavailable') => ({ unavailable: true, reason });
const notBlank = () => ({ blank: false, reason: 'not-blank' });
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function imageMatchesBounds(size, bounds) {
  if (!size || !bounds || ![size.width, size.height, bounds.width, bounds.height]
    .every(n => Number.isFinite(n) && n > 0)) return false;
  // Compare before integer resize. Allow two source pixels on the shorter axis.
  return Math.abs(size.width * bounds.height - size.height * bounds.width) <=
    2 * Math.max(bounds.width, bounds.height);
}

function sample(image, bounds, extent) {
  if (!image || !bounds) return unavailable();
  try {
    if (image.isEmpty?.()) return unavailable();
    const size = image.getSize(1);
    if (!size.width || !size.height) return unavailable();
    if (!imageMatchesBounds(size, bounds)) return unavailable('capture-mismatch');
    const scale = Math.min(1, extent / size.width, extent / size.height);
    const scaled = scale < 1 ? image.resize({
      width: Math.max(1, Math.round(size.width * scale)),
      height: Math.max(1, Math.round(size.height * scale)), quality: 'good'
    }) : image;
    const { width: sw, height: sh } = scaled.getSize(1);
    const bytes = scaled.toBitmap({ scaleFactor: 1 });
    if (!Number.isInteger(sw) || !Number.isInteger(sh) || sw < 1 || sh < 1 ||
        bytes?.length !== sw * sh * 4) return unavailable('capture-mismatch');
    // Windows x64 uses little-endian BGRA. Avoid copying aligned Electron buffers.
    const data = bytes instanceof Uint8Array && bytes.byteOffset % 4 === 0 ? bytes : Uint8Array.from(bytes);
    return { sw, sh, pixels: new Uint32Array(data.buffer, data.byteOffset, sw * sh) };
  } catch (_) { return unavailable(); }
}

function luminance(p) {
  return 0.0722 * (p & 255) + 0.7152 * ((p >>> 8) & 255) + 0.2126 * ((p >>> 16) & 255);
}

function different(a, b) {
  return a !== b && (Math.abs((a & 255) - (b & 255)) > 14 ||
    Math.abs(((a >>> 8) & 255) - ((b >>> 8) & 255)) > 14 ||
    Math.abs(((a >>> 16) & 255) - ((b >>> 16) & 255)) > 14);
}

function edge(pixels, i, stride) {
  const p = pixels[i];
  return different(p, pixels[i - 1]) || different(p, pixels[i + 1]) ||
    different(p, pixels[i - stride]) || different(p, pixels[i + stride]);
}

function stats(sum, squares, edges, area) {
  const mean = sum / area;
  const variance = Math.max(0, squares / area - mean * mean);
  if (variance > 20 || edges > Math.min(10, area * 0.001)) return notBlank();
  return { blank: true, tone: mean < 130 ? 'dark' : 'light', variance, edgeCount: edges };
}

function checkCrop(image, bounds) {
  const frame = sample(image, bounds, 960);
  if (frame.unavailable) return { blank: false, reason: frame.reason };
  const { sw, sh, pixels } = frame;
  if (sw < 8 || sh < 8) return { blank: false, reason: 'analysis-unavailable' };
  const tiles = new Uint8Array(Math.ceil(sw / 8));
  const limit = Math.min(10, sw * sh * 0.001);
  let sum = 0, squares = 0, edges = 0;
  for (let y = 0; y < sh; y++) {
    if (!(y % 8)) tiles.fill(0);
    let row = 0, rowSquares = 0;
    for (let x = 0, i = y * sw; x < sw; x++, i++) {
      if (x && y && x < sw - 1 && y < sh - 1 && edge(pixels, i, sw)) {
        if (++edges > limit || ++tiles[x >>> 3] > 2) return notBlank();
      }
      const value = luminance(pixels[i]);
      row += value;
      rowSquares += value * value;
    }
    // Preserve the original integral map's floating-point addition order.
    sum += row;
    squares += rowSquares;
  }
  return stats(sum, squares, edges, sw * sh);
}

function analyseImage(image, bounds, extent = 640) {
  const frame = sample(image, bounds, extent);
  if (frame.unavailable) return frame;
  const { sw, sh, pixels } = frame;
  const stride = sw + 1, length = stride * (sh + 1);
  const sums = new Float64Array(length), squares = new Float64Array(length);
  const edges = new Uint32Array(length);
  // Build all three summed-area tables in one traversal. No per-pixel objects,
  // temporary luminance planes or callback allocations.
  for (let y = 0; y < sh; y++) {
    let row = 0, rowSquares = 0, rowEdges = 0;
    for (let x = 0, i = y * sw, j = (y + 1) * stride + 1; x < sw; x++, i++, j++) {
      const value = luminance(pixels[i]);
      row += value;
      rowSquares += value * value;
      if (x && y && x < sw - 1 && y < sh - 1 && edge(pixels, i, sw)) rowEdges++;
      sums[j] = sums[j - stride] + row;
      squares[j] = squares[j - stride] + rowSquares;
      edges[j] = edges[j - stride] + rowEdges;
    }
  }
  return { sw, sh, sums, squares, edges };
}

function areaSum(table, stride, x, y, right, bottom) {
  return table[bottom * stride + right] - table[y * stride + right] -
    table[bottom * stride + x] + table[y * stride + x];
}

// The caller has already checked the logical rectangle against the display.
function assessBlank(map, rect, bounds) {
  if (map.unavailable) return { blank: false, reason: map.reason };
  const { sw, sh, sums, squares, edges } = map;
  const sx = clamp(Math.floor((rect.x - bounds.x) * sw / bounds.width), 0, sw - 1);
  const sy = clamp(Math.floor((rect.y - bounds.y) * sh / bounds.height), 0, sh - 1);
  const ex = clamp(Math.ceil((rect.x + rect.width - bounds.x) * sw / bounds.width), sx + 1, sw);
  const ey = clamp(Math.ceil((rect.y + rect.height - bounds.y) * sh / bounds.height), sy + 1, sh);
  const rw = ex - sx, rh = ey - sy, stride = sw + 1;
  if (rw < 8 || rh < 8) return { blank: false, reason: 'analysis-unavailable' };
  const edgeCount = areaSum(edges, stride, sx, sy, ex, ey);
  if (edgeCount > 10) return notBlank();
  const result = stats(areaSum(sums, stride, sx, sy, ex, ey),
    areaSum(squares, stride, sx, sy, ex, ey), edgeCount, rw * rh);
  // No individual tile can have more edges than the whole candidate.
  if (!result.blank || edgeCount <= 2) return result;
  for (let y = sy; y < ey; y += 8) {
    for (let x = sx; x < ex; x += 8) {
      if (areaSum(edges, stride, x, y, Math.min(x + 8, ex), Math.min(y + 8, ey)) > 2) return notBlank();
    }
  }
  return result;
}

module.exports = { imageMatchesBounds, analyseImage, assessBlank, checkCrop };
