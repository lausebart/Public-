// Kisros Super-App – Oberfläche. Alle Texte aus dem Stand werden mit textContent gesetzt.
"use strict";
{
  const $ = (id) => document.getElementById(id);
  const ARTEN = ["einkauf", "aufgaben", "termine"];
  const SYMBOL = { einkauf: "🛒", aufgaben: "✅", termine: "📅" };
  let stand = null;
  let etag = "";
  let vorschau = null;
  let bearbeiten = null; // { art, id, felder }
  let ich = merken("kisros-ich");
  let reiter = merken("kisros-reiter") || "einkauf";
  let zuletzt = null;
  let filter = merken("kisros-filter") || "meine"; // Termine: "meine", "alle" oder ein Name
  let alleZeigen = false; // Termine nach den nächsten 4 Wochen aufgeklappt
  const WOCHEN = 4;
  // Farbe je Handy (nur im Browser gemerkt). Werte und Aussehen in style.css ([data-farbe]).
  const FARBEN = { orange: "Orange", blau: "Blau", violett: "Violett", mint: "Mint", rose: "Rosé" };
  function farbeSetzen(f) {
    document.documentElement.dataset.farbe = FARBEN[f] ? f : "orange";
  }
  farbeSetzen(merken("kisros-farbe"));

  function merken(k, v) {
    try { if (v === undefined) return localStorage.getItem(k) || ""; localStorage.setItem(k, v); } catch { return ""; }
    return v;
  }

  function h(tag, attr = {}, ...kinder) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attr)) {
      if (k === "on") for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === "text") el.textContent = v;
      else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
    }
    for (const kind of kinder.flat()) if (kind != null) el.append(kind);
    return el;
  }

  function heuteIso() {
    const t = Object.fromEntries(new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
    return `${t.year}-${t.month}-${t.day}`;
  }

  function tagText(iso) {
    const [j, m, d] = iso.split("-").map(Number);
    const datum = new Date(Date.UTC(j, m - 1, d));
    const wt = new Intl.DateTimeFormat("de-DE", { weekday: "short", timeZone: "UTC" }).format(datum);
    const heute = heuteIso();
    const morgen = new Date(Date.UTC(...heute.split("-").map((x, i) => Number(x) - (i === 1 ? 1 : 0))) + 86400000).toISOString().slice(0, 10);
    const zusatz = iso === heute ? "Heute · " : iso === morgen ? "Morgen · " : "";
    return `${zusatz}${wt}, ${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}.${iso !== heute && j !== Number(heute.slice(0, 4)) ? j : ""}`;
  }

  function mengeText(e) {
    if (e.menge === 1 && !e.einheit) return "";
    return `${String(e.menge).replace(".", ",")}${e.einheit ? " " + e.einheit : ""}`;
  }

  function meldung(text, gut = false) {
    const m = $("meldung");
    m.hidden = !text;
    m.textContent = text || "";
    m.classList.toggle("gut", gut);
    if (text && !gut) protokollieren(text);
  }

  /** Fehler, die nur im Browser sichtbar sind, ins Protokoll auf dem Pi (nur die Meldung, nie Eingaben). */
  let gemeldet = "";
  function protokollieren(text) {
    if (text === gemeldet) return; // dieselbe Meldung nicht im Sekundentakt
    gemeldet = text;
    const app = window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
    fetch("api/protokoll", { method: "POST", headers: { "Content-Type": "application/json", "X-Kisros": "1" }, body: JSON.stringify({ von: ich, text: String(text).slice(0, 300), app }) }).catch(() => {});
  }
  window.addEventListener("error", (ev) => protokollieren(`Skriptfehler: ${ev.message} (${String(ev.filename || "").split("/").pop()}:${ev.lineno})`));
  window.addEventListener("unhandledrejection", (ev) => protokollieren(`Unbehandelt: ${ev.reason?.message || ev.reason}`));

  // ---------- Netz ----------

  async function laden() {
    try {
      const r = await fetch("api/stand", { headers: etag ? { "If-None-Match": etag } : {} });
      zuletzt = new Date();
      if (r.status === 304) return fussZeigen();
      if (!r.ok) throw new Error();
      etag = r.headers.get("etag") || "";
      stand = await r.json();
      zeigen();
    } catch {
      fussZeigen("Keine Verbindung zum Pi – ist Tailscale an?"); // nicht melden: der Pi ist ja nicht erreichbar
    }
  }

  async function schreiben(methode, pfad, koerper) {
    const r = await fetch(pfad, { method: methode, headers: { "Content-Type": "application/json", "X-Kisros": "1" }, body: JSON.stringify({ von: ich, ...koerper }) });
    const daten = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(daten.fehler || `Fehler ${r.status}`);
    return daten;
  }

  async function aendern(methode, pfad, koerper) {
    try {
      stand = await schreiben(methode, pfad, koerper);
      etag = "";
      zeigen();
    } catch (e) {
      meldung(e.message);
    }
  }

  // ---------- Sprechen: Aufnahme → Pi → Voxtral → Text ----------

  const MAX_SEKUNDEN = 60;
  let aufnahme = null; // { rec, teile, uhr, start }

  function tonFormat() {
    for (const t of ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"]) {
      if (MediaRecorder.isTypeSupported?.(t)) return t;
    }
    return "";
  }

  /** Hinweis über dem großen Mikrofon-Knopf; zustand: "" | "laeuft" (Aufnahme) | "arbeitet" (Pi rechnet). */
  function mikroText(text, zustand = "") {
    $("mikro-text").textContent = text;
    $("mikro-text").hidden = !text;
    $("mikro").classList.toggle("laeuft", zustand === "laeuft");
    $("mikro").classList.toggle("arbeitet", zustand === "arbeitet");
  }

  function restText() {
    const rest = MAX_SEKUNDEN - Math.floor((Date.now() - aufnahme.start) / 1000);
    return `${aufnahme.halten && halten === aufnahme.halten ? "Loslassen" : "Tippen"} zum Senden · ${rest} s`;
  }

  // Gedrückt halten = Aufnahme bis zum Loslassen; kurz antippen = Aufnahme bis zum nächsten Tippen.
  let halten = 0; // Zeitpunkt des aktuellen Drucks, 0 = nicht gedrückt
  const HALTEN_MS = 500;

  async function sprechen(druck = 0) {
    if (aufnahme) return aufnahme.rec.stop();
    meldung("");
    let strom;
    try {
      strom = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      return meldung("Kein Zugriff aufs Mikrofon. In den Browser-Einstellungen für diese Seite erlauben.");
    }
    const format = tonFormat();
    const rec = format ? new MediaRecorder(strom, { mimeType: format }) : new MediaRecorder(strom);
    const teile = [];
    rec.ondataavailable = (ev) => { if (ev.data.size) teile.push(ev.data); };
    rec.onstop = async () => {
      clearInterval(aufnahme.uhr);
      aufnahme = null;
      for (const spur of strom.getTracks()) spur.stop(); // Mikrofon sofort frei
      const blob = new Blob(teile, { type: (rec.mimeType || format || "audio/webm").split(";")[0] });
      $("mikro").disabled = true;
      mikroText("Verstehe …", "arbeitet");
      try {
        const r = await fetch("api/sprache", { method: "POST", headers: { "Content-Type": blob.type, "X-Kisros": "1" }, body: blob });
        const daten = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(daten.fehler || `Fehler ${r.status}`);
        if (!daten.text) return meldung("Nichts verstanden – nochmal sprechen?");
        const feld = $("text");
        feld.value = daten.text; // jede Aufnahme ist ein neuer Auftrag, alter Text fliegt raus
        await erkennen();
      } catch (e) {
        meldung(`Spracherkennung: ${e.message}`);
      } finally {
        $("mikro").disabled = false;
        mikroText("");
      }
    };
    // Wurde schon losgelassen (z. B. während der Mikrofon-Abfrage), gilt es als Antippen.
    aufnahme = { rec, teile, start: Date.now(), halten: druck && halten === druck ? druck : 0 };
    aufnahme.uhr = setInterval(() => {
      if (Date.now() - aufnahme.start >= MAX_SEKUNDEN * 1000) return rec.stop();
      mikroText(restText(), "laeuft");
    }, 250);
    mikroText(restText(), "laeuft");
    rec.start();
  }

  // ---------- Mitteilungen (Web Push) ----------

  const pushMoeglich = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const iosOhneHome = /iP(hone|ad|od)/.test(navigator.userAgent) && !navigator.standalone;
  let sw = null;

  async function pushAbo() {
    return sw ? sw.pushManager.getSubscription() : null;
  }

  /** Mitteilungs-Zeile: auf der Hauptseite nur, wenn man etwas tun muss (einschalten, gesperrt), sonst im Profil. */
  async function pushZeigen() {
    await pushZeileZeigen();
    const box = $("push");
    const handeln = !box.hidden && (!$("push-an").hidden || box.dataset.gesperrt === "1");
    (handeln ? $("push-haupt") : $("push-profil")).append(box);
  }

  async function pushZeileZeigen() {
    const box = $("push");
    box.dataset.gesperrt = "";
    if (!ich || !stand?.personen.includes(ich)) { box.hidden = true; return; }
    box.hidden = false;
    const an = $("push-an"), test = $("push-test"), aus = $("push-aus");
    const ntfy = stand.push?.find((p) => p.person === ich)?.ntfy;
    const webAbo = pushMoeglich && sw ? await pushAbo() : null;
    if (ntfy && !webAbo) {
      // Handy ohne Google-Dienste: Mitteilungen kommen über die ntfy-App (Kanal steht auf dem Pi).
      $("push-text").textContent = `Kommen über die ntfy-App`;
      an.hidden = aus.hidden = true;
      test.hidden = false;
      return;
    }
    if (!pushMoeglich || !sw) {
      $("push-text").textContent = iosOhneHome
        ? "🔔 Mitteilungen gibt es auf dem iPhone nur, wenn Kisros über Teilen → „Zum Home-Bildschirm“ geöffnet wird."
        : "🔔 Mitteilungen gehen in diesem Browser nicht.";
      an.hidden = test.hidden = aus.hidden = true;
      return;
    }
    const abo = await pushAbo();
    const erlaubt = Notification.permission;
    if (erlaubt === "denied") {
      $("push-text").textContent = "🔔 Mitteilungen sind im Browser gesperrt – in den Einstellungen der Seite erlauben.";
      box.dataset.gesperrt = "1";
      an.hidden = test.hidden = aus.hidden = true;
      return;
    }
    $("push-text").textContent = abo ? "An" : "🔔 Mitteilungen sind aus – einschalten, damit du Aufgaben und Termine mitbekommst.";
    an.hidden = Boolean(abo);
    test.hidden = aus.hidden = !abo;
  }

  async function pushAnmelden() {
    try {
      const erlaubt = await Notification.requestPermission();
      if (erlaubt !== "granted") return pushZeigen();
      let abo = await pushAbo();
      if (!abo) {
        const { schluessel } = await (await fetch("api/push/schluessel")).json();
        abo = await sw.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(schluessel.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)) });
      }
      await schreiben("POST", "api/push/anmelden", { abo: abo.toJSON() });
      meldung("Mitteilungen eingeschaltet.", true);
    } catch (e) {
      meldung(`Mitteilungen: ${e.message}`);
    }
    pushZeigen();
  }

  async function pushAbmelden() {
    const abo = await pushAbo();
    if (abo) {
      let pin = "";
      if (stand?.pinNoetig) {
        pin = window.prompt("Eltern-PIN zum Abschalten der Mitteilungen:") ?? "";
        if (!pin) return;
      }
      try {
        await schreiben("POST", "api/push/abmelden", { endpoint: abo.endpoint, pin });
      } catch (e) {
        return meldung(e.message);
      }
      await abo.unsubscribe().catch(() => {});
      meldung("Mitteilungen ausgeschaltet.", true);
    }
    pushZeigen();
  }

  function zeitKurz(iso) {
    return new Date(iso).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  /** Darf diese Person Warnungen sehen? (WARNUNG_AN auf dem Pi; leer = alle) */
  function warnungenFuerMich() {
    return Boolean(ich && stand?.warnungAn?.includes(ich));
  }

  /** Probleme je Person aus der Übersicht des Pi; leer, wenn alles läuft. */
  function pushProbleme() {
    const aus = [];
    for (const p of stand?.push || []) {
      if (p.ntfy && p.ntfyFehler && p.ntfyFehler > p.ntfyGesendet) aus.push({ person: p.person, text: `ntfy-Mitteilung an ${p.person} ging nicht raus (${zeitKurz(p.ntfyFehler)})` });
      if (!p.geraete && p.weg && !p.ntfy) aus.push({ person: p.person, text: `${p.person} hat Mitteilungen am Handy abgeschaltet (${zeitKurz(p.weg)})` });
      else if (p.geraete && p.gesendet && !(p.bestaetigt >= p.gesendet) && Date.now() - new Date(p.gesendet) > 120000) {
        aus.push({ person: p.person, text: `${p.person} bekommt nichts – letzte Mitteilung (${zeitKurz(p.gesendet)}) kam nicht an` });
      }
    }
    return aus;
  }

  /** Rote Hinweise auf der Hauptseite – nur im Problemfall und nur für WARNUNG_AN. */
  function warnungenZeigen() {
    const liste = [];
    if (warnungenFuerMich()) {
      liste.push(...pushProbleme());
      const k = stand?.kalender;
      if (k?.stand === "fehler") liste.push({ person: "", text: `Kalender-Übertragung zu Dæly fehlgeschlagen (${k.meldung})` });
      if (stand && !stand.erkennung) liste.push({ person: "", text: "Erkennung aus: kein Mistral-Schlüssel auf dem Pi" });
    }
    // „Gelesen“ merkt sich dieses Handy am Text. Der enthält Zeit bzw. Fehlermeldung,
    // ein neues Problem erscheint also wieder.
    let gelesen = [];
    try { gelesen = JSON.parse(merken("kisros-gelesen") || "[]"); } catch { /* leer lassen */ }
    const neu = liste.filter((w) => !gelesen.includes(w.text));
    const lesen = (texte) => {
      merken("kisros-gelesen", JSON.stringify([...gelesen, ...texte].slice(-50)));
      warnungenZeigen();
    };
    $("warnungen").replaceChildren(...neu.map((w) => h("div", { class: "warnung-karte" },
      h("span", { class: "w-ava", text: w.person ? w.person.slice(0, 1).toUpperCase() : "!" }), h("span", { text: w.text }),
      h("button", { type: "button", class: "gelesen", text: "✓", title: "Gelesen", "aria-label": "Als gelesen markieren", on: { click: () => lesen([w.text]) } }))));
    $("alle-gelesen").hidden = neu.length < 2;
    $("alle-gelesen").onclick = () => lesen(neu.map((w) => w.text));
    // Menü oben rechts nur für WARNUNG_AN; roter Punkt, solange etwas Ungelesenes da ist.
    $("menue").hidden = !warnungenFuerMich();
    $("menue").classList.toggle("warnt", neu.length > 0);
    $("alles-gut").hidden = neu.length > 0;
    $("alles-gut").textContent = liste.length ? "✓ Keine neuen Hinweise" : "✓ Alles in Ordnung";
  }

  /** Im Profil (nur WARNUNG_AN): Stand aller Personen in je einer Zeile. */
  function pushStatusZeigen() {
    const box = $("push-status");
    const liste = warnungenFuerMich() ? (stand?.push || []).filter((p) => p.geraete || p.weg || p.ntfy) : [];
    const probleme = new Set(pushProbleme().map((w) => w.person));
    box.replaceChildren(...liste.map((p) => {
      let text;
      if (!p.geraete && p.ntfy) text = p.ntfyGesendet ? `über ntfy · zuletzt gesendet ${zeitKurz(p.ntfyGesendet)}` : "über ntfy";
      else if (!p.geraete) text = `abgeschaltet (${zeitKurz(p.weg)})`;
      else if (!p.gesendet) text = "an";
      else if (p.bestaetigt >= p.gesendet) text = `zuletzt angekommen ${zeitKurz(p.bestaetigt)}`;
      else if (probleme.has(p.person)) text = `nicht bestätigt (${zeitKurz(p.gesendet)})`;
      else text = "gerade gesendet";
      return h("div", { class: `p-zeile${probleme.has(p.person) ? " warn" : ""}` },
        h("span", { class: "w-ava", text: p.person.slice(0, 1).toUpperCase() }), h("span", { text: p.person }), h("small", { text }));
    }));
  }

  async function pushTest() {
    const abo = await pushAbo();
    try {
      await schreiben("POST", "api/push/test", { endpoint: abo?.endpoint });
      meldung("Test geschickt – die Mitteilung sollte gleich erscheinen.", true);
    } catch (e) {
      meldung(`Test: ${e.message}`);
    }
  }

  // ---------- Eingabe und Vorschau ----------

  async function erkennen() {
    const text = $("text").value.trim();
    if (!text) return $("text").focus();
    const knopf = $("erkennen");
    knopf.disabled = true;
    knopf.textContent = "Erkenne …";
    meldung("");
    try {
      vorschauSetzen(await schreiben("POST", "api/erkennen", { text }), "Nichts erkannt – bitte nochmal anders sagen.");
    } catch (e) {
      vorschauSetzen(null, `Erkennung: ${e.message}`);
    } finally {
      knopf.disabled = false;
      knopf.textContent = "Erkennen";
    }
  }

  function vorschauSetzen(ergebnis, leerText) {
    vorschau = ergebnis && ARTEN.some((a) => ergebnis[a]?.length) ? ergebnis : null;
    if (!vorschau) meldung(leerText);
    if (!vorschau) { $("vorschau").hidden = true; return; }
    for (const a of ARTEN) for (const e of vorschau[a]) e.mit = true;
    vorschauZeigen();
  }

  function felder(art, e) {
    const eingabe = (feld, attr) => h("input", { ...attr, value: e[feld] ?? "", on: { input: (ev) => { e[feld] = attr.type === "number" ? Number(ev.target.value) : ev.target.value; } } });
    const wer = () => h("select", { on: { change: (ev) => { e.wer = ev.target.value; } } },
      h("option", { value: "", text: "für alle" }),
      (stand?.personen || []).map((p) => h("option", { value: p, text: p, selected: e.wer === p })));
    if (art === "einkauf") return h("div", { class: "v-felder" }, eingabe("menge", { type: "number", class: "schmal", min: "0", step: "any", "aria-label": "Menge" }), eingabe("einheit", { class: "schmal", placeholder: "Einheit", "aria-label": "Einheit" }), eingabe("artikel", { class: "breit", "aria-label": "Artikel" }));
    if (art === "aufgaben") return h("div", { class: "v-felder" }, eingabe("text", { class: "breit", "aria-label": "Aufgabe" }), wer());
    return h("div", { class: "v-felder" }, eingabe("titel", { class: "breit", "aria-label": "Termin" }), eingabe("datum", { type: "date", "aria-label": "Datum" }), eingabe("uhrzeit", { type: "time", "aria-label": "Uhrzeit" }), wer());
  }

  function vorschauZeigen() {
    const liste = $("vorschau-liste");
    liste.replaceChildren();
    for (const art of ARTEN) {
      for (const e of vorschau[art]) {
        liste.append(h("div", { class: "v-eintrag" },
          h("input", { type: "checkbox", checked: e.mit, "aria-label": "übernehmen", on: { change: (ev) => { e.mit = ev.target.checked; } } }),
          h("div", {}, h("div", { class: "v-art", text: SYMBOL[art], style: "text-align:left" }), felder(art, e),
            art === "termine" && e.datum < heuteIso() ? h("div", { class: "warnung", text: "⚠ Datum liegt in der Vergangenheit – stimmt das Jahr?" }) : null)));
      }
    }
    $("vorschau").hidden = false;
    $("vorschau").scrollIntoView({ block: "nearest" });
  }

  async function uebernehmen() {
    const auswahl = Object.fromEntries(ARTEN.map((a) => [a, vorschau[a].filter((e) => e.mit)]));
    const knopf = $("uebernehmen");
    knopf.disabled = true;
    try {
      stand = await schreiben("POST", "api/eintraege", auswahl);
      etag = "";
      const erster = ARTEN.find((a) => auswahl[a].length);
      if (erster) reiter = merken("kisros-reiter", erster);
      vorschau = null;
      $("vorschau").hidden = true;
      $("text").value = "";
      meldung("Gespeichert.", true);
      setTimeout(() => meldung(""), 2500);
      zeigen();
    } catch (e) {
      meldung(e.message);
    } finally {
      knopf.disabled = false;
    }
  }

  // ---------- Foto: verkleinern → Pi → Mistral → Vorschau ----------

  let fotoText = ""; // zuletzt ins Feld geschriebener Fototext (wird beim nächsten Foto ersetzt, nicht angehängt)
  const FOTO_SEITE = 1540; // mehr nutzt Mistral nicht (docs.mistral.ai/capabilities/vision)

  async function fotoVerkleinern(datei) {
    const bild = await createImageBitmap(datei, { imageOrientation: "from-image" });
    const faktor = Math.min(1, FOTO_SEITE / Math.max(bild.width, bild.height));
    const leinwand = document.createElement("canvas");
    leinwand.width = Math.round(bild.width * faktor);
    leinwand.height = Math.round(bild.height * faktor);
    leinwand.getContext("2d").drawImage(bild, 0, 0, leinwand.width, leinwand.height);
    bild.close?.();
    return new Promise((ok, nein) => leinwand.toBlob((b) => (b ? ok(b) : nein(new Error("Foto nicht lesbar"))), "image/jpeg", 0.85));
  }

  async function fotoErkennen(datei) {
    const knopf = $("foto");
    knopf.disabled = true;
    knopf.classList.add("arbeitet");
    mikroText("Lese Foto …");
    meldung("");
    try {
      const jpeg = await fotoVerkleinern(datei);
      const r = await fetch("api/foto", { method: "POST", headers: { "Content-Type": "image/jpeg", "X-Kisros": "1" }, body: jpeg });
      const daten = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(daten.fehler || `Fehler ${r.status}`);
      if (!daten.text) throw new Error("kein Text gefunden – näher ran oder heller?");
      // Wie beim Sprechen: Gelesenes ins Feld (ein Hinweis wie „für Ben“ bleibt davor), dann erkennen.
      const feld = $("text").value.trim();
      const hinweis = feld === fotoText ? "" : feld;
      fotoText = (hinweis ? hinweis + "\n" : "") + daten.text;
      $("text").value = fotoText;
      $("text").rows = Math.min(8, Math.max(2, fotoText.split("\n").length));
      mikroText("");
      knopf.classList.remove("arbeitet");
      await erkennen();
    } catch (e) {
      vorschauSetzen(null, `Foto: ${e.message}`);
    } finally {
      knopf.disabled = false;
      knopf.classList.remove("arbeitet");
      if (!aufnahme && !$("mikro").disabled) mikroText("");
    }
  }

  // ---------- Listen ----------

  function plusTage(iso, tage) {
    const [j, m, d] = iso.split("-").map(Number);
    return new Date(Date.UTC(j, m - 1, d + tage)).toISOString().slice(0, 10);
  }

  /** Kommende Termine nach Filter: „meine“ = eigene und die für alle. */
  function kommendeTermine(heute) {
    const f = filter === "alle" || filter === "meine" || stand.personen.includes(filter) ? filter : "meine";
    const passt = (t) => f === "alle" || (f === "meine" ? !t.wer || t.wer === ich : t.wer === f);
    return stand.termine.filter((t) => t.datum >= heute && passt(t))
      .sort((a, b) => (a.datum + (a.uhrzeit || "00:00")).localeCompare(b.datum + (b.uhrzeit || "00:00")));
  }

  function filterLeiste() {
    const knopf = (wert, text) => h("button", { type: "button", class: filter === wert ? "an" : null, text,
      on: { click: () => { filter = merken("kisros-filter", wert); alleZeigen = false; bearbeiten = null; zeigen(); } } });
    return h("div", { class: "filter" }, knopf("meine", "Meine"), knopf("alle", "Alle"),
      stand.personen.filter((p) => p !== ich).map((p) => knopf(p, p)));
  }

  function wegKnopf(art, e) {
    const k = h("button", { class: "weg", type: "button", "aria-label": "Löschen", text: "✕" });
    let scharf = false;
    k.addEventListener("click", () => {
      if (!scharf) { scharf = true; k.textContent = "Löschen?"; setTimeout(() => { scharf = false; k.textContent = "✕"; }, 3000); return; }
      aendern("DELETE", `api/${art}/${e.id}`, {});
    });
    return k;
  }

  function zeile(art, e) {
    if (bearbeiten?.id === e.id) {
      return h("div", { class: "eintrag" }, h("div", { class: "inhalt" }, felder(art, bearbeiten.felder),
        h("div", { class: "zeile" },
          h("button", { type: "button", text: "Abbrechen", on: { click: () => { bearbeiten = null; zeigen(); } } }),
          h("button", { type: "button", class: "haupt", text: "Speichern", on: { click: () => { const f = bearbeiten.felder; bearbeiten = null; aendern("PATCH", `api/${art}/${e.id}`, { felder: f }); } } }))));
    }
    const klein = [e.wer && (art === "termine" ? e.wer : `für ${e.wer}`), e.ort, e.von && `von ${e.von}`].filter(Boolean).join(" · ");
    const titel = art === "einkauf"
      ? h("div", { class: "titel" }, mengeText(e) ? h("span", { class: "menge", text: mengeText(e) }) : null, e.artikel)
      : art === "termine"
        ? h("div", { class: "titel" }, h("span", { class: "zeit", text: e.uhrzeit || "ganztags" }), e.titel)
        : h("div", { class: "titel", text: e.text });
    const inhalt = h("div", { class: "inhalt", title: "Antippen zum Ändern", on: { click: () => { bearbeiten = { id: e.id, felder: { ...e } }; zeigen(); } } }, titel, klein ? h("div", { class: "klein", text: klein }) : null);
    const haken = art === "termine" ? null : h("button", { class: "haken", type: "button", "aria-label": e.erledigt ? "nicht erledigt" : "erledigt", on: { click: () => aendern("PATCH", `api/${art}/${e.id}`, { felder: { erledigt: !e.erledigt } }) } });
    return h("div", { class: `eintrag${e.erledigt ? " erledigt" : ""}` }, haken, inhalt, wegKnopf(art, e));
  }

  function zeigen() {
    if (!stand) return;
    if (!ich || (stand.personen.length && !stand.personen.includes(ich))) werZeigen();
    $("ich").textContent = ich ? ich.slice(0, 1).toUpperCase() : "?";
    $("name").textContent = ich || "";
    const stunde = new Date().getHours();
    $("gruss").textContent = !ich ? "Kisros" : stunde < 11 ? "Guten Morgen," : stunde < 18 ? "Hallo," : "Guten Abend,";
    const heute = heuteIso();
    for (const b of $("reiter").querySelectorAll("button[data-reiter]")) {
      const art = b.dataset.reiter;
      b.classList.toggle("an", art === reiter);
      const n = art === "termine" ? kommendeTermine(heute).length : stand[art].filter((e) => !e.erledigt).length;
      b.querySelector("span").textContent = n ? String(n) : "";
      if (art === reiter) {
        $("liste-titel").textContent = { einkauf: "Einkauf", aufgaben: "Aufgaben", termine: "Termine" }[art];
        $("liste-zahl").textContent = art === "termine" ? (n ? `${n} kommend` : "") : n ? `${n} offen` : "";
      }
    }
    const liste = $("liste");
    liste.replaceChildren();
    if (reiter === "termine") {
      liste.append(filterLeiste());
      const kommend = kommendeTermine(heute);
      const grenze = plusTage(heute, WOCHEN * 7);
      const bald = kommend.filter((t) => t.datum < grenze);
      const spaeter = kommend.filter((t) => t.datum >= grenze);
      // Ein gerade bearbeiteter Termin bleibt sichtbar, auch wenn er hinter der Grenze liegt.
      const offen = alleZeigen || spaeter.some((t) => t.id === bearbeiten?.id);
      let tag = "";
      for (const t of offen ? kommend : bald) {
        if (t.datum !== tag) { tag = t.datum; liste.append(h("div", { class: "tag", text: tagText(tag) })); }
        liste.append(zeile("termine", t));
      }
      if (!bald.length) liste.append(h("p", { class: "leer", text: spaeter.length ? `In den nächsten ${WOCHEN} Wochen keine Termine.` : "Keine anstehenden Termine." }));
      if (spaeter.length) {
        liste.append(h("button", { type: "button", class: "mehr", text: offen ? "Weniger anzeigen" : `Weitere Termine (${spaeter.length})`,
          on: { click: () => { alleZeigen = !offen; bearbeiten = null; zeigen(); } } }));
      }
    } else {
      const offen = stand[reiter].filter((e) => !e.erledigt);
      const erledigt = stand[reiter].filter((e) => e.erledigt);
      for (const e of offen) liste.append(zeile(reiter, e));
      if (!offen.length) liste.append(h("p", { class: "leer", text: reiter === "einkauf" ? "Einkaufsliste ist leer." : "Keine offenen Aufgaben." }));
      if (erledigt.length) {
        liste.append(h("div", { class: "trenner" }, h("span", { text: `${reiter === "einkauf" ? "Im Wagen" : "Erledigt"} (${erledigt.length})` }),
          h("button", { type: "button", text: "Entfernen", on: { click: () => aendern("POST", "api/aufraeumen", { art: reiter }) } })));
        for (const e of erledigt) liste.append(zeile(reiter, e));
      }
    }
    fussZeigen();
    warnungenZeigen();
    pushStatusZeigen();
    if ($("push").hidden) pushZeigen();
  }

  /** Hauptseite: nur Verbindungsfehler. Profil: Kalender und Stand. */
  function fussZeigen(fehler) {
    $("fuss").hidden = !fehler;
    $("fuss").textContent = fehler || "";
    const k = stand?.kalender;
    const kal = !k ? "" : k.stand === "ok" ? `Kalender an Dæly: ${zeitKurz(k.zeit)}` : k.stand === "fehler" ? `Kalender-Übertragung fehlgeschlagen (${k.meldung})` : k.stand === "wartet" ? "Kalender wird gleich übertragen" : "Kalender-Übertragung aus";
    $("info").textContent = [kal, zuletzt ? `Stand ${zuletzt.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}` : ""].filter(Boolean).join(" · ");
    $("info-hinweise").textContent = $("info").textContent;
  }

  /** Farbkreise; beim ersten Mal (erstes = true) eigener Schritt nach der Personenwahl. */
  function farbenZeigen(erstes) {
    const jetzt = document.documentElement.dataset.farbe;
    $("farben").replaceChildren(...Object.entries(FARBEN).map(([f, name]) =>
      h("button", { type: "button", class: `farbe${f === jetzt ? " an" : ""}`, "data-wert": f, "aria-label": name, title: name,
        on: { click: () => {
          merken("kisros-farbe", f);
          farbeSetzen(f);
          if (erstes) { $("wer").hidden = true; zeigen(); pushZeigen(); } else farbenZeigen(false);
        } } })));
    $("farben").hidden = false;
    $("farben-titel").textContent = erstes ? "Ändern kannst du sie später über deinen Buchstaben oben rechts." : "Farbe";
  }

  function werZeigen() {
    $("wer-titel").textContent = "Wer bist du?";
    $("wer-liste").hidden = false;
    $("profil").hidden = !ich;
    farbenZeigen(false);
    const liste = $("wer-liste");
    liste.replaceChildren(...(stand?.personen.length ? stand.personen : ["Ich"]).map((p) =>
      h("button", { type: "button", text: p, on: { click: async () => {
        const vorher = ich;
        const abo = await pushAbo().catch(() => null);
        if (abo && vorher && vorher !== p) {
          // Handy mit Mitteilungen auf eine andere Person umstellen: braucht die Eltern-PIN.
          const pin = stand?.pinNoetig ? (window.prompt(`Mitteilungen gehen an ${vorher}. Eltern-PIN zum Umstellen auf ${p}:`) ?? "") : "";
          if (stand?.pinNoetig && !pin) return;
          try {
            await schreiben("POST", "api/push/anmelden", { von: p, abo: abo.toJSON(), pin });
          } catch (e) {
            return meldung(e.message);
          }
        }
        ich = merken("kisros-ich", p);
        if (!merken("kisros-farbe")) {
          // Erstes Mal auf diesem Handy: Farbe aussuchen lassen (vorgewählt Orange).
          $("wer-titel").textContent = `Hallo ${p}! Welche Farbe magst du?`;
          $("wer-liste").hidden = true;
          $("profil").hidden = true;
          return farbenZeigen(true);
        }
        $("wer").hidden = true;
        zeigen();
        pushZeigen();
      } } })));
    $("wer").hidden = false;
  }

  // ---------- Start ----------

  $("erkennen").addEventListener("click", erkennen);
  $("push-an").addEventListener("click", pushAnmelden);
  $("push-aus").addEventListener("click", pushAbmelden);
  $("push-test").addEventListener("click", pushTest);
  if (pushMoeglich) {
    navigator.serviceWorker.register("sw.js").then((r) => { sw = r; pushZeigen(); }).catch(() => pushZeigen());
  }
  if (navigator.mediaDevices?.getUserMedia && window.MediaRecorder) {
    const k = $("mikro");
    k.hidden = false;
    $("tipp").hidden = true;
    k.addEventListener("pointerdown", (ev) => {
      ev.preventDefault(); // kein Markieren/Kontextmenü beim langen Druck
      if (k.disabled) return;
      if (aufnahme) { aufnahme.rec.stop(); return; }
      halten = Date.now();
      sprechen(halten);
    });
    const los = () => {
      if (aufnahme && aufnahme.halten && aufnahme.halten === halten && Date.now() - halten >= HALTEN_MS) aufnahme.rec.stop();
      halten = 0;
      if (aufnahme) mikroText(restText(), "laeuft");
    };
    k.addEventListener("pointerup", los);
    k.addEventListener("pointercancel", los);
    k.addEventListener("contextmenu", (ev) => ev.preventDefault());
    k.addEventListener("click", (ev) => { if (ev.detail === 0) sprechen(); }); // Tastatur (Enter/Leertaste)
  }
  // Kamera und Galerie getrennt: Androids Fotoauswahl bietet ohne „capture“ oft keine Kamera an.
  $("foto").addEventListener("click", () => {
    $("foto-wahl").hidden = !$("foto-wahl").hidden;
    if (!$("foto-wahl").hidden) $("eingabe").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("foto-kamera-knopf").addEventListener("click", () => { $("foto-wahl").hidden = true; $("foto-kamera").click(); });
  $("foto-galerie-knopf").addEventListener("click", () => { $("foto-wahl").hidden = true; $("foto-datei").click(); });
  for (const id of ["foto-kamera", "foto-datei"]) {
    $(id).addEventListener("change", (ev) => { const d = ev.target.files?.[0]; ev.target.value = ""; if (d) fotoErkennen(d); });
  }
  $("uebernehmen").addEventListener("click", uebernehmen);
  $("verwerfen").addEventListener("click", () => { vorschau = null; $("vorschau").hidden = true; $("text").value = ""; meldung(""); });
  $("ich").addEventListener("click", werZeigen);
  $("menue").addEventListener("click", () => { $("hinweise").hidden = false; });
  $("hinweise-zu").addEventListener("click", () => { $("hinweise").hidden = true; });
  $("hinweise").addEventListener("click", (ev) => { if (ev.target === $("hinweise")) $("hinweise").hidden = true; });
  // Tippen neben das Fenster schließt es – aber nur, wenn schon eine Person gewählt ist.
  $("wer").addEventListener("click", (ev) => { if (ev.target === $("wer") && ich && $("wer-liste").hidden === false) $("wer").hidden = true; });
  $("reiter").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b?.dataset.reiter) return; // Mikrofon und Foto sind keine Reiter
    reiter = merken("kisros-reiter", b.dataset.reiter);
    bearbeiten = null;
    zeigen();
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) laden(); });
  setInterval(() => { if (!document.hidden && !bearbeiten) laden(); }, 5000);
  laden();
}
