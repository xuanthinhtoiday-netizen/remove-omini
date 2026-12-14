import {
  Clock,
  Columns2,
  Cpu,
  Download,
  Eye,
  Film,
  Image as ImageIcon,
  Loader2,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  StopCircle,
  UploadCloud,
  Volume2,
  Wand2,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_ENHANCE_SETTINGS,
  ENHANCE_PRESETS,
  WebGLEnhancePipeline,
  computeOutputDimensions,
  enhanceImageFallback2D,
  isWebGL2Supported,
  type EnhancePreset,
  type EnhanceSettings,
} from '../engine/enhanceEngine';
import {
  exportEnhancedVideoMp4,
  grabBestVideoPreviewFrame,
  isWebCodecsVideoSupported,
  type VideoExportResult,
} from '../engine/mediabunnyVideo';

interface EnhanceStudioProps {
  onNotify: (msg: string) => void;
}

interface ImageEnhanceSource {
  kind: 'image';
  file: File;
  url: string;
  name: string;
  width: number;
  height: number;
  element: HTMLImageElement;
}

interface VideoEnhanceSource {
  kind: 'video';
  file: File;
  url: string;
  name: string;
  width: number;
  height: number;
  duration: number;
  currentTime: number;
  frameUrl: string;
  frameCanvas: HTMLCanvasElement;
}

type EnhanceSource = ImageEnhanceSource | VideoEnhanceSource;

const SCALE_OPTIONS = [1, 1.5, 2, 3, 4] as const;
const DENOISE_OPTIONS: Array<{ val: 0 | 1 | 2 | 3; label: string }> = [
  { val: 0, label: 'Tắt' },
  { val: 1, label: 'Nhẹ' },
  { val: 2, label: 'Vừa' },
  { val: 3, label: 'Mạnh' },
];

function formatTimeSec(sec: number): string {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

function imageDataToCanvasAndUrl(imageData: ImageData): {
  canvas: HTMLCanvasElement;
  url: string;
} {
  const c = document.createElement('canvas');
  c.width = imageData.width;
  c.height = imageData.height;
  c.getContext('2d')!.putImageData(imageData, 0, 0);
  return { canvas: c, url: c.toDataURL('image/png') };
}

export const EnhanceStudio: React.FC<EnhanceStudioProps> = ({ onNotify }) => {
  const [source, setSource] = useState<EnhanceSource | null>(null);
  const [settings, setSettings] = useState<EnhanceSettings>(DEFAULT_ENHANCE_SETTINGS);
  const [exportFormat, setExportFormat] = useState<'png' | 'jpeg' | 'webp'>('png');
  const [enhancedPreviewUrl, setEnhancedPreviewUrl] = useState<string | null>(null);
  const [renderMs, setRenderMs] = useState<number>(0);

  const [splitPct, setSplitPct] = useState(50);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [peeking, setPeeking] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [isLoadingFile, setIsLoadingFile] = useState(false);
  const [isExportingImage, setIsExportingImage] = useState(false);

  // Video export state
  const [viewMode, setViewMode] = useState<'preview' | 'result'>('preview');
  const [isExportingVideo, setIsExportingVideo] = useState(false);
  const [exportPct, setExportPct] = useState(0);
  const [exportFrames, setExportFrames] = useState(0);
  const [exportPhase, setExportPhase] = useState('');
  const [videoResult, setVideoResult] = useState<VideoExportResult | null>(null);

  const pipelineRef = useRef<WebGLEnhancePipeline | null>(null);
  const frameBoxRef = useRef<HTMLDivElement | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const seekTokenRef = useRef(0);
  const sourceRef = useRef<EnhanceSource | null>(null);
  const videoResultRef = useRef<VideoExportResult | null>(null);

  useEffect(() => {
    sourceRef.current = source;
  }, [source]);

  useEffect(() => {
    videoResultRef.current = videoResult;
  }, [videoResult]);

  // Cleanup GPU pipeline & object URLs on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      pipelineRef.current?.dispose();
      pipelineRef.current = null;
      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
      if (videoResultRef.current) {
        URL.revokeObjectURL(videoResultRef.current.url);
        URL.revokeObjectURL(videoResultRef.current.originalUrl);
      }
    };
  }, []);

  const getPipeline = useCallback((): WebGLEnhancePipeline | null => {
    if (pipelineRef.current) return pipelineRef.current;
    if (!isWebGL2Supported()) return null;
    try {
      pipelineRef.current = new WebGLEnhancePipeline();
      return pipelineRef.current;
    } catch {
      return null;
    }
  }, []);

  const revokeVideoResult = useCallback(() => {
    setVideoResult((prev) => {
      if (prev) {
        URL.revokeObjectURL(prev.url);
        URL.revokeObjectURL(prev.originalUrl);
      }
      return null;
    });
  }, []);

  const outDims = useMemo(() => {
    if (!source) return { width: 0, height: 0, clamped: false };
    const isVid = source.kind === 'video';
    return computeOutputDimensions(
      source.width,
      source.height,
      settings.scale,
      isVid ? 3840 : 4096,
      isVid
    );
  }, [source, settings.scale]);

  const handleFile = async (file: File) => {
    const isImg = file.type.startsWith('image/');
    const isVid = file.type.startsWith('video/');
    if (!isImg && !isVid) {
      onNotify('Vui lòng chọn file ảnh (PNG, JPG, WebP) hoặc video (MP4, WebM, MOV).');
      return;
    }

    abortRef.current?.abort();
    setIsExportingVideo(false);
    setExportPct(0);
    setExportFrames(0);
    setExportPhase('');
    revokeVideoResult();
    setViewMode('preview');
    setSplitPct(50);

    if (isImg) {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
        setSource({
          kind: 'image',
          file,
          url,
          name: file.name,
          width: img.naturalWidth,
          height: img.naturalHeight,
          element: img,
        });
        onNotify(`Đã tải ảnh "${file.name}" (${img.naturalWidth}×${img.naturalHeight}).`);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        onNotify('Không thể đọc file ảnh này.');
      };
      img.src = url;
      return;
    }

    setIsLoadingFile(true);
    try {
      const frame = await grabBestVideoPreviewFrame(file);
      const url = URL.createObjectURL(file);
      const { canvas: frameCanvas, url: frameUrl } = imageDataToCanvasAndUrl(frame.imageData);
      const initTime =
        frame.timestamp ?? Math.min(frame.duration * 0.35, Math.max(0, frame.duration - 0.05));

      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
      setSource({
        kind: 'video',
        file,
        url,
        name: file.name,
        width: frame.width,
        height: frame.height,
        duration: frame.duration,
        currentTime: initTime,
        frameUrl,
        frameCanvas,
      });
      onNotify(
        `Đã tải video "${file.name}" (${frame.width}×${frame.height}). Kéo thanh so sánh để xem độ nét!`
      );
    } catch (err) {
      onNotify(
        `Không thể đọc video "${file.name}": ${err instanceof Error ? err.message : 'Lỗi file'}`
      );
    } finally {
      setIsLoadingFile(false);
    }
  };

  // Real-time GPU preview whenever source or enhancement settings change
  useEffect(() => {
    if (!source || viewMode !== 'preview') return;
    let cancelled = false;

    const rafId = requestAnimationFrame(() => {
      if (cancelled) return;
      const t0 = performance.now();
      // Cap live preview canvas at 2048px for snappy 60fps slider feedback; full resolution used on export
      const prevDims = computeOutputDimensions(
        source.width,
        source.height,
        settings.scale,
        2048,
        false
      );

      const srcEl = source.kind === 'image' ? source.element : source.frameCanvas;
      const pipeline = getPipeline();
      let rendered: HTMLCanvasElement;
      if (pipeline) {
        rendered = pipeline.render(
          srcEl,
          source.width,
          source.height,
          prevDims.width,
          prevDims.height,
          settings
        );
      } else {
        rendered = enhanceImageFallback2D(srcEl, prevDims.width, prevDims.height, settings);
      }

      const dataUrl = rendered.toDataURL('image/jpeg', 0.94);
      if (!cancelled) {
        setEnhancedPreviewUrl(dataUrl);
        setRenderMs(Math.max(1, Math.round(performance.now() - t0)));
      }
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [source, settings, viewMode, getPipeline]);

  // Interactive Before/After split divider drag
  useEffect(() => {
    if (!draggingSplit) return;
    const onMove = (e: PointerEvent) => {
      const box = frameBoxRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      setSplitPct(Math.max(2, Math.min(98, pct)));
    };
    const onUp = () => setDraggingSplit(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [draggingSplit]);

  const handleSeekVideo = useCallback((nextTime: number) => {
    const cur = sourceRef.current;
    if (!cur || cur.kind !== 'video') return;
    const clamped = Math.max(0, Math.min(cur.duration, nextTime));
    setSource((prev) =>
      prev && prev.kind === 'video' ? { ...prev, currentTime: clamped } : prev
    );

    const v = videoElRef.current;
    if (!v || v.readyState < 1) return;

    const token = ++seekTokenRef.current;
    const capture = () => {
      if (token !== seekTokenRef.current) return;
      try {
        const c = document.createElement('canvas');
        c.width = cur.width;
        c.height = cur.height;
        const cx = c.getContext('2d')!;
        cx.drawImage(v, 0, 0, cur.width, cur.height);
        const frameUrl = c.toDataURL('image/png');
        setSource((prev) =>
          prev && prev.kind === 'video'
            ? { ...prev, frameUrl, frameCanvas: c, currentTime: clamped }
            : prev
        );
      } catch {
        // ignore seek capture error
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
  }, []);

  const handleSelectPreset = (presetId: EnhancePreset) => {
    const found = ENHANCE_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    setSettings((prev) => ({
      ...prev,
      preset: presetId,
      ...found.defaults,
    }));
  };

  const handleDownloadImage = async () => {
    if (!source || source.kind !== 'image') return;
    setIsExportingImage(true);
    await new Promise((r) => requestAnimationFrame(r));

    try {
      const target = computeOutputDimensions(source.width, source.height, settings.scale, 4096, false);
      const pipeline = getPipeline();
      const rendered = pipeline
        ? pipeline.render(
            source.element,
            source.width,
            source.height,
            target.width,
            target.height,
            settings
          )
        : enhanceImageFallback2D(source.element, target.width, target.height, settings);

      const mime =
        exportFormat === 'png'
          ? 'image/png'
          : exportFormat === 'webp'
          ? 'image/webp'
          : 'image/jpeg';
      const ext = exportFormat === 'jpeg' ? 'jpg' : exportFormat;
      const quality = exportFormat === 'png' ? undefined : 0.95;

      const blob = await new Promise<Blob | null>((res) => rendered.toBlob(res, mime, quality));
      if (!blob) throw new Error('Không thể xuất ảnh.');

      const url = URL.createObjectURL(blob);
      const baseName = source.name.replace(/\.[^.]+$/, '');
      const a = document.createElement('a');
      a.href = url;
      a.download = `enhanced_${settings.scale}x_${baseName}.${ext}`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      onNotify(`Đã tải ảnh làm nét ${target.width}×${target.height} (.${ext.toUpperCase()})!`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi khi xuất ảnh.');
    } finally {
      setIsExportingImage(false);
    }
  };

  const handleExportVideo = async () => {
    if (!source || source.kind !== 'video') return;
    revokeVideoResult();
    setIsExportingVideo(true);
    setExportPct(0);
    setExportFrames(0);
    setExportPhase('Đang khởi tạo WebGL2 GPU & WebCodecs H.264...');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await exportEnhancedVideoMp4(
        source.file,
        settings,
        (pct, count, phase) => {
          setExportPct(pct);
          setExportFrames(count);
          setExportPhase(phase);
        },
        controller.signal
      );

      setVideoResult(res);
      setViewMode('result');
      onNotify(
        res.hasAudio
          ? `Đã xuất video làm nét ${res.width}×${res.height} thành công (giữ nguyên âm thanh gốc)!`
          : `Đã xuất video làm nét ${res.width}×${res.height} thành công!`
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

  const handleDownloadVideo = () => {
    if (!source || !videoResult) return;
    const baseName = source.name.replace(/\.[^.]+$/, '');
    const a = document.createElement('a');
    a.href = videoResult.url;
    a.download = `enhanced_${settings.scale}x_${baseName}.mp4`;
    a.click();
  };

  const webglReady = useMemo(() => isWebGL2Supported(), []);

  // Empty Dropzone
  if (!source) {
    return (
      <section className="dropzone-stage">
        <div className="hero-header">
          <div className="hero-pill">
            <Wand2 size={14} />
            <span>Waifu2x / Anime4K / FidelityFX CAS · WebGL2 GPU 100% Trình Duyệt</span>
          </div>
          <h1 className="hero-title">
            Làm Nét &amp; Nâng Cấp <span>Ảnh &amp; Video</span> lên 4K
          </h1>
          <p className="hero-desc">
            Lấy cảm hứng từ <strong>waifu2x-extension-gui</strong> (Anime4K, Waifu2x Denoise,
            Contrast Adaptive Sharpening) nhưng chạy <strong>100% trực tiếp bằng GPU WebGL2</strong>{' '}
            ngay trên trình duyệt — tăng độ phân giải đến <strong>4x</strong>, khử nhiễu nén &amp;
            xuất video <strong>MP4 H.264</strong> giữ nguyên âm thanh gốc.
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
            const f = e.dataTransfer.files?.[0];
            if (f) void handleFile(f);
          }}
        >
          <input
            type="file"
            accept="image/*,video/*"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
              e.target.value = '';
            }}
          />
          <div className="dropzone-visual">
            {isLoadingFile ? (
              <Loader2 size={34} color="var(--accent-2)" className="spin" />
            ) : (
              <UploadCloud size={34} color="var(--accent-2)" />
            )}
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 6 }}>
              {isLoadingFile
                ? 'Đang trích xuất khung hình video...'
                : 'Kéo thả Ảnh hoặc Video cần làm nét vào đây'}
            </div>
            <div style={{ fontSize: 13.5, color: 'var(--text-secondary)' }}>
              Hỗ trợ Ảnh (PNG · JPG · WebP) &amp; Video (MP4 · WebM · MOV) · Xem trước trực tiếp 60fps
            </div>
          </div>
          <div className="format-chips">
            <span className="format-chip">Anime4K v4</span>
            <span className="format-chip">Waifu2x Denoise</span>
            <span className="format-chip">FidelityFX CAS</span>
            <span className="format-chip">Upscale 1x – 4x</span>
            <span className="format-chip">MP4 H.264 + Audio</span>
          </div>
        </label>

        <div className="feature-strip">
          <div className="feature-item">
            <Cpu size={15} color="#22d3ee" />
            <span>
              {webglReady
                ? 'GPU WebGL2 đã sẵn sàng tăng tốc'
                : 'Chế độ tương thích Canvas 2D'}
            </span>
          </div>
          <div className="feature-item">
            <Columns2 size={15} color="#34d399" />
            <span>So sánh trực tiếp Trước / Sau 60fps</span>
          </div>
          <div className="feature-item">
            <Volume2 size={15} color="#38bdf8" />
            <span>Video xuất MP4 giữ nguyên 100% âm thanh</span>
          </div>
          <div className="feature-item">
            <ShieldCheck size={15} color="#a78bfa" />
            <span>
              {isWebCodecsVideoSupported()
                ? 'WebCodecs H.264 sẵn sàng'
                : 'Khuyên dùng Chrome / Edge desktop cho video'}
            </span>
          </div>
        </div>
      </section>
    );
  }

  const isVideo = source.kind === 'video';
  const origSrc = isVideo ? source.frameUrl : source.url;
  const activePresetMeta = ENHANCE_PRESETS.find((p) => p.id === settings.preset)!;

  return (
    <div className="studio-grid">
      {isVideo && (
        <video
          ref={videoElRef}
          src={source.url}
          muted
          playsInline
          preload="auto"
          style={{ display: 'none' }}
        />
      )}

      {/* Left Main Stage */}
      <div className="canvas-stage-panel glass-panel">
        <div className="tuner-status-strip">
          <div className="detect-pill">
            {isVideo ? (
              <Film size={14} color="var(--accent-2)" />
            ) : (
              <ImageIcon size={14} color="var(--accent-2)" />
            )}
            <span>
              <strong>{source.name}</strong> · {source.width}×{source.height} →{' '}
              <span style={{ color: '#34d399', fontWeight: 600 }}>
                {outDims.width}×{outDims.height} ({settings.scale}x)
              </span>
              {renderMs > 0 && viewMode === 'preview' ? (
                <span style={{ color: 'var(--text-muted)' }}> · GPU {renderMs}ms</span>
              ) : null}
            </span>
          </div>

          <div className="hud-group">
            {isVideo && videoResult && (
              <button
                type="button"
                className={`hud-btn ${viewMode === 'result' ? 'active' : ''}`}
                onClick={() => setViewMode((m) => (m === 'result' ? 'preview' : 'result'))}
              >
                <Play size={14} />
                <span>{viewMode === 'result' ? 'Về Xem Trước' : 'Xem Video Đã Làm Nét'}</span>
              </button>
            )}
            <label className="hud-btn" style={{ cursor: 'pointer' }}>
              <UploadCloud size={14} />
              <span>Tệp khác</span>
              <input
                type="file"
                accept="image/*,video/*"
                style={{ display: 'none' }}
                disabled={isExportingVideo}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleFile(f);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        </div>

        {isVideo && viewMode === 'result' && videoResult ? (
          <div style={{ padding: 20, flex: 1, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="video-compare-grid">
              <div className="video-result-box">
                <div className="zoom-card-head">
                  <span className="dot blue" />
                  <span>
                    Video Gốc ({source.width}×{source.height})
                  </span>
                </div>
                <video src={videoResult.originalUrl} controls playsInline />
              </div>
              <div className="video-result-box clean">
                <div className="zoom-card-head">
                  <span className="dot green" />
                  <span>
                    Video Đã Làm Nét ({videoResult.width}×{videoResult.height} · MP4)
                  </span>
                </div>
                <video src={videoResult.url} controls playsInline />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-success" onClick={handleDownloadVideo}>
                <Download size={16} />
                <span>Tải Video Đã Làm Nét (.MP4)</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setViewMode('preview')}
              >
                <Wand2 size={15} />
                <span>Tinh chỉnh lại thông số</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Interactive Before/After Split Viewport */}
            <div className="canvas-viewport">
              <div
                ref={frameBoxRef}
                className="canvas-frame-wrapper"
                style={{
                  width: 'min(100%, 880px)',
                  aspectRatio: `${source.width} / ${source.height}`,
                }}
              >
                {/* Enhanced layer (Right / Full background) */}
                <img
                  src={peeking || !enhancedPreviewUrl ? origSrc : enhancedPreviewUrl}
                  alt={source.name}
                  className="canvas-img"
                  style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                />

                {/* Original layer clipped on Left side for live split comparison */}
                {!peeking && enhancedPreviewUrl && (
                  <>
                    <div
                      className="compare-overlay-clip"
                      style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                    >
                      <img
                        src={origSrc}
                        alt="Gốc"
                        className="canvas-img"
                        style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                      />
                    </div>

                    <span className="compare-badge left">GỐC</span>
                    <span className="compare-badge right">
                      ĐÃ LÀM NÉT · {settings.scale}x
                    </span>

                    <div
                      className="compare-divider"
                      style={{ left: `${splitPct}%` }}
                      onPointerDown={(e) => {
                        e.preventDefault();
                        setDraggingSplit(true);
                      }}
                    >
                      <div className="compare-handle">
                        <Columns2 size={17} />
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Video Frame Scrubber */}
            {isVideo && (
              <div className="brush-timeline-bar">
                <div className="brush-timeline-label">
                  <Clock size={13} color="var(--accent-2)" />
                  <span>Khung hình</span>
                  <strong>{formatTimeSec(source.currentTime)}</strong>
                  <span style={{ color: 'var(--text-muted)' }}>
                    / {formatTimeSec(source.duration)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0.1, source.duration)}
                  step={0.05}
                  value={source.currentTime}
                  disabled={isExportingVideo}
                  className="studio-slider"
                  style={{ flex: 1 }}
                  onChange={(e) => handleSeekVideo(Number(e.target.value))}
                />
              </div>
            )}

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
                <button
                  type="button"
                  className="hud-btn"
                  onClick={() => setSplitPct(50)}
                >
                  <Columns2 size={14} />
                  <span>Chia 50/50</span>
                </button>
              </div>
              <div className="hud-group">
                <button
                  type="button"
                  className="hud-btn"
                  disabled={isExportingVideo}
                  onClick={() => setSettings(DEFAULT_ENHANCE_SETTINGS)}
                >
                  <RotateCcw size={14} />
                  <span>Mặc định</span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Right Inspector Panel */}
      <aside className="inspector-panel glass-panel">
        <div className="mode-info-banner">
          <Wand2 size={18} color="var(--accent-2)" style={{ marginTop: 2 }} />
          <div>
            <h4>{activePresetMeta.name}</h4>
            <p>{activePresetMeta.description}</p>
          </div>
        </div>

        {/* Engine Preset Selector (inspired by waifu2x-extension-gui) */}
        <div className="inspector-section">
          <div className="section-label">
            <span>Thuật toán làm nét (GPU Shader)</span>
          </div>
          <div className="enhance-preset-grid">
            {ENHANCE_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                disabled={isExportingVideo}
                className={`algo-pill ${settings.preset === p.id ? 'active' : ''}`}
                onClick={() => handleSelectPreset(p.id)}
              >
                <strong>{p.name}</strong>
                <span>{p.tag}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Resolution Scale */}
        <div className="inspector-section">
          <div className="section-label">
            <span>Tỉ lệ phóng to (Upscale)</span>
            <span className="slider-val">
              {outDims.width}×{outDims.height}
            </span>
          </div>
          <div className="enhance-scale-row">
            {SCALE_OPTIONS.map((sc) => (
              <button
                key={sc}
                type="button"
                disabled={isExportingVideo}
                className={`micro-pill-btn enhance-scale-btn ${
                  settings.scale === sc ? 'active' : ''
                }`}
                onClick={() => setSettings((prev) => ({ ...prev, scale: sc }))}
              >
                {sc}x
              </button>
            ))}
          </div>
          {outDims.clamped && (
            <div style={{ fontSize: 11, color: '#fbbf24' }}>
              Tự giới hạn tối đa {isVideo ? '4K (3840px)' : '4096px'} để đảm bảo ổn định bộ nhớ GPU.
            </div>
          )}
        </div>

        {/* Fine-Tuning Sliders */}
        <div className="inspector-section">
          <div className="slider-row">
            <div className="slider-header">
              <span>Độ nét chi tiết (Sharpness)</span>
              <span className="slider-val">{settings.sharpness}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={settings.sharpness}
              disabled={isExportingVideo}
              className="studio-slider"
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, sharpness: Number(e.target.value) }))
              }
            />
          </div>

          <div className="slider-row" style={{ marginTop: 4 }}>
            <div className="slider-header">
              <span>Độ trong trẻo (Clarity)</span>
              <span className="slider-val">{settings.clarity}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={settings.clarity}
              disabled={isExportingVideo}
              className="studio-slider"
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, clarity: Number(e.target.value) }))
              }
            />
          </div>

          <div style={{ marginTop: 6 }}>
            <div className="slider-header" style={{ marginBottom: 6 }}>
              <span>Khử nhiễu Waifu2x (Denoise)</span>
              <span className="slider-val">Mức {settings.denoiseLevel}</span>
            </div>
            <div className="enhance-denoise-row">
              {DENOISE_OPTIONS.map((opt) => (
                <button
                  key={opt.val}
                  type="button"
                  disabled={isExportingVideo}
                  className={`micro-pill-btn enhance-scale-btn ${
                    settings.denoiseLevel === opt.val ? 'active' : ''
                  }`}
                  onClick={() => setSettings((prev) => ({ ...prev, denoiseLevel: opt.val }))}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Image Output Format */}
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

        {/* Video Export Progress */}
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
              Đã xử lý {exportFrames} khung hình · GPU WebGL2 + WebCodecs H.264
            </div>
          </div>
        )}

        {/* Primary Export Actions */}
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
                  onClick={() => void handleExportVideo()}
                >
                  <Sparkles size={17} />
                  <span>Xuất Video Làm Nét (.MP4)</span>
                </button>
              )}

              {videoResult && !isExportingVideo && (
                <button
                  type="button"
                  className="btn btn-success btn-lg"
                  onClick={handleDownloadVideo}
                >
                  <Download size={16} />
                  <span>Tải Video Đã Làm Nét (.MP4)</span>
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className="btn btn-success btn-lg"
              disabled={isExportingImage}
              onClick={() => void handleDownloadImage()}
            >
              {isExportingImage ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
              <span>
                {isExportingImage
                  ? 'Đang xuất ảnh...'
                  : `Tải Ảnh Làm Nét (.${exportFormat.toUpperCase()})`}
              </span>
            </button>
          )}
        </div>
      </aside>
    </div>
  );
};
