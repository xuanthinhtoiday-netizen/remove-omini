import JSZip from 'jszip';
import {
  Clock,
  Download,
  Eye,
  Film,
  Focus,
  Image as ImageIcon,
  Infinity as InfinityIcon,
  Layers,
  Loader2,
  Play,
  Plus,
  Scan,
  ShieldCheck,
  Sparkles,
  StopCircle,
  UploadCloud,
  Volume2,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  exportMetaAiCleanedVideoMp4,
  grabBestVideoPreviewFrame,
  isWebCodecsVideoSupported,
  type VideoExportResult,
} from '../engine/mediabunnyVideo';
import {
  META_AI_PRESETS,
  clampRoi,
  detectMetaAiWatermark,
  getMetaAiPresetRoi,
  removeMetaAiWatermark,
  type MetaAiDetection,
  type MetaAiMaskMode,
  type MetaAiPresetKey,
  type MetaAiSettings,
} from '../engine/metaAiRemover';
import type { RectROI } from '../types';

interface MetaAIStudioProps {
  onNotify: (msg: string) => void;
}

interface MetaImageEntry {
  kind: 'image';
  id: string;
  file: File;
  name: string;
  url: string;
  thumbUrl: string;
  width: number;
  height: number;
  imageData: ImageData;
  detection: MetaAiDetection;
  settings: MetaAiSettings;
}

interface MetaVideoEntry {
  kind: 'video';
  id: string;
  file: File;
  name: string;
  url: string;
  thumbUrl: string;
  width: number;
  height: number;
  duration: number;
  currentTime: number;
  imageData: ImageData;
  detection: MetaAiDetection;
  settings: MetaAiSettings;
  result?: VideoExportResult;
}

type MetaEntry = MetaImageEntry | MetaVideoEntry;

function formatTimeSec(sec: number): string {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

function imageDataToThumb(imageData: ImageData, maxW = 180): string {
  const scale = Math.min(1, maxW / imageData.width);
  const w = Math.max(1, Math.round(imageData.width * scale));
  const h = Math.max(1, Math.round(imageData.height * scale));
  const src = document.createElement('canvas');
  src.width = imageData.width;
  src.height = imageData.height;
  src.getContext('2d')!.putImageData(imageData, 0, 0);
  const dst = document.createElement('canvas');
  dst.width = w;
  dst.height = h;
  dst.getContext('2d')!.drawImage(src, 0, 0, w, h);
  return dst.toDataURL('image/jpeg', 0.78);
}

async function decodeImageFile(file: File): Promise<{
  width: number;
  height: number;
  imageData: ImageData;
  url: string;
}> {
  const url = URL.createObjectURL(file);
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      const cx = c.getContext('2d', { willReadFrequently: true })!;
      cx.drawImage(bmp, 0, 0);
      const imageData = cx.getImageData(0, 0, bmp.width, bmp.height);
      bmp.close();
      return { width: c.width, height: c.height, imageData, url };
    } catch {
      // Fallback
    }
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || img.width;
      c.height = img.naturalHeight || img.height;
      const cx = c.getContext('2d', { willReadFrequently: true })!;
      cx.drawImage(img, 0, 0);
      resolve({
        width: c.width,
        height: c.height,
        imageData: cx.getImageData(0, 0, c.width, c.height),
        url,
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Không thể đọc file ảnh này.'));
    };
    img.src = url;
  });
}

function makeDefaultSettings(detection: MetaAiDetection, isVideo: boolean): MetaAiSettings {
  return {
    presetKey: detection.presetKey,
    roi: detection.roi,
    maskMode: 'smart-mask',
    autoTrack: isVideo,
    sensitivity: 0.52,
    dilateRadius: 2,
    featherRadius: 2,
    textureRefine: !isVideo,
  };
}

export const MetaAIStudio: React.FC<MetaAIStudioProps> = ({ onNotify }) => {
  const [entries, setEntries] = useState<MetaEntry[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'editor' | 'result'>('editor');

  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [isLoadingFiles, setIsLoadingFiles] = useState(false);
  const [showGuideBox, setShowGuideBox] = useState(true);
  const [showMaskTint, setShowMaskTint] = useState(false);
  const [peeking, setPeeking] = useState(false);
  const [cleanedPreviewUrl, setCleanedPreviewUrl] = useState<string | null>(null);
  const [exportFormat, setExportFormat] = useState<'png' | 'jpeg' | 'webp'>('png');
  const [isZipping, setIsZipping] = useState(false);

  // Video export progress
  const [isExportingVideo, setIsExportingVideo] = useState(false);
  const [exportPct, setExportPct] = useState(0);
  const [exportFrames, setExportFrames] = useState(0);
  const [exportPhase, setExportPhase] = useState('');

  const frameBoxRef = useRef<HTMLDivElement | null>(null);
  const zoomOrigRef = useRef<HTMLCanvasElement | null>(null);
  const zoomCleanRef = useRef<HTMLCanvasElement | null>(null);
  const addMoreRef = useRef<HTMLInputElement | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const seekTokenRef = useRef(0);
  const entriesRef = useRef<MetaEntry[]>([]);
  const dragBoxRef = useRef<{
    mode: 'move' | 'resize';
    startX: number;
    startY: number;
    initRoi: RectROI;
  } | null>(null);

  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      for (const e of entriesRef.current) {
        URL.revokeObjectURL(e.url);
        if (e.kind === 'video' && e.result) {
          URL.revokeObjectURL(e.result.url);
          URL.revokeObjectURL(e.result.originalUrl);
        }
      }
    };
  }, []);

  const activeEntry = entries.find((e) => e.id === activeId) ?? entries[0] ?? null;

  const updateEntry = useCallback((id: string, updater: (prev: MetaEntry) => MetaEntry) => {
    setEntries((prev) => prev.map((it) => (it.id === id ? updater(it) : it)));
  }, []);

  const handleFiles = async (fileList: FileList | File[]) => {
    const valid = Array.from(fileList).filter(
      (f) => f.type.startsWith('image/') || f.type.startsWith('video/')
    );
    if (valid.length === 0) {
      onNotify('Vui lòng chọn file ảnh (PNG, JPG, WebP) hoặc video (MP4, WebM, MOV).');
      return;
    }

    setIsLoadingFiles(true);
    try {
      const added: MetaEntry[] = [];
      for (const file of valid) {
        try {
          if (file.type.startsWith('image/')) {
            const { width, height, imageData, url } = await decodeImageFile(file);
            const detection = detectMetaAiWatermark(imageData);
            added.push({
              kind: 'image',
              id: `meta-img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              file,
              name: file.name,
              url,
              thumbUrl: imageDataToThumb(imageData),
              width,
              height,
              imageData,
              detection,
              settings: makeDefaultSettings(detection, false),
            });
          } else {
            const frame = await grabBestVideoPreviewFrame(file);
            const url = URL.createObjectURL(file);
            const detection = detectMetaAiWatermark(frame.imageData, true);
            const initTime =
              frame.timestamp ??
              Math.min(frame.duration * 0.35, Math.max(0, frame.duration - 0.05));
            added.push({
              kind: 'video',
              id: `meta-vid-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              file,
              name: file.name,
              url,
              thumbUrl: imageDataToThumb(frame.imageData),
              width: frame.width,
              height: frame.height,
              duration: frame.duration,
              currentTime: initTime,
              imageData: frame.imageData,
              detection,
              settings: makeDefaultSettings(detection, true),
            });
          }
        } catch (err) {
          onNotify(
            `Không đọc được "${file.name}": ${err instanceof Error ? err.message : 'Lỗi file'}`
          );
        }
      }

      if (added.length > 0) {
        setEntries((prev) => [...prev, ...added]);
        setActiveId((prev) => prev ?? added[0].id);
        setViewMode('editor');
        onNotify(
          added.length === 1
            ? `Đã tải & tự quét logo Meta AI cho "${added[0].name}"!`
            : `Đã thêm ${added.length} tệp và tự quét logo Meta AI cho từng tệp!`
        );
      }
    } finally {
      setIsLoadingFiles(false);
    }
  };

  // Live preview render + Dual Zoomed Comparison
  useEffect(() => {
    if (!activeEntry || viewMode !== 'editor') return;
    let cancelled = false;

    const rafId = requestAnimationFrame(() => {
      if (cancelled) return;
      const { width, height, imageData, settings } = activeEntry;
      const roi = clampRoi(settings.roi, width, height);
      const copy = new ImageData(new Uint8ClampedArray(imageData.data), width, height);
      const { paddedRoi, mask } = removeMetaAiWatermark(copy, settings, roi);

      const cleanCanvas = document.createElement('canvas');
      cleanCanvas.width = width;
      cleanCanvas.height = height;
      const cleanCtx = cleanCanvas.getContext('2d')!;
      cleanCtx.putImageData(copy, 0, 0);

      if (showMaskTint) {
        const tintCanvas = document.createElement('canvas');
        tintCanvas.width = roi.width;
        tintCanvas.height = roi.height;
        const tCtx = tintCanvas.getContext('2d')!;
        const tData = tCtx.createImageData(roi.width, roi.height);
        for (let i = 0; i < mask.length; i++) {
          if (mask[i] === 1) {
            tData.data[i * 4] = 0;
            tData.data[i * 4 + 1] = 198;
            tData.data[i * 4 + 2] = 255;
            tData.data[i * 4 + 3] = 135;
          }
        }
        tCtx.putImageData(tData, 0, 0);
        cleanCtx.drawImage(tintCanvas, roi.x, roi.y);
      }

      const origCanvas = document.createElement('canvas');
      origCanvas.width = width;
      origCanvas.height = height;
      origCanvas.getContext('2d')!.putImageData(imageData, 0, 0);

      if (!cancelled) {
        setCleanedPreviewUrl(cleanCanvas.toDataURL('image/png'));
      }

      const drawZoom = (canvas: HTMLCanvasElement | null, src: HTMLCanvasElement, color: string) => {
        if (!canvas) return;
        const zctx = canvas.getContext('2d')!;
        zctx.imageSmoothingEnabled = true;
        zctx.clearRect(0, 0, canvas.width, canvas.height);
        zctx.drawImage(
          src,
          paddedRoi.x,
          paddedRoi.y,
          paddedRoi.width,
          paddedRoi.height,
          0,
          0,
          canvas.width,
          canvas.height
        );
        if (showGuideBox) {
          const sx = canvas.width / paddedRoi.width;
          const sy = canvas.height / paddedRoi.height;
          zctx.strokeStyle = color;
          zctx.lineWidth = 2;
          zctx.strokeRect(
            (roi.x - paddedRoi.x) * sx,
            (roi.y - paddedRoi.y) * sy,
            roi.width * sx,
            roi.height * sy
          );
        }
      };

      drawZoom(zoomOrigRef.current, origCanvas, '#00c6ff');
      drawZoom(zoomCleanRef.current, cleanCanvas, '#34d399');
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [activeEntry, viewMode, showGuideBox, showMaskTint]);

  // Drag & resize ROI box directly on frame
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dragBoxRef.current || !frameBoxRef.current || !activeEntry) return;
      const rect = frameBoxRef.current.getBoundingClientRect();
      const { mode, startX, startY, initRoi } = dragBoxRef.current;
      const dx = Math.round(((e.clientX - startX) / rect.width) * activeEntry.width);
      const dy = Math.round(((e.clientY - startY) / rect.height) * activeEntry.height);

      const nextRoi =
        mode === 'move'
          ? clampRoi(
              { ...initRoi, x: initRoi.x + dx, y: initRoi.y + dy },
              activeEntry.width,
              activeEntry.height
            )
          : clampRoi(
              { ...initRoi, width: Math.max(24, initRoi.width + dx), height: Math.max(16, initRoi.height + dy) },
              activeEntry.width,
              activeEntry.height
            );

      updateEntry(activeEntry.id, (prev) => ({
        ...prev,
        settings: { ...prev.settings, roi: nextRoi },
      }));
    };
    const onUp = () => {
      dragBoxRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [activeEntry, updateEntry]);

  const handleSeekVideo = useCallback(
    (entry: MetaVideoEntry, nextTime: number) => {
      const clamped = Math.max(0, Math.min(entry.duration, nextTime));
      updateEntry(entry.id, (prev) =>
        prev.kind === 'video' ? { ...prev, currentTime: clamped } : prev
      );

      const v = videoElRef.current;
      if (!v || v.readyState < 1) return;

      const token = ++seekTokenRef.current;
      const capture = () => {
        if (token !== seekTokenRef.current) return;
        try {
          const c = document.createElement('canvas');
          c.width = entry.width;
          c.height = entry.height;
          const cx = c.getContext('2d', { willReadFrequently: true })!;
          cx.drawImage(v, 0, 0, entry.width, entry.height);
          const imageData = cx.getImageData(0, 0, entry.width, entry.height);
          updateEntry(entry.id, (prev) => {
            if (prev.kind !== 'video') return prev;
            if (prev.settings.autoTrack) {
              const det = detectMetaAiWatermark(imageData, true);
              if (det.matchFound) {
                return {
                  ...prev,
                  imageData,
                  currentTime: clamped,
                  detection: det,
                  settings: { ...prev.settings, presetKey: det.presetKey, roi: det.roi },
                };
              }
            }
            return { ...prev, imageData, currentTime: clamped };
          });
        } catch {
          // ignore
        }
      };

      const onSeeked = () => {
        v.removeEventListener('seeked', onSeeked);
        capture();
      };
      v.addEventListener('seeked', onSeeked, { once: true });
      try {
        if (Math.abs(v.currentTime - clamped) < 0.01) {
          v.removeEventListener('seeked', onSeeked);
          capture();
        } else {
          v.currentTime = clamped;
        }
      } catch {
        v.removeEventListener('seeked', onSeeked);
      }
    },
    [updateEntry]
  );

  const updateActiveSettings = (patch: Partial<MetaAiSettings>) => {
    if (!activeEntry) return;
    updateEntry(activeEntry.id, (prev) => ({
      ...prev,
      settings: { ...prev.settings, ...patch },
    }));
  };

  const handleSelectPreset = (key: MetaAiPresetKey) => {
    if (!activeEntry) return;
    const roi = getMetaAiPresetRoi(key, activeEntry.width, activeEntry.height);
    updateActiveSettings({ presetKey: key, roi });
  };

  const handleAutoDetectAgain = () => {
    if (!activeEntry) return;
    const det = detectMetaAiWatermark(activeEntry.imageData, activeEntry.kind === 'video');
    updateEntry(activeEntry.id, (prev) => ({
      ...prev,
      detection: det,
      settings: { ...prev.settings, presetKey: det.presetKey, roi: det.roi },
    }));
    onNotify(`Auto-Detect: ${det.label} (${Math.round(det.score * 100)}%)`);
  };

  const handleRemoveEntry = (id: string) => {
    setEntries((prev) => {
      const target = prev.find((e) => e.id === id);
      if (target) {
        URL.revokeObjectURL(target.url);
        if (target.kind === 'video' && target.result) {
          URL.revokeObjectURL(target.result.url);
          URL.revokeObjectURL(target.result.originalUrl);
        }
      }
      const next = prev.filter((e) => e.id !== id);
      if (activeId === id) setActiveId(next[0]?.id ?? null);
      if (next.length === 0) setViewMode('editor');
      return next;
    });
  };

  const renderCleanImageBlob = async (entry: MetaImageEntry): Promise<Blob> => {
    const copy = new ImageData(new Uint8ClampedArray(entry.imageData.data), entry.width, entry.height);
    removeMetaAiWatermark(copy, entry.settings);
    const c = document.createElement('canvas');
    c.width = entry.width;
    c.height = entry.height;
    c.getContext('2d')!.putImageData(copy, 0, 0);
    const mime =
      exportFormat === 'png'
        ? 'image/png'
        : exportFormat === 'webp'
        ? 'image/webp'
        : 'image/jpeg';
    const quality = exportFormat === 'png' ? undefined : 0.96;
    const blob = await new Promise<Blob | null>((res) => c.toBlob(res, mime, quality));
    if (!blob) throw new Error('Không thể xuất ảnh.');
    return blob;
  };

  const handleDownloadImage = async (entry: MetaImageEntry) => {
    try {
      const blob = await renderCleanImageBlob(entry);
      const url = URL.createObjectURL(blob);
      const ext = exportFormat === 'jpeg' ? 'jpg' : exportFormat;
      const baseName = entry.name.replace(/\.[^.]+$/, '');
      const a = document.createElement('a');
      a.href = url;
      a.download = `clean_meta_${baseName}.${ext}`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      onNotify(`Đã tải ảnh sạch "${baseName}.${ext}" (đã tự xóa metadata AI)!`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi khi xuất ảnh.');
    }
  };

  const handleDownloadAllImagesZip = async () => {
    const imgEntries = entries.filter((e): e is MetaImageEntry => e.kind === 'image');
    if (imgEntries.length === 0) return;
    setIsZipping(true);
    try {
      const zip = new JSZip();
      const ext = exportFormat === 'jpeg' ? 'jpg' : exportFormat;
      for (const entry of imgEntries) {
        const blob = await renderCleanImageBlob(entry);
        const baseName = entry.name.replace(/\.[^.]+$/, '');
        zip.file(`clean_meta_${baseName}.${ext}`, blob);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `AuraErase_MetaAI_${imgEntries.length}_Images.zip`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 6000);
      onNotify(`Đã tải gói ZIP gồm ${imgEntries.length} ảnh sạch Meta AI!`);
    } finally {
      setIsZipping(false);
    }
  };

  const handleExportVideo = async (entry: MetaVideoEntry) => {
    if (entry.result) {
      URL.revokeObjectURL(entry.result.url);
      URL.revokeObjectURL(entry.result.originalUrl);
    }

    setIsExportingVideo(true);
    setExportPct(0);
    setExportFrames(0);
    setExportPhase('Đang khởi tạo WebCodecs H.264...');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const roi = clampRoi(entry.settings.roi, entry.width, entry.height);
      const res = await exportMetaAiCleanedVideoMp4(
        entry.file,
        { ...entry.settings, roi },
        (pct, count, phase) => {
          setExportPct(pct);
          setExportFrames(count);
          setExportPhase(phase);
        },
        controller.signal
      );

      updateEntry(entry.id, (prev) => (prev.kind === 'video' ? { ...prev, result: res } : prev));
      setViewMode('result');
      onNotify(
        res.hasAudio
          ? 'Đã xóa logo Meta AI trên video MP4 thành công (giữ nguyên âm thanh gốc)!'
          : 'Đã xóa logo Meta AI trên video MP4 thành công!'
      );
    } catch (err) {
      if (controller.signal.aborted) {
        onNotify('Đã dừng xuất video.');
      } else {
        onNotify(err instanceof Error ? err.message : 'Lỗi khi xuất video.');
      }
    } finally {
      setIsExportingVideo(false);
      abortRef.current = null;
    }
  };

  const handleDownloadVideo = (entry: MetaVideoEntry) => {
    if (!entry.result) return;
    const baseName = entry.name.replace(/\.[^.]+$/, '');
    const a = document.createElement('a');
    a.href = entry.result.url;
    a.download = `clean_meta_${baseName}.mp4`;
    a.click();
  };

  const imageCount = entries.filter((e) => e.kind === 'image').length;

  // Empty Dropzone
  if (!activeEntry) {
    return (
      <section className="dropzone-stage">
        <div className="hero-header">
          <div className="hero-pill">
            <InfinityIcon size={14} />
            <span>Meta AI Auto-Remover · Ảnh (Hàng Loạt) &amp; Video MP4 H.264</span>
          </div>
          <h1 className="hero-title">
            Xóa Logo <span>Meta AI</span> tự động
          </h1>
          <p className="hero-desc">
            Tự động nhận diện nhãn <strong>&ldquo;Imagined with AI&rdquo;</strong>, logo{' '}
            <strong>Meta AI</strong> góc dưới-trái / dưới-phải trên ảnh &amp; video từ Meta AI,
            WhatsApp, Instagram và Facebook. Tẩy thông minh theo từng nét chữ (giữ nguyên nền giữa
            các ký tự) và tự động loại bỏ metadata AI (C2PA / IPTC).
          </p>
        </div>

        <label
          className={`dropzone-card glass-panel ${isDraggingFile ? 'dragging' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingFile(true);
          }}
          onDragLeave={() => setIsDraggingFile(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingFile(false);
            if (e.dataTransfer.files?.length) void handleFiles(e.dataTransfer.files);
          }}
        >
          <input
            type="file"
            accept="image/*,video/*"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) void handleFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <div className="dropzone-visual">
            {isLoadingFiles ? (
              <Loader2 size={34} color="var(--accent-2)" className="spin" />
            ) : (
              <UploadCloud size={34} color="var(--accent-2)" />
            )}
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 6 }}>
              {isLoadingFiles
                ? 'Đang phân tích & tự quét logo Meta AI...'
                : 'Kéo thả Ảnh hoặc Video Meta AI vào đây'}
            </div>
            <div style={{ fontSize: 13.5, color: 'var(--text-secondary)' }}>
              Chọn 1 hoặc nhiều Ảnh (PNG · JPG · WebP) hoặc Video (MP4 · WebM · MOV)
            </div>
          </div>
          <div className="format-chips">
            <span className="format-chip">Imagined with AI</span>
            <span className="format-chip">Meta AI Badge</span>
            <span className="format-chip">Smart Stroke Mask</span>
            <span className="format-chip">Xóa Metadata AI</span>
            <span className="format-chip">MP4 H.264 + Audio</span>
          </div>
        </label>

        <div className="feature-strip">
          <div className="feature-item">
            <Scan size={15} color="#00c6ff" />
            <span>Tự động nhận diện vị trí &amp; màu vòng Meta AI</span>
          </div>
          <div className="feature-item">
            <Layers size={15} color="#a033ff" />
            <span>Hỗ trợ xóa hàng loạt nhiều ảnh + tải ZIP</span>
          </div>
          <div className="feature-item">
            <Volume2 size={15} color="#34d399" />
            <span>Video giữ nguyên 100% âm thanh gốc</span>
          </div>
          <div className="feature-item">
            <ShieldCheck size={15} color="#38bdf8" />
            <span>
              {isWebCodecsVideoSupported()
                ? 'Xử lý 100% cục bộ · Sẵn sàng WebCodecs'
                : 'Khuyên dùng Chrome / Edge desktop cho video'}
            </span>
          </div>
        </div>
      </section>
    );
  }

  const isVideo = activeEntry.kind === 'video';
  const roi = clampRoi(activeEntry.settings.roi, activeEntry.width, activeEntry.height);
  const origFrameUrl = (() => {
    if (!peeking) return '';
    if (!isVideo) return activeEntry.url;
    const c = document.createElement('canvas');
    c.width = activeEntry.width;
    c.height = activeEntry.height;
    c.getContext('2d')!.putImageData(activeEntry.imageData, 0, 0);
    return c.toDataURL('image/jpeg', 0.9);
  })();

  return (
    <>
      <input
        ref={addMoreRef}
        type="file"
        accept="image/*,video/*"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) void handleFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {isVideo && (
        <video
          ref={videoElRef}
          src={activeEntry.url}
          muted
          playsInline
          preload="auto"
          style={{ display: 'none' }}
        />
      )}

      <div className="studio-grid">
        {/* Left Main Stage */}
        <div className="canvas-stage-panel glass-panel">
          <div className="tuner-status-strip">
            <div className="detect-pill">
              <Scan
                size={14}
                color={activeEntry.detection.matchFound ? '#34d399' : '#fbbf24'}
              />
              <span>
                <strong>{activeEntry.name}</strong> ·{' '}
                {activeEntry.detection.matchFound ? (
                  <span style={{ color: '#34d399' }}>
                    {activeEntry.detection.label} ({Math.round(activeEntry.detection.score * 100)}%)
                  </span>
                ) : (
                  <span>{activeEntry.detection.label} (kéo khung để chỉnh)</span>
                )}
              </span>
            </div>

            <div className="hud-group">
              {isVideo && activeEntry.result && (
                <button
                  type="button"
                  className={`hud-btn ${viewMode === 'result' ? 'active' : ''}`}
                  onClick={() => setViewMode((m) => (m === 'result' ? 'editor' : 'result'))}
                >
                  <Play size={14} />
                  <span>{viewMode === 'result' ? 'Về Chỉnh Sửa' : 'Xem Video Đã Xóa'}</span>
                </button>
              )}
              {viewMode === 'editor' && (
                <>
                  <button
                    type="button"
                    className={`hud-btn ${showGuideBox ? 'active' : ''}`}
                    onClick={() => setShowGuideBox((v) => !v)}
                  >
                    <Focus size={14} />
                    <span>Khung vị trí</span>
                  </button>
                  <button
                    type="button"
                    className={`hud-btn ${showMaskTint ? 'active' : ''}`}
                    onClick={() => setShowMaskTint((v) => !v)}
                  >
                    <Eye size={14} />
                    <span>Xem mask</span>
                  </button>
                </>
              )}
              <button
                type="button"
                className="hud-btn"
                disabled={isLoadingFiles || isExportingVideo}
                onClick={() => addMoreRef.current?.click()}
              >
                <Plus size={14} />
                <span>Thêm tệp</span>
              </button>
            </div>
          </div>

          {isVideo && viewMode === 'result' && activeEntry.result ? (
            <div style={{ padding: 20, flex: 1, display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="video-compare-grid">
                <div className="video-result-box">
                  <div className="zoom-card-head">
                    <span className="dot blue" />
                    <span>Video Gốc (Có Logo Meta AI)</span>
                  </div>
                  <video src={activeEntry.result.originalUrl} controls playsInline />
                </div>
                <div className="video-result-box clean">
                  <div className="zoom-card-head">
                    <span className="dot green" />
                    <span>Video Đã Xóa Logo (MP4 Sạch)</span>
                  </div>
                  <video src={activeEntry.result.url} controls playsInline />
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: 10 }}>
                <button
                  type="button"
                  className="btn btn-success"
                  onClick={() => handleDownloadVideo(activeEntry)}
                >
                  <Download size={16} />
                  <span>Tải Video Sạch (.MP4)</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setViewMode('editor')}
                >
                  <span>Chỉnh lại khung</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="canvas-viewport" style={{ padding: 18 }}>
                <div
                  ref={frameBoxRef}
                  className="canvas-frame-wrapper"
                  style={{
                    width: 'min(100%, 840px)',
                    aspectRatio: `${activeEntry.width} / ${activeEntry.height}`,
                  }}
                >
                  {(peeking ? origFrameUrl : cleanedPreviewUrl) && (
                    <img
                      src={peeking ? origFrameUrl : cleanedPreviewUrl!}
                      alt={activeEntry.name}
                      className="canvas-img"
                      style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                    />
                  )}

                  {showGuideBox && (
                    <div
                      className="roi-box"
                      style={{
                        left: `${(roi.x / activeEntry.width) * 100}%`,
                        top: `${(roi.y / activeEntry.height) * 100}%`,
                        width: `${(roi.width / activeEntry.width) * 100}%`,
                        height: `${(roi.height / activeEntry.height) * 100}%`,
                      }}
                      title="Kéo khung để di chuyển vùng xóa logo Meta AI"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        dragBoxRef.current = {
                          mode: 'move',
                          startX: e.clientX,
                          startY: e.clientY,
                          initRoi: roi,
                        };
                      }}
                    >
                      <div className="roi-label">
                        ∞ {roi.width}×{roi.height}px
                      </div>
                      <div
                        className="roi-resize-handle"
                        title="Kéo góc để thay đổi kích thước khung"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          dragBoxRef.current = {
                            mode: 'resize',
                            startX: e.clientX,
                            startY: e.clientY,
                            initRoi: roi,
                          };
                        }}
                      />
                    </div>
                  )}
                </div>
              </div>

              {/* Video Frame Scrubber */}
              {isVideo && (
                <div className="brush-timeline-bar">
                  <div className="brush-timeline-label">
                    <Clock size={13} color="var(--accent-2)" />
                    <span>Khung hình</span>
                    <strong>{formatTimeSec(activeEntry.currentTime)}</strong>
                    <span style={{ color: 'var(--text-muted)' }}>
                      / {formatTimeSec(activeEntry.duration)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0.1, activeEntry.duration)}
                    step={0.05}
                    value={activeEntry.currentTime}
                    disabled={isExportingVideo}
                    className="studio-slider"
                    style={{ flex: 1 }}
                    onChange={(e) => handleSeekVideo(activeEntry, Number(e.target.value))}
                  />
                </div>
              )}

              {/* Dual Zoom Comparison */}
              <div className="dual-zoom-bar">
                <div className="zoom-card">
                  <div className="zoom-card-head">
                    <span className="dot blue" />
                    <span>Góc Logo GỐC (Phóng to)</span>
                  </div>
                  <canvas
                    ref={zoomOrigRef}
                    width={320}
                    height={140}
                    style={{ width: 260, height: 114, imageRendering: 'auto' }}
                  />
                </div>

                <div className="zoom-card clean">
                  <div className="zoom-card-head">
                    <span className="dot green" />
                    <span>Góc Logo ĐÃ XÓA (Xem trước)</span>
                  </div>
                  <canvas
                    ref={zoomCleanRef}
                    width={320}
                    height={140}
                    style={{ width: 260, height: 114, imageRendering: 'auto' }}
                  />
                </div>
              </div>

              {/* Bottom HUD */}
              <div className="canvas-hud">
                <div className="hud-group">
                  <button
                    type="button"
                    className={`hud-btn ${peeking ? 'active' : ''}`}
                    onPointerDown={() => setPeeking(true)}
                    onPointerUp={() => setPeeking(false)}
                    onPointerLeave={() => setPeeking(false)}
                  >
                    <Eye size={14} />
                    <span>Giữ xem gốc</span>
                  </button>
                </div>

                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  Kéo khung xanh để di chuyển · Kéo chấm trắng góc dưới-phải để co giãn
                </div>
              </div>

              {/* Batch Thumbnail Strip */}
              {entries.length > 1 && (
                <div className="meta-thumb-strip">
                  {entries.map((it) => (
                    <div
                      key={it.id}
                      className={`meta-thumb-card ${it.id === activeEntry.id ? 'active' : ''}`}
                      onClick={() => {
                        setActiveId(it.id);
                        setViewMode('editor');
                      }}
                    >
                      <img src={it.thumbUrl} alt={it.name} />
                      <span className="meta-thumb-badge">
                        {it.kind === 'video' ? <Film size={10} /> : <ImageIcon size={10} />}
                      </span>
                      <button
                        type="button"
                        className="meta-thumb-remove"
                        aria-label="Xóa khỏi danh sách"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveEntry(it.id);
                        }}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="thumb-add-btn"
                    onClick={() => addMoreRef.current?.click()}
                    title="Thêm ảnh hoặc video"
                  >
                    <Plus size={18} />
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {/* Right Inspector Panel */}
        <aside className="inspector-panel glass-panel">
          <div className="inspector-section">
            <div className="section-label">
              <span>Vị trí Logo Meta AI</span>
            </div>
            {isVideo && (
              <div className="toggle-row" style={{ marginBottom: 4 }}>
                <span style={{ fontSize: 12 }}>
                  <strong>Tự bám logo nhảy vị trí</strong>
                  <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', fontWeight: 400 }}>
                    Bám Trên-Phải 25% ↔ Dưới-Trái 75% mỗi khung hình
                  </div>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={activeEntry.settings.autoTrack}
                  disabled={isExportingVideo}
                  className={`switch ${activeEntry.settings.autoTrack ? 'on' : ''}`}
                  onClick={() =>
                    updateActiveSettings({ autoTrack: !activeEntry.settings.autoTrack })
                  }
                >
                  <span className="switch-knob" />
                </button>
              </div>
            )}
            <div className="enhance-preset-grid">
              {META_AI_PRESETS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  disabled={isExportingVideo}
                  className={`algo-pill ${
                    activeEntry.settings.presetKey === p.key ? 'active' : ''
                  }`}
                  onClick={() => handleSelectPreset(p.key)}
                >
                  <strong>{p.name}</strong>
                  <span>{p.shortDesc}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ padding: '8px 10px', fontSize: 12, marginTop: 4 }}
              disabled={isExportingVideo}
              onClick={handleAutoDetectAgain}
            >
              <Scan size={14} color="var(--accent-2)" />
              <span>Tự động quét lại (Auto-Detect)</span>
            </button>
          </div>

          <div className="inspector-section">
            <div className="section-label">
              <span>Chế độ tách vùng tẩy</span>
            </div>
            <div className="enhance-preset-grid">
              {(
                [
                  {
                    id: 'smart-mask' as MetaAiMaskMode,
                    title: 'Theo nét chữ',
                    sub: 'Giữ nền giữa chữ',
                  },
                  {
                    id: 'full-box' as MetaAiMaskMode,
                    title: 'Toàn bộ khung',
                    sub: 'Tốt cho nền mờ / video',
                  },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  disabled={isExportingVideo}
                  className={`algo-pill ${activeEntry.settings.maskMode === m.id ? 'active' : ''}`}
                  onClick={() => updateActiveSettings({ maskMode: m.id })}
                >
                  <strong>{m.title}</strong>
                  <span>{m.sub}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="inspector-section">
            {activeEntry.settings.maskMode === 'smart-mask' && (
              <>
                <div className="slider-row">
                  <div className="slider-header">
                    <span>Độ nhạy tách chữ (Sensitivity)</span>
                    <span className="slider-val">
                      {Math.round(activeEntry.settings.sensitivity * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={15}
                    max={90}
                    value={Math.round(activeEntry.settings.sensitivity * 100)}
                    disabled={isExportingVideo}
                    className="studio-slider"
                    onChange={(e) =>
                      updateActiveSettings({ sensitivity: Number(e.target.value) / 100 })
                    }
                  />
                </div>

                <div className="slider-row" style={{ marginTop: 4 }}>
                  <div className="slider-header">
                    <span>Mở rộng viền nét (Dilate)</span>
                    <span className="slider-val">{activeEntry.settings.dilateRadius}px</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={4}
                    value={activeEntry.settings.dilateRadius}
                    disabled={isExportingVideo}
                    className="studio-slider"
                    onChange={(e) =>
                      updateActiveSettings({ dilateRadius: Number(e.target.value) })
                    }
                  />
                </div>
              </>
            )}

            <div className="slider-row" style={{ marginTop: 4 }}>
              <div className="slider-header">
                <span>Làm mịn viền (Feather)</span>
                <span className="slider-val">{activeEntry.settings.featherRadius}px</span>
              </div>
              <input
                type="range"
                min={0}
                max={6}
                value={activeEntry.settings.featherRadius}
                disabled={isExportingVideo}
                className="studio-slider"
                onChange={(e) => updateActiveSettings({ featherRadius: Number(e.target.value) })}
              />
            </div>

            <div className="toggle-row" style={{ marginTop: 6 }}>
              <span>Tái tạo vân nền (Patch Texture)</span>
              <button
                type="button"
                role="switch"
                aria-checked={activeEntry.settings.textureRefine}
                disabled={isExportingVideo}
                className={`switch ${activeEntry.settings.textureRefine ? 'on' : ''}`}
                onClick={() =>
                  updateActiveSettings({ textureRefine: !activeEntry.settings.textureRefine })
                }
              >
                <span className="switch-knob" />
              </button>
            </div>
          </div>

          {!isVideo && (
            <div className="inspector-section">
              <div className="section-label">
                <span>Định dạng xuất ảnh</span>
              </div>
              <div className="enhance-denoise-row" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                {(['png', 'jpeg', 'webp'] as const).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    className={`micro-pill-btn enhance-scale-btn ${
                      exportFormat === fmt ? 'active' : ''
                    }`}
                    onClick={() => setExportFormat(fmt)}
                  >
                    {fmt.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
          )}

          {isVideo && isExportingVideo && (
            <div className="inspector-section">
              <div className="slider-header">
                <span>{exportPhase || 'Đang xử lý video...'}</span>
                <span className="slider-val">{exportPct}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${exportPct}%` }} />
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                Đã xử lý {exportFrames} khung hình · WebCodecs H.264 cục bộ
              </div>
            </div>
          )}

          <div className="synthid-note-box">
            <ShieldCheck size={15} color="#38bdf8" style={{ flexShrink: 0, marginTop: 1 }} />
            <span>
              Tệp xuất ra được tái tạo trực tiếp qua Canvas / WebCodecs nên{' '}
              <strong>tự động loại bỏ metadata C2PA / IPTC / EXIF</strong> của Meta AI.
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 'auto' }}>
            {isVideo ? (
              <>
                {isExportingVideo ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-lg"
                    style={{ borderColor: 'rgba(244, 63, 94, 0.45)', color: '#fda4af' }}
                    onClick={() => abortRef.current?.abort()}
                  >
                    <StopCircle size={17} />
                    <span>Dừng xuất video</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary btn-lg"
                    onClick={() => void handleExportVideo(activeEntry)}
                  >
                    <Sparkles size={17} />
                    <span>Xuất Video Sạch (.MP4)</span>
                  </button>
                )}
                {activeEntry.result && !isExportingVideo && (
                  <button
                    type="button"
                    className="btn btn-success btn-lg"
                    onClick={() => handleDownloadVideo(activeEntry)}
                  >
                    <Download size={16} />
                    <span>Tải Video Sạch (.MP4)</span>
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-success btn-lg"
                  onClick={() => void handleDownloadImage(activeEntry)}
                >
                  <Download size={16} />
                  <span>Tải Ảnh Sạch (.{exportFormat.toUpperCase()})</span>
                </button>
                {imageCount >= 2 && (
                  <button
                    type="button"
                    className="btn btn-primary btn-lg"
                    disabled={isZipping}
                    onClick={() => void handleDownloadAllImagesZip()}
                  >
                    {isZipping ? <Loader2 size={15} className="spin" /> : <Download size={15} />}
                    <span>Tải tất cả {imageCount} ảnh (ZIP)</span>
                  </button>
                )}
              </>
            )}
          </div>
        </aside>
      </div>
    </>
  );
};
