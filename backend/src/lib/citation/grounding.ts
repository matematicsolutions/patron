// ADR-0005: Mechaniczna weryfikacja cytatow (citation grounding).
//
// Warstwa DETERMINISTYCZNA (zero LLM, zero kosztu, offline) sprawdzajaca PRZED
// zwrotem odpowiedzi, czy kazdy cytat z bloku <CITATIONS> faktycznie wystepuje
// w tekscie zrodlowym. Wzorzec architektoniczny: AnttiHero/lavern (Apache 2.0,
// preflight mechanical verifier) - implementacja MateMatic od zera, polonizacja
// zrodel (dokumenty klienta / SAOS / ISAP / EUR-Lex przez wstrzykiwany resolver).
//
// Algorytm walidowany na eval harness (LEDGAR/lex_glue, 351 przypadkow) - patrz
// Projects/legal-eval-harness/. Logika string-match przeniesiona z wewnetrznego
// skilla citation-grounding-pl (kod MateMatic; w powloce Patrona dziedziczy AGPL-3.0).

import type { ParsedCitation } from "../chat/types";

// Znaki, ktore polski PDF wstawia naprawde. Ten sam zestaw co w skillach
// (citation-grounding-pl, doc-intel-contract-pl) - jedna tablica prawdy.
const QUOTE_CHAR = /^[„“”‟«»‹›‘’‚‛`´']$/;
const DASH_CHAR = /^[‐‑‒–—―−⁃－]$/;
// Kreski, ktore na koncu wiersza znacza przeniesienie wyrazu (miekki dywiz wliczony).
const HYPHENS = new Set([
    "-", "­", "‐", "‑", "‒", "–", "—", "―", "−", "⁃", "－",
]);
// Niewidzialne w PDF, obecne w warstwie tekstowej: miekki dywiz, zerowa szerokosc, BOM, word joiner.
const DROP = new Set(["­", "​", "‌", "‍", "﻿", "⁠"]);
const COMBINING = /\p{M}/u;

/** Status mechaniczny pojedynczego cytatu (lustro skilla citation-grounding-pl). */
export type GroundingStatus =
    | "ZWERYFIKOWANY" // cytat wystepuje doslownie w zrodle
    | "ZMODYFIKOWANY" // drobne roznice (interpunkcja / uciecie) - prawnik sprawdza
    | "NIEZWERYFIKOWANY" // brak trafienia - potencjalna halucynacja
    | "BRAK_ZRODLA"; // nie dostarczono tekstu zrodlowego dla doc_id

/** Decyzja UI/audit wg ADR-0005 wariant C (3-stopniowy signal). */
export type GroundingDecision = "verified" | "unverified" | "blocked";

export type GroundingResult = {
    ref: number;
    doc_id: string;
    status: GroundingStatus;
    decision: GroundingDecision;
    /** Najgorszy stosunek edit-distance/dlugosc po segmentach (0 = idealne). */
    worstRatio: number;
    /** Offset pierwszego segmentu w znormalizowanym zrodle (-1 gdy brak). */
    offset: number;
    note?: string;
};

export type GroundingReport = {
    summary: {
        total: number;
        zweryfikowane: number;
        zmodyfikowane: number;
        niezweryfikowane: number;
        brak_zrodla: number;
    };
    /** True gdy ktorykolwiek cytat jest NIEZWERYFIKOWANY lub BRAK_ZRODLA. */
    blokada: boolean;
    results: GroundingResult[];
};

/**
 * Resolver tekstu zrodlowego dla danego identyfikatora dokumentu/orzeczenia.
 * Pozwala obsluzyc 3 poziomy ADR-0005 jednym mechanizmem:
 *  - dokumenty klienta: lookup w DocStore / parsed index (offline, Desktop)
 *  - orzeczenia: mcp-saos fetchOrzeczeniePelne(sygnatura)
 *  - przepisy: mcp-isap / eu-sparql fetchArtykul(eli)
 * Zwraca null gdy zrodla nie da sie pobrac (brak w bazie, API down).
 */
export type SourceResolver = (doc_id: string) => string | null;

/** Prog stosunku edit-distance ponizej ktorego cytat to ZMODYFIKOWANY (nie halucynacja). */
export const MODIFIED_RATIO_THRESHOLD = 0.15;

/**
 * Trzy odczyty dywizu na lamaniu linii. Bez slownika nie da sie rozstrzygnac,
 * ktory jest prawdziwy, wiec dopasowanie dokladne probuje wszystkich po kolei
 * (sam "join" odrzucal PRAWDZIWY cytat z lacznikiem na koncu wiersza - falszywy
 * czerwony na nazwisku dwuczlonowym):
 *   join        "postano-\nwienie"  -> "postanowienie"    (przeniesienie wyrazu; domyslny)
 *   keep        "bialo-\nczerwona"  -> "bialo-czerwona"   (wyraz zlozony, nazwisko dwuczlonowe)
 *   keep_space  "dwu-\ni trzyletni" -> "dwu- i trzyletni" (lacznik zawieszony)
 */
export const HYPHEN_BREAK_MODES = ["join", "keep", "keep_space"] as const;
export type HyphenBreak = (typeof HYPHEN_BREAK_MODES)[number];

/** Pozycja pierwszego segmentu, gdy WSZYSTKIE segmenty stoja w zrodle w kolejnosci; inaczej -1. */
export function exactOffset(src: string, segments: string[]): number {
    let cursor = 0;
    let first = -1;
    for (const seg of segments) {
        const idx = src.indexOf(seg, cursor);
        if (idx === -1) return -1;
        if (first === -1) first = idx;
        cursor = idx + seg.length;
    }
    return first;
}

/**
 * Dopasowanie dokladne przy KAZDYM odczycie dywizu na lamaniu linii. Zwraca
 * pozycje w zrodle znormalizowanym tym odczytem, ktory trafil, albo -1.
 * Odczyty alternatywne sluza wylacznie trafieniu dokladnemu - nie luzuja
 * progu dopasowania przyblizonego.
 */
export function exactOffsetAnyHyphenReading(
    sourceText: string,
    segments: string[],
): { offset: number; mode: HyphenBreak } | null {
    for (const mode of HYPHEN_BREAK_MODES) {
        const offset = exactOffset(normalize(sourceText, mode), segments);
        if (offset !== -1) return { offset, mode };
    }
    return null;
}

function mapChar(ch: string): string {
    if (DROP.has(ch)) return "";
    if (QUOTE_CHAR.test(ch)) return '"';
    if (DASH_CHAR.test(ch)) return "-";
    if (ch === "…") return "...";
    if (ch === "ß" || ch === "ẞ") return "ss";
    return ch;
}

/**
 * Normalizacja tekstu do porownania cytatu ze zrodlem. Kontrakt: tablica prawdy
 * `normalizacja.cases.json` (ta sama, ktora realizuja `evidence.py` i
 * `ground-citations.mjs` w skillach) - test konformancji obok.
 *
 * Do 2026-11-27 ta funkcja znala dwa rodzaje kresek i nic wiecej: zdawala 19 z 38
 * przypadkow tablicy. Cytat prawdziwy, ale wziety ze zrodla z miekkim dywizem
 * (justowany PDF), dywizem nielamliwym w sygnaturze, znakiem zerowej szerokosci
 * albo zapisanego w NFD, dostawal ZMODYFIKOWANY zamiast ZWERYFIKOWANY.
 */
export function normalize(
    s: string | null | undefined,
    hyphenBreak: HyphenBreak = "join",
): string {
    if (s == null) return "";
    const text = String(s);
    const n = text.length;
    let out = "";
    let pendingSpace = false;
    let i = 0;
    while (i < n) {
        // 1) grupa: punkt kodowy + nastepujace znaki laczace -> NFC (wejscie w NFD)
        let j = i + ((text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1);
        while (j < n && COMBINING.test(String.fromCodePoint(text.codePointAt(j) ?? 0))) {
            j += (text.codePointAt(j) ?? 0) > 0xffff ? 2 : 1;
        }
        const group = text.slice(i, j).normalize("NFC");

        // 2) kreska + (spacje/taby) + lamanie linii: odczyt wg `hyphenBreak`.
        //    Miekki dywiz U+00AD znaczy WYLACZNIE przeniesienie - laczony w kazdym trybie.
        if (group.length === 1 && HYPHENS.has(group)) {
            let k = j;
            while (k < n && (text[k] === " " || text[k] === "\t")) k++;
            if (k < n && (text[k] === "\r" || text[k] === "\n")) {
                while (k < n && /[\r\n \t]/.test(text[k])) k++;
                if (hyphenBreak === "join" || group === "­") {
                    pendingSpace = false;
                } else {
                    if (pendingSpace && out.length > 0) out += " ";
                    out += "-";
                    pendingSpace = hyphenBreak === "keep_space";
                }
                i = k;
                continue;
            }
        }

        let piece = "";
        for (const ch of group) piece += mapChar(ch);
        if (piece === "") {
            i = j;
            continue;
        }
        // 3) biale znaki (\s obejmuje NBSP): jedna spacja, wiodace i koncowe pomijamy
        if (/^\s+$/.test(piece)) {
            pendingSpace = out.length > 0;
            i = j;
            continue;
        }
        if (pendingSpace) {
            out += " ";
            pendingSpace = false;
        }
        out += piece.toLowerCase();
        i = j;
    }
    return out;
}

// Cytat moze zawierac luki [...] lub ... oznaczajace pominiety fragment.
function splitGaps(normQuote: string): string[] {
    return normQuote
        .split(/\s*(?:\[\s*\.\.\.\s*\]|\.\.\.)\s*/)
        .map((seg) => seg.trim())
        .filter((seg) => seg.length > 0);
}

// Levenshtein na krotkich stringach - tylko do oceny ZMODYFIKOWANY.
function editDistance(a: string, b: string): number {
    const m = a.length;
    const n = b.length;
    if (Math.abs(m - n) > 40) return Math.max(m, n);
    const dp: number[] = Array.from({ length: m + 1 }, (_, i) => i);
    for (let j = 1; j <= n; j++) {
        let prev = dp[0];
        dp[0] = j;
        for (let i = 1; i <= m; i++) {
            const tmp = dp[i];
            dp[i] = Math.min(
                dp[i] + 1,
                dp[i - 1] + 1,
                prev + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
            prev = tmp;
        }
    }
    return dp[m];
}

// Najlepsze przyblizone dopasowanie segmentu w zrodle (przesuwane okno).
function bestApprox(
    segment: string,
    source: string,
): { dist: number; at: number } {
    const L = segment.length;
    if (L === 0 || source.length < L) return { dist: L, at: -1 };
    let best = { dist: Infinity, at: -1 };
    const step = L > 200 ? 5 : 1;
    for (let i = 0; i + L <= source.length; i += step) {
        const window = source.slice(i, i + L);
        const d = editDistance(segment, window);
        if (d < best.dist) best = { dist: d, at: i };
        if (d === 0) break;
    }
    return best;
}

function decisionFor(status: GroundingStatus): GroundingDecision {
    switch (status) {
        case "ZWERYFIKOWANY":
            return "verified";
        case "ZMODYFIKOWANY":
            return "unverified";
        case "NIEZWERYFIKOWANY":
        case "BRAK_ZRODLA":
            return "blocked";
    }
}

/** Weryfikuje pojedynczy cytat wzgledem dostarczonego tekstu zrodlowego. */
export function verifyOne(
    citation: ParsedCitation,
    sourceText: string | null,
): GroundingResult {
    const base = { ref: citation.ref, doc_id: citation.doc_id };
    if (sourceText == null || normalize(sourceText).length === 0) {
        return {
            ...base,
            status: "BRAK_ZRODLA",
            decision: "blocked",
            worstRatio: 1,
            offset: -1,
            note: "nie dostarczono tekstu zrodlowego",
        };
    }
    const src = normalize(sourceText);
    const segments = splitGaps(normalize(citation.quote));
    if (segments.length === 0) {
        return {
            ...base,
            status: "BRAK_ZRODLA",
            decision: "blocked",
            worstRatio: 1,
            offset: -1,
            note: "pusty cytat",
        };
    }

    // 1) proba dokladna - wszystkie segmenty w kolejnosci, przy kazdym odczycie
    //    dywizu na lamaniu linii (join pierwszy = dotychczasowe zachowanie)
    const exact = exactOffsetAnyHyphenReading(sourceText, segments);
    if (exact) {
        return {
            ...base,
            status: "ZWERYFIKOWANY",
            decision: "verified",
            worstRatio: 0,
            offset: exact.offset,
        };
    }

    // 2) proba przyblizona - sygnal ZMODYFIKOWANY vs NIEZWERYFIKOWANY
    let worstRatio = 0;
    let firstApproxOffset = -1;
    for (const seg of segments) {
        const { dist, at } = bestApprox(seg, src);
        const ratio = seg.length > 0 ? dist / seg.length : 1;
        worstRatio = Math.max(worstRatio, ratio);
        if (firstApproxOffset === -1) firstApproxOffset = at;
    }
    const status: GroundingStatus =
        worstRatio <= MODIFIED_RATIO_THRESHOLD
            ? "ZMODYFIKOWANY"
            : "NIEZWERYFIKOWANY";
    return {
        ...base,
        status,
        decision: decisionFor(status),
        worstRatio,
        offset: firstApproxOffset,
        note:
            status === "ZMODYFIKOWANY"
                ? "drobne roznice (interpunkcja/uciecie)"
                : "brak trafienia - potencjalna halucynacja",
    };
}

/**
 * Weryfikuje wszystkie cytaty z odpowiedzi LLM wzgledem zrodel dostarczanych
 * przez resolver. Deterministyczne, bez wywolan LLM. Zwraca raport z decyzja
 * blokady (>=1 cytat NIEZWERYFIKOWANY lub BRAK_ZRODLA) zgodnie z ADR-0005.
 */
export function verifyCitations(
    citations: ParsedCitation[],
    resolveSource: SourceResolver,
): GroundingReport {
    const results = citations.map((c) => verifyOne(c, resolveSource(c.doc_id)));
    const summary = {
        total: results.length,
        zweryfikowane: results.filter((r) => r.status === "ZWERYFIKOWANY").length,
        zmodyfikowane: results.filter((r) => r.status === "ZMODYFIKOWANY").length,
        niezweryfikowane: results.filter((r) => r.status === "NIEZWERYFIKOWANY")
            .length,
        brak_zrodla: results.filter((r) => r.status === "BRAK_ZRODLA").length,
    };
    const blokada = summary.niezweryfikowane > 0 || summary.brak_zrodla > 0;
    return { summary, blokada, results };
}
