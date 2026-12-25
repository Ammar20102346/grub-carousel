// Image card source handling for GRUB Carousel.
//
// Supported source formats: PNG, JPEG and WebP. Source dimensions are parsed
// from the file headers before generation so upscaling can be detected and
// surfaced to the user instead of silently stretching an image. Rendering
// composes the image onto an exact-size canvas with `object-fit: contain`
// (never cropped or stretched) and either a neutral or blurred background.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { renderPage } from './render.mjs';

export class ImageSourceError extends Error {
  constructor(message, code = 'IMAGE_SOURCE') {
    super(message);
    this.name = 'ImageSourceError';
    this.code = code;
  }
}

export const SUPPORTED_IMAGE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp']);

export function isSupportedImagePath(filePath) {
  return SUPPORTED_IMAGE_EXTENSIONS.includes(path.extname(String(filePath)).toLowerCase());
}

export function imageFormatFromName(filePath) {
  const ext = path.extname(String(filePath)).toLowerCase();
  if (ext === '.png') return 'png';
  if (ext === '.jpg' || ext === '.jpeg') return 'jpeg';
  if (ext === '.webp') return 'webp';
  return null;
}

function inspectPng(data) {
  if (data.length < 33 || data.readUInt32BE(0) !== 0x89504e47 || data.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new ImageSourceError('not a valid PNG file', 'IMAGE_FORMAT');
  }
  if (data.subarray(12, 16).toString('latin1') !== 'IHDR' || data.readUInt32BE(8) !== 13) {
    throw new ImageSourceError('PNG has no valid IHDR chunk', 'IMAGE_FORMAT');
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  return { format: 'png', mime: 'image/png', width, height };
}

function inspectJpeg(data) {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) {
    throw new ImageSourceError('not a valid JPEG file', 'IMAGE_FORMAT');
  }
  const sofMarkers = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ]);
  let pos = 2;
  while (pos + 3 < data.length) {
    if (data[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    let marker = data[pos + 1];
    while (marker === 0xff && pos + 2 < data.length) {
      pos += 1;
      marker = data[pos + 1];
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // EOI or start of scan
    if (pos + 4 > data.length) break;
    const length = data.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > data.length) {
      throw new ImageSourceError('truncated JPEG segment', 'IMAGE_FORMAT');
    }
    if (sofMarkers.has(marker)) {
      if (length < 7) throw new ImageSourceError('invalid JPEG frame header', 'IMAGE_FORMAT');
      const height = data.readUInt16BE(pos + 5);
      const width = data.readUInt16BE(pos + 7);
      return { format: 'jpeg', mime: 'image/jpeg', width, height };
    }
    pos += 2 + length;
  }
  throw new ImageSourceError('JPEG has no readable frame header', 'IMAGE_FORMAT');
}

function inspectWebp(data) {
  if (
    data.length < 30 ||
    data.subarray(0, 4).toString('latin1') !== 'RIFF' ||
    data.subarray(8, 12).toString('latin1') !== 'WEBP'
  ) {
    throw new ImageSourceError('not a valid WebP file', 'IMAGE_FORMAT');
  }
  const chunk = data.subarray(12, 16).toString('latin1');
  if (chunk === 'VP8 ') {
    if (data.length < 30 || data[23] !== 0x9d || data[24] !== 0x01 || data[25] !== 0x2a) {
      throw new ImageSourceError('invalid WebP lossy frame header', 'IMAGE_FORMAT');
    }
    const width = data.readUInt16LE(26) & 0x3fff;
    const height = data.readUInt16LE(28) & 0x3fff;
    return { format: 'webp', mime: 'image/webp', width, height };
  }
  if (chunk === 'VP8L') {
    if (data.length < 25 || data[20] !== 0x2f) {
      throw new ImageSourceError('invalid WebP lossless frame header', 'IMAGE_FORMAT');
    }
    const bits = data.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { format: 'webp', mime: 'image/webp', width, height };
  }
  if (chunk === 'VP8X') {
    if (data.length < 30) throw new ImageSourceError('truncated WebP extended header', 'IMAGE_FORMAT');
    const width = (data[24] | (data[25] << 8) | (data[26] << 16)) + 1;
    const height = (data[27] | (data[28] << 8) | (data[29] << 16)) + 1;
    return { format: 'webp', mime: 'image/webp', width, height };
  }
  throw new ImageSourceError(`unsupported WebP chunk "${chunk}"`, 'IMAGE_FORMAT');
}

// Inspect a PNG, JPEG or WebP file and return its decoded dimensions.
export function inspectImage(filePath) {
  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch (err) {
    throw new ImageSourceError(`cannot read image ${filePath}: ${err.message}`, 'IMAGE_READ');
  }
  if (data.length < 12) {
    throw new ImageSourceError(`not a supported image (file too small): ${filePath}`, 'IMAGE_FORMAT');
  }
  let info;
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    info = inspectPng(data);
  } else if (data[0] === 0xff && data[1] === 0xd8) {
    info = inspectJpeg(data);
  } else if (data.subarray(0, 4).toString('latin1') === 'RIFF') {
    info = inspectWebp(data);
  } else {
    throw new ImageSourceError(
      `unsupported image format (expected PNG, JPEG or WebP): ${filePath}`,
      'IMAGE_FORMAT',
    );
  }
  if (!Number.isInteger(info.width) || !Number.isInteger(info.height) || info.width < 1 || info.height < 1) {
    throw new ImageSourceError(`image has invalid dimensions: ${filePath}`, 'IMAGE_FORMAT');
  }
  return { ...info, bytes: data.length };
}

// True when `contain` fitting would scale the image up to fill the profile.
export function imageNeedsUpscale(source, width, height) {
  return width > source.width && height > source.height;
}

export function upscaleProfilesForImage(source, profiles) {
  const out = [];
  for (const profile of profiles) {
    const width = profile.width ?? profile[0];
    const height = profile.height ?? profile[1];
    if (imageNeedsUpscale(source, width, height)) {
      out.push({ width, height, label: `${width}x${height}` });
    }
  }
  return out;
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function imageUrlForFile(fileName) {
  // encodeURIComponent leaves ' ( ) ! * unescaped; none break a double-quoted
  // HTML attribute, and & is handled by escapeAttr.
  return `./${encodeURIComponent(fileName)}`;
}

// Build the isolated HTML page used to compose an image card.
export function imageCardHtml(imageFileName, background = 'blur') {
  const src = escapeAttr(imageUrlForFile(imageFileName));
  const backdrop =
    background === 'neutral'
      ? '<div class="neutral"></div>'
      : `<img class="bg" src="${src}" alt="" aria-hidden="true">`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #070c14; }
  .neutral {
    position: absolute; inset: 0;
    background: radial-gradient(120% 120% at 50% 42%, #1d2a3d 0%, #0b1220 68%, #060a11 100%);
  }
  .bg {
    position: absolute; left: -6%; top: -6%; width: 112%; height: 112%;
    object-fit: cover; object-position: center;
    filter: blur(44px) brightness(0.46) saturate(1.15);
  }
  .fg {
    position: absolute; left: 0; top: 0; width: 100%; height: 100%;
    object-fit: contain; object-position: center;
  }
</style></head>
<body>
${backdrop}
<img class="fg" src="${src}" alt="">
</body></html>
`;
}

function imageMeta({ title, profile }) {
  return {
    id: 'image',
    title: title || 'Image',
    subtitle: '',
    action: '',
    index: 0,
    position: 1,
    total: 1,
    isDefault: true,
    timeout: 0,
    profile: { width: profile.width, height: profile.height, label: `${profile.width} × ${profile.height}` },
    left: { id: 'image', title: title || 'Image' },
    right: { id: 'image', title: title || 'Image' },
    default: { id: 'image', title: title || 'Image' },
  };
}

// Compose and render one image card at an exact profile size via the existing
// Playwright/Chromium capture + GRUB-safe PNG pipeline.
export async function renderImageCard({
  browser,
  imagePath,
  width,
  height,
  outPath,
  background = 'blur',
  title = '',
  waitMs = 0,
  timeoutMs = 30000,
  verbose = false,
}) {
  const absImage = path.resolve(imagePath);
  const dir = path.dirname(absImage);
  const tempHtml = path.join(
    dir,
    `.carousel-image-${process.pid}-${crypto.randomBytes(6).toString('hex')}.html`,
  );
  try {
    fs.writeFileSync(tempHtml, imageCardHtml(path.basename(absImage), background), 'utf8');
    const meta = imageMeta({ title, profile: { width, height } });
    return await renderPage({
      browser,
      pageUrl: pathToFileURL(tempHtml).href,
      width,
      height,
      outPath,
      meta,
      waitMs,
      timeoutMs,
      allowNetwork: false,
      animations: 'disabled',
      verbose,
    });
  } finally {
    try {
      fs.unlinkSync(tempHtml);
    } catch {
      // already removed
    }
  }
}
