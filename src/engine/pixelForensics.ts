import { generateAuthenticSample } from './sampleGenerator';

export interface PixelForensicsReport {
  highPassMapUrl: string;
  lsbPlaneUrl: string;
  lsbEntropy: number; // 0..1
  midFreqEnergyRatio: number; // 0..1
  rgbNoiseCorrelation: number; // -1..1
  residualStdDev: number;
  heuristicScore: number; // 0..100
  observations: string[];
}

/**
 * Computes real client-side pixel forensic visualizations & statistical metrics:
 * - 2D Laplacian High-Pass Noise Residual Heatmap
 * - RGB Least Significant Bit (LSB) Bit-Plane Visualization
 * - 8x8 Block DCT Mid-Frequency Energy Ratio (band where frequency watermarks reside)
 * - Cross-Channel Residual Noise Correlation (R-G-B coupling)
 * - LSB Shannon Entropy
 *
 * Note: True Google DeepMind SynthID uses a proprietary cryptographic key and can
 * only be cryptographically verified by Google's official SynthID Detector. These
 * metrics provide transparent forensic signal inspection alongside deterministic
 * C2PA / IPTC / XMP / Visible Sparkle scanning.
 */
export function analyzePixelForensics(imageData: ImageData): PixelForensicsReport {
  const { width, height, data } = imageData;

  // Downscale analysis canvas if huge so UI stays silky smooth (<120ms)
  const maxSide = 640;
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const aw = Math.max(32, Math.round(width * scale));
  const ah = Math.max(32, Math.round(height * scale));

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = width;
  srcCanvas.height = height;
  srcCanvas.getContext('2d')!.putImageData(imageData, 0, 0);

  const workCanvas = document.createElement('canvas');
  workCanvas.width = aw;
  workCanvas.height = ah;
  const wCtx = workCanvas.getContext('2d', { willReadFrequently: true })!;
  wCtx.drawImage(srcCanvas, 0, 0, aw, ah);
  const wData = wCtx.getImageData(0, 0, aw, ah).data;

  // 1. High-Pass Laplacian Residual Map + RGB Cross-Channel Noise Correlation
  const hpCanvas = document.createElement('canvas');
  hpCanvas.width = aw;
  hpCanvas.height = ah;
  const hpCtx = hpCanvas.getContext('2d')!;
  const hpImg = hpCtx.createImageData(aw, ah);
  const hpOut = hpImg.data;

  let sumResR = 0,
    sumResG = 0,
    sumResR2 = 0,
    sumResG2 = 0,
    sumResRG = 0;
  let sumResLum2 = 0;
  let countRes = 0;

  for (let y = 1; y < ah - 1; y++) {
    for (let x = 1; x < aw - 1; x++) {
      const idx = (y * aw + x) * 4;
      const idxL = idx - 4;
      const idxR = idx + 4;
      const idxU = idx - aw * 4;
      const idxD = idx + aw * 4;

      const rRes = 4 * wData[idx] - wData[idxL] - wData[idxR] - wData[idxU] - wData[idxD];
      const gRes =
        4 * wData[idx + 1] - wData[idxL + 1] - wData[idxR + 1] - wData[idxU + 1] - wData[idxD + 1];
      const bRes =
        4 * wData[idx + 2] - wData[idxL + 2] - wData[idxR + 2] - wData[idxU + 2] - wData[idxD + 2];

      const mag = Math.min(255, Math.round((Math.abs(rRes) + Math.abs(gRes) + Math.abs(bRes)) * 1.45));

      // Cyber forensic palette: dark obsidian -> cyan -> violet -> bright white-magenta
      if (mag < 70) {
        hpOut[idx] = Math.round(mag * 0.25);
        hpOut[idx + 1] = Math.round(mag * 1.4);
        hpOut[idx + 2] = Math.round(28 + mag * 2.4);
      } else if (mag < 160) {
        const t = (mag - 70) / 90;
        hpOut[idx] = Math.round(18 + t * 185);
        hpOut[idx + 1] = Math.round(98 + t * 110);
        hpOut[idx + 2] = 245;
      } else {
        const t = (mag - 160) / 95;
        hpOut[idx] = Math.round(203 + t * 52);
        hpOut[idx + 1] = Math.round(208 - t * 85);
        hpOut[idx + 2] = Math.round(245 - t * 35);
      }
      hpOut[idx + 3] = 255;

      // Sample mild-gradient areas for clean noise correlation (avoid strong edges)
      if (Math.abs(rRes) < 48 && Math.abs(gRes) < 48) {
        sumResR += rRes;
        sumResG += gRes;
        sumResR2 += rRes * rRes;
        sumResG2 += gRes * gRes;
        sumResRG += rRes * gRes;
        const lRes = 0.299 * rRes + 0.587 * gRes + 0.114 * bRes;
        sumResLum2 += lRes * lRes;
        countRes++;
      }
    }
  }
  hpCtx.putImageData(hpImg, 0, 0);

  let rgbNoiseCorrelation = 0;
  let residualStdDev = 0;
  if (countRes > 50) {
    const mR = sumResR / countRes;
    const mG = sumResG / countRes;
    const vR = Math.max(0, sumResR2 / countRes - mR * mR);
    const vG = Math.max(0, sumResG2 / countRes - mG * mG);
    if (vR > 0.01 && vG > 0.01) {
      rgbNoiseCorrelation = (sumResRG / countRes - mR * mG) / Math.sqrt(vR * vG);
    }
    residualStdDev = Math.sqrt(sumResLum2 / countRes);
  }

  // 2. LSB Bit-Plane Visualization & Shannon Entropy (computed on original full-res pixel sample!)
  const lsbCanvas = document.createElement('canvas');
  lsbCanvas.width = aw;
  lsbCanvas.height = ah;
  const lsbCtx = lsbCanvas.getContext('2d')!;
  const lsbImg = lsbCtx.createImageData(aw, ah);
  const lsbOut = lsbImg.data;

  // Map original pixels directly onto LSB preview without bilinear blur
  for (let y = 0; y < ah; y++) {
    const sy = Math.min(height - 1, Math.floor((y / ah) * height));
    for (let x = 0; x < aw; x++) {
      const sx = Math.min(width - 1, Math.floor((x / aw) * width));
      const sIdx = (sy * width + sx) * 4;
      const dIdx = (y * aw + x) * 4;
      lsbOut[dIdx] = (data[sIdx] & 1) * 255;
      lsbOut[dIdx + 1] = (data[sIdx + 1] & 1) * 255;
      lsbOut[dIdx + 2] = (data[sIdx + 2] & 1) * 255;
      lsbOut[dIdx + 3] = 255;
    }
  }
  lsbCtx.putImageData(lsbImg, 0, 0);

  // Measure LSB entropy across sampled original pixels
  let ones = 0;
  let totalBits = 0;
  const stride = Math.max(4, Math.floor(data.length / 40000) * 4);
  for (let i = 0; i < data.length; i += stride) {
    ones += (data[i] & 1) + (data[i + 1] & 1) + (data[i + 2] & 1);
    totalBits += 3;
  }
  const p1 = totalBits > 0 ? ones / totalBits : 0.5;
  const p0 = 1 - p1;
  const lsbEntropy =
    p1 > 0 && p0 > 0 ? -(p1 * Math.log2(p1) + p0 * Math.log2(p0)) : 0;

  // 3. 8x8 Block DCT Mid-Frequency Energy Ratio (spectral domain check)
  const cosTable: number[][] = [];
  for (let u = 0; u < 8; u++) {
    cosTable[u] = [];
    for (let x = 0; x < 8; x++) {
      cosTable[u][x] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }

  let midEnergy = 0;
  let totalAcEnergy = 0;
  const blockStep = Math.max(8, Math.floor(Math.min(aw, ah) / 16));

  for (let by = 0; by + 8 <= ah; by += blockStep) {
    for (let bx = 0; bx + 8 <= aw; bx += blockStep) {
      // Extract 8x8 luminance block
      const block = new Float32Array(64);
      let mean = 0;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const idx = ((by + y) * aw + (bx + x)) * 4;
          const lum = 0.299 * wData[idx] + 0.587 * wData[idx + 1] + 0.114 * wData[idx + 2];
          block[y * 8 + x] = lum;
          mean += lum;
        }
      }
      mean /= 64;
      for (let i = 0; i < 64; i++) block[i] -= mean;

      // Fast 2D separable DCT (row then col)
      const tmp = new Float32Array(64);
      for (let y = 0; y < 8; y++) {
        for (let u = 0; u < 8; u++) {
          let s = 0;
          for (let x = 0; x < 8; x++) s += block[y * 8 + x] * cosTable[u][x];
          tmp[y * 8 + u] = s * (u === 0 ? 0.35355 : 0.5);
        }
      }
      for (let u = 0; u < 8; u++) {
        for (let v = 0; v < 8; v++) {
          if (u === 0 && v === 0) continue;
          let s = 0;
          for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * cosTable[v][y];
          const coeff = s * (v === 0 ? 0.35355 : 0.5);
          const e = coeff * coeff;
          totalAcEnergy += e;
          const band = u + v;
          if (band >= 3 && band <= 7) midEnergy += e;
        }
      }
    }
  }

  const midFreqEnergyRatio = totalAcEnergy > 1e-3 ? midEnergy / totalAcEnergy : 0;

  // Build transparent forensic observations
  const observations: string[] = [];
  let score = 15;

  if (rgbNoiseCorrelation > 0.72) {
    score += 30;
    observations.push(
      `Tương quan nhiễu RGB cao (${(rgbNoiseCorrelation * 100).toFixed(1)}%) — đặc trưng thường gặp ở ảnh tổng hợp AI hoặc ảnh đã qua xử lý lọc số.`
    );
  } else if (rgbNoiseCorrelation > 0.45) {
    score += 14;
    observations.push(
      `Tương quan nhiễu RGB mức trung bình (${(rgbNoiseCorrelation * 100).toFixed(1)}%).`
    );
  } else {
    observations.push(
      `Tương quan nhiễu giữa các kênh màu thấp (${(rgbNoiseCorrelation * 100).toFixed(1)}%) — gần với đặc tính cảm biến máy ảnh tự nhiên.`
    );
  }

  if (midFreqEnergyRatio > 0.24) {
    score += 24;
    observations.push(
      `Mật độ năng lượng dải trung tần DCT đạt ${(midFreqEnergyRatio * 100).toFixed(1)}% — xuất hiện tín hiệu vi cấu trúc ở dải tần thường dùng cho watermark ẩn.`
    );
  } else {
    observations.push(
      `Phổ trung tần DCT ở mức bình thường (${(midFreqEnergyRatio * 100).toFixed(1)}%).`
    );
  }

  if (lsbEntropy > 0.996) {
    score += 12;
    observations.push(
      `Entropy mặt phẳng LSB rất cao (${lsbEntropy.toFixed(4)} bit) — độ ngẫu nhiên bit thấp bão hòa.`
    );
  } else {
    observations.push(`Entropy mặt phẳng LSB: ${lsbEntropy.toFixed(4)} bit.`);
  }

  return {
    highPassMapUrl: hpCanvas.toDataURL('image/png'),
    lsbPlaneUrl: lsbCanvas.toDataURL('image/png'),
    lsbEntropy,
    midFreqEnergyRatio,
    rgbNoiseCorrelation,
    residualStdDev,
    heuristicScore: Math.min(95, Math.max(5, Math.round(score))),
    observations,
  };
}

/**
 * Strips all EXIF, XMP, IPTC, C2PA, and PNG text metadata chunks from an image
 * by re-encoding raw pixel data onto an isolated canvas.
 */
export async function stripImageMetadata(
  file: File,
  format: 'png' | 'jpeg' | 'webp' = 'png'
): Promise<{ cleanFile: File; url: string; savedBytes: number }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('Không thể giải mã ảnh để làm sạch metadata.'));
      i.src = url;
    });

    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);

    const mime =
      format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
    const ext = format === 'jpeg' ? 'jpg' : format;
    const blob = await new Promise<Blob>((resolve) =>
      canvas.toBlob((b) => resolve(b!), mime, 0.96)
    );

    const baseName = file.name.replace(/\.[^.]+$/, '');
    const cleanFile = new File([blob], `${baseName}_nometa.${ext}`, { type: mime });
    const outUrl = URL.createObjectURL(blob);

    return {
      cleanFile,
      url: outUrl,
      savedBytes: Math.max(0, file.size - blob.size),
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ── Helper to build a realistic Google AI / C2PA / IPTC / Gemini sample PNG for testing ──

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  dv.setUint32(8 + data.length, crc, false);
  return out;
}

export async function generateForensicSampleFile(): Promise<File> {
  const sample = await generateAuthenticSample('gemini-new');
  const rawBuf = await sample.file.arrayBuffer();
  const raw = new Uint8Array(rawBuf);

  // Build real PNG iTXt (XMP with IPTC trainedAlgorithmicMedia + Made with Google AI)
  // and a real PNG caBX (C2PA Content Credentials demo marker) inserted right after IHDR!
  const encoder = new TextEncoder();
  const xmpXml = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description
      xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
      xmlns:iptcExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      photoshop:Credit="Made with Google AI"
      xmp:CreatorTool="Google Gemini / Imagen 3"
      iptcExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia" />
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

  const itxtHeader = encoder.encode('XML:com.adobe.xmp\0\0\0\0\0');
  const itxtBody = encoder.encode(xmpXml);
  const itxtData = new Uint8Array(itxtHeader.length + itxtBody.length);
  itxtData.set(itxtHeader, 0);
  itxtData.set(itxtBody, itxtHeader.length);
  const itxtChunk = makePngChunk('iTXt', itxtData);

  const cabxPayload = encoder.encode(
    'jumb c2pa claim_generator: Google_Gemini_Imagen/3.0 c2pa.actions c2pa.created trainedAlgorithmicMedia SynthID_Reference_Demo'
  );
  const cabxChunk = makePngChunk('caBX', cabxPayload);

  // PNG signature (8 bytes) + IHDR chunk (4 len + 4 type + 13 data + 4 crc = 25 bytes) = 33 bytes
  const insertPos = 33;
  const merged = new Uint8Array(raw.length + itxtChunk.length + cabxChunk.length);
  merged.set(raw.subarray(0, insertPos), 0);
  merged.set(itxtChunk, insertPos);
  merged.set(cabxChunk, insertPos + itxtChunk.length);
  merged.set(raw.subarray(insertPos), insertPos + itxtChunk.length + cabxChunk.length);

  return new File([merged], 'google_ai_synthid_c2pa_sample.png', { type: 'image/png' });
}


/**
 * Generates a realistic Meta AI sample PNG (NO visible corner logo!) embedded with
 * real Meta AI IPTC/XMP ("Made with Meta AI" / "Imagined with AI" / trainedAlgorithmicMedia)
 * and C2PA caBX Content Credentials so users can test scanning & stripping Meta AI files!
 */
export async function generateMetaAiSampleFile(): Promise<File> {
  const width = 1280;
  const height = 840;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  // Rich sunset architectural dreamscape (zero visible watermark in any corner!)
  const sky = ctx.createLinearGradient(0, 0, width, height);
  sky.addColorStop(0, '#0f172a');
  sky.addColorStop(0.45, '#3b1d5e');
  sky.addColorStop(0.75, '#be185d');
  sky.addColorStop(1, '#fb923c');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);

  const sun = ctx.createRadialGradient(width * 0.5, height * 0.52, 20, width * 0.5, height * 0.52, 290);
  sun.addColorStop(0, 'rgba(255, 237, 213, 0.95)');
  sun.addColorStop(0.45, 'rgba(251, 146, 60, 0.55)');
  sun.addColorStop(1, 'rgba(190, 24, 93, 0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, width, height);

  // Abstract desert dunes foreground
  ctx.fillStyle = '#1e1033';
  ctx.beginPath();
  ctx.moveTo(0, height);
  for (let x = 0; x <= width; x += 24) {
    ctx.lineTo(x, height * 0.68 + Math.sin(x * 0.005) * 48 + Math.cos(x * 0.011) * 20);
  }
  ctx.lineTo(width, height);
  ctx.closePath();
  ctx.fill();

  const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/png'));
  const raw = new Uint8Array(await blob.arrayBuffer());

  const encoder = new TextEncoder();
  const xmpXml = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description
      xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
      xmlns:iptcExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      photoshop:Credit="Made with Meta AI"
      xmp:CreatorTool="Meta AI · Imagine (Emu)"
      iptcExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia" />
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

  const itxtHeader = encoder.encode('XML:com.adobe.xmp\0\0\0\0\0');
  const itxtBody = encoder.encode(xmpXml);
  const itxtData = new Uint8Array(itxtHeader.length + itxtBody.length);
  itxtData.set(itxtHeader, 0);
  itxtData.set(itxtBody, itxtHeader.length);
  const itxtChunk = makePngChunk('iTXt', itxtData);

  const cabxPayload = encoder.encode(
    'jumb c2pa claim_generator: Meta_Platforms_Imagine_AI/2.0 c2pa.actions c2pa.created Imagined with AI trainedAlgorithmicMedia'
  );
  const cabxChunk = makePngChunk('caBX', cabxPayload);

  const insertPos = 33;
  const merged = new Uint8Array(raw.length + itxtChunk.length + cabxChunk.length);
  merged.set(raw.subarray(0, insertPos), 0);
  merged.set(itxtChunk, insertPos);
  merged.set(cabxChunk, insertPos + itxtChunk.length);
  merged.set(raw.subarray(insertPos), insertPos + itxtChunk.length + cabxChunk.length);

  return new File([merged], 'meta_ai_no_logo_c2pa_sample.png', { type: 'image/png' });
}
