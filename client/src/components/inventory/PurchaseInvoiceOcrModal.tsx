import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Camera,
  CheckCircle2,
  Edit3,
  FileText,
  Layers,
  Plus,
  Receipt,
  RefreshCw,
  ScanLine,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  scanPurchaseInvoiceOcr,
  type Item,
  type Party,
  type PurchaseInvoiceOcrResult,
  type PurchaseOcrProductItem,
} from '../../api.ts';

export interface ConfirmedPurchaseOcrPayload {
  supplierId: string;
  supplierName: string;
  supplierGstin: string;
  supplierPhone: string;
  supplierEmail: string;
  supplierAddress: string;
  invoiceNumber: string;
  invoiceDate: string;
  otherCharges: number;
  discount: number;
  grandTotal: number | null;
  attachmentName: string;
  attachmentData: string;
  items: Array<{
    itemId: string;
    name: string;
    description: string;
    sizeVariant: string;
    unit: string;
    quantity: number;
    purchasePrice: number;
    sellingPrice: number | null;
    discountAmount: number;
    gstRateBp: number;
    totalAmount: number | null;
  }>;
}

interface PurchaseInvoiceOcrModalProps {
  isOpen: boolean;
  suppliers: Party[];
  items: Item[];
  onClose: () => void;
  onConfirm: (payload: ConfirmedPurchaseOcrPayload) => void;
  onOpenNewSupplier?: () => void;
  onOpenNewItem?: () => void;
}

type OcrStep = 'upload' | 'camera' | 'processing' | 'review';

const ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.pdf'];
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_PURCHASE_ATTACHMENT_BYTES = 5 * 1024 * 1024;

function isAllowedInvoiceFile(file: File): boolean {
  const name = file.name.toLowerCase();
  const type = (file.type || '').toLowerCase();
  return (
    ALLOWED_EXTENSIONS.some((ext) => name.endsWith(ext)) ||
    type === 'image/jpeg' ||
    type === 'image/png' ||
    type === 'application/pdf'
  );
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read selected file.'));
    reader.readAsDataURL(file);
  });
}

export const PurchaseInvoiceOcrModal: React.FC<PurchaseInvoiceOcrModalProps> = ({
  isOpen,
  suppliers,
  items,
  onClose,
  onConfirm,
  onOpenNewSupplier,
  onOpenNewItem,
}) => {
  const [step, setStep] = useState<OcrStep>('upload');
  const [isDragging, setIsDragging] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [processingStage, setProcessingStage] = useState('Uploading invoice...');
  const [isEditingDetails, setIsEditingDetails] = useState(true);
  const [showRawText, setShowRawText] = useState(false);

  // Selected document state
  const [selectedFileName, setSelectedFileName] = useState('');
  const [selectedMimeType, setSelectedMimeType] = useState('');
  const [selectedDataUrl, setSelectedDataUrl] = useState('');
  const [selectedFileSize, setSelectedFileSize] = useState(0);

  // Editable OCR extraction state
  const [ocrData, setOcrData] = useState<PurchaseInvoiceOcrResult | null>(null);
  const [supplierId, setSupplierId] = useState('');
  const [supplierName, setSupplierName] = useState('');
  const [supplierGstin, setSupplierGstin] = useState('');
  const [supplierPhone, setSupplierPhone] = useState('');
  const [supplierEmail, setSupplierEmail] = useState('');
  const [supplierAddress, setSupplierAddress] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [rawInvoiceDate, setRawInvoiceDate] = useState('');
  const [ocrItems, setOcrItems] = useState<PurchaseOcrProductItem[]>([]);
  const [subtotal, setSubtotal] = useState<string>('');
  const [discount, setDiscount] = useState<string>('');
  const [gstAmount, setGstAmount] = useState<string>('');
  const [otherCharges, setOtherCharges] = useState<string>('');
  const [grandTotal, setGrandTotal] = useState<string>('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const mobileCameraInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const supplierSectionRef = useRef<HTMLDivElement>(null);
  const lastScanKeyRef = useRef<string>('');

  const stopCameraStream = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  };

  useEffect(() => {
    if (!isOpen) {
      stopCameraStream();
    }
    return () => {
      stopCameraStream();
    };
  }, [isOpen]);

  // If a new supplier was added while OCR modal is open, auto-select if name/GSTIN matches
  useEffect(() => {
    if (!isOpen || supplierId || !supplierName.trim()) return;
    const normGstin = supplierGstin.trim().toUpperCase();
    const normName = supplierName.trim().toLowerCase();
    const found = suppliers.find(
      (s) =>
        (normGstin && (s.gstin || '').trim().toUpperCase() === normGstin) ||
        s.name.trim().toLowerCase() === normName,
    );
    if (found) {
      setSupplierId(found.id);
    }
  }, [isOpen, suppliers, supplierId, supplierName, supplierGstin]);

  const resetAll = () => {
    stopCameraStream();
    setStep('upload');
    setErrorMsg('');
    setSelectedFileName('');
    setSelectedMimeType('');
    setSelectedDataUrl('');
    setSelectedFileSize(0);
    setOcrData(null);
    setSupplierId('');
    setSupplierName('');
    setSupplierGstin('');
    setSupplierPhone('');
    setSupplierEmail('');
    setSupplierAddress('');
    setInvoiceNumber('');
    setInvoiceDate('');
    setRawInvoiceDate('');
    setOcrItems([]);
    setSubtotal('');
    setDiscount('');
    setGstAmount('');
    setOtherCharges('');
    setGrandTotal('');
    setShowRawText(false);
    setIsEditingDetails(true);
    lastScanKeyRef.current = '';
  };

  const applyOcrResponse = (ocr: PurchaseInvoiceOcrResult) => {
    setOcrData(ocr);
    setSupplierId(ocr.supplier.matchedSupplierId || '');
    setSupplierName(ocr.supplier.name || '');
    setSupplierGstin(ocr.supplier.gstin || '');
    setSupplierPhone(ocr.supplier.phone || '');
    setSupplierEmail(ocr.supplier.email || '');
    setSupplierAddress(ocr.supplier.address || '');
    setInvoiceNumber(ocr.invoice.invoiceNumber || '');
    setInvoiceDate(ocr.invoice.invoiceDate || '');
    setRawInvoiceDate(ocr.invoice.rawInvoiceDate || '');
    setOcrItems(ocr.items || []);
    setSubtotal(ocr.summary.subtotal !== null ? String(ocr.summary.subtotal) : '');
    setDiscount(ocr.summary.discount !== null ? String(ocr.summary.discount) : '');
    setGstAmount(ocr.summary.gstAmount !== null ? String(ocr.summary.gstAmount) : '');
    setOtherCharges(ocr.summary.otherCharges !== null ? String(ocr.summary.otherCharges) : '');
    setGrandTotal(ocr.summary.grandTotal !== null ? String(ocr.summary.grandTotal) : '');
    setIsEditingDetails(true);
    setStep('review');
  };

  const processDocumentForOcr = async (fileName: string, mimeType: string, dataUrl: string, sizeBytes: number) => {
    const scanKey = `${fileName}:${sizeBytes}:${dataUrl.slice(0, 64)}:${dataUrl.slice(-32)}`;
    if (step === 'processing' && lastScanKeyRef.current === scanKey) {
      return;
    }
    lastScanKeyRef.current = scanKey;

    setErrorMsg('');
    setSelectedFileName(fileName);
    setSelectedMimeType(mimeType);
    setSelectedDataUrl(dataUrl);
    setSelectedFileSize(sizeBytes);
    setStep('processing');
    setProcessingStage('Uploading invoice to OCR service...');

    const stages = [
      'Uploading invoice to OCR service...',
      'Detecting document text with Google Cloud Vision...',
      'Identifying supplier details, invoice items & GST totals...',
      'Matching products with your existing catalog...',
    ];
    let stageIdx = 0;
    const timer = window.setInterval(() => {
      stageIdx = Math.min(stageIdx + 1, stages.length - 1);
      setProcessingStage(stages[stageIdx]);
    }, 1500);

    try {
      const res = await scanPurchaseInvoiceOcr({
        fileName,
        fileData: dataUrl,
        mimeType,
      });
      window.clearInterval(timer);
      if (!res?.ok || !res.ocr) {
        throw new Error('Unable to extract invoice details. Please try again.');
      }
      applyOcrResponse(res.ocr);
    } catch (err: any) {
      window.clearInterval(timer);
      setErrorMsg(err?.message || 'OCR extraction failed. Please upload a clearer image or PDF.');
      setStep('upload');
    }
  };

  const handleFilePicked = async (file: File) => {
    setErrorMsg('');
    if (!isAllowedInvoiceFile(file)) {
      setErrorMsg('Unsupported file format. Please upload a JPG, JPEG, PNG, or PDF invoice.');
      return;
    }
    if (file.size <= 0) {
      setErrorMsg('The selected file is empty.');
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setErrorMsg('File exceeds 10 MB limit. Please upload a smaller image or compressed PDF.');
      return;
    }

    try {
      const dataUrl = await fileToDataUrl(file);
      const mimeType =
        file.type ||
        (file.name.toLowerCase().endsWith('.pdf')
          ? 'application/pdf'
          : file.name.toLowerCase().endsWith('.png')
            ? 'image/png'
            : 'image/jpeg');
      await processDocumentForOcr(file.name, mimeType, dataUrl, file.size);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not read the selected invoice file.');
    }
  };

  const handleStartCamera = async () => {
    setErrorMsg('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      // Fallback to native file camera input on older environments
      mobileCameraInputRef.current?.click();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
      streamRef.current = stream;
      setStep('camera');
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      }, 50);
    } catch {
      // Fallback to native device capture if camera permission/device API unavailable
      mobileCameraInputRef.current?.click();
    }
  };

  const handleCapturePhoto = async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setErrorMsg('Camera feed is not ready yet. Please try again.');
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setErrorMsg('Could not capture image from camera.');
      return;
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    stopCameraStream();

    const approxBytes = Math.round((dataUrl.length * 3) / 4);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    await processDocumentForOcr(`invoice-capture-${stamp}.jpg`, 'image/jpeg', dataUrl, approxBytes);
  };

  const handleUpdateItem = (rowId: string, patch: Partial<PurchaseOcrProductItem>) => {
    setOcrItems((prev) =>
      prev.map((row) => {
        if (row.rowId !== rowId) return row;
        const next = { ...row, ...patch };
        if (patch.matchedItemId !== undefined) {
          const catalogMatch = items.find((it) => it.id === patch.matchedItemId);
          if (catalogMatch) {
            next.matchedItemName = catalogMatch.name;
            next.matchedItemUnit = catalogMatch.unit || next.unit;
            next.unit = catalogMatch.unit || next.unit;
            next.matchedSellingPrice = catalogMatch.priceMinor ? Number((catalogMatch.priceMinor / 100).toFixed(2)) : null;
            next.matchedTaxRateBp = catalogMatch.taxRateBp ?? null;
            next.matchConfidence = 'exact';
            if (next.gstRate === null && catalogMatch.taxRateBp != null) {
              next.gstRate = catalogMatch.taxRateBp / 100;
            }
          } else {
            next.matchedItemName = null;
            next.matchConfidence = 'none';
          }
        }
        // Recompute uncertain fields dynamically
        const uncertain: string[] = [];
        if (!next.productName.trim()) uncertain.push('productName');
        if (next.quantity === null || next.quantity <= 0) uncertain.push('quantity');
        if (next.purchasePrice === null || next.purchasePrice < 0) uncertain.push('purchasePrice');
        if (!next.matchedItemId) uncertain.push('matchedItemId');
        next.uncertainFields = uncertain;
        return next;
      }),
    );
  };

  const handleAddEmptyRow = () => {
    setOcrItems((prev) => [
      ...prev,
      {
        rowId: `ocr-manual-${Date.now()}`,
        productName: '',
        description: '',
        sizeVariant: '',
        quantity: null,
        unit: 'pcs',
        purchasePrice: null,
        sellingPrice: null,
        discountAmount: null,
        gstRate: 5,
        hsn: '',
        totalAmount: null,
        matchedItemId: null,
        matchedItemName: null,
        matchedItemUnit: null,
        matchedSellingPrice: null,
        matchedTaxRateBp: null,
        matchConfidence: 'none',
        rawLine: '',
        uncertainFields: ['productName', 'quantity', 'purchasePrice', 'matchedItemId'],
      },
    ]);
  };

  const handleRemoveRow = (rowId: string) => {
    setOcrItems((prev) => prev.filter((r) => r.rowId !== rowId));
  };

  const computedSummary = useMemo(() => {
    const itemsSum = ocrItems.reduce((sum, r) => {
      if (r.totalAmount !== null && !Number.isNaN(r.totalAmount)) return sum + r.totalAmount;
      if (r.quantity !== null && r.purchasePrice !== null) {
        return sum + Math.max(0, r.quantity * r.purchasePrice - (r.discountAmount || 0));
      }
      return sum;
    }, 0);
    return Math.round(itemsSum * 100) / 100;
  }, [ocrItems]);

  const uncertainCount = useMemo(() => {
    let count = 0;
    if (!supplierId) count++;
    if (!invoiceNumber.trim()) count++;
    if (!invoiceDate.trim()) count++;
    for (const r of ocrItems) {
      if (r.uncertainFields.length > 0) count++;
    }
    return count;
  }, [supplierId, invoiceNumber, invoiceDate, ocrItems]);

  const handleConfirmAndContinue = () => {
    const attachmentOk = selectedFileSize <= MAX_PURCHASE_ATTACHMENT_BYTES;
    const confirmed: ConfirmedPurchaseOcrPayload = {
      supplierId,
      supplierName: supplierName.trim(),
      supplierGstin: supplierGstin.trim().toUpperCase(),
      supplierPhone: supplierPhone.trim(),
      supplierEmail: supplierEmail.trim(),
      supplierAddress: supplierAddress.trim(),
      invoiceNumber: invoiceNumber.trim(),
      invoiceDate: invoiceDate.trim(),
      otherCharges: parseFloat(otherCharges || '0') || 0,
      discount: parseFloat(discount || '0') || 0,
      grandTotal: grandTotal.trim() ? (parseFloat(grandTotal) || null) : null,
      attachmentName: attachmentOk ? selectedFileName : '',
      attachmentData: attachmentOk ? selectedDataUrl : '',
      items: ocrItems.map((row) => ({
        itemId: row.matchedItemId || '',
        name: row.matchedItemName || row.productName.trim() || 'Scanned Item',
        description: row.description.trim(),
        sizeVariant: row.sizeVariant.trim(),
        unit: row.matchedItemUnit || row.unit || 'pcs',
        quantity: row.quantity !== null && row.quantity > 0 ? row.quantity : 1,
        purchasePrice: row.purchasePrice !== null && row.purchasePrice >= 0 ? row.purchasePrice : 0,
        sellingPrice: row.sellingPrice,
        discountAmount: row.discountAmount !== null && row.discountAmount >= 0 ? row.discountAmount : 0,
        gstRateBp: row.gstRate !== null && !Number.isNaN(row.gstRate) ? Math.round(row.gstRate * 100) : (row.matchedTaxRateBp ?? 0),
        totalAmount: row.totalAmount,
      })),
    };
    onConfirm(confirmed);
    resetAll();
  };

  if (!isOpen) return null;

  return (
    <div className="pbm-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="pbm-ocr-modal-title">
      <div className="pbm-modal-container pbm-ocr-container">
        {/* Header */}
        <div className="pbm-header">
          <div className="pbm-header-left">
            <div className="pbm-header-icon-box">
              <ScanLine size={22} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <h3 id="pbm-ocr-modal-title" className="pbm-header-title">
                  Scan / Upload Supplier Invoice (OCR)
                </h3>
                <span className="pbm-badge-live">
                  <span className="pbm-live-dot" /> Google Vision OCR
                </span>
              </div>
              <div className="pbm-header-sub">
                Extract supplier details, line items, and GST totals into your purchase entry — review before saving
              </div>
            </div>
          </div>
          <button
            type="button"
            className="pbm-btn-close"
            onClick={() => {
              resetAll();
              onClose();
            }}
            title="Cancel and close"
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="pbm-body">
          {errorMsg && (
            <div
              style={{
                background: '#fef2f2',
                border: '1px solid #fecaca',
                color: '#b91c1c',
                borderRadius: '12px',
                padding: '0.75rem 1rem',
                fontSize: '0.82rem',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
              }}
            >
              <AlertTriangle size={16} />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* STEP 1: UPLOAD / CAMERA */}
          {step === 'upload' && (
            <div className="pbm-bento-tile">
              <div className="pbm-tile-heading">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <UploadCloud size={14} color="#6d4aff" /> Upload or Capture Supplier Invoice
                </span>
                <span style={{ fontSize: '0.72rem', color: '#64748b', textTransform: 'none', fontWeight: 600 }}>
                  Supports JPG, JPEG, PNG, PDF (Max 10 MB)
                </span>
              </div>

              <div
                className={`pbm-ocr-dropzone ${isDragging ? 'dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) handleFilePicked(f);
                }}
                onClick={() => fileInputRef.current?.click()}
              >
                <div
                  style={{
                    width: '56px',
                    height: '56px',
                    borderRadius: '14px',
                    background: '#ffffff',
                    border: '1px solid #ddd6fe',
                    color: '#6d4aff',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    boxShadow: '0 4px 12px rgba(109, 74, 255, 0.12)',
                  }}
                >
                  <UploadCloud size={26} />
                </div>
                <div>
                  <div style={{ fontSize: '0.96rem', fontWeight: 800, color: '#0f172a' }}>
                    Drop supplier invoice photo or PDF here
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '0.25rem' }}>
                    Click anywhere in this box to choose a file from your computer or phone
                  </div>
                </div>

                <div
                  style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap', justifyContent: 'center', marginTop: '0.35rem' }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="pbm-btn-primary"
                    style={{ padding: '0.55rem 1.15rem', fontSize: '0.82rem' }}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <UploadCloud size={15} /> Choose Invoice File
                  </button>
                  <button
                    type="button"
                    className="pbm-pill-btn blue"
                    style={{ padding: '0.55rem 1rem', fontSize: '0.82rem' }}
                    onClick={handleStartCamera}
                  >
                    <Camera size={15} /> Capture Using Camera
                  </button>
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) handleFilePicked(f);
                  }}
                />
                <input
                  ref={mobileCameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) handleFilePicked(f);
                  }}
                />
              </div>

              <div style={{ fontSize: '0.76rem', color: '#64748b', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <CheckCircle2 size={14} color="#10b981" />
                <span>
                  OCR only pre-fills an editable preview — nothing is saved to your inventory or ledger until you confirm in Purchase Entry.
                </span>
              </div>
            </div>
          )}

          {/* CAMERA CAPTURE VIEW */}
          {step === 'camera' && (
            <div className="pbm-bento-tile">
              <div className="pbm-tile-heading">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <Camera size={14} color="#6d4aff" /> Capture Supplier Invoice Photo
                </span>
                <button
                  type="button"
                  className="pbm-pill-btn"
                  onClick={() => {
                    stopCameraStream();
                    setStep('upload');
                  }}
                >
                  Back to Upload
                </button>
              </div>
              <div className="pbm-ocr-camera-box">
                <video ref={videoRef} className="pbm-ocr-camera-video" playsInline muted />
                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="pbm-btn-primary"
                    style={{ padding: '0.6rem 1.35rem', fontSize: '0.84rem' }}
                    onClick={handleCapturePhoto}
                  >
                    <Camera size={16} /> Capture &amp; Scan Invoice
                  </button>
                  <button
                    type="button"
                    className="pbm-pill-btn"
                    onClick={() => {
                      stopCameraStream();
                      setStep('upload');
                    }}
                  >
                    Cancel Camera
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* STEP 2: PROCESSING INDICATOR */}
          {step === 'processing' && (
            <div className="pbm-ocr-processing">
              <div className="pbm-ocr-spinner" />
              <div style={{ fontSize: '1rem', fontWeight: 800, color: '#0f172a' }}>{processingStage}</div>
              <div style={{ fontSize: '0.8rem', color: '#64748b', maxWidth: '460px' }}>
                Reading supplier details, item rows, quantities, rates, and GST amounts from{' '}
                <strong>{selectedFileName}</strong>. Please wait...
              </div>
            </div>
          )}

          {/* STEP 3: EDITABLE EXTRACTION PREVIEW */}
          {step === 'review' && ocrData && (
            <>
              {/* Verification Banner */}
              {(ocrData.warnings.length > 0 || ocrData.summary.discrepancyWarning || uncertainCount > 0) && (
                <div
                  style={{
                    background: '#fffbeb',
                    border: '1.5px solid #fcd34d',
                    borderRadius: '12px',
                    padding: '0.75rem 1rem',
                    fontSize: '0.79rem',
                    color: '#92400e',
                  }}
                >
                  <div style={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '0.3rem' }}>
                    <AlertTriangle size={15} color="#d97706" />
                    <span>
                      Manual Verification Recommended ({uncertainCount} field{uncertainCount === 1 ? '' : 's'} / row
                      {uncertainCount === 1 ? '' : 's'} highlighted)
                    </span>
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '1.25rem', lineHeight: 1.5 }}>
                    {ocrData.summary.discrepancyWarning && <li>{ocrData.summary.discrepancyWarning}</li>}
                    {ocrData.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                    {selectedFileSize > MAX_PURCHASE_ATTACHMENT_BYTES && (
                      <li>
                        Invoice file exceeds 5 MB so it will not be stored as a purchase attachment automatically (OCR text &amp; fields are preserved).
                      </li>
                    )}
                  </ul>
                </div>
              )}

              <div className="pbm-ocr-review-layout">
                {/* Left: Original Invoice Preview & Raw OCR Text */}
                <div className="pbm-ocr-preview-pane">
                  <div className="pbm-tile-heading">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      <FileText size={14} color="#6d4aff" /> Original Invoice
                    </span>
                    <span style={{ fontSize: '0.7rem', color: '#64748b', textTransform: 'none' }}>
                      {ocrData.pages} pg{ocrData.pages > 1 ? 's' : ''}
                      {ocrData.confidence !== null ? ` • ${Math.round(ocrData.confidence * 100)}% conf` : ''}
                    </span>
                  </div>

                  <div className="pbm-ocr-preview-frame">
                    {selectedMimeType.startsWith('image/') && selectedDataUrl ? (
                      <img src={selectedDataUrl} alt="Uploaded supplier invoice preview" />
                    ) : selectedMimeType === 'application/pdf' && selectedDataUrl ? (
                      <iframe src={selectedDataUrl} title="Uploaded PDF invoice preview" />
                    ) : (
                      <div style={{ padding: '2rem', textAlign: 'center', color: '#64748b', fontSize: '0.82rem' }}>
                        Preview unavailable for {selectedFileName}
                      </div>
                    )}
                  </div>

                  <div style={{ fontSize: '0.74rem', color: '#475569', wordBreak: 'break-word' }}>
                    <strong>File:</strong> {selectedFileName}
                  </div>

                  <button
                    type="button"
                    className="pbm-pill-btn"
                    style={{ width: '100%', justifyContent: 'center' }}
                    onClick={() => setShowRawText((v) => !v)}
                  >
                    <FileText size={13} />
                    {showRawText ? 'Hide Raw Extracted Text' : 'View Raw Extracted Text'}
                  </button>

                  {showRawText && (
                    <pre className="pbm-ocr-raw-text">{ocrData.rawText || 'No raw text available.'}</pre>
                  )}
                </div>

                {/* Right: Editable Extracted Data Sections */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0 }}>
                  {/* Section A: Supplier Information */}
                  <div className="pbm-bento-tile" ref={supplierSectionRef}>
                    <div className="pbm-tile-heading">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <Building2 size={14} color="#6d4aff" /> Supplier Information
                      </span>
                      {supplierId ? (
                        <span className="pbm-ocr-matched-badge">
                          <CheckCircle2 size={11} /> Supplier Matched
                        </span>
                      ) : (
                        <span className="pbm-ocr-uncertain-badge">
                          <AlertTriangle size={11} /> Select Supplier
                        </span>
                      )}
                    </div>

                    <div className="pbm-grid-credentials">
                      <div className="pbm-form-field">
                        <div className="pbm-label-row">
                          <label>Match Existing Supplier *</label>
                          {onOpenNewSupplier && (
                            <button
                              type="button"
                              style={{
                                background: 'none',
                                border: 'none',
                                color: '#6d4aff',
                                fontSize: '0.73rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                                padding: 0,
                              }}
                              onClick={onOpenNewSupplier}
                            >
                              + New Supplier
                            </button>
                          )}
                        </div>
                        <select
                          className={`pbm-select ${!supplierId ? 'pbm-ocr-uncertain' : ''}`}
                          value={supplierId}
                          disabled={!isEditingDetails}
                          onChange={(e) => setSupplierId(e.target.value)}
                        >
                          <option value="">-- Select Supplier Manually --</option>
                          {suppliers.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name} {s.gstin ? `(${s.gstin})` : ''}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Extracted Supplier Name</label>
                        <input
                          type="text"
                          className={`pbm-input ${!supplierName.trim() ? 'pbm-ocr-uncertain' : ''}`}
                          value={supplierName}
                          readOnly={!isEditingDetails}
                          placeholder="Missing — verify from invoice"
                          onChange={(e) => setSupplierName(e.target.value)}
                        />
                      </div>

                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Supplier GSTIN</label>
                        <input
                          type="text"
                          className="pbm-input"
                          value={supplierGstin}
                          readOnly={!isEditingDetails}
                          placeholder="If mentioned on invoice"
                          onChange={(e) => setSupplierGstin(e.target.value)}
                        />
                      </div>

                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Supplier Contact (Phone / Email)</label>
                        <input
                          type="text"
                          className="pbm-input"
                          value={[supplierPhone, supplierEmail].filter(Boolean).join(' • ')}
                          readOnly={!isEditingDetails}
                          placeholder="Phone or email if available"
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val.includes('@') && !val.includes('•')) {
                              setSupplierEmail(val);
                              setSupplierPhone('');
                            } else {
                              const parts = val.split('•').map((p) => p.trim());
                              setSupplierPhone(parts[0] || '');
                              setSupplierEmail(parts[1] || '');
                            }
                          }}
                        />
                      </div>
                    </div>

                    {supplierAddress && (
                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Supplier Address (Extracted)</label>
                        <input
                          type="text"
                          className="pbm-input"
                          value={supplierAddress}
                          readOnly={!isEditingDetails}
                          onChange={(e) => setSupplierAddress(e.target.value)}
                        />
                      </div>
                    )}
                  </div>

                  {/* Section B: Invoice Details */}
                  <div className="pbm-bento-tile">
                    <div className="pbm-tile-heading">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <Receipt size={14} color="#6d4aff" /> Invoice Details
                      </span>
                      {(!invoiceNumber.trim() || !invoiceDate.trim()) && (
                        <span className="pbm-ocr-uncertain-badge">
                          <AlertTriangle size={11} /> Verify Details
                        </span>
                      )}
                    </div>

                    <div className="pbm-grid-credentials">
                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Supplier Invoice Number *</label>
                        <input
                          type="text"
                          className={`pbm-input ${!invoiceNumber.trim() ? 'pbm-ocr-uncertain' : ''}`}
                          value={invoiceNumber}
                          readOnly={!isEditingDetails}
                          placeholder="Enter invoice number"
                          onChange={(e) => setInvoiceNumber(e.target.value)}
                        />
                      </div>

                      <div className="pbm-form-field">
                        <div className="pbm-label-row">
                          <label>Invoice Date *</label>
                          {rawInvoiceDate && (
                            <span style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 600 }}>
                              OCR: {rawInvoiceDate}
                            </span>
                          )}
                        </div>
                        <input
                          type="date"
                          className={`pbm-input ${!invoiceDate.trim() ? 'pbm-ocr-uncertain' : ''}`}
                          value={invoiceDate}
                          readOnly={!isEditingDetails}
                          max={new Date().toISOString().slice(0, 10)}
                          onChange={(e) => setInvoiceDate(e.target.value)}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Section C: Extracted Product Items Table */}
                  <div className="pbm-lines-card">
                    <div className="pbm-lines-header">
                      <div className="pbm-lines-title-group">
                        <Layers size={16} color="#6d4aff" />
                        <span style={{ fontSize: '0.9rem', fontWeight: 800, color: '#0f172a' }}>
                          Extracted Product Items ({ocrItems.length})
                        </span>
                      </div>

                      <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                        {onOpenNewItem && (
                          <button type="button" className="pbm-pill-btn" onClick={onOpenNewItem}>
                            <Plus size={12} /> New Catalog Item
                          </button>
                        )}
                        <button
                          type="button"
                          className="pbm-pill-btn purple"
                          onClick={handleAddEmptyRow}
                          disabled={!isEditingDetails}
                        >
                          <Plus size={12} /> Add Row
                        </button>
                      </div>
                    </div>

                    <div className="pbm-table-wrap">
                      <table className="pbm-data-table">
                        <thead>
                          <tr>
                            <th style={{ minWidth: '175px' }}>Catalog Product Match *</th>
                            <th style={{ minWidth: '150px' }}>Extracted Name</th>
                            <th style={{ minWidth: '115px' }}>Description</th>
                            <th style={{ minWidth: '85px' }}>Size / Var</th>
                            <th style={{ width: '80px' }}>Qty *</th>
                            <th style={{ width: '68px' }}>Unit</th>
                            <th style={{ width: '95px' }}>Purchase ₹ *</th>
                            <th style={{ width: '88px' }}>Selling ₹</th>
                            <th style={{ width: '74px' }}>GST %</th>
                            <th style={{ width: '92px' }}>Total ₹</th>
                            <th style={{ width: '36px' }} />
                          </tr>
                        </thead>
                        <tbody>
                          {ocrItems.map((row) => {
                            const missingQty = row.quantity === null || row.quantity <= 0;
                            const missingPrice = row.purchasePrice === null || row.purchasePrice < 0;
                            const missingName = !row.productName.trim();
                            const missingCatalog = !row.matchedItemId;

                            return (
                              <tr key={row.rowId}>
                                <td>
                                  <select
                                    className={`pbm-select ${missingCatalog ? 'pbm-ocr-uncertain' : ''}`}
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem' }}
                                    value={row.matchedItemId || ''}
                                    disabled={!isEditingDetails}
                                    onChange={(e) =>
                                      handleUpdateItem(row.rowId, {
                                        matchedItemId: e.target.value || null,
                                      })
                                    }
                                  >
                                    <option value="">-- Match Catalog Product --</option>
                                    {items.map((it) => (
                                      <option key={it.id} value={it.id}>
                                        {it.name} ({it.unit || 'pcs'})
                                      </option>
                                    ))}
                                  </select>
                                </td>
                                <td>
                                  <input
                                    type="text"
                                    className={`pbm-input ${missingName ? 'pbm-ocr-uncertain' : ''}`}
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem' }}
                                    value={row.productName}
                                    readOnly={!isEditingDetails}
                                    placeholder="Product name"
                                    onChange={(e) => handleUpdateItem(row.rowId, { productName: e.target.value })}
                                  />
                                </td>
                                <td>
                                  <input
                                    type="text"
                                    className="pbm-input"
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem' }}
                                    value={row.description}
                                    readOnly={!isEditingDetails}
                                    placeholder="Optional"
                                    onChange={(e) => handleUpdateItem(row.rowId, { description: e.target.value })}
                                  />
                                </td>
                                <td>
                                  <input
                                    type="text"
                                    className="pbm-input"
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem' }}
                                    value={row.sizeVariant}
                                    readOnly={!isEditingDetails}
                                    placeholder="e.g. L, XL"
                                    onChange={(e) => handleUpdateItem(row.rowId, { sizeVariant: e.target.value })}
                                  />
                                </td>
                                <td>
                                  <input
                                    type="number"
                                    step="any"
                                    min="0.001"
                                    className={`pbm-input ${missingQty ? 'pbm-ocr-uncertain' : ''}`}
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem', fontWeight: 700 }}
                                    value={row.quantity ?? ''}
                                    readOnly={!isEditingDetails}
                                    placeholder="?"
                                    onChange={(e) =>
                                      handleUpdateItem(row.rowId, {
                                        quantity: e.target.value === '' ? null : parseFloat(e.target.value),
                                      })
                                    }
                                  />
                                </td>
                                <td>
                                  <input
                                    type="text"
                                    className="pbm-input"
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem' }}
                                    value={row.unit}
                                    readOnly={!isEditingDetails}
                                    onChange={(e) => handleUpdateItem(row.rowId, { unit: e.target.value })}
                                  />
                                </td>
                                <td>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    className={`pbm-input ${missingPrice ? 'pbm-ocr-uncertain' : ''}`}
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem' }}
                                    value={row.purchasePrice ?? ''}
                                    readOnly={!isEditingDetails}
                                    placeholder="?"
                                    onChange={(e) =>
                                      handleUpdateItem(row.rowId, {
                                        purchasePrice: e.target.value === '' ? null : parseFloat(e.target.value),
                                      })
                                    }
                                  />
                                </td>
                                <td>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    className="pbm-input"
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem' }}
                                    value={row.sellingPrice ?? ''}
                                    readOnly={!isEditingDetails}
                                    placeholder="—"
                                    onChange={(e) =>
                                      handleUpdateItem(row.rowId, {
                                        sellingPrice: e.target.value === '' ? null : parseFloat(e.target.value),
                                      })
                                    }
                                  />
                                </td>
                                <td>
                                  <select
                                    className="pbm-select"
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.35rem' }}
                                    value={row.gstRate ?? ''}
                                    disabled={!isEditingDetails}
                                    onChange={(e) =>
                                      handleUpdateItem(row.rowId, {
                                        gstRate: e.target.value === '' ? null : parseFloat(e.target.value),
                                      })
                                    }
                                  >
                                    <option value="">Auto</option>
                                    <option value={0}>0%</option>
                                    <option value={5}>5%</option>
                                    <option value={12}>12%</option>
                                    <option value={18}>18%</option>
                                    <option value={28}>28%</option>
                                  </select>
                                </td>
                                <td>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    className="pbm-input"
                                    style={{ height: '32px', fontSize: '0.78rem', padding: '0 0.45rem', fontWeight: 700 }}
                                    value={row.totalAmount ?? ''}
                                    readOnly={!isEditingDetails}
                                    placeholder="—"
                                    onChange={(e) =>
                                      handleUpdateItem(row.rowId, {
                                        totalAmount: e.target.value === '' ? null : parseFloat(e.target.value),
                                      })
                                    }
                                  />
                                </td>
                                <td>
                                  <button
                                    type="button"
                                    className="pbm-btn-remove-line"
                                    onClick={() => handleRemoveRow(row.rowId)}
                                    disabled={!isEditingDetails}
                                    title="Remove extracted row"
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                          {ocrItems.length === 0 && (
                            <tr>
                              <td colSpan={11} style={{ textAlign: 'center', padding: '1.75rem', color: '#94a3b8' }}>
                                No product items detected. Click &ldquo;Add Row&rdquo; above or continue to enter items manually.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Section D: Invoice Summary */}
                  <div className="pbm-summary-tile">
                    <div className="pbm-tile-heading">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <Receipt size={14} color="#6d4aff" /> Invoice Totals Summary (Extracted)
                      </span>
                      <span style={{ fontSize: '0.72rem', color: '#64748b', textTransform: 'none' }}>
                        Items Sum: ₹{computedSummary.toFixed(2)}
                      </span>
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                        gap: '0.75rem',
                      }}
                    >
                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Subtotal (₹)</label>
                        <input
                          type="number"
                          step="0.01"
                          className="pbm-input"
                          value={subtotal}
                          readOnly={!isEditingDetails}
                          placeholder="Not detected"
                          onChange={(e) => setSubtotal(e.target.value)}
                        />
                      </div>
                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Discount (₹)</label>
                        <input
                          type="number"
                          step="0.01"
                          className="pbm-input"
                          value={discount}
                          readOnly={!isEditingDetails}
                          placeholder="0.00"
                          onChange={(e) => setDiscount(e.target.value)}
                        />
                      </div>
                      <div className="pbm-form-field">
                        <label className="pbm-label-row">GST Amount (₹)</label>
                        <input
                          type="number"
                          step="0.01"
                          className="pbm-input"
                          value={gstAmount}
                          readOnly={!isEditingDetails}
                          placeholder="0.00"
                          onChange={(e) => setGstAmount(e.target.value)}
                        />
                      </div>
                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Other Charges (₹)</label>
                        <input
                          type="number"
                          step="0.01"
                          className="pbm-input"
                          value={otherCharges}
                          readOnly={!isEditingDetails}
                          placeholder="0.00"
                          onChange={(e) => setOtherCharges(e.target.value)}
                        />
                      </div>
                      <div className="pbm-form-field">
                        <label className="pbm-label-row">Grand Total (₹)</label>
                        <input
                          type="number"
                          step="0.01"
                          className={`pbm-input ${!grandTotal.trim() ? 'pbm-ocr-uncertain' : ''}`}
                          style={{ fontWeight: 800 }}
                          value={grandTotal}
                          readOnly={!isEditingDetails}
                          placeholder="Verify"
                          onChange={(e) => setGrandTotal(e.target.value)}
                        />
                      </div>
                    </div>

                    {(ocrData.summary.cgstAmount !== null ||
                      ocrData.summary.sgstAmount !== null ||
                      ocrData.summary.igstAmount !== null) && (
                      <div style={{ fontSize: '0.75rem', color: '#475569', display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                        {ocrData.summary.cgstAmount !== null && <span>CGST: ₹{ocrData.summary.cgstAmount.toFixed(2)}</span>}
                        {ocrData.summary.sgstAmount !== null && <span>SGST: ₹{ocrData.summary.sgstAmount.toFixed(2)}</span>}
                        {ocrData.summary.igstAmount !== null && <span>IGST: ₹{ocrData.summary.igstAmount.toFixed(2)}</span>}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer Actions */}
        <div className="pbm-footer">
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="pbm-pill-btn"
              onClick={() => {
                resetAll();
                onClose();
              }}
            >
              Cancel
            </button>
            {step === 'review' && (
              <>
                <button
                  type="button"
                  className="pbm-pill-btn blue"
                  onClick={() => {
                    setStep('upload');
                    setErrorMsg('');
                  }}
                >
                  <RefreshCw size={13} /> Re-upload Invoice
                </button>
                <button
                  type="button"
                  className="pbm-pill-btn purple"
                  onClick={() => {
                    setIsEditingDetails(true);
                    supplierSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }}
                >
                  <Edit3 size={13} /> Edit Extracted Details
                </button>
              </>
            )}
          </div>

          {step === 'review' && (
            <div className="pbm-footer-actions">
              <button
                type="button"
                className="pbm-btn-primary"
                style={{ minWidth: '220px', padding: '0.65rem 1.35rem', fontSize: '0.84rem' }}
                onClick={handleConfirmAndContinue}
              >
                <CheckCircle2 size={16} /> Confirm and Continue
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

