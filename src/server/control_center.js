const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const state = require("./toolkit_state");
const jobs = require("./run_jobs");
const settings = require("./settings_ops");
const storage = require("./storage_ops");
const background = require("./background");
const { formatHkt } = require("../unviewed_range");
const briefing = require("./briefing_ops");
const pictureKinds = require("./picture_kind_ops");
const desktop = require("./desktop_ops");
const llmOps = require("./llm_ops");
const grokOps = require("./grok_ops");
const digestOps = require("./digest_ops");
const askOps = require("./ask_ops");
const articleOps = require("./article_ops");
const yearOps = require("./year_ops");
const recipeOps = require("./recipe_ops");
const replyOps = require("./reply_ops");
const agentOps = require("./agent_ops");
const personaOps = require("./persona_ops");
const reviewOps = require("./review_ops");
const knowledgeAigc = require("./knowledge_aigc");
const backupOps = require("./backup_ops");
const update = require("./update_ops");
const knowledge = require("./knowledge_ops");
const readWorker = require("./read_worker");
const pictureUnkeep = require("./picture_unkeep");
const bookmarkOps = require("./bookmark_ops");
const commitmentOps = require("./commitment_ops");
const pictureRoutes = require("./picture_routes");
const qqCollectionOps = require("./qq_collection_ops");
const galleryOps = require("./gallery_ops");
const railOps = require("./rail_ops");
const groupOps = require("./group_ops");
const topicThingsOps = require("./topic_things_ops");
const qqFillOps = require("./qq_fill_ops");
const briefThingsOps = require("./brief_things_ops");
const vaultOps = require("./vault_ops");
const picturePass = require("./picture_pass");
const summaryFeedback = require("../summary_feedback");
const interestStore = require("../interests");
const { queueOnComfy, graphOf } = require("../comfy_queue");
const knowledgeExport = require("../knowledge_export");
const { createRemoteDevices } = require("./remote_devices");
const { createRemoteGateway } = require("./remote_gateway");
const { createRemoteAdmin } = require("./remote_admin");
const platform = require("../platform");
const { parseAutostart, withAutostart } = require("../autostart");
const { ensureInstanceId, acquireServerLock, releaseServerLock } = require("../instance");
const packageInfo = require("../../package.json");

const GALLERY_WARM_UP_DELAY_MS = 5000;

// Originals deleted from, or put back into, the kept folder by hand.
const followKeptFolder = () => {
  pictureUnkeep.reconcile().catch((error) => console.error(`following the kept folder failed: ${error.message}`));
};
const BASE_PORT = 8321;
// The phone's way in (手机连线), forwarded by `tailscale serve`. Fixed, since
// the Tailscale side is configured with it.
const REMOTE_PORT = 8341;
const MAX_PORT_ATTEMPTS = 10;
const MAX_BODY_BYTES = 64 * 1024;
// An API error in server.log: provider errors can carry a 2,000-character body.
const MAX_LOGGED_ERROR = 300;

const token = crypto.randomBytes(16).toString("hex");
const tokenBuffer = Buffer.from(token);
// The phone's pages (手机连线) get a token of their own, so a paired phone
// never holds the computer's.
const remoteToken = crypto.randomBytes(16).toString("hex");
const remoteTokenBuffer = Buffer.from(remoteToken);
const instance = ensureInstanceId(state.toolRoot);

// Everything the console loads is same-origin, except QQ avatars (https CDN).
// Inline style attributes are used by the DOM builder, inline scripts never.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");
const webDir = path.join(state.toolRoot, "web");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".jfif": "image/jpeg",
  ".heic": "image/heic",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".amr": "audio/amr",
  ".silk": "application/octet-stream",
  ".pdf": "application/pdf",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const sendJson = (response, statusCode, payload) => {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(body);
};

const sendError = (response, statusCode, message) => sendJson(response, statusCode, { error: message });

const readBody = (request) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Request body is not valid JSON"));
      }
    });
    request.on("error", reject);
  });

const isLocalHost = (request) => {
  const host = String(request.headers.host ?? "").toLowerCase();
  return host.startsWith("127.0.0.1:") || host.startsWith("localhost:") || host === "127.0.0.1" || host === "localhost";
};

// /runs/ and /knowledge-file cannot carry the token (<img>/<video> sources),
// so any web page the user has open could otherwise embed them and probe which
// pictures exist. Browsers label such requests; only our own pages and direct
// navigation get through.
const isCrossSite = (request) => {
  const site = request.headers["sec-fetch-site"];
  return site === "cross-site" || site === "same-site";
};

// Constant-time comparison: the token is the only gate on /api/* (on the
// phone's entrance, besides the paired device's cookie).
const isAuthorized = (request, { remote = false } = {}) => {
  const header = request.headers["x-cc-token"];
  if (typeof header !== "string") {
    return false;
  }
  const expected = remote ? remoteTokenBuffer : tokenBuffer;
  const candidate = Buffer.from(header);
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
};

const serveStaticFile = (response, filePath, fallbackType) => {
  // fallbackType lets run-media with unusual/absent extensions download
  // instead of 404ing (QQ caches occasionally store extension-less originals).
  const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? fallbackType;
  if (contentType === undefined || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    sendError(response, 404, "Not found");
    return;
  }

  response.writeHead(200, { "content-type": contentType, "cache-control": "no-cache" });
  fs.createReadStream(filePath).pipe(response);
};

const serveRunsFile = (response, urlPath) => {
  const config = state.loadConfig();
  let relative;
  try {
    relative = decodeURIComponent(urlPath.slice("/runs/".length));
  } catch {
    sendError(response, 400, "Malformed URL encoding");
    return;
  }
  const resolved = path.resolve(config.runsDir, relative);
  const rootCheck = path.relative(path.resolve(config.runsDir), resolved);
  if (rootCheck.startsWith("..") || path.isAbsolute(rootCheck)) {
    sendError(response, 403, "Forbidden");
    return;
  }

  serveStaticFile(response, resolved, "application/octet-stream");
};

// Serves a knowledge-base image out of the QQ cache or protected media store.
//
// The path is NEVER taken from the request: the caller supplies a 32-hex md5,
// which is looked up in the store, and the stored path is then confirmed to sit
// inside either configured nt_data or store/media-objects. So this cannot be
// walked to read arbitrary files even if the store were somehow tampered with.
//
// `thumb` serves QQ's own reduced copy instead of the original. Grid cards use
// it because full-resolution originals cost ~2 MB each and ~14 MB of decoded
// bitmap, which made a 60-card page allocate hundreds of MB.
const serveKnowledgeImage = (response, hash, { thumb = false } = {}) => {
  const filePath = thumb
    ? (knowledge.thumbnailFilePath(state.toolRoot, hash) ?? knowledge.imageFilePath(state.toolRoot, hash))
    : knowledge.imageFilePath(state.toolRoot, hash);
  if (filePath === null) {
    sendError(response, 404, "Not found");
    return;
  }

  const config = state.loadConfig();
  const resolved = path.resolve(filePath);
  const allowedRoots = [
    String(config.ntDataDir ?? ""),
    path.join(state.toolRoot, "store", "media-objects"),
  ].filter((root) => root !== "");
  const allowed = allowedRoots.some((root) => {
    const rootCheck = path.relative(path.resolve(root), resolved);
    return !rootCheck.startsWith("..") && !path.isAbsolute(rootCheck);
  });
  if (!allowed) {
    sendError(response, 403, "Forbidden");
    return;
  }

  serveStaticFile(response, resolved, "application/octet-stream");
};

const serveIndex = (response, { remote = false } = {}) => {
  const indexPath = path.join(webDir, "index.html");
  const html = fs.readFileSync(indexPath, "utf8")
    .replace("__CC_TOKEN__", remote ? remoteToken : token)
    .replace("__CC_REMOTE__", remote ? "1" : "0");
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(html);
};

const launchExplorer = (targetPath) => {
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    throw new Error("path is required");
  }
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Path does not exist: ${targetPath}`);
  }
  platform.openPath(targetPath);
};

const openLocalPath = (targetPath) => {
  if (!state.isPathAllowedToOpen(targetPath)) {
    throw new Error("Path is outside the reports/runs directories");
  }
  launchExplorer(targetPath);
};

const storageContext = () => {
  const job = jobs.jobSnapshot(0).job;
  const quickJob = jobs.quickSummarySnapshot().job;
  return {
    toolRoot: state.toolRoot,
    secretDir: settings.getSecretDirectory(),
    config: state.loadConfig(),
    activity: {
      jobRunning: job?.status === "running",
      quickSummaryRunning: quickJob?.status === "running",
    },
  };
};

const handleApi = async (request, response, url, { remote = false } = {}) => {
  if (!isAuthorized(request, { remote })) {
    sendError(response, 401, "Missing or invalid token");
    return;
  }

  try {
    if (await remoteAdmin.handle(request, response, url, { sendJson, readBody, remote })) {
      return;
    }

    if (!remote && await vaultOps.handle(request, response, url, { sendJson, readBody })) {
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/state") {
      sendJson(response, 200, state.getState());
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/job") {
      const cursor = Number.parseInt(url.searchParams.get("cursor") ?? "0", 10);
      sendJson(response, 200, jobs.jobSnapshot(cursor));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/run-detail") {
      sendJson(response, 200, state.getRunDetail(url.searchParams.get("id") ?? ""));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/messages") {
      sendJson(response, 200, state.getStoreMessages(Object.fromEntries(url.searchParams)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/messages/mentions") {
      sendJson(response, 200, state.getChatMentions(Object.fromEntries(url.searchParams)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/store-overview") {
      sendJson(response, 200, state.getStoreOverview());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/paste-cursor") {
      sendJson(response, 200, state.resolvePasteCursor(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/unread-hint") {
      const filePath = path.join(state.toolRoot, "store", "qq-unread-hint.json");
      if (!fs.existsSync(filePath)) {
        sendJson(response, 200, { available: false, reason: "not-probed" });
        return;
      }
      try {
        sendJson(response, 200, JSON.parse(fs.readFileSync(filePath, "utf8")));
      } catch (error) {
        sendJson(response, 200, { available: false, reason: error.message });
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/trends/artists") {
      sendJson(response, 200, await readWorker.call("artistTrends", {
        days: url.searchParams.get("days") ?? "3",
        fromUnix: Number(url.searchParams.get("fromUnix")),
        toUnix: Number(url.searchParams.get("toUnix")),
        fresh: url.searchParams.get("fresh") === "1",
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/trends") {
      sendJson(response, 200, await readWorker.call("trends", {
        days: url.searchParams.get("days") ?? "3",
        fromUnix: Number(url.searchParams.get("fromUnix")),
        toUnix: Number(url.searchParams.get("toUnix")),
        fresh: url.searchParams.get("fresh") === "1",
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/group/timeline") {
      sendJson(response, 200, groupOps.getGroupTimeline(url.searchParams));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/inbox-extras") {
      sendJson(response, 200, railOps.getInboxExtras(url.searchParams.get("groupIds")));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/qq-fill") {
      sendJson(response, 200, await qqFillOps.getStatus());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/qq-fill/start") {
      sendJson(response, 200, await qqFillOps.start(await readBody(request)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/qq-fill/stop") {
      sendJson(response, 200, await qqFillOps.stop());
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/group/things") {
      sendJson(response, 200, topicThingsOps.getThings(url.searchParams));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/group/things") {
      sendJson(response, 200, topicThingsOps.startThings(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/group") {
      sendJson(response, 200, await readWorker.call("groupInsights", {
        groupId: url.searchParams.get("groupId") ?? "",
        fromUnix: url.searchParams.get("fromUnix"),
        toUnix: url.searchParams.get("toUnix"),
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/group/person") {
      sendJson(response, 200, await readWorker.call("groupPerson", {
        groupId: url.searchParams.get("groupId") ?? "",
        uin: url.searchParams.get("uin") ?? "",
        fromUnix: url.searchParams.get("fromUnix"),
        toUnix: url.searchParams.get("toUnix"),
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/person-across") {
      sendJson(response, 200, await readWorker.call("personAcross", {
        uin: url.searchParams.get("uin") ?? "",
        fromUnix: url.searchParams.get("fromUnix"),
        toUnix: url.searchParams.get("toUnix"),
      }));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/persona") {
      sendJson(response, 200, personaOps.startPersona(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/persona") {
      sendJson(response, 200, personaOps.getPersona({ uin: url.searchParams.get("uin") }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/persona/file") {
      const file = await personaOps.cardFile({ uin: url.searchParams.get("uin"), format: url.searchParams.get("format") });
      response.writeHead(200, { "content-type": file.contentType, "content-length": file.bytes.length, "cache-control": "no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` });
      response.end(file.bytes);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/persona/delete") {
      sendJson(response, 200, personaOps.deletePersona(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/person/me") {
      sendJson(response, 200, groupOps.getMe());
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/person/extras") {
      sendJson(response, 200, await readWorker.call("personExtras", {
        uin: url.searchParams.get("uin") ?? "",
        groupId: url.searchParams.get("groupId") ?? "",
        fromUnix: url.searchParams.get("fromUnix"),
        toUnix: url.searchParams.get("toUnix"),
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/group/person/messages") {
      sendJson(response, 200, groupOps.getPersonMessages(url.searchParams));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/rail") {
      sendJson(response, 200, { ...railOps.getRail(), version: packageInfo.version });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/store-timeline") {
      sendJson(response, 200, state.getStoreTimeline(Object.fromEntries(url.searchParams)));
      return;
    }


    if (request.method === "POST" && url.pathname === "/api/readmark") {
      const body = await readBody(request);
      const readMark = state.saveReadMark(body);
      railOps.invalidateRail();
      sendJson(response, 200, { readMark });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/media-index") {
      const groupId = url.searchParams.get("groupId");
      sendJson(response, 200, await state.buildMediaIndex(url.searchParams.get("refresh") === "1", /^\d+$/u.test(groupId ?? "") ? groupId : null));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/knowledge/overview") {
      sendJson(response, 200, await readWorker.call("overview", state.toolRoot));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/knowledge/search") {
      sendJson(response, 200, await readWorker.call("searchImages", state.toolRoot, {
        query: url.searchParams.get("q") ?? "",
        generator: url.searchParams.get("generator") ?? "",
        groupId: url.searchParams.get("groupId") ?? "",
        sender: url.searchParams.get("sender") ?? "",
        sort: url.searchParams.get("sort") ?? "recent",
        limit: url.searchParams.get("limit"),
        offset: Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0,
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/knowledge/facets") {
      sendJson(response, 200, await readWorker.call("facets", state.toolRoot, {
        query: url.searchParams.get("q") ?? "",
        scope: url.searchParams.get("scope") ?? "prompt",
        generator: url.searchParams.get("generator") ?? "",
        groupId: url.searchParams.get("groupId") ?? "",
        sender: url.searchParams.get("sender") ?? "",
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/knowledge/requests") {
      sendJson(response, 200, await readWorker.call("promptRequests", state.toolRoot, {
        onlyAnswered: url.searchParams.get("answered") === "1",
        limit: url.searchParams.get("limit"),
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/knowledge/coverage") {
      sendJson(response, 200, await readWorker.call("coverage", state.toolRoot, {
        since: Number.parseInt(url.searchParams.get("since") ?? "0", 10) || 0,
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/knowledge/export-preview") {
      const rawHashes = url.searchParams.get("hashes");
      const collected = knowledge.collectForExport(state.toolRoot, {
        query: url.searchParams.get("q") ?? "",
        generator: url.searchParams.get("generator") ?? "",
        groupId: url.searchParams.get("groupId") ?? "",
        sender: url.searchParams.get("sender") ?? "",
        sort: url.searchParams.get("sort") ?? "recent",
        // Same selection the export will use, so the estimate cannot describe a
        // different set from what gets written.
        hashes: rawHashes === null || rawHashes === "" ? null : rawHashes.split(","),
      });
      const mode = url.searchParams.get("mode") === "all" ? "all" : "new";
      sendJson(response, 200, {
        available: collected.available,
        matched: collected.items.length,
        ...knowledgeExport.previewExport(state.toolRoot, collected.items, mode),
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/knowledge/export") {
      const body = await readBody(request);
      const collected = knowledge.collectForExport(state.toolRoot, {
        query: body.query ?? "",
        generator: body.generator ?? "",
        groupId: body.groupId ?? "",
        sender: body.sender ?? "",
        sort: body.sort ?? "recent",
        limit: Number.parseInt(body.limit ?? "0", 10) || 0,
        hashes: Array.isArray(body.hashes) ? body.hashes : null,
      });
      if (!collected.available) {
        sendError(response, 404, "还没有咒语库");
        return;
      }
      const outputDir = state.resolveKnowledgeExportDir(body.label);
      const result = knowledgeExport.exportImages({
        toolRoot: state.toolRoot,
        outputDir,
        items: collected.items,
        mode: body.mode === "all" ? "all" : "new",
        includeImages: body.includeImages !== false,
        includeSidecars: body.includeSidecars !== false,
        includeIndex: body.includeIndex !== false,
        verifyHash: body.verifyHash === true,
      });

      // Report whether the folder REALLY opened. Previously the response claimed
      // it had regardless, and a failure here would have thrown past the reply.
      let folderOpened = false;
      let openError = null;
      if (result.exported > 0 && body.openFolder !== false) {
        try {
          openLocalPath(result.outputDir);
          folderOpened = true;
        } catch (error) {
          openError = error.message;
        }
      }
      sendJson(response, 200, {
        ...result,
        records: undefined,
        recordCount: result.records.length,
        folderOpened,
        openError,
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/knowledge/forget-exports") {
      const body = await readBody(request);
      const hashes = Array.isArray(body.hashes) ? body.hashes : null;
      sendJson(response, 200, knowledgeExport.forgetExports(state.toolRoot, hashes));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/knowledge/badges") {
      const body = await readBody(request);
      sendJson(response, 200, knowledgeAigc.badgesFor(state.toolRoot, body.hashes));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/knowledge/related") {
      sendJson(response, 200, knowledgeAigc.relatedImages(state.toolRoot, url.searchParams.get("hash")));
      return;
    }

    // The picture's own ComfyUI graph, queued on this computer's ComfyUI.
    if (request.method === "POST" && url.pathname === "/api/knowledge/comfy-queue") {
      const hash = String((await readBody(request)).hash ?? "").toLowerCase();
      const chunks = picturePass.workflow(hash);
      if (chunks === null) {
        sendError(response, 404, "这张图没有保存的工作流。");
        return;
      }
      try {
        sendJson(response, 200, await queueOnComfy({ chunks, baseUrl: state.loadConfig().comfyUrl }));
      } catch (error) {
        sendError(response, 502, error.message);
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/knowledge/image") {
      const image = knowledge.imageByHash(state.toolRoot, url.searchParams.get("hash"));
      if (image === null) {
        sendError(response, 404, "Not found");
        return;
      }
      // canQueue: the picture carries a graph ComfyUI can run as it is (「在本机 ComfyUI 排队」).
      sendJson(response, 200, { ...image, canQueue: image.generator === "comfyui" && graphOf(picturePass.workflow(String(image.hash ?? "").toLowerCase())) !== null });
      return;
    }


    if (request.method === "POST" && url.pathname === "/api/reply-help") {
      sendJson(response, 200, replyOps.startReplyHelp(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/reply-help") {
      sendJson(response, 200, replyOps.getReplyHelp());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/quick-summary") {
      const body = await readBody(request);
      const prepared = state.prepareQuickSummary(body);
      let job;
      try {
        job = jobs.startQuickSummaryJob({
          inputPath: prepared.inputPath,
          outputPath: prepared.outputPath,
          meta: { groupId: prepared.groupId, groupName: prepared.groupName, count: prepared.count },
        });
      } catch (error) {
        // The job never started, so its cleanup will never run — remove the prepared input here.
        fs.rmSync(prepared.inputPath, { force: true });
        throw error;
      }
      sendJson(response, 200, { started: true, jobId: job.id, count: prepared.count });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/quick-summary") {
      sendJson(response, 200, jobs.quickSummarySnapshot());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/run") {
      const body = await readBody(request);
      const job = jobs.startSummaryJob(body);
      sendJson(response, 200, { started: true, jobId: job.id });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/run/repair-coverage/estimate") {
      const body = await readBody(request);
      sendJson(response, 200, jobs.estimateCoverageRepair({ batches: body.batches }));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/run/repair-coverage") {
      const body = await readBody(request);
      const job = jobs.startCoverageRepairJob({ batches: body.batches });
      sendJson(response, 200, { started: true, jobId: job.id });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/grouplist/refresh") {
      const job = jobs.startGroupListJob();
      sendJson(response, 200, { started: true, jobId: job.id });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/job/cancel") {
      jobs.cancelJob();
      sendJson(response, 200, { cancelled: true });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/watchlist/suggest-levels") {
      sendJson(response, 200, { levels: briefing.suggestGroupLevels() });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/watchlist") {
      const body = await readBody(request);
      const entries = state.updateWatchlist({
        add: Array.isArray(body.add) ? body.add : [],
        remove: Array.isArray(body.remove) ? body.remove : [],
        levels: body.levels !== null && typeof body.levels === "object" && !Array.isArray(body.levels) ? body.levels : {},
      });
      briefing.applyGroupLevels();
      // The rail lists the followed groups; show the change now, not after its cache expires.
      railOps.invalidateRail();
      sendJson(response, 200, { watchlist: entries });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/group-sets") {
      const body = await readBody(request);
      const groupSets = state.updateGroupSets({ save: body.save, remove: body.remove });
      sendJson(response, 200, { groupSets });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/backup/setup") {
      sendJson(response, 200, backupOps.getSetup());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/backup/start") {
      sendJson(response, 200, backupOps.start(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/backup/report") {
      sendJson(response, 200, { report: backupOps.readReport() });
      return;
    }

    // Opens the folder of the last backup; the path comes from the tool's own
    // report, never from the request.
    if (request.method === "POST" && url.pathname === "/api/backup/open-folder") {
      const target = backupOps.openableDir();
      if (target === null) {
        throw new Error("备份文件夹还不存在，保存一次之后才会有。");
      }
      launchExplorer(target);
      sendJson(response, 200, { opened: true });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/open") {
      const body = await readBody(request);
      openLocalPath(body.path);
      sendJson(response, 200, { opened: true });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/storage/overview") {
      sendJson(response, 200, storage.getStorageOverview(storageContext()));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/storage/measure") {
      const body = await readBody(request);
      sendJson(response, 200, await storage.measureStorageCategory(storageContext(), body.category));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/storage/cleanup") {
      const body = await readBody(request);
      sendJson(response, 200, await storage.cleanupStorageCategory(
        storageContext(),
        body.category,
        body.confirmation,
      ));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/storage/open") {
      const body = await readBody(request);
      const targetPath = storage.resolveStorageOpenPath(storageContext(), body.category);
      launchExplorer(targetPath);
      sendJson(response, 200, { opened: true, category: body.category });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/settings") {
      sendJson(response, 200, settings.getSettingsStatus());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/settings/keys") {
      const body = await readBody(request);
      const saved = [];
      if (typeof body.ntqqKey === "string" && body.ntqqKey.trim().length > 0) {
        await settings.saveSecret("ntqqKey", body.ntqqKey);
        saved.push("ntqqKey");
      }
      if (typeof body.llmKey === "string" && body.llmKey.trim().length > 0) {
        await settings.saveSecret("llmKey", body.llmKey);
        saved.push("llmKey");
      }
      if (saved.length === 0) {
        throw new Error("没有提供任何密钥。");
      }
      sendJson(response, 200, { saved });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/settings/keys/auto-detect") {
      sendJson(response, 200, await settings.autoDetectKey());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/settings/llm") {
      const body = await readBody(request);
      sendJson(response, 200, settings.saveLlmConfig(body));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/settings/qq-paths") {
      const body = await readBody(request);
      sendJson(response, 200, settings.saveQqPaths(body));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/settings/detect-qq") {
      sendJson(response, 200, { candidates: settings.detectQqPaths() });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/models") {
      sendJson(response, 200, { models: await settings.fetchLlmModels() });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/grok/login") {
      sendJson(response, 200, await grokOps.startLogin());
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/llm/grok") {
      sendJson(response, 200, grokOps.getStatus());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/grok/logout") {
      sendJson(response, 200, await grokOps.logout());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/grok/model") {
      sendJson(response, 200, grokOps.saveModel(await readBody(request)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/grok/models") {
      sendJson(response, 200, await grokOps.listModels());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/provider") {
      sendJson(response, 200, grokOps.selectProvider(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/update/check") {
      const cached = url.searchParams.get("cached") === "1";
      // cached=1 is the check the page makes by itself.
      if (cached && !update.autoCheckEnabled()) {
        sendJson(response, 200, update.skippedCheck());
        return;
      }
      sendJson(response, 200, {
        ...(await update.checkUpdate({ maxAgeMs: cached ? update.AUTO_CHECK_MAX_AGE_MS : 0 })),
        autoCheck: update.autoCheckEnabled(),
        lastFailure: update.lastUpdateFailure(),
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/update/auto-check") {
      sendJson(response, 200, update.setAutoCheck(await readBody(request)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/update/apply") {
      sendJson(response, 200, await update.applyUpdate());
      return;
    }

    if (url.pathname === "/api/interests" || url.pathname === "/api/interests/delete") {
      const db = state.getStore();
      if (request.method === "GET" && url.pathname === "/api/interests") {
        sendJson(response, 200, { interests: interestStore.interestsWithHits(db) });
        return;
      }
      if (request.method === "POST") {
        const body = await readBody(request);
        sendJson(response, 200, url.pathname === "/api/interests"
          ? interestStore.addInterest(db, { text: body.text, now: Math.floor(Date.now() / 1000) })
          : { deleted: interestStore.removeInterest(db, body.id) });
        return;
      }
    }

    if (url.pathname === "/api/feedback" || url.pathname === "/api/feedback/delete") {
      const db = state.getStore();
      if (request.method === "GET" && url.pathname === "/api/feedback") {
        sendJson(response, 200, { items: summaryFeedback.listFeedback(db) });
        return;
      }
      if (request.method === "POST") {
        const body = await readBody(request);
        sendJson(response, 200, url.pathname === "/api/feedback"
          ? summaryFeedback.addFeedback(db, { ...body, now: Math.floor(Date.now() / 1000) })
          : { deleted: summaryFeedback.removeFeedback(db, body.id) });
        return;
      }
    }

    if (request.method === "GET" && url.pathname === "/api/brief/things") {
      sendJson(response, 200, briefThingsOps.getBriefThings());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/brief/things") {
      sendJson(response, 200, briefThingsOps.startBriefThings());
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/briefing") {
      sendJson(response, 200, briefing.getBriefing({ known: url.searchParams.get("known") }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/picture-kinds") {
      sendJson(response, 200, pictureKinds.status());
      return;
    }

    if (request.method === "POST" && url.pathname.startsWith("/api/picture-kinds/")) {
      const action = { install: pictureKinds.start, cancel: pictureKinds.cancel, remove: pictureKinds.remove }[url.pathname.slice("/api/picture-kinds/".length)];
      if (action !== undefined) {
        const result = action(await readBody(request));
        sendJson(response, result.error ? 400 : 200, result);
        return;
      }
    }

    if (url.pathname === "/api/briefing/good-pictures/hidden") {
      if (request.method === "GET") {
        sendJson(response, 200, briefing.hiddenGoodPictures());
        return;
      }
      if (request.method === "POST") {
        const result = briefing.hideGoodPictures(await readBody(request));
        sendJson(response, result.error ? 400 : 200, result);
        return;
      }
    }

    if (request.method === "POST" && url.pathname === "/api/briefing/seen") {
      const result = briefing.markSeen(await readBody(request));
      background.runNow({ force: false });
      sendJson(response, 200, result);
      return;
    }

    if (request.method === "POST" && (url.pathname === "/api/briefing/visit" || url.pathname === "/api/briefing/window")) {
      const result = url.pathname === "/api/briefing/visit" ? briefing.visit() : briefing.setWindow(await readBody(request));
      // A new start means the groups' summaries are put together again.
      if (result.moved) {
        background.runNow({ force: false });
      }
      sendJson(response, 200, result);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/briefing/retry-failed") {
      sendJson(response, 200, briefing.retryFailed());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/watch-words") {
      sendJson(response, 200, briefing.saveWatchWords(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/background") {
      sendJson(response, 200, { ...background.getStatus(), desktop: desktop.getDesktopStatus() });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/background") {
      const saved = background.saveSettings(await readBody(request));
      // The rail shows whether refresh is on; it must not lag a toggle by its cache.
      railOps.invalidateRail();
      sendJson(response, 200, { settings: saved });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/background/run-now") {
      const body = await readBody(request);
      sendJson(response, 200, background.runNow({ force: body.force !== false }));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/background/stop-run") {
      sendJson(response, 200, background.stopRun());
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/review/calendar") {
      sendJson(response, 200, await reviewOps.getCalendar({ from: url.searchParams.get("from"), to: url.searchParams.get("to") }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/review/day") {
      sendJson(response, 200, reviewOps.getDay({ day: url.searchParams.get("day") }));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/review/backfill") {
      sendJson(response, 200, reviewOps.backfill(await readBody(request)));
      return;
    }

    if (url.pathname === "/api/review/expand" && (request.method === "GET" || request.method === "POST")) {
      sendJson(response, 200, request.method === "GET" ? reviewOps.getExpand() : reviewOps.startExpand(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/review/search" && ["qa", "resource"].includes(url.searchParams.get("library"))) {
      sendJson(response, 200, await readWorker.call("reviewLibrary", {
        q: url.searchParams.get("q"),
        fromUnix: url.searchParams.get("fromUnix"),
        toUnix: url.searchParams.get("toUnix"),
        library: url.searchParams.get("library"),
        summaryOffset: url.searchParams.get("summaryOffset") ?? 0,
        answered: url.searchParams.get("answered"),
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/review/search") {
      sendJson(response, 200, reviewOps.search({
        q: url.searchParams.get("q"),
        messageOffset: url.searchParams.get("messageOffset") ?? 0,
        fromUnix: url.searchParams.get("fromUnix"),
        toUnix: url.searchParams.get("toUnix"),
        more: url.searchParams.get("more") === "1",
        also: url.searchParams.get("also"),
      }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/llm/usage") {
      sendJson(response, 200, llmOps.getUsage({ days: url.searchParams.get("days") }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/llm/providers") {
      sendJson(response, 200, llmOps.getProviders());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/prices") {
      sendJson(response, 200, llmOps.savePrices(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/digest") {
      sendJson(response, 200, digestOps.getDigest({ kind: url.searchParams.get("kind"), period: url.searchParams.get("period") }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/digests") {
      sendJson(response, 200, digestOps.listDigests({ kind: url.searchParams.get("kind") }));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/digest/generate") {
      sendJson(response, 200, digestOps.generateDigest(await readBody(request)));
      return;
    }

    if (url.pathname === "/api/agent-access" && ["GET", "POST"].includes(request.method)) {
      sendJson(response, 200, request.method === "GET" ? agentOps.getAccess() : agentOps.saveAccess(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/recipes") {
      sendJson(response, 200, recipeOps.status());
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/recipes/pending") {
      sendJson(response, 200, await recipeOps.pending());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/recipes") {
      sendJson(response, 200, recipeOps.start());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/recipes/hide") {
      sendJson(response, 200, recipeOps.hide(await readBody(request)));
      return;
    }

    if (url.pathname === "/api/year" && ["GET", "POST"].includes(request.method)) {
      sendJson(response, 200, request.method === "GET" ? yearOps.status({ year: url.searchParams.get("year") }) : yearOps.start(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/article") {
      sendJson(response, 200, articleOps.status({ offset: url.searchParams.get("offset") }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/article/plan") {
      sendJson(response, 200, await readWorker.call("articlePlan", { groupIds: url.searchParams.get("groupIds"), fromDay: url.searchParams.get("from"), toDay: url.searchParams.get("to") }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/article/item") {
      sendJson(response, 200, articleOps.item({ id: url.searchParams.get("id") }));
      return;
    }

    if (request.method === "POST" && url.pathname.startsWith("/api/article")) {
      const actions = { "/api/article": articleOps.start, "/api/article/fill": articleOps.fill, "/api/article/delete": articleOps.remove, "/api/article/restore": articleOps.restore };
      if (Object.hasOwn(actions, url.pathname)) {
        sendJson(response, 200, await actions[url.pathname](await readBody(request)));
        return;
      }
    }

    if (request.method === "POST" && url.pathname === "/api/ask") {
      sendJson(response, 200, askOps.startAsk(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/ask") {
      sendJson(response, 200, askOps.getAskStatus({ offset: url.searchParams.get("offset") }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/ask/item") {
      sendJson(response, 200, askOps.getAskItem({ id: url.searchParams.get("id") }));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/ask/delete") {
      sendJson(response, 200, askOps.deleteAskItem(await readBody(request)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/detail") {
      sendJson(response, 200, llmOps.setDetail(await readBody(request)));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/llm/redo-report") {
      sendJson(response, 200, llmOps.getRedoReport());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/llm/redo") {
      sendJson(response, 200, llmOps.queueRedo(await readBody(request)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/ai/pause") {
      sendJson(response, 200, llmOps.setPause(await readBody(request)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/desktop/shortcut") {
      const body = await readBody(request);
      sendJson(response, 200, await desktop.setShortcut(body.kind, body.enabled === true));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/desktop/shortcut-asked") {
      sendJson(response, 200, desktop.markShortcutAsked());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/desktop/autostart") {
      const body = await readBody(request);
      sendJson(response, 200, await desktop.setAutostart(body.enabled === true));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/shutdown") {
      sendJson(response, 200, { stopping: true });
      shutdown();
      return;
    }

    if (await pictureRoutes.handlePictureApi(request, response, url, { sendJson, sendError, readBody })) {
      return;
    }

    if (await qqCollectionOps.handleQqCollectionApi(request, response, url, { sendJson, readBody })) {
      return;
    }

    if (request.method === "GET" && galleryOps.isHeavyGalleryRoute(url.pathname)) {
      sendJson(response, 200, await readWorker.call("gallery", url.pathname, Object.fromEntries(url.searchParams)));
      return;
    }

    if (galleryOps.handleGalleryApi(request, response, url, { sendJson, sendError })) {
      return;
    }

    if (await commitmentOps.handleCommitmentApi(request, response, url, { sendJson, readBody })) {
      return;
    }
    if (await bookmarkOps.handleBookmarkApi(request, response, url, { sendJson, readBody })) {
      return;
    }

    sendError(response, 404, "Unknown API route");
  } catch (error) {
    // Mostly a refused input (the page shows the message); logged so a real
    // failure (e.g. "database is locked") can be traced afterwards. An API
    // key that found its way into a message stays out of the log file.
    const logged = String(error.message)
      .replace(/\b(sk|xai)-[\w-]{6,}/gu, "$1-***")
      .replace(/Bearer\s+\S+/giu, "Bearer ***")
      .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/gu, "***")
      .slice(0, MAX_LOGGED_ERROR);
    console.error(`${request.method} ${url.pathname}: ${logged}`);
    sendError(response, 400, error.message);
  }
};

const applySecurityHeaders = (response) => {
  response.setHeader("x-frame-options", "DENY");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("content-security-policy", CONTENT_SECURITY_POLICY);
  response.setHeader("referrer-policy", "no-referrer");
};

// Everything after the door check. The computer's console (handleRequest)
// and the phone's remote entrance (remote_gateway.js) each do their own check
// first; `remote` says which one let the request in.
const routeRequest = (request, response, { remote = false } = {}) => {
  const url = new URL(request.url, "http://127.0.0.1");

  // Unauthenticated liveness probe for the launcher: no data, no paths.
  if (url.pathname === "/healthz" && !remote) {
    sendJson(response, 200, { app: "chatlens", version: packageInfo.version, instance });
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    handleApi(request, response, url, { remote }).catch(() => {
      if (!response.writableEnded) {
        sendError(response, 500, "Internal error");
      }
    });
    return;
  }

  if (request.method !== "GET") {
    sendError(response, 405, "Method not allowed");
    return;
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    serveIndex(response, { remote });
    return;
  }

  if (url.pathname === "/favicon.ico") {
    response.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "max-age=86400" });
    response.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#1565c0"/><text x="16" y="22" font-size="13" font-weight="bold" text-anchor="middle" fill="#fff" font-family="Arial">QQ</text></svg>');
    return;
  }

  if (/^\/[\w-]+\.(?:css|js|webmanifest)$/u.test(url.pathname)) {
    serveStaticFile(response, path.join(webDir, url.pathname.slice(1)));
    return;
  }

  if (/^\/icons\/[\w-]+\.png$/u.test(url.pathname)) {
    serveStaticFile(response, path.join(webDir, url.pathname.slice(1)));
    return;
  }

  if ((url.pathname.startsWith("/runs/") || url.pathname === "/knowledge-file" || url.pathname === "/picture" || url.pathname === "/picture-save") && isCrossSite(request)) {
    sendError(response, 403, "Forbidden");
    return;
  }

  if (url.pathname.startsWith("/runs/")) {
    serveRunsFile(response, url.pathname);
    return;
  }

  // Alongside /runs/ rather than behind the API token, because <img src> and
  // <video src> cannot send the x-cc-token header. Same protection as /runs/:
  // local Host only, cross-site requests refused (above), and the path is
  // resolved from a store-held md5 that must live under nt_data.
  if (url.pathname === "/knowledge-file") {
    serveKnowledgeImage(response, url.searchParams.get("hash"), {
      thumb: url.searchParams.get("thumb") === "1",
    });
    return;
  }

  if (url.pathname === "/picture") {
    pictureRoutes.servePicture(response, url).catch((error) => {
      console.error(`picture failed: ${error.message}`);
      if (!response.writableEnded) {
        sendError(response, 500, "Internal error");
      }
    });
    return;
  }

  if (url.pathname === "/picture-save") {
    // Saving to disk happens at the computer (see remote_policy.js).
    if (remote) {
      sendError(response, 403, "Forbidden");
      return;
    }
    pictureRoutes.servePictureDownload(response, url).catch((error) => {
      console.error(`picture download failed: ${error.message}`);
      if (!response.writableEnded) {
        sendError(response, 500, "Internal error");
      }
    });
    return;
  }

  sendError(response, 404, "Not found");
};

const handleRequest = (request, response) => {
  // A single synchronous throw here would take down the whole server process.
  try {
    applySecurityHeaders(response);

    if (!isLocalHost(request)) {
      sendError(response, 403, "Forbidden host");
      return;
    }

    routeRequest(request, response);
  } catch (error) {
    if (!response.writableEnded) {
      try {
        sendError(response, 500, "Internal error");
      } catch {
        response.destroy();
      }
    }
    console.error(`Request failed: ${error.message}`);
  }
};

const remoteDevices = createRemoteDevices({ filePath: path.join(state.toolRoot, "store", "remote-access.json") });
const remoteGateway = createRemoteGateway({
  devices: remoteDevices,
  routeRequest,
  applySecurityHeaders,
  sendJson,
  sendError,
  webDir,
  port: REMOTE_PORT,
});
const remoteAdmin = createRemoteAdmin({ devices: remoteDevices, gateway: remoteGateway, port: REMOTE_PORT });

let httpServer = null;

function shutdown() {
  background.stop();
  qqFillOps.shutdown();
  pictureKinds.stopClassifying();
  picturePass.stop();
  remoteGateway.stop();
  releaseServerLock(state.toolRoot);
  // Let the HTTP response flush before exiting.
  setTimeout(() => process.exit(0), 300).unref();
  httpServer?.close();
}

const listen = (port, attempt) => {
  const server = http.createServer(handleRequest);
  server.on("error", (error) => {
    if (error.code === "EADDRINUSE" && attempt < MAX_PORT_ATTEMPTS) {
      listen(port + 1, attempt + 1);
      return;
    }
    console.error(`Control center failed to start: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    httpServer = server;
    const url = `http://127.0.0.1:${port}/`;
    console.log(`ChatLens 控制台已启动: ${url}`);
    if (remoteDevices.getSettings().enabled) {
      remoteGateway.start();
    }
    try {
      picturePass.labelEarlyKept();
    } catch (error) {
      console.error(`labelling earlier kept originals failed: ${error.message}`);
    }
    // Reading the store from a cold disk took 6-7 s on the first gallery open
    // after a start (measured 2026-11-20): the read worker does that once now,
    // in the background, before anyone opens the page.
    setTimeout(() => {
      followKeptFolder();
      readWorker.call("gallery", "/api/gallery/facets", galleryOps.DEFAULT_VIEW_QUERY)
        .then(() => readWorker.call("gallery", "/api/gallery/facets", galleryOps.ALL_TIME_QUERY))
        .catch(() => {});
    }, GALLERY_WARM_UP_DELAY_MS).unref();
    background.start({
      url,
      afterTick: async (tick) => {
        await briefing.afterTick(tick);
        // Pictures after the refresh: its ingest is what adds new ones.
        picturePass.runPass({ reason: "tick" }).catch((error) => console.error(`picture pass failed: ${error.message}`));
        followKeptFolder();
        // A full refresh re-merges group briefs and rewrites their topics:
        // 值得知道的事 is made anew now (same switches and limits as when the
        // page asks), so it is ready before the page is opened.
        if (tick.ok && tick.syncOnly !== true) {
          try {
            briefThingsOps.getBriefThings();
          } catch (error) {
            console.error(`brief things check failed: ${error.message}`);
          }
        }
      },
    });
    desktop.removeLegacyScheduledTask()
      .then((removed) => {
        if (removed) {
          console.log("已移除旧版的 Windows 定时任务（后台刷新已取代它）。");
        }
      })
      .catch((error) => console.error(`legacy task cleanup failed: ${error.message}`));
    // First start: put the app in the Start menu / app launcher so it can be
    // reopened without finding the install folder.
    desktop.syncShortcutsAtBoot().catch((error) => console.error(`app shortcut failed: ${error.message}`));
    try {
      for (const name of desktop.removeObsoleteLaunchers()) {
        console.log(`已删除改名前的启动脚本 ${name}。`);
      }
    } catch (error) {
      console.error(`old start script cleanup failed: ${error.message}`);
    }
    const autostartFlag = process.argv.find((arg) => arg.startsWith("--autostart="));
    const autostart = autostartFlag === undefined ? null : parseAutostart(`run=${autostartFlag.slice("--autostart=".length)}`);
    if (!process.argv.includes("--no-open")) {
      platform.openUrl(withAutostart(url, autostart));
    }
  });
};

// server.log (the launcher points stdout and stderr at it) gets a Beijing time
// on every line, so a failure can be matched to the refresh or request behind it.
const stampConsole = () => {
  for (const method of ["log", "warn", "error"]) {
    const write = console[method].bind(console);
    console[method] = (...args) => write(`[${formatHkt(Math.floor(Date.now() / 1000))}]`, ...args);
  }
};
stampConsole();

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("exit", () => releaseServerLock(state.toolRoot));

// Is a console of THIS install already answering? (Distinguishes a live
// console from an unrelated process that reused the lock holder's pid.)
const probeOwnConsole = (port) =>
  new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path: "/healthz", timeout: 800 }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => {
        try {
          resolve(JSON.parse(body).instance === instance);
        } catch {
          resolve(false);
        }
      });
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(false));
  });

const ownConsoleRunning = async () => {
  for (let port = BASE_PORT; port < BASE_PORT + MAX_PORT_ATTEMPTS; port += 1) {
    if (await probeOwnConsole(port)) {
      return true;
    }
  }
  return false;
};

acquireServerLock(state.toolRoot, ownConsoleRunning)
  .then((acquired) => {
    if (!acquired) {
      console.log("这个安装的控制台已经在运行，本次不再重复启动。");
      process.exit(0);
    }
    // Brings the store's tables up to date before any read-only page query
    // (the gallery and the read worker never write, so never migrate).
    state.getStore();
    listen(BASE_PORT, 0);
  })
  .catch((error) => {
    console.error(`Control center failed to start: ${error.message}`);
    process.exit(1);
  });
