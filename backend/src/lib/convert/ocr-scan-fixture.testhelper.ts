// Pomocnik TESTOWY: buduje MALY, SYNTETYCZNY PDF-skan do testow OCR. Zero danych
// z akt: strony to obrazy JPEG z tekstem testowym (test/fixtures/ocr/skan-strona-*.jpg,
// wygenerowane fontem systemowym). PDF z warstwa tekstu daje pdf-fixture.testhelper.ts.
//
// PDF sklejamy recznie (obiekty + poprawna tablica xref), zeby fixture byl w pelni
// widoczny w kodzie, a nie binarnym blobem nieznanego pochodzenia.

import fs from "fs";
import path from "path";

/** Obrazy stron skanu (syntetyczne JPEG) - poza src, zeby nie trafialy do dist. */
export const FIXTURE_DIR = path.join(__dirname, "..", "..", "..", "test", "fixtures", "ocr");

/** Szerokosc i wysokosc JPEG-a z naglowka SOF (bez dekodowania obrazu). */
export function jpegSize(jpg: Buffer): { width: number; height: number; components: number } {
    let i = 2; // za SOI
    while (i < jpg.length) {
        if (jpg[i] !== 0xff) throw new Error("JPEG: zgubiony znacznik segmentu");
        const marker = jpg[i + 1]!;
        const len = jpg.readUInt16BE(i + 2);
        // SOF0..SOF15 bez DHT (C4), JPG (C8), DAC (CC)
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return {
                height: jpg.readUInt16BE(i + 5),
                width: jpg.readUInt16BE(i + 7),
                components: jpg[i + 9]!,
            };
        }
        i += 2 + len;
    }
    throw new Error("JPEG: brak naglowka SOF");
}

function assemble(objects: Buffer[]): Buffer {
    const header = Buffer.from("%PDF-1.4\n", "latin1");
    const chunks: Buffer[] = [header];
    let offset = header.length;
    const offsets: number[] = [];
    objects.forEach((body, idx) => {
        offsets.push(offset);
        const head = Buffer.from(`${idx + 1} 0 obj\n`, "latin1");
        const tail = Buffer.from("\nendobj\n", "latin1");
        chunks.push(head, body, tail);
        offset += head.length + body.length + tail.length;
    });
    const xref =
        `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
        offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
    chunks.push(Buffer.from(xref, "latin1"));
    return Buffer.concat(chunks);
}

const txt = (s: string) => Buffer.from(s, "latin1");

function stream(dict: string, data: Buffer): Buffer {
    return Buffer.concat([
        txt(`<< ${dict} /Length ${data.length} >>\nstream\n`),
        data,
        txt("\nendstream"),
    ]);
}

/**
 * PDF-skan: kazda strona to JEDEN obraz JPEG (DCTDecode) na cala strone, bez
 * zadnej warstwy tekstu - tak wyglada typowa kserowka po skanerze.
 */
export function buildScanPdf(jpegs: Buffer[], dpi = 200): Buffer {
    // 1 = Catalog, 2 = Pages, potem na kazda strone: Page, obraz, tresc.
    const objs: Buffer[] = [Buffer.alloc(0), Buffer.alloc(0)];
    const kids: string[] = [];
    for (const jpg of jpegs) {
        const { width, height, components } = jpegSize(jpg);
        const w = ((width * 72) / dpi).toFixed(2);
        const h = ((height * 72) / dpi).toFixed(2);
        const pageNo = objs.length + 1;
        kids.push(`${pageNo} 0 R`);
        objs.push(
            txt(
                `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] ` +
                    `/Resources << /XObject << /Im1 ${pageNo + 1} 0 R >> >> /Contents ${pageNo + 2} 0 R >>`,
            ),
        );
        objs.push(
            stream(
                `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
                    `/ColorSpace ${components === 1 ? "/DeviceGray" : "/DeviceRGB"} ` +
                    `/BitsPerComponent 8 /Filter /DCTDecode`,
                jpg,
            ),
        );
        objs.push(stream("", txt(`q ${w} 0 0 ${h} 0 0 cm /Im1 Do Q`)));
    }
    objs[0] = txt("<< /Type /Catalog /Pages 2 0 R >>");
    objs[1] = txt(`<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`);
    return assemble(objs);
}

/**
 * Akta MIESZANE: strony z warstwa tekstu (Helvetica, ASCII) przeplecione ze
 * stronami-skanami (jeden JPEG na strone, bez tekstu) - pismo z doklejona
 * kserowka. Do testu decyzji OCR per strona na zywym silniku.
 */
export function buildMixedPdf(strony: ({ tekst: string } | { jpeg: Buffer })[], dpi = 200): Buffer {
    // 1 = Catalog, 2 = Pages, 3 = Font, potem na kazda strone: Page + 1-2 obiekty.
    const objs: Buffer[] = [Buffer.alloc(0), Buffer.alloc(0), txt("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")];
    const kids: string[] = [];
    for (const s of strony) {
        const pageNo = objs.length + 1;
        kids.push(`${pageNo} 0 R`);
        if ("tekst" in s) {
            const bezpieczny = s.tekst.replace(/[()\\]/g, "");
            objs.push(
                txt(
                    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
                        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pageNo + 1} 0 R >>`,
                ),
            );
            objs.push(stream("", txt(`BT /F1 12 Tf 72 720 Td (${bezpieczny}) Tj ET`)));
            continue;
        }
        const { width, height, components } = jpegSize(s.jpeg);
        const w = ((width * 72) / dpi).toFixed(2);
        const h = ((height * 72) / dpi).toFixed(2);
        objs.push(
            txt(
                `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] ` +
                    `/Resources << /XObject << /Im1 ${pageNo + 1} 0 R >> >> /Contents ${pageNo + 2} 0 R >>`,
            ),
        );
        objs.push(
            stream(
                `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
                    `/ColorSpace ${components === 1 ? "/DeviceGray" : "/DeviceRGB"} ` +
                    `/BitsPerComponent 8 /Filter /DCTDecode`,
                s.jpeg,
            ),
        );
        objs.push(stream("", txt(`q ${w} 0 0 ${h} 0 0 cm /Im1 Do Q`)));
    }
    objs[0] = txt("<< /Type /Catalog /Pages 2 0 R >>");
    objs[1] = txt(`<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`);
    return assemble(objs);
}

/** Pismo z tekstem + jedna kserowka w srodku: strona 1 tekst, 2 skan, 3 tekst. */
export function syntheticMixedPdf(): Buffer {
    return buildMixedPdf([
        { tekst: "Pozew o zaplate kwoty testowej wraz z odsetkami ustawowymi." },
        { jpeg: fs.readFileSync(path.join(FIXTURE_DIR, "skan-strona-2.jpg")) },
        { tekst: "Uzasadnienie pozwu - powod zawarl z pozwanym umowe testowa." },
    ]);
}

/** Dwie strony syntetycznego skanu z katalogu fixture. */
export function syntheticScanPdf(): Buffer {
    return buildScanPdf([
        fs.readFileSync(path.join(FIXTURE_DIR, "skan-strona-1.jpg")),
        fs.readFileSync(path.join(FIXTURE_DIR, "skan-strona-2.jpg")),
    ]);
}
