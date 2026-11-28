// Pomocnik TESTOWY: sklada prawdziwy PDF (tekst na stronach + zakladki) bajt po
// bajcie, zeby testy szly przez prawdziwy pdf.js zamiast atrapy. Zero zaleznosci.
//
// Tylko ASCII w tekscie stron (font standardowy Helvetica bez kodowania);
// tytuly zakladek w UTF-16BE, wiec polskie znaki w spisie tresci sa prawdziwe.

export interface ZakladkaFixture {
    title: string;
    /** Strona 1-indeksowana (cel jawny). */
    page?: number;
    /** Cel nazwany (wpis w /Dests katalogu). */
    named?: string;
    children?: ZakladkaFixture[];
}

function utf16(tekst: string): string {
    const hex = Buffer.from(tekst, "utf16le").swap16().toString("hex").toUpperCase();
    return `<FEFF${hex}>`;
}

function ascii(tekst: string): string {
    return tekst.replace(/[\\()]/g, (c) => `\\${c}`);
}

/**
 * @param strony tekst kazdej strony (ASCII)
 * @param zakladki drzewo zakladek
 * @param nazwane cele nazwane: nazwa -> strona (1-indeksowana)
 */
export function pdfFixture(
    strony: string[],
    zakladki: ZakladkaFixture[] = [],
    nazwane: Record<string, number> = {},
): Buffer {
    const obiekty: Record<number, string> = {};
    const stronaObj = (i: number) => 10 + 2 * i; // i: 0-indeksowane
    const dests = Object.entries(nazwane)
        .map(([n, s]) => `/${n} [${stronaObj(s - 1)} 0 R /Fit]`)
        .join(" ");
    obiekty[1] = `<< /Type /Catalog /Pages 2 0 R${zakladki.length ? " /Outlines 4 0 R" : ""}${dests ? ` /Dests << ${dests} >>` : ""} >>`;
    obiekty[2] = `<< /Type /Pages /Kids [${strony.map((_, i) => `${stronaObj(i)} 0 R`).join(" ")}] /Count ${strony.length} >>`;
    obiekty[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
    strony.forEach((t, i) => {
        const tresc = `BT /F1 12 Tf 72 720 Td (${ascii(t)}) Tj ET`;
        obiekty[stronaObj(i)] =
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${stronaObj(i) + 1} 0 R >>`;
        obiekty[stronaObj(i) + 1] = `<< /Length ${Buffer.byteLength(tresc, "latin1")} >>\nstream\n${tresc}\nendstream`;
    });

    let nastepny = 1000;
    const poziom = (lista: ZakladkaFixture[], rodzic: number): number[] => {
        const numery = lista.map(() => nastepny++);
        lista.forEach((z, i) => {
            const nr = numery[i];
            const dzieci = z.children?.length ? poziom(z.children, nr) : [];
            const cel =
                z.named !== undefined
                    ? ` /Dest /${z.named}`
                    : z.page !== undefined
                      ? ` /Dest [${stronaObj(z.page - 1)} 0 R /Fit]`
                      : "";
            obiekty[nr] =
                `<< /Title ${utf16(z.title)} /Parent ${rodzic} 0 R` +
                (i > 0 ? ` /Prev ${numery[i - 1]} 0 R` : "") +
                (i < lista.length - 1 ? ` /Next ${numery[i + 1]} 0 R` : "") +
                (dzieci.length
                    ? ` /First ${dzieci[0]} 0 R /Last ${dzieci[dzieci.length - 1]} 0 R /Count ${dzieci.length}`
                    : "") +
                `${cel} >>`;
        });
        return numery;
    };
    if (zakladki.length) {
        const top = poziom(zakladki, 4);
        obiekty[4] = `<< /Type /Outlines /First ${top[0]} 0 R /Last ${top[top.length - 1]} 0 R /Count ${top.length} >>`;
    }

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
    out += `trailer\n<< /Size ${max + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
}
