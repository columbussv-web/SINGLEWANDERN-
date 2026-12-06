# MagentaTV Dashboard für Samsung TV

Handy-Oberfläche für MagentaTV auf einem Samsung Smart TV (Tizen, ab etwa Modelljahr 2016). Ein kleiner Server im Heimnetz steuert den Fernseher und liefert eine übersichtliche Programmansicht.

## Was es kann
- Jetzt: alle Sender mit laufender und nächster Sendung, Fortschrittsbalken, Umschalten per Tipp. Schnellwahl 20:15 und 22:00.
- Programm: Raster über 4 Stunden, 7 Tage zurück und 7 Tage voraus.
- Suche: über Titel und Untertitel, optional Beschreibung. Ergebnisse getrennt nach läuft, demnächst, verpasst. Dazu die Mediatheken von ARD, ZDF, arte, 3sat und weiteren über MediathekViewWeb.
- Verpasst: die letzten 7 Tage nach Tag, Sender und Genre gefiltert.
- Merkliste für kommende Sendungen.
- Fernbedienung: Steuerkreuz, Lautstärke, Sender, Zifferntasten, Wiedergabe, Farbtasten. Text vom Handy direkt in ein Suchfeld am TV schreiben.
- Ein- und Ausschalten. Einschalten per Wake-on-LAN.

## Grenzen
- MagentaTV bietet keine offene Schnittstelle. Das Dashboard schaltet deshalb über die Zifferntasten um, wie eine normale Fernbedienung. Die Programmnummern müssen zu Ihrer MagentaTV-Senderliste passen. Die mitgelieferte Liste ist eine Annahme und unter Einstellungen anpassbar.
- Vergangene Sendungen startet das Dashboard nicht direkt in MagentaTV. Es wählt den Sender, danach springen Sie in der MagentaTV-Programmübersicht zurück. Alternativ bietet es die Mediathek-Version an.
- Programmdaten kommen aus einer frei konfigurierbaren XMLTV-Quelle. Voreingestellt ist open-epg.com. Fällt die Quelle aus, lässt sie sich unter Einstellungen ersetzen.

## Einrichtung (etwa 10 Minuten)
Voraussetzung: ein Rechner, der im selben Heimnetz dauerhaft läuft, etwa ein Mac, ein Raspberry Pi oder ein NAS mit Node.js ab Version 18.

1. Node.js installieren (nodejs.org), falls nicht vorhanden.
2. Ordner `magentatv-remote` auf den Rechner kopieren und im Terminal ausführen:
   ```
   cd magentatv-remote
   npm install
   npm start
   ```
3. Das Terminal zeigt die Adresse, z. B. `http://192.168.178.20:8787`. Diese am Handy im Browser öffnen.
4. Am TV die IP-Adresse nachsehen: Einstellungen, Allgemein, Netzwerk, Netzwerkstatus, IP-Einstellungen. Im Dashboard unter Einstellungen eintragen und "Mit TV koppeln" tippen.
5. Am TV erscheint eine Abfrage. Zulassen. Das Dashboard merkt sich die Freigabe.
6. "Laden" bei MagentaTV-App tippen. Die App wird automatisch erkannt.
7. Senderliste prüfen: Nummern wie in MagentaTV eintragen, unerwünschte Sender abhaken, speichern.
8. Am iPhone in Safari Teilen, "Zum Home-Bildschirm". Dann startet das Dashboard wie eine App.

Empfehlung: Im Router (FRITZ!Box: Heimnetz, Netzwerk, Gerät bearbeiten) dem TV und dem Server-Rechner immer dieselbe IP-Adresse zuweisen.

## Einschalten per Netzwerk
Damit der Ein-Knopf auch bei ausgeschaltetem TV funktioniert:
- Am TV: Einstellungen, Allgemein, Netzwerk, Experteneinstellungen, "Einschalten mit Mobilgerät" aktivieren.
- Die MAC-Adresse erkennt das Dashboard automatisch, sobald der TV einmal erreichbar war.
- Bei manchen Modellen klappt Wake-on-LAN nur per LAN-Kabel, nicht per WLAN.

## Dauerbetrieb auf dem Mac
Mit `npx pm2 start server.js --name tv && npx pm2 save` läuft der Server im Hintergrund weiter. Alternativ auf einem Raspberry Pi als systemd-Dienst.

## Fehlerbehebung
- "Am TV abgelehnt": TV, Einstellungen, Allgemein, Externe Geräteverwaltung, Geräteverbindungsmanager, Geräteliste. Eintrag "MagentaTV Dashboard" auf Zulassen stellen.
- Umschalten ohne Wirkung: Prüfen, ob MagentaTV im Vordergrund läuft. Option "Beim Senderwechsel MagentaTV zuerst starten" aktivieren.
- Keine Programmdaten: Einstellungen, Programmdaten, Status lesen. Andere XMLTV-Adresse eintragen.

## Technik
- `server.js`: Node-Server ohne Framework, einzige Abhängigkeit `ws`. Spricht die Samsung-Fernbedienungs-Schnittstelle über WebSocket (Port 8002) an.
- `public/index.html`: komplette Handy-Oberfläche.
- `channels.default.json`: Start-Senderliste.
- `config.json`: entsteht beim ersten Speichern, enthält IP, Kopplungsschlüssel und Ihre Senderliste. Nicht im Git.
