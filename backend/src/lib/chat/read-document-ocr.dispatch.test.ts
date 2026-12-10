// Skan PDF w narzedziach czatu przez PRAWDZIWY runToolCalls: storage na dysku,
// prawdziwy pdf.js, prawdziwy indeks (doc_chunks z indexDocument), syntetyczny
// skan bez warstwy tekstu. Zero danych z akt.
//
// Regresja 2026-12-03: read_document/get_document_text/find_in_document czytaly
// dla PDF-a WYLACZNIE warstwe tekstowa pliku. Skan dawal same znaczniki
// "[Page 1]\n\n\n[Page 2]\n" - to nie jest komunikat bledu, wiec szlo do modelu
// jako udany odczyt pustego dokumentu, mimo ze tekst z OCR lezal w doc_chunks.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { syntheticScanPdf } from "../convert/ocr-scan-fixture.testhelper";
import { pdfFixture } from "./pdf-fixture.testhelper";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "patron-skan-czat-"));
process.env.PATRON_DB_BACKEND = "sqlite";
process.env.PATRON_DISABLE_VEC = "1";
process.env.PATRON_STORAGE = "fs";
process.env.PATRON_DB_PATH = path.join(TMP, "patron.db");
process.env.PATRON_STORAGE_DIR = path.join(TMP, "store");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let dispatch: typeof import("./tool-dispatch");
let docStore: Map<string, { storage_path: string; file_type: string; filename: string }>;

// Tekst, ktory ingest zapisalby z OCR (ten sam ksztalt co ocrPdfPages).
// Strona 1 dluga, zeby indekser pocial ja na kilka fragmentow z zakladka.
const OCR_STRONA_1 = Array.from(
    { length: 40 },
    (_, i) => `Zdanie ${i + 1} postanowienia sadu rejonowego w sprawie testowej.`,
).join(" ");
const OCR_STRONA_2 = "UZASADNIENIE Sad ustalil co nastepuje zgodnie z tresca wniosku.";
const OCR_MARKDOWN = `[Page 1]\n${OCR_STRONA_1}\n\n[Page 2]\n${OCR_STRONA_2}`;

const docIndex = {
    "doc-0": { document_id: "skan-z-ocr", filename: "postanowienie.pdf" },
    "doc-1": { document_id: "skan-bez-ocr", filename: "kserowka.pdf" },
    "doc-2": { document_id: "tekstowy", filename: "pozew.pdf" },
};

async function wgraj(klucz: string, buf: Buffer) {
    const storage = await import("../storage");
    await storage.uploadFile(
        klucz,
        buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
        "application/pdf",
    );
}

beforeAll(async () => {
    db = (await import("../supabase")).createServerSupabase();
    dispatch = await import("./tool-dispatch");
    const indexer = await import("../retrieval/indexer");
    await wgraj("u/skan-z-ocr.pdf", syntheticScanPdf());
    await wgraj("u/skan-bez-ocr.pdf", syntheticScanPdf());
    // Strona 2 krotka (podpis): ponizej progu tekstu strony, ale NIE pusta -
    // jej tresc musi zostac, bez komunikatu "nie masz tej strony".
    await wgraj("u/tekstowy.pdf", pdfFixture(["Pozew o zaplate kwoty 10000 zl wraz z odsetkami", "Jan Testowy"]));
    await indexer.indexDocument("skan-z-ocr", OCR_MARKDOWN);
    docStore = new Map([
        ["doc-0", { storage_path: "u/skan-z-ocr.pdf", file_type: "pdf", filename: "postanowienie.pdf" }],
        ["doc-1", { storage_path: "u/skan-bez-ocr.pdf", file_type: "pdf", filename: "kserowka.pdf" }],
        ["doc-2", { storage_path: "u/tekstowy.pdf", file_type: "pdf", filename: "pozew.pdf" }],
    ]);
}, 60_000);

afterAll(async () => {
    (await import("../db/sqlite-connection")).closeDb();
    fs.rmSync(TMP, { recursive: true, force: true });
});

async function wywolaj(name: string, args: Record<string, unknown>) {
    const out = await dispatch.runToolCalls(
        [{ id: "t1", function: { name, arguments: JSON.stringify(args) } }] as never,
        docStore,
        "u",
        db,
        () => {},
        undefined,
        undefined,
        docIndex as never,
    );
    return (out.toolResults[0] as { content: string }).content;
}

describe("skan PDF w narzedziach czatu", () => {
    it("read_document: tekst z OCR zamiast samych znacznikow stron", async () => {
        const out = await wywolaj("read_document", { doc_id: "doc-0" });
        expect(out).toContain("Zdanie 1 postanowienia");
        expect(out).toContain("Zdanie 40 postanowienia");
        expect(out).toContain("UZASADNIENIE Sad ustalil");
        // Zakladka miedzy fragmentami indeksu nie dubluje tekstu.
        expect(out.split("Zdanie 25 postanowienia").length - 1).toBe(1);
        expect(out).toMatch(/strony 1, 2 .*OCR/);
    }, 30_000);

    it("get_document_text z zakresem stron: strona 2 to strona 2 z OCR", async () => {
        const out = JSON.parse(await wywolaj("get_document_text", { doc_id: "doc-0", start_page: 2, end_page: 2 }));
        const tekst = JSON.stringify(out);
        expect(tekst).toContain("UZASADNIENIE Sad ustalil");
        expect(tekst).not.toContain("Zdanie 1 postanowienia");
    }, 30_000);

    it("find_in_document: znajduje slowo, ktore istnieje tylko w OCR", async () => {
        const out = JSON.parse(await wywolaj("find_in_document", { doc_id: "doc-0", query: "UZASADNIENIE" }));
        expect(out.total_matches ?? out.matches?.length ?? 0).toBeGreaterThan(0);
    }, 30_000);

    it("grounding: cytat ze skanu ma zrodlo (tekst z OCR)", async () => {
        const tekst = await dispatch.getDocumentTextForGrounding("doc-0", docStore, docIndex as never, db);
        expect(tekst).toContain("UZASADNIENIE Sad ustalil");
    }, 30_000);

    it("skan BEZ tekstu z OCR: jawny komunikat dla modelu, nie pusty sukces", async () => {
        const out = await wywolaj("read_document", { doc_id: "doc-1" });
        expect(out).toMatch(/strony 1, 2 .*bez rozpoznania OCR/);
        expect(out).toMatch(/NIE masz/);
    }, 30_000);

    it("PDF z warstwa tekstu: bez komunikatu i bez siegania po OCR (kontrola pozytywna)", async () => {
        const out = await wywolaj("read_document", { doc_id: "doc-2" });
        expect(out).toContain("Pozew o zaplate kwoty");
        expect(out).toContain("Jan Testowy");
        expect(out).not.toMatch(/OCR/);
    }, 30_000);
});
