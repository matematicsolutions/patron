// Ekstrakcja tekstu z PDF przez pdfjs-dist (legacy build).
// Wyciagniete z chatTools.ts w ramach refactoru Faza 2.3 iteracja 2.

import path from "path";

const STANDARD_FONT_DATA_URL = (() => {
    try {
        const pkgPath = require.resolve("pdfjs-dist/package.json");
        return path.join(path.dirname(pkgPath), "standard_fonts") + path.sep;
    } catch {
        return undefined;
    }
})();

/**
 * Pozycja zakladki (outline) PDF z rozwiazanym celem - tyle, ile potrzebuje
 * drzewo struktury. `page` jest 1-indeksowana; `null` albo brak = celu nie da
 * sie ustalic (zakladka bez celu, cel nazwany, ktorego nie ma, odsylacz URL).
 */
export interface PdfOutlineItem {
    title?: string;
    page?: number | null;
    items?: PdfOutlineItem[];
}

/**
 * Gorne granice rozwiazywania zakladek. Tekst jednolity Kodeksu cywilnego ma
 * 2574 zakladki w 4 poziomach (pomiar 2026-11-28) - limit jest z zapasem, a
 * jego przekroczenie NIE jest cisze: drzewo dostaje widoczny wezel-znacznik.
 */
export const OUTLINE_MAX_ITEMS = 10_000;
export const OUTLINE_MAX_DEPTH = 8;
export const OUTLINE_TRUNCATED_TITLE = "[zakladki uciete - dokument ma ich wiecej]";

/** Surowa zakladka tak, jak oddaje ja pdf.js (`getOutline`). */
export interface PdfjsOutlineRaw {
    title?: string;
    dest?: string | unknown[] | null;
    items?: PdfjsOutlineRaw[];
}

/**
 * Wszystko, co ingest potrzebuje od pdfjs dla jednego PDF-a: tekst, liczba
 * stron i zakladki. ADR-0156: JEDNO otwarcie dokumentu zamiast trzech.
 */
export interface PdfExtraction {
    /** Tekst stron z markerami `[Page N]`; pusty przy bledzie. */
    text: string;
    /** Liczba stron albo null, gdy dokumentu nie udalo sie otworzyc. */
    pageCount: number | null;
    /** Zakladki dokumentu; null gdy brak albo dokument sie nie otworzyl. */
    outline: PdfOutlineItem[] | null;
    /**
     * Offset (UTF-16) poczatku kazdej strony w `text` - pozycja jej znacznika
     * `[Page N]`; indeks 0 = strona 1. Brak, gdy dokumentu nie udalo sie otworzyc.
     */
    pageOffsets?: number[];
}

interface PdfDocumentProxyLike {
    numPages: number;
    getPage: (n: number) => Promise<{
        getTextContent: () => Promise<{ items: { str?: string }[] }>;
    }>;
    getOutline: () => Promise<PdfjsOutlineRaw[] | null>;
    getDestination?: (id: string) => Promise<unknown[] | null>;
    getPageIndex?: (ref: unknown) => Promise<number>;
}

/**
 * Zamienia surowe zakladki pdf.js na `{title, page, items}`.
 *
 * Cel zakladki to tablica `[strona, tryb, ...]` albo NAZWA celu (wtedy
 * `getDestination`). Strona w tablicy to referencja obiektu (`getPageIndex`)
 * albo - w niektorych generatorach - wprost 0-indeksowany numer. Wszystko, czego
 * nie da sie rozwiazac, daje `page: null`: nieznana strona jest uczciwa, zla
 * strona klamie. Nigdy nie rzuca; blad jednej zakladki nie zabiera pozostalych.
 */
/** Tyle z `PDFDocumentProxy`, ile potrzeba do rozwiazania celow zakladek. */
export type OutlineSource = Pick<
    PdfDocumentProxyLike,
    "numPages" | "getDestination" | "getPageIndex"
>;

export async function resolveOutline(
    pdf: OutlineSource,
    raw: PdfjsOutlineRaw[],
    limity: { maxItems: number; maxDepth: number } = {
        maxItems: OUTLINE_MAX_ITEMS,
        maxDepth: OUTLINE_MAX_DEPTH,
    },
): Promise<PdfOutlineItem[]> {
    const cache = new Map<string, number | null>();
    let licznik = 0;
    let uciete = false;

    const strona = async (dest: PdfjsOutlineRaw["dest"]): Promise<number | null> => {
        try {
            let tablica: unknown[] | null = null;
            if (typeof dest === "string") {
                tablica = pdf.getDestination ? await pdf.getDestination(dest) : null;
            } else if (Array.isArray(dest)) {
                tablica = dest;
            }
            const cel = tablica?.[0];
            if (typeof cel === "number") {
                return Number.isInteger(cel) && cel >= 0 && cel < pdf.numPages ? cel + 1 : null;
            }
            if (!cel || typeof cel !== "object" || !pdf.getPageIndex) return null;
            const ref = cel as { num?: unknown; gen?: unknown };
            const klucz = `${String(ref.num)}R${String(ref.gen)}`;
            if (!cache.has(klucz)) {
                const idx = await pdf.getPageIndex(cel);
                cache.set(klucz, Number.isInteger(idx) ? idx + 1 : null);
            }
            return cache.get(klucz) ?? null;
        } catch {
            return null;
        }
    };

    const poziom = async (
        pozycje: PdfjsOutlineRaw[],
        glebokosc: number,
    ): Promise<PdfOutlineItem[]> => {
        const wynik: PdfOutlineItem[] = [];
        for (const p of pozycje) {
            if (licznik >= limity.maxItems) {
                uciete = true;
                break;
            }
            licznik++;
            let dzieci: PdfOutlineItem[] = [];
            if (p.items?.length) {
                if (glebokosc < limity.maxDepth) dzieci = await poziom(p.items, glebokosc + 1);
                else uciete = true;
            }
            wynik.push({ title: p.title, page: await strona(p.dest), items: dzieci });
        }
        return wynik;
    };

    const drzewo = await poziom(raw, 1);
    if (uciete) drzewo.push({ title: OUTLINE_TRUNCATED_TITLE, page: null, items: [] });
    return drzewo;
}

/**
 * Otwiera PDF RAZ i zbiera z tego samego `PDFDocumentProxy` tekst, liczbe stron
 * i zakladki.
 *
 * Tekst: strona po stronie, kazda poprzedzona markerem `[Page N]`
 * (1-indeksowany) - format zgodny z umowa cytowania w SYSTEM_PROMPT
 * (pole `page` w bloku <CITATIONS>).
 *
 * Nigdy nie rzuca: przy bledzie zwraca `{ text: "", pageCount: null, outline: null }`,
 * czyli dokladnie to, co dawaly wczesniej trzy osobne funkcje, kazda ze swoim
 * `catch`.
 *
 * NIE niszczy bufora wolajacego. pdf.js przekazuje `data` do workera i ODLACZA
 * jego ArrayBuffer (byteLength -> 0). Zmierzone 2026-11-28: `readDocumentContent`
 * po ekstrakcji robil `new Uint8Array(raw)` dla straznika input-security, to
 * rzucalo TypeError, a `catch` zwracal "Document could not be read." - agent nie
 * czytal ZADNEGO PDF-a (read_document / get_document_text / find_in_document).
 * Testy tego nie widzialy, bo mockuja pdf.js. Dlatego pdf.js dostaje KOPIE.
 */
export async function extractPdfDocument(
    buf: ArrayBuffer,
): Promise<PdfExtraction> {
    try {
        const pdfjsLib = await import(
            "pdfjs-dist/legacy/build/pdf.mjs" as string
        );
        const pdf: PdfDocumentProxyLike = await (
            pdfjsLib as unknown as {
                getDocument: (opts: unknown) => {
                    promise: Promise<PdfDocumentProxyLike>;
                };
            }
        ).getDocument({
            data: new Uint8Array(buf.slice(0)), // kopia: pdf.js odlacza przekazany bufor
            standardFontDataUrl: STANDARD_FONT_DATA_URL,
        }).promise;

        const parts: string[] = [];
        for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            const textContent = await page.getTextContent();
            parts.push(
                `[Page ${i}]\n${textContent.items.map((it) => it.str ?? "").join(" ")}`,
            );
        }

        // Zakladki sa opcjonalne i tanie (metadane katalogu, nie tresc stron) -
        // ich brak nie moze zabrac tekstu, ktory juz mamy.
        let outline: PdfOutlineItem[] | null = null;
        try {
            const raw = await pdf.getOutline();
            outline = raw?.length ? await resolveOutline(pdf, raw) : null;
        } catch {
            outline = null;
        }

        // Granice stron znamy tu NA PEWNO (sami sklejamy tekst) - parsowanie
        // znacznikow [Page N] z gotowego tekstu daloby sie zmylic tekstem strony.
        const pageOffsets: number[] = [];
        let pozycja = 0;
        for (const p of parts) {
            pageOffsets.push(pozycja);
            pozycja += p.length + 2; // "\n\n" z join
        }

        return { text: parts.join("\n\n"), pageCount: pdf.numPages, outline, pageOffsets };
    } catch {
        return { text: "", pageCount: null, outline: null };
    }
}

/**
 * Prog "strona ma warstwe tekstu": tyle znaczacych znakow (bez bialych) na
 * JEDNEJ stronie. Ponizej - strone traktujemy jak skan i dajemy ja do OCR.
 * Jeden prog dla wgrywania (toMarkdown) i czatu (tool-dispatch), zeby obie
 * strony liczyly to samo. Decyzja zapada PER STRONA: akta mieszane (pismo z
 * tekstem + doklejone kserowki) przy progu na caly plik gubily skany po cichu.
 */
export const PAGE_TEXT_THRESHOLD = 20;

/** Liczba znaczacych znakow strony (bez bialych znakow). */
export function meaningfulChars(pageText: string): number {
    return pageText.replace(/\s+/g, "").length;
}

/** Czy strona ma dosc tekstu, by NIE byc traktowana jak skan. */
export function pageHasText(pageText: string): boolean {
    return meaningfulChars(pageText) >= PAGE_TEXT_THRESHOLD;
}

/**
 * Tresc kolejnych stron (bez znacznikow `[Page N]`); indeks 0 = strona 1.
 * Granice z `pageOffsets`, gdy sa (pewne - sami sklejalismy tekst); bez nich -
 * po znacznikach (wolajacy z atrapa ekstrakcji). Pusty wynik, gdy dokument sie
 * nie otworzyl.
 */
export function pdfPageTexts(ext: Pick<PdfExtraction, "text" | "pageOffsets" | "pageCount">): string[] {
    const { text, pageOffsets } = ext;
    if (!text) return [];
    const bezZnacznika = (s: string) => s.replace(/^\[Page \d+\]\n?/, "");
    if (pageOffsets && pageOffsets.length > 0) {
        return pageOffsets.map((start, i) => {
            const end = i + 1 < pageOffsets.length ? pageOffsets[i + 1]! - 2 : text.length;
            return bezZnacznika(text.slice(start, end));
        });
    }
    const znaczniki = [...text.matchAll(/\[Page (\d+)\]/g)];
    return znaczniki.map((m, i) => {
        const start = (m.index ?? 0) + m[0].length;
        const end = i + 1 < znaczniki.length ? (znaczniki[i + 1]!.index ?? text.length) : text.length;
        return text.slice(start, end).replace(/^\n/, "").replace(/\n+$/, "");
    });
}

/**
 * Sklada tekst z tresci stron w tym samym ksztalcie co `extractPdfDocument`
 * (`[Page N]\n<tresc>`, strony sklejone "\n\n") i liczy `pageOffsets`.
 * `naglowek` (opcjonalny) stoi PRZED strona 1 - offsety go uwzgledniaja, wiec
 * zakres stron (pagesSlice) nadal tnie dokladnie po stronach.
 */
export function rebuildPdfText(
    strony: string[],
    naglowek = "",
): { text: string; pageOffsets: number[] } {
    const parts = strony.map((t, i) => `[Page ${i + 1}]\n${t}`);
    const pageOffsets: number[] = [];
    let pozycja = naglowek.length;
    for (const p of parts) {
        pageOffsets.push(pozycja);
        pozycja += p.length + 2;
    }
    return { text: naglowek + parts.join("\n\n"), pageOffsets };
}

/**
 * Sam tekst PDF - cienka nakladka na `extractPdfDocument` dla wolajacych,
 * ktorych struktura dokumentu nie interesuje (czat, narzedzia agenta).
 *
 * Zwraca pusty string przy bledzie - nigdy nie rzuca.
 */
export async function extractPdfText(buf: ArrayBuffer): Promise<string> {
    return (await extractPdfDocument(buf)).text;
}
