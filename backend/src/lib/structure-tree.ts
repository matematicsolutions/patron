// Drzewo struktury dokumentu - czyste funkcje (zero I/O, zero pdfjs).
//
// Wydzielone z documentIngest.ts, zeby korzystal z nich takze agent
// (narzedzie get_document_outline w chat/tool-dispatch.ts) bez ciagniecia
// calego ingestu. documentIngest.ts re-eksportuje te same nazwy.

import type { PdfExtraction, PdfOutlineItem } from "./chat/pdf";

/**
 * Buduje drzewo struktury dokumentu z JUZ posiadanych danych - bez ponownego
 * otwierania pliku (ADR-0156).
 *
 * PDF: z zakladek - z ich hierarchia (`level`, `children`) i stronami
 * (`page_number`, rozwiazane w `extractPdfDocument`); a gdy zakladek nie ma -
 * lista stron. Strona spoza dokumentu albo nierozwiazana = `null`: nieznana
 * strona jest uczciwa, zla strona klamie. Dokumenty do 5 stron nie dostaja
 * drzewa (spis tresci dla trzech stron to szum, nie nawigacja).
 * DOCX/DOC: pierwsze 30 niepustych linii tekstu, ktory ekstrakcja juz zwrocila.
 * Obrazy/skany: brak drzewa - tak jak dotad. Wczesniej wychodzilo to przypadkiem
 * (mammoth rzucal na JPEG-u, `catch` dawal null); teraz jest napisane wprost, zeby
 * ta zmiana nie przemycila nowego elementu do UI.
 *
 * Czysta funkcja: zero I/O, zero pdfjs, deterministyczna.
 */
export function buildStructureTree(
  fileType: string,
  pdf: PdfExtraction | null,
  text: string,
): unknown[] | null {
  if (fileType === "pdf") {
    if (!pdf?.pageCount || pdf.pageCount <= 5) return null;
    if (pdf.outline?.length) {
      return outlineToNodes(pdf.outline, pdf.pageCount, 1, "");
    }
    return Array.from({ length: pdf.pageCount }, (_, i) => ({
      id: `page-${i + 1}`,
      title: `Page ${i + 1}`,
      level: 1,
      page_number: i + 1,
      children: [],
    }));
  }

  if (fileType !== "docx" && fileType !== "doc") return null;

  const nodes = text
    .split("\n")
    .filter((l) => l.trim())
    .slice(0, 30)
    .map((line, i) => ({
      id: `h1-${i}`,
      title: line.slice(0, 100),
      level: 1,
      page_number: null,
      children: [],
    }));
  return nodes.length ? nodes : null;
}

/** Wezel drzewa struktury - lustro `StructureNode` z frontend/.../shared/types.ts. */
export interface StructureTreeNode {
  id: string;
  title: string;
  level: number;
  page_number: number | null;
  children: StructureTreeNode[];
}

/**
 * Zakladki -> wezly drzewa. `id` poziomu 1 zostaje `h1-<i>` (jak przed zmiana),
 * glebsze niosa sciezke: `h2-0.1`, `h3-0.1.0`.
 */
function outlineToNodes(
  items: PdfOutlineItem[],
  pageCount: number,
  level: number,
  prefix: string,
): StructureTreeNode[] {
  return items.map((item, i) => {
    const sciezka = prefix ? `${prefix}.${i}` : String(i);
    const page = item.page;
    const title = item.title?.trim();
    return {
      id: `h${level}-${sciezka}`,
      title: title ? title : `Item ${i + 1}`,
      level,
      page_number:
        typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= pageCount
          ? page
          : null,
      children: item.items?.length
        ? outlineToNodes(item.items, pageCount, level + 1, sciezka)
        : [],
    };
  });
}

/**
 * Walidator drzewa struktury - zwraca liste problemow, pusta = poprawne.
 *
 * Sprawdza: strona w granicach dokumentu, rodzenstwo nie cofa sie w stronach,
 * dziecko nie zaczyna sie przed rodzicem. Strona nieznana (`null`) niczego nie
 * rozstrzyga - nie jest bledem i nie przesuwa punktu odniesienia.
 * Wzorzec: walidator struktury w VectifyAI/PageIndex (MIT) - idea, nie kod.
 */
export function validateStructureTree(
  nodes: StructureTreeNode[],
  pageCount: number,
): string[] {
  const problemy: string[] = [];
  const odwiedz = (grupa: StructureTreeNode[], rodzic: StructureTreeNode | null) => {
    let poprzednia: number | null = null;
    for (const n of grupa) {
      const p = n.page_number;
      if (p !== null) {
        if (!Number.isInteger(p) || p < 1 || p > pageCount) {
          problemy.push(`[${n.id}] strona ${p} poza dokumentem (1-${pageCount})`);
        } else {
          if (rodzic?.page_number != null && p < rodzic.page_number) {
            problemy.push(
              `[${n.id}] strona ${p} przed rodzicem ${rodzic.id} (strona ${rodzic.page_number})`,
            );
          }
          if (poprzednia !== null && p < poprzednia) {
            problemy.push(`[${n.id}] strona ${p} przed poprzednim rodzenstwem (strona ${poprzednia})`);
          }
          poprzednia = p;
        }
      }
      odwiedz(n.children, n);
    }
  };
  odwiedz(nodes, null);
  return problemy;
}
