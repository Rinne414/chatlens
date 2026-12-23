"use strict";

// The blind test of a 角色卡 (two calls): with only the card, write what the
// person says next in talks the card's writer never saw; then a judge that has
// not seen the card is shown each real answer beside the written one and picks
// the real one. A card that resembles the person makes that hard: about half
// right is the best result.

const { callLlm } = require("./llm_summarizer");

const REPLY_MAX_TOKENS = 4000;
const JUDGE_MAX_TOKENS = 3000;
const ANSWER_CHARS = 160;
const LINE_BREAK = " / ";

const list = (value) => (Array.isArray(value) ? value : []);
// The real answer and the written one are put in the same shape, so only the
// words can tell them apart.
const sameShape = (lines) => [...list(lines).map((line) => String(line ?? "").replace(/\s+/gu, " ").trim()).filter(Boolean).join(LINE_BREAK)].slice(0, ANSWER_CHARS).join("");

const talkOf = (scene, me) => scene.context.map((line) => `${line.mine ? me : "别人"}：${line.text}`).join("\n");

const requireList = (key) => (raw) => {
  if (list(raw?.[key]).length === 0) {
    throw new Error(`Invalid LLM JSON. No ${key}`);
  }
};

const replyPrompt = (cardAsText, scenes) => ({
  system: `${cardAsText}\n\n输出必须是合法 JSON。`,
  user: JSON.stringify({
    task: "下面每一条是一段聊天，互不相关。写出你接下来会发的消息：可以是几条，按顺序放进 messages。",
    chats: scenes.map((scene, index) => ({ n: index + 1, chat: talkOf(scene, "你") })),
    outputSchema: { replies: [{ n: 1, messages: ["string"] }] },
  }),
  maxTokens: REPLY_MAX_TOKENS,
  temperature: 0.8,
  lightThinking: true,
});

// Which side (A or B) holds the real reply: fixed by the question's number, so
// a rerun asks the same thing, and balanced so "always A" scores half.
const realSide = (n) => ((n * 7 + 3) % 4 < 2 ? "A" : "B");

const judgePrompt = (pairs) => ({
  system: "每一题有一段群聊和两条接下去的回复：一条是真人当时发的，一条是 AI 模仿这个人写的（「 / 」表示分成几条发）。判断哪一条是真人发的。输出必须是合法 JSON。",
  user: JSON.stringify({
    questions: pairs.map(({ n, chat, real, written }) => (realSide(n) === "A" ? { n, chat, A: real, B: written } : { n, chat, A: written, B: real })),
    outputSchema: { picks: [{ n: 1, real: "A | B", why: "一句话理由" }] },
  }),
  maxTokens: JUDGE_MAX_TOKENS,
  temperature: 0,
});

// playText(said): the card as a prompt, with the notes those words bring up.
// -> { questions: [{ n, groupName, partnerName, said, real, written, judgedReal, why }], asked, spotted }
// spotted: how many times the judge found the real reply.
const blindTest = async (client, playText, scenes, { purpose, groupName }) => {
  if (scenes.length === 0) {
    return { questions: [], asked: 0, spotted: 0 };
  }
  const raw = await callLlm(client, () => replyPrompt(playText(scenes.map((scene) => talkOf(scene, "你")).join("\n")), scenes), { purpose, validate: requireList("replies") });
  const written = new Map(list(raw.replies).map((item) => [Number(item?.n), sameShape(item?.messages)]));
  const pairs = scenes.map((scene, index) => ({ n: index + 1, scene, chat: talkOf(scene, "TA"), real: sameShape(scene.said), written: written.get(index + 1) ?? "" }))
    .filter((pair) => pair.written !== "" && pair.real !== "");
  if (pairs.length === 0) {
    return { questions: [], asked: 0, spotted: 0 };
  }
  const judged = await callLlm(client, () => judgePrompt(pairs), { purpose, validate: requireList("picks") });
  const picks = new Map(list(judged.picks).map((item) => [Number(item?.n), { side: String(item?.real ?? "").trim().toUpperCase().slice(0, 1), why: [...String(item?.why ?? "").trim()].slice(0, 200).join("") }]));
  const questions = pairs.filter(({ n }) => ["A", "B"].includes(picks.get(n)?.side)).map(({ n, scene, real, written: answer }) => {
    const last = scene.context.at(-1);
    return { n, groupName: groupName(scene.groupId), partnerName: last.name, said: last.text, real, written: answer, judgedReal: picks.get(n).side === realSide(n), why: picks.get(n).why };
  });
  return { questions, asked: questions.length, spotted: questions.filter((question) => question.judgedReal).length };
};

module.exports = { blindTest, realSide };
