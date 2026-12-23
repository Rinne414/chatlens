"use strict";

// Many modules run only in a process or a thread of their own, against the
// real store, so no test runs them whole. A name that the module it is taken
// from does not have would only show in a user's hands; this finds it here.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const SRC = path.join(__dirname, "..", "src");
const files = fs.readdirSync(SRC, { recursive: true }).map(String).filter((name) => name.endsWith(".js"));
// Starting these would run the program; only what they take from others is read.
const usesOf = (text, name) => [...new Set([...text.matchAll(new RegExp(`(?<![\\w.$])${name}\\.([A-Za-z_]\\w*)`, "gu"))].map((match) => match[1]))];

test("every <module>.<name> used in src exists in that module", () => {
  const missing = files.flatMap((file) => {
    const text = fs.readFileSync(path.join(SRC, file), "utf8").replace(/^\s*\/\/.*$/gmu, "").replace(/"[^"\n]*"/gu, (word) => (word.startsWith("\".") ? word : "\"\""));
    return [...text.matchAll(/^const (\w+) = require\("(\.[^"]+)"\);/gmu)].flatMap(([, name, target]) => {
      const module = require(path.resolve(SRC, path.dirname(file), target));
      return usesOf(text, name).filter((key) => !(key in Object(module))).map((key) => `${file}: ${name}.${key}`);
    });
  });
  assert.deepEqual(missing, []);
});
