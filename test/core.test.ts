import { describe, expect, it } from "vitest";
import { decode } from "bysquare/pay";
import { bbanToIban, isValidIban, isValidLegacyPart, mod97 } from "../src/iban";
import { mod11CheckDigit, parsePoukazBarcode, poukazFromDigitLine } from "../src/poukaz";
import { buildBySquare, buildPaymeLink, parseAmount, toAscii } from "../src/payme";
import { extractFields, findIban, type OcrLine } from "../src/extract";
import { gridTiles, segmentCells, voteCells } from "../src/cells";
import { accented } from "../src/text";
import { flattenLight } from "../src/light";
import { consensus } from "../src/vote";
import { fitLayout } from "../src/layout";
import { formShareInFrame, rotatePoint, rotatedSize, zoneSkew } from "../src/deskew";
import { completeKs, isKnownKsClass } from "../src/ks";
import { euroWords, parseEuroWords } from "../src/amountwords";
import realLines from "./fixtures/poukaz-real-form.lines.json";
import realLines2 from "./fixtures/poukaz-real-form-2.lines.json";

// The IBAN in these tests is synthetic: Tatra banka's bank code, valid mod-97 and mod-11.
// The barcode vectors below are built with this code's own mod-11, so they only
// prove internal consistency, not agreement with real printed forms. The one
// exception is the worked example from the Slovenská pošta specification.

describe("IBAN", () => {
  it("accepts a valid synthetic IBAN", () => {
    expect(isValidIban("SK3911000000006165050724")).toBe(true);
    expect(isValidIban("SK39 1100 0000 0061 6505 0724")).toBe(true);
  });
  it("rejects a single wrong digit", () => {
    expect(isValidIban("SK3911000000006165050725")).toBe(false);
  });
  it("converts BBAN to the same IBAN", () => {
    expect(bbanToIban("1100", "000000", "6165050724")).toBe("SK3911000000006165050724");
  });
  it("mod97 handles long strings", () => {
    expect(mod97("97")).toBe(0);
    expect(mod97("98")).toBe(1);
  });
  it("legacy account mod-11", () => {
    expect(isValidLegacyPart("6165050724")).toBe(true); // a synthetic account number, valid mod-11
    expect(isValidLegacyPart("6165050725")).toBe(false);
  });
});

function withCheck(payload: string): string {
  return payload + String(mod11CheckDigit(payload));
}

describe("poukaz barcode", () => {
  const iban48 = withCheck(
    "38" + "01" + "01" + "39" + "1100" + "000000" + "6165050724" + "0000001111" + "0" + "00001500",
  );

  it("parses the 48-digit IBAN variant", () => {
    expect(iban48).toHaveLength(48);
    const r = parsePoukazBarcode(iban48)!;
    expect(r.variant).toBe("iban48");
    expect(r.iban).toBe("SK3911000000006165050724");
    expect(r.ibanValid).toBe(true);
    expect(r.vs).toBe("1111");
    expect(r.amountCents).toBe(1500);
    expect(r.mod11).toBe("ok");
  });

  it("treats zero fields as empty", () => {
    const code = withCheck("38" + "01" + "01" + "39" + "1100" + "000000" + "6165050724" + "0".repeat(10) + "0" + "0".repeat(8));
    const r = parsePoukazBarcode(code)!;
    expect(r.ibanValid).toBe(true);
    expect(r.vs).toBeUndefined();
    expect(r.amountCents).toBeUndefined();
  });

  it("keeps the IBAN when only mod-11 fails", () => {
    const bad = iban48.slice(0, 47) + String((Number(iban48[47]) + 1) % 10);
    const r = parsePoukazBarcode(bad)!;
    expect(r.mod11).toBe("fail");
    expect(r.ibanValid).toBe(true);
  });

  it("parses the 50-digit BBAN variant", () => {
    const code = withCheck("36" + "01" + "000000" + "6165050724" + "1100" + "0000001111" + "0308" + "0" + "0000002550");
    expect(code).toHaveLength(50);
    const r = parsePoukazBarcode(code)!;
    expect(r.variant).toBe("bban50");
    expect(r.iban).toBe("SK3911000000006165050724");
    expect(r.ks).toBe("308");
    expect(r.amountCents).toBe(2550);
  });

  it("parses product 37 without an IBAN", () => {
    const code = withCheck("37" + "01" + "123456789" + "0000001111" + "0000001148" + "0308" + "0" + "0" + "0000001000");
    const r = parsePoukazBarcode(code)!;
    expect(r.variant).toBe("product37");
    expect(r.iban).toBeUndefined();
    expect(r.reference).toBe("123456789");
    expect(r.ss).toBe("1148");
  });

  // The worked example in section 3.2 of Slovenská pošta's "Technické parametre - Poštový
  // poukaz na účet a Poštový poukaz na adresu": product 36, 50 digits, check digit 3.
  it("matches the mod-11 example in the Slovenská pošta specification", () => {
    const code = "36000000190000104512020044444444440308000066660033";
    expect(mod11CheckDigit(code.slice(0, -1))).toBe(3);
    const r = parsePoukazBarcode(code)!;
    expect(r.mod11).toBe("ok");
    expect(r.variant).toBe("bban50");
    expect(r.product).toBe("36");
    expect(r.service).toBe("00");
    expect(r.iban).toBe("SK1302000000190000104512");
    expect(r.ibanValid).toBe(true);
    expect(r.vs).toBe("4444444444");
    expect(r.ks).toBe("308");
    expect(r.processing).toBe("0");
    expect(r.amountCents).toBe(6666003);
  });

  it("rejects other lengths", () => {
    expect(parsePoukazBarcode("12345")).toBeNull();
    expect(parsePoukazBarcode("abc")).toBeNull();
  });
});

describe("poukaz code from the digits under the bars", () => {
  // OCR of the digits under the bars of two blurred photos: the code, with stray digits
  // in front. The code here is fake, laid out as the real one (product 38, zeros for VS
  // and amount).
  const code = withCheck("38" + "00" + "01" + "39" + "1100" + "000000" + "6165050724" + "0000000000" + "3" + "00000000");
  it("finds the code among other digits", () => {
    const p = poukazFromDigitLine("0009039990990" + code);
    expect(p?.iban).toBe("SK3911000000006165050724");
    expect(p?.mod11).toBe("ok");
  });
  it("keeps only the IBAN when a misread digit breaks the check digit", () => {
    // Seen: a 6 misread among the amount's zeros, which gave an amount of 6000,00.
    const p = poukazFromDigitLine(code.slice(0, 43) + "6" + code.slice(44));
    expect(p?.iban).toBe("SK3911000000006165050724");
    expect(p?.amountCents).toBeUndefined();
    expect(p?.mod11).toBe("n/a");
  });
  it("gives nothing when the IBAN fails", () => {
    expect(poukazFromDigitLine(code.replace("6165050724", "6165050725"))).toBeUndefined();
  });
});

describe("payme", () => {
  it("matches the expected link exactly", () => {
    const url = buildPaymeLink({
      iban: "SK3911000000006165050724",
      amountCents: 1500,
      vs: "1111",
      ss: "1148",
      ks: "0308",
      message: "Poistne 2026",
      creditorName: "Alice Payee",
    });
    expect(url).toBe(
      "https://payme.sk/2/p/PME?IBAN=SK3911000000006165050724&AM=15.00&CC=EUR&PI=%2FVS1111%2FSS1148%2FKS0308&MSG=Poistne+2026&CN=Alice+Payee",
    );
  });
  it("strips diacritics from CN and omits empty PI parts", () => {
    const url = buildPaymeLink({ iban: "SK3911000000006165050724", vs: "42", creditorName: "Základná škola Žilina" });
    expect(url).toContain("CN=Zakladna+skola+Zilina");
    expect(url).toContain("PI=%2FVS42&");
    expect(url).not.toContain("AM=");
  });
  it("refuses a link without a creditor name", () => {
    expect(() => buildPaymeLink({ iban: "SK3911000000006165050724", creditorName: "  " })).toThrow();
  });
  it("toAscii", () => {
    expect(toAscii("Ďaľší účet")).toBe("Dalsi ucet");
  });
  it("parseAmount", () => {
    expect(parseAmount("=12,50")).toBe(1250);
    expect(parseAmount("1 200,00")).toBe(120000);
    expect(parseAmount("0,00")).toBeUndefined();
    expect(parseAmount("abc")).toBeUndefined();
  });
});

describe("PAY by square", () => {
  it("round-trips through bysquare decode", () => {
    const qr = buildBySquare({
      iban: "SK3911000000006165050724",
      amountCents: 1550,
      vs: "1111",
      ks: "0308",
      message: "Skola",
      creditorName: "Škola",
    });
    const model = decode(qr);
    const p = model.payments[0];
    expect(p.bankAccounts[0].iban).toBe("SK3911000000006165050724");
    expect(p.amount).toBe(15.5);
    expect(p.variableSymbol).toBe("1111");
    expect(p.constantSymbol).toBe("0308");
    expect(p.beneficiary?.name).toBe("Skola");
  });
});

function line(text: string, x0: number, y0: number, x1 = x0 + 400, y1 = y0 + 30): OcrLine {
  return { text, bbox: { x0, y0, x1, y1 }, confidence: 80 };
}

describe("OCR extraction", () => {
  it("finds an IBAN with OCR confusions", () => {
    expect(findIban("Cislo uctu SK39 11OO 0000 0061 65O5 0724")).toBe("SK3911000000006165050724");
  });
  it("reads symbols and amount from labels", () => {
    const r = extractFields([
      line("Číslo účtu adresáta (IBAN)", 100, 20),
      line("Variabilný symbol", 100, 100),
      line("| 1 | 2 | 3 | 4 | 5 |", 100, 140),
      line("Konštantný symbol 0308", 600, 100),
      line("Suma číslom", 100, 300),
      line("=25,50", 100, 340),
      line("Meno a priezvisko (názov) adresáta", 100, 500),
      line("Základná škola Hlavná", 100, 540),
      line("Správa pre adresáta", 100, 600),
      line("Obedy november", 100, 640),
      line("SK39 1100 0000 0061 6505 0724", 100, 700),
    ]);
    expect(r.vs?.value).toBe("12345");
    expect(r.ks?.value).toBe("0308");
    expect(r.amount?.value).toBe("25,50");
    expect(r.name?.value).toBe("Základná škola Hlavná");
    expect(r.iban?.value).toBe("SK3911000000006165050724");
    expect(r.message?.value).toBe("Obedy november");
  });
  it("collects 48-digit clear text runs", () => {
    const digits = "38010139110000000061650507240000001111000001500" + "7";
    const r = extractFields([line(digits.replace(/(.{8})/g, "$1 "), 0, 900)]);
    expect(r.barcodeDigits).toEqual([digits]);
  });
});

// OCR output from a photo of a real poukaz. All personal and payment data is
// replaced with fake values that keep the same shape. The barcode holds zeros for VS and amount, so OCR is the only
// source for them. A Diagnostika dump of a failed form can be added the same way.
describe("KS class", () => {
  it("knows the class of a cash variant that the bank lists do not print", () => {
    expect(isKnownKsClass("0179")).toBe(true);
    expect(isKnownKsClass("0178")).toBe(true);
  });
  it("knows common classes and pads short values", () => {
    expect(isKnownKsClass("0308")).toBe(true);
    expect(isKnownKsClass("308")).toBe(true);
  });
  it("rejects a class outside the list", () => {
    expect(isKnownKsClass("9998")).toBe(false);
  });
});

describe("KS gap filling", () => {
  it("fills one unreadable class digit when only one class fits", () => {
    expect(completeKs([null, "1", "7", "9"])).toBe("0179");
  });
  it("does not guess when several classes fit", () => {
    expect(completeKs(["0", null, "7", "9"])).toBeUndefined();
  });
  it("never fills the method digit", () => {
    expect(completeKs(["0", "1", "7", null])).toBeUndefined();
  });
  it("does not fill two gaps", () => {
    expect(completeKs([null, null, "7", "9"])).toBeUndefined();
  });
});

describe("amount in words", () => {
  it("builds Slovak number words", () => {
    expect(euroWords(28)).toBe("dvadsatosem");
    expect(euroWords(15)).toBe("patnast");
    expect(euroWords(121)).toBe("stodvadsatjeden");
    expect(euroWords(1200)).toBe("tisicdvesto");
    expect(euroWords(2005)).toBe("dvetisicpat");
  });
  it("reads the printed form, with or without diacritics", () => {
    expect(parseEuroWords("=Dvadsaťosem=")).toBe(28);
    expect(parseEuroWords("=Dvadsatosem=")).toBe(28);
  });
  it("tolerates a small OCR error", () => {
    expect(parseEuroWords("=Dvadsatasem=")).toBe(28);
  });
  it("rejects text that is not a number", () => {
    expect(parseEuroWords("=Obedy=")).toBeUndefined();
    expect(parseEuroWords("xq")).toBeUndefined();
  });
});

describe("OCR extraction on a real form", () => {
  const lines = realLines as OcrLine[];
  const r = extractFields(lines);

  it("reads the amount from separate EUR and cent columns", () => {
    expect(r.amount?.value).toBe("28,50");
  });
  it("reads VS from the plain copy on the left, not the boxed noise", () => {
    expect(r.vs?.value).toBe("445577");
  });
  it("finds the abbreviated KONST. label and leaves its boxed value to the cell pass", () => {
    expect(r.ks?.value).toBe("");
    expect(r.ks?.labelBox).toBeDefined();
  });
  it("does not take the reference number as SS", () => {
    expect(r.ss?.value ?? "").toBe("");
  });
  it("reads the amount in words", () => {
    expect(r.amountWords?.euros).toBe(28);
  });
  it("finds the boxed EUR and cent columns", () => {
    expect(r.amountColumns?.eur.x0).toBe(1403);
    expect(r.amountColumns?.cent.x0).toBe(1495);
  });
  it("keeps IBAN and name", () => {
    expect(r.iban?.value).toBe("SK9156000000001234567890");
    expect(r.name?.value).toBe("ZÁKLADNÁ ŠKOLA VZOROVÁ");
  });
});

// A second photo of a real poukaz, after deskew, taken at an angle. Personal and payment
// data replaced as above. OCR missed the stub's ADRESÁT label, and the template placed
// it about 40 px low, on the first address line.
describe("OCR extraction on a real form taken at an angle", () => {
  const r = extractFields(realLines2 as OcrLine[]);

  it("takes the first address line under an added label as the name", () => {
    expect(r.layout?.added).toContain("ADRESÁT");
    expect(r.name?.value).toBe("ZÁ KLADNÁ ŠKOLA, VZOROVÁ CESTA 1");
  });
  it("finds both printed copies of the name, for the vote", () => {
    expect(r.nameCopies?.map((c) => c.value).sort()).toEqual(["ZÁ KLADNÁ ŠKOLA, VZOROVÁ CESTA 1", "ŠZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1,"].sort());
  });
  it("reads the amount", () => {
    expect(r.amount?.value).toBe("28,50");
    expect(r.amountWords?.euros).toBe(28);
  });
});

describe("OCR extraction rules", () => {
  it("accepts the abbreviated KS label with the value on the line", () => {
    expect(extractFields([line("KONŠT. SYMBOL 0179", 100, 100)]).ks?.value).toBe("0179");
  });
  it("does not take digits out of a noisy boxed line", () => {
    const r = extractFields([line("Variabilný symbol", 100, 100), line("1l1}olelolel0ln i7 194", 100, 140)]);
    expect(r.vs?.value).toBe("");
  });
  it("needs a real digit, not only look-alikes", () => {
    expect(extractFields([line("KONŠT. SYMBOL l", 100, 100)]).ks?.value).toBe("");
  });
  it("reads the stub amount when the rule under it reads as dots", () => {
    const r = extractFields([line("=37.", 356, 648, 404, 663), line("50.", 491, 650, 520, 664)]);
    expect(r.amount?.value).toBe("37,50");
  });
  it("finds the cents under a cent label, for the amount in words", () => {
    const r = extractFields([line("cent", 506, 618, 535, 629), line("50", 491, 650, 520, 664)]);
    expect(r.centsBelowLabel?.value).toBe("50");
  });
  it("does not take half of a number cut by a form rule", () => {
    // A VS printed on the rule between the stub's VS and SS rows: two short fragments.
    const label = line("VARIABILNÝ SYMBOL", 60, 732, 223, 746);
    expect(extractFields([label, line("453042", 281, 735, 370, 744)]).vs?.value).toBe("");
    expect(extractFields([label, line("445577", 281, 728, 370, 748)]).vs?.value).toBe("445577");
  });
  it("never reads SS from the stub: its boxes are the source", () => {
    const r = extractFields([
      line("ŠPECIFICKÝ SYMBOL", 60, 762, 223, 776),
      line("445577", 281, 756, 370, 776),
      line("SK39 1100 0000 0061 6505 0724", 900, 600, 1900, 630),
    ]);
    expect(r.ss?.value ?? "").toBe("");
  });
  it("does not take a scrap of the ADRESÁT label as the name", () => {
    // OCR read the label and a scrap of it just under, above the real line (seen on a 4K frame).
    const r = extractFields([
      line("ADRESÁT", 37, 932, 125, 950),
      line("SÁT", 92, 943, 126, 960),
      line("ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1", 36, 962, 520, 990),
    ]);
    expect(r.name?.value).toBe("ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1");
  });
  it("does not take a short run as KS: it prints all 4 digits", () => {
    const r = extractFields([line("KONŠT. SYMBOL 1", 100, 100)]);
    expect(r.ks?.value).toBe("");
    // The cell pass still gets the label to aim at.
    expect(r.ks?.labelBox).toBeDefined();
  });
});

/** Grayscale page as RGBA; `ink` paints dark rectangles. */
function page(w: number, h: number, ink: [number, number, number, number][], faint: [number, number, number, number][] = []) {
  const data = new Uint8ClampedArray(w * h * 4).fill(210);
  const paint = (r: [number, number, number, number], v: number) => {
    for (let y = r[1]; y < r[3]; y++) for (let x = r[0]; x < r[2]; x++) data.fill(v, (y * w + x) * 4, (y * w + x) * 4 + 3);
  };
  faint.forEach((r) => paint(r, 170));
  ink.forEach((r) => paint(r, 20));
  return { data, width: w, height: h };
}

describe("segmentCells", () => {
  it("returns one tile per printed character, left to right", () => {
    const img = page(200, 60, [
      [120, 15, 135, 45],
      [40, 15, 55, 45],
    ]);
    const tiles = segmentCells(img, 0.5);
    expect(tiles.map((t) => t.x)).toEqual([40, 120]);
    expect(tiles[0].width).toBeGreaterThan(15);
    // The shape's own proportions, without the margin: a narrow one is a 1.
    expect(tiles[0].aspect).toBeCloseTo(15 / 30);
  });
  it("drops shapes touching the crop edge, like the table or a label remnant", () => {
    const img = page(200, 60, [
      [40, 15, 55, 45],
      [150, 0, 200, 60],
      [60, 0, 100, 4],
    ]);
    expect(segmentCells(img, 0.5).map((t) => t.x)).toEqual([40]);
  });
  it("ignores faint cell borders and specks", () => {
    const img = page(200, 60, [
      [40, 15, 55, 45],
      [100, 30, 103, 33],
    ], [[70, 5, 72, 55]]);
    expect(segmentCells(img, 0.5).map((t) => t.x)).toEqual([40]);
  });
  it("returns nothing when the only shape is a speck", () => {
    expect(segmentCells(page(100, 40, [[50, 18, 54, 22]]), 0.5)).toEqual([]);
  });
  it("drops thin pieces of a cell border next to a character", () => {
    const img = page(200, 60, [
      [40, 15, 55, 45],
      [100, 15, 102, 45],
    ]);
    expect(segmentCells(img, 0.5).map((t) => t.x)).toEqual([40]);
  });
  it("drops a shape much shorter than the digits, a piece of a label or box", () => {
    const img = page(200, 60, [
      [40, 15, 55, 45],
      [80, 30, 92, 44],
      [120, 15, 135, 45],
    ]);
    expect(segmentCells(img, 0.5).map((t) => t.x)).toEqual([40, 120]);
  });
  it("returns nothing for an empty crop", () => {
    expect(segmentCells(page(100, 40, []), 0.5)).toEqual([]);
  });
});

// Readings of one printed name line: the stub and the middle copy, each from the page OCR
// and from its own crop. The mistakes are the ones seen on real photos, on fake text.
describe("name vote", () => {
  const vote = (rs: [string, number][]) => consensus(rs.map(([text, confidence]) => ({ text, confidence })));
  it("fixes a letter no single reading got right", () => {
    // Seen: the first word split with a wrong letter on the stub, a letter added in front
    // of it and a quote before it in the middle copy.
    const r = vote([
      ["ZF KLADNÁ ŠKOLA, VZOROVÁ CESTA 1", 90],
      ["[5 KLADNA ŠKOLA, VZOROVA CESTA 1,", 81],
      ["ŠZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1,", 83],
      ['"ZÁKLADNÁ „ŠKOLA, VZOROVÁ CESTA 1,', 87],
    ]);
    expect(r?.text).toBe("ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1,");
  });
  it("keeps an accent that one reading dropped", () => {
    const r = vote([
      ["ZAKLADNA SKOLA, VZOROVA CESTA 1", 93],
      ["ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1,", 93],
      ['"ZÁKLADNÁ OVCE VIZOROVÁ CESTA 1,', 50],
      ["", 0],
    ]);
    expect(r?.text).toBe("ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1,");
  });
  it("drops an accent that only a weak reading has", () => {
    expect(vote([["SKOLA", 90], ["SKOLA", 90], ["ŠKOLA", 60]])?.text).toBe("SKOLA");
  });
  it("does not cut the name short when some readings stop early", () => {
    // Seen: the stub line split by OCR, and its crop read only a word and a half.
    const r = vote([
      ["ZÁKLADNÁ ŠKOLA, VZOR!", 78],
      ["ZÁKLADNÁ ŠKOLA, VZO", 94],
      ["ZÁKLADNÁ Hy VZOROVÁ CESTA 1,", 66],
    ]);
    expect(r?.text).toBe("ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1,");
  });
  it("keeps a first letter the cut stub lost", () => {
    const r = vote([
      ["ÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1", 92],
      ["AKLADNA SKOLA, VZOROVA CESTA 1", 90],
      ["ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1,", 88],
      ["ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1", 85],
    ]);
    expect(r?.text.replace(/,$/, "")).toBe("ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1");
  });
  it("leaves out readings of another line", () => {
    const r = vote([["ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1", 90], ["| ZASA doom", 28]]);
    expect(r).toEqual({ text: "ZÁKLADNÁ ŠKOLA, VZOROVÁ CESTA 1", used: 1 });
  });
});

describe("name vote marks", () => {
  it("reads a dollar sign as Š", () => {
    // A typewriter-like font read its Š as "$".
    const v = consensus([
      { text: "$KOLSKÝ KLUB PRI Z$", confidence: 92 },
      { text: "ŠKOLSKÝ KLUB PRI Z$", confidence: 80 },
    ]);
    expect(v?.text).toBe("ŠKOLSKÝ KLUB PRI ZŠ");
  });
});

describe("gridTiles", () => {
  // A row of 12 boxes, 40 px wide and 60 tall, at y 20-80, as the message prints them.
  const cells = Array.from({ length: 12 }, (_, i) => ({ x0: 20 + i * 40, y0: 20, x1: 60 + i * 40, y1: 80 }));
  // Letters 26 px tall stand on the rule at y 66; the grid's fit is 8 px off to the left.
  const at = (box: number, dx = 0) => 20 + box * 40 + 12 + 8 + dx;
  const img = page(540, 100, [
    [at(0), 40, at(0) + 14, 66], // a capital
    [at(1), 40, at(1) + 14, 66], // a capital with a caron
    [at(1) + 4, 33, at(1) + 10, 37],
    [at(2), 52, at(2) + 12, 56], // a hyphen
    [at(3), 48, at(3) + 14, 66], // a lowercase letter
    [at(11), 40, at(11) + 14, 66], // the last letter, crossed by the column's rule
    [0, 66, 540, 68], // the rule under the row
    [at(11) + 10, 0, at(11) + 13, 100], // the column's rule
    [at(7) + 2, 50, at(7) + 4, 52], // dust in an empty box
  ]);
  const tiles = gridTiles(img, cells, 0.5).tiles;
  it("puts each character in its box, empty boxes as null", () => {
    expect(tiles.map((t) => (t ? "x" : "_")).join("")).toBe("xxxx_______x");
  });
  it("keeps a caron with its letter", () => {
    expect(tiles[1]?.marks).toBe(1);
    expect(tiles[0]?.marks).toBe(0);
  });
  it("keeps a letter standing on a rule, without the rule", () => {
    expect(tiles[0]?.mainHeight).toBe(26);
  });
  it("tells a capital from a lowercase letter by height", () => {
    expect(tiles[3]!.mainHeight).toBeLessThan(tiles[0]!.mainHeight * 0.8);
  });
  it("keeps the hyphen as a flat mark", () => {
    expect(tiles[2]!.aspect).toBeGreaterThan(2);
  });
});

describe("gridTiles when the fit is off by more than half a box", () => {
  // Six full boxes, 40 px each, the printed characters 24 px left of the boxes' middles. The
  // nearest-box nudge alone moves the grid the other way and leaves the first character
  // outside it (seen: VS lost its last digit to the KS boxes on a portrait photo).
  const cells = Array.from({ length: 6 }, (_, i) => ({ x0: 60 + i * 40, y0: 20, x1: 100 + i * 40, y1: 80 }));
  const ink = Array.from({ length: 6 }, (_, i) => [60 + i * 40 + 20 - 24 - 7, 40, 60 + i * 40 + 20 - 24 + 7, 66] as [number, number, number, number]);
  const { tiles } = gridTiles(page(400, 100, ink), cells, 0.5);
  it("keeps every character in the grid, box for box", () => {
    expect(tiles.every(Boolean)).toBe(true);
    expect(tiles.map((t) => Math.round(t!.center))).toEqual(ink.map((r) => (r[0] + r[2]) / 2 - 0.5 + 0.5));
  });
});

describe("gridTiles when the fit sits a third of a box low", () => {
  // The amount: 8 boxes 40 px wide, the band at y 20-80, but the digits print at y 15-45
  // (photo taken at an angle). Under them, inside the band, the SLOVOM label: six small
  // letters in the first boxes. Counted as the row, they outnumbered the digits and moved
  // the grid a box sideways (2,09 for 20,90).
  const cells = Array.from({ length: 8 }, (_, i) => ({ x0: 20 + i * 40, y0: 20, x1: 60 + i * 40, y1: 80 }));
  const digit = (box: number) => [20 + box * 40 + 13, 15, 20 + box * 40 + 27, 45] as [number, number, number, number];
  const label = (i: number) => [24 + i * 13, 60, 33 + i * 13, 74] as [number, number, number, number];
  const img = page(400, 100, [digit(4), digit(5), digit(6), digit(7), ...[0, 1, 2, 3, 4, 5].map(label)]);
  const { tiles } = gridTiles(img, cells, 0.5, undefined, false);
  it("moves the band onto the digits and leaves the label out", () => {
    expect(tiles.map((t) => (t ? "x" : "_")).join("")).toBe("____xxxx");
    expect(tiles[4]!.mainHeight).toBe(30);
  });
});

describe("gridTiles marks", () => {
  const cells = Array.from({ length: 6 }, (_, i) => ({ x0: 20 + i * 40, y0: 20, x1: 60 + i * 40, y1: 80 }));
  const box = (i: number) => 20 + i * 40;
  it("leaves a speck at a digit's foot out of a digit grid", () => {
    // Seen: "0." in a cent box read as nothing.
    const img = page(300, 100, [[box(1) + 13, 36, box(1) + 27, 66], [box(1) + 31, 61, box(1) + 35, 66], [box(2) + 13, 36, box(2) + 27, 66]]);
    expect(gridTiles(img, cells, 0.5, undefined, false).tiles[1]!.parts).toBe(1);
    expect(gridTiles(img, cells, 0.5).tiles[1]!.parts).toBe(2);
  });
  it("keeps the apostrophe of ľ out of the tile and marks it", () => {
    // "Motýľ": a bar with a small upright mark beside its top.
    const img = page(300, 100, [
      [box(0) + 13, 36, box(0) + 27, 66],
      [box(1) + 18, 36, box(1) + 22, 66],
      [box(1) + 25, 36, box(1) + 28, 44],
      [box(2) + 13, 46, box(2) + 27, 66],
      [box(3) + 13, 36, box(3) + 27, 66],
    ]);
    const t = gridTiles(img, cells, 0.5).tiles[1]!;
    expect(t.apostrophe).toBe(true);
    expect(t.parts).toBe(1);
    expect(gridTiles(img, cells, 0.5).tiles[0]!.apostrophe).toBe(false);
  });
});

describe("gridTiles on a slanted rule", () => {
  // The rule under the message steps a pixel up or down every 30 px, so no pixel row holds a
  // run as long as the erase limit (48 px); its pieces stayed on the letters standing on it.
  const cells = Array.from({ length: 10 }, (_, i) => ({ x0: 20 + i * 40, y0: 20, x1: 60 + i * 40, y1: 80 }));
  const rule = Array.from({ length: 15 }, (_, i) => [i * 30, 66 + (i % 2), i * 30 + 30, 68 + (i % 2)] as [number, number, number, number]);
  const letter = (box: number) => [20 + box * 40 + 13, 40, 20 + box * 40 + 27, 66] as [number, number, number, number];
  const img = page(450, 100, [...rule, letter(0), letter(1), letter(4), letter(8)]);
  const { tiles } = gridTiles(img, cells, 0.5);
  it("erases the rule and keeps the letters whole", () => {
    expect(tiles.map((t) => (t ? "x" : "_")).join("")).toBe("xx__x___x_");
    for (const t of tiles.filter(Boolean)) expect(t!.mainWidth).toBe(14);
  });
});

describe("gridTiles letter tails and labels", () => {
  const cells = Array.from({ length: 8 }, (_, i) => ({ x0: 20 + i * 40, y0: 20, x1: 60 + i * 40, y1: 80 }));
  const at = (box: number) => 20 + box * 40 + 13;
  it("cuts the column's pale border off a letter it crosses", () => {
    // An O 26 px tall with a thin line through it reaching 12 px above and below: 50 px,
    // shorter than a rule the eraser takes, and read as Ó.
    const img = page(400, 100, [
      [at(0), 40, at(0) + 14, 66],
      [at(1), 40, at(1) + 14, 66],
      [at(2), 40, at(2) + 14, 66],
      [at(2) + 6, 28, at(2) + 9, 78],
    ]);
    expect(gridTiles(img, cells, 0.5).tiles[2]!.mainHeight).toBe(26);
  });
  it("leaves out a label letter under the row", () => {
    // ČÍTACIA ZÓNA under a message row printed low.
    const img = page(400, 100, [[at(0), 30, at(0) + 14, 56], [at(1), 30, at(1) + 14, 56], [at(2), 30, at(2) + 14, 56], [at(6), 60, at(6) + 10, 76]]);
    expect(gridTiles(img, cells, 0.5).tiles.map((t) => (t ? "x" : "_")).join("")).toBe("xxx_____");
  });
});

describe("form in the frame", () => {
  // A 3000x4000 photo; the code is 870 px wide. The form reaches a code width above it.
  const code = (y: number) => [
    { x: 710, y },
    { x: 1580, y },
    { x: 1580, y: y + 30 },
    { x: 710, y: y + 30 },
  ];
  it("tells the form in the photo from one cut off at its top edge", () => {
    expect(formShareInFrame(code(1500), 2400, 3200, 0)).toBeGreaterThan(0.95);
    expect(formShareInFrame(code(48), 2400, 3200, 0)).toBeLessThan(0.1);
  });
  it("measures a code read upside down in the turned photo", () => {
    const flipped = code(1500).map((p) => ({ x: 2400 - p.x, y: 3200 - p.y }));
    expect(formShareInFrame(flipped, 2400, 3200, 180)).toBeGreaterThan(0.95);
  });
});

describe("accents from marks", () => {
  it("puts an acute on a vowel and a caron on a consonant", () => {
    expect(accented("e", 1)).toBe("é");
    expect(accented("Y", 1)).toBe("Ý");
    expect(accented("C", 1)).toBe("Č");
    expect(accented("s", 1)).toBe("š");
    expect(accented("a", 2)).toBe("ä");
    expect(accented("M", 1)).toBe("M");
  });
});

describe("voteCells", () => {
  const reading = (s: string, at = 0) => ({ cells: [...s].map((ch, i) => ({ center: at + i * 50, inkHeight: 40, ch: ch === "?" ? null : ch })) });
  it("takes the digit most thresholds read", () => {
    // Seen: 0.4 read a printed 6 as a 5 at 88; 0.5 and 0.6 read the 6.
    expect(voteCells([reading("445677"), reading("445577"), reading("445677")]).join("")).toBe("445677");
  });
  it("leaves a place unreadable when two thresholds disagree", () => {
    expect(voteCells([reading("445677"), reading("445577")])).toEqual(["4", "4", "5", null, "7", "7"]);
  });
  it("fills a place one threshold could not read", () => {
    expect(voteCells([reading("??5677"), reading("445677")]).join("")).toBe("445677");
  });
  it("drops a shape only one of three thresholds saw", () => {
    const speck = { cells: [...reading("0179").cells, { center: 260, inkHeight: 40, ch: "1" }] };
    expect(voteCells([reading("0179"), speck, reading("0179")]).join("")).toBe("0179");
  });
  it("matches characters that moved a few pixels between thresholds", () => {
    expect(voteCells([reading("0179", 0), reading("0179", 6), reading("0479", 3)]).join("")).toBe("0179");
  });
});

describe("flattenLight", () => {
  it("makes a shadowed page separable at one threshold", () => {
    // Paper from 230 on the left to 90 in the shadow on the right; ink at 40% of the paper.
    const w = 400;
    const h = 100;
    const paper = (x: number) => 230 - (140 * x) / w;
    const isInk = (x: number, y: number) => x % 40 >= 17 && x % 40 < 23 && y >= 35 && y < 65;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = isInk(x, y) ? paper(x) * 0.4 : paper(x);
        data.fill(v, (y * w + x) * 4, (y * w + x) * 4 + 3);
        data[(y * w + x) * 4 + 3] = 255;
      }
    }
    // Before: the shaded paper is darker than the ink in the light.
    expect(paper(w - 1)).toBeLessThan(paper(0) * 0.4 + 10);
    flattenLight({ data, width: w, height: h });
    let maxInk = 0;
    let minPaper = 255;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = data[(y * w + x) * 4];
        if (isInk(x, y)) maxInk = Math.max(maxInk, v);
        else minPaper = Math.min(minPaper, v);
      }
    }
    expect(maxInk).toBeLessThan(130);
    expect(minPaper).toBeGreaterThan(220);
  });
});

describe("form template", () => {
  const lines = realLines as OcrLine[];
  const without = (re: RegExp, maxX = Infinity) => lines.filter((l) => !(re.test(l.text) && l.bbox.x0 < maxX));
  const near = (a: { x0: number; y0: number }, b: { x0: number; y0: number }, tol: number) =>
    Math.abs(a.x0 - b.x0) <= tol && Math.abs(a.y0 - b.y0) <= tol;

  it("fits the real form, tilted as photographed, and adds nothing when OCR read every label", () => {
    const layout = fitLayout(lines)!;
    expect(layout.anchors).toBeGreaterThanOrEqual(20);
    expect(layout.added.filter((l) => /SYMBOL|SUMA|ADRES/.test(l.text))).toEqual([]);
  });
  it("places a missed KS label where OCR had it", () => {
    const ks = fitLayout(without(/KONST/))!.added.find((l) => /KON/.test(l.text))!;
    expect(ks.predicted).toBe(true);
    expect(near(ks.bbox, { x0: 1791, y0: 580 }, 8)).toBe(true);
    // The cell pass then aims at it as at a read label.
    expect(near(extractFields(without(/KONST/)).ks!.labelBox!, { x0: 1791, y0: 580 }, 8)).toBe(true);
  });
  it("finds the stub VS next to a missed label, with the value's confidence", () => {
    const r = extractFields(without(/^VARIABILN/, 100));
    expect(r.vs?.value).toBe("445577");
    expect(r.vs?.predicted).toBe(true);
    expect(r.vs?.confidence).toBe(94);
  });
  it("follows the form when the photo is smaller and shifted", () => {
    const moved = without(/KONST/).map((l) => ({
      ...l,
      bbox: { x0: l.bbox.x0 * 0.6 + 120, y0: l.bbox.y0 * 0.6 - 40, x1: l.bbox.x1 * 0.6 + 120, y1: l.bbox.y1 * 0.6 - 40 },
    }));
    const ks = fitLayout(moved)!.added.find((l) => /KON/.test(l.text))!;
    expect(near(ks.bbox, { x0: 1791 * 0.6 + 120, y0: 580 * 0.6 - 40 }, 6)).toBe(true);
  });
  it("needs real labels: no fit from text that is not the form", () => {
    expect(fitLayout([line("Faktúra 2026/114", 100, 100), line("Spolu 12,50", 100, 200)])).toBeUndefined();
  });
  it("drops a label OCR read in the wrong place", () => {
    const stray = { text: "SLOVOM", bbox: { x0: 100, y0: 1300, x1: 180, y1: 1315 }, confidence: 90 };
    const layout = fitLayout([...without(/^SLOVOM$/), stray])!;
    expect(layout.residual).toBeLessThanOrEqual(20);
  });
  it("reads the message from its boxes, where it is printed over the label", () => {
    const withMessage = lines.map((l) => (l.text === "THRRVN E" ? { ...l, text: "OBEDY", confidence: 60 } : l));
    expect(extractFields(withMessage).message?.value).toBe("OBEDY");
  });
  it("ignores box borders read as letters in the message area", () => {
    expect(extractFields(lines).message).toBeUndefined();
  });
});

describe("deskew", () => {
  // A white page with a dark band of "bars" whose rows run at `deg` clockwise.
  function zone(deg: number) {
    const w = 900;
    const h = 300;
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    const t = Math.tan((deg * Math.PI) / 180);
    for (let x = 0; x < w; x++) {
      if (x % 9 < 4) continue;
      const top = Math.round(110 + (x - w / 2) * t);
      for (let y = top; y < top + 80; y++) data.fill(20, (y * w + x) * 4, (y * w + x) * 4 + 3);
    }
    return { data, width: w, height: h };
  }
  const quad = [
    { x: 20, y: 140 },
    { x: 880, y: 140 },
    { x: 880, y: 160 },
    { x: 20, y: 160 },
  ];
  it.each([0, 1.5, -2.3, 3.8])("measures a %s degree tilt from the rows, not the scan-line corners", (deg) => {
    expect(zoneSkew(zone(deg), quad)).toBeCloseTo(deg, 1);
  });
  it("maps points the way the canvas turns", () => {
    // A quarter turn clockwise puts the top-left corner at the top-right.
    const p = rotatePoint({ x: 0, y: 0 }, 400, 200, 90);
    expect(p.x).toBeCloseTo(200);
    expect(p.y).toBeCloseTo(0);
    expect(rotatedSize(400, 200, 90)).toEqual({ w: 200, h: 400 });
  });
});

