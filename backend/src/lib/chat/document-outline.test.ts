// Czysty rdzen narzedzia agenta "spis tresci -> strony": spis z zakresami stron
// i wycinek tekstu po znacznikach [Page N]. Zero I/O.
//
// Semantyka end_page (udokumentowana w opisie narzedzia): koniec sekcji to
// strona, na ktorej zaczyna sie NASTEPNA sekcja (wlacznie) - zakladka nie mowi,
// czy naglowek otwiera strone, wiec dzielona strona nalezy do obu. Agent czyta
// o strone za duzo, nigdy o strone za malo.

import { describe, expect, it } from "vitest";

import type { StructureTreeNode } from "../structure-tree";
import { OUTLINE_CHAR_BUDGET, outlineForAgent, pagesSlice } from "./document-outline";

const n = (
    id: string,
    title: string,
    page: number | null,
    children: StructureTreeNode[] = [],
    level = 1,
): StructureTreeNode => ({ id, title, level, page_number: page, children });

type AgentNode = {
    node_id: string;
    title: string;
    level: number;
    start_page: number | null;
    end_page: number | null;
    children_total: number;
    children?: AgentNode[];
};

const KC: StructureTreeNode[] = [
    n("h1-0", "KSIEGA PIERWSZA", 1, [n("h2-0.0", "Art. 1.", 1, [], 2), n("h2-0.1", "Art. 2.", 3, [], 2)]),
    n("h1-1", "KSIEGA DRUGA", 6),
];

describe("outlineForAgent", () => {
    it("zakresy stron: koniec = start nastepnej sekcji (wlacznie), ostatnia do konca dokumentu", () => {
        const out = outlineForAgent(KC, 10, {}) as { available: true; nodes: AgentNode[] };
        expect(out.available).toBe(true);
        const [k1, k2] = out.nodes;
        expect([k1.start_page, k1.end_page, k2.start_page, k2.end_page]).toEqual([1, 6, 6, 10]);
        expect(k1.children?.map((c) => [c.title, c.start_page, c.end_page])).toEqual([
            ["Art. 1.", 1, 3],
            ["Art. 2.", 3, 6],
        ]);
    });

    it("max_depth=1: dzieci pominiete, ale ich liczba podana", () => {
        const out = outlineForAgent(KC, 10, { maxDepth: 1 }) as { nodes: AgentNode[] };
        expect(out.nodes[0].children).toBeUndefined();
        expect(out.nodes[0].children_total).toBe(2);
    });

    it("node_id: zwraca poddrzewo tej sekcji", () => {
        const out = outlineForAgent(KC, 10, { nodeId: "h2-0.1" }) as { nodes: AgentNode[] };
        expect(out.nodes.map((x) => [x.node_id, x.start_page, x.end_page])).toEqual([["h2-0.1", 3, 6]]);
    });

    it("nieznany node_id: blad z podpowiedzia, nie pusty sukces", () => {
        const out = outlineForAgent(KC, 10, { nodeId: "h9-9" }) as { error?: string };
        expect(out.error).toMatch(/h9-9/);
    });

    it("strona nieznana: start i koniec null; zakladka 'cofajaca sie' nie dostaje zmyslonego konca", () => {
        const out = outlineForAgent(
            [n("h1-0", "A", 5), n("h1-1", "B", null), n("h1-2", "C", 2)],
            10,
            {},
        ) as { nodes: AgentNode[]; issues: string[] };
        expect(out.nodes.map((x) => [x.start_page, x.end_page])).toEqual([
            [5, null],
            [null, null],
            [2, 10],
        ]);
        expect(out.issues.length).toBeGreaterThan(0);
    });

    it("brak drzewa: niedostepny z odeslaniem do find_in_document", () => {
        const out = outlineForAgent(null, 40, {}) as { available: false; reason: string };
        expect(out.available).toBe(false);
        expect(out.reason).toMatch(/find_in_document/);
    });

    it("lista stron (PDF bez zakladek) to NIE spis tresci - niedostepny, bez 600 wezlow 'Page N'", () => {
        const lista = Array.from({ length: 40 }, (_, i) => n(`page-${i + 1}`, `Page ${i + 1}`, i + 1));
        const out = outlineForAgent(lista, 40, {}) as { available: false; reason: string };
        expect(out.available).toBe(false);
        expect(out.reason).toMatch(/bookmarks/);
    });

    it("budzet znakow: duzy spis jest przyciety JAWNIE (truncated, shown < total)", () => {
        const duzy = Array.from({ length: 3000 }, (_, i) =>
            n(`h1-${i}`, `Art. ${i + 1}. tytul artykulu o przecietnej dlugosci`, 1 + Math.floor(i / 25)),
        );
        const out = outlineForAgent(duzy, 120, {}) as {
            truncated: boolean;
            nodes_shown: number;
            nodes_total: number;
            nodes: AgentNode[];
        };
        expect(out.truncated).toBe(true);
        expect(out.nodes_shown).toBe(out.nodes.length);
        expect(out.nodes_shown).toBeLessThan(out.nodes_total);
        expect(JSON.stringify(out).length).toBeLessThanOrEqual(OUTLINE_CHAR_BUDGET);
    });

    it("maly spis: truncated false (kontrola, ze przyciecie nie jest zawsze)", () => {
        const out = outlineForAgent(KC, 10, {}) as { truncated: boolean };
        expect(out.truncated).toBe(false);
    });
});

/** Sklada tekst jak extractPdfDocument i zwraca granice stron, ktore ona podaje. */
function jakPdf(strony: string[]): { text: string; offsets: number[] } {
    const parts = strony.map((s, i) => `[Page ${i + 1}]\n${s}`);
    const offsets: number[] = [];
    let poz = 0;
    for (const p of parts) {
        offsets.push(poz);
        poz += p.length + 2;
    }
    return { text: parts.join("\n\n"), offsets };
}

describe("pagesSlice", () => {
    const { text: tekst, offsets } = jakPdf(["strona jeden", "strona dwa", "strona trzy"]);

    it("wycina zakres stron razem ze znacznikami (do cytowania strony)", () => {
        const r = pagesSlice(tekst, offsets, 2, 3);
        expect(r).toMatchObject({ start_page: 2, end_page: 3, page_count: 3, clamped: false });
        expect((r as { text: string }).text).toBe("[Page 2]\nstrona dwa\n\n[Page 3]\nstrona trzy");
    });

    it("end_page domyslnie = start_page", () => {
        expect((pagesSlice(tekst, offsets, 1) as { text: string }).text).toBe("[Page 1]\nstrona jeden");
    });

    it("end_page za koncem: przyciety JAWNIE do ostatniej strony", () => {
        expect(pagesSlice(tekst, offsets, 3, 9)).toMatchObject({ end_page: 3, clamped: true });
    });

    it("start_page za koncem, end < start, zero: blad, nie pusty tekst", () => {
        expect(pagesSlice(tekst, offsets, 4)).toHaveProperty("error");
        expect(pagesSlice(tekst, offsets, 3, 2)).toHaveProperty("error");
        expect(pagesSlice(tekst, offsets, 0)).toHaveProperty("error");
    });

    it("end_page bez start_page: blad", () => {
        expect((pagesSlice(tekst, offsets, undefined, 2) as { error: string }).error).toMatch(/start_page/);
    });

    it("bez granic stron (dokument nie-PDF): blad z wyjasnieniem", () => {
        expect((pagesSlice("zwykly tekst umowy", undefined, 1) as { error: string }).error).toMatch(/PDF/);
    });

    it("tekst strony udajacy znacznik (takze po pustej linii) niczego nie przesuwa", () => {
        const podstep = jakPdf(["zob.\n\n[Page 2]\nfalszywa dwojka", "prawdziwa dwojka", "trojka"]);
        expect((pagesSlice(podstep.text, podstep.offsets, 2) as { text: string }).text).toBe(
            "[Page 2]\nprawdziwa dwojka",
        );
        expect((pagesSlice(podstep.text, podstep.offsets, 1) as { text: string }).text).toContain(
            "falszywa dwojka",
        );
    });
});
