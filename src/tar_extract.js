"use strict";

// Unpacks the wanted files of a .tgz (an npm package tarball) without any
// dependency: gunzip stream -> 512-byte tar blocks. Only regular files are
// written, and only under `targetDir`.

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { Writable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const BLOCK = 512;
const REGULAR_FILE = new Set(["0", "\0", ""]);

const field = (header, start, length) => {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.toString("utf8", 0, end === -1 ? raw.length : end);
};

const parseHeader = (header) => {
  const prefix = field(header, 345, 155);
  const name = field(header, 0, 100);
  return {
    name: prefix === "" ? name : `${prefix}/${name}`,
    size: Number.parseInt(field(header, 124, 12).trim() || "0", 8),
    type: field(header, 156, 1),
  };
};

// The path a tar entry may be written to, or null when it would leave
// targetDir (absolute paths, "..", drive letters).
const safeTarget = (targetDir, relative) => {
  const resolved = path.resolve(targetDir, relative);
  const root = path.resolve(targetDir) + path.sep;
  return resolved.startsWith(root) ? resolved : null;
};

// keep(name) -> the path under targetDir to write the entry to, or null to
// skip it. Returns the relative paths written.
const extractTgz = async (archivePath, targetDir, keep) => {
  const written = [];
  let pending = Buffer.alloc(0);
  let entry = null;

  const finishEntry = () => {
    if (entry?.fd !== undefined) {
      fs.closeSync(entry.fd);
    }
    entry = null;
  };

  const consume = () => {
    for (;;) {
      if (entry === null) {
        if (pending.length < BLOCK) {
          return;
        }
        const header = pending.subarray(0, BLOCK);
        pending = pending.subarray(BLOCK);
        if (header.every((byte) => byte === 0)) {
          continue;
        }
        const parsed = parseHeader(header);
        const relative = REGULAR_FILE.has(parsed.type) ? keep(parsed.name) : null;
        const target = relative === null ? null : safeTarget(targetDir, relative);
        entry = { left: parsed.size, padding: (BLOCK - (parsed.size % BLOCK)) % BLOCK };
        if (target !== null) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          entry.fd = fs.openSync(target, "w");
          written.push(relative);
        }
      }
      if (entry.left > 0) {
        if (pending.length === 0) {
          return;
        }
        const part = pending.subarray(0, Math.min(entry.left, pending.length));
        if (entry.fd !== undefined) {
          fs.writeSync(entry.fd, part);
        }
        entry.left -= part.length;
        pending = pending.subarray(part.length);
        if (entry.left > 0) {
          return;
        }
      }
      if (pending.length < entry.padding) {
        entry.padding -= pending.length;
        pending = Buffer.alloc(0);
        return;
      }
      pending = pending.subarray(entry.padding);
      finishEntry();
    }
  };

  const sink = new Writable({
    write(chunk, encoding, callback) {
      try {
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        consume();
        callback();
      } catch (error) {
        callback(error);
      }
    },
  });
  try {
    await pipeline(fs.createReadStream(archivePath), zlib.createGunzip(), sink);
  } finally {
    finishEntry();
  }
  return written;
};

module.exports = { extractTgz };
