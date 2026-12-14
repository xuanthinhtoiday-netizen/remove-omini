import {
  Clock,
  Download,
  Eye,
  EyeOff,
  Film,
  Image as ImageIcon,
  Loader2,
  Paintbrush,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  StopCircle,
  Trash2,
  Undo2,
  UploadCloud,
  Volume2,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { inpaintMaskRegion, rasterizeBrushMask } from '../engine/inpaintEngine';
import {
  exportBrushCleanedVideoMp4,
  grabBestVideoPreviewFrame,
  isWebCodecsVideoSupported,
  type VideoExportResult,
} from '../engine/mediabunnyVideo';
import type { BrushStroke } from '../types';

interface BrushStudioProps {
  onNotify: (msg: string) => void;
}

interface ImageBrushSource {
  kind: 'image';
  file: File;
  url: string;
  name: string;
  width: number;
  height: number;
}

interface VideoBrushSource {
  kind: 'video';
  file: File;
  url: string;
  name: string;
  width: number;
  height: number;
  duration: number;
  currentTime: number;
  frameUrl: string;
}

type BrushSource = ImageBrushSource | VideoBrushSource;

function formatTimeSec(sec: number): string {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

function imageDataToDataUrl(imageData: ImageData): string {
  const c = document.createElement('canvas');
  c.width = imageData.width;
  c.height = imageData.height;
  c.getContext('2d')!.putImageData(imageData, 0, 0);
  return c.toDataURL('image/png');
}

export const BrushStudio: React.FC<BrushStudioProps> = ({ onNotify }) => {
  const [source, setSource] = useState<BrushSource | null>(null);
  const [cleanedUrl, setCleanedUrl] = useState<string | null>(null);
  const [strokes, setStrokes] = useState<BrushStroke[]>([]);
  const [brushSize, setBrushSize] = useState(28);
  const [featherRadius, setFeatherRadius] = useState(2);
  const [textureRefine, setTextureRefine] = useState(true);
  const [peeking, setPeeking] = useState(false);
  const [showMaskOverlay, setShowMaskOverlay] = useState(true);
  const [isDragging, setIsDragging] = useState(false);
  const [isLoadingFile, setIsLoadingFile] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  // Video-specific state
  const [viewMode, setViewMode] = useState<'editor' | 'result'>('editor');
  const [useTimeRange, setUseTimeRange] = useState(false);
  const [rangeStart, setRangeStart] = useState(0);
  const [rangeEnd, setRangeEnd] = useState(0);
  const [isExportingVideo, setIsExportingVideo] = useState(false);
  const [exportPct, setExportPct] = useState(0);
  const [exportFrames, setExportFrames] = useState(0);
  const [exportPhase, setExportPhase] = useState('');
  const [videoResult, setVideoResult] = useState<VideoExportResult | null>(null);

  // Live brush cursor preview
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number; displayRadius: number } | null>(
    null
  );

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const isDrawingRef = useRef(false);
  const activeStrokeRef = useRef<BrushStroke | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const seekTokenRef = useRef(0);
  const sourceRef = useRef<BrushSource | null>(null);
  const videoResultRef = useRef<VideoExportResult | null>(null);

  useEffect(() => {
    sourceRef.current = source;
  }, [source]);

  useEffect(() => {
    videoResultRef.current = videoResult;
  }, [videoResult]);

  // Cleanup object URLs on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
      if (videoResultRef.current) {
        URL.revokeObjectURL(videoResultRef.current.url);
        URL.revokeObjectURL(videoResultRef.current.originalUrl);
      }
    };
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
    setViewMode('editor');
    setCleanedUrl(null);
    setStrokes([]);
    setShowMaskOverlay(true);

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
        });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        onNotify('Không thể đọc file ảnh này.');
      };
      img.src = url;
      return;
    }

    // Video file
    setIsLoadingFile(true);
    try {
      const frame = await grabBestVideoPreviewFrame(file);
      const url = URL.createObjectURL(file);
      const frameUrl = imageDataToDataUrl(frame.imageData);
      const initTime = frame.timestamp ?? Math.min(frame.duration * 0.35, Math.max(0, frame.duration - 0.05));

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
      });
      setUseTimeRange(false);
      setRangeStart(0);
      setRangeEnd(Number(frame.duration.toFixed(1)));
      onNotify(`Đã tải video "${file.name}" (${frame.width}×${frame.height}). Hãy tô vùng cần tẩy!`);
    } catch (err) {
      onNotify(
        `Không thể đọc video "${file.name}": ${err instanceof Error ? err.message : 'Lỗi file'}`
      );
    } finally {
      setIsLoadingFile(false);
    }
  };

  // Seek hidden video element to capture a frame at a specific timestamp
  const handleSeekVideo = useCallback((nextTime: number) => {
    const cur = sourceRef.current;
    if (!cur || cur.kind !== 'video') return;
    const clamped = Math.max(0, Math.min(cur.duration, nextTime));
    setSource((prev) =>
      prev && prev.kind === 'video' ? { ...prev, currentTime: clamped } : prev
    );
    setCleanedUrl(null);
    setShowMaskOverlay(true);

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
          prev && prev.kind === 'video' ? { ...prev, frameUrl, currentTime: clamped } : prev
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

  // Draw strokes overlay on canvas
  useEffect(() => {
    const c = canvasRef.current;
    if (!c || !source) return;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    if (!showMaskOverlay) return;

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(244, 63, 94, 0.56)';
    ctx.fillStyle = 'rgba(244, 63, 94, 0.56)';

    for (const st of strokes) {
      if (st.points.length === 0) continue;
      if (st.points.length === 1) {
        ctx.beginPath();
        ctx.arc(st.points[0].x, st.points[0].y, st.radius, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.lineWidth = st.radius * 2;
        ctx.beginPath();
        ctx.moveTo(st.points[0].x, st.points[0].y);
        for (let i = 1; i < st.points.length; i++) ctx.lineTo(st.points[i].x, st.points[i].y);
        ctx.stroke();
      }
    }
  }, [strokes, source, showMaskOverlay]);

  const toImgCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * (source?.width ?? 1),
      y: ((e.clientY - rect.top) / rect.height) * (source?.height ?? 1),
    };
  };

  const updateCursorPreview = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!source) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const scale = rect.width / source.width;
    setCursorPos({
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
      displayRadius: Math.max(4, brushSize * scale),
    });
  };

  // Erase current image OR preview erase on current video frame
  const handleEraseFrame = async () => {
    if (!source || strokes.length === 0) return;
    setIsProcessing(true);
    await new Promise((r) => requestAnimationFrame(r));

    try {
      const baseSrc =
        source.kind === 'image' ? (cleanedUrl ?? source.url) : source.frameUrl;

      const img = new Image();
      await new Promise<void>((res, rej) => {
        img.onload = () => res();
        img.onerror = () => rej();
        img.src = baseSrc;
      });

      const work = document.createElement('canvas');
      work.width = source.width;
      work.height = source.height;
      const ctx = work.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);

      const rasterized = rasterizeBrushMask(strokes, source.width, source.height);
      if (!rasterized) return;

      const imgData = ctx.getImageData(0, 0, source.width, source.height);
      inpaintMaskRegion(imgData, rasterized.roi, rasterized.mask, {
        textureRefine,
        featherRadius,
      });
      ctx.putImageData(imgData, 0, 0);

      setCleanedUrl(work.toDataURL('image/png'));

      if (source.kind === 'image') {
        setStrokes([]);
        onNotify('Đã tẩy sạch vùng đã tô!');
      } else {
        // Keep strokes for full-video export, but hide the red overlay so user can inspect the result cleanly
        setShowMaskOverlay(false);
        onNotify('Đã xem thử tẩy trên khung hình hiện tại! Nếu ổn, bấm Xuất Video Sạch (.MP4).');
      }
    } finally {
      setIsProcessing(false);
    }
  };

  // Export full video with brush mask applied via WebCodecs H.264 + audio passthrough
  const handleExportVideo = async () => {
    if (!source || source.kind !== 'video' || strokes.length === 0) return;

    const validStart = Math.max(0, Math.min(rangeStart, source.duration));
    const validEnd = Math.max(validStart, Math.min(rangeEnd, source.duration));
    if (useTimeRange && validEnd - validStart < 0.05) {
      onNotify('Khoảng thời gian tẩy không hợp lệ (thời điểm kết thúc phải lớn hơn bắt đầu).');
      return;
    }

    revokeVideoResult();
    setIsExportingVideo(true);
    setExportPct(0);
    setExportFrames(0);
    setExportPhase('Đang khởi tạo WebCodecs H.264...');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await exportBrushCleanedVideoMp4(
        source.file,
        strokes,
        {
          textureRefine,
          featherRadius,
          timeRange: useTimeRange ? { start: validStart, end: validEnd } : undefined,
        },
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
          ? 'Đã xuất video MP4 tẩy tự do thành công (giữ nguyên âm thanh gốc)!'
          : 'Đã xuất video MP4 tẩy tự do thành công!'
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
    a.download = `clean_brush_${baseName}.mp4`;
    a.click();
  };

  // Empty Dropzone (Image + Video)
  if (!source) {
    return (
      <section className="dropzone-stage">
        <div className="hero-header">
          <div className="hero-pill">
            <Paintbrush size={14} />
            <span>Magic Brush · Hỗ trợ cả Ảnh &amp; Video (WebCodecs H.264)</span>
          </div>
          <h1 className="hero-title">
            Tẩy <span>Logo &amp; Vật Thể</span> trên Ảnh &amp; Video bằng cọ vẽ
          </h1>
          <p className="hero-desc">
            Dùng cho các watermark đặc biệt (chữ mờ, logo góc lạ, phụ đề, vật thể tĩnh) trên cả{' '}
            <strong>Ảnh</strong> lẫn <strong>Video</strong>. Tô lên vùng muốn xóa và để thuật toán
            tái tạo nền xử lý hoàn toàn cục bộ ngay trên máy.
          </p>
        </div>

        <label
          className={`dropzone-card glass-panel ${isDragging ? 'dragging' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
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
                : 'Kéo thả Ảnh hoặc Video cần tẩy tự do vào đây'}
            </div>
            <div style={{ fontSize: 13.5, color: 'var(--text-secondary)' }}>
              Hỗ trợ Ảnh (PNG · JPG · WebP) &amp; Video (MP4 · WebM · MOV)
            </div>
          </div>
          <div className="format-chips">
            <span className="format-chip">PNG / JPG / WebP</span>
            <span className="format-chip">MP4 / WebM / MOV</span>
            <span className="format-chip">Tái tạo vân nền</span>
            <span className="format-chip">Giữ 100% âm thanh video</span>
          </div>
        </label>

        <div className="feature-strip">
          <div className="feature-item">
            <ImageIcon size={15} color="#fb923c" />
            <span>Tẩy ảnh nhiều lớp liên tiếp</span>
          </div>
          <div className="feature-item">
            <Film size={15} color="#f43f5e" />
            <span>Tua khung hình &amp; tẩy video MP4 H.264</span>
          </div>
          <div className="feature-item">
            <Volume2 size={15} color="#34d399" />
            <span>Giữ nguyên âm thanh gốc</span>
          </div>
          <div className="feature-item">
            <ShieldCheck size={15} color="#38bdf8" />
            <span>
              {isWebCodecsVideoSupported()
                ? 'Trình duyệt sẵn sàng tăng tốc WebCodecs'
                : 'Khuyên dùng Chrome / Edge desktop cho video'}
            </span>
          </div>
        </div>
      </section>
    );
  }

  const isVideo = source.kind === 'video';
  const displayImgSrc =
    peeking || !cleanedUrl ? (isVideo ? source.frameUrl : source.url) : cleanedUrl;

  return (
    <div className="studio-grid">
      {/* Hidden video element for smooth frame scrubbing */}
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

      <div className="canvas-stage-panel glass-panel">
        {/* Top Status Strip */}
        <div className="tuner-status-strip">
          <div className="detect-pill">
            {isVideo ? (
              <Film size={14} color="var(--accent-2)" />
            ) : (
              <ImageIcon size={14} color="var(--accent-2)" />
            )}
            <span>
              <strong>{source.name}</strong> · {source.width}×{source.height}
              {isVideo ? ` · ${formatTimeSec(source.duration)}` : ''}
            </span>
          </div>

          <div className="hud-group">
            {isVideo && videoResult && (
              <button
                type="button"
                className={`hud-btn ${viewMode === 'result' ? 'active' : ''}`}
                onClick={() => setViewMode((m) => (m === 'result' ? 'editor' : 'result'))}
              >
                <Play size={14} />
                <span>{viewMode === 'result' ? 'Về Cọ Tẩy' : 'Xem Video Đã Tẩy'}</span>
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

        {/* Video Side-by-Side Result View */}
        {isVideo && viewMode === 'result' && videoResult ? (
          <div style={{ padding: 20, flex: 1, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="video-compare-grid">
              <div className="video-result-box">
                <div className="zoom-card-head">
                  <span className="dot blue" />
                  <span>Video Gốc</span>
                </div>
                <video src={videoResult.originalUrl} controls playsInline />
              </div>
              <div className="video-result-box clean">
                <div className="zoom-card-head">
                  <span className="dot green" />
                  <span>Video Sau Khi Tẩy Tự Do (MP4 Sạch)</span>
                </div>
                <video src={videoResult.url} controls playsInline />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-success" onClick={handleDownloadVideo}>
                <Download size={16} />
                <span>Tải Video Sạch (.MP4)</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setViewMode('editor')}
              >
                <Paintbrush size={15} />
                <span>Chỉnh sửa lại nét cọ</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Interactive Canvas Viewport */}
            <div className="canvas-viewport">
              <div
                className="canvas-frame-wrapper"
                style={{
                  width: 'min(100%, 880px)',
                  aspectRatio: `${source.width} / ${source.height}`,
                }}
              >
                <img
                  src={displayImgSrc}
                  alt={source.name}
                  className="canvas-img"
                  style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                />
                <canvas
                  ref={canvasRef}
                  width={source.width}
                  height={source.height}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    cursor: isExportingVideo ? 'not-allowed' : 'none',
                    touchAction: 'none',
                  }}
                  onPointerDown={(e) => {
                    if (isExportingVideo) return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setShowMaskOverlay(true);
                    if (isVideo) setCleanedUrl(null);
                    isDrawingRef.current = true;
                    const st: BrushStroke = { points: [toImgCoords(e)], radius: brushSize };
                    activeStrokeRef.current = st;
                    setStrokes((p) => [...p, st]);
                    updateCursorPreview(e);
                  }}
                  onPointerMove={(e) => {
                    updateCursorPreview(e);
                    if (!isDrawingRef.current || !activeStrokeRef.current) return;
                    const next: BrushStroke = {
                      ...activeStrokeRef.current,
                      points: [...activeStrokeRef.current.points, toImgCoords(e)],
                    };
                    activeStrokeRef.current = next;
                    setStrokes((p) => [...p.slice(0, -1), next]);
                  }}
                  onPointerUp={() => {
                    isDrawingRef.current = false;
                    activeStrokeRef.current = null;
                  }}
                  onPointerLeave={() => {
                    setCursorPos(null);
                  }}
                />
                {cursorPos && !isExportingVideo && (
                  <div
                    className="brush-cursor-ring"
                    style={{
                      left: cursorPos.x,
                      top: cursorPos.y,
                      width: cursorPos.displayRadius * 2,
                      height: cursorPos.displayRadius * 2,
                    }}
                  />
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

            {/* Bottom Canvas HUD */}
            <div className="canvas-hud">
              <div className="hud-group">
                <button
                  type="button"
                  className="hud-btn"
                  disabled={strokes.length === 0 || isExportingVideo}
                  onClick={() => {
                    setStrokes((p) => p.slice(0, -1));
                    if (isVideo) setCleanedUrl(null);
                  }}
                >
                  <Undo2 size={14} />
                  <span>Hoàn tác nét</span>
                </button>
                <button
                  type="button"
                  className="hud-btn"
                  disabled={strokes.length === 0 || isExportingVideo}
                  onClick={() => {
                    setStrokes([]);
                    if (isVideo) {
                      setCleanedUrl(null);
                      setShowMaskOverlay(true);
                    }
                  }}
                >
                  <Trash2 size={14} />
                  <span>Xóa nét</span>
                </button>
                {isVideo && strokes.length > 0 && (
                  <button
                    type="button"
                    className={`hud-btn ${showMaskOverlay ? 'active' : ''}`}
                    onClick={() => setShowMaskOverlay((v) => !v)}
                  >
                    {showMaskOverlay ? <Eye size={14} /> : <EyeOff size={14} />}
                    <span>{showMaskOverlay ? 'Đang hiện vùng tô' : 'Đang ẩn vùng tô'}</span>
                  </button>
                )}
              </div>
              <div className="hud-group">
                {cleanedUrl && (
                  <>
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
                      onClick={() => {
                        setCleanedUrl(null);
                        setShowMaskOverlay(true);
                      }}
                    >
                      <RotateCcw size={14} />
                      <span>{isVideo ? 'Tắt xem thử' : 'Làm lại'}</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Right Inspector Panel */}
      <aside className="inspector-panel glass-panel">
        <div className="mode-info-banner">
          {isVideo ? (
            <Film size={18} color="var(--accent-2)" style={{ marginTop: 2 }} />
          ) : (
            <Paintbrush size={18} color="var(--accent-2)" style={{ marginTop: 2 }} />
          )}
          <div>
            <h4>{isVideo ? 'Tẩy Tự Do Cho Video' : 'Tẩy Tự Do Cho Ảnh'}</h4>
            <p>
              {isVideo
                ? 'Tô phủ kín logo/chữ trên khung hình, xem thử rồi xuất video MP4 H.264 giữ nguyên âm thanh gốc.'
                : 'Tô phủ kín lên chữ hoặc logo cần xóa trên ảnh, sau đó bấm Xóa Vùng Đã Tô.'}
            </p>
          </div>
        </div>

        <div className="inspector-section">
          <div className="slider-row">
            <div className="slider-header">
              <span>Kích thước cọ</span>
              <span className="slider-val">{brushSize}px</span>
            </div>
            <input
              type="range"
              min={8}
              max={120}
              value={brushSize}
              disabled={isExportingVideo}
              className="studio-slider"
              onChange={(e) => setBrushSize(Number(e.target.value))}
            />
          </div>

          <div className="slider-row" style={{ marginTop: 4 }}>
            <div className="slider-header">
              <span>Làm mịn viền (Feather)</span>
              <span className="slider-val">{featherRadius}px</span>
            </div>
            <input
              type="range"
              min={0}
              max={6}
              value={featherRadius}
              disabled={isExportingVideo}
              className="studio-slider"
              onChange={(e) => setFeatherRadius(Number(e.target.value))}
            />
          </div>

          <div className="toggle-row" style={{ marginTop: 6 }}>
            <span>Tái tạo vân nền (Patch Texture)</span>
            <button
              type="button"
              role="switch"
              aria-checked={textureRefine}
              disabled={isExportingVideo}
              className={`switch ${textureRefine ? 'on' : ''}`}
              onClick={() => setTextureRefine((v) => !v)}
            >
              <span className="switch-knob" />
            </button>
          </div>
        </div>

        {/* Optional Time Range for Video */}
        {isVideo && (
          <div className="inspector-section">
            <div className="toggle-row">
              <span>Chỉ tẩy theo khoảng thời gian</span>
              <button
                type="button"
                role="switch"
                aria-checked={useTimeRange}
                disabled={isExportingVideo}
                className={`switch ${useTimeRange ? 'on' : ''}`}
                onClick={() => setUseTimeRange((v) => !v)}
              >
                <span className="switch-knob" />
              </button>
            </div>

            {useTimeRange && (
              <div className="brush-range-grid">
                <div className="brush-range-box">
                  <div className="brush-range-head">
                    <span>Từ (giây)</span>
                    <button
                      type="button"
                      className="micro-pill-btn"
                      disabled={isExportingVideo}
                      onClick={() => setRangeStart(Number(source.currentTime.toFixed(1)))}
                    >
                      Khung này
                    </button>
                  </div>
                  <input
                    type="number"
                    min={0}
                    max={Number(source.duration.toFixed(1))}
                    step={0.1}
                    value={rangeStart}
                    disabled={isExportingVideo}
                    className="brush-time-input"
                    onChange={(e) => setRangeStart(Math.max(0, Number(e.target.value) || 0))}
                  />
                </div>

                <div className="brush-range-box">
                  <div className="brush-range-head">
                    <span>Đến (giây)</span>
                    <button
                      type="button"
                      className="micro-pill-btn"
                      disabled={isExportingVideo}
                      onClick={() => setRangeEnd(Number(source.currentTime.toFixed(1)))}
                    >
                      Khung này
                    </button>
                  </div>
                  <input
                    type="number"
                    min={0}
                    max={Number(source.duration.toFixed(1))}
                    step={0.1}
                    value={rangeEnd}
                    disabled={isExportingVideo}
                    className="brush-time-input"
                    onChange={(e) =>
                      setRangeEnd(Math.min(source.duration, Math.max(0, Number(e.target.value) || 0)))
                    }
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Export Progress for Video */}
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

        {/* Primary Actions */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 'auto' }}>
          {isVideo ? (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-lg"
                disabled={isProcessing || isExportingVideo || strokes.length === 0}
                onClick={() => void handleEraseFrame()}
              >
                {isProcessing ? <Loader2 size={16} className="spin" /> : <Eye size={16} />}
                <span>{isProcessing ? 'Đang thử...' : 'Xem thử khung hiện tại'}</span>
              </button>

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
                  disabled={strokes.length === 0 || isProcessing}
                  onClick={() => void handleExportVideo()}
                >
                  <Sparkles size={17} />
                  <span>Xuất Video Sạch (.MP4)</span>
                </button>
              )}

              {videoResult && !isExportingVideo && (
                <button
                  type="button"
                  className="btn btn-success btn-lg"
                  onClick={handleDownloadVideo}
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
                className="btn btn-primary btn-lg"
                disabled={isProcessing || strokes.length === 0}
                onClick={() => void handleEraseFrame()}
              >
                {isProcessing ? <Loader2 size={17} className="spin" /> : <Sparkles size={17} />}
                <span>{isProcessing ? 'Đang tẩy...' : 'Xóa Vùng Đã Tô'}</span>
              </button>

              {cleanedUrl && (
                <a
                  href={cleanedUrl}
                  download={`clean_${source.name.replace(/\.[^.]+$/, '')}.png`}
                  className="btn btn-success btn-lg"
                  style={{ textDecoration: 'none' }}
                >
                  <Download size={16} />
                  <span>Tải Ảnh Sạch (.PNG)</span>
                </a>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
};
