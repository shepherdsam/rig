#!/usr/bin/env node
// Merge per-model omlx-settings.json files from ~/.omlx/models/<model id>/ into
// ~/.omlx/model_settings.json, which is where oMLX reads them. oMLX ignores a
// settings file inside the model dir, but model repos ship one next to the
// weights. Run this while oMLX is stopped, before start.
//
// Applied once per source file content: the hash of each omlx-settings.json goes
// to ~/.ollama/omlx-settings-applied.json, so later edits made through the oMLX
// admin UI survive the next start. Delete the entry (or the whole file) to reapply.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OMLX_DIR = join(homedir(), ".omlx");
const MODELS_DIR = join(OMLX_DIR, "models");
const SETTINGS_FILE = join(OMLX_DIR, "model_settings.json");
const STATE_FILE = join(homedir(), ".ollama", "omlx-settings-applied.json");

/** Parsed JSON, or `undefined` when the file is absent. Throws on unreadable or invalid JSON. */
function readJson(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return undefined;
    throw err;
  }
  return JSON.parse(raw);
}

function writeJson(path, value) {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Expand a leading `~` in string values. */
function expandTilde(value) {
  if (typeof value !== "string") return value;
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function main() {
  if (!existsSync(MODELS_DIR)) return;
  // A corrupt model_settings.json is never replaced: overwriting it would drop
  // every other model's settings. The applied-hash cache is disposable, so a
  // corrupt one is reset with a warning.
  let settings;
  try {
    settings = readJson(SETTINGS_FILE) ?? { version: 4, models: {} };
  } catch (err) {
    console.error(`omlx-settings: ${SETTINGS_FILE} is not valid JSON (${err.message}); leaving it alone`);
    process.exit(1);
  }
  if (!settings.models || typeof settings.models !== "object" || Array.isArray(settings.models)) {
    settings.models = {};
  }
  let applied = {};
  try {
    applied = readJson(STATE_FILE) ?? {};
  } catch {
    console.error(`omlx-settings: ${STATE_FILE} is not valid JSON; starting a fresh applied list`);
  }
  let settingsChanged = false;
  let stateChanged = false;

  for (const id of readdirSync(MODELS_DIR, { withFileTypes: true })) {
    if (!id.isDirectory()) continue;
    const sourcePath = join(MODELS_DIR, id.name, "omlx-settings.json");
    if (!existsSync(sourcePath)) continue;
    let raw;
    try {
      raw = readFileSync(sourcePath, "utf8");
    } catch {
      continue;
    }
    const hash = createHash("sha256").update(raw).digest("hex");
    if (applied[id.name] === hash) continue;

    let incoming;
    try {
      incoming = JSON.parse(raw);
    } catch (err) {
      console.error(`omlx-settings: ${sourcePath} is not valid JSON: ${err.message}`);
      continue;
    }
    if (incoming === null || typeof incoming !== "object" || Array.isArray(incoming)) continue;

    for (const [key, value] of Object.entries(incoming)) {
      incoming[key] = expandTilde(value);
    }
    if (typeof incoming.dflash_draft_model === "string") {
      const draftPath = incoming.dflash_draft_model;
      if ((draftPath.startsWith("/") || draftPath.startsWith(".")) && !existsSync(draftPath)) {
        console.error(
          `omlx-settings: ${id.name}: dflash_draft_model ${draftPath} does not exist; leaving DFlash off`,
        );
        incoming.dflash_draft_model = null;
        incoming.dflash_enabled = false;
      }
    }

    // oMLX filters unknown keys and fills missing defaults in its own from_dict.
    settings.models[id.name] = { ...(settings.models[id.name] ?? {}), ...incoming };
    applied[id.name] = hash;
    settingsChanged = true;
    stateChanged = true;
    console.log(`omlx-settings: applied ${sourcePath} to ${id.name}`);
  }

  if (settingsChanged) {
    writeJson(SETTINGS_FILE, settings);
  }
  // Recorded only after the settings landed, so a failed write retries next start.
  if (stateChanged) {
    mkdirSync(join(homedir(), ".ollama"), { recursive: true });
    writeJson(STATE_FILE, applied);
  }
}

main();
