import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

// Precomputed IEEE 802.3 CRC-32 table (fallback when zlib.crc32 is unavailable on Node < 22.2)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function computeCrc32(buf) {
  if (typeof zlib.crc32 === "function") {
    return zlib.crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0x0f) << 5)
    | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Create a standard PKZIP/XPI archive Buffer in pure Node.js using `node:zlib`
 * (no external `zip` binary or PowerShell required).
 *
 * `entries`: Array<{ name: string, data: Buffer | Uint8Array, mtime?: Date }>
 */
export function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    // Thunderbird/Gecko requires POSIX forward slashes inside .xpi archives
    const normalizedName = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(normalizedName, "utf8");
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const deflated = zlib.deflateRawSync(rawData, { level: zlib.constants.Z_BEST_COMPRESSION });

    const useDeflate = deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const compressedData = useDeflate ? deflated : rawData;
    const crc = computeCrc32(rawData);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime || new Date());
    const generalPurposeFlag = 0x0800; // UTF-8 filename encoding

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(generalPurposeFlag, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, compressedData);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // version made by: Unix (3), PKZIP 2.0 (20)
    centralHeader.writeUInt16LE(20, 6);     // version needed to extract
    centralHeader.writeUInt16LE(generalPurposeFlag, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    // `<<` yields a signed 32-bit int (negative here), so coerce to unsigned before writing
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external file attributes (-rw-r--r--)
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedData.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function collectFilesRecursive(dirPath, rootDir) {
  const results = [];
  const dirents = readdirSync(dirPath, { withFileTypes: true });
  dirents.sort((a, b) => a.name.localeCompare(b.name));

  for (const dirent of dirents) {
    const fullPath = resolve(dirPath, dirent.name);
    if (dirent.isDirectory()) {
      results.push(...collectFilesRecursive(fullPath, rootDir));
    } else if (dirent.isFile()) {
      const stats = statSync(fullPath);
      const relName = relative(rootDir, fullPath).replace(/\\/g, "/");
      results.push({
        name: relName,
        data: readFileSync(fullPath),
        mtime: stats.mtime,
      });
    }
  }
  return results;
}

export function buildXpi({ sourceDir, outFile }) {
  const resolvedSource = resolve(sourceDir);
  const resolvedOut = resolve(outFile);

  // Build the whole archive in memory first: a failed build must never delete
  // or truncate a previously built package.
  const entries = collectFilesRecursive(resolvedSource, resolvedSource);
  const zipBuf = createZipBuffer(entries);

  mkdirSync(dirname(resolvedOut), { recursive: true });
  const tmpOut = `${resolvedOut}.tmp`;
  writeFileSync(tmpOut, zipBuf);
  renameSync(tmpOut, resolvedOut);
  return { outFile: resolvedOut, entryCount: entries.length, bytes: zipBuf.length };
}

/**
 * Whether `scriptPath` (process.argv[1]) is this module, i.e. the script was run
 * directly rather than imported. Both paths are resolved through links (symlinks,
 * Windows junctions), and compared case-insensitively on Windows, where e.g. the
 * drive letter may differ in case between the shell and Node's module URL.
 */
export function isDirectRun(scriptPath, moduleUrl, platform = process.platform) {
  if (!scriptPath) return false;
  const canonical = (path) => {
    let real;
    try {
      real = realpathSync(path);
    } catch {
      real = resolve(path);
    }
    return platform === "win32" ? real.toLowerCase() : real;
  };
  return canonical(scriptPath) === canonical(fileURLToPath(moduleUrl));
}

const __dirname = dirname(fileURLToPath(import.meta.url));
if (isDirectRun(process.argv[1], import.meta.url)) {
  const rootDir = resolve(__dirname, "..");
  const extDir = resolve(rootDir, "extension");
  const outFile = resolve(rootDir, "dist", "ai-proofreader.xpi");
  const result = buildXpi({ sourceDir: extDir, outFile });
  console.log(`Built XPI: ${result.outFile} (${result.entryCount} files, ${result.bytes} bytes)`);
}
