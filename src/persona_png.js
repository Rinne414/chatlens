"use strict";

// The picture file a tavern imports: the person's avatar as a PNG with the
// card in its text chunks ("chara" = V2, "ccv3" = V3, base64 of the JSON).

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const jpeg = require("jpeg-js");

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NO_AVATAR = path.join(__dirname, "..", "web", "icons", "icon-512.png");
const IEND_BYTES = 12;
const MAX_AVATAR_MEGAPIXELS = 20;

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});
const crc32 = (bytes) => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

const pngOf = ({ width, height, data }) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = (y * width + x) * 4;
      const to = y * (width * 3 + 1) + 1 + x * 3;
      rows[to] = data[from];
      rows[to + 1] = data[from + 1];
      rows[to + 2] = data[from + 2];
    }
  }
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
};

// Avatars come as JPEG, sometimes PNG; anything else gets the program's icon.
const pictureOf = (avatar) => {
  if (avatar?.subarray(0, 8).equals(SIGNATURE)) {
    return avatar;
  }
  try {
    return pngOf(jpeg.decode(avatar, { maxResolutionInMP: MAX_AVATAR_MEGAPIXELS }));
  } catch {
    return fs.readFileSync(NO_AVATAR);
  }
};

const v3Of = ({ data }) => ({
  spec: "chara_card_v3",
  spec_version: "3.0",
  data: { ...data, group_only_greetings: [], character_book: { ...data.character_book, entries: data.character_book.entries.map((entry) => ({ ...entry, use_regex: false })) } },
});

const textChunk = (keyword, value) => chunk("tEXt", Buffer.from(`${keyword}\0${Buffer.from(JSON.stringify(value), "utf8").toString("base64")}`, "latin1"));

const cardPng = (card, avatar) => {
  const picture = pictureOf(avatar);
  const end = picture.length - IEND_BYTES;
  return Buffer.concat([picture.subarray(0, end), textChunk("chara", card), textChunk("ccv3", v3Of(card)), picture.subarray(end)]);
};

module.exports = { cardPng };
