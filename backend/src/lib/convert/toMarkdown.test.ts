import { describe, it, expect, vi } from "vitest";
import {
    convertToMarkdown,
    hasEnoughText,
    isImage,
    isSupportedConvertType,
    suffixOf,
    type ConvertDeps,
} from "./toMarkdown";
import type { PdfPageRaster } from "./pdfRaster";

/** Falszywa rasteryzacja: po jednym "obrazie" na strone, bez silnika renderowania. */
function fakeRaster(pages: PdfPageRaster[]): ConvertDeps["rasterizePdf"] {
    return async function* () {
        yield* pages;
    };
}

const png = (n: number) => Buffer.from(`PNG-strony-${n}`);

function deps(over: Partial<ConvertDeps> = {}): {
    deps: ConvertDeps;
    ocr: ReturnType<typeof vi.fn>;
    pdf: ReturnType<typeof vi.fn>;
    docx: ReturnType<typeof vi.fn>;
} {
    const ocr = vi.fn(async () => "TEKST Z OCR");
    const pdf = vi.fn(async () => ({
        text: "[Page 1]\n",
        pageCount: 1,
        outline: null,
    }));
    const docx = vi.fn(async () => "# Umowa\nTresc docx");
    return {
        deps: {
            extractPdf: over.extractPdf ?? (pdf as ConvertDeps["extractPdf"]),
            extractDocxText: over.extractDocxText ?? (docx as ConvertDeps["extractDocxText"]),
            ocr: over.ocr ?? (ocr as ConvertDeps["ocr"]),
            rasterizePdf: over.rasterizePdf ?? fakeRaster([{ page: 1, png: png(1) }]),
        },
        ocr,
        pdf,
        docx,
    };
}

/** extractPdf dla skanu: strony sa, warstwy tekstu nie ma. */
const scanExtract = (pageCount: number): ConvertDeps["extractPdf"] => async () => ({
    text: Array.from({ length: pageCount }, (_, i) => `[Page ${i + 1}]\n `).join("\n\n"),
    pageCount,
    outline: null,
});

const buf = (s = "x") => Buffer.from(s);

describe("helpery", () => {
    it("suffixOf / isImage / isSupportedConvertType", () => {
        expect(suffixOf("skan.PDF")).toBe("pdf");
        expect(isImage("zdjecie.JPG")).toBe(true);
        expect(isImage("pismo.docx")).toBe(false);
        expect(isSupportedConvertType("a.png")).toBe(true);
        expect(isSupportedConvertType("a.tiff")).toBe(true);
        expect(isSupportedConvertType("a.xlsx")).toBe(false);
    });

    it("hasEnoughText: skan (pusto/markery) = false, tekstowy = true", () => {
        expect(hasEnoughText("[Page 1]\n\n[Page 2]\n   ")).toBe(false);
        expect(hasEnoughText("[Page 1]\nPozew o zaplate kwoty 10000 zl...")).toBe(true);
    });
});

describe("convertToMarkdown - routing", () => {
    it("DOCX -> mammoth, bez OCR", async () => {
        const d = deps();
        const r = await convertToMarkdown({ buffer: buf(), filename: "pismo.docx" }, d.deps);
        expect(r.engine).toBe("docx");
        expect(r.ocrUsed).toBe(false);
        expect(d.ocr).not.toHaveBeenCalled();
        expect(r.markdown).toContain("Umowa");
    });

    it("obraz (jpg) -> OCR", async () => {
        const d = deps();
        const r = await convertToMarkdown({ buffer: buf(), filename: "zdjecie.jpg" }, d.deps);
        expect(r.engine).toBe("ocr");
        expect(r.ocrUsed).toBe(true);
        expect(d.ocr).toHaveBeenCalledWith(expect.any(Buffer), "image", "zdjecie.jpg");
    });

    it("PDF z warstwa tekstu -> pdfjs, bez OCR", async () => {
        const d = deps({
            extractPdf: vi.fn(async () => ({
                text: "[Page 1]\nObszerna tresc pisma procesowego...",
                pageCount: 1,
                outline: null,
            })),
        });
        const r = await convertToMarkdown({ buffer: buf(), filename: "wyrok.pdf" }, d.deps);
        expect(r.engine).toBe("pdf-text");
        expect(r.ocrUsed).toBe(false);
        expect(d.ocr).not.toHaveBeenCalled();
    });

    // Regresja 2026-12-03: wczesniej skan szedl do OCR jako PDF (kind "pdf"), a
    // Tesseract PDF-ow nie czyta. Ten test kiedys WYMAGAL tamtego bledu.
    it("PDF-skan -> OCR strona po stronie na obrazach, NIGDY na pliku PDF", async () => {
        const ocr = vi.fn(async (b: Buffer, _kind: "image" | "pdf", _name: string) =>
            b.equals(png(1)) ? "Tresc pierwszej strony" : "Tresc drugiej strony",
        );
        const r = await convertToMarkdown(
            { buffer: buf(), filename: "skan-z-sadu.pdf" },
            {
                extractPdf: scanExtract(2),
                extractDocxText: async () => "",
                ocr: ocr as ConvertDeps["ocr"],
                rasterizePdf: fakeRaster([
                    { page: 1, png: png(1) },
                    { page: 2, png: png(2) },
                ]),
            },
        );
        expect(r.engine).toBe("ocr");
        expect(r.ocrUsed).toBe(true);
        expect(ocr).toHaveBeenCalledTimes(2);
        for (const call of ocr.mock.calls) expect(call[1]).toBe("image");
        expect(ocr).not.toHaveBeenCalledWith(expect.anything(), "pdf", expect.anything());
        expect(r.markdown).toBe(
            "[Page 1]\nTresc pierwszej strony\n\n[Page 2]\nTresc drugiej strony",
        );
        expect(r.pdf?.pageCount).toBe(2);
        expect(r.flags).toEqual([]);
    });

    it("PDF-skan: nieudana strona zostaje pustym [Page N] z flaga, numeracja sie nie przesuwa", async () => {
        const ocr = vi.fn(async (b: Buffer) => {
            if (b.equals(png(3))) throw new Error("OCR zwrocil kod 1: atrapa");
            return `tekst ${b.toString()}`;
        });
        const r = await convertToMarkdown(
            { buffer: buf(), filename: "akta.pdf" },
            {
                extractPdf: scanExtract(3),
                extractDocxText: async () => "",
                ocr: ocr as ConvertDeps["ocr"],
                rasterizePdf: fakeRaster([
                    { page: 1, png: png(1) },
                    { page: 2, error: "uszkodzona strona" },
                    { page: 3, png: png(3) },
                ]),
            },
        );
        expect(r.markdown).toBe("[Page 1]\ntekst PNG-strony-1\n\n[Page 2]\n\n\n[Page 3]\n");
        const msgs = (r.flags ?? []).map((f) => f.message);
        expect(msgs).toContain("Strona 2 nie zostala rozpoznana - sprawdz oryginal.");
        expect(msgs).toContain("Strona 3 nie zostala rozpoznana - sprawdz oryginal.");
    });

    it("PDF-skan: zadna strona nie rozpoznana -> glosny blad, nie pusty sukces", async () => {
        await expect(
            convertToMarkdown(
                { buffer: buf(), filename: "skan.pdf" },
                {
                    extractPdf: scanExtract(2),
                    extractDocxText: async () => "",
                    ocr: async () => {
                        throw new Error("OCR zwrocil kod 1: Pdf reading is not supported");
                    },
                    rasterizePdf: fakeRaster([
                        { page: 1, png: png(1) },
                        { page: 2, png: png(2) },
                    ]),
                },
            ),
        ).rejects.toThrow(/wszystkich stronach.*Strona 1/);
    });

    it("PDF-skan: blad rasteryzacji calego dokumentu nie jest polykany", async () => {
        await expect(
            convertToMarkdown(
                { buffer: buf(), filename: "skan.pdf" },
                {
                    extractPdf: scanExtract(1),
                    extractDocxText: async () => "",
                    ocr: async () => "x",
                    rasterizePdf: async function* () {
                        throw new Error("Rasteryzacja PDF niedostepna: atrapa");
                    },
                },
            ),
        ).rejects.toThrow(/Rasteryzacja PDF niedostepna/);
    });

    it("OCR -> post-processing flaguje podejrzana date (ADR-0075)", async () => {
        const r = await convertToMarkdown(
            { buffer: buf(), filename: "skan.jpg" },
            {
                extractPdf: async () => ({ text: "", pageCount: null, outline: null }),
                extractDocxText: async () => "",
                ocr: async () => "Postanowienie z dnia 12.03.3013 r. w sprawie...",
                rasterizePdf: fakeRaster([]),
            },
        );
        expect(r.engine).toBe("ocr");
        expect(r.flags?.some((f) => f.kind === "suspect-date")).toBe(true);
    });

    // Regresja 2026-12-03 (diagnoza po ocenie mnem): decyzja "skan czy tekst"
    // zapadala RAZ na caly plik (>= 20 znakow w calym dokumencie = tekstowy).
    // Akta mieszane - pismo z warstwa tekstu + doklejone kserowki - nie szly do
    // OCR wcale, a strony-skany znikaly z indeksu i z czatu bez zadnej flagi.
    it("akta mieszane: OCR TYLKO stron bez tekstu, reszta z warstwy tekstu, kolejnosc stron zachowana", async () => {
        const ocr = vi.fn(async (b: Buffer) => `ROZPOZNANO ${b.toString()}`);
        const zadaneStrony: (number[] | undefined)[] = [];
        const r = await convertToMarkdown(
            { buffer: buf(), filename: "akta-mieszane.pdf" },
            {
                extractPdf: async () => ({
                    text:
                        "[Page 1]\nPozew o zaplate kwoty 10000 zl wraz z odsetkami\n\n" +
                        "[Page 2]\n \n\n" +
                        "[Page 3]\nUzasadnienie pozwu - powod zawarl z pozwanym umowe\n\n" +
                        "[Page 4]\n",
                    pageCount: 4,
                    outline: null,
                }),
                extractDocxText: async () => "",
                ocr: ocr as ConvertDeps["ocr"],
                rasterizePdf: async function* (_b, opts) {
                    const strony = opts?.pages;
                    zadaneStrony.push(strony ? [...strony].sort() : undefined);
                    for (const n of [1, 2, 3, 4]) {
                        if (!strony || strony.has(n)) yield { page: n, png: png(n) };
                    }
                },
            },
        );
        expect(ocr).toHaveBeenCalledTimes(2);
        expect(zadaneStrony).toEqual([[2, 4]]);
        expect(r.ocrUsed).toBe(true);
        expect(r.ocrPages).toEqual([2, 4]);
        expect(r.markdown).toBe(
            "[Page 1]\nPozew o zaplate kwoty 10000 zl wraz z odsetkami\n\n" +
                "[Page 2]\nROZPOZNANO PNG-strony-2\n\n" +
                "[Page 3]\nUzasadnienie pozwu - powod zawarl z pozwanym umowe\n\n" +
                "[Page 4]\nROZPOZNANO PNG-strony-4",
        );
    });

    it("akta mieszane: OCR niedostepny -> strony z tekstem zostaja, skany oflagowane, bez wyjatku", async () => {
        const r = await convertToMarkdown(
            { buffer: buf(), filename: "akta-mieszane.pdf" },
            {
                extractPdf: async () => ({
                    text: "[Page 1]\nPozew o zaplate kwoty 10000 zl wraz z odsetkami\n\n[Page 2]\n",
                    pageCount: 2,
                    outline: null,
                }),
                extractDocxText: async () => "",
                ocr: async () => {
                    throw new Error("OCR nie jest skonfigurowany");
                },
                rasterizePdf: fakeRaster([{ page: 2, png: png(2) }]),
            },
        );
        expect(r.markdown).toBe(
            "[Page 1]\nPozew o zaplate kwoty 10000 zl wraz z odsetkami\n\n[Page 2]\n",
        );
        expect(r.ocrPages).toEqual([]);
        expect((r.flags ?? []).map((f) => f.message)).toContain(
            "Strona 2 nie zostala rozpoznana - sprawdz oryginal.",
        );
    });

    it("PDF w calosci tekstowy: zero rasteryzacji i zero OCR (koszt bez zmian)", async () => {
        const raster = vi.fn();
        const d = deps({
            extractPdf: async () => ({
                text: "[Page 1]\nPozew o zaplate kwoty 10000 zl\n\n[Page 2]\nUzasadnienie pozwu wraz z wnioskami",
                pageCount: 2,
                outline: null,
            }),
            rasterizePdf: raster as unknown as ConvertDeps["rasterizePdf"],
        });
        const r = await convertToMarkdown({ buffer: buf(), filename: "pozew.pdf" }, d.deps);
        expect(r.engine).toBe("pdf-text");
        expect(raster).not.toHaveBeenCalled();
        expect(d.ocr).not.toHaveBeenCalled();
    });

    it("nieobslugiwany format -> rzuca", async () => {
        const d = deps();
        await expect(
            convertToMarkdown({ buffer: buf(), filename: "arkusz.xlsx" }, d.deps),
        ).rejects.toThrow(/Nieobslugiwany format/);
    });
});
