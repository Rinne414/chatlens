"use strict";

// 帮我接话: what the AI is given (the talk, and how the user has answered) and
// what comes back.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const { createClient } = require("../src/llm_summarizer");
const { materialOf, suggestReplies, cleanOptions } = require("../src/reply_help");
const { spoken, isTyped, measureStyle, styleRules } = require("../src/persona_style");

const NOW = 1_800_000_000;
const ME = "10001";

const seed = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-reply-"));
  const db = messageStore.openStore(path.join(dir, "messages.db"));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let row = 0;
  const messages = [];
  const say = (groupId, uin, name, text, sentAt, replyTo = null) => {
    row += 1;
    messages.push({ groupId, rowId: String(row), msgSeq: String(row), sentAt, senderUin: uin, senderName: name, text, isSelf: uin === ME, atUins: [], atAll: false, replyTo });
    return String(row);
  };
  for (let round = 0; round < 40; round += 1) {
    const at = NOW - (50 - round) * 7200;
    const [groupId, uin, name] = round % 2 === 0 ? ["1", "222", "鲍勃"] : ["2", "333", "小周"];
    const asked = say(groupId, uin, name, `第${round}个问题怎么办`, at);
    say(groupId, ME, "我", `@${name} 先睡一觉`, at + 20, { seq: asked, uin });
    say(groupId, ME, "我", `明天再说${round}`, at + 30);
  }
  say("1", "222", "鲍勃", "很久以前的话", NOW - 6 * 3600);
  say("1", "444", "老李", "那个模型你跑了吗", NOW - 120);
  const target = say("1", "222", "鲍勃", "所以到底能不能用", NOW - 60);
  say("1", "444", "老李", "同问", NOW - 30);
  messageStore.ingestExport(db, { groupIds: ["1", "2"], groupNames: { 1: "画图群", 2: "闲聊群" }, startUnix: NOW - 200 * 3600, endUnix: NOW, coveredFromUnix: NOW - 200 * 3600, messages, mediaMessages: [] }, "run");
  return { db, target };
};

test("the talk around the message, and the user's own answers to this person and group", (t) => {
  const { db, target } = seed(t);
  const { talk, ways } = materialOf(db, { groupId: "1", rowId: target, myUins: [ME], now: NOW });
  assert.deepEqual(talk.lines.map((line) => [line.who, line.text, line.answer]), [["老李", "那个模型你跑了吗", false], ["鲍勃", "所以到底能不能用", true], ["老李", "同问", false]]);
  assert.ok(ways.toThisPerson.length > 0);
  assert.ok(ways.toThisPerson.every((scene) => scene.groupId === "1" && scene.said[0] === "先睡一觉"), "the @name in front is not something they typed");
  assert.ok(ways.elsewhere.every((scene) => scene.groupId === "2"));
  assert.match(ways.rules.join(""), /一次常见 2 条，合起来 10 个字/u);
  assert.throws(() => materialOf(db, { groupId: "1", rowId: "9999", myUins: [ME], now: NOW }), /没有找到/u);
});

test("the answer comes back as options; a wish goes along with the request", async (t) => {
  const { db, target } = seed(t);
  const prompts = [];
  const server = http.createServer((request, response) => {
    const parts = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => {
      prompts.push(JSON.parse(JSON.parse(Buffer.concat(parts).toString("utf8")).messages[1].content));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ options: [{ intent: "认真答", messages: ["能用", " ", "就是慢"] }, { intent: "空的", messages: [] }] }) } }] }));
    });
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = createClient({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "k", model: "m" });
  const material = materialOf(db, { groupId: "1", rowId: target, myUins: [ME], now: NOW });
  assert.deepEqual(await suggestReplies(client, material), [{ intent: "认真答", messages: ["能用", "就是慢"] }]);
  await suggestReplies(client, { ...material, wish: " 婉拒他 " });
  assert.deepEqual(prompts.map((prompt) => prompt.whatIWantToSay), [undefined, "婉拒他"]);
  assert.equal(prompts[0].chat[1], "【要回这一句】鲍勃：所以到底能不能用");
});

test("four options at most, each with something to send", () => {
  const many = { options: Array.from({ length: 6 }, (_, index) => ({ intent: `第${index}种`, messages: ["好"] })) };
  assert.equal(cleanOptions(many).length, 4);
  assert.deepEqual(cleanOptions({ options: "?" }), []);
});

test("how someone types is counted from what they typed, not from bots, links or pictures", () => {
  assert.equal(spoken("@某人 好的 [图片] nt_1"), "好的");
  assert.equal(isTyped("convenient_censoring, looking_at_viewer, bedroom, 1girl"), false);
  assert.equal(isTyped("claude, gpt 都行"), true);
  assert.equal(spoken("@十七（12850出4060ti 16g三风扇） 昂"), "昂");
  assert.equal(spoken("@Some One Else 不清楚", ["Some One Else"]), "不清楚");
  assert.deepEqual(["好", "https://a.b", "（她轻轻低下头微笑）喵~♡", "[", "/签到"].map((text) => isTyped(text)), [true, false, false, false, false]);
  const style = measureStyle([["短的", "也短啊"], ["這個還沒開始嗎"], ["一般长度的一句话啊"]]);
  assert.deepEqual([style.messages, style.median, style.most], [4, 7, 9]);
  assert.equal(measureStyle([["這個還沒開始嗎"]]).script, "traditional");
  assert.match(styleRules(style).join(""), /不加句号/u);
});
