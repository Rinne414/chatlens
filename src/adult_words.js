"use strict";

// Words that make a topic or a line adult. Used to leave such topics out of an
// agent's answer and such lines out of a card that plays a real person;
// nothing the user reads in the program is hidden by it.
const ADULT = /nsfw|r-?18|18禁|色图|涩图|瑟图|色情|情色|成人(?:内容|向|图|视频|游戏)|露点|擦边|(?<![日记])本子|里番|ntr|调教|涩涩|色色|瑟瑟|黄图|黄油|黄片|做爱|性爱|性癖|性行为|性暗示|自慰|内裤|裸体|全裸|裸照|露出|萝莉控|正太控|阴茎|阴道|乳头|乳房|巨乳|福瑞|porn|hentai|\bsex/iu;
// What it is called in chat rather than in a summary, both scripts.
const CRUDE = /文[爱愛]|ccb|csn|[草艹肏操](?:你|我|他|她|死|了我)|想[草艹肏]|欠[草操]|[鸡雞]巴|牛子|奶子|小穴|[内內]射|射(?:了|出|在|精)|做[爱愛]|自慰|高潮|[发發]情|[萝蘿][莉利]|幼[女⼥]|小孩子?身|[开開]房|漏[点點]|露[点點]|骚[货逼]|騷|色[图圖]|[涩澀瑟]{2}|色色|本子|榨精|口交|足交|屁眼|肛|淫|被?榨[幹干]|[黄黃]腔|[开開][黄黃]|性(?:[压壓]?抑|[话話]题|[话話]題|欲|慾|[关關]系|[关關]係)|往性|叫[鸡雞]|夜生活|露骨|[身裸][体體]|[亲親]{2}|插插|[荤葷](?:[话話]|段子|笑[话話]|梗)|[脏髒]活|做[鸡雞]|男女通吃|性玩笑|[处處]女|齁|(?:接|改)[黄黃]|[冲沖草操][晕暈]|see ur b/iu;

const isAdult = (...texts) => ADULT.test(texts.filter((text) => typeof text === "string").join("\n"));
const isAdultTalk = (...texts) => isAdult(...texts) || CRUDE.test(texts.join("\n"));

const clausesOf = (text) => String(text ?? "").match(/[^，；]+[，；]?/gu) ?? [];

// The same words without the clauses that are adult. A sentence that begins
// with one goes altogether: the rest of it makes no sense alone.
const withoutAdult = (text) => (String(text ?? "").match(/[^。\n]+[。\n]?/gu) ?? [])
  .map((sentence) => clausesOf(sentence))
  .filter(([first]) => first !== undefined && !isAdultTalk(first))
  .map((clauses) => clauses.filter((clause) => !isAdultTalk(clause)).join("").replace(/[，；]$/u, "。"))
  .join("").trim();

module.exports = { isAdult, isAdultTalk, withoutAdult };
