"use strict";

// One background refresh tick (spawned by server/background.js every ~15 min):
//   mirror sync -> per-group export from where the store's coverage ends ->
//   ingest -> harvest image parameters -> close/summarize/merge briefing chunks.
// Each watched group continues from its own coverage end (capped at a 7-day
// look-back), so gaps left while the app was closed fill themselves in.
//
//   node src/pipeline/refresh_run.js [--force] [--no-llm] [--sync-only]
// --sync-only: new messages only (no AI, no notes) -- what the console runs
// on the side while a refresh spends its time on AI work. A full refresh
// prints progress=ai-start once the QQ database copy is free for that.
// Prints one machine-readable line at the end: refreshResult={...json}

const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { loadConfig, latestGroupListPath } = require("../server/toolkit_state");
const messageStore = require("../message_store");
const { ensureBriefingSchema, getState, setState, redoStats, requeueDeclined } = require("../briefing_store");
const { REMOTE_LIFETIME_SECONDS, ingestPictures, pendingQqPreviews, copyQqPreview } = require("../picture_store");
const lateRows = require("../late_rows");
const qqFill = require("../qq_fill");
const reviewStore = require("../review_store");
const { REPAIR_STATE_KEY } = require("../repair_picture_text");
const { backfillStarts, recordFailedExport } = require("../backfill_replies");
const engine = require("../briefing_engine");
const briefWindow = require("../brief_window");
const levelRun = require("../briefing_by_level");
const { isReading, picturesOnly } = require("../group_levels");
const { callLlm, createClient, currentModel, currentDetail, setUsageRecorder, isDeclinedSummary, shouldFallBack } = require("../llm_summarizer");
const commitments = require("../commitments");
const interests = require("../interests");
const pictureSimilar = require("../picture_similar");
const pictureKindInstall = require("../picture_kind_install");
const { notesSettings, syncNotes } = require("../vault_sync");
const { runNotesAi, writeNotesStatus, recordSync } = require("../vault_ai");
const digestEngine = require("../digest_engine");
const { ensureDigestSchema } = require("../digest_store");
const { ensureUsageSchema, recordUsage, todaySpend } = require("../llm_usage");
const { priceTable } = require("../llm_pricing");
const { readSecretSync } = require("../secrets");
const { lowerOwnPriority } = require("../platform");
const { isLlmConfigured, resolveLlmRoute, markGrokUnavailable } = require("../llm_route");
const { profileFor } = require("../llm_profiles");
const common = require("./common");

const OVERLAP_SECONDS = 600;
const FIRST_SCAN_SECONDS = 26 * 3600;
const MAX_LOOKBACK_SECONDS = 7 * 24 * 3600;
const refreshRoot = path.join(common.storeDir, "refresh");
const STALE_WORK_DIR_MS = 24 * 3600 * 1000;

// Each tick works in its own directory, so two overlapping refreshes (e.g. a
// manual "立即刷新" racing the timer) can never delete each other's files.
const createWorkDir = () => {
  fs.mkdirSync(refreshRoot, { recursive: true });
  for (const entry of fs.readdirSync(refreshRoot, { withFileTypes: true })) {
    const entryPath = path.join(refreshRoot, entry.name);
    try {
      if (Date.now() - fs.statSync(entryPath).mtimeMs > STALE_WORK_DIR_MS) {
        fs.rmSync(entryPath, { recursive: true, force: true });
      }
    } catch {
      // Another tick removed it first.
    }
  }
  return fs.mkdtempSync(path.join(refreshRoot, `${process.pid}-`));
};

// From the end of each group's unbroken coverage (a gap inside the look-back
// is read again), else from its newest coverage end.
const groupStartsFor = (groupIds, now) => {
  const db = messageStore.openStore(common.storeDbPath);
  try {
    const ends = messageStore.getCoverageEnds(db);
    const resume = messageStore.getCoverageResume(db, now - MAX_LOOKBACK_SECONDS);
    return Object.fromEntries(groupIds.map((groupId) => {
      const end = Number(resume[groupId] ?? ends[groupId]);
      const start = Number.isFinite(end) && end > 0 ? end - OVERLAP_SECONDS : now - FIRST_SCAN_SECONDS;
      return [groupId, Math.max(start, now - MAX_LOOKBACK_SECONDS)];
    }));
  } finally {
    db.close();
  }
};

// Pictures of the last 31 days (what Tencent still serves) for groups whose
// history was stored before the picture table existed, or that were added to
// the watchlist since. Done once per group.
// v2: stickers are recorded too (the first backfill left them out).
const PICTURE_BACKFILL_KEY = "pictures_backfill_v2";

const pictureBackfillGroups = (groupIds) => {
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    const done = new Set(getState(db, PICTURE_BACKFILL_KEY, null)?.groups ?? []);
    return groupIds.filter((groupId) => !done.has(groupId));
  } finally {
    db.close();
  }
};

const ingestPictureBackfill = (filePath, groupIds) => {
  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const failed = new Set(data.failedGroups.map((item) => item.groupId));
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    let inserted = 0;
    db.transaction(() => {
      for (const item of data.items) {
        inserted += ingestPictures(db, item.pictures.map((picture, index) => ({
          ...picture, groupId: item.groupId, rowId: `m${item.rowId}`, seq: picture.seq ?? index, sentAt: item.sentAt,
        })));
      }
      const done = getState(db, PICTURE_BACKFILL_KEY, null)?.groups ?? [];
      setState(db, PICTURE_BACKFILL_KEY, { groups: [...new Set([...done, ...groupIds.filter((groupId) => !failed.has(groupId))])] });
    })();
    return inserted;
  } finally {
    db.close();
  }
};

// Late-written messages (src/late_rows.js): the window read again this tick
// and, until done, one slice of the one-time 31-day re-read.
const lateReadPlan = (now) => {
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    return {
      recovery: lateRows.recoverySlice(getState(db, lateRows.RECOVERY_KEY, null), now),
      // What 补回来 made QQ download (src/server/qq_fill_ops.js): old messages
      // the 48-hour re-read may not reach.
      fillSaved: getState(db, qqFill.FILL_RANGE_KEY, null),
    };
  } finally {
    db.close();
  }
};

// Read through: forget the range, unless 补回来 widened it meanwhile, and
// leave it for the next refresh with AI work to summarize.
const clearFillRange = (fillSaved) => {
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    setState(db, qqFill.FILL_SUMMARY_KEY, qqFill.widenRange(getState(db, qqFill.FILL_SUMMARY_KEY, null), fillSaved));
    const current = getState(db, qqFill.FILL_RANGE_KEY, null);
    if (current !== null && current.fromUnix === fillSaved.fromUnix && current.toUnix === fillSaved.toUnix) {
      db.prepare("DELETE FROM app_state WHERE key = ?").run(qqFill.FILL_RANGE_KEY);
    }
  } finally {
    db.close();
  }
};

// Keeps only what the store lacks and writes it next to the export.
// { path: null when nothing is new, complete: every group read through }, or
// null when the export did not happen.
const unstoredExport = (exportPath, targetPath) => {
  if (!fs.existsSync(exportPath)) {
    return null;
  }
  const exportData = JSON.parse(fs.readFileSync(exportPath, "utf8"));
  const complete = (exportData.incompleteGroups ?? []).length === 0;
  const db = messageStore.openStore(common.storeDbPath);
  try {
    const part = lateRows.unstoredPart(db, exportData);
    if (part.messages.length === 0 && part.mediaMessages.length === 0) {
      return { path: null, complete };
    }
    common.writeJson(targetPath, part);
    return { path: targetPath, complete };
  } finally {
    db.close();
  }
};

// What 补回来 brought in lies before each group's last summary, where the
// regular chunker never looks: queue those days like 回顾 → 补齐 does, so the
// user does not have to. The chunks are ordinary ones, summarized under the
// same daily limits as everything else.
const queueFillSummaries = (now) => {
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    const range = getState(db, qqFill.FILL_SUMMARY_KEY, null);
    if (range === null) {
      return null;
    }
    const queued = qqFill.daysOfRange(range).map((day) => reviewStore.backfillDay(db, { day, now }));
    db.prepare("DELETE FROM app_state WHERE key = ?").run(qqFill.FILL_SUMMARY_KEY);
    return { chunks: queued.reduce((total, item) => total + item.chunks, 0), messages: queued.reduce((total, item) => total + item.messages, 0) };
  } finally {
    db.close();
  }
};

// Pictures sent as files show QQ's own local preview (picture_store.js).
const QQ_PREVIEWS_PER_TICK = 300;

const copyFilePreviews = (now, ntDataDir) => {
  const db = messageStore.openStore(common.storeDbPath);
  let copied = 0;
  try {
    for (const md5 of pendingQqPreviews(db, { now, limit: QQ_PREVIEWS_PER_TICK })) {
      try {
        copied += copyQqPreview(db, common.storeDir, md5, { ntDataDir }) === null ? 0 : 1;
      } catch (error) {
        common.warn(`复制 QQ 预览图失败（${md5}）：${error.message}`);
      }
    }
    return copied;
  } finally {
    db.close();
  }
};

const saveRecoveryProgress = (slice, now, complete) => {
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    const saved = getState(db, lateRows.RECOVERY_KEY, null);
    setState(db, lateRows.RECOVERY_KEY, lateRows.recoveryStateAfter(slice, now, { complete, saved }));
  } finally {
    db.close();
  }
};

// Rows stored before v0.0.14 carry picture leftovers as text; repaired once
// (src/repair_picture_text.js, which records when it is done).
const pictureTextRepairDone = () => {
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    return getState(db, REPAIR_STATE_KEY, null) !== null;
  } finally {
    db.close();
  }
};

// Replies stored before v0.0.21 are missing (only msg_type1 2 was exported);
// added over each group's stored span until every group's export completed
// (src/backfill_replies.js keeps track). null when nothing is left to do.
const replyBackfillStarts = (groupIds) => {
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    const starts = backfillStarts(db, groupIds);
    return Object.keys(starts).length > 0 ? starts : null;
  } finally {
    db.close();
  }
};

// The replies-only export wrote nothing: counts as a try, so it is given up
// after enough of them instead of re-reading all history every refresh.
const replyBackfillFailed = (groupIds) => {
  const db = ensureBriefingSchema(messageStore.openStore(common.storeDbPath));
  try {
    recordFailedExport(db, groupIds);
  } finally {
    db.close();
  }
};

// Keeps 关注群's group directory current without the user pressing
// 刷新群列表: the mirror is fresh anyway, and reading group_info is one query.
// A new group-list-<stamp>.txt is written only when the list changed.
// An empty list (a mirror taken mid-login) never replaces a real one, and a
// failure here only warns: the messages of this tick are already exported.
const refreshGroupList = async (config, mirror, freshPath, env) => {
  const listed = await common.runNodeScript("list_groups.js", [mirror.groupDb, freshPath], { env, quiet: true });
  if (listed.code !== 0 || !fs.existsSync(freshPath)) {
    common.warn(`读取群列表失败，下次刷新再试（退出码 ${listed.code}）`);
    return;
  }
  try {
    const fresh = fs.readFileSync(freshPath, "utf8");
    const latestPath = latestGroupListPath(config.reportsDir);
    if (fresh.trim().length === 0 || (latestPath !== null && fs.readFileSync(latestPath, "utf8") === fresh)) {
      return;
    }
    fs.mkdirSync(config.reportsDir, { recursive: true });
    fs.writeFileSync(path.join(config.reportsDir, `group-list-${common.localStamp()}.txt`), fresh, "utf8");
  } catch (error) {
    common.warn(`保存群列表失败，下次刷新再试：${error.message}`);
  }
};

const briefingEnabled = (config, values) =>
  values["no-llm"] !== true && values["sync-only"] !== true && config.background?.autoSummarize !== false && isLlmConfigured(config);

// Optional daily money budget from 设置 (config.background.dailyBudget):
// once today's estimated spend reaches it, the briefing stops calling the LLM.
const moneyBudgetCheck = (db, config, now) => {
  const budget = config.background?.dailyBudget;
  const amount = Number(budget?.amount);
  if (!Number.isFinite(amount) || amount <= 0 || !["CNY", "USD"].includes(budget?.currency)) {
    return undefined;
  }
  const prices = priceTable(config);
  return () => (todaySpend(db, { nowUnix: now, prices, currency: budget.currency }) >= amount ? "money-budget" : null);
};

// The detail level fixes the engine's chunk size, waits and merge cadence;
// at the standard level the user's own 合并频率 / 等待 settings apply.
const engineOptions = (config, detail) => {
  const profile = profileFor(detail);
  if (!profile.userTunable) {
    return profile.engine;
  }
  const intervalMinutes = Number(config.background?.reduceIntervalMinutes);
  const tailWaitMinutes = Number(config.background?.tailWaitMinutes);
  return {
    ...(Number.isFinite(tailWaitMinutes) && tailWaitMinutes >= 60 ? { tailMaxAgeSeconds: tailWaitMinutes * 60 } : {}),
    ...(Number.isFinite(intervalMinutes) && intervalMinutes >= 0 ? { reduceIntervalSeconds: intervalMinutes * 60 } : {}),
  };
};

// 每日总览 / 周报 / 月报 after the briefing: each call passes the same pause,
// daily-cap and money gate, plus a per-run cap so a month's backlog of day
// overviews is spread over several refreshes.
const runDigests = async (db, client, { now, gate }) => {
  let calls = 0;
  const maxCalls = profileFor(currentDetail(client)).digest.maxScheduledCalls;
  const digestGate = () => {
    if (calls >= maxCalls) {
      return "digest-run-cap";
    }
    const blocked = engine.allowSpend(db, now, { ...engine.DEFAULTS, ...gate });
    if (blocked === null) {
      calls += 1;
    }
    return blocked;
  };
  try {
    const outcome = await digestEngine.runScheduledDigests(ensureDigestSchema(db), client, { now, gate: digestGate });
    for (const item of outcome.filter((entry) => entry.status === "done" || entry.status === "failed")) {
      common.info(`digest ${item.kind} ${item.period} ${item.status}${item.error ? `: ${item.error}` : ""}`);
    }
    return outcome;
  } catch (error) {
    common.warn(`总览/周报生成失败：${error.message}`);
    return [];
  }
};

// Picture fingerprints (src/picture_similar.js) for pictures that have a
// thumbnail and none yet: a share of each refresh's time after the briefing
// is written, so a library of a hundred thousand is worked through over a
// few refreshes.
const FINGERPRINT_SECONDS = 40;
const FINGERPRINT_LIMIT = 20000;
const fingerprintPictures = (now) => {
  const db = messageStore.openStore(common.storeDbPath);
  const until = Date.now() + FINGERPRINT_SECONDS * 1000;
  try {
    return pictureSimilar.hashPending(db, path.dirname(common.storeDbPath), { limit: FINGERPRINT_LIMIT, deadline: () => Date.now() >= until, nowUnix: now });
  } catch (error) {
    common.warn(`图片指纹没有算完：${error.message}`);
    return { failed: true };
  } finally {
    db.close();
  }
};

// Picture kinds (src/picture_kind.js), only once the user downloaded the
// model: a share of each refresh's time, in a process of its own so a fault
// in the downloaded runtime cannot take the refresh down with it.
const KIND_SECONDS = 60;
const classifyPictureKinds = async () => {
  if (!pictureKindInstall.isInstalled(path.dirname(common.storeDbPath))) {
    return { skipped: "not-installed" };
  }
  const run = await common.runNodeScript(path.join("pipeline", "picture_kind_run.js"), [KIND_SECONDS], { quiet: true });
  const line = run.stdout.split(/\r?\n/u).find((item) => item.startsWith("kindResult="));
  if (line === undefined) {
    common.warn(`图片分类没有跑完（退出码 ${run.code}）`);
    return { failed: true };
  }
  return JSON.parse(line.slice("kindResult=".length));
};

// 答应过的事 after the digests: my own recent messages and the ones addressed
// to me are looked through for promises and requests (src/commitments.js).
// Same pause, daily-cap and money gate as every other call; a failure only
// warns, the briefing is already written.
const runCommitments = async (db, client, { config, now, gate }) => {
  try {
    const identity = messageStore.getSelfIdentity(db, messageStore.selfUinsFromDataPath(config.ntDbDir));
    return await commitments.runCommitmentPass(db, {
      identity,
      exceptGroups: () => picturesOnly(loadConfig().watchlist),
      callLlm,
      client,
      model: () => currentModel(client),
      gate: () => engine.allowSpend(db, now, { ...engine.DEFAULTS, ...gate }),
      nowUnix: now,
      shouldFallBack,
    });
  } catch (error) {
    common.warn(`「答应过的事」没有整理：${error.message}`);
    return { failed: 1, error: String(error.message).slice(0, 200) };
  }
};

// 「你在意的事」: nothing written, nothing asked.
const runInterests = async (db, client, { now, gate }) => {
  try {
    return await interests.runInterestPass(db, {
      callLlm,
      client,
      gate: () => engine.allowSpend(db, now, { ...engine.DEFAULTS, ...gate }),
      nowUnix: now,
      shouldFallBack,
    });
  } catch (error) {
    common.warn(`「你在意的事」没有找：${error.message}`);
    return { failed: 1, error: String(error.message).slice(0, 200) };
  }
};

// Before v0.0.20 a refused AI account (e.g. an empty DeepSeek balance) used up
// every chunk's attempts, and those messages were never summarized. Such
// chunks get one more go, once; a detailed-level backlog goes into the job
// queue so it cannot crowd out new messages.
const REQUEUE_ACCOUNT_FAILURES_KEY = "requeue_account_failures_v1";

const requeueAccountFailuresOnce = (db, { now, asJob }) => {
  if (getState(db, REQUEUE_ACCOUNT_FAILURES_KEY, null) !== null) {
    return;
  }
  const requeued = engine.requeueFailedChunks(db, { onlyAccountErrors: true, asJob });
  setState(db, REQUEUE_ACCOUNT_FAILURES_KEY, { at: now, requeued, asJob });
  if (requeued > 0) {
    common.info(`briefing requeued ${requeued} chunks the AI account had refused${asJob ? " (detailed job)" : ""}`);
  }
};

// Before v0.0.20 a refusal that came back in the right shape ("我不能整理…",
// every list empty) was stored as the summary; those chunks are summarized
// again, once (a fresh refusal is now caught and asked elsewhere).
const REQUEUE_DECLINED_KEY = "requeue_declined_v1";
const requeueDeclinedOnce = (db, { now }) => {
  if (getState(db, REQUEUE_DECLINED_KEY, null) !== null) {
    return;
  }
  const requeued = requeueDeclined(db, isDeclinedSummary);
  setState(db, REQUEUE_DECLINED_KEY, { at: now, requeued });
  if (requeued > 0) {
    common.info(`briefing requeued ${requeued} chunks whose stored summary was a refusal`);
  }
};

// The briefing comes first: notes work stops once this share of today's AI
// call cap is used, so a notes backlog never blocks tonight's summaries.
const NOTES_CALL_SHARE = 0.7;
// ...and starts no new call after this long in one background refresh: the
// next refresh (new messages, @ notices) waits until this one has ended.
// 立即同步 runs on its own and has no such limit.
const NOTES_TIME_BUDGET_MS = 8 * 60 * 1000;

// 笔记库 (Obsidian): merging names, placing things into topics and writing
// 群里的共识, under the same gate as the briefing. A failure only warns; the
// briefing is done already. Progress goes to the settings card.
const runNotesAiSafely = async (db, client, { config, now, gate, manual = false }) => {
  const options = { ...engine.DEFAULTS, ...gate };
  const startedAt = Date.now();
  const notesGate = () => {
    if (!manual && Date.now() - startedAt >= NOTES_TIME_BUDGET_MS) {
      return "notes-time";
    }
    const budget = engine.budgetStatus(db, now, options.dailyLlmCallLimit);
    return budget.used >= Math.floor(budget.limit * NOTES_CALL_SHARE) ? "notes-budget-share" : engine.allowSpend(db, now, options);
  };
  try {
    const outcome = await runNotesAi(db, {
      config,
      storeDir: common.storeDir,
      client,
      callLlm,
      model: () => currentModel(client),
      gate: notesGate,
      nowUnix: now,
      manual,
      onProgress: (progress) => writeNotesStatus(common.storeDir, { aiProgress: { at: common.nowUnix(), ...progress } }),
    });
    if (outcome.skipped === undefined) {
      writeNotesStatus(common.storeDir, { ai: { at: now, ...outcome }, aiProgress: null });
    }
    return outcome;
  } catch (error) {
    common.warn(`笔记库的 AI 整理失败：${error.message}`);
    writeNotesStatus(common.storeDir, { aiProgress: null });
    return { failed: error.message };
  }
};

// 立即同步 places new things into topics before writing (no briefing, no
// name merging, no consensus): the same route, client and gate as a
// background refresh.
const runNotesAiAlone = async ({ config, now }) => {
  if (!isLlmConfigured(config)) {
    return { skipped: "llm-not-configured" };
  }
  let route;
  try {
    route = await resolveLlmRoute(config);
  } catch (error) {
    return { skipped: "llm-not-configured", reason: error.message };
  }
  const db = ensureUsageSchema(ensureBriefingSchema(messageStore.openStore(common.storeDbPath)));
  setUsageRecorder((entry) => {
    try {
      recordUsage(db, entry);
    } catch (error) {
      common.warn(`AI 用量未能记录：${error.message}`);
    }
  });
  try {
    const client = createClient(route.primary, { fallback: route.fallback, onFallback: (error) => markGrokUnavailable(error) });
    const gate = { ...engineOptions(config, route.primary.detail), spendCheck: moneyBudgetCheck(db, config, now) };
    return await runNotesAiSafely(db, client, { config, now, gate, manual: true });
  } finally {
    setUsageRecorder(null);
    db.close();
  }
};

// Writes the Obsidian notes after each refresh when 自动同步 is on; the
// outcome is kept for the settings card (store/notes-status.json).
const syncNotesAfterRefresh = (config, now) => {
  const settings = notesSettings(config);
  if (!settings.enabled || !settings.autoSync) {
    return { skipped: "off" };
  }
  const db = messageStore.openStore(common.storeDbPath);
  try {
    const result = recordSync(common.storeDir, syncNotes({ db, config, storeDir: common.storeDir, nowUnix: now, serverUrl: process.env.CHATLENS_URL ?? "" }));
    return result.skipped === undefined ? { written: result.written, topics: result.topics, retired: result.retired } : result;
  } catch (error) {
    common.warn(`写 Obsidian 笔记失败：${error.message}`);
    writeNotesStatus(common.storeDir, { syncError: { at: now, message: error.message } });
    return { failed: error.message };
  } finally {
    db.close();
  }
};

const runBriefing = async ({ config, groupIds, now, force }) => {
  let route;
  try {
    route = await resolveLlmRoute(config);
  } catch (error) {
    common.warn(`跳过自动总结：${error.message}`);
    return { skipped: "llm-not-configured" };
  }
  if (route.grokSkipped !== null) {
    common.warn(`Grok 暂时不可用，本次改用 ${route.primary.model}：${route.grokSkipped}`);
  }
  const db = ensureUsageSchema(ensureBriefingSchema(messageStore.openStore(common.storeDbPath)));
  setUsageRecorder((entry) => {
    try {
      recordUsage(db, entry);
    } catch (error) {
      common.warn(`AI 用量未能记录：${error.message}`);
    }
  });
  try {
    const client = createClient(route.primary, { fallback: route.fallback, onFallback: (error) => markGrokUnavailable(error) });
    const gate = { ...engineOptions(config, route.primary.detail), spendCheck: moneyBudgetCheck(db, config, now) };
    requeueAccountFailuresOnce(db, { now, asJob: route.primary.detail === "detailed" });
    requeueDeclinedOnce(db, { now });
    // Read again: a level may have been changed while this round was still copying and exporting.
    const { watchlist } = loadConfig();
    levelRun.applyLevels(db, watchlist);
    // Before anything is summarized: the summaries are for the briefing the reader opens next.
    briefWindow.settle(db, { now });
    const byLevel = { watchlist, now, force, log: common.info, gate };
    const created = levelRun.closeChunks(db, groupIds, byLevel);
    common.progress(`briefing-chunks:${created}`);
    const step = (name, run) => {
      common.progress(`phase:${name}`);
      return run();
    };
    const map = await step("summaries", () => levelRun.mapChunks(db, client, byLevel));
    // The account was refused: merges and digests would be refused as well.
    const aiDown = map.routeDown !== null;
    // At the standard level the user's own 合并频率 is kept to.
    const mergeAtOnce = !profileFor(route.primary.detail).userTunable && isReading(getState(db, "briefing_visit", null), now);
    const reduce = aiDown ? { skipped: "ai-down" } : await step("merge", () => levelRun.mergeBriefs(db, client, groupIds, { ...byLevel, mergeAtOnce }));
    const digests = aiDown ? [] : await step("digests", () => runDigests(db, client, { now, gate }));
    const promises = aiDown ? { skipped: "ai-down" } : await step("commitments", () => runCommitments(db, client, { config, now, gate }));
    const wanted = aiDown ? { skipped: "ai-down" } : await step("interests", () => runInterests(db, client, { now, gate }));
    const notes = aiDown ? { skipped: "ai-down" } : await step("notes", () => runNotesAiSafely(db, client, { config, now, gate }));
    return {
      chunksCreated: created,
      map,
      reduce,
      digests,
      commitments: promises,
      interests: wanted,
      notes,
      // Detailed-level job chunks still queued (the console continues sooner while they last).
      jobQueued: redoStats(db).queued,
      budget: engine.budgetStatus(db, now, profileFor(route.primary.detail).engine.dailyLlmCallLimit),
      pause: engine.pauseStatus(db, now),
      llm: {
        model: currentModel(client),
        usedFallback: client.state.usingFallback || route.grokSkipped !== null,
        // Calls the primary could not answer (e.g. Grok declining adult chat) that the fallback did.
        answeredByFallback: client.state.answeredByFallback,
      },
    };
  } finally {
    setUsageRecorder(null);
    db.close();
  }
};

const main = async () => {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { force: { type: "boolean" }, "no-llm": { type: "boolean" }, "sync-only": { type: "boolean" } },
    strict: true,
  });
  const config = loadConfig();
  const groupIds = common.watchlistGroupIds(config);
  if (groupIds.length === 0) {
    common.result("refreshResult", JSON.stringify({ skipped: "no-watchlist" }));
    return;
  }
  lowerOwnPriority();
  const startedAt = Date.now();
  const now = common.nowUnix();
  const starts = groupStartsFor(groupIds, now);
  const earliest = Math.min(...Object.values(starts));
  const workDir = createWorkDir();
  try {
    await refreshIn(workDir, { config, values, groupIds, starts, earliest, now, startedAt });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
};

const refreshIn = async (workDir, { config, values, groupIds, starts, earliest, now, startedAt }) => {
  const startsPath = path.join(workDir, "group-starts.json");
  const exportPath = path.join(workDir, "export.json");
  const analysisDir = path.join(workDir, "analysis");
  const picturesPath = path.join(workDir, "pictures.json");
  const backfillGroups = pictureBackfillGroups(groupIds);
  const repairText = !pictureTextRepairDone();
  let textRepair = null;
  const replyStarts = replyBackfillStarts(groupIds);
  const replyStartsPath = path.join(workDir, "reply-starts.json");
  const replyExportPath = path.join(workDir, "reply-export.json");
  let replyBackfill = null;
  const { recovery, fillSaved } = lateReadPlan(now);
  const fillRange = qqFill.extraReadRange(fillSaved, now - lateRows.LATE_REREAD_SECONDS);
  const lateExports = [
    { name: "late", fromUnix: now - lateRows.LATE_REREAD_SECONDS, toUnix: now },
    recovery === null ? null : { name: "recovery", ...recovery },
    fillRange === null ? null : { name: "fill", ...fillRange },
  ].filter((item) => item !== null).map((item) => ({ ...item, exportPath: path.join(workDir, `${item.name}-export.json`) }));
  common.writeJson(startsPath, starts);
  const env = { NTQQ_DB_KEY: readSecretSync("ntqqKey"), QQ_GROUP_STARTS_JSON: startsPath };
  const scanLimit = Number(config.defaultScanLimit) > 0 ? Number(config.defaultScanLimit) : 1000000;

  // Per-step wall time, reported with the result so a slow tick can be
  // diagnosed from the settings page without re-running anything.
  const timings = {};
  const timed = async (name, fn) => {
    const started = Date.now();
    // The console shows which step a long refresh is at (background.js phaseOf).
    common.progress(`phase:${name}`);
    try {
      return await fn();
    } finally {
      timings[name] = Date.now() - started;
    }
  };

  let mirrorMs = 0;
  // The first and often the longest step (minutes on a large database).
  common.progress("phase:mirror");
  try {
    await common.withFreshMirror(config, "background", async (mirror) => {
      mirrorMs = mirror.elapsedMs;
      timings.mirror = mirror.elapsedMs;
      await timed("export", () => common.runNodeScriptOrThrow(
        "export_group_recent.js",
        [mirror.messageDb, mirror.groupDb, groupIds.join(","), earliest, now, exportPath, scanLimit],
        { env },
        "导出消息失败",
      ));
      // Not resumed from coverage (no group starts): the whole window again.
      for (const late of lateExports) {
        const exported = await timed(`${late.name}Export`, () => common.runNodeScript("export_group_recent.js", [
          mirror.messageDb, mirror.groupDb, groupIds.join(","), late.fromUnix, late.toUnix, late.exportPath, scanLimit,
        ], { env: { NTQQ_DB_KEY: env.NTQQ_DB_KEY }, quiet: true }));
        if (exported.code !== 0) {
          common.warn(`重新读取晚到的消息失败，下次刷新再试（退出码 ${exported.code}）`);
        }
      }
      if (repairText) {
        const repair = await timed("textRepair", () => common.runNodeScript("repair_picture_text.js", [mirror.messageDb, common.storeDbPath], { env }));
        const line = repair.stdout.split(/\r?\n/u).find((item) => item.startsWith("repairResult="));
        textRepair = line === undefined ? { failed: true } : JSON.parse(line.slice("repairResult=".length));
      }
      if (replyStarts !== null) {
        common.writeJson(replyStartsPath, replyStarts);
        const replyGroups = Object.keys(replyStarts);
        const exported = await timed("replyExport", () => common.runNodeScript("export_group_recent.js", [
          mirror.messageDb, mirror.groupDb, replyGroups.join(","), Math.min(...Object.values(replyStarts)), now, replyExportPath, scanLimit,
        ], { env: { ...env, QQ_GROUP_STARTS_JSON: replyStartsPath, QQ_EXPORT_REPLIES_ONLY: "1" } }));
        if (exported.code !== 0) {
          common.warn(`补回旧的回复消息失败，下次刷新再试（退出码 ${exported.code}）`);
        }
        if (!fs.existsSync(replyExportPath)) {
          replyBackfillFailed(replyGroups);
        }
      }
      if (backfillGroups.length > 0) {
        await timed("pictureBackfill", () => common.runNodeScript("export_pictures.js", [
          mirror.messageDb, backfillGroups.join(","), now - REMOTE_LIFETIME_SECONDS, now, picturesPath,
        ], { env }));
      }
      await timed("groupList", () => refreshGroupList(config, mirror, path.join(workDir, "group-list.txt"), env));
      await timed("unreadHint", () => common.runNodeScript("probe_qq_unread.js", [
        mirror.messageDb,
        path.join(common.storeDir, "qq-unread-hint.json"),
        path.join(common.toolRoot, "config", "defaults.json"),
      ], { env, quiet: true }));
    }, { wait: false });
  } catch (error) {
    if (/被占用/u.test(error.message)) {
      common.result("refreshResult", JSON.stringify({ skipped: "busy" }));
      return;
    }
    throw error;
  }

  const ingest = await timed("ingest", () => common.runNodeScript("ingest_store.js", [exportPath, common.storeDbPath, `bg-${common.localStamp()}`], { env }));
  const inserted = Number(/inserted=(\d+)/u.exec(ingest.stdout)?.[1] ?? 0);
  const picturesBackfilled = fs.existsSync(picturesPath) ? ingestPictureBackfill(picturesPath, backfillGroups) : 0;
  // After the regular ingest, so only what it did not bring is left.
  const lateFound = {};
  const lateIngested = [];
  const lateRead = new Set();
  for (const late of lateExports) {
    const unstored = unstoredExport(late.exportPath, path.join(workDir, `${late.name}-unstored.json`));
    const stored = unstored?.path ? await timed(`${late.name}Ingest`, () => common.runNodeScript("ingest_store.js", [
      unstored.path, common.storeDbPath, `${late.name}-${common.localStamp()}`,
    ], { env })) : null;
    if (stored !== null && stored.code === 0) {
      lateFound[late.name] = Number(/inserted=(\d+)/u.exec(stored.stdout)?.[1] ?? 0);
      lateIngested.push(unstored.path);
    }
    if (unstored !== null && (stored === null || stored.code === 0)) {
      lateRead.add(late.name);
    }
    if (late.name === "recovery" && lateRead.has("recovery")) {
      saveRecoveryProgress(late, now, unstored.complete);
    }
  }
  if (fillSaved !== null && lateRead.has("late") && (fillRange === null || lateRead.has("fill"))) {
    clearFillRange(fillSaved);
  }
  if (fs.existsSync(replyExportPath)) {
    const backfill = await timed("replyBackfill", () => common.runNodeScript("backfill_replies.js", [replyExportPath, common.storeDbPath], { env }));
    const line = backfill.stdout.split(/\r?\n/u).find((item) => item.startsWith("backfillResult="));
    replyBackfill = line === undefined ? { failed: true } : JSON.parse(line.slice("backfillResult=".length));
  }

  const ntDataDir = String(config.ntDataDir ?? "").trim();
  const filePreviews = await timed("filePreviews", async () => copyFilePreviews(now, ntDataDir));

  if (ntDataDir.length > 0 && fs.existsSync(ntDataDir)) {
    await timed("knowledge", async () => {
      for (const [index, source] of [exportPath, ...lateIngested].entries()) {
        const dir = index === 0 ? analysisDir : `${analysisDir}-${index}`;
        await common.runNodeScript("analyze_export.js", [source, dir], { env, quiet: true });
        const mediaMessages = path.join(dir, "media-messages.json");
        if (fs.existsSync(mediaMessages)) {
          await common.runNodeScript("harvest_run_media.js", [mediaMessages, ntDataDir, common.knowledgeDbPath, source], { env, quiet: true });
        }
      }
    });
  }

  const syncOnly = values["sync-only"] === true;
  const withBriefing = briefingEnabled(config, values);
  if (withBriefing) {
    // The mirror is free and the messages are in: the console may now fetch
    // newer ones beside this refresh (background.js).
    common.progress("ai-start");
  }
  const fillSummaries = withBriefing ? queueFillSummaries(now) : null;
  const briefing = withBriefing
    ? await timed("briefing", () => runBriefing({ config, groupIds, now, force: values.force === true }))
    : { skipped: syncOnly ? "sync-only" : "disabled" };
  const notes = syncOnly ? { skipped: "sync-only" } : await timed("notes", () => syncNotesAfterRefresh(config, now));
  const fingerprints = syncOnly ? { skipped: "sync-only" } : await timed("fingerprints", async () => fingerprintPictures(now));
  const pictureKinds = syncOnly ? { skipped: "sync-only" } : await timed("pictureKinds", classifyPictureKinds);

  common.result("refreshResult", JSON.stringify({
    syncOnly,
    groups: groupIds.length,
    inserted,
    picturesBackfilled,
    // Messages QQ wrote after an earlier refresh had read past their time.
    lateFound,
    fillSummaries,
    recovery,
    filePreviews,
    fingerprints,
    pictureKinds,
    textRepair,
    replyBackfill,
    // Where each group's window began: older messages of this tick came
    // from the reply backfill (notices skip them).
    windowStarts: starts,
    mirrorMs,
    elapsedMs: Date.now() - startedAt,
    timings,
    briefing,
    notes,
  }));
};

if (require.main === module) {
  common.runMain(main);
}

module.exports = { runBriefing, runNotesAiAlone };
