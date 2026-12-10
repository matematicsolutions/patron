// Czyste funkcje odczytu stron PDF i sklejania fragmentow OCR z indeksu.
import { describe, expect, it } from "vitest";

import { chunkText } from "../retrieval/indexer";
import { pageHasText, pdfPageTexts, rebuildPdfText } from "./pdf";
import { sklejFragmentyStrony } from "./pdf-ocr-fallback";

describe("sklejFragmentyStrony", () => {
    it("fragmenty z PRAWDZIWEGO chunkText z zakladka skladaja sie w tekst bez podwojen", () => {
        const zrodlo = Array.from({ length: 60 }, (_, i) => `Akapit ${i + 1} tresci rozpoznanej z kserowki.`).join("\n\n");
        const fragmenty = chunkText(zrodlo, 400, 100, 120).map((p) => p.content);
        expect(fragmenty.length).toBeGreaterThan(3);
        // Kontrola, ze zakladka naprawde jest (inaczej test niczego nie sprawdza).
        const suma = fragmenty.reduce((s, f) => s + f.length + 1, -1);
        expect(suma).toBeGreaterThan(zrodlo.replace(/\s+/g, " ").length + 100);
        const sklejone = sklejFragmentyStrony(fragmenty);
        expect(sklejone).toBe(zrodlo.replace(/\s+/g, " "));
    });

    it("bez zakladki: zwykle sklejenie spacja", () => {
        expect(sklejFragmentyStrony(["Alfa beta.", "Gamma delta."])).toBe("Alfa beta. Gamma delta.");
    });
});

describe("pdfPageTexts / rebuildPdfText", () => {
    it("roundtrip z offsetami i naglowkiem: strony tna sie dokladnie", () => {
        const { text, pageOffsets } = rebuildPdfText(["pierwsza", "", "trzecia"], "[UWAGA]\n\n");
        expect(text.startsWith("[UWAGA]\n\n[Page 1]\npierwsza")).toBe(true);
        expect(pdfPageTexts({ text, pageOffsets, pageCount: 3 })).toEqual(["pierwsza", "", "trzecia"]);
    });

    it("bez offsetow (atrapa ekstrakcji): po znacznikach", () => {
        expect(pdfPageTexts({ text: "[Page 1]\nA\n\n[Page 2]\n", pageCount: 2 })).toEqual(["A", ""]);
    });

    it("prog strony: sam podpis ponizej, akapit powyzej", () => {
        expect(pageHasText("Jan Testowy")).toBe(false);
        expect(pageHasText("Pozew o zaplate kwoty 10000 zl")).toBe(true);
    });
});
