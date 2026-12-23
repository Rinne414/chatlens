"use strict";

// 帮我接话: a few ways to answer one message, each with a different purpose,
// typed the way the user types. Written from the talk around that message and
// from how the user has really answered this person, this group and others.
// Nothing is ever sent: the page only copies.

const { callLlm } = require("./llm_summarizer");
const { spoken, isTyped, measureStyle, styleRules } = require("./persona_style");
const { rowsTogether, sceneReader, spacedNames, isScene, spread, clip } = require("./persona_scenes");

const PURPOSE = "reply";
const DAY = 86400;
const STYLE_DAYS = 120;
const MAX_OWN_ROWS = 3000;
const BEFORE_LINES = 16;
const AFTER_LINES = 8;
const TALK_SECONDS = 3 * 3600;
const SAMPLES = { person: 10, group: 14, others: 12 };
const MIN_OWN_BURSTS = 20;
const MAX_OPTIONS = 4;
const MAX_LINES = 4;
const MAX_LINE_CHARS = 200;
const MAX_WISH_CHARS = 200;
const ANSWER_TOKENS = 1500;

const lineText = (row, names) => (row.isMedia === 1 ? "［图片或文件］" : clip(spoken(row.text, names)));

// The message to answer and the talk around it, oldest first.
const talkAround = (db, { groupId, rowId, names = [] }) => {
  const columns = "row_id AS rowId, sent_at AS sentAt, speaker_uin AS uin, speaker, text, is_media AS isMedia, is_self AS isSelf";
  const target = db.prepare(`SELECT ${columns} FROM messages WHERE group_id = ? AND row_id = ?`).get(groupId, rowId);
  if (target === undefined) {
    return null;
  }
  const near = (compare, order, limit) => db.prepare(`
    SELECT ${columns} FROM messages WHERE group_id = @groupId AND sent_at ${compare} @at AND sent_at BETWEEN @at - ${TALK_SECONDS} AND @at + ${TALK_SECONDS} AND row_id <> @rowId
    ORDER BY sent_at ${order}, row_id ${order} LIMIT ${limit}`).all({ groupId, at: target.sentAt, rowId });
  // A run of pictures says no more than one.
  const isRepeatedPicture = (row, index, rows) => row !== target && row.isMedia === 1 && rows[index - 1]?.isMedia === 1;
  const lines = [...near("<=", "DESC", BEFORE_LINES).reverse(), target, ...near(">", "ASC", AFTER_LINES)]
    .filter((row, index, rows) => !isRepeatedPicture(row, index, rows)).map((row) => ({ who: row.isSelf === 1 ? "我" : row.speaker || "群友", text: lineText(row, names), answer: row === target })).filter((line) => line.text !== "");
  return { target, lines };
};

// How the user answers: first this person, then this group, then anyone.
const ownWays = (db, { groupId, targetUin, myUins, now, names = [] }) => {
  const rows = db.prepare(`
    SELECT group_id AS groupId, row_id AS rowId, sent_at AS sentAt, text, reply_to_seq AS replyToSeq, reply_to_uin AS replyToUin
    FROM messages WHERE is_self = 1 AND sent_at >= ? AND is_media = 0 ORDER BY sent_at DESC LIMIT ${MAX_OWN_ROWS}
  `).all(now - STYLE_DAYS * DAY).map((row) => ({ ...row, said: spoken(row.text, names) })).filter((row) => isTyped(row.said));
  const together = rowsTogether(rows);
  const read = sceneReader(db, myUins, names);
  const used = new Set();
  const take = (count, isWanted) => {
    const scenes = spread(together.filter((row) => !used.has(row) && isWanted(row[0])), count * 2).map((row) => ({ row, scene: read(row) })).filter(({ scene }) => isScene(scene)).slice(0, count);
    scenes.forEach(({ row }) => used.add(row));
    return scenes.map(({ scene }) => scene);
  };
  return {
    rules: together.length < MIN_OWN_BURSTS ? [] : styleRules(measureStyle(together.map((row) => row.map((item) => item.said)))),
    toThisPerson: targetUin === "" ? [] : take(SAMPLES.person, (first) => String(first.replyToUin) === targetUin),
    inThisGroup: take(SAMPLES.group, (first) => first.groupId === groupId),
    elsewhere: take(SAMPLES.others, (first) => first.groupId !== groupId),
  };
};

const sampleText = (scene) => [...scene.context.slice(-2).map((line) => `${line.mine ? "我" : "别人"}：${line.text}`), ...scene.said.map((line) => `我：${line}`)].join("\n");

const materialOf = (db, { groupId, rowId, myUins, now }) => {
  const names = spacedNames(db, now - STYLE_DAYS * DAY);
  const talk = talkAround(db, { groupId: String(groupId), rowId: String(rowId), names });
  if (talk === null) {
    throw new Error("没有找到这条消息。");
  }
  return { talk, ways: ownWays(db, { groupId: String(groupId), targetUin: String(talk.target.uin ?? ""), myUins, now, names }) };
};

const replyPrompt = ({ talk, ways, wish }) => ({
  system: "你替「我」想，在群聊里接下来可以怎么回。写出来的话要像我自己打的，我会直接复制去发。输出必须是合法 JSON。",
  user: JSON.stringify({
    chat: talk.lines.map((line) => `${line.answer ? "【要回这一句】" : ""}${line.who}：${line.text}`),
    howIType: ways.rules,
    howIAnsweredThisPerson: ways.toThisPerson.map(sampleText),
    howITalkInThisGroup: ways.inThisGroup.map(sampleText),
    howITalkElsewhere: ways.elsewhere.map(sampleText),
    ...(wish === "" ? {} : { whatIWantToSay: wish }),
    task: [
      `给 ${MAX_OPTIONS} 种回法，像游戏里的对话选项：每一种会把聊天带去不同的方向（例如认真答、接着开玩笑、反问、轻轻带过），按这段聊天挑合适的，不要硬凑。`,
      "intent：2 到 6 个简体字，说这样回是想干什么。",
      "messages：真的要发出去的文字。长短、标点、用字照 howIType 和我以前的回复来；我会分几条发的就分几条。先接住对方那句话在说的事，不要答非所问。",
      "我以前的回复只用来学说话的样子，不要照抄里面的句子和梗。",
      "不要替我编事实：我没说过的经历、数字、时间，都不要写，也不要替我答应别人什么。只有我知道答案的，就写成反问或先应一声。",
      wish === "" ? null : "whatIWantToSay 是我想表达的意思：每一种回法都要说到它，只是语气和说法不同。",
    ].filter(Boolean),
    outputSchema: { options: [{ intent: "string", messages: ["string"] }] },
  }),
  maxTokens: ANSWER_TOKENS,
  temperature: 0.8,
  // Someone is waiting in front of the screen.
  lightThinking: true,
});

const cleanOptions = (raw) => (Array.isArray(raw?.options) ? raw.options : []).map((option) => ({
  intent: [...String(option?.intent ?? "").trim()].slice(0, 12).join(""),
  messages: (Array.isArray(option?.messages) ? option.messages : []).map((line) => [...String(line ?? "").trim()].slice(0, MAX_LINE_CHARS).join("")).filter((line) => line !== "").slice(0, MAX_LINES),
})).filter((option) => option.messages.length > 0).slice(0, MAX_OPTIONS);

const suggestReplies = async (client, { talk, ways, wish = "" }) => {
  const asked = String(wish).trim().slice(0, MAX_WISH_CHARS);
  return cleanOptions(await callLlm(client, () => replyPrompt({ talk, ways, wish: asked }), {
    purpose: PURPOSE,
    messages: talk.lines.length,
    validate: (raw) => {
      if (cleanOptions(raw).length === 0) {
        throw new Error("Invalid LLM JSON. Required array is missing: options");
      }
    },
  }));
};

module.exports = { materialOf, suggestReplies, cleanOptions };
