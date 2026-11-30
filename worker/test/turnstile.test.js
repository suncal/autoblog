import test from "node:test";
import assert from "node:assert/strict";
import { tsOn, tsBox, tsScript, verifyTurnstile } from "../src/turnstile.js";

const ON = { TURNSTILE_SITEKEY: "0x4AAAAAAA-test", TURNSTILE_SECRET: "s3cret" };
const reply = (o, ok = true) => async () => ({ ok, json: async () => o });

test("off until both the site key and the secret exist", () => {
  assert.equal(tsOn({}), false);
  assert.equal(tsOn({ TURNSTILE_SITEKEY: "k" }), false);
  assert.equal(tsOn({ TURNSTILE_SECRET: "s" }), false);
  assert.equal(tsOn(ON), true);
  assert.equal(tsBox(""), "");
  assert.equal(tsScript(""), "");
  assert.match(tsBox("k"), /class="cf-ts"/);
  assert.match(tsScript("k"), /render=explicit/);
  assert.doesNotMatch(tsScript("</script>"), /<\/script>"/);
});

test("passes everything while off", async () => {
  let called = false;
  assert.equal(await verifyTurnstile({}, "", "1.2.3.4", async () => { called = true; }), true);
  assert.equal(called, false);
});

test("rejects a missing token while on", async () => {
  assert.equal(await verifyTurnstile(ON, "", "1.2.3.4", reply({ success: true })), false);
});

test("follows Cloudflare's answer", async () => {
  let sent;
  const f = async (url, init) => { sent = { url, body: init.body }; return { ok: true, json: async () => ({ success: true }) }; };
  assert.equal(await verifyTurnstile(ON, "tok", "1.2.3.4", f), true);
  assert.equal(sent.url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
  assert.equal(sent.body.get("secret"), "s3cret");
  assert.equal(sent.body.get("response"), "tok");
  assert.equal(sent.body.get("remoteip"), "1.2.3.4");
  assert.equal(await verifyTurnstile(ON, "bad", null, reply({ success: false, "error-codes": ["invalid-input-response"] })), false);
});

test("fails open when Cloudflare can't be reached", async () => {
  assert.equal(await verifyTurnstile(ON, "tok", null, async () => { throw new Error("down"); }), true);
  assert.equal(await verifyTurnstile(ON, "tok", null, reply({}, false)), true);
});
