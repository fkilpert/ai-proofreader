// T5: a long German text (about 500 words) with six errors: how time grows with length.
export default {
  id: "T5",
  name: "long-de",
  language: "de",
  subject: "Zwischenbericht zur Umstellung der Bürosoftware",
  body: `Sehr geehrte Damen und Herren,

hiermit möchte ich Ihnen den Zwischenstand zur Umstellung unserer Bürosoftware mitteilen. Das Projekt läuft seit drei Monaten und hat in dieser Zeit mehrere wichtige Etappen erreicht. Zunächst wurden alle Arbeitsplätze erfasst und die vorhandene Hardware geprüft. Dabei zeigte sich, dass etwa ein Fünftel der Geräte älter als sechs Jahre ist und für die neue Software ersetzt werden muss. Die Beschaffung der neuen Geräte ist inzwischen angestoßen, die ersten Lieferungen wird für den Beginn des nächsten Monats erwartet.

Parallel dazu hat das Team die bestehenden Dokumente und Vorlagen gesichtet. Besonders aufwendig war die Überführung der Serienbriefe, weil viele von ihnen auf Makros beruhen, die in der neuen Umgebung nicht mehr funktionieren. Wir haben uns entschieden, die wichtigsten Vorlagen von Grund auf neu zu erstellen, anstatt sie mühsam anzupassen. Das spart auf lange Sicht Zeit und verringert die Fehleranfälligkeit. Für die übrigen Vorlagen gilt ein einheitlicher Standart, der in einem kurzen Leitfaden beschrieben ist.

Die Schulungen für die Mitarbeiterinnen und Mitarbeiter beginnen in der kommenden Woche. Wir bieten drei Termine pro Abteilung an, damit niemand das Tagesgeschäft vernachlässigen muss. Jede Schulung dauert ungefähr zwei Stunden und wird von unserem internen Support begleitet. Ich hoffe das sich möglichst viele Kolleginnen und Kollegen anmelden, denn die Erfahrung aus anderen Projekten zeigt, dass eine gute Einführung später viele Rückfragen erspart.

Ein weiterer Punkt betrifft die Datensicherung. Seid der letzten Besprechung haben wir das Konzept überarbeitet und die Aufbewahrungsfristen mit der Rechtsabteilung abgestimmt. Die Sicherungen werden künftig täglich angelegt und an einem zweiten Standort gespeichert. Die Wiederherstellung wurde bereits zweimal erfolgreich getestet, beide Tests verliefen ohne Probleme. Auch die Zugriffsrechte sind neu geregelt: Jede Abteilung erhält einen eigenen Bereich, auf den nur die berechtigten Personen zugreifen können.

Nicht zuletzt möchte ich auf die Kosten eingehen. Das Budget wurde bisher nicht überschritten, allerdings ist es vorallem bei den Geräten knapp kalkuliert. Sollte sich der Preis für die Hardware noch einmal erhöhen, müssten wir einzelne Anschaffungen auf das nächste Quartal verschieben. Ich werde Sie darüber rechtzeitig informieren und gegebenenfalls einen Vorschlag zur Anpassung des Zeitplans vorlegen.

Falls Sie Fragen haben oder Anregungen einbringen möchten, melden Sie sich bitte jederzeit bei mir. Ich freue mich über jede Rückmeldung, den nur so können wir sicherstellen, dass die Umstellung zu Ihrer Zufriedenheit gelingt. Der nächste Zwischenbericht folgt Ende des Monats, und zwar mit den ersten Ergebnissen aus den Schulungen und einer aktualisierten Kostenübersicht.

Mit freundlichen Grüßen
Thomas Lehmann`,
  key: [
    { original: "Standart", before: "einheitlicher ", fixes: ["Standard"], category: "spelling" },
    { original: "hoffe das sich", before: "Ich ", fixes: ["hoffe, dass sich"], category: "grammar" },
    { original: "Seid der", before: "Datensicherung. ", fixes: ["Seit der"], category: "spelling" },
    { original: "vorallem", before: "es ", fixes: ["vor allem"], category: "spelling" },
    { original: "Lieferungen wird", before: "die ersten ", fixes: ["Lieferungen werden"], category: "grammar" },
    { original: "Rückmeldung, den", before: "jede ", fixes: ["Rückmeldung, denn"], category: "spelling" },
  ],
};
