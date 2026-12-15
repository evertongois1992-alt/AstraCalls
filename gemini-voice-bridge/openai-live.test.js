import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeKey, sealKey, unsealKey, getOpenAIKey, saveOpenAIKey, removeOpenAIKey, selectTestProvider } from "./openai-config.js";
import { upsample16to24, responseTools } from "./openai-live.js";
const secret = "ab".repeat(32), key = "sk-example_1234567890123456789";
test("credentials are encrypted and wrong key or tampering fails", () => {
  const box = sealKey(key, secret);
  assert.ok(!box.includes(key));
  assert.equal(unsealKey(box, secret), key);
  assert.throws(() => unsealKey(box, "cd".repeat(32)));
  assert.throws(() => normalizeKey("not-a-key"));
});
test("persistent credential replacement and removal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "voice-key-"));
  try {
    const path = join(dir, "secret.json");
    assert.equal(await getOpenAIKey(path, secret), null);
    await saveOpenAIKey(key, path, secret);
    assert.equal(await getOpenAIKey(path, secret), key);
    assert.ok(!(await readFile(path, "utf8")).includes(key));
    await removeOpenAIKey(path);
    assert.equal(await getOpenAIKey(path, secret), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("provider is restricted to explicitly selected configured tests", () => {
  assert.equal(selectTestProvider(undefined, true), "gemini");
  assert.equal(selectTestProvider("gemini", false), "gemini");
  assert.throws(() => selectTestProvider("openai", false));
  assert.equal(selectTestProvider("openai", true), "openai");
  assert.throws(() => selectTestProvider("arbitrary", true));
});
test("16 kHz PCM produces exactly 24 kHz PCM", () => {
  const frame = Buffer.alloc(1920);
  frame.writeInt16LE(100, 0); frame.writeInt16LE(300, 2);
  const out = upsample16to24(frame);
  assert.equal(out.length, 2880);
  assert.deepEqual([out.readInt16LE(0), out.readInt16LE(2), out.readInt16LE(4)], [100, 200, 300]);
});
test("tool declarations preserve descriptions and required fields", () => {
  const [tool] = responseTools([{name:"lookup",description:"safe",parameters:{type:"OBJECT",properties:{ids:{type:"ARRAY",items:{type:"STRING"}}},required:["ids"]}}]);
  assert.equal(tool.type,"function");
  assert.equal(tool.parameters.properties.ids.items.type,"string");
  assert.deepEqual(tool.parameters.required,["ids"]);
});
