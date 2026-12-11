// Narzedzie agenta "spis tresci -> strony" - czysty rdzen (zero I/O, zero LLM).
//
// Dlugie akta, umowy i sprawozdania agent czytal dotad oknami znakow
// (get_document_text) albo wyszukiwaniem tekstu (find_in_document), bez mapy
// dokumentu. Spis tresci z zakladek PDF (structure-tree.ts) daje mape: agent
// czyta spis, wybiera sekcje i czyta TYLKO jej strony.
//
// Wzorzec: VectifyAI/PageIndex (MIT) - "najpierw struktura, potem strony" i
// budzet odpowiedzi narzedzia. Idea, nie kod; patrz THIRD_PARTY_INSPIRATIONS.md.
//
// Semantyka end_page: koniec sekcji = strona, na ktorej zaczyna sie nastepna
// sekcja (WLACZNIE). Zakladka nie mowi, czy naglowek otwiera strone, wiec strona
// dzielona nalezy do obu sekcji - agent czyta o strone za duzo, nigdy za malo.

import type { StructureTreeNode } from "../structure-tree";
import { validateStructureTree } from "../structure-tree";

export const DEFAULT_OUTLINE_DEPTH = 2;
export const MAX_OUTLINE_DEPTH = 8;
/** Gorny limit dlugosci (znaki JSON) odpowiedzi spisu - jak okno tekstu, spis nie moze zalac kontekstu. */
export const OUTLINE_CHAR_BUDGET = 60_000;
const MAX_ISSUES_SHOWN = 20;

export interface OutlineNodeForAgent {
    node_id: string;
    title: string;
    level: number;
    start_page: number | null;
    end_page: number | null;
    /** Liczba bezposrednich podsekcji - takze gdy pominiete przez max_depth. */
    children_total: number;
    children?: OutlineNodeForAgent[];
}

const NOTE =
    "Page ranges come from the PDF's own bookmarks. end_page is inclusive and may share a page with the next section. " +
    "Read a section with get_document_text(doc_id, start_page, end_page). Expand a section with get_document_outline(doc_id, node_id).";

/** Koniec kazdej sekcji (wg semantyki z naglowka pliku), liczony po kolejnosci dokumentu. */
function computeEnds(tree: StructureTreeNode[], pageCount: number): Map<string, number | null> {
    const porzadek: { node: StructureTreeNode; rozmiar: number }[] = [];
    const odwiedz = (n: StructureTreeNode): number => {
        const idx = porzadek.length;
        porzadek.push({ node: n, rozmiar: 1 });
        let rozmiar = 1;
        for (const c of n.children) rozmiar += odwiedz(c);
        porzadek[idx].rozmiar = rozmiar;
        return rozmiar;
    };
    tree.forEach(odwiedz);

    const konce = new Map<string, number | null>();
    porzadek.forEach(({ node, rozmiar }, i) => {
        const start = node.page_number;
        if (start === null) {
            konce.set(node.id, null);
            return;
        }
        // Pierwsza dalsza sekcja spoza poddrzewa, ktorej strone znamy.
        let nastepna: number | null = null;
        for (let j = i + rozmiar; j < porzadek.length; j++) {
            const p = porzadek[j].node.page_number;
            if (p !== null) {
                nastepna = p;
                break;
            }
        }
        if (nastepna === null) konce.set(node.id, pageCount);
        else if (nastepna < start) konce.set(node.id, null); // zakladki nie po kolei - nie zmyslamy konca
        else konce.set(node.id, nastepna);
    });
    return konce;
}

function znajdz(tree: StructureTreeNode[], id: string): StructureTreeNode | null {
    for (const n of tree) {
        if (n.id === id) return n;
        const w = znajdz(n.children, id);
        if (w) return w;
    }
    return null;
}

function dlaAgenta(
    n: StructureTreeNode,
    konce: Map<string, number | null>,
    glebokosc: number,
): OutlineNodeForAgent {
    const out: OutlineNodeForAgent = {
        node_id: n.id,
        title: n.title,
        level: n.level,
        start_page: n.page_number,
        end_page: konce.get(n.id) ?? null,
        children_total: n.children.length,
    };
    if (glebokosc > 1 && n.children.length) {
        out.children = n.children.map((c) => dlaAgenta(c, konce, glebokosc - 1));
    }
    return out;
}

/**
 * Spis tresci dla agenta. Odpowiedz zawsze miesci sie w OUTLINE_CHAR_BUDGET:
 * najpierw zmniejszamy glebokosc, potem JAWNIE przycinamy liste sekcji
 * (`truncated`, `nodes_shown` < `nodes_total`) - nigdy po cichu.
 */
export function outlineForAgent(
    tree: StructureTreeNode[] | null,
    pageCount: number | null,
    opts: { maxDepth?: number; nodeId?: string },
): Record<string, unknown> {
    if (!tree?.length || !pageCount) {
        return {
            available: false,
            page_count: pageCount ?? null,
            reason:
                "No table of contents is available for this document (no PDF bookmarks, or 5 pages or fewer). " +
                "Use find_in_document for targeted lookups or get_document_text to read it.",
        };
    }
    if (tree.every((n) => n.id.startsWith("page-"))) {
        return {
            available: false,
            page_count: pageCount,
            reason:
                "This PDF has no bookmarks (no embedded table of contents), so there is no outline. " +
                "Use find_in_document for targeted lookups, or get_document_text with start_page/end_page to read a page range.",
        };
    }

    let korzenie = tree;
    if (opts.nodeId !== undefined) {
        const w = znajdz(tree, opts.nodeId);
        if (!w) {
            return {
                error: `Unknown node_id "${opts.nodeId}". Call get_document_outline without node_id to list the sections and their node_id values.`,
            };
        }
        korzenie = [w];
    }

    const zadana = Math.min(
        MAX_OUTLINE_DEPTH,
        Math.max(1, Math.trunc(Number.isFinite(opts.maxDepth) ? (opts.maxDepth as number) : DEFAULT_OUTLINE_DEPTH)),
    );
    const konce = computeEnds(tree, pageCount);
    const problemy = validateStructureTree(tree, pageCount);
    const baza = {
        available: true,
        source: "pdf_bookmarks",
        page_count: pageCount,
        requested_max_depth: zadana,
        issues: problemy.slice(0, MAX_ISSUES_SHOWN),
        issues_total: problemy.length,
        note: NOTE,
    };

    const zloz = (glebokosc: number, ile: number) => {
        const wezly = korzenie.slice(0, ile).map((n) => dlaAgenta(n, konce, glebokosc));
        const truncated = ile < korzenie.length;
        return {
            ...baza,
            max_depth: glebokosc,
            truncated,
            nodes_shown: wezly.length,
            nodes_total: korzenie.length,
            // hint jest CZESCIA mierzonej odpowiedzi - doklejony po pomiarze lamal budzet
            ...(truncated
                ? {
                      hint: "Outline truncated to fit the response limit. Expand a shown section with node_id, or use find_in_document to locate later sections.",
                  }
                : {}),
            nodes: wezly,
        };
    };

    for (let g = zadana; g >= 1; g--) {
        const kandydat = zloz(g, korzenie.length);
        if (JSON.stringify(kandydat).length <= OUTLINE_CHAR_BUDGET) return kandydat;
    }
    // Glebokosc 1 nadal za duza: przycinamy liste sekcji (wyszukiwanie binarne).
    let lo = 0;
    let hi = korzenie.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (JSON.stringify(zloz(1, mid)).length <= OUTLINE_CHAR_BUDGET) lo = mid;
        else hi = mid - 1;
    }
    return zloz(1, lo);
}

/**
 * Wycinek tekstu dokumentu dla zakresu stron, razem ze znacznikami `[Page N]`
 * (umowa cytowania strony). Granice stron podaje ekstrakcja (`pageOffsets` z
 * extractPdfDocument) - NIE parsujemy znacznikow z tekstu, bo tekst strony moglby
 * zawierac napis udajacy znacznik i przesunac numeracje. Zakres spoza dokumentu =
 * blad, nie pusty tekst; end_page za koncem jest JAWNIE przycinany (`clamped`).
 */
export function pagesSlice(
    text: string,
    pageOffsets: number[] | undefined,
    startPage: number | undefined,
    endPage?: number,
):
    | { text: string; start_page: number; end_page: number; page_count: number; clamped: boolean }
    | { error: string } {
    if (!pageOffsets?.length) {
        return {
            error: "start_page/end_page work only for PDF documents. Use char_offset/max_chars instead.",
        };
    }
    if (startPage === undefined) {
        return { error: "start_page is required when end_page is given." };
    }
    const ile = pageOffsets.length;
    if (!Number.isInteger(startPage) || startPage < 1 || startPage > ile) {
        return { error: `start_page ${startPage} is outside the document (pages 1-${ile}).` };
    }
    const koniec = endPage === undefined ? startPage : endPage;
    if (!Number.isInteger(koniec) || koniec < startPage) {
        return { error: `end_page ${koniec} must be an integer not smaller than start_page ${startPage}.` };
    }
    const clamped = koniec > ile;
    const end = clamped ? ile : koniec;
    const wycinek = text
        .slice(pageOffsets[startPage - 1], end < ile ? pageOffsets[end] : text.length)
        .trimEnd();
    return { text: wycinek, start_page: startPage, end_page: end, page_count: ile, clamped };
}
