"use strict";

// Short pieces of real chat around what someone said, for a card that has to
// talk like them: what was said just before, then everything they sent in a
// row. No AI here.

const messageStore = require("./message_store");
const { isAdultTalk } = require("./adult_words");
const { spoken, isTyped } = require("./persona_style");

const IN_A_ROW_SECONDS = 90;
const BEFORE_SECONDS = 4 * 60;
const BEFORE_LINES = 3;
const CLEAR_QUOTE_CHARS = 5;
const MAX_ROW_LINES = 4;
const MAX_LINE_CHARS = 120;
// A line nobody wrote anything around for this long starts a talk.
const QUIET_SECONDS = 15 * 60;
const MIN_OPENER_CHARS = 4;
const MAX_OWN_MESSAGES = 12000;

const clip = (text) => [...text.replace(/\n+/gu, " ")].slice(0, MAX_LINE_CHARS).join("");

const spacedNames = (db, fromUnix) => db.prepare("SELECT DISTINCT TRIM(speaker) AS name FROM messages WHERE sent_at >= ? AND speaker LIKE '% %'").all(fromUnix)
  .map((row) => row.name).filter((name) => /\s/u.test(name)).sort((left, right) => right.length - left.length);

const ownRows = (db, { uin, fromUnix, toUnix, names }) => db.prepare(`
  SELECT group_id AS groupId, row_id AS rowId, sent_at AS sentAt, text, reply_to_seq AS replyToSeq, reply_to_uin AS replyToUin
  FROM messages WHERE speaker_uin = ? AND sent_at >= ? AND sent_at < ? AND is_media = 0 ORDER BY sent_at DESC LIMIT ${MAX_OWN_MESSAGES}
`).all(String(uin), fromUnix, toUnix).map((row) => ({ ...row, said: spoken(row.text, names) })).filter((row) => isTyped(row.said));

// Everything one person sent in a row, oldest first.
const rowsTogether = (rows) => {
  const together = [];
  for (const row of [...rows].sort((left, right) => left.groupId.localeCompare(right.groupId) || left.sentAt - right.sentAt)) {
    const last = together.at(-1);
    if (last !== undefined && last[0].groupId === row.groupId && row.sentAt - last.at(-1).sentAt <= IN_A_ROW_SECONDS && row.replyToSeq === "") {
      last.push(row);
    } else {
      together.push([row]);
    }
  }
  return together;
};

// uins: whose lines count as their own.
const sceneReader = (db, uins, names) => {
  const before = db.prepare(`
    SELECT row_id AS rowId, sent_at AS sentAt, speaker_uin AS uin, speaker, text FROM messages
    WHERE group_id = @groupId AND sent_at >= @from AND (sent_at < @at OR (sent_at = @at AND CAST(row_id AS INTEGER) < CAST(@rowId AS INTEGER))) AND is_media = 0 AND text <> ''
    ORDER BY sent_at DESC, row_id DESC LIMIT ${BEFORE_LINES}`);
  return (row) => {
    const [first] = row;
    const lines = before.all({ groupId: first.groupId, from: first.sentAt - BEFORE_SECONDS, at: first.sentAt, rowId: first.rowId }).reverse()
      .map((line) => ({ mine: uins.includes(line.uin), name: line.speaker, text: clip(spoken(line.text, names)), rowId: line.rowId })).filter((line) => line.text !== "");
    const answered = first.replyToSeq === "" ? undefined : messageStore.repliedMessages(db, first.groupId, [first]).get(first.rowId);
    const quoted = answered === undefined || answered.isMedia === 1 ? "" : clip(spoken(answered.text, names));
    // A quoted message says what is answered; the lines before it in a busy
    // group are other talks, needed only when the quote is too short to follow.
    const around = [...quoted].length >= CLEAR_QUOTE_CHARS ? [] : lines.filter((line) => line.text !== quoted).slice(-2);
    const context = quoted === "" ? lines : [...around, { mine: uins.includes(String(first.replyToUin)), name: answered.speaker, text: quoted }];
    return {
      groupId: first.groupId, rowId: first.rowId, rowIds: row.map((item) => item.rowId), sentAt: first.sentAt, answers: quoted !== "",
      context, said: row.slice(0, MAX_ROW_LINES).map((item) => clip(item.said)),
    };
  };
};

const spread = (items, count) => (items.length <= count ? items : Array.from({ length: count }, (_, index) => items[Math.floor((index * items.length) / count)]));

const isScene = (scene) => scene.context.length > 0 && !scene.context.at(-1).mine && scene.context.at(-1).text !== scene.said[0];

// { bursts, scenes, heldOut, openers }: scenes to choose examples from,
// heldOut never shown to the AI that writes the card, openers what they said
// into a quiet group. The person is real: adult talk is in none of them.
const gatherScenes = (db, { uin, fromUnix, toUnix, sceneCount = 60, heldOutCount = 24, openerCount = 30 }) => {
  const names = spacedNames(db, fromUnix);
  const together = rowsTogether(ownRows(db, { uin, fromUnix, toUnix, names }));
  const read = sceneReader(db, [String(uin)], names);
  // Read more than needed: some have nothing readable before them.
  const candidates = spread(together, (sceneCount + heldOutCount) * 3).map(read).filter((scene) => isScene(scene) && !isAdultTalk(...scene.context.map((line) => line.text), ...scene.said));
  const heldOut = spread(candidates.filter((scene) => scene.said.join("").length >= 3), heldOutCount);
  const held = new Set(heldOut.map((scene) => scene.rowId));
  const heldWords = new Set(heldOut.flatMap((scene) => scene.said));
  const free = candidates.filter((scene) => !held.has(scene.rowId) && !scene.said.some((line) => heldWords.has(line)));
  // Answers to someone make clearer examples than lines thrown in between.
  const scenes = spread([...free].sort((left, right) => Number(right.answers) - Number(left.answers) || left.sentAt - right.sentAt).slice(0, sceneCount * 2), sceneCount);
  const quietBefore = db.prepare("SELECT 1 FROM messages WHERE group_id = ? AND sent_at >= ? AND sent_at < ? LIMIT 1");
  const openers = spread(together.filter(([first]) => first.replyToSeq === "" && !first.text.trim().startsWith("@") && [...first.said].length >= MIN_OPENER_CHARS), openerCount * 12)
    .filter((row) => !isAdultTalk(...row.map((item) => item.said)) && quietBefore.get(row[0].groupId, row[0].sentAt - QUIET_SECONDS, row[0].sentAt) === undefined)
    .map((row) => row.slice(0, MAX_ROW_LINES).map((item) => clip(item.said))).slice(0, openerCount);
  return { bursts: together.map((row) => row.map((item) => item.said)), scenes, heldOut, openers };
};

module.exports = { gatherScenes, spacedNames, rowsTogether, sceneReader, isScene, spread, clip };
