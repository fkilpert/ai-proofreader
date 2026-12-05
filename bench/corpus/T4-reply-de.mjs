// T4: a German reply with the usual German mistakes.
export default {
  id: "T4",
  name: "reply-de",
  language: "de",
  subject: "Re: Terminabstimmung Projektstart",
  body: `Hallo Herr Schmidt,

vielen Dank für Ihre schnelle Rückmeldung. Ich denke das wir den Termin am Donnerstag halten können. Seit wir die neue Planung haben, sind alle Beteiligten wider zuversichtlicher. Sie haben recht, dass die Unterlagen noch nicht vollstendig sind, ich werde sie bis Mittwoch nachreichen.

Wir sind uns einig, dass der Zeitplan eng ist. Wir sollten früh anfangen weil sonst die Zeit knapp wird. Ihr Vorschlag, die Besprechung in den Vormittag zu verlegen, finde ich gut, den dann haben alle genug Zeit. Seid dem Umzug des Büros ist der Weg für mich deutlich kürzer. Die Kollegen aus dem Vertrieb haben mir mitgeteilt, dass sie ein neuen Angebot erstellt haben, das sie Ihnen morgen zuschicken. Ich habe den Entwurf gestern gelesen und mit dem Team besprochen, es gibt nur noch kleine Änderungen. Bitte bringen sie die Unterschriften mit, damit wir direkt starten können.

Mit freundlichen Grüßen
Anna Weber`,
  key: [
    { original: "denke das", before: "Ich ", fixes: ["denke, dass"], category: "grammar" },
    { original: "wider zuversichtlicher", before: "Beteiligten ", fixes: ["wieder zuversichtlicher"], category: "spelling" },
    { original: "vollstendig", before: "noch nicht ", fixes: ["vollständig"], category: "spelling" },
    { original: "anfangen weil", before: "früh ", fixes: ["anfangen, weil"], category: "grammar" },
    { original: "gut, den dann", before: "finde ich ", fixes: ["gut, denn dann"], category: "spelling" },
    { original: "Seid dem", before: ". ", fixes: ["Seit dem"], category: "spelling" },
    { original: "ein neuen Angebot", before: "sie ", fixes: ["ein neues Angebot"], category: "grammar" },
    { original: "bringen sie", before: "Bitte ", fixes: ["bringen Sie"], category: "spelling" },
  ],
};
