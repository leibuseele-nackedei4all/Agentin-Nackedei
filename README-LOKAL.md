# KI-Chat lokal — 30 GB RAM + 6 GB VRAM

Diese Workspace-Version ist die vom USB-Stick (`H.A.Linux`) kopierte
**KI-Chat „Nacke*Dei“**-Installation. Sie läuft jetzt komplett von der
internen Platte und koppelt beide vorhandenen Ressourcen:

| Ressource | Menge | Wofür |
|---|---|---|
| RAM | 30 GB | Modell-Reserve, Chat-Server, Browser-Cache, Notizen |
| VRAM | 6 GB (GTX 1060) | das multimodale Gemma-Modell (Text **und** Bild) |
| CPU | 4 physische Kerne (i7-4790K) | Nur im Profil `cpu` (kein Vulkan) |

Die Modelle wurden vom Stick in diesen Ordner kopiert und werden **nicht mehr
vom USB-Stick gelesen**:

```
KI-Chat/
├── models/
│   ├── Gemma-4-E2B-…-Q4_K_P.gguf                    (3,3 GB · AKTIV, Text + Bild)
│   ├── mmproj-Gemma-4-E2B-…-f16.gguf                (940 MB · AKTIV, Vision-Encoder)
│   ├── Gemma-4-E2B-…-Q8_K_P.gguf                    (4,7 GB · Reserve/Fallback)
│   ├── llava-v1.5-7b-q4.gguf                        (3,9 GB · Reserve/Fallback)
│   └── mmproj-llava-v1.5-f16-patched.gguf           (596 MB · Reserve/Fallback)
├── bin/llama-b12110/llama-server                    (Vulkan/CPU-Backend)
├── data/                                            (Sessions, Notizen, Audio, Bilder)
├── web/                                             (Chat-Oberfläche)
├── comfyui_client.py                                (lokale ComfyUI-Anbindung)
├── config.json                                      (Pfade, Sampling, ComfyUI)
├── SOUL.md / AGENTS.md                              (Persönlichkeit, mitkopiert)
├── start.sh                                         (Standard: single)
├── start-cpu.sh                                     (keine GPU)
├── stop.sh
├── status.sh                                        (RAM/VRAM/Health anzeigen)
└── bench.sh                                         (Tokens/s messen)
```

> **Seit dem Umbau auf ein Modell:** Text und Bild laufen über **dasselbe**
> Gemma-4-E2B-Q4. Der alte Zwei-Modell-Aufbau (LLaVA für Bilder + Gemma Q8 für
> Text) war der Grund für die schlechten Werte: 6 GB VRAM reichen nicht für
> zwei Modelle, also landete der größte Teil auf der CPU.

## Starten

```bash
cd "/pfad/zu/KI-Chat"
./start.sh
```

Danach im Browser: **http://127.0.0.1:8090**

Beim Start werden alte Instanzen auf den Ports 8080/8081 automatisch beendet,
falls sie aus einem anderen Ordner (z. B. noch vom USB-Stick) stammen. Eine
Instanz aus diesem Ordner wird weiterverwendet.

Beenden:

```bash
./stop.sh
```

## Profile

Es gibt nur noch **ein** Modell, das Text und Bild übernimmt. Die alten Profile
`hybrid`, `vision-gpu` und `text-gpu` sind damit gegenstandslos; sie werden
automatisch wie `single` behandelt.

| Profil | Startbefehl | Wofür |
|---|---|---|
| **single** (Standard) | `./start.sh` | Modell auf der GPU — schnellster Normalfall |
| cpu | `./start-cpu.sh` | GPU für andere Programme freihalten (sehr langsam) |

### Gemessene Werte (i7-4790K, GTX 1060 6 GB)

Mit **echtem Chat-Prompt** (Persona + Regeln, ca. 1700 Tokens Kontext):

| Messung | Wert |
|---|---|
| Generierung (Text und Bild) | **35–36 Tokens/s** |
| Prompt-Verarbeitung, warm | ~790 Tokens/s (zwischengespeicherter Prompt-Teil) |
| Prompt-Verarbeitung, kalt | ~90 Tokens/s |
| Textfrage: erste Wörter | **~2,2 s** |
| Textfrage: fertige Antwort | **~5 s** |
| Bildfrage: erste Wörter | **~2,6 s** |
| Bildfrage: fertige Antwort | **~15 s** |
| VRAM-Belegung | ~3,2 GB von 6 GB |

Zum Vergleich der alte Zwei-Modell-Aufbau: Text ~47 s, Bild ~32 s und
~0,9 Tokens/s bei Bildern.

> Der **erste** Aufruf nach dem Start ist langsamer (Vulkan-Shader-Cache).
> Danach greifen die Werte oben.

### Feinjustierung

```bash
# Standard: 256 MB VRAM freilassen
KI_SINGLE_FIT_MB=256 ./start.sh

# Mehr VRAM freilassen (falls der Browser/Desktop viel braucht)
KI_SINGLE_FIT_MB=1024 ./start.sh
```

## Kontrolle

```bash
./status.sh    # RAM, VRAM, Health, ComfyUI, Prozesse, Modelle
./bench.sh     # kurzer Text-Benchmark (Prompt + Generierung Tokens/s)
nvidia-smi     # GPU-Belegung live
```

Logs:

```bash
tail -f data/ai.log          # Modell (Text + Bild)
tail -f data/comfyui.log     # ComfyUI (nur bei automatischem Start)
tail -f data/server.log      # Chat-Webserver
```

## Wie die Kopplung funktioniert

- **Ein Modell für alles:** Gemma-4-E2B-Q4 (3,3 GB) plus separater Vision-Encoder
  (`mmproj`, 940 MB) laufen in **einem** llama.cpp-Prozess auf Port 8080.
  Derselbe Server beantwortet Text- und Bildanfragen.
- **`--jinja`:** Gemmas eigenes Chat-Template platziert den `<|image|>`-Platzhalter.
  Wichtig: Das Bild muss **vor** der Textfrage stehen — sonst erfindet das Modell
  Details (im Test: „kleines Zeichen unten rechts" auf einer rein roten Fläche).
  Das erledigt `image_first: true` in `config.json`.
- **`--fit-target`:** llama.cpp legt so viele Layer wie möglich in den VRAM und
  lässt standardmäßig 256 MB frei (`KI_SINGLE_FIT_MB`).
- **CPU-Profil:** `-ngl 0` und `--load-mode none` halten den VRAM komplett frei.
- **CPU-Threads:** Es werden die 4 physischen Kerne benutzt; Hyperthreading
  bremst llama.cpp eher.
- **Modelle intern:** Alle Modelldateien liegen auf der internen Platte.
  Der Stick wird nur noch als Backup benötigt.

## Agenten (lokal)

Die Seitenleiste ist in **Unterhaltungen · Agenten · Ablage · System** gegliedert
und lässt sich wie der Einstellungsdialog auf- und zuklappen; der Zustand wird
im Browser gespeichert. Unter **Agenten** lassen sich eigene Profile anlegen:

- eigenes Profil (ersetzt `SOUL.md`/`AGENTS.md`, optional zusätzlich laden)
- feste Aufgaben, die als System-Prompt-Block mitlaufen
- eigene MCP-Auswahl; leere Liste = keine MCP-Werkzeuge
- Agent pro Unterhaltung; neue Chats übernehmen die aktuelle Auswahl

Die Agenten liegen ausschließlich in `config.json` unter `"agents"` und werden
über `GET/POST /api/agents` gepflegt. Profil, Aufgaben und MCP-Auswahl bleiben
komplett lokal — es gibt keinen Cloud-Aufruf.

## Einstellungen (lokal)

Der Einstellungsdialog ist zweispaltig wie eine Systemsteuerung:

- **links:** Suche und Kategorien (Allgemein, Stimme & TTS, Spracheingabe,
  Kamera & Live, Websuche, Dateien & MCP, Terminal, Erweitert)
- **rechts:** Einstellungen als Zeilen mit Kurzbeschreibung und Schalter,
  Auswahl oder Eingabefeld
- Die Suche filtert live über alle Kategorien; `Esc` im Suchfeld leert sie.
- Die zuletzt geöffnete Kategorie bleibt im Browser gespeichert.
- „Speichern“ schreibt weiterhin ausschließlich nach `config.json`; Ports,
  Kontexte und Seelen-Dateien wirken erst nach einem Neustart.

## Wake-Wort (lokal)

Der Ohr-Knopf in der Eingabeleiste aktiviert den Sprachbefehl. Links daneben
steht das aktuelle Wake-Wort; ein Klick öffnet die Auswahl:

- Vorgaben: **Schatzie, Nacke, Hey Nacke, Computer, Jarvis, Frida, Luna, Nova**
- **Custom …** öffnet ein Eingabefeld für eine eigene Phrase (Buchstaben,
  Zahlen, Leerzeichen und Bindestriche; maximal 48 Zeichen). Satzzeichen werden
  entfernt, Umlaute tolerant behandelt (`ä` = `ae` usw.).
- Das aktuelle Wort ist mit Häkchen markiert und wird im Browser
  (`localStorage`) gespeichert.
- Die Erkennung nutzt das gewählte Wort sofort; ein Neustart des Browsers ist
  nicht nötig. Der Ohr-Knopf schaltet den Sprachbefehl ein und aus.

## Live-Fenster (frei beweglich & skalierbar)

Das Kamera-Fenster hängt nicht mehr an der Eingabeleiste. Es schwebt als
eigenes Fenster über der Seite. Am Kopf (Punktleiste) mit Maus oder Finger
ziehen; die Position bleibt im Browser gespeichert und wird beim nächsten
Öffnen wiederhergestellt. An der Ecke unten rechts lässt es sich frei
vergrößern und verkleinern (Mindestgröße 200 × 200, nie größer als der sichtbare
Bereich). Größe und Position liegen zusammen in `localStorage` unter
`nackedee.livecam.window.v1`. Ein Doppelklick auf den Kopf setzt beides auf die
Standardwerte zurück (300 × 300, oben rechts).

## Bildgenerierung mit ComfyUI (lokal)

Der Chat kann über den vorhandenen lokalen **ComfyUI** unter
`/pfad/zu/ComfyUI` txt2img-Bilder erzeugen — ausschließlich auf
`127.0.0.1:8188`, ohne Cloud und ohne ComfyUI-Cloud-MCP. Läuft ComfyUI noch
nicht, startet der Chat-Server es beim ersten Bildauftrag automatisch (Log:
`data/comfyui.log`); das kann beim ersten Mal etwa eine Minute dauern.

Einfach im Chatfenster schreiben, z. B.:

- „Erstelle mir ein Bild von einem roten Apfel auf einem Holztisch“
- „Male mir ein Bild von einer Katze im Garten“
- „Generiere ein Foto von einem Leuchtturm im Sturm“

Der Agent gibt die Direktive `[[BILD: …]]` aus; der Server baut daraus den
Standard-txt2img-Workflow, wartet auf `/history` und lädt das Bild über `/view`.
Hat das kleine Modell trotz klarer Bildabsicht keine Direktive ausgegeben,
übersetzt der Server den Wunsch mit dem lokalen Modell ins Englische und
generiert deterministisch als Fallback. Das Bild landet in `data/generated/`
und erscheint als größere Vorschau direkt unter der Antwort; die Sitzung
speichert die Bild-URL mit. Die Vorschau bleibt auch nach dem Antwortende
sichtbar (kein Neuladen nötig).

**Folgebilder & Referenzbilder:** Formulierungen wie „Mach mir noch eins“,
„Noch ein Bild bitte“, „ein weiteres von der selben Frau“ oder „zeichne mir
die Frau“ werden auch ohne erneutes Bild-Nomen als Bildauftrag erkannt, wenn
die Sitzung schon ein Bild enthält. Der Server nimmt den letzten Bild-Prompt
der Sitzung als Konsistenz-Referenz mit; angehängte Referenzfotos werden per
Vision kurz beschrieben. ComfyUI selbst kann nur txt2img (keine echte
Bild-zu-Bild-Kopie), die Ähnlichkeit ist daher eine Annäherung über den
Prompt.

Einstellungen in `config.json` (Standardwerte):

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
mit 18 Schritten etwa **75–100 Sekunden**; der Chat zeigt währenddessen die
verstrichene Zeit. Bei GPU-Speichermangel (OOM) versucht der Client automatisch
einmal eine kleinere Auflösung (max. 512×512, max. 12 Schritte). Verwaiste oder
doppelte `llama-server`-Prozesse derselben Installation werden vor der
Bildgenerierung bzw. beim Start beendet, damit sie keinen VRAM blockieren.
`./stop.sh` beendet auch ein laufendes lokales ComfyUI und hängende
Modellprozesse (notfalls per SIGKILL).
Diagnose: `curl http://127.0.0.1:8090/api/comfyui/status` oder `./status.sh`.

## Live-Clip (lokal)

Solange die Live-Kamera läuft, sammelt der Browser alle 0,5 s ein Bild
(höchstens 6, also etwa 3 Sekunden). Bei einer Live-Frage oder im Auto-Modus
wird daraus ein kurzes MP4 und als Video an das Modell geschickt, Frame für
Frame. Ein endloser 30-fps-Stream passt nicht in den 4096er-Kontext und würde
die 6-GB-Karte blockieren. Einzelne angehängte Fotos bleiben normale Bilder.

## Custom Sprachbefehle (lokal)

Im Drei-Punkt-Menü und in der Seitenleiste öffnet **Custom Sprachbefehle**
eine Liste aller Befehle, alphabetisch. Feste Befehle (Stopp, Kamera, Live …)
sind markiert. Unten lässt sich ein eigener Satz eintragen. Als Wirkung gibt es unter anderem
**Foto aufnehmen** (Kamera starten, falls nötig, und das Bild anhängen). Er gilt sofort
nach dem Wake-Wort, ohne Neustart, und liegt nur im Browser (`localStorage`).

## Wichtig

- Der Chat ist **nur lokal** auf `127.0.0.1` erreichbar. Nicht ohne Firewall
  mit `HOST=0.0.0.0` freigeben.
- `config.json`, `.env` und `data/` enthalten persönliche Daten bzw. einen
  TTS-API-Key. Diesen Ordner nicht ungeprüft weitergeben.
- Der alte Stick-Ordner `H.A.Linux/KI-Chat` bleibt unverändert. Nach erfolgreicher
  Prüfung kann er als Backup bleiben oder gelöscht werden.
- Wenn `nvidia-smi` zeigt, dass der VRAM fast voll ist: Browser/andere
  GPU-Programme schließen oder mit `KI_SINGLE_FIT_MB=1024 ./start.sh` neu starten.

## Fehlerbehebung

| Problem | Lösung |
|---|---|
| `Port 8080 belegt` | `./stop.sh`, dann neu starten. Alte Stick-Instanz wird automatisch beendet. |
| Modell startet auf CPU | VRAM belegt → andere GPU-Apps schließen oder `KI_SINGLE_FIT_MB` erhöhen. |
| Antworten sehr langsam | `./status.sh` prüfen, ob das Modell wirklich auf der GPU liegt; erster Aufruf ist immer Warmup. |
| Modell lädt nicht | `tail -50 data/ai.log` prüfen (bei Ein-Modell-Betrieb gibt es kein `translate.log` mehr). |
| ComfyUI startet nicht / Bild schlägt fehl | `curl http://127.0.0.1:8090/api/comfyui/status` und `tail -50 data/comfyui.log` prüfen; Checkpoint-Name unter `ComfyUI/models/checkpoints` muss zu `comfyui_checkpoint` passen. |
| ComfyUI-Bild dauert lange | Normal auf der GTX 1060 (75–90 s bei 768×768/18 Schritten). Weniger Schritte oder 512×512 in `config.json` sind schneller. |
| Browser zeigt alte Seite | Strg+F5 / Tab neu laden; Web-Port steht in `config.json`. |
