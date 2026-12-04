import { GF } from '../core/constants';
import { computeBinDeckBoundary2D } from '../core/geometry';
import {
  analyzeCutoutFit,
  binPointToPartLocal,
  buildMergedPocketContours,
  pointInPolygon,
  polygonBounds,
  transformFingerNotchCenter,
  transformPocketPolygon,
  type ResolvedPocketContour,
} from '../core/polygonOps';
import { getBinCells } from '../core/shapeUtils';
import type { BinConfig, CutoutFitIssue, CutoutPocket, Point2D } from '../core/types';
import { ICONS } from './icons';

export interface CutoutCanvasCallbacks {
  onSelectPocket(pocketId: string | null): void;
  onBeginMutation(label: string): void;
  onLivePocketChange(pocket: CutoutPocket): void;
  onCommitMutation(): void;
  onToggleNotchMode(active: boolean): void;
  onRotateSelected90(): void;
  onMirrorSelected(): void;
  onAutoFitRect(): void;
  onAutoFitPolyomino(): void;
  onAutoSizeHeight(): void;
  onSwitchTo3d(): void;
  onNotice(msg: string): void;
}

type DragKind = 'move' | 'rotate';

export class CutoutArrangeCanvas {
  private callbacks: CutoutCanvasCallbacks;
  private container: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private mounted = false;

  private bin: BinConfig | null = null;
  private selectedPocketId: string | null = null;
  private notchStampMode = false;
  private defaultNotchRadiusMm = 10;

  // View transform (CSS px)
  private viewW = 500;
  private viewH = 420;
  private scale = 2.0; // px per mm
  private originX = 250;
  private originY = 210;

  // Cached geometry for smooth 60fps drawing
  private cachedDeckPoly: Point2D[] = [];
  private cachedDeckKey = '';
  private cachedMergedKey = '';
  private cachedMergedContours: ResolvedPocketContour[] = [];
  private cachedIssues: CutoutFitIssue[] = [];

  // Pointer interaction state
  private activePointerId: number | null = null;
  private dragKind: DragKind | null = null;
  private dragPocketId: string | null = null;
  private dragStartWorld: Point2D = [0, 0];
  private dragStartPocketPos: Point2D = [0, 0];
  private dragStartRotDeg = 0;
  private dragStartAngleRad = 0;
  private dragRecordedUndo = false;
  private hoverWorldPt: Point2D | null = null;
  private rafPending = false;
  private rafId: number | null = null;

  constructor(callbacks: CutoutCanvasCallbacks) {
    this.callbacks = callbacks;
  }

  public mount(
    container: HTMLElement,
    bin: BinConfig,
    selectedPocketId: string | null,
    notchStampMode: boolean,
  ): void {
    this.bin = bin;
    this.selectedPocketId = selectedPocketId;
    this.notchStampMode = notchStampMode;

    if (this.mounted && this.container === container && this.canvas) {
      this.syncToolbarState();
      this.invalidateCache();
      this.scheduleDraw();
      return;
    }

    this.unmount();
    this.container = container;
    this.mounted = true;

    container.innerHTML = `
      <div class="arrange-board-shell">
        <div class="arrange-toolbar" role="toolbar" aria-label="2D nesting tools">
          <div class="arrange-toolbar-group">
            <button id="btn-canvas-notch-mode" type="button" class="quiet-outline-btn arrange-tb-btn" aria-pressed="false" title="Click on a pocket edge to stamp or remove a finger-grab notch">
              ${ICONS.notch}<span>Finger Notch</span>
            </button>
            <button id="btn-canvas-rot90" type="button" class="quiet-outline-btn arrange-tb-btn" title="Rotate selected part 90° (R)">
              ${ICONS.rotateCw}<span>90°</span>
            </button>
            <button id="btn-canvas-mirror" type="button" class="quiet-outline-btn arrange-tb-btn" title="Mirror selected part horizontally">
              ${ICONS.mirror}<span>Mirror</span>
            </button>
          </div>
          <div class="arrange-toolbar-group">
            <button id="btn-canvas-autofit-rect" type="button" class="quiet-outline-btn arrange-tb-btn" title="Shrink or expand rectangular bin to tightly fit parts">
              ${ICONS.autofit}<span>Fit Rect</span>
            </button>
            <button id="btn-canvas-autofit-poly" type="button" class="quiet-outline-btn arrange-tb-btn" title="Fit an L, T, or U polyomino bin around parts to save drawer space">
              ${ICONS.sparkles}<span>Fit L/T/U</span>
            </button>
            <button id="btn-canvas-autosize-u" type="button" class="quiet-outline-btn arrange-tb-btn" title="Auto-set bin height (U) to fully enclose parts">
              <span>Auto U</span>
            </button>
          </div>
          <div class="pill-segmented cutout-view-seg" role="group" aria-label="Cutout workspace view">
            <button type="button" class="active" aria-pressed="true">2D</button>
            <button id="btn-canvas-view-3d" type="button" aria-pressed="false" title="Switch to 3D Mesh Preview">3D</button>
          </div>
        </div>
        <div class="arrange-canvas-wrap" id="arrange-canvas-wrap">
          <canvas id="arrange-2d-canvas" aria-label="2D Gridfinity bin cutout nesting board"></canvas>
          <div id="arrange-empty-hint" class="arrange-empty-hint" style="display:none">
            <span>Add a traced part from the right panel or Capture step to start nesting.</span>
          </div>
          <div id="arrange-mode-pill" class="arrange-mode-pill" style="display:none">
            Click a part edge to add a finger notch · Click an existing notch to remove · Esc to exit
          </div>
        </div>
      </div>
    `;

    this.canvas = container.querySelector<HTMLCanvasElement>('#arrange-2d-canvas')!;
    this.bindEvents();
    this.syncToolbarState();
    this.invalidateCache();
    this.resizeCanvas();
    this.draw();
  }

  public update(
    bin: BinConfig,
    selectedPocketId: string | null,
    notchStampMode: boolean,
    defaultNotchRadiusMm = 10,
  ): void {
    this.bin = bin;
    this.selectedPocketId = selectedPocketId;
    this.notchStampMode = notchStampMode;
    this.defaultNotchRadiusMm = defaultNotchRadiusMm;
    if (!this.mounted) return;
    this.syncToolbarState();
    this.invalidateCache();
    this.scheduleDraw();
  }

  public unmount(): void {
    this.mounted = false;
    this.activePointerId = null;
    this.dragKind = null;
    this.dragPocketId = null;
    this.hoverWorldPt = null;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.rafPending = false;
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.container) {
      this.container.innerHTML = '';
      this.container = null;
    }
    this.canvas = null;
  }

  private invalidateCache(): void {
    this.cachedDeckKey = '';
    this.cachedMergedKey = '';
  }

  private bindEvents(): void {
    if (!this.container || !this.canvas) return;

    this.container.querySelector('#btn-canvas-notch-mode')?.addEventListener('click', () => {
      this.callbacks.onToggleNotchMode(!this.notchStampMode);
    });
    this.container.querySelector('#btn-canvas-rot90')?.addEventListener('click', () => {
      this.callbacks.onRotateSelected90();
    });
    this.container.querySelector('#btn-canvas-mirror')?.addEventListener('click', () => {
      this.callbacks.onMirrorSelected();
    });
    this.container.querySelector('#btn-canvas-autofit-rect')?.addEventListener('click', () => {
      this.callbacks.onAutoFitRect();
    });
    this.container.querySelector('#btn-canvas-autofit-poly')?.addEventListener('click', () => {
      this.callbacks.onAutoFitPolyomino();
    });
    this.container.querySelector('#btn-canvas-autosize-u')?.addEventListener('click', () => {
      this.callbacks.onAutoSizeHeight();
    });
    this.container.querySelector('#btn-canvas-view-3d')?.addEventListener('click', () => {
      this.callbacks.onSwitchTo3d();
    });

    const wrap = this.container.querySelector<HTMLElement>('#arrange-canvas-wrap')!;
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => {
        this.resizeCanvas();
        this.draw();
      });
      this.resizeObserver.observe(wrap);
    }

    this.canvas.addEventListener('pointerdown', (e) => this.handlePointerDown(e));
    this.canvas.addEventListener('pointermove', (e) => this.handlePointerMove(e));
    this.canvas.addEventListener('pointerup', (e) => this.handlePointerUp(e));
    this.canvas.addEventListener('pointercancel', (e) => this.handlePointerUp(e));
    this.canvas.addEventListener('pointerleave', () => {
      if (this.activePointerId === null) {
        this.hoverWorldPt = null;
        this.scheduleDraw();
      }
    });
  }

  private syncToolbarState(): void {
    if (!this.container) return;
    const pockets = this.bin?.cutouts ?? [];
    const hasSelected = Boolean(this.selectedPocketId && pockets.some((p) => p.id === this.selectedPocketId));
    const hasPockets = pockets.length > 0;

    const notchBtn = this.container.querySelector<HTMLButtonElement>('#btn-canvas-notch-mode');
    if (notchBtn) {
      notchBtn.disabled = !hasPockets;
      notchBtn.classList.toggle('active', this.notchStampMode);
      notchBtn.setAttribute('aria-pressed', String(this.notchStampMode));
    }
    const rotBtn = this.container.querySelector<HTMLButtonElement>('#btn-canvas-rot90');
    if (rotBtn) rotBtn.disabled = !hasSelected;
    const mirrorBtn = this.container.querySelector<HTMLButtonElement>('#btn-canvas-mirror');
    if (mirrorBtn) mirrorBtn.disabled = !hasSelected;
    const fitRectBtn = this.container.querySelector<HTMLButtonElement>('#btn-canvas-autofit-rect');
    if (fitRectBtn) fitRectBtn.disabled = !hasPockets;
    const fitPolyBtn = this.container.querySelector<HTMLButtonElement>('#btn-canvas-autofit-poly');
    if (fitPolyBtn) fitPolyBtn.disabled = !hasPockets;
    const autoUBtn = this.container.querySelector<HTMLButtonElement>('#btn-canvas-autosize-u');
    if (autoUBtn) autoUBtn.disabled = !hasPockets;

    const emptyHint = this.container.querySelector<HTMLElement>('#arrange-empty-hint');
    if (emptyHint) emptyHint.style.display = hasPockets ? 'none' : 'flex';

    const modePill = this.container.querySelector<HTMLElement>('#arrange-mode-pill');
    if (modePill) modePill.style.display = this.notchStampMode && hasPockets ? 'block' : 'none';

    if (this.canvas) {
      this.canvas.style.cursor = this.notchStampMode ? 'crosshair' : 'default';
    }
  }

  private resizeCanvas(): void {
    if (!this.container || !this.canvas) return;
    const wrap = this.container.querySelector<HTMLElement>('#arrange-canvas-wrap');
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const w = Math.max(200, Math.round(rect.width));
    const h = Math.max(200, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    this.viewW = w;
    this.viewH = h;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
  }

  private computeViewTransform(): void {
    if (!this.bin) return;
    const binW = this.bin.gridX * GF.PITCH;
    const binD = this.bin.gridY * GF.PITCH;

    // Expand framing if any pocket currently extends past the bin footprint
    let minX = -binW / 2;
    let maxX = binW / 2;
    let minY = -binD / 2;
    let maxY = binD / 2;
    for (const p of this.bin.cutouts ?? []) {
      const poly = transformPocketPolygon(p);
      const b = polygonBounds(poly);
      if (b.minX < minX) minX = b.minX;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxY > maxY) maxY = b.maxY;
    }

    const spanX = Math.max(84, maxX - minX + 36);
    const spanY = Math.max(84, maxY - minY + 46);
    const padPx = 28;
    const availW = Math.max(100, this.viewW - padPx * 2);
    const availH = Math.max(100, this.viewH - padPx * 2);
    this.scale = Math.min(availW / spanX, availH / spanY);

    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    this.originX = this.viewW / 2 - midX * this.scale;
    this.originY = this.viewH / 2 + midY * this.scale;
  }

  private worldToCanvas(x: number, y: number): Point2D {
    return [this.originX + x * this.scale, this.originY - y * this.scale];
  }

  private canvasToWorld(cx: number, cy: number): Point2D {
    return [(cx - this.originX) / this.scale, (this.originY - cy) / this.scale];
  }

  private getRotationHandlePos(pocket: CutoutPocket): { stemTop: Point2D; knob: Point2D } {
    const poly = transformPocketPolygon(pocket);
    const b = polygonBounds(poly);
    const stemTop: Point2D = [pocket.x, b.maxY];
    const knobOffsetMm = Math.max(10, 22 / Math.max(0.5, this.scale));
    const knob: Point2D = [pocket.x, b.maxY + knobOffsetMm];
    return { stemTop, knob };
  }

  private refreshGeometryCaches(includeHeavySdf: boolean): void {
    if (!this.bin) return;
    const deckKey = `${this.bin.gridX}x${this.bin.gridY}:${this.bin.stackable ? 1 : 0}:${(this.bin.cells ?? []).map((c) => c.join(',')).join(';')}`;
    if (deckKey !== this.cachedDeckKey) {
      this.cachedDeckPoly = computeBinDeckBoundary2D(this.bin);
      this.cachedDeckKey = deckKey;
    }

    const pockets = this.bin.cutouts ?? [];
    if (pockets.length === 0) {
      this.cachedMergedContours = [];
      this.cachedIssues = [];
      this.cachedMergedKey = 'empty';
      return;
    }

    const sig = pockets
      .map(
        (p) =>
          `${p.id}:${p.x.toFixed(1)},${p.y.toFixed(1)},${p.rotationDeg.toFixed(1)},${p.mirrored ? 1 : 0},${p.clearanceMm.toFixed(2)},${p.depthMm.toFixed(1)},${p.fingerNotches.map((n) => `${n.x.toFixed(1)},${n.y.toFixed(1)},${n.radiusMm.toFixed(1)}`).join('|')}`,
      )
      .join(';');

    if (sig !== this.cachedMergedKey) {
      this.cachedIssues = analyzeCutoutFit(this.bin, this.cachedDeckPoly);
      if (includeHeavySdf) {
        this.cachedMergedContours = buildMergedPocketContours(pockets, 0.5);
        this.cachedMergedKey = sig;
      }
    }
  }

  private scheduleDraw(): void {
    if (this.rafPending) return;
    this.rafPending = true;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.rafPending = false;
      this.draw();
    });
  }

  private eventToCanvasPx(e: PointerEvent): Point2D {
    const rect = this.canvas!.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  private hitTestPocket(worldPt: Point2D): CutoutPocket | null {
    const pockets = this.bin?.cutouts ?? [];
    // Test selected pocket first, then reverse order (topmost drawn)
    const ordered: CutoutPocket[] = [];
    if (this.selectedPocketId) {
      const sel = pockets.find((p) => p.id === this.selectedPocketId);
      if (sel) ordered.push(sel);
    }
    for (let i = pockets.length - 1; i >= 0; i--) {
      if (pockets[i].id !== this.selectedPocketId) ordered.push(pockets[i]);
    }

    for (const p of ordered) {
      const poly = transformPocketPolygon(p);
      if (pointInPolygon(worldPt, poly)) return p;
      // Also allow hitting finger notches
      for (const fn of p.fingerNotches) {
        const c = transformFingerNotchCenter(p, fn);
        if (Math.hypot(worldPt[0] - c[0], worldPt[1] - c[1]) <= fn.radiusMm + 2) {
          return p;
        }
      }
    }
    return null;
  }

  private handlePointerDown(e: PointerEvent): void {
    if (!this.bin || !this.canvas) return;
    const pockets = this.bin.cutouts ?? [];
    if (pockets.length === 0) return;

    const cpx = this.eventToCanvasPx(e);
    const worldPt = this.canvasToWorld(cpx[0], cpx[1]);

    // Finger Notch Stamp Mode: click existing notch to remove, or click to add notch to target pocket
    if (this.notchStampMode) {
      // 1. Check if clicking an existing finger notch on any pocket -> remove it
      for (const p of pockets) {
        for (let i = 0; i < p.fingerNotches.length; i++) {
          const fn = p.fingerNotches[i];
          const center = transformFingerNotchCenter(p, fn);
          if (Math.hypot(worldPt[0] - center[0], worldPt[1] - center[1]) <= Math.max(fn.radiusMm, 8)) {
            this.callbacks.onBeginMutation('Remove finger notch');
            p.fingerNotches.splice(i, 1);
            this.callbacks.onSelectPocket(p.id);
            this.callbacks.onCommitMutation();
            this.callbacks.onNotice('Removed finger notch');
            return;
          }
        }
      }

      // 2. Otherwise add a finger notch onto the clicked or selected pocket
      const target =
        this.hitTestPocket(worldPt) ??
        pockets.find((p) => p.id === this.selectedPocketId) ??
        pockets[0];
      if (!target) return;
      if (target.fingerNotches.length >= 8) {
        this.callbacks.onNotice('Maximum 8 finger notches per pocket — click an existing notch to remove');
        return;
      }

      const localPt = binPointToPartLocal(target, worldPt);
      this.callbacks.onBeginMutation('Add finger notch');
      target.fingerNotches.push({
        id: `fn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        x: Math.round(localPt[0] * 10) / 10,
        y: Math.round(localPt[1] * 10) / 10,
        radiusMm: this.defaultNotchRadiusMm,
      });
      this.callbacks.onSelectPocket(target.id);
      this.callbacks.onCommitMutation();
      this.callbacks.onNotice(`Added ${this.defaultNotchRadiusMm} mm finger notch`);
      return;
    }

    // Check rotation handle on selected pocket first
    if (this.selectedPocketId) {
      const sel = pockets.find((p) => p.id === this.selectedPocketId);
      if (sel) {
        const { knob } = this.getRotationHandlePos(sel);
        const knobPx = this.worldToCanvas(knob[0], knob[1]);
        if (Math.hypot(cpx[0] - knobPx[0], cpx[1] - knobPx[1]) <= 14) {
          this.canvas.setPointerCapture(e.pointerId);
          this.activePointerId = e.pointerId;
          this.dragKind = 'rotate';
          this.dragPocketId = sel.id;
          this.dragStartRotDeg = sel.rotationDeg;
          this.dragStartAngleRad = Math.atan2(worldPt[1] - sel.y, worldPt[0] - sel.x);
          this.dragRecordedUndo = false;
          return;
        }
      }
    }

    // Hit test pockets to select & drag
    const hit = this.hitTestPocket(worldPt);
    if (!hit) {
      if (this.selectedPocketId !== null) {
        this.callbacks.onSelectPocket(null);
      }
      return;
    }

    if (hit.id !== this.selectedPocketId) {
      this.selectedPocketId = hit.id;
      this.callbacks.onSelectPocket(hit.id);
    }

    this.canvas.setPointerCapture(e.pointerId);
    this.activePointerId = e.pointerId;
    this.dragKind = 'move';
    this.dragPocketId = hit.id;
    this.dragStartWorld = worldPt;
    this.dragStartPocketPos = [hit.x, hit.y];
    this.dragRecordedUndo = false;
  }

  private handlePointerMove(e: PointerEvent): void {
    if (!this.bin || !this.canvas) return;
    const cpx = this.eventToCanvasPx(e);
    const worldPt = this.canvasToWorld(cpx[0], cpx[1]);
    this.hoverWorldPt = worldPt;

    if (this.activePointerId !== e.pointerId || !this.dragKind || !this.dragPocketId) {
      if (this.notchStampMode) {
        this.scheduleDraw();
      } else {
        // Update cursor hover affordance
        let cursor = 'default';
        const pockets = this.bin.cutouts ?? [];
        const sel = pockets.find((p) => p.id === this.selectedPocketId);
        if (sel) {
          const { knob } = this.getRotationHandlePos(sel);
          const knobPx = this.worldToCanvas(knob[0], knob[1]);
          if (Math.hypot(cpx[0] - knobPx[0], cpx[1] - knobPx[1]) <= 14) {
            cursor = 'grab';
          }
        }
        if (cursor === 'default' && this.hitTestPocket(worldPt)) {
          cursor = 'move';
        }
        this.canvas.style.cursor = cursor;
      }
      return;
    }

    const pocket = (this.bin.cutouts ?? []).find((p) => p.id === this.dragPocketId);
    if (!pocket) return;

    if (this.dragKind === 'move') {
      const dx = worldPt[0] - this.dragStartWorld[0];
      const dy = worldPt[1] - this.dragStartWorld[1];
      if (!this.dragRecordedUndo && Math.hypot(dx, dy) <= 0.3) return;
      const snap = e.altKey ? 0.25 : 1.0;
      const nextX = Math.round((this.dragStartPocketPos[0] + dx) / snap) * snap;
      const nextY = Math.round((this.dragStartPocketPos[1] + dy) / snap) * snap;
      if (nextX === pocket.x && nextY === pocket.y) return;
      if (!this.dragRecordedUndo) {
        this.callbacks.onBeginMutation('Move tool cutout');
        this.dragRecordedUndo = true;
      }
      pocket.x = nextX;
      pocket.y = nextY;
      this.callbacks.onLivePocketChange(pocket);
      this.cachedMergedKey = '';
      this.scheduleDraw();
    } else if (this.dragKind === 'rotate') {
      const curAngle = Math.atan2(worldPt[1] - pocket.y, worldPt[0] - pocket.x);
      const deltaDeg = ((curAngle - this.dragStartAngleRad) * 180) / Math.PI;
      if (!this.dragRecordedUndo && Math.abs(deltaDeg) <= 1.5) return;
      const snapDeg = e.shiftKey ? 90 : e.altKey ? 1 : 15;
      const rawDeg = this.dragStartRotDeg + deltaDeg;
      const snapped = Math.round(rawDeg / snapDeg) * snapDeg;
      const nextDeg = ((snapped % 360) + 360) % 360;
      if (nextDeg === pocket.rotationDeg) return;
      if (!this.dragRecordedUndo) {
        this.callbacks.onBeginMutation('Rotate tool cutout');
        this.dragRecordedUndo = true;
      }
      pocket.rotationDeg = nextDeg;
      this.callbacks.onLivePocketChange(pocket);
      this.cachedMergedKey = '';
      this.scheduleDraw();
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (this.activePointerId !== e.pointerId) return;
    if (this.canvas) {
      try {
        this.canvas.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if already released
      }
    }
    const didMutate = this.dragRecordedUndo;
    this.activePointerId = null;
    this.dragKind = null;
    this.dragPocketId = null;
    this.dragRecordedUndo = false;

    if (didMutate) {
      this.cachedMergedKey = '';
      this.callbacks.onCommitMutation();
    }
    this.scheduleDraw();
  }

  private draw(): void {
    if (!this.canvas || !this.bin) return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;

    const dpr = this.canvas.width / Math.max(1, this.viewW);
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Warm studio blueprint backdrop
    ctx.fillStyle = '#f5f1ea';
    ctx.fillRect(0, 0, this.viewW, this.viewH);

    this.computeViewTransform();
    const isDragging = this.activePointerId !== null;
    this.refreshGeometryCaches(!isDragging);

    // 1. Draw subtle background dot grid
    ctx.fillStyle = 'rgba(110, 104, 95, 0.16)';
    const gridStepPx = Math.max(14, 10 * this.scale);
    const startGx = ((this.originX % gridStepPx) + gridStepPx) % gridStepPx;
    const startGy = ((this.originY % gridStepPx) + gridStepPx) % gridStepPx;
    for (let x = startGx; x < this.viewW; x += gridStepPx) {
      for (let y = startGy; y < this.viewH; y += gridStepPx) {
        ctx.fillRect(x - 0.6, y - 0.6, 1.2, 1.2);
      }
    }

    // 2. Draw Gridfinity cells (42 × 42 mm each)
    const cells = getBinCells(this.bin);
    const halfW = (this.bin.gridX * GF.PITCH) / 2;
    const halfD = (this.bin.gridY * GF.PITCH) / 2;

    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#dfd8cc';
    ctx.lineWidth = 1;
    for (const [gx, gy] of cells) {
      const x0 = -halfW + gx * GF.PITCH;
      const y0 = -halfD + gy * GF.PITCH;
      const [px0, py0] = this.worldToCanvas(x0, y0 + GF.PITCH);
      const cellPx = GF.PITCH * this.scale;
      ctx.fillRect(px0, py0, cellPx, cellPx);
      ctx.strokeRect(px0, py0, cellPx, cellPx);
    }

    // 3. Draw exact safe pocket deck boundary (computeBinDeckBoundary2D)
    if (this.cachedDeckPoly.length >= 3) {
      ctx.save();
      ctx.beginPath();
      const [dx0, dy0] = this.worldToCanvas(this.cachedDeckPoly[0][0], this.cachedDeckPoly[0][1]);
      ctx.moveTo(dx0, dy0);
      for (let i = 1; i < this.cachedDeckPoly.length; i++) {
        const [px, py] = this.worldToCanvas(this.cachedDeckPoly[i][0], this.cachedDeckPoly[i][1]);
        ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.strokeStyle = '#8b8378';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // Dashed inner safe pocket margin cue
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(168, 74, 35, 0.35)';
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.restore();
    }

    // 4. Draw merged SDF pocket cutouts (clearance + finger notches) when not actively dragging
    if (!isDragging && this.cachedMergedContours.length > 0) {
      ctx.save();
      for (const c of this.cachedMergedContours) {
        if (c.innerLoop.length < 3) continue;
        ctx.beginPath();
        const [x0, y0] = this.worldToCanvas(c.innerLoop[0][0], c.innerLoop[0][1]);
        ctx.moveTo(x0, y0);
        for (let i = 1; i < c.innerLoop.length; i++) {
          const [px, py] = this.worldToCanvas(c.innerLoop[i][0], c.innerLoop[i][1]);
          ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fillStyle = 'rgba(168, 74, 35, 0.12)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(168, 74, 35, 0.65)';
        ctx.lineWidth = 1.3;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Map issues by pocketId for clear visual feedback
    const issueSeverityByPocket = new Map<string, 'error' | 'warning'>();
    for (const iss of this.cachedIssues) {
      const prev = issueSeverityByPocket.get(iss.pocketId);
      if (iss.severity === 'error' || !prev) {
        issueSeverityByPocket.set(iss.pocketId, iss.severity);
      }
    }

    // 5. Draw each tool pocket, finger notches, and selection controls
    const pockets = this.bin.cutouts ?? [];
    for (const p of pockets) {
      const isSelected = p.id === this.selectedPocketId;
      const severity = issueSeverityByPocket.get(p.id);
      const poly = transformPocketPolygon(p);
      if (poly.length < 3) continue;

      // Finger notch circles
      for (const fn of p.fingerNotches) {
        const [nx, ny] = transformFingerNotchCenter(p, fn);
        const [ncx, ncy] = this.worldToCanvas(nx, ny);
        const nr = fn.radiusMm * this.scale;
        ctx.save();
        ctx.beginPath();
        ctx.arc(ncx, ncy, nr, 0, Math.PI * 2);
        ctx.fillStyle = this.notchStampMode ? 'rgba(168, 74, 35, 0.22)' : 'rgba(168, 74, 35, 0.13)';
        ctx.fill();
        ctx.strokeStyle = '#a84a23';
        ctx.lineWidth = isSelected ? 1.4 : 1.0;
        ctx.setLineDash([3, 2]);
        ctx.stroke();
        ctx.restore();
      }

      // Tool footprint polygon
      ctx.save();
      ctx.beginPath();
      const [p0x, p0y] = this.worldToCanvas(poly[0][0], poly[0][1]);
      ctx.moveTo(p0x, p0y);
      for (let i = 1; i < poly.length; i++) {
        const [px, py] = this.worldToCanvas(poly[i][0], poly[i][1]);
        ctx.lineTo(px, py);
      }
      ctx.closePath();

      if (severity === 'error') {
        ctx.fillStyle = 'rgba(196, 59, 43, 0.18)';
        ctx.strokeStyle = '#c43b2b';
      } else if (severity === 'warning') {
        ctx.fillStyle = 'rgba(184, 112, 24, 0.17)';
        ctx.strokeStyle = '#b87018';
      } else if (isSelected) {
        ctx.fillStyle = 'rgba(168, 74, 35, 0.22)';
        ctx.strokeStyle = '#a84a23';
      } else {
        ctx.fillStyle = 'rgba(65, 62, 57, 0.14)';
        ctx.strokeStyle = '#49453f';
      }
      ctx.fill();
      ctx.lineWidth = isSelected ? 2.2 : 1.5;
      ctx.stroke();
      ctx.restore();

      // Label at pocket center
      const [lcx, lcy] = this.worldToCanvas(p.x, p.y);
      ctx.save();
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const label = p.name.length > 16 ? `${p.name.slice(0, 15)}…` : p.name;
      const metrics = ctx.measureText(label);
      const pillW = metrics.width + 12;
      const pillH = 18;
      ctx.fillStyle = isSelected ? 'rgba(168, 74, 35, 0.92)' : 'rgba(255, 255, 255, 0.9)';
      ctx.beginPath();
      ctx.roundRect(lcx - pillW / 2, lcy - pillH / 2, pillW, pillH, 9);
      ctx.fill();
      ctx.fillStyle = isSelected ? '#ffffff' : '#1c1a17';
      ctx.fillText(label, lcx, lcy + 0.5);
      ctx.restore();

      // Rotation handle on selected pocket (when not in notch stamp mode)
      if (isSelected && !this.notchStampMode) {
        const { stemTop, knob } = this.getRotationHandlePos(p);
        const [sx, sy] = this.worldToCanvas(stemTop[0], stemTop[1]);
        const [kx, ky] = this.worldToCanvas(knob[0], knob[1]);
        ctx.save();
        ctx.strokeStyle = '#a84a23';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 2]);
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(kx, ky);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(kx, ky, 7.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#a84a23';
        ctx.stroke();

        ctx.fillStyle = '#a84a23';
        ctx.beginPath();
        ctx.arc(kx, ky, 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // 6. Live finger-notch ghost cursor preview when hovering in Notch Stamp Mode
    if (this.notchStampMode && this.hoverWorldPt && pockets.length > 0) {
      const [hx, hy] = this.worldToCanvas(this.hoverWorldPt[0], this.hoverWorldPt[1]);
      const hr = this.defaultNotchRadiusMm * this.scale;
      ctx.save();
      ctx.beginPath();
      ctx.arc(hx, hy, hr, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(168, 74, 35, 0.14)';
      ctx.fill();
      ctx.strokeStyle = '#a84a23';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.restore();
    }

    // 7. Scale footer badge (bin grid size & mm footprint)
    const outerW = this.bin.gridX * GF.PITCH - GF.CLEARANCE_XY;
    const outerD = this.bin.gridY * GF.PITCH - GF.CLEARANCE_XY;
    const footerText = `${this.bin.gridX}×${this.bin.gridY}u · ${outerW.toFixed(1)}×${outerD.toFixed(1)} mm · 1 grid cell = 42 mm`;
    ctx.save();
    ctx.font = '500 11px ui-monospace, "SFMono-Regular", Menlo, monospace';
    ctx.fillStyle = '#6e685f';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(footerText, 12, this.viewH - 10);
    ctx.restore();

    ctx.restore();
  }
}
