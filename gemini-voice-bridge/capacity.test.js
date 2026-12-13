import test from "node:test";
import assert from "node:assert/strict";
import { createCapacity } from "./capacity.js";

test("até 5 ligações ao mesmo tempo, somando recebidas, de saída e discando", () => {
  const c = createCapacity(5);
  c.state.active.set("a", { callState: { meta: { phone: "5567911110000" } } });
  c.state.active.set("b", { callState: { meta: { phone: "5567922220000" } } });
  c.state.pendingOutbound.set("c", { phone: "5567933330000" });
  c.state.pendingIncoming.add("d");
  assert.equal(c.hasFreeSlot(), true);
  assert.equal(c.reserve(), true);
  assert.equal(c.inUse(), 5);
  assert.equal(c.hasFreeSlot(), false);
  assert.equal(c.reserve(), false);
  c.release();
  assert.equal(c.hasFreeSlot(), true);
});

test("não liga duas vezes para o mesmo número", () => {
  const c = createCapacity(5);
  c.state.pendingOutbound.set("c", { phone: "5567933330000" });
  c.state.active.set("a", { callState: { meta: { phone: "+55 67 91111-0000" } } });
  assert.equal(c.phoneBusy("5567933330000"), true);
  assert.equal(c.phoneBusy("5567911110000"), true);
  assert.equal(c.phoneBusy("5567944440000"), false);
});

test("limite configurável e nunca menor que 1", () => {
  assert.equal(createCapacity("3").limit, 3);
  assert.equal(createCapacity(0).limit, 5);
  assert.equal(createCapacity(-2).limit, 1);
});
