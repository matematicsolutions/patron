// Rasteryzacja stron PDF do obrazow PNG - przygotowanie skanu do OCR.
//
// Dlaczego: silnik OCR zbundlowany w instalatorze (Tesseract, ADR-0075) czyta
// obrazy (PNG/JPG/TIFF), ale NIE czyta PDF-ow - na pliku PDF konczy sie bledem
// "Pdf reading is not supported" i kodem wyjscia 1 (pomiar 2026-12-03, Tesseract
// 5.4.0). Do tego dnia sciezka skanu wysylala mu caly PDF, wiec import
// zeskanowanych akt w PDF nie dawal tekstu. Teraz kazda strona jest najpierw
// renderowana do obrazu, a OCR idzie strona po stronie.
//
// Silnik renderowania: pdfjs-dist (Apache-2.0, juz uzywany do tekstu PDF) +
// @napi-rs/canvas (MIT) - opcjonalna zaleznosc pdfjs-dist, juz w package-lock
// i w instalatorze (`npm install --omit=dev` zostawia opcjonalne). To modul
// N-API, wiec nie wymaga przebudowy pod ABI Electrona. Zero nowych pakietow.
//
// Strony sa renderowane LENIWIE (generator): w pamieci jest naraz jedna strona,
// co ma znaczenie przy kilkusetstronicowych aktach w 300 dpi.

import path from "path";

/** Rozdzielczosc renderowania - typowa dla OCR dokumentow (Tesseract lubi ~300 dpi). */
export const OCR_RENDER_DPI = 300;

/**
 * Gorna granica pikseli jednej strony. A4 w 300 dpi to ~8,7 Mpx, A3 ~17,4 Mpx.
 * Strony wieksze (plany, mapy) renderujemy w nizszej rozdzielczosci zamiast
 * zajac setki MB pamieci na jedna strone.
 */
export const MAX_PAGE_PIXELS = 36_000_000;

/** Jedna strona po rasteryzacji: obraz PNG albo powod, dla ktorego go nie ma. */
export type PdfPageRaster =
    | { page: number; png: Buffer }
    | { page: number; error: string };

interface CanvasLike {
    width: number;
    height: number;
    getContext(kind: "2d"): unknown;
    toBuffer(mime: "image/png"): Buffer;
}

interface NapiCanvasModule {
    createCanvas(width: number, height: number): CanvasLike;
}

/**
 * Laduje @napi-rs/canvas JAWNIE i z czytelnym bledem. pdf.js przy braku pakietu
 * tylko ostrzega w konsoli i renderuje "na pusto" albo pada glebiej - a skan bez
 * obrazu stron to OCR, ktory po cichu nic nie rozpoznaje (DON'T #7).
 */
function loadCanvas(): NapiCanvasModule {
    try {
        return require("@napi-rs/canvas") as NapiCanvasModule;
    } catch (e) {
        throw new Error(
            "Rasteryzacja PDF niedostepna: nie mozna zaladowac @napi-rs/canvas " +
                `(${e instanceof Error ? e.message : String(e)}). ` +
                "Skan PDF nie zostal rozpoznany.",
        );
    }
}

const STANDARD_FONT_DATA_URL = (() => {
    try {
        const pkgPath = require.resolve("pdfjs-dist/package.json");
        return path.join(path.dirname(pkgPath), "standard_fonts") + path.sep;
    } catch {
        return undefined;
    }
})();

/** Skala renderowania: docelowe dpi, przyciete limitem pikseli strony. */
export function renderScale(
    widthPt: number,
    heightPt: number,
    dpi: number = OCR_RENDER_DPI,
    maxPixels: number = MAX_PAGE_PIXELS,
): number {
    const scale = dpi / 72;
    const pixels = widthPt * scale * heightPt * scale;
    if (pixels <= maxPixels) return scale;
    return scale * Math.sqrt(maxPixels / pixels);
}

interface PdfPageLike {
    getViewport(o: { scale: number }): { width: number; height: number };
    render(o: {
        canvasContext: unknown;
        viewport: unknown;
        background?: string;
    }): { promise: Promise<void> };
    cleanup(): void;
}

interface PdfDocLike {
    numPages: number;
    getPage(n: number): Promise<PdfPageLike>;
    destroy(): Promise<void>;
}

/**
 * Renderuje kolejne strony PDF do PNG (numeracja od 1, zgodna ze znacznikami
 * `[Page N]` sciezki tekstowej). Blad JEDNEJ strony nie zabiera pozostalych:
 * strona wychodzi z polem `error`, a wywolujacy decyduje, jak to pokazac.
 * Blad otwarcia dokumentu albo brak silnika renderowania - rzuca.
 */
export async function* rasterizePdfPages(
    buf: ArrayBuffer,
    /** `pages` (numery od 1): renderuj tylko te strony - akta mieszane. */
    opts: { dpi?: number; maxPixels?: number; pages?: ReadonlySet<number> } = {},
): AsyncGenerator<PdfPageRaster> {
    const canvasMod = loadCanvas();
    const pdfjsLib = (await import("pdfjs-dist/legacy/build/pdf.mjs" as string)) as {
        getDocument: (o: unknown) => { promise: Promise<PdfDocLike> };
    };
    const doc = await pdfjsLib.getDocument({
        data: new Uint8Array(buf.slice(0)), // kopia: pdf.js odlacza przekazany bufor
        standardFontDataUrl: STANDARD_FONT_DATA_URL,
        isEvalSupported: false,
        verbosity: 0,
    }).promise;
    try {
        for (let n = 1; n <= doc.numPages; n++) {
            if (opts.pages && !opts.pages.has(n)) continue;
            let page: PdfPageLike | null = null;
            let result: PdfPageRaster;
            try {
                page = await doc.getPage(n);
                const base = page.getViewport({ scale: 1 });
                const scale = renderScale(base.width, base.height, opts.dpi, opts.maxPixels);
                const viewport = page.getViewport({ scale });
                const canvas = canvasMod.createCanvas(
                    Math.max(1, Math.ceil(viewport.width)),
                    Math.max(1, Math.ceil(viewport.height)),
                );
                await page.render({
                    canvasContext: canvas.getContext("2d"),
                    viewport,
                    // Biale tlo: przezroczysty PNG OCR moglby odczytac jako czarna strone.
                    background: "rgb(255,255,255)",
                }).promise;
                result = { page: n, png: canvas.toBuffer("image/png") };
            } catch (e) {
                result = { page: n, error: e instanceof Error ? e.message : String(e) };
            } finally {
                try {
                    page?.cleanup();
                } catch {
                    /* sprzatanie strony nie moze zabrac wyniku */
                }
            }
            yield result;
        }
    } finally {
        await doc.destroy().catch(() => undefined);
    }
}
