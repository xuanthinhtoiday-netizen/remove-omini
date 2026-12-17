import type { RectROI } from '../types';
import { inpaintMaskRegion } from './inpaintEngine';

export type MetaAiPresetKey =
  | 'ur-25'
  | 'll-75'
  | 'ul-25'
  | 'lr-75'
  | 'bl-imagined'
  | 'bl-meta'
  | 'br-meta'
  | 'bl-circle';

export type MetaAiMaskMode = 'smart-mask' | 'full-box';

export interface MetaAiDetection {
  matchFound: boolean;
  score: number;
  presetKey: MetaAiPresetKey;
  label: string;
  roi: RectROI;
}

export interface MetaAiSettings {
  presetKey: MetaAiPresetKey;
  roi: RectROI;
  maskMode: MetaAiMaskMode;
  /** Automatically track jumping Meta AI video watermarks across frames */
  autoTrack: boolean;
  /** Adaptive stroke mask sensitivity (0.15 - 0.90, default 0.52) */
  sensitivity: number;
  /** Morphological dilation radius around detected strokes (0 - 4, default 2) */
  dilateRadius: number;
  /** Edge feather radius (0 - 6, default 2) */
  featherRadius: number;
  /** Exemplar patch texture synthesis enabled */
  textureRefine: boolean;
}

export const META_AI_VIDEO_SLOTS: MetaAiPresetKey[] = ['ur-25', 'll-75', 'ul-25', 'lr-75'];

export const META_AI_PRESETS: Array<{
  key: MetaAiPresetKey;
  name: string;
  shortDesc: string;
  isVideoSlot?: boolean;
}> = [
  {
    key: 'ur-25',
    name: 'Trên-Phải (25%)',
    shortDesc: 'Video Meta AI nhảy #1',
    isVideoSlot: true,
  },
  {
    key: 'll-75',
    name: 'Dưới-Trái (75%)',
    shortDesc: 'Video Meta AI nhảy #2',
    isVideoSlot: true,
  },
  {
    key: 'ul-25',
    name: 'Trên-Trái (25%)',
    shortDesc: 'Video Meta AI nhảy #3',
    isVideoSlot: true,
  },
  {
    key: 'lr-75',
    name: 'Dưới-Phải (75%)',
    shortDesc: 'Video Meta AI nhảy #4',
    isVideoSlot: true,
  },
  {
    key: 'bl-imagined',
    name: 'Góc Dưới-Trái',
    shortDesc: 'Imagined with AI (Ảnh)',
  },
  {
    key: 'br-meta',
    name: 'Góc Dưới-Phải',
    shortDesc: 'Meta AI góc dưới',
  },
];

export function clampRoi(roi: RectROI, width: number, height: number): RectROI {
  const rw = Math.max(20, Math.min(width, Math.round(roi.width)));
  const rh = Math.max(14, Math.min(height, Math.round(roi.height)));
  const rx = Math.max(0, Math.min(width - rw, Math.round(roi.x)));
  const ry = Math.max(0, Math.min(height - rh, Math.round(roi.y)));
  return { x: rx, y: ry, width: rw, height: rh };
}

/**
 * Exact canonical Meta AI watermark bounding boxes calibrated from real 2026 Meta AI
 * 720x1280 jumping video samples (UR at y=25%, LL at y=75%, marginX=7.5%, w=23.6%, h=5.6% of minDim)
 * plus classic static image corner layouts.
 */
export function getMetaAiPresetRoi(
  presetKey: MetaAiPresetKey,
  width: number,
  height: number
): RectROI {
  const minDim = Math.min(width, height);

  // Calibrated jumping Meta AI video logo (rotating 8-petal icon + "Meta AI" text)
  const vidW = Math.round(minDim * 0.252);
  const vidH = Math.round(minDim * 0.068);
  const vidMarginX = Math.round(minDim * 0.064);

  switch (presetKey) {
    case 'ur-25':
      return clampRoi(
        { x: width - vidMarginX - vidW, y: Math.round(height * 0.25 - vidH / 2), width: vidW, height: vidH },
        width,
        height
      );
    case 'll-75':
      return clampRoi(
        { x: vidMarginX, y: Math.round(height * 0.75 - vidH / 2), width: vidW, height: vidH },
        width,
        height
      );
    case 'ul-25':
      return clampRoi(
        { x: vidMarginX, y: Math.round(height * 0.25 - vidH / 2), width: vidW, height: vidH },
        width,
        height
      );
    case 'lr-75':
      return clampRoi(
        { x: width - vidMarginX - vidW, y: Math.round(height * 0.75 - vidH / 2), width: vidW, height: vidH },
        width,
        height
      );
    case 'bl-imagined': {
      const marginX = Math.max(8, Math.round(width * 0.02));
      const marginY = Math.max(8, Math.round(height * 0.022));
      const rw = Math.round(Math.max(minDim * 0.24, width * 0.18));
      const rh = Math.round(Math.max(24, minDim * 0.062));
      return clampRoi({ x: marginX, y: height - marginY - rh, width: rw, height: rh }, width, height);
    }
    case 'bl-meta': {
      const marginX = Math.max(8, Math.round(width * 0.02));
      const marginY = Math.max(8, Math.round(height * 0.022));
      const rw = Math.round(Math.max(minDim * 0.2, width * 0.15));
      const rh = Math.round(Math.max(24, minDim * 0.062));
      return clampRoi({ x: marginX, y: height - marginY - rh, width: rw, height: rh }, width, height);
    }
    case 'br-meta': {
      const marginX = Math.max(8, Math.round(width * 0.02));
      const marginY = Math.max(8, Math.round(height * 0.022));
      const rw = Math.round(Math.max(minDim * 0.22, width * 0.16));
      const rh = Math.round(Math.max(24, minDim * 0.062));
      return clampRoi(
        { x: width - marginX - rw, y: height - marginY - rh, width: rw, height: rh },
        width,
        height
      );
    }
    case 'bl-circle': {
      const marginX = Math.max(8, Math.round(width * 0.02));
      const marginY = Math.max(8, Math.round(height * 0.022));
      const s = Math.round(Math.max(36, minDim * 0.105));
      return clampRoi({ x: marginX, y: height - marginY - s, width: s, height: s }, width, height);
    }
  }
}

export function getMetaAiPaddedRoi(width: number, height: number, roi: RectROI): RectROI {
  const padX = Math.max(14, Math.round(roi.width * 0.16));
  const padY = Math.max(14, Math.round(roi.height * 0.55));
  const x0 = Math.max(0, roi.x - padX);
  const y0 = Math.max(0, roi.y - padY);
  const x1 = Math.min(width, roi.x + roi.width + padX);
  const y1 = Math.min(height, roi.y + roi.height + padY);
  return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

// ── Cached "Meta AI" Wordmark Template for fast, accurate NCC matching ──

interface WordmarkTemplate {
  width: number;
  height: number;
  alpha: Float32Array;
  grad: Float32Array;
}

const wordmarkCache = new Map<string, WordmarkTemplate>();

function getWordmarkTemplate(width: number, height: number): WordmarkTemplate {
  const w = Math.max(32, Math.round(width));
  const h = Math.max(10, Math.round(height));
  const key = `${w}x${h}`;
  const cached = wordmarkCache.get(key);
  if (cached) return cached;

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  const fontSize = Math.max(10, Math.round(h * 0.92));
  ctx.font = `300 ${fontSize}px "Segoe UI", "Inter", "Helvetica Neue", Arial, sans-serif`;
  ctx.fillText('Meta AI', w / 2, h / 2 + 1, w * 0.98);

  const raw = ctx.getImageData(0, 0, w, h).data;
  const alpha = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    alpha[i] = raw[i * 4] / 255.0;
  }

  const grad = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      const gx = alpha[idx + 1] - alpha[idx - 1];
      const gy = alpha[idx + w] - alpha[idx - w];
      grad[idx] = Math.hypot(gx, gy);
    }
  }

  const tpl = { width: w, height: h, alpha, grad };
  wordmarkCache.set(key, tpl);
  return tpl;
}

/**
 * Evaluates fused white-luminance NCC + gradient NCC between a candidate ROI
 * and the cached "Meta AI" wordmark template.
 */
function scoreWordmarkAt(
  data: Uint8ClampedArray,
  imgW: number,
  imgH: number,
  roiX: number,
  roiY: number,
  tpl: WordmarkTemplate
): number {
  const { width: tw, height: th, alpha, grad } = tpl;
  if (roiX < 0 || roiY < 0 || roiX + tw > imgW || roiY + th > imgH) return 0;

  let sumL = 0;
  let sumA = 0;
  let sumL2 = 0;
  let sumA2 = 0;
  let sumLA = 0;
  let sumG = 0;
  let sumGA = 0;
  let sumG2 = 0;
  let sumGA2 = 0;
  let sumGGA = 0;
  let n = 0;
  let nG = 0;

  const step = tw * th > 4500 ? 2 : 1;
  const hpRad = Math.max(4, Math.round(th * 0.22));

  for (let y = 0; y < th; y += step) {
    const gy = roiY + y;
    const gRow = gy * imgW;
    const tRow = y * tw;
    const yUp = Math.max(0, gy - hpRad) * imgW;
    const yDn = Math.min(imgH - 1, gy + hpRad) * imgW;
    for (let x = 0; x < tw; x += step) {
      const gx = roiX + x;
      const idx = (gRow + gx) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];

      // High-pass white-lift: subtracts local background at +/-hpRad so dark-to-bright
      // step edges (e.g. dark door next to bright beige dress) never drown out thin white text!
      const xLt = Math.max(0, gx - hpRad);
      const xRt = Math.min(imgW - 1, gx + hpRad);
      const iL = (gRow + xLt) * 4;
      const iR = (gRow + xRt) * 4;
      const iU = (yUp + gx) * 4;
      const iD = (yDn + gx) * 4;
      const bgLum =
        0.25 *
        (0.299 * (data[iL] + data[iR] + data[iU] + data[iD]) +
          0.587 * (data[iL + 1] + data[iR + 1] + data[iU + 1] + data[iD + 1]) +
          0.114 * (data[iL + 2] + data[iR + 2] + data[iU + 2] + data[iD + 2]));
      const hp = Math.max(0, lum - bgLum);
      const a = alpha[tRow + x];

      sumL += hp;
      sumA += a;
      sumL2 += hp * hp;
      sumA2 += a * a;
      sumLA += hp * a;
      n++;

      if (x > 0 && x < tw - 1 && y > 0 && y < th - 1 && gx > 0 && gx < imgW - 1 && gy > 0 && gy < imgH - 1) {
        const lL = 0.299 * data[idx - 4] + 0.587 * data[idx - 3] + 0.114 * data[idx - 2];
        const lR = 0.299 * data[idx + 4] + 0.587 * data[idx + 5] + 0.114 * data[idx + 6];
        const iU = idx - imgW * 4;
        const iD = idx + imgW * 4;
        const lU = 0.299 * data[iU] + 0.587 * data[iU + 1] + 0.114 * data[iU + 2];
        const lD = 0.299 * data[iD] + 0.587 * data[iD + 1] + 0.114 * data[iD + 2];
        const ig = Math.hypot(lR - lL, lD - lU);
        const ag = grad[tRow + x];

        sumG += ig;
        sumGA += ag;
        sumG2 += ig * ig;
        sumGA2 += ag * ag;
        sumGGA += ig * ag;
        nG++;
      }
    }
  }

  if (n < 16) return 0;
  const meanL = sumL / n;
  const meanA = sumA / n;
  const varL = Math.max(0, sumL2 / n - meanL * meanL);
  const varA = Math.max(0, sumA2 / n - meanA * meanA);
  if (varL < 4 || varA < 0.0005) return 0;

  // White watermark must have positive correlation with luminance
  const nccLum = Math.max(0, (sumLA / n - meanL * meanA) / Math.sqrt(varL * varA));

  let nccGrad = 0;
  if (nG > 16) {
    const meanG = sumG / nG;
    const meanGA = sumGA / nG;
    const varG = Math.max(0, sumG2 / nG - meanG * meanG);
    const varGA = Math.max(0, sumGA2 / nG - meanGA * meanGA);
    if (varG > 4 && varGA > 0.0005) {
      nccGrad = Math.max(0, (sumGGA / nG - meanG * meanGA) / Math.sqrt(varG * varGA));
    }
  }

  // Require positive luminance correlation so random dark/bright textures don't spoof the logo
  if (nccLum < 0.08) return 0;
  return Math.min(1, nccLum * 0.62 + nccGrad * 0.38);
}

/**
 * Scores a Meta AI slot (checking small coarse offsets to handle slight crop/margin variance).
 * The "Meta AI" text occupies the right ~68% of the full video logo box (left ~25% is the rotating icon).
 */
export function scoreMetaAiSlot(
  imageData: ImageData,
  roi: RectROI,
  searchRadius = 8
): { score: number; bestRoi: RectROI } {
  const { width: imgW, height: imgH, data } = imageData;
  const textOffX = Math.round(roi.width * 0.28);
  const textOffY = Math.round(roi.height * 0.2);
  const textW = Math.max(24, Math.round(roi.width * 0.68));
  const textH = Math.max(10, Math.round(roi.height * 0.6));
  const tpl = getWordmarkTemplate(textW, textH);

  let bestScore = 0;
  let bestDx = 0;
  let bestDy = 0;
  const step = searchRadius >= 8 ? 4 : 2;

  for (let dy = -searchRadius; dy <= searchRadius; dy += step) {
    for (let dx = -searchRadius; dx <= searchRadius; dx += step) {
      const s = scoreWordmarkAt(
        data,
        imgW,
        imgH,
        roi.x + textOffX + dx,
        roi.y + textOffY + dy,
        tpl
      );
      if (s > bestScore) {
        bestScore = s;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  return {
    score: bestScore,
    bestRoi: clampRoi({ ...roi, x: roi.x + bestDx, y: roi.y + bestDy }, imgW, imgH),
  };
}

/**
 * Automatically scans the canonical Meta AI watermark slots (both 25%/75% jumping video slots
 * and classic bottom corners) and returns the highest-confidence bounding box + preset.
 */
export function detectMetaAiWatermark(
  imageData: ImageData,
  preferVideoSlots = false
): MetaAiDetection {
  const { width, height } = imageData;

  const candidates: Array<{ key: MetaAiPresetKey; label: string; prior: number }> = [
    { key: 'ur-25', label: 'Meta AI · Trên-Phải (25%)', prior: preferVideoSlots ? 1.08 : 1.0 },
    { key: 'll-75', label: 'Meta AI · Dưới-Trái (75%)', prior: preferVideoSlots ? 1.08 : 1.0 },
    { key: 'ul-25', label: 'Meta AI · Trên-Trái (25%)', prior: preferVideoSlots ? 1.02 : 0.94 },
    { key: 'lr-75', label: 'Meta AI · Dưới-Phải (75%)', prior: preferVideoSlots ? 1.02 : 0.94 },
    { key: 'bl-imagined', label: 'Meta AI · Góc Dưới-Trái', prior: preferVideoSlots ? 0.85 : 1.04 },
    { key: 'br-meta', label: 'Meta AI · Góc Dưới-Phải', prior: preferVideoSlots ? 0.85 : 1.02 },
  ];

  const defaultKey: MetaAiPresetKey = preferVideoSlots ? 'ur-25' : 'bl-imagined';
  let best: MetaAiDetection = {
    matchFound: false,
    score: 0,
    presetKey: defaultKey,
    label: preferVideoSlots ? 'Meta AI · Trên-Phải (25%)' : 'Meta AI · Góc Dưới-Trái',
    roi: getMetaAiPresetRoi(defaultKey, width, height),
  };

  for (const cand of candidates) {
    const baseRoi = getMetaAiPresetRoi(cand.key, width, height);
    const { score, bestRoi } = scoreMetaAiSlot(imageData, baseRoi, 8);
    const weighted = Math.min(1, score * cand.prior);
    if (weighted > best.score) {
      best = {
        matchFound: score >= 0.16,
        score: weighted,
        presetKey: cand.key,
        label: cand.label,
        roi: bestRoi,
      };
    }
  }

  return best;
}

/**
 * Builds a binary mask (0 or 1) of size (roi.width * roi.height) for the Meta AI watermark.
 *
 * - 'smart-mask': Local adaptive white top-hat segmentation (compares each pixel against
 *   its local neighborhood median luminance & saturation outside the stroke width).
 *   Works seamlessly even when the watermark crosses sharp dark-to-bright boundaries
 *   (e.g. dark door to bright dress/wall) and catches EVERY rotating petal of the 8-dot icon!
 * - 'full-box': Rounded rectangle covering the entire ROI (best for frosted translucent pills).
 */
export function buildMetaAiMask(
  imageData: ImageData,
  roi: RectROI,
  options: {
    maskMode: MetaAiMaskMode;
    sensitivity: number;
    dilateRadius: number;
  }
): Uint8Array {
  const { width: imgW, height: imgH, data } = imageData;
  const { x: rx, y: ry, width: rw, height: rh } = roi;
  const mask = new Uint8Array(rw * rh);

  if (options.maskMode === 'full-box') {
    const cornerR = Math.max(4, Math.min(14, Math.round(Math.min(rw, rh) * 0.28)));
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const dx = x < cornerR ? cornerR - x : x >= rw - cornerR ? x - (rw - 1 - cornerR) : 0;
        const dy = y < cornerR ? cornerR - y : y >= rh - cornerR ? y - (rh - 1 - cornerR) : 0;
        if (dx * dx + dy * dy <= cornerR * cornerR) {
          mask[y * rw + x] = 1;
        }
      }
    }
    return mask;
  }

  const sens = Math.max(0.15, Math.min(0.9, options.sensitivity));
  // Higher sensitivity -> lower luminance lift threshold
  const liftFactor = Math.max(0.14, 0.48 - sens * 0.36);
  const minLift = Math.max(7, Math.round(24 - sens * 18));

  // Scale sampling radius with ROI height (strokes are ~3-4px on 40px-tall logo; petals ~7px)
  const scale = Math.max(0.6, rh / 40);
  const rText = Math.max(4, Math.min(12, Math.round(6 * scale)));
  const rIcon = Math.max(5, Math.min(15, Math.round(8 * scale)));

  const rawMask = new Uint8Array(rw * rh);
  const vals = new Float32Array(16);
  const sats = new Float32Array(16);
  const offsets: Array<[number, number]> = [
    [-1, -1],
    [-0.5, -1],
    [0, -1],
    [0.5, -1],
    [1, -1],
    [-1, -0.5],
    [1, -0.5],
    [-1, 0],
    [1, 0],
    [-1, 0.5],
    [1, 0.5],
    [-1, 1],
    [-0.5, 1],
    [0, 1],
    [0.5, 1],
    [1, 1],
  ];

  let hitCount = 0;
  const isHorizontalVideoLogo = rw > rh * 2.5;
  const yMinBand = isHorizontalVideoLogo ? Math.floor(rh * 0.06) : 0;
  const yMaxBand = isHorizontalVideoLogo ? Math.ceil(rh * 0.94) : rh;
  const gapStart = isHorizontalVideoLogo ? rw * 0.245 : -1;
  const gapEnd = isHorizontalVideoLogo ? rw * 0.28 : -1;

  for (let y = yMinBand; y < yMaxBand; y++) {
    const gy = ry + y;
    const gRow = gy * imgW;
    const mRow = y * rw;
    for (let x = 0; x < rw; x++) {
      if (isHorizontalVideoLogo && x > gapStart && x < gapEnd) continue;
      const gx = rx + x;
      const idx = (gRow + gx) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

      // Left ~27% holds the rotating 8-petal icon (slightly wider petals); right ~73% is thin text
      const rad = x < rw * 0.27 ? rIcon : rText;
      let cnt = 0;
      for (let k = 0; k < offsets.length; k++) {
        const nx = gx + Math.round(offsets[k][0] * rad);
        const ny = gy + Math.round(offsets[k][1] * rad);
        if (nx < 0 || ny < 0 || nx >= imgW || ny >= imgH) continue;
        const nIdx = (ny * imgW + nx) * 4;
        const nr = data[nIdx];
        const ng = data[nIdx + 1];
        const nb = data[nIdx + 2];
        vals[cnt] = 0.299 * nr + 0.587 * ng + 0.114 * nb;
        const nMax = Math.max(nr, ng, nb);
        const nMin = Math.min(nr, ng, nb);
        sats[cnt] = nMax > 0 ? (nMax - nMin) / nMax : 0;
        cnt++;
      }

      if (cnt === 0) continue;

      // Fast partial sort for local background median (immune to 1-sided dark/bright step edges!)
      for (let a = 1; a < cnt; a++) {
        const keyV = vals[a];
        let p = a - 1;
        while (p >= 0 && vals[p] > keyV) {
          vals[p + 1] = vals[p];
          p--;
        }
        vals[p + 1] = keyV;
      }
      for (let a = 1; a < cnt; a++) {
        const keyS = sats[a];
        let p = a - 1;
        while (p >= 0 && sats[p] > keyS) {
          sats[p + 1] = sats[p];
          p--;
        }
        sats[p + 1] = keyS;
      }

      // Use 45th percentile for luminance (strictly background even when 25% of neighbors hit other letters)
      const bgLum = vals[Math.floor(cnt * 0.45)];
      const bgSat = sats[Math.floor(cnt * 0.65)];

      // White alpha compositing always lifts luminance toward 255 and lowers saturation.
      // Tighten saturation check so colorful bright LED strips/edges aren't falsely masked.
      const actualLift = lum - bgLum;
      const expectedLift = 0.52 * (255 - bgLum);
      const satDrop = bgSat - sat;

      if (actualLift > Math.max(minLift, expectedLift * liftFactor) && (sat < 0.28 || satDrop > 0.08)) {
        rawMask[mRow + x] = 1;
        hitCount++;
      }
    }
  }

  // Morphological dilation to cover faint anti-aliased fringes around strokes & petals
  const dRad = Math.max(0, Math.min(4, Math.round(options.dilateRadius)));
  if (dRad === 0 || hitCount === 0) return rawMask;

  for (let y = 0; y < rh; y++) {
    const mRow = y * rw;
    const yMin = Math.max(0, y - dRad);
    const yMax = Math.min(rh - 1, y + dRad);
    for (let x = 0; x < rw; x++) {
      if (rawMask[mRow + x] === 1) {
        mask[mRow + x] = 1;
        continue;
      }
      const xMin = Math.max(0, x - dRad);
      const xMax = Math.min(rw - 1, x + dRad);
      let found = false;
      for (let ky = yMin; ky <= yMax && !found; ky++) {
        const kRow = ky * rw;
        for (let kx = xMin; kx <= xMax; kx++) {
          if ((kx - x) * (kx - x) + (ky - y) * (ky - y) <= dRad * dRad && rawMask[kRow + kx] === 1) {
            found = true;
            break;
          }
        }
      }
      if (found) mask[mRow + x] = 1;
    }
  }

  return mask;
}

/**
 * Removes the Meta AI watermark from a cropped ROI patch inside a full ImageData in-place.
 */
export function removeMetaAiWatermark(
  imageData: ImageData,
  settings: MetaAiSettings,
  overrideRoi?: RectROI
): { roi: RectROI; paddedRoi: RectROI; mask: Uint8Array } {
  const roi = clampRoi(overrideRoi ?? settings.roi, imageData.width, imageData.height);
  const mask = buildMetaAiMask(imageData, roi, {
    maskMode: settings.maskMode,
    sensitivity: settings.sensitivity,
    dilateRadius: settings.dilateRadius,
  });

  inpaintMaskRegion(imageData, roi, mask, {
    textureRefine: settings.textureRefine,
    featherRadius: settings.featherRadius,
  });

  return {
    roi,
    paddedRoi: getMetaAiPaddedRoi(imageData.width, imageData.height, roi),
    mask,
  };
}
