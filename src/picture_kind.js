"use strict";

// What kind of picture a file is: 作品 (illustration, AI picture, render),
// 截图, 照片 or 其他 (captioned memes, comic pages). A CLIP image model turns
// the thumbnail into a vector, which is compared with the vectors of a few
// label sentences (src/picture_kind_labels.json, made once with the matching
// text model, so only the image model is downloaded).
//
// Measured on 700 group pictures (2026-11-26): 147 of 150 AI pictures with
// generation parameters came out as artwork; screenshots were right about 57
// times in 60. It cannot tell a reaction sticker from an illustration (69 of
// 150 stickers came out as artwork): stickers are known from QQ's own flag.

const fs = require("node:fs");
const path = require("node:path");
const { decodeRgb } = require("./image_pixels");

const KINDS = ["artwork", "screenshot", "photo", "other"];
const SIZE = 224;
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];
const LOGIT_SCALE = 100;

const LABELS = JSON.parse(fs.readFileSync(path.join(__dirname, "picture_kind_labels.json"), "utf8")).labels;

// Catmull-Rom, the kernel PIL calls bicubic (the model was trained with it).
const cubic = (distance) => {
  const x = Math.abs(distance);
  if (x < 1) {
    return (1.5 * x - 2.5) * x * x + 1;
  }
  return x < 2 ? ((-0.5 * x + 2.5) * x - 4) * x + 2 : 0;
};

// For one axis: which source samples feed each target sample, and how much.
// Shrinking widens the kernel so every source pixel is counted.
const resampleWeights = (sourceSize, targetSize) => {
  const scale = sourceSize / targetSize;
  const support = 2 * Math.max(1, scale);
  const stretch = Math.max(1, scale);
  return Array.from({ length: targetSize }, (unused, target) => {
    const center = (target + 0.5) * scale;
    const first = Math.max(0, Math.floor(center - support));
    const last = Math.min(sourceSize - 1, Math.ceil(center + support));
    const weights = [];
    let total = 0;
    for (let source = first; source <= last; source += 1) {
      const weight = cubic((source + 0.5 - center) / stretch);
      weights.push(weight);
      total += weight;
    }
    return { first, weights: weights.map((weight) => weight / total) };
  });
};

// Shortest edge to 224, centre crop, normalise: a Float32Array in CHW order.
const preprocess = ({ width, height, rgb }) => {
  const scale = SIZE / Math.min(width, height);
  const scaledWidth = Math.max(SIZE, Math.round(width * scale));
  const scaledHeight = Math.max(SIZE, Math.round(height * scale));
  const left = Math.floor((scaledWidth - SIZE) / 2);
  const top = Math.floor((scaledHeight - SIZE) / 2);
  const columns = resampleWeights(width, scaledWidth).slice(left, left + SIZE);
  const rows = resampleWeights(height, scaledHeight).slice(top, top + SIZE);

  // Rows first (only the source rows the crop needs), then columns.
  const tensor = new Float32Array(3 * SIZE * SIZE);
  const line = new Float32Array(width * 3);
  for (let y = 0; y < SIZE; y += 1) {
    line.fill(0);
    const row = rows[y];
    for (let index = 0; index < row.weights.length; index += 1) {
      const weight = row.weights[index];
      const offset = (row.first + index) * width * 3;
      for (let x = 0; x < width * 3; x += 1) {
        line[x] += rgb[offset + x] * weight;
      }
    }
    for (let x = 0; x < SIZE; x += 1) {
      const column = columns[x];
      for (let channel = 0; channel < 3; channel += 1) {
        let value = 0;
        for (let index = 0; index < column.weights.length; index += 1) {
          value += line[(column.first + index) * 3 + channel] * column.weights[index];
        }
        const clamped = Math.min(255, Math.max(0, value)) / 255;
        tensor[channel * SIZE * SIZE + y * SIZE + x] = (clamped - MEAN[channel]) / STD[channel];
      }
    }
  }
  return tensor;
};

// Softmax over the label sentences, summed per kind.
const kindOfEmbedding = (embedding) => {
  let norm = 0;
  for (const value of embedding) {
    norm += value * value;
  }
  norm = Math.sqrt(norm) || 1;
  const logits = LABELS.map((label) => {
    let dot = 0;
    for (let index = 0; index < label.vector.length; index += 1) {
      dot += embedding[index] * label.vector[index];
    }
    return (LOGIT_SCALE * dot) / norm;
  });
  const top = Math.max(...logits);
  const weights = logits.map((logit) => Math.exp(logit - top));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const scores = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  LABELS.forEach((label, index) => {
    scores[label.kind] += weights[index] / total;
  });
  const kind = KINDS.reduce((best, candidate) => (scores[candidate] > scores[best] ? candidate : best), KINDS[0]);
  return { kind, confidence: scores[kind], scores };
};

// The runtime is not a dependency of the program: it is downloaded with the
// model into `runtimeDir` (see src/server/picture_kind_ops.js).
const loadRuntime = (runtimeDir) => require(path.join(runtimeDir, "node_modules", "onnxruntime-node"));

// Windows runs the model on the graphics card (DirectML ships inside the
// runtime). Elsewhere, and when that fails, the CPU with `cpuThreads` threads:
// a background job must not take the whole processor.
const openClassifier = async ({ runtimeDir, modelPath, cpuThreads = 2, forceCpu = false }) => {
  const ort = loadRuntime(runtimeDir);
  const options = { intraOpNumThreads: cpuThreads, interOpNumThreads: 1, graphOptimizationLevel: "all" };
  let session = null;
  let device = "cpu";
  if (process.platform === "win32" && !forceCpu) {
    try {
      session = await ort.InferenceSession.create(modelPath, { ...options, executionProviders: ["dml", "cpu"] });
      device = "gpu";
    } catch {
      session = null;
    }
  }
  if (session === null) {
    session = await ort.InferenceSession.create(modelPath, { ...options, executionProviders: ["cpu"] });
  }
  const inputName = session.inputNames[0];
  const outputName = session.outputNames.includes("image_embeds") ? "image_embeds" : session.outputNames[0];
  const halfFloat = session.inputMetadata?.[0]?.type === "float16";

  // tensors: preprocess() results. One answer per tensor, in order.
  const classify = async (tensors) => {
    if (tensors.length === 0) {
      return [];
    }
    const batch = new Float32Array(tensors.length * 3 * SIZE * SIZE);
    tensors.forEach((tensor, index) => batch.set(tensor, index * 3 * SIZE * SIZE));
    const dims = [tensors.length, 3, SIZE, SIZE];
    const input = halfFloat ? new ort.Tensor("float16", Float16Array.from(batch), dims) : new ort.Tensor("float32", batch, dims);
    const output = (await session.run({ [inputName]: input }))[outputName];
    const width = output.dims[output.dims.length - 1];
    return tensors.map((unused, index) => kindOfEmbedding(output.data.subarray(index * width, (index + 1) * width)));
  };

  return { device, classify, close: () => session.release() };
};

const classifyFileTensor = (filePath) => preprocess(decodeRgb(fs.readFileSync(filePath)));

module.exports = { KINDS, SIZE, preprocess, kindOfEmbedding, openClassifier, classifyFileTensor, resampleWeights };
