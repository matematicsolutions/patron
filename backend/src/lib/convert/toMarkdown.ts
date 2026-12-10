// Silnik konwersji dokumentow -> Markdown + OCR (ADR-0074, warstwa wejscia).
//
// Przyjmuje DOWOLNY wspierany format (DOCX/PDF/obraz) i zwraca tekst/Markdown,
// ktory zasila istniejacy ingest (input-security -> RAG -> graf). Skany papierowe
// i zdjecia (brak warstwy tekstu) ida przez OCR (Chandra, lokalnie - zero-cloud).
//
// Wywolania konwerterow (pdfjs, mammoth, OCR Chandra) sa WSTRZYKIWANE jako `deps`
// (wzorzec injected-llm z lib/pipeline/defense.ts) - rdzen routingu/detekcji jest
// czysty i testowalny BEZ obecnosci binariow/modelu. Runner produkcyjny (spawn
// subprocess) wstrzykuje sie w punkcie wpiecia (documentIngest).

import { postProcessOcr, type OcrFlag } from "./postprocess";
import { pageHasText, pdfPageTexts, type PdfExtraction } from "../chat/pdf";
import type { PdfPageRaster } from "./pdfRaster";

export type ConvertEngine = "docx" | "pdf-text" | "ocr";

export interface ConvertResult {
    /** Tekst/Markdown gotowy do skanu input-security + indeksacji RAG. */
    markdown: string;
    /** Ktory silnik wyprodukowal wynik (do audytu/telemetrii). */
    engine: ConvertEngine;
    /** Czy uzyto OCR (skan/zdjecie). */
    ocrUsed: boolean;
    /** ADR-0075: flagi post-processingu OCR (podejrzane daty, niska jakosc) -
     * mecenas widzi gdzie zweryfikowac. Pusta/undefined dla pdf-text/docx. */
    flags?: OcrFlag[];
    /** ADR-0156: liczba stron + zakladki z TEGO SAMEGO otwarcia dokumentu, co
     * tekst. Ustawione dla kazdego PDF-a, ktory udalo sie otworzyc - takze gdy
     * tresc poszla potem przez OCR (skan ma strony, choc nie ma warstwy tekstu).
     * Undefined dla docx/obrazow. */
    pdf?: PdfExtraction;
    /**
     * PDF: numery stron (od 1), ktorych tekst pochodzi z OCR - strony bez
     * warstwy tekstu, rozpoznane z powodzeniem. Pusta lista = PDF mial strony
     * bez tekstu, ale zadnej nie rozpoznano (flagi mowia ktore). Undefined dla
     * PDF-a w calosci tekstowego, docx i obrazow.
     */
    ocrPages?: number[];
}

/** Zaleznosci ekstrakcji - produkcyjnie pdfjs/mammoth/Chandra, w testach fake. */
export interface ConvertDeps {
    /** ADR-0156: jedno otwarcie PDF-a oddaje tekst, liczbe stron i zakladki. */
    extractPdf: (buf: ArrayBuffer) => Promise<PdfExtraction>;
    extractDocxText: (buf: Buffer) => Promise<string>;
    /** OCR lokalny dla obrazu. Zwraca tekst/Markdown. Skan PDF dociera tu
     * strona po stronie jako obrazy PNG (patrz `rasterizePdf`), nigdy jako PDF. */
    ocr: (buf: Buffer, kind: "image" | "pdf", filename: string) => Promise<string>;
    /**
     * Rasteryzacja stron skanu PDF do PNG (produkcyjnie pdfRaster.ts). Wymagana:
     * zbundlowany Tesseract nie czyta PDF-ow ("Pdf reading is not supported"),
     * wiec skan bez obrazow stron nie ma czego rozpoznac.
     * `opts.pages` (numery od 1) - renderuj TYLKO te strony (akta mieszane:
     * strony z warstwa tekstu nie ida do OCR). Brak = wszystkie strony.
     */
    rasterizePdf: (
        buf: ArrayBuffer,
        opts?: { pages?: ReadonlySet<number> },
    ) => AsyncIterable<PdfPageRaster>;
    /**
     * Ile stron skanu rozpoznawac naraz (procesy silnika OCR rownolegle).
     * Brak = 1 (strona po stronie). Kolejnosc stron w wyniku nie zalezy od tej
     * liczby. Produkcyjnie `ocrConcurrency()` z ocrRunner.ts.
     */
    ocrConcurrency?: number;
}

const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "tiff", "tif", "bmp", "webp"]);
const DOCX_EXT = new Set(["docx", "doc"]);

/**
 * Prog detekcji skanu: PDF z mniejsza liczba "znaczacych" znakow tekstu niz
 * to (po usunieciu markerow [Page N] i whitespace) traktujemy jako skan bez
 * warstwy tekstu -> OCR. Per-page refinement = FAZA 1.
 */
export const SCAN_TEXT_THRESHOLD = 20;

export function suffixOf(filename: string): string {
    return filename.includes(".")
        ? filename.split(".").pop()!.toLowerCase()
        : "";
}

export function isImage(filename: string): boolean {
    return IMAGE_EXT.has(suffixOf(filename));
}

/** Czy format jest obslugiwany przez warstwe konwersji (obraz/pdf/docx/doc). */
export function isSupportedConvertType(filename: string): boolean {
    const s = suffixOf(filename);
    return IMAGE_EXT.has(s) || DOCX_EXT.has(s) || s === "pdf";
}

/**
 * Czy wyekstrahowany tekst PDF ma dosc tresci, by uznac PDF za "tekstowy"
 * (a nie skan). Usuwa markery [Page N] i caly whitespace, liczy reszte.
 */
export function hasEnoughText(extracted: string): boolean {
    const cleaned = extracted
        .replace(/\[Page \d+\]/g, "")
        .replace(/\s+/g, "");
    return cleaned.length >= SCAN_TEXT_THRESHOLD;
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
    return buf.buffer.slice(
        buf.byteOffset,
        buf.byteOffset + buf.byteLength,
    ) as ArrayBuffer;
}

/**
 * Konwertuje dokument na tekst/Markdown. Routing:
 *   DOCX/DOC                         -> mammoth (deps.extractDocxText)
 *   PDF z warstwa tekstu             -> pdfjs (deps.extractPdf)
 *   PDF-skan (brak/malo tekstu)      -> strony do PNG (deps.rasterizePdf), potem
 *                                       OCR strona po stronie (deps.ocr ..., "image")
 *   obraz (jpg/png/tiff/...)         -> OCR (deps.ocr ..., "image")
 * Rzuca dla nieobslugiwanego formatu (wywolujacy decyduje o komunikacie).
 */
export async function convertToMarkdown(
    input: { buffer: Buffer; filename: string },
    deps: ConvertDeps,
): Promise<ConvertResult> {
    const suffix = suffixOf(input.filename);

    if (DOCX_EXT.has(suffix)) {
        const markdown = await deps.extractDocxText(input.buffer);
        return { markdown, engine: "docx", ocrUsed: false };
    }

    if (IMAGE_EXT.has(suffix)) {
        const raw = await deps.ocr(input.buffer, "image", input.filename);
        const pp = postProcessOcr(raw);
        return { markdown: pp.markdown, engine: "ocr", ocrUsed: true, flags: pp.flags };
    }

    if (suffix === "pdf") {
        const pdf = await deps.extractPdf(toArrayBuffer(input.buffer));
        // Decyzja PER STRONA (2026-12-03). Wczesniej jeden prog na caly plik:
        // akta mieszane (pismo z tekstem + kserowki) nie szly do OCR wcale, a
        // strony-skany znikaly z indeksu i z czatu bez zadnej flagi.
        const strony = pdfPageTexts(pdf);
        const bezTekstu = strony
            .map((t, i) => (pageHasText(t) ? 0 : i + 1))
            .filter((n) => n > 0);
        if (hasEnoughText(pdf.text) && bezTekstu.length === 0) {
            return { markdown: pdf.text, engine: "pdf-text", ocrUsed: false, pdf };
        }
        if (hasEnoughText(pdf.text) && bezTekstu.length < strony.length) {
            return await ocrMixedPdf(input.buffer, pdf, strony, bezTekstu, deps);
        }
        // Skan bez warstwy tekstu -> OCR lokalny strona po stronie. Metadane
        // dokumentu (strony, zakladki) pochodza z juz wykonanego otwarcia; drugie
        // otwarcie (rasteryzacja) dzieje sie TYLKO tu, bo bez obrazu strony nie
        // ma czego rozpoznac.
        const ocr = await ocrPdfPages(toArrayBuffer(input.buffer), deps);
        const pp = postProcessOcr(ocr.markdown);
        return {
            markdown: pp.markdown,
            engine: "ocr",
            ocrUsed: true,
            flags: [...ocr.flags, ...pp.flags],
            pdf,
            ocrPages: ocr.okPages,
        };
    }

    throw new Error(`Nieobslugiwany format konwersji: ${suffix || "(brak)"}`);
}

/**
 * Skan PDF -> tekst: kazda strona renderowana do PNG i rozpoznana osobno, pod
 * znacznikiem `[Page N]` w tym samym ksztalcie co sciezka tekstowa (strony
 * sklejone "\n\n"), wiec cytat ze strony i podzial na strony dzialaja tak samo
 * jak dla PDF-a z warstwa tekstu.
 *
 * Strona, ktorej nie udalo sie wyrenderowac albo rozpoznac, zostaje w wyniku
 * jako pusty `[Page N]` z flaga - numeracja nastepnych stron sie nie przesuwa,
 * a mecenas widzi, ktora strone sprawdzic. Gdy NIE udala sie zadna strona,
 * rzucamy pierwszym bledem: pusty wynik udajacy sukces jest gorszy niz glosny
 * blad (DON'T #7).
 */
async function ocrPdfPages(
    buf: ArrayBuffer,
    deps: ConvertDeps,
): Promise<{ markdown: string; flags: OcrFlag[]; okPages: number[] }> {
    const parts: string[] = [];
    const strony = await rozpoznajStrony(buf, deps);
    for (const s of strony.wyniki) parts.push(`[Page ${s.page}]\n${s.text}`);
    if (parts.length === 0) {
        throw new Error("Skan PDF bez stron - nie ma czego rozpoznac.");
    }
    if (strony.okPages.length === 0) {
        throw new Error(
            `OCR skanu PDF nieudany na wszystkich stronach. ${strony.firstError ?? ""}`.trim(),
        );
    }
    return { markdown: parts.join("\n\n"), flags: strony.flags, okPages: strony.okPages };
}

/**
 * Rasteryzacja + OCR wybranych stron (albo wszystkich). Strona nieudana daje
 * pusty tekst i flage; o tym, czy brak wszystkich stron to blad, decyduje
 * wolajacy (skan w calosci - tak; akta mieszane - nie, strony z tekstem zostaja).
 */
async function rozpoznajStrony(
    buf: ArrayBuffer,
    deps: ConvertDeps,
    pages?: ReadonlySet<number>,
): Promise<{
    wyniki: { page: number; text: string }[];
    flags: OcrFlag[];
    okPages: number[];
    firstError: string | null;
}> {
    type Strona = { page: number; text: string; err: string | null };
    // Do `limit` stron w OCR naraz. Kolejna strona jest renderowana dopiero, gdy
    // zwolni sie miejsce - obrazy 300 dpi nie zalegaja w pamieci. Obietnica strony
    // nigdy nie odrzuca (blad staje sie polem `err`), wiec strona porzucona przez
    // wyjatek rasteryzatora nie zostawia nieobsluzonego odrzucenia.
    const limit = Math.max(1, Math.floor(deps.ocrConcurrency ?? 1));
    const kolejnosc: Promise<Strona>[] = [];
    const wTrakcie = new Set<Promise<Strona>>();
    for await (const r of deps.rasterizePdf(buf, pages ? { pages } : undefined)) {
        if (pages && !pages.has(r.page)) continue; // obrona: rasteryzator bez filtra
        const page = r.page;
        const strona: Promise<Strona> =
            "error" in r
                ? Promise.resolve({
                      page,
                      text: "",
                      err: `nie udalo sie przygotowac obrazu strony (${r.error})`,
                  })
                : Promise.resolve(r.png)
                      .then((png) => deps.ocr(png, "image", `strona-${page}.png`))
                      .then(
                          (t) => ({ page, text: t.trim(), err: null }),
                          (e: unknown) => ({
                              page,
                              text: "",
                              err: `OCR strony nieudany (${e instanceof Error ? e.message : String(e)})`,
                          }),
                      );
        kolejnosc.push(strona);
        wTrakcie.add(strona);
        void strona.then(() => wTrakcie.delete(strona));
        while (wTrakcie.size >= limit) await Promise.race(wTrakcie);
    }

    // Flagi, strony udane i pierwszy blad - w kolejnosci stron, nie zakonczenia.
    const wyniki: { page: number; text: string }[] = [];
    const flags: OcrFlag[] = [];
    const okPages: number[] = [];
    let firstError: string | null = null;
    for (const s of await Promise.all(kolejnosc)) {
        if (s.err) {
            firstError ??= `Strona ${s.page}: ${s.err}`;
            flags.push({
                kind: "low-quality",
                message: `Strona ${s.page} nie zostala rozpoznana - sprawdz oryginal.`,
                detail: s.err.slice(0, 300),
            });
        } else {
            okPages.push(s.page);
        }
        wyniki.push({ page: s.page, text: s.text });
    }
    return { wyniki, flags, okPages, firstError };
}

/**
 * Akta mieszane: strony z warstwa tekstu zostaja jak sa, strony bez niej ida
 * do OCR (tylko one sa renderowane). Wynik w ksztalcie sciezki tekstowej
 * (`[Page N]`, kolejnosc stron zachowana). Nieudany OCR NIE wywraca dokumentu -
 * strony z tekstem sa cenne same w sobie; strona-skan bez rozpoznania zostaje
 * pusta z flaga. Strona z odrobina tekstu (ponizej progu, np. sam podpis)
 * zostaje przy swoim tekscie, gdy OCR nie dal wiecej - i bez falszywej flagi.
 */
async function ocrMixedPdf(
    buffer: Buffer,
    pdf: PdfExtraction,
    strony: string[],
    bezTekstu: number[],
    deps: ConvertDeps,
): Promise<ConvertResult> {
    const r = await rozpoznajStrony(toArrayBuffer(buffer), deps, new Set(bezTekstu));
    const zOcr = new Map(r.wyniki.map((w) => [w.page, w.text]));
    const flags: OcrFlag[] = [];
    const ocrPages: number[] = [];
    const wynik = strony.map((oryginal, i) => {
        const n = i + 1;
        if (!zOcr.has(n)) return oryginal;
        const pp = postProcessOcr(zOcr.get(n) ?? "");
        const ocrLepszy = pp.markdown.replace(/\s+/g, "").length > oryginal.replace(/\s+/g, "").length;
        if (r.okPages.includes(n) && ocrLepszy) {
            ocrPages.push(n);
            flags.push(...pp.flags);
            return pp.markdown.trim();
        }
        return oryginal;
    });
    for (const f of r.flags) {
        const n = Number(/Strona (\d+)/.exec(f.message)?.[1]);
        // Flaga "nie rozpoznana" tylko dla strony, ktora naprawde NIE MA tekstu.
        if (!(strony[n - 1] ?? "").trim()) flags.push(f);
    }
    return {
        markdown: wynik.map((t, i) => `[Page ${i + 1}]\n${t}`).join("\n\n"),
        engine: "ocr",
        ocrUsed: true,
        flags,
        pdf,
        ocrPages,
    };
}
