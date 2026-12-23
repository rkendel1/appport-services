/**
 * What a QR code or an NFC tag says, reduced to one comparable key. Pure: no imports and no I/O, so it runs in a browser,
 * a FeltKit function, or an AppBoundry guest.
 *
 * A key identifies an object. It is not a credential and proves nothing about who scanned it, or even that they were
 * near it: labels can be photographed and NFC serial numbers cloned. Look the key up as the signed-in caller, and let
 * that caller's own authority decide what they see. Which object a key stands for is the application's record.
 *
 *   tag:<token>       a label this ecosystem printed: a random token, alone or as the last segment of a URL (…/t/<token>)
 *   nfc:<uid>         a tag's serial number, hex
 *   gs1:<ai>=<value>  a GS1 key (GTIN with serial, or an individual asset number), from a GS1 Digital Link or element string
 */
export interface Identifier {
  readonly key: string;
  readonly kind: "tag" | "nfc" | "gs1";
  readonly value: string;
}

const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"; // no 0/o, 1/l/i: a person can read it off a damaged label
const TOKEN = /^[2-9a-hjkmnp-z]{20}$/;

/** A new label token: 20 characters, about 99 bits, so it cannot be guessed from another. `random` returns bytes. */
export function newTagToken(random: (length: number) => Uint8Array): string {
  let token = "";
  while (token.length < 20) for (const byte of random(32)) if (byte < 248 && token.length < 20) token += ALPHABET[byte % 31];
  return token;
}

/** What to print or write to the tag: opening it with a phone's camera or NFC reader goes to the application. */
export function tagUrl(origin: string, token: string): string {
  if (!TOKEN.test(token)) throw new TypeError("not a tag token");
  const url = new URL(origin);
  return `${url.origin}/t/${token}`;
}

const make = (kind: Identifier["kind"], value: string): Identifier => ({ kind, value, key: `${kind}:${value}` });

/** A GTIN of any length as GTIN-14, or null when its check digit is wrong. */
function gtin(digits: string): string | null {
  if (!/^(\d{8}|\d{12,14})$/.test(digits)) return null;
  const full = digits.padStart(14, "0");
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(full[i]) * (i % 2 === 0 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === Number(full[13]) ? full : null;
}
/** GS1's file-safe characters. `;` separates the parts of a key, so a serial containing it is not supported. */
const GS1_TEXT = /^[!"%&'()*+,\-./0-9:<=>?A-Z_a-z]{1,30}$/;

function gs1(ais: Map<string, string>): Identifier | null {
  const asset = ais.get("8004");
  if (asset !== undefined) return GS1_TEXT.test(asset) ? make("gs1", `8004=${asset}`) : null;
  const item = ais.has("01") ? gtin(ais.get("01")!) : null;
  const serial = ais.get("21");
  // A GTIN alone names a product, not one object, so it identifies no resource.
  return item && serial !== undefined && serial.length <= 20 && GS1_TEXT.test(serial) ? make("gs1", `01=${item};21=${serial}`) : null;
}

/** The identifier in scanned text: a key, a bare token, a label's URL, a GS1 link or `(01)…(21)…`. Null for anything else. */
export function parseIdentifier(text: string): Identifier | null {
  const raw = String(text).trim();
  if (!raw || raw.length > 500) return null;
  if (TOKEN.test(raw.toLowerCase())) return make("tag", raw.toLowerCase());
  const keyed = /^(tag|nfc|gs1):(.+)$/i.exec(raw);
  if (keyed) {
    const [, kind, value] = keyed as unknown as [string, string, string];
    if (kind.toLowerCase() === "tag") return TOKEN.test(value.toLowerCase()) ? make("tag", value.toLowerCase()) : null;
    if (kind.toLowerCase() === "nfc") return nfcIdentifier(value);
    return gs1(new Map(value.split(";").map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)])));
  }
  if (raw.startsWith("(")) return gs1(new Map([...raw.matchAll(/\((\d{2,4})\)([^(]+)/g)].map((m) => [m[1]!, m[2]!])));
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  let segments: string[];
  try { segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); } catch { return null; }
  if (segments.at(-2) === "t" && TOKEN.test(segments.at(-1)!.toLowerCase())) return make("tag", segments.at(-1)!.toLowerCase());
  const start = segments.findIndex((x) => x === "01" || x === "8004");
  if (start < 0) return null;
  const ais = new Map<string, string>();
  for (let i = start; i + 1 < segments.length; i += 2) ais.set(segments[i]!, segments[i + 1]!);
  return gs1(ais);
}

/** An NFC tag's serial number as readers print it: `04:A2:2B:…`, `04a22b…`. 4, 7 or 10 bytes. */
export function nfcIdentifier(uid: string): Identifier | null {
  const hex = String(uid).replace(/[\s:-]/g, "").toLowerCase();
  if (!/^([0-9a-f]{8}|[0-9a-f]{14}|[0-9a-f]{20})$/.test(hex)) return null;
  // A 4-byte serial beginning 08 is chosen at random on every read (ISO/IEC 14443-3): it names nothing.
  if (hex.length === 8 && hex.startsWith("08")) return null;
  return make("nfc", hex);
}

const URI_PREFIXES = ["", "http://www.", "https://www.", "http://", "https://"];

/** The first URI or text record of an NDEF message that carries an identifier. Short and long records; no chunking. */
export function ndefIdentifier(message: Uint8Array): Identifier | null {
  let i = 0;
  while (i + 3 <= message.length) {
    const header = message[i]!;
    const typeLength = message[i + 1]!;
    const short = (header & 0x10) !== 0;
    if (header & 0x20) return null;
    let cursor = i + 2;
    if (!short && cursor + 4 > message.length) return null;
    const length = short ? message[cursor]! : ((message[cursor]! << 24) | (message[cursor + 1]! << 16) | (message[cursor + 2]! << 8) | message[cursor + 3]!) >>> 0;
    cursor += short ? 1 : 4;
    const idLength = header & 0x08 ? message[cursor++]! : 0;
    const type = String.fromCharCode(...message.subarray(cursor, cursor + typeLength));
    cursor += typeLength + idLength;
    if (cursor + length > message.length) return null;
    const payload = message.subarray(cursor, cursor + length);
    if ((header & 0x07) === 1 && payload.length) {
      const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
      const text = type === "U" ? (URI_PREFIXES[payload[0]!] ?? "") + decode(payload.subarray(1)) : type === "T" ? decode(payload.subarray(1 + (payload[0]! & 0x3f))) : "";
      const found = text ? parseIdentifier(text) : null;
      if (found) return found;
    }
    if (header & 0x40) break;
    i = cursor + length;
  }
  return null;
}
