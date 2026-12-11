// KONFORMANCJA: normalize() przeciw wspolnej tablicy prawdy normalizacji.
//
// Tablica ma jeden dom - skill doc-intel-contract-pl (contract/normalizacja.cases.json,
// wersja 1.2.0) - i trzech czytelnikow: evidence.py, ground-citations.mjs oraz ta funkcja.
// Repo Patrona nie widzi katalogu skilli, wiec trzyma KOPIE przypieta suma kontrolna:
// zmiana kopii bez zmiany sumy (albo odwrotnie) zapala ten test. Sume liczymy z tresci
// o koncach linii LF - suma pliku z kopii roboczej zalezy od ustawien CRLF checkoutu.
//
// Powod istnienia: do 2026-11-27 normalize() zdawalo 19 z 38 przypadkow. Cytat prawdziwy,
// ale wziety ze zrodla z miekkim dywizem, dywizem nielamliwym, znakiem zerowej szerokosci
// albo zapisanego w NFD, dostawal ZMODYFIKOWANY zamiast ZWERYFIKOWANY.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ParsedCitation } from "../chat/types";
import { normalize, verifyOne } from "./grounding";

const PLIK = join(__dirname, "normalizacja.cases.json");
const SUMA_LF = "1a14bb2319ba03ab6e99f332d2ae36eed2e759f8e9787b75174fac63bf449365";

type Przypadek = { nazwa: string; wejscie: string; oczekiwane: string };

function tablica(): { surowa: string; przypadki: Przypadek[] } {
    const surowa = readFileSync(PLIK, "utf-8").split("\r\n").join("\n");
    return { surowa, przypadki: (JSON.parse(surowa) as { przypadki: Przypadek[] }).przypadki };
}

function cite(quote: string): ParsedCitation {
    return { ref: 1, doc_id: "doc-1", page: 1, quote };
}

describe("tablica prawdy normalizacji", () => {
    it("kontrola pozytywna bramki: tablica istnieje, jest niepusta i nietknieta", () => {
        const { surowa, przypadki } = tablica();
        expect(przypadki.length).toBeGreaterThanOrEqual(38);
        expect(createHash("sha256").update(surowa, "utf8").digest("hex")).toBe(SUMA_LF);
    });

    it.each(tablica().przypadki.map((p) => [p.nazwa, p] as const))("%s", (_nazwa, p) => {
        expect(normalize(p.wejscie)).toBe(p.oczekiwane);
    });
});

describe("skutek dla werdyktu: cytat czysty, zrodlo z trudnym znakiem PDF", () => {
    const PRZYPADKI: Array<[string, string, string]> = [
        ["sygnatura z dywizem nielamliwym", "wyrok w sprawie II CSK 123‑19 oddalil", "sprawie II CSK 123-19 oddalil"],
        ["miekki dywiz w srodku slowa", "odpowie­dzialnosc odszkodowawcza powstaje", "odpowiedzialnosc odszkodowawcza"],
        ["zerowa szerokosc w slowie", "powodka nie upraw​dopodobnila interesu", "nie uprawdopodobnila interesu"],
        ["minus matematyczny", "kwota −150 zl zostala potracona", "kwota -150 zl zostala"],
        ["zrodlo w NFD", "powództwo zostalo oddalone w calosci", "powództwo zostalo oddalone"],
        ["miekki dywiz na lamaniu wiersza", "sad wydal postano­\nwienie w sprawie", "wydal postanowienie w sprawie"],
    ];

    it.each(PRZYPADKI)("%s -> ZWERYFIKOWANY", (_opis, zrodlo, cytat) => {
        const r = verifyOne(cite(cytat), zrodlo);
        expect(r.status).toBe("ZWERYFIKOWANY");
        expect(r.worstRatio).toBe(0);
    });

    it("normalizacja nie zaciera roznicy tresci: inna sygnatura nadal nie jest zielona", () => {
        const r = verifyOne(cite("sprawie II CSK 124-19 oddalil"), "wyrok w sprawie II CSK 123‑19 oddalil");
        expect(r.status).not.toBe("ZWERYFIKOWANY");
    });
});
