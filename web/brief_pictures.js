"use strict";

/* ---------- 简报 → 好图 / 全部图片 ----------
   「好图」 are the AI pictures people asked about; 「全部图片」 is every group
   picture posted since the briefing window began (from the picture store,
   like 画廊), a page at a time. Both can be multi-selected and their originals
   saved to the same folder 画廊 uses. */

const BRIEF_PICTURE_PAGE = 60;
const BRIEF_PICTURE_OWNER = "brief";

const briefPictures = {
  tab: "good",
  windowKey: "",
  items: [],
  total: null,
  loading: false,
  error: null,
  selecting: false,
  selected: new Set(),
  saveTarget: null,
  // 全部图片 → 只看 AI 图
  aiOnly: false,
  // 好图 → which kind is shown, once the picture classifier has sorted some.
  goodKind: "artwork",
  // 「不是好图」: what the last press hid (for 撤销), and the opened list.
  lastHidden: [],
  hiddenList: null,
  hideError: null,
};

const briefPictureWindow = (data) => ({ fromUnix: data.windowStart, toUnix: data.now + 60 });

const loadBriefPictures = async (data, { append = false } = {}) => {
  const range = briefPictureWindow(data);
  const key = `${range.fromUnix}|${briefPictures.aiOnly ? "ai" : "all"}`;
  if (!append && briefPictures.windowKey === key && briefPictures.total !== null) {
    return;
  }
  briefPictures.loading = true;
  briefPictures.windowKey = key;
  renderBriefView();
  const params = new URLSearchParams({
    kind: "images", ai: briefPictures.aiOnly ? "1" : "0", groupId: "", sender: "", sort: "recent",
    fromUnix: String(range.fromUnix), toUnix: String(range.toUnix),
    limit: String(BRIEF_PICTURE_PAGE), offset: String(append ? briefPictures.items.length : 0),
  });
  try {
    const page = await api(`/api/gallery?${params.toString()}`);
    const previous = append ? briefPictures.items : [];
    const seen = new Set(previous.map((item) => item.md5));
    briefPictures.items = [...previous, ...page.items.filter((item) => !seen.has(item.md5))];
    briefPictures.total = page.total;
    briefPictures.error = null;
  } catch (error) {
    briefPictures.error = error.message;
  }
  briefPictures.loading = false;
  renderBriefView();
};

const loadBriefSaveTarget = async () => {
  if (briefPictures.saveTarget !== null) {
    return;
  }
  try {
    briefPictures.saveTarget = await api("/api/pictures/save-dir");
    renderBriefView();
  } catch {
    briefPictures.saveTarget = null;
  }
};

const toggleBriefPicture = (md5) => {
  const next = new Set(briefPictures.selected);
  if (next.has(md5)) {
    next.delete(md5);
  } else {
    next.add(md5);
  }
  briefPictures.selected = next;
  renderBriefView();
};

// 画廊's copy could not be shown (cleaned up and no longer on the server):
// QQ's own cache file is tried once.
const briefQqFileFallback = (md5) => (event) => {
  const image = event.target;
  if (image.dataset.fallback !== "1") {
    image.dataset.fallback = "1";
    image.src = knowledgeThumbUrl(md5);
  }
};

const briefPictureTile = ({ md5, src, title, badge, onOpen, onError = null }) => {
  const picked = briefPictures.selected.has(md5);
  return el("button", {
    class: `brief-image ${picked ? "picked" : ""}`,
    title,
    "aria-pressed": briefPictures.selecting ? String(picked) : null,
    onclick: () => (briefPictures.selecting ? toggleBriefPicture(md5) : onOpen()),
  },
  el("img", { src, alt: "", loading: "lazy", decoding: "async", onerror: onError }),
  briefPictures.selecting ? el("span", { class: `brief-image-check ${picked ? "on" : ""}` }, picked ? "✓" : "") : null,
  badge ? el("span", { class: "brief-image-badge" }, badge) : null);
};

// Why a picture is in 好图, strongest reason first. 「kko」「原图」 ask to see
// the picture, not for its prompt.
const briefGoodReasons = (image) => [
  image.promptAsks > 0 ? `${image.promptAsks} 人求咒语` : null,
  image.asks - image.promptAsks > 0 ? `${image.asks - image.promptAsks} 人要原图` : null,
  image.repliers > 0 ? `${image.repliers} 人回复` : null,
  image.posters > 1 ? `${image.posters} 人发过` : null,
].filter(Boolean);

const briefOpenGoodPicture = (image) =>
  (image.inLibrary ? briefOpenImage(image) : briefOpenChatAt(image.groupId, image.groupName, image.sentAt, image.rowId));

const briefHideGoodPictures = async (md5s, hidden) => {
  try {
    const result = await api("/api/briefing/good-pictures/hidden", { method: "POST", body: JSON.stringify({ md5s, hidden }) });
    briefPictures.hideError = null;
    briefPictures.lastHidden = hidden ? md5s : [];
    briefPictures.hiddenList = briefPictures.hiddenList === null ? null : result.hidden;
    briefPictures.selected = new Set();
    await loadBriefing({ fresh: true });
  } catch (error) {
    briefPictures.hideError = error.message;
  }
  renderBriefView();
};

const briefToggleHiddenList = async () => {
  if (briefPictures.hiddenList !== null) {
    briefPictures.hiddenList = null;
  } else {
    try {
      briefPictures.hiddenList = (await api("/api/briefing/good-pictures/hidden")).hidden;
      briefPictures.hideError = null;
    } catch (error) {
      briefPictures.hideError = error.message;
    }
  }
  renderBriefView();
};

// What was marked 「不是好图」: said right after the press with a way back,
// and reachable later from the count.
const briefHiddenLine = (data) => {
  const just = briefPictures.lastHidden;
  const list = briefPictures.hiddenList;
  if (just.length === 0 && data.hiddenImages === 0 && list === null && briefPictures.hideError === null) {
    return null;
  }
  return el("div", { class: "brief-hidden" },
    briefPictures.hideError === null ? null : el("div", { class: "notice risk" }, `没改成：${briefPictures.hideError}`),
    el("p", { class: "brief-hidden-line" },
      just.length === 0 ? null : el("span", {}, `${briefNumber(just.length)} 张不再算好图。`),
      just.length === 0 ? null : el("button", { class: "btn small", type: "button", onclick: () => briefHideGoodPictures(just, false) }, "撤销"),
      data.hiddenImages > 0 || list !== null
        ? el("button", { class: "btn small ghost", type: "button", onclick: briefToggleHiddenList },
            list === null ? `标过「不是好图」的 ${briefNumber(data.hiddenImages)} 张` : "收起")
        : null),
    list === null ? null : (list.length === 0
      ? el("p", { class: "brief-empty-line" }, "没有标过「不是好图」的图。")
      : el("div", { class: "brief-images brief-hidden-images" }, list.map((item) => el("div", { class: "brief-hidden-item" },
          el("img", { src: pictureUrl(item.md5, "thumb"), alt: "", loading: "lazy", decoding: "async" }),
          el("button", { class: "btn small", type: "button", onclick: () => briefHideGoodPictures([item.md5], false) }, "放回来"))))));
};

// 好图 by kind. Until the classifier is downloaded no picture has a kind and
// everything is listed. A picture it has not looked at yet (or cannot read:
// GIF, WebP) stays with 作品 rather than disappearing.
const briefGoodHasKinds = (data) => data.images.some((image) => image.kind);
const briefGoodKindOf = (image) => image.kind || "artwork";
const briefGoodShown = (data) =>
  (!briefGoodHasKinds(data) || briefPictures.goodKind === "all"
    ? data.images
    : data.images.filter((image) => briefGoodKindOf(image) === briefPictures.goodKind));

const briefGoodKindFilter = (data) => {
  if (!briefGoodHasKinds(data)) {
    return null;
  }
  const count = (kind) => data.images.filter((image) => briefGoodKindOf(image) === kind).length;
  const chip = (kind, label, total) => el("button", {
    class: `chip ${briefPictures.goodKind === kind ? "on" : ""}`,
    type: "button",
    "aria-pressed": String(briefPictures.goodKind === kind),
    onclick: () => {
      briefPictures.goodKind = kind;
      briefPictures.selected = new Set();
      briefState.imagesShown = undefined;
      renderBriefView();
    },
  }, `${label} ${briefNumber(total)}`);
  return el("div", { class: "brief-picture-filter", role: "group", "aria-label": "图片种类" },
    Object.entries(PICTURE_KIND_NAMES).filter(([kind]) => kind === "artwork" || count(kind) > 0).map(([kind, name]) => chip(kind, name, count(kind))),
    chip("all", "全部", data.images.length));
};

const briefGoodGrid = (data) => {
  if (data.images.length === 0) {
    return [
      el("p", { class: "brief-empty-line brief-good-empty" },
        "这段时间没有人求咒语、要原图、回复或转发的图。",
        el("button", { class: "btn small", type: "button", onclick: () => { briefPictures.tab = "all"; loadBriefPictures(data); renderBriefView(); } }, "看全部图片")),
      briefHiddenLine(data),
    ];
  }
  const images = briefGoodShown(data);
  const shownCount = briefState.imagesShown ?? BRIEF_IMAGE_PREVIEW;
  const rest = images.length - shownCount;
  return [
    briefGoodKindFilter(data),
    images.length === 0 ? el("p", { class: "brief-empty-line" }, `这段时间有人回应的图里没有${PICTURE_KIND_NAMES[briefPictures.goodKind]}。`) : null,
    el("div", { class: "brief-images" }, images.slice(0, shownCount).map((image) => {
      const reasons = briefGoodReasons(image);
      return briefPictureTile({
        md5: image.hash,
        src: pictureUrl(image.hash, "thumb"),
        onError: image.hasFile ? briefQqFileFallback(image.hash) : null,
        title: [`${image.groupName} · ${image.speaker}`, reasons.join("，"), image.hasPrompt ? "有咒语" : ""].filter(Boolean).join("\n"),
        badge: reasons.slice(0, 2).join(" · "),
        onOpen: () => briefOpenGoodPicture(image),
      });
    })),
    rest > 0
      ? el("button", {
          class: "btn small ghost brief-more",
          onclick: () => {
            briefState.imagesShown = shownCount + BRIEF_IMAGE_MORE;
            renderBriefView();
          },
        }, `再看 ${Math.min(rest, BRIEF_IMAGE_MORE)} 张（还有 ${briefNumber(rest)} 张）`)
      : null,
    briefHiddenLine(data),
  ];
};

const briefAllFilter = (data) => {
  const choose = (aiOnly) => {
    if (briefPictures.aiOnly !== aiOnly) {
      briefPictures.aiOnly = aiOnly;
      briefPictures.selected = new Set();
      loadBriefPictures(data);
    }
  };
  const chip = (aiOnly, label) => el("button", { class: `chip ${briefPictures.aiOnly === aiOnly ? "on" : ""}`, type: "button", onclick: () => choose(aiOnly) }, label);
  return el("div", { class: "brief-picture-filter" }, chip(false, "所有图"), chip(true, "只看 AI 图"));
};

const briefAllGrid = (data) => {
  if (briefPictures.error !== null) {
    return [el("div", { class: "notice risk" }, `读取图片失败：${briefPictures.error}`)];
  }
  if (briefPictures.total === null) {
    return [el("p", { class: "brief-empty-line" }, "正在读取…")];
  }
  if (briefPictures.items.length === 0) {
    return [briefAllFilter(data), el("p", { class: "brief-empty-line" }, briefPictures.aiOnly ? "这段时间没有带生成参数的 AI 图。" : "这段时间群里还没有图片。")];
  }
  const rest = briefPictures.total - briefPictures.items.length;
  return [
    briefAllFilter(data),
    el("div", { class: "brief-images" }, briefPictures.items.map((item) => {
      const shown = item.shown ?? item.origin;
      return briefPictureTile({
        md5: item.md5,
        src: pictureUrl(item.md5, "thumb"),
        title: shown === null ? "" : `${shown.groupName || shown.groupId} · ${shown.speaker} · ${unixToHkt(shown.sentAt).slice(11, 16)}`,
        badge: item.ai ? "AI" : null,
        onOpen: () => (shown === null ? null : briefOpenChatAt(shown.groupId, shown.groupName, shown.sentAt, shown.rowId)),
      });
    })),
    rest > 0
      ? el("button", {
          class: "btn small ghost brief-more",
          disabled: briefPictures.loading,
          onclick: () => loadBriefPictures(data, { append: true }),
        }, briefPictures.loading ? "正在加载…" : `再看 ${Math.min(rest, BRIEF_PICTURE_PAGE)} 张（还有 ${briefNumber(rest)} 张）`)
      : null,
  ];
};

const briefPictureSelectionBar = (data) => {
  const count = briefPictures.selected.size;
  const loaded = briefPictures.tab === "good" ? briefGoodShown(data).map((image) => image.hash) : briefPictures.items.map((item) => item.md5);
  const target = briefPictures.saveTarget;
  return el("div", { class: "brief-picture-selection" },
    el("strong", {}, `已选 ${briefNumber(count)} 张`),
    el("button", { class: "btn small", type: "button", onclick: () => { briefPictures.selected = new Set([...briefPictures.selected, ...loaded]); renderBriefView(); } },
      `全选这里的 ${briefNumber(loaded.length)} 张`),
    count === 0 ? null : el("button", { class: "btn small", type: "button", onclick: () => { briefPictures.selected = new Set(); renderBriefView(); } }, "清空"),
    el("button", {
      class: "btn small primary",
      type: "button",
      disabled: count === 0 || pictureExport.running,
      onclick: () => runPictureExport([...briefPictures.selected], BRIEF_PICTURE_OWNER),
    }, `另存到文件夹（${briefNumber(count)}）`),
    briefPictures.tab !== "good" ? null : el("button", {
      class: "btn small",
      type: "button",
      disabled: count === 0,
      title: "以后不再放进好图；画廊和全部图片里还在，可以撤销",
      onclick: () => briefHideGoodPictures([...briefPictures.selected], true),
    }, `不是好图（${briefNumber(count)}）`),
    target === null ? null : el("span", { class: "brief-meta" }, "另存到：", el("code", {}, target.saveDir ?? `${target.fallbackRoot} 下新建的文件夹`), linked("（在「画廊 → 多选」可以改）")),
    pictureExportStatus(BRIEF_PICTURE_OWNER));
};

// Replaces the old 好图 section: tabs, the grid, multi-select.
const briefImages = (data) => {
  if (data.images.length === 0 && briefPictures.tab === "good" && (briefPictures.total ?? 0) === 0 && data.totals.mediaMessages === 0) {
    return null;
  }
  const tab = (value, label, count) => el("button", {
    class: `chip ${briefPictures.tab === value ? "on" : ""}`,
    type: "button",
    onclick: () => {
      briefPictures.tab = value;
      if (value === "all") {
        loadBriefPictures(data);
      }
      renderBriefView();
    },
  }, count === null ? label : `${label} ${briefNumber(count)}`);
  return el("section", { class: "brief-section" },
    el("h3", { class: "brief-section-title" },
      "图片",
      el("span", { class: "brief-picture-tabs" },
        tab("good", "好图", briefGoodShown(data).length),
        tab("all", "全部图片", briefPictures.total)),
      el("span", { class: "brief-sub" }, briefPictures.tab === "good" ? "有人求咒语、要原图、回复或转发的图" : "这段时间群里发的所有图，新的在前"),
      el("span", { class: "brief-picture-actions" },
        el("button", {
          class: briefPictures.selecting ? "btn small active desktop-action" : "btn small primary desktop-action",
          type: "button",
          title: briefPictures.selecting ? "退出多选，已选的会清空" : "选几张图，一起把原图另存到文件夹",
          onclick: () => {
            briefPictures.selecting = !briefPictures.selecting;
            // The same as 画廊: leaving clears what was picked.
            if (!briefPictures.selecting) {
              briefPictures.selected = new Set();
            }
            loadBriefSaveTarget();
            renderBriefView();
          },
        }, briefPictures.selecting ? "退出多选" : "多选"),
        el("button", {
          class: "btn small",
          type: "button",
          title: "在画廊里看这段时间的全部图片",
          onclick: () => openGalleryRange({ groupId: "", ...briefPictureWindow(data) }),
        }, "在画廊中打开"))),
    briefPictures.selecting ? briefPictureSelectionBar(data) : null,
    briefPictures.tab === "good" ? briefGoodGrid(data) : briefAllGrid(data));
};
