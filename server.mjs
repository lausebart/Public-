// Kisros Super-App – Dienst auf dem Pi (Node ≥ 18, keine Abhängigkeiten).
//
// Liefert die Web-App aus, speichert Einkauf, Aufgaben und Termine für die Familie, fragt Mistral
// (Text → Einträge) und schreibt die Termine als ICS-Datei, die optional per SFTP zu Strato geht.
// Nur 127.0.0.1; ins Tailnet kommt er über Tailscale Serve.
//
// Umgebung (Schlüssel nur in /etc/kisros/*.env, nie im Repo):
//   MISTRAL_API_KEY, MISTRAL_MODEL (Standard mistral-small-latest),
//   MISTRAL_STT_MODEL (Sprache → Text, Standard voxtral-mini-latest)
//   PERSONEN="Name1,Name2,…"
//   STRATO_SFTP_URL=sftp://benutzer@host/pfad/familie.ics (im selben Ordner landen familie-<name>.ics),
//   STRATO_SFTP_PASS, STRATO_HOSTKEY_SHA256
//   ELTERN_PIN (schützt das Abschalten und Umstellen von Mitteilungen; nur in super.env)
//   NTFY_URL (eigener ntfy-Server, Standard http://127.0.0.1:2586), NTFY_KANAELE="Name=geheimer-kanal,…"
//     (für Handys ohne Google-Dienste: Mitteilungen zusätzlich über die ntfy-App; Kanalnamen nur in super.env)
//   WARNUNG_AN="Name1,…" (wer in der App Warnungen sieht, z. B. „Mitteilung kam nicht an“; leer = alle)
//   PUSH_SUB (Absenderangabe für Push: die eigene https-Adresse der App oder mailto:…; nur in super.env)
// Der Push-Schlüssel (VAPID) entsteht beim ersten Start im Datenordner (vapid.json), nie im Repo.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pruefeAbo, neueSchluessel, oeffentlich, vapidKopf, verschluesseln, mitteilung } from "./lib/push.mjs";
import { pruefeErkennung, pruefeEinkauf, pruefeAufgabe, pruefeTermin, anweisung, SCHEMA, kalenderDateien, GRENZEN, FOTO_ANWEISUNG, alteTermineEntfernen, AUFHEBEN_MONATE } from "./lib/logik.mjs";

const HIER = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5177);
const HOST = process.env.HOST || "127.0.0.1";
const DATEN = process.env.STATE_DIRECTORY || path.join(HIER, "daten");

// ---------- Protokoll ----------
// Alles, was der Dienst meldet, zusätzlich in DATEN/protokoll.log (über 1 MB → protokoll.log.1, ältere fallen weg).
// Nie Inhalte (getippte/gesprochene Texte, Aufnahmen, Fotos) oder Schlüssel – nur Ereignisse, Zahlen, Fehlertexte.
fs.mkdirSync(DATEN, { recursive: true });
const PROTOKOLL = path.join(DATEN, "protokoll.log");
const PROTOKOLL_MAX = 1024 * 1024;
function protokoll(stufe, teile) {
  const text = teile.map((t) => (t instanceof Error ? t.stack || t.message : typeof t === "string" ? t : JSON.stringify(t))).join(" ");
  const zeile = `${new Date().toISOString()} ${stufe} ${text.replace(/[\r\n]+/g, " ⏎ ")}`.slice(0, 2000);
  try {
    if ((fs.statSync(PROTOKOLL, { throwIfNoEntry: false })?.size || 0) > PROTOKOLL_MAX) fs.renameSync(PROTOKOLL, PROTOKOLL + ".1");
    fs.appendFileSync(PROTOKOLL, zeile + "\n");
  } catch { /* Protokoll darf den Dienst nie stören */ }
}
for (const [name, stufe] of [["log", "INFO"], ["warn", "WARN"], ["error", "FEHLER"]]) {
  const original = console[name].bind(console);
  console[name] = (...teile) => { original(...teile); protokoll(stufe, teile); };
}
const OEFFENTLICH = path.join(HIER, "public");
const PERSONEN = (process.env.PERSONEN || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 10);
const MISTRAL_KEY = process.env.MISTRAL_API_KEY || "";
const MISTRAL_MODEL = process.env.MISTRAL_MODEL || "mistral-small-latest";
const MISTRAL_URL = process.env.MISTRAL_URL || "https://api.mistral.ai/v1/chat/completions"; // nur für Tests änderbar
const BILD_MODEL = process.env.MISTRAL_BILD_MODEL || MISTRAL_MODEL; // Foto abschreiben; laut Doku bildfähig: mistral-small-2506, mistral-medium-2508, mistral-large-2512 …
const OCR_URL = process.env.MISTRAL_OCR_URL || "https://api.mistral.ai/v1/ocr"; // nur für Tests änderbar
const STT_MODEL = process.env.MISTRAL_STT_MODEL || "voxtral-mini-latest";
const STT_URL = process.env.MISTRAL_STT_URL || "https://api.mistral.ai/v1/audio/transcriptions"; // nur für Tests änderbar
const AUDIO_MAX = 4 * 1024 * 1024; // reicht für über eine Minute Sprache
const BILD_MAX = 6 * 1024 * 1024; // die App schickt verkleinerte JPEGs (meist unter 1 MB); Mistral nimmt bis 10 MB
const BILD_TYPEN = ["image/jpeg", "image/png", "image/webp"];
const AUDIO_TYPEN = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/aac": "aac", "audio/mpeg": "mp3", "audio/wav": "wav" };
const SFTP_URL = process.env.STRATO_SFTP_URL || "";
const SFTP_PASS = process.env.STRATO_SFTP_PASS || "";
const SFTP_HOSTKEY = process.env.STRATO_HOSTKEY_SHA256 || "";
const PUSH_SUB = process.env.PUSH_SUB || "https://localhost";
if (!process.env.PUSH_SUB) console.warn("PUSH_SUB fehlt in super.env – Push-Dienste könnten die Absenderangabe ablehnen.");
const NTFY_URL = (process.env.NTFY_URL || "http://127.0.0.1:2586").replace(/\/+$/, "");
const NTFY = ntfyKanaele(process.env.NTFY_KANAELE || "");
// Wer Warnungen sieht (nur Anzeige, kein Zugriffsschutz: die Personenwahl hat keine PIN). Leer = alle.
const WARNUNG_AN = (process.env.WARNUNG_AN || "").split(",").map((s) => s.trim()).filter((n) => PERSONEN.includes(n));
const ELTERN_PIN = process.env.ELTERN_PIN || "";
const PUSH_TEST_URL = process.env.PUSH_TEST_URL || ""; // nur für Tests: nachgebauter Push-Dienst
const ARTEN = { einkauf: pruefeEinkauf, aufgaben: pruefeAufgabe, termine: pruefeTermin };

/** "Anna=kanal-x, Ben=kanal-y" → { Anna: "kanal-x" }; nur bekannte Personen, nur sichere Kanalnamen. */
function ntfyKanaele(roh) {
  const karte = {};
  for (const teil of roh.split(",")) {
    const [name, kanal] = teil.split("=").map((x) => (x || "").trim());
    const person = PERSONEN.find((p) => p.toLowerCase() === name.toLowerCase());
    if (person && /^[A-Za-z0-9_-]{8,64}$/.test(kanal)) karte[person] = kanal;
    else if (teil.trim()) console.warn(`NTFY_KANAELE: Eintrag „${name}“ übersprungen (Person unbekannt oder Kanal ungültig: 8–64 Zeichen A–Z, 0–9, _ -)`);
  }
  return karte;
}

fs.mkdirSync(DATEN, { recursive: true });
const STAND_DATEI = path.join(DATEN, "stand.json");

// ---------- Speicher ----------

function laden() {
  try {
    const s = JSON.parse(fs.readFileSync(STAND_DATEI, "utf8"));
    return { version: Number(s.version) || 0, einkauf: s.einkauf || [], aufgaben: s.aufgaben || [], termine: s.termine || [] };
  } catch (e) {
    if (e.code !== "ENOENT") console.error("stand.json nicht lesbar, beginne leer:", e.message);
    return { version: 0, einkauf: [], aufgaben: [], termine: [] };
  }
}

let stand = laden();
const kalender = { stand: SFTP_URL ? "wartet" : "aus", zeit: null, meldung: "" };

function speichern() {
  const tmp = STAND_DATEI + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(stand));
  fs.renameSync(tmp, STAND_DATEI); // atomar: nie eine halbe Datei
}

/** Änderung anwenden, Version erhöhen, speichern; bei Terminen den Kalender neu schreiben. */
function aendern(fn) {
  const termineVorher = JSON.stringify(stand.termine);
  fn(stand);
  stand.version += 1;
  speichern();
  if (JSON.stringify(stand.termine) !== termineVorher) kalenderPlanen();
}

/** Termine, die länger als AUFHEBEN_MONATE vorbei sind, löschen (beim Start und alle 6 Stunden). */
function alteTermineAufraeumen() {
  const bleiben = alteTermineEntfernen(stand.termine);
  if (bleiben.length === stand.termine.length) return;
  console.log(`${stand.termine.length - bleiben.length} Termine älter als ${AUFHEBEN_MONATE} Monate gelöscht`);
  aendern((s) => { s.termine = bleiben; });
}

// ---------- Push-Mitteilungen ----------

const VAPID_DATEI = path.join(DATEN, "vapid.json");
const ABO_DATEI = path.join(DATEN, "push.json");

function vapidLaden() {
  try { return JSON.parse(fs.readFileSync(VAPID_DATEI, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
  const jwk = neueSchluessel();
  fs.writeFileSync(VAPID_DATEI, JSON.stringify(jwk), { mode: 0o600 });
  return jwk;
}
const VAPID = vapidLaden();

// abos: angemeldete Handys; weg: wann sich ein Handy einer Person zuletzt selbst abgemeldet hat (Push-Dienst 404/410).
let { abos, weg } = (() => {
  try {
    const d = JSON.parse(fs.readFileSync(ABO_DATEI, "utf8"));
    return Array.isArray(d) ? { abos: d, weg: {} } : { abos: d.abos || [], weg: d.weg || {} };
  } catch { return { abos: [], weg: {} }; }
})();
let pushVersion = 0;
function abosSpeichern() {
  pushVersion += 1;
  fs.writeFileSync(ABO_DATEI + ".tmp", JSON.stringify({ abos, weg }));
  fs.renameSync(ABO_DATEI + ".tmp", ABO_DATEI);
}

// Eltern-PIN: Vergleich in konstanter Zeit, höchstens 5 Fehlversuche in 10 Minuten.
const fehlversuche = [];
function pinOk(pin) {
  if (!ELTERN_PIN) return true;
  const jetzt = Date.now();
  while (fehlversuche.length && jetzt - fehlversuche[0] > 600000) fehlversuche.shift();
  if (fehlversuche.length >= 5) throw Object.assign(new Error("Zu viele falsche PINs – 10 Minuten warten"), { status: 429 });
  const h = (x) => crypto.createHash("sha256").update(String(x ?? "")).digest();
  if (crypto.timingSafeEqual(h(pin), h(ELTERN_PIN))) return true;
  fehlversuche.push(jetzt);
  return false;
}

/** Für die Anzeige: je Person Geräte, letzte Mitteilung, letzte Empfangsbestätigung, Abmeldung durch das Handy. */
function pushUebersicht() {
  return PERSONEN.map((person) => {
    const meine = abos.filter((a) => a.person === person);
    const spaetestens = (feld) => meine.map((a) => a[feld]?.zeit || a[feld] || "").sort().pop() || "";
    return { person, geraete: meine.length, gesendet: spaetestens("versand"), bestaetigt: spaetestens("quittung"), weg: weg[person] || "", ntfy: Boolean(NTFY[person]), ntfyGesendet: ntfyGesendet[person] || "", ntfyFehler: ntfyFehler[person] || "" };
  });
}

// ntfy: eigener Server auf dem Pi; die ntfy-App hält selbst die Verbindung (ohne Google). Keine Empfangsbestätigung.
const ntfyGesendet = {};
const ntfyFehler = {};
async function ntfyAn(person, nachricht) {
  const kanal = NTFY[person];
  if (!kanal) return 0;
  let status = 0;
  try {
    // JSON an die Wurzel-Adresse (docs.ntfy.sh/publish): UTF-8 im Körper statt in Kopfzeilen.
    const r = await fetch(NTFY_URL + "/", {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: kanal, title: nachricht.titel, message: nachricht.text, ...(PUSH_SUB.startsWith("https://") && process.env.PUSH_SUB ? { click: PUSH_SUB } : {}) }),
    });
    status = r.status;
  } catch { status = 0; }
  if (status >= 200 && status < 300) { ntfyGesendet[person] = new Date().toISOString(); ntfyFehler[person] = ""; console.log(`ntfy an ${person} gesendet`); }
  else { ntfyFehler[person] = new Date().toISOString(); console.error(`ntfy für ${person}: ${status || "keine Verbindung"}`); }
  pushVersion += 1;
  return status;
}

async function pushAn(abo, nachricht) {
  const id = crypto.randomUUID();
  abo.versand = { id, zeit: new Date().toISOString() };
  abosSpeichern();
  nachricht = { ...nachricht, id };
  try {
    const r = await fetch(abo.endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: vapidKopf(abo.endpoint, VAPID, PUSH_SUB), TTL: "86400", Urgency: "normal", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream" },
      body: verschluesseln(JSON.stringify(nachricht), abo),
    });
    if (r.ok) console.log(`Mitteilung an ${abo.person} gesendet (${new URL(abo.endpoint).hostname}, HTTP ${r.status})`);
    if (r.status === 404 || r.status === 410) { // Abo abgelaufen oder am Handy abgeschaltet
      console.warn(`Mitteilung an ${abo.person}: Abo ungültig (HTTP ${r.status}) – am Handy abgeschaltet oder abgelaufen`);
      abos = abos.filter((a) => a.endpoint !== abo.endpoint);
      if (!abos.some((a) => a.person === abo.person)) weg[abo.person] = new Date().toISOString();
      abosSpeichern();
    } else if (!r.ok) {
      console.error(`Mitteilung an ${abo.person} (${new URL(abo.endpoint).hostname}): HTTP ${r.status}`, (await r.text()).slice(0, 200));
    }
    return r.status;
  } catch (e) {
    console.error(`Mitteilung an ${abo.person} (${new URL(abo.endpoint).hostname}) fehlgeschlagen:`, e.message);
    return 0;
  }
}

/** Neue Aufgaben und Termine an die Person melden, für die sie sind (nicht an den, der sie eingetragen hat). */
function benachrichtigen(art, eintraege, von) {
  for (const e of eintraege) {
    if (!e.wer || e.wer === von) continue;
    const n = mitteilung(art, e, von);
    if (!n) continue;
    for (const abo of abos.filter((a) => a.person === e.wer)) pushAn(abo, n);
    ntfyAn(e.wer, n);
  }
}

// ---------- Kalender: ICS schreiben und (optional) zu Strato ----------

let kalenderTimer = null;
function kalenderPlanen(ms = 20000) {
  clearTimeout(kalenderTimer);
  kalenderTimer = setTimeout(kalenderSchreiben, ms); // mehrere Änderungen kurz hintereinander = ein Upload
}

function kalenderSchreiben() {
  const dateien = kalenderDateien(stand.termine, PERSONEN);
  for (const { datei, inhalt } of dateien) {
    const ziel = path.join(DATEN, datei);
    fs.writeFileSync(ziel + ".tmp", inhalt);
    fs.renameSync(ziel + ".tmp", ziel);
  }
  if (!SFTP_URL) return;
  if (!SFTP_PASS || !SFTP_HOSTKEY) {
    Object.assign(kalender, { stand: "fehler", zeit: new Date().toISOString(), meldung: "STRATO_SFTP_PASS oder STRATO_HOSTKEY_SHA256 fehlt" });
    return;
  }
  // Passwort über stdin (-K -), damit es nicht in der Prozessliste steht. Hostschlüssel fest geprüft.
  // Alle Dateien in einem Aufruf (eine Verbindung) in denselben Ordner wie STRATO_SFTP_URL.
  const ordner = SFTP_URL.slice(0, SFTP_URL.lastIndexOf("/") + 1);
  const paare = dateien.flatMap(({ datei }) => ["-T", path.join(DATEN, datei), ordner + datei]);
  const curl = spawn("curl", ["--silent", "--show-error", "--max-time", "120", "--hostpubsha256", SFTP_HOSTKEY, "-K", "-", ...paare], { stdio: ["pipe", "ignore", "pipe"] });
  let fehler = "";
  curl.stderr.on("data", (d) => { fehler += d; });
  curl.on("error", (e) => { fehler += e.message; });
  curl.on("close", (code) => {
    Object.assign(kalender, { stand: code === 0 ? "ok" : "fehler", zeit: new Date().toISOString(), meldung: code === 0 ? "" : fehler.trim().slice(0, 200) || `curl ${code}` });
    if (code !== 0) { console.error("Strato-Upload fehlgeschlagen:", kalender.meldung); kalenderPlanen(10 * 60000); }
    else console.log(`Kalender zu Strato übertragen (${dateien.length} Dateien, ${stand.termine.length} Termine)`);
  });
  const benutzer = decodeURIComponent(new URL(SFTP_URL).username);
  curl.stdin.end(`user = "${benutzer.replace(/["\\]/g, "\\$&")}:${SFTP_PASS.replace(/["\\]/g, "\\$&")}"\n`);
}

// ---------- Mistral ----------

const anfragen = [];
function zuViele() {
  const jetzt = Date.now();
  while (anfragen.length && jetzt - anfragen[0] > 60000) anfragen.shift();
  if (anfragen.length >= 20) return true;
  anfragen.push(jetzt);
  return false;
}

/** Bildformat an den ersten Bytes erkennen (nicht dem Content-Type glauben). */
function bildTyp(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return "";
}

/** Text → geprüfte Einträge. */
async function erkennen(text) {
  if (!MISTRAL_KEY) throw Object.assign(new Error("Kein Mistral-Schlüssel auf dem Pi"), { status: 503 });
  if (zuViele()) throw Object.assign(new Error("Zu viele Anfragen – kurz warten"), { status: 429 });
  const r = await fetch(MISTRAL_URL, {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${MISTRAL_KEY}` },
    body: JSON.stringify({
      model: MISTRAL_MODEL, temperature: 0, max_tokens: 3000,
      messages: [{ role: "system", content: anweisung(PERSONEN) }, { role: "user", content: text }],
      response_format: { type: "json_schema", json_schema: { name: "familie", schema: SCHEMA, strict: true } },
    }),
  });
  if (!r.ok) {
    console.error("Mistral HTTP", r.status, (await r.text()).slice(0, 300));
    throw Object.assign(new Error(`Mistral antwortet mit HTTP ${r.status}`), { status: 502 });
  }
  const daten = await r.json();
  let roh;
  try { roh = JSON.parse(daten?.choices?.[0]?.message?.content); } catch { throw Object.assign(new Error("Mistral-Antwort nicht lesbar"), { status: 502 }); }
  const geprueft = pruefeErkennung(roh, PERSONEN);
  const verworfen = (Array.isArray(roh?.termine) ? roh.termine.length : 0) - geprueft.termine.length;
  if (verworfen > 0) console.warn(`${verworfen} Termin(e) verworfen, Datum/Uhrzeit von Mistral:`, roh.termine.map((t) => `${t?.datum}/${t?.uhrzeit}`).join(", "));
  return geprueft;
}

/** Foto → abgeschriebener Text (Schritt 1). Das Foto wird nur weitergereicht, nie gespeichert. */
async function fotoAbschreiben(bild) {
  if (!MISTRAL_KEY) throw Object.assign(new Error("Kein Mistral-Schlüssel auf dem Pi"), { status: 503 });
  if (zuViele()) throw Object.assign(new Error("Zu viele Anfragen – kurz warten"), { status: 429 });
  if (BILD_MODEL.startsWith("mistral-ocr")) return fotoOcr(bild);
  const r = await fetch(MISTRAL_URL, {
    method: "POST",
    signal: AbortSignal.timeout(60000),
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${MISTRAL_KEY}` },
    body: JSON.stringify({
      model: BILD_MODEL, temperature: 0, max_tokens: 1500,
      messages: [{ role: "system", content: FOTO_ANWEISUNG }, {
        role: "user",
        content: [{ type: "text", text: "Schreib ab, was auf diesem Foto steht." }, { type: "image_url", image_url: `data:${bild.typ};base64,${bild.daten.toString("base64")}` }],
      }],
    }),
  });
  if (!r.ok) {
    console.error("Mistral (Foto) HTTP", r.status, (await r.text()).slice(0, 300));
    throw Object.assign(new Error(`Mistral antwortet mit HTTP ${r.status}`), { status: 502 });
  }
  const inhalt = (await r.json().catch(() => null))?.choices?.[0]?.message?.content;
  if (typeof inhalt !== "string") throw Object.assign(new Error("Mistral-Antwort nicht lesbar"), { status: 502 });
  console.log(`Foto abgeschrieben mit ${BILD_MODEL}: ${inhalt.length} Zeichen`); // nur Länge, nie den Text
  return inhalt.replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, GRENZEN.text);
}

/** Foto → Text über Mistral OCR (POST /v1/ocr, ein Bild = eine Seite, Text in pages[].markdown). */
async function fotoOcr(bild) {
  const r = await fetch(OCR_URL, {
    method: "POST",
    signal: AbortSignal.timeout(60000),
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${MISTRAL_KEY}` },
    body: JSON.stringify({ model: BILD_MODEL, document: { type: "image_url", image_url: `data:${bild.typ};base64,${bild.daten.toString("base64")}` } }),
  });
  if (!r.ok) {
    console.error("Mistral OCR HTTP", r.status, (await r.text()).slice(0, 300));
    throw Object.assign(new Error(`Mistral OCR antwortet mit HTTP ${r.status}`), { status: 502 });
  }
  const seiten = (await r.json().catch(() => null))?.pages;
  if (!Array.isArray(seiten)) throw Object.assign(new Error("Antwort von Mistral OCR nicht lesbar"), { status: 502 });
  const text = seiten.map((s) => (typeof s?.markdown === "string" ? s.markdown : "")).join("\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // Bild-Verweise aus dem Markdown
    .replace(/^#+\s*/gm, "").replace(/\*\*|__/g, "");
  console.log(`Foto abgeschrieben mit ${BILD_MODEL}: ${text.length} Zeichen`); // nur Länge, nie den Text
  return text.replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, GRENZEN.text);
}

/** Sprache → Text über Voxtral. Die Aufnahme wird nur weitergereicht, nie gespeichert. */
async function abschreiben(audio, typ) {
  if (!MISTRAL_KEY) throw Object.assign(new Error("Kein Mistral-Schlüssel auf dem Pi"), { status: 503 });
  if (zuViele()) throw Object.assign(new Error("Zu viele Anfragen – kurz warten"), { status: 429 });
  const form = new FormData();
  form.append("model", STT_MODEL);
  form.append("language", "de");
  form.append("file", new Blob([audio], { type: typ }), `aufnahme.${AUDIO_TYPEN[typ]}`);
  const r = await fetch(STT_URL, {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: { Accept: "application/json", Authorization: `Bearer ${MISTRAL_KEY}` },
    body: form,
  });
  if (!r.ok) {
    console.error("Voxtral HTTP", r.status, (await r.text()).slice(0, 300));
    throw Object.assign(new Error(`Spracherkennung antwortet mit HTTP ${r.status}`), { status: 502 });
  }
  const daten = await r.json().catch(() => null);
  if (typeof daten?.text !== "string") throw Object.assign(new Error("Antwort der Spracherkennung nicht lesbar"), { status: 502 });
  return daten.text.replace(/\s+/g, " ").trim().slice(0, GRENZEN.text);
}

// ---------- HTTP ----------

function json(res, status, obj, extra = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra });
  res.end(JSON.stringify(obj));
}

function koerper(req) {
  return new Promise((ok, nein) => {
    let n = 0;
    const teile = [];
    req.on("data", (d) => {
      n += d.length;
      if (n <= 64 * 1024) teile.push(d); // Rest wird nur noch gelesen und verworfen
      else if (n > 1024 * 1024) req.destroy();
    });
    req.on("end", () => {
      if (n > 64 * 1024) return nein(Object.assign(new Error("Zu groß"), { status: 413 }));
      try { ok(JSON.parse(Buffer.concat(teile).toString("utf8") || "{}")); } catch { nein(Object.assign(new Error("Kein JSON"), { status: 400 })); }
    });
    req.on("error", nein);
  });
}

function rohKoerper(req, max) {
  return new Promise((ok, nein) => {
    let n = 0;
    const teile = [];
    req.on("data", (d) => {
      n += d.length;
      if (n <= max) teile.push(d);
      else if (n > max * 2) req.destroy();
    });
    req.on("end", () => (n > max ? nein(Object.assign(new Error("Aufnahme zu lang"), { status: 413 })) : ok(Buffer.concat(teile))));
    req.on("error", nein);
  });
}

function oeffentlicherStand() {
  return { ...stand, personen: PERSONEN, kalender, erkennung: Boolean(MISTRAL_KEY), push: pushUebersicht(), pinNoetig: Boolean(ELTERN_PIN), warnungAn: WARNUNG_AN.length ? WARNUNG_AN : PERSONEN };
}

const TYPEN = { ".mjs": "text/javascript; charset=utf-8", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml" };

function statisch(res, pfad) {
  const datei = path.normalize(path.join(OEFFENTLICH, pfad === "/" ? "index.html" : pfad));
  if (!datei.startsWith(OEFFENTLICH + path.sep)) return json(res, 404, { fehler: "Nicht gefunden" });
  fs.readFile(datei, (err, inhalt) => {
    if (err) return json(res, 404, { fehler: "Nicht gefunden" });
    res.writeHead(200, { "content-type": TYPEN[path.extname(datei)] || "application/octet-stream", "cache-control": "no-cache" });
    res.end(inhalt);
  });
}

function neu(art, eintrag, von) {
  return { id: crypto.randomUUID(), ...eintrag, ...(art === "termine" ? {} : { erledigt: false }), von, zeit: new Date().toISOString() };
}

const browserMeldungen = []; // Zeitpunkte der letzten Browser-Meldungen (Bremse)

async function api(req, res, url) {
  const p = url.pathname;
  if (req.method === "GET" && p === "/api/stand") {
    const etag = `"${stand.version}-${kalender.stand}-${pushVersion}"`;
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag }); return res.end(); }
    return json(res, 200, oeffentlicherStand(), { etag });
  }
  if (req.method === "GET" && p === "/api/push/schluessel") return json(res, 200, { schluessel: oeffentlich(VAPID) });
  // Schreibende Anfragen nur mit eigenem Kopf: fremde Webseiten können ihn ohne CORS-Freigabe nicht setzen.
  if (req.headers["x-kisros"] !== "1") return json(res, 403, { fehler: "Nicht erlaubt" });
  if (req.method === "POST" && p === "/api/sprache") {
    const typ = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (!AUDIO_TYPEN[typ]) return json(res, 415, { fehler: "Unbekanntes Tonformat" });
    const audio = await rohKoerper(req, AUDIO_MAX);
    if (audio.length < 100) return json(res, 400, { fehler: "Keine Aufnahme" });
    return json(res, 200, { text: await abschreiben(audio, typ) });
  }
  if (req.method === "POST" && p === "/api/foto") {
    const bild = await rohKoerper(req, BILD_MAX);
    const typ = bildTyp(bild);
    if (!typ || !BILD_TYPEN.includes(typ)) return json(res, 415, { fehler: "Kein Foto (JPEG, PNG oder WebP)" });
    return json(res, 200, { text: await fotoAbschreiben({ typ, daten: bild }) });
  }
  const k = await koerper(req);
  const von = PERSONEN.includes(k.von) ? k.von : "";

  if (req.method === "POST" && p === "/api/erkennen") {
    const text = String(k.text ?? "").trim().slice(0, GRENZEN.text);
    if (!text) return json(res, 400, { fehler: "Kein Text" });
    const ergebnis = await erkennen(text);
    // Nur Zahlen, nie den Text.
    console.log(`Erkannt für ${von || "?"} (${text.length} Zeichen): ${ergebnis.einkauf?.length || 0} Einkauf, ${ergebnis.aufgaben?.length || 0} Aufgaben, ${ergebnis.termine?.length || 0} Termine`);
    return json(res, 200, ergebnis);
  }
  if (req.method === "POST" && p === "/api/push/anmelden") {
    if (!von) return json(res, 400, { fehler: "Erst „Wer bist du?“ wählen" });
    const abo = pruefeAbo(k.abo, PUSH_TEST_URL);
    if (!abo) return json(res, 400, { fehler: "Dieser Browser nutzt einen nicht freigegebenen Push-Dienst" });
    const alt = abos.find((a) => a.endpoint === abo.endpoint);
    if (alt && alt.person !== von && !pinOk(k.pin)) return json(res, 403, { fehler: `PIN falsch – dieses Handy bleibt bei ${alt.person}` });
    abos = abos.filter((a) => a.endpoint !== abo.endpoint).concat({ ...alt, ...abo, person: von, zeit: alt?.person === von ? alt.zeit : new Date().toISOString() }).slice(-50);
    delete weg[von];
    abosSpeichern();
    console.log(`Handy für ${von} zu Mitteilungen angemeldet (${new URL(abo.endpoint).hostname}${alt && alt.person !== von ? `, vorher ${alt.person}` : ""})`);
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/push/abmelden") {
    if (!pinOk(k.pin)) return json(res, 403, { fehler: "PIN falsch" });
    abos = abos.filter((a) => a.endpoint !== String(k.endpoint ?? ""));
    abosSpeichern();
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/push/quittung") {
    // Der Service Worker bestätigt, dass die Mitteilung auf dem Handy angezeigt wurde.
    const abo = abos.find((a) => a.endpoint === String(k.endpoint ?? ""));
    if (abo && abo.versand?.id === String(k.id ?? "")) {
      abo.quittung = new Date().toISOString();
      abosSpeichern();
      console.log(`Mitteilung bei ${abo.person} angekommen`);
    }
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/protokoll") {
    // Fehler, die nur im Browser sichtbar sind (Mikrofon, Push, Netz). Kurz, ohne Steuerzeichen, gebremst.
    const jetzt = Date.now();
    while (browserMeldungen.length && jetzt - browserMeldungen[0] > 600000) browserMeldungen.shift();
    if (browserMeldungen.length >= 30) return json(res, 429, { fehler: "Zu viele Meldungen" });
    browserMeldungen.push(jetzt);
    const ua = String(req.headers["user-agent"] || "");
    const geraet = /iPhone|iPad/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : "anderes Gerät";
    const text = String(k.text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
    if (text) console.warn(`Browser ${von || "?"} (${geraet}${k.app ? ", Home-Bildschirm" : ""}): ${text}`);
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/push/test") {
    const meine = abos.filter((a) => a.endpoint === String(k.endpoint ?? ""));
    if (!meine.length && von && NTFY[von]) {
      const status = await ntfyAn(von, { titel: "🔔 Kisros", text: `Mitteilungen für ${von} über ntfy funktionieren.` });
      return status >= 200 && status < 300 ? json(res, 200, { ok: true }) : json(res, 502, { fehler: `ntfy auf dem Pi antwortet mit ${status || "keiner Verbindung"}` });
    }
    if (!meine.length) return json(res, 404, { fehler: "Dieses Handy ist nicht angemeldet" });
    const status = await pushAn(meine[0], { titel: "🔔 Kisros", text: `Mitteilungen für ${meine[0].person} funktionieren.` });
    return status >= 200 && status < 300 ? json(res, 200, { ok: true }) : json(res, 502, { fehler: `Push-Dienst antwortet mit ${status || "keiner Verbindung"}` });
  }
  if (req.method === "POST" && p === "/api/eintraege") {
    const geprueft = pruefeErkennung(k, PERSONEN);
    aendern((s) => {
      for (const art of Object.keys(ARTEN)) {
        // Derselbe Termin (Titel, Tag, Uhrzeit) zweimal übernommen = einmal speichern.
        const schon = (t) => s.termine.some((x) => x.titel.toLowerCase() === t.titel.toLowerCase() && x.datum === t.datum && x.uhrzeit === t.uhrzeit);
        const dazu = art === "termine" ? geprueft.termine.filter((t) => !schon(t)) : geprueft[art];
        s[art].push(...dazu.map((e) => neu(art, e, von)));
        benachrichtigen(art, dazu, von);
        s[art] = s[art].slice(-GRENZEN.liste);
      }
    });
    return json(res, 200, oeffentlicherStand());
  }
  const m = p.match(/^\/api\/(einkauf|aufgaben|termine)\/([0-9a-f-]{36})$/);
  if (m) {
    const [, art, id] = m;
    const i = stand[art].findIndex((e) => e.id === id);
    if (i < 0) return json(res, 404, { fehler: "Eintrag nicht gefunden" });
    if (req.method === "DELETE") {
      aendern((s) => { s[art].splice(i, 1); });
      return json(res, 200, oeffentlicherStand());
    }
    if (req.method === "PATCH") {
      const alt = stand[art][i];
      const geaendert = ARTEN[art]({ ...alt, ...k.felder }, PERSONEN);
      if (!geaendert) return json(res, 400, { fehler: "Ungültige Angaben" });
      const erledigt = art === "termine" ? {} : { erledigt: typeof k.felder?.erledigt === "boolean" ? k.felder.erledigt : alt.erledigt };
      aendern((s) => { s[art][i] = { ...alt, ...geaendert, ...erledigt }; });
      if (geaendert.wer && geaendert.wer !== alt.wer) benachrichtigen(art, [geaendert], von); // neu zugeteilt
      return json(res, 200, oeffentlicherStand());
    }
  }
  if (req.method === "POST" && p === "/api/aufraeumen") {
    const art = k.art === "aufgaben" ? "aufgaben" : "einkauf";
    aendern((s) => { s[art] = s[art].filter((e) => !e.erledigt); });
    return json(res, 200, oeffentlicherStand());
  }
  return json(res, 404, { fehler: "Unbekannt" });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (req.method !== "GET") return json(res, 405, { fehler: "Nicht erlaubt" });
    if (/^\/familie(-[a-z0-9-]+)?\.ics$/.test(url.pathname)) {
      const d = kalenderDateien(stand.termine, PERSONEN).find((x) => "/" + x.datei === url.pathname);
      if (!d) return json(res, 404, { fehler: "Nicht gefunden" });
      res.writeHead(200, { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store" });
      return res.end(d.inhalt);
    }
    return statisch(res, url.pathname);
  } catch (e) {
    if (!e.status) console.error(e);
    else if (url.pathname.startsWith("/api/")) console.warn(`${req.method} ${url.pathname} → ${e.status}: ${e.message}`);
    json(res, e.status || 500, { fehler: e.status ? e.message : "Fehler auf dem Pi" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Kisros Super-App auf http://${HOST}:${PORT} · ${PERSONEN.length} Personen · Mistral ${MISTRAL_KEY ? "an" : "aus"} · Strato ${SFTP_URL ? "an" : "aus"}`);
  alteTermineAufraeumen();
  kalenderPlanen(1000); // beim Start einmal schreiben
  setInterval(() => { alteTermineAufraeumen(); kalenderPlanen(1000); }, 6 * 3600000).unref(); // alle 6 Stunden zur Sicherheit
});
