#!/usr/bin/env node
/**
 * TransLens 折翼 · npm run icons [-- --out <dir>]
 * 使用 Node 标准库重建工具栏图标。几何对应 docs/brand/foldwing/{symbol,small}.svg。
 * 标准版保持 60° 斜切，16px 版将横笔和底边对齐像素，增大中间留白。
 */
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ *
 * CRC-32（PNG 每个 chunk 都要）
 * ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

/** 按字节算 CRC-32（PNG 规范要求的那个：先取反、最后再取反）。 */
function crc32(bytes) {
  let c = ~0;
  for (const b of bytes) c = (c >>> 8) ^ CRC_TABLE[(c ^ b) & 0xff];
  return ~c >>> 0;
}

// 256 单位画布。横笔由左右两个四分之一圆与中间的矩形组成。
const standard = {
  left: 8, right: 248, top: 28, bar: 88, foot: 76,
  inner: 164, outer: 240, base: 170, bottom: 228, heel: 100.491,
  orange: [201, 78, 32],
};
const small = {
  left: 0, right: 256, top: 32, bar: 96, foot: 80,
  inner: 176, outer: 240, base: 160, bottom: 224, heel: 112,
  orange: [217, 88, 35],
};
const amber = [245, 128, 56];
const slope = 1 / Math.sqrt(3);

function inBar(x, y, g) {
  if (y < g.top || y >= g.bar) return false;
  const r = g.bar - g.top;
  if (x < g.left + r) return (x - g.left - r) ** 2 + (y - g.bar) ** 2 <= r ** 2;
  if (x > g.right - r) return (x - g.right + r) ** 2 + (y - g.top) ** 2 <= r ** 2;
  return true;
}

function inkAt(x, y, g) {
  if (y >= g.bottom) return null;
  if (y < g.bar) return inBar(x, y, g) ? g.orange : null;
  const cut = (g.bottom - y) * slope;
  if (x >= 64 && x < g.foot + cut) return g.orange;
  if (x < g.heel + cut) return null;
  if (x <= g.inner) return amber;
  if (y < g.base) return null;
  const r = g.bottom - g.base;
  return x <= g.outer - r || (x - g.outer + r) ** 2 + (y - g.base) ** 2 <= r ** 2 ? amber : null;
}

// 两翼间距在各输出尺寸均大于一个像素，对每个像素只需计算覆盖率。
function renderIcon(size) {
  const g = size === 16 ? small : standard;
  const samples = 16;
  const step = 256 / (size * samples);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hits = 0;
      let ink;
      for (let j = 0; j < samples; j++) {
        for (let i = 0; i < samples; i++) {
          const color = inkAt((x * samples + i + 0.5) * step, (y * samples + j + 0.5) * step, g);
          if (color) { hits++; ink = color; }
        }
      }
      if (ink) pixels.set([...ink, Math.round(255 * hits / samples ** 2)], (y * size + x) * 4);
    }
  }
  return pixels;
}

/* ------------------------------------------------------------------ *
 * PNG 编码（签名 + IHDR + IDAT + IEND，RGBA / 8 位）
 * ------------------------------------------------------------------ */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 一个 PNG chunk：长度 + 类型 + 数据 + CRC（CRC 覆盖类型与数据）。 */
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/** RGBA 像素 → 合法 PNG 字节。每行前缀一个 0（filter type: None）。 */
function encodePng(pixels, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 6; // 颜色类型：RGBA
  ihdr[10] = 0; // 压缩方法：deflate
  ihdr[11] = 0; // 过滤方法：标准
  ihdr[12] = 0; // 非隔行

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------------------------------------------ *
 * 自检：把写出来的文件重新读回来逐项核对
 * ------------------------------------------------------------------ */

class CheckFailure extends Error {}

function assert(condition, message) {
  if (!condition) throw new CheckFailure(message);
}

function pixelAt(pixels, size, x, y) {
  const offset = (y * size + x) * 4;
  return [pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3]];
}

/** 解析 PNG：校验签名与每个 chunk 的 CRC，返回 IHDR 字段与解压后的像素。 */
function decodePng(bytes, label) {
  assert(bytes.length > PNG_SIGNATURE.length, `${label}: 文件比 PNG 签名还短`);
  assert(PNG_SIGNATURE.equals(bytes.subarray(0, 8)), `${label}: PNG 签名不对（应为 89 50 4E 47 …）`);

  let offset = 8;
  let header = null;
  let pixels = null;

  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    assert(dataEnd + 4 <= bytes.length, `${label}: chunk ${type} 越界`);

    const data = bytes.subarray(dataStart, dataEnd);
    const expected = bytes.readUInt32BE(dataEnd);
    const actual = crc32(bytes.subarray(offset + 4, dataEnd));
    assert(
      expected === actual,
      `${label}: chunk ${type} 的 CRC 不对（文件里是 ${expected.toString(16)}，算出来是 ${actual.toString(16)}）`,
    );

    if (type === 'IHDR') {
      assert(length === 13, `${label}: IHDR 长度应为 13，实际 ${length}`);
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      pixels = pixels === null ? inflateSync(data) : Buffer.concat([pixels, inflateSync(data)]);
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  assert(header !== null, `${label}: 没有 IHDR`);
  assert(pixels !== null, `${label}: 没有 IDAT`);
  return { header, pixels };
}

function verifyIcon(bytes, size, label) {
  const { header, pixels } = decodePng(bytes, label);

  assert(header.width === size, `${label}: IHDR 宽度应为 ${size}，实际 ${header.width}`);
  assert(header.height === size, `${label}: IHDR 高度应为 ${size}，实际 ${header.height}`);
  assert(header.bitDepth === 8, `${label}: 位深应为 8，实际 ${header.bitDepth}`);
  assert(header.colorType === 6, `${label}: 颜色类型应为 6（RGBA），实际 ${header.colorType}`);
  assert(header.compression === 0 && header.filter === 0 && header.interlace === 0, `${label}: IHDR 压缩/过滤/隔行字段应为 0`);
  assert(
    pixels.length === (size * 4 + 1) * size,
    `${label}: 解压后应为 ${(size * 4 + 1) * size} 字节（每行含 1 字节 filter），实际 ${pixels.length}`,
  );

  const stride = size * 4 + 1;
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    assert(pixels[y * stride] === 0, `${label}: 第 ${y} 行的 filter 字节不是 0（本脚本只写 None）`);
    pixels.copy(rgba, y * size * 4, y * stride + 1, y * stride + 1 + size * 4);
  }

  const orange = size === 16 ? small.orange : standard.orange;
  const check = (x, y, expected) => {
    const pixel = pixelAt(rgba, size, Math.floor(x * size), Math.floor(y * size));
    assert(pixel.every((value, i) => value === expected[i]), label + ': 颜色或轮廓异常 @ ' + [x, y]);
  };
  const clear = [0, 0, 0, 0];
  for (const x of [0, 0.999]) for (const y of [0, 0.999]) check(x, y, clear);
  check(0.5, 0.22, [...orange, 255]);
  check(0.29, 0.5, [...orange, 255]);
  check(0.67, 0.77, [...amber, 255]);
  check(0.515, 0.595, clear);
  return { bytes: bytes.length };
}

const SIZES = [16, 32, 48, 128];

/** 解析 `--out <dir>`；缺省是仓库根的 `src/icons`。 */
function resolveOutDir(argv) {
  const flag = argv.indexOf('--out');
  if (flag === -1) return join(REPO_ROOT, 'src', 'icons');
  const value = argv[flag + 1];
  if (value === undefined || value.startsWith('--')) throw new Error('--out 后面必须跟一个目录路径');
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

function main() {
  const outDir = resolveOutDir(process.argv.slice(2));
  mkdirSync(outDir, { recursive: true });
  console.log(`生成扩展图标 → ${outDir}`);

  const summary = [];
  for (const size of SIZES) {
    const file = join(outDir, `${size}.png`);
    writeFileSync(file, encodePng(renderIcon(size), size));

    // 自检读的是**磁盘上的文件**，不是内存里那份 buffer。
    const report = verifyIcon(readFileSync(file), size, `${size}.png`);
    summary.push(report);
    console.log(
      `  ✓ ${size}.png  ${report.bytes} 字节`,
    );
  }

  console.log('');
  console.log(`✓ ${summary.length} 张图标生成并自检通过（PNG 签名 / 各 chunk CRC / IHDR 尺寸 / 四角透明 / 双色折翼 / 斜切留白）`);
  console.log('  manifest.json 通过 icons 与 action.default_icon 引用 icons/<尺寸>.png（相对 dist 根）。');
}

/*
 * 只有**直接执行**时才生成图标；被 import（比如测试）时什么都不做。
 */
const isDirectRun =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    main();
  } catch (error) {
    if (error instanceof CheckFailure) {
      console.error(`✗ 图标自检失败：${error.message}`);
    } else {
      console.error(`✗ 生成图标失败：${error instanceof Error ? error.message : String(error)}`);
    }
    process.exitCode = 1;
  }
}
