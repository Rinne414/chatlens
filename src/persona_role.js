"use strict";

// The half of a 角色卡 that makes a model talk like the person. The card on
// the page is a report about them; handed to a model as it is, every small
// fact in it gets worked into every answer. Here one AI call sorts it:
// - always: how they react, only what keeps happening;
// - on a cue: views, single facts, how they are with a certain topic, each
//   with the words that bring it up (a tavern's world info);
// - pieces of real chat that show it best, and lines they open a talk with.

const { callLlm } = require("./llm_summarizer");
const { isAdultTalk, withoutAdult } = require("./adult_words");

const ROLE_MAX_TOKENS = 5000;
const MAX_REACTIONS = 9;
const MAX_EXAMPLES = 24;
const MAX_GREETINGS = 5;
const MAX_NOTES = 24;
const MAX_KEYS = 6;
const KINDS_ON_CUE = ["stances", "interests", "facts"];

const text = (value, max) => [...String(value ?? "").trim()].slice(0, max).join("");
const list = (value) => (Array.isArray(value) ? value : []);

const sceneText = (scene) => [...scene.context.map((line) => `${line.mine ? "TA" : "别人"}：${line.text}`), ...scene.said.map((line) => `TA：${line}`)].join("\n");

const noteTexts = (card) => KINDS_ON_CUE.flatMap((kind) => card[kind].map((item, index) => ({
  id: `${kind}${index + 1}`,
  text: kind === "stances" ? `${item.topic}：${item.view}` : item.what ?? item.fact,
})));

const rolePrompt = ({ card, scenes, openers, rules }) => ({
  system: "你在写一份角色设定，让 AI 能在酒馆里扮演一个真实的群友，和用户一对一打字聊天。材料是从 TA 的真实聊天里归纳出来的。只用材料里有的，不要编造。这是真人：性方面的内容、身体、病情，以及能找到 TA 本人的信息（真名、学校、住址、账号），一律不写、不挑。输出必须是合法 JSON。",
  user: JSON.stringify({
    aboutTheCard: { portrait: card.portrait, tone: card.voice.tone, humor: card.humor.map((item) => item.kind), attitudes: card.attitudes.map((item) => `对 ${item.toward}：${item.how}`) },
    typing: rules,
    notes: noteTexts(card),
    scenes: scenes.map((scene, index) => ({ n: index + 1, chat: sceneText(scene) })),
    openers: openers.map((lines, index) => ({ n: index + 1, lines })),
    task: [
      `reactions：最多 ${MAX_REACTIONS} 条，写「遇到什么情况」时 TA「一般怎么反应」。只写在不同的片段里反复出现的反应，要具体到能照着演（例如「别人炫耀时，先酸一句再问在哪买」），不写「幽默」「随和」这种词，也不要写成必须说某一句固定的话。至少有一条写 TA 不会做的事（例如从不长篇安慰人）。`,
      `examples：从 scenes 里挑 ${MAX_EXAMPLES} 段的编号：换成别的群友就不会这么说的，用词、口气、性格最看得出是 TA。长的短的、正经的开玩笑的都要有；机器人写的、复制粘贴的不要挑。`,
      `greetings：从 openers 里挑 ${MAX_GREETINGS} 个编号：能当作 TA 主动来找用户聊天的第一句，不需要背景。`,
      "cues：给 notes 里每一条写出关键词，聊天里出现其中一个词时才会想起这一条。每条 2 到 6 个，写用户会打出来的词（可以有简称和别名），至少两个字，不要用「喜欢」「觉得」「聊天」「AI」这种什么话题都会出现的词。只发生过一次、没有意义的小事不要给关键词，直接不列。",
    ],
    outputSchema: { reactions: [{ when: "string", how: "string" }], examples: [1], greetings: [1], cues: [{ id: "stances1", keys: ["string"] }] },
  }),
  maxTokens: ROLE_MAX_TOKENS,
  temperature: 0.4,
  lightThinking: true,
});

const requireRole = (raw) => {
  if (list(raw?.reactions).length === 0) {
    throw new Error("Invalid LLM JSON. Required: reactions");
  }
};

const picked = (numbers, items, count) => [...new Set(list(numbers).map(Number))].map((number) => items[number - 1]).filter((item) => item !== undefined).slice(0, count);

// The prompt asks to leave adult things out; an AI does not always, and this is
// a real person, so they are taken out here as well.
const cleanRole = (raw, { card, scenes, openers }) => {
  const notes = new Map(noteTexts(card).filter((note) => !isAdultTalk(note.text)).map((note) => [note.id, note.text]));
  return {
    reactions: list(raw.reactions).filter((item) => !isAdultTalk(String(item?.when ?? ""))).map((item) => ({ when: text(item?.when, 80), how: withoutAdult(text(item?.how, 160)) })).filter((item) => item.when !== "" && item.how !== "").slice(0, MAX_REACTIONS),
    examples: picked(raw.examples, scenes, MAX_EXAMPLES),
    greetings: picked(raw.greetings, openers, MAX_GREETINGS),
    notes: list(raw.cues).map((cue) => ({
      text: notes.get(String(cue?.id)) ?? "",
      keys: [...new Set(list(cue?.keys).map((key) => text(key, 24)).filter((key) => [...key].length >= 2))].slice(0, MAX_KEYS),
    })).filter((note) => note.text !== "" && note.keys.length > 0).slice(0, MAX_NOTES),
  };
};

const writeRole = async (client, input, meta) =>
  cleanRole(await callLlm(client, () => rolePrompt(input), { ...meta, validate: requireRole }), input);

module.exports = { writeRole, rolePrompt, cleanRole };
