# Fahrplan

Die geordnete Liste der offenen Pakete. Jedes Paket ist ein GitHub-Issue und genau ein PR, der es mit `Closes #n` schließt.
Toni ist Product Owner und Tester: Er legt Issues an, bestimmt die Reihenfolge und gibt frei. Den Status zeigen Issues und Labels.

Hintergrund und Begründungen stehen in den claude.ai Artifacts „Plan: Markdown-Editor“ (Backlog Phase 5)
und „Plan: Design-Überarbeitung mdnotes“. Neue Issues werden auf Englisch geschrieben.

## Stand (17. Dezember 2026)

Erledigt: Phase 5 (#17 bis #20, #23 bis #29) und die Design-Überarbeitung D1 bis D7 (#14 bis #16, #21, #22),
dazu #32, #36 bis #39, #45, #48, #53, #54, #67, #69, #71, #74, #77, #81, #82, #86 bis #88, #92, #93, #95 und #101.

Ohne Umsetzung geschlossen: #30 Mehrere Notizen in Tabs oder Fenstern (Label `wontfix`). Die App öffnet weiterhin nur ein Fenster.

**Als Nächstes:**

1. #100 Leere Ordner als Ziel beim Verschieben (Abhängigkeit #88 ist erledigt).

Neue Issues ohne Label kommen danach nach Nummer dran.

**Zurückgestellt (Label `later`):**

- #31 Backups verschlüsseln (optional). Der Plan liegt im claude.ai-Projekt mdnotes (`claude/plan-31-backup-encryption.md`).

## Automatisierung

**Ablauf.** Ein Issue nach dem anderen:

1. Toni gibt das Startsignal (im Chat, der Umsetzer wird dann von Hand mit `START` oder `START #n` angestoßen).
2. Der Umsetzer nimmt das genannte oder das nächste freigegebene Issue, setzt es auf einem Branch `feat/…` oder `fix/…` um
   und öffnet einen PR mit `Closes #n`.
3. Der Review-Agent reviewt den PR. Der Umsetzer behebt die Befunde, danach reviewt der Review-Agent erneut.
4. Ist die CI grün und kein Befund mehr offen, mergt der Review-Agent den PR. Der Umsetzer meldet den Merge und hört auf.

Ein neues Issue beginnt nur nach Tonis Startsignal, nie automatisch nach einem Merge. Die Betreuung des offenen PRs
(Review-Befunde, CI) läuft dagegen automatisch. Solange ein PR offen ist, beginnt der Umsetzer nichts Neues,
auch nicht mit Startsignal.

**Freigabe.** Mit `START` ohne Nummer nimmt der Umsetzer das nächste freigegebene Issue. Freigegeben sind alle offenen Issues ohne die Labels `later` und `needs-owner-decision`.
Zuerst kommen die Issues aus „Als Nächstes“ in dieser Reihenfolge, danach die übrigen nach Issue-Nummer.
Toni gibt ein zurückgestelltes Issue frei, indem er `later` entfernt, und hält eines zurück, indem er `later` setzt.
Issues zu den geplanten Aufgaben selbst (`chore(automation)`) nimmt der Umsetzer nicht. Sie werden mit Toni im Chat geklärt.

| Rolle | Wer | Zeitplan |
| --- | --- | --- |
| Umsetzer | geplante Aufgabe „mdnotes issue implementer“, Claude Opus | täglich stündlich in zwei Fenstern, 9 bis 15 Uhr und 22 bis 1 Uhr (Europe/Berlin), Läufe um 9 bis 14, 22, 23 und 0 Uhr, nur zur Betreuung des offenen PRs; dazu bei jedem Ereignis an seinem PR und beim Startsignal |
| Review und Merge | GPT-Agent, markiert seine Reviews mit `<!-- reviewed-sha: <sha> -->` | eigener Zeitplan außerhalb dieses Repos |
| Product Owner, Tester | Toni | legt Issues an, gibt frei, gibt das Startsignal, beantwortet offene Entscheidungen |

Der stündliche Lauf ist der Fallback für den offenen PR. Ohne offenen PR und ohne Startsignal endet er nach wenigen
Sekunden mit „kein Startsignal“.

**Regeln.**

- Wer ein Issue umsetzt, reviewt es nicht selbst.
- Fehlersuche höchstens zwei CI-Runden. Danach folgt eine offene Entscheidung statt weiterer Versuche.
- **Offene Entscheidungen:** Braucht ein Issue oder PR eine Entscheidung von Toni, setzt der Agent das Label `needs-owner-decision`
  und schreibt einen Kommentar mit der Frage und zwei bis drei Optionen. Nach Tonis Antwort entfernt er das Label und macht weiter.
- **Neue Pakete** (`package.json`, `package-lock.json`) sind erlaubt, wenn das Lockfile geprüft ist: nur die neuen Pakete,
  keine bestehende Version geändert, alles von registry.npmjs.org. Sonst ist es eine offene Entscheidung.
- **Bei Toni bleiben** Änderungen an Workflows unter `.github/`, an der Release-Konfiguration und an `AGENTS.md`.
  Solche PRs mergt der Review-Agent nicht.

**Abgebrochene CI-Jobs:** Wird ein Job abgebrochen („not acquired by Runner“, meist macOS), startet
`.github/workflows/rerun-cancelled.yml` den Lauf einmal neu. Ein zweiter Abbruch wird gemeldet, nicht erneut gestartet.

**Installer:** Der Job „Build installers“ läuft bei jedem Push auf `main` ohne Abhängigkeit von der Test-Matrix,
damit ein abgebrochener Testjob keine macOS-Installer verhindert. Getestet wird vor dem Merge im PR.
