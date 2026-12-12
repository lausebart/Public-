// Kisros Super-App – Web Push ohne fremde Bibliothek (nur node:crypto), getestet in test/push.test.mjs.
//
// Verschlüsselung nach RFC 8291 (Message Encryption for Web Push, „aes128gcm“ aus RFC 8188),
// Absenderkennung nach RFC 8292 (VAPID). Die Push-Dienste (Google, Apple) sehen nur, dass eine
// Nachricht kommt, nicht ihren Inhalt.

import crypto from "node:crypto";

export const b64url = (buf) => Buffer.from(buf).toString("base64url");
const vonB64url = (s) => Buffer.from(String(s), "base64url");

/** Nur diese Push-Dienste sind freigegeben (Entscheidung 12.12.2026): Google (Android/Chrome) und Apple. */
export function erlaubterEndpunkt(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== "https:" || u.port) return false;
  return u.hostname === "fcm.googleapis.com" || u.hostname === "web.push.apple.com" || u.hostname.endsWith(".push.apple.com");
}

/** Prüft ein Abo aus dem Browser; null = unbrauchbar. */
export function pruefeAbo(abo, testPraefix = "") {
  const endpoint = String(abo?.endpoint ?? "");
  const nurTest = testPraefix && endpoint.startsWith(testPraefix);
  if (endpoint.length > 1000 || !(erlaubterEndpunkt(endpoint) || nurTest)) return null;
  const p256dh = vonB64url(abo?.keys?.p256dh ?? "");
  const auth = vonB64url(abo?.keys?.auth ?? "");
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return null;
  return { endpoint, p256dh: b64url(p256dh), auth: b64url(auth) };
}

/** Neues VAPID-Schlüsselpaar (P-256) als JWK. */
export function neueSchluessel() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey.export({ format: "jwk" });
}

/** Öffentlicher Schlüssel als 65 Bytes (0x04 ‖ x ‖ y), base64url – so will ihn der Browser. */
export function oeffentlich(jwk) {
  return b64url(Buffer.concat([Buffer.from([4]), vonB64url(jwk.x), vonB64url(jwk.y)]));
}

/** VAPID-Kopf für einen Endpunkt (RFC 8292). */
export function vapidKopf(endpoint, jwk, sub, jetzt = Date.now()) {
  const kopf = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const inhalt = b64url(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(jetzt / 1000) + 12 * 3600, sub }));
  const schluessel = crypto.createPrivateKey({ key: jwk, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.from(`${kopf}.${inhalt}`), { key: schluessel, dsaEncoding: "ieee-p1363" });
  return `vapid t=${kopf}.${inhalt}.${b64url(sig)}, k=${oeffentlich(jwk)}`;
}

/** Inhalt für ein Abo verschlüsseln (RFC 8291, ein Datensatz). */
export function verschluesseln(text, abo, { salt = crypto.randomBytes(16), absender } = {}) {
  if (!absender) {
    absender = crypto.createECDH("prime256v1"); // für jede Nachricht ein neues Schlüsselpaar
    absender.generateKeys();
  }
  const uaPublic = vonB64url(abo.p256dh);
  const authSecret = vonB64url(abo.auth);
  const asPublic = absender.getPublicKey();
  const geteilt = absender.computeSecret(uaPublic);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", geteilt, authSecret, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const geheim = Buffer.concat([c.update(Buffer.concat([Buffer.from(text, "utf8"), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, geheim]);
}

/** Text der Mitteilung für einen neuen Eintrag; null = keine Mitteilung. */
export function mitteilung(art, e, von) {
  const vonText = von ? ` (von ${von})` : "";
  if (art === "aufgaben") return { titel: "✅ Neue Aufgabe", text: `${e.text}${vonText}` };
  if (art === "termine") {
    const [j, m, t] = e.datum.split("-");
    return { titel: "📅 Neuer Termin", text: `${e.titel}, ${t}.${m}.${j}${e.uhrzeit ? ` ${e.uhrzeit}` : ""}${vonText}` };
  }
  return null;
}
