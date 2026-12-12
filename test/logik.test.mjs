import test from "node:test";
import assert from "node:assert/strict";
import { pruefeErkennung, pruefeTermin, gueltigesDatum, heute, ics, falten, anweisung, kalenderDateien, dateiTeil, monateZurueck, alteTermineEntfernen } from "../lib/logik.mjs";

const P = ["Max", "Lena"];

test("Erkennung: gültige Einträge bleiben, kaputte fallen weg", () => {
  const r = pruefeErkennung({
    einkauf: [{ artikel: " Bananen ", menge: 26, einheit: "" }, { artikel: "", menge: 1, einheit: "" }, { artikel: "Salz", menge: -3, einheit: "Packung" }],
    aufgaben: [{ text: "Müll rausbringen", wer: "max" }, { text: "x", wer: "Fremder" }],
    termine: [{ titel: "Zahnarzt", datum: "2026-12-15", uhrzeit: "15:00", dauer: 0, wer: "Lena", ort: "" }, { titel: "Kaputt", datum: "2026-02-30", uhrzeit: "", dauer: 60, wer: "", ort: "" }],
  }, P);
  assert.deepEqual(r.einkauf, [{ artikel: "Bananen", menge: 26, einheit: "" }, { artikel: "Salz", menge: 1, einheit: "Packung" }]);
  assert.deepEqual(r.aufgaben, [{ text: "Müll rausbringen", wer: "Max" }, { text: "x", wer: "" }]);
  assert.equal(r.termine.length, 1);
  assert.equal(r.termine[0].dauer, 60);
});

test("Erkennung: Unsinn ergibt leere Listen", () => {
  assert.deepEqual(pruefeErkennung(null, P), { einkauf: [], aufgaben: [], termine: [] });
  assert.deepEqual(pruefeErkennung({ einkauf: "x", aufgaben: 5 }, P), { einkauf: [], aufgaben: [], termine: [] });
});

test("Termin: falsche Uhrzeit wird zu ganztägig, Steuerzeichen verschwinden", () => {
  const t = pruefeTermin({ titel: "A\nB", datum: "2026-12-17", uhrzeit: "25:00" }, P);
  assert.equal(t.uhrzeit, "");
  assert.equal(t.titel, "A B");
});

test("Datum prüfen", () => {
  assert.ok(gueltigesDatum("2028-02-29"));
  assert.ok(!gueltigesDatum("2026-02-29"));
  assert.ok(!gueltigesDatum("17.12.2026"));
});

test("Heute in Berlin, auch kurz nach Mitternacht", () => {
  // 23:30 UTC am 12.12. ist in Berlin schon der 13.12.
  assert.equal(heute(new Date("2026-12-12T23:30:00Z")).iso, "2026-12-13");
  assert.match(heute(new Date("2026-12-12T10:00:00Z")).text, /^Samstag, 12\.12\.2026$/);
});

test("Anweisung nennt Datum und Namen", () => {
  const a = anweisung(P, new Date("2026-12-12T10:00:00Z"));
  assert.match(a, /2026-12-12/);
  assert.match(a, /Max, Lena/);
});

test("ICS: Termin mit Uhrzeit, ganztägig, Sonderzeichen, alte fallen weg", () => {
  const text = ics([
    { id: "a1", titel: "Zahnarzt; Kontrolle, kurz", datum: "2026-12-15", uhrzeit: "15:00", dauer: 45, wer: "Lena", ort: "", zeit: "2026-12-12T09:00:00Z" },
    { id: "b2", titel: "Ferien", datum: "2026-12-23", uhrzeit: "", dauer: 60, wer: "", ort: "", zeit: "2026-12-12T09:00:00Z" },
    { id: "c3", titel: "Alt", datum: "2026-10-01", uhrzeit: "", dauer: 60, wer: "", ort: "", zeit: "2026-10-01T09:00:00Z" },
    { id: "d4", titel: "Spät", datum: "2026-12-31", uhrzeit: "23:30", dauer: 60, wer: "", ort: "Zuhause", zeit: "2026-12-12T09:00:00Z" },
  ], new Date("2026-12-12T10:00:00Z"));
  assert.ok(text.startsWith("BEGIN:VCALENDAR\r\n"));
  assert.ok(text.endsWith("END:VCALENDAR\r\n"));
  assert.match(text, /DTSTART;TZID=Europe\/Berlin:20261215T150000\r\n/);
  assert.match(text, /DTEND;TZID=Europe\/Berlin:20261215T154500\r\n/);
  assert.match(text, /SUMMARY:Zahnarzt\\; Kontrolle\\, kurz \(Lena\)/);
  assert.match(text, /DTSTART;VALUE=DATE:20261223\r\nDTEND;VALUE=DATE:20261224/);
  assert.match(text, /DTEND;TZID=Europe\/Berlin:20270101T003000/);
  assert.match(text, /LOCATION:Zuhause/);
  assert.doesNotMatch(text, /UID:c3/);
  assert.equal((text.match(/BEGIN:VEVENT/g) || []).length, 3);
  for (const z of text.split("\r\n")) assert.ok(new TextEncoder().encode(z).length <= 75, z);
});

test("Falten: lange Zeilen mit Umlauten", () => {
  const lang = "SUMMARY:" + "Ä".repeat(100);
  const gefaltet = falten(lang);
  for (const z of gefaltet.split("\r\n")) assert.ok(new TextEncoder().encode(z).length <= 75);
  assert.equal(gefaltet.replace(/\r\n /g, ""), lang);
});

test("Termin: deutsches Datum und kurze Uhrzeiten werden umgewandelt", () => {
  const t = pruefeTermin({ titel: "Party", datum: "27.11.2027", uhrzeit: "14 Uhr", dauer: 150 }, []);
  assert.equal(t.datum, "2027-11-27");
  assert.equal(t.uhrzeit, "14:00");
  assert.equal(t.dauer, 150);
  assert.equal(pruefeTermin({ titel: "X", datum: "2027-01-05", uhrzeit: "9:30" }, []).uhrzeit, "09:30");
  assert.equal(pruefeTermin({ titel: "X", datum: "2027-01-05", uhrzeit: "25:00" }, []).uhrzeit, "");
  assert.equal(pruefeTermin({ titel: "X", datum: "31.02.2027" }, []), null);
  assert.equal(pruefeTermin({ titel: "X", datum: "27.11" }, []), null);
});

test("Kalender: eine Datei für alle und eine je Person", () => {
  const termine = [
    { id: "a", titel: "Elternabend", datum: "2026-12-17", uhrzeit: "19:30", dauer: 60, wer: "", ort: "" },
    { id: "b", titel: "Zahnarzt", datum: "2026-12-15", uhrzeit: "15:00", dauer: 30, wer: "Lena", ort: "" },
    { id: "c", titel: "Training", datum: "2026-12-16", uhrzeit: "", dauer: 60, wer: "Jörg", ort: "" },
  ];
  const d = kalenderDateien(termine, ["Max", "Lena", "Jörg"], new Date("2026-12-12T10:00:00Z"));
  assert.deepEqual(d.map((x) => x.datei), ["familie.ics", "familie-max.ics", "familie-lena.ics", "familie-joerg.ics"]);
  assert.match(d[0].inhalt, /SUMMARY:Elternabend/);
  assert.doesNotMatch(d[0].inhalt, /Zahnarzt|Training/);
  assert.doesNotMatch(d[1].inhalt, /BEGIN:VEVENT/);
  assert.match(d[2].inhalt, /SUMMARY:Zahnarzt\r\n/);
  assert.match(d[2].inhalt, /X-WR-CALNAME:Kisros Lena/);
  assert.match(d[3].inhalt, /SUMMARY:Training/);
  assert.equal(dateiTeil("Anna-Lena Müller"), "anna-lena-mueller");
  assert.deepEqual(kalenderDateien([], ["Ana", "ana", "!!"]).map((x) => x.datei), ["familie.ics", "familie-ana.ics", "familie-ana-2.ics", "familie-person3.ics"]);
});

test("monateZurueck: Monatsende und Jahreswechsel", () => {
  assert.equal(monateZurueck("2026-12-12", 3), "2026-09-12");
  assert.equal(monateZurueck("2026-05-31", 3), "2026-02-28");
  assert.equal(monateZurueck("2028-05-31", 3), "2028-02-29");
  assert.equal(monateZurueck("2027-01-15", 3), "2026-10-15");
});

test("alteTermineEntfernen: älter als 3 Monate fällt weg, Grenze und Zukunft bleiben", () => {
  const t = [{ datum: "2026-09-11" }, { datum: "2026-09-12" }, { datum: "2026-12-01" }, { datum: "2027-03-01" }];
  assert.deepEqual(alteTermineEntfernen(t, new Date("2026-12-12T10:00:00Z")).map((x) => x.datum), ["2026-09-12", "2026-12-01", "2027-03-01"]);
  // Berliner Datum zählt: 31.12. 23:30 UTC ist in Berlin schon der 1.1.
  assert.deepEqual(alteTermineEntfernen([{ datum: "2026-09-30" }, { datum: "2026-10-01" }], new Date("2026-12-31T23:30:00Z")).map((x) => x.datum), ["2026-10-01"]);
});

test("pruefeTermin: TT.MM.JJ mit zweistelligem Jahr", () => {
  assert.equal(pruefeTermin({ titel: "Zahnarzt", datum: "29.12.26", uhrzeit: "12:30" }, []).datum, "2026-12-29");
});
