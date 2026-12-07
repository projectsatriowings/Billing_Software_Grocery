import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vision from '@google-cloud/vision';
import { PDFParse } from 'pdf-parse';
import { env } from '../env.ts';
import { HttpError, bad } from '../http.ts';

const { ImageAnnotatorClient } = vision;
type VisionClient = InstanceType<typeof ImageAnnotatorClient>;

export const MAX_OCR_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const VISION_TIMEOUT_MS = 35_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 40;
const VISION_SYNC_PDF_PAGE_BATCH = 5;
const DEFAULT_MAX_PDF_PAGES = 15;

export type SupportedOcrMimeType = 'image/jpeg' | 'image/png' | 'application/pdf';

export interface OcrDocumentInput {
  buffer: Buffer;
  fileName: string;
  mimeType?: string;
  languageHints?: string[];
  /** Optional tenant/user scope key for short-lived duplicate request deduplication. */
  cacheScope?: string;
  /** Maximum PDF pages to OCR via Google Vision batchAnnotateFiles. */
  maxPdfPages?: number;
}

export interface OcrExtractionResult {
  rawText: string;
  layoutLines: string[];
  pages: number;
  confidence: number | null;
  provider: 'google_vision';
  mimeType: SupportedOcrMimeType;
  deduplicated?: boolean;
}

interface CachedOcrEntry {
  expiresAt: number;
  result: OcrExtractionResult;
}

interface ServiceAccountJson {
  type?: string;
  project_id?: string;
  client_email?: string;
  private_key?: string;
}

const ocrCache = new Map<string, CachedOcrEntry>();
let cachedClient: { keyPath: string; mtimeMs: number; client: VisionClient } | null = null;

/**
 * Resolves the Google Cloud Service Account credentials file path reliably
 * regardless of the working directory from which the Node.js server was launched.
 */
export function resolveGoogleCredentialsPath(): string {
  const configured = (env.googleApplicationCredentials || process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (!configured) {
    throw new HttpError(
      503,
      'OCR_NOT_CONFIGURED',
      'Document OCR credentials are not configured on the server. Please contact your administrator.',
    );
  }

  const serviceDir = path.dirname(fileURLToPath(import.meta.url)); // .../server/src/services
  const serverRoot = path.resolve(serviceDir, '..', '..'); // .../server
  const repoRoot = path.resolve(serverRoot, '..');

  const candidates = path.isAbsolute(configured)
    ? [configured]
    : [
        path.resolve(serverRoot, configured),
        path.resolve(process.cwd(), configured),
        path.resolve(repoRoot, configured),
      ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }

  throw new HttpError(
    503,
    'OCR_NOT_CONFIGURED',
    'Document OCR credentials file was not found on the server. Please contact your administrator.',
  );
}

/**
 * Loads, validates, and caches an @google-cloud/vision ImageAnnotatorClient
 * authenticated via Google Cloud Service Account JSON credentials.
 */
function getVisionClient(): VisionClient {
  const credentialsPath = resolveGoogleCredentialsPath();

  let stat: fs.Stats;
  try {
    stat = fs.statSync(credentialsPath);
  } catch {
    throw new HttpError(
      503,
      'OCR_NOT_CONFIGURED',
      'Document OCR credentials file could not be accessed on the server.',
    );
  }

  if (cachedClient && cachedClient.keyPath === credentialsPath && cachedClient.mtimeMs === stat.mtimeMs) {
    return cachedClient.client;
  }

  let parsed: ServiceAccountJson;
  try {
    const raw = fs.readFileSync(credentialsPath, 'utf8');
    parsed = JSON.parse(raw) as ServiceAccountJson;
  } catch {
    throw new HttpError(
      503,
      'OCR_INVALID_CREDENTIALS',
      'Document OCR credentials are invalid on the server. Please contact your administrator.',
    );
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.type !== 'service_account' ||
    typeof parsed.client_email !== 'string' ||
    !parsed.client_email.trim() ||
    typeof parsed.private_key !== 'string' ||
    !parsed.private_key.includes('BEGIN PRIVATE KEY')
  ) {
    throw new HttpError(
      503,
      'OCR_INVALID_CREDENTIALS',
      'Document OCR service account credentials are incomplete or malformed.',
    );
  }

  // Set resolved absolute path for Google ADC so working-directory differences never break auth
  process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
  const client = new ImageAnnotatorClient();

  cachedClient = { keyPath: credentialsPath, mtimeMs: stat.mtimeMs, client };
  return client;
}

/**
 * Validates file size, extension, declared MIME type, and binary magic bytes
 * so invalid or disguised uploads are rejected before calling Google Cloud Vision.
 */
export function validateOcrFile(
  buffer: Buffer,
  fileName: string,
  mimeType?: string,
): SupportedOcrMimeType {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw bad('Uploaded invoice file is empty.', 'EMPTY_FILE');
  }
  if (buffer.byteLength > MAX_OCR_FILE_BYTES) {
    throw new HttpError(
      413,
      'FILE_TOO_LARGE',
      'Uploaded invoice file exceeds the 10 MB limit. Please upload a smaller image or PDF.',
    );
  }

  const lowerName = (fileName || '').toLowerCase();
  const lowerMime = (mimeType || '').toLowerCase();

  const isJpegSig = buffer.byteLength >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPngSig =
    buffer.byteLength >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isPdfSig =
    buffer.byteLength >= 5 &&
    buffer.subarray(0, 5).toString('ascii') === '%PDF-';

  if (isJpegSig) return 'image/jpeg';
  if (isPngSig) return 'image/png';
  if (isPdfSig) return 'application/pdf';

  if (
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg') ||
    lowerName.endsWith('.png') ||
    lowerName.endsWith('.pdf') ||
    lowerMime === 'image/jpeg' ||
    lowerMime === 'image/png' ||
    lowerMime === 'application/pdf'
  ) {
    throw bad(
      'The uploaded file appears corrupted or does not match JPG, PNG, or PDF format.',
      'INVALID_FILE_SIGNATURE',
    );
  }

  throw bad('Unsupported file type. Please upload a JPG, JPEG, PNG, or PDF invoice.', 'UNSUPPORTED_FILE_TYPE');
}

export function decodeBase64Upload(fileData: string): Buffer {
  const trimmed = (fileData || '').trim();
  if (!trimmed) {
    throw bad('Invoice file data is required.', 'VALIDATION', { field: 'fileData' });
  }
  const cleanBase64 = trimmed.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!cleanBase64 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
    throw bad('Invalid base64 file payload.', 'INVALID_FILE_DATA');
  }
  const buffer = Buffer.from(cleanBase64, 'base64');
  if (buffer.byteLength === 0) {
    throw bad('Uploaded invoice file is empty.', 'EMPTY_FILE');
  }
  return buffer;
}

interface PositionedWord {
  text: string;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  midY: number;
  height: number;
  confidence: number | null;
}

/**
 * Reconstructs column-aware text lines from Google Vision fullTextAnnotation pages
 * using word bounding boxes so tabular invoice rows stay separated and aligned.
 */
export function buildLayoutLinesFromVisionPages(pages: any[]): {
  layoutLines: string[];
  avgConfidence: number | null;
} {
  if (!Array.isArray(pages) || pages.length === 0) {
    return { layoutLines: [], avgConfidence: null };
  }

  const allLines: string[] = [];
  let confSum = 0;
  let confCount = 0;

  for (const page of pages) {
    const words: PositionedWord[] = [];
    const blocks = Array.isArray(page?.blocks) ? page.blocks : [];

    for (const block of blocks) {
      const paragraphs = Array.isArray(block?.paragraphs) ? block.paragraphs : [];
      for (const para of paragraphs) {
        const paraWords = Array.isArray(para?.words) ? para.words : [];
        for (const w of paraWords) {
          const symbols = Array.isArray(w?.symbols) ? w.symbols : [];
          const text = symbols.map((s: any) => s?.text ?? '').join('').trim();
          if (!text) continue;

          const hasPixelVertices = Array.isArray(w?.boundingBox?.vertices) && w.boundingBox.vertices.length >= 2;
          const vertices = hasPixelVertices
            ? w.boundingBox.vertices
            : Array.isArray(w?.boundingBox?.normalizedVertices)
              ? w.boundingBox.normalizedVertices
              : [];

          if (vertices.length < 2) continue;

          // Vision PDF responses use normalizedVertices (0..1); scale to page dimensions or virtual pixels
          const scaleX = hasPixelVertices ? 1 : (Number(page?.width) > 10 ? Number(page.width) : 1000);
          const scaleY = hasPixelVertices ? 1 : (Number(page?.height) > 10 ? Number(page.height) : 1400);

          const xs = vertices.map((v: any) => Number(v?.x ?? 0) * scaleX);
          const ys = vertices.map((v: any) => Number(v?.y ?? 0) * scaleY);
          const minX = Math.min(...xs);
          const maxX = Math.max(...xs);
          const minY = Math.min(...ys);
          const maxY = Math.max(...ys);
          const height = Math.max(1, maxY - minY);
          const conf = typeof w?.confidence === 'number' ? w.confidence : null;
          if (conf !== null) {
            confSum += conf;
            confCount++;
          }

          words.push({
            text,
            minX,
            maxX,
            minY,
            maxY,
            midY: (minY + maxY) / 2,
            height,
            confidence: conf,
          });
        }
      }
    }

    if (words.length === 0) continue;

    const sortedHeights = [...words].map((w) => w.height).sort((a, b) => a - b);
    const medianHeight = sortedHeights[Math.floor(sortedHeights.length / 2)] || 16;
    const rowTolerance = Math.max(5, medianHeight * 0.55);
    const colGapThreshold = Math.max(8, medianHeight * 0.72);

    words.sort((a, b) => a.midY - b.midY || a.minX - b.minX);

    const rows: { anchorY: number; words: PositionedWord[] }[] = [];
    for (const word of words) {
      let targetRow: { anchorY: number; words: PositionedWord[] } | null = null;
      let bestDiff = Infinity;
      for (const row of rows) {
        const diff = Math.abs(word.midY - row.anchorY);
        if (diff <= rowTolerance && diff < bestDiff) {
          bestDiff = diff;
          targetRow = row;
        }
      }
      if (targetRow) {
        targetRow.words.push(word);
        const totalY = targetRow.words.reduce((acc, item) => acc + item.midY, 0);
        targetRow.anchorY = totalY / targetRow.words.length;
      } else {
        rows.push({ anchorY: word.midY, words: [word] });
      }
    }

    rows.sort((a, b) => a.anchorY - b.anchorY);

    for (const row of rows) {
      row.words.sort((a, b) => a.minX - b.minX);
      let line = '';
      for (let i = 0; i < row.words.length; i++) {
        const cur = row.words[i];
        if (i === 0) {
          line = cur.text;
          continue;
        }
        const prev = row.words[i - 1];
        const gap = cur.minX - prev.maxX;
        if (gap >= colGapThreshold) {
          line += `\t${cur.text}`;
        } else if (/^[%.,:;)]$/.test(cur.text) || /^[(\-]$/.test(prev.text) || cur.text === '-') {
          line += cur.text;
        } else {
          line += ` ${cur.text}`;
        }
      }
      const trimmedLine = line.trim();
      if (trimmedLine) {
        allLines.push(trimmedLine);
      }
    }
  }

  return {
    layoutLines: allLines,
    avgConfidence: confCount > 0 ? Math.round((confSum / confCount) * 1000) / 1000 : null,
  };
}

/**
 * Maps Google Cloud Vision gRPC/REST errors into safe user-facing HttpErrors
 * without exposing credentials, private keys, or internal stack traces.
 */
function mapVisionError(err: any): HttpError {
  if (err instanceof HttpError) return err;

  const grpcCode = Number(err?.code ?? err?.status ?? 0);
  const msgLower = String(err?.message ?? err?.details ?? '').toLowerCase();
  const reason = String(err?.statusDetails?.[0]?.reason ?? err?.reason ?? '').toUpperCase();

  if (
    msgLower.includes('billing') ||
    reason === 'BILLING_DISABLED' ||
    msgLower.includes('billing account')
  ) {
    return new HttpError(
      502,
      'OCR_BILLING_REQUIRED',
      'Document OCR service billing is not enabled on the cloud project. Please contact your administrator.',
    );
  }

  if (
    reason === 'SERVICE_DISABLED' ||
    msgLower.includes('has not been used in project') ||
    msgLower.includes('is disabled') ||
    msgLower.includes('api has not been enabled')
  ) {
    return new HttpError(
      502,
      'OCR_API_NOT_ENABLED',
      'Cloud Vision API is not enabled on the configured cloud project. Please contact your administrator.',
    );
  }

  if (grpcCode === 8 || grpcCode === 429 || reason === 'RESOURCE_EXHAUSTED' || msgLower.includes('quota')) {
    return new HttpError(
      429,
      'OCR_QUOTA_EXCEEDED',
      'Document OCR quota or rate limit reached. Please wait a moment and try again.',
    );
  }

  if (grpcCode === 7 || grpcCode === 16 || grpcCode === 401 || grpcCode === 403 || msgLower.includes('permission') || msgLower.includes('unauthenticated') || msgLower.includes('invalid_grant')) {
    return new HttpError(
      502,
      'OCR_PERMISSION_DENIED',
      'Document OCR service account lacks required permissions or credentials are invalid. Please contact your administrator.',
    );
  }

  if (grpcCode === 3 || grpcCode === 400 || msgLower.includes('bad image') || msgLower.includes('invalid argument') || msgLower.includes('corrupt')) {
    return bad(
      'Unable to process this invoice file. Please ensure it is a valid, uncorrupted JPG, PNG, or PDF.',
      'OCR_INVALID_DOCUMENT',
    );
  }

  if (grpcCode === 4 || msgLower.includes('deadline') || msgLower.includes('timed out')) {
    return new HttpError(
      504,
      'OCR_TIMEOUT',
      'Document OCR timed out while reading the invoice. Please try again with a clearer or smaller file.',
    );
  }

  if (
    grpcCode === 14 ||
    msgLower.includes('enotfound') ||
    msgLower.includes('econnreset') ||
    msgLower.includes('econnrefused') ||
    msgLower.includes('etimedout') ||
    msgLower.includes('network') ||
    msgLower.includes('unavailable')
  ) {
    return new HttpError(
      502,
      'OCR_NETWORK_ERROR',
      'Could not connect to the document OCR service. Please check internet connectivity and try again.',
    );
  }

  return new HttpError(
    502,
    'OCR_PROVIDER_ERROR',
    'Document OCR service failed to process the invoice. Please try again or enter details manually.',
  );
}

function getCachedOcr(cacheKey: string): OcrExtractionResult | null {
  const entry = ocrCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    ocrCache.delete(cacheKey);
    return null;
  }
  return { ...entry.result, deduplicated: true };
}

function setCachedOcr(cacheKey: string, result: OcrExtractionResult): void {
  const now = Date.now();
  for (const [k, v] of ocrCache.entries()) {
    if (now > v.expiresAt) ocrCache.delete(k);
  }
  if (ocrCache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = ocrCache.keys().next().value;
    if (oldestKey) ocrCache.delete(oldestKey);
  }
  ocrCache.set(cacheKey, {
    expiresAt: now + CACHE_TTL_MS,
    result,
  });
}

/**
 * Reusable Google Cloud Vision DOCUMENT_TEXT_DETECTION OCR service
 * authenticated via Google Cloud Service Account JSON credentials.
 * Supports JPG, JPEG, PNG, and multi-page PDF documents.
 */
export async function extractTextWithGoogleVision(input: OcrDocumentInput): Promise<OcrExtractionResult> {
  const mimeType = validateOcrFile(input.buffer, input.fileName, input.mimeType);
  const client = getVisionClient();

  const fileHash = crypto.createHash('sha256').update(input.buffer).digest('hex');
  const cacheKey = `${input.cacheScope || 'global'}:${mimeType}:${fileHash}`;
  const cached = getCachedOcr(cacheKey);
  if (cached) {
    return cached;
  }

  const languageHints = input.languageHints && input.languageHints.length > 0 ? input.languageHints : ['en'];

  let rawText = '';
  let layoutLines: string[] = [];
  let pagesCount = 1;
  let avgConfidence: number | null = null;

  if (mimeType === 'application/pdf') {
    const maxPages = Math.min(Math.max(input.maxPdfPages ?? DEFAULT_MAX_PDF_PAGES, 1), 25);
    let knownTotalPages: number | null = null;

    // Inspect PDF page count when possible so we only request existing pages
    let pdfParser: PDFParse | null = null;
    try {
      pdfParser = new PDFParse({ data: input.buffer });
      const info = await pdfParser.getText();
      if (info?.total && info.total > 0) {
        knownTotalPages = info.total;
      }
    } catch {
      // Ignore pre-check error; proceed with Vision batchAnnotateFiles
    } finally {
      if (pdfParser) {
        try { await pdfParser.destroy(); } catch { /* ignore */ }
      }
    }

    const pagesToScan = knownTotalPages ? Math.min(knownTotalPages, maxPages) : Math.min(5, maxPages);
    const textChunks: string[] = [];
    const visionPages: any[] = [];

    try {
      for (let start = 1; start <= pagesToScan; start += VISION_SYNC_PDF_PAGE_BATCH) {
        const end = Math.min(start + VISION_SYNC_PDF_PAGE_BATCH - 1, pagesToScan);
        const batchPages: number[] = [];
        for (let p = start; p <= end; p++) batchPages.push(p);

        const [batchRes] = await client.batchAnnotateFiles(
          {
            requests: [
              {
                inputConfig: {
                  content: input.buffer,
                  mimeType: 'application/pdf',
                },
                features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
                pages: batchPages,
                imageContext: { languageHints },
              },
            ],
          },
          { timeout: VISION_TIMEOUT_MS },
        );

        const fileResp = batchRes?.responses?.[0];
        if (fileResp?.error) {
          throw mapVisionError(fileResp.error);
        }

        const pageResponses: any[] = Array.isArray(fileResp?.responses) ? fileResp.responses : [];
        if (fileResp?.totalPages) {
          pagesCount = Number(fileResp.totalPages);
        } else {
          pagesCount = Math.max(pagesCount, pageResponses.length);
        }

        for (const pageResp of pageResponses) {
          if (pageResp?.error) continue;
          const pageText = (pageResp?.fullTextAnnotation?.text || '').trim();
          if (pageText) textChunks.push(pageText);
          if (Array.isArray(pageResp?.fullTextAnnotation?.pages)) {
            visionPages.push(...pageResp.fullTextAnnotation.pages);
          }
        }
      }

      rawText = textChunks.join('\n').trim();
      const layout = buildLayoutLinesFromVisionPages(visionPages);
      layoutLines = layout.layoutLines;
      avgConfidence = layout.avgConfidence;
    } catch (visionPdfErr: any) {
      // Fallback to digital PDF text extraction only if Vision fails on PDF structure
      let fallbackParser: PDFParse | null = null;
      try {
        fallbackParser = new PDFParse({ data: input.buffer });
        const textResult = await fallbackParser.getText();
        const digitalText = (textResult.text || '').trim();
        if (digitalText.length >= 40 && /[a-zA-Z]{3,}/.test(digitalText)) {
          rawText = digitalText;
          pagesCount = textResult.total || 1;
          layoutLines = digitalText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        } else {
          throw mapVisionError(visionPdfErr);
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        console.warn(JSON.stringify({ level: 'warn', msg: 'Google Vision PDF OCR error', code: (visionPdfErr as any)?.code || 'VISION_PDF_ERR' }));
        throw mapVisionError(visionPdfErr);
      } finally {
        if (fallbackParser) {
          try { await fallbackParser.destroy(); } catch { /* ignore */ }
        }
      }
    }
  } else {
    // JPG / JPEG / PNG via DOCUMENT_TEXT_DETECTION
    try {
      const [imgResp] = await client.documentTextDetection({
        image: { content: input.buffer },
        imageContext: { languageHints },
      });

      if (imgResp?.error) {
        throw mapVisionError(imgResp.error);
      }

      rawText = (imgResp?.fullTextAnnotation?.text || imgResp?.textAnnotations?.[0]?.description || '').trim();
      const visionPages = Array.isArray(imgResp?.fullTextAnnotation?.pages) ? imgResp.fullTextAnnotation.pages : [];
      pagesCount = Math.max(1, visionPages.length || 1);
      const layout = buildLayoutLinesFromVisionPages(visionPages);
      layoutLines = layout.layoutLines;
      avgConfidence = layout.avgConfidence;
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      console.warn(JSON.stringify({ level: 'warn', msg: 'Google Vision image OCR error', code: err?.code || 'VISION_IMG_ERR' }));
      throw mapVisionError(err);
    }
  }

  if (!rawText) {
    throw bad(
      'No readable text was detected in this invoice. The image may be blurry, blank, or cropped. Please upload a clearer photo or enter details manually.',
      'OCR_EMPTY',
    );
  }

  if (layoutLines.length === 0) {
    layoutLines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }

  const result: OcrExtractionResult = {
    rawText,
    layoutLines,
    pages: pagesCount,
    confidence: avgConfidence,
    provider: 'google_vision',
    mimeType,
  };

  setCachedOcr(cacheKey, result);
  return result;
}
