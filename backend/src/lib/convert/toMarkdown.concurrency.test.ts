// Strony skanu rozpoznawane naraz (ConvertDeps.ocrConcurrency). OCR leci w trakcie
// wgrywania (ADR-0019), wiec czas skanu wielostronicowego to czas oczekiwania
// mecenasa. Rownoleglosc nie moze zmienic wyniku: kolejnosc stron, flagi i
// "strony z OCR" maja byc takie same jak przy rozpoznawaniu strona po stronie.
import { describe, it, expect } from "vitest";
import os from "os";
import { convertToMarkdown, type ConvertDeps } from "./toMarkdown";
import { ocrConcurrency, MAX_DEFAULT_OCR_CONCURRENCY } from "./ocrRunner";
import type { PdfPageRaster } from "./pdfRaster";

const skan = (pageCount: number): ConvertDeps["extractPdf"] => async () => ({
    text: Array.from({ length: pageCount }, (_, i) => `[Page ${i + 1}]\n `).join("\n\n"),
    pageCount,
    outline: null,
});

/** Rasteryzacja liczaca, ile stron wydala - do sprawdzenia, ze nie wyprzedza OCR. */
function raster(n: number, licznik: { wydane: number }): ConvertDeps["rasterizePdf"] {
    return async function* () {
        for (let p = 1; p <= n; p++) {
            licznik.wydane++;
            yield { page: p, png: Buffer.from(`PNG-${p}`) } as PdfPageRaster;
        }
    };
}

/**
 * OCR z opoznieniem zaleznym od strony (pierwsze strony najwolniejsze, wiec
 * koncza sie PO pozniejszych) i pomiarem, ile wywolan trwa naraz.
 */
function wolnyOcr(opts: { bledne?: number[] } = {}) {
    const stan = { teraz: 0, max: 0, wywolania: 0 };
    const ocr: ConvertDeps["ocr"] = async (png) => {
        const page = Number(/PNG-(\d+)/.exec(png.toString())?.[1]);
        stan.wywolania++;
        stan.teraz++;
        stan.max = Math.max(stan.max, stan.teraz);
        await new Promise((r) => setTimeout(r, 60 - page * 5));
        stan.teraz--;
        if (opts.bledne?.includes(page)) throw new Error(`silnik padl na ${page}`);
        return `TEKST STRONY ${page}`;
    };
    return { ocr, stan };
}

function deps(over: Partial<ConvertDeps>): ConvertDeps {
    return {
        extractPdf: skan(6),
        extractDocxText: async () => "",
        ocr: async () => "",
        rasterizePdf: raster(6, { wydane: 0 }),
        ...over,
    };
}

describe("OCR skanu - strony naraz", () => {
    it("limit 3: nigdy wiecej niz 3 wywolania naraz, a kolejnosc stron zachowana", async () => {
        const { ocr, stan } = wolnyOcr();
        const r = await convertToMarkdown(
            { buffer: Buffer.from("x"), filename: "skan.pdf" },
            deps({ ocr, ocrConcurrency: 3 }),
        );
        expect(stan.max).toBe(3);
        expect(stan.wywolania).toBe(6);
        const kolejnosc = [...r.markdown.matchAll(/\[Page (\d+)\]\nTEKST STRONY (\d+)/g)].map((m) => [
            Number(m[1]),
            Number(m[2]),
        ]);
        expect(kolejnosc).toEqual([1, 2, 3, 4, 5, 6].map((p) => [p, p]));
        expect(r.ocrPages).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it("brak ocrConcurrency = strona po stronie (jak dotad)", async () => {
        const { ocr, stan } = wolnyOcr();
        await convertToMarkdown(
            { buffer: Buffer.from("x"), filename: "skan.pdf" },
            deps({ ocr }),
        );
        expect(stan.max).toBe(1);
    });

    it("rasteryzacja nie wyprzedza OCR o wiecej niz limit stron", async () => {
        const licznik = { wydane: 0 };
        let maxWyprzedzenie = 0;
        let skonczone = 0;
        const ocr: ConvertDeps["ocr"] = async () => {
            maxWyprzedzenie = Math.max(maxWyprzedzenie, licznik.wydane - skonczone);
            await new Promise((r) => setTimeout(r, 20));
            skonczone++;
            return "TEKST";
        };
        await convertToMarkdown(
            { buffer: Buffer.from("x"), filename: "skan.pdf" },
            deps({ ocr, ocrConcurrency: 2, rasterizePdf: raster(6, licznik) }),
        );
        expect(maxWyprzedzenie).toBeLessThanOrEqual(2);
    });

    it("strony nieudane: flagi i pierwszy blad w kolejnosci stron, nie zakonczenia", async () => {
        // Strona 5 konczy sie PRZED strona 2 (krotsze opoznienie) - flagi i tak 2, potem 5.
        const { ocr } = wolnyOcr({ bledne: [2, 5] });
        const r = await convertToMarkdown(
            { buffer: Buffer.from("x"), filename: "skan.pdf" },
            deps({ ocr, ocrConcurrency: 3 }),
        );
        const nierozpoznane = (r.flags ?? [])
            .filter((f) => /nie zostala rozpoznana/.test(f.message))
            .map((f) => f.message);
        expect(nierozpoznane).toEqual([
            "Strona 2 nie zostala rozpoznana - sprawdz oryginal.",
            "Strona 5 nie zostala rozpoznana - sprawdz oryginal.",
        ]);
        expect(r.ocrPages).toEqual([1, 3, 4, 6]);
        expect(r.markdown).toContain("[Page 2]\n\n\n[Page 3]");
    });

    it("silnik rzucajacy synchronicznie nie wywraca skanu - strona dostaje flage", async () => {
        const ocr = ((png: Buffer) => {
            if (png.toString() === "PNG-1") throw new Error("synchroniczny wyjatek");
            return Promise.resolve("TEKST");
        }) as ConvertDeps["ocr"];
        const r = await convertToMarkdown(
            { buffer: Buffer.from("x"), filename: "skan.pdf" },
            deps({ ocr, ocrConcurrency: 3 }),
        );
        expect(r.ocrPages).toEqual([2, 3, 4, 5, 6]);
        expect((r.flags ?? []).some((f) => /Strona 1 nie zostala rozpoznana/.test(f.message))).toBe(true);
    });
});

describe("ocrConcurrency (domyslna liczba stron naraz)", () => {
    const ENV = process.env.PATRON_OCR_CONCURRENCY;
    const przywroc = () => {
        if (ENV === undefined) delete process.env.PATRON_OCR_CONCURRENCY;
        else process.env.PATRON_OCR_CONCURRENCY = ENV;
    };

    it("polowa watkow, max 3, min 1", () => {
        delete process.env.PATRON_OCR_CONCURRENCY;
        try {
            expect(ocrConcurrency(1)).toBe(1);
            expect(ocrConcurrency(2)).toBe(1);
            expect(ocrConcurrency(4)).toBe(2);
            expect(ocrConcurrency(12)).toBe(MAX_DEFAULT_OCR_CONCURRENCY);
            expect(ocrConcurrency(64)).toBe(MAX_DEFAULT_OCR_CONCURRENCY);
            expect(ocrConcurrency()).toBe(ocrConcurrency(os.cpus().length));
        } finally {
            przywroc();
        }
    });

    it("env wygrywa (1-8), zla wartosc = domyslna", () => {
        try {
            process.env.PATRON_OCR_CONCURRENCY = "5";
            expect(ocrConcurrency(12)).toBe(5);
            process.env.PATRON_OCR_CONCURRENCY = "40";
            expect(ocrConcurrency(12)).toBe(8);
            for (const zla of ["0", "-1", "abc", "2.5", ""]) {
                process.env.PATRON_OCR_CONCURRENCY = zla;
                expect(ocrConcurrency(12)).toBe(MAX_DEFAULT_OCR_CONCURRENCY);
            }
        } finally {
            przywroc();
        }
    });
});
