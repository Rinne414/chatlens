"use strict";

// 角色卡 end to end against a stand-in AI service: the material, the points
// tied to real lines, the card, and the blind test.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const { ensureBriefingSchema } = require("../src/briefing_store");
const { ensureUsageSchema } = require("../src/llm_usage");
const { createClient } = require("../src/llm_summarizer");
const { gather, enough } = require("../src/persona_material");
const { gatherScenes } = require("../src/persona_scenes");
const { cleanRole } = require("../src/persona_role");
const { tavernCard } = require("../src/persona_tavern");
const { realSide } = require("../src/persona_blind");
const { cardPng } = require("../src/persona_png");
const { readImageTextChunks } = require("../src/image_text_chunks");
const { ensurePersonaSchema, getPersona, deletePersona } = require("../src/persona_store");
const { run } = require("../src/persona_run");

const NOW = 1_800_000_000;
const HELD_OUT = 24;
const ANNA = "20002";
const FRIENDS = [["30003", "鲍勃"], ["40004", "小周"], ["50005", "老李"]];

// 150 rounds: a friend says something, Anna answers it with a quoted reply;
// every fifth round she also holds forth on her own.
const seed = () => {
  const db = ensurePersonaSchema(ensureUsageSchema(ensureBriefingSchema(
    messageStore.openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "persona-")), "messages.db")),
  )));
  const messages = [];
  let row = 0;
  const say = (groupId, uin, name, text, sentAt, replyTo = null) => {
    row += 1;
    messages.push({ groupId, rowId: String(row), msgSeq: String(row), sentAt, senderUin: uin, senderName: name, text, isSelf: false, atUins: [], atAll: false, replyTo });
    return row;
  };
  for (let round = 0; round < 150; round += 1) {
    const [uin, name] = FRIENDS[round % FRIENDS.length];
    const groupId = round % 2 === 0 ? "11111" : "22222";
    const at = NOW - (150 - round) * 3600;
    const asked = say(groupId, uin, name, `第 ${round} 轮：这个参数到底要怎么调才对`, at);
    say(groupId, ANNA, "安娜", `第 ${round} 轮我觉得先把步数降下来再说`, at + 30, { seq: String(asked), uin });
    if (round % 5 === 0) {
      say(groupId, ANNA, "安娜", `第 ${round} 轮的长篇大论：我一直认为调参这件事不能只看别人的截图，得自己跑一遍才知道`, at + 60);
    }
  }
  messageStore.ingestExport(db, {
    groupIds: ["11111", "22222"], groupNames: { 11111: "画图群", 22222: "闲聊群" },
    startUnix: NOW - 200 * 3600, endUnix: NOW, coveredFromUnix: NOW - 200 * 3600, messages, mediaMessages: [],
  }, "run");
  return db;
};

// Answers each of the four kinds of call; records what it was shown.
const startMock = () => new Promise((resolve) => {
  const calls = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const system = body.messages[0].content;
      const prompt = JSON.parse(body.messages[1].content);
      let content;
      if (prompt.material !== undefined) {
        const ids = prompt.material.map((line) => line.split(" ")[0]);
        calls.push({ kind: "observe", lines: prompt.material });
        content = {
          stances: [{ topic: "调参", view: "先降步数", ids: [ids[0], "E9999"] }, { topic: "编的", view: "没有依据", ids: ["E9999"] }],
          attitudes: [{ toward: "鲍勃", how: "耐心", ids: [ids[0]] }],
          humor: [], habits: [{ pattern: "爱说「再说」", ids: [ids[1]] }], interests: [{ what: "调参", ids: [ids[0]] }], facts: [],
        };
      } else if (prompt.observations !== undefined) {
        calls.push({ kind: "compose", observations: prompt.observations });
        const first = prompt.observations.stances[0];
        content = {
          oneLine: "爱自己动手试的调参人", portrait: "安娜遇到问题先动手，不信截图。", voice: { tone: "平和", sentences: "短句，常以「再说」收尾", catchphrases: ["再说"] },
          stances: [{ topic: "调参", view: "先降步数", ids: first.ids }], attitudes: [{ toward: "鲍勃", how: "耐心", ids: first.ids }],
          humor: [], interests: [], facts: [{ fact: "编的", ids: ["M9999"] }], examples: [...first.ids, "E9999"],
        };
      } else if (prompt.scenes !== undefined) {
        calls.push({ kind: "role", prompt });
        content = {
          reactions: [{ when: "别人问参数", how: "先叫他降步数" }, { when: "没写完的" }],
          examples: [1, 2, 2, 999], greetings: [1], cues: [{ id: "stances1", keys: ["步数", "调", "参数"] }, { id: "stances9", keys: ["没有这条"] }, { id: "interests1", keys: [] }],
        };
      } else if (prompt.chats !== undefined) {
        calls.push({ kind: "reply", card: system, messages: prompt.chats });
        content = { replies: prompt.chats.map((item) => ({ n: item.n, messages: ["先把步数降下来", "再说"] })) };
      } else {
        calls.push({ kind: "judge", questions: prompt.questions });
        // Always says A: right exactly when the real one sits on A.
        content = { picks: prompt.questions.map((item) => ({ n: item.n, real: "A", why: "更口语" })) };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(content) } }] }));
    });
  });
  server.listen(0, "127.0.0.1", () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}/v1` }));
});

test("the material: replies with what they answer, spread over partners, some held back for the test", () => {
  const db = seed();
  const { heldOut, scenes } = gatherScenes(db, { uin: ANNA, fromUnix: NOW - 180 * 86400, toUnix: NOW });
  const material = gather(db, { uin: ANNA, now: NOW, heldOut });
  assert.equal(enough(material), true);
  assert.equal(heldOut.length, HELD_OUT);
  assert.equal(heldOut.every((item) => scenes.every((scene) => scene.rowId !== item.rowId)), true, "nor among the examples");
  assert.match(heldOut[0].context.at(-1).text, /这个参数/u);
  assert.equal(material.stats.replies, 150);
  assert.equal(material.exchanges.length, 120, "40 per partner at most");
  assert.deepEqual([...new Set(material.exchanges.slice(0, 3).map((item) => item.partnerName))].sort(), ["小周", "老李", "鲍勃"].sort());
  const held = new Set(heldOut.flatMap((item) => item.rowIds));
  assert.equal(material.exchanges.some((item) => held.has(item.rowId)), false, "what is held back is never shown to the card's writer");
  assert.equal(material.batches.flat().some((line) => heldOut.some((item) => item.said.some((said) => line.includes(said)))), false);
  assert.match(material.batches[0][0], /^E1 \[(画图群|闲聊群)\] .+：第 \d+ 轮：这个参数.+ → TA：第 \d+ 轮我觉得/u);
  assert.equal(material.monologues.some((item) => held.has(item.rowId)), false);
  assert.equal(enough(gather(db, { uin: "99999", now: NOW })), false);
});

test("the card: points keep only lines that exist, the test compares real replies with written ones", async () => {
  const db = seed();
  const mock = await startMock();
  try {
    const client = createClient({ baseUrl: mock.url, apiKey: "k", model: "m" });
    const steps = [];
    const result = await run(db, client, { uin: ANNA }, { now: NOW, log: (line) => steps.push(line) });
    assert.deepEqual(result, { uin: ANNA, name: "安娜" });
    const saved = getPersona(db, ANNA);
    assert.equal(saved.card.oneLine, "爱自己动手试的调参人");
    assert.equal(saved.model, "m");
    // made-up line numbers are gone, and a point left with none is dropped
    assert.equal(saved.card.stances.length, 1);
    assert.equal(saved.card.stances[0].ids.includes("E9999"), false);
    assert.deepEqual(saved.card.facts, []);
    assert.equal(saved.card.examples.includes("E9999"), false);
    for (const id of [...saved.card.stances[0].ids, ...saved.card.examples]) {
      assert.ok(saved.evidence[id].rowId, `evidence for ${id} leads to a real message`);
    }
    // the card a tavern imports: how they type first, a view only with the words that bring it up
    const { data } = saved.tavern;
    assert.match(data.description, /安娜遇到问题先动手，不信截图。[\s\S]*- 平和\n- 短句[\s\S]*单条消息一半在[\s\S]*常说的话：再说[\s\S]*别人问参数：先叫他降步数/u);
    assert.match(data.description, /- 对鲍勃：耐心/u);
    assert.doesNotMatch(data.description, /先降步数/u, "a single view is not in what the model always reads");
    assert.deepEqual(data.character_book.entries.map((entry) => [entry.keys, entry.content]), [[["步数", "参数"], "{{char}}：调参：先降步数"]]);
    assert.equal(data.mes_example.match(/<START>/gu).length, 2, "made-up and repeated numbers are gone");
    assert.match(data.mes_example, /\{\{user\}\}: 第 \d+ 轮：这个参数[\s\S]*\{\{char\}\}: 第 \d+ 轮我觉得/u);
    assert.deepEqual(saved.reactions, [{ when: "别人问参数", how: "先叫他降步数" }]);
    assert.match(saved.text, /^你来扮演 安娜。[\s\S]*安娜真实的聊天/u);
    assert.doesNotMatch(saved.text, /\{\{|<START>/u);
    // the blind test: the judge said A every time, so it found the real one where the real one was on A
    assert.equal(saved.test.asked, HELD_OUT);
    assert.equal(saved.test.spotted, Array.from({ length: HELD_OUT }, (unused, index) => realSide(index + 1)).filter((side) => side === "A").length);
    assert.equal(saved.test.questions.every((question) => question.written === "先把步数降下来 / 再说" && question.real.includes("我觉得先把步数降下来")), true);
    // what each call was shown
    const kinds = mock.calls.map((call) => call.kind);
    assert.deepEqual([...new Set(kinds)], ["observe", "compose", "role", "reply", "judge"]);
    const reply = mock.calls.find((call) => call.kind === "reply");
    const answers = saved.test.questions.map((question) => question.real.split(" / ")[0]);
    assert.equal(answers.some((answer) => JSON.stringify([reply.card, reply.messages]).includes(answer)), false, "the writer of the test replies never sees the real ones");
    assert.match(reply.card, /调参：先降步数/u, "a note comes up when the talk says its word");
    const judge = mock.calls.find((call) => call.kind === "judge");
    assert.equal(JSON.stringify(judge.questions).includes("爱自己动手试"), false, "the judge never sees the card");
    assert.deepEqual(steps.filter((line) => /step=(compose|test)/u.test(line)), ["persona step=compose 0/1", "persona step=test 0/1"]);
    // the file: the picture a tavern reads, both versions of the card inside
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "persona-")), "card.png");
    fs.writeFileSync(file, cardPng(saved.tavern, null));
    const { chunks } = readImageTextChunks(file);
    const inside = (key) => JSON.parse(Buffer.from(chunks[key], "base64").toString("utf8"));
    assert.deepEqual(inside("chara"), saved.tavern);
    assert.deepEqual([inside("ccv3").spec, inside("ccv3").data.group_only_greetings, inside("ccv3").data.character_book.entries[0].use_regex], ["chara_card_v3", [], false]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM llm_usage WHERE purpose = 'persona'").get().n >= 0, true);
    assert.equal(deletePersona(db, ANNA), true);
    assert.equal(getPersona(db, ANNA), null);
  } finally {
    mock.server.close();
  }
});

test("too little to write from is said plainly, and no AI call is made", async () => {
  const db = seed();
  const mock = await startMock();
  try {
    const client = createClient({ baseUrl: mock.url, apiKey: "k", model: "m" });
    await assert.rejects(() => run(db, client, { uin: "30003" }, { now: NOW - 149 * 3600, log: () => {} }), /不到 60 条/u);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.server.close();
  }
});

test("the real reply sits on each side half of the time", () => {
  const sides = Array.from({ length: 8 }, (unused, index) => realSide(index + 1));
  assert.equal(sides.filter((side) => side === "A").length, 4);
});

test("the card's writer hears every batch in turn, and its prompt stays a size any model takes", () => {
  const { pointsForCompose, composePrompt, cleanPoints } = require("../src/persona_card");
  const long = "长".repeat(300);
  // the most an answer can hold once cleaned: every field as long as it may be
  const batch = (tag) => cleanPoints(Object.fromEntries(["stances", "attitudes", "humor", "habits", "interests", "facts"].map((kind) => [kind,
    Array.from({ length: 24 }, (unused, index) => ({ topic: `${tag}${index}`, view: long, toward: tag, how: long, kind: long, pattern: long, what: long, fact: long, ids: ["E1", "E2", "E3", "E4"] }))])), new Set(["E1", "E2", "E3", "E4"]));
  const points = pointsForCompose([batch("a"), batch("b"), batch("c"), batch("d"), batch("e"), batch("f")]);
  assert.equal(points.stances.length, 24);
  assert.deepEqual(points.stances.slice(0, 7).map((item) => item.topic), ["a0", "b0", "c0", "d0", "e0", "f0", "a1"]);
  const lineOf = new Map(["E1", "E2", "E3", "E4"].map((id) => [id, `${id} [群] 某人：${long} → TA：${long}`]));
  const prompt = composePrompt(points, lineOf, { names: ["安娜"], stats: { groups: 2, exchanges: 400, monologues: 180 } });
  assert.ok(prompt.user.length < 100_000, `compose prompt is ${prompt.user.length} characters`);
});

test("what an AI writes about the sex life of a real person, or where to find them, does not get into the card", () => {
  const card = {
    portrait: "说话冲，爱开黄腔，讲模型时很直白。GitHub 是 anna-x，机器是 3090。", voice: { tone: "冲", sentences: "短" },
    humor: [{ kind: "拿色图开玩笑" }, { kind: "自嘲" }], attitudes: [{ toward: "鲍勃", how: "肯教他，也爱跟他开黄腔" }, { toward: "鲍里斯", how: "爱跟他开黄腔，也肯教他" }, { toward: "卡尔", how: "夸他勤快，丢 GitHub 链接" }, { toward: "幼女控", how: "很随便" }, { toward: "小绿", how: "接荤话，回「插插你的」" }], stances: [{ topic: "模型", view: "只用本地的" }, { topic: "色图", view: "越多越好" }], interests: [], facts: [] };
  const role = cleanRole({
    reactions: [{ when: "别人聊到色色的话题", how: "接一句更露骨的" }, { when: "别人炫耀", how: "先酸一句，往性上拐" }],
    examples: [], greetings: [], cues: [{ id: "stances1", keys: ["本地"] }, { id: "stances2", keys: ["图片"] }],
  }, { card, scenes: [], openers: [] });
  const { description } = tavernCard({ name: "安娜", card, role, rules: ["不加句号"], builtAt: NOW }).data;
  assert.match(description, /打字聊天。说话冲，讲模型时很直白。机器是 3090。\n/u);
  assert.doesNotMatch(description, /幼女|小绿|鲍里斯/u);
  assert.match(description, /- 冲\n- 短\n- 不加句号\n- 开玩笑：自嘲\n- 对鲍勃：肯教他。\n- 对卡尔：夸他勤快。\n/u);
  assert.deepEqual(role.reactions, [{ when: "别人炫耀", how: "先酸一句。" }]);
  assert.deepEqual(role.notes.map((note) => note.text), ["模型：只用本地的"]);
});
