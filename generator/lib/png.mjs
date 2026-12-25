// PNG validation and normalization for GRUB's PNG reader.
//
// GRUB 2.14's png.c accepts 8/16-bit RGB/RGBA/palette PNGs but rejects
// interlaced files and grayscale color types. To stay on the conservative,
// verified path we require 8-bit truecolor RGB (color type 2), non-interlaced,
// exact target dimensions, and convert with Pillow only when a screenshot
// deviates from that profile.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class PngError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PngError';
  }
}

export function pngInfo(filePath) {
  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch (err) {
    throw new PngError(`cannot read PNG ${filePath}: ${err.message}`);
  }
  if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIG)) {
    throw new PngError(`not a PNG file: ${filePath}`);
  }
  const chunkLength = data.readUInt32BE(8);
  const chunkType = data.subarray(12, 16).toString('latin1');
  if (chunkType !== 'IHDR' || chunkLength !== 13) {
    throw new PngError(`PNG has no valid IHDR chunk: ${filePath}`);
  }
  return {
    width: data.readUInt32BE(16),
    height: data.readUInt32BE(20),
    bitDepth: data[24],
    colorType: data[25],
    compression: data[26],
    filter: data[27],
    interlace: data[28],
    bytes: data.length,
  };
}

export function describePng(info) {
  const colorNames = {
    0: 'grayscale',
    2: 'RGB',
    3: 'palette',
    4: 'grayscale+alpha',
    6: 'RGBA',
  };
  const color = colorNames[info.colorType] ?? `color-type-${info.colorType}`;
  const interlace = info.interlace === 0 ? 'non-interlaced' : 'interlaced';
  return `${info.width}x${info.height} ${info.bitDepth}-bit ${color} ${interlace}`;
}

export function isGrubSafePng(info, width, height) {
  return (
    info.width === width &&
    info.height === height &&
    info.bitDepth === 8 &&
    info.colorType === 2 &&
    info.interlace === 0
  );
}

function normalizeWithPillow(src, dst) {
  const script = `
import sys
from PIL import Image
src, dst = sys.argv[1], sys.argv[2]
with Image.open(src) as im:
    rgb = im.convert("RGB")
    rgb.save(dst, "PNG", optimize=False)
`;
  const proc = spawnSync(process.env.PYTHON || 'python3', ['-c', script, src, dst], {
    encoding: 'utf8',
  });
  if (proc.error) {
    throw new PngError(
      `PNG needs normalization but python3/Pillow could not be run: ${proc.error.message}`,
    );
  }
  if (proc.status !== 0) {
    throw new PngError(
      `PNG normalization failed (${proc.status}): ${(proc.stderr || '').trim()}`,
    );
  }
}

// Validate TMP as an exact WxH GRUB-safe PNG, normalize if needed, then move it
// into place atomically.
export function finalizePng(tmpPath, finalPath, width, height) {
  let info = pngInfo(tmpPath);

  if (info.width !== width || info.height !== height) {
    throw new PngError(
      `screenshot has wrong dimensions: got ${info.width}x${info.height}, expected ${width}x${height}`,
    );
  }

  if (!isGrubSafePng(info, width, height)) {
    const converted = `${tmpPath}.rgb.png`;
    try {
      normalizeWithPillow(tmpPath, converted);
      info = pngInfo(converted);
      if (!isGrubSafePng(info, width, height)) {
        throw new PngError(
          `PNG normalization did not produce an 8-bit RGB non-interlaced ${width}x${height} image (got ${describePng(info)})`,
        );
      }
      fs.renameSync(converted, tmpPath);
    } finally {
      if (fs.existsSync(converted)) fs.unlinkSync(converted);
    }
  }

  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  fs.renameSync(tmpPath, finalPath);
  return { ...pngInfo(finalPath), tmpPath };
}
