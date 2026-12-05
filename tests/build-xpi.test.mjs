import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { buildXpi, createZipBuffer, computeCrc32, isDirectRun } from "../scripts/build-xpi.mjs";

test("createZipBuffer creates a valid PKZIP archive with forward-slash paths and lossless decompression", () => {
  const sampleText = "Hello Thunderbird AI Proofreader! ".repeat(20);
  const entries = [
    { name: "manifest.json", data: Buffer.from('{"manifest_version":3}', "utf8") },
    { name: "lib\\sample.txt", data: Buffer.from(sampleText, "utf8") },
  ];

  const zip = createZipBuffer(entries);
  // Local File Header signature at offset 0
  assert.equal(zip.readUInt32LE(0), 0x04034b50);

  // End of Central Directory record at the end
  const eocdOffset = zip.length - 22;
  assert.equal(zip.readUInt32LE(eocdOffset), 0x06054b50);
  assert.equal(zip.readUInt16LE(eocdOffset + 10), 2);

  // Parse local headers and decompress each entry to verify round-trip integrity
  let cursor = 0;
  const extracted = new Map();
  for (let i = 0; i < 2; i++) {
    assert.equal(zip.readUInt32LE(cursor), 0x04034b50);
    const method = zip.readUInt16LE(cursor + 8);
    const crc = zip.readUInt32LE(cursor + 14);
    const compSize = zip.readUInt32LE(cursor + 18);
    const uncompSize = zip.readUInt32LE(cursor + 22);
    const nameLen = zip.readUInt16LE(cursor + 26);
    const extraLen = zip.readUInt16LE(cursor + 28);
    const name = zip.subarray(cursor + 30, cursor + 30 + nameLen).toString("utf8");
    const dataStart = cursor + 30 + nameLen + extraLen;
    const compData = zip.subarray(dataStart, dataStart + compSize);
    const rawData = method === 8 ? zlib.inflateRawSync(compData) : compData;

    assert.equal(rawData.length, uncompSize);
    assert.equal(computeCrc32(rawData), crc);
    extracted.set(name, rawData.toString("utf8"));
    cursor = dataStart + compSize;
  }

  assert.equal(extracted.get("manifest.json"), '{"manifest_version":3}');
  assert.equal(extracted.get("lib/sample.txt"), sampleText);
});

test("buildXpi writes Unix file permissions and keeps the old package when a build fails", () => {
  const workDir = mkdtempSync(join(tmpdir(), "ai-proofreader-xpi-"));
  try {
    const outFile = join(workDir, "dist", "ai-proofreader.xpi");
    mkdirSync(join(workDir, "dist"));
    writeFileSync(outFile, "previous package");

    // A failing build (missing source directory) must leave the old package untouched
    assert.throws(() => buildXpi({ sourceDir: join(workDir, "missing"), outFile }));
    assert.equal(readFileSync(outFile, "utf8"), "previous package");

    const srcDir = join(workDir, "extension");
    mkdirSync(join(srcDir, "lib"), { recursive: true });
    writeFileSync(join(srcDir, "manifest.json"), '{"manifest_version":3}');
    writeFileSync(join(srcDir, "lib", "a.js"), "export const a = 1;\n");

    const result = buildXpi({ sourceDir: srcDir, outFile });
    assert.equal(result.entryCount, 2);
    assert.equal(existsSync(`${outFile}.tmp`), false);

    const zip = readFileSync(outFile);
    const eocd = zip.length - 22;
    assert.equal(zip.readUInt32LE(eocd), 0x06054b50);
    assert.equal(zip.readUInt16LE(eocd + 10), 2);
    const centralDir = zip.readUInt32LE(eocd + 16);
    assert.equal(zip.readUInt32LE(centralDir), 0x02014b50);
    // External attributes: regular file, mode 0644, in the high 16 bits
    assert.equal(zip.readUInt32LE(centralDir + 38) >>> 16, 0o100644);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("isDirectRun sees the script through links and ignores case on Windows only", () => {
  const dir = mkdtempSync(join(tmpdir(), "build-xpi-main-"));
  try {
    const realDir = join(dir, "Scripts");
    mkdirSync(realDir);
    const script = join(realDir, "build-xpi.mjs");
    writeFileSync(script, "");
    const url = pathToFileURL(script).href;

    assert.equal(isDirectRun(script, url), true);
    assert.equal(isDirectRun(undefined, url), false);
    assert.equal(isDirectRun(join(dir, "other.mjs"), url), false);

    // Run through a symlinked folder: still this script, not a silent no-op
    // "junction" needs no admin rights on Windows; elsewhere it is an ordinary symlink
    symlinkSync(realDir, join(dir, "link"), "junction");
    assert.equal(isDirectRun(join(dir, "link", "build-xpi.mjs"), url), true);

    // A path differing only in case (e.g. the drive letter) matches on Windows only
    const otherCase = join(dir, "scripts", "build-xpi.mjs");
    assert.equal(isDirectRun(otherCase, url, "win32"), true);
    assert.equal(isDirectRun(otherCase, url, "linux"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
