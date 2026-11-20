import * as zlib from "zlib";
import { promisify } from "util";

const deflateRaw = promisify(zlib.deflateRaw);

/** One file inside the archive. */
export interface ZipFile {
  /** Path inside the archive, "/"-separated, no leading slash. */
  name: string;
  data: Buffer | string;
  /** Unix permission bits (default 0o644; scripts want 0o755). */
  mode?: number;
  mtime?: Date;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const MAX_U32 = 0xffffffff;

/**
 * Build a standard (non-ZIP64) .zip archive in memory. Entries are deflated
 * unless that doesn't shrink them (images, already-compressed data), names are
 * flagged UTF-8, and Unix permissions ride in the external attributes so
 * `unzip` / Archive Utility restore the executable bit on scripts.
 */
export async function buildZip(files: ZipFile[]): Promise<Buffer> {
  if (files.length > 0xffff) {
    throw new Error("Too many files for a zip archive.");
  }
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const name = Buffer.from(f.name, "utf8");
    const raw = typeof f.data === "string" ? Buffer.from(f.data, "utf8") : f.data;
    const deflated = raw.length > 0 ? await deflateRaw(raw, { level: 9 }) : raw;
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    if (raw.length > MAX_U32 || offset + body.length > MAX_U32) {
      throw new Error("The export is too large for a zip archive (over 4 GB).");
    }
    const crc = crc32(raw);
    const { time, date } = dosDateTime(f.mtime ?? new Date());
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed to extract
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, spec 2.0
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(time, 12);
    entry.writeUInt16LE(date, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(name.length, 28);
    // extra len (30), comment len (32), disk (34), internal attrs (36) stay 0
    entry.writeUInt32LE(((0o100000 | (f.mode ?? 0o644)) << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);

    parts.push(local, name, body);
    central.push(entry, name);
    offset += local.length + name.length + body.length;
  }

  const centralSize = central.reduce((n, b) => n + b.length, 0);
  if (offset + centralSize > MAX_U32) {
    throw new Error("The export is too large for a zip archive (over 4 GB).");
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}
