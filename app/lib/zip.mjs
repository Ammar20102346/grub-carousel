// Defensive ZIP reader for project imports.
//
// Only regular files are extracted (no symlinks, devices or directories as
// entries). Path traversal, absolute/drive paths, encrypted entries, ZIP64,
// unsupported compression, excessive entry counts and decompression bombs are
// rejected with clear messages before anything is written to disk.

import zlib from 'node:zlib';

export class ZipError extends Error {
  constructor(message, code = 'ZIP_INVALID') {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

export const ZIP_LIMITS = Object.freeze({
  maxEntries: 4000,
  maxFileSize: 128 * 1024 * 1024,
  maxTotalSize: 512 * 1024 * 1024,
  maxRatio: 200,
  maxPathLength: 512,
});

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

export function safeArchivePath(rawName, { allowDirectory = false } = {}) {
  if (typeof rawName !== 'string') throw new ZipError('ZIP entry name is not a string');
  let name = rawName.replace(/\\/g, '/');
  if (allowDirectory && name.endsWith('/')) name = name.slice(0, -1);
  if (name.length === 0) throw new ZipError('ZIP entry has an empty path');
  if (name.length > ZIP_LIMITS.maxPathLength) {
    throw new ZipError(`ZIP entry path is too long: ${name.slice(0, 80)}…`);
  }
  if (name.startsWith('/')) throw new ZipError(`ZIP entry uses an absolute path: ${rawName}`);
  if (/^[A-Za-z]:/.test(name)) throw new ZipError(`ZIP entry uses a drive-letter path: ${rawName}`);
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new ZipError(`ZIP entry path contains control characters: ${rawName}`);
  }
  const segments = name.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ZipError(`ZIP entry path is not a safe relative path: ${rawName}`);
    }
    if (segment.length > 255) throw new ZipError(`ZIP entry path segment is too long: ${rawName}`);
  }
  return segments.join('/');
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  return -1;
}

/**
 * Extract a ZIP buffer into regular files.
 *
 * @param {Buffer} buffer
 * @param {object} [limits]
 * @returns {{files: Array<{path: string, data: Buffer}>, entries: number}}
 */
export function extractZip(buffer, limits = {}) {
  const cfg = { ...ZIP_LIMITS, ...limits };
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < 22) throw new ZipError('not a ZIP archive (file is too small)');

  const eocd = findEocd(buffer);
  if (eocd < 0) throw new ZipError('not a ZIP archive (missing end-of-central-directory record)');
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const entriesTotal = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);

  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== entriesTotal) {
    throw new ZipError('multi-disk ZIP archives are not supported');
  }
  if (entriesTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError('ZIP64 archives are not supported; re-create the ZIP without ZIP64');
  }
  if (entriesTotal > cfg.maxEntries) {
    throw new ZipError(`ZIP archive has too many entries (${entriesTotal}, max ${cfg.maxEntries})`);
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new ZipError('ZIP central directory is truncated or corrupt');
  }

  const files = [];
  const seen = new Set();
  let pos = cdOffset;
  let totalDeclared = 0;
  let totalExtracted = 0;

  for (let i = 0; i < entriesTotal; i++) {
    if (pos + 46 > cdOffset + cdSize || buffer.readUInt32LE(pos) !== CENTRAL_SIG) {
      throw new ZipError(`ZIP central directory entry ${i} is corrupt`);
    }
    const versionMadeBy = buffer.readUInt16LE(pos + 4);
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const compSize = buffer.readUInt32LE(pos + 20);
    const uncompSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const diskStart = buffer.readUInt16LE(pos + 34);
    const extAttrs = buffer.readUInt32LE(pos + 38);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const next = pos + 46 + nameLen + extraLen + commentLen;
    if (next > cdOffset + cdSize) throw new ZipError(`ZIP central directory entry ${i} is truncated`);
    const rawName = buffer.subarray(pos + 46, pos + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    pos = next;

    if (flags & 0x1) throw new ZipError(`encrypted ZIP entries are not supported: ${rawName}`);
    if (diskStart !== 0) throw new ZipError('multi-disk ZIP entries are not supported');
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('ZIP64 entries are not supported');
    }

    const hostOs = versionMadeBy >> 8;
    const unixMode = (extAttrs >>> 16) & 0xffff;
    const fileType = unixMode & 0xf000;
    if (hostOs === 3 && fileType === 0xa000) {
      throw new ZipError(`ZIP entry is a symbolic link, which is not allowed: ${rawName}`);
    }
    if (hostOs === 3 && fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
      throw new ZipError(`ZIP entry is not a regular file: ${rawName}`);
    }

    const isDirectory = /\/$/.test(rawName);
    const safeName = safeArchivePath(rawName, { allowDirectory: isDirectory });
    if (isDirectory || fileType === 0x4000) {
      if (uncompSize !== 0) throw new ZipError(`ZIP directory entry has content: ${rawName}`);
      continue;
    }

    if (seen.has(safeName)) throw new ZipError(`ZIP archive contains duplicate entry: ${safeName}`);
    seen.add(safeName);

    if (uncompSize > cfg.maxFileSize) {
      throw new ZipError(
        `ZIP entry "${safeName}" is too large (${uncompSize} bytes, max ${cfg.maxFileSize})`,
      );
    }
    totalDeclared += uncompSize;
    if (totalDeclared > cfg.maxTotalSize) {
      throw new ZipError(
        `ZIP archive expands to too much data (over ${cfg.maxTotalSize} bytes); refusing to extract`,
      );
    }
    if (compSize > buffer.length || localOffset + 30 > buffer.length) {
      throw new ZipError(`ZIP entry "${safeName}" points outside the archive`);
    }
    if (uncompSize > 1024 * 1024 && uncompSize / Math.max(compSize, 1) > cfg.maxRatio) {
      throw new ZipError(
        `ZIP entry "${safeName}" has a suspicious compression ratio (${Math.round(uncompSize / Math.max(compSize, 1))}:1); refusing to extract`,
      );
    }

    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw new ZipError(`ZIP local header for "${safeName}" is corrupt`);
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buffer.length) throw new ZipError(`ZIP entry "${safeName}" is truncated`);
    const compressed = buffer.subarray(dataStart, dataEnd);

    let data;
    if (method === 0) {
      if (compSize !== uncompSize) {
        throw new ZipError(`ZIP stored entry "${safeName}" has inconsistent sizes`);
      }
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: uncompSize + 1 });
      } catch (err) {
        throw new ZipError(`ZIP entry "${safeName}" could not be decompressed: ${err.message}`);
      }
    } else {
      throw new ZipError(
        `ZIP entry "${safeName}" uses unsupported compression method ${method} (only stored/deflate supported)`,
      );
    }
    if (data.length !== uncompSize) {
      throw new ZipError(
        `ZIP entry "${safeName}" decompressed to ${data.length} bytes, expected ${uncompSize}`,
      );
    }
    if (typeof zlib.crc32 === 'function') {
      const actualCrc = zlib.crc32(data) >>> 0;
      if (actualCrc !== crc >>> 0) {
        throw new ZipError(`ZIP entry "${safeName}" failed its CRC-32 check`);
      }
    }
    totalExtracted += data.length;
    if (totalExtracted > cfg.maxTotalSize) {
      throw new ZipError(`ZIP archive expands to too much data (over ${cfg.maxTotalSize} bytes)`);
    }
    files.push({ path: safeName, data });
  }

  return { files, entries: entriesTotal };
}
