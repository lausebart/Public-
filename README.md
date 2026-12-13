# Kisros Super-App

Ein privates Familienprojekt. Die Familie teilt sich damit Einkaufsliste, Aufgaben und Termine
und kann alles einfach **einsprechen**. Die Termine landen automatisch auf dem
**Dæly-Wandkalender**, jede Person in ihrem eigenen Kalender.

Gebaut als Bastelprojekt mit Claude (Anthropic) als Programmierhilfe. Etwa 1 350 Zeilen, ohne
Bibliotheken, ohne Build-Schritt.

## Was man damit macht

1. Am Handy die App öffnen. Sie ist eine Web-App, auf dem Startbildschirm wie eine echte App.
2. Einsprechen, zum Beispiel: *„Milch und Eier, Ben Zimmer aufräumen, 26.12. Party bei Friedrich 13 Uhr“*.
3. Die App zeigt eine **Vorschau**:
   - 🛒 Milch, Eier
   - ✅ Zimmer aufräumen (für Ben)
   - 📅 26.12., 13:00, Party bei Friedrich
4. Ein Tipp auf **„Übernehmen“** speichert alles. Die Vorschau ist Pflicht, weil Termine falsch
   verstanden werden können („nächsten Donnerstag“).
5. Neue Termine erscheinen kurz danach auf dem Dæly-Kalender. Wer eine Aufgabe oder einen Termin
   bekommt, erhält eine Push-Mitteilung auf dem eigenen Handy.

## Wie es zusammenhängt

```
 Handy (Web-App)                      Raspberry Pi (Node, im Tailnet)               außen
 ───────────────                      ───────────────────────────────               ─────
 🎤 Aufnahme ─────── /api/sprache ──▶ Voxtral (Mistral) ── Text ──┐
 Text / Diktat ───── /api/erkennen ─▶ Mistral Small, JSON-Schema ─┴▶ Vorschau zurück
 „Übernehmen“ ────── /api/eintraege ▶ prüfen → stand.json
                                       ├─ Termine → familie.ics + familie-<name>.ics ─ SFTP ─▶ Webspace ◀── Dæly abonniert per URL
                                       └─ Aufgabe/Termin „für X“ → Web Push ─────────────────▶ Google FCM / Apple Push ─▶ Handy von X
```

- **Kein Konto, keine Cloud-Datenbank.** Der Dienst läuft auf einem Raspberry Pi zu Hause.
  Erreichbar ist er nur über das private VPN (Tailscale), nicht aus dem offenen Internet.
- **Mistral** (EU-Anbieter, bezahlte API) bekommt nur den Text, den man erkennen lässt, und die
  Vornamen für das Feld „für wen“. Die Aufnahme wird nicht gespeichert.
- **Dæly** bekommt nur fertige ICS-Dateien über eine Adresse auf dem eigenen Webspace.
  Dæly ordnet jedes Abo einem Gesicht zu.

## Die Teile

| Datei | Aufgabe |
|---|---|
| `server.mjs` | HTTP-Dienst (Node ≥ 18, nur eingebaute Module): liefert die App aus, speichert, fragt Mistral, schreibt und lädt ICS hoch, verschickt Push |
| `lib/logik.mjs` | Anweisung und JSON-Schema für Mistral; **Prüfung jeder Antwort** (Mistral-Ausgaben gelten als ungeprüfte Eingabe); Datum/Uhrzeit vereinheitlichen; ICS nach RFC 5545 erzeugen; Aufteilen auf Personen |
| `lib/push.mjs` | Web Push ohne Bibliothek: Verschlüsselung nach RFC 8291 (aes128gcm), VAPID nach RFC 8292; erlaubt nur Google- und Apple-Push-Adressen |
| `public/` | Oberfläche: HTML, CSS, JS ohne Framework; `sw.js` zeigt die Mitteilung und meldet den Empfang zurück |
| `deploy/` | systemd-Dienst (DynamicUser, eigener Datenordner), Installationsskript, Vorlage für die Umgebungsdatei |
| `test/` | `npm test`, 27 Tests mit nachgebautem Mistral und Push-Dienst; der Testvektor aus RFC 8291, Anhang A, wird Byte für Byte erreicht |

## Fotos

„📷 Foto“ nimmt ein Bild auf oder aus der Galerie: Kochrezept → Zutaten auf die Einkaufsliste,
Kalenderblatt → alle eingetragenen Termine, Terminkärtchen (z. B. Arzt) → der Termin mit Adresse.
Die App verkleinert das Bild auf dem Handy. Mistral schreibt es zuerst nur ab; der Text erscheint im Eingabefeld
(so sieht man, was gelesen wurde), danach läuft das normale Erkennen mit Vorschau. Text, der schon im Feld steht
(„für Ben“), bleibt als Hinweis davor.
Welches Modell das Foto liest, stellt `MISTRAL_BILD_MODEL` ein: ein Chat-Modell mit Bildverständnis
(z. B. `mistral-large-2512`) oder Mistral OCR (`mistral-ocr-latest`, eigener Endpunkt `/v1/ocr`). Erfahrung aus dem
Test: Gedrucktes und abfotografierte Bildschirme liest OCR sehr gut, eine krakelige Handschrift keines der Modelle –
dafür gibt es „🎤 Sprechen“.

## Einige Entscheidungen

- **Web-App statt Android-App:** In der Familie gibt es Android und iPhone. Eine Web-App
  vom Pi läuft auf beiden ohne App Store.
- **Spracherkennung über Mistral Voxtral:** Mit Diktieren über die Handytastatur ging es auch,
  aber nicht jede Tastatur hat ein Mikrofon.
- **Für den Kalender ICS statt einer Schnittstelle:** Dæly kann ICS-Adressen abonnieren.
  Pro Person gibt es eine Datei (`familie-<name>.ics`) und eine Datei für alle (`familie.ics`).
  Dæly zeigt die `PRODID` als Kalendernamen.
  Hochgeladen wird per SFTP mit festgelegtem Host-Schlüssel. Das Passwort geht über stdin an curl,
  nie über die Kommandozeile.
- **Push für Aufgaben:** Die Mitteilung geht an die Person im Feld „für“, nicht an den, der den
  Eintrag anlegt.
  Abschalten in der App und das Umstellen eines Handys auf eine andere Person brauchen eine
  **Eltern-PIN**. Kinder können Mitteilungen in den Systemeinstellungen trotzdem abschalten.
  Deshalb gibt es eine **Empfangsbestätigung**: Die App zeigt je Person „zuletzt angekommen“,
  „nicht bestätigt“ oder „am Handy abgeschaltet“.
- **ntfy für Android ohne Google-Dienste:** Web Push läuft in Chrome-Browsern über Googles Push-Dienst und
  kommt ohne Play-Dienste (z. B. GrapheneOS) nicht an. Dafür läuft ein eigener ntfy-Server auf dem Pi
  (`deploy/ntfy-server.yml`, nur im Tailnet), und die ntfy-App aus F-Droid hält selbst eine Verbindung.
  In `NTFY_KANAELE` steht je Person ein geheimer Kanal; neue Aufgaben und Termine gehen zusätzlich dorthin.
  Eine Empfangsbestätigung gibt es dabei nicht.
- **Schreibschutz gegen fremde Webseiten:** Schreibende Anfragen brauchen den Kopf `X-Kisros: 1`.
  Eine fremde Webseite kann ihn ohne CORS-Freigabe nicht setzen.

## Hinweis für App-Entwickler: Push ohne Google (z. B. GrapheneOS)

Warum es hier zwei Wege für Mitteilungen gibt – vielleicht nützlich für Apps, die Push einbauen:

- **Das Problem:** Push auf Android läuft fast immer über Googles Firebase Cloud Messaging (FCM). Auch Web Push in
  Chrome-basierten Browsern geht über `fcm.googleapis.com`. Ohne Google Play-Dienste kommt nichts an. Das betrifft
  zum Beispiel GrapheneOS-Nutzer, die die (optionalen) Play-Dienste nicht installieren – so wie hier. Ausprobiert:
  Web Push kam auf einem Pixel mit GrapheneOS ohne Play-Dienste nicht an.
- **Eine eigene Verbindung in einer Web-App geht nicht:** Ein WebSocket lebt nur, solange die Seite offen ist;
  Android beendet ihn im Hintergrund.
- **Was hier funktioniert:** ein eigener ntfy-Server (auf dem Pi) und die ntfy-App aus F-Droid. Deren F-Droid-Fassung
  enthält kein Firebase und hält selbst eine Dauerverbindung, sichtbar als ständige Benachrichtigung
  ([ntfy-Doku](https://docs.ntfy.sh/subscribe/phone)). Der Server schickt einfach ein `POST` mit JSON.
  Auf dem Pixel mit GrapheneOS getestet: kommt an.
- **Für native Android-Apps gibt es dafür einen offenen Standard: UnifiedPush.** Die App meldet sich bei einem
  „Distributor“ auf dem Handy an (z. B. der ntfy-App), der die Verbindung zum Push-Server hält und die App weckt,
  wenn etwas ankommt ([F-Droid über UnifiedPush](https://f-droid.org/de/2022/12/18/unifiedpush.html),
  [5 Jahre UnifiedPush](https://f-droid.org/is/2026/01/08/unifiedpush-5-years.html)). Nextcloud Talk nutzt das zum
  Beispiel ([Nextcloud-Anleitung](https://nextcloud.com/blog/unifiedpush-android-nextcloud-talk/)). Üblich ist:
  FCM, wenn Google-Dienste da sind, sonst UnifiedPush.
- **Grenze:** Ohne Google gibt es keine gemeinsame Verbindung für alle Apps; jede Lösung braucht eine App im
  Hintergrund. Der ntfy-Entwickler misst dafür 0–1 % Akku in 17 Stunden ([ntfy-FAQ](https://docs.ntfy.sh/faq/)).

## Ausprobieren

```sh
npm test                                   # Tests, kein Netz nötig
PERSONEN="Anna,Ben" MISTRAL_API_KEY=… node server.mjs   # dann http://127.0.0.1:5177
```

Ohne Mistral-Schlüssel läuft die App auch, nur das Erkennen und Sprechen geht dann nicht.
Strato und Push sind optional. Alle Einstellungen stehen in `deploy/super.env.beispiel`.

## Schnittstelle (kurz)

- `GET /api/stand`: alles, mit ETag.
- `GET /familie.ics` und `GET /familie-<name>.ics`: die Kalender.
- `POST /api/sprache`: Audio (webm/mp4/…, höchstens 4 MB) wird zu Text.
- `POST /api/erkennen {text}`: Vorschlag von Mistral, speichert nichts.
- `POST /api/foto`: Foto (JPEG/PNG/WebP, von der App auf höchstens 1540 px verkleinert) → abgeschriebener Text; das Foto wird nicht gespeichert.
- `POST /api/eintraege`: speichern. Dazu `PATCH` und `DELETE /api/<art>/<id>` sowie `POST /api/aufraeumen`.
- `GET /api/push/schluessel`.
- `POST /api/push/anmelden`, `abmelden` (Eltern-PIN), `quittung` und `test`.
- `POST /api/protokoll {text}`: Fehler, die nur im Browser sichtbar sind (Mikrofon, Push …), landen im Protokoll des Pi
  (`protokoll.log` im Datenordner, höchstens 1 MB plus eine ältere Datei). Ins Protokoll kommen Ereignisse und Zahlen,
  nie getippte oder gesprochene Texte, Fotos oder Schlüssel.

## Was noch ungeprüft ist

- Ob Voxtral die Aufnahmeformate aller Handys annimmt (Android webm/opus, iPhone mp4).
- Push auf echten Geräten. Das iPhone kann es nur als Home-Bildschirm-App (iOS ab 16.4).
  Android ohne Google-Dienste nicht (bestätigt) – dafür ntfy, das dort funktioniert (GrapheneOS, getestet).
- Wie oft Dæly die ICS-Adressen neu abruft.

## Rechtliches

Kein Open-Source-Lizenztext: Ansehen und Austauschen gerne, Übernehmen bitte nach Rückfrage.
