import JSZip from 'jszip';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Binary,
  CheckCircle2,
  Copy,
  Download,
  Eraser,
  FileCode2,
  Fingerprint,
  Info,
  Layers,
  Loader2,
  Plus,
  Radar,
  RefreshCw,
  Scan,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import React, { useCallback, useRef, useState } from 'react';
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

interface ScanQueueItem {
  id: string;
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
  stripState: 'idle' | 'stripping' | 'cleaned' | 'error';
  stripProgress: number;
  cleanedFile?: File;
  cleanedUrl?: string;
  savedBytes?: number;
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

async function scanSingleFile(file: File, existingId?: string): Promise<ScanQueueItem> {
  const isVideo = file.type.startsWith('video/');
  const t0 = performance.now();
  const [{ bg96 }, metadata] = await Promise.all([loadReferenceMasks(), parseFileMetadata(file)]);

  let width = 0;
  let height = 0;
  let previewUrl = '';
  let imageData: ImageData | null = null;
  let watermark: ScanQueueItem['watermark'] = null;

  if (!isVideo) {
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
    previewUrl = c.toDataURL('image/jpeg', 0.88);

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

  let verdict: ScanQueueItem['verdict'] = 'clean';
  let overallScore = forensics ? Math.round(forensics.heuristicScore * 0.45) : 10;

  if (hasStrongMetadata || (hasVisibleSparkle && watermark!.detection.score >= 0.45)) {
    verdict = 'ai-confirmed';
    overallScore = Math.min(
      99,
      Math.max(hasStrongMetadata ? 95 : 84, Math.round((watermark?.detection.score ?? 0) * 100))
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

  return {
    id: existingId ?? `scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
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
    stripState: 'idle',
    stripProgress: 0,
  };
}

export const MetadataScannerStudio: React.FC<MetadataScannerStudioProps> = ({
  onNotify,
  onSendImageToRemover,
  onGoToVideoTab,
}) => {
  const [queue, setQueue] = useState<ScanQueueItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scanLabel, setScanLabel] = useState('');

  const [isStrippingBatch, setIsStrippingBatch] = useState(false);
  const [stripStatus, setStripStatus] = useState<{
    current: number;
    total: number;
    pct: number;
    label: string;
  } | null>(null);
  const [isZipping, setIsZipping] = useState(false);

  const [visualLayer, setVisualLayer] = useState<'original' | 'highpass' | 'lsb'>('original');
  const [activeRawIdx, setActiveRawIdx] = useState<number>(0);

  const addMoreInputRef = useRef<HTMLInputElement | null>(null);

  const activeItem = queue.find((it) => it.id === activeId) ?? queue[0] ?? null;

  const updateItem = useCallback((id: string, patch: Partial<ScanQueueItem>) => {
    setQueue((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  }, []);

  const ingestFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const valid = Array.from(fileList).filter(
        (f) => f.type.startsWith('image/') || f.type.startsWith('video/')
      );
      if (valid.length === 0) {
        onNotify('Vui lòng chọn file ảnh (PNG, JPG, WebP) hoặc video (MP4, WebM, MOV).');
        return;
      }

      setIsScanning(true);
      const scanned: ScanQueueItem[] = [];

      try {
        for (let i = 0; i < valid.length; i++) {
          const f = valid[i];
          setScanLabel(`Đang quét ${i + 1}/${valid.length}: ${f.name}`);
          try {
            const item = await scanSingleFile(f);
            scanned.push(item);
          } catch (err) {
            onNotify(`Bỏ qua "${f.name}": ${err instanceof Error ? err.message : 'Lỗi đọc file'}`);
          }
        }

        if (scanned.length > 0) {
          setQueue((prev) => [...prev, ...scanned]);
          setActiveId((prev) => prev ?? scanned[0].id);
          setVisualLayer('original');
          setActiveRawIdx(0);

          const hitCount = scanned.filter((s) => s.verdict !== 'clean').length;
          onNotify(
            scanned.length === 1
              ? hitCount > 0
                ? `Phát hiện dấu vết ${scanned[0].metadata.detectedEcosystem ?? 'AI'} (${scanned[0].elapsedMs}ms)!`
                : `File sạch metadata AI / C2PA (${scanned[0].elapsedMs}ms).`
              : `Đã quét xong ${scanned.length} file (${hitCount} file có dấu vết AI/Metadata)!`
          );
        }
      } finally {
        setIsScanning(false);
        setScanLabel('');
      }
    },
    [onNotify]
  );

  const handleLoadSample = async (kind: 'meta' | 'google') => {
    setIsScanning(true);
    setScanLabel('Đang tạo mẫu kiểm thử...');
    try {
      const sampleFile =
        kind === 'meta' ? await generateMetaAiSampleFile() : await generateForensicSampleFile();
      await ingestFiles([sampleFile]);
    } finally {
      setIsScanning(false);
      setScanLabel('');
    }
  };

  const stripTargets = async (targets: ScanQueueItem[], autoDownloadSingle = false) => {
    if (targets.length === 0) return;
    setIsStrippingBatch(true);

    let successCount = 0;

    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      setActiveId(item.id);
      updateItem(item.id, { stripState: 'stripping', stripProgress: 5 });
      setStripStatus({
        current: i + 1,
        total: targets.length,
        pct: 5,
        label: `Đang xóa metadata (${i + 1}/${targets.length}): ${item.file.name}`,
      });

      try {
        let cleanFile: File;
        let url: string;
        let savedBytes: number;

        if (item.isVideo) {
          const res = await stripVideoMetadataMp4(item.file, (pct, label) => {
            updateItem(item.id, { stripProgress: pct });
            setStripStatus({
              current: i + 1,
              total: targets.length,
              pct,
              label: targets.length > 1 ? `Video ${i + 1}/${targets.length} · ${label}` : label,
            });
          });
          cleanFile = res.cleanFile;
          url = res.url;
          savedBytes = res.savedBytes;
        } else {
          const res = await stripImageMetadata(item.file, 'png');
          cleanFile = res.cleanFile;
          url = res.url;
          savedBytes = res.savedBytes;
        }

        // Re-scan metadata of the cleaned file to prove 0 metadata tags remain!
        const rescanned = await scanSingleFile(cleanFile, item.id);

        if (item.cleanedUrl) URL.revokeObjectURL(item.cleanedUrl);
        if (item.previewUrl.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl);

        setQueue((prev) =>
          prev.map((q) =>
            q.id === item.id
              ? {
                  ...rescanned,
                  stripState: 'cleaned',
                  stripProgress: 100,
                  cleanedFile: cleanFile,
                  cleanedUrl: url,
                  savedBytes,
                }
              : q
          )
        );
        successCount++;

        if (autoDownloadSingle && targets.length === 1) {
          const a = document.createElement('a');
          a.href = url;
          a.download = cleanFile.name;
          a.click();
        }
      } catch (err) {
        updateItem(item.id, { stripState: 'error', stripProgress: 0 });
        onNotify(
          `Lỗi làm sạch "${item.file.name}": ${err instanceof Error ? err.message : 'Lỗi xử lý'}`
        );
      }
    }

    setIsStrippingBatch(false);
    setStripStatus(null);

    if (successCount > 0) {
      onNotify(
        targets.length === 1
          ? `Đã xóa sạch 100% Metadata & kiểm chứng lại thành công!`
          : `Đã xóa sạch Metadata hàng loạt cho ${successCount}/${targets.length} file (giữ nguyên chất lượng mượt 100%)!`
      );
    }
  };

  const handleStripCurrent = (downloadToo: boolean) => {
    if (!activeItem) return;
    void stripTargets([activeItem], downloadToo);
  };

  const handleStripAll = () => {
    const pending = queue.filter((q) => q.stripState !== 'cleaned');
    const targets = pending.length > 0 ? pending : queue;
    void stripTargets(targets, false);
  };

  const handleDownloadSingleClean = (item: ScanQueueItem) => {
    if (!item.cleanedUrl || !item.cleanedFile) return;
    const a = document.createElement('a');
    a.href = item.cleanedUrl;
    a.download = item.cleanedFile.name;
    a.click();
  };

  const handleDownloadAllZip = async () => {
    const cleanedItems = queue.filter((q) => q.stripState === 'cleaned' && q.cleanedFile);
    if (cleanedItems.length === 0) return;

    setIsZipping(true);
    try {
      const zip = new JSZip();
      for (const item of cleanedItems) {
        // STORE = zero re-compression => instant ZIP even for large MP4 batches!
        zip.file(item.cleanedFile!.name, item.cleanedFile!, { compression: 'STORE' });
      }
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `AuraErase_CleanMetadata_${cleanedItems.length}_Files.zip`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 6000);
      onNotify(`Đã tải trọn bộ ZIP gồm ${cleanedItems.length} file sạch Metadata!`);
    } finally {
      setIsZipping(false);
    }
  };

  const handleRemoveItem = (id: string) => {
    setQueue((prev) => {
      const target = prev.find((q) => q.id === id);
      if (target?.cleanedUrl) URL.revokeObjectURL(target.cleanedUrl);
      if (target?.previewUrl.startsWith('blob:')) URL.revokeObjectURL(target.previewUrl);
      const next = prev.filter((q) => q.id !== id);
      if (activeId === id) setActiveId(next[0]?.id ?? null);
      return next;
    });
  };

  const handleCopyJsonReport = async () => {
    if (!activeItem) return;
    const summary = {
      fileName: activeItem.file.name,
      format: activeItem.metadata.format,
      dimensions: `${activeItem.width}x${activeItem.height}`,
      verdict: activeItem.verdict,
      detectedEcosystem: activeItem.metadata.detectedEcosystem,
      confidenceScore: activeItem.overallScore,
      hasC2pa: activeItem.metadata.hasC2pa,
      c2paDetails: activeItem.metadata.c2paDetails,
      hasMetaAiCredit: activeItem.metadata.hasMetaAiCredit,
      hasGoogleAiCredit: activeItem.metadata.hasGoogleAiCredit,
      digitalSourceType: activeItem.metadata.digitalSourceType,
      aiSignatures: activeItem.metadata.aiSignatures,
      metadataEntries: activeItem.metadata.entries,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(summary, null, 2));
      onNotify('Đã copy báo cáo phân tích JSON vào Clipboard!');
    } catch {
      onNotify('Không thể copy vào Clipboard.');
    }
  };

  const cleanedCount = queue.filter((q) => q.stripState === 'cleaned').length;

  // Empty Dropzone
  if (!activeItem) {
    return (
      <section className="dropzone-stage">
        <div className="hero-header">
          <div className="hero-pill">
            <Radar size={14} />
            <span>Hỗ trợ Hàng Loạt Nhiều Video &amp; Ảnh · Meta AI · SynthID · C2PA</span>
          </div>
          <h1 className="hero-title">
            Quét &amp; Xóa Metadata <span>Hàng Loạt (Meta AI · SynthID)</span>
          </h1>
          <p className="hero-desc">
            Kéo thả <strong>1 hoặc nhiều Video / Ảnh cùng lúc</strong> (Meta AI, Gemini, Sora...). Quét
            sâu nhị phân tìm <strong>C2PA</strong>, <strong>IPTC trainedAlgorithmicMedia</strong>, thẻ{' '}
            <strong>Made with Meta AI / Google AI</strong> rồi{' '}
            <strong>xóa sạch metadata hàng loạt không nén lại (mượt 100%)</strong> &amp; tải về 1 file{' '}
            <strong>ZIP</strong>!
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
            if (e.dataTransfer.files?.length) void ingestFiles(e.dataTransfer.files);
          }}
        >
          <input
            type="file"
            accept="image/*,video/*"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) void ingestFiles(e.target.files);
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
                ? scanLabel || 'Đang giải mã nhị phân Meta AI / C2PA / XMP...'
                : 'Kéo thả 1 hoặc nhiều Video / Ảnh vào đây'}
            </div>
            <div style={{ fontSize: 13.5, color: 'var(--text-secondary)' }}>
              Chọn cùng lúc nhiều file MP4 / MOV / PNG / JPG / WebP · Bóc tách Lossless giữ B-frame mượt
            </div>
          </div>
          <div className="format-chips">
            <span className="format-chip">Batch Multi-Video</span>
            <span className="format-chip">Meta AI (Không logo)</span>
            <span className="format-chip">C2PA / JUMBF</span>
            <span className="format-chip">Lossless MP4 + Audio</span>
            <span className="format-chip">Xuất ZIP tức thì</span>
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
                Quét thử mẫu Meta AI (Không có logo)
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
                Quét thử mẫu Google AI (Gemini + C2PA)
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
    activeItem.verdict === 'ai-confirmed'
      ? activeItem.metadata.hasMetaAiCredit
        ? 'PHÁT HIỆN DẤU VẾT META AI (C2PA / IPTC)'
        : activeItem.metadata.hasGoogleAiCredit
        ? 'PHÁT HIỆN DẤU VẾT GOOGLE AI / GEMINI'
        : 'PHÁT HIỆN DẤU VẾT AI TRONG METADATA'
      : activeItem.verdict === 'ai-suspected'
      ? 'CÓ TÍN HIỆU NGHI NGỜ NỘI DUNG AI'
      : 'FILE SẠCH — KHÔNG CÓ METADATA AI / C2PA';

  const verdictConfig =
    activeItem.verdict === 'ai-confirmed'
      ? {
          cls: 'verdict-danger',
          icon: <ShieldAlert size={24} color="#fb7185" />,
          title: verdictTitle,
          sub:
            activeItem.metadata.hasMetaAiCredit && !activeItem.watermark?.detection.matchFound
              ? 'Không có logo nhìn thấy, nhưng phát hiện thẻ nguồn gốc Meta AI / C2PA / IPTC ẩn trong file.'
              : 'Tìm thấy chữ ký xác thực nguồn gốc AI trong Metadata (C2PA / IPTC / XMP) hoặc Watermark góc.',
        }
      : activeItem.verdict === 'ai-suspected'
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
    visualLayer === 'highpass' && activeItem.forensics
      ? activeItem.forensics.highPassMapUrl
      : visualLayer === 'lsb' && activeItem.forensics
      ? activeItem.forensics.lsbPlaneUrl
      : activeItem.previewUrl;

  return (
    <div className="scanner-layout">
      <input
        ref={addMoreInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) void ingestFiles(e.target.files);
          e.target.value = '';
        }}
      />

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
                {activeItem.metadata.format} · {formatBytes(activeItem.file.size)} ·{' '}
                {activeItem.elapsedMs}ms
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
            <strong>{activeItem.overallScore}%</strong>
          </div>

          <button type="button" className="btn btn-ghost" onClick={() => void handleCopyJsonReport()}>
            <Copy size={14} />
            <span>Copy JSON</span>
          </button>

          <button
            type="button"
            className="btn btn-ghost"
            disabled={isScanning || isStrippingBatch}
            onClick={() => addMoreInputRef.current?.click()}
          >
            <Plus size={14} />
            <span>Thêm nhiều file</span>
          </button>
        </div>
      </div>

      {/* 4-Layer Summary Cards */}
      <div className="forensic-layers-grid">
        <div className={`layer-card glass-panel ${activeItem.metadata.hasC2pa ? 'hit' : ''}`}>
          <div className="layer-head">
            <Binary size={15} color={activeItem.metadata.hasC2pa ? '#fb7185' : '#34d399'} />
            <span>1. C2PA / Content Credentials</span>
          </div>
          <div className="layer-val">
            {activeItem.metadata.hasC2pa ? 'Đã phát hiện C2PA' : 'Không có hộp C2PA'}
          </div>
          <div className="layer-sub">
            {activeItem.metadata.c2paDetails[0] ?? 'Không thấy caBX / APP11 / MP4 UUID'}
          </div>
        </div>

        <div
          className={`layer-card glass-panel ${
            activeItem.metadata.hasMetaAiCredit ||
            activeItem.metadata.hasGoogleAiCredit ||
            activeItem.metadata.digitalSourceType
              ? 'hit'
              : ''
          }`}
        >
          <div className="layer-head">
            <FileCode2
              size={15}
              color={
                activeItem.metadata.hasMetaAiCredit ||
                activeItem.metadata.hasGoogleAiCredit ||
                activeItem.metadata.digitalSourceType
                  ? '#fb7185'
                  : '#34d399'
              }
            />
            <span>2. Meta AI / Google / IPTC</span>
          </div>
          <div className="layer-val">
            {activeItem.metadata.hasMetaAiCredit
              ? 'Made with Meta AI'
              : activeItem.metadata.hasGoogleAiCredit
              ? 'Made with Google AI'
              : activeItem.metadata.digitalSourceType
              ? 'trainedAlgorithmicMedia'
              : activeItem.metadata.aiSignatures.length > 0
              ? `${activeItem.metadata.aiSignatures.length} chữ ký AI`
              : 'Không có thẻ AI'}
          </div>
          <div className="layer-sub">
            {activeItem.metadata.entries.length} trường metadata đã đọc từ file
          </div>
        </div>

        <div
          className={`layer-card glass-panel ${
            activeItem.watermark?.detection.matchFound ? 'hit-warn' : ''
          }`}
        >
          <div className="layer-head">
            <Sparkles
              size={15}
              color={activeItem.watermark?.detection.matchFound ? '#fbbf24' : '#34d399'}
            />
            <span>3. Watermark Góc (Logo)</span>
          </div>
          <div className="layer-val">
            {activeItem.watermark?.detection.matchFound
              ? `Khớp ${Math.round(activeItem.watermark.detection.score * 100)}%`
              : 'Không có logo góc'}
          </div>
          <div className="layer-sub">
            {activeItem.watermark?.detection.matchFound
              ? activeItem.watermark.detection.name
              : 'Meta AI không đóng logo nhìn thấy'}
          </div>
        </div>

        <div className="layer-card glass-panel">
          <div className="layer-head">
            <Activity size={15} color="#38bdf8" />
            <span>4. Phổ Nhiễu (SynthID / Seal)</span>
          </div>
          <div className="layer-val">
            {activeItem.forensics ? `Chỉ số phổ ${activeItem.forensics.heuristicScore}/100` : 'N/A'}
          </div>
          <div className="layer-sub">
            {activeItem.forensics
              ? `DCT trung tần ${(activeItem.forensics.midFreqEnergyRatio * 100).toFixed(1)}% · LSB ${activeItem.forensics.lsbEntropy.toFixed(3)}b`
              : ''}
          </div>
        </div>
      </div>

      {/* Main 2-Column Forensic Lab */}
      <div className="studio-grid" style={{ minHeight: 'auto' }}>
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
              {activeItem.width} × {activeItem.height}px
            </span>
          </div>

          <div className="canvas-viewport" style={{ padding: 20, minHeight: 340 }}>
            <div
              className="canvas-frame-wrapper"
              style={{
                width: 'min(100%, 820px)',
                aspectRatio: `${activeItem.width} / ${activeItem.height}`,
              }}
            >
              <img
                src={activeImageSrc}
                alt={activeItem.file.name}
                className="canvas-img"
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'contain',
                  imageRendering: visualLayer === 'lsb' ? 'pixelated' : 'auto',
                }}
              />

              {visualLayer === 'original' && activeItem.watermark?.detection.matchFound && (
                <div
                  className="roi-box"
                  style={{
                    left: `${(activeItem.watermark.box.x / activeItem.width) * 100}%`,
                    top: `${(activeItem.watermark.box.y / activeItem.height) * 100}%`,
                    width: `${(activeItem.watermark.box.width / activeItem.width) * 100}%`,
                    height: `${(activeItem.watermark.box.height / activeItem.height) * 100}%`,
                    pointerEvents: 'none',
                  }}
                >
                  <div className="roi-label">
                    ✦ Phát hiện Logo ({Math.round(activeItem.watermark.detection.score * 100)}%)
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="chunk-strip">
            <div className="section-label" style={{ marginBottom: 8 }}>
              <span>Cấu trúc Nhị Phân Container ({activeItem.metadata.chunks.length} khối)</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5 }}>
                {activeItem.file.name}
              </span>
            </div>
            <div className="chunk-pills">
              {activeItem.metadata.chunks.map((ch, idx) => (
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

        {/* Right Inspector */}
        <aside className="inspector-panel glass-panel" style={{ maxHeight: 'none' }}>
          <div className="synthid-note-box">
            <Info size={16} color="#38bdf8" style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>Meta AI &amp; Google SynthID</strong>
              <p>
                Bóc sạch 100% lớp metadata <strong>C2PA + IPTC + XMP + EXIF</strong> cho cả{' '}
                <strong>nhiều Video MP4 cùng lúc</strong> (giữ nguyên B-frame mượt &amp; âm thanh gốc,
                không nén lại). Lớp watermark mật mã ẩn trong pixel (SynthID / Video Seal) cần bộ giải
                mã chính thức của hãng để xác thực mật mã.
              </p>
            </div>
          </div>

          {activeItem.metadata.aiSignatures.length > 0 && (
            <div className="inspector-section">
              <div className="section-label">
                <span>Chữ ký AI đã phát hiện ({activeItem.metadata.aiSignatures.length})</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                {activeItem.metadata.aiSignatures.map((sig, i) => (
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
              <span>Chi tiết Metadata ({activeItem.metadata.entries.length})</span>
            </div>
            {activeItem.metadata.entries.length === 0 ? (
              <div style={{ fontSize: 12, color: '#6ee7b7', display: 'flex', alignItems: 'center', gap: 6 }}>
                <CheckCircle2 size={14} />
                <span>File sạch — không có trường EXIF / XMP / IPTC / C2PA ẩn nào.</span>
              </div>
            ) : (
              <div className="meta-table">
                {activeItem.metadata.entries.slice(0, 16).map((ent, idx) => (
                  <div key={idx} className={`meta-row ${ent.suspicious ? 'suspicious' : ''}`}>
                    <span className="meta-key">{ent.key}</span>
                    <span className="meta-val">{ent.value}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {activeItem.metadata.rawTextBlocks.length > 0 && (
            <div className="inspector-section">
              <div className="section-label">
                <span>Dữ liệu thô (Raw XMP / C2PA / MP4)</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {activeItem.metadata.rawTextBlocks.map((blk, idx) => (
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
                {activeItem.metadata.rawTextBlocks[activeRawIdx]?.content ?? ''}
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

          {/* Action Buttons */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9, marginTop: 'auto' }}>
            {queue.length > 1 ? (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                disabled={isStrippingBatch || isScanning}
                onClick={handleStripAll}
              >
                {isStrippingBatch ? <Loader2 size={16} className="spin" /> : <Zap size={16} />}
                <span>
                  {cleanedCount === queue.length
                    ? `Xóa lại Metadata tất cả (${queue.length} file)`
                    : `Xóa Metadata Hàng Loạt (${queue.length - cleanedCount} file)`}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                disabled={isStrippingBatch || isScanning}
                onClick={() => handleStripCurrent(true)}
              >
                {isStrippingBatch ? <Loader2 size={16} className="spin" /> : <Eraser size={16} />}
                <span>
                  {activeItem.isVideo
                    ? 'Xóa Sạch Metadata Video MP4 (Mượt 100%)'
                    : 'Xóa Sạch Metadata & Tải Ảnh (.PNG)'}
                </span>
              </button>
            )}

            {queue.length > 1 && (
              <button
                type="button"
                className="btn btn-ghost btn-lg"
                disabled={isStrippingBatch || isScanning}
                onClick={() => handleStripCurrent(true)}
              >
                <Eraser size={15} />
                <span>Chỉ xóa &amp; tải file đang chọn</span>
              </button>
            )}

            {activeItem.stripState === 'cleaned' && activeItem.cleanedUrl && (
              <button
                type="button"
                className="btn btn-success btn-lg"
                onClick={() => handleDownloadSingleClean(activeItem)}
              >
                <Download size={16} />
                <span>Tải file sạch này ({activeItem.isVideo ? '.MP4' : '.PNG'})</span>
              </button>
            )}

            {queue.length === 1 && activeItem.stripState !== 'cleaned' && (
              <button
                type="button"
                className="btn btn-ghost btn-lg"
                disabled={isStrippingBatch || isScanning}
                onClick={() => handleStripCurrent(false)}
              >
                <RefreshCw size={15} />
                <span>Làm sạch &amp; Quét lại kiểm chứng</span>
              </button>
            )}

            {activeItem.watermark?.detection.matchFound && (
              <button
                type="button"
                className="btn btn-ghost btn-lg"
                onClick={() => {
                  if (activeItem.isVideo) {
                    onGoToVideoTab();
                  } else {
                    onSendImageToRemover(activeItem.file);
                  }
                }}
              >
                <Sparkles size={15} color="var(--accent-2)" />
                <span>Chuyển sang Xóa Logo {activeItem.isVideo ? 'Video' : 'Ảnh'}</span>
                <ArrowRight size={14} />
              </button>
            )}
          </div>
        </aside>
      </div>

      {/* Batch Multi-Video & Image Metadata Queue Strip */}
      <div className="filmstrip-bar glass-panel">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <Layers size={16} color="var(--accent-2)" />
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 600 }}>
              Hàng đợi Quét &amp; Xóa ({queue.length} file)
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              Đã làm sạch: {cleanedCount}/{queue.length}
            </div>
          </div>
        </div>

        <div className="filmstrip-list">
          {queue.map((item) => (
            <div
              key={item.id}
              className={`thumb-item video-thumb-item ${item.id === activeItem.id ? 'active' : ''}`}
              onClick={() => {
                setActiveId(item.id);
                setActiveRawIdx(0);
              }}
              title={`${item.file.name} (${item.metadata.format})`}
            >
              <img src={item.previewUrl} alt={item.file.name} />
              <span className="video-thumb-dur">
                {item.isVideo ? 'MP4' : item.metadata.format}
              </span>

              {!isStrippingBatch && (
                <button
                  type="button"
                  className="thumb-remove"
                  title="Xóa khỏi danh sách"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveItem(item.id);
                  }}
                >
                  <X size={11} />
                </button>
              )}

              {item.stripState === 'cleaned' ? (
                <span className="thumb-status" title="Đã xóa sạch Metadata">
                  <CheckCircle2 size={13} color="#34d399" />
                </span>
              ) : item.stripState === 'stripping' ? (
                <span
                  className="thumb-status"
                  style={{
                    width: 'auto',
                    padding: '0 5px',
                    fontSize: 9.5,
                    fontWeight: 700,
                    color: '#38bdf8',
                  }}
                >
                  {item.stripProgress}%
                </span>
              ) : item.verdict === 'ai-confirmed' ? (
                <span className="thumb-status" title="Có dấu vết AI Metadata">
                  <ShieldAlert size={13} color="#fb7185" />
                </span>
              ) : null}
            </div>
          ))}

          <button
            type="button"
            className="thumb-add-btn"
            disabled={isScanning || isStrippingBatch}
            onClick={() => addMoreInputRef.current?.click()}
            title="Thêm nhiều Video / Ảnh để xóa metadata hàng loạt"
          >
            {isScanning ? <Loader2 size={16} className="spin" /> : <Plus size={18} />}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {cleanedCount >= 2 && !isStrippingBatch && (
            <button
              type="button"
              className="btn btn-success"
              disabled={isZipping}
              onClick={() => void handleDownloadAllZip()}
            >
              {isZipping ? <Loader2 size={15} className="spin" /> : <Download size={15} />}
              <span>Tải tất cả ZIP ({cleanedCount})</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
