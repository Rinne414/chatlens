"use strict";

// One name for what people type in many ways, so that the table can be
// filtered by card and by model: 4070tis, 4070 ti super -> 4070 Ti Super.

const GPU_SUFFIX = { tis: "Ti Super", tisuper: "Ti Super", ti: "Ti", s: "Super", super: "Super", d: "D", m: "笔记本", laptop: "笔记本" };
const GPU = /(?<!\d)([1-5]0[5-9]0)\s*(ti\s*super|ti\s*s(?![a-z])|ti|super|laptop|s(?![a-z])|d(?![a-z])|m(?![a-z]))?/iu;
const CARD = /(?:rtx\s*)?(?:pro\s*)?(6000|5880|5000|4500|4000)\s*(?:pro|ada)?|(?<![a-z\d])([ahlvtbp]\d{2,3})(?!\d)|(arc\s*[ab]\d{3}|m[1-5](?:\s*(?:pro|max|ultra))?|(?:rx\s*)?[679][5-9]\d0\s*(?:xtx|xt|gre)?)/iu;

const gpuName = (typed) => {
  const text = String(typed ?? "").trim();
  const card = GPU.exec(text);
  if (card !== null) {
    const suffix = GPU_SUFFIX[(card[2] ?? "").toLowerCase().replace(/\s+/gu, "")];
    return suffix === undefined ? card[1] : `${card[1]} ${suffix}`;
  }
  const other = CARD.exec(text);
  return other === null ? text : (other[1] ?? other[2] ?? other[3]).toUpperCase();
};

// Checked in this order: "moss anima" does not exist, "anima 2.9b" does.
const MODELS = [
  [/anima|阿尼玛|阿玛尼|^anm$|^2\.9b?$/iu, "Anima"],
  [/moss/iu, "MOSS-Image"],
  [/krea|\bkr?2(?!\.|\d)/iu, "Krea 2"],
  [/klein|flu\S*2\s*4b/iu, "FLUX.2 Klein"],
  [/noob/iu, "NoobAI XL"],
  [/光辉|guanghui|illustr|\bill?\b/iu, "Illustrious XL"],
  [/sdxl|\bxl\b|^xl/iu, "SDXL"],
  [/z.?image|\bzit\b/iu, "Z-Image"],
  [/qwen|千问/iu, "Qwen-Image"],
  [/minimax|\bh3\b|海螺/iu, "MiniMax H3"],
  [/\bwan\b|万相/iu, "Wan"],
  [/flux/iu, "FLUX"],
  [/sd\s*1\.?5/iu, "SD 1.5"],
];

// "the base model" names no model.
const NO_NAME = /^(?:官|原|底|base)?模(?:型)?\s*(?:base)?\d*$|^base(?:模型?)?$/iu;

const modelName = (typed) => {
  const text = String(typed ?? "").trim().replace(NO_NAME, "");
  return MODELS.find(([pattern]) => pattern.test(text))?.[1] ?? text;
};

module.exports = { gpuName, modelName };
