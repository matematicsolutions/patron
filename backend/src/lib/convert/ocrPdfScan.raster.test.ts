// Rasteryzacja skanu PDF na PRAWDZIWYM pdfjs + @napi-rs/canvas - bez silnika OCR,
// wiec biegnie wszedzie (takze w CI). Pilnuje, ze do OCR trafiaja obrazy stron,
// ktore naprawde cos przedstawiaja: pusta biala strona to "sukces", ktory po
// cichu nic nie rozpozna. Fixture syntetyczny, zero danych z akt.

import { describe, it, expect, vi } from "vitest";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { rasterizePdfPages, renderScale, OCR_RENDER_DPI, type PdfPageRaster } from "./pdfRaster";
import { convertToMarkdown } from "./toMarkdown";
import { extractPdfDocument } from "../chat/pdf";
import { syntheticScanPdf } from "./ocr-scan-fixture.testhelper";
import { pdfFixture } from "../chat/pdf-fixture.testhelper";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function toAb(b: Buffer): ArrayBuffer {
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

/** Odsetek "ciemnych" pikseli (luminancja < 128) - miara, ze strona nie jest pusta. */
async function darkRatio(png: Buffer): Promise<{ w: number; h: number; dark: number }> {
    const img = await loadImage(png);
    const c = createCanvas(img.width, img.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, img.width, img.height);
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
        const l = 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
        if (l < 128) dark++;
    }
    return { w: img.width, h: img.height, dark: dark / (img.width * img.height) };
}

async function collect(buf: Buffer): Promise<PdfPageRaster[]> {
    const out: PdfPageRaster[] = [];
    for await (const p of rasterizePdfPages(toAb(buf))) out.push(p);
    return out;
}

describe("renderScale", () => {
    it("A4 dostaje docelowe dpi", () => {
        expect(renderScale(595, 842)).toBeCloseTo(OCR_RENDER_DPI / 72);
    });
    it("strona ponad limit pikseli jest zmniejszana do limitu", () => {
        const s = renderScale(3000, 3000, 300, 10_000_000);
        expect(3000 * s * 3000 * s).toBeCloseTo(10_000_000, -2);
        expect(s).toBeLessThan(300 / 72);
    });
});

describe("rasterizePdfPages - prawdziwy pdfjs + canvas", () => {
    it("skan 2-stronicowy -> 2 obrazy PNG z trescia, numeracja od 1", async () => {
        const pages = await collect(syntheticScanPdf());
        expect(pages.map((p) => p.page)).toEqual([1, 2]);
        for (const p of pages) {
            expect("png" in p).toBe(true);
            if (!("png" in p)) continue;
            expect(p.png.subarray(0, 8).equals(PNG_SIG)).toBe(true);
            const m = await darkRatio(p.png);
            // Strona fixture: 1240x600 px w 200 dpi -> w 300 dpi ~1860x900.
            expect(m.w).toBeGreaterThanOrEqual(1855);
            expect(m.w).toBeLessThanOrEqual(1865);
            expect(m.h).toBeGreaterThanOrEqual(895);
            expect(m.h).toBeLessThanOrEqual(905);
            // Tekst na bialym tle: troche ciemnych pikseli, ale nie czarna plachta.
            expect(m.dark).toBeGreaterThan(0.005);
            expect(m.dark).toBeLessThan(0.5);
        }
    }, 30_000);

    it("nie-PDF -> rzuca (blad otwarcia nie jest polykany)", async () => {
        await expect(collect(Buffer.from("to nie jest pdf"))).rejects.toThrow();
    });
});

describe("convertToMarkdown - skan PDF na prawdziwej ekstrakcji i rasteryzacji", () => {
    it("OCR dostaje PNG kazdej strony, wynik ma [Page N] w kolejnosci", async () => {
        const seen: Buffer[] = [];
        const ocr = vi.fn(async (b: Buffer, kind: "image" | "pdf") => {
            expect(kind).toBe("image");
            seen.push(b);
            return `rozpoznano strone ${seen.length}`;
        });
        const r = await convertToMarkdown(
            { buffer: syntheticScanPdf(), filename: "skan.pdf" },
            {
                extractPdf: extractPdfDocument,
                extractDocxText: async () => "",
                ocr,
                rasterizePdf: rasterizePdfPages,
            },
        );
        expect(r.engine).toBe("ocr");
        expect(r.pdf?.pageCount).toBe(2);
        expect(seen).toHaveLength(2);
        for (const b of seen) expect(b.subarray(0, 8).equals(PNG_SIG)).toBe(true);
        expect(r.markdown).toBe(
            "[Page 1]\nrozpoznano strone 1\n\n[Page 2]\nrozpoznano strone 2",
        );
    }, 30_000);

    it("PDF z warstwa tekstu -> pdfjs, rasteryzacja i OCR NIE sa wolane", async () => {
        const ocr = vi.fn(async () => "nie powinno byc wolane");
        const raster = vi.fn(rasterizePdfPages);
        const r = await convertToMarkdown(
            {
                buffer: pdfFixture(["Wezwanie do zaplaty kwoty testowej w terminie siedmiu dni."]),
                filename: "wezwanie.pdf",
            },
            { extractPdf: extractPdfDocument, extractDocxText: async () => "", ocr, rasterizePdf: raster },
        );
        expect(r.engine).toBe("pdf-text");
        expect(r.markdown).toContain("[Page 1]");
        expect(r.markdown).toContain("Wezwanie do zaplaty kwoty testowej");
        expect(ocr).not.toHaveBeenCalled();
        expect(raster).not.toHaveBeenCalled();
    }, 30_000);
});
