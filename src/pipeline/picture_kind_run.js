"use strict";

// Classifies pictures the picture classifier has not looked at yet. Run by
// each refresh for a share of its time, and on its own right after the model
// is downloaded:  node src/pipeline/picture_kind_run.js <seconds>
// Prints  kindResult=<json>  on the last line.

const path = require("node:path");
const common = require("./common");
const messageStore = require("../message_store");
const install = require("../picture_kind_install");
const kindStore = require("../picture_kind_store");
const { openClassifier } = require("../picture_kind");

const LIMIT_PER_RUN = 50000;

// Nothing happens (and nothing is loaded) unless the model was downloaded.
const classifyPictures = async ({ seconds, now = Math.floor(Date.now() / 1000), storeDbPath = common.storeDbPath }) => {
  const storeDir = path.dirname(storeDbPath);
  if (!install.isInstalled(storeDir)) {
    return { skipped: "not-installed" };
  }
  const db = messageStore.openStore(storeDbPath);
  let classifier = null;
  try {
    if (kindStore.ensureKindSchema(db) && kindStore.pendingCount(db) === 0) {
      return { classified: 0, left: 0 };
    }
    classifier = await openClassifier({ runtimeDir: install.runtimeDir(storeDir), modelPath: install.modelPath(storeDir) });
    const until = Date.now() + seconds * 1000;
    const outcome = await kindStore.classifyPending(db, storeDir, classifier, { limit: LIMIT_PER_RUN, deadline: () => Date.now() >= until, nowUnix: now });
    return { ...outcome, device: classifier.device };
  } finally {
    await classifier?.close();
    db.close();
  }
};

module.exports = { classifyPictures };

if (require.main === module) {
  const seconds = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 60;
  classifyPictures({ seconds })
    .then((result) => {
      process.stdout.write(`kindResult=${JSON.stringify(result)}\n`);
    })
    .catch((error) => {
      process.stdout.write(`kindResult=${JSON.stringify({ failed: true, message: error.message })}\n`);
      process.exitCode = 1;
    });
}
