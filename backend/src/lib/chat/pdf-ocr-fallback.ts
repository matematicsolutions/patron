// Strony PDF bez warstwy tekstu w narzedziach czatu (read_document,
// get_document_text, find_in_document, grounding).
//
// Narzedzia czatu czytaja PDF z bajtow pliku (wersja tracked-changes, straznik
// input-security). Skan nie ma warstwy tekstu, wiec ekstrakcja dawala same
// znaczniki "[Page 1]\n\n\n[Page 2]\n" - to NIE jest komunikat bledu, wiec
// model dostawal pusty dokument jako udany odczyt, choc tekst z OCR lezal w
// doc_chunks od wgrania (regresja zmierzona 2026-12-03, przypadek
// read-document-ocr.dispatch.test.ts).
//
// Tutaj: strony ponizej progu tekstu (ten sam prog co przy wgrywaniu) dostaja
// tekst z OCR z indeksu; gdy go nie ma, model dostaje jawne zdanie, ktorych
// stron NIE ma - nigdy cisze.

import type { createServerSupabase } from "../supabase";
import {
    meaningfulChars,
    pageHasText,
    pdfPageTexts,
    rebuildPdfText,
    type PdfExtraction,
} from "./pdf";

/** Najdluzsza zakladka miedzy fragmentami indeksu, jakiej szukamy (indekser: ~120). */
const MAX_ZAKLADKA = 400;

/**
 * Skleja fragmenty JEDNEJ strony z indeksu w kolejnosci, zdejmujac zakladke:
 * indekser dokleja ogon poprzedniego fragmentu na poczatek nastepnego
 * (`${ogon} ${tresc}`), wiec bez tego tekst przy granicy bylby podwojny.
 */
export function sklejFragmentyStrony(fragmenty: string[]): string {
    let out = "";
    for (const f of fragmenty) {
        if (!f) continue;
        if (!out) {
            out = f;
            continue;
        }
        let ciecie = 0;
        for (let k = Math.min(out.length, f.length - 1, MAX_ZAKLADKA); k > 0; k--) {
            if (f.startsWith(`${out.slice(-k)} `)) {
                ciecie = k + 1;
                break;
            }
        }
        out = `${out} ${f.slice(ciecie)}`;
    }
    return out;
}

function listaStron(n: number[]): string {
    return n.join(", ");
}

/**
 * Uzupelnia strony bez warstwy tekstu tekstem z OCR zapisanym przy wgraniu.
 * Zwraca NOWA ekstrakcje (tekst + pageOffsets przeliczone, zakladki bez zmian)
 * albo te sama, gdy wszystkie strony maja tekst. Nie rzuca: blad odczytu
 * indeksu = strony traktowane jak bez OCR (jawnie, w naglowku).
 */
export async function uzupelnijStronyZOcr(
    ext: PdfExtraction,
    documentId: string | undefined,
    db: ReturnType<typeof createServerSupabase> | undefined,
): Promise<PdfExtraction> {
    if (!ext.pageCount) return ext;
    const strony = pdfPageTexts(ext);
    const ponizejProgu = strony
        .map((t, i) => (pageHasText(t) ? 0 : i + 1))
        .filter((n) => n > 0);
    if (ponizejProgu.length === 0) return ext;

    const zOcr = new Map<number, string>();
    if (documentId && db) {
        try {
            const { data } = await db
                .from("doc_chunks")
                .select("content, page_no, chunk_index")
                .eq("document_id", documentId)
                .order("chunk_index", { ascending: true });
            const poStronach = new Map<number, string[]>();
            for (const r of (data ?? []) as { content?: string; page_no?: number | null }[]) {
                if (typeof r.page_no !== "number") continue;
                const lista = poStronach.get(r.page_no) ?? [];
                lista.push(r.content ?? "");
                poStronach.set(r.page_no, lista);
            }
            for (const [n, f] of poStronach) zOcr.set(n, sklejFragmentyStrony(f).trim());
        } catch {
            /* brak indeksu = brak OCR; mowimy to modelowi w naglowku nizej */
        }
    }

    const odczytane: number[] = [];
    const brakujace: number[] = [];
    const nowe = strony.map((oryginal, i) => {
        const n = i + 1;
        if (!ponizejProgu.includes(n)) return oryginal;
        const ocr = zOcr.get(n) ?? "";
        if (meaningfulChars(ocr) > meaningfulChars(oryginal)) {
            odczytane.push(n);
            return ocr;
        }
        // Strona z odrobina tekstu (np. sam podpis) zostaje przy swoim tekscie,
        // bez komunikatu; "nie masz tej strony" tylko dla stron naprawde pustych.
        if (!oryginal.trim()) brakujace.push(n);
        return oryginal;
    });
    if (odczytane.length === 0 && brakujace.length === 0) return ext;

    const uwagi: string[] = [];
    if (odczytane.length > 0) {
        uwagi.push(
            `[PATRON: strony ${listaStron(odczytane)} nie maja warstwy tekstu (skan) - ` +
                "ich tekst pochodzi z rozpoznania OCR przy wgraniu; przy cytowaniu zaznacz, " +
                "ze to odczyt maszynowy do sprawdzenia z oryginalem.]",
        );
    }
    if (brakujace.length > 0) {
        uwagi.push(
            `[PATRON: strony ${listaStron(brakujace)} nie maja warstwy tekstu (skan) i sa bez rozpoznania OCR - ` +
                "tresci tych stron NIE masz. Nie wnioskuj o niej; powiedz uzytkownikowi, " +
                "ze te strony trzeba przeczytac w oryginale albo wgrac ponownie z wlaczonym OCR.]",
        );
    }
    const { text, pageOffsets } = rebuildPdfText(nowe, `${uwagi.join("\n")}\n\n`);
    return { ...ext, text, pageOffsets };
}
