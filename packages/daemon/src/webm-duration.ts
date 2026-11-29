// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';

const EBML_HEADER_ID = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const INFO_ID = 0x1549a966;
const SEEK_HEAD_ID = 0x114d9b74;
const TRACKS_ID = 0x1654ae6b;
const CLUSTER_ID = 0x1f43b675;
const CUES_ID = 0x1c53bb6b;
const ATTACHMENTS_ID = 0x1941a469;
const CHAPTERS_ID = 0x1043a770;
const TAGS_ID = 0x1254c367;

const TIMECODE_SCALE_ID = 0x2ad7b1;
const DURATION_ID = 0x4489;
const CLUSTER_TIMECODE_ID = 0xe7;
const BLOCK_GROUP_ID = 0xa0;
const BLOCK_ID = 0xa1;
const SIMPLE_BLOCK_ID = 0xa3;

const DEFAULT_TIMECODE_SCALE_NS = 1_000_000;
const TOP_LEVEL_SEGMENT_CHILDREN = new Set<number>([
  SEEK_HEAD_ID,
  INFO_ID,
  TRACKS_ID,
  CLUSTER_ID,
  CUES_ID,
  ATTACHMENTS_ID,
  CHAPTERS_ID,
  TAGS_ID,
]);

interface VintRead {
  value: number;
  length: number;
  unknown: boolean;
}

function readElementIdFromBuffer(buf: Buffer, offset: number): VintRead | null {
  if (offset >= buf.length) return null;
  const first = buf[offset]!;
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 4 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 4 || offset + length > buf.length) return null;
  let value = first;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + buf[offset + i]!;
  }
  return { value, length, unknown: false };
}

function readSizeVintFromBuffer(buf: Buffer, offset: number): VintRead | null {
  if (offset >= buf.length) return null;
  const first = buf[offset]!;
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buf.length) return null;

  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const byte = buf[offset + i]!;
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  if (!allOnes && !Number.isSafeInteger(value)) return null;
  return { value: allOnes ? -1 : value, length, unknown: allOnes };
}

export function encodeEbmlSizeVint(size: number, minLength = 1): Buffer {
  if (!Number.isFinite(size) || size < 0) {
    throw new Error(`Invalid EBML size: ${size}`);
  }
  for (let len = Math.max(1, minLength); len <= 8; len += 1) {
    // Largest representable finite value leaves at least one zero bit (all-1s = unknown).
    const maxFinite = 2 ** (7 * len) - 2;
    if (size <= maxFinite) {
      const out = Buffer.alloc(len);
      let rem = size;
      for (let i = len - 1; i >= 0; i -= 1) {
        out[i] = rem % 256;
        rem = Math.floor(rem / 256);
      }
      out[0] = out[0]! | (1 << (8 - len));
      return out;
    }
  }
  throw new Error(`EBML size too large: ${size}`);
}

function readUnsignedBe(buf: Buffer, offset: number, len: number): number {
  let val = 0;
  for (let i = 0; i < len; i += 1) {
    val = val * 256 + buf[offset + i]!;
  }
  return val;
}

/** Buffered random/sequential file reader to scan arbitrary-sized WebM recordings safely. */
class BufferedFdReader {
  private buf = Buffer.allocUnsafe(256 * 1024);
  private bufStart = 0;
  private bufLen = 0;

  constructor(
    private readonly fd: number,
    public readonly fileSize: number,
  ) {}

  private ensure(offset: number, needed: number): boolean {
    if (offset < 0 || offset + needed > this.fileSize) return false;
    if (offset >= this.bufStart && offset + needed <= this.bufStart + this.bufLen) {
      return true;
    }
    if (needed > this.buf.length) {
      this.buf = Buffer.allocUnsafe(Math.max(256 * 1024, needed));
    }
    this.bufStart = offset;
    this.bufLen = fs.readSync(this.fd, this.buf, 0, Math.min(this.buf.length, this.fileSize - offset), offset);
    return this.bufLen >= needed;
  }

  peekByte(offset: number): number | null {
    if (!this.ensure(offset, 1)) return null;
    return this.buf[offset - this.bufStart]!;
  }

  readSlice(offset: number, length: number): Buffer | null {
    if (!this.ensure(offset, length)) return null;
    const rel = offset - this.bufStart;
    return this.buf.subarray(rel, rel + length);
  }

  readId(offset: number): VintRead | null {
    if (!this.ensure(offset, 1)) return null;
    const first = this.peekByte(offset);
    if (first === null || first === 0) return null;
    let mask = 0x80;
    let len = 1;
    while (len <= 4 && (first & mask) === 0) {
      mask >>= 1;
      len += 1;
    }
    if (len > 4 || !this.ensure(offset, len)) return null;
    const rel = offset - this.bufStart;
    return readElementIdFromBuffer(this.buf, rel);
  }

  readSize(offset: number): VintRead | null {
    const first = this.peekByte(offset);
    if (first === null || first === 0) return null;
    let mask = 0x80;
    let len = 1;
    while (len <= 8 && (first & mask) === 0) {
      mask >>= 1;
      len += 1;
    }
    if (len > 8 || !this.ensure(offset, len)) return null;
    const rel = offset - this.bufStart;
    return readSizeVintFromBuffer(this.buf, rel);
  }

  readInt16BE(offset: number): number | null {
    if (!this.ensure(offset, 2)) return null;
    return this.buf.readInt16BE(offset - this.bufStart);
  }

  readUintBE(offset: number, len: number): number | null {
    if (len <= 0 || len > 8 || !this.ensure(offset, len)) return null;
    return readUnsignedBe(this.buf, offset - this.bufStart, len);
  }
}

interface ParsedWebmLayout {
  segmentSizeOffset: number;
  segmentSizeLen: number;
  segmentSize: number;
  segmentPayloadStart: number;
  segmentEnd: number;
  infoIdOffset: number;
  infoSizeOffset: number;
  infoSizeLen: number;
  infoDataStart: number;
  infoDataLen: number;
  infoEnd: number;
  hasDuration: boolean;
  timecodeScaleNs: number;
  maxTimestampUnits: number;
}

function inspectWebmFd(fd: number, fileSize: number): ParsedWebmLayout | null {
  if (fileSize < 16) return null;
  const reader = new BufferedFdReader(fd, fileSize);

  const ebmlId = reader.readId(0);
  if (!ebmlId || ebmlId.value !== EBML_HEADER_ID) return null;
  const ebmlSize = reader.readSize(ebmlId.length);
  if (!ebmlSize || ebmlSize.unknown) return null;

  const segOffset = ebmlId.length + ebmlSize.length + ebmlSize.value;
  const segId = reader.readId(segOffset);
  if (!segId || segId.value !== SEGMENT_ID) return null;
  const segSizeOffset = segOffset + segId.length;
  const segSize = reader.readSize(segSizeOffset);
  if (!segSize) return null;

  const segmentPayloadStart = segSizeOffset + segSize.length;
  const segmentEnd = segSize.unknown
    ? fileSize
    : Math.min(fileSize, segmentPayloadStart + segSize.value);

  let pos = segmentPayloadStart;
  let infoIdOffset = -1;
  let infoSizeOffset = -1;
  let infoSizeLen = 0;
  let infoDataStart = -1;
  let infoDataLen = 0;
  let infoEnd = -1;
  let hasDuration = false;
  let timecodeScaleNs = DEFAULT_TIMECODE_SCALE_NS;
  let maxTimestampUnits = -1;

  // Walk Segment top-level children.
  while (pos < segmentEnd) {
    const childId = reader.readId(pos);
    if (!childId) break;
    const childSize = reader.readSize(pos + childId.length);
    if (!childSize) break;
    const childDataStart = pos + childId.length + childSize.length;

    if (childId.value === INFO_ID) {
      if (childSize.unknown || childDataStart + childSize.value > segmentEnd) {
        return null;
      }
      infoIdOffset = pos;
      infoSizeOffset = pos + childId.length;
      infoSizeLen = childSize.length;
      infoDataStart = childDataStart;
      infoDataLen = childSize.value;
      infoEnd = childDataStart + childSize.value;

      // Inspect Info children for TimecodeScale & existing Duration.
      let ip = infoDataStart;
      while (ip < infoEnd) {
        const icId = reader.readId(ip);
        if (!icId) break;
        const icSize = reader.readSize(ip + icId.length);
        if (!icSize || icSize.unknown) break;
        const icData = ip + icId.length + icSize.length;
        if (icData + icSize.value > infoEnd) break;
        if (icId.value === DURATION_ID) {
          hasDuration = true;
        } else if (icId.value === TIMECODE_SCALE_ID && icSize.value > 0 && icSize.value <= 8) {
          const scale = reader.readUintBE(icData, icSize.value);
          if (scale && scale > 0) timecodeScaleNs = scale;
        }
        ip = icData + icSize.value;
      }

      pos = infoEnd;
      continue;
    }

    if (childId.value === CLUSTER_ID) {
      const clusterEnd = childSize.unknown
        ? segmentEnd
        : Math.min(segmentEnd, childDataStart + childSize.value);
      let cp = childDataStart;
      let clusterTs = 0;

      while (cp < clusterEnd) {
        const cChildId = reader.readId(cp);
        if (!cChildId) break;
        if (childSize.unknown && TOP_LEVEL_SEGMENT_CHILDREN.has(cChildId.value)) {
          break;
        }
        const cChildSize = reader.readSize(cp + cChildId.length);
        if (!cChildSize || cChildSize.unknown) break;
        const cChildData = cp + cChildId.length + cChildSize.length;
        if (cChildData + cChildSize.value > clusterEnd) break;

        if (cChildId.value === CLUSTER_TIMECODE_ID && cChildSize.value > 0 && cChildSize.value <= 8) {
          const ts = reader.readUintBE(cChildData, cChildSize.value);
          if (ts !== null) {
            clusterTs = ts;
            if (clusterTs > maxTimestampUnits) maxTimestampUnits = clusterTs;
          }
        } else if (cChildId.value === SIMPLE_BLOCK_ID && cChildSize.value >= 4) {
          const trackVint = reader.readSize(cChildData);
          if (trackVint && trackVint.length + 3 <= cChildSize.value) {
            const relTs = reader.readInt16BE(cChildData + trackVint.length);
            if (relTs !== null) {
              const absTs = clusterTs + relTs;
              if (absTs > maxTimestampUnits) maxTimestampUnits = absTs;
            }
          }
        } else if (cChildId.value === BLOCK_GROUP_ID) {
          let bgPos = cChildData;
          const bgEnd = cChildData + cChildSize.value;
          while (bgPos < bgEnd) {
            const bgId = reader.readId(bgPos);
            if (!bgId) break;
            const bgSize = reader.readSize(bgPos + bgId.length);
            if (!bgSize || bgSize.unknown) break;
            const bgData = bgPos + bgId.length + bgSize.length;
            if (bgData + bgSize.value > bgEnd) break;
            if (bgId.value === BLOCK_ID && bgSize.value >= 4) {
              const trackVint = reader.readSize(bgData);
              if (trackVint && trackVint.length + 3 <= bgSize.value) {
                const relTs = reader.readInt16BE(bgData + trackVint.length);
                if (relTs !== null) {
                  const absTs = clusterTs + relTs;
                  if (absTs > maxTimestampUnits) maxTimestampUnits = absTs;
                }
              }
            }
            bgPos = bgData + bgSize.value;
          }
        }

        cp = cChildData + cChildSize.value;
      }

      pos = cp;
      continue;
    }

    if (childSize.unknown) break;
    pos = childDataStart + childSize.value;
  }

  if (infoIdOffset < 0 || infoEnd < 0) return null;
  return {
    segmentSizeOffset: segSizeOffset,
    segmentSizeLen: segSize.length,
    segmentSize: segSize.value,
    segmentPayloadStart,
    segmentEnd,
    infoIdOffset,
    infoSizeOffset,
    infoSizeLen,
    infoDataStart,
    infoDataLen,
    infoEnd,
    hasDuration,
    timecodeScaleNs,
    maxTimestampUnits,
  };
}

function durationUnitsWithTailFrame(maxTimestampUnits: number, timecodeScaleNs: number): number | null {
  if (maxTimestampUnits <= 0 || timecodeScaleNs <= 0) return null;
  // Include ~1 frame (33.3 ms) so final frame has a positive end timestamp.
  const oneFrameUnits = Math.max(1, Math.round(33_333_333 / timecodeScaleNs));
  return maxTimestampUnits + oneFrameUnits;
}

/** Computes total duration in milliseconds for an in-memory WebM buffer, or null if invalid/empty. */
export function computeWebmDurationMs(buf: Buffer): number | null {
  let pos = 0;
  const ebmlId = readElementIdFromBuffer(buf, pos);
  if (!ebmlId || ebmlId.value !== EBML_HEADER_ID) return null;
  const ebmlSize = readSizeVintFromBuffer(buf, pos + ebmlId.length);
  if (!ebmlSize || ebmlSize.unknown) return null;
  pos += ebmlId.length + ebmlSize.length + ebmlSize.value;

  const segId = readElementIdFromBuffer(buf, pos);
  if (!segId || segId.value !== SEGMENT_ID) return null;
  const segSize = readSizeVintFromBuffer(buf, pos + segId.length);
  if (!segSize) return null;
  pos += segId.length + segSize.length;
  const segEnd = segSize.unknown ? buf.length : Math.min(buf.length, pos + segSize.value);

  let scaleNs = DEFAULT_TIMECODE_SCALE_NS;
  let existingDurationUnits: number | null = null;
  let maxTs = -1;

  while (pos < segEnd) {
    const id = readElementIdFromBuffer(buf, pos);
    if (!id) break;
    const sz = readSizeVintFromBuffer(buf, pos + id.length);
    if (!sz) break;
    const dataPos = pos + id.length + sz.length;
    if (id.value === INFO_ID && !sz.unknown) {
      let ip = dataPos;
      const infoEnd = Math.min(segEnd, dataPos + sz.value);
      while (ip < infoEnd) {
        const icId = readElementIdFromBuffer(buf, ip);
        if (!icId) break;
        const icSz = readSizeVintFromBuffer(buf, ip + icId.length);
        if (!icSz || icSz.unknown) break;
        const icData = ip + icId.length + icSz.length;
        if (icId.value === TIMECODE_SCALE_ID && icSz.value > 0 && icSz.value <= 8) {
          const sc = readUnsignedBe(buf, icData, icSz.value);
          if (sc > 0) scaleNs = sc;
        } else if (icId.value === DURATION_ID && (icSz.value === 4 || icSz.value === 8)) {
          existingDurationUnits =
            icSz.value === 8 ? buf.readDoubleBE(icData) : buf.readFloatBE(icData);
        }
        ip = icData + icSz.value;
      }
      pos = infoEnd;
      continue;
    }
    if (id.value === CLUSTER_ID) {
      const cEnd = sz.unknown ? segEnd : Math.min(segEnd, dataPos + sz.value);
      let cp = dataPos;
      let clusterTs = 0;
      while (cp < cEnd) {
        const cid = readElementIdFromBuffer(buf, cp);
        if (!cid || (sz.unknown && TOP_LEVEL_SEGMENT_CHILDREN.has(cid.value))) break;
        const csz = readSizeVintFromBuffer(buf, cp + cid.length);
        if (!csz || csz.unknown) break;
        const cData = cp + cid.length + csz.length;
        if (cData + csz.value > cEnd) break;
        if (cid.value === CLUSTER_TIMECODE_ID && csz.value > 0 && csz.value <= 8) {
          clusterTs = readUnsignedBe(buf, cData, csz.value);
          if (clusterTs > maxTs) maxTs = clusterTs;
        } else if (cid.value === SIMPLE_BLOCK_ID && csz.value >= 4) {
          const track = readSizeVintFromBuffer(buf, cData);
          if (track && track.length + 3 <= csz.value) {
            const absTs = clusterTs + buf.readInt16BE(cData + track.length);
            if (absTs > maxTs) maxTs = absTs;
          }
        }
        cp = cData + csz.value;
      }
      pos = cp;
      continue;
    }
    if (sz.unknown) break;
    pos = dataPos + sz.value;
  }

  if (existingDurationUnits !== null && existingDurationUnits > 0) {
    return (existingDurationUnits * scaleNs) / 1_000_000;
  }
  const units = durationUnitsWithTailFrame(maxTs, scaleNs);
  if (units === null) return null;
  return (units * scaleNs) / 1_000_000;
}

/**
 * Injects an EBML Segment Info `Duration` element into a WebM file produced by
 * MediaRecorder when `Duration` is absent. Writes atomically via a temp file
 * and streams the Cluster payload so large recordings stay memory-bounded.
 * Returns `true` if patched, `false` safely when unsupported or already present.
 */
export async function patchWebmDurationFile(filePath: string): Promise<boolean> {
  let fd: number | null = null;
  const tmpPath = `${filePath}.duration-tmp`;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 32) return false;
    fd = fs.openSync(filePath, 'r');
    const layout = inspectWebmFd(fd, stat.size);
    if (!layout || layout.hasDuration) return false;

    const durationUnits = durationUnitsWithTailFrame(
      layout.maxTimestampUnits,
      layout.timecodeScaleNs,
    );
    if (durationUnits === null) return false;

    const durationEl = Buffer.allocUnsafe(11);
    durationEl[0] = 0x44;
    durationEl[1] = 0x89;
    durationEl[2] = 0x88;
    durationEl.writeDoubleBE(durationUnits, 3);

    const newInfoDataLen = layout.infoDataLen + durationEl.length;
    const newInfoSizeVint = encodeEbmlSizeVint(newInfoDataLen);
    const infoVintDelta = newInfoSizeVint.length - layout.infoSizeLen;
    const infoTotalDelta = infoVintDelta + durationEl.length;

    const prefixBuf = Buffer.allocUnsafe(layout.infoEnd);
    fs.readSync(fd, prefixBuf, 0, layout.infoEnd, 0);
    fs.closeSync(fd);
    fd = null;

    const preSeg = prefixBuf.subarray(0, layout.segmentSizeOffset);
    let segSizeBuf: Buffer = prefixBuf.subarray(
      layout.segmentSizeOffset,
      layout.segmentPayloadStart,
    );
    if (layout.segmentSize >= 0) {
      segSizeBuf = encodeEbmlSizeVint(
        layout.segmentSize + infoTotalDelta,
        layout.segmentSizeLen,
      );
    }
    const betweenSegAndInfo = prefixBuf.subarray(
      layout.segmentPayloadStart,
      layout.infoSizeOffset,
    );
    const infoChildren = prefixBuf.subarray(layout.infoDataStart, layout.infoEnd);

    const outFd = fs.openSync(tmpPath, 'w');
    try {
      const headerPart = Buffer.concat([
        preSeg,
        segSizeBuf,
        betweenSegAndInfo,
        newInfoSizeVint,
        infoChildren,
        durationEl,
      ]);
      fs.writeSync(outFd, headerPart, 0, headerPart.length);

      // Copy remainder (Tracks + Clusters) in 1 MiB chunks without holding full file in RAM.
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      const inFd = fs.openSync(filePath, 'r');
      try {
        let offset = layout.infoEnd;
        while (offset < stat.size) {
          const readBytes = fs.readSync(
            inFd,
            chunk,
            0,
            Math.min(chunk.length, stat.size - offset),
            offset,
          );
          if (readBytes <= 0) break;
          fs.writeSync(outFd, chunk, 0, readBytes);
          offset += readBytes;
        }
      } finally {
        fs.closeSync(inFd);
      }

      fs.fsyncSync(outFd);
    } finally {
      fs.closeSync(outFd);
    }

    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    fs.rmSync(tmpPath, { force: true });
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
  }
}
