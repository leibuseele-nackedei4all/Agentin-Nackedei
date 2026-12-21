# 💜 KI-Chat „Nacke*Dei“ — portabler USB-Stick-Chat mit Vision, Websuche, Notizen & Stimme

> **Hinweis (GitHub-Ausgabe):** Dieses Repository enthält Code und Dokumentation.
> Nicht enthalten sind Modellgewichte (`models/`), Binaries (`bin/`), `pylibs/`, `venv/`,
> Laufzeitdaten (`data/`), die echte Konfiguration (`config.json`) und Secrets (`.env`,
> `tunnel/traffic-policy.yml`). Für den Betrieb `config.example.json` nach `config.json`
> kopieren und Pfade/Modelle anpassen; optional `.env` aus `.env.example` erzeugen.
> Die Persönlichkeitsdateien `SOUL.md`/`AGENTS.md` sind lokal; im Repository liegen
> die neutralen Vorlagen `SOUL.example.md`/`AGENTS.example.md` bei.


> **Lokale Workspace-Version:** Dieser Ordner ist die vom Stick kopierte
> Installation und läuft jetzt von der internen Platte. Die Modelle liegen in
> `models/`, die Hardware-Kopplung (30 GB RAM + 6 GB VRAM) ist in
> **[README-LOKAL.md](README-LOKAL.md)** beschrieben. Standardstart:
> `./start.sh` (Profil `single`).

Ein **komplett portables** grafisches Chat-Interface, das direkt von diesem Stick aus
läuft. Sichtbar in jedem Browser, die KI läuft **lokal** auf deinem PC
(ein multimodales **Gemma-4-E2B Q4** übernimmt Text **und** Bild auf der GPU).
Unterhaltungen werden **auf dem Stick** gespeichert und beim nächsten Start automatisch fortgesetzt.

---

## 🚀 Starten (das Einzige, was du kennen musst)

```bash
./start.sh
```

Das Skript erledigt alles:
1. **KI-Modell (Port 8080)** starten — llama.cpp-Server (`bin/llama-b12110/llama-server`)
   mit **Gemma-4-E2B Q4_K_P + Gemma-mmproj**. Der erste Start dauert **1–5 Minuten**.
   Mit NVIDIA/AMD-GPU wird **Vulkan/GPU** benutzt (Prompt ~90 t/s kalt, ~790 t/s warm,
   Generierung ~35 t/s); ohne GPU läuft automatisch CPU (dann deutlich langsamer).
2. **Kein zweiter Server mehr** — dasselbe Modell beantwortet Text- und Bildanfragen.
   Der frühere Übersetzer/Text-Server auf Port 8081 entfällt (spart VRAM und Zeit).
3. **Stimmen-Paket** (edge-tts) nachinstallieren, falls es fehlt (einmalig, braucht Internet).
4. **Chat-App** starten und den Browser öffnen → `http://127.0.0.1:8090`

Beenden: `./stop.sh` (beendet KI-Server + Chat-Server sauber)
oder den ⏻-Knopf „Alles beenden“ unten in der Seitenleiste.

> **Komplett portabel?** Ja. Der komplette Ordner `KI-Chat/` kann auf jeden
> Linux-Stick oder Linux-PC mit `python3` + Browser mitgenommen werden. Die Modelle
> liegen in `models/` und werden über `config.json` referenziert.

---

## 🔊 Kostenlose Stimme (Standard)

Die Sprachausgabe ist **standardmäßig komplett kostenlos** und braucht weder
Konto noch API-Key:

- **Stimme:** `de-DE-TanjaNeural` — die aktuelle deutsche Frauenstimme aus der
  kostenlosen Microsoft-Edge-Neuralausgabe (`edge-tts`). Sie ist freundlich und
  durch das Standardtempo **+5 %** etwas frischer/jugendlicher.
- **Provider:** `"tts_provider": "edge"` · **aktiv:** `"voice_enabled": true`.
- **Internet:** edge-tts erzeugt die MP3 online. Ohne Internet springt
  automatisch die lokale Roboterstimme **espeak-ng** ein; im Chat steht dann
  „Offline-Stimme“.
- **Einstellungen → 🔊 Stimme:** Stimme wählen, Sprechtempo ändern und mit
  **„▶ Kostenlose Stimme testen“** sofort anhören. Die Auswahl wird in
  `config.json` gespeichert. Jede Antwort bekommt zusätzlich einen
  „Erneut anhören“-Knopf.
- **Validierung:** Ungültige/alte Stimmen (z. B. `de-DE-ZarlaNeural`) und
  kaputte Tempoangaben werden serverseitig auf eine aktuelle Stimme bzw.
  `+5 %` abgebildet. Die Audioerzeugung schreibt atomar in den Cache, damit
  keine halben MP3s mehr entstehen.

Aktuell von edge-tts gelieferte deutsche Stimmen:

| Voice | Sprache | Geschlecht |
|---|---|---|
| `de-DE-TanjaNeural` | Deutsch (Deutschland) | weiblich · empfohlen |
| `de-DE-ChristophNeural` | Deutsch (Deutschland) | männlich |
| `de-AT-IngridNeural` | Deutsch (Österreich) | weiblich |
| `de-AT-JonasNeural` | Deutsch (Österreich) | männlich |
| `de-CH-LeniNeural` | Deutsch (Schweiz) | weiblich |
| `de-CH-JanNeural` | Deutsch (Schweiz) | männlich |

> Die Stimmliste kann sich bei Microsoft ändern. Der Server prüft deswegen
> jeden Voice-Namen und fällt bei unbekannten Namen sicher auf Tanja zurück.

---

## ☁️ TTSForFree einrichten (optional · Cloud · Credits)

Die Cloud-Stimme ist **optional und standardmäßig aus**. Die kostenlose
edge-Stimme ist voreingestellt. Ohne Key nutzt der Chat edge-tts bzw.
espeak-ng. Mit Key kann pro Antwort ein **CreateBy**-Auftrag (Single Voice)
erzeugt werden; der Browser pollt nur den lokalen Proxy. Cloud-Aufträge
verbrauchen Credits — die Checkbox in den Einstellungen ist ohne Key deshalb
gesperrt.

```bash
cd KI-Chat
cp .env.example .env
chmod 600 .env
# .env öffnen und TTSFORFREE_API_KEY eintragen
./start.sh
```

Wichtig:

- Der Key steht **nur** in `.env` auf dem Server und wird nie an den Browser,
  in Sitzungen, URLs oder Logs geschrieben. `.env` ist in `.gitignore`.
- Nach dem ersten erfolgreichen Start wählt der Server automatisch eine
  **junge deutsche Frauenstimme** aus der Live-Liste (Favoriten/eigene Stimmen
  zuerst, danach Katalog). Das exakte, opake Voice-Token wird in `config.json`
  gespeichert. Es wird nicht hartkodiert und nicht über Accounts hinweg
  wiederverwendet.
- Im Chat erscheint unter der Antwort der Cloud-Status (Job-ID, Fortschritt,
  Fehler). Nach Erfolg gibt es einen Play-Knopf und einen Download-Link.
- Ein Refresh setzt die Anzeige fort, ohne einen zweiten bezahlten Auftrag zu
  erzeugen. Doppelte Klicks werden über eine persistente Job-Ledger-ID
  abgefangen.
- Bei einem unklaren CreateBy-Ergebnis (Netzwerk weg, 5xx) wird **nicht**
  automatisch neu gesendet. Erst „Letzte Aufträge“ prüfen, dann ggf. in den
  Einstellungen „Auftrag vergessen“.
- Polling läuft etwa alle 5 s, ohne Überlappung, mit Timeout und manuellem
  Retry. `SUCCESS`/`StatusId 200` beendet den Auftrag; `ERROR`/`-100` zeigt
  die Server-Meldung. 429 wird mit `Retry-After` und gedeckeltem Backoff
  respektiert.
- Die Live-Maximallänge (`GetConfigMaxLength`) wird vor jedem neuen Auftrag
  erneut geprüft. `BaseCreditsPerCharacter` und `ReviewAudio` werden angezeigt,
  sofern die API sie liefert.

### Tests (ohne Key, ohne Credits)

```bash
python3 -m unittest discover -s tests -v
node --test tests/ttsforfree_polling.test.mjs tests/wakecommands.test.mjs tests/wakeword.test.mjs
```

Die Tests verwenden Fake-Transporte, Mocks und temporäre Verzeichnisse. Der
echte Iriun-Empfänger wird dabei weder gestartet noch beendet. `tests/test_agents.py`
prüft Agenten-Normalisierung, Profil/Aufgaben im System-Prompt und die MCP-Auswahl.

---

## 📷 Live-Kamera mit dem Handy (Iriun Webcam)

Das Handy wird über **Iriun Webcam** als echte Webcam eingebunden. Der
Linux-Empfänger schreibt in ein `v4l2loopback`-Gerät (`/dev/video0`,
Kartenname `Iriun Webcam`); der Browser liest dieses Gerät mit `getUserMedia`.
Es wird **kein** Cloud-Dienst und kein zusätzlicher Streaming-Server benötigt.

**Einmalig einrichten:**

```bash
# Iriun-Empfänger von iriun.com herunterladen und installieren (falls noch nicht vorhanden):
sudo dpkg -i iriunwebcam-*.deb

# v4l2loopback laden (die Iriun-Installation legt die Optionen meist schon ab):
sudo modprobe v4l2loopback exclusive_caps=1 devices=1 \
     card_label="Iriun Webcam,Iriun Webcam #2,Iriun Webcam #3,Iriun Webcam #4"
```

Die mitgelieferte Datei `/etc/modprobe.d/iriunwebcam-options.conf` setzt die
gleichen Optionen dauerhaft. Danach den Empfänger starten:

```bash
iriunwebcam                         # oder ./start.sh (startet ihn bei Display automatisch)
```

Auf dem Handy die **Iriun-Webcam-App** öffnen; Handy und PC müssen im selben
WLAN sein. Sobald die App verbunden ist, erscheint das Bild im Chat.

**Im Chat:**

| Bedienung | Wirkung |
|---|---|
| 📷-Knopf oben | öffnet/schließt das **Live-Fenster**; es schwebt frei über der Seite, lässt sich am Kopf verschieben und an der Ecke unten rechts frei vergrößern/verkleinern (Mindestgröße 200 × 200, Position und Größe bleiben im Browser gespeichert, Doppelklick auf den Kopf setzt beides zurück) |
| **Start / Stopp** | startet/stoppt die Browser-Kamera (Iriun wird automatisch bevorzugt) |
| Geräteauswahl | „Automatisch · Iriun bevorzugt“ oder ein konkretes Kameragerät |
| **Foto** | hängt einen Schnappschuss an die nächste Nachricht an und füllt eine Frage vor |
| **KI** | nimmt sofort ein Bild auf und schickt es direkt an das lokale Vision-Modell |
| **Auto** | analysiert im gewählten Intervall (10 s bis 5 min, **Standard 60 s**) selbstständig — nur wenn der Chat idle ist, kein Text/Anhang wartet und der Tab sichtbar ist. Nach dem Kamerastart ist Auto standardmäßig bereits aktiv (`cam_auto_default`) |

Der Empfänger lässt sich auch in ⚙️ **Einstellungen → 📷 Live-Kamera** starten,
stoppen und neu prüfen. Gerätewahl und Intervall werden lokal im Browser
(`localStorage`) gespeichert.

**Datenschutz:** Das Livebild bleibt im Browser und wird nicht dauerhaft
aufgezeichnet. Nur ein manueller Schnappschuss, ein Auto-Bild oder ein kurzer
Live-Clip (maximal 6 Frames) geht an das **lokale** Vision-Modell. Der
TTSForFree-Key ist an der Kamera nicht beteiligt.

**Wenn kein Bild kommt:**

- „Kamerazugriff verweigert“ → im Browser über das Schloss-Symbol die Kamera
  für `127.0.0.1:8090` erlauben und die Seite neu laden.
- „Keine Kamera gefunden“ → läuft `iriunwebcam`? Ist das Handy im selben WLAN
  und in der Iriun-App verbunden?
- „Kamera belegt“ → OBS, Zoom o. Ä. halten `/dev/video0` offen; dort schließen.
- Status prüfen: `curl http://127.0.0.1:8090/api/camera/status` zeigt
  `iriun_running`, `devices` und `capture_ready`.

## 🎨 Bildgenerierung mit ComfyUI (lokal)

Der Chat kann Bilder lokal über den vorhandenen **ComfyUI** unter
`/pfad/zu/ComfyUI` erzeugen — ausschließlich auf `127.0.0.1:8188`, ohne
Cloud und ohne ComfyUI-Cloud-MCP. Läuft ComfyUI noch nicht, startet der
Chat-Server es beim ersten Bildauftrag automatisch (Log: `data/comfyui.log`).

Einfach im Chatfenster schreiben, z. B.:

- „Erstelle mir ein Bild von einem roten Apfel auf einem Holztisch“
- „Male mir ein Bild von einer Katze im Garten“
- „Generiere ein Foto von einem Leuchtturm im Sturm bei Nacht“

Der Agent antwortet mit der internen Direktive `[[BILD: …]]`; der Server baut
daraus den Standard-txt2img-Workflow (`CheckpointLoaderSimple` →
`CLIPTextEncode` positiv/negativ → `EmptyLatentImage` → `KSampler` →
`VAEDecode` → `SaveImage`), wartet auf `/history` und lädt das Bild über
`/view`. Erkennt der Server trotz klarer Bildabsicht keine Direktive, übersetzt
er den Wunsch mit dem lokalen Modell ins Englische und generiert als Fallback.
Das Bild landet in `data/generated/`, wird unter `/api/generated/<datei>`
ausgeliefert und erscheint als größere Vorschau direkt unter der Antwort – auch
ohne Neuladen der Seite.

**Folgebilder & Referenzbilder:** Aufträge wie „Mach mir noch eins“, „Noch ein
Bild bitte“ oder „ein weiteres von der selben Frau“ erkennt der Server auch
ohne erneutes Bild-Nomen, wenn die Sitzung schon ein Bild enthält. Der letzte
Bild-Prompt der Sitzung wird als Konsistenz-Referenz mitgegeben; angehängte
Referenzfotos beschreibt das lokale Vision-Modell kurz. ComfyUI selbst bleibt
txt2img (keine echte Bild-zu-Bild-Kopie).

Einstellungen in `config.json`:

| Schlüssel | Standard | Bedeutung |
|---|---|---|
| `comfyui_enabled` | `true` | Bildgenerierung im Chat aktiv |
| `comfyui_url` | `http://127.0.0.1:8188` | nur lokale Adressen erlaubt |
| `comfyui_checkpoint` | `CyberRealisticXLPlay_V10.0_FP16.safetensors` | Checkpoint |
| `comfyui_steps` / `comfyui_cfg` | `18` / `6.0` | Schritte und CFG |
| `comfyui_sampler` / `comfyui_scheduler` | `dpmpp_2m` / `karras` | Sampler |
| `comfyui_width` / `comfyui_height` | `768` / `768` | Bildgröße |
| `comfyui_timeout` | `300` | Wartezeit in Sekunden |
| `comfyui_autostart` | `true` | ComfyUI bei Bedarf starten |
| `comfyui_dir` / `comfyui_python` | `/pfad/zu/ComfyUI` / `/pfad/zu/venv/bin/python3` | Pfade |

Auf der GTX 1060 (6 GB, `--lowvram --reserve-vram 0.8`) dauert ein 768×768-Bild
mit 18 Schritten etwa **75–100 Sekunden**; der Status im Chat zeigt die
verstrichene Zeit. Bei GPU-Speichermangel (OOM) versucht der Client automatisch
einmal eine kleinere Auflösung (max. 512×512, max. 12 Schritte). Verwaiste oder
doppelte `llama-server`-Prozesse derselben Installation werden vor der
Bildgenerierung bzw. beim Start beendet, damit sie keinen VRAM blockieren.
`./stop.sh` beendet auch ein laufendes lokales ComfyUI und hängende
Modellprozesse. Diagnose: `curl http://127.0.0.1:8090/api/comfyui/status` oder
`./status.sh`.

---

## 📱 Smartphone-/Online-Ansicht

Die Oberfläche skaliert auf Handys (getestet bei 390×844 und 360×740 px) ohne
horizontalen Überlauf und ohne iOS-Auto-Zoom:

- Sidebar wird bis 980 px Breite zur Off-Canvas-Schublade (Menü-Knopf oben
  links), Einstellungen sind ab 900 px einspaltig mit horizontal scrollbarer
  Tab-Leiste.
- Kompakte Topbar (Terminal/Export/Suche/Stimme auf kleinen Displays nur in den
  Einstellungen), Touch-Ziele ≥ 32–38 px, Safe-Area-Abstände für Notch und
  Home-Indikator (`viewport-fit=cover`, `100dvh` bei Dialogen).
- ComfyUI-Bilder füllen die Bubble-Breite (max. 68 vh Höhe); Eingabefeld mit
  16 px Schrift, kurzer Platzhalter („Nachricht …“).
- Das Live-Kamera-Fenster öffnet sich auf schmalen Displays nicht mehr
  automatisch, sondern nur per Kamera-Knopf, und bleibt auf die Bildschirmbreite
  begrenzt.

---

## 🎙 Wake-Wort wählen & Mikrofonwahl

Der Ohr-Knopf neben dem MCU-Mikrofon aktiviert den freihändigen Sprachbefehl.
Das **Wake-Wort wählst du direkt in der Eingabeleiste** über die Auswahl
**„Schatzie“ ▾** links neben den Schnellaktionen. Dort stehen die Vorgaben
**Schatzie, Nacke, Hey Nacke, Computer, Jarvis, Frida, Luna und Nova** sowie
**Custom …** für eine eigene Phrase. Das aktuelle Wort ist mit Häkchen markiert
und bleibt zusammen mit der Auswahl im Browser (`localStorage`) gespeichert.
Alternativ lässt sich der Sprachbefehl in ⚙️ **Einstellungen → 🎙 MCU** ein-
und ausschalten.

**So funktioniert es:**

1. Der Browser hört mit `SpeechRecognition` kontinuierlich auf das gewählte
   Wake-Wort. Beim Standard **„Schatzie“** werden auch „Schatzi“, „Schatzy“,
   „Schaetzie“ und ein vorangestelltes „Hey“ erkannt. Eigene Wörter und Phrasen
   gelten als eigenständiges Wort; Umlaute sind tolerant (`ä` = `ae`,
   `ö` = `oe`, `ü` = `ue`, `ß` = `ss`). Die Erkennung prüft alle Alternativen
   des Browser-Sprachdienstes und startet nach einem automatischen Session-Ende
   selbstständig neu.
2. Wird die Phrase erkannt, beginnt sofort das Diktat. Alles nach der Phrase
   landet direkt im Chat-Eingabefeld; vorhandener Text bleibt davor erhalten.
   Ein kurzer Hinweis („… gehört – ich diktiere …“) bestätigt den Start.
3. Nach dem ersten gesprochenen Wort beendet **3 Sekunden Stille** das Diktat
   automatisch. Vor dem ersten Wort bleiben **8 Sekunden** Zeit – man muss also
   nach dem Wake-Wort nicht sofort lossprechen. Der Text bleibt im Eingabefeld
   stehen und wird **nicht** automatisch gesendet.
4. Danach ist der Sprachbefehl sofort wieder bereit. Während einer manuellen
   MCU-Aufnahme pausiert er und wird nach dem Stopp automatisch reaktiviert.
   Die Statuszeile zeigt bei Bedarf an, was der Browser zuletzt verstanden hat.

**Custom-Wake-Wort:** In der Auswahl unten auf **Custom …** tippen, die
gewünschte Phrase mit der Tastatur eingeben (z. B. `Hey Frida`) und
**Übernehmen** drücken. Erlaubt sind Buchstaben, Zahlen, Leerzeichen und
Bindestriche; Satzzeichen werden entfernt. Die Phrase ist sofort aktiv und wird
beim nächsten Laden wiederhergestellt. Kurze, deutlich sprechbare Wörter
funktionieren am besten.

**Mikrofon wählen:** Unter **Einstellungen → 🎙 MCU → Mikrofon für MCU &
Sprachbefehl** stehen nach der Freigabe alle Eingabegeräte des Systems,
einschließlich eines Iriun-/Handy-Mikrofons. „Mikrofon freigeben“ öffnet die
Browser-Nachfrage und füllt die Gerätenamen. Chrome/Edge ab Version **135**
können den Ton des gewählten Geräts direkt an `SpeechRecognition.start(track)`
übergeben; ältere Browser ignorieren die Gerätewahl und nutzen das
System-Standardmikrofon.

**Iriun-Mikrofon unter Linux freischalten** (einmalig, Terminal):

```bash
# ALSA-Loopback für Iriuns virtuelles Mikrofon laden
sudo modprobe snd-aloop

# Damit es nach jedem Neustart verfügbar ist
# (der Iriun-Installer legt /etc/modules-load.d/iriunwebcam.conf meist schon an):
echo snd-aloop | sudo tee /etc/modules-load.d/iriun-mic.conf

# PipeWire/PulseAudio-Eingang sichtbar machen.
# Iriun schreibt auf Loopback-Gerät 1 -> aufgenommen wird von Gerät 0:
pactl load-module module-alsa-source device=hw:Loopback,0,0 \
      source_properties=device.description=Iriun-Mikrofon
```

Meldet `modprobe` **„No such device“**, ist der vom Iriun-Paket fest
vorgegebene Kartenindex 3 bereits belegt (z. B. durch ein USB-Audio-Interface).
Dann in `/etc/modprobe.d/iriunwebcam-options.conf` die Zeile
`options snd-aloop index=3` ändern (z. B. auf `index=4`) oder löschen — ALSA
vergibt dann automatisch einen freien Platz. Iriun findet die Karte über den
Namen `Loopback`, der Index ist egal. `start.sh` legt die Audioquelle beim
Start automatisch an, falls sie fehlt.

Danach `pactl list short sources` prüfen: Dort sollte eine Quelle mit
„Iriun“ erscheinen. Iriun auf dem Handy verbinden, in den Chat-Einstellungen
**Geräte prüfen** drücken und das Iriun-Mikrofon auswählen. Ohne Telefon bzw.
ohne `snd-aloop` bleibt die Liste beim normalen Systemmikrofon — das ist
erwartet. Der Mikrofonzugriff läuft ausschließlich über den Browser; der
TTSForFree-Key ist daran nicht beteiligt.

**Wenn der Sprachbefehl nicht startet:**

- Ohr-Knopf zeigt ein rotes Fehlerzeichen → noch einmal antippen und die
  Mikrofonfreigabe im Browser erlauben (Schloss-Symbol).
- „Sprachbefehl: pausiert (MCU aktiv)“ → zuerst die manuelle MCU-Aufnahme
  stoppen; danach lauscht der Befehl wieder automatisch.
- Kein „Schatzie“ erkannt → Erkennungssprache prüfen, näher am Mikrofon
  sprechen und im Zweifel das richtige Gerät auswählen. Die Statuszeile zeigt
  unter „gehört:“, was der Browser verstanden hat. Bei älteren Browsern
  entscheidet das Betriebssystem über das Standardmikrofon.
- „Browser-Sprachdienst nicht erreichbar“ → Chrome oder Edge mit
  Internetverbindung verwenden. Chromium-Builds ohne Google-Sprachdienst
  können die Web-Speech-API nicht nutzen; die App versucht es kurz automatisch
  erneut und zeigt danach eine verständliche Meldung.
- Ständiges Nachfragen nach dem Mikrofon → im Browser
  `http://127.0.0.1:8090` dauerhaft erlauben (nicht `file://` verwenden).

---

## 🗣 Sprachbefehle nach dem Wake-Wort

Nach dem Wake-Wort versteht die App zusätzlich feste Kurzbefehle. Sie werden
**vor** dem Diktat abgefangen und landen nicht im Eingabefeld. Erkannt wird nur
der ganze Satz (z. B. „Schatzie, **verbinde die Kamera**“ oder
„Computer, **verbinde die Kamera**“); normale Diktate wie
„Kannst du den Text später abschicken?“ lösen bewusst **keinen** Befehl aus.
Höflichkeitswörter wie „bitte“, „mal“ oder „jetzt“ sind erlaubt.

| Befehl nach dem Wake-Wort | Wirkung |
|---|---|
| „Text abschicken“, „Nachricht senden“, „Absenden“, „Schick das ab“, „Raus damit“ | sendet den Text im Eingabefeld (und vorhandene Anhänge) |
| „Verbinde die Kamera“, „Kamera starten“, „Handykamera an“, „Iriun starten“ | öffnet das Live-Fenster und startet die Kamera (Iriun bevorzugt) |
| „Kamera auf Auto einstellen“, „Kamera Automatik“, „Kamera in den Automatikmodus“ | aktiviert den Auto-Modus mit dem eingestellten Intervall (Standard 60 s) |
| „Live-Modus starten“, „Live-Modus einschalten“, „Gesprächsmodus“ | startet den Live-Chat (hören · sehen · sprechen) |
| „Live-Modus beenden“, „Live-Modus ausschalten“, „Live-Modus deaktivieren“ | beendet den Live-Chat |
| „Stopp“, „Hör auf“, „Sei still“, „Ruhe“, „Abbrechen“, „Schluss“ | stoppt Live-Modus, laufende Stimme **und** die Antwort |

Die Befehle funktionieren auch **im Live-Modus**: Dort werden sie ebenfalls
erkannt und ausgeführt, statt als Frage an die KI zu gehen. Während die KI
spricht, pausiert das Mikrofon, damit sie sich nicht selbst hört; danach
lauscht der Live-Modus wieder. Im normalen Diktat bleibt ein nicht erkannter
Satz wie gewohnt im Eingabefeld stehen; im Live-Modus wird er als Frage
abgeschickt.

Die Zuordnung liegt in `web/js/wakecommands.js` und ist ohne DOM testbar
(`tests/wakecommands.test.mjs`).

---

## 🔴 Live-Chat · hören · sehen · sprechen

Der 🔴-Knopf oben (oder ⚙️ **Einstellungen → 🔴 Live-Chat**) startet einen
fortlaufenden Gesprächsmodus:

1. **Hören:** Das Mikrofon läuft dauerhaft über `SpeechRecognition`. Nach einer
   Sprechpause von **1,6 s** wird der erkannte Satz automatisch abgeschickt –
   ohne Enter und ohne den Senden-Knopf.
2. **Sehen:** Ist „Kamerabild mitschicken“ aktiv und die Kamera läuft, wird pro
   Spracheingabe ein frisches Bild aufgenommen und zusammen mit der Frage an das
   lokale Vision-Modell geschickt. Ist die Kamera noch aus, versucht der
   Live-Modus sie automatisch zu starten.
3. **Sprechen:** Die Antwort wird wie gewohnt vorgelesen. Während der
   Sprachausgabe pausiert das Mikrofon (kein Echo); danach hört der Live-Modus
   automatisch wieder zu.

**Einstellungen:** „Kamerabild mitschicken“ (Standard **an**) und „Live-Modus
nach dem Seitenstart automatisch aktivieren“ (Standard **aus**, weil Browser
Mikrofon und Kamera erst nach einer Freigabe erlauben).

**Wichtig – kein echtes Dauer-Video:** Das Gemma-Modell verarbeitet
einzelne Bilder, keinen Videostream. Der Live-Modus ist deshalb **turn-based**:
ein Bild pro gesprochener Frage. Der 60-s-Auto-Modus pausiert, solange Live
läuft, und wird danach – falls er vorher aktiv war – automatisch fortgesetzt.
Für echte Bewegtbild-Analyse wäre ein anderes Modell/API nötig.

**Wenn der Live-Modus nicht startet:**

- „Browser-Sprachdienst nicht erreichbar“ → Chrome/Edge mit Internet nutzen.
- Mikrofon-/Kamerafreigabe im Browser dauerhaft für `127.0.0.1:8090` erlauben.
- Während einer manuellen MCU-Aufnahme ist der Live-Modus nicht aktiv; erst
  stoppen, dann starten. Der „Schatzie“-Befehl pausiert, solange Live läuft.

---

## 🧭 Was die App kann

| Funktion | Wie |
|---|---|
| 💬 Chat | Texteingabe unten, Enter = senden; Antwort erscheint Wort für Wort (Streaming) |
| 🖼 **Vision / Bild-Beschreibung** | 📎-Knopf (oder Drag&Drop / Einfügen). Schnellknopf **„📖 Bild beschreiben“**; Bilder (auch PNG mit Transparenz) werden automatisch in RGB-JPEG umgewandelt |
| 📷 **Live-Kamera (Iriun)** | Handy als Webcam: frei verschieb- und skalierbares Fenster (Position und Größe lokal gespeichert, Mindestgröße 200 × 200, Doppelklick setzt beides zurück), Start/Stopp, Gerätewahl, Foto-Anhang, direkte KI-Analyse und Auto-Modus (10 s–5 min, Standard 60 s, nach Start automatisch an). Rein lokal über `v4l2loopback` |
| 🎨 **Bildgenerierung (ComfyUI)** | Lokale txt2img-Erzeugung auf Kommando im Chat („Erstelle mir ein Bild von …“). ComfyUI unter `127.0.0.1:8188` wird bei Bedarf automatisch gestartet; Bilder landen in `data/generated/` und erscheinen als Vorschau in der Antwort |
| 🎙 **Wake-Wort** | Ohr-Knopf aktiviert; Auswahl in der Eingabeleiste (Schatzie, Nacke, Hey Nacke, Computer, Jarvis, Frida, Luna, Nova oder Custom). Die Wake-Phrase startet das Diktat direkt ins Eingabefeld, nach dem ersten Wort beenden 3 s Stille das Diktat. Zusätzlich feste Sprachbefehle (Text abschicken, Kamera verbinden, Kamera-Auto, Live an/aus, Stopp). Mikrofon in den Einstellungen wählbar (auch Iriun/Handy) |
| 🔴 **Live-Chat** | Dauerhaftes Zuhören, Auto-Senden nach 1,6 s Sprechpause, optional ein Kamerabild pro Frage und vorgelesene Antworten. Mikrofon pausiert während der Sprachausgabe. Turn-based, kein Dauer-Videostream |
| 🌐 **Websuche** | 🌐-Knopf oben aktivieren → Suchergebnisse erscheinen als Quellen-Karten, die Antwort belegt sie. Oder die KI schickt selbst `[[SUCHE: …]]` |
| 📄 Webseite lesen | Die KI kann `[[LESE: url]]` nutzen, um Seiten selbst zu lesen |
| 💾 **Dateien schreiben** | Die KI kann per `[[SCHREIBE: name.txt]]` Notizen in `data/notizen/` speichern (Badge im Chat, Ordner in der Seitenleiste) |
| 🔊 **Weibliche Stimme** | 🔊-Knopf aktiv = jede Antwort wird automatisch vorgelesen. Standard ist die **kostenlose** edge-Stimme `de-DE-TanjaNeural` (deutsch, weiblich, +5 % Tempo); offline springt espeak-ng ein. Jede Antwort hat einen ▶-Knopf zum erneuten Anhören, die Einstellungen einen lokalen Stimmentest |
| ☁️ **TTSForFree** | Optionaler Cloud-TTS-Proxy (Credits) mit Live-Sprachen/Stimmen, Favoriten/eigenen Stimmen, Vorschau, Kostenanzeige, idempotentem CreateBy, Refresh-Resume und Audio-Download. Standardmäßig **aus** |
| 🧠 **Gedächtnis** | Jede Unterhaltung landet in `data/sessions/*.json`; beim Start wird **die letzte Unterhaltung automatisch geladen** — der Chat weiß, wo du aufgehört hast |
| 🤖 **Agenten** | Eigene Profile mit festen Aufgaben und eigener MCP-Auswahl. In der Seitenleiste anlegen, pro Unterhaltung aktivieren; der aktive Agent erscheint als Badge oben |
| 🖥 **System-Terminal** | **Strg + ^** (Taste links neben der 1) oder der Terminal-Knopf unten rechts; echte Linux-Shell im VS-Code-Stil mit Clear, Neustart, Maximieren und ziehbarer Höhe |
| ⚙️ Einstellungen | Zweispaltig mit Suche und Kategorien (Allgemein, Stimme & TTS, Spracheingabe, Kamera & Live, Websuche, Dateien & MCP, Terminal, Erweitert); gespeichert in `config.json` auf dem Stick |

**🗂 Aufgeräumte Seitenleiste:** Unterhaltungen, Agenten, Ablage und System sind
wie im Einstellungsdialog in aufklappbare Kategorien gegliedert. Der Zustand
(offen/zu) bleibt im Browser gespeichert; „System“ bündelt Einstellungen,
Terminal, Mitgliederbereich und Live-Chat.

**⚙️ Einstellungen:** Der Dialog ist zweispaltig aufgebaut — links Suche und
Kategorien, rechts die Einstellungen als Zeilen mit Beschreibung und Schalter.
Die Suche filtert live über alle Bereiche; die zuletzt geöffnete Kategorie
bleibt im Browser gespeichert.

**Ein Modell für alles:** Text und Bild laufen über dasselbe
**Gemma-4-E2B Q4_K_P** (3,3 GB) samt Vision-Encoder (`mmproj`, 940 MB) auf der GPU.
Es gibt keine getrennte Roh-Analyse und keine Übersetzungsstufe mehr — das Modell
versteht Bilder direkt und antwortet auf Deutsch. Das Bild wird dabei **vor** die
Textfrage gestellt (`image_first: true` in `config.json`), weil Gemmas Chat-Template
den `<|image|>`-Platzhalter in dieser Reihenfolge erwartet; andersherum erfindet das
Modell Bilddetails (im Test: „kleines Zeichen unten rechts“ auf einer rein roten Fläche).
Fehlt ein Detail wirklich, schreibt es „nicht klar erkennbar“ statt zu raten.
**Ohne Bild** im Chat unterlässt die KI die Bild-Bewertungs-Struktur komplett und
antwortet direkt auf die Frage. Sampling: `temperature 0.55 / top_p 0.90 /
repeat_penalty 1.15 / max_tokens 700` — gegen Wiederholungs-Schleifen und Ausufern.

**🧬 Persönlichkeit aus Dateien:** Nacke*Dei liest ihre Identität bei JEDER Anfrage
neu aus zwei Markdown-Dateien auf dem Stick (eine Ebene über `KI-Chat/`):

| Datei | Inhalt |
|---|---|
| `SOUL.md` | Der Kern — wer sie ist, Ton, Wesen, Stil |
| `AGENTS.md` | Arbeitsregeln — Sprache, Antwortlänge, Bild-Ablauf, Werkzeug-Nutzung |

- Datei öffnen, Text ändern, speichern — **die nächste Chat-Nachricht folgt
  sofort der neuen Persönlichkeit** (kein Neustart nötig).
- Umleitung möglich: `config.json` → `soul_file` / `agents_file`
  (Pfad relativ zu `KI-Chat/` oder absolut).
- Fehlen beide Dateien, greift der klassische `persona`-Text aus `config.json`.
- Technik-Hinweis: `server.py` setzt beide Dateien als System-Prompt an den Start.
  Das Modell hat 4096 Tokens Kontext — genug für Persona, Regeln und mehrere Bilder
  (~196 Tokens pro Bild).

### 🤖 Eigene Agenten (Profil · Aufgaben · MCPs)

Unter **Seitenleiste → Agenten** legst du beliebig viele eigene Agenten an.
Jeder Agent hat ein eigenes Profil, feste Aufgaben und eine eigene MCP-Auswahl;
die Auswahl gilt pro Unterhaltung und wird in der Sitzung gespeichert.

- **Profil:** ersetzt die Standard-Persönlichkeit (`SOUL.md` / `AGENTS.md`).
  Mit dem Häkchen „Basis-Persönlichkeit zusätzlich laden“ wird das Profil nur
  angehängt.
- **Aufgaben & Regeln:** werden bei jeder Nachricht als verbindlicher Block an
  den System-Prompt gehängt — z. B. „Nenne immer Quellen“.
- **MCP-Server:** nur die ausgewählten Server stehen diesem Agenten zur
  Verfügung. „Keine“ schaltet MCP für ihn komplett ab. Die Server selbst
  verwaltest du unter Einstellungen → Dateien & MCP.
- **Aktivierung:** Agent in der Seitenleiste anklicken (grünes „AKTIV“), oben
  erscheint sein Badge. Ein Klick auf das Badge wählt ihn wieder ab. Neue Chats
  übernehmen den aktuell gewählten Agenten; bestehende Sitzungen behalten ihren.
- Gespeichert wird alles in `config.json` unter `"agents"`:

```json
"agents": [
  { "id": "research", "name": "Recherche", "emoji": "🔎",
    "profile": "Du bist ein präziser Recherche-Agent …",
    "tasks": "Nenne immer Quellen und Unsicherheiten.",
    "keep_persona": false, "mcp": ["gedaechtnis"] }
]
```

`"mcp": []` bedeutet bewusst **keine** MCP-Werkzeuge; fehlt der Schlüssel,
bleiben alle Server verfügbar.

**🔌 MCP-Server (Werkzeuge erweitern):** Nacke*Dei kann sich mit
**MCP-Servern** (Model Context Protocol) verbinden und deren Werkzeuge nutzen.
Konfiguration über ⚙️ Einstellungen → „MCP-Server-Liste" oder direkt in
`config.json` → `"mcp_servers"`:

```json
"mcp_servers": [
  { "name": "gedaechtnis",
    "command": ["python3", "mcp/memory-server.py"],      // stdio-Server
    "enabled": true },
  { "name": "webfetch", "url": "http://127.0.0.1:8811/mcp" }  // HTTP-Server
]
```

- **stdio** = Unterprozess (`python3 …` oder `npx @modelcontextprotocol/…`),
  **url** = Streamable-HTTP-Endpunkt. `enabled: false` deaktiviert.
- Beim Chatten startet der Chat-Server verbundene Server **automatisch**,
  listet deren Werkzeuge in Nacke*Dei's System-Prompt auf und führt ihre Aufrufe
  aus — Nacke*Dei ruft sie mit `[[MCP: servername.toolname {"param": "wert"}]]` auf
  (Statuszeile „🔌 MCP-Werkzeug: …"). Ergebnisse fließen in die Antwort zurück.
- Mitgelieferter Demo-Server `mcp/memory-server.py`: Nacke*Dei's **dauerhaftes
  Gedächtnis** (Datum/Uhrzeit, Merksätze speichern/lesen/löschen in
  `data/mcp-memory.json` — überlebt Neustarts).
- Verwaltung/Status: ⚙️ Einstellungen (Status-Punkte, Werkzeugliste,
  ↻-Knopf zum Neu-Verbinden) oder `GET/POST /api/mcp`.

**🖥 Integriertes System-Terminal:** Das Panel unten ist keine Simulation,
sondern eine echte PTY-Shell mit deinen Linux-Benutzerrechten — wie das
Terminal in VS Code.

- Öffnen/Schließen: **Strg + ^** (Taste links neben der 1) oder der
  Terminal-Knopf in der Statusleiste.
- Startet im `KI-Chat/`-Ordner; `terminal_cwd` in `config.json` ändert den
  Startordner (z. B. `"~/Schreibtisch"`).
- Clear, Neustart, Maximieren und Ziehen der Oberkante; die Shell bleibt beim
  Einklappen erhalten.
- Läuft ausschließlich über `127.0.0.1`; xterm.js ist lokal unter
  `web/vendor/` gebündelt, also offline nutzbar.
- Abschalten: `"terminal_enabled": false` in `config.json` oder in den
  Einstellungen.

---

## 🧱 Aufbau (Wofür ist welche Datei?)

```
KI-Chat/
├── start.sh          ▸ EIN Befehl — startet KI-Modell, App und Browser
├── stop.sh           ▸ alles beenden (Sucht die Prozesse über die Ports)
├── server.py         ▸ Hirn: Chat-Server (Routing, Werkzeuge, Websuche, TTS, Sitzungen)
├── comfyui_client.py ▸ Lokale ComfyUI-Anbindung (txt2img-Workflow, Autostart, Bildablage)
├── ttsforfree_client.py  ▸ Server-side API-Client (Live-Metadaten, Retry/Backoff)
├── ttsforfree_service.py ▸ Idempotenz-Ledger, CreateBy-Service, Audio-Cache
├── .env.example      ▸ Vorlage für den TTSForFree-Key (echte .env bleibt lokal)
├── config.json       ▸ Einstellungen (Ports, Stimme, Persönlichkeit …)
├── vicuna-v15.jinja  ▸ Chat-Vorlage für das LLaVA-Reserve-Modell (Gemma nutzt --jinja)
├── web/              ▸ Benutzeroberfläche (HTML/CSS/JS, vendor/xterm.js fürs Terminal)
├── tests/            ▸ fokussierte Tests (Python unittest + Node node:test)
├── models/           ▸ aktive und Reserve-Modelle (siehe README-LOKAL.md)
├── bin/
│   ├── llama-b12110/ ▸ llama.cpp-Server (b12110, Vulkan) — Text + Bild auf der GPU
│   └── llamafile-0.10.6-thin  ▸ älterer llamafile (Ersatz, falls llama.cpp fehlt)
├── pylibs/           ▸ edge-tts für die Sprachausgabe
└── data/
    ├── sessions/     ▸ 💾 deine Unterhaltungen (bleiben beim Neustart!)
    ├── notizen/      ▸ 🗂 Dateien, die die KI geschrieben hat
    ├── audio/        ▸ 🎙 generierte MP3s (max. 80 werden behalten)
    ├── generated/    ▸ 🎨 lokal mit ComfyUI erzeugte Bilder
    ├── ai.log        ▸ Protokoll des KI-Modells (Text + Bild)
    ├── iriun.log     ▸ Protokoll des Iriun-Kameraempfängers
    ├── comfyui.log   ▸ Protokoll des automatisch gestarteten ComfyUI
    └── server.log    ▸ Protokoll des Chat-Servers
```

Die Modelle liegen in `models/` und werden in `config.json` unter
`gguf` / `mmproj` benannt. Aktiv sind `Gemma-4-E2B-…-Q4_K_P.gguf` und
`mmproj-Gemma-4-E2B-…-f16.gguf`; Q8 und LLaVA bleiben als Reserve/Fallback
auf der Platte.

> 🧨 **Reserve-Modelle:** `Gemma-4-E2B-…-Q8_K_P.gguf`, `llava-v1.5-7b-q4.gguf`
> und `mmproj-llava-v1.5-f16-patched.gguf` liegen weiterhin in `models/`, werden
> aber im Normalbetrieb nicht geladen. Zum Zurückschalten genügen die alten Pfade
> in `config.json` (Backup: `config.json.bak-single`) plus `use_text_model` /
> `image_first` anpassen.

> ⚠️ **mmproj-patched (nur LLaVA-Reserve):** „mmproj-llava-v1.5-f16-patched.gguf“
> ist das originale mmproj mit repariertem `clip.projector_type`-Metadaten-Feld —
> nur so lädt es in aktuellen llama.cpp-Versionen. Für das aktive Gemma-Modell
> wird stattdessen `mmproj-Gemma-4-E2B-…-f16.gguf` benutzt.

---

## 🪄 Werkzeug-Sprache der KI (für Neugierige)

Die KI kennt diese Werkzeuge (im System-Prompt hinterlegt, wird vom Chat-Server automatisch ausgeführt):

| Anweisung | Wirkung |
|---|---|
| `[[BILD: englischer Prompt]]` | Erzeugt lokal über ComfyUI ein txt2img-Bild und zeigt es in der Antwort (nur bei aktivierter ComfyUI-Anbindung) |
| `[[SUCHE: Stichworte]]` | Lädt DuckDuckGo-Suchergebnisse ins Gespräch; danach antwortet die KI mit Quellen |
| `[[LESE: https://…]]` | Liest den sichtbaren Text einer Website |
| `[[SCHREIBE: name.txt]] … [[/SCHREIBE]]` | Speichert eine Datei in `data/notizen/` |

Mit dem UI-Schalter 🌐 oben reicht auch einfach normales Fragen: Dann fügt die App
Suchergebnisse automatisch **vor** der Antwort ein.

---

## 🛠 Problemlösung

**Browser zeigt nichts**
→ `./start.sh` im Terminal läuft noch? Die Prozesse laufen weiter, solange der Stick
eingehängt ist; Details in `data/server.log`.

**Statusleiste zeigt „offline“**
→ Lädt das Modell gerade? prüfe:
- `curl http://127.0.0.1:8080/health` — `{"status":"ok"}` = KI bereit
- `curl http://127.0.0.1:8090/api/health` — Chat-Server bereit

**Antworten kommen nur als sinnlose Zahl / Bilddiskription mit Zahlen ("93")**
→ Bild konnte nicht verarbeitet werden (Alphakanal im PNG, zu großes Bild oder
veraltetes mmproj). server.py wandelt Bilder aber automatisch nach RGB-JPEG um;
prüfe `data/ai.log`.

**Modell antwortet auf Englisch**
→ Das aktive Gemma-Modell antwortet auf Deutsch; kommt Englisch, ist meist noch
das LLaVA-Reserve-Modell in `config.json` eingetragen. `gguf`, `mmproj` und
`image_first` prüfen (siehe `config.json.bak-single` als Referenz).

**Lange Ladezeit der Bildantworten**
→ Mit GPU: erste Wörter nach ~2–3 s, fertige Antwort ~15 s. Ohne GPU (CPU-Vulkan fehlt)
ist alles deutlich langsamer — `nvidia-smi` zeigt die GPU-Belegung (soll ~3,2 GB sein).

**Stimme spielt nicht / überlappt sich / klingt falsch**
- Standard ist `tts_provider="edge"` mit `de-DE-TanjaNeural`. In den
  Einstellungen unter **🔊 Stimme** prüfen, ob „Stimme aktiv“ gesetzt und Tanja
  gewählt ist. Mit **▶ Kostenlose Stimme testen** lässt sich die Stimme direkt
  prüfen, ohne eine Chat-Antwort abzuwarten.
- Pro Zeitpunkt läuft **maximal eine Stimme** — eine neue Wiedergabe stoppt automatisch
  die alte; der Play-Knopf einer Antwort ist ein **Toggle** (Wiedergabe ↔ Stopp).
- Stoppen geht **überall**: ⏹-Knopf während der Generierung, Play-Knopf der
  laufenden Antwort, oder der 🔊-Schalter oben (aus = sofort still).
- edge-tts braucht beim Generieren Internet und ist mit 30 s Timeout abgesichert;
  wenn es nicht antwortet, nutzt die App **espeak-ng** (im Chat erscheint dann
  „Offline-Stimme“). Die kostenlose Edge-Stimme braucht **keinen** API-Key.
- Eine alte `config.json` mit `de-DE-ZarlaNeural` (ungültig, erzeugt eine leere
  MP3) wird beim Laden automatisch auf Tanja korrigiert. Beim nächsten Speichern
  steht die korrigierte Stimme auch in der Datei.
- Autoplay-Schutz: Manche Browser blocken das erste Vorspielen bis du einmal
  geklickt hast — der Knopf zeigt dann „Klicken zum Abspielen“.
- Flüssiges Mitlesen während des Streamings: Der Chat-Text wird nur noch alle
  ~120 ms neu gerendert (kein Ton-Stottern mehr durch CPU-Spitzen).

**Live-Kamera bleibt schwarz / „Warte auf Handy“**
→ `iriunwebcam` läuft? Handy und PC im selben WLAN, Iriun-App geöffnet?
→ Browser-Freigabe für die Kamera erteilen (Schloss-Symbol → Kamera erlauben).
→ Belegt eine andere App (OBS, Zoom) das Gerät, gibt der Browser
  „Kamera belegt“ aus — dort schließen und im Chat **Start** erneut drücken.
→ Diagnose: `curl http://127.0.0.1:8090/api/camera/status` und
  `tail -n 40 data/iriun.log`.

**Wake-Wort reagiert nicht / Iriun-Mikrofon fehlt**
→ In der Eingabeleiste prüfen, ob das richtige Wake-Wort gewählt ist, und in
  ⚙️ **Einstellungen → 🎙 MCU**, ob der Sprachbefehl aktiviert und das richtige
  Mikrofon gewählt ist. „Geräte prüfen“ aktualisiert die Liste nach der
  Freigabe.
→ `lsmod | grep snd_aloop` und `pactl list short sources`: Fehlt die
  Iriun-Quelle, einmalig `sudo modprobe snd-aloop` ausführen und den
  PipeWire/PulseAudio-Eingang wie oben beschrieben anlegen.
→ Bei „pausiert (MCU aktiv)“ zuerst die manuelle MCU-Aufnahme beenden; danach
  lauscht der Befehl automatisch wieder.
→ Rotes Ohr-Symbol: antippen und die Mikrofonfreigabe im Browser erlauben.
  Ältere Browser (vor Chrome/Edge 135) nutzen immer das Standardmikrofon.

**Websuche zeigt nichts**
→ DuckDuckGo kann kurz drosseln. Ein paar Sekunden später erneut senden.

**Festplatte/Stick voll**
→ Alte `data/audio/*`-MP3s löschen macht Platz; Unterhaltungen mit sehr vielen Bildern
kannst du über 🗑 oder 📄 (Export) aufräumen.

---

## 💻 Technisch

- **Backend:** Python-3-Standardbibliothek (keine externen Abhängigkeiten außer edge-tts für die Stimme)
- **KI-Server:** llama.cpp `llama-server` b12110 (Vulkan-GPU; OpenAI-kompatible API).
  Aktives Modell: **Gemma-4-E2B-Uncensored Q4_K_P** + Gemma-mmproj F16 (Text **und** Bild, GPU)
  · Reserve: Gemma Q8_K_P, LLaVA-v1.5-7B Q4 + mmproj F16 (gepatcht)
- **Bild-Pfad:** Uploads werden serverseitig in RGB-JPEG (≤1280px) normalisiert; im OpenAI-Write `image_url`-Format gesendet, **Bild vor Text** (`image_first`)
- **Chat-Vorlagen:** Gemma nutzt sein eigenes Template via `--jinja`; LLaVA-Reserve nutzt `vicuna-v15.jinja`
- **Stimme:** Standard = kostenlose Microsoft-Edge-Neuralstimme
  `de-DE-TanjaNeural` (deutsch, weiblich, +5 % Tempo) · Offline-Fallback:
  espeak-ng · optional Cloud: TTSForFree CreateBy (Credits, nur mit Key)
- **TTSForFree-Sicherheit:** Key nur in `.env`/Prozess-Umgebung; Browser spricht ausschließlich
  lokale `/api/ttsforfree/*`-Routen. Stimmen-Tokens werden exakt und undurchsichtig gespeichert.
- **Kamera:** Iriun-Empfänger + `v4l2loopback`; Status/Start/Stopp über lokale
  `GET /api/camera/status` und `POST /api/camera/start|stop`. Das Livebild läuft
  direkt im Browser (`getUserMedia`), ohne Cloud oder zusätzlichen Stream-Server.
- **Sprachbefehl:** Web Speech API (`SpeechRecognition`) mit optionalem
  `start(audioTrack)` für das gewählte Mikrofon (Chrome/Edge ≥135), Wake-Phrase
  per Regex (`web/js/wakeword.js`, aktuelles Wort aus der Eingabeleiste),
  3-s-Stille-Scanner über Web-Audio-Pegel und Erkennungsereignisse.
  Mikrofon/Track bleibt während des Lauschens offen und wird beim manuellen MCU
  pausiert. Der Browser-Sprachdienst verarbeitet den Ton; die App speichert
  keine Aufnahme und der TTSForFree-Key ist nicht beteiligt.
- **Sprachbefehle:** `web/js/wakecommands.js` normalisiert den Satz (Umlaute,
  Satzzeichen, Höflichkeitswörter), entfernt ein vorangestelltes „Schatzie“ als
  Sicherheitsnetz und prüft **ganze** Befehlsmuster. Dadurch lösen normale Sätze
  keine Aktion aus.
- **Live-Modus:** kontinuierliche `SpeechRecognition`, Auto-Senden nach 1,6 s
  Stille, ein Kamerabild pro Frage (Gemma) und Pause der Erkennung während der
  TTS-Wiedergabe. Antworten laufen über denselben `/api/chat`-Stream wie im
  Chat; Auto-Modus und Live-Modus schließen sich gegenseitig aus.
- **Sicherheit:** Server bindet nur an `127.0.0.1` (nur dein PC); der Dateizugriff der KI
  ist fest auf `data/notizen/` geklemmt
