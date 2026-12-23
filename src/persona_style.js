"use strict";

// How someone types, measured instead of described: how long a message is,
// what ends it, how many in a row. An AI told "short" writes thirty
// characters; told "half are under six" it does not.

const LONG_CHARS = 30;
const STOP = /[。.]$/u;
const EMOJI = /\p{Extended_Pictographic}/u;
const LAUGH = /^(?:哈{2,}|笑死|绷|草+$|艹|w{2,}$|233)/u;
const TRADITIONAL = /[這個們說時沒為來對會過還點嗎開關樣學習東車電話買賣讓從後裡種應該當實際幾問題麼當錢發經過覺]/gu;
const SIMPLIFIED = /[这个们说时没为来对会过还点吗开关样学习东车电话买卖让从后里种应该当实际几问题么钱发经过觉]/gu;
const PARTICLES = /(?:啊|呀|呢|吧|吗|嘛|哦|喔|噢|诶|欸|啦|捏|喵|咪|呗|哈|的说|w+|~|～|\.{2,}|…+|（|\()$/u;
// A chat program's stand-ins, and the people a message is addressed to.
const PLACEHOLDER = /\[[^\]]{1,12}\]|\bnt_\d+\b|\/[\p{Script=Han}]{1,6}(?=\s|$)/gu;
// A name may hold brackets with spaces inside: @someone（selling a 4060 16g） ok
const MENTION = /@(?:[（([【][^（）()[\]【】@\n]{0,40}[）)\]】]|\S)+(?:\s(?!\s)[^\s@]{0,1}(?=\s))?/gu;
// Sent by a bot from the person's account, or pasted: stage directions, links, forms.
const NOT_TYPED = /^[（(][^（）()]{6,}[）)]|[（(][^（）()]{5,}[）)][~～♡。]*\s*$|https?:\/\/|^\/|^```|\n.*\n.*\n/u;
// A pasted prompt: a run of comma-separated English words.
const PROMPT_TAGS = /(?:[a-z][a-z_ ()\d.:-]*,\s*){3,}/iu;
const MAX_TYPED_CHARS = 160;

// names: people whose names hold spaces, longest first; MENTION alone would
// leave the rest of such a name behind as if it had been said.
const withoutNames = (text, names) => (text.includes("@") ? names.reduce((left, name) => left.replaceAll(`@${name}`, " "), text) : text);
const spoken = (text, names = []) => withoutNames(String(text ?? ""), names).replace(MENTION, " ").replace(PLACEHOLDER, " ").replace(/[^\S\n]+/gu, " ").trim();
const isTyped = (text) => text !== "" && [...text].length <= MAX_TYPED_CHARS && !NOT_TYPED.test(text) && !PROMPT_TAGS.test(text) && /[\p{L}\p{N}？?!！]/u.test(text);

const share = (items, test) => (items.length === 0 ? 0 : items.filter(test).length / items.length);
const topOf = (values, count, atLeast) => {
  const counts = new Map();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts].filter(([, times]) => times >= atLeast).sort((left, right) => right[1] - left[1]).slice(0, count).map(([value]) => value);
};

// [middle, high]: half are below the first, four in five below the second.
const spreadOf = (numbers) => {
  const sorted = [...numbers].sort((left, right) => left - right);
  return [0.5, 0.8].map((part) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))] ?? 0);
};

// bursts: lists of what the person sent in a row.
const measureStyle = (bursts) => {
  const texts = bursts.flat();
  const lengths = texts.map((text) => [...text].length).sort((left, right) => left - right);
  const at = (part) => lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * part))] ?? 0;
  const all = texts.join("");
  const traditional = (all.match(TRADITIONAL) ?? []).length;
  const simplified = (all.match(SIMPLIFIED) ?? []).length;
  return {
    messages: texts.length,
    median: at(0.5),
    most: at(0.8),
    longShare: share(texts, (text) => [...text].length > LONG_CHARS),
    stopShare: share(texts, (text) => STOP.test(text)),
    emojiShare: share(texts, (text) => EMOJI.test(text)),
    laughShare: share(texts, (text) => LAUGH.test(text)),
    severalShare: share(bursts, (burst) => burst.length > 1),
    // A turn is everything sent in a row.
    turnLines: spreadOf(bursts.map((burst) => burst.length)),
    turnChars: spreadOf(bursts.map((burst) => [...burst.join("")].length)),
    script: traditional > simplified * 3 ? "traditional" : simplified > traditional * 3 ? "simplified" : "mixed",
    endings: topOf(texts.map((text) => PARTICLES.exec(text)?.[0]).filter(Boolean), 5, Math.max(3, texts.length * 0.01)),
    whole: topOf(texts.filter((text) => [...text].length >= 2 && [...text].length <= 8), 12, Math.max(3, texts.length * 0.002)),
  };
};

const range = ([low, high]) => (low === high ? `${low}` : `${low} 到 ${high}`);
const percent = (value) => `${Math.max(1, Math.round(value * 100))}%`;

const styleRules = (style) => [
  `单条消息一半在 ${style.median} 个字以内，两成超过 ${style.most} 个字${style.longShare < 0.05 ? "，几乎不发长段" : `；超过 ${LONG_CHARS} 个字的有 ${percent(style.longShare)}`}。`,
  style.severalShare >= 0.4
    ? `多半分几条连着发，每条单独一行：一次常见 ${range([2, Math.max(2, style.turnLines[1])])} 条，合起来 ${range(style.turnChars)} 个字；长句短句混着来。`
    : style.severalShare >= 0.15 ? `多半只发一条；有话要说时拆成两三条连着发，每条单独一行，合起来 ${style.turnChars[1]} 个字上下。` : "一次多半只发一条。",
  style.stopShare < 0.1 ? "句尾不加句号，中间也常用空格代替逗号。" : style.stopShare > 0.5 ? "句尾习惯加句号。" : null,
  style.script === "traditional" ? "打繁体字。" : style.script === "mixed" ? "繁体简体混着打。" : "打简体字。",
  style.endings.length > 0 ? `句尾常见：${style.endings.join("、")}。` : null,
  style.emojiShare < 0.02 ? "基本不用 emoji。" : `大约 ${percent(style.emojiShare)} 的消息带 emoji。`,
].filter(Boolean);

const MIN_TIMES_SAID = 3;
// Of the phrases an AI calls typical, the ones really said more than once or twice.
const reallySaid = (phrases, bursts) => {
  const texts = bursts.flat();
  return phrases.filter((phrase) => {
    const words = spoken(phrase);
    return words !== "" && texts.filter((text) => text.includes(words)).length >= MIN_TIMES_SAID;
  });
};

const sayingsRule = (phrases) => (phrases.length === 0 ? null : `常说的话：${phrases.join("、")}`);

module.exports = { spoken, isTyped, measureStyle, styleRules, reallySaid, sayingsRule };
