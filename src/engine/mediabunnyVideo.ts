import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  CanvasSource,
  Conversion,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Input,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  QUALITY_VERY_HIGH,
  VideoSampleSink,
  canEncodeVideo,
} from 'mediabunny';
import {
  buildRoiAlphaMap,
  getPaddedRoi,
  getVideoWatermarkBase,
  removeWatermarkExact,
  resolveWatermarkBox,
  type TunerParams,
} from './coreRemover';
import {
  WebGLEnhancePipeline,
  computeOutputDimensions,
  enhanceImageFallback2D,
  isWebGL2Supported,
  type EnhanceSettings,
} from './enhanceEngine';
import { inpaintMaskRegion, rasterizeBrushMask } from './inpaintEngine';
import {
  META_AI_VIDEO_SLOTS,
  buildMetaAiMask,
  clampRoi,
  getMetaAiPresetRoi,
  scoreMetaAiSlot,
  type MetaAiPresetKey,
  type MetaAiSettings,
} from './metaAiRemover';
import { loadReferenceMasks } from './referenceMasks';
import type { BrushStroke } from '../types';

export interface VideoPreviewFrame {
  width: number;
  height: number;
  duration: number;
  imageData: ImageData;
  timestamp?: number;
}

export interface VideoExportResult {
  blob: Blob;
  url: string;
  originalUrl: string;
  width: number;
  height: number;
  ext: string;
  mime: string;
  hasAudio: boolean;
  frameCount: number;
}

export function isWebCodecsVideoSupported(): boolean {
  return typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined';
}

function isFrameMeaningful(imageData: ImageData): boolean {
  const data = imageData.data;
  const len = data.length;
  const step = Math.max(4, Math.floor(len / 2000) * 4);
  let sum = 0;
  let sumSq = 0;
  let samples = 0;
  for (let i = 0; i < len; i += step) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    sum += lum;
    sumSq += lum * lum;
    samples++;
  }
  if (samples === 0) return false;
  const mean = sum / samples;
  const variance = sumSq / samples - mean * mean;
  return mean > 12 && mean < 245 && variance > 10;
}

/**
 * Extracts a crisp, non-black representative preview frame from an uploaded video
 * by probing timestamps at 35%, 50%, 20%, 65%, 10% (exact reference approach).
 */
export function grabBestVideoPreviewFrame(file: File): Promise<VideoPreviewFrame> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.preload = 'auto';
    v.muted = true;
    v.playsInline = true;
    v.src = url;

    let cleanedUp = false;
    const cleanup = () => {
      if (!cleanedUp) {
        cleanedUp = true;
        URL.revokeObjectURL(url);
        v.removeAttribute('src');
        v.load();
      }
    };

    const globalTimeout = window.setTimeout(() => {
      cleanup();
      reject(new Error('Hết thời gian chờ trích xuất khung hình xem trước.'));
    }, 12000);

    v.onerror = () => {
      window.clearTimeout(globalTimeout);
      cleanup();
      reject(new Error('Không thể đọc file video này.'));
    };

    const onReady = async () => {
      v.onloadedmetadata = null;
      v.onloadeddata = null;

      const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 1;
      const ratios = [0.35, 0.5, 0.2, 0.65, 0.1];
      const timestamps = ratios.map((r) =>
        Math.min(Math.max(duration * r, 0.05), Math.max(0.05, duration - 0.05))
      );

      const w = v.videoWidth || 1280;
      const h = v.videoHeight || 720;
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const cx = c.getContext('2d', { willReadFrequently: true })!;

      let bestFrame: ImageData | null = null;
      let bestTimestamp = timestamps[0] ?? 0;
      let highestVariance = -1;

      const seekAndCapture = (time: number): Promise<ImageData | null> =>
        new Promise((res) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            window.clearTimeout(seekTimer);
            v.removeEventListener('seeked', onSeeked);
            try {
              cx.drawImage(v, 0, 0, w, h);
              res(cx.getImageData(0, 0, w, h));
            } catch {
              res(null);
            }
          };
          const onSeeked = () => window.setTimeout(finish, 25);
          const seekTimer = window.setTimeout(finish, 1400);
          v.addEventListener('seeked', onSeeked, { once: true });
          try {
            if (Math.abs(v.currentTime - time) < 0.01) {
              finish();
            } else {
              v.currentTime = time;
            }
          } catch {
            finish();
          }
        });

      for (const t of timestamps) {
        const frame = await seekAndCapture(t);
        if (!frame) continue;
        if (isFrameMeaningful(frame)) {
          window.clearTimeout(globalTimeout);
          cleanup();
          resolve({ width: w, height: h, duration, imageData: frame, timestamp: t });
          return;
        }
        const data = frame.data;
        let sum = 0;
        let sumSq = 0;
        let samples = 0;
        const step = Math.max(4, Math.floor(data.length / 1000) * 4);
        for (let i = 0; i < data.length; i += step) {
          const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          sum += lum;
          sumSq += lum * lum;
          samples++;
        }
        const mean = sum / (samples || 1);
        const variance = sumSq / (samples || 1) - mean * mean;
        if (variance > highestVariance) {
          highestVariance = variance;
          bestFrame = frame;
          bestTimestamp = t;
        }
      }

      window.clearTimeout(globalTimeout);
      cleanup();
      if (bestFrame) {
        resolve({ width: w, height: h, duration, imageData: bestFrame, timestamp: bestTimestamp });
      } else {
        reject(new Error('Không thể trích xuất khung hình từ video này.'));
      }
    };

    if (v.readyState >= 1) {
      void onReady();
    } else {
      v.onloadedmetadata = () => void onReady();
      v.onloadeddata = () => void onReady();
    }
  });
}

/**
 * High-speed local WebCodecs + MediaBunny MP4 video watermark remover with
 * exact Reverse Alpha Blending and 100% original audio track passthrough!
 */
export async function exportCleanedVideoMp4(
  file: File,
  tuner: TunerParams,
  onProgress: (pct: number, framesProcessed: number, phase: string) => void,
  abortSignal?: AbortSignal
): Promise<VideoExportResult> {
  if (!isWebCodecsVideoSupported()) {
    throw new Error(
      'Trình duyệt của bạn không hỗ trợ WebCodecs VideoEncoder. Vui lòng dùng Chrome hoặc Edge trên máy tính.'
    );
  }

  if (typeof canEncodeVideo === 'function' && !(await canEncodeVideo('avc'))) {
    throw new Error(
      'Trình duyệt không hỗ trợ mã hóa H.264/AVC cục bộ. Hãy thử Chrome hoặc Edge desktop.'
    );
  }

  const { bg96 } = await loadReferenceMasks();
  const originalUrl = URL.createObjectURL(file);
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });

  const videoTrack = await input.getPrimaryVideoTrack();
  if (!videoTrack) {
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw new Error('Không tìm thấy luồng video hợp lệ trong file.');
  }

  const width = videoTrack.displayWidth ?? videoTrack.codedWidth;
  const height = videoTrack.displayHeight ?? videoTrack.codedHeight;
  const duration = await input.computeDuration().catch(() => 0);

  let frameRate = 30;
  try {
    const stats = await videoTrack.computePacketStats(120);
    if (stats?.averagePacketRate) frameRate = Math.round(stats.averagePacketRate);
  } catch {
    // Keep 30fps default
  }

  const base = getVideoWatermarkBase(width, height);
  const wm = resolveWatermarkBox(base, width, height, tuner);
  const roi = getPaddedRoi(width, height, wm);
  const alpha = buildRoiAlphaMap(bg96, roi, wm, tuner.gain);
  const region = { x: 0, y: 0, width: roi.width, height: roi.height };

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const videoSource = new CanvasSource(canvas, {
    codec: 'avc',
    bitrate: QUALITY_VERY_HIGH,
    bitrateMode: 'variable',
    latencyMode: 'quality',
    keyFrameInterval: 1,
    sizeChangeBehavior: 'passThrough',
  });
  output.addVideoTrack(videoSource, { frameRate });

  // Original Audio Passthrough (exact untouched audio packets!)
  let audioSource: EncodedAudioPacketSource | null = null;
  let audioTrack: Awaited<ReturnType<typeof input.getPrimaryAudioTrack>> = null;
  let audioDecoderConfig: AudioDecoderConfig | null = null;
  let hasAudio = false;

  try {
    audioTrack = await input.getPrimaryAudioTrack();
    if (audioTrack) {
      const audioCodec = await audioTrack.getCodec();
      audioDecoderConfig = await audioTrack.getDecoderConfig().catch(() => null);
      if (audioCodec && audioDecoderConfig) {
        audioSource = new EncodedAudioPacketSource(audioCodec);
        output.addAudioTrack(audioSource);
        hasAudio = true;
      }
    }
  } catch {
    audioSource = null;
    hasAudio = false;
  }

  await output.start();
  onProgress(1, 0, 'Đang giải mã & khử logo từng khung hình (WebCodecs)...');

  const fallbackDur = frameRate > 0 ? 1 / frameRate : 1 / 30;
  const sink = new VideoSampleSink(videoTrack);
  let firstTimestamp: number | null = null;
  let lastTimestamp = -1;
  let frameCount = 0;

  try {
    for await (const sample of sink.samples()) {
      if (abortSignal?.aborted) {
        sample.close();
        throw new Error('Đã hủy xuất video.');
      }

      if (firstTimestamp === null) firstTimestamp = sample.timestamp;
      let timestamp = sample.timestamp - firstTimestamp;
      if (!(timestamp >= 0)) timestamp = 0;
      if (timestamp <= lastTimestamp) timestamp = lastTimestamp + fallbackDur;
      const dur =
        Number.isFinite(sample.duration) && sample.duration > 0 ? sample.duration : fallbackDur;
      lastTimestamp = timestamp;

      sample.draw(ctx, 0, 0, width, height);
      sample.close();

      // Exact ROI-only Reverse Alpha Subtraction (ultra fast!)
      const px = ctx.getImageData(roi.x, roi.y, roi.width, roi.height);
      removeWatermarkExact(px, alpha, region);

      // Force GPU texture sync for WebCodecs via ImageBitmap
      const bmp = await createImageBitmap(px);
      ctx.drawImage(bmp, roi.x, roi.y);
      bmp.close();

      await videoSource.add(timestamp, dur);
      frameCount++;

      if (duration > 0) {
        const pct = Math.min(96, Math.round((timestamp / duration) * 96));
        onProgress(pct, frameCount, 'Đang khử watermark & mã hóa H.264 MP4...');
      }
    }
  } catch (err) {
    videoSource.close();
    audioSource?.close();
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw err;
  }

  videoSource.close();

  if (audioSource && audioTrack) {
    onProgress(97, frameCount, 'Đang ghép giữ nguyên âm thanh gốc...');
    try {
      const offset = firstTimestamp ?? 0;
      const aSink = new EncodedPacketSink(audioTrack);
      let isFirstAudio = true;
      let lastAudioTs = -1;
      for await (const packet of aSink.packets()) {
        let newTs = packet.timestamp - offset;
        if (newTs < 0) continue;
        if (newTs <= lastAudioTs) newTs = lastAudioTs + 1e-6;
        lastAudioTs = newTs;
        let outPacket = packet;
        if (newTs !== packet.timestamp && typeof packet.clone === 'function') {
          outPacket = packet.clone({ timestamp: newTs });
        }
        await audioSource.add(
          outPacket,
          isFirstAudio && audioDecoderConfig ? { decoderConfig: audioDecoderConfig } : undefined
        );
        isFirstAudio = false;
      }
    } catch (e) {
      console.warn('Audio passthrough skipped:', e);
    } finally {
      audioSource.close();
    }
  }

  onProgress(99, frameCount, 'Đang đóng gói file MP4...');
  await output.finalize();
  input.dispose?.();

  if (!target.buffer) {
    URL.revokeObjectURL(originalUrl);
    throw new Error('Không tạo được dữ liệu video đầu ra.');
  }

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  onProgress(100, frameCount, 'Hoàn tất!');

  return {
    blob,
    url: URL.createObjectURL(blob),
    originalUrl,
    width,
    height,
    ext: 'mp4',
    mime: 'video/mp4',
    hasAudio,
    frameCount,
  };
}

export interface VideoBrushExportOptions {
  textureRefine: boolean;
  featherRadius?: number;
  /** Optional time range in seconds; when omitted, applies to the entire video */
  timeRange?: { start: number; end: number };
}

/**
 * High-speed local WebCodecs + MediaBunny MP4 freehand brush video eraser.
 * Applies the user-painted brush mask via ROI-only inpainting to each frame
 * (or within an optional time range) while preserving 100% original audio.
 */
export async function exportBrushCleanedVideoMp4(
  file: File,
  strokes: BrushStroke[],
  options: VideoBrushExportOptions,
  onProgress: (pct: number, framesProcessed: number, phase: string) => void,
  abortSignal?: AbortSignal
): Promise<VideoExportResult> {
  if (!isWebCodecsVideoSupported()) {
    throw new Error(
      'Trình duyệt của bạn không hỗ trợ WebCodecs VideoEncoder. Vui lòng dùng Chrome hoặc Edge trên máy tính.'
    );
  }

  if (typeof canEncodeVideo === 'function' && !(await canEncodeVideo('avc'))) {
    throw new Error(
      'Trình duyệt không hỗ trợ mã hóa H.264/AVC cục bộ. Hãy thử Chrome hoặc Edge desktop.'
    );
  }

  const originalUrl = URL.createObjectURL(file);
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });

  const videoTrack = await input.getPrimaryVideoTrack();
  if (!videoTrack) {
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw new Error('Không tìm thấy luồng video hợp lệ trong file.');
  }

  const width = videoTrack.displayWidth ?? videoTrack.codedWidth;
  const height = videoTrack.displayHeight ?? videoTrack.codedHeight;
  const duration = await input.computeDuration().catch(() => 0);

  const rasterized = rasterizeBrushMask(strokes, width, height);
  if (!rasterized) {
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw new Error('Vui lòng tô ít nhất một vùng cần tẩy trên video.');
  }

  const { roi, mask } = rasterized;
  const textureRefine = options.textureRefine;
  const featherRadius = options.featherRadius ?? 2;
  const pad = textureRefine ? 18 : 8;
  const wx0 = Math.max(0, roi.x - pad);
  const wy0 = Math.max(0, roi.y - pad);
  const wx1 = Math.min(width, roi.x + roi.width + pad);
  const wy1 = Math.min(height, roi.y + roi.height + pad);
  const ww = Math.max(1, wx1 - wx0);
  const wh = Math.max(1, wy1 - wy0);
  const localRoi = {
    x: roi.x - wx0,
    y: roi.y - wy0,
    width: roi.width,
    height: roi.height,
  };

  let frameRate = 30;
  try {
    const stats = await videoTrack.computePacketStats(120);
    if (stats?.averagePacketRate) frameRate = Math.round(stats.averagePacketRate);
  } catch {
    // Keep 30fps default
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const videoSource = new CanvasSource(canvas, {
    codec: 'avc',
    bitrate: QUALITY_VERY_HIGH,
    bitrateMode: 'variable',
    latencyMode: 'quality',
    keyFrameInterval: 1,
    sizeChangeBehavior: 'passThrough',
  });
  output.addVideoTrack(videoSource, { frameRate });

  let audioSource: EncodedAudioPacketSource | null = null;
  let audioTrack: Awaited<ReturnType<typeof input.getPrimaryAudioTrack>> = null;
  let audioDecoderConfig: AudioDecoderConfig | null = null;
  let hasAudio = false;

  try {
    audioTrack = await input.getPrimaryAudioTrack();
    if (audioTrack) {
      const audioCodec = await audioTrack.getCodec();
      audioDecoderConfig = await audioTrack.getDecoderConfig().catch(() => null);
      if (audioCodec && audioDecoderConfig) {
        audioSource = new EncodedAudioPacketSource(audioCodec);
        output.addAudioTrack(audioSource);
        hasAudio = true;
      }
    }
  } catch {
    audioSource = null;
    hasAudio = false;
  }

  await output.start();
  onProgress(1, 0, 'Đang giải mã & tẩy vùng đã tô từng khung hình (WebCodecs)...');

  const fallbackDur = frameRate > 0 ? 1 / frameRate : 1 / 30;
  const sink = new VideoSampleSink(videoTrack);
  let firstTimestamp: number | null = null;
  let lastTimestamp = -1;
  let frameCount = 0;

  try {
    for await (const sample of sink.samples()) {
      if (abortSignal?.aborted) {
        sample.close();
        throw new Error('Đã hủy xuất video.');
      }

      if (firstTimestamp === null) firstTimestamp = sample.timestamp;
      let timestamp = sample.timestamp - firstTimestamp;
      if (!(timestamp >= 0)) timestamp = 0;
      if (timestamp <= lastTimestamp) timestamp = lastTimestamp + fallbackDur;
      const dur =
        Number.isFinite(sample.duration) && sample.duration > 0 ? sample.duration : fallbackDur;
      lastTimestamp = timestamp;

      sample.draw(ctx, 0, 0, width, height);
      sample.close();

      const inRange =
        !options.timeRange ||
        (timestamp >= options.timeRange.start - 1e-3 && timestamp <= options.timeRange.end + 1e-3);

      if (inRange) {
        const px = ctx.getImageData(wx0, wy0, ww, wh);
        inpaintMaskRegion(px, localRoi, mask, { textureRefine, featherRadius });
        const bmp = await createImageBitmap(px);
        ctx.drawImage(bmp, wx0, wy0);
        bmp.close();
      }

      await videoSource.add(timestamp, dur);
      frameCount++;

      if (duration > 0) {
        const pct = Math.min(96, Math.round((timestamp / duration) * 96));
        onProgress(pct, frameCount, 'Đang tái tạo nền & mã hóa H.264 MP4...');
      }
    }
  } catch (err) {
    videoSource.close();
    audioSource?.close();
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw err;
  }

  videoSource.close();

  if (audioSource && audioTrack) {
    onProgress(97, frameCount, 'Đang ghép giữ nguyên âm thanh gốc...');
    try {
      const offset = firstTimestamp ?? 0;
      const aSink = new EncodedPacketSink(audioTrack);
      let isFirstAudio = true;
      let lastAudioTs = -1;
      for await (const packet of aSink.packets()) {
        let newTs = packet.timestamp - offset;
        if (newTs < 0) continue;
        if (newTs <= lastAudioTs) newTs = lastAudioTs + 1e-6;
        lastAudioTs = newTs;
        let outPacket = packet;
        if (newTs !== packet.timestamp && typeof packet.clone === 'function') {
          outPacket = packet.clone({ timestamp: newTs });
        }
        await audioSource.add(
          outPacket,
          isFirstAudio && audioDecoderConfig ? { decoderConfig: audioDecoderConfig } : undefined
        );
        isFirstAudio = false;
      }
    } catch (e) {
      console.warn('Audio passthrough skipped:', e);
    } finally {
      audioSource.close();
    }
  }

  onProgress(99, frameCount, 'Đang đóng gói file MP4...');
  await output.finalize();
  input.dispose?.();

  if (!target.buffer) {
    URL.revokeObjectURL(originalUrl);
    throw new Error('Không tạo được dữ liệu video đầu ra.');
  }

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  onProgress(100, frameCount, 'Hoàn tất!');

  return {
    blob,
    url: URL.createObjectURL(blob),
    originalUrl,
    width,
    height,
    ext: 'mp4',
    mime: 'video/mp4',
    hasAudio,
    frameCount,
  };
}

/**
 * High-speed local WebGL2 GPU + WebCodecs + MediaBunny MP4 Video Upscaler & Enhancer.
 * Runs Anime4K / FidelityFX CAS / Waifu2x-inspired bilateral denoise + bicubic super-resolution
 * on every frame while preserving 100% original audio track.
 */
export async function exportEnhancedVideoMp4(
  file: File,
  settings: EnhanceSettings,
  onProgress: (pct: number, framesProcessed: number, phase: string) => void,
  abortSignal?: AbortSignal
): Promise<VideoExportResult> {
  if (!isWebCodecsVideoSupported()) {
    throw new Error(
      'Trình duyệt của bạn không hỗ trợ WebCodecs VideoEncoder. Vui lòng dùng Chrome hoặc Edge trên máy tính.'
    );
  }

  if (typeof canEncodeVideo === 'function' && !(await canEncodeVideo('avc'))) {
    throw new Error(
      'Trình duyệt không hỗ trợ mã hóa H.264/AVC cục bộ. Hãy thử Chrome hoặc Edge desktop.'
    );
  }

  const originalUrl = URL.createObjectURL(file);
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });

  const videoTrack = await input.getPrimaryVideoTrack();
  if (!videoTrack) {
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw new Error('Không tìm thấy luồng video hợp lệ trong file.');
  }

  const srcW = videoTrack.displayWidth ?? videoTrack.codedWidth;
  const srcH = videoTrack.displayHeight ?? videoTrack.codedHeight;
  const duration = await input.computeDuration().catch(() => 0);

  // H.264 requires even dimensions; cap at 3840px (4K UHD) for reliable hardware encoding
  const { width: outW, height: outH } = computeOutputDimensions(
    srcW,
    srcH,
    settings.scale,
    3840,
    true
  );

  let frameRate = 30;
  try {
    const stats = await videoTrack.computePacketStats(120);
    if (stats?.averagePacketRate) frameRate = Math.round(stats.averagePacketRate);
  } catch {
    // Keep 30fps default
  }

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = srcW;
  srcCanvas.height = srcH;
  const srcCtx = srcCanvas.getContext('2d')!;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext('2d')!;

  let pipeline: WebGLEnhancePipeline | null = null;
  if (isWebGL2Supported()) {
    try {
      pipeline = new WebGLEnhancePipeline();
    } catch {
      pipeline = null;
    }
  }

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const videoSource = new CanvasSource(outCanvas, {
    codec: 'avc',
    bitrate: QUALITY_HIGH,
    keyFrameInterval: 2,
    sizeChangeBehavior: 'passThrough',
  });
  output.addVideoTrack(videoSource, { frameRate });

  let audioSource: EncodedAudioPacketSource | null = null;
  let audioTrack: Awaited<ReturnType<typeof input.getPrimaryAudioTrack>> = null;
  let audioDecoderConfig: AudioDecoderConfig | null = null;
  let hasAudio = false;

  try {
    audioTrack = await input.getPrimaryAudioTrack();
    if (audioTrack) {
      const audioCodec = await audioTrack.getCodec();
      audioDecoderConfig = await audioTrack.getDecoderConfig().catch(() => null);
      if (audioCodec && audioDecoderConfig) {
        audioSource = new EncodedAudioPacketSource(audioCodec);
        output.addAudioTrack(audioSource);
        hasAudio = true;
      }
    }
  } catch {
    audioSource = null;
    hasAudio = false;
  }

  await output.start();
  onProgress(
    1,
    0,
    pipeline
      ? `Đang làm nét GPU WebGL2 (${outW}×${outH}) từng khung hình...`
      : `Đang làm nét (${outW}×${outH}) từng khung hình...`
  );

  const fallbackDur = frameRate > 0 ? 1 / frameRate : 1 / 30;
  const sink = new VideoSampleSink(videoTrack);
  let firstTimestamp: number | null = null;
  let lastTimestamp = -1;
  let frameCount = 0;

  try {
    for await (const sample of sink.samples()) {
      if (abortSignal?.aborted) {
        sample.close();
        throw new Error('Đã hủy xuất video.');
      }

      if (firstTimestamp === null) firstTimestamp = sample.timestamp;
      let timestamp = sample.timestamp - firstTimestamp;
      if (!(timestamp >= 0)) timestamp = 0;
      if (timestamp <= lastTimestamp) timestamp = lastTimestamp + fallbackDur;
      const dur =
        Number.isFinite(sample.duration) && sample.duration > 0 ? sample.duration : fallbackDur;
      lastTimestamp = timestamp;

      sample.draw(srcCtx, 0, 0, srcW, srcH);
      sample.close();

      if (pipeline) {
        const rendered = pipeline.render(srcCanvas, srcW, srcH, outW, outH, settings);
        outCtx.drawImage(rendered, 0, 0, outW, outH);
      } else {
        const rendered = enhanceImageFallback2D(srcCanvas, outW, outH, settings);
        outCtx.drawImage(rendered, 0, 0, outW, outH);
      }

      await videoSource.add(timestamp, dur);
      frameCount++;

      if (duration > 0) {
        const pct = Math.min(96, Math.round((timestamp / duration) * 96));
        onProgress(pct, frameCount, `Đang nâng cấp nét ${outW}×${outH} & mã hóa H.264 MP4...`);
      }
    }
  } catch (err) {
    pipeline?.dispose();
    videoSource.close();
    audioSource?.close();
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw err;
  }

  pipeline?.dispose();
  videoSource.close();

  if (audioSource && audioTrack) {
    onProgress(97, frameCount, 'Đang ghép giữ nguyên âm thanh gốc...');
    try {
      const offset = firstTimestamp ?? 0;
      const aSink = new EncodedPacketSink(audioTrack);
      let isFirstAudio = true;
      let lastAudioTs = -1;
      for await (const packet of aSink.packets()) {
        let newTs = packet.timestamp - offset;
        if (newTs < 0) continue;
        if (newTs <= lastAudioTs) newTs = lastAudioTs + 1e-6;
        lastAudioTs = newTs;
        let outPacket = packet;
        if (newTs !== packet.timestamp && typeof packet.clone === 'function') {
          outPacket = packet.clone({ timestamp: newTs });
        }
        await audioSource.add(
          outPacket,
          isFirstAudio && audioDecoderConfig ? { decoderConfig: audioDecoderConfig } : undefined
        );
        isFirstAudio = false;
      }
    } catch (e) {
      console.warn('Audio passthrough skipped:', e);
    } finally {
      audioSource.close();
    }
  }

  onProgress(99, frameCount, 'Đang đóng gói file MP4...');
  await output.finalize();
  input.dispose?.();

  if (!target.buffer) {
    URL.revokeObjectURL(originalUrl);
    throw new Error('Không tạo được dữ liệu video đầu ra.');
  }

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  onProgress(100, frameCount, 'Hoàn tất!');

  return {
    blob,
    url: URL.createObjectURL(blob),
    originalUrl,
    width: outW,
    height: outH,
    ext: 'mp4',
    mime: 'video/mp4',
    hasAudio,
    frameCount,
  };
}

/**
 * High-speed local WebCodecs + MediaBunny MP4 Meta AI watermark remover.
 * Supports per-frame automatic tracking of jumping Meta AI video watermarks
 * (e.g. Upper-Right 25% <-> Lower-Left 75%) with fade-in/fade-out tail hold
 * and fresh per-frame adaptive masks so the rotating 8-petal spinner icon is
 * cleanly erased at every angle, while preserving 100% original audio track.
 */
export async function exportMetaAiCleanedVideoMp4(
  file: File,
  settings: MetaAiSettings,
  onProgress: (pct: number, framesProcessed: number, phase: string) => void,
  abortSignal?: AbortSignal
): Promise<VideoExportResult> {
  if (!isWebCodecsVideoSupported()) {
    throw new Error(
      'Trình duyệt của bạn không hỗ trợ WebCodecs VideoEncoder. Vui lòng dùng Chrome hoặc Edge trên máy tính.'
    );
  }

  if (typeof canEncodeVideo === 'function' && !(await canEncodeVideo('avc'))) {
    throw new Error(
      'Trình duyệt không hỗ trợ mã hóa H.264/AVC cục bộ. Hãy thử Chrome hoặc Edge desktop.'
    );
  }

  const originalUrl = URL.createObjectURL(file);
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });

  const videoTrack = await input.getPrimaryVideoTrack();
  if (!videoTrack) {
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw new Error('Không tìm thấy luồng video hợp lệ trong file.');
  }

  const width = videoTrack.displayWidth ?? videoTrack.codedWidth;
  const height = videoTrack.displayHeight ?? videoTrack.codedHeight;
  const duration = await input.computeDuration().catch(() => 0);

  let frameRate = 30;
  try {
    const stats = await videoTrack.computePacketStats(120);
    if (stats?.averagePacketRate && Number.isFinite(stats.averagePacketRate)) {
      frameRate = stats.averagePacketRate;
    }
  } catch {
    // Keep 30fps default
  }

  const pad = Math.max(settings.textureRefine ? 20 : 12, 14);
  const tailHoldFrames = Math.max(10, Math.round(frameRate * 0.65));

  interface TrackedSlot {
    key: MetaAiPresetKey;
    roi: { x: number; y: number; width: number; height: number };
    tailFrames: number;
    locked: boolean;
  }

  const trackedSlots: TrackedSlot[] = [];
  if (settings.autoTrack) {
    const slotKeys = Array.from(
      new Set<MetaAiPresetKey>([...META_AI_VIDEO_SLOTS, settings.presetKey])
    );
    for (const key of slotKeys) {
      trackedSlots.push({
        key,
        roi:
          key === settings.presetKey
            ? clampRoi(settings.roi, width, height)
            : getMetaAiPresetRoi(key, width, height),
        tailFrames: key === 'ur-25' && key !== settings.presetKey ? tailHoldFrames : 0,
        locked: false,
      });
    }
  } else {
    trackedSlots.push({
      key: settings.presetKey,
      roi: clampRoi(settings.roi, width, height),
      tailFrames: 0,
      locked: true,
    });
  }

  // Sticky active slot: stays active until another slot clearly wins for 2 consecutive frames
  // so busy/bright backgrounds (e.g. dress or hand passing behind "AI") NEVER cause pop-back flicker!
  let activeSlot: TrackedSlot =
    trackedSlots.find((s) => s.key === settings.presetKey) ?? trackedSlots[0];
  let challenger: { slot: TrackedSlot; streak: number } | null = null;

  const cleanRoiInPlace = async (
    ctx: CanvasRenderingContext2D,
    roi: { x: number; y: number; width: number; height: number }
  ) => {
    const r = clampRoi(roi, width, height);
    const wx0 = Math.max(0, r.x - pad);
    const wy0 = Math.max(0, r.y - pad);
    const wx1 = Math.min(width, r.x + r.width + pad);
    const wy1 = Math.min(height, r.y + r.height + pad);
    const ww = Math.max(1, wx1 - wx0);
    const wh = Math.max(1, wy1 - wy0);
    const localRoi = {
      x: r.x - wx0,
      y: r.y - wy0,
      width: r.width,
      height: r.height,
    };

    const px = ctx.getImageData(wx0, wy0, ww, wh);
    const mask = buildMetaAiMask(px, localRoi, {
      maskMode: settings.maskMode,
      sensitivity: settings.sensitivity,
      dilateRadius: settings.dilateRadius,
    });
    inpaintMaskRegion(px, localRoi, mask, {
      textureRefine: settings.textureRefine,
      featherRadius: settings.featherRadius,
    });
    const bmp = await createImageBitmap(px);
    ctx.drawImage(bmp, wx0, wy0);
    bmp.close();
  };

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const videoSource = new CanvasSource(canvas, {
    codec: 'avc',
    bitrate: QUALITY_VERY_HIGH,
    bitrateMode: 'variable',
    latencyMode: 'quality',
    keyFrameInterval: 1,
    sizeChangeBehavior: 'passThrough',
  });
  output.addVideoTrack(videoSource, { frameRate });

  let audioSource: EncodedAudioPacketSource | null = null;
  let audioTrack: Awaited<ReturnType<typeof input.getPrimaryAudioTrack>> = null;
  let audioDecoderConfig: AudioDecoderConfig | null = null;
  let hasAudio = false;

  try {
    audioTrack = await input.getPrimaryAudioTrack();
    if (audioTrack) {
      const audioCodec = await audioTrack.getCodec();
      audioDecoderConfig = await audioTrack.getDecoderConfig().catch(() => null);
      if (audioCodec && audioDecoderConfig) {
        audioSource = new EncodedAudioPacketSource(audioCodec);
        output.addAudioTrack(audioSource);
        hasAudio = true;
      }
    }
  } catch {
    audioSource = null;
    hasAudio = false;
  }

  await output.start();
  onProgress(
    1,
    0,
    settings.autoTrack
      ? 'Đang giải mã & tự bám xóa logo Meta AI nhảy vị trí (WebCodecs)...'
      : 'Đang giải mã & xóa logo Meta AI từng khung hình (WebCodecs)...'
  );

  const fallbackDur = frameRate > 0 ? 1 / frameRate : 1 / 30;
  const sink = new VideoSampleSink(videoTrack);
  let firstTimestamp: number | null = null;
  let lastTimestamp = -1;
  let frameCount = 0;
  let lastReportedPct = -1;

  try {
    for await (const sample of sink.samples()) {
      if (abortSignal?.aborted) {
        sample.close();
        throw new Error('Đã hủy xuất video.');
      }

      if (firstTimestamp === null) firstTimestamp = sample.timestamp;
      let timestamp = sample.timestamp - firstTimestamp;
      if (!(timestamp >= 0)) timestamp = 0;
      if (timestamp <= lastTimestamp) timestamp = lastTimestamp + fallbackDur;
      const dur =
        Number.isFinite(sample.duration) && sample.duration > 0 ? sample.duration : fallbackDur;
      lastTimestamp = timestamp;

      sample.draw(ctx, 0, 0, width, height);
      sample.close();

      if (settings.autoTrack) {
        let bestSlot: TrackedSlot = activeSlot;
        let bestScore = -1;
        let activeScore = 0;
        const detectPad = 14;

        for (const slot of trackedSlots) {
          const sx0 = Math.max(0, slot.roi.x - detectPad);
          const sy0 = Math.max(0, slot.roi.y - detectPad);
          const sx1 = Math.min(width, slot.roi.x + slot.roi.width + detectPad);
          const sy1 = Math.min(height, slot.roi.y + slot.roi.height + detectPad);
          const sw = Math.max(1, sx1 - sx0);
          const sh = Math.max(1, sy1 - sy0);
          const patch = ctx.getImageData(sx0, sy0, sw, sh);
          const localRoi = {
            x: slot.roi.x - sx0,
            y: slot.roi.y - sy0,
            width: slot.roi.width,
            height: slot.roi.height,
          };
          const { score, bestRoi } = scoreMetaAiSlot(patch, localRoi, slot.locked ? 4 : 8);
          if (!slot.locked && score >= 0.2) {
            slot.roi = clampRoi(
              { x: sx0 + bestRoi.x, y: sy0 + bestRoi.y, width: slot.roi.width, height: slot.roi.height },
              width,
              height
            );
            slot.locked = true;
          }
          if (slot === activeSlot) activeScore = score;
          if (score > bestScore) {
            bestScore = score;
            bestSlot = slot;
          }
        }

        // Only switch active slot when a different slot clearly wins for 2 consecutive frames
        if (bestSlot !== activeSlot && bestScore >= 0.16 && bestScore > activeScore + 0.04) {
          if (challenger && challenger.slot === bestSlot) {
            challenger.streak++;
          } else {
            challenger = { slot: bestSlot, streak: 1 };
          }
          if (challenger.streak >= 2) {
            activeSlot.tailFrames = tailHoldFrames;
            activeSlot = bestSlot;
            activeSlot.tailFrames = 0;
            challenger = null;
          }
        } else {
          challenger = null;
        }

        // Always erase the sticky active slot (plus any recently deactivated slot during fade-out tail)
        for (const slot of trackedSlots) {
          if (slot === activeSlot) {
            await cleanRoiInPlace(ctx, slot.roi);
          } else if (slot.tailFrames > 0) {
            await cleanRoiInPlace(ctx, slot.roi);
            slot.tailFrames--;
          }
        }
      } else {
        await cleanRoiInPlace(ctx, activeSlot.roi);
      }

      await videoSource.add(timestamp, dur);
      frameCount++;

      if (duration > 0) {
        const pct = Math.min(96, Math.round((timestamp / duration) * 96));
        if (pct !== lastReportedPct) {
          lastReportedPct = pct;
          onProgress(
            pct,
            frameCount,
            settings.autoTrack
              ? 'Đang tự bám & xóa logo Meta AI · mã hóa H.264 MP4...'
              : 'Đang xóa logo Meta AI & mã hóa H.264 MP4...'
          );
        }
      }
    }
  } catch (err) {
    videoSource.close();
    audioSource?.close();
    input.dispose?.();
    URL.revokeObjectURL(originalUrl);
    throw err;
  }

  videoSource.close();

  if (audioSource && audioTrack) {
    onProgress(97, frameCount, 'Đang ghép giữ nguyên âm thanh gốc...');
    try {
      const offset = firstTimestamp ?? 0;
      const aSink = new EncodedPacketSink(audioTrack);
      let isFirstAudio = true;
      let lastAudioTs = -1;
      for await (const packet of aSink.packets()) {
        let newTs = packet.timestamp - offset;
        if (newTs < 0) continue;
        if (newTs <= lastAudioTs) newTs = lastAudioTs + 1e-6;
        lastAudioTs = newTs;
        let outPacket = packet;
        if (newTs !== packet.timestamp && typeof packet.clone === 'function') {
          outPacket = packet.clone({ timestamp: newTs });
        }
        await audioSource.add(
          outPacket,
          isFirstAudio && audioDecoderConfig ? { decoderConfig: audioDecoderConfig } : undefined
        );
        isFirstAudio = false;
      }
    } catch (e) {
      console.warn('Audio passthrough skipped:', e);
    } finally {
      audioSource.close();
    }
  }

  onProgress(99, frameCount, 'Đang đóng gói file MP4...');
  await output.finalize();
  input.dispose?.();

  if (!target.buffer) {
    URL.revokeObjectURL(originalUrl);
    throw new Error('Không tạo được dữ liệu video đầu ra.');
  }

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  onProgress(100, frameCount, 'Hoàn tất!');

  return {
    blob,
    url: URL.createObjectURL(blob),
    originalUrl,
    width,
    height,
    ext: 'mp4',
    mime: 'video/mp4',
    hasAudio,
    frameCount,
  };
}


/**
 * Lossless MP4 Metadata Stripper using MediaBunny Conversion stream-copy (`copy: {}`, `tags: {}`).
 *
 * Preserves 100% exact B-frame presentation/decode timestamps (PTS/DTS/ctts), variable frame rate,
 * rotation, original video bitstream, and original audio track with ZERO stuttering — while
 * writing a completely clean MP4 container stripped of C2PA UUIDs, XMP, IPTC, udta, and meta boxes!
 */
export async function stripVideoMetadataMp4(
  file: File,
  onProgress?: (pct: number, status: string) => void
): Promise<{ cleanFile: File; url: string; savedBytes: number; hasAudio: boolean }> {
  onProgress?.(5, 'Đang đọc luồng video & âm thanh gốc (giữ nguyên B-frame PTS/DTS)...');

  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const target = new BufferTarget();
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target,
  });

  let hasAudio = false;
  try {
    const audioTrack = await input.getPrimaryAudioTrack();
    hasAudio = Boolean(audioTrack);
  } catch {
    hasAudio = false;
  }

  try {
    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      copy: {},
      tags: {},
      showWarnings: false,
    });

    if (!conversion.isValid) {
      throw new Error('Không thể bóc tách sạch metadata cho định dạng video này.');
    }

    conversion.onProgress = (progress) => {
      const pct = Math.min(98, Math.max(10, Math.round(progress * 98)));
      onProgress?.(pct, 'Đang sao chép nguyên bản bitstream Video & Audio (không nén lại)...');
    };

    await conversion.execute();
  } finally {
    input.dispose?.();
  }

  if (!target.buffer) {
    throw new Error('Không thể xuất file MP4 sạch.');
  }

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  const baseName = file.name.replace(/\.[^.]+$/, '');
  const cleanFile = new File([blob], `${baseName}_nometa.mp4`, { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);

  onProgress?.(100, 'Hoàn tất!');

  return {
    cleanFile,
    url,
    savedBytes: Math.max(0, file.size - blob.size),
    hasAudio,
  };
}
