import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Binary,
  CheckCircle2,
  Copy,
  Eraser,
  FileCode2,
  Fingerprint,
  Info,
  Loader2,
  Radar,
  RefreshCw,
  Scan,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  Wand2,
} from 'lucide-react';
import React, { useCallback, useState } from 'react';
import {
  detectImageWatermark,
  detectVideoWatermark,
  getImageWatermarkBase,
  getVideoWatermarkBase,
  resolveWatermarkBox,
  type DetectionResult,
  type WatermarkBox,
} from '../engine/coreRemover';
import { grabBestVideoPreviewFrame, stripVideoMetadataMp4 } from '../engine/mediabunnyVideo';
import { parseFileMetadata, type ParsedFileMetadata } from '../engine/metadataParser';
import {
  analyzePixelForensics,
  generateForensicSampleFile,
  generateMetaAiSampleFile,
  stripImageMetadata,
  type PixelForensicsReport,
} from '../engine/pixelForensics';
import { loadReferenceMasks } from '../engine/referenceMasks';

interface ScanReport {
  file: File;
  isVideo: boolean;
  previewUrl: string;
  width: number;
  height: number;
  elapsedMs: number;
  metadata: ParsedFileMetadata;
  watermark: {
    detection: DetectionResult;
    box: WatermarkBox;
  } | null;
  forensics: PixelForensicsReport | null;
  verdict: 'ai-confirmed' | 'ai-suspected' | 'clean';
  overallScore: number;
}

interface MetadataScannerStudioProps {
  onNotify: (msg: string) => void;
  onSendImageToRemover: (file: File) => void;
  onGoToVideoTab: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function decodeImageToData(
  file: File
): Promise<{ width: number; height: number; imageData: ImageData; previewUrl: string }> {
  const previewUrl = URL.createObjectURL(file);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error('Không thể giải mã hình ảnh.'));
    i.src = previewUrl;
  });
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const cx = c.getContext('2d', { willReadFrequently: true })!;
  cx.drawImage(img, 0, 0, width, height);
  return { width, height, imageData: cx.getImageData(0, 0, width, height), previewUrl };
}

export const MetadataScannerStudio: React.FC<MetadataScannerStudioProps> = ({
  onNotify,
  onSendImageToRemover,
  onGoToVideoTab,
}) => {
  const [report, setReport] = useState<ScanReport | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [isStripping, setIsStripping] = useState(false);
  const [stripStatus, setStripStatus] = useState<{ pct: number; label: string } | null>(null);
  const [visualLayer, setVisualLayer] = useState<'original' | 'highpass' | 'lsb'>('original');
  const [activeRawIdx, setActiveRawIdx] = useState<number>(0);

  const runFullScan = useCallback(
    async (file: File) => {
      const isVideo = file.type.startsWith('video/');
      const isImage = file.type.startsWith('image/');
      if (!isVideo && !isImage) {
        onNotify('Vui lòng chọn file ảnh (PNG, JPG, WebP) hoặc video (MP4, WebM, MOV).');
        return;
      }

      setIsScanning(true);
      const t0 = performance.now();

      try {
        const [{ bg96 }, metadata] = await Promise.all([
          loadReferenceMasks(),
          parseFileMetadata(file),
        ]);

        let width = 0;
        let height = 0;
        let previewUrl = '';
        let imageData: ImageData | null = null;
        let watermark: ScanReport['watermark'] = null;

        if (isImage) {
          const decoded = await decodeImageToData(file);
          width = decoded.width;
          height = decoded.height;
          previewUrl = decoded.previewUrl;
          imageData = decoded.imageData;

          const base = getImageWatermarkBase(width, height);
          const det = detectImageWatermark(imageData, width, height, bg96);
          const box = resolveWatermarkBox(base, width, height, {
            offsetX: det.offsetX,
            offsetY: det.offsetY,
            sizeScale: det.sizeScale,
          });
          watermark = { detection: det, box };
        } else {
          const frame = await grabBestVideoPreviewFrame(file);
          width = frame.width;
          height = frame.height;
          imageData = frame.imageData;

          const c = document.createElement('canvas');
          c.width = width;
          c.height = height;
          c.getContext('2d')!.putImageData(imageData, 0, 0);
          previewUrl = c.toDataURL('image/jpeg', 0.9);

          const base = getVideoWatermarkBase(width, height);
          const det = detectVideoWatermark(imageData, width, height, bg96);
          const box = resolveWatermarkBox(base, width, height, {
            offsetX: det.offsetX,
            offsetY: det.offsetY,
            sizeScale: det.sizeScale,
          });
          watermark = { detection: det, box };
        }

        const forensics = imageData ? analyzePixelForensics(imageData) : null;

        const hasStrongMetadata =
          metadata.hasC2pa ||
          metadata.hasMetaAiCredit ||
          metadata.hasGoogleAiCredit ||
          Boolean(metadata.digitalSourceType) ||
          metadata.aiSignatures.some((s) => s.confidence === 'verified');
        const hasVisibleSparkle = Boolean(
          watermark?.detection.matchFound && watermark.detection.score >= 0.28
        );

        let verdict: ScanReport['verdict'] = 'clean';
        let overallScore = forensics ? Math.round(forensics.heuristicScore * 0.45) : 10;

        if (hasStrongMetadata || (hasVisibleSparkle && watermark!.detection.score >= 0.45)) {
          verdict = 'ai-confirmed';
          overallScore = Math.min(
            99,
            Math.max(
              hasStrongMetadata ? 95 : 84,
              Math.round((watermark?.detection.score ?? 0) * 100)
            )
          );
        } else if (
          metadata.aiSignatures.length > 0 ||
          hasVisibleSparkle ||
          (forensics && forensics.heuristicScore >= 65)
        ) {
          verdict = 'ai-suspected';
          overallScore = Math.max(55, forensics?.heuristicScore ?? 60);
        }

        const elapsedMs = Math.max(1, Math.round(performance.now() - t0));

        setReport((prev) => {
          if (prev?.previewUrl.startsWith('blob:')) URL.revokeObjectURL(prev.previewUrl);
          return {
            file,
            isVideo,
            previewUrl,
            width,
            height,
            elapsedMs,
            metadata,
            watermark,
            forensics,
            verdict,
            overallScore,
          };
        });
        setVisualLayer('original');
        setActiveRawIdx(0);

        onNotify(
          verdict === 'ai-confirmed'
            ? `Phát hiện dấu vết ${metadata.detectedEcosystem ?? 'AI'} (${elapsedMs}ms)!`
            : verdict === 'ai-suspected'
            ? `Phát hiện một số tín hiệu nghi ngờ AI (${elapsedMs}ms).`
            : `File sạch metadata AI / C2PA (${elapsedMs}ms).`
        );
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Lỗi khi quét metadata.');
      } finally {
        setIsScanning(false);
      }
    },
    [onNotify]
  );

  const handleLoadSample = async (kind: 'meta' | 'google') => {
    setIsScanning(true);
    try {
      const sampleFile =
        kind === 'meta' ? await generateMetaAiSampleFile() : await generateForensicSampleFile();
      await runFullScan(sampleFile);
    } finally {
      setIsScanning(false);
    }
  };

  const handleStripAndRescan = async (downloadToo: boolean) => {
    if (!report) return;
    setIsStripping(true);
    setStripStatus(report.isVideo ? { pct: 5, label: 'Đang bóc tách metadata MP4 không nén lại...' } : null);

    try {
      if (report.isVideo) {
        const { cleanFile, url, savedBytes, hasAudio } = await stripVideoMetadataMp4(
          report.file,
          (pct, label) => setStripStatus({ pct, label })
        );
        if (downloadToo) {
          const a = document.createElement('a');
          a.href = url;
          a.download = cleanFile.name;
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        } else {
          URL.revokeObjectURL(url);
        }
        await runFullScan(cleanFile);
        onNotify(
          `Đã xóa sạch Metadata / C2PA khỏi Video MP4 (không giảm chất lượng${
            hasAudio ? ', giữ nguyên âm thanh' : ''
          } · giảm ${formatBytes(savedBytes)})!`
        );
      } else {
        const { cleanFile, url, savedBytes } = await stripImageMetadata(report.file, 'png');
        if (downloadToo) {
          const a = document.createElement('a');
          a.href = url;
          a.download = cleanFile.name;
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        } else {
          URL.revokeObjectURL(url);
        }
        await runFullScan(cleanFile);
        onNotify(
          `Đã xóa sạch 100% Metadata / C2PA / XMP / EXIF (giảm ${formatBytes(savedBytes)}) và quét lại!`
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Không thể làm sạch metadata.');
    } finally {
      setIsStripping(false);
      setStripStatus(null);
    }
  };

  const handleCopyJsonReport = async () => {
    if (!report) return;
    const summary = {
      fileName: report.file.name,
      format: report.metadata.format,
      dimensions: `${report.width}x${report.height}`,
      verdict: report.verdict,
      detectedEcosystem: report.metadata.detectedEcosystem,
      confidenceScore: report.overallScore,
      hasC2pa: report.metadata.hasC2pa,
      c2paDetails: report.metadata.c2paDetails,
      hasMetaAiCredit: report.metadata.hasMetaAiCredit,
      hasGoogleAiCredit: report.metadata.hasGoogleAiCredit,
      digitalSourceType: report.metadata.digitalSourceType,
      aiSignatures: report.metadata.aiSignatures,
      visibleSparkleMatch: report.watermark
        ? {
            detected: report.watermark.detection.matchFound,
            label: report.watermark.detection.name,
            score: Number(report.watermark.detection.score.toFixed(3)),
          }
        : null,
      pixelForensics: report.forensics
        ? {
            lsbEntropy: Number(report.forensics.lsbEntropy.toFixed(4)),
            midFreqEnergyRatio: Number(report.forensics.midFreqEnergyRatio.toFixed(4)),
            rgbNoiseCorrelation: Number(report.forensics.rgbNoiseCorrelation.toFixed(4)),
            heuristicScore: report.forensics.heuristicScore,
          }
        : null,
      metadataEntries: report.metadata.entries,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(summary, null, 2));
      onNotify('Đã copy báo cáo phân tích JSON vào Clipboard!');
    } catch {
      onNotify('Không thể copy vào Clipboard.');
    }
  };

  // Empty Dropzone
  if (!report) {
    return (
      <section className="dropzone-stage">
        <div className="hero-header">
          <div className="hero-pill">
            <Radar size={14} />
            <span>Hỗ trợ Meta AI · Google SynthID · C2PA · IPTC · Ảnh &amp; Video MP4</span>
          </div>
          <h1 className="hero-title">
            Quét &amp; Xóa Metadata <span>Meta AI · SynthID · C2PA</span>
          </h1>
          <p className="hero-desc">
            Ảnh &amp; video từ <strong>Meta AI</strong> không có logo góc nhưng vẫn chứa ngầm chữ ký{' '}
            <strong>C2PA</strong>, <strong>IPTC trainedAlgorithmicMedia</strong>, thẻ{' '}
            <strong>Made with Meta AI / Google AI</strong>. Quét sâu nhị phân &amp;{' '}
            <strong>xóa sạch metadata không giảm chất lượng</strong> cho cả <strong>Ảnh</strong> và{' '}
            <strong>Video MP4</strong>!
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
            if (f) void runFullScan(f);
          }}
        >
          <input
            type="file"
            accept="image/*,video/*"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void runFullScan(f);
              e.target.value = '';
            }}
          />
          <div className="dropzone-visual">
            {isScanning ? (
              <Loader2 size={34} color="var(--accent-2)" className="spin" />
            ) : (
              <Fingerprint size={36} color="var(--accent-2)" />
            )}
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 6 }}>
              {isScanning
                ? 'Đang giải mã nhị phân Meta AI / C2PA / XMP / EXIF & phổ nhiễu...'
                : 'Kéo thả Ảnh hoặc Video (Meta AI, Gemini, Sora...) vào đây'}
            </div>
            <div style={{ fontSize: 13.5, color: 'var(--text-secondary)' }}>
              Hỗ trợ PNG · JPG · WebP · MP4 · MOV · Xóa sạch Metadata MP4 lossless trong &lt;1 giây
            </div>
          </div>
          <div className="format-chips">
            <span className="format-chip">Meta AI (Không logo)</span>
            <span className="format-chip">C2PA / JUMBF</span>
            <span className="format-chip">IPTC trainedAlgorithmicMedia</span>
            <span className="format-chip">Google SynthID / Gemini</span>
            <span className="format-chip">Lossless MP4 Stripper</span>
          </div>
        </label>

        <div className="sample-row">
          <button
            type="button"
            className="sample-card"
            disabled={isScanning}
            onClick={() => void handleLoadSample('meta')}
          >
            <div className="sample-icon omni">
              <Wand2 size={20} />
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 3 }}>
                Quét thử ảnh mẫu Meta AI (Không có logo)
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Test phát hiện C2PA + Made with Meta AI + xóa sạch metadata
              </div>
            </div>
          </button>

          <button
            type="button"
            className="sample-card"
            disabled={isScanning}
            onClick={() => void handleLoadSample('google')}
          >
            <div className="sample-icon gemini">
              <Radar size={20} />
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 3 }}>
                Quét thử ảnh mẫu Google AI (Gemini + C2PA)
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Test đầy đủ 4 lớp: C2PA + IPTC + Watermark góc + Phổ nhiễu
              </div>
            </div>
          </button>
        </div>
      </section>
    );
  }

  const verdictTitle =
    report.verdict === 'ai-confirmed'
      ? report.metadata.hasMetaAiCredit
        ? 'PHÁT HIỆN DẤU VẾT META AI (C2PA / IPTC)'
        : report.metadata.hasGoogleAiCredit
        ? 'PHÁT HIỆN DẤU VẾT GOOGLE AI / GEMINI'
        : 'PHÁT HIỆN DẤU VẾT AI TRONG METADATA'
      : report.verdict === 'ai-suspected'
      ? 'CÓ TÍN HIỆU NGHI NGỜ NỘI DUNG AI'
      : 'FILE SẠCH — KHÔNG CÓ METADATA AI / C2PA';

  const verdictConfig =
    report.verdict === 'ai-confirmed'
      ? {
          cls: 'verdict-danger',
          icon: <ShieldAlert size={24} color="#fb7185" />,
          title: verdictTitle,
          sub:
            report.metadata.hasMetaAiCredit && !report.watermark?.detection.matchFound
              ? 'Không có logo nhìn thấy, nhưng phát hiện thẻ nguồn gốc Meta AI / C2PA / IPTC ẩn trong file (Facebook/Instagram dùng để gắn nhãn "AI info").'
              : 'Tìm thấy chữ ký xác thực nguồn gốc AI trong Metadata (C2PA / IPTC / XMP) hoặc Watermark góc.',
        }
      : report.verdict === 'ai-suspected'
      ? {
          cls: 'verdict-warn',
          icon: <AlertTriangle size={24} color="#fbbf24" />,
          title: verdictTitle,
          sub: 'Không có thẻ C2PA đầy đủ nhưng phát hiện một số dấu hiệu metadata hoặc bất thường phổ pixel.',
        }
      : {
          cls: 'verdict-clean',
          icon: <ShieldCheck size={24} color="#34d399" />,
          title: verdictTitle,
          sub: 'Không tìm thấy hộp C2PA, thẻ Meta AI / Google AI / IPTC hay watermark góc đặc trưng.',
        };

  const activeImageSrc =
    visualLayer === 'highpass' && report.forensics
      ? report.forensics.highPassMapUrl
      : visualLayer === 'lsb' && report.forensics
      ? report.forensics.lsbPlaneUrl
      : report.previewUrl;

  return (
    <div className="scanner-layout">
      {/* Top Verdict Hero Banner */}
      <div className={`verdict-banner glass-panel ${verdictConfig.cls}`}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flex: 1, minWidth: 260 }}>
          <div className="verdict-icon-ring">{verdictConfig.icon}</div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 style={{ fontSize: 17, fontWeight: 700, letterSpacing: '-0.01em' }}>
                {verdictConfig.title}
              </h2>
              <span className="format-chip" style={{ color: '#fff' }}>
                {report.metadata.format} · {formatBytes(report.file.size)} · {report.elapsedMs}ms
              </span>
            </div>
            <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 4 }}>
              {verdictConfig.sub}
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div className="score-badge">
            <span style={{ fontSize: 10, textTransform: 'uppercase', color: 'var(--text-muted)' }}>
              AI Signal
            </span>
            <strong>{report.overallScore}%</strong>
          </div>

          <button type="button" className="btn btn-ghost" onClick={() => void handleCopyJsonReport()}>
            <Copy size={14} />
            <span>Copy JSON</span>
          </button>

          <label className="btn btn-ghost" style={{ cursor: 'pointer' }}>
            <UploadCloud size={14} />
            <span>Quét file khác</span>
            <input
              type="file"
              accept="image/*,video/*"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void runFullScan(f);
                e.target.value = '';
              }}
            />
          </label>
        </div>
      </div>

      {/* 4-Layer Summary Cards */}
      <div className="forensic-layers-grid">
        <div className={`layer-card glass-panel ${report.metadata.hasC2pa ? 'hit' : ''}`}>
          <div className="layer-head">
            <Binary size={15} color={report.metadata.hasC2pa ? '#fb7185' : '#34d399'} />
            <span>1. C2PA / Content Credentials</span>
          </div>
          <div className="layer-val">
            {report.metadata.hasC2pa ? 'Đã phát hiện C2PA' : 'Không có hộp C2PA'}
          </div>
          <div className="layer-sub">
            {report.metadata.c2paDetails[0] ?? 'Không thấy caBX / APP11 / MP4 UUID'}
          </div>
        </div>

        <div
          className={`layer-card glass-panel ${
            report.metadata.hasMetaAiCredit ||
            report.metadata.hasGoogleAiCredit ||
            report.metadata.digitalSourceType
              ? 'hit'
              : ''
          }`}
        >
          <div className="layer-head">
            <FileCode2
              size={15}
              color={
                report.metadata.hasMetaAiCredit ||
                report.metadata.hasGoogleAiCredit ||
                report.metadata.digitalSourceType
                  ? '#fb7185'
                  : '#34d399'
              }
            />
            <span>2. Meta AI / Google / IPTC</span>
          </div>
          <div className="layer-val">
            {report.metadata.hasMetaAiCredit
              ? 'Made with Meta AI'
              : report.metadata.hasGoogleAiCredit
              ? 'Made with Google AI'
              : report.metadata.digitalSourceType
              ? 'trainedAlgorithmicMedia'
              : report.metadata.aiSignatures.length > 0
              ? `${report.metadata.aiSignatures.length} chữ ký AI`
              : 'Không có thẻ AI'}
          </div>
          <div className="layer-sub">
            {report.metadata.entries.length} trường metadata đã đọc từ file
          </div>
        </div>

        <div
          className={`layer-card glass-panel ${
            report.watermark?.detection.matchFound ? 'hit-warn' : ''
          }`}
        >
          <div className="layer-head">
            <Sparkles
              size={15}
              color={report.watermark?.detection.matchFound ? '#fbbf24' : '#34d399'}
            />
            <span>3. Watermark Góc (Logo)</span>
          </div>
          <div className="layer-val">
            {report.watermark?.detection.matchFound
              ? `Khớp ${Math.round(report.watermark.detection.score * 100)}%`
              : 'Không có logo góc'}
          </div>
          <div className="layer-sub">
            {report.watermark?.detection.matchFound
              ? report.watermark.detection.name
              : 'Meta AI không đóng logo nhìn thấy'}
          </div>
        </div>

        <div className="layer-card glass-panel">
          <div className="layer-head">
            <Activity size={15} color="#38bdf8" />
            <span>4. Phổ Nhiễu (SynthID / Seal)</span>
          </div>
          <div className="layer-val">
            {report.forensics ? `Chỉ số phổ ${report.forensics.heuristicScore}/100` : 'N/A'}
          </div>
          <div className="layer-sub">
            {report.forensics
              ? `DCT trung tần ${(report.forensics.midFreqEnergyRatio * 100).toFixed(1)}% · LSB ${report.forensics.lsbEntropy.toFixed(3)}b`
              : ''}
          </div>
        </div>
      </div>

      {/* Main 2-Column Forensic Lab */}
      <div className="studio-grid" style={{ minHeight: 'auto' }}>
        {/* Left: Visual Forensic Inspector + Container Chunks */}
        <div className="canvas-stage-panel glass-panel">
          <div className="tuner-status-strip">
            <div className="hud-group">
              <button
                type="button"
                className={`hud-btn ${visualLayer === 'original' ? 'active' : ''}`}
                onClick={() => setVisualLayer('original')}
              >
                <Scan size={13} />
                <span>Ảnh / Khung gốc</span>
              </button>
              <button
                type="button"
                className={`hud-btn ${visualLayer === 'highpass' ? 'active' : ''}`}
                onClick={() => setVisualLayer('highpass')}
              >
                <Activity size={13} />
                <span>Bản đồ Nhiễu Cao Tần</span>
              </button>
              <button
                type="button"
                className={`hud-btn ${visualLayer === 'lsb' ? 'active' : ''}`}
                onClick={() => setVisualLayer('lsb')}
              >
                <Binary size={13} />
                <span>Mặt phẳng Bit LSB</span>
              </button>
            </div>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {report.width} × {report.height}px
            </span>
          </div>

          <div className="canvas-viewport" style={{ padding: 20, minHeight: 360 }}>
            <div
              className="canvas-frame-wrapper"
              style={{
                width: 'min(100%, 820px)',
                aspectRatio: `${report.width} / ${report.height}`,
              }}
            >
              <img
                src={activeImageSrc}
                alt={report.file.name}
                className="canvas-img"
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'contain',
                  imageRendering: visualLayer === 'lsb' ? 'pixelated' : 'auto',
                }}
              />

              {visualLayer === 'original' && report.watermark?.detection.matchFound && (
                <div
                  className="roi-box"
                  style={{
                    left: `${(report.watermark.box.x / report.width) * 100}%`,
                    top: `${(report.watermark.box.y / report.height) * 100}%`,
                    width: `${(report.watermark.box.width / report.width) * 100}%`,
                    height: `${(report.watermark.box.height / report.height) * 100}%`,
                    pointerEvents: 'none',
                  }}
                >
                  <div className="roi-label">
                    ✦ Phát hiện Logo ({Math.round(report.watermark.detection.score * 100)}%)
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Binary Container Chunk Tree */}
          <div className="chunk-strip">
            <div className="section-label" style={{ marginBottom: 8 }}>
              <span>Cấu trúc Nhị Phân Container ({report.metadata.chunks.length} khối)</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5 }}>
                {report.file.name}
              </span>
            </div>
            <div className="chunk-pills">
              {report.metadata.chunks.map((ch, idx) => (
                <div
                  key={`${ch.type}-${ch.offset}-${idx}`}
                  className={`chunk-pill hl-${ch.highlight ?? 'normal'}`}
                  title={`Offset: 0x${ch.offset.toString(16)} · Size: ${ch.size} bytes`}
                >
                  <strong>{ch.type}</strong>
                  <span>{formatBytes(ch.size)}</span>
                  {ch.note && <em>{ch.note}</em>}
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Right: Detailed Metadata + Meta AI / SynthID Note + Actions */}
        <aside className="inspector-panel glass-panel" style={{ maxHeight: 'none' }}>
          <div className="synthid-note-box">
            <Info size={16} color="#38bdf8" style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>Meta AI (Video Seal) &amp; Google SynthID</strong>
              <p>
                Cả <strong>Meta AI</strong> và <strong>Google AI</strong> đều nhúng lớp metadata{' '}
                <strong>C2PA + IPTC (trainedAlgorithmicMedia) + XMP</strong> (nút bên dưới có thể{' '}
                <strong>xóa sạch 100% cho cả Ảnh lẫn Video MP4</strong> mà không giảm chất lượng).
                Riêng lớp <em>watermark mật mã trong pixel</em> (Google SynthID / Meta Stable Signature
                / Video Seal) dùng khóa bí mật riêng của hãng nên chỉ xác thực mật mã tuyệt đối bằng bộ
                giải mã chính thức của hãng.
              </p>
            </div>
          </div>

          {report.metadata.aiSignatures.length > 0 && (
            <div className="inspector-section">
              <div className="section-label">
                <span>Chữ ký AI đã phát hiện ({report.metadata.aiSignatures.length})</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                {report.metadata.aiSignatures.map((sig, i) => (
                  <div key={i} className="sig-row">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <strong style={{ fontSize: 12, color: '#fda4af' }}>{sig.provider}</strong>
                      <span className="micro-pill-btn" style={{ color: '#fb7185' }}>
                        {sig.confidence === 'verified' ? 'XÁC THỰC' : 'CAO'}
                      </span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-primary)', marginTop: 2 }}>
                      {sig.evidence}
                    </div>
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
                      Vị trí: {sig.source}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="inspector-section">
            <div className="section-label">
              <span>Chi tiết Metadata ({report.metadata.entries.length})</span>
            </div>
            {report.metadata.entries.length === 0 ? (
              <div style={{ fontSize: 12, color: '#6ee7b7', display: 'flex', alignItems: 'center', gap: 6 }}>
                <CheckCircle2 size={14} />
                <span>Không tìm thấy trường EXIF / XMP / IPTC / C2PA ẩn nào trong file.</span>
              </div>
            ) : (
              <div className="meta-table">
                {report.metadata.entries.slice(0, 18).map((ent, idx) => (
                  <div key={idx} className={`meta-row ${ent.suspicious ? 'suspicious' : ''}`}>
                    <span className="meta-key">{ent.key}</span>
                    <span className="meta-val">{ent.value}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {report.forensics && (
            <div className="inspector-section">
              <div className="section-label">
                <span>Phân tích Phổ Pixel &amp; Nhiễu</span>
              </div>
              <ul className="forensic-obs-list">
                {report.forensics.observations.map((obs, i) => (
                  <li key={i}>{obs}</li>
                ))}
              </ul>
            </div>
          )}

          {report.metadata.rawTextBlocks.length > 0 && (
            <div className="inspector-section">
              <div className="section-label">
                <span>Dữ liệu thô (Raw XMP / C2PA / MP4 Atoms)</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {report.metadata.rawTextBlocks.map((blk, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="micro-pill-btn"
                    style={
                      activeRawIdx === idx
                        ? { background: 'var(--accent-soft)', borderColor: 'var(--accent-2)' }
                        : undefined
                    }
                    onClick={() => setActiveRawIdx(idx)}
                  >
                    {blk.label}
                  </button>
                ))}
              </div>
              <pre className="raw-meta-pre">
                {report.metadata.rawTextBlocks[activeRawIdx]?.content ?? ''}
              </pre>
            </div>
          )}

          {stripStatus && (
            <div className="inspector-section">
              <div className="slider-header">
                <span style={{ fontSize: 11.5 }}>{stripStatus.label}</span>
                <span className="slider-val">{stripStatus.pct}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${stripStatus.pct}%` }} />
              </div>
            </div>
          )}

          {/* Action Buttons (WORKS FOR BOTH IMAGES AND VIDEOS!) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9, marginTop: 'auto' }}>
            <button
              type="button"
              className="btn btn-primary btn-lg"
              disabled={isStripping}
              onClick={() => void handleStripAndRescan(true)}
            >
              {isStripping ? <Loader2 size={16} className="spin" /> : <Eraser size={16} />}
              <span>
                {report.isVideo
                  ? 'Xóa Sạch Metadata Video MP4 (Lossless)'
                  : 'Xóa Sạch Metadata & Tải Ảnh (.PNG)'}
              </span>
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-lg"
              disabled={isStripping}
              onClick={() => void handleStripAndRescan(false)}
            >
              <RefreshCw size={15} />
              <span>Làm sạch Metadata &amp; Quét lại kiểm chứng</span>
            </button>

            {report.watermark?.detection.matchFound && (
              <button
                type="button"
                className="btn btn-success btn-lg"
                onClick={() => {
                  if (report.isVideo) {
                    onGoToVideoTab();
                  } else {
                    onSendImageToRemover(report.file);
                  }
                }}
              >
                <Sparkles size={16} />
                <span>Chuyển sang Xóa Logo {report.isVideo ? 'Video' : 'Ảnh'}</span>
                <ArrowRight size={15} />
              </button>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
};
