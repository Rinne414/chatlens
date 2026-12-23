"use strict";

// A 角色卡 as a character card taverns import (chara_card_v2:
// github.com/malfoyslastname/character-card-spec-v2). How they type stands in
// the description too: system_prompt and post_history_instructions only count
// when the user's tavern is set to prefer the card's.

const { isAdultTalk, withoutAdult } = require("./adult_words");

const EXAMPLE_START = "<START>";
const SCAN_DEPTH = 4;
const NOTE_TOKENS = 600;

const bullets = (lines) => lines.map((line) => `- ${line}`).join("\n");
const sceneExample = (scene) => [
  EXAMPLE_START,
  ...scene.context.map((line) => `${line.mine ? "{{char}}" : "{{user}}"}: ${line.text}`),
  ...scene.said.map((line) => `{{char}}: ${line}`),
].join("\n");

// A real person's card goes to another program: what would find them stays out.
const FINDS_THEM = /github|账号|帳號|QQ ?[号號]|微信|手机号|手機號|电话|電話|住在|住址/iu;
const forPlay = (words) => (withoutAdult(words).match(/[^，。；\n]*[，。；\n]?/gu) ?? []).filter((clause) => !FINDS_THEM.test(clause)).join("").trim();
// Nothing is said about a person whose own name is adult, and a line that
// loses its beginning goes altogether: the rest of it makes no sense alone.
const named = (label, words) => (isAdultTalk(label, String(words).split(/[，。；]/u)[0]) || forPlay(words) === "" ? null : `${label}：${forPlay(words)}`);

// The card's own words about them, the counted habits and how they react:
// compared on held-out talks, this read more like the person than a short
// summary of the card did.
const descriptionOf = ({ card, role, rules }) => [
  `{{char}}是一个真实的群友，正在聊天软件上和{{user}}打字聊天。${forPlay(card.portrait)}`,
  `【{{char}}怎么打字】\n${bullets([
    forPlay(card.voice.tone),
    forPlay(card.voice.sentences),
    ...rules,
    ...card.humor.map((item) => named("开玩笑", item.kind)),
    ...card.attitudes.map((item) => named(`对${item.toward}`, item.how)),
  ].filter(Boolean))}`,
  `【{{char}}的反应】\n${bullets(role.reactions.map((item) => `${item.when}：${item.how}`))}`,
].join("\n\n");

const SYSTEM_PROMPT = [
  "{{original}}",
  "这是手机上的打字聊天，不是小说。只写{{char}}会发出去的消息：不写动作、神态、心理活动和旁白，不用星号，不用引号。",
  "照【{{char}}怎么打字】和真实聊天里的样子写：每行是单独一条消息，用词、长短、口气都像{{char}}本人，有自己的意见和脾气，不要写成谁都会说的客气话。",
  "不要把{{user}}的话重复一遍，也不要拿{{user}}用过的词加个问号当回复。",
].join("\n");

const LAST_WORD = "写{{char}}接下来发的消息：接着{{user}}刚说的话，用{{char}}自己的说法和态度。不要复述设定和{{user}}的话，不要替{{user}}说话。";

const tavernCard = ({ name, card, role, rules, builtAt }) => {
  const [first = ["在吗"], ...others] = role.greetings;
  return {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      name,
      description: descriptionOf({ card, role, rules }),
      personality: "",
      scenario: "{{char}}和{{user}}是认识的群友，在聊天软件上私聊。",
      first_mes: first.join("\n"),
      mes_example: role.examples.map(sceneExample).join("\n"),
      creator_notes: "由 ChatLens 从真实聊天整理。只供自己使用。",
      system_prompt: SYSTEM_PROMPT,
      post_history_instructions: LAST_WORD,
      alternate_greetings: others.map((lines) => lines.join("\n")),
      character_book: {
        name,
        scan_depth: SCAN_DEPTH,
        token_budget: NOTE_TOKENS,
        recursive_scanning: false,
        extensions: {},
        entries: role.notes.map((note, index) => ({
          id: index, keys: note.keys, content: `{{char}}：${note.text}`, extensions: {}, enabled: true, insertion_order: 100, comment: note.keys[0], selective: false, secondary_keys: [], constant: false, position: "after_char",
        })),
      },
      tags: ["群友"],
      creator: "ChatLens",
      character_version: new Date(builtAt * 1000).toISOString().slice(0, 10),
      extensions: {},
    },
  };
};

const filled = (words, name) => words.replaceAll("{{char}}", name).replaceAll("{{user}}", "对方").replaceAll("{{original}}\n", "").replaceAll(`${EXAMPLE_START}\n`, "\n");

// The notes a tavern would bring up for these words.
const notesFor = (card, said) => {
  const words = said.toLowerCase();
  return card.data.character_book.entries.filter((entry) => entry.keys.some((key) => words.includes(key.toLowerCase()))).map((entry) => entry.content);
};

// The same card as one text, for any AI chat. said: what the notes are looked
// up for; without it every note is listed.
const roleText = (card, said = null) => {
  const { name, description, system_prompt: system, mes_example: examples, character_book: book } = card.data;
  const notes = said === null ? book.entries.map((entry) => entry.content) : notesFor(card, said);
  return filled([
    `你来扮演 ${name}。`,
    system,
    description,
    notes.length === 0 ? null : `【聊到才会提的】\n${bullets(notes)}`,
    `【{{char}}真实的聊天】${examples}`,
    LAST_WORD,
  ].filter(Boolean).join("\n\n"), name);
};

module.exports = { tavernCard, roleText, notesFor };
