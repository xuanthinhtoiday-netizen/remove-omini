import type { RectROI } from '../types';
import { inpaintMaskRegion } from './inpaintEngine';

export type MetaAiPresetKey =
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
  hasMetaChroma: boolean;
}

export interface MetaAiSettings {
  presetKey: MetaAiPresetKey;
  roi: RectROI;
  maskMode: MetaAiMaskMode;
  /** Adaptive stroke mask sensitivity (0.15 - 0.90, default 0.45) */
  sensitivity: number;
  /** Morphological dilation radius around detected strokes (1 - 4, default 2) */
  dilateRadius: number;
  /** Edge feather radius (0 - 6, default 2) */
  featherRadius: number;
  /** Exemplar patch texture synthesis enabled */
  textureRefine: boolean;
}

export const META_AI_PRESETS: Array<{
  key: MetaAiPresetKey;
  name: string;
  shortDesc: string;
}> = [
  {
    key: 'bl-imagined',
    name: 'Dưới-Trái · Imagined',
    shortDesc: 'Chữ "Imagined with AI"',
  },
  {
    key: 'bl-meta',
    name: 'Dưới-Trái · Meta AI',
    shortDesc: 'Logo + chữ "Meta AI"',
  },
  {
    key: 'br-meta',
    name: 'Dưới-Phải · Meta AI',
    shortDesc: 'Reels / Video / Web',
  },
  {
    key: 'bl-circle',
    name: 'Dưới-Trái · Vòng tròn',
    shortDesc: 'Biểu tượng tròn gọn',
  },
];

export function clampRoi(roi: RectROI, width: number, height: number): RectROI {
  const rw = Math.max(16, Math.min(width, Math.round(roi.width)));
  const rh = Math.max(12, Math.min(height, Math.round(roi.height)));
  const rx = Math.max(0, Math.min(width - rw, Math.round(roi.x)));
  const ry = Math.max(0, Math.min(height - rh, Math.round(roi.y)));
  return { x: rx, y: ry, width: rw, height: rh };
}

/**
 * Computes canonical Meta AI watermark bounding boxes scaled proportionally
 * to the image/video resolution.
 */
export function getMetaAiPresetRoi(
  presetKey: MetaAiPresetKey,
  width: number,
  height: number
): RectROI {
  const minDim = Math.min(width, height);
  const marginX = Math.max(8, Math.round(width * 0.02));
  const marginY = Math.max(8, Math.round(height * 0.022));

  switch (presetKey) {
    case 'bl-imagined': {
      const rw = Math.round(Math.max(minDim * 0.22, width * 0.17));
      const rh = Math.round(Math.max(24, minDim * 0.058));
      return clampRoi({ x: marginX, y: height - marginY - rh, width: rw, height: rh }, width, height);
    }
    case 'bl-meta': {
      const rw = Math.round(Math.max(minDim * 0.165, width * 0.125));
      const rh = Math.round(Math.max(24, minDim * 0.062));
      return clampRoi({ x: marginX, y: height - marginY - rh, width: rw, height: rh }, width, height);
    }
    case 'br-meta': {
      const rw = Math.round(Math.max(minDim * 0.18, width * 0.14));
      const rh = Math.round(Math.max(24, minDim * 0.062));
      return clampRoi(
        { x: width - marginX - rw, y: height - marginY - rh, width: rw, height: rh },
        width,
        height
      );
    }
    case 'bl-circle': {
      const s = Math.round(Math.max(36, minDim * 0.105));
      return clampRoi({ x: marginX, y: height - marginY - s, width: s, height: s }, width, height);
    }
  }
}

export function getMetaAiPaddedRoi(width: number, height: number, roi: RectROI): RectROI {
  const padX = Math.max(16, Math.round(roi.width * 0.22));
  const padY = Math.max(16, Math.round(roi.height * 0.6));
  const x0 = Math.max(0, roi.x - padX);
  const y0 = Math.max(0, roi.y - padY);
  const x1 = Math.min(width, roi.x + roi.width + padX);
  const y1 = Math.min(height, roi.y + roi.height + padY);
  return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

function getBorderStats(
  data: Uint8ClampedArray,
  imgW: number,
  imgH: number,
  roi: RectROI
): { meanR: number; meanG: number; meanB: number; meanLum: number; stdLum: number } {
  const ring = Math.max(4, Math.min(10, Math.round(Math.min(roi.width, roi.height) * 0.2)));
  const x0 = Math.max(0, roi.x - ring);
  const y0 = Math.max(0, roi.y - ring);
  const x1 = Math.min(imgW - 1, roi.x + roi.width + ring);
  const y1 = Math.min(imgH - 1, roi.y + roi.height + ring);

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumL = 0;
  let sumL2 = 0;
  let count = 0;

  for (let y = y0; y <= y1; y += 2) {
    const insideY = y >= roi.y && y < roi.y + roi.height;
    for (let x = x0; x <= x1; x += 2) {
      if (insideY && x >= roi.x && x < roi.x + roi.width) continue;
      const idx = (y * imgW + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      sumR += r;
      sumG += g;
      sumB += b;
      sumL += lum;
      sumL2 += lum * lum;
      count++;
    }
  }

  if (count === 0) {
    return { meanR: 128, meanG: 128, meanB: 128, meanLum: 128, stdLum: 20 };
  }

  const meanL = sumL / count;
  const varL = Math.max(0, sumL2 / count - meanL * meanL);
  return {
    meanR: sumR / count,
    meanG: sumG / count,
    meanB: sumB / count,
    meanLum: meanL,
    stdLum: Math.sqrt(varL),
  };
}

/**
 * Checks whether an RGB pixel matches the signature Meta AI ring gradient
 * (vibrant cyan #00C6FF -> Meta blue #0064E0 -> violet #A033FF).
 */
function isMetaRingChroma(r: number, g: number, b: number): boolean {
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
  if (sat < 0.32 || b < 110) return false;
  // Blue / cyan dominant or blue-violet (magenta-blue)
  return b >= r * 0.92 && (b > g * 1.05 || (g > r * 1.15 && b > 140));
}

interface CandidateScore {
  score: number;
  hasMetaChroma: boolean;
}

function scoreMetaAiCandidate(
  imageData: ImageData,
  roi: RectROI
): CandidateScore {
  const { width: imgW, height: imgH, data } = imageData;
  const border = getBorderStats(data, imgW, imgH, roi);

  let brightHits = 0;
  let edgeHits = 0;
  let chromaHits = 0;
  let total = 0;

  const step = roi.width * roi.height > 12000 ? 2 : 1;
  const lumThresh = Math.max(22, Math.min(68, border.stdLum * 1.35 + 18));

  for (let y = roi.y + 1; y < roi.y + roi.height - 1; y += step) {
    const rowOff = y * imgW;
    for (let x = roi.x + 1; x < roi.x + roi.width - 1; x += step) {
      const idx = (rowOff + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      // Local contrast vs outer border
      const diffL = Math.abs(lum - border.meanLum);
      const isNeutralLight = lum > 175 && Math.max(r, g, b) - Math.min(r, g, b) < 42;
      if (diffL > lumThresh || (isNeutralLight && lum - border.meanLum > 16)) {
        brightHits++;
      }

      // Sobel-like gradient magnitude (crisp text strokes)
      const iL = idx - 4;
      const iR = idx + 4;
      const iU = idx - imgW * 4;
      const iD = idx + imgW * 4;
      const lL = 0.299 * data[iL] + 0.587 * data[iL + 1] + 0.114 * data[iL + 2];
      const lR = 0.299 * data[iR] + 0.587 * data[iR + 1] + 0.114 * data[iR + 2];
      const lU = 0.299 * data[iU] + 0.587 * data[iU + 1] + 0.114 * data[iU + 2];
      const lD = 0.299 * data[iD] + 0.587 * data[iD + 1] + 0.114 * data[iD + 2];
      const grad = Math.abs(lR - lL) + Math.abs(lD - lU);
      if (grad > 38) {
        edgeHits++;
      }

      if (isMetaRingChroma(r, g, b)) {
        chromaHits++;
      }

      total++;
    }
  }

  if (total === 0) return { score: 0, hasMetaChroma: false };

  const brightRatio = brightHits / total;
  const edgeRatio = edgeHits / total;
  const chromaRatio = chromaHits / total;

  // Text/logo watermarks typically occupy ~4%–42% of the ROI area (neither blank nor solid)
  const densityFit =
    brightRatio >= 0.03 && brightRatio <= 0.55
      ? 1 - Math.abs(brightRatio - 0.18) / 0.42
      : 0.15;

  const edgeFit =
    edgeRatio >= 0.025 && edgeRatio <= 0.5
      ? 1 - Math.abs(edgeRatio - 0.16) / 0.38
      : 0.15;

  // Reward clean border around the watermark (lower border variance relative to interior edges)
  const borderCalmness = Math.max(0.2, 1 - border.stdLum / 95);

  const hasMetaChroma = chromaRatio >= 0.006 && chromaRatio <= 0.4;
  const chromaBonus = hasMetaChroma ? 0.28 : 0;

  // Penalize nearly empty/flat corners
  const activityGate = Math.min(1, edgeRatio / 0.035);

  const rawScore =
    (0.42 * densityFit + 0.38 * edgeFit + 0.2 * borderCalmness) * activityGate + chromaBonus;

  return {
    score: Math.max(0, Math.min(1, rawScore)),
    hasMetaChroma,
  };
}

/**
 * Automatically scans the canonical Meta AI watermark zones (bottom-left and bottom-right)
 * and returns the highest-confidence bounding box + preset.
 */
export function detectMetaAiWatermark(imageData: ImageData): MetaAiDetection {
  const { width, height } = imageData;

  const candidates: Array<{ key: MetaAiPresetKey; label: string; prior: number }> = [
    { key: 'bl-imagined', label: 'Meta AI · "Imagined with AI" (Dưới-Trái)', prior: 1.06 },
    { key: 'bl-meta', label: 'Meta AI · Badge (Dưới-Trái)', prior: 1.04 },
    { key: 'br-meta', label: 'Meta AI · Video / Reels (Dưới-Phải)', prior: 1.0 },
    { key: 'bl-circle', label: 'Meta AI · Vòng tròn (Dưới-Trái)', prior: 0.96 },
  ];

  let best: MetaAiDetection = {
    matchFound: false,
    score: 0,
    presetKey: 'bl-imagined',
    label: 'Meta AI · Mặc định (Dưới-Trái)',
    roi: getMetaAiPresetRoi('bl-imagined', width, height),
    hasMetaChroma: false,
  };

  for (const cand of candidates) {
    const baseRoi = getMetaAiPresetRoi(cand.key, width, height);
    const { score, hasMetaChroma } = scoreMetaAiCandidate(imageData, baseRoi);
    const weighted = Math.min(1, score * cand.prior);
    if (weighted > best.score) {
      best = {
        matchFound: weighted >= 0.34,
        score: weighted,
        presetKey: cand.key,
        label: cand.label,
        roi: baseRoi,
        hasMetaChroma,
      };
    }
  }

  return best;
}

/**
 * Builds a binary mask (0 or 1) of size (roi.width * roi.height) for the Meta AI watermark.
 * - 'smart-mask': segments only the glyphs, ring icon, drop shadow, and pill fringe so
 *   clean background pixels between letters are preserved for crisp inpainting.
 * - 'full-box': rounded rectangle covering the entire ROI (best for frosted translucent pills).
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

  // Smart adaptive stroke segmentation using border statistics + local high-pass gradient
  const border = getBorderStats(data, imgW, imgH, roi);
  const sens = Math.max(0.15, Math.min(0.9, options.sensitivity));
  // Higher sensitivity -> lower threshold
  const lumDeltaThresh = Math.max(10, (1 - sens) * 58 + border.stdLum * 0.35);
  const gradThresh = Math.max(14, (1 - sens) * 62);
  const colorDistThresh = Math.max(18, (1 - sens) * 78);

  const rawMask = new Uint8Array(rw * rh);
  let hitCount = 0;

  for (let y = 0; y < rh; y++) {
    const gy = ry + y;
    const gRow = gy * imgW;
    const mRow = y * rw;
    for (let x = 0; x < rw; x++) {
      const gx = rx + x;
      const idx = (gRow + gx) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      const diffLum = Math.abs(lum - border.meanLum);
      const colorDist =
        Math.abs(r - border.meanR) + Math.abs(g - border.meanG) + Math.abs(b - border.meanB);

      let grad = 0;
      if (gx > 0 && gx < imgW - 1 && gy > 0 && gy < imgH - 1) {
        const iL = idx - 4;
        const iR = idx + 4;
        const iU = idx - imgW * 4;
        const iD = idx + imgW * 4;
        const lL = 0.299 * data[iL] + 0.587 * data[iL + 1] + 0.114 * data[iL + 2];
        const lR = 0.299 * data[iR] + 0.587 * data[iR + 1] + 0.114 * data[iR + 2];
        const lU = 0.299 * data[iU] + 0.587 * data[iU + 1] + 0.114 * data[iU + 2];
        const lD = 0.299 * data[iD] + 0.587 * data[iD + 1] + 0.114 * data[iD + 2];
        grad = Math.abs(lR - lL) + Math.abs(lD - lU);
      }

      const isBrightWhite = lum > 188 && Math.max(r, g, b) - Math.min(r, g, b) < 38 && lum > border.meanLum + 10;
      const isMetaBlue = isMetaRingChroma(r, g, b) && colorDist > 26;

      if (
        isBrightWhite ||
        isMetaBlue ||
        diffLum > lumDeltaThresh ||
        grad > gradThresh ||
        colorDist > colorDistThresh
      ) {
        rawMask[mRow + x] = 1;
        hitCount++;
      }
    }
  }

  // Fallback to rounded full-box if smart-mask matched almost nothing (e.g. faint watermark on bright bg)
  if (hitCount < rw * rh * 0.01) {
    return buildMetaAiMask(imageData, roi, { ...options, maskMode: 'full-box' });
  }

  // Morphological dilation to cover anti-aliased fringes & soft drop-shadows
  const dRad = Math.max(0, Math.min(4, Math.round(options.dilateRadius)));
  if (dRad === 0) return rawMask;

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
 * Removes the Meta AI watermark from an ImageData in-place and returns the applied mask & padded ROI.
 */
export function removeMetaAiWatermark(
  imageData: ImageData,
  settings: MetaAiSettings,
  precomputedMask?: Uint8Array
): { roi: RectROI; paddedRoi: RectROI; mask: Uint8Array } {
  const roi = clampRoi(settings.roi, imageData.width, imageData.height);
  const mask =
    precomputedMask ??
    buildMetaAiMask(imageData, roi, {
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
