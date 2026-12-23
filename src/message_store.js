const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3-multiple-ciphers");
const { ensurePictureSchema, ingestPictures } = require("./picture_store");

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS messages (
    group_id TEXT NOT NULL,
    row_id TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    speaker TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    is_media INTEGER NOT NULL DEFAULT 0,
    media_kinds TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (group_id, row_id)
  )`,
  "CREATE INDEX IF NOT EXISTS idx_messages_group_time ON messages(group_id, sent_at, row_id)",
  `CREATE TABLE IF NOT EXISTS scan_ranges (
    group_id TEXT NOT NULL,
    start_unix INTEGER NOT NULL,
    end_unix INTEGER NOT NULL,
    run_id TEXT NOT NULL DEFAULT ''
  )`,
  "CREATE INDEX IF NOT EXISTS idx_scan_ranges_group ON scan_ranges(group_id, start_unix)",
  `CREATE TABLE IF NOT EXISTS read_marks (
    group_id TEXT PRIMARY KEY,
    sent_at INTEGER NOT NULL,
    row_id TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS group_names (
    group_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT ''
  )`,
];

// Columns added after the first release. meta_version marks rows ingested
// with @/reply parsing, so a later re-scan can fill the mention columns of
// rows stored by older versions (plain INSERT OR IGNORE would keep them empty).
const ADDED_MESSAGE_COLUMNS = [
  ["speaker_uin", "TEXT NOT NULL DEFAULT ''"],
  ["is_self", "INTEGER NOT NULL DEFAULT 0"],
  ["at_uins", "TEXT NOT NULL DEFAULT ''"],
  ["at_all", "INTEGER NOT NULL DEFAULT 0"],
  ["reply_to_uin", "TEXT NOT NULL DEFAULT ''"],
  ["reply_to_seq", "TEXT NOT NULL DEFAULT ''"],
  ["msg_seq", "TEXT NOT NULL DEFAULT ''"],
  ["meta_version", "INTEGER NOT NULL DEFAULT 0"],
];
const META_VERSION = 1;

const openStore = (storePath) => {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const db = new Database(storePath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  for (const statement of SCHEMA_STATEMENTS) {
    db.prepare(statement).run();
  }
  const columns = db.prepare("PRAGMA table_info(messages)").all().map((column) => column.name);
  for (const [name, definition] of ADDED_MESSAGE_COLUMNS) {
    if (!columns.includes(name)) {
      db.prepare(`ALTER TABLE messages ADD COLUMN ${name} ${definition}`).run();
    }
  }
  db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_self ON messages(is_self, group_id)").run();
  db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(sent_at)").run();
  ensurePictureSchema(db);
  return db;
};

const getSpeaker = (message) =>
  message.senderName || message.memberName || String(message.senderUin ?? "") || "Unknown";

// Regular text messages are real text, but @-mentions leave stray replacement chars behind.
const lightCleanText = (raw) =>
  String(raw ?? "")
    .replace(/[\u{FFFD}\u{0000}-\u{0008}\u{000B}-\u{001F}\u{007F}]/gu, "")
    .replace(/ {2,}/gu, " ")
    .trim();

const HASH_NAMED = /^\{?[0-9A-Fa-f-]{32,38}\}?\.[A-Za-z0-9]{2,5}$/u;

// Kinds from the text refs plus the message's own picture elements. The only
// text a media row keeps is a real file or video name: a picture's caption
// is the message's own text row, a hash-named file says nothing, and the rest
// of a media body is protobuf noise (it used to show up as
// "[图片] 9481467651131 40 ...").
const mediaText = (message) => {
  const kinds = [...new Set([
    ...(message.mediaRefs ?? []).map((ref) => ref.kind),
    ...(message.pictures ?? []).map((picture) => (picture.sticker ? "sticker" : "image")),
  ])].join(",");
  const fileName = (message.mediaRefs ?? []).find((ref) =>
    (ref.kind === "file" || ref.kind === "video") && typeof ref.fileName === "string" && !HASH_NAMED.test(ref.fileName))?.fileName ?? "";
  return { kinds, text: fileName };
};

const ingestExport = (db, exportData, runId) => {
  // A media row keeps its msg_seq so a reply can be traced to the picture it
  // answers. Rows stored before that get it filled in when read again (the
  // 48-hour re-read does this for recent ones).
  const insertMessage = db.prepare(`
    INSERT INTO messages (group_id, row_id, sent_at, speaker, text, is_media, media_kinds, speaker_uin, msg_seq)
    VALUES (@groupId, @rowId, @sentAt, @speaker, @text, @isMedia, @mediaKinds, @speakerUin, @msgSeq)
    ON CONFLICT(group_id, row_id) DO UPDATE SET msg_seq = excluded.msg_seq
    WHERE messages.msg_seq = '' AND excluded.msg_seq <> ''
  `);
  // Text rows carry @/reply facts. An existing row stored by an older version
  // (meta_version 0) gets them filled in; anything else is left untouched.
  const upsertTextMessage = db.prepare(`
    INSERT INTO messages (group_id, row_id, sent_at, speaker, text, is_media, media_kinds, speaker_uin,
                          is_self, at_uins, at_all, reply_to_uin, reply_to_seq, msg_seq, meta_version)
    VALUES (@groupId, @rowId, @sentAt, @speaker, @text, 0, '', @speakerUin,
            @isSelf, @atUins, @atAll, @replyToUin, @replyToSeq, @msgSeq, ${META_VERSION})
    ON CONFLICT(group_id, row_id) DO UPDATE SET
      is_self = excluded.is_self,
      at_uins = excluded.at_uins,
      at_all = excluded.at_all,
      reply_to_uin = excluded.reply_to_uin,
      reply_to_seq = excluded.reply_to_seq,
      msg_seq = excluded.msg_seq,
      meta_version = excluded.meta_version
    WHERE messages.meta_version < excluded.meta_version
  `);
  const insertRange = db.prepare(
    "INSERT INTO scan_ranges (group_id, start_unix, end_unix, run_id) VALUES (?, ?, ?, ?)",
  );
  const upsertName = db.prepare(
    "INSERT INTO group_names (group_id, name) VALUES (?, ?) ON CONFLICT(group_id) DO UPDATE SET name = excluded.name WHERE excluded.name <> ''",
  );
  const hasRow = db.prepare("SELECT 1 FROM messages WHERE group_id = ? AND row_id = ?");

  let inserted = 0;
  const ingestAll = db.transaction(() => {
    for (const message of exportData.messages ?? []) {
      const text = lightCleanText(message.text);
      if (text.length === 0) {
        continue;
      }
      const existed = hasRow.get(String(message.groupId), String(message.rowId)) !== undefined;
      const changes = upsertTextMessage.run({
        groupId: String(message.groupId),
        rowId: String(message.rowId),
        sentAt: message.sentAt,
        speaker: getSpeaker(message),
        text,
        speakerUin: String(message.senderUin ?? ""),
        isSelf: message.isSelf === true ? 1 : 0,
        atUins: (Array.isArray(message.atUins) ? message.atUins : []).map(String).join(","),
        atAll: message.atAll === true ? 1 : 0,
        replyToUin: String(message.replyTo?.uin ?? ""),
        replyToSeq: String(message.replyTo?.seq ?? ""),
        msgSeq: String(message.msgSeq ?? ""),
      }).changes;
      inserted += existed ? 0 : changes;
    }

    for (const message of exportData.mediaMessages ?? []) {
      const media = mediaText(message);
      ingestPictures(db, (message.pictures ?? []).map((picture, index) => ({
        ...picture,
        groupId: String(message.groupId),
        rowId: `m${message.rowId}`,
        seq: picture.seq ?? index,
        sentAt: message.sentAt,
      })));
      const mediaRowId = `m${message.rowId}`;
      const mediaExisted = hasRow.get(String(message.groupId), mediaRowId) !== undefined;
      const mediaChanges = insertMessage.run({
        groupId: String(message.groupId),
        rowId: mediaRowId,
        sentAt: message.sentAt,
        speaker: getSpeaker(message),
        text: media.text,
        isMedia: 1,
        mediaKinds: media.kinds,
        speakerUin: String(message.senderUin ?? ""),
        msgSeq: String(message.msgSeq ?? ""),
      }).changes;
      inserted += mediaExisted ? 0 : mediaChanges;
    }

    // Honest coverage: exports that stopped early (row budget hit / corrupt
    // copy) carry coveredFromUnix — only the actually-scanned span becomes
    // coverage, so the missing part can still be re-fetched later. Legacy
    // exports without the field keep the old whole-window behavior.
    // A group listed in incompleteGroups was read newest first and stopped
    // part way: only what it read is covered, from the second after the
    // oldest one it reached (groupReadFrom; that second may be half read) —
    // the whole window when the stop came past it, nothing when it read
    // nothing. The rest stays uncovered, so the next refresh reads it again.
    const hasCoveredField = Object.prototype.hasOwnProperty.call(exportData, "coveredFromUnix");
    const defaultCoveredFrom = hasCoveredField ? exportData.coveredFromUnix : exportData.startUnix;
    const incomplete = new Set((exportData.incompleteGroups ?? []).map(String));
    // An export that lists its incomplete groups vouches for every other one.
    const knowsIncomplete = Array.isArray(exportData.incompleteGroups);
    const coveredFromOf = (groupId) => {
      const keyed = Number(exportData.groupStarts?.[groupId]);
      if (!incomplete.has(String(groupId))) {
        if (Number.isFinite(keyed) && keyed > 0) {
          return keyed;
        }
        return knowsIncomplete ? Number(exportData.startUnix) : defaultCoveredFrom;
      }
      const readFrom = Number(exportData.groupReadFrom?.[groupId]);
      const windowStart = Number.isFinite(keyed) && keyed > 0 ? keyed : Number(exportData.startUnix);
      return Number.isFinite(readFrom) && readFrom > 0 ? Math.max(readFrom + 1, windowStart) : null;
    };
    for (const groupId of exportData.groupIds ?? []) {
      const coveredFrom = coveredFromOf(groupId);
      if (Number.isFinite(coveredFrom) && Number.isFinite(exportData.endUnix) && coveredFrom < exportData.endUnix) {
        insertRange.run(String(groupId), coveredFrom, exportData.endUnix, runId ?? "");
      }
      upsertName.run(String(groupId), exportData.groupNames?.[groupId] ?? "");
    }
  });
  ingestAll();
  return { inserted };
};

// How far back the message a reply quotes is looked for.
const REPLY_LOOKBACK_SECONDS = 30 * 86400;
const REPLY_QUOTE_CHARS = 120;

// The messages a page's replies quote: Map of row id (the reply) -> { rowId,
// sentAt, speaker, text, isMedia } (the quoted one). One pass over the stretch
// before the page instead of a lookup per reply (there is no index by msg_seq).
// A reply whose original is older than the lookback, or was never stored, is
// simply absent.
const repliedMessages = (db, groupId, messages) => {
  const replies = messages.filter((message) => message.replyToSeq);
  if (replies.length === 0) {
    return new Map();
  }
  const first = Math.min(...replies.map((message) => message.sentAt));
  const last = Math.max(...replies.map((message) => message.sentAt));
  const originals = new Map(db.prepare(`
    SELECT msg_seq AS seq, row_id AS rowId, sent_at AS sentAt, speaker, text, is_media AS isMedia
    FROM messages
    WHERE group_id = @groupId AND sent_at >= @from AND sent_at <= @to
      AND msg_seq IN (SELECT value FROM json_each(@seqs))
    ORDER BY sent_at
  `).all({
    groupId: String(groupId),
    from: first - REPLY_LOOKBACK_SECONDS,
    to: last,
    seqs: JSON.stringify([...new Set(replies.map((message) => message.replyToSeq))]),
  }).map((row) => [row.seq, row]));
  const found = new Map();
  for (const reply of replies) {
    const original = originals.get(reply.replyToSeq);
    // A sequence number can come round again: the quoted message is never newer than the reply.
    if (original !== undefined && original.sentAt <= reply.sentAt && original.rowId !== reply.rowId) {
      const chars = [...original.text];
      found.set(reply.rowId, {
        rowId: original.rowId,
        sentAt: original.sentAt,
        speaker: original.speaker,
        text: chars.length > REPLY_QUOTE_CHARS ? `${chars.slice(0, REPLY_QUOTE_CHARS).join("")}…` : original.text,
        isMedia: original.isMedia,
      });
    }
  }
  return found;
};

const queryMessages = (db, { groupId, fromUnix, toUnix, afterSentAt, afterRowId, beforeSentAt, beforeRowId, limit, search, mediaOnly = false, speakerUin = "" }) => {
  const conditions = ["group_id = @groupId"];
  if (mediaOnly) {
    conditions.push("is_media = 1");
  }
  const params = { groupId: String(groupId) };
  // One person's messages, by QQ number (a name can be shared or change).
  if (/^\d{5,}$/u.test(String(speakerUin))) {
    conditions.push("speaker_uin = @speakerUin");
    params.speakerUin = String(speakerUin);
  }

  if (Number.isFinite(fromUnix)) {
    conditions.push("sent_at >= @fromUnix");
    params.fromUnix = fromUnix;
  }
  if (Number.isFinite(toUnix)) {
    conditions.push("sent_at < @toUnix");
    params.toUnix = toUnix;
  }
  const pagingBackward = Number.isFinite(beforeSentAt) && typeof beforeRowId === "string" && beforeRowId.length > 0;
  if (pagingBackward) {
    // Backward (older) keyset page for the chat's scroll-up loader.
    conditions.push("(sent_at < @beforeSentAt OR (sent_at = @beforeSentAt AND row_id < @beforeRowId))");
    params.beforeSentAt = beforeSentAt;
    params.beforeRowId = beforeRowId;
  } else if (Number.isFinite(afterSentAt) && typeof afterRowId === "string" && afterRowId.length > 0) {
    conditions.push("(sent_at > @afterSentAt OR (sent_at = @afterSentAt AND row_id > @afterRowId))");
    params.afterSentAt = afterSentAt;
    params.afterRowId = afterRowId;
  }
  if (typeof search === "string" && search.trim().length > 0) {
    conditions.push("(text LIKE @search OR speaker LIKE @search)");
    params.search = `%${search.trim().replaceAll("%", "").replaceAll("_", "")}%`;
  }

  const safeLimit = Number.isInteger(limit) && limit > 0 && limit <= 500 ? limit : 300;
  const order = pagingBackward ? "DESC" : "ASC";
  const rows = db
    .prepare(`
      SELECT group_id AS groupId, row_id AS rowId, sent_at AS sentAt, speaker, text, is_media AS isMedia, media_kinds AS mediaKinds, speaker_uin AS speakerUin,
             at_uins AS atUins, at_all AS atAll, reply_to_uin AS replyToUin, reply_to_seq AS replyToSeq, is_self AS isSelf
      FROM messages
      WHERE ${conditions.join(" AND ")}
      ORDER BY sent_at ${order}, row_id ${order}
      LIMIT ${safeLimit + 1}
    `)
    .all(params);

  // hasMore refers to the paged direction (more OLDER rows when paging
  // backward); backward pages return re-sorted ascending for rendering.
  const hasMore = rows.length > safeLimit;
  const page = rows.slice(0, safeLimit);
  if (pagingBackward) {
    page.reverse();
  }
  return { messages: page, hasMore };
};

// Per-group latest coverage end straight from scan_ranges — unlike
// getGroupSummaries this also covers groups whose messages were all pruned,
// so "自上次记录" never silently skips their gap.
// Where the background refresh goes on from, per group: the end of the first
// unbroken run of coverage among spans still inside the look-back. With no
// gap that is the newest end; a gap (a refresh that stopped part way while QQ
// was writing) is read again from its start.
const getCoverageResume = (db, sinceUnix) => {
  const resume = {};
  const broken = new Set();
  const rows = db.prepare(
    "SELECT group_id AS groupId, start_unix AS startUnix, end_unix AS endUnix FROM scan_ranges WHERE end_unix > ? ORDER BY group_id, start_unix",
  ).all(sinceUnix);
  for (const row of rows) {
    if (broken.has(row.groupId)) {
      continue;
    }
    const current = resume[row.groupId];
    if (current === undefined || row.startUnix <= current) {
      resume[row.groupId] = Math.max(current ?? row.endUnix, row.endUnix);
    } else {
      broken.add(row.groupId);
    }
  }
  return resume;
};

const getCoverageEnds = (db) =>
  Object.fromEntries(
    db
      .prepare("SELECT group_id AS groupId, MAX(end_unix) AS coverageEnd FROM scan_ranges GROUP BY group_id")
      .all()
      .map((row) => [row.groupId, row.coverageEnd]),
  );

const getCoverage = (db, groupId) => {
  const rows = db
    .prepare("SELECT start_unix AS startUnix, end_unix AS endUnix FROM scan_ranges WHERE group_id = ? ORDER BY start_unix")
    .all(String(groupId));

  const merged = [];
  for (const row of rows) {
    const last = merged.at(-1);
    if (last !== undefined && row.startUnix <= last.endUnix) {
      last.endUnix = Math.max(last.endUnix, row.endUnix);
    } else {
      merged.push({ startUnix: row.startUnix, endUnix: row.endUnix });
    }
  }
  return merged;
};

const coverageGaps = (coverage, fromUnix, toUnix) => {
  const gaps = [];
  let cursor = fromUnix;
  for (const range of coverage) {
    const startUnix = Math.max(fromUnix, range.startUnix);
    const endUnix = Math.min(toUnix, range.endUnix);
    if (endUnix <= fromUnix || startUnix >= toUnix) {
      continue;
    }
    if (startUnix > cursor) {
      gaps.push({ startUnix: cursor, endUnix: startUnix });
    }
    cursor = Math.max(cursor, endUnix);
  }
  if (cursor < toUnix) {
    gaps.push({ startUnix: cursor, endUnix: toUnix });
  }
  return gaps;
};

const rescanBatches = (gaps) => {
  const grouped = new Map();
  for (const gap of gaps) {
    const key = `${gap.startUnix}:${gap.endUnix}`;
    const groupIds = grouped.get(key) ?? [];
    grouped.set(key, [...groupIds, gap.groupId]);
  }
  return [...grouped.entries()]
    .map(([key, groupIds]) => {
      const [startUnix, endUnix] = key.split(":").map(Number);
      return { groupIds: [...groupIds].sort(), startUnix, endUnix };
    })
    .sort((left, right) => left.startUnix - right.startUnix || left.endUnix - right.endUnix);
};

const getCoverageHealth = (db, groupIds, fromUnix, toUnix) => {
  const normalizedGroupIds = [...new Set(groupIds.map(String))];
  if (normalizedGroupIds.length === 0) {
    throw new Error("At least one group id is required to calculate coverage health");
  }
  if (!Number.isFinite(fromUnix) || !Number.isFinite(toUnix) || fromUnix >= toUnix) {
    throw new Error(`Invalid coverage health range: ${fromUnix}-${toUnix}`);
  }

  const gaps = normalizedGroupIds.flatMap((groupId) =>
    coverageGaps(getCoverage(db, groupId), fromUnix, toUnix)
      .map((gap) => ({ groupId, ...gap })));
  const totalSeconds = (toUnix - fromUnix) * normalizedGroupIds.length;
  const missingSeconds = gaps.reduce((total, gap) => total + gap.endUnix - gap.startUnix, 0);
  const affectedGroupCount = new Set(gaps.map((gap) => gap.groupId)).size;

  return {
    fromUnix,
    toUnix,
    groupCount: normalizedGroupIds.length,
    totalSeconds,
    coveredSeconds: totalSeconds - missingSeconds,
    missingSeconds,
    coverageRatio: (totalSeconds - missingSeconds) / totalSeconds,
    affectedGroupCount,
    earliestGapUnix: gaps.length > 0 ? Math.min(...gaps.map((gap) => gap.startUnix)) : null,
    gaps,
    batches: rescanBatches(gaps),
  };
};

const overlapSeconds = (leftStart, leftEnd, rightStart, rightEnd) =>
  Math.max(0, Math.min(leftEnd, rightEnd) - Math.max(leftStart, rightStart));

const getCoverageTimeline = (db, groupIds, fromUnix, toUnix, slotSeconds) => {
  const normalizedGroupIds = [...new Set(groupIds.map(String))];
  if (normalizedGroupIds.length === 0) {
    return [];
  }

  const slotCount = Math.ceil((toUnix - fromUnix) / slotSeconds);
  const slotBounds = Array.from({ length: slotCount }, (_, index) => ({
    index,
    startUnix: fromUnix + index * slotSeconds,
    endUnix: Math.min(toUnix, fromUnix + (index + 1) * slotSeconds),
  }));
  const groupParams = Object.fromEntries(normalizedGroupIds.map((groupId, index) => [`group${index}`, groupId]));
  const placeholders = normalizedGroupIds.map((_, index) => `@group${index}`).join(", ");
  const queryParams = { fromUnix, toUnix, slotSeconds, ...groupParams };
  const names = new Map(
    db
      .prepare(`SELECT group_id AS groupId, name FROM group_names WHERE group_id IN (${placeholders})`)
      .all(groupParams)
      .map((row) => [row.groupId, row.name]),
  );
  const activityRows = db
    .prepare(`
      WITH slotted AS (
        SELECT group_id AS groupId,
               CAST((sent_at - @fromUnix) / @slotSeconds AS INTEGER) AS slotIndex,
               sent_at AS sentAt,
               speaker,
               is_media AS isMedia
        FROM messages
        WHERE group_id IN (${placeholders})
          AND sent_at >= @fromUnix
          AND sent_at < @toUnix
      )
      SELECT groupId,
             slotIndex,
             COUNT(*) AS messageCount,
             SUM(CASE WHEN isMedia = 0 THEN 1 ELSE 0 END) AS textCount,
             SUM(CASE WHEN isMedia = 1 THEN 1 ELSE 0 END) AS mediaCount,
             COUNT(DISTINCT speaker) AS speakerCount,
             MIN(sentAt) AS firstMessageUnix,
             MAX(sentAt) AS lastMessageUnix
      FROM slotted
      GROUP BY groupId, slotIndex
    `)
    .all(queryParams);
  const activityBySlot = new Map(activityRows.map((row) => [`${row.groupId}:${row.slotIndex}`, row]));
  const topSpeakerRows = db
    .prepare(`
      WITH speaker_counts AS (
        SELECT group_id AS groupId,
               CAST((sent_at - @fromUnix) / @slotSeconds AS INTEGER) AS slotIndex,
               speaker,
               COUNT(*) AS messageCount
        FROM messages
        WHERE group_id IN (${placeholders})
          AND sent_at >= @fromUnix
          AND sent_at < @toUnix
        GROUP BY groupId, slotIndex, speaker
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY groupId, slotIndex
          ORDER BY messageCount DESC, speaker ASC
        ) AS speakerRank
        FROM speaker_counts
      )
      SELECT groupId, slotIndex, speaker, messageCount
      FROM ranked
      WHERE speakerRank <= 3
      ORDER BY groupId, slotIndex, speakerRank
    `)
    .all(queryParams);
  const topSpeakersBySlot = new Map();
  for (const row of topSpeakerRows) {
    const key = `${row.groupId}:${row.slotIndex}`;
    const speakers = topSpeakersBySlot.get(key) ?? [];
    topSpeakersBySlot.set(key, [...speakers, { speaker: row.speaker, messageCount: row.messageCount }]);
  }
  const busiestHourRows = db
    .prepare(`
      WITH hour_counts AS (
        SELECT group_id AS groupId,
               CAST((sent_at - @fromUnix) / @slotSeconds AS INTEGER) AS slotIndex,
               CAST((sent_at - @fromUnix) / 3600 AS INTEGER) AS hourIndex,
               COUNT(*) AS messageCount
        FROM messages
        WHERE group_id IN (${placeholders})
          AND sent_at >= @fromUnix
          AND sent_at < @toUnix
        GROUP BY groupId, slotIndex, hourIndex
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY groupId, slotIndex
          ORDER BY messageCount DESC, hourIndex ASC
        ) AS hourRank
        FROM hour_counts
      )
      SELECT groupId, slotIndex, hourIndex, messageCount
      FROM ranked
      WHERE hourRank = 1
    `)
    .all(queryParams);
  const busiestHourBySlot = new Map(busiestHourRows.map((row) => [`${row.groupId}:${row.slotIndex}`, row]));

  return normalizedGroupIds.map((groupId) => {
    const coverage = getCoverage(db, groupId);
    const slots = slotBounds.map((slot) => {
      const durationSeconds = slot.endUnix - slot.startUnix;
      const coveredSeconds = coverage.reduce(
        (total, range) => total + overlapSeconds(range.startUnix, range.endUnix, slot.startUnix, slot.endUnix),
        0,
      );
      const coveredSegments = coverage
        .map((range) => ({
          startUnix: Math.max(range.startUnix, slot.startUnix),
          endUnix: Math.min(range.endUnix, slot.endUnix),
        }))
        .filter((range) => range.startUnix < range.endUnix);
      const key = `${groupId}:${slot.index}`;
      const activity = activityBySlot.get(key);
      const busiestHour = busiestHourBySlot.get(key);
      return {
        ...slot,
        coveredSeconds,
        coverageRatio: durationSeconds > 0 ? coveredSeconds / durationSeconds : 0,
        coverageStartUnix: coveredSegments[0]?.startUnix ?? null,
        coverageEndUnix: coveredSegments.at(-1)?.endUnix ?? null,
        coverageSegmentCount: coveredSegments.length,
        coverageSegments: coveredSegments,
        messageCount: activity?.messageCount ?? 0,
        textCount: activity?.textCount ?? 0,
        mediaCount: activity?.mediaCount ?? 0,
        speakerCount: activity?.speakerCount ?? 0,
        firstMessageUnix: activity?.firstMessageUnix ?? null,
        lastMessageUnix: activity?.lastMessageUnix ?? null,
        busiestHourStartUnix: busiestHour === undefined ? null : fromUnix + busiestHour.hourIndex * 3600,
        busiestHourMessageCount: busiestHour?.messageCount ?? 0,
        topSpeakers: topSpeakersBySlot.get(key) ?? [],
      };
    });
    return { groupId, name: names.get(groupId) ?? "", slots };
  });
};

const getStoredGroups = (db) =>
  db
    .prepare(`
      SELECT m.group_id AS groupId,
             COALESCE(n.name, '') AS name,
             COUNT(*) AS messageCount,
             MIN(m.sent_at) AS firstUnix,
             MAX(m.sent_at) AS lastUnix
      FROM messages m
      LEFT JOIN group_names n ON n.group_id = m.group_id
      GROUP BY m.group_id
      ORDER BY lastUnix DESC
    `)
    .all();

// One row per group with everything the QQ-style inbox list needs.
// unreadFloor: for a group without a read mark, only messages from this time
// on count as unread (the inbox passes the briefing's last "看完了"; counting
// a never-opened group's whole history made every badge "99+").
// lastText is the newest text message: the newest message is often just a
// picture or a sticker, which says nothing in a preview.
const getGroupSummaries = (db, { unreadFloor = 0 } = {}) => {
  const lastOf = (mediaFilter) => db.prepare(`
    SELECT sent_at AS sentAt, speaker, text, is_media AS isMedia, media_kinds AS mediaKinds FROM messages
    WHERE group_id = ? ${mediaFilter} ORDER BY sent_at DESC, row_id DESC LIMIT 1
  `);
  const lastMessage = lastOf("");
  const lastText = lastOf("AND is_media = 0");
  // Look-ups in the (group_id, sent_at, row_id) index: from one group id to the
  // next, each group's two ends, and only its unread messages counted. Going
  // through every stored message held the console for 15 s right after a start.
  return db
    .prepare(`
      WITH RECURSIVE g(id) AS (
        SELECT MIN(group_id) FROM messages
        UNION ALL
        SELECT (SELECT MIN(group_id) FROM messages WHERE group_id > g.id) FROM g WHERE g.id IS NOT NULL
      )
      SELECT g.id AS groupId,
             COALESCE(n.name, '') AS name,
             (SELECT MIN(sent_at) FROM messages WHERE group_id = g.id) AS firstUnix,
             (SELECT MAX(sent_at) FROM messages WHERE group_id = g.id) AS lastUnix,
             (SELECT COUNT(*) FROM messages WHERE group_id = g.id
                AND (sent_at, row_id) > (COALESCE(r.sent_at, @floor), COALESCE(r.row_id, ''))) AS unreadCount,
             (SELECT MAX(end_unix) FROM scan_ranges s WHERE s.group_id = g.id) AS coverageEnd
      FROM g
      LEFT JOIN group_names n ON n.group_id = g.id
      LEFT JOIN read_marks r ON r.group_id = g.id
      WHERE g.id IS NOT NULL
      ORDER BY lastUnix DESC
    `)
    .all({ floor: unreadFloor })
    .map((group) => ({
      ...group,
      lastMessage: lastMessage.get(group.groupId) ?? null,
      lastText: lastText.get(group.groupId) ?? null,
    }));
};

const getReadMark = (db, groupId) =>
  db
    .prepare("SELECT sent_at AS sentAt, row_id AS rowId, updated_at AS updatedAt FROM read_marks WHERE group_id = ?")
    .get(String(groupId)) ?? null;

const setReadMark = (db, groupId, sentAt, rowId) => {
  // Advance-only: a partially loaded or filtered view must never drag the marker backward.
  db.prepare(`
    INSERT INTO read_marks (group_id, sent_at, row_id, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(group_id) DO UPDATE
      SET sent_at = excluded.sent_at, row_id = excluded.row_id, updated_at = excluded.updated_at
      WHERE excluded.sent_at > read_marks.sent_at
         OR (excluded.sent_at = read_marks.sent_at AND excluded.row_id > read_marks.row_id)
  `).run(String(groupId), sentAt, rowId ?? "", Math.floor(Date.now() / 1000));
};

const getLatestMessage = (db, groupId) =>
  db
    .prepare("SELECT sent_at AS sentAt, row_id AS rowId FROM messages WHERE group_id = ? ORDER BY sent_at DESC, row_id DESC LIMIT 1")
    .get(String(groupId)) ?? null;

const advanceLocalReadMarks = (db, groupIds) => {
  let advanced = 0;
  for (const groupId of groupIds ?? []) {
    const latest = getLatestMessage(db, groupId);
    if (latest === null) {
      continue;
    }
    setReadMark(db, groupId, latest.sentAt, latest.rowId);
    advanced += 1;
  }
  return { advanced };
};

/* ---------- "跟我有关": who I am, and what points at me ---------- */

const MIN_NAME_LENGTH = 2;
const MAX_SELF_NAMES = 6;

// The account owner, derived from the data itself: QQ marks every message the
// logged-in account sent (is_self), so no QQ number has to be configured —
// which matters on Linux, where the data path does not contain it.
const getSelfIdentity = (db, extraUins = []) => {
  const uins = new Set(
    db.prepare("SELECT DISTINCT speaker_uin AS uin FROM messages WHERE is_self = 1 AND speaker_uin <> ''").all().map((row) => row.uin),
  );
  for (const uin of extraUins) {
    if (/^\d{5,}$/u.test(String(uin))) {
      uins.add(String(uin));
    }
  }
  const names = db
    .prepare(`
      SELECT speaker AS name, COUNT(*) AS count FROM messages
      WHERE is_self = 1 AND speaker <> ''
      GROUP BY speaker ORDER BY count DESC LIMIT ${MAX_SELF_NAMES}
    `)
    .all()
    .map((row) => row.name.trim())
    .filter((name) => [...name].length >= MIN_NAME_LENGTH && !/^\d+$/u.test(name));
  return { uins: [...uins], names: [...new Set(names)] };
};

// On Windows the data path names the QQ account: a fallback identity until
// the store has seen one of the user's own messages.
const selfUinsFromDataPath = (ntDbDir) => {
  const match = String(ntDbDir ?? "").match(/[\\/](\d{5,})[\\/]nt_qq[\\/]/u);
  return match === null ? [] : [match[1]];
};

const escapeLike = (value) => String(value).replace(/[\\%_]/gu, (match) => `\\${match}`);

// Messages (not sent by me) that @ me, reply to one of my messages, @all, or
// say one of my display names. Newest first; `kind` is the strongest reason.
// When a mention was most likely seen already: I spoke in that group just
// before it (a bot answering my command answers within seconds) or within
// a while after it (I was reading along). A reply minutes after my question,
// with nothing from me since, is still news.
const PRESENT_BEFORE_SECONDS = 90;
const PRESENT_AFTER_SECONDS = 10 * 60;

const getMentions = (db, { fromUnix, toUnix, groupIds, identity }) => {
  const uins = identity?.uins ?? [];
  const names = identity?.names ?? [];
  if (uins.length === 0 && names.length === 0) {
    return [];
  }
  const params = { fromUnix, toUnix };
  const reasons = [];
  uins.forEach((uin, index) => {
    params[`uin${index}`] = uin;
    reasons.push(`(',' || m.at_uins || ',') LIKE '%,' || @uin${index} || ',%'`);
    reasons.push(`m.reply_to_uin = @uin${index}`);
  });
  names.forEach((name, index) => {
    params[`name${index}`] = `%${escapeLike(name)}%`;
    reasons.push(`m.text LIKE @name${index} ESCAPE '\\'`);
  });
  reasons.push("m.at_all = 1");
  const groupFilter = Array.isArray(groupIds) && groupIds.length > 0
    ? `AND m.group_id IN (${groupIds.map((groupId, index) => {
      params[`group${index}`] = String(groupId);
      return `@group${index}`;
    }).join(", ")})`
    : "";
  const rows = db
    .prepare(`
      SELECT m.group_id AS groupId, COALESCE(n.name, '') AS groupName, m.row_id AS rowId, m.sent_at AS sentAt,
             m.speaker, m.speaker_uin AS speakerUin, m.text, m.at_uins AS atUins, m.at_all AS atAll,
             m.reply_to_uin AS replyToUin, m.reply_to_seq AS replyToSeq
      FROM messages m
      LEFT JOIN group_names n ON n.group_id = m.group_id
      -- "+": without statistics SQLite picked idx_messages_self (is_self = 0 is
      -- nearly every row) over the time index: 240 ms for a day's mentions.
      WHERE m.is_media = 0 AND +m.is_self = 0
        AND m.sent_at >= @fromUnix AND m.sent_at < @toUnix
        ${groupFilter}
        AND (${reasons.join(" OR ")})
      ORDER BY m.sent_at DESC, m.row_id DESC
    `)
    .all(params);

  const findMine = db.prepare(
    "SELECT text FROM messages WHERE group_id = ? AND msg_seq = ? AND is_self = 1 AND is_media = 0 LIMIT 1",
  );
  const spokeAround = db.prepare(
    "SELECT 1 FROM messages WHERE group_id = ? AND sent_at BETWEEN ? AND ? AND is_self = 1 LIMIT 1",
  );
  const uinSet = new Set(uins);
  return rows.map((row) => {
    const atMe = row.atUins.split(",").some((uin) => uinSet.has(uin));
    const replyToMe = uinSet.has(row.replyToUin);
    const kind = atMe ? "at" : replyToMe ? "reply" : row.atAll === 1 ? "atAll" : "name";
    const quoted = replyToMe && row.replyToSeq !== "" ? findMine.get(row.groupId, row.replyToSeq)?.text ?? null : null;
    return {
      groupId: row.groupId,
      groupName: row.groupName,
      rowId: row.rowId,
      sentAt: row.sentAt,
      speaker: row.speaker,
      speakerUin: row.speakerUin,
      text: row.text,
      kind,
      quotedMine: quoted,
      youWereThere: spokeAround.get(row.groupId, row.sentAt - PRESENT_BEFORE_SECONDS, row.sentAt + PRESENT_AFTER_SECONDS) !== undefined,
    };
  });
};

module.exports = {
  repliedMessages,
  selfUinsFromDataPath,
  getSelfIdentity,
  getMentions,
  openStore,
  lightCleanText,
  mediaText,
  ingestExport,
  queryMessages,
  getCoverage,
  getCoverageHealth,
  getCoverageTimeline,
  getCoverageEnds,
  getCoverageResume,
  getStoredGroups,
  getGroupSummaries,
  getReadMark,
  setReadMark,
  getLatestMessage,
  advanceLocalReadMarks,
};
