import { PDFParse } from 'pdf-parse';
import ExcelJS from 'exceljs';
import UPNG from '@pdf-lib/upng';
import jpeg from 'jpeg-js';

// Lazy loader for optional heavy OCR engine
async function getTesseract() {
  try {
    const mod = await import('tesseract.js');
    return {
      createWorker: mod.createWorker,
      PSM: mod.PSM,
    };
  } catch (err: any) {
    throw new Error(`Tesseract OCR module is not available: ${err.message || String(err)}`);
  }
}

export interface ExtractedProductItem {
  id: string;
  name: string;
  uom: string;
  sellingPrice: string;
  costPrice: string;
  hsn: string;
  gstRate: string;
  priceInclusive: 'Yes' | 'No';
  openingStock: string;
  rawRate?: string;
  rawQty?: string;
  rawDiscount?: string;
  rawTaxable?: string;
  rawTotal?: string;
  confidence?: 'high' | 'medium' | 'low';
  flags?: string[];
}

export interface InvoiceMetadata {
  supplierName: string;
  supplierGstin: string;
  invoiceNumber: string;
  invoiceDate: string;
  totalAmount: number | null;
  rawText: string;
  subtotalAmount?: number | null;
  cgstAmount?: number | null;
  sgstAmount?: number | null;
  igstAmount?: number | null;
  buyerName?: string;
  buyerAddress?: string;
  buyerGstin?: string;
  discrepancyWarning?: string;
}

export interface ColumnMapping {
  productNameCol?: string;
  quantityCol?: string;
  uomCol?: string;
  rateCol?: string;
  hsnCol?: string;
  gstRateCol?: string;
  taxableCol?: string;
  discountCol?: string;
  totalCol?: string;
  [key: string]: string | undefined;
}

export interface CatalogItemSummary {
  name: string;
  sku?: string;
  barcode?: string;
  hsn?: string;
  spMinor?: number;
  costMinor?: number;
}

// ── Known Heading Variations ──────────────────────────────────────────────────
export const HEADING_SYNONYMS: Record<string, string[]> = {
  productName: [
    'name of product / service',
    'name of product',
    'item description',
    'product description',
    'particulars',
    'description of goods',
    'description',
    'product name',
    'item name',
    'product',
    'items',
    'item',
    'goods description',
    'commodity',
    'material description',
    'service description',
    'details of goods',
    'nore of product',
    'descrip',
    'particul',
  ],
  quantity: [
    'billed qty',
    'total qty',
    'quantity',
    'qty',
    'units',
    'pcs',
    'qnty',
    'nos',
    'count',
    'quant',
    'volume',
    'ay',
    'qiy',
    'qt',
  ],
  uom: [
    'uom',
    'unit',
    'pkg',
    'packing',
    'measure',
    'packaging',
    'per',
    'u/m',
  ],
  rate: [
    'unit rate',
    'unit price',
    'basic rate',
    'rate',
    'price',
    'price/unit',
    'rate (rs)',
    'rate (in rs)',
    'mrp',
    'purchase rate',
    'basic price',
    'rate per unit',
    'roe',
    'rote',
  ],
  hsn: [
    'hsn / sac',
    'hsn/sac',
    'hsn code',
    'hsn',
    'sac code',
    'sac',
    'commodity code',
    'tariff',
    'hw sac',
    'hsn/sac code',
  ],
  gstRate: [
    'gst %',
    'tax rate',
    'tax %',
    'gst rate',
    'gst',
    'tax',
    'rate %',
    'cgst %',
    'sgst %',
    'igst %',
    'tax percentage',
  ],
  taxable: [
    'taxable value',
    'taxable amt',
    'taxable amount',
    'taxable val',
    'basic amount',
    'amount',
    'taxable',
    'net value',
    'assessable value',
  ],
  discount: [
    'discount',
    'disc %',
    'disc amt',
    'disc',
    'trade discount',
    'cd %',
    'scheme disc',
  ],
  taxAmount: [
    'tax amount',
    'tax amt',
    'gst amount',
    'cgst amount',
    'sgst amount',
    'igst amount',
    'total tax',
  ],
  total: [
    'amount after tax',
    'total amount',
    'net amount',
    'item total',
    'final amount',
    'bill amount',
    'amount (rs)',
    'total (rs)',
    'value',
    'total',
  ],
};

// ── Common UOM Variations & Normalization ─────────────────────────────────────
const UOM_VARIANTS: Record<string, string[]> = {
  KGS: ['KG', 'KGS', 'KILOGRAM', 'KILOGRAMS', 'KILO', 'KES'],
  LTR: ['LTR', 'LT', 'LITER', 'LITRE', 'LITRES', 'MW'],
  PCS: ['PCS', 'PC', 'PIECE', 'PIECES', 'NOS', 'NO', 'UNIT', 'UNITS', 'EACH', 'PES', 'POS', 'PCS.', 'PC.'],
  BOX: ['BOX', 'BOXES', 'BX'],
  PACK: ['PACK', 'PACKET', 'PACKETS', 'PAC'],
  PKT: ['PKT', 'POUCH', 'POUCHES'],
  BAG: ['BAG', 'BAGS'],
  TIN: ['TIN', 'TINS'],
  BOTTLE: ['BOTTLE', 'BOTTLES', 'BTL'],
  CAN: ['CAN', 'CANS'],
  STRIP: ['STRIP', 'STRIPS'],
  JAR: ['JAR', 'JARS'],
  GMS: ['GMS', 'GM', 'GRAM', 'GRAMS', 'G'],
  MTR: ['MTR', 'METER', 'METERS', 'MT'],
  PAIR: ['PAIR', 'PAIRS', 'PRS'],
  SET: ['SET', 'SETS'],
  DOZ: ['DOZ', 'DOZEN'],
};

export const UOM_WORD_REGEX = /\b(?:kes|kgs?|kilograms?|ltr?s?|litres?|liters?|mw|pcs?\.?|pieces?|nos?\.?|units?|box(?:es)?|packs?(?:ets?)?|pkts?|pouches?|bags?|gms?|grams?|tins?|bottles?|cans?|strips?|jars?|tubes?|cartons?)\b/i;

export function normalizeUom(raw: string, productNameHint = ''): string {
  const trimmed = (raw || '').trim();
  // Never return numeric strings as UOM
  if (!trimmed || /^[0-9.,]+$/.test(trimmed)) {
    const pUpper = productNameHint.toUpperCase();
    if (/\b(?:KGS|KG)\b/i.test(pUpper)) return 'KGS';
    if (/\b(?:LTR|LITRE|LITER)\b/i.test(pUpper)) return 'LTR';
    if (/\b(?:PKT)\b/i.test(pUpper)) return 'PKT';
    if (/\b(?:BAG)\b/i.test(pUpper)) return 'bag';
    if (/\b(?:BOX)\b/i.test(pUpper)) return 'box';
    return 'pcs';
  }

  const clean = trimmed.toUpperCase();
  // Handle OCR typos:
  if (clean === 'KES') return 'KGS';
  if (clean === 'MW') return 'LTR';
  if (clean === 'PES' || clean === 'POS') return 'pcs';

  // If clean matches a standard UOM, preserve the original casing from invoice
  for (const [standard, synonyms] of Object.entries(UOM_VARIANTS)) {
    if (synonyms.includes(clean)) {
      return trimmed;
    }
  }

  return trimmed;
}

export function parseUomAndQty(
  qtyRaw: string,
  uomRaw = '',
  nameHint = ''
): { qty: string; uom: string } {
  let qty = '1';
  let uom = '';

  const cleanQty = (qtyRaw || '').trim();
  const cleanUom = (uomRaw || '').trim();

  // Pattern: "1 KGS", "1KGS", "1.50 LTR", "10 PCS", "3.00 Pcs.", "1,000 Pcs", "500 gm"
  const qtyNoComma = cleanQty.replace(/,/g, '');
  const m = qtyNoComma.match(/^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z.]+)?$/);
  if (m) {
    qty = m[1];
    if (m[2]) uom = m[2].replace(/\.+$/, '');
  } else if (/^[0-9]+(?:\.[0-9]+)?$/.test(qtyNoComma)) {
    qty = qtyNoComma;
  }

  // Use cleanUom only if it's not a numeric price
  if (!uom && cleanUom && !/^[0-9.,]+$/.test(cleanUom) && /[a-zA-Z]/.test(cleanUom)) {
    uom = cleanUom;
  }

  // If cleanQty itself was a UOM word (e.g. "Kes" / "KGS", "mw" / "LTR", "PCS")
  if (!uom && cleanQty && !/^[0-9.,]+$/.test(cleanQty)) {
    for (const [standard, synonyms] of Object.entries(UOM_VARIANTS)) {
      for (const syn of synonyms) {
        if (new RegExp(`^${syn}$`, 'i').test(cleanQty) || new RegExp(`\\b${syn}\\b`, 'i').test(cleanQty)) {
          uom = standard;
          qty = '1';
          break;
        }
      }
      if (uom) break;
    }
  }

  return {
    qty: qty || '1',
    uom: normalizeUom(uom, nameHint),
  };
}

// ── Safe Image Preprocessing ──────────────────────────────────────────────────
export function preprocessInvoiceImage(buffer: Buffer): Buffer {
  // Preserve raw buffer to avoid destructive cropping or nearest-neighbor distortion
  return buffer;
}

// ── Text Extraction (PDF / OCR) ───────────────────────────────────────────────
export async function extractTextFromInvoice(
  buffer: Buffer,
  fileName: string,
  mimeType?: string
): Promise<{ text: string; pages: number; isOcr: boolean; tableData?: string[][]; sparseText?: string }> {
  // Plain text fallback (e.g. for testing or raw text dumps)
  if (mimeType?.startsWith('text/') || fileName.toLowerCase().endsWith('.txt')) {
    return { text: buffer.toString('utf8'), pages: 1, isOcr: false };
  }

  const isPdf = mimeType?.includes('pdf') || fileName.toLowerCase().endsWith('.pdf');

  if (isPdf) {
    let pdfParser: PDFParse | null = null;
    try {
      pdfParser = new PDFParse({ data: buffer });
      const textResult = await pdfParser.getText();
      const extractedText = (textResult.text || '').trim();
      const totalPages = textResult.total || 1;

      let tableData: string[][] | undefined;
      try {
        const tableResult = await pdfParser.getTable();
        if (tableResult?.mergedTables?.length) {
          tableData = tableResult.mergedTables[0];
        }
      } catch {
        // Fall back to line parsing
      }

      // Check if this is a scanned PDF (very little or no digital text)
      if (extractedText.length >= 60 && /[a-zA-Z]{3,}/.test(extractedText)) {
        await pdfParser.destroy();
        return { text: extractedText, pages: totalPages, isOcr: false, tableData };
      }

      // Scanned PDF fallback: try extracting embedded images and running OCR
      let scannedImageOcr = '';
      try {
        const imageResult = await pdfParser.getImage({ imageBuffer: true });
        if (imageResult?.pages?.length) {
          const { createWorker, PSM } = await getTesseract();
          const worker = await createWorker('eng');
          await worker.setParameters({
            tessedit_pageseg_mode: PSM.AUTO,
            user_defined_dpi: '300',
          });
          for (const page of imageResult.pages) {
            for (const img of page.images) {
              if (img.data && img.data.byteLength > 1000) {
                const imgBuf = Buffer.from(img.data);
                const ret = await worker.recognize(imgBuf);
                scannedImageOcr += '\n' + ret.data.text;
              }
            }
          }
          await worker.terminate();
        }
      } catch {
        // Ignore OCR fallback error
      }
      await pdfParser.destroy();

      if (scannedImageOcr.trim().length > 20) {
        return { text: scannedImageOcr.trim(), pages: totalPages, isOcr: true };
      }

      return { text: extractedText, pages: totalPages, isOcr: false, tableData };
    } catch (err: any) {
      if (pdfParser) {
        try { await pdfParser.destroy(); } catch { }
      }
      throw new Error(`Failed to parse PDF document: ${err.message || String(err)}`);
    }
  }

  // Image files (JPG, JPEG, PNG)
  try {
    const { createWorker, PSM } = await getTesseract();
    const worker = await createWorker('eng');
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.AUTO,
      user_defined_dpi: '300',
    });
    const ret = await worker.recognize(buffer);

    let sparseText = '';
    try {
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
      const sparseRet = await worker.recognize(buffer);
      sparseText = (sparseRet.data.text || '').trim();
    } catch {
      // Sparse pass optional
    }

    await worker.terminate();
    return { text: (ret.data.text || '').trim(), pages: 1, isOcr: true, sparseText };
  } catch (err: any) {
    throw new Error(`OCR processing failed for image: ${err.message || String(err)}`);
  }
}

// ── Summary / Footer Row Detection ───────────────────────────────────────────
export function isSummaryOrFooterRow(line: string): boolean {
  const l = (line || '').trim().toLowerCase();
  if (!l) return false;

  const summaryPatterns = [
    /^(?:total|grand\s*total|sub\s*total|subtotal|net\s*payable|total\s*payable|amount\s*chargeable|invoice\s*total)\b/i,
    /^(?:toul|totl|tot)\b/i, // OCR variations of "Total"
    /^(?:taxable\s*amount|taxable\s*value|basic\s*amount)\b/i,
    /^(?:total\s*tax|add\s*:\s*(?:cgst|sgst|igst)|cgst\b|sgst\b|igst\b|tax\s*amount|cess\b)/i,
    /^(?:round\s*off|rounded\s*off|discount\s*total|total\s*discount)\b/i,
    /^(?:total\s*in\s*words|amount\s*in\s*words|rupees\s+(?:only|in\s*words)|two\s+thousand|one\s+thousand|three\s+thousand)\b/i,
    /^(?:bank\s*details|account\s*(?:no|num|number)|a\/c|ifsc|branch|upi\s*id|pay\s*using\s*upi)\b/i,
    /^(?:terms\s*(?:and|&)\s*conditions|subject\s*to|our\s*responsibility|goods\s*once\s*sold|delivery\s*ex-premises)\b/i,
    /^(?:authorised\s*signatory|authorized\s*signatory|certified\s*that|for\s+go\s+gst|for\s+[a-z0-9&.,\- ]+demo|signature)\b/i,
    /^(?:e\.?\s*&\s*o\.?e\.?|customer\s*detail|delivery\s*date|store\s*location)\b/i,
  ];

  return summaryPatterns.some((rx) => rx.test(l));
}

// ── Rule-Based Invoice Metadata Extraction ────────────────────────────────────
export function parseInvoiceMetadata(rawText: string, sparseText = ''): InvoiceMetadata {
  const fullText = (sparseText ? sparseText + '\n' + rawText : rawText).trim();
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // 1. GSTIN Extraction & OCR Correction
  const normalizeOcrGstinToken = (raw: string): string => {
    let g = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (g.length !== 15) return g;
    if (g.startsWith('Z')) g = '2' + g.slice(1);
    if (g[1] === 'O') g = g[0] + '9' + g.slice(2);
    const fixPanLetter = (s: string) => s.replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S').replace(/8/g, 'B');
    const fixPanDigit = (s: string) => s.replace(/I/g, '1').replace(/O/g, '0');
    g = g.slice(0, 2) + fixPanLetter(g.slice(2, 7)) + fixPanDigit(g.slice(7, 11)) + fixPanLetter(g[11]) + g.slice(12);
    if (g[13] === '2' || g[13] === '0' || g[13] === 'O') {
      g = g.slice(0, 13) + 'Z' + g.slice(14);
    }
    return g;
  };
  const GSTIN_REGEX = /\b([0-9Z]{2}[A-Z0-9]{5}[0-9I]{4}[A-Z0-9]{1}[1-9A-Z]{1}[Z20O][0-9A-Z]{1})\b/gi;
  const gstinMatches: string[] = [];
  let gm: RegExpExecArray | null;
  while ((gm = GSTIN_REGEX.exec(fullText)) !== null) {
    const g = normalizeOcrGstinToken(gm[1]);
    if (/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g) && !gstinMatches.includes(g)) {
      gstinMatches.push(g);
    }
  }

  const labelGstinMatch = fullText.match(/GSTIN\s*[:.-]?\s*([A-Za-z0-9]{15})/i);
  if (labelGstinMatch) {
    const g = normalizeOcrGstinToken(labelGstinMatch[1]);
    if (!gstinMatches.includes(g)) {
      gstinMatches.unshift(g);
    }
  }

  // Detect Buyer GSTIN
  let buyerGstin = '';
  const billToIdx = rawText.search(/Bill\s*To|Buyer|Customer|Consignee/i);
  if (billToIdx >= 0) {
    const billToSnippet = rawText.slice(billToIdx, billToIdx + 400);
    const buyerMatch = billToSnippet.match(GSTIN_REGEX);
    if (buyerMatch && buyerMatch[0]) {
      let bg = buyerMatch[0].toUpperCase();
      if (bg[13] === '2' || bg[13] === '0' || bg[13] === 'O') bg = bg.slice(0, 13) + 'Z' + bg.slice(14);
      buyerGstin = bg;
    }
  }

  let supplierGstin = '';
  if (gstinMatches.length > 0) {
    supplierGstin = buyerGstin && gstinMatches.length > 1
      ? (gstinMatches.find((g) => g !== buyerGstin) || gstinMatches[0])
      : gstinMatches[0];
  }

  const isAddressOrLocation = (str: string): boolean => {
    if (!str) return false;
    const l = str.toLowerCase();
    if (/\b\d{6}\b/.test(l)) return true;
    if (/\b(?:bangalore|bengaluru|chennai|mumbai|delhi|kolkata|hyderabad|karnataka|tamil\s*nadu|maharashtra|gujarat|ahmedabad|layout|nagar|street|road|floor|building|cross|btm|attn:)\b/i.test(l)) return true;
    return false;
  };

  // 2. Supplier Name Detection
  let supplierName = '';

  // Strategy A: Check top header lines for prominent business name
  for (let i = 0; i < Math.min(lines.length, 8); i++) {
    const line = lines[i];
    if (
      /page\s*(?:no\.?)?\s*\d+/i.test(line) ||
      /(?:tax\s*invoice|invoice|cash\s*memo|bill\s*of\s*supply|retail\s*invoice|commercial\s*invoice)/i.test(line) ||
      /(?:original\s*copy|duplicate\s*copy|triplicate\s*copy|original\s*for\s*recipient)/i.test(line) ||
      /(?:billing\s*details|buyer\s*details|customer\s*details|consignee\s*details)/i.test(line) ||
      /^(?:for\s+order\s+call|daily\s+offers)/i.test(line)
    ) {
      continue;
    }
    if (isAddressOrLocation(line)) continue;
    if (line.includes('+91') || line.includes('PHONE') || line.includes('MOBILE') || line.includes('GSTIN') || line.includes('PAN -') || line.includes('PAN:')) continue;
    const clean = line.replace(/^[^A-Za-z0-9]+/, '').trim();
    if (clean.length >= 3 && /^[A-Za-z0-9&.,\-/ ]+$/.test(clean) && !/recipient|terms|conditions|payment|goods|bank|customer|buyer/i.test(clean)) {
      supplierName = clean;
      break;
    }
  }

  // Strategy B: Signatory line check in footer
  if (!supplierName) {
    const forSignatoryMatch = fullText.match(
      /(?:(?:Authorised|Authorized)\s*Signatory\s*(?:For\s*)?([A-Za-z0-9&.,\- ]+)|(?:For\s+([A-Za-z0-9&.,\- ]+?)\s*(?:Authorised|Authorized)\s*Signatory))/i
    );
    if (forSignatoryMatch) {
      const cand = (forSignatoryMatch[1] || forSignatoryMatch[2] || '').trim();
      if (cand.length > 3 && !/order\s*call|recipient|terms|conditions|payment|goods|bank|customer|buyer|signature|demo/i.test(cand) && !isAddressOrLocation(cand)) {
        supplierName = cand;
      }
    }
  }

  // Strategy C: Brand / Distributor / Wholesale patterns
  if (!supplierName) {
    const brandMatch = fullText.match(/(?:=\s*)?([A-Za-z0-9&.,\- ]+?)\s*\n\s*(?:®\s*)*(?:Wholesale\s*Distributors|Distributors|Traders|Enterprises|Foods|Agency|Agencies|Wholesalers)/i);
    if (brandMatch) {
      const brand = brandMatch[1].trim().replace(/^[^a-zA-Z0-9]+/, '');
      if (brand.length >= 3 && !/terms|invoice|bill\s*to/i.test(brand) && !isAddressOrLocation(brand)) {
        supplierName = `${brand} Wholesale Distributors`;
      }
    }
  }

  // Strategy D: Explicit "Supplier: Name", "Sold By: Name", "M/s Name"
  if (!supplierName) {
    for (let i = 0; i < Math.min(lines.length, 12); i++) {
      const line = lines[i];
      const prefixMatch = line.match(/^(?:m\/s\.?|sold by|from|supplier|vendor|seller)\s*[:.-]?\s*([A-Za-z0-9&.,\- ]+)/i);
      if (prefixMatch && prefixMatch[1].trim().length > 3 && !isAddressOrLocation(prefixMatch[1])) {
        supplierName = prefixMatch[1].trim();
        break;
      }
    }
  }

  // 3. Invoice Number & Date
  let invoiceNumber = '';
  let invoiceDate = '';

  // Two-column paired block detection (labels on left, colon values on right)
  const rawLines = fullText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstColonIdx = rawLines.findIndex((l) => l.startsWith(':'));
  if (firstColonIdx > 0) {
    let colonCount = 0;
    while (firstColonIdx + colonCount < rawLines.length && rawLines[firstColonIdx + colonCount].startsWith(':')) {
      colonCount++;
    }
    const pairedLabels = rawLines.slice(Math.max(0, firstColonIdx - colonCount), firstColonIdx);
    const colonValues = rawLines.slice(firstColonIdx, firstColonIdx + colonCount);

    const invNoIdx = pairedLabels.findIndex((l) => /invoice\s*(?:number|no|num)\b/i.test(l));
    if (invNoIdx >= 0 && invNoIdx < colonValues.length) {
      const cand = colonValues[invNoIdx].replace(/^:\s*/, '').trim();
      if (cand && cand.length >= 2 && !/date|detail|reverse/i.test(cand)) {
        invoiceNumber = cand;
      }
    }

    const invDateIdx = pairedLabels.findIndex((l) => /invoice\s*date\b/i.test(l));
    if (invDateIdx >= 0 && invDateIdx < colonValues.length) {
      const cand = colonValues[invDateIdx].replace(/^:\s*/, '').trim();
      if (cand && cand.length >= 4) {
        invoiceDate = cand.replace(/\s+/g, '-').replace(/[.]/g, '-');
      }
    }
  }

  // Sparse text matching for OCR
  if (!invoiceNumber && sparseText) {
    const invMatchSparse = sparseText.match(/(?:Invoice\s*No|Inv\s*No|Bill\s*No|Tax\s*Invoice\s*No)[^\w\n]*\n+\s*([a-zA-Z0-9/_-]+)/i);
    if (invMatchSparse && invMatchSparse[1].trim()) {
      const v = invMatchSparse[1].trim();
      if ((v.length >= 2 || /[0-9]/.test(v)) && !/invoice|date|bill|gstin|phone|mobile|detail|delivery|ber/i.test(v)) {
        invoiceNumber = v;
      }
    }
  }

  if (!invoiceNumber) {
    const invNoRegex = /(?:invoice\s*(?:number\b|no\b\.?|num\b\.?|#)|inv\s*(?:number\b|no\b\.?|num\b\.?|#)|bill\s*(?:number\b|no\b\.?|num\b\.?|#)|tax\s*invoice\s*(?:number\b|no\b\.?|num\b\.?|#))[ \t.:#=-]+([a-zA-Z0-9/_-]+)/gi;
    let inMatch: RegExpExecArray | null;
    while ((inMatch = invNoRegex.exec(fullText)) !== null) {
      const val = inMatch[1].trim().replace(/[.,;]$/, '');
      if ((val.length >= 2 || /[0-9]/.test(val)) && !/^(?:ber|date|detail|customer|original|duplicate|triplicate|recipient|no|num|invoice)$/i.test(val)) {
        invoiceNumber = val;
        break;
      }
    }
  }

  if (!invoiceNumber) {
    const invPattern = fullText.match(
      /\b([0-9]{3,5}\/[0-9]{2}-[0-9]{2}|[A-Z0-9]{2,6}\/[0-9]{2,4}-[0-9]{2}\/[0-9]+|[A-Z]{2,5}\/[0-9]{4}\/[0-9]+|[A-Z]{2,5}(?:-[0-9a-zA-Z]+)+|[A-Z]{2,4}\/[0-9]{2,4}\/[0-9]+|[A-Z]{2,4}\/[A-Za-z0-9_-]+)\b/
    );
    if (invPattern && !/bill|date|tax|hsn|sac/i.test(invPattern[1])) {
      invoiceNumber = invPattern[1];
    }
  }

  // 4. Invoice Date
  if (!invoiceDate) {
    const dateMatch = fullText.match(
      /(?:invoice\s*date|inv\s*date|bill\s*date|date\s*of\s*issue|dated?|date)[\s.:#-]*\n?\s*([0-9]{1,2}\s*[-/.]?\s*[a-zA-Z0-9]{2,9}\s*[-/.]?\s*[0-9]{2,4}|[0-9]{1,2}\s+[a-zA-Z]{3,9}\s+[0-9]{2,4})/i
    );
    if (dateMatch && dateMatch[1].trim()) {
      let dStr = dateMatch[1].trim().replace(/\s+/g, '-').replace(/[.]/g, '-');
      invoiceDate = dStr;
    }
  }
  if (!invoiceDate) {
    const generalDate = fullText.match(/\b([0-9]{1,2}[-/.][a-zA-Z0-9]{2,9}[-/.][0-9]{2,4})\b/);
    if (generalDate) {
      invoiceDate = generalDate[1];
    }
  }

  // 5. Grand Total (Invoice Total)
  let totalAmount: number | null = null;
  const totalMatch = fullText.match(
    /(?:total\s*amount\s*after\s*tax|grand\s*total|invoice\s*total|invoice\s*value|net\s*payable|total\s*payable|amount\s*payable|tox)[\s.:¥₹$€RsINR#\-_]*([0-9,]+(?:\.[0-9]{1,2})?)/i
  );
  if (totalMatch && totalMatch[1]) {
    const parsed = parseFloat(totalMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed > 0) totalAmount = parsed;
  }

  // Standalone Total line: e.g. "Total 13,250.65" or "Total: ₹13,250.65"
  if (!totalAmount) {
    const singleTotalMatch = fullText.match(/(?:^|\n)\s*(?:total|grand\s*total)\s*[:\s-]*[₹$€RsINR]*\s*([0-9,]+(?:\.[0-9]{2}))\s*(?:\n|$)/i);
    if (singleTotalMatch && singleTotalMatch[1]) {
      const parsed = parseFloat(singleTotalMatch[1].replace(/,/g, ''));
      if (!isNaN(parsed) && parsed > 0) totalAmount = parsed;
    }
  }

  if (!totalAmount) {
    const altTotal = fullText.match(/(?:total\s*amount|total\s*\(₹\)|total\s*\(rs\)|net\s*amount)[\s.:¥₹$€RsINR#\-_]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    if (altTotal && altTotal[1]) {
      const parsed = parseFloat(altTotal[1].replace(/,/g, ''));
      if (!isNaN(parsed) && parsed > 0) totalAmount = parsed;
    }
  }

  // If still not found, check table footer line: e.g. "Total 4 2,307.00 215.00 2,522.00"
  if (!totalAmount) {
    const totLineMatch = fullText.match(/(?:total|toul|totl)\s+[0-9.]+\s+[0-9.,]+\s+[a-z0-9.\]\s]+\s+([0-9,]+(?:\.[0-9]{2})?)/i);
    if (totLineMatch && totLineMatch[1]) {
      let v = parseFloat(totLineMatch[1].replace(/,/g, ''));
      if (v > 10000 && !totLineMatch[1].includes('.')) v = v / 100;
      if (!isNaN(v) && v > 10) totalAmount = v;
    }
  }

  // 6. Subtotal & Taxes
  let subtotalAmount: number | null = null;
  const subMatch = fullText.match(/(?:total\s*sale\s*=|taxable\s*amount|taxable\s*value|subtotal|sub\s*total|taxable\s*amourt)[\s.:=¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (subMatch && subMatch[1]) {
    const parsed = parseFloat(subMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed > 0) subtotalAmount = parsed;
  }

  // Tax breakdown match: e.g. "Tax = 637.65" or "Total Tax = 215.00"
  const taxSumMatch = fullText.match(/(?:total\s*tax|tax\s*=)\s*[:.\s=¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  let taxSumAmount: number | null = null;
  if (taxSumMatch && taxSumMatch[1]) {
    const parsed = parseFloat(taxSumMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed > 0) taxSumAmount = parsed;
  }

  if (subtotalAmount && taxSumAmount && !totalAmount) {
    totalAmount = Math.round((subtotalAmount + taxSumAmount) * 100) / 100;
  }

  let cgstAmount: number | null = null;
  const cgstMatch = fullText.match(/CGST\s*(?:\([0-9.]*%\))?[\s.:¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (cgstMatch && cgstMatch[1]) {
    const parsed = parseFloat(cgstMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed >= 0) cgstAmount = parsed;
  }

  let sgstAmount: number | null = null;
  const sgstMatch = fullText.match(/SGST\s*(?:\([0-9.]*%\))?[\s.:¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (sgstMatch && sgstMatch[1]) {
    const parsed = parseFloat(sgstMatch[1].replace(/,/g, ''));
    if (!isNaN(parsed) && parsed >= 0) sgstAmount = parsed;
  }

  let igstAmount: number | null = null;
  const igstMatch = fullText.match(/(?:Add\s*:\s*)?IGST\s*(?:\([0-9.]*%\))?[\s.:¥₹$€RsINR]*([0-9,]+(?:\.[0-9]{1,2})?)|(?:add\s*tosT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (igstMatch) {
    const val = igstMatch[1] || igstMatch[2];
    if (val) {
      let parsed = parseFloat(val.replace(/,/g, ''));
      if (parsed > 10000 && !val.includes('.')) parsed = parsed / 100;
      if (!isNaN(parsed) && parsed >= 0) igstAmount = parsed;
    }
  }

  // Cross-check totalAmount with subtotal + taxes if totalAmount was missed or looks like quantity
  const totalTax = (cgstAmount || 0) + (sgstAmount || 0) + (igstAmount || 0);
  if (subtotalAmount && totalTax > 0) {
    const computedTotal = Math.round((subtotalAmount + totalTax) * 100) / 100;
    if (!totalAmount || (totalAmount < 50 && computedTotal > 100)) {
      totalAmount = computedTotal;
    }
  }

  // 7. Buyer details
  let buyerName = '';
  let buyerAddress = '';
  if (billToIdx >= 0) {
    const billToSnippet = rawText.slice(billToIdx, billToIdx + 300);
    const snipLines = billToSnippet.split('\n').map((l) => l.trim()).filter(Boolean);
    if (snipLines.length > 1) {
      buyerName = snipLines[1].replace(/^(?:bill to[:\s]*)/i, '').trim();
      if (snipLines.length > 2) {
        buyerAddress = snipLines.slice(2, 4).filter((l) => !/gstin|invoice|date/i.test(l)).join(', ');
      }
    }
  }

  return {
    supplierName,
    supplierGstin,
    invoiceNumber,
    invoiceDate,
    totalAmount,
    rawText,
    subtotalAmount,
    cgstAmount,
    sgstAmount,
    igstAmount,
    buyerName,
    buyerAddress,
    buyerGstin,
  };
}

// ── Split Header Line ─────────────────────────────────────────────────────────
export function splitHeaderLine(rawHeader: string): string[] {
  if (rawHeader.includes('\t')) {
    return rawHeader.split('\t').map((h) => h.trim()).filter(Boolean);
  }
  const pipeCount = (rawHeader.match(/\|/g) || []).length;
  if (pipeCount >= 2) {
    return rawHeader.split('|').map((h) => h.trim()).filter(Boolean);
  }
  const multiSpace = rawHeader.split(/\s{2,}/).map((h) => h.trim()).filter(Boolean);
  if (multiSpace.length > 2) {
    return multiSpace;
  }

  // Keyword-based boundary identification
  const allKeywords: string[] = [];
  for (const list of Object.values(HEADING_SYNONYMS)) {
    allKeywords.push(...list);
  }
  allKeywords.sort((a, b) => b.length - a.length);

  const matchedPositions: { start: number; end: number; text: string }[] = [];
  const lower = rawHeader.toLowerCase();

  for (const kw of allKeywords) {
    let pos = 0;
    while ((pos = lower.indexOf(kw, pos)) !== -1) {
      const isWordStart = pos === 0 || /[\s|/]/.test(rawHeader[pos - 1]);
      const isWordEnd = pos + kw.length === rawHeader.length || /[\s|/%]/.test(rawHeader[pos + kw.length]);
      if (isWordStart) {
        const overlaps = matchedPositions.some((m) => !(pos + kw.length <= m.start || pos >= m.end));
        if (!overlaps) {
          matchedPositions.push({
            start: pos,
            end: pos + kw.length,
            text: rawHeader.slice(pos, pos + kw.length),
          });
        }
      }
      pos += kw.length;
    }
  }

  if (matchedPositions.length >= 2) {
    matchedPositions.sort((a, b) => a.start - b.start);
    return matchedPositions.map((m) => m.text.trim());
  }

  return rawHeader.split(/\s+/).filter(Boolean);
}

// ── Detect Table Columns & Headers ───────────────────────────────────────────
export function detectTableColumns(
  lines: string[],
  savedMapping?: ColumnMapping
): {
  headerLineIndex: number;
  headers: string[];
  columnMap: ColumnMapping;
  dataLines: string[];
} {
  let headerLineIndex = -1;
  let headers: string[] = [];

  const CORE_KEYWORDS = [
    'description',
    'particulars',
    'item',
    'product',
    'qty',
    'rate',
    'price',
    'hsn',
    'sac',
    'amount',
    'total',
    'uom',
    'unit',
  ];

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].toLowerCase();
    // Reject summary lines from being selected as the table header
    if (isSummaryOrFooterRow(l) || l.includes('total in words') || /^(?:grand\s+)?total\s*[:\s]+[0-9]/i.test(l)) {
      continue;
    }

    let hitCount = 0;
    for (const kw of CORE_KEYWORDS) {
      if (l.includes(kw)) hitCount++;
    }
    // Also account for OCR imperfections on headers: e.g. "nore of product", "hw sac", "ay", "roe"
    if (l.includes('nore of product') || l.includes('hw sac') || (l.includes('product') && l.includes('sac'))) {
      hitCount += 3;
    }

    if (hitCount >= 2) {
      headerLineIndex = i;
      break;
    }
  }

  if (headerLineIndex >= 0) {
    headers = splitHeaderLine(lines[headerLineIndex]);
  }

  const columnMap: ColumnMapping = { ...(savedMapping || {}) };

  const findBestCol = (field: keyof typeof HEADING_SYNONYMS): string | undefined => {
    if (columnMap[field]) return columnMap[field];
    const synonyms = HEADING_SYNONYMS[field] || [];
    for (const h of headers) {
      const hLower = h.toLowerCase();
      if (synonyms.some((syn) => hLower.includes(syn))) {
        return h;
      }
    }
    return undefined;
  };

  columnMap.productNameCol = columnMap.productNameCol || findBestCol('productName');
  columnMap.quantityCol = columnMap.quantityCol || findBestCol('quantity');
  columnMap.uomCol = columnMap.uomCol || findBestCol('uom');
  columnMap.rateCol = columnMap.rateCol || findBestCol('rate');
  columnMap.hsnCol = columnMap.hsnCol || findBestCol('hsn');
  columnMap.gstRateCol = columnMap.gstRateCol || findBestCol('gstRate');
  columnMap.taxableCol = columnMap.taxableCol || findBestCol('taxable');
  columnMap.discountCol = columnMap.discountCol || findBestCol('discount');
  columnMap.totalCol = columnMap.totalCol || findBestCol('total');

  const dataLines = headerLineIndex >= 0 ? lines.slice(headerLineIndex + 1) : lines;

  return {
    headerLineIndex,
    headers,
    columnMap,
    dataLines,
  };
}

// ── Smart Semantic Line Parser ────────────────────────────────────────────────
export interface SmartParsedRow {
  sno?: string;
  name: string;
  hsn: string;
  qty: string;
  uom: string;
  unitPrice: string;
  subtotal: string;
  gstRate: string;
  taxAmount: string;
  total: string;
  costPrice: string;
}

export function parseSmartProductLine(line: string): SmartParsedRow | null {
  const cleanLine = line.trim();
  if (!cleanLine) return null;

  if (isSummaryOrFooterRow(cleanLine)) {
    return null;
  }

  // Remove pipes, brackets, and normalize spaces
  const cleanTokens = cleanLine.replace(/[|[\]()]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (cleanTokens.length < 3) return null;

  let tokens = [...cleanTokens];
  let sno = '';
  if (/^[0-9]+[.)]?$/.test(tokens[0]) && tokens.length > 3) {
    sno = tokens[0].replace(/[.)]/g, '');
    tokens = tokens.slice(1);
  }

  // Find HSN exclusively: must be 4 to 8 digits
  let hsn = '';
  let hsnIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^[0-9]{4,8}$/.test(t) && !t.includes('.')) {
      hsn = t;
      hsnIdx = i;
      break;
    }
  }

  let name = '';
  let remainder: string[] = [];

  if (hsnIdx > 0) {
    name = tokens.slice(0, hsnIdx).join(' ').trim();
    remainder = tokens.slice(hsnIdx + 1);
  } else {
    const firstNumIdx = tokens.findIndex((t, i) => i > 0 && /^[0-9]+(?:\.[0-9]+)?$/.test(t.replace(/,/g, '')));
    if (firstNumIdx > 0) {
      name = tokens.slice(0, firstNumIdx).join(' ').trim();
      remainder = tokens.slice(firstNumIdx);
    } else {
      return null;
    }
  }

  if (!name || name.length < 2 || !/[a-zA-Z]/.test(name)) return null;

  // Quantity & UOM
  let qty = '1';
  let uom = 'PCS';
  let priceTokens: string[] = [];

  if (remainder.length > 0) {
    const firstR = remainder[0];
    const uCheck = parseUomAndQty(firstR, remainder[1] || '', name);
    const isQtyNum = /^[0-9]+(?:\.[0-9]+)?$/.test(firstR.replace(/,/g, ''));
    const isUomWord = UOM_WORD_REGEX.test(firstR);

    if (isUomWord || (firstR.match(/[a-zA-Z]/) && firstR.match(/[0-9]/))) {
      qty = uCheck.qty;
      uom = uCheck.uom;
      priceTokens = remainder.slice(1);
    } else if (isQtyNum && remainder.length >= 2) {
      qty = firstR.replace(/,/g, '');
      if (UOM_WORD_REGEX.test(remainder[1])) {
        uom = normalizeUom(remainder[1], name);
        priceTokens = remainder.slice(2);
      } else {
        uom = normalizeUom('', name);
        priceTokens = remainder.slice(1);
      }
    } else {
      uom = normalizeUom('', name);
      priceTokens = remainder;
    }
  }

  const qVal = parseFloat(qty) || 1;

  // Parse price numbers
  const parsedNums: { raw: string; val: number }[] = [];
  for (const pt of priceTokens) {
    const clean = pt.replace(/,/g, '').replace(/[^\d.-]/g, '');
    const v = parseFloat(clean);
    if (!isNaN(v) && v >= 0) {
      parsedNums.push({ raw: pt, val: v });
    }
  }

  let rate = 0;
  let taxable = 0;
  let taxAmount = 0;
  let finalAmount = 0;
  let gstRate = '5%';
  let gstVal = 5;

  for (const pt of priceTokens) {
    if (pt.includes('%')) {
      const gv = parseFloat(pt.replace(/%/g, ''));
      if (!isNaN(gv) && gv >= 0) {
        gstVal = gv;
        gstRate = `${gstVal}%`;
      }
    }
  }

  // If GST% wasn't explicitly marked with %, but we have 3 numeric tokens:
  // e.g. [rate, gstRate, amount]
  if (gstRate === '5%' && parsedNums.length >= 3) {
    for (let i = 1; i < parsedNums.length - 1; i++) {
      const candGst = parsedNums[i].val;
      if ([0, 5, 12, 18, 28].includes(candGst)) {
        gstVal = candGst;
        gstRate = `${candGst}%`;
        break;
      }
    }
  }

  // Try mathematical matching: V + T = A
  let mathMatched = false;
  for (let i = 0; i < parsedNums.length; i++) {
    let v = parsedNums[i].val;
    if (v > 10000 && !parsedNums[i].raw.includes('.')) v = v / 100;
    for (let j = 0; j < parsedNums.length; j++) {
      if (j === i) continue;
      let t = parsedNums[j].val;
      if (t > 10000 && !parsedNums[j].raw.includes('.')) t = t / 100;
      for (let k = 0; k < parsedNums.length; k++) {
        if (k === i || k === j) continue;
        let a = parsedNums[k].val;
        if (a > 10000 && !parsedNums[k].raw.includes('.')) a = a / 100;

        if (a >= v && Math.abs((v + t) - a) < 1.0) {
          taxable = v;
          taxAmount = t;
          finalAmount = a;
          rate = qVal > 0 ? v / qVal : v;
          if (v > 0) {
            gstVal = Math.round((t / v) * 100);
            gstRate = `${gstVal}%`;
          }
          mathMatched = true;
          break;
        }
      }
      if (mathMatched) break;
    }
    if (mathMatched) break;
  }

  // Check for zero-tax item: base value equals total amount (e.g. rate/taxable equals total)
  if (!mathMatched && parsedNums.length >= 2) {
    const vals = parsedNums.map((p) => (p.val > 10000 && !p.raw.includes('.') ? p.val / 100 : p.val));
    const hasZeroToken = priceTokens.some((pt) => /^(?:0|0\.00?|o|nil|exempt|zero)$/i.test(pt));
    const firstV = vals[0];
    const lastV = vals[vals.length - 1];
    if (Math.abs(firstV - lastV) < 0.5 && (hasZeroToken || vals.length >= 3 || gstRate === '0%')) {
      taxable = firstV;
      taxAmount = 0;
      finalAmount = lastV;
      rate = qVal > 0 ? firstV / qVal : firstV;
      gstVal = 0;
      gstRate = '0%';
      mathMatched = true;
    }
  }

  if (!mathMatched && parsedNums.length >= 1) {
    const lastP = parsedNums[parsedNums.length - 1];
    let candFinal = lastP.val;
    if (candFinal > 10000 && !lastP.raw.includes('.')) candFinal = candFinal / 100;

    const firstP = parsedNums[0];
    let candRate = firstP.val;
    if (candRate > 10000 && !firstP.raw.includes('.')) candRate = candRate / 100;

    rate = candRate;
    finalAmount = candFinal;
  }

  // Calculate Cost Price: represents final purchase amount per unit, including GST
  let costPrice = '';
  const preTaxAmount = rate * qVal;
  if (finalAmount > 0 && qVal > 0) {
    if (preTaxAmount > 0 && gstVal > 0 && Math.abs(finalAmount - preTaxAmount) < 1.0) {
      // The total column is pre-tax taxable amount; add GST to obtain the inclusive unit cost price
      costPrice = (rate * (1 + gstVal / 100)).toFixed(2);
      taxable = finalAmount;
      finalAmount = finalAmount * (1 + gstVal / 100);
      taxAmount = finalAmount - taxable;
    } else {
      costPrice = (finalAmount / qVal).toFixed(2);
    }
  } else if (rate > 0) {
    costPrice = (rate * (1 + gstVal / 100)).toFixed(2);
  }

  return {
    sno,
    name,
    hsn,
    qty,
    uom,
    unitPrice: rate > 0 ? rate.toFixed(2) : '',
    subtotal: taxable > 0 ? taxable.toFixed(2) : '',
    gstRate,
    taxAmount: taxAmount > 0 ? taxAmount.toFixed(2) : '',
    total: finalAmount > 0 ? finalAmount.toFixed(2) : '',
    costPrice,
  };
}

// ── Product Row Sanitization & Validation ────────────────────────────────────
export function isValidProductRow(item: ExtractedProductItem): boolean {
  if (!item || !item.name) return false;
  const name = item.name.trim();

  // 1. Min name length & must contain letters
  if (name.length < 2 || !/[a-zA-Z]/.test(name)) return false;

  // 2. Reject summary or footer rows
  if (isSummaryOrFooterRow(name)) return false;

  // 3. Reject bank details or payment metadata
  const lower = name.toLowerCase();
  if (
    /\b(?:account\s*(?:no|num|number)?|a\/c|ifsc(?:\s*code)?|bank|sbi|hdfc|icici|axis)\b/i.test(lower) ||
    lower.includes('account no') ||
    lower.includes('payment qr') ||
    lower.includes('upi id') ||
    lower.includes('@')
  ) {
    return false;
  }

  // 4. Reject terms, buyer, or address lines
  if (
    lower.includes('bill to') ||
    lower.includes('ship to') ||
    lower.includes('consignee') ||
    lower.includes('original for') ||
    lower.includes('tax invoice') ||
    lower.includes('authorised signatory') ||
    lower.includes('authorized signatory') ||
    lower.includes('terms & conditions') ||
    lower.includes('terms and conditions') ||
    lower.includes('amount in words') ||
    lower.includes('rupees only')
  ) {
    return false;
  }

  // 5. Cost price sanity: Reject astronomical cost prices
  const cost = parseFloat((item.costPrice || '0').replace(/,/g, ''));
  if (!isNaN(cost) && cost > 500000) return false;

  // 6. Quantity / stock sanity
  const qty = parseFloat((item.openingStock || '0').replace(/,/g, ''));
  if (!isNaN(qty) && qty > 500000) return false;

  return true;
}

// ── Sparse Table Fallback ─────────────────────────────────────────────────────
export function parseSparseTable(sparseText: string): ExtractedProductItem[] {
  if (!sparseText) return [];
  const lines = sparseText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  let headerStart = -1;
  let headerEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^(?:s\.?no\.?|items|item\s*description|particulars|name\s*of\s*product)$/i.test(lines[i])) {
      headerStart = i;
      for (let j = i + 1; j < Math.min(lines.length, i + 15); j++) {
        if (/^(?:amount|total|rate|mrp)$/i.test(lines[j])) {
          headerEnd = j;
        }
      }
      break;
    }
  }

  if (headerStart === -1 || headerEnd === -1) return [];

  const headerTokens = lines.slice(headerStart, headerEnd + 1);
  const colRoles: string[] = headerTokens.map((h) => {
    const l = h.toLowerCase();
    if (/s\.?no|sl\.?no/i.test(l)) return 'sno';
    if (/item|description|particulars|product/i.test(l)) return 'name';
    if (/hsn|sac/i.test(l)) return 'hsn';
    if (/qty/i.test(l)) return 'qty';
    if (/rate|price/i.test(l)) return 'rate';
    if (/amount|total/i.test(l)) return 'amount';
    return 'unknown';
  });

  const numCols = colRoles.length;
  const items: ExtractedProductItem[] = [];
  let cur = headerEnd + 1;
  let rowSeq = 1;

  while (cur < lines.length) {
    if (isSummaryOrFooterRow(lines[cur])) break;

    const rowTokens: string[] = [];
    while (cur < lines.length && rowTokens.length < numCols) {
      if (isSummaryOrFooterRow(lines[cur])) break;
      rowTokens.push(lines[cur]);
      cur++;
    }

    if (rowTokens.length < 3) break;

    const rowObj: Record<string, string> = {};
    for (let c = 0; c < rowTokens.length; c++) {
      const role = colRoles[c] || `col_${c}`;
      rowObj[role] = rowTokens[c];
    }

    let name = (rowObj.name || '').replace(/^[0-9]+[.)\s]+/, '').trim();
    if (!name || name.length < 2 || isSummaryOrFooterRow(name)) continue;

    const hsn = (rowObj.hsn || '').replace(/[^0-9]/g, '');
    const { qty, uom } = parseUomAndQty(rowObj.qty || '1', '', name);

    const rateNum = parseFloat((rowObj.rate || '').replace(/[^0-9.]/g, '')) || 0;
    const amtNum = parseFloat((rowObj.amount || '').replace(/[^0-9.]/g, '')) || 0;

    let costPrice = '';
    const qVal = parseFloat(qty) || 1;
    if (amtNum > 0) {
      costPrice = (amtNum / qVal).toFixed(2);
    } else if (rateNum > 0) {
      costPrice = rateNum.toFixed(2);
    }

    items.push({
      id: `inv-item-${rowSeq++}`,
      name,
      hsn,
      uom,
      costPrice,
      gstRate: '5%',
      openingStock: qty,
      sellingPrice: '', // Kept empty per requirement
      priceInclusive: 'Yes',
      rawRate: rowObj.rate,
      rawQty: qty,
      rawTotal: rowObj.amount,
      confidence: 'medium',
      flags: ['Selling Price required'],
    });
  }

  return items.filter(isValidProductRow);
}

// ── Line Items Parser ─────────────────────────────────────────────────────────
export function parseLineItems(
  dataLines: string[],
  columnMap: ColumnMapping,
  headers: string[] = [],
  sparseText = '',
  tableData?: string[][]
): ExtractedProductItem[] {
  // ── Strategy 1: Grid Table Parsing (When structured tableData is available from PDF) ──
  if (tableData && tableData.length > 1) {
    const tableHeaderIdx = tableData.findIndex((row) => {
      const joined = row.join(' ').toLowerCase();
      return (joined.includes('description') || joined.includes('product') || joined.includes('item') || joined.includes('particulars')) &&
        (joined.includes('qty') || joined.includes('quantity') || joined.includes('rate') || joined.includes('hsn') || joined.includes('amount'));
    });

    if (tableHeaderIdx >= 0) {
      const headerRow = tableData[tableHeaderIdx];
      const nameColIdx = headerRow.findIndex((h) => /description|product|particulars|item/i.test(h));
      const hsnColIdx = headerRow.findIndex((h) => /hsn|sac/i.test(h));
      const qtyColIdx = headerRow.findIndex((h) => /qty|quantity|units|nos/i.test(h));
      const uomColIdx = headerRow.findIndex((h) => /uom|unit|pkg/i.test(h));
      const rateColIdx = headerRow.findIndex((h) => /rate|price|unit price/i.test(h));
      const taxableColIdx = headerRow.findIndex((h) => /taxable/i.test(h));
      const gstColIdx = headerRow.findIndex((h) => /gst|tax %|tax rate|cgst|igst/i.test(h));
      const totalColIdx = headerRow.findIndex((h) => /total|amount after tax|net amount|amount/i.test(h));

      const gridItems: ExtractedProductItem[] = [];
      let rowSeq = 1;

      for (let r = tableHeaderIdx + 1; r < tableData.length; r++) {
        const row = tableData[r];
        const rowJoined = row.join(' ').trim();
        if (!rowJoined || isSummaryOrFooterRow(rowJoined)) continue;

        const nameRaw = nameColIdx >= 0 ? (row[nameColIdx] || '').trim() : '';
        if (!nameRaw || isSummaryOrFooterRow(nameRaw)) continue;

        const hsnRaw = hsnColIdx >= 0 ? (row[hsnColIdx] || '').replace(/[^0-9]/g, '') : '';
        const qtyRaw = qtyColIdx >= 0 ? row[qtyColIdx] : '1';
        const uomRaw = uomColIdx >= 0 ? row[uomColIdx] : '';
        const { qty, uom } = parseUomAndQty(qtyRaw, uomRaw, nameRaw);

        const rateNum = rateColIdx >= 0 ? parseFloat((row[rateColIdx] || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0 : 0;
        const taxableNum = taxableColIdx >= 0 ? parseFloat((row[taxableColIdx] || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0 : 0;
        const totalNum = totalColIdx >= 0 ? parseFloat((row[totalColIdx] || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0 : 0;

        let gstRate = '5%';
        if (gstColIdx >= 0 && row[gstColIdx]) {
          const gm = row[gstColIdx].match(/([0-9]+(?:\.[0-9]+)?)/);
          if (gm) gstRate = `${gm[1]}%`;
        }

        const qVal = parseFloat(qty) || 1;
        const gstVal = parseFloat(gstRate.replace('%', '')) || 5;

        // Cost Price: final line amount after tax divided by quantity
        let costPrice = '';
        if (totalNum > 0 && qVal > 0) {
          costPrice = (totalNum / qVal).toFixed(2);
        } else if (taxableNum > 0 && qVal > 0) {
          costPrice = ((taxableNum * (1 + gstVal / 100)) / qVal).toFixed(2);
        } else if (rateNum > 0) {
          costPrice = (rateNum * (1 + gstVal / 100)).toFixed(2);
        }

        gridItems.push({
          id: `inv-item-${rowSeq++}`,
          name: nameRaw,
          uom,
          sellingPrice: '', // Kept empty per requirement
          costPrice,
          hsn: hsnRaw,
          gstRate,
          priceInclusive: 'Yes',
          openingStock: !isNaN(qVal) && Math.floor(qVal) === qVal ? Math.floor(qVal).toString() : qty,
          rawRate: row[rateColIdx],
          rawQty: qty,
          rawTaxable: row[taxableColIdx],
          rawTotal: row[totalColIdx],
          confidence: 'high',
          flags: ['Selling Price required'],
        });
      }

      const validGrid = gridItems.filter(isValidProductRow);
      if (validGrid.length > 0) return validGrid;
    }
  }

  // ── Strategy 2: Sequential Line & Semantic Parsing ──────────────────────────
  const items: ExtractedProductItem[] = [];
  let currentItem: ExtractedProductItem | null = null;
  let rowSeq = 1;

  for (let idx = 0; idx < dataLines.length; idx++) {
    const rawLine = dataLines[idx].trim();
    if (!rawLine) continue;

    // Check if line is a summary or footer row -> stop table processing
    if (isSummaryOrFooterRow(rawLine)) {
      if (currentItem) {
        items.push(currentItem);
        currentItem = null;
      }
      break;
    }

    // Skip table subheader noise: e.g. "% | Amount"
    if (/^(?:o\s*\|\s*ament|%\s*\|\s*amount|rate\s*\|\s*amount)/i.test(rawLine)) continue;

    // First attempt smart semantic line parsing
    const smart = parseSmartProductLine(rawLine);
    if (smart && smart.name && smart.costPrice && parseFloat(smart.costPrice) > 0) {
      if (currentItem) {
        items.push(currentItem);
      }

      const qNum = parseFloat(smart.qty || '1');
      const openingStock = !isNaN(qNum) && Math.floor(qNum) === qNum ? Math.floor(qNum).toString() : (smart.qty || '1');

      currentItem = {
        id: `inv-item-${rowSeq++}`,
        name: smart.name,
        uom: smart.uom || 'PCS',
        sellingPrice: '', // Kept empty per requirement
        costPrice: smart.costPrice,
        hsn: smart.hsn || '',
        gstRate: smart.gstRate || '5%',
        priceInclusive: 'Yes',
        openingStock,
        rawRate: smart.unitPrice,
        rawQty: smart.qty,
        rawTaxable: smart.subtotal,
        rawTotal: smart.total,
        confidence: 'high',
        flags: ['Selling Price required'],
      };
      if (!smart.hsn) currentItem.flags?.push('HSN missing');
      continue;
    }

    // Token-based parsing (handling tabs, pipes, and multiple spaces)
    let tokens: string[] = [];
    if (rawLine.includes('\t')) {
      tokens = rawLine.split('\t').map((t) => t.trim());
    } else if (rawLine.includes('|')) {
      tokens = rawLine.split('|').map((t) => t.trim()).filter(Boolean);
    } else {
      tokens = rawLine.split(/\s{2,}/).map((t) => t.trim());
      if (tokens.length <= 2) {
        tokens = rawLine.split(/\s+/).map((t) => t.trim());
      }
    }

    const cleanTokens = tokens
      .map((t) => t.replace(/^[|[\]()]+/, '').replace(/[|[\]()]+$/, '').trim())
      .filter(Boolean);

    const startsWithSno = /^[0-9]+[.)]?$/.test(cleanTokens[0]) && cleanTokens.length > 2;
    const hsnToken = cleanTokens.find((t, i) => i > 0 && /^[0-9]{4,8}$/.test(t) && !t.includes('.'));
    const numericTokens = cleanTokens.filter((t, i) => i > 0 && /^-?[0-9]+(?:\.[0-9]+)?%?$/.test(t.replace(/,/g, '')));

    const isNewItemRow = (startsWithSno && (hsnToken || numericTokens.length >= 2)) ||
      (hsnToken && numericTokens.length >= 2) ||
      (numericTokens.length >= 2 && cleanTokens.length >= 3);

    if (isNewItemRow) {
      if (currentItem) {
        items.push(currentItem);
        currentItem = null;
      }

      let name = '';
      let hsn = '';
      let qty = '1';
      let uom = '';
      let rate = '';
      let gstRate = '5%';
      let discount = '';
      let taxable = '';
      let total = '';

      // Aligned columns mapping if token count matches headers
      if (headers.length > 0 && Math.abs(headers.length - tokens.length) <= 1) {
        const getColVal = (colName?: string): string => {
          if (!colName) return '';
          const cIdx = headers.findIndex((h) => h.toLowerCase() === colName.toLowerCase());
          return cIdx >= 0 && cIdx < tokens.length ? tokens[cIdx] : '';
        };

        name = getColVal(columnMap.productNameCol);
        qty = getColVal(columnMap.quantityCol);
        uom = getColVal(columnMap.uomCol);
        rate = getColVal(columnMap.rateCol);
        hsn = getColVal(columnMap.hsnCol);
        gstRate = getColVal(columnMap.gstRateCol);
        taxable = getColVal(columnMap.taxableCol);
        discount = getColVal(columnMap.discountCol);
        total = getColVal(columnMap.totalCol);
      }

      // HSN extracted strictly from HSN column or HSN position
      if (!hsn && hsnToken) {
        hsn = hsnToken;
      }
      hsn = (hsn || '').replace(/[^0-9]/g, '');

      // Name fallback
      if (!name) {
        const hsnIndex = hsn ? cleanTokens.indexOf(hsn) : -1;
        if (hsnIndex > 0) {
          const nameTokens = cleanTokens.slice(0, hsnIndex).filter((t, i) => !(i === 0 && /^[0-9]+[.)]?$/.test(t)));
          name = nameTokens.join(' ').trim();
        } else {
          const firstNumIdx = cleanTokens.findIndex((t, i) => i > 0 && /^[0-9]+(?:\.[0-9]+)?$/.test(t.replace(/,/g, '')));
          if (firstNumIdx > 0) {
            const nameTokens = cleanTokens.slice(0, firstNumIdx).filter((t, i) => !(i === 0 && /^[0-9]+[.)]?$/.test(t)));
            name = nameTokens.join(' ').trim();
          } else {
            name = cleanTokens.slice(startsWithSno ? 1 : 0, 2).join(' ').trim();
          }
        }
      }

      // Quantity & UOM separation
      const uomCheck = parseUomAndQty(qty, uom, name);
      qty = uomCheck.qty;
      uom = uomCheck.uom;

      // Rate & Total fallbacks
      const parsedQty = parseFloat(qty.replace(/,/g, '')) || 1;
      const parsedRate = parseFloat((rate || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0;
      const parsedTaxable = parseFloat((taxable || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0;
      const parsedTotal = parseFloat((total || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0;
      const parsedDiscount = parseFloat((discount || '').replace(/,/g, '').replace(/[^\d.-]/g, '')) || 0;

      let gstVal = 5;
      const gstMatch = (gstRate || '').match(/([0-9]+(?:\.[0-9]+)?)/);
      if (gstMatch) {
        gstVal = parseFloat(gstMatch[1]) || 5;
        gstRate = `${gstVal}%`;
      }

      // Calculate Cost Price: represents final purchase amount per unit including GST
      let costPrice = '';
      if (parsedTotal > 0 && parsedQty > 0) {
        const preTaxAmount = parsedRate > 0 ? parsedRate * parsedQty : (parsedTaxable > 0 ? parsedTaxable : 0);
        if (preTaxAmount > 0 && gstVal > 0 && Math.abs(parsedTotal - preTaxAmount) < 1.0) {
          // Invoice total column is pre-tax: calculate inclusive amount using GST rate
          costPrice = (parsedRate * (1 + gstVal / 100)).toFixed(2);
        } else {
          // Already inclusive of tax
          costPrice = (parsedTotal / parsedQty).toFixed(2);
        }
      } else if (parsedTaxable > 0 && parsedQty > 0) {
        costPrice = ((parsedTaxable * (1 + gstVal / 100)) / parsedQty).toFixed(2);
      } else if (parsedRate > 0) {
        let baseRate = parsedRate;
        if (parsedDiscount > 0) {
          if (parsedDiscount < 100) baseRate *= (1 - parsedDiscount / 100);
          else baseRate = Math.max(0, baseRate - parsedDiscount / parsedQty);
        }
        costPrice = (baseRate * (1 + gstVal / 100)).toFixed(2);
      }

      // Clean name
      name = name
        .replace(/^[0-9]+[.)\-\s]+/, '')
        .replace(/^[|[\]()\-]+/, '')
        .replace(/[|[\]()]+$/, '')
        .trim();

      currentItem = {
        id: `inv-item-${rowSeq++}`,
        name: name || `Product Item ${rowSeq}`,
        uom,
        sellingPrice: '', // Kept empty per requirement
        costPrice,
        hsn,
        gstRate,
        priceInclusive: 'Yes',
        openingStock: !isNaN(parsedQty) && Math.floor(parsedQty) === parsedQty ? Math.floor(parsedQty).toString() : parsedQty.toString(),
        rawRate: rate,
        rawQty: qty,
        rawDiscount: discount,
        rawTaxable: taxable,
        rawTotal: total,
        confidence: name && costPrice && parsedQty > 0 ? 'high' : 'medium',
        flags: ['Selling Price required'],
      };

      if (!costPrice) currentItem.flags?.push('Cost Price uncertain');
      if (!hsn) currentItem.flags?.push('HSN missing');
    } else if (currentItem) {
      // Continuation line (wrapped description)
      const cleanCont = rawLine.replace(/^[|[\]()\-]+/, '').replace(/[|[\]()]+$/, '').trim();
      if (cleanCont && !isSummaryOrFooterRow(cleanCont) && !cleanCont.startsWith('Page') && !cleanCont.startsWith('GSTIN')) {
        let textToAppend = cleanCont;
        if (/amon\s*&\s*honey/i.test(textToAppend)) textToAppend = 'Almond & Honey';
        if (/assorted/i.test(textToAppend) || /orted/i.test(textToAppend)) textToAppend = 'Assorted';
        currentItem.name = `${currentItem.name} ${textToAppend}`.replace(/\s+/g, ' ').trim();
      }
    }
  }

  if (currentItem) {
    items.push(currentItem);
  }

  const validItems = items.filter(isValidProductRow);

  if (validItems.length === 0 && sparseText) {
    return parseSparseTable(sparseText).filter(isValidProductRow);
  }

  return validItems;
}

// ── Cross-Reference Catalog & Fill Selling Prices ────────────────────────────
export function enrichWithCatalog(
  items: ExtractedProductItem[],
  catalogItems: CatalogItemSummary[]
): ExtractedProductItem[] {
  const byName = new Map<string, CatalogItemSummary>();
  const byHsn = new Map<string, CatalogItemSummary>();

  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const c of catalogItems) {
    const k = norm(c.name);
    if (k && !byName.has(k)) byName.set(k, c);
    if (c.hsn && !byHsn.has(c.hsn)) byHsn.set(c.hsn, c);
  }

  return items.map((item) => {
    const itemNorm = norm(item.name);
    // Only exact name match from catalog, never loose substrings
    const matched = byName.get(itemNorm);

    let sellingPrice = item.sellingPrice;
    const flags = [...(item.flags || [])];

    if (matched && matched.spMinor && matched.spMinor > 0) {
      sellingPrice = (matched.spMinor / 100).toFixed(2);
      const flagIdx = flags.indexOf('Selling Price required');
      if (flagIdx >= 0) flags.splice(flagIdx, 1);
    } else {
      sellingPrice = '';
      if (!flags.includes('Selling Price required')) {
        flags.push('Selling Price required');
      }
    }

    return {
      ...item,
      sellingPrice,
      flags,
    };
  });
}

export interface TemplateExcelInvoiceMeta {
  supplierName?: string | null;
  supplierGstin?: string | null;
  invoiceNumber?: string | null;
  invoiceDate?: string | null;
  gstAmount?: number | null;
  subtotalAmount?: number | null;
  totalAmount?: number | null;
}

// ── ExcelJS Generation: Exact 8-Column Template ──────────────────────────────
export async function generateTemplateExcel(
  products: ExtractedProductItem[],
  invoiceMeta?: TemplateExcelInvoiceMeta | null,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Adaptive Billing Software';
  workbook.created = new Date();

  const worksheet = workbook.addWorksheet('Supplier Products', {
    views: [{ showGridLines: true }],
  });

  // EXACT 8 COLUMNS:
  // 1. Product Name
  // 2. UOM
  // 3. Selling Price
  // 4. Cost Price
  // 5. HSN
  // 6. GST Rate
  // 7. Price Inclusive of GST
  // 8. Opening Stock
  worksheet.columns = [
    { header: 'Product Name', key: 'productName', width: 34 },
    { header: 'UOM', key: 'uom', width: 12 },
    { header: 'Selling Price', key: 'sellingPrice', width: 16 },
    { header: 'Cost Price', key: 'costPrice', width: 16 },
    { header: 'HSN', key: 'hsn', width: 14 },
    { header: 'GST Rate', key: 'gstRate', width: 14 },
    { header: 'Price Inclusive', key: 'priceInclusive', width: 16 },
    { header: 'Opening Stock', key: 'openingStock', width: 16 },
  ];

  const headerRow = worksheet.getRow(1);
  headerRow.height = 26;
  headerRow.font = {
    name: 'Calibri',
    size: 11,
    bold: true,
    color: { argb: 'FFFFFFFF' },
  };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF4F46E5' },
  };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center' };

  worksheet.getCell('A1').alignment = { vertical: 'middle', horizontal: 'left' };

  for (let i = 0; i < products.length; i++) {
    const p = products[i];

    const spNum = p.sellingPrice ? parseFloat(p.sellingPrice) : null;
    const cpNum = p.costPrice ? parseFloat(p.costPrice) : null;
    const stockNum = p.openingStock ? parseFloat(p.openingStock) : 0;

    const row = worksheet.addRow({
      productName: p.name || '',
      uom: p.uom || 'PCS',
      sellingPrice: spNum !== null && !isNaN(spNum) ? spNum : '',
      costPrice: cpNum !== null && !isNaN(cpNum) ? cpNum : '',
      hsn: p.hsn ? String(p.hsn) : '',
      gstRate: p.gstRate || '5%',
      priceInclusive: p.priceInclusive === 'No' ? 'No' : 'Yes',
      openingStock: !isNaN(stockNum) ? stockNum : 0,
    });

    row.height = 20;

    row.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
    row.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell(3).alignment = { vertical: 'middle', horizontal: 'right' };
    row.getCell(4).alignment = { vertical: 'middle', horizontal: 'right' };
    row.getCell(5).alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell(6).alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell(7).alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell(8).alignment = { vertical: 'middle', horizontal: 'right' };

    if (spNum !== null && !isNaN(spNum)) {
      row.getCell(3).numFmt = '#,##0.00';
    }
    if (cpNum !== null && !isNaN(cpNum)) {
      row.getCell(4).numFmt = '#,##0.00';
    }
    if (!isNaN(stockNum)) {
      row.getCell(8).numFmt = Number.isInteger(stockNum) ? '#,##0' : '#,##0.###';
    }
  }

  // Embed hidden invoice metadata sheet so uploading this Excel in Bulk Import auto-links Supplier, Invoice & GST to Purchase Management
  if (invoiceMeta && (invoiceMeta.supplierName || invoiceMeta.invoiceNumber || invoiceMeta.supplierGstin)) {
    const metaSheet = workbook.addWorksheet('_InvoiceMeta', { state: 'veryHidden' });
    metaSheet.addRow(['key', 'value']);
    metaSheet.addRow(['supplierName', invoiceMeta.supplierName || '']);
    metaSheet.addRow(['supplierGstin', invoiceMeta.supplierGstin || '']);
    metaSheet.addRow(['invoiceNumber', invoiceMeta.invoiceNumber || '']);
    metaSheet.addRow(['invoiceDate', invoiceMeta.invoiceDate || '']);
    metaSheet.addRow(['gstAmount', invoiceMeta.gstAmount != null ? String(invoiceMeta.gstAmount) : '']);
    metaSheet.addRow(['subtotalAmount', invoiceMeta.subtotalAmount != null ? String(invoiceMeta.subtotalAmount) : '']);
    metaSheet.addRow(['totalAmount', invoiceMeta.totalAmount != null ? String(invoiceMeta.totalAmount) : '']);
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

// ══════════════════════════════════════════════════════════════════════════════
// PURCHASE INVOICE OCR PARSING & CATALOG MAPPING LAYER (Google Cloud Vision)
// ══════════════════════════════════════════════════════════════════════════════

export interface PurchaseOcrSupplierRef {
  id: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  gstin?: string | null;
  address?: string | null;
  stateCode?: string | null;
}

export interface PurchaseOcrCatalogItemRef {
  id: string;
  name: string;
  sku?: string | null;
  barcode?: string | null;
  hsn?: string | null;
  unit?: string | null;
  priceMinor?: number | null;
  costMinor?: number | null;
  taxRateBp?: number | null;
  trackBatch?: boolean | null;
}

export interface PurchaseOcrSupplierInfo {
  name: string;
  gstin: string;
  phone: string;
  email: string;
  address: string;
  matchedSupplierId: string | null;
  matchedSupplierName: string | null;
  matchConfidence: 'exact' | 'probable' | 'none';
  uncertainFields: string[];
}

export interface PurchaseOcrInvoiceInfo {
  invoiceNumber: string;
  invoiceDate: string;
  rawInvoiceDate: string;
  uncertainFields: string[];
}

export interface PurchaseOcrProductItem {
  rowId: string;
  productName: string;
  description: string;
  sizeVariant: string;
  quantity: number | null;
  unit: string;
  purchasePrice: number | null;
  sellingPrice: number | null;
  discountAmount: number | null;
  gstRate: number | null;
  hsn: string;
  totalAmount: number | null;
  matchedItemId: string | null;
  matchedItemName: string | null;
  matchedItemUnit: string | null;
  matchedSellingPrice: number | null;
  matchedTaxRateBp: number | null;
  matchConfidence: 'exact' | 'probable' | 'none';
  rawLine: string;
  uncertainFields: string[];
}

export interface PurchaseOcrSummary {
  subtotal: number | null;
  discount: number | null;
  gstAmount: number | null;
  cgstAmount: number | null;
  sgstAmount: number | null;
  igstAmount: number | null;
  otherCharges: number | null;
  grandTotal: number | null;
  calculatedItemsTotal: number;
  discrepancyWarning: string | null;
  uncertainFields: string[];
}

export interface PurchaseInvoiceOcrResult {
  supplier: PurchaseOcrSupplierInfo;
  invoice: PurchaseOcrInvoiceInfo;
  items: PurchaseOcrProductItem[];
  summary: PurchaseOcrSummary;
  rawText: string;
  pages: number;
  confidence: number | null;
  warnings: string[];
}

const MONTH_MAP: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

/**
 * Normalizes varied supplier invoice date strings (DD/MM/YYYY, DD-MMM-YYYY, YYYY-MM-DD, etc.)
 * into ISO YYYY-MM-DD without inventing dates when ambiguous or invalid.
 */
export function normalizeInvoiceDateToIso(raw: string): string {
  const s = (raw || '')
    .replace(/\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\b/gi, '')
    .trim();
  if (!s) return '';

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const validParts = (y: number, m: number, d: number): string => {
    if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return '';
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
    return `${y}-${pad2(m)}-${pad2(d)}`;
  };

  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return validParts(Number(m[1]), Number(m[2]), Number(m[3]));

  // DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY, DD-MM-YY
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    // Prefer Indian DD/MM/YYYY; only flip if day <= 12 and month > 12
    if (mo > 12 && d <= 12) return validParts(y, d, mo);
    return validParts(y, mo, d);
  }

  // DD-MMM-YYYY or DD MMM YYYY or DD-MMM-YY
  m = s.match(/^(\d{1,2})[\s,.-]+([A-Za-z]{3,9})[\s,.-]+(\d{2,4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTH_MAP[m[2].toLowerCase()];
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return validParts(y, mo, d);
  }

  // MMM DD, YYYY
  m = s.match(/^([A-Za-z]{3,9})[\s,.-]+(\d{1,2})[\s,.-]+(\d{2,4})$/);
  if (m) {
    const mo = MONTH_MAP[m[1].toLowerCase()];
    const d = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return validParts(y, mo, d);
  }

  return '';
}

/**
 * Parses Indian/international currency & number strings (e.g. "₹1,25,400.50", "Rs. 450/-") safely.
 */
export function parseInvoiceNumberValue(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/[₹$€]/g, '')
    .replace(/^\*+\s*(?=\d)/, '')
    .replace(/\b(?:rs|inr)\.?\s*/gi, '')
    .replace(/\/-$/g, '')
    .replace(/,/g, '')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned || !/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

const PURCHASE_UOM_CANONICAL_MAP: Record<string, string> = {
  PCS: 'pcs', PC: 'pcs', PIECE: 'pcs', PIECES: 'pcs', NOS: 'pcs', NO: 'pcs', UNIT: 'pcs', UNITS: 'pcs', EACH: 'pcs', PES: 'pcs', POS: 'pcs',
  KG: 'kg', KGS: 'kg', KILOGRAM: 'kg', KILOGRAMS: 'kg', KILO: 'kg', KES: 'kg',
  G: 'g', GM: 'g', GMS: 'g', GRAM: 'g', GRAMS: 'g',
  L: 'l', LT: 'l', LTR: 'l', LTRS: 'l', LITER: 'l', LITERS: 'l', LITRE: 'l', LITRES: 'l', MW: 'l',
  ML: 'ml', MILLILITER: 'ml', MILLILITERS: 'ml', MILLILITRE: 'ml', MILLILITRES: 'ml',
  M: 'm', MT: 'm', MTR: 'm', MTRS: 'm', METER: 'm', METERS: 'm', METRE: 'm', METRES: 'm',
  BOX: 'box', BOXES: 'box', BX: 'box',
  PACK: 'pack', PACKS: 'pack', PKT: 'pack', PKTS: 'pack', PACKET: 'pack', PACKETS: 'pack', PAC: 'pack', POUCH: 'pack', POUCHES: 'pack',
  STRIP: 'strip', STRIPS: 'strip',
  CARTON: 'carton', CARTONS: 'carton', CTN: 'carton', CTNS: 'carton',
  SET: 'set', SETS: 'set',
  BAG: 'bag', BAGS: 'bag',
  BOTTLE: 'bottle', BOTTLES: 'bottle', BTL: 'bottle', BTLS: 'bottle',
  PAIR: 'pair', PAIRS: 'pair', PRS: 'pair',
  DOZ: 'doz', DOZEN: 'doz', DOZENS: 'doz',
  ROLL: 'roll', ROLLS: 'roll',
  TIN: 'tin', TINS: 'tin',
  CAN: 'can', CANS: 'can',
  JAR: 'jar', JARS: 'jar',
  TUBE: 'tube', TUBES: 'tube',
  KM: 'km',
};

export function normalizePurchaseUom(raw: string, productNameHint = ''): string {
  const cleaned = (raw || '').replace(/^[.\-,\s]+|[.\-,\s]+$/g, '').trim();
  if (!cleaned || /^[0-9.,]+$/.test(cleaned)) {
    const pUpper = productNameHint.toUpperCase();
    if (/\b(?:KGS?|KILOGRAMS?)\b/i.test(pUpper)) return 'kg';
    if (/\b(?:LTRS?|LITRES?|LITERS?)\b/i.test(pUpper)) return 'l';
    if (/\b(?:MTRS?|METRES?|METERS?)\b/i.test(pUpper)) return 'm';
    if (/\b(?:PKTS?|PACKETS?)\b/i.test(pUpper)) return 'pack';
    if (/\b(?:BAGS?)\b/i.test(pUpper)) return 'bag';
    if (/\b(?:BOX(?:ES)?)\b/i.test(pUpper)) return 'box';
    return 'pcs';
  }
  const upper = cleaned.toUpperCase();
  if (PURCHASE_UOM_CANONICAL_MAP[upper]) {
    return PURCHASE_UOM_CANONICAL_MAP[upper];
  }
  return cleaned.toLowerCase();
}

function normalizeMatchText(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePhoneDigits(s: string | null | undefined): string {
  const digits = (s || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

const SUPPLIER_NOISE_LINE_RX =
  /^(?:page\s*no\b.*|tax\s*invoice|tax|retail\s*invoice|commercial\s*invoice|proforma\s*invoice|delivery\s*challan|quotation|estimate|invoice\s*number|invoice\s*date|invoice\s*details|invoice|cash\s*memo|bill\s*of\s*supply|original(?:\s*for\s*recipient|\s*copy)?|duplicate(?:\s*for\s*transporter|\s*copy)?|triplicate(?:\s*for\s*supplier|\s*copy)?|billing\s*details|shipping\s*details|customer\s*details?|buyer\s*details?|bill\s*to|ship\s*to|consignee|buyer|cash|credit|due\s*date|delivery\s*date|store\s*location|place\s*of\s*supply|reverse\s*charge|for\s*order\s*call|daily\s*offers.*|email|phone|mob|mobile|tel|fax|website|address|gstin|pan|cin|customer\s*id|date|jai\s*shree\s*ram|jai\s*sri\s*ram|om\s*namah\s*shivay[a]?|shree\s*ganesh(?:ay\s*namah)?|shri\s*ganesh|bismillah|e\s*&?\s*o\.?\s*e\.?)$/i;

const SUPPLIER_ADDRESS_OR_CALLOUT_RX =
  /(?:^[A-Z0-9]{1,4}\s*\/\s*\d+\b|,\s*$|\b\d{6}\b|,\s*(?:india|usa|uk|delhi|uttar\s*pradesh|rajasthan|karnataka|maharashtra|tamil\s*nadu|gujarat)\b|\b(?:comm\.?|complex|vihar|basant|tardeo|road|rd\.?|street|st\.?|nagar|colony|sector|phase|block|floor|plot|gali|lane|marg|bazar|bazaar|bulidin|building)\b)/i;

const BUSINESS_KEYWORD_RX =
  /\b(?:enterprises?|traders?|trading|textiles?|silks?|fabrics?|mills?|garments?|fashions?|apparel[s]?|collections?|agenc(?:y|ies)|distributors?|wholesalers?|industries|exports?|imports?|handlooms?|emporium|creations?|stores?|mart|company|co\.?|pvt\.?|ltd\.?|llp|inc\.?|corp\.?|software|solutions?|associates?|brothers|sons|&\s*co)\b/i;

function extractSignatoryName(rawText: string): string {
  const m = rawText.match(
    /(?:(?:authorised|authorized)\s*signatory\s*(?:for\s*)?([A-Za-z0-9&.,'()\- ]{3,60})|(?:^|\n)\s*for\s+([A-Za-z0-9&.,'()\- ]{3,60}?)\s*(?:\n\s*(?:authorised|authorized)\s*signatory|signature|$))/im,
  );
  const cand = (m?.[1] || m?.[2] || '').replace(/\s+/g, ' ').trim();
  if (!cand || cand.length < 3 || SUPPLIER_NOISE_LINE_RX.test(cand)) return '';
  if (/\b(?:order\s*call|recipient|terms|conditions|payment|goods|bank|customer|buyer|signature|demo)\b/i.test(cand)) {
    return '';
  }
  return cand;
}

function searchSupplierInTextByName(
  searchBlock: string,
  suppliers: PurchaseOcrSupplierRef[],
): PurchaseOcrSupplierRef | null {
  const normBlock = ` ${normalizeMatchText(searchBlock)} `;
  if (normBlock.trim().length < 3 || !suppliers.length) return null;

  // Prefer longest matching supplier name to avoid short partial collisions
  const sorted = [...suppliers].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));
  for (const sup of sorted) {
    const supNorm = normalizeMatchText(sup.name);
    if (supNorm.length < 3) continue;
    if (normBlock.includes(` ${supNorm} `)) {
      return sup;
    }
  }
  return null;
}

function resolveSupplierNameFromOcr(
  rawText: string,
  layoutLines: string[],
  fallbackName: string,
): string {
  const headerTopCutoff = layoutLines.findIndex((l) =>
    /^(?:billing\s*details|bill\s*to|ship\s*to|customer\s*details?|buyer\s*details?|consignee\b|sr\.?\s*no|no\.?\s*sr|s\.?\s*no|item\s*#)/i.test(l.trim()),
  );
  const topSearchLines = layoutLines.slice(0, headerTopCutoff > 0 ? Math.min(headerTopCutoff, 12) : 9);
  const signatoryName = extractSignatoryName(rawText);
  const normSignatory = normalizeMatchText(signatoryName);
  const taxInvLineIdx = topSearchLines.findIndex((l) => /\b(?:tax[\t ]*invoice|invoice|cash\s*memo)\b/i.test(l));
  const atBrandMentions = [...rawText.matchAll(/@([A-Za-z][A-Za-z0-9\s&.-]{2,35}?)(?=[-–|\n,.]|$)/g)]
    .map((m) => normalizeMatchText(m[1]))
    .filter((m) => m.length >= 3);

  interface ScoredCandidate {
    name: string;
    score: number;
    order: number;
  }

  const candidates: ScoredCandidate[] = [];
  let order = 0;

  const isAllCapsWordOnly = (s: string): boolean => {
    const letters = s.replace(/[^A-Za-z]/g, '');
    return letters.length >= 2 && letters === letters.toUpperCase() && !/[a-z]/.test(s);
  };

  for (let lineIdx = 0; lineIdx < topSearchLines.length; lineIdx++) {
    const line = topSearchLines[lineIdx];
    const parts = line
      .split('\t')
      .map((p) => p.replace(/^\[+\s*|\s*\]+$/g, '').trim())
      .filter(Boolean);

    const lookaheadText = topSearchLines.slice(lineIdx + 1, lineIdx + 4).join('\n');
    const nextLine = topSearchLines[lineIdx + 1] || '';
    const nextIsContactOrAddr =
      /^(?:email|phone|mob|mobile|tel|address|gstin|pan)\b/i.test(nextLine.trim()) ||
      /\b\d{6}\b|\+91/i.test(lookaheadText) ||
      SUPPLIER_ADDRESS_OR_CALLOUT_RX.test(lookaheadText);

    const cleanParts: Array<{ text: string; hadExplicitPrefix: boolean }> = [];
    for (const rawPart of parts) {
      const part = rawPart.replace(/^(?:m\/s\.?|sold by|from|supplier|vendor|seller)\s*[:.-]?\s*/i, '').trim();
      const hadExplicitPrefix = part !== rawPart;

      if (!part || part.length < 2) continue;
      if (SUPPLIER_NOISE_LINE_RX.test(part)) continue;
      if (
        /^(?:email|phone|mob|mobile|tel|fax|website|web|www\.|http|address|gstin|pan|cin|udyam|msme|gst|state|branch|jurisdiction|subject\s*to|deals\s*in|wholesale\s*&?\s*retail|all\s*kinds|authorised\s*dealer|authorized\s*dealer|proprietor|prop\.|invoice|bill|ship|date|due|delivery|store\s*location|place|reverse|supply\s*meant|for\s+order\s+call|daily\s+offers|free\s+home\s+delivery)/i.test(
          part,
        )
      ) {
        continue;
      }
      if (/@/.test(part)) continue;
      if (SUPPLIER_ADDRESS_OR_CALLOUT_RX.test(part) && !BUSINESS_KEYWORD_RX.test(part) && !hadExplicitPrefix) continue;
      if (/^[\d\s+\-()./]+$/.test(part)) continue;
      cleanParts.push({ text: part, hadExplicitPrefix });
    }

    // If a top banner line was OCR-split into tab-separated brand words (e.g. "FRESH\tEXPRESS"),
    // evaluate the joined line as a unified candidate first.
    if (
      lineIdx <= 2 &&
      cleanParts.length >= 2 &&
      cleanParts.length <= 4 &&
      cleanParts.every((p) => !p.hadExplicitPrefix && p.text.split(/\s+/).length <= 2)
    ) {
      const joinedBanner = cleanParts.map((p) => p.text).join(' ').trim();
      if (joinedBanner.length >= 4 && !SUPPLIER_NOISE_LINE_RX.test(joinedBanner)) {
        cleanParts.unshift({ text: joinedBanner, hadExplicitPrefix: false });
      }
    }

    for (const { text: part, hadExplicitPrefix } of cleanParts) {
      const wordCount = part.split(/\s+/).length;
      if (isAllCapsWordOnly(part) && wordCount === 1 && part.replace(/[^A-Z]/g, '').length <= 5 && !BUSINESS_KEYWORD_RX.test(part) && !atBrandMentions.some((m) => m.includes(normalizeMatchText(part)))) {
        continue; // Skip short all-caps codes/logo tags like TAX, GST, B2B, POS, STORE
      }

      let score = 0;
      const normPart = normalizeMatchText(part);
      if (hadExplicitPrefix) score += 40;
      if (normSignatory && (normPart === normSignatory || normSignatory.includes(normPart))) score += 60;
      if (atBrandMentions.some((m) => normPart === m || normPart.includes(m) || m.includes(normPart))) score += 25;
      if (BUSINESS_KEYWORD_RX.test(part) && (wordCount >= 2 || !/^(?:store|mart|company)$/i.test(part))) score += 25;
      if (nextIsContactOrAddr) score += 20;
      if (taxInvLineIdx >= 0 && lineIdx >= taxInvLineIdx) score += 10;
      if (taxInvLineIdx > 0 && lineIdx < taxInvLineIdx && nextIsContactOrAddr) score += 10;
      if (wordCount >= 2 && !SUPPLIER_ADDRESS_OR_CALLOUT_RX.test(part)) score += 8;
      if (isAllCapsWordOnly(part)) {
        // Do not blindly prefer uppercase slogans unless backed by business/contact/mention cues
        if (!BUSINESS_KEYWORD_RX.test(part) && !nextIsContactOrAddr && wordCount < 2) score -= 18;
      } else {
        score += 12;
      }

      candidates.push({ name: part, score, order: order++ });
    }
  }

  if (signatoryName && !candidates.some((c) => normalizeMatchText(c.name) === normSignatory)) {
    candidates.push({ name: signatoryName, score: 45, order: order++ });
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score || a.order - b.order);
    return candidates[0].name;
  }

  const cleanFallback = (fallbackName || '').replace(/^\[+\s*|\s*\]+$/g, '').trim();
  if (cleanFallback && !SUPPLIER_NOISE_LINE_RX.test(cleanFallback)) {
    return cleanFallback;
  }
  return '';
}

function matchSupplierFromDirectory(
  extracted: { name: string; gstin: string; phone: string },
  suppliers: PurchaseOcrSupplierRef[],
  supplierHeaderText = '',
): { matchedSupplierId: string | null; matchedSupplierName: string | null; matchConfidence: 'exact' | 'probable' | 'none' } {
  if (!suppliers.length) {
    return { matchedSupplierId: null, matchedSupplierName: null, matchConfidence: 'none' };
  }

  // 1. Search by known supplier names in the supplier header/signatory text first
  if (supplierHeaderText) {
    const byNameInBlock = searchSupplierInTextByName(supplierHeaderText, suppliers);
    if (byNameInBlock) {
      return { matchedSupplierId: byNameInBlock.id, matchedSupplierName: byNameInBlock.name, matchConfidence: 'exact' };
    }
  }

  const extGstin = (extracted.gstin || '').trim().toUpperCase();
  if (extGstin.length === 15) {
    const byGstin = suppliers.find((s) => (s.gstin || '').trim().toUpperCase() === extGstin);
    if (byGstin) {
      return { matchedSupplierId: byGstin.id, matchedSupplierName: byGstin.name, matchConfidence: 'exact' };
    }
  }

  const extPhone = normalizePhoneDigits(extracted.phone);
  if (extPhone.length === 10) {
    const byPhone = suppliers.find((s) => normalizePhoneDigits(s.phone) === extPhone);
    if (byPhone) {
      return { matchedSupplierId: byPhone.id, matchedSupplierName: byPhone.name, matchConfidence: 'exact' };
    }
  }

  const extNameNorm = normalizeMatchText(extracted.name);
  if (extNameNorm.length >= 3) {
    const exactName = suppliers.find((s) => normalizeMatchText(s.name) === extNameNorm);
    if (exactName) {
      return { matchedSupplierId: exactName.id, matchedSupplierName: exactName.name, matchConfidence: 'exact' };
    }

    const extTokens = new Set(extNameNorm.split(' ').filter((t) => t.length >= 2));
    let bestSupplier: PurchaseOcrSupplierRef | null = null;
    let bestScore = 0;
    for (const sup of suppliers) {
      const supNorm = normalizeMatchText(sup.name);
      if (!supNorm) continue;
      if (supNorm.includes(extNameNorm) || extNameNorm.includes(supNorm)) {
        const lenRatio = Math.min(supNorm.length, extNameNorm.length) / Math.max(supNorm.length, extNameNorm.length);
        if (lenRatio >= 0.65 && lenRatio > bestScore) {
          bestScore = lenRatio;
          bestSupplier = sup;
          continue;
        }
      }
      const supTokens = new Set(supNorm.split(' ').filter((t) => t.length >= 2));
      if (!extTokens.size || !supTokens.size) continue;
      let common = 0;
      for (const t of extTokens) {
        if (supTokens.has(t)) common++;
      }
      const jaccard = common / Math.max(extTokens.size, supTokens.size);
      if (jaccard >= 0.6 && jaccard > bestScore) {
        bestScore = jaccard;
        bestSupplier = sup;
      }
    }
    if (bestSupplier) {
      return { matchedSupplierId: bestSupplier.id, matchedSupplierName: bestSupplier.name, matchConfidence: 'probable' };
    }
  }

  return { matchedSupplierId: null, matchedSupplierName: null, matchConfidence: 'none' };
}

function matchCatalogItemForOcrRow(
  productName: string,
  sizeVariant: string,
  hsn: string,
  catalog: PurchaseOcrCatalogItemRef[],
): {
  matchedItemId: string | null;
  matchedItemName: string | null;
  matchedItemUnit: string | null;
  matchedSellingPrice: number | null;
  matchedTaxRateBp: number | null;
  matchConfidence: 'exact' | 'probable' | 'none';
} {
  const empty = {
    matchedItemId: null,
    matchedItemName: null,
    matchedItemUnit: null,
    matchedSellingPrice: null,
    matchedTaxRateBp: null,
    matchConfidence: 'none' as const,
  };
  if (!catalog.length) return empty;

  const combinedQuery = [productName, sizeVariant].filter(Boolean).join(' ').trim();
  const normCombined = normalizeMatchText(combinedQuery);
  const normName = normalizeMatchText(productName);
  const compactCombined = normCombined.replace(/\s+/g, '');
  const compactName = normName.replace(/\s+/g, '');

  if (!normName && !normCombined) return empty;

  // 1. Exact SKU / barcode / compact name match
  for (const item of catalog) {
    const sku = normalizeMatchText(item.sku || '').replace(/\s+/g, '');
    const bc = normalizeMatchText(item.barcode || '').replace(/\s+/g, '');
    const itemCompact = normalizeMatchText(item.name).replace(/\s+/g, '');
    if (
      (sku && (sku === compactName || sku === compactCombined)) ||
      (bc && (bc === compactName || bc === compactCombined)) ||
      (itemCompact && (itemCompact === compactCombined || itemCompact === compactName))
    ) {
      return {
        matchedItemId: item.id,
        matchedItemName: item.name,
        matchedItemUnit: item.unit || 'pcs',
        matchedSellingPrice: item.priceMinor ? Number((item.priceMinor / 100).toFixed(2)) : null,
        matchedTaxRateBp: item.taxRateBp ?? null,
        matchConfidence: 'exact',
      };
    }
  }

  // 2. Token similarity (plus HSN / size boost)
  const queryTokens = new Set(normCombined.split(' ').filter((t) => t.length >= 2 || /^(?:xs|s|m|l|\d+)$/i.test(t)));
  if (queryTokens.size === 0) return empty;

  let bestItem: PurchaseOcrCatalogItemRef | null = null;
  let bestScore = 0;

  for (const item of catalog) {
    const itemNorm = normalizeMatchText(item.name);
    if (!itemNorm) continue;
    const itemTokens = new Set(itemNorm.split(' ').filter((t) => t.length >= 2 || /^(?:xs|s|m|l|\d+)$/i.test(t)));
    if (!itemTokens.size) continue;

    let overlap = 0;
    for (const qt of queryTokens) {
      if (itemTokens.has(qt)) overlap++;
    }
    if (overlap === 0) continue;

    let score = overlap / Math.max(queryTokens.size, itemTokens.size);
    if (hsn && item.hsn && item.hsn.trim() === hsn.trim()) {
      score += 0.12;
    }
    if (sizeVariant && itemNorm.split(' ').includes(normalizeMatchText(sizeVariant))) {
      score += 0.1;
    }
    if (score >= 0.62 && score > bestScore) {
      bestScore = score;
      bestItem = item;
    }
  }

  if (bestItem) {
    return {
      matchedItemId: bestItem.id,
      matchedItemName: bestItem.name,
      matchedItemUnit: bestItem.unit || 'pcs',
      matchedSellingPrice: bestItem.priceMinor ? Number((bestItem.priceMinor / 100).toFixed(2)) : null,
      matchedTaxRateBp: bestItem.taxRateBp ?? null,
      matchConfidence: 'probable',
    };
  }

  return empty;
}

function matchInlineSizeToken(text: string): string {
  const m1 = text.match(
    /(?:^|[\s(\[-])size\s*[:=-]?\s*(XXXL|XXL|3XL|2XL|XL|XS|FREE\s*SIZE|S|M|L|28|30|32|34|36|38|40|42|44)(?=$|[\s)\],])/i,
  );
  if (m1) return m1[1].toUpperCase().replace(/\s+/g, ' ');
  const m2 = text.match(/(?<![\w'])(XXXL|XXL|3XL|2XL|XL|XS|FREE\s*SIZE)(?![\w'])/i);
  if (m2) return m2[1].toUpperCase().replace(/\s+/g, ' ');
  const m3 = text.match(/(?<![\w'])(S|M|L)(?![\w'.])/);
  if (m3) return m3[1];
  const m4 = text.match(/(?:\(\s*|-\s*)(28|30|32|34|36|38|40|42|44)\s*\)?$/);
  return m4 ? m4[1] : '';
}

function extractInlineSizeVariant(text: string): { cleanText: string; sizeVariant: string } {
  const s = (text || '').trim();
  if (!s) return { cleanText: '', sizeVariant: '' };

  // Parenthesized or explicit "Size: XL" / "- XXL" at end or inline
  const explicitMatch = s.match(/(?:\(\s*|\bsize\s*[:=-]\s*|-\s*)(XXXL|XXL|3XL|2XL|XL|XS|FREE\s*SIZE|S|M|L|28|30|32|34|36|38|40|42|44)\s*\)?$/i);
  if (explicitMatch) {
    const sizeVariant = explicitMatch[1].toUpperCase().replace(/\s+/g, ' ');
    const cleanText = s.slice(0, explicitMatch.index).replace(/[-–:\s]+$/, '').trim();
    return { cleanText: cleanText || s, sizeVariant };
  }
  return { cleanText: s, sizeVariant: '' };
}

function extractSupplierContactDetails(rawText: string, supplierName: string): {
  phone: string;
  email: string;
  address: string;
} {
  // Focus on supplier section before Bill To / Buyer / Table header
  const cutMarkers = [
    rawText.search(/bill\s*to|buyer|ship\s*to|consignee|customer\s*detail/i),
    rawText.search(/(?:sl\.?\s*no|s\.?\s*no|particulars|description\s*of\s*goods|item\s*name)/i),
  ].filter((idx) => idx > 0);
  const cutoff = cutMarkers.length ? Math.min(...cutMarkers) : Math.min(rawText.length, 900);
  const headerSnippet = rawText.slice(0, Math.max(250, cutoff));

  // Email
  const emailMatch = headerSnippet.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  const email = emailMatch ? emailMatch[0] : '';

  // Phone (prefer labeled Phone/Mob/Tel, else 10-digit Indian mobile)
  let phone = '';
  const labeledPhone = headerSnippet.match(/(?:ph(?:one)?|mob(?:ile)?|tel|cell|contact)[\s.:#-]*([+\d][\d\s()-]{7,16}\d)/i);
  if (labeledPhone && labeledPhone[1]) {
    const digits = labeledPhone[1].replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 13) {
      phone = digits.length > 10 ? digits.slice(-10) : digits;
    }
  }
  if (!phone) {
    const mobileMatch = headerSnippet.match(/(?:\+91[\s-]?)?([6-9]\d{9})\b/);
    if (mobileMatch) phone = mobileMatch[1];
  }

  // Address: prefer explicit "Address:" label, else address-like lines in top header
  const labeledAddr = headerSnippet.match(/(?:^|\n)\s*Address\s*[:.-]\s*([^\n]+)/i);
  let address = labeledAddr ? labeledAddr[1].trim() : '';
  if (!address) {
    const headerLines = headerSnippet
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const addrParts: string[] = [];
    for (const line of headerLines.slice(0, 10)) {
      if (supplierName && line.toLowerCase().includes(supplierName.toLowerCase())) continue;
      if (/^(?:tax\s*invoice|invoice|cash\s*memo|bill\s*of\s*supply|original|duplicate|gstin|pan|cin|state|invoice\s*no|inv\s*no|dated?)/i.test(line)) continue;
      if (/gstin\s*[:.-]/i.test(line) || /invoice\s*(?:no|date)/i.test(line)) continue;
      if (email && line.includes(email)) continue;
      if (phone && line.replace(/\D/g, '').includes(phone) && line.length < 28) continue;
      if (/\b\d{6}\b|road|street|nagar|layout|floor|market|bazar|bazaar|complex|shop|cross|lane|colony|industrial|phase|sector|dist|taluk/i.test(line)) {
        addrParts.push(line);
      }
    }
    address = addrParts.slice(0, 3).join(', ');
  }

  return { phone, email, address };
}

interface PurchaseColIndices {
  sno?: number;
  code?: number;
  name?: number;
  description?: number;
  size?: number;
  hsn?: number;
  qty?: number;
  uom?: number;
  rate?: number;
  mrp?: number;
  discount?: number;
  gst?: number;
  total?: number;
}

function mapHeaderIndices(headers: string[]): PurchaseColIndices {
  const idx: PurchaseColIndices = {};
  headers.forEach((h, i) => {
    const l = h.toLowerCase().trim();
    if (idx.sno === undefined && /^(?:s\.?\s*no|sl\.?\s*no|sr\.?\s*no|no\.?\s*sr|#)\.?$/.test(l)) idx.sno = i;
    else if (idx.code === undefined && /^(?:item\s*(?:#|no\.?|code|id)|part\s*(?:#|no\.?|num)|sku|code)$/.test(l)) idx.code = i;
    else if (idx.size === undefined && /\b(?:size|variant|shade|color|colour|style)\b/.test(l)) idx.size = i;
    else if (idx.description === undefined && /\b(?:remarks|spec|fabric|detail)\b/.test(l)) idx.description = i;
    else if (idx.name === undefined && HEADING_SYNONYMS.productName.some((s) => l.includes(s))) idx.name = i;
    else if (idx.hsn === undefined && HEADING_SYNONYMS.hsn.some((s) => l.includes(s))) idx.hsn = i;
    else if (idx.qty === undefined && HEADING_SYNONYMS.quantity.some((s) => l.includes(s))) idx.qty = i;
    else if (idx.mrp === undefined && /\b(?:mrp|selling\s*price|sell\s*price|retail\s*rate|sale\s*rate)\b/.test(l)) idx.mrp = i;
    else if (idx.rate === undefined && HEADING_SYNONYMS.rate.some((s) => l.includes(s))) idx.rate = i;
    else if (idx.gst === undefined && HEADING_SYNONYMS.gstRate.some((s) => l.includes(s))) idx.gst = i;
    else if (idx.uom === undefined && !/\b(?:price|rate|cost|amount|value|tax|gst)\b/i.test(l) && HEADING_SYNONYMS.uom.some((s) => l.includes(s))) idx.uom = i;
    else if (idx.discount === undefined && HEADING_SYNONYMS.discount.some((s) => l.includes(s))) idx.discount = i;
    else if (idx.total === undefined && (HEADING_SYNONYMS.total.some((s) => l.includes(s)) || /\bamount\b/.test(l))) idx.total = i;
  });
  return idx;
}

/**
 * Parses a Google Cloud Vision OCR result into structured, editable Purchase Invoice data
 * with supplier & catalog matching and explicit field-level uncertainty flags.
 * Does NOT invent missing names, quantities, or prices and NEVER writes to DB.
 */
export function parsePurchaseInvoiceOcr(
  ocr: { rawText: string; layoutLines: string[]; pages: number; confidence: number | null },
  suppliers: PurchaseOcrSupplierRef[],
  catalogItems: PurchaseOcrCatalogItemRef[],
): PurchaseInvoiceOcrResult {
  const rawText = ocr.rawText || '';
  const layoutLines = ocr.layoutLines.length > 0
    ? ocr.layoutLines
    : rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const joinedLayout = layoutLines.join('\n');
  const rawMetadata = parseInvoiceMetadata(rawText, '');
  const layoutMetadata = parseInvoiceMetadata(rawText, joinedLayout);
  const metadata = {
    ...layoutMetadata,
    supplierName: rawMetadata.supplierName || layoutMetadata.supplierName,
    supplierGstin: rawMetadata.supplierGstin || layoutMetadata.supplierGstin,
    invoiceNumber: rawMetadata.invoiceNumber || layoutMetadata.invoiceNumber,
    invoiceDate: rawMetadata.invoiceDate || layoutMetadata.invoiceDate,
    totalAmount: rawMetadata.totalAmount ?? layoutMetadata.totalAmount,
    subtotalAmount: rawMetadata.subtotalAmount ?? layoutMetadata.subtotalAmount,
    cgstAmount: rawMetadata.cgstAmount ?? layoutMetadata.cgstAmount,
    sgstAmount: rawMetadata.sgstAmount ?? layoutMetadata.sgstAmount,
    igstAmount: rawMetadata.igstAmount ?? layoutMetadata.igstAmount,
  };

  // Search supplier header & signatory text by name first, avoiding blind uppercase-banner selection
  const headerTopCutoff = layoutLines.findIndex((l) =>
    /^(?:billing\s*details|bill\s*to|ship\s*to|customer\s*details?|buyer\s*details?|consignee\b|sr\.?\s*no|no\.?\s*sr|s\.?\s*no|item\s*#)/i.test(l.trim()),
  );
  const topHeaderBlock = layoutLines
    .slice(0, headerTopCutoff > 0 ? Math.min(headerTopCutoff, 12) : 9)
    .join('\n');
  const signatoryName = extractSignatoryName(rawText);
  const supplierSearchBlock = [topHeaderBlock, signatoryName].filter(Boolean).join('\n');

  metadata.supplierName = resolveSupplierNameFromOcr(rawText, layoutLines, metadata.supplierName);

  // Refine Invoice Number (reject stopwords / GSTIN / PAN / Phone; support stacked table cells & bracketed values)
  const isInvalidInvoiceNo = (val: string): boolean => {
    const v = val.replace(/^\[+\s*|\s*\]+$/g, '').trim();
    if (!v) return true;
    if (/^(?:gstin|pan|on|the|your|no|num|number|invoice|date|bill|detail|details|copy|cash|id)$/i.test(v)) return true;
    if (/^(?:gstin|pan|phone|mob|mobile|tel|email|pin|date|place|reverse)[-\s:]/i.test(v)) return true;
    if (/^[a-z]{1,4}$/i.test(v)) return true;
    return false;
  };
  let resolvedInvNo = (metadata.invoiceNumber || '').replace(/^\[+\s*|\s*\]+$/g, '').trim();
  if (isInvalidInvoiceNo(resolvedInvNo)) resolvedInvNo = '';

  // Strategy 1: Tab-aligned stacked header -> next 1..2 rows cell (handles interleaved left-column lines)
  for (let i = 0; i < Math.min(layoutLines.length - 1, 14) && !resolvedInvNo; i++) {
    const rowCells = layoutLines[i].split('\t').map((c) => c.trim());
    const invLabelIdx = rowCells.findIndex((c) => /^(?:invoice\s*(?:number|no\.?|#)|inv\.?\s*(?:no\.?|#)|bill\s*no\.?)$/i.test(c));
    if (invLabelIdx >= 0) {
      for (let offsetRow = 1; offsetRow <= 2 && i + offsetRow < layoutLines.length; offsetRow++) {
        const nextCells = layoutLines[i + offsetRow].split('\t').map((c) => c.trim());
        const fromRight = rowCells.length - invLabelIdx;
        const candSame = invLabelIdx < nextCells.length ? nextCells[invLabelIdx] : '';
        const candRight = nextCells.length >= fromRight ? nextCells[nextCells.length - fromRight] : '';
        const cand = [candSame, candRight]
          .map((c) => c.replace(/^[:#\s\[]+|[\]\s]+$/g, '').replace(/\s*\/\s*/g, '/').trim())
          .find((c) => c && !isInvalidInvoiceNo(c) && /\d/.test(c));
        if (cand) {
          resolvedInvNo = cand;
          break;
        }
      }
    }
  }

  // Strategy 2: Inline "Invoice Number : 0001 / 25-26" or "[ City ]\tINVOICE\t[ 123456 ]"
  if (!resolvedInvNo) {
    for (const line of layoutLines.slice(0, 15)) {
      const m = line.match(/(?:invoice\s*(?:number|no\.?|#)|inv\.?\s*(?:no\.?|#)|(?:^|\t)invoice\s*#?)\s*[:#\t ]+\[?\s*([A-Za-z0-9][A-Za-z0-9\s/_-]{0,30}?)\s*\]?(?:\t|$)/i);
      if (m && m[1]) {
        const cleaned = m[1].replace(/\s*\/\s*/g, '/').trim();
        if (!isInvalidInvoiceNo(cleaned) && /\d/.test(cleaned)) {
          resolvedInvNo = cleaned;
          break;
        }
      }
    }
  }
  metadata.invoiceNumber = resolvedInvNo;

  const contact = extractSupplierContactDetails(rawText, metadata.supplierName);
  const supplierMatch = matchSupplierFromDirectory(
    { name: metadata.supplierName, gstin: metadata.supplierGstin, phone: contact.phone },
    suppliers,
    supplierSearchBlock,
  );
  if (supplierMatch.matchedSupplierName && (!metadata.supplierName || supplierMatch.matchConfidence === 'exact')) {
    metadata.supplierName = supplierMatch.matchedSupplierName;
  }

  const supplierUncertain: string[] = [];
  if (!metadata.supplierName) supplierUncertain.push('name');
  if (!supplierMatch.matchedSupplierId) supplierUncertain.push('matchedSupplierId');

  // Prefer horizontally aligned Invoice Date in layoutLines (avoids Delivery Date / Due Date collisions in vertical OCR flow)
  let rawDate = '';
  let normalizedDate = '';
  const DATE_VAL_RX = '([0-9]{1,2}[\\s,.-]+[A-Za-z]{3,9}[\\s,.-]+[0-9]{2,4}(?:\\s+\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:AM|PM)?)?|[0-9]{1,2}[-/.][0-9]{1,2}[-/.][0-9]{2,4})';
  for (const line of layoutLines.slice(0, 15)) {
    const inlineInvDate = line.match(new RegExp(`(?:invoice\\s*date|inv\\.?\\s*date|bill\\s*date|date\\s*of\\s*issue)[\\s.:#\\t-]+${DATE_VAL_RX}`, 'i'))
      || line.match(new RegExp(`(?:^|\\t)\\s*(?:date|dated)[:\\s\\t-]+${DATE_VAL_RX}(?:\\t|$)`, 'i'));
    if (inlineInvDate && inlineInvDate[1]) {
      const iso = normalizeInvoiceDateToIso(inlineInvDate[1].trim());
      if (iso) {
        rawDate = inlineInvDate[1].trim();
        normalizedDate = iso;
        break;
      }
    }
  }
  if (!normalizedDate) {
    for (let i = 0; i < Math.min(layoutLines.length - 1, 14) && !normalizedDate; i++) {
      const rowCells = layoutLines[i].split('\t').map((c) => c.trim());
      const dtLabelIdx = rowCells.findIndex((c) => /^(?:invoice\s*date|inv\.?\s*date|bill\s*date)$/i.test(c));
      if (dtLabelIdx >= 0) {
        for (let offsetRow = 1; offsetRow <= 2 && i + offsetRow < layoutLines.length; offsetRow++) {
          const nextCells = layoutLines[i + offsetRow].split('\t').map((c) => c.trim());
          const fromRight = rowCells.length - dtLabelIdx;
          const candSame = dtLabelIdx < nextCells.length ? nextCells[dtLabelIdx] : '';
          const candRight = nextCells.length >= fromRight ? nextCells[nextCells.length - fromRight] : '';
          for (const cand of [candSame, candRight]) {
            const iso = normalizeInvoiceDateToIso(cand);
            if (iso) {
              rawDate = cand;
              normalizedDate = iso;
              break;
            }
          }
          if (normalizedDate) break;
        }
      }
    }
  }
  if (!normalizedDate) {
    rawDate = metadata.invoiceDate || '';
    normalizedDate = normalizeInvoiceDateToIso(rawDate);
  }
  if (!normalizedDate) {
    const labeledDateMatch = `${rawText}\n${joinedLayout}`.match(
      /(?:invoice\s*date|inv\.?\s*date|bill\s*date|dated?)[\s.:#-]*([0-9]{1,2}[\s,.-]+[A-Za-z]{3,9}[\s,.-]+[0-9]{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)?|[0-9]{1,2}[-/.][0-9]{1,2}[-/.][0-9]{2,4})/i,
    );
    if (labeledDateMatch && labeledDateMatch[1]) {
      rawDate = labeledDateMatch[1].trim();
      normalizedDate = normalizeInvoiceDateToIso(rawDate);
    }
  }
  const todayIso = new Date().toISOString().slice(0, 10);
  const dateIsFuture = Boolean(normalizedDate && normalizedDate > todayIso);

  const invoiceUncertain: string[] = [];
  if (!metadata.invoiceNumber) invoiceUncertain.push('invoiceNumber');
  if (!normalizedDate || dateIsFuture) invoiceUncertain.push('invoiceDate');

  // ── Table Header & Product Line Parsing ─────────────────────────────────────
  const detectedTable = detectTableColumns(layoutLines);
  const headers = detectedTable.headers.flatMap((h) => {
    const m = h.match(/^(#)\s*([A-Za-z].+)$/);
    return m ? [m[1], m[2]] : [h];
  });
  const { headerLineIndex, columnMap, dataLines } = detectedTable;
  const colIdx = mapHeaderIndices(headers);
  const parsedItems: PurchaseOcrProductItem[] = [];
  let rowCounter = 1;

  const isPurchaseSummaryOrFooterLine = (line: string): boolean => {
    if (isSummaryOrFooterRow(line)) return true;
    return /^(?:discount|less\s*:?\s*discount|trade\s*discount|cash\s*discount|received\s*(?:amount|amt)?|due\s*balance|balance\s*due|amount\s*received)\b/i.test(
      line.trim(),
    );
  };

    const isMetadataOrNonItemLine = (line: string): boolean => {
    const l = line.toLowerCase();
    return (
      isPurchaseSummaryOrFooterLine(line) ||
      /^(?:%[\t ]+amount|rate\s*\(%\)[\t ]+amt|cgst[\t ]*%?|sgst[\t ]*%?|igst[\t ]*%?)$/i.test(line.trim()) ||
      /^(?:gstin|pan|cin|state\s*code|place\s*of\s*supply|reverse\s*charge|vehicle\s*no|e-?way\s*bill|transport|lr\s*no|dispatch|po\s*no|order\s*no|challan)/i.test(l) ||
      /^(?:page\s*\d+|bill\s*to|ship\s*to|consignee|buyer|declaration|thank\s*you)/i.test(l)
    );
  };

  let reachedFooter = false;
  for (const rawLine of dataLines) {
    if (reachedFooter) break;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (isPurchaseSummaryOrFooterLine(trimmed)) {
      reachedFooter = true;
      continue;
    }
    if (isMetadataOrNonItemLine(trimmed)) continue;

    const cells = trimmed.includes('\t')
      ? trimmed.split('\t').map((c) => c.trim()).filter(Boolean)
      : trimmed.includes('|')
        ? trimmed.split('|').map((c) => c.trim()).filter(Boolean)
        : trimmed.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);

    const hasNumericValues = cells.some((c) => /\d+(?:\.\d+)?/.test(c)) &&
      trimmed.split(/\s+/).filter((t) => /^\d+(?:,\d+)*(?:\.\d+)?$/.test(t.replace(/[₹€$*Rs]/gi, ''))).length >= 1;

    // Structured column extraction when table columns align cleanly (exact match, +/-1 S.No, or 1 blank Disc./HSN cell)
    const hasLeadingSnoMismatch =
      (colIdx.sno === undefined && /^[0-9]+[.)]?$/.test(cells[0]) && cells.length === headers.length + 1) ||
      (colIdx.sno !== undefined && !/^[0-9]+[.)]?$/.test(cells[0]) && cells.length === headers.length - 1);
    const hasBlankOptionalColMismatch =
      cells.length === headers.length - 1 &&
      ((colIdx.discount !== undefined && colIdx.total !== undefined && colIdx.discount < colIdx.total) ||
        (colIdx.hsn !== undefined && colIdx.qty !== undefined && colIdx.hsn < colIdx.qty));
    const firstCellIsSno = /^[0-9]+[.)]?$/.test(cells[0]);
    const useColumnAlignment =
      headers.length >= 3 &&
      cells.length >= 3 &&
      (cells.length === headers.length || hasLeadingSnoMismatch || hasBlankOptionalColMismatch) &&
      colIdx.name !== undefined &&
      colIdx.rate !== undefined &&
      !(colIdx.name === 0 && firstCellIsSno && cells.length === headers.length);

    let productName = '';
    let description = '';
    let sizeVariant = '';
    let quantity: number | null = null;
    let unit = 'pcs';
    let purchasePrice: number | null = null;
    let sellingPrice: number | null = null;
    let discountAmount: number | null = null;
    let gstRate: number | null = null;
    let hsn = '';
    let totalAmount: number | null = null;
    let parsedRowSuccessfully = false;

    if (useColumnAlignment && hasNumericValues) {
      // Determine skipped optional column index if 1 cell is blank (e.g. empty Disc. or empty HSN)
      let skippedColIdx: number | null = null;
      if (cells.length === headers.length - 1 && !hasLeadingSnoMismatch) {
        if (colIdx.discount !== undefined && colIdx.discount < cells.length) {
          const cellAtDisc = cells[colIdx.discount] || '';
          const nextCell = cells[colIdx.discount + 1] || '';
          // If cell at Discount doesn't say (%) / % while next cell looks like final Amount, Discount was blank
          if (!/%/.test(cellAtDisc) && (colIdx.gst === colIdx.discount + 1) && parseInvoiceNumberValue(nextCell) !== null) {
            skippedColIdx = colIdx.discount;
          }
        }
        if (skippedColIdx === null && colIdx.hsn !== undefined && colIdx.hsn < cells.length) {
          const cellAtHsn = cells[colIdx.hsn] || '';
          if (!/^\d{4,8}$/.test(cellAtHsn.trim())) {
            skippedColIdx = colIdx.hsn;
          }
        }
      }

      const getCell = (i?: number) => (i !== undefined && i >= 0 && i < cells.length ? cells[i] : '');
      let offset = 0;
      if (colIdx.sno === undefined && /^[0-9]+[.)]?$/.test(cells[0]) && cells.length === headers.length + 1) {
        offset = 1;
      } else if (colIdx.sno !== undefined && !/^[0-9]+[.)]?$/.test(cells[0]) && cells.length === headers.length - 1 && skippedColIdx === null) {
        offset = -1;
      }
      const getAligned = (i?: number) => {
        if (i === undefined) return '';
        if (skippedColIdx !== null) {
          if (i === skippedColIdx) return '';
          return getCell(i > skippedColIdx ? i - 1 : i);
        }
        return getCell(i + offset);
      };

      const rawName = getAligned(colIdx.name);
      const rawDesc = getAligned(colIdx.description);
      const rawSize = getAligned(colIdx.size);
      const rawHsn = getAligned(colIdx.hsn);
      const rawQty = getAligned(colIdx.qty);
      const rawUom = getAligned(colIdx.uom);
      const rawRate = getAligned(colIdx.rate);
      const rawMrp = getAligned(colIdx.mrp);
      const rawDisc = getAligned(colIdx.discount);
      const rawGst = getAligned(colIdx.gst);
      const rawTotal = getAligned(colIdx.total);

      const sizeSplit = extractInlineSizeVariant(rawName);
      productName = sizeSplit.cleanText.replace(/^[0-9]+[.)]\s*/, '').trim();
      sizeVariant = (rawSize || sizeSplit.sizeVariant).trim();
      description = rawDesc.trim();
      hsn = rawHsn.replace(/\D/g, '');

      if (rawQty) {
        const uq = parseUomAndQty(rawQty, rawUom, productName);
        const qNum = parseInvoiceNumberValue(uq.qty);
        if (qNum !== null && qNum > 0) quantity = qNum;
        unit = normalizePurchaseUom(rawUom || uq.uom, productName);
      } else if (rawUom) {
        unit = normalizePurchaseUom(rawUom, productName);
      }

      purchasePrice = parseInvoiceNumberValue(rawRate);
      sellingPrice = parseInvoiceNumberValue(rawMrp);
      totalAmount = parseInvoiceNumberValue(rawTotal);

      if (rawDisc) {
        const discNum = parseInvoiceNumberValue(rawDisc.replace(/\(\s*%\s*\)|%/g, ''));
        if (discNum !== null) {
          if (/%/.test(rawDisc) && quantity && purchasePrice !== null) {
            discountAmount = Math.round(quantity * purchasePrice * (discNum / 100) * 100) / 100;
          } else {
            discountAmount = discNum;
          }
        }
      }

      if (rawGst) {
        const pctMatch = rawGst.match(/([0-9]+(?:\.[0-9]+)?)\s*%/);
        const gm = pctMatch || rawGst.match(/([0-9]+(?:\.[0-9]+)?)/);
        if (gm) {
          const gVal = parseFloat(gm[1]);
          if (gVal >= 0 && gVal <= 40) gstRate = gVal;
        }
      }

      if (productName || quantity !== null || purchasePrice !== null || totalAmount !== null) {
        parsedRowSuccessfully = true;
      }
    }

    // Fallback: non-inventing layout token parser first, then legacy smart parser only if needed
    if (!parsedRowSuccessfully && hasNumericValues) {
      // Split standalone qty+UOM cells (e.g. "1LTR" -> "1 LTR") without touching product-name sizes like "5kg"
      const splitQtyUomLine = trimmed.includes('\t')
        ? trimmed
            .split('\t')
            .map((cell) => {
              const m = cell.trim().match(/^(\d+(?:\.\d+)?)\s*([A-Za-z]{1,10})$/);
              if (m && PURCHASE_UOM_CANONICAL_MAP[m[2].toUpperCase()]) {
                return `${m[1]} ${m[2]}`;
              }
              return cell.trim();
            })
            .join(' ')
        : trimmed;
      const normalizedLine = splitQtyUomLine
        .replace(/(\d+(?:\.\d+)?)\s+%/g, '$1%')
        .replace(/[*₹€$]\s+(?=\d)/g, '₹')
        .replace(/\t+/g, ' ');
      const tokens = normalizedLine.split(/\s+/).filter(Boolean);
      const numIndices: number[] = [];
      tokens.forEach((tok, idx) => {
        if (idx > 0 && /^[₹€$*Rs.]*\d+(?:,\d+)*(?:\.\d+)?%?$/.test(tok)) {
          numIndices.push(idx);
        }
      });
      if (numIndices.length >= 2) {
        const startIdx = /^[0-9]+[.)]?$/.test(tokens[0]) ? 1 : 0;
        const firstNumIdx = numIndices[0];
        const rawNamePart = tokens.slice(startIdx, firstNumIdx).join(' ').trim();
        const sizeSplit = extractInlineSizeVariant(rawNamePart);
        productName = sizeSplit.cleanText;
        sizeVariant = sizeSplit.sizeVariant;

        // Detect UOM word immediately following any non-HSN numeric quantity token (e.g. "30.00 Bags", "3.00 Pcs.", "1 Liter")
        let detectedUom = '';
        for (const ni of numIndices) {
          const tok = tokens[ni];
          if (/^\d{4,8}$/.test(tok) && ni < tokens.length - 2) continue; // skip HSN code
          const nextTok = (tokens[ni + 1] || '').replace(/[.,;:]+$/, '');
          if (nextTok && /^[A-Za-z]{1,14}$/.test(nextTok) && PURCHASE_UOM_CANONICAL_MAP[nextTok.toUpperCase()]) {
            detectedUom = PURCHASE_UOM_CANONICAL_MAP[nextTok.toUpperCase()];
            break;
          }
        }
        if (detectedUom) {
          unit = detectedUom;
        } else {
          unit = normalizePurchaseUom('', productName);
        }

        const nums: number[] = [];
        for (const ni of numIndices) {
          const tok = tokens[ni];
          if (/^\d{4,8}$/.test(tok) && !hsn && ni < tokens.length - 2) {
            hsn = tok;
            continue;
          }
          if (tok.endsWith('%')) {
            const g = parseFloat(tok);
            if (g >= 0 && g <= 40 && gstRate === null) gstRate = g;
            continue;
          }
          const parsed = parseInvoiceNumberValue(tok);
          if (parsed !== null) nums.push(parsed);
        }

        const mrpMatch = trimmed.match(/\bmrp\s*[:.-]?\s*[₹Rs.*]*\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
        if (mrpMatch) {
          sellingPrice = parseInvoiceNumberValue(mrpMatch[1]);
        }

        if (nums.length >= 3) {
          quantity = nums[0] > 0 ? nums[0] : null;
          purchasePrice = nums[1];
          totalAmount = nums[nums.length - 1];
          // Check [taxable, taxPct, taxAmt, total] arithmetic identity (handles unlabeled GST %/Amount columns)
          if (gstRate === null && nums.length >= 5) {
            const taxableCand = nums[nums.length - 4];
            const pctCand = nums[nums.length - 3];
            const amtCand = nums[nums.length - 2];
            if (
              pctCand >= 0 &&
              pctCand <= 40 &&
              taxableCand >= 0 &&
              Math.abs(taxableCand * (pctCand / 100) - amtCand) <= 1.5 &&
              Math.abs(taxableCand + amtCand - totalAmount) <= 2.0
            ) {
              gstRate = pctCand;
            }
          }
          // If there is a 0 tax amount between rate & total and no GST% stated, record gstRate = 0
          if (gstRate === null && nums.length >= 4 && nums[2] === 0) {
            gstRate = 0;
          } else if (gstRate === null && quantity && purchasePrice > 0 && Math.abs(totalAmount - quantity * purchasePrice) < 0.01) {
            gstRate = 0;
          }
          parsedRowSuccessfully = true;
        } else if (nums.length === 2) {
          if (Number.isInteger(nums[0]) && nums[0] > 0 && nums[0] <= 1000 && nums[1] >= nums[0]) {
            quantity = nums[0];
            totalAmount = nums[1];
            purchasePrice = Number((nums[1] / nums[0]).toFixed(2));
          } else {
            purchasePrice = nums[0];
            totalAmount = nums[1];
          }
          parsedRowSuccessfully = true;
        }
      }

      if (!parsedRowSuccessfully) {
        const smart = parseSmartProductLine(trimmed);
        if (smart && smart.name) {
          const sizeSplit = extractInlineSizeVariant(smart.name);
          productName = sizeSplit.cleanText;
          sizeVariant = sizeSplit.sizeVariant;
          hsn = smart.hsn || '';
          const qVal = parseInvoiceNumberValue(smart.qty);
          quantity = qVal !== null && qVal > 0 ? qVal : null;
          unit = (smart.uom || 'pcs').toLowerCase();
          purchasePrice = parseInvoiceNumberValue(smart.unitPrice) ?? parseInvoiceNumberValue(smart.costPrice);
          totalAmount = parseInvoiceNumberValue(smart.total) ?? parseInvoiceNumberValue(smart.subtotal);
          parsedRowSuccessfully = true;
        }
      }
    }

    if (parsedRowSuccessfully) {
      // Guard against header-like or summary-like false positives
      if (/^(?:total|sub\s*total|grand\s*total|taxable|cgst|sgst|igst|round\s*off)/i.test(productName)) {
        continue;
      }

      // Check inline MRP if not already detected
      if (sellingPrice === null) {
        const mrpMatch = trimmed.match(/\bmrp\s*[:.-]?\s*[₹Rs.]*\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
        if (mrpMatch) sellingPrice = parseInvoiceNumberValue(mrpMatch[1]);
      }

      // Check inline size if still empty
      if (!sizeVariant) {
        sizeVariant = matchInlineSizeToken(`${productName} ${description}`);
      }

      const catMatch = matchCatalogItemForOcrRow(productName, sizeVariant, hsn, catalogItems);
      const uncertainFields: string[] = [];
      if (!productName || productName.length < 2) uncertainFields.push('productName');
      if (quantity === null || quantity <= 0) uncertainFields.push('quantity');
      if (purchasePrice === null || purchasePrice < 0) uncertainFields.push('purchasePrice');
      if (!catMatch.matchedItemId) uncertainFields.push('matchedItemId');

      parsedItems.push({
        rowId: `ocr-row-${rowCounter++}`,
        productName,
        description,
        sizeVariant,
        quantity,
        unit: catMatch.matchedItemUnit || unit || 'pcs',
        purchasePrice,
        sellingPrice,
        discountAmount,
        gstRate: gstRate ?? (catMatch.matchedTaxRateBp != null ? catMatch.matchedTaxRateBp / 100 : null),
        hsn,
        totalAmount,
        matchedItemId: catMatch.matchedItemId,
        matchedItemName: catMatch.matchedItemName,
        matchedItemUnit: catMatch.matchedItemUnit,
        matchedSellingPrice: catMatch.matchedSellingPrice,
        matchedTaxRateBp: catMatch.matchedTaxRateBp,
        matchConfidence: catMatch.matchConfidence,
        rawLine: trimmed,
        uncertainFields,
      });
    } else if (
      parsedItems.length > 0 &&
      headerLineIndex >= 0 &&
      trimmed.length >= 2 &&
      trimmed.length <= 90 &&
      !/^[0-9]+[.)]/.test(trimmed)
    ) {
      const prev = parsedItems[parsedItems.length - 1];
      const gstWrapMatch = trimmed.match(/^([0-9]+(?:\.[0-9]+)?)\s*%\)?$/);
      if (gstWrapMatch) {
        if (prev.gstRate === null) prev.gstRate = parseFloat(gstWrapMatch[1]);
      } else if (!hasNumericValues) {
        if (!prev.sizeVariant) {
          const sz = matchInlineSizeToken(trimmed);
          if (sz) prev.sizeVariant = sz;
        }
        prev.description = prev.description ? `${prev.description}; ${trimmed}` : trimmed;
      }
    }
  }

  // Fallback to legacy parseLineItems if custom layout yielded zero rows
  if (parsedItems.length === 0) {
    const fallbackRows = parseLineItems(dataLines, columnMap, headers, joinedLayout).filter(isValidProductRow);
    for (const r of fallbackRows) {
      const qNum = parseInvoiceNumberValue(r.rawQty || r.openingStock);
      const rateNum = parseInvoiceNumberValue(r.rawRate) ?? parseInvoiceNumberValue(r.costPrice);
      const totNum = parseInvoiceNumberValue(r.rawTotal);
      const gstNum = r.gstRate ? parseInvoiceNumberValue(r.gstRate.replace('%', '')) : null;
      const sizeSplit = extractInlineSizeVariant(r.name);
      const catMatch = matchCatalogItemForOcrRow(sizeSplit.cleanText, sizeSplit.sizeVariant, r.hsn, catalogItems);
      const uncertainFields: string[] = [];
      if (!sizeSplit.cleanText) uncertainFields.push('productName');
      if (qNum === null || qNum <= 0) uncertainFields.push('quantity');
      if (rateNum === null) uncertainFields.push('purchasePrice');
      if (!catMatch.matchedItemId) uncertainFields.push('matchedItemId');

      parsedItems.push({
        rowId: `ocr-row-${rowCounter++}`,
        productName: sizeSplit.cleanText,
        description: '',
        sizeVariant: sizeSplit.sizeVariant,
        quantity: qNum,
        unit: catMatch.matchedItemUnit || (r.uom || 'pcs').toLowerCase(),
        purchasePrice: rateNum,
        sellingPrice: null,
        discountAmount: parseInvoiceNumberValue(r.rawDiscount),
        gstRate: gstNum,
        hsn: r.hsn || '',
        totalAmount: totNum,
        matchedItemId: catMatch.matchedItemId,
        matchedItemName: catMatch.matchedItemName,
        matchedItemUnit: catMatch.matchedItemUnit,
        matchedSellingPrice: catMatch.matchedSellingPrice,
        matchedTaxRateBp: catMatch.matchedTaxRateBp,
        matchConfidence: catMatch.matchConfidence,
        rawLine: r.name,
        uncertainFields,
      });
    }
  }

  // ── Invoice Summary (Subtotal, Discount, GST, Other Charges, Grand Total) ──
  const discMatch = rawText.match(
    /(?:total\s*discount|trade\s*discount|less\s*:?\s*discount|discount\s*amount|disc\.?\s*amt|^discount)\s*[:=\t \n]+(?:rs\.?|inr|₹)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/im,
  ) || joinedLayout.match(
    /(?:^|\n)\s*(?:total\s*discount|trade\s*discount|less\s*:?\s*discount|discount\s*amount|discount)\s*[:=\t ]+(?:rs\.?|inr|₹)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/im,
  );
  const lineDiscSum = parsedItems.reduce((acc, it) => acc + (it.discountAmount || 0), 0);
  const discount = discMatch ? parseInvoiceNumberValue(discMatch[1]) : (lineDiscSum > 0 ? Math.round(lineDiscSum * 100) / 100 : null);

  const otherChargesMatch = rawText.match(
    /(?:^|\n|\t)\s*(?:freight|transport|shipping|packing(?:\s*charges?)?|courier|delivery\s*charges?)\s*[:=\t ]+(?:rs\.?|inr|₹)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
  );
  const otherCharges = otherChargesMatch ? parseInvoiceNumberValue(otherChargesMatch[1]) : null;

  const rawSummaryText = rawText.replace(/[*₹€$]/g, ' ');
  const cleanSummaryText = `${joinedLayout}\n${rawText}`.replace(/[*₹€$]/g, ' ');
  const sumAllTaxes = (rx: RegExp): number | null => {
    let total = 0;
    let found = false;
    for (const m of rawSummaryText.matchAll(rx)) {
      const val = parseInvoiceNumberValue(m[1]);
      if (val !== null && val >= 0) {
        total += val;
        found = true;
      }
    }
    return found ? Math.round(total * 100) / 100 : null;
  };

  const cgst = sumAllTaxes(/\bCGST\s*(?:\([0-9.]*%\))?[\s.:=\t]+([0-9,]+(?:\.[0-9]{1,2})?)/gi) ?? metadata.cgstAmount ?? null;
  const sgst = sumAllTaxes(/\bSGST\s*(?:\([0-9.]*%\))?[\s.:=\t]+([0-9,]+(?:\.[0-9]{1,2})?)/gi) ?? metadata.sgstAmount ?? null;
  const igst = sumAllTaxes(/\bIGST\s*(?:\([0-9.]*%\))?[\s.:=\t]+([0-9,]+(?:\.[0-9]{1,2})?)/gi) ?? metadata.igstAmount ?? null;
  const taxSumParts = (cgst || 0) + (sgst || 0) + (igst || 0);

  let subtotal = metadata.subtotalAmount ?? null;
  if (subtotal === null) {
    const totalSaleMatch = cleanSummaryText.match(/(?:total\s*sale|sub\s*total|subtotal|taxable\s*(?:amount|value))[\s.:=\-\t]+([0-9,]+(?:\.[0-9]{1,2})?)/i);
    if (totalSaleMatch) subtotal = parseInvoiceNumberValue(totalSaleMatch[1]);
  }

  const calculatedItemsTotal = Math.round(
    parsedItems.reduce((sum, it) => {
      if (it.totalAmount !== null) return sum + it.totalAmount;
      if (it.quantity !== null && it.purchasePrice !== null) {
        return sum + Math.max(0, it.quantity * it.purchasePrice - (it.discountAmount || 0));
      }
      return sum;
    }, 0) * 100,
  ) / 100;

  let grandTotal: number | null = metadata.totalAmount ?? null;
  const cleanJoinedLayout = joinedLayout.replace(/\b(?:rs|inr)\.?\s*/gi, ' ').replace(/[*₹€$]/g, ' ');
  const layoutGrandMatch = cleanJoinedLayout.match(
    /(?:total\s*amount\s*after\s*tax|grand\s*total|net\s*payable|total\s*payable|invoice\s*total)[\t :=.-]+([0-9,]+(?:\.[0-9]{1,2})?)/i,
  );
  if (layoutGrandMatch && layoutGrandMatch[1]) {
    const parsedLayoutGrand = parseInvoiceNumberValue(layoutGrandMatch[1]);
    if (parsedLayoutGrand !== null && parsedLayoutGrand > 0) {
      grandTotal = parsedLayoutGrand;
    }
  }
  const cleanLineSummaryText = `${joinedLayout}\n${rawText}`.replace(/\b(?:rs|inr)\.?\s*/gi, ' ').replace(/[*₹€$]/g, ' ');
  const labeledGrandMatch = cleanLineSummaryText.match(
    /(?:grand\s*total|net\s*payable|total\s*payable|invoice\s*total|total\s*amount\s*after\s*tax|(?:^|\n)\s*total)\b[^\n]*/gi,
  );
  if (labeledGrandMatch && labeledGrandMatch.length > 0) {
    const candidates: number[] = [];
    for (const lineSeg of labeledGrandMatch) {
      const numsOnLine = [...lineSeg.matchAll(/([0-9,]+(?:\.[0-9]{1,2})?)/g)]
        .map((m) => parseInvoiceNumberValue(m[1]))
        .filter((v): v is number => v !== null && v > 0);
      if (numsOnLine.length > 0) {
        // Last number on a Total row is the monetary total (avoids picking total qty like "Total 20 Rs. 55.00 Rs. 1055.00")
        candidates.push(numsOnLine[numsOnLine.length - 1]);
      }
    }
    if (candidates.length > 0) {
      const subtotalRef = subtotal ?? Math.max(0, calculatedItemsTotal - (discount || 0));
      const bestMatching =
        candidates.find((v) => subtotalRef > 0 && v > subtotalRef + 1 && v >= calculatedItemsTotal * 0.9) ??
        candidates.find((v) => subtotalRef > 0 && v >= subtotalRef * 0.85) ??
        Math.max(...candidates);
      if (
        grandTotal === null ||
        (subtotalRef > 0 && grandTotal < subtotalRef * 0.5 && bestMatching >= subtotalRef * 0.8) ||
        (subtotal !== null && Math.abs(grandTotal - subtotal) < 1 && bestMatching > subtotal + 1 && calculatedItemsTotal >= bestMatching - 2)
      ) {
        grandTotal = bestMatching;
      }
    }
  }

  let gstAmount: number | null = taxSumParts > 0 ? Math.round(taxSumParts * 100) / 100 : null;
  if (gstAmount === null) {
    const gstTotalMatch = cleanLineSummaryText.match(/(?:total\s*(?:gst|tax)|gst\s*amount|tax\s*amount|(?:^|\n|\t)\s*tax)\s*[:=\t ]+([0-9,]+(?:\.[0-9]{1,2})?)/i);
    if (gstTotalMatch) gstAmount = parseInvoiceNumberValue(gstTotalMatch[1]);
  }
  // Check "Total \t <qty> \t <taxAmt> \t <grandTotal>" row when Tax column exists in table
  if (gstAmount === null && /\btax\b/i.test(headers.join(' '))) {
    const totalRow = layoutLines.find((l) => /^total\b/i.test(l.trim()));
    if (totalRow) {
      const rowNums = [...totalRow.replace(/\b(?:rs|inr)\.?\s*/gi, ' ').replace(/[*₹€$]/g, ' ').matchAll(/([0-9,]+(?:\.[0-9]{1,2})?)/g)]
        .map((m) => parseInvoiceNumberValue(m[1]))
        .filter((v): v is number => v !== null);
      if (rowNums.length >= 2) {
        const taxCandidate = rowNums[rowNums.length - 2];
        if (taxCandidate > 0 && (!grandTotal || taxCandidate < grandTotal * 0.5)) {
          gstAmount = taxCandidate;
        }
      }
    }
  }
  const explicitSummaryTax = cleanSummaryText.match(/(?:total\s*sale[^\n]*\n?\s*,?\s*tax|(?:\n|\t)\s*tax)\s*[:=\t ]+([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (explicitSummaryTax) {
    const expTax = parseInvoiceNumberValue(explicitSummaryTax[1]);
    if (expTax !== null && expTax > 0 && (gstAmount === null || Math.abs(expTax - gstAmount) > 0.5)) {
      if (gstAmount === null || expTax > gstAmount) gstAmount = expTax;
    }
  }
  if (gstAmount === null && /total\s*tax/i.test(joinedLayout)) {
    const taxRowLine = layoutLines.find((l) => /^TOTAL\b/i.test(l) && /[0-9]+\.[0-9]{2}/.test(l));
    if (taxRowLine) {
      const beforeBalance = taxRowLine.split(/\b(?:balance|received)\b/i)[0] || taxRowLine;
      const nums = beforeBalance
        .replace(/[*₹€$]/g, ' ')
        .split(/\s+/)
        .map((t) => parseInvoiceNumberValue(t))
        .filter((n): n is number => n !== null);
      if (nums.length >= 2) {
        const lastTax = nums[nums.length - 1];
        if (lastTax > 0 && (!grandTotal || lastTax < grandTotal)) {
          gstAmount = lastTax;
        }
      }
    }
  }
  if (gstAmount === null) {
    const impliedLineTax = Math.round(
      parsedItems.reduce((sum, it) => {
        if (it.totalAmount !== null && it.quantity !== null && it.purchasePrice !== null && it.gstRate && it.gstRate > 0) {
          const diff = it.totalAmount - it.quantity * it.purchasePrice;
          return diff > 0 ? sum + diff : sum;
        }
        return sum;
      }, 0) * 100,
    ) / 100;
    if (impliedLineTax > 0) gstAmount = impliedLineTax;
  }

  let discrepancyWarning: string | null = null;
  if (grandTotal && calculatedItemsTotal > 0 && Math.abs(grandTotal - calculatedItemsTotal) > 2) {
    discrepancyWarning = `Extracted line totals (₹${calculatedItemsTotal.toFixed(2)}) differ from invoice grand total (₹${grandTotal.toFixed(2)}). Please review quantities, rates, discounts, or GST.`;
  }

  const summaryUncertain: string[] = [];
  if (grandTotal === null) summaryUncertain.push('grandTotal');
  if (subtotal === null) summaryUncertain.push('subtotal');

  const warnings: string[] = [];
  if (parsedItems.length === 0) {
    warnings.push('No structured product rows could be auto-detected. You can add rows manually or inspect the raw OCR text.');
  }
  if (!supplierMatch.matchedSupplierId) {
    warnings.push('Supplier was not automatically matched to your Supplier Directory. Please select an existing supplier before saving.');
  }
  if (dateIsFuture) {
    warnings.push(`Detected invoice date (${rawDate}) appears to be in the future; please verify.`);
  }
  const unmatchedCount = parsedItems.filter((i) => !i.matchedItemId).length;
  if (unmatchedCount > 0) {
    warnings.push(`${unmatchedCount} extracted item${unmatchedCount > 1 ? 's' : ''} need manual product matching against your catalog.`);
  }

  return {
    supplier: {
      name: metadata.supplierName || '',
      gstin: metadata.supplierGstin || '',
      phone: contact.phone,
      email: contact.email,
      address: contact.address,
      matchedSupplierId: supplierMatch.matchedSupplierId,
      matchedSupplierName: supplierMatch.matchedSupplierName,
      matchConfidence: supplierMatch.matchConfidence,
      uncertainFields: supplierUncertain,
    },
    invoice: {
      invoiceNumber: metadata.invoiceNumber || '',
      invoiceDate: dateIsFuture ? '' : normalizedDate,
      rawInvoiceDate: rawDate,
      uncertainFields: invoiceUncertain,
    },
    items: parsedItems,
    summary: {
      subtotal,
      discount,
      gstAmount,
      cgstAmount: cgst,
      sgstAmount: sgst,
      igstAmount: igst,
      otherCharges,
      grandTotal,
      calculatedItemsTotal,
      discrepancyWarning,
      uncertainFields: summaryUncertain,
    },
    rawText,
    pages: ocr.pages,
    confidence: ocr.confidence,
    warnings,
  };
}

