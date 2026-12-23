"use strict";

// 炼丹配方, the local half: which messages may report a training or picture
// setup (a speed, a learning rate, a batch size, how much VRAM it took), and
// reading the numbers people type. No AI here.

const CONTEXT_BEFORE_SECONDS = 8 * 60;
const CONTEXT_AFTER_SECONDS = 5 * 60;
// Reports this close together in one group are one conversation.
const SAME_TALK_SECONDS = 10 * 60;
const MAX_LINES = 14;
const MAX_LINE_CHARS = 300;
const MIN_CHARS = 4;
// A longer message is an announcement or an AI's answer pasted in, not a report.
const MAX_CHARS = 1200;

// Nearly every message fails this, and it is much cheaper than the ones below.
const MAYBE = /[\d一二两三四五六七八九十半].{0,12}(?:步|张|it|图|ep)|e-\d|率|lr|bs|batch|显存|vram|占|吃|只要|只需|每步|出图/iu;
const SPEED = /\d\s*(?:s|sec|秒|分钟|分|min)?\s*\/\s*(?:it|iter|step|步|张)|it\/s|(?:\d|[一二两三四五六七八九十半])\s*(?:s|秒|分钟|分)\s*(?:钟)?(?:就|能|可以|左右|多)?\s*(?:一|1|每|出|跑|完)\s*(?:步|张|图|个?ep)|\d+\s*步.{0,12}(?:\d|[一二两三四五六七八九十半])\s*个?\s*(?:s|秒|分|小时|h)|(?:一张|单张|出图|每步|一步).{0,6}\d+(?:\.\d+)?\s*(?:s|秒|分)/iu;
const LEARNING_RATE = /\d(?:\.\d+)?e-\d|(?:学习率|\blr\b)[^\d\n]{0,8}\d/iu;
const BATCH = /(?:\bbs|batch(?:\s?size)?)\s?[=:：]?\s?\d/iu;
const VRAM = /显存[^\d\n]{0,8}\d+(?:\.\d+)?\s?g|\d+(?:\.\d+)?\s?g(?:b|ib)?\s?(?:的)?(?:vram|显存)|(?:占用?|吃|只要|只需要?)[^\d\n]{0,4}\d+(?:\.\d+)?\s?g(?:b|ib)?(?![a-z])/iu;
// Talk about training or making pictures: a VRAM or batch number alone may be about anything.
const ABOUT = /炼|练|训练?|炉|lora|loha|lokr|底模|出图|生图|一张|一步|分辨率|anima|moss|sdxl|\bxl\b|flux|krea|\bnai\b|wan|h3|模型|comfy/iu;

const isCandidate = (text) => {
  const said = text.trim();
  if (said.length < MIN_CHARS || said.length > MAX_CHARS) {
    return false;
  }
  return MAYBE.test(said) && (SPEED.test(said) || LEARNING_RATE.test(said) || ((BATCH.test(said) || VRAM.test(said)) && ABOUT.test(said)));
};

const candidatesOf = (db, { groupIds, fromUnix, settled }) => {
  const rows = db.prepare(`
    SELECT row_id AS rowId, sent_at AS sentAt, text FROM messages
    WHERE group_id = ? AND sent_at >= ? AND is_media = 0 ORDER BY sent_at, row_id`);
  const found = [];
  for (const groupId of groupIds) {
    for (const { text, ...row } of rows.iterate(groupId, fromUnix)) {
      if (isCandidate(text) && !settled.has(`${groupId}|${row.rowId}`)) {
        found.push({ groupId, ...row });
      }
    }
  }
  return found;
};

// Candidates of one talk together: [{ groupId, groupName, candidates, fromUnix, toUnix }]
const talksOf = (candidates) => {
  const talks = [];
  for (const candidate of candidates) {
    const last = talks.at(-1);
    if (last !== undefined && last.groupId === candidate.groupId && candidate.sentAt - last.toUnix <= SAME_TALK_SECONDS) {
      last.candidates.push(candidate);
      last.toUnix = candidate.sentAt;
    } else {
      talks.push({ groupId: candidate.groupId, candidates: [candidate], fromUnix: candidate.sentAt, toUnix: candidate.sentAt });
    }
  }
  return talks;
};

// The lines the AI reads of a talk: the reports, what the same people said
// around them (that is where the card and the model are named), and the lines
// just before.
const linesOf = (db, talk) => {
  const reports = new Set(talk.candidates.map((candidate) => candidate.rowId));
  const rows = db.prepare(`
    SELECT row_id AS rowId, sent_at AS sentAt, speaker, speaker_uin AS uin, text FROM messages
    WHERE group_id = ? AND sent_at >= ? AND sent_at <= ? AND is_media = 0 AND text <> '' ORDER BY sent_at, row_id
  `).all(talk.groupId, talk.fromUnix - CONTEXT_BEFORE_SECONDS, talk.toUnix + CONTEXT_AFTER_SECONDS);
  const people = new Set(rows.filter((row) => reports.has(row.rowId)).map((row) => row.uin));
  const weight = (row, index) => {
    if (reports.has(row.rowId)) {
      return 3;
    }
    if (people.has(row.uin)) {
      return ABOUT.test(row.text) || /\d/u.test(row.text) ? 2 : 1;
    }
    return reports.has(rows[index + 1]?.rowId) || reports.has(rows[index + 2]?.rowId) ? 1.5 : 0;
  };
  const limit = Math.max(MAX_LINES, reports.size + 6);
  const kept = new Set(rows.map((row, index) => [row, weight(row, index)]).filter(([, value]) => value > 0)
    .sort((left, right) => right[1] - left[1]).slice(0, limit).map(([row]) => row));
  return rows.filter((row) => kept.has(row)).map((row) => ({ ...row, text: row.text.replace(/\s+/gu, " ").trim().slice(0, MAX_LINE_CHARS) }));
};

/* ---------- numbers as people type them ---------- */

const CHINESE_NUMBER = { 半: 0.5, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

const numbersIn = (text) => [
  ...[...text.matchAll(/\d+(?:\.\d+)?/gu)].map((match) => Number(match[0])),
  ...[...text.matchAll(/[半一二两三四五六七八九十]/gu)].map((match) => CHINESE_NUMBER[match[0]]),
];

const isClose = (left, right) => Math.abs(left - right) <= Math.max(0.011, Math.abs(right) * 0.02);

const saysNumber = (text, value) => numbersIn(text).some((number) => number === value);

// Seconds are believed when the text has them as typed, as it/s, in minutes or
// hours, as a range's middle, or as a total over a number of steps.
const saysSeconds = (text, seconds) => {
  const numbers = [...new Set(numbersIn(text))].filter((number) => number > 0);
  const whole = numbers.flatMap((number) => [number, number * 60, number * 3600]);
  if (numbers.some((number) => isClose(1 / number, seconds)) || whole.some((number) => isClose(number, seconds))) {
    return true;
  }
  const counts = numbers.filter((number) => number >= 4 && Number.isInteger(number));
  if (whole.some((total) => counts.some((count) => count !== total && isClose(total / count, seconds)))) {
    return true;
  }
  return numbers.some((low, index) => numbers.slice(index + 1).some((high) => high !== low && Math.max(low, high) / Math.min(low, high) <= 3 && isClose((low + high) / 2, seconds)));
};

const compact = (text) => String(text ?? "").toLowerCase().replace(/[\s_\-·]+/gu, "");
const saysText = (text, words) => compact(words) !== "" && compact(text).includes(compact(words));

// "832*1216", "1024", "2mp", "150w 像素" -> megapixels, null when it is not clear.
const megapixelsOf = (resolution) => {
  const text = String(resolution ?? "").toLowerCase();
  const sides = /(\d{3,4})(?:\s*[x×*✕]\s*|\s+)(\d{3,4})/u.exec(text);
  if (sides !== null) {
    return (Number(sides[1]) * Number(sides[2])) / 1048576;
  }
  const area = /(\d+(?:\.\d+)?)\s*(mp|m像素|百万|w|万)/u.exec(text);
  if (area !== null) {
    return ["w", "万"].includes(area[2]) ? Number(area[1]) / 100 : Number(area[1]);
  }
  const side = /^\D*(\d{3,4})\D*$/u.exec(text);
  return side !== null && Number(side[1]) >= 256 && Number(side[1]) <= 4096 ? (Number(side[1]) ** 2) / 1048576 : null;
};

module.exports = { isCandidate, candidatesOf, talksOf, linesOf, saysNumber, saysSeconds, saysText, megapixelsOf };
