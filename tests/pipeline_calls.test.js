"use strict";

// The pipeline scripts run as their own processes against the real store, so
// no test runs them whole. A call to something src/pipeline/common.js does not
// have would only show in a user's refresh; this finds it here.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const common = require("../src/pipeline/common");

const DIR = path.join(__dirname, "..", "src", "pipeline");

test("every common.<name> a pipeline script uses exists", () => {
  const missing = fs.readdirSync(DIR).filter((name) => name.endsWith(".js")).flatMap((name) => {
    const used = [...fs.readFileSync(path.join(DIR, name), "utf8").matchAll(/\bcommon\.([A-Za-z_]\w*)/gu)].map((match) => match[1]);
    return [...new Set(used)].filter((key) => common[key] === undefined && key !== "js").map((key) => `${name}: common.${key}`);
  });
  assert.deepEqual(missing, []);
});
