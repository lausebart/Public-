import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { verschluesseln, vapidKopf, neueSchluessel, oeffentlich, pruefeAbo, erlaubterEndpunkt, mitteilung, b64url } from "../lib/push.mjs";

// Empfänger wie ein Browser: eigenes P-256-Paar und 16 Byte Geheimnis.
function browser() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { ecdh, abo: { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: b64url(ecdh.getPublicKey()), auth: b64url(crypto.randomBytes(16)) } };
}

// Entschlüsselung so, wie der Browser sie nach RFC 8291 macht – unabhängig vom Sendecode.
function entschluesseln(daten, ecdh, auth) {
  const salt = daten.subarray(0, 16);
  const idlen = daten[20];
  const asPublic = daten.subarray(21, 21 + idlen);
  const geheim = daten.subarray(21 + idlen);
  const geteilt = ecdh.computeSecret(asPublic);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", geteilt, Buffer.from(auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(geheim.subarray(-16));
  const klar = Buffer.concat([d.update(geheim.subarray(0, -16)), d.final()]);
  assert.equal(klar[klar.length - 1], 2, "Endmarke des letzten Datensatzes");
  return { text: klar.subarray(0, -1).toString("utf8"), rs: daten.readUInt32BE(16) };
}

test("Verschlüsseln: der Browser kann es entschlüsseln", () => {
  const { ecdh, abo } = browser();
  const daten = verschluesseln('{"titel":"✅ Neue Aufgabe","text":"Müll rausbringen"}', abo);
  const { text, rs } = entschluesseln(daten, ecdh, abo.auth);
  assert.equal(text, '{"titel":"✅ Neue Aufgabe","text":"Müll rausbringen"}');
  assert.equal(rs, 4096);
  // anderes Geheimnis → GCM schlägt fehl
  assert.throws(() => entschluesseln(daten, ecdh, b64url(crypto.randomBytes(16))));
});

test("Testvektor aus RFC 8291, Anhang A", () => {
  const ua = crypto.createECDH("prime256v1");
  ua.setPrivateKey(Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url"));
  const as = crypto.createECDH("prime256v1");
  as.setPrivateKey(Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"));
  const abo = { p256dh: b64url(ua.getPublicKey()), auth: "BTBZMqHH6r4Tts7J_aSIgg" };
  const daten = verschluesseln("When I grow up, I want to be a watermelon", abo, { salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"), absender: as });
  assert.equal(b64url(daten), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("VAPID-Kopf: gültige ES256-Signatur, richtige Zielgruppe", () => {
  const jwk = neueSchluessel();
  const kopf = vapidKopf("https://fcm.googleapis.com/fcm/send/abc", jwk, "https://beispiel.invalid", 1_800_000_000_000);
  const [, t, k] = /^vapid t=([^,]+), k=(.+)$/.exec(kopf);
  assert.equal(k, oeffentlich(jwk));
  const [h, p, s] = t.split(".");
  const inhalt = JSON.parse(Buffer.from(p, "base64url"));
  assert.equal(inhalt.aud, "https://fcm.googleapis.com");
  assert.equal(inhalt.exp, 1_800_000_000 + 12 * 3600);
  const pub = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, format: "jwk" });
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")));
  assert.equal(Buffer.from(k, "base64url").length, 65);
});

test("Abos: nur Google und Apple, Schlüssel geprüft", () => {
  const { abo } = browser();
  const roh = { endpoint: abo.endpoint, keys: { p256dh: abo.p256dh, auth: abo.auth } };
  assert.ok(pruefeAbo(roh));
  assert.ok(erlaubterEndpunkt("https://web.push.apple.com/QGh"));
  assert.equal(erlaubterEndpunkt("https://updates.push.services.mozilla.com/wpush/v2/x"), false);
  assert.equal(erlaubterEndpunkt("http://fcm.googleapis.com/x"), false);
  assert.equal(erlaubterEndpunkt("https://fcm.googleapis.com.boese.de/x"), false);
  assert.equal(erlaubterEndpunkt("https://fcm.googleapis.com:8443/x"), false);
  assert.equal(pruefeAbo({ ...roh, keys: { ...roh.keys, auth: "kurz" } }), null);
  assert.equal(pruefeAbo({ ...roh, endpoint: "https://127.0.0.1/x" }), null);
});

test("Mitteilungstexte", () => {
  assert.deepEqual(mitteilung("aufgaben", { text: "Müll rausbringen" }, "Max"), { titel: "✅ Neue Aufgabe", text: "Müll rausbringen (von Max)" });
  assert.deepEqual(mitteilung("termine", { titel: "Kinderarzt", datum: "2026-12-17", uhrzeit: "09:00" }, ""), { titel: "📅 Neuer Termin", text: "Kinderarzt, 17.12.2026 09:00" });
  assert.equal(mitteilung("einkauf", { artikel: "Milch" }, "Max"), null);
});
