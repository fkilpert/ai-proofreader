// T1: a German news text (invented names), with three errors that are easy to read over.
export default {
  id: "T1",
  name: "news-de",
  language: "de",
  subject: "",
  body: `Das nächste Spiel der „Sternwacht“-Reihe entsteht bei Lichtfeld Interactive in Austin in US-Bundesstaat Texas. Der Publisher Corvara hat das Studio übernommen und es am Dienstag als neuestes Mitglied seiner Entwicklerfamilie vorgestellt.

Lichtfeld soll sich künftig ausschließlich um die Science-Fiction-Reihe kümmern, heißt es in der Pressemitteilung von Corvara. Einen Kaufpreis nennt das Unternehmen nicht. Auch zur Zahl der Mitarbeiter, die künftig an der Reihe arbeiten sollen, äußerte sich Corvara nicht. Wann erste Bilder des neuen Teils zu sehen sein werden, ist ebenfalls noch offen.
Erfahrene Köpfe

Lichtfeld Interactive wurde 2021 gegründet und besteht aus ehemaligen Entwicklern vom Nordlicht Studios, Brightforge und Tidewater Games. Studioleiterin Mara Lindqvist war zuvor zehn Jahre bei Brightforge, wo sie an „Ashen Coast“ und am Mehrspielermodus von „Iron Harbor“ arbeitete.

Das zwölfköpfige Team arbeitete bisher an einem eigenen Projekt: einem koop-Rollenspiel mit Schwerpunkt auf Erkundung, entwickelt in der Unreal Engine 5. Ob dieses Spiel weiterentwickelt wird, lässt die Mitteilung offen.`,
  key: [
    { original: "in US-Bundesstaat", before: "Austin ", fixes: ["im US-Bundesstaat"], category: "grammar" },
    { original: "vom Nordlicht Studios", before: "Entwicklern ", fixes: ["von Nordlicht Studios", "von den Nordlicht Studios"], category: "grammar" },
    { original: "koop-Rollenspiel", before: "einem ", fixes: ["Koop-Rollenspiel"], category: "spelling" },
  ],
};
