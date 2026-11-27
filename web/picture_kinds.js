"use strict";

/* ---------- 图片分类: the downloadable picture classifier ----------
   设置 has the card (download, progress, remove). 简报 → 好图 uses the kinds
   it gives to show only 作品 by default (see brief_pictures.js). */

const PICTURE_KIND_NAMES = { artwork: "作品", screenshot: "截图", photo: "照片", other: "其他" };
const PICTURE_KIND_POLL_MS = 1500;

const pictureKinds = { status: null, error: null, busy: false, source: "official", timer: null };

const pictureKindsActive = () => pictureKinds.status?.job?.running === true || pictureKinds.status?.classifying === true;

const schedulePictureKindsPoll = () => {
  if (pictureKinds.timer !== null) {
    clearTimeout(pictureKinds.timer);
    pictureKinds.timer = null;
  }
  if (app.view === "settings" && pictureKindsActive()) {
    pictureKinds.timer = setTimeout(async () => {
      pictureKinds.timer = null;
      await loadPictureKinds();
      if (app.view === "settings") {
        renderSettingsView();
      }
    }, PICTURE_KIND_POLL_MS);
  }
};

const loadPictureKinds = async () => {
  try {
    pictureKinds.status = await api("/api/picture-kinds");
    pictureKinds.error = null;
  } catch (error) {
    pictureKinds.error = error.message;
  }
  schedulePictureKindsPoll();
};

const pictureKindsAction = async (action, body = {}) => {
  pictureKinds.busy = true;
  renderSettingsView();
  try {
    pictureKinds.status = await api(`/api/picture-kinds/${action}`, { method: "POST", body: JSON.stringify(body) });
    pictureKinds.error = null;
  } catch (error) {
    pictureKinds.error = error.message;
  }
  pictureKinds.busy = false;
  schedulePictureKindsPoll();
  renderSettingsView();
};

const removePictureKindModel = async () => {
  if (await confirmInPage("删除图片分类模型？\n\n已经分好类的图保留原来的分类，新图不再分类。之后可以再下载。", { confirmLabel: "删除模型", danger: true })) {
    await pictureKindsAction("remove");
  }
};

const pictureKindCountsText = (counts) => {
  const parts = Object.entries(PICTURE_KIND_NAMES)
    .filter(([kind]) => (counts.byKind?.[kind] ?? 0) > 0)
    .map(([kind, name]) => `${name} ${briefNumber(counts.byKind[kind])}`);
  return parts.length === 0 ? "" : `（${parts.join(" · ")}）`;
};

const pictureKindProgress = (status) => {
  const counts = status.counts ?? {};
  const left = counts.left ?? 0;
  let rest = "";
  if (left > 0) {
    rest = status.classifying ? `，还有 ${briefNumber(left)} 张，正在分类。` : `，还有 ${briefNumber(left)} 张，每次刷新之后接着分。`;
  } else {
    rest = "。";
  }
  return `已分类 ${briefNumber(counts.classified ?? 0)} 张${pictureKindCountsText(counts)}${rest}`;
};

const renderPictureKindsCard = () => {
  const status = pictureKinds.status;
  const title = el("h2", { id: "settings-picture-kinds" }, "图片分类");
  if (status === null) {
    return el("div", { class: "card", "data-testid": "picture-kinds-card" }, title,
      pictureKinds.error === null ? el("p", { class: "card-sub" }, "正在读取…") : el("div", { class: "notice risk" }, `读取失败：${pictureKinds.error}`));
  }
  const note = explainNote(
    el("p", { class: "card-sub" }, "模型在这台电脑上跑，图片不会发到网上；下载时只连你选的那个来源。有显卡时用显卡。"),
    el("p", { class: "card-sub" }, "表情包不靠它分，用的是 QQ 自己的表情标记。GIF 和 WebP 图不分类。"));
  const error = pictureKinds.error === null ? null : el("div", { class: "notice risk" }, pictureKinds.error);
  if (!status.supported) {
    return el("div", { class: "card", "data-testid": "picture-kinds-card" }, title,
      el("p", { class: "card-sub" }, "这台电脑的系统没有可用的运行库，用不了图片分类。"));
  }
  if (status.job.running) {
    const stepName = status.job.step === "model" ? "模型" : "运行库";
    return el("div", { class: "card", "data-testid": "picture-kinds-card" }, title,
      el("p", { class: "card-sub" }, `正在下载${stepName}：${formatByteSize(status.job.doneBytes)} / ${formatByteSize(status.job.totalBytes)}`),
      el("progress", { class: "kind-progress", max: String(status.job.totalBytes), value: String(status.job.doneBytes) }),
      el("div", { class: "look-row" },
        el("button", { class: "btn small", type: "button", disabled: pictureKinds.busy, onclick: () => pictureKindsAction("cancel") }, "取消下载")),
      error);
  }
  if (status.installed) {
    return el("div", { class: "card", "data-testid": "picture-kinds-card" }, title,
      el("p", { class: "card-sub" }, `已下载，占 ${formatByteSize(status.diskBytes)}。${pictureKindProgress(status)}`),
      status.lastRun?.failed === true ? el("div", { class: "notice warn" }, "上一次分类没有跑完，下次刷新会再试。") : null,
      note,
      el("div", { class: "look-row" },
        el("button", { class: "btn small", type: "button", disabled: pictureKinds.busy, onclick: removePictureKindModel }, "删除模型")),
      error);
  }
  return el("div", { class: "card", "data-testid": "picture-kinds-card" }, title,
    el("p", { class: "card-sub" }, "把群里的图分成作品、截图、照片，简报的好图就可以只看作品。"),
    status.job.error === null ? null : el("div", { class: "notice risk" }, `没下载成：${status.job.error}`),
    (status.counts?.classified ?? 0) > 0 ? el("p", { class: "card-sub" }, `模型已删除。${pictureKindProgress({ ...status, counts: { ...status.counts, left: 0 } })}`) : null,
    note,
    el("div", { class: "look-row" },
      el("span", { class: "look-label" }, "下载来源"),
      el("div", { class: "chips", role: "group", "aria-label": "下载来源" },
        status.sources.map((source) => el("button", {
          class: `chip ${pictureKinds.source === source.id ? "on" : ""}`,
          type: "button",
          "aria-pressed": String(pictureKinds.source === source.id),
          onclick: () => { pictureKinds.source = source.id; renderSettingsView(); },
        }, source.label))),
      el("button", {
        class: "btn small primary",
        type: "button",
        disabled: pictureKinds.busy,
        onclick: () => pictureKindsAction("install", { source: pictureKinds.source }),
      }, `下载（约 ${formatByteSize(status.downloadBytes)}）`)),
    error);
};
