import test from "node:test";
import assert from "node:assert/strict";
import { pcmLooksLikeSpeech, expectsCustomerReply, silenceNudgeInstruction } from "./conversation-control.js";

function pcm(values) {
  const b = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

test("silence is not classified as speech", () => {
  assert.equal(pcmLooksLikeSpeech(pcm(Array(160).fill(0))), false);
});

test("clear voice energy is classified as speech", () => {
  const values = Array.from({ length: 320 }, (_, i) => i % 2 ? 1100 : -1100);
  assert.equal(pcmLooksLikeSpeech(pcm(values)), true);
});

test("question turns request a customer reply", () => {
  assert.equal(expectsCustomerReply("O que aconteceu para você não conseguir pagar?"), true);
  assert.equal(expectsCustomerReply("Você consegue me ouvir"), true);
});

test("farewell turns do not request a customer reply", () => {
  assert.equal(expectsCustomerReply("Tenha uma boa tarde! Até logo."), false);
});

test("silence prompts are distinct and never answer for the customer", () => {
  assert.match(silenceNudgeInstruction(1), /Não responda pela pessoa/);
  assert.match(silenceNudgeInstruction(2), /última intervenção/);
});
