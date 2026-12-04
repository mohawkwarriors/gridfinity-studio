import {
  CALIBRATION_MAT_PRESETS,
  generateCalibrationMatPdf,
  generateCalibrationMatSvg,
  getCalibrationMatSpec,
  openCalibrationMatPrintWindow,
} from '../core/calibrationMat';
import { triggerBlobDownload } from '../core/stlExporter';
import type { CalibrationMatSize, Point2D, TracedPart } from '../core/types';
import {
  extractPartPolygonFromMask,
  parseSvgToPart,
  reconstructPartFromViews,
  type CapturePhotoInput,
  type ReconstructionResult,
} from '../core/visualHullTracer';
import { ICONS } from './icons';

const MAX_DECODE_EDGE = 1600;
const MAX_PHOTOS = 6;
const MAX_BRUSH_UNDO = 15;

export interface CutoutCaptureCallbacks {
  getMatSize(): CalibrationMatSize;
  getMatScaleFactor(): number;
  getPartLibrary(): TracedPart[];
  onSetMatSize(size: CalibrationMatSize): void;
  onSetMatScaleFactor(factor: number): void;
  onSavePartAndArrange(part: TracedPart): void;
  onUseExistingPart(part: TracedPart): void;
  onDeleteLibraryPart(partId: string): void;
  onNotice(msg: string): void;
}

interface CapturedPhotoItem extends CapturePhotoInput {
  thumbDataUrl: string;
}

type TraceToolMode = 'none' | 'paint' | 'erase' | 'ruler';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildMiniPartSvg(poly: Point2D[]): string {
  if (poly.length < 3) return '';
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of poly) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  const pad = Math.max(w, h) * 0.14;
  const vbW = w + pad * 2;
  const vbH = h + pad * 2;
  const pts = poly
    .map(([x, y]) => `${(x - minX + pad).toFixed(1)},${(maxY - y + pad).toFixed(1)}`)
    .join(' ');
  return `<svg class="part-thumb-svg" viewBox="0 0 ${vbW.toFixed(1)} ${vbH.toFixed(1)}" aria-hidden="true"><polygon points="${pts}" /></svg>`;
}

async function decodePhotoFile(file: File): Promise<{
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  thumbDataUrl: string;
}> {
  const lower = file.name.toLowerCase();
  const isHeic = lower.endsWith('.heic') || lower.endsWith('.heif') || file.type === 'image/heic' || file.type === 'image/heif';

  let bitmap: ImageBitmap | null = null;
  let imgEl: HTMLImageElement | null = null;
  let objUrl: string | null = null;

  try {
    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = null;
      }
    }

    if (!bitmap) {
      objUrl = URL.createObjectURL(file);
      imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('decode-failed'));
        img.src = objUrl!;
      });
    }

    const srcW = bitmap ? bitmap.width : imgEl!.naturalWidth;
    const srcH = bitmap ? bitmap.height : imgEl!.naturalHeight;
    if (srcW < 32 || srcH < 32) {
      throw new Error('Image is too small to detect calibration markers.');
    }

    const scale = Math.min(1, MAX_DECODE_EDGE / Math.max(srcW, srcH));
    const outW = Math.max(32, Math.round(srcW * scale));
    const outH = Math.max(32, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D context unavailable.');

    if (bitmap) {
      ctx.drawImage(bitmap, 0, 0, outW, outH);
    } else if (imgEl) {
      ctx.drawImage(imgEl, 0, 0, outW, outH);
    }
    const imgData = ctx.getImageData(0, 0, outW, outH);

    // Lightweight thumbnail for the photo strip
    const thumbCanvas = document.createElement('canvas');
    const thumbScale = Math.min(96 / outW, 72 / outH, 1);
    thumbCanvas.width = Math.max(16, Math.round(outW * thumbScale));
    thumbCanvas.height = Math.max(16, Math.round(outH * thumbScale));
    const tCtx = thumbCanvas.getContext('2d');
    if (tCtx) {
      tCtx.drawImage(canvas, 0, 0, thumbCanvas.width, thumbCanvas.height);
    }
    const thumbDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.72);

    // Release temporary backing store eagerly
    canvas.width = 0;
    canvas.height = 0;
    thumbCanvas.width = 0;
    thumbCanvas.height = 0;

    return {
      width: outW,
      height: outH,
      rgba: imgData.data,
      thumbDataUrl,
    };
  } catch (err) {
    if (isHeic) {
      throw new Error(
        `"${file.name}" is HEIC/HEIF, which this browser cannot decode directly. Export as JPG/PNG or set iPhone Camera → Formats → Most Compatible.`,
      );
    }
    if (err instanceof Error && err.message && err.message !== 'decode-failed') {
      throw err;
    }
    throw new Error(`Could not decode "${file.name}". Please upload a valid JPG, PNG, or WebP photo.`);
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // Ignore close errors
      }
    }
    if (objUrl) {
      URL.revokeObjectURL(objUrl);
    }
  }
}

export class CutoutCaptureController {
  private callbacks: CutoutCaptureCallbacks;
  private container: HTMLElement | null = null;
  private leftCard: HTMLElement | null = null;
  private rightCard: HTMLElement | null = null;
  private mounted = false;

  // Transient in-memory capture state (never written to localStorage)
  private photos: CapturedPhotoItem[] = [];
  private result: ReconstructionResult | null = null;
  private brushOverlay: Int8Array | null = null;
  private brushUndoStack: Int8Array[] = [];
  private toolMode: TraceToolMode = 'none';
  private brushRadiusMm = 4.5;
  private sensitivity = 0.5;
  private shadowSuppression = 0.65;
  private manualHeightMm = 16;
  private manualHeightEdited = false;
  private applySingleParallax = true;
  private partName = '';
  private scaleCheckOpen = false;

  // Ruler Lock transient state
  private rulerStartMm: Point2D | null = null;
  private rulerEndMm: Point2D | null = null;
  private rulerScaleMultiplier = 1.0;

  // Current extracted contour (after brush overlay + ruler lock)
  private currentPolygon: Point2D[] = [];
  private currentMatPolygon: Point2D[] = [];
  private currentWidthMm = 0;
  private currentDepthMm = 0;

  // Async pipeline state
  private runId = 0;
  private isProcessing = false;
  private errorMessage: string | null = null;
  private reprocessTimer: number | null = null;

  // Pointer drawing state
  private activePointerId: number | null = null;
  private lastBrushMatPt: Point2D | null = null;
  private strokeDirty = false;
  private canvasOverlayBuf: ImageData | null = null;

  constructor(callbacks: CutoutCaptureCallbacks) {
    this.callbacks = callbacks;
  }

  private q<T extends Element>(selector: string): T | null {
    return (
      this.leftCard?.querySelector<T>(selector) ??
      this.rightCard?.querySelector<T>(selector) ??
      this.container?.querySelector<T>(selector) ??
      null
    );
  }

  public mount(container: HTMLElement, leftCard: HTMLElement, rightCard: HTMLElement): void {
    if (
      this.mounted &&
      this.container === container &&
      this.leftCard === leftCard &&
      this.rightCard === rightCard
    ) {
      this.syncExternalState();
      this.drawTraceCanvas();
      return;
    }
    this.container = container;
    this.leftCard = leftCard;
    this.rightCard = rightCard;
    this.mounted = true;
    this.renderShell();
    this.syncAllUi();
    this.drawTraceCanvas();
  }

  public unmount(): void {
    this.runId++;
    this.mounted = false;
    this.isProcessing = false;
    this.activePointerId = null;
    this.lastBrushMatPt = null;
    if (this.reprocessTimer !== null) {
      window.clearTimeout(this.reprocessTimer);
      this.reprocessTimer = null;
    }
    if (this.container) {
      this.container.innerHTML = '';
      this.container = null;
    }
    if (this.leftCard) {
      this.leftCard.innerHTML = '';
      this.leftCard = null;
    }
    if (this.rightCard) {
      this.rightCard.innerHTML = '';
      this.rightCard = null;
    }
    this.canvasOverlayBuf = null;
  }

  public clearTransientPhotos(): void {
    this.runId++;
    this.photos = [];
    this.result = null;
    this.brushOverlay = null;
    this.brushUndoStack = [];
    this.currentPolygon = [];
    this.currentMatPolygon = [];
    this.currentWidthMm = 0;
    this.currentDepthMm = 0;
    this.rulerStartMm = null;
    this.rulerEndMm = null;
    this.rulerScaleMultiplier = 1.0;
    this.manualHeightEdited = false;
    this.manualHeightMm = 16;
    this.partName = '';
    this.errorMessage = null;
    this.isProcessing = false;
    this.toolMode = 'none';
    if (this.mounted && this.container) {
      const nameInput = this.q<HTMLInputElement>('#capture-part-name');
      if (nameInput) nameInput.value = '';
      const heightInput = this.q<HTMLInputElement>('#capture-part-height');
      if (heightInput) heightInput.value = String(this.manualHeightMm);
      const rulerInput = this.q<HTMLInputElement>('#capture-ruler-input');
      if (rulerInput) rulerInput.value = '';
      this.syncAllUi();
      this.drawTraceCanvas();
    }
  }

  public syncExternalState(): void {
    if (!this.mounted || !this.container) return;
    const matSize = this.callbacks.getMatSize();
    const spec = getCalibrationMatSpec(matSize);
    const sizeSelect = this.q<HTMLSelectElement>('#capture-mat-size');
    if (sizeSelect && sizeSelect.value !== matSize) {
      sizeSelect.value = matSize;
    }
    const areaBadge = this.q<HTMLElement>('#capture-mat-area-badge');
    if (areaBadge) {
      const capW = Math.round(spec.captureMaxX - spec.captureMinX);
      const capH = Math.round(spec.captureMaxY - spec.captureMinY);
      areaBadge.textContent = `${capW}×${capH} mm`;
    }

    const scaleInput = this.q<HTMLInputElement>('#capture-scale-check-input');
    if (scaleInput && document.activeElement !== scaleInput) {
      scaleInput.value = (this.callbacks.getMatScaleFactor() * 100).toFixed(1);
    }
    const scaleBadge = this.q<HTMLElement>('#capture-scale-factor-badge');
    if (scaleBadge) {
      const f = this.callbacks.getMatScaleFactor();
      scaleBadge.textContent = Math.abs(f - 1) < 0.001 ? '100.0%' : `${(f * 100).toFixed(1)}%`;
    }

    this.renderPartLibraryList();
  }

  private renderShell(): void {
    if (!this.container || !this.leftCard || !this.rightCard) return;
    const matSize = this.callbacks.getMatSize();
    const spec = getCalibrationMatSpec(matSize);
    const capW = Math.round(spec.captureMaxX - spec.captureMinX);
    const capH = Math.round(spec.captureMaxY - spec.captureMinY);
    const scaleFactor = this.callbacks.getMatScaleFactor();
    const matOptionsHtml = CALIBRATION_MAT_PRESETS.map(
      (p) =>
        `<option value="${p.size}"${p.size === matSize ? ' selected' : ''}>${escapeHtml(p.selectLabel)}</option>`,
    ).join('');

    this.leftCard.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <label class="field-label" for="capture-mat-size">Calibration Mat</label>
          <span id="capture-mat-area-badge" class="field-meta" title="Usable capture zone inside the 12 perimeter markers">${capW}×${capH} mm</span>
        </div>
        <select id="capture-mat-size" class="studio-select" aria-label="Calibration mat paper size">
          ${matOptionsHtml}
        </select>
        <p class="muted-helper" style="margin-top:6px;">
          Print at <strong>100% / Actual Size</strong>. Pick a larger sheet for bigger tools, then snap <strong>1 top + 2–3 tilted shots</strong>.
        </p>
        <div class="capture-mat-actions">
          <button id="btn-download-mat-pdf" type="button" class="btn-export full-w capture-mat-btn-main">
            ${ICONS.pdf}<span>Download 1:1 PDF</span>
          </button>
          <div class="capture-mat-sub-row">
            <button id="btn-print-mat" type="button" class="quiet-outline-btn capture-mat-btn-sub" title="Open print dialog at 1:1 scale">
              ${ICONS.print}<span>Print</span>
            </button>
            <button id="btn-download-mat-svg" type="button" class="quiet-outline-btn capture-mat-btn-sub" title="Download vector SVG calibration mat">
              <span>SVG</span>
            </button>
          </div>
        </div>

        <button id="btn-toggle-scale-check" type="button" class="sub-accordion-trigger ${this.scaleCheckOpen ? 'open' : ''}" aria-expanded="${this.scaleCheckOpen}" style="margin-top:8px;">
          <span>Printer Scale Check</span>
          <span class="sub-accordion-meta">
            <span id="capture-scale-factor-badge">${(scaleFactor * 100).toFixed(1)}%</span>
            <span class="accordion-chevron">${ICONS.chevronDown}</span>
          </span>
        </button>
        <div id="capture-scale-check-body" class="sub-accordion-body" style="display:${this.scaleCheckOpen ? 'flex' : 'none'}">
          <div class="row-between">
            <label class="adv-row-sub" for="capture-scale-check-input">100 mm bar</label>
            <div class="capture-inline-num">
              <input
                id="capture-scale-check-input"
                type="number"
                class="studio-num-input"
                min="85"
                max="115"
                step="0.5"
                value="${(scaleFactor * 100).toFixed(1)}"
                aria-label="Measured printed length of the 100 mm verification bar in millimeters"
              />
              <span class="field-meta">mm</span>
            </div>
          </div>
          <p class="muted-helper">Measure the printed 100 mm bar with a ruler to auto-correct printer scaling.</p>
        </div>
      </div>

      <div class="card-section" id="capture-trace-controls-card">
        <div class="row-between">
          <span class="field-label">Trace Tuning</span>
          <span id="capture-mode-badge" class="capture-badge">No photo</span>
        </div>

        <div class="capture-slider-group">
          <div class="scoop-radius-head">
            <label for="capture-sensitivity">Edge Sensitivity</label>
            <span id="capture-sensitivity-val" class="scoop-radius-val">${Math.round(this.sensitivity * 100)}%</span>
          </div>
          <input id="capture-sensitivity" type="range" class="scoop-radius-slider" min="0.15" max="0.90" step="0.05" value="${this.sensitivity}" aria-label="Edge detection sensitivity" />
        </div>

        <div class="capture-slider-group">
          <div class="scoop-radius-head">
            <label for="capture-shadow">Shadow Suppression</label>
            <span id="capture-shadow-val" class="scoop-radius-val">${Math.round(this.shadowSuppression * 100)}%</span>
          </div>
          <input id="capture-shadow" type="range" class="scoop-radius-slider" min="0.10" max="0.95" step="0.05" value="${this.shadowSuppression}" aria-label="Cast shadow suppression strength" />
        </div>

        <div class="capture-tool-row" role="group" aria-label="Mask touch-up and ruler tools">
          <button id="btn-tool-paint" type="button" class="quiet-outline-btn capture-tool-btn" aria-pressed="false" title="Paint to include missing tool areas">
            ${ICONS.brush}<span>Paint</span>
          </button>
          <button id="btn-tool-erase" type="button" class="quiet-outline-btn capture-tool-btn" aria-pressed="false" title="Erase shadows or stray background pixels">
            ${ICONS.eraser}<span>Erase</span>
          </button>
          <button id="btn-tool-ruler" type="button" class="quiet-outline-btn capture-tool-btn" aria-pressed="false" title="Drag across a known feature to calibrate scale">
            ${ICONS.ruler}<span>Ruler</span>
          </button>
          <button id="btn-brush-undo" type="button" class="mini-icon-btn" title="Undo brush stroke" aria-label="Undo brush stroke" disabled>
            ${ICONS.undo}
          </button>
        </div>

        <div id="capture-brush-size-row" class="capture-slider-group" style="display:none">
          <div class="scoop-radius-head">
            <label for="capture-brush-size">Brush Radius</label>
            <span id="capture-brush-size-val" class="scoop-radius-val">${this.brushRadiusMm.toFixed(1)} mm</span>
          </div>
          <input id="capture-brush-size" type="range" class="scoop-radius-slider" min="1.5" max="14" step="0.5" value="${this.brushRadiusMm}" aria-label="Touch-up brush radius in millimeters" />
        </div>

        <div id="capture-ruler-panel" class="capture-ruler-panel" style="display:none">
          <p class="muted-helper" id="capture-ruler-hint">Drag across two points on the tool, then enter the known physical length.</p>
          <div class="capture-ruler-controls">
            <input id="capture-ruler-input" type="number" class="studio-num-input" min="5" max="600" step="0.5" placeholder="Span (mm)" aria-label="Known physical span length in millimeters" />
            <button id="btn-ruler-apply" type="button" class="quiet-outline-btn mini-apply-btn">Lock</button>
            <button id="btn-ruler-reset" type="button" class="mini-icon-btn" title="Reset ruler lock" aria-label="Reset ruler lock">×</button>
          </div>
        </div>
      </div>
    `;

    this.rightCard.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Traced Part</span>
          <span id="capture-rms-text" class="field-meta"></span>
        </div>

        <div class="capture-part-meta">
          <div class="capture-field-row">
            <label class="adv-row-sub" for="capture-part-name">Part Name</label>
            <input
              id="capture-part-name"
              type="text"
              class="studio-text-input"
              maxlength="40"
              placeholder="e.g. Digital Calipers"
              value="${escapeHtml(this.partName)}"
              autocomplete="off"
            />
          </div>

          <div class="row-between" style="margin-top:6px;">
            <label class="adv-row-sub" for="capture-part-height">Tool Thickness</label>
            <div class="capture-inline-num">
              <input
                id="capture-part-height"
                type="number"
                class="studio-num-input"
                min="2"
                max="100"
                step="1"
                value="${this.manualHeightMm}"
                aria-label="Tool thickness in millimeters"
              />
              <span class="field-meta">mm</span>
            </div>
          </div>

          <div id="capture-dims-readout" class="capture-dims-bar">
            <span id="capture-dims-text">Upload 1–6 photos or an SVG outline</span>
          </div>

          <button id="btn-save-part-arrange" type="button" class="btn-step-next" disabled>
            <span>Save Part &amp; Arrange</span>
            ${ICONS.arrowRight}
          </button>
        </div>
      </div>

      <div class="card-section" id="capture-library-card">
        <div class="row-between">
          <span class="field-label">Saved Parts</span>
          <span id="capture-library-count" class="field-meta">0</span>
        </div>
        <div id="capture-library-list" class="capture-library-list"></div>
      </div>
    `;

    this.container.innerHTML = `
      <div class="capture-main">
        <div class="capture-upload-bar" id="capture-dropzone" role="region" aria-label="Photo and SVG upload dropzone">
          <div class="capture-upload-copy">
            <strong>Add Tool Photos (1–6 angles)</strong>
            <span>1 overhead + 2–3 tilted angles remove height parallax &amp; auto-measure depth.</span>
          </div>
          <div class="capture-upload-actions">
            <button id="btn-add-photos" type="button" class="btn-export">
              ${ICONS.camera}<span>Add Photos</span>
            </button>
            <button id="btn-import-svg" type="button" class="quiet-outline-btn" title="Import 1:1 SVG tool silhouette">
              ${ICONS.upload}<span>Import SVG</span>
            </button>
            <button id="btn-clear-photos" type="button" class="quiet-outline-btn danger-outline" style="display:none" title="Clear uploaded photos">
              ${ICONS.trash}<span>Clear</span>
            </button>
          </div>
          <input id="input-capture-photos" type="file" accept="image/*" multiple style="display:none" />
          <input id="input-capture-svg" type="file" accept=".svg,image/svg+xml" style="display:none" />
        </div>

        <div id="capture-alerts" class="capture-alerts" aria-live="polite"></div>

        <div class="capture-canvas-frame" id="capture-canvas-frame">
          <canvas id="capture-trace-canvas" aria-label="Rectified calibration mat and traced tool silhouette"></canvas>
          <div id="capture-empty-overlay" class="capture-empty-overlay">
            <div class="capture-empty-inner">
              <div class="capture-empty-icon">${ICONS.camera}</div>
              <h2>Trace Any Tool to 0.5 mm Accuracy</h2>
              <p>Drop 1–6 photos of your tool on the printed calibration mat — or import an existing SVG outline — to generate a custom fitted Gridfinity pocket.</p>
              <div class="capture-empty-steps">
                <span><strong>1.</strong> Print Mat at 100% (Letter–A2)</span>
                <span><strong>2.</strong> Place tool inside dotted zone</span>
                <span><strong>3.</strong> Snap 1 top + 2–3 tilted shots</span>
              </div>
            </div>
          </div>
          <div id="capture-processing-overlay" class="capture-processing-overlay" style="display:none">
            <div class="capture-spinner" aria-hidden="true"></div>
            <span id="capture-processing-label">Calibrating mat &amp; carving 3D silhouette…</span>
          </div>
        </div>

        <div id="capture-photo-strip" class="capture-photo-strip" aria-label="Uploaded photo angles" style="display:none"></div>
      </div>
    `;

    this.bindShellEvents();
  }

  private bindShellEvents(): void {
    if (!this.container || !this.leftCard || !this.rightCard) return;

    // Mat paper size dropdown
    const sizeSelect = this.q<HTMLSelectElement>('#capture-mat-size');
    sizeSelect?.addEventListener('change', () => {
      const nextSize = sizeSelect.value as CalibrationMatSize;
      if (nextSize === this.callbacks.getMatSize()) return;
      this.callbacks.onSetMatSize(nextSize);
      this.syncExternalState();
      if (this.photos.length > 0) {
        this.scheduleReconstruct(0);
      }
    });

    // Download 1:1 PDF
    this.q('#btn-download-mat-pdf')?.addEventListener('click', () => {
      const matSize = this.callbacks.getMatSize();
      const bytes = generateCalibrationMatPdf(matSize);
      const filename = `gridfinity_calibration_mat_${matSize}.pdf`;
      triggerBlobDownload(bytes, filename, 'application/pdf');
      this.callbacks.onNotice(`Downloaded ${filename} — print at 100% / Actual Size`);
    });

    // Print Now
    this.q('#btn-print-mat')?.addEventListener('click', () => {
      const matSize = this.callbacks.getMatSize();
      const opened = openCalibrationMatPrintWindow(matSize);
      if (!opened) {
        this.callbacks.onNotice('Pop-up blocked — use Download 1:1 PDF to print');
      }
    });

    // Download SVG
    this.q('#btn-download-mat-svg')?.addEventListener('click', () => {
      const matSize = this.callbacks.getMatSize();
      const svg = generateCalibrationMatSvg(matSize);
      const filename = `gridfinity_calibration_mat_${matSize}.svg`;
      triggerBlobDownload(svg, filename, 'image/svg+xml');
      this.callbacks.onNotice(`Downloaded ${filename}`);
    });

    // Scale check accordion
    const scaleBtn = this.q<HTMLButtonElement>('#btn-toggle-scale-check');
    const scaleBody = this.q<HTMLElement>('#capture-scale-check-body');
    scaleBtn?.addEventListener('click', () => {
      this.scaleCheckOpen = !this.scaleCheckOpen;
      scaleBtn.classList.toggle('open', this.scaleCheckOpen);
      scaleBtn.setAttribute('aria-expanded', String(this.scaleCheckOpen));
      if (scaleBody) scaleBody.style.display = this.scaleCheckOpen ? 'flex' : 'none';
    });

    const scaleInput = this.q<HTMLInputElement>('#capture-scale-check-input');
    scaleInput?.addEventListener('change', () => {
      const val = Number(scaleInput.value);
      if (!Number.isFinite(val) || val < 85 || val > 115) {
        scaleInput.value = (this.callbacks.getMatScaleFactor() * 100).toFixed(1);
        return;
      }
      const factor = Math.round((val / 100) * 1000) / 1000;
      this.callbacks.onSetMatScaleFactor(factor);
      this.syncExternalState();
      this.reextractPolygonFromMask();
    });

    // Photo & SVG inputs
    const photoInput = this.q<HTMLInputElement>('#input-capture-photos')!;
    const svgInput = this.q<HTMLInputElement>('#input-capture-svg')!;
    this.q('#btn-add-photos')?.addEventListener('click', () => photoInput.click());
    this.q('#btn-import-svg')?.addEventListener('click', () => svgInput.click());
    this.q('#btn-clear-photos')?.addEventListener('click', () => {
      this.clearTransientPhotos();
      this.callbacks.onNotice('Cleared captured photos');
    });

    photoInput.addEventListener('change', async () => {
      if (photoInput.files && photoInput.files.length > 0) {
        await this.handleIncomingFiles(Array.from(photoInput.files));
      }
      photoInput.value = '';
    });

    svgInput.addEventListener('change', async () => {
      const file = svgInput.files?.[0];
      if (file) {
        await this.handleSvgFile(file);
      }
      svgInput.value = '';
    });

    // Drag-and-drop on dropzone & canvas frame
    const dropTargets = [
      this.q<HTMLElement>('#capture-dropzone'),
      this.q<HTMLElement>('#capture-canvas-frame'),
    ];
    for (const target of dropTargets) {
      if (!target) continue;
      target.addEventListener('dragover', (e) => {
        e.preventDefault();
        target.classList.add('drag-over');
      });
      target.addEventListener('dragleave', () => target.classList.remove('drag-over'));
      target.addEventListener('drop', async (e) => {
        e.preventDefault();
        target.classList.remove('drag-over');
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length > 0) {
          await this.handleIncomingFiles(files);
        }
      });
    }

    // Sliders (in-place updates, debounced CV re-run)
    const sensSlider = this.q<HTMLInputElement>('#capture-sensitivity')!;
    const sensVal = this.q<HTMLElement>('#capture-sensitivity-val')!;
    sensSlider.addEventListener('input', () => {
      this.sensitivity = Number(sensSlider.value);
      sensVal.textContent = `${Math.round(this.sensitivity * 100)}%`;
      if (this.photos.length > 0) this.scheduleReconstruct(140);
    });

    const shadowSlider = this.q<HTMLInputElement>('#capture-shadow')!;
    const shadowVal = this.q<HTMLElement>('#capture-shadow-val')!;
    shadowSlider.addEventListener('input', () => {
      this.shadowSuppression = Number(shadowSlider.value);
      shadowVal.textContent = `${Math.round(this.shadowSuppression * 100)}%`;
      if (this.photos.length > 0) this.scheduleReconstruct(140);
    });

    // Touch-up & Ruler tools
    const setTool = (next: TraceToolMode) => {
      this.toolMode = this.toolMode === next ? 'none' : next;
      this.syncToolButtons();
      this.drawTraceCanvas();
    };
    this.q('#btn-tool-paint')?.addEventListener('click', () => setTool('paint'));
    this.q('#btn-tool-erase')?.addEventListener('click', () => setTool('erase'));
    this.q('#btn-tool-ruler')?.addEventListener('click', () => setTool('ruler'));

    this.q('#btn-brush-undo')?.addEventListener('click', () => {
      if (this.brushUndoStack.length === 0) return;
      this.brushOverlay = this.brushUndoStack.pop()!;
      this.reextractPolygonFromMask();
      this.syncToolButtons();
      this.drawTraceCanvas();
    });

    const brushSizeSlider = this.q<HTMLInputElement>('#capture-brush-size')!;
    const brushSizeVal = this.q<HTMLElement>('#capture-brush-size-val')!;
    brushSizeSlider.addEventListener('input', () => {
      this.brushRadiusMm = Number(brushSizeSlider.value);
      brushSizeVal.textContent = `${this.brushRadiusMm.toFixed(1)} mm`;
    });

    // Ruler lock apply/reset
    this.q('#btn-ruler-apply')?.addEventListener('click', () => {
      const input = this.q<HTMLInputElement>('#capture-ruler-input');
      if (!input || !this.rulerStartMm || !this.rulerEndMm) {
        this.callbacks.onNotice('Drag across two points on the tool first');
        return;
      }
      const targetMm = Number(input.value);
      const rawSpan = Math.hypot(
        this.rulerEndMm[0] - this.rulerStartMm[0],
        this.rulerEndMm[1] - this.rulerStartMm[1],
      );
      if (!Number.isFinite(targetMm) || targetMm < 5 || rawSpan < 2) {
        this.callbacks.onNotice('Enter a valid physical length in mm');
        return;
      }
      const matScale = this.callbacks.getMatScaleFactor();
      const mult = targetMm / (rawSpan * matScale);
      this.rulerScaleMultiplier = Math.max(0.5, Math.min(2.0, mult));
      this.reextractPolygonFromMask();
      this.callbacks.onNotice(`Ruler Lock applied (${targetMm.toFixed(1)} mm)`);
    });

    this.q('#btn-ruler-reset')?.addEventListener('click', () => {
      this.rulerStartMm = null;
      this.rulerEndMm = null;
      this.rulerScaleMultiplier = 1.0;
      const input = this.q<HTMLInputElement>('#capture-ruler-input');
      if (input) input.value = '';
      this.reextractPolygonFromMask();
      this.drawTraceCanvas();
    });

    // Part name & thickness
    const nameInput = this.q<HTMLInputElement>('#capture-part-name')!;
    nameInput.addEventListener('input', () => {
      this.partName = nameInput.value;
    });

    const heightInput = this.q<HTMLInputElement>('#capture-part-height')!;
    heightInput.addEventListener('input', () => {
      const v = Number(heightInput.value);
      if (Number.isFinite(v) && v >= 2 && v <= 120) {
        this.manualHeightMm = v;
        this.manualHeightEdited = true;
        if (this.result && this.result.mode === 'single-photo') {
          this.reextractPolygonFromMask();
        } else {
          this.syncDimensionsReadout();
        }
      }
    });

    // Save Part & Arrange
    this.q('#btn-save-part-arrange')?.addEventListener('click', () => {
      this.saveCurrentPartAndArrange();
    });

    // Interactive Trace Canvas pointer events
    const canvas = this.q<HTMLCanvasElement>('#capture-trace-canvas')!;
    canvas.addEventListener('pointerdown', (e) => this.handleCanvasPointerDown(e));
    canvas.addEventListener('pointermove', (e) => this.handleCanvasPointerMove(e));
    canvas.addEventListener('pointerup', (e) => this.handleCanvasPointerUp(e));
    canvas.addEventListener('pointercancel', (e) => this.handleCanvasPointerUp(e));
  }

  private async handleIncomingFiles(files: File[]): Promise<void> {
    const svgFiles = files.filter((f) => f.name.toLowerCase().endsWith('.svg') || f.type === 'image/svg+xml');
    const imageFiles = files.filter((f) => !svgFiles.includes(f));

    if (svgFiles.length > 0) {
      await this.handleSvgFile(svgFiles[0]);
      if (imageFiles.length === 0) return;
    }

    if (imageFiles.length === 0) return;

    this.errorMessage = null;
    const remainingSlots = MAX_PHOTOS - this.photos.length;
    const toLoad = imageFiles.slice(0, Math.max(0, remainingSlots));
    if (toLoad.length === 0) {
      this.callbacks.onNotice(`Maximum ${MAX_PHOTOS} photos reached — remove one to add another`);
      return;
    }

    const errors: string[] = [];
    for (const file of toLoad) {
      try {
        const decoded = await decodePhotoFile(file);
        this.photos.push({
          id: `ph-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          name: file.name,
          width: decoded.width,
          height: decoded.height,
          rgba: decoded.rgba,
          thumbDataUrl: decoded.thumbDataUrl,
          enabled: true,
        });
      } catch (err) {
        errors.push(err instanceof Error ? err.message : `Failed to load ${file.name}`);
      }
    }

    if (errors.length > 0) {
      this.errorMessage = errors.join(' ');
    }

    if (!this.partName.trim()) {
      const nextNum = this.callbacks.getPartLibrary().length + 1;
      this.partName = `Tool ${nextNum}`;
      const nameInput = this.q<HTMLInputElement>('#capture-part-name');
      if (nameInput) nameInput.value = this.partName;
    }

    // Reset brush overlay when new photos arrive so fresh reconstruction isn't masked by stale strokes
    this.brushOverlay = null;
    this.brushUndoStack = [];
    this.syncAllUi();
    if (this.photos.length > 0) {
      await this.runReconstruction();
    }
  }

  private async handleSvgFile(file: File): Promise<void> {
    try {
      const text = await file.text();
      const baseName = file.name.replace(/\.svg$/i, '').slice(0, 40) || 'SVG Tool';
      const svgHeightMm = this.manualHeightEdited ? this.manualHeightMm : 16;
      const part = parseSvgToPart(text, baseName, svgHeightMm);
      if (!part) {
        this.errorMessage = `Could not extract a closed outline from "${file.name}". Ensure it contains a closed <path>, <polygon>, <rect>, or <circle>.`;
        this.syncAlerts();
        return;
      }
      this.errorMessage = null;
      this.callbacks.onSavePartAndArrange(part);
      this.callbacks.onNotice(`Imported "${part.name}" (${part.widthMm.toFixed(1)}×${part.depthMm.toFixed(1)} mm)`);
    } catch {
      this.errorMessage = `Failed to read SVG file "${file.name}".`;
      this.syncAlerts();
    }
  }

  private scheduleReconstruct(delayMs: number): void {
    if (this.reprocessTimer !== null) {
      window.clearTimeout(this.reprocessTimer);
    }
    this.reprocessTimer = window.setTimeout(() => {
      this.reprocessTimer = null;
      void this.runReconstruction();
    }, delayMs);
  }

  private async runReconstruction(): Promise<void> {
    if (this.photos.length === 0) {
      this.result = null;
      this.currentPolygon = [];
      this.currentMatPolygon = [];
      this.syncAllUi();
      this.drawTraceCanvas();
      return;
    }

    const myRunId = ++this.runId;
    this.isProcessing = true;
    this.syncProcessingOverlay(true);

    // Yield one frame so the loading spinner paints immediately
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
    if (myRunId !== this.runId) return;

    const matSpec = getCalibrationMatSpec(this.callbacks.getMatSize());
    try {
      const res = reconstructPartFromViews(this.photos, matSpec, {
        sensitivity: this.sensitivity,
        shadowSuppression: this.shadowSuppression,
        matScaleFactor: this.callbacks.getMatScaleFactor(),
        manualHeightMm: this.manualHeightMm,
        applySinglePhotoParallax: this.applySingleParallax,
        rulerScaleMultiplier: this.rulerScaleMultiplier,
      });

      if (myRunId !== this.runId || !res) return;

      this.result = res;
      if (!this.brushOverlay || this.brushOverlay.length !== res.footprintMask.length) {
        this.brushOverlay = new Int8Array(res.footprintMask.length);
        this.brushUndoStack = [];
      }

      if (res.mode === 'multiview' && res.heightMm > 0 && !this.manualHeightEdited) {
        this.manualHeightMm = Math.round(res.heightMm * 10) / 10;
        const hInput = this.q<HTMLInputElement>('#capture-part-height');
        if (hInput && document.activeElement !== hInput) {
          hInput.value = String(this.manualHeightMm);
        }
      }

      this.reextractPolygonFromMask();
    } catch (err) {
      if (myRunId !== this.runId) return;
      this.errorMessage = err instanceof Error ? err.message : 'Failed to trace photos.';
    } finally {
      if (myRunId === this.runId) {
        this.isProcessing = false;
        this.syncProcessingOverlay(false);
        this.syncAllUi();
        this.drawTraceCanvas();
      }
    }
  }

  private getEffectiveMask(): Uint8Array | null {
    if (!this.result) return null;
    const base = this.result.footprintMask;
    if (!this.brushOverlay || this.brushOverlay.length !== base.length) {
      return base;
    }
    const out = new Uint8Array(base.length);
    for (let i = 0; i < base.length; i++) {
      const ov = this.brushOverlay[i];
      out[i] = ov > 0 ? 1 : ov < 0 ? 0 : base[i];
    }
    return out;
  }

  private reextractPolygonFromMask(): void {
    if (!this.result) {
      this.currentPolygon = [];
      this.currentMatPolygon = [];
      this.currentWidthMm = 0;
      this.currentDepthMm = 0;
      this.syncDimensionsReadout();
      return;
    }

    const mask = this.getEffectiveMask()!;
    let hasBrushEdit = false;
    if (this.brushOverlay && this.brushOverlay.length === mask.length) {
      for (let i = 0; i < this.brushOverlay.length; i++) {
        if (this.brushOverlay[i] !== 0) {
          hasBrushEdit = true;
          break;
        }
      }
    }

    let softField: Float32Array | null = null;
    if (hasBrushEdit && this.result.softFootprintField && this.result.softFootprintField.length === mask.length) {
      softField = new Float32Array(this.result.softFootprintField);
      for (let i = 0; i < this.brushOverlay!.length; i++) {
        const ov = this.brushOverlay![i];
        if (ov > 0) softField[i] = 1.0;
        else if (ov < 0) softField[i] = 0.0;
      }
    }

    const primaryView = this.result.views.find((v) => v.enabled && v.pose);
    const camCenter = primaryView?.pose?.cameraCenterMm;
    const extracted = extractPartPolygonFromMask(
      mask,
      this.result.gridWidth,
      this.result.gridHeight,
      this.result.stepMm,
      {
        matScaleFactor: this.callbacks.getMatScaleFactor(),
        rulerScaleMultiplier: this.rulerScaleMultiplier,
        softField,
        precomputedMatSpacePolygon: !hasBrushEdit ? this.result.refinedMatSpacePolygon ?? null : null,
        singlePhotoParallax:
          this.result.mode === 'single-photo' && this.applySingleParallax && camCenter
            ? {
                camX: camCenter[0],
                camY: camCenter[1],
                camZ: camCenter[2],
                heightMm: this.manualHeightMm,
              }
            : undefined,
      },
    );

    this.currentPolygon = extracted.polygon;
    this.currentMatPolygon = extracted.matSpacePolygon;
    this.currentWidthMm = extracted.widthMm;
    this.currentDepthMm = extracted.depthMm;
    this.syncDimensionsReadout();
  }

  private saveCurrentPartAndArrange(): void {
    if (this.currentPolygon.length < 3 || !this.result) return;
    const libraryCount = this.callbacks.getPartLibrary().length;
    const cleanName = this.partName.trim() || `Tool ${libraryCount + 1}`;
    const part: TracedPart = {
      id: `part-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName.slice(0, 48),
      polygon: this.currentPolygon.map(([x, y]): Point2D => [x, y]),
      widthMm: Math.round(this.currentWidthMm * 10) / 10,
      depthMm: Math.round(this.currentDepthMm * 10) / 10,
      heightMm: Math.max(2, Math.min(120, Math.round(this.manualHeightMm * 10) / 10)),
      sourceKind: this.result.mode,
      viewCount: this.result.activeViewCount,
      rmsErrorMm: this.result.rmsErrorMm,
    };
    this.callbacks.onSavePartAndArrange(part);
  }

  private canvasEventToMatMm(e: PointerEvent): Point2D | null {
    const canvas = this.q<HTMLCanvasElement>('#capture-trace-canvas');
    if (!canvas || !this.result) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const matSpec = getCalibrationMatSpec(this.callbacks.getMatSize());
    const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return [u * matSpec.widthMm, (1 - v) * matSpec.heightMm];
  }

  private paintBrushSegment(a: Point2D, b: Point2D, val: 1 | -1): void {
    if (!this.result || !this.brushOverlay) return;
    const gw = this.result.gridWidth;
    const gh = this.result.gridHeight;
    const step = this.result.stepMm;
    const radCells = Math.max(1, this.brushRadiusMm / step);
    const radSq = radCells * radCells;

    const distMm = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.ceil(distMm / (step * 0.6)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const mx = a[0] + (b[0] - a[0]) * t;
      const my = a[1] + (b[1] - a[1]) * t;
      const cx = mx / step;
      const cy = my / step;
      const x0 = Math.max(0, Math.floor(cx - radCells));
      const x1 = Math.min(gw - 1, Math.ceil(cx + radCells));
      const y0 = Math.max(0, Math.floor(cy - radCells));
      const y1 = Math.min(gh - 1, Math.ceil(cy + radCells));
      for (let gy = y0; gy <= y1; gy++) {
        const dy = gy - cy;
        const rowOff = gy * gw;
        for (let gx = x0; gx <= x1; gx++) {
          const dx = gx - cx;
          if (dx * dx + dy * dy <= radSq) {
            this.brushOverlay[rowOff + gx] = val;
          }
        }
      }
    }
  }

  private handleCanvasPointerDown(e: PointerEvent): void {
    if (!this.result || this.toolMode === 'none') return;
    const pt = this.canvasEventToMatMm(e);
    if (!pt) return;
    const canvas = e.currentTarget as HTMLCanvasElement;
    canvas.setPointerCapture(e.pointerId);
    this.activePointerId = e.pointerId;

    if (this.toolMode === 'ruler') {
      this.rulerStartMm = pt;
      this.rulerEndMm = pt;
      this.drawTraceCanvas();
      return;
    }

    if (!this.brushOverlay) {
      this.brushOverlay = new Int8Array(this.result.footprintMask.length);
    }
    this.brushUndoStack.push(this.brushOverlay.slice());
    if (this.brushUndoStack.length > MAX_BRUSH_UNDO) {
      this.brushUndoStack.shift();
    }
    this.lastBrushMatPt = pt;
    this.strokeDirty = true;
    this.paintBrushSegment(pt, pt, this.toolMode === 'paint' ? 1 : -1);
    this.syncToolButtons();
    this.drawTraceCanvas();
  }

  private handleCanvasPointerMove(e: PointerEvent): void {
    if (this.activePointerId !== e.pointerId || !this.result) return;
    const pt = this.canvasEventToMatMm(e);
    if (!pt) return;

    if (this.toolMode === 'ruler') {
      this.rulerEndMm = pt;
      this.syncRulerHint();
      this.drawTraceCanvas();
      return;
    }

    if (this.lastBrushMatPt && (this.toolMode === 'paint' || this.toolMode === 'erase')) {
      this.paintBrushSegment(this.lastBrushMatPt, pt, this.toolMode === 'paint' ? 1 : -1);
      this.lastBrushMatPt = pt;
      this.strokeDirty = true;
      this.drawTraceCanvas();
    }
  }

  private handleCanvasPointerUp(e: PointerEvent): void {
    if (this.activePointerId !== e.pointerId) return;
    const canvas = e.currentTarget as HTMLCanvasElement;
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if already released
    }
    this.activePointerId = null;
    this.lastBrushMatPt = null;

    if (this.toolMode === 'ruler') {
      this.syncRulerHint();
      this.drawTraceCanvas();
      return;
    }

    if (this.strokeDirty) {
      this.strokeDirty = false;
      this.reextractPolygonFromMask();
      this.drawTraceCanvas();
    }
  }

  private syncRulerHint(): void {
    const hint = this.q<HTMLElement>('#capture-ruler-hint');
    if (!hint) return;
    if (this.rulerStartMm && this.rulerEndMm) {
      const span =
        Math.hypot(this.rulerEndMm[0] - this.rulerStartMm[0], this.rulerEndMm[1] - this.rulerStartMm[1]) *
        this.callbacks.getMatScaleFactor() *
        this.rulerScaleMultiplier;
      hint.textContent = `Measured span: ${span.toFixed(1)} mm. Enter known length below and click Lock.`;
    } else {
      hint.textContent = 'Drag across two points on the tool, then enter the known physical length.';
    }
  }

  private syncProcessingOverlay(visible: boolean): void {
    const overlay = this.q<HTMLElement>('#capture-processing-overlay');
    if (overlay) overlay.style.display = visible ? 'flex' : 'none';
  }

  private syncToolButtons(): void {
    if (!this.container) return;
    const paintBtn = this.q<HTMLButtonElement>('#btn-tool-paint');
    const eraseBtn = this.q<HTMLButtonElement>('#btn-tool-erase');
    const rulerBtn = this.q<HTMLButtonElement>('#btn-tool-ruler');
    const undoBtn = this.q<HTMLButtonElement>('#btn-brush-undo');
    const brushSizeRow = this.q<HTMLElement>('#capture-brush-size-row');
    const rulerPanel = this.q<HTMLElement>('#capture-ruler-panel');
    const canvas = this.q<HTMLCanvasElement>('#capture-trace-canvas');

    const hasResult = Boolean(this.result && this.result.primaryRectifiedRgba);
    if (paintBtn) {
      paintBtn.disabled = !hasResult;
      paintBtn.classList.toggle('active', this.toolMode === 'paint');
      paintBtn.setAttribute('aria-pressed', String(this.toolMode === 'paint'));
    }
    if (eraseBtn) {
      eraseBtn.disabled = !hasResult;
      eraseBtn.classList.toggle('active', this.toolMode === 'erase');
      eraseBtn.setAttribute('aria-pressed', String(this.toolMode === 'erase'));
    }
    if (rulerBtn) {
      rulerBtn.disabled = !hasResult;
      rulerBtn.classList.toggle('active', this.toolMode === 'ruler');
      rulerBtn.setAttribute('aria-pressed', String(this.toolMode === 'ruler'));
    }
    if (undoBtn) {
      undoBtn.disabled = this.brushUndoStack.length === 0;
    }
    if (brushSizeRow) {
      brushSizeRow.style.display = this.toolMode === 'paint' || this.toolMode === 'erase' ? 'block' : 'none';
    }
    if (rulerPanel) {
      rulerPanel.style.display = this.toolMode === 'ruler' ? 'block' : 'none';
    }
    if (canvas) {
      canvas.style.cursor =
        this.toolMode === 'paint' || this.toolMode === 'erase' || this.toolMode === 'ruler'
          ? 'crosshair'
          : 'default';
    }
  }

  private syncDimensionsReadout(): void {
    if (!this.container) return;
    const modeBadge = this.q<HTMLElement>('#capture-mode-badge');
    const dimsText = this.q<HTMLElement>('#capture-dims-text');
    const rmsText = this.q<HTMLElement>('#capture-rms-text');
    const saveBtn = this.q<HTMLButtonElement>('#btn-save-part-arrange');

    const hasPoly = this.currentPolygon.length >= 3 && this.result !== null;
    if (saveBtn) saveBtn.disabled = !hasPoly || this.isProcessing;

    if (!this.result) {
      if (modeBadge) {
        modeBadge.textContent = 'No photo';
        modeBadge.title = 'Upload 1–6 photos to begin tracing';
        modeBadge.className = 'capture-badge';
      }
      if (dimsText) dimsText.textContent = 'Upload 1–6 photos or an SVG outline';
      if (rmsText) rmsText.textContent = '';
      return;
    }

    if (modeBadge) {
      if (this.result.mode === 'multiview') {
        modeBadge.textContent = `3D · ${this.result.activeViewCount} views`;
        modeBadge.title = `3D Visual Hull (${this.result.activeViewCount} calibrated views)`;
        modeBadge.className = 'capture-badge is-3d';
      } else {
        modeBadge.textContent = `2D · ${this.result.activeViewCount} view`;
        modeBadge.title = `2D Rectified (${this.result.activeViewCount} calibrated view)`;
        modeBadge.className = 'capture-badge is-2d';
      }
    }

    if (dimsText) {
      dimsText.textContent = hasPoly
        ? `${this.currentWidthMm.toFixed(1)} × ${this.currentDepthMm.toFixed(1)} × ${this.manualHeightMm.toFixed(1)} mm`
        : 'No tool silhouette detected — adjust Sensitivity or use Paint';
    }
    if (rmsText) {
      rmsText.textContent =
        this.result.rmsErrorMm !== undefined ? `±${this.result.rmsErrorMm.toFixed(2)} mm RMS` : '';
    }
  }

  private syncAlerts(): void {
    const mount = this.q<HTMLElement>('#capture-alerts');
    if (!mount) return;
    const messages: Array<{ text: string; kind: 'warn' | 'err' }> = [];
    if (this.errorMessage) {
      messages.push({ text: this.errorMessage, kind: 'err' });
    }
    if (this.result) {
      for (const w of this.result.warnings) {
        messages.push({ text: w, kind: 'warn' });
      }
    }
    if (messages.length === 0) {
      mount.innerHTML = '';
      mount.style.display = 'none';
      return;
    }
    mount.style.display = 'flex';
    mount.innerHTML = messages
      .map(
        (m) => `
        <div class="inline-note ${m.kind === 'err' ? 'capture-note-err' : ''}">
          ${ICONS.alert}
          <span class="inline-note-text">${escapeHtml(m.text)}</span>
        </div>
      `,
      )
      .join('');
  }

  private renderPhotoStrip(): void {
    const strip = this.q<HTMLElement>('#capture-photo-strip');
    const clearBtn = this.q<HTMLButtonElement>('#btn-clear-photos');
    if (!strip) return;
    if (clearBtn) clearBtn.style.display = this.photos.length > 0 ? '' : 'none';

    if (this.photos.length === 0) {
      strip.style.display = 'none';
      strip.innerHTML = '';
      return;
    }

    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusedToggleId = activeEl && strip.contains(activeEl) ? activeEl.dataset.togglePhoto ?? '' : '';

    strip.style.display = 'flex';
    const viewById = new Map((this.result?.views ?? []).map((v) => [v.id, v]));

    strip.innerHTML = this.photos
      .map((photo, idx) => {
        const view = viewById.get(photo.id);
        const markerCount = view?.markers.length ?? 0;
        const tiltDeg = view?.pose ? Math.round(view.pose.tiltDeg) : null;
        const rmsMm = view?.pose ? view.pose.rmsErrorMm.toFixed(2) : null;
        const suspect = Boolean(view?.suspectMoved);
        const calibrated = Boolean(view?.pose);

        let statusText = 'Pending…';
        let statusClass = '';
        if (view) {
          if (!calibrated) {
            statusText = `${markerCount} markers (need ≥4)`;
            statusClass = 'is-err';
          } else if (suspect) {
            statusText = `Moved? · ${tiltDeg}°`;
            statusClass = 'is-warn';
          } else {
            statusText = `${markerCount} mk · ${tiltDeg}° · ${rmsMm}mm`;
            statusClass = 'is-ok';
          }
        }

        return `
          <div class="capture-photo-card ${photo.enabled ? '' : 'is-disabled'} ${suspect ? 'is-suspect' : ''}" data-photo-card="${photo.id}">
            <img src="${photo.thumbDataUrl}" alt="${escapeHtml(photo.name)}" class="capture-photo-thumb" />
            <div class="capture-photo-meta">
              <div class="capture-photo-title">Shot ${idx + 1}</div>
              <div class="capture-photo-stat ${statusClass}">${escapeHtml(statusText)}</div>
              <div class="capture-photo-actions">
                <button type="button" class="capture-mini-toggle" data-toggle-photo="${photo.id}" aria-pressed="${photo.enabled}" aria-label="${photo.enabled ? 'On' : 'Off'}: Shot ${idx + 1} in reconstruction">
                  ${photo.enabled ? 'On' : 'Off'}
                </button>
                <button type="button" class="capture-mini-remove" data-remove-photo="${photo.id}" aria-label="Remove photo ${idx + 1}">
                  ${ICONS.trash}
                </button>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    strip.querySelectorAll<HTMLButtonElement>('[data-toggle-photo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.togglePhoto;
        const target = this.photos.find((p) => p.id === id);
        if (!target) return;
        target.enabled = !target.enabled;
        this.renderPhotoStrip();
        void this.runReconstruction();
      });
    });

    if (focusedToggleId) {
      strip
        .querySelector<HTMLButtonElement>(`[data-toggle-photo="${CSS.escape(focusedToggleId)}"]`)
        ?.focus({ preventScroll: true });
    }

    strip.querySelectorAll<HTMLButtonElement>('[data-remove-photo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.removePhoto;
        this.photos = this.photos.filter((p) => p.id !== id);
        this.brushOverlay = null;
        this.brushUndoStack = [];
        if (this.photos.length === 0) {
          this.result = null;
          this.currentPolygon = [];
          this.currentMatPolygon = [];
          this.errorMessage = null;
          this.syncAllUi();
          this.drawTraceCanvas();
        } else {
          void this.runReconstruction();
        }
      });
    });
  }

  private renderPartLibraryList(): void {
    const list = this.q<HTMLElement>('#capture-library-list');
    const countEl = this.q<HTMLElement>('#capture-library-count');
    if (!list) return;
    const parts = this.callbacks.getPartLibrary();
    if (countEl) countEl.textContent = String(parts.length);

    if (parts.length === 0) {
      list.innerHTML = `<p class="muted-helper">Traced tools appear here so you can reuse them across multiple bins.</p>`;
      return;
    }

    list.innerHTML = parts
      .map(
        (part) => `
        <div class="capture-library-item" data-part-id="${part.id}">
          ${buildMiniPartSvg(part.polygon)}
          <div class="capture-library-info">
            <div class="capture-library-name">${escapeHtml(part.name)}</div>
            <div class="capture-library-dims">${part.widthMm.toFixed(0)}×${part.depthMm.toFixed(0)}×${part.heightMm.toFixed(0)} mm</div>
          </div>
          <button type="button" class="quiet-outline-btn capture-use-btn" data-use-part="${part.id}" title="Add ${escapeHtml(part.name)} to bin">
            ${ICONS.plus}<span>Use</span>
          </button>
          <button type="button" class="mini-icon-btn" data-delete-part="${part.id}" aria-label="Delete ${escapeHtml(part.name)}">
            ${ICONS.trash}
          </button>
        </div>
      `,
      )
      .join('');

    list.querySelectorAll<HTMLButtonElement>('[data-use-part]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = this.callbacks.getPartLibrary().find((item) => item.id === btn.dataset.usePart);
        if (p) this.callbacks.onUseExistingPart(p);
      });
    });

    list.querySelectorAll<HTMLButtonElement>('[data-delete-part]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.deletePart) this.callbacks.onDeleteLibraryPart(btn.dataset.deletePart);
      });
    });
  }

  private syncAllUi(): void {
    if (!this.container) return;
    const emptyOverlay = this.q<HTMLElement>('#capture-empty-overlay');
    const hasBg = Boolean(this.result && this.result.primaryRectifiedRgba);
    if (emptyOverlay) {
      emptyOverlay.style.display = hasBg || this.isProcessing ? 'none' : 'flex';
    }
    this.syncExternalState();
    this.syncToolButtons();
    this.syncDimensionsReadout();
    this.syncAlerts();
    this.renderPhotoStrip();
    this.syncRulerHint();
  }

  private drawTraceCanvas(): void {
    const canvas = this.q<HTMLCanvasElement>('#capture-trace-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (!this.result || !this.result.primaryRectifiedRgba) {
      canvas.width = 432;
      canvas.height = 558;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    const gw = this.result.gridWidth;
    const gh = this.result.gridHeight;
    if (canvas.width !== gw || canvas.height !== gh) {
      canvas.width = gw;
      canvas.height = gh;
      this.canvasOverlayBuf = ctx.createImageData(gw, gh);
    }
    if (!this.canvasOverlayBuf || this.canvasOverlayBuf.width !== gw || this.canvasOverlayBuf.height !== gh) {
      this.canvasOverlayBuf = ctx.createImageData(gw, gh);
    }

    const dst = this.canvasOverlayBuf.data;
    const bg = this.result.primaryRectifiedRgba;
    const mask = this.getEffectiveMask()!;

    // Flip Y-up rectified mat rows into Y-down HTML Canvas rows and tint foreground silhouette
    for (let cy = 0; cy < gh; cy++) {
      const srcRow = gh - 1 - cy;
      const srcRowOff = srcRow * gw;
      const dstRowOff = cy * gw;
      for (let cx = 0; cx < gw; cx++) {
        const sIdx = srcRowOff + cx;
        const dOff = (dstRowOff + cx) * 4;
        const sOff = sIdx * 4;
        const r = bg[sOff];
        const g = bg[sOff + 1];
        const b = bg[sOff + 2];
        if (mask[sIdx]) {
          // Warm burnt-sienna tint over detected tool silhouette
          dst[dOff] = Math.round(r * 0.62 + 168 * 0.38);
          dst[dOff + 1] = Math.round(g * 0.62 + 74 * 0.38);
          dst[dOff + 2] = Math.round(b * 0.62 + 35 * 0.38);
          dst[dOff + 3] = 255;
        } else {
          dst[dOff] = r;
          dst[dOff + 1] = g;
          dst[dOff + 2] = b;
          dst[dOff + 3] = 255;
        }
      }
    }
    ctx.putImageData(this.canvasOverlayBuf, 0, 0);

    const matSpec = getCalibrationMatSpec(this.callbacks.getMatSize());
    const toCanvasX = (mx: number) => (mx / matSpec.widthMm) * gw;
    const toCanvasY = (my: number) => (1 - my / matSpec.heightMm) * gh;

    // Draw crisp outer traced contour
    if (this.currentMatPolygon.length >= 3) {
      ctx.save();
      ctx.beginPath();
      const [x0, y0] = this.currentMatPolygon[0];
      ctx.moveTo(toCanvasX(x0), toCanvasY(y0));
      for (let i = 1; i < this.currentMatPolygon.length; i++) {
        const [px, py] = this.currentMatPolygon[i];
        ctx.lineTo(toCanvasX(px), toCanvasY(py));
      }
      ctx.closePath();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = '#a84a23';
      ctx.stroke();
      ctx.restore();
    }

    // Draw Ruler Lock line if present
    if (this.rulerStartMm && this.rulerEndMm) {
      const sx = toCanvasX(this.rulerStartMm[0]);
      const sy = toCanvasY(this.rulerStartMm[1]);
      const ex = toCanvasX(this.rulerEndMm[0]);
      const ey = toCanvasY(this.rulerEndMm[1]);
      ctx.save();
      ctx.strokeStyle = '#1c1a17';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
      ctx.stroke();

      ctx.strokeStyle = '#f5f1ea';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
      ctx.stroke();

      ctx.setLineDash([]);
      ctx.fillStyle = '#a84a23';
      for (const [px, py] of [
        [sx, sy],
        [ex, ey],
      ]) {
        ctx.beginPath();
        ctx.arc(px, py, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.restore();
    }
  }
}
