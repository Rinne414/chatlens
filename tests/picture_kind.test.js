"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");
const { Readable } = require("node:stream");

const { extractTgz } = require("../src/tar_extract");
const install = require("../src/picture_kind_install");
const kind = require("../src/picture_kind");
const kindStore = require("../src/picture_kind_store");
const messageStore = require("../src/message_store");
const pictureStore = require("../src/picture_store");

const scratch = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));

/* ---------- a small .tgz made by hand ---------- */

const tarEntry = (name, content, { prefix = "", type = "0" } = {}) => {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "latin1");
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "latin1");
  header.write(type, 156, 1, "latin1");
  header.write("ustar\0", 257, 6, "latin1");
  header.write(prefix, 345, 155, "utf8");
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding]);
};

const makeTgz = (file, entries) => {
  fs.writeFileSync(file, zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])));
  return file;
};

test("extractTgz writes only the wanted files, whole, under the target folder", async () => {
  const dir = scratch("tgz");
  const big = crypto.randomBytes(70000);
  const archive = makeTgz(path.join(dir, "a.tgz"), [
    tarEntry("package/package.json", Buffer.from("{\"name\":\"x\"}")),
    tarEntry("package/bin/other/skip.bin", Buffer.from("no")),
    tarEntry("big.bin", big, { prefix: "package/bin/here" }),
    tarEntry("package/empty.txt", Buffer.alloc(0)),
    tarEntry("package/dir/", Buffer.alloc(0), { type: "5" }),
    tarEntry("../outside.txt", Buffer.from("escape")),
  ]);
  const target = path.join(dir, "out");

  const written = await extractTgz(archive, target, (name) => {
    if (name === "../outside.txt") {
      return name;
    }
    return name.startsWith("package/") && !name.includes("/other/") ? name.slice("package/".length) : null;
  });

  assert.deepEqual(written.sort(), ["bin/here/big.bin", "empty.txt", "package.json"]);
  assert.equal(fs.readFileSync(path.join(target, "package.json"), "utf8"), "{\"name\":\"x\"}");
  assert.ok(fs.readFileSync(path.join(target, "bin", "here", "big.bin")).equals(big));
  assert.equal(fs.statSync(path.join(target, "empty.txt")).size, 0);
  assert.equal(fs.existsSync(path.join(dir, "outside.txt")), false);
});

/* ---------- download checks ---------- */

const streamOf = (bytes) => async () => Readable.from([bytes.subarray(0, 10), bytes.subarray(10)]);
const sha256 = (bytes) => ({ algorithm: "sha256", encoding: "hex", value: crypto.createHash("sha256").update(bytes).digest("hex") });

test("a download is kept only when its hash matches", async () => {
  const dir = scratch("download");
  const bytes = crypto.randomBytes(5000);
  const good = path.join(dir, "good.bin");
  let seen = 0;

  await install.downloadVerified("https://example.invalid/x", good, sha256(bytes), { fetchStream: streamOf(bytes), onBytes: (count) => { seen += count; } });
  assert.ok(fs.readFileSync(good).equals(bytes));
  assert.equal(seen, bytes.length);

  const bad = path.join(dir, "bad.bin");
  await assert.rejects(
    install.downloadVerified("https://example.invalid/x", bad, sha256(Buffer.from("something else")), { fetchStream: streamOf(bytes) }),
    /校验没通过/u,
  );
  assert.deepEqual(fs.readdirSync(dir), ["good.bin"]);
});

test("a large download waits for the disk without piling up listeners", async () => {
  const dir = scratch("download-big");
  const chunk = crypto.randomBytes(256 * 1024);
  const chunks = Array.from({ length: 120 }, () => chunk);
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning.name);
  process.on("warning", onWarning);
  try {
    await install.downloadVerified("https://example.invalid/big", path.join(dir, "big.bin"), sha256(Buffer.concat(chunks)), { fetchStream: async () => Readable.from(chunks) });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("warning", onWarning);
  }
  assert.equal(fs.statSync(path.join(dir, "big.bin")).size, chunk.length * chunks.length);
  assert.deepEqual(warnings, []);
});

test("a cancelled or failed install leaves nothing behind and is not installed", async () => {
  const storeDir = scratch("install");
  await assert.rejects(install.install(storeDir, { fetchStream: async () => { throw new Error("服务器返回 HTTP 503"); } }), /503/u);
  assert.equal(install.isInstalled(storeDir), false);
  assert.equal(fs.existsSync(install.installDir(storeDir)), false);

  await assert.rejects(install.install(storeDir, { fetchStream: streamOf(crypto.randomBytes(100)), isCancelled: () => true }), /已取消/u);
  assert.equal(fs.existsSync(install.installDir(storeDir)), false);
  await assert.rejects(install.install(storeDir, { source: "somewhere" }), /下载来源不对/u);
});

test("installed means a finished install of this version with its model file", () => {
  const storeDir = scratch("marker");
  const dir = install.installDir(storeDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(install.modelPath(storeDir), "model");
  assert.equal(install.isInstalled(storeDir), false);

  fs.writeFileSync(path.join(dir, "installed.json"), JSON.stringify({ runtime: install.RUNTIME_VERSION, model: install.MODEL.hash.value }));
  assert.equal(install.isInstalled(storeDir), true);

  fs.writeFileSync(path.join(dir, "installed.json"), JSON.stringify({ runtime: "0.0.1", model: install.MODEL.hash.value }));
  assert.equal(install.isInstalled(storeDir), false);
});

test("both download sources point at the pinned files", () => {
  for (const source of Object.keys(install.SOURCES)) {
    assert.match(install.modelUrl(source), /^https:\/\/[^/]+\/Xenova\/clip-vit-base-patch32\/resolve\/[0-9a-f]{40}\/onnx\/vision_model_fp16\.onnx$/u);
    for (const item of install.PACKAGES) {
      assert.match(install.packageUrl(source, item), new RegExp(`^https://[^/]+/${item.name}/-/${item.name}-${install.RUNTIME_VERSION.replaceAll(".", "\\.")}\\.tgz$`, "u"));
    }
  }
});

/* ---------- from pixels to a kind ---------- */

test("resampling weights cover the source and add up to one", () => {
  for (const [source, target] of [[198, 224], [640, 224], [224, 224], [3, 224]]) {
    const weights = kind.resampleWeights(source, target);
    assert.equal(weights.length, target);
    for (const item of weights) {
      assert.ok(item.first >= 0 && item.first + item.weights.length <= source);
      assert.ok(Math.abs(item.weights.reduce((total, weight) => total + weight, 0) - 1) < 1e-9);
    }
  }
});

test("preprocess gives a normalised 3x224x224 tensor of the centre of the picture", () => {
  // 400 x 200: left half red, right half blue. The centre crop sees both.
  const width = 400;
  const height = 200;
  const rgb = new Uint8Array(width * height * 3);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    rgb[pixel * 3 + (pixel % width < width / 2 ? 0 : 2)] = 255;
  }
  const tensor = kind.preprocess({ width, height, rgb });
  const at = (channel, y, x) => tensor[channel * kind.SIZE * kind.SIZE + y * kind.SIZE + x];
  const red = (value) => (value - 0.48145466) / 0.26862954;
  const blue = (value) => (value - 0.40821073) / 0.27577711;

  assert.equal(tensor.length, 3 * 224 * 224);
  assert.ok(Math.abs(at(0, 100, 10) - red(1)) < 1e-4);
  assert.ok(Math.abs(at(2, 100, 10) - blue(0)) < 1e-4);
  assert.ok(Math.abs(at(0, 100, 213) - red(0)) < 1e-4);
  assert.ok(Math.abs(at(2, 100, 213) - blue(1)) < 1e-4);
});

test("an embedding is given the kind of the label sentence it is closest to", () => {
  const labels = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "picture_kind_labels.json"), "utf8")).labels;
  assert.deepEqual([...new Set(labels.map((label) => label.kind))].sort(), [...kind.KINDS].sort());
  for (const label of labels) {
    const answer = kind.kindOfEmbedding(Float32Array.from(label.vector, (value) => value * 3));
    assert.equal(answer.kind, label.kind, label.prompt);
    assert.ok(answer.confidence > 0.5 && answer.confidence <= 1);
  }
});

/* ---------- the pass over pending pictures ---------- */

const grayPng = () => {
  // 2 x 2 grey PNG, 8 bit, no filter.
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.from([0, 10, 200, 0, 200, 10]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

test("classifyPending gives each readable non-sticker picture a kind and says why the others have none", async () => {
  const storeDir = scratch("kinds");
  const db = messageStore.openStore(path.join(storeDir, "messages.db"));
  pictureStore.ensurePictureSchema(db);
  const md5Of = (letter) => letter.repeat(32);
  const [PNG, GIF, GONE, STICKER] = ["a", "b", "c", "d"].map(md5Of);
  const addFile = db.prepare("INSERT INTO picture_files (md5, thumb, updated_at) VALUES (?, ?, 100)");
  const addPicture = db.prepare("INSERT INTO pictures (group_id, row_id, seq, md5, sent_at, sticker) VALUES ('1', ?, 0, ?, 100, ?)");
  const writeThumb = (md5, ext, bytes) => {
    const target = pictureStore.picturePath(storeDir, "thumb", md5, ext);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  };
  for (const [md5, ext, bytes, sticker] of [[PNG, "png", grayPng(), 0], [GIF, "gif", Buffer.from("GIF89a"), 0], [GONE, "png", null, 0], [STICKER, "png", grayPng(), 1]]) {
    addFile.run(md5, `${md5}.${ext}`);
    addPicture.run(`r-${md5}`, md5, sticker);
    if (bytes !== null) {
      writeThumb(md5, ext, bytes);
    }
  }
  const seen = [];
  const classifier = { classify: async (tensors) => tensors.map((tensor) => { seen.push(tensor.length); return { kind: "screenshot", confidence: 0.9 }; }) };

  const outcome = await kindStore.classifyPending(db, storeDir, classifier, { limit: 100, nowUnix: 200 });

  assert.deepEqual(outcome, { classified: 1, unsupported: 1, unreadable: 0, missing: 1, skipped: 0, left: 0 });
  assert.deepEqual(seen, [3 * 224 * 224]);
  assert.deepEqual([...kindStore.kindsOf(db, [PNG, GIF, GONE, STICKER])], [[PNG, "screenshot"]]);
  assert.deepEqual(kindStore.counts(db), { byKind: { screenshot: 1 }, classified: 1, left: 0 });

  // The missing one gets another look once its file arrives.
  writeThumb(GONE, "png", grayPng());
  db.prepare("UPDATE picture_files SET updated_at = 300 WHERE md5 = ?").run(GONE);
  assert.equal(kindStore.pendingCount(db), 1);
  assert.equal((await kindStore.classifyPending(db, storeDir, classifier, { limit: 100, nowUnix: 400 })).classified, 1);
  db.close();
});
