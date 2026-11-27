"use strict";

// Downloads what the picture classifier (src/picture_kind.js) runs on, only
// when the user asks: the CLIP image model (176 MB) and the ONNX runtime for
// this computer (a 115 MB download, about 50 MB kept). Every file is checked
// against a hash written here before it is used; a mismatch is refused.

const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { extractTgz } = require("./tar_extract");

const RUNTIME_VERSION = "1.31.1";
const MODEL = {
  file: "vision_model_fp16.onnx",
  path: "Xenova/clip-vit-base-patch32/resolve/6b7c523703ae26e39be4b03774966f8571c7f523/onnx/vision_model_fp16.onnx",
  bytes: 176080659,
  hash: { algorithm: "sha256", encoding: "hex", value: "35c4e0fb0aeee527dcde1693520b214a34424a786babd530f35366bad5844efd" },
};
const PACKAGES = [
  {
    name: "onnxruntime-node",
    bytes: 115391311,
    hash: { algorithm: "sha512", encoding: "base64", value: "ijnSghbDHVWaQ2nDPmVccPlCHI8kH1Mx1aJ4a/qzRP16bBcVs4E3EqZQKZCkhWnbqN1tuQWxagimFtDpbPYYQw==" },
    // Only this computer's binaries out of the five platforms in the package.
    keep: (name) => name === "package.json" || name.startsWith("dist/") || name.startsWith(`bin/napi-v6/${process.platform}/${process.arch}/`),
  },
  {
    name: "onnxruntime-common",
    bytes: 72322,
    hash: { algorithm: "sha512", encoding: "base64", value: "F+nnYNiQtmNJ95V6R/isBJqiVpdANCrsMEg1OaF+Bkbl3GAtzWLR7Ng17Ld0QtYtYJyotOHPJzOQn1Y6PLZjpg==" },
    keep: (name) => name === "package.json" || name.startsWith("dist/cjs/"),
  },
];
const SOURCES = {
  official: { label: "官方（Hugging Face、npm）", model: "https://huggingface.co/", packages: "https://registry.npmjs.org/" },
  mirror: { label: "国内镜像（hf-mirror、npmmirror）", model: "https://hf-mirror.com/", packages: "https://registry.npmmirror.com/" },
};
const TOTAL_BYTES = MODEL.bytes + PACKAGES.reduce((total, item) => total + item.bytes, 0);
const MARKER = "installed.json";
const IDLE_TIMEOUT_MS = 60000;
const MAX_REDIRECTS = 5;
const SUPPORTED = new Set(["win32/x64", "win32/arm64", "linux/x64", "linux/arm64", "darwin/arm64"]);

const packageUrl = (source, item) => `${SOURCES[source].packages}${item.name}/-/${item.name}-${RUNTIME_VERSION}.tgz`;
const modelUrl = (source) => `${SOURCES[source].model}${MODEL.path}`;

const installDir = (storeDir) => path.join(storeDir, "models", "picture-kind");
const runtimeDir = (storeDir) => path.join(installDir(storeDir), "runtime");
const modelPath = (storeDir) => path.join(installDir(storeDir), MODEL.file);
const isSupported = () => SUPPORTED.has(`${process.platform}/${process.arch}`);

const readMarker = (storeDir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(installDir(storeDir), MARKER), "utf8"));
  } catch {
    return null;
  }
};

// Installed means the marker of a finished install is there and the model
// file still is (a half-finished download leaves no marker).
const isInstalled = (storeDir) => {
  const marker = readMarker(storeDir);
  return marker !== null && marker.runtime === RUNTIME_VERSION && marker.model === MODEL.hash.value && fs.existsSync(modelPath(storeDir));
};

const get = (url, redirectsLeft = MAX_REDIRECTS) =>
  new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "user-agent": "ChatLens (model download)" } }, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && typeof response.headers.location === "string") {
        response.resume();
        if (redirectsLeft <= 0) {
          reject(new Error("重定向次数过多"));
          return;
        }
        resolve(get(new URL(response.headers.location, url).toString(), redirectsLeft - 1));
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`服务器返回 HTTP ${status}`));
        return;
      }
      resolve(response);
    });
    request.setTimeout(IDLE_TIMEOUT_MS, () => request.destroy(new Error("连接超时")));
    request.on("error", reject);
  });

// Streams url into destination, hashing on the way. The file only gets its
// final name when the hash matches.
const downloadVerified = async (url, destination, hash, { onBytes = () => {}, isCancelled = () => false, fetchStream = get } = {}) => {
  const partial = `${destination}.part`;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const response = await fetchStream(url);
  const digest = crypto.createHash(hash.algorithm);
  const file = fs.createWriteStream(partial);
  // A failed write (disk full, folder gone) stops the download at the next
  // chunk instead of surfacing as an unhandled stream error.
  let writeError = null;
  file.on("error", (error) => {
    writeError = error;
  });
  try {
    for await (const chunk of response) {
      if (isCancelled()) {
        throw new Error("已取消");
      }
      if (writeError !== null) {
        throw writeError;
      }
      digest.update(chunk);
      if (!file.write(chunk)) {
        await new Promise((resolve) => {
          const done = () => {
            file.off("drain", done);
            file.off("error", done);
            resolve();
          };
          file.on("drain", done);
          file.on("error", done);
        });
      }
      onBytes(chunk.length);
    }
    await new Promise((resolve, reject) => file.end((error) => (error ? reject(error) : resolve())));
    if (digest.digest(hash.encoding) !== hash.value) {
      throw new Error("下载的文件和预期的不一样（校验没通过），没有使用");
    }
    fs.renameSync(partial, destination);
  } catch (error) {
    response.destroy?.();
    // Wait for the file to be let go before removing it.
    await new Promise((resolve) => {
      if (file.closed) {
        resolve();
      } else {
        file.once("close", resolve);
        file.destroy();
      }
    });
    fs.rmSync(partial, { force: true });
    throw error;
  }
};

// onProgress({ doneBytes, totalBytes, step }). Throws with a message for the
// user; whatever was downloaded so far is removed unless the install finished.
const install = async (storeDir, { source = "official", onProgress = () => {}, isCancelled = () => false, fetchStream = get } = {}) => {
  if (!isSupported()) {
    throw new Error(`这台电脑（${process.platform} ${process.arch}）没有可用的运行库`);
  }
  if (SOURCES[source] === undefined) {
    throw new Error("下载来源不对");
  }
  const dir = installDir(storeDir);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  let doneBytes = 0;
  const track = (step) => (bytes) => {
    doneBytes += bytes;
    onProgress({ doneBytes, totalBytes: TOTAL_BYTES, step });
  };
  try {
    for (const item of PACKAGES) {
      const archive = path.join(dir, `${item.name}.tgz`);
      await downloadVerified(packageUrl(source, item), archive, item.hash, { onBytes: track("runtime"), isCancelled, fetchStream });
      const strip = (name) => (name.startsWith("package/") ? name.slice("package/".length) : null);
      await extractTgz(archive, path.join(runtimeDir(storeDir), "node_modules", item.name), (name) => {
        const inner = strip(name);
        return inner !== null && item.keep(inner) ? inner : null;
      });
      fs.rmSync(archive, { force: true });
    }
    await downloadVerified(modelUrl(source), modelPath(storeDir), MODEL.hash, { onBytes: track("model"), isCancelled, fetchStream });
    fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ runtime: RUNTIME_VERSION, model: MODEL.hash.value, source, installedAt: Math.floor(Date.now() / 1000) }));
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
};

const remove = (storeDir) => fs.rmSync(installDir(storeDir), { recursive: true, force: true });

const sizeOnDisk = (dir) => {
  let total = 0;
  for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? sizeOnDisk(full) : fs.statSync(full).size;
  }
  return total;
};

module.exports = {
  SOURCES, TOTAL_BYTES, MODEL, PACKAGES, RUNTIME_VERSION,
  installDir, runtimeDir, modelPath, isSupported, isInstalled, readMarker, install, remove, sizeOnDisk, downloadVerified, packageUrl, modelUrl,
};
