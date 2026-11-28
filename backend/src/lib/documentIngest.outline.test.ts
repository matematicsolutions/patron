// Drzewo struktury z zakladek PDF: hierarchia i numery stron.
//
// Przed ta zmiana `buildStructureTree` splaszczal zakladki do jednego poziomu,
// gubil podrozdzialy (`children: []`) i nie podawal stron (`page_number: null`),
// choc pdf.js zna cel kazdej zakladki. Pomiar 2026-11-28 na publicznym tekscie
// jednolitym Kodeksu cywilnego: 2574 zakladki w 4 poziomach (Ksiega / Tytul /
// Dzial / Artykul), kazda ze strona - do drzewa trafialy bez stron i bez poziomow.
//
// Ten plik NIE mockuje pdfjs: PDF jest skladany w tescie bajt po bajcie, zeby
// sprawdzic prawdziwe rozwiazywanie celow (jawna tablica, cel nazwany, cel,
// ktorego nie ma) i dekodowanie polskiego tytulu.

import { describe, expect, it } from "vitest";

import {
  extractPdfDocument,
  OUTLINE_TRUNCATED_TITLE,
  resolveOutline,
  type OutlineSource,
  type PdfjsOutlineRaw,
  type PdfOutlineItem,
} from "./chat/pdf";
import { buildStructureTree, validateStructureTree } from "./documentIngest";

type Node = {
  id: string;
  title: string;
  level: number;
  page_number: number | null;
  children: Node[];
};

/** Sklada poprawny PDF z obiektow (numer -> tresc), liczac tabele xref. */
function skladajPdf(obiekty: Record<number, string>, root: number): Buffer {
  const numery = Object.keys(obiekty).map(Number).sort((a, b) => a - b);
  const max = numery[numery.length - 1];
  let out = "%PDF-1.7\n";
  const offsety: number[] = [];
  for (const n of numery) {
    offsety[n] = Buffer.byteLength(out, "latin1");
    out += `${n} 0 obj\n${obiekty[n]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= max; n++) {
    out +=
      offsety[n] === undefined
        ? "0000000000 65535 f \n"
        : `${String(offsety[n]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${max + 1} /Root ${root} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Tytul PDF w UTF-16BE z BOM - tak zapisuje polskie znaki kazdy edytor. */
function utf16(tekst: string): string {
  const hex = Buffer.from(tekst, "utf16le")
    .swap16()
    .toString("hex")
    .toUpperCase();
  return `<FEFF${hex}>`;
}

/**
 * 7 stron (obiekty 10-16). Zakladki:
 *   I. Wstep -> strona 1 (cel jawny)
 *     1. Podrozdzial -> strona 3 (cel jawny, XYZ)
 *   II. Rozwazania (polskie znaki) -> strona 6 (cel NAZWANY przez /Dests)
 *   III. Zly cel -> nazwa, ktorej nie ma w dokumencie -> strona nieznana
 */
function pdfZZakladkami(): Buffer {
  const strony = [10, 11, 12, 13, 14, 15, 16];
  const obiekty: Record<number, string> = {
    1: "<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R /Dests << /rozdz2 [15 0 R /Fit] >> >>",
    2: `<< /Type /Pages /Kids [${strony.map((s) => `${s} 0 R`).join(" ")}] /Count 7 >>`,
    3: "<< /Type /Outlines /First 4 0 R /Last 7 0 R /Count 4 >>",
    4: "<< /Title (I. Wstep) /Parent 3 0 R /Next 6 0 R /First 5 0 R /Last 5 0 R /Count 1 /Dest [10 0 R /Fit] >>",
    5: "<< /Title (1. Podrozdzial) /Parent 4 0 R /Dest [12 0 R /XYZ 0 700 0] >>",
    6: `<< /Title ${utf16("II. Rozważania sądu")} /Parent 3 0 R /Prev 4 0 R /Next 7 0 R /Dest /rozdz2 >>`,
    7: "<< /Title (III. Zly cel) /Parent 3 0 R /Prev 6 0 R /Dest /brak >>",
  };
  for (const s of strony) {
    obiekty[s] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>";
  }
  return skladajPdf(obiekty, 1);
}

describe("zakladki PDF przez prawdziwy pdf.js", () => {
  it("rozwiazuje cel jawny, cel nazwany i polski tytul; cel nieistniejacy daje strone nieznana", async () => {
    const buf = pdfZZakladkami();
    const pdf = await extractPdfDocument(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    );
    expect(pdf.pageCount).toBe(7);

    const tree = buildStructureTree("pdf", pdf, "") as Node[];
    expect(tree.map((n) => [n.title, n.level, n.page_number])).toEqual([
      ["I. Wstep", 1, 1],
      ["II. Rozważania sądu", 1, 6],
      ["III. Zly cel", 1, null],
    ]);
    expect(tree[0].children.map((n) => [n.title, n.level, n.page_number])).toEqual([
      ["1. Podrozdzial", 2, 3],
    ]);
    expect(validateStructureTree(tree, 7)).toEqual([]);
  }, 30_000);
});

describe("extractPdfDocument nie niszczy bufora wolajacego", () => {
  it("po ekstrakcji bufor jest caly i da sie go dalej czytac (straznik input-security)", async () => {
    const buf = pdfZZakladkami();
    const raw = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    const przed = raw.byteLength;
    const pdf = await extractPdfDocument(raw);
    expect(pdf.pageCount).toBe(7);
    expect(raw.byteLength).toBe(przed);
    expect(() => new Uint8Array(raw)).not.toThrow();
  }, 30_000);
});

describe("resolveOutline - galezie celu i limity (atrapa zrodla)", () => {
  // Referencja strony jak w pdf.js: obiekt {num, gen}; strona = num - 100.
  const ref = (strona: number) => ({ num: 100 + strona, gen: 0 });
  const zrodlo = (opcje: { rzucaNa?: number } = {}) => {
    const wywolania: number[] = [];
    const src: OutlineSource = {
      numPages: 10,
      getDestination: async () => null,
      getPageIndex: async (r: unknown) => {
        const num = (r as { num: number }).num;
        wywolania.push(num);
        if (num === opcje.rzucaNa) throw new Error("uszkodzony xref");
        return num - 100 - 1;
      },
    };
    return { src, wywolania };
  };

  it("liczba w tablicy celu to 0-indeksowana strona; poza dokumentem albo ulamek = null", async () => {
    const { src } = zrodlo();
    const out = await resolveOutline(src, [
      { title: "a", dest: [0, { name: "Fit" }] },
      { title: "b", dest: [9] },
      { title: "c", dest: [10] },
      { title: "d", dest: [1.5] },
    ]);
    expect(out.map((p) => p.page)).toEqual([1, 10, null, null]);
  });

  it("dwie zakladki na te sama strone: jedno pytanie getPageIndex, ta sama strona", async () => {
    const { src, wywolania } = zrodlo();
    const out = await resolveOutline(src, [
      { title: "Art. 1.", dest: [ref(4), { name: "XYZ" }] },
      { title: "Art. 2.", dest: [ref(4), { name: "XYZ" }] },
      { title: "Art. 3.", dest: [ref(5), { name: "XYZ" }] },
    ]);
    expect(out.map((p) => p.page)).toEqual([4, 4, 5]);
    expect(wywolania).toEqual([104, 105]);
  });

  it("wyjatek getPageIndex zabiera strone tylko tej zakladce, reszta przezywa", async () => {
    const { src } = zrodlo({ rzucaNa: 103 });
    const out = await resolveOutline(src, [
      { title: "zla", dest: [ref(3)] },
      { title: "dobra", dest: [ref(6)] },
    ]);
    expect(out.map((p) => [p.title, p.page])).toEqual([
      ["zla", null],
      ["dobra", 6],
    ]);
  });

  it("limit pozycji: widoczny wezel-znacznik na koncu, nie cisza", async () => {
    const { src } = zrodlo();
    const raw: PdfjsOutlineRaw[] = Array.from({ length: 5 }, (_, i) => ({
      title: `Art. ${i + 1}.`,
      dest: [ref(1)],
    }));
    const out = await resolveOutline(src, raw, { maxItems: 3, maxDepth: 8 });
    expect(out.map((p) => p.title)).toEqual([
      "Art. 1.",
      "Art. 2.",
      "Art. 3.",
      OUTLINE_TRUNCATED_TITLE,
    ]);
    expect(out[3].page).toBeNull();
  });

  it("limit glebokosci: glebsze poziomy uciete, znacznik obecny", async () => {
    const { src } = zrodlo();
    const raw: PdfjsOutlineRaw[] = [
      { title: "L1", dest: [ref(1)], items: [{ title: "L2", dest: [ref(1)], items: [{ title: "L3" }] }] },
    ];
    const out = await resolveOutline(src, raw, { maxItems: 100, maxDepth: 2 });
    expect(out[0].items?.[0].title).toBe("L2");
    expect(out[0].items?.[0].items).toEqual([]);
    expect(out[out.length - 1].title).toBe(OUTLINE_TRUNCATED_TITLE);
  });

  it("w granicach limitow: zadnego znacznika (kontrola, ze nie dopisuje go zawsze)", async () => {
    const { src } = zrodlo();
    const out = await resolveOutline(src, [{ title: "A", dest: [ref(2)] }], { maxItems: 1, maxDepth: 1 });
    expect(out.map((p) => p.title)).toEqual(["A"]);
  });
});

describe("buildStructureTree z zakladek (czysta funkcja)", () => {
  const outline: PdfOutlineItem[] = [
    {
      title: "KSIEGA PIERWSZA",
      page: 1,
      items: [
        { title: "Art. 1.", page: 1 },
        { title: "Art. 2.", page: 2, items: [{ title: "§ 1.", page: 2 }] },
      ],
    },
    { title: "KSIEGA DRUGA", page: 9 },
  ];

  it("zachowuje hierarchie, poziomy i strony", () => {
    const tree = buildStructureTree("pdf", { text: "x", pageCount: 12, outline }, "") as Node[];
    expect(tree.map((n) => [n.id, n.level, n.page_number])).toEqual([
      ["h1-0", 1, 1],
      ["h1-1", 1, 9],
    ]);
    const art2 = tree[0].children[1];
    expect([art2.id, art2.level, art2.page_number]).toEqual(["h2-0.1", 2, 2]);
    expect(art2.children.map((n) => [n.id, n.title, n.level])).toEqual([["h3-0.1.0", "§ 1.", 3]]);
  });

  it("strona spoza dokumentu albo nie-calkowita staje sie nieznana (null), nigdy zla liczba", () => {
    const tree = buildStructureTree(
      "pdf",
      {
        text: "x",
        pageCount: 10,
        outline: [
          { title: "Za koncem", page: 11 },
          { title: "Zero", page: 0 },
          { title: "Ulamek", page: 2.5 },
          { title: "Bez celu" },
        ],
      },
      "",
    ) as Node[];
    expect(tree.map((n) => n.page_number)).toEqual([null, null, null, null]);
  });

  it("pusty tytul dostaje etykiete pozycji zamiast pustego wezla", () => {
    const tree = buildStructureTree(
      "pdf",
      { text: "x", pageCount: 10, outline: [{ title: "   ", page: 1 }] },
      "",
    ) as Node[];
    expect(tree[0].title).toBe("Item 1");
  });
});

describe("validateStructureTree", () => {
  const n = (title: string, page: number | null, children: Node[] = [], level = 1): Node => ({
    id: title,
    title,
    level,
    page_number: page,
    children,
  });

  it("poprawne drzewo: zero problemow (kontrola, ze walidator nie krzyczy na wszystko)", () => {
    expect(validateStructureTree([n("A", 1, [n("A1", 2, [], 2)]), n("B", 5)], 10)).toEqual([]);
  });

  it("lapie strone poza dokumentem, zla kolejnosc rodzenstwa i dziecko przed rodzicem", () => {
    const problemy = validateStructureTree(
      [n("A", 4, [n("A1", 2, [], 2)]), n("B", 3), n("C", 99)],
      10,
    );
    expect(problemy).toEqual([
      "[A1] strona 2 przed rodzicem A (strona 4)",
      "[B] strona 3 przed poprzednim rodzenstwem (strona 4)",
      "[C] strona 99 poza dokumentem (1-10)",
    ]);
  });

  it("strona nieznana (null) nie jest bledem kolejnosci", () => {
    expect(validateStructureTree([n("A", 4), n("B", null), n("C", 5)], 10)).toEqual([]);
  });
});
