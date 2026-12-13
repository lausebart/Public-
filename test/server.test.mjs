// Startet den Dienst mit einem nachgebauten Mistral und prüft die Schnittstelle.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HIER = path.dirname(fileURLToPath(import.meta.url));
let mistralAntwort = { einkauf: [], aufgaben: [], termine: [] };
let letzteAnfrage = null;
let letzteSprache = null;
let letzteOcr = null;
const ntfyEingang = [];
const pushEingang = [];

const mistral = http.createServer((req, res) => {
  let b = "";
  req.on("data", (d) => { b += d; });
  req.on("end", () => {
    if (req.url.startsWith("/push/")) {
      pushEingang.push({ url: req.url, kopf: req.headers, laenge: Buffer.byteLength(b, "latin1") });
      res.writeHead(req.url === "/push/weg" ? 410 : 201);
      return res.end();
    }
    if (req.url === "/ntfy/") {
      ntfyEingang.push(JSON.parse(b));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end("{}");
    }
    if (req.url === "/v1/ocr") {
      letzteOcr = JSON.parse(b);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ pages: [{ index: 0, markdown: "# Einkauf\n\n**Käse**\nWurst ![img-0.jpeg](img-0.jpeg)" }], model: "mistral-ocr-4-1" }));
    }
    if (req.url === "/v1/audio/transcriptions") {
      letzteSprache = { kopf: req.headers, koerper: b };
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ text: "  Ich brauche\n26 Bananen. ", language: "de", model: "voxtral-mini-latest" }));
    }
    letzteAnfrage = { kopf: req.headers, koerper: JSON.parse(b) };
    const foto = Array.isArray(letzteAnfrage.koerper.messages[1]?.content);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: foto ? "29.12.26\n\n\n12:30   Zahnarzt" : JSON.stringify(mistralAntwort) } }] }));
  });
});

let basis;
let dienst;
const daten = fs.mkdtempSync(path.join(os.tmpdir(), "kisros-super-"));

test.before(async () => {
  await new Promise((ok) => mistral.listen(0, "127.0.0.1", ok));
  const port = 20000 + Math.floor(Math.random() * 20000);
  dienst = spawn(process.execPath, [path.join(HIER, "..", "server.mjs")], {
    env: { ...process.env, PORT: String(port), STATE_DIRECTORY: daten, PERSONEN: "Max, Lena", MISTRAL_API_KEY: "test-schluessel", MISTRAL_URL: `http://127.0.0.1:${mistral.address().port}/v1/chat/completions`, MISTRAL_STT_URL: `http://127.0.0.1:${mistral.address().port}/v1/audio/transcriptions`, PUSH_TEST_URL: `http://127.0.0.1:${mistral.address().port}/push/`, ELTERN_PIN: "4711", STRATO_SFTP_URL: "" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((ok) => dienst.stdout.once("data", ok));
  basis = `http://127.0.0.1:${port}`;
});

test.after(() => { dienst.kill(); mistral.close(); fs.rmSync(daten, { recursive: true, force: true }); });

const senden = (methode, pfad, koerper, kopf = { "X-Kisros": "1" }) =>
  fetch(basis + pfad, { method: methode, headers: { "Content-Type": "application/json", ...kopf }, body: koerper ? JSON.stringify(koerper) : undefined });

test("Stand ist anfangs leer und nennt die Personen", async () => {
  const r = await fetch(basis + "/api/stand");
  const s = await r.json();
  assert.deepEqual(s.personen, ["Max", "Lena"]);
  assert.equal(s.einkauf.length, 0);
  assert.equal(s.kalender.stand, "aus");
  const r2 = await fetch(basis + "/api/stand", { headers: { "If-None-Match": r.headers.get("etag") } });
  assert.equal(r2.status, 304);
});

test("Schreiben ohne eigenen Kopf wird abgelehnt", async () => {
  const r = await senden("POST", "/api/eintraege", { einkauf: [{ artikel: "X", menge: 1, einheit: "" }] }, {});
  assert.equal(r.status, 403);
});

test("Erkennen fragt Mistral mit Schlüssel und Schema, prüft die Antwort", async () => {
  mistralAntwort = { einkauf: [{ artikel: "Bananen", menge: 26, einheit: "" }, { artikel: "", menge: 1, einheit: "" }], aufgaben: [], termine: [{ titel: "Zahnarzt", datum: "2026-12-15", uhrzeit: "15:00", dauer: 60, wer: "lena", ort: "" }] };
  const r = await senden("POST", "/api/erkennen", { text: "26 Bananen und Lena Zahnarzt Dienstag 15 Uhr", von: "Max" });
  assert.equal(r.status, 200);
  const e = await r.json();
  assert.equal(e.einkauf.length, 1);
  assert.equal(e.termine[0].wer, "Lena");
  assert.equal(letzteAnfrage.kopf.authorization, "Bearer test-schluessel");
  assert.equal(letzteAnfrage.koerper.response_format.type, "json_schema");
  assert.match(letzteAnfrage.koerper.messages[0].content, /Max, Lena/);
  assert.equal(letzteAnfrage.koerper.messages[1].content, "26 Bananen und Lena Zahnarzt Dienstag 15 Uhr");
  // Erkennen speichert nichts
  assert.equal((await (await fetch(basis + "/api/stand")).json()).einkauf.length, 0);
});

test("Übernehmen, abhaken, ändern, aufräumen, löschen", async () => {
  let s = await (await senden("POST", "/api/eintraege", {
    von: "Max",
    einkauf: [{ artikel: "Milch", menge: 2, einheit: "l" }, { artikel: "Brot", menge: 1, einheit: "" }],
    termine: [{ titel: "Elternabend", datum: "2026-12-17", uhrzeit: "19:30", dauer: 60, wer: "", ort: "Schule" }],
  })).json();
  assert.equal(s.einkauf.length, 2);
  assert.equal(s.einkauf[0].von, "Max");
  assert.equal(s.einkauf[0].erledigt, false);
  const milch = s.einkauf[0].id;
  s = await (await senden("PATCH", `/api/einkauf/${milch}`, { felder: { erledigt: true } })).json();
  assert.equal(s.einkauf[0].erledigt, true);
  assert.equal(s.einkauf[0].artikel, "Milch");
  s = await (await senden("PATCH", `/api/einkauf/${s.einkauf[1].id}`, { felder: { artikel: "Vollkornbrot", menge: 2 } })).json();
  assert.equal(s.einkauf[1].artikel, "Vollkornbrot");
  assert.equal(s.einkauf[1].menge, 2);
  assert.equal((await senden("PATCH", `/api/einkauf/${s.einkauf[1].id}`, { felder: { artikel: "" } })).status, 400);
  s = await (await senden("POST", "/api/aufraeumen", { art: "einkauf" })).json();
  assert.deepEqual(s.einkauf.map((e) => e.artikel), ["Vollkornbrot"]);
  s = await (await senden("DELETE", `/api/einkauf/${s.einkauf[0].id}`)).json();
  assert.equal(s.einkauf.length, 0);
  assert.equal((await senden("DELETE", "/api/einkauf/00000000-0000-0000-0000-000000000000")).status, 404);
  // auf der Platte gespeichert
  assert.equal(JSON.parse(fs.readFileSync(path.join(daten, "stand.json"), "utf8")).termine.length, 1);
});

test("Kalender als ICS abrufbar", async () => {
  const r = await fetch(basis + "/familie.ics");
  assert.equal(r.headers.get("content-type"), "text/calendar; charset=utf-8");
  const t = await r.text();
  assert.match(t, /SUMMARY:Elternabend/);
  assert.match(t, /LOCATION:Schule/);
});

test("Statische Dateien, kein Ausbruch aus dem Ordner", async () => {
  assert.equal((await fetch(basis + "/")).status, 200);
  assert.equal((await fetch(basis + "/app.js")).headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal((await fetch(basis + "/..%2fserver.mjs")).status, 404);
  assert.equal((await fetch(basis + "/../server.mjs")).status, 404);
});

test("Zu großer Körper wird abgelehnt", async () => {
  const r = await senden("POST", "/api/erkennen", { text: "x".repeat(70000) });
  assert.equal(r.status, 413);
});

test("Sprache wird an Voxtral weitergereicht und als Text zurückgegeben", async () => {
  const audio = Buffer.alloc(2000, 7);
  const sprache = (typ, koerper = audio, kopf = { "X-Kisros": "1" }) =>
    fetch(basis + "/api/sprache", { method: "POST", headers: { "Content-Type": typ, ...kopf }, body: koerper });
  const r = await sprache("audio/webm;codecs=opus");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { text: "Ich brauche 26 Bananen." });
  assert.equal(letzteSprache.kopf.authorization, "Bearer test-schluessel");
  assert.match(letzteSprache.kopf["content-type"], /^multipart\/form-data/);
  assert.match(letzteSprache.koerper, /name="model"\r\n\r\nvoxtral-mini-latest/);
  assert.match(letzteSprache.koerper, /name="language"\r\n\r\nde/);
  assert.match(letzteSprache.koerper, /filename="aufnahme\.webm"/);
  assert.equal((await sprache("audio/mp4")).status, 200);
  assert.match(letzteSprache.koerper, /filename="aufnahme\.m4a"/);
  assert.equal((await sprache("audio/webm", audio, {})).status, 403);
  assert.equal((await sprache("text/plain")).status, 415);
  assert.equal((await sprache("audio/webm", Buffer.alloc(10))).status, 400);
  assert.equal((await sprache("audio/webm", Buffer.alloc(4 * 1024 * 1024 + 1))).status, 413);
  // nichts gespeichert
  assert.equal((await (await fetch(basis + "/api/stand")).json()).einkauf.length, 0);
});

test("Derselbe Termin zweimal übernommen wird nur einmal gespeichert", async () => {
  const termin = { titel: "Party bei Friedrich", datum: "2026-12-26", uhrzeit: "13:00", dauer: 60, wer: "", ort: "" };
  await senden("POST", "/api/eintraege", { termine: [termin] });
  const s = await (await senden("POST", "/api/eintraege", { termine: [{ ...termin, titel: "party bei friedrich" }, { ...termin, uhrzeit: "15:00" }] })).json();
  assert.equal(s.termine.filter((t) => t.datum === "2026-12-26").length, 2);
});

test("Kalender je Person abrufbar, unbekannte nicht", async () => {
  await senden("POST", "/api/eintraege", { termine: [{ titel: "Zahnarzt", datum: "2026-12-15", uhrzeit: "15:00", dauer: 30, wer: "Lena", ort: "" }] });
  const lena = await (await fetch(basis + "/familie-lena.ics")).text();
  assert.match(lena, /SUMMARY:Zahnarzt\r\n/);
  assert.doesNotMatch(await (await fetch(basis + "/familie.ics")).text(), /Zahnarzt/);
  assert.equal((await fetch(basis + "/familie-niemand.ics")).status, 404);
});

test("Push: anmelden, Aufgabe für Lena meldet Lena, nicht Max; abgelaufene Abos fliegen raus", async () => {
  const crypto = await import("node:crypto");
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const keys = { p256dh: ecdh.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") };
  const mock = `http://127.0.0.1:${mistral.address().port}/push/`;
  const schluessel = await (await fetch(basis + "/api/push/schluessel")).json();
  assert.equal(Buffer.from(schluessel.schluessel, "base64url").length, 65);
  assert.equal((await senden("POST", "/api/push/anmelden", { von: "Lena", abo: { endpoint: "https://evil.example/x", keys } })).status, 400);
  assert.equal((await senden("POST", "/api/push/anmelden", { abo: { endpoint: mock + "lena", keys } })).status, 400); // ohne Person
  assert.equal((await senden("POST", "/api/push/anmelden", { von: "Lena", abo: { endpoint: mock + "lena", keys } })).status, 200);
  assert.equal((await senden("POST", "/api/push/anmelden", { von: "Max", abo: { endpoint: mock + "weg", keys } })).status, 200);
  pushEingang.length = 0;
  await senden("POST", "/api/eintraege", { von: "Max", aufgaben: [{ text: "Müll rausbringen", wer: "Lena" }, { text: "Selbst", wer: "Max" }] });
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(pushEingang.length, 1);
  assert.equal(pushEingang[0].url, "/push/lena");
  assert.equal(pushEingang[0].kopf["content-encoding"], "aes128gcm");
  assert.match(pushEingang[0].kopf.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
  assert.ok(pushEingang[0].laenge > 86);
  // Test an Max: Dienst antwortet 410 → Abo wird gelöscht
  assert.equal((await senden("POST", "/api/push/test", { endpoint: mock + "weg" })).status, 502);
  assert.equal((await senden("POST", "/api/push/test", { endpoint: mock + "weg" })).status, 404);
  assert.equal((await senden("POST", "/api/push/test", { endpoint: mock + "lena" })).status, 200);
  // Empfangsbestätigung: nur mit passender Kennung
  const status = async () => (await (await fetch(basis + "/api/stand")).json()).push.find((x) => x.person === "Lena");
  let lena = await status();
  assert.equal(lena.geraete, 1);
  assert.ok(lena.gesendet);
  assert.equal(lena.bestaetigt, "");
  await senden("POST", "/api/push/quittung", { endpoint: mock + "lena", id: "falsch" });
  assert.equal((await status()).bestaetigt, "");
  // Kennung steckt verschlüsselt in der Nachricht; der Test holt sie sich über die Datei des Dienstes
  const gespeichert = JSON.parse(fs.readFileSync(path.join(daten, "push.json"), "utf8"));
  const id = gespeichert.abos.find((a) => a.person === "Lena").versand.id;
  await senden("POST", "/api/push/quittung", { endpoint: mock + "lena", id });
  lena = await status();
  assert.ok(lena.bestaetigt >= lena.gesendet);
  // Max hat sich am Handy abgemeldet (410) → steht als „weg“ in der Übersicht
  const max = (await (await fetch(basis + "/api/stand")).json()).push.find((x) => x.person === "Max");
  assert.equal(max.geraete, 0);
  assert.ok(max.weg);
  // Abschalten und Umstellen nur mit Eltern-PIN
  assert.equal((await senden("POST", "/api/push/abmelden", { endpoint: mock + "lena" })).status, 403);
  assert.equal((await senden("POST", "/api/push/abmelden", { endpoint: mock + "lena", pin: "0000" })).status, 403);
  assert.equal((await senden("POST", "/api/push/anmelden", { von: "Max", abo: { endpoint: mock + "lena", keys } })).status, 403);
  assert.equal((await senden("POST", "/api/push/anmelden", { von: "Lena", abo: { endpoint: mock + "lena", keys } })).status, 200); // gleiche Person: ohne PIN
  assert.equal((await senden("POST", "/api/push/abmelden", { endpoint: mock + "lena", pin: "4711" })).status, 200);
  assert.equal((await senden("POST", "/api/push/test", { endpoint: mock + "lena" })).status, 404);
  assert.equal((await (await fetch(basis + "/api/stand")).json()).pinNoetig, true);
});

test("Eltern-PIN: nach 5 Fehlversuchen gesperrt", async () => {
  // (3 Fehlversuche aus dem Push-Test zählen schon mit)
  let letzter;
  for (let i = 0; i < 4; i++) letzter = (await senden("POST", "/api/push/abmelden", { endpoint: "x", pin: "0000" })).status;
  assert.equal(letzter, 429);
  assert.equal((await senden("POST", "/api/push/abmelden", { endpoint: "x", pin: "4711" })).status, 429);
});

test("Foto: JPEG geht als Bild an Mistral, zurück kommt der abgeschriebene Text; anderes wird abgelehnt", async () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]);
  const r = await fetch(basis + "/api/foto", { method: "POST", headers: { "Content-Type": "image/jpeg", "X-Kisros": "1" }, body: jpeg });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { text: "29.12.26\n\n12:30 Zahnarzt" });
  const k = letzteAnfrage.koerper;
  assert.match(k.messages[0].content, /wörtlich ab/);
  assert.equal(k.response_format, undefined);
  assert.equal(k.messages[1].content[1].type, "image_url");
  assert.equal(k.messages[1].content[1].image_url, "data:image/jpeg;base64," + jpeg.toString("base64"));
  // Kein Bild (auch wenn der Kopf es behauptet) → 415; ohne X-Kisros → 403
  assert.equal((await fetch(basis + "/api/foto", { method: "POST", headers: { "Content-Type": "image/jpeg", "X-Kisros": "1" }, body: "<svg>nein</svg>" })).status, 415);
  assert.equal((await fetch(basis + "/api/foto", { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: jpeg })).status, 403);
});

test("Foto über Mistral OCR, wenn MISTRAL_BILD_MODEL ein OCR-Modell ist", async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "kisros-ocr-"));
  const m = `http://127.0.0.1:${mistral.address().port}`;
  const zweiter = spawn(process.execPath, [path.join(HIER, "..", "server.mjs")], {
    env: { ...process.env, PORT: String(port), STATE_DIRECTORY: d2, PERSONEN: "Max", MISTRAL_API_KEY: "k", MISTRAL_BILD_MODEL: "mistral-ocr-latest", MISTRAL_OCR_URL: m + "/v1/ocr", MISTRAL_URL: m + "/v1/chat/completions", STRATO_SFTP_URL: "" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    await new Promise((ok) => zweiter.stdout.once("data", ok));
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 1)]);
    const r = await fetch(`http://127.0.0.1:${port}/api/foto`, { method: "POST", headers: { "Content-Type": "image/jpeg", "X-Kisros": "1" }, body: jpeg });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { text: "Einkauf\n\nKäse\nWurst" });
    assert.deepEqual(letzteOcr, { model: "mistral-ocr-latest", document: { type: "image_url", image_url: "data:image/jpeg;base64," + jpeg.toString("base64") } });
  } finally {
    zweiter.kill();
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

test("ntfy: Aufgabe für Max geht an seinen Kanal, Test-Knopf ohne Web-Push-Abo, Übersicht zeigt ntfy", async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "kisros-ntfy-"));
  const m = `http://127.0.0.1:${mistral.address().port}`;
  const zweiter = spawn(process.execPath, [path.join(HIER, "..", "server.mjs")], {
    env: { ...process.env, PORT: String(port), STATE_DIRECTORY: d2, PERSONEN: "Max, Lena", WARNUNG_AN: "Lena, Unbekannt", NTFY_URL: m + "/ntfy", NTFY_KANAELE: "max=kanal-max-123, Lena=zu", MISTRAL_API_KEY: "k", MISTRAL_URL: m + "/v1/chat/completions", STRATO_SFTP_URL: "" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const b2 = `http://127.0.0.1:${port}`;
  const s2 = (pfad, koerper) => fetch(b2 + pfad, { method: "POST", headers: { "Content-Type": "application/json", "X-Kisros": "1" }, body: JSON.stringify(koerper) });
  try {
    await new Promise((ok) => zweiter.stdout.once("data", ok));
    ntfyEingang.length = 0;
    await s2("/api/eintraege", { von: "Lena", aufgaben: [{ text: "Müll rausbringen", wer: "Max" }, { text: "Selbst", wer: "Lena" }] });
    await new Promise((ok) => setTimeout(ok, 300));
    assert.deepEqual(ntfyEingang, [{ topic: "kanal-max-123", title: "✅ Neue Aufgabe", message: "Müll rausbringen (von Lena)" }]);
    assert.equal((await s2("/api/push/test", { von: "Max" })).status, 200);
    assert.equal(ntfyEingang.at(-1).topic, "kanal-max-123");
    assert.equal((await s2("/api/push/test", { von: "Lena" })).status, 404); // Lenas Kanal „zu“ ist zu kurz → kein ntfy
    const push = (await (await fetch(b2 + "/api/stand")).json()).push;
    assert.equal(push.find((x) => x.person === "Max").ntfy, true);
    assert.ok(push.find((x) => x.person === "Max").ntfyGesendet);
    assert.equal(push.find((x) => x.person === "Lena").ntfy, false);
    // WARNUNG_AN: nur bekannte Personen
    assert.deepEqual((await (await fetch(b2 + "/api/stand")).json()).warnungAn, ["Lena"]);
  } finally {
    zweiter.kill();
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

test("Warnungen ohne WARNUNG_AN: alle Personen", async () => {
  assert.deepEqual((await (await fetch(basis + "/api/stand")).json()).warnungAn, ["Max", "Lena"]);
});

test("Protokoll: Ereignisse ohne Inhalte, Browser-Meldungen bereinigt und gebremst", async () => {
  mistralAntwort = { einkauf: [{ artikel: "Geheimwort", menge: 1, einheit: "" }], aufgaben: [], termine: [] };
  await senden("POST", "/api/erkennen", { text: "Geheimwort kaufen", von: "Lena" });
  assert.equal((await senden("POST", "/api/protokoll", { von: "Lena", text: "Mikrofon\nkaputt\u0007" }, {})).status, 403);
  assert.equal((await senden("POST", "/api/protokoll", { von: "Lena", text: "Mikrofon\nkaputt\u0007", app: true })).status, 200);
  await new Promise((ok) => setTimeout(ok, 100));
  const log = fs.readFileSync(path.join(daten, "protokoll.log"), "utf8");
  assert.match(log, /INFO Erkannt für Lena \(17 Zeichen\): 1 Einkauf, 0 Aufgaben, 0 Termine/);
  assert.doesNotMatch(log, /Geheimwort/); // nie der Text
  assert.match(log, /WARN Browser Lena \(anderes Gerät, Home-Bildschirm\): Mikrofon kaputt\n/);
  for (const z of log.trim().split("\n")) assert.match(z, /^\d{4}-\d\d-\d\dT[\d:.]+Z (INFO|WARN|FEHLER) /); // eine Zeile je Eintrag
  let letzter = 0;
  for (let i = 0; i < 31; i++) letzter = (await senden("POST", "/api/protokoll", { text: `x${i}` })).status;
  assert.equal(letzter, 429);
});
