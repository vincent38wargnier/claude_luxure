/** Codex model picker: the list comes from `codex app-server` model/list per
 * account, is reduced to the two Astra choices (6.0 + newest), and must load
 * for a conversation restored by Reload Window (which never passes through
 * handleSwitchAccount) without a spawn per sendState.
 * Runs the real ChatViewProvider.buildStateFor; only the codex spawn is stubbed.
 * Run: node --test scripts/test-codex-model-picker.mjs */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const dir = await mkdtemp(join(tmpdir(), "luxure-model-picker-test-"));
after(() => rm(dir, { recursive: true, force: true }));
await build({
  stdin: {
    contents:
      'export { ChatViewProvider } from "./src/webview/ChatViewProvider";' +
      'export { codexPickerOptions } from "./src/utils/codexModelChoices";',
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  outfile: join(dir, "test.cjs"), bundle: true, platform: "node", format: "cjs",
  external: ["node-llama-cpp"],
  plugins: [{
    name: "offline-host",
    setup(b) {
      b.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "stub" }));
      b.onResolve({ filter: /(?:^|\/)logger$/ }, () => ({ path: "logger", namespace: "stub" }));
      b.onResolve({ filter: /(?:^|\/)codex-auth$/ }, () => ({ path: "codex-auth", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
        contents: {
          logger: "export function log() {} export function clearLog() {}",
          // model/list stand-in: answers from globalThis.__catalog by CODEX_HOME.
          "codex-auth": `
            export async function codexModels(_bin, home) {
              globalThis.__modelListCalls.push(home);
              await new Promise((r) => setTimeout(r, 5));
              return globalThis.__catalog[home] || [];
            }
            export async function codexAccountInfo() { return null; }
            export async function codexUsage() { return null; }
            export async function startCodexDeviceLogin() { return null; }
            export async function codexLogout() { return false; }`,
          vscode: "module.exports = { workspace: { getConfiguration: () => ({ get: () => undefined }) } };",
        }[path],
      }));
    },
  }],
});
const { ChatViewProvider, codexPickerOptions } = createRequire(import.meta.url)(join(dir, "test.cjs"));

// The list codexModels() returned live on 2026-12-12 (codex-cli 0.177.4, prolite account).
const CATALOG_0177 = [
  { id: "gpt-6.3-astra", label: "GPT-6.3-Astra" },
  { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
  { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
  { id: "gpt-6.1-sol", label: "GPT-6.1-Sol" },
  { id: "gpt-6-astra", label: "GPT-6-Astra" },
  { id: "gpt-6-sol", label: "GPT-6-Sol" },
  { id: "gpt-6-luna", label: "GPT-6-Luna" },
  { id: "gpt-5.6-luna", label: "GPT-5.6-Luna" },
];
const TWO_ASTRAS = [
  { id: "gpt-6.3-astra", label: "Astra 6.3 · latest" },
  { id: "gpt-6-astra", label: "Astra 6.0" },
];

const ACCOUNTS = [
  { id: "codex-pro", label: "Codex Pro", provider: "codex", configDir: "/homes/pro" },
  { id: "codex-go", label: "Codex Go", provider: "codex", configDir: "/homes/go" },
];

function harness() {
  globalThis.__modelListCalls = [];
  globalThis.__catalog = { "/homes/pro": CATALOG_0177, "/homes/go": [{ id: "gpt-5.6-luna", label: "GPT-5.6-Luna" }] };
  const provider = Object.create(ChatViewProvider.prototype);
  // What the constructor's field initializers set up (Object.create skips them).
  Object.assign(provider, {
    codexModelOptions: new Map(),
    codexModelsRequested: new Set(),
    runtimes: new Map(),
    displayWindow: new Map(),
    diffManager: { getPendingDiffs: () => [] },
    context: {
      globalState: { get: (k) => (k === "claude-luxure.accounts" ? ACCOUNTS : undefined), update() {} },
      workspaceState: { get() {}, update() {} },
    },
  });
  let sendStates = 0;
  provider.sendState = () => { sendStates++; };
  // A preset marker keeps ensureMarker from consulting the tab strip.
  const runtime = (accountId, codexModel) => ({ accountId, codexModel, messages: [], checkpoints: [], markerColor: "#fde68a" });
  const options = (rt, key = "conv") => provider.buildStateFor(key, rt).modelOptions;
  const settle = () => new Promise((r) => setTimeout(r, 30));
  return { provider, runtime, options, settle, calls: () => globalThis.__modelListCalls, sendStates: () => sendStates };
}

test("a restored Codex conversation loads its account's models without an account switch", async () => {
  const h = harness();
  const rt = h.runtime("codex-pro");
  assert.deepEqual(h.options(rt), [], "nothing cached before the first fetch");
  assert.deepEqual(h.calls(), ["/homes/pro"], "first state build starts model/list for the bound account");
  await h.settle();
  assert.equal(h.sendStates(), 1, "the fetched list is pushed with a fresh state");
  assert.deepEqual(h.options(rt), TWO_ASTRAS);
  for (let i = 0; i < 20; i++) h.options(rt); // streaming re-sends state constantly
  assert.deepEqual(h.calls(), ["/homes/pro"], "one spawn per account, not one per sendState");
});

test("the picker names a pinned conversation's real model even outside the two choices", async () => {
  const h = harness();
  h.options(h.runtime("codex-pro"));
  await h.settle();
  assert.deepEqual(h.options(h.runtime("codex-pro", "gpt-6-astra")), TWO_ASTRAS, "6.0 is a choice — no duplicate");
  assert.deepEqual(h.options(h.runtime("codex-pro", "gpt-5.6-luna")), [...TWO_ASTRAS, { id: "gpt-5.6-luna", label: "GPT-5.6-Luna" }]);
});

test("two Codex accounts side by side each keep their own list (no refetch ping-pong)", async () => {
  const h = harness();
  const pro = h.runtime("codex-pro");
  const go = h.runtime("codex-go");
  for (let i = 0; i < 5; i++) { h.options(pro, "left"); h.options(go, "right"); }
  await h.settle();
  for (let i = 0; i < 5; i++) { h.options(pro, "left"); h.options(go, "right"); }
  assert.deepEqual(h.calls().sort(), ["/homes/go", "/homes/pro"]);
  assert.deepEqual(h.options(pro, "left"), TWO_ASTRAS);
  assert.deepEqual(h.options(go, "right").map((m) => m.id), ["gpt-5.6-luna"], "no Astra on that plan → full list");
});

test("an explicit refresh (account switch/reconnect) refetches; an empty answer keeps the last list", async () => {
  const h = harness();
  const rt = h.runtime("codex-pro");
  h.options(rt);
  await h.settle();
  globalThis.__catalog["/homes/pro"] = [{ id: "gpt-7-astra", label: "GPT-7-Astra" }];
  await h.provider.refreshCodexModels("codex-pro");
  assert.deepEqual(h.options(rt).map((m) => m.id), ["gpt-7-astra"]);
  globalThis.__catalog["/homes/pro"] = []; // logged out / CLI unreachable
  await h.provider.refreshCodexModels("codex-pro");
  assert.deepEqual(h.options(rt).map((m) => m.id), ["gpt-7-astra"]);
  assert.equal(h.calls().length, 3);
});

test("Claude conversations keep the webview's static list and never spawn codex", async () => {
  const h = harness();
  assert.equal(h.options(h.runtime(undefined)), undefined);
  assert.equal(h.options(h.runtime("default")), undefined);
  await h.settle();
  assert.deepEqual(h.calls(), []);
});

test("choices: newest Astra first, then 6.0 — siblings and minor versions dropped", () => {
  assert.deepEqual(codexPickerOptions(CATALOG_0177), TWO_ASTRAS);
});

test("choices: when 6.0 is also the newest (codex 0.154 catalog) it is the only entry", () => {
  const catalog0154 = [{ id: "gpt-6-astra", label: "GPT-6-Astra" }, { id: "gpt-5.6-luna", label: "GPT-5.6-Luna" }];
  assert.deepEqual(codexPickerOptions(catalog0154), [{ id: "gpt-6-astra", label: "Astra 6.0 · latest" }]);
});

test("choices: the next Astra release takes the latest slot on its own", () => {
  const next = [{ id: "gpt-6.4-astra", label: "GPT-6.4-Astra" }, ...CATALOG_0177];
  assert.deepEqual(codexPickerOptions(next), [
    { id: "gpt-6.4-astra", label: "Astra 6.4 · latest" },
    { id: "gpt-6-astra", label: "Astra 6.0" },
  ]);
  assert.deepEqual(codexPickerOptions(next, "gpt-6.3-astra").at(-1), { id: "gpt-6.3-astra", label: "Astra 6.3" }, "a chat pinned to the old latest keeps it");
});

test("choices: a catalog without Astra or not loaded yet is passed through", () => {
  const goPlan = [{ id: "gpt-5.6-terra", label: "GPT-5.6-Terra" }, { id: "gpt-5.6-luna", label: "GPT-5.6-Luna" }];
  assert.deepEqual(codexPickerOptions(goPlan, "gpt-5.6-luna"), goPlan);
  assert.deepEqual(codexPickerOptions([], "gpt-6-astra"), []);
});
