// Test na ZYWYM silniku: skan PDF (strony = obrazy, zero warstwy tekstu) idzie
// przez produkcyjne zaleznosci konwersji - pdfjs, rasteryzacje stron i
// prawdziwego Tesseracta - i wychodzi jako tekst z numerami stron.
//
// Dlaczego osobny test na prawdziwym silniku: do 2026-12-03 sciezka skanu
// wysylala do Tesseracta plik PDF, a Tesseract PDF-ow nie czyta ("Pdf reading
// is not supported", kod wyjscia 1). Testy jednostkowe z falszywym `ocr` byly
// zielone, bo sprawdzaly TYLKO, ze cos poszlo do OCR - nie to, czy silnik umie
// to przeczytac.
//
// Bez Tesseracta z pakietem `pol` (np. CI) test jest pomijany - powod wypisujemy,
// a sciezke rasteryzacji pilnuje i tak ocrPdfScan.raster.test.ts (bez silnika).
// Fixture syntetyczny: zero danych z akt.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { convertToMarkdown } from "./toMarkdown";
import { runOcr } from "./ocrRunner";
import { rasterizePdfPages } from "./pdfRaster";
import { extractPdfDocument } from "../chat/pdf";
import { syntheticMixedPdf, syntheticScanPdf } from "./ocr-scan-fixture.testhelper";
import { pdfFixture } from "../chat/pdf-fixture.testhelper";

function findTesseract(): { exe: string; tessdata: string } | null {
    const exeName = process.platform === "win32" ? "tesseract.exe" : "tesseract";
    const dirs = [
        process.env.PATRON_TEST_TESSERACT_DIR,
        process.platform === "win32" ? "C:\\Program Files\\Tesseract-OCR" : "/usr/bin",
        process.platform === "win32"
            ? path.join(process.env.LOCALAPPDATA || "", "Programs", "Tesseract-OCR")
            : "/usr/local/bin",
    ].filter((d): d is string => !!d);
    const exe = dirs.map((d) => path.join(d, exeName)).find((p) => fs.existsSync(p));
    if (!exe) return null;
    const tessdataCandidates = [
        process.env.TESSDATA_PREFIX,
        path.join(path.dirname(exe), "tessdata"),
        path.join(os.homedir(), "tessdata"),
        "/usr/share/tesseract-ocr/5/tessdata",
        "/usr/share/tesseract-ocr/4.00/tessdata",
    ].filter((d): d is string => !!d);
    const tessdata = tessdataCandidates.find((d) => fs.existsSync(path.join(d, "pol.traineddata")));
    return tessdata ? { exe, tessdata } : null;
}

const engine = findTesseract();
if (!engine) {
    console.warn(
        "[ocrPdfScan.tesseract] POMINIETY: brak Tesseracta z pol.traineddata na tej maszynie.",
    );
}

const prodDeps = {
    extractPdf: extractPdfDocument,
    extractDocxText: async () => "",
    ocr: runOcr,
    rasterizePdf: rasterizePdfPages,
};

describe.skipIf(!engine)("OCR skanu PDF na zywym Tesseract", () => {
    const saved = { cmd: process.env.PATRON_OCR_CMD, td: process.env.TESSDATA_PREFIX };
    beforeAll(() => {
        // Ten sam ksztalt komendy, ktory main.js ustawia dla zbundlowanego silnika.
        process.env.PATRON_OCR_CMD = `"${engine!.exe}" {input} stdout -l pol --psm 1`;
        process.env.TESSDATA_PREFIX = engine!.tessdata;
    });
    afterAll(() => {
        if (saved.cmd === undefined) delete process.env.PATRON_OCR_CMD;
        else process.env.PATRON_OCR_CMD = saved.cmd;
        if (saved.td === undefined) delete process.env.TESSDATA_PREFIX;
        else process.env.TESSDATA_PREFIX = saved.td;
    });

    it("skan PDF -> tekst kazdej strony pod jej numerem", async () => {
        const r = await convertToMarkdown(
            { buffer: syntheticScanPdf(), filename: "skan.pdf" },
            prodDeps,
        );
        expect(r.engine).toBe("ocr");
        expect(r.ocrUsed).toBe(true);
        expect(r.pdf?.pageCount).toBe(2);

        const p1 = r.markdown.indexOf("[Page 1]");
        const p2 = r.markdown.indexOf("[Page 2]");
        expect(p1).toBe(0);
        expect(p2).toBeGreaterThan(p1);
        const strona1 = r.markdown.slice(p1, p2);
        const strona2 = r.markdown.slice(p2);
        // Tekst trafia pod WLASCIWA strone, nie tylko "gdzies w wyniku".
        expect(strona1).toMatch(/STRONA PIERWSZA/);
        expect(strona1).toMatch(/0451/);
        expect(strona2).toMatch(/DRUGA STRONA TESTU/);
        expect(strona2).toMatch(/7712/);
        expect(strona1).not.toMatch(/7712/);
    }, 60_000);

    // Regresja 2026-12-03: akta mieszane nie szly do OCR wcale (prog na caly plik).
    it("akta mieszane: OCR tylko strony-skanu, strony z tekstem nietkniete, numeracja zachowana", async () => {
        const r = await convertToMarkdown(
            { buffer: syntheticMixedPdf(), filename: "akta-mieszane.pdf" },
            prodDeps,
        );
        expect(r.ocrUsed).toBe(true);
        expect(r.ocrPages).toEqual([2]);
        expect(r.pdf?.pageCount).toBe(3);
        const p2 = r.markdown.indexOf("[Page 2]");
        const p3 = r.markdown.indexOf("[Page 3]");
        expect(r.markdown.slice(0, p2)).toContain("Pozew o zaplate kwoty testowej");
        const strona2 = r.markdown.slice(p2, p3);
        expect(strona2).toMatch(/DRUGA STRONA TESTU/);
        expect(strona2).toMatch(/7712/);
        expect(r.markdown.slice(p3)).toContain("Uzasadnienie pozwu - powod zawarl");
    }, 60_000);

    it("PDF z warstwa tekstu idzie dotychczasowa sciezka - bez OCR", async () => {
        const r = await convertToMarkdown(
            {
                buffer: pdfFixture(["Pozew o zaplate kwoty testowej wraz z odsetkami."]),
                filename: "pismo.pdf",
            },
            prodDeps,
        );
        expect(r.engine).toBe("pdf-text");
        expect(r.ocrUsed).toBe(false);
        expect(r.markdown).toContain("[Page 1]");
        expect(r.markdown).toContain("Pozew o zaplate kwoty testowej");
    }, 30_000);
});
