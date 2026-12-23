import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { ndefIdentifier, newTagToken, nfcIdentifier, parseIdentifier, tagUrl } from "../src/identity.js";

const key = (text: string) => parseIdentifier(text)?.key ?? null;

test("a label's token round-trips through its URL, in any case, on any origin", () => {
  const token = newTagToken((n) => randomBytes(n));
  assert.match(token, /^[2-9a-hjkmnp-z]{20}$/);
  assert.equal(new Set(Array.from({ length: 500 }, () => newTagToken((n) => randomBytes(n)))).size, 500);
  const url = tagUrl("https://assets.example/ignored?x=1", token);
  assert.equal(url, `https://assets.example/t/${token}`);
  for (const text of [token, token.toUpperCase(), url, ` ${url}?utm=1 `, `tag:${token}`]) assert.equal(key(text), `tag:${token}`);
});

test("NFC serial numbers, and one that is random on every read is refused", () => {
  assert.equal(nfcIdentifier("04:A2:2B:1C:5D:6E:80")?.key, "nfc:04a22b1c5d6e80");
  assert.equal(key("nfc:04A22B1C5D6E80"), "nfc:04a22b1c5d6e80");
  assert.equal(nfcIdentifier("08:11:22:33"), null);
  assert.equal(nfcIdentifier("04A22B"), null);
});

test("GS1 keys that name one object; a product code alone names none", () => {
  assert.equal(key("https://id.gs1.org/01/09506000134352/21/SN-42"), "gs1:01=09506000134352;21=SN-42");
  assert.equal(key("(01)09506000134352(21)SN-42"), "gs1:01=09506000134352;21=SN-42");
  assert.equal(key("https://example.com/8004/95060001AB12"), "gs1:8004=95060001AB12");
  assert.equal(key(key("(8004)95060001AB12")!), "gs1:8004=95060001AB12");
  assert.equal(key("https://id.gs1.org/01/09506000134352"), null);
  assert.equal(key("https://id.gs1.org/01/09506000134353/21/X"), null, "wrong check digit");
});

test("an NDEF message's URI or text record", () => {
  const token = newTagToken((n) => randomBytes(n));
  const record = (type: string, payload: Buffer, flags = 0xd1) => Buffer.concat([Buffer.from([flags, type.length, payload.length]), Buffer.from(type), payload]);
  assert.equal(ndefIdentifier(record("U", Buffer.concat([Buffer.from([4]), Buffer.from(`assets.example/t/${token}`)])))?.key, `tag:${token}`);
  assert.equal(ndefIdentifier(Buffer.concat([record("T", Buffer.from("\u0002enPump"), 0x91), record("T", Buffer.from(`\u0002en${token}`), 0x51)]))?.key, `tag:${token}`);
  assert.equal(ndefIdentifier(Buffer.from([0xd1, 1, 200, 0x55, 4])), null, "truncated");
  assert.equal(ndefIdentifier(Buffer.alloc(0)), null);
});

test("anything else is not an identifier", () => {
  for (const text of ["", "hello", "javascript:alert(1)", "https://example.com/", "https://example.com/t/short", "tag:", "gs1:", "https://e.example/%E0%A4%A/01/x", "x".repeat(600)]) assert.equal(key(text), null, text);
});

test("the module is pure, so it runs in a browser or a WebAssembly guest", () => {
  assert.doesNotMatch(readFileSync(new URL("../src/identity.js", import.meta.url), "utf8"), /\bimport\b.*\bfrom\b|require\(|process\.|Buffer/);
});
