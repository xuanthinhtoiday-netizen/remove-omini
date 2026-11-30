/**
 * 100% Client-Side Binary Metadata, C2PA / Content Credentials, XMP, IPTC, EXIF,
 * and Container Chunk Parser for PNG, JPEG, WebP, and MP4/MOV files.
 *
 * Specialized detection for:
 * - Meta AI (Imagine with Meta AI, Emu, Movie Gen, Video Seal, Facebook/Instagram AI info)
 * - Google AI (Gemini, Nano Banana, Imagen, Veo, Gemini Omni, SynthID references)
 * - OpenAI (ChatGPT, DALL-E, Sora), Adobe Firefly, Midjourney, ComfyUI, Runway, Kling, Luma
 * - C2PA / JUMBF Content Credentials (PNG caBX, JPEG APP11, WebP C2PA, MP4 uuid)
 * - IPTC DigitalSourceType (trainedAlgorithmicMedia / compositeWithTrainedAlgorithmicMedia)
 */

export interface ContainerChunkInfo {
  type: string;
  offset: number;
  size: number;
  note?: string;
  highlight?: 'ai' | 'c2pa' | 'meta' | 'normal';
}

export interface MetadataEntry {
  category: 'ai' | 'c2pa' | 'xmp' | 'exif' | 'container';
  key: string;
  value: string;
  suspicious?: boolean;
}

export interface AiSignatureMatch {
  source: string;
  provider: string;
  evidence: string;
  confidence: 'verified' | 'high' | 'medium';
}

export interface ParsedFileMetadata {
  format: 'PNG' | 'JPEG' | 'WEBP' | 'MP4/MOV' | 'UNKNOWN';
  fileName: string;
  fileSize: number;
  mimeType: string;
  hasC2pa: boolean;
  c2paDetails: string[];
  hasGoogleAiCredit: boolean;
  hasMetaAiCredit: boolean;
  detectedEcosystem: string | null;
  digitalSourceType: string | null;
  aiSignatures: AiSignatureMatch[];
  entries: MetadataEntry[];
  chunks: ContainerChunkInfo[];
  rawTextBlocks: Array<{ label: string; content: string }>;
}

const AI_PATTERNS: Array<{
  regex: RegExp;
  provider: string;
  label: string;
  confidence: 'verified' | 'high' | 'medium';
}> = [
  {
    regex: /trainedAlgorithmicMedia/i,
    provider: 'IPTC AI Standard (Meta / Google / C2PA)',
    label: 'IPTC DigitalSourceType: trainedAlgorithmicMedia',
    confidence: 'verified',
  },
  {
    regex: /compositeWithTrainedAlgorithmicMedia/i,
    provider: 'IPTC AI Standard (Composite AI)',
    label: 'IPTC DigitalSourceType: compositeWithTrainedAlgorithmicMedia',
    confidence: 'verified',
  },
  {
    regex: /Imagined with AI|Imagine with Meta|Made with Meta AI|Meta\s*AI/i,
    provider: 'Meta AI (Imagine / Emu / Movie Gen)',
    label: 'Thẻ nguồn gốc Meta AI ("Made with Meta AI" / "Imagined with AI")',
    confidence: 'verified',
  },
  {
    regex: /Meta Platforms|Video\s*Seal|Stable\s*Signature|Meta\s*Emu|Movie\s*Gen/i,
    provider: 'Meta AI (Platforms / Video Seal / Emu)',
    label: 'Định danh hệ sinh thái Meta AI / Video Seal',
    confidence: 'verified',
  },
  {
    regex: /Made with Google AI/i,
    provider: 'Google Gemini / Imagen / Veo',
    label: 'Google AI Credit Tag ("Made with Google AI")',
    confidence: 'verified',
  },
  {
    regex: /SynthID/i,
    provider: 'Google DeepMind SynthID',
    label: 'Tham chiếu SynthID trong Metadata',
    confidence: 'verified',
  },
  {
    regex: /Google\s*(LLC|Gemini|Imagen|Veo|Flow|Omni)/i,
    provider: 'Google AI',
    label: 'Định danh Google AI / Gemini / Imagen / Veo',
    confidence: 'high',
  },
  {
    regex: /c2pa\.actions|c2pa\.created|c2pa\.assertions|urn:uuid:|jumbf|Content Credentials/i,
    provider: 'C2PA Content Credentials',
    label: 'Chữ ký nguồn gốc C2PA / JUMBF',
    confidence: 'verified',
  },
  {
    regex: /OpenAI|ChatGPT|DALL-?E|Sora/i,
    provider: 'OpenAI (ChatGPT / DALL-E / Sora)',
    label: 'Định danh OpenAI / Sora',
    confidence: 'high',
  },
  {
    regex: /Adobe Firefly|firefly/i,
    provider: 'Adobe Firefly',
    label: 'Định danh Adobe Firefly',
    confidence: 'high',
  },
  {
    regex: /Midjourney/i,
    provider: 'Midjourney',
    label: 'Định danh Midjourney',
    confidence: 'high',
  },
  {
    regex: /ComfyUI|Stable Diffusion|AUTOMATIC1111|InvokeAI|NovelAI|Flux\.1/i,
    provider: 'Stable Diffusion / ComfyUI / Flux',
    label: 'Thông số tạo ảnh AI (Diffusion Prompt/Workflow)',
    confidence: 'verified',
  },
  {
    regex: /RunwayML|Kling\s*AI|Luma\s*Dream|Pika\s*Labs|Hailuo|Seedance/i,
    provider: 'AI Video Generator',
    label: 'Định danh công cụ tạo Video AI',
    confidence: 'high',
  },
];

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(bytes.length, start + len);
  let out = '';
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    out += c >= 32 && c <= 126 ? String.fromCharCode(c) : ' ';
  }
  return out;
}

function decodeUtf8Safe(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return readAscii(bytes, 0, bytes.length);
  }
}

async function inflateZlib(compressed: Uint8Array): Promise<string | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    await writer.write(new Uint8Array(compressed));
    await writer.close();
    const outBuf = await new Response(ds.readable).arrayBuffer();
    return decodeUtf8Safe(new Uint8Array(outBuf));
  } catch {
    return null;
  }
}

function extractPrintableRuns(bytes: Uint8Array, minLen = 5, maxTotalChars = 18000): string[] {
  const runs: string[] = [];
  let cur = '';
  let total = 0;
  for (let i = 0; i < bytes.length && total < maxTotalChars; i++) {
    const b = bytes[i];
    if ((b >= 32 && b <= 126) || b === 9 || b === 10 || b === 13) {
      cur += String.fromCharCode(b);
    } else {
      if (cur.trim().length >= minLen) {
        const cleaned = cur.trim();
        runs.push(cleaned);
        total += cleaned.length;
      }
      cur = '';
    }
  }
  if (cur.trim().length >= minLen) runs.push(cur.trim());
  return runs;
}

const SUSPICIOUS_VALUE_RX =
  /trainedAlgorithmicMedia|Google AI|Meta AI|Meta Platforms|Imagined with AI|Gemini|Imagen|Veo|OpenAI|Midjourney|Firefly|SynthID|Video Seal|c2pa|Sora/i;

function extractXmpFields(xml: string, entries: MetadataEntry[]) {
  const tagPairs: Array<[string, RegExp, MetadataEntry['category']]> = [
    ['DigitalSourceType (IPTC)', /DigitalSourceType[^>]*>([^<]+)</i, 'ai'],
    ['DigitalSourceType (Attr)', /DigitalSourceType="([^"]+)"/i, 'ai'],
    ['Credit', /photoshop:Credit[^>]*>([^<]+)</i, 'ai'],
    ['Credit (Attr)', /photoshop:Credit="([^"]+)"/i, 'ai'],
    ['CreatorTool', /xmp:CreatorTool[^>]*>([^<]+)</i, 'xmp'],
    ['CreatorTool (Attr)', /xmp:CreatorTool="([^"]+)"/i, 'xmp'],
    ['Software / Agent', /stEvt:softwareAgent="([^"]+)"/i, 'xmp'],
    ['Producer / Publisher', /dc:publisher[\s\S]*?<rdf:li[^>]*>([^<]+)<\/rdf:li>/i, 'xmp'],
    ['Description', /dc:description[\s\S]*?<rdf:li[^>]*>([^<]+)<\/rdf:li>/i, 'xmp'],
    ['Creator', /dc:creator[\s\S]*?<rdf:li[^>]*>([^<]+)<\/rdf:li>/i, 'xmp'],
    ['CreateDate', /xmp:CreateDate[^>]*>([^<]+)</i, 'xmp'],
    ['ModifyDate', /xmp:ModifyDate[^>]*>([^<]+)</i, 'xmp'],
    ['C2PA Provenance', /dcterms:provenance[^>]*>([^<]+)</i, 'c2pa'],
  ];

  const seen = new Set<string>(entries.map((e) => `${e.key}:${e.value}`));
  for (const [key, rx, cat] of tagPairs) {
    const m = xml.match(rx);
    if (m && m[1]) {
      const val = m[1].trim();
      const dedup = `${key}:${val}`;
      if (val && !seen.has(dedup)) {
        seen.add(dedup);
        entries.push({ category: cat, key, value: val, suspicious: SUSPICIOUS_VALUE_RX.test(val) });
      }
    }
  }
}

function parseBasicExif(bytes: Uint8Array, entries: MetadataEntry[]) {
  let base = 0;
  if (
    bytes.length > 6 &&
    bytes[0] === 0x45 &&
    bytes[1] === 0x78 &&
    bytes[2] === 0x69 &&
    bytes[3] === 0x66
  ) {
    base = 6;
  }
  if (bytes.length < base + 8) return;

  const littleEndian = bytes[base] === 0x49 && bytes[base + 1] === 0x49;
  const bigEndian = bytes[base] === 0x4d && bytes[base + 1] === 0x4d;
  if (!littleEndian && !bigEndian) return;

  const dv = new DataView(bytes.buffer, bytes.byteOffset + base, bytes.byteLength - base);
  const le = littleEndian;

  try {
    const ifd0Offset = dv.getUint32(4, le);
    if (ifd0Offset + 2 > dv.byteLength) return;
    const count = dv.getUint16(ifd0Offset, le);

    const tagNames: Record<number, string> = {
      0x010e: 'ImageDescription',
      0x010f: 'Camera Make',
      0x0110: 'Camera Model',
      0x0131: 'Software',
      0x0132: 'DateTime',
      0x013b: 'Artist',
      0x8298: 'Copyright',
    };

    for (let i = 0; i < Math.min(count, 60); i++) {
      const pos = ifd0Offset + 2 + i * 12;
      if (pos + 12 > dv.byteLength) break;
      const tag = dv.getUint16(pos, le);
      const type = dv.getUint16(pos + 2, le);
      const num = dv.getUint32(pos + 4, le);
      if (type !== 2 || !tagNames[tag] || num === 0 || num > 4096) continue;

      const strStart = num <= 4 ? base + pos + 8 : base + dv.getUint32(pos + 8, le);
      if (strStart + num <= bytes.length) {
        const val = decodeUtf8Safe(bytes.subarray(strStart, strStart + num))
          .replace(/\0+$/g, '')
          .trim();
        if (val) {
          entries.push({
            category: 'exif',
            key: `EXIF:${tagNames[tag]}`,
            value: val,
            suspicious: SUSPICIOUS_VALUE_RX.test(val) || /Meta|Facebook|Instagram/i.test(val),
          });
        }
      }
    }
  } catch {
    // Ignore malformed EXIF
  }
}

function scanStringForSignatures(
  text: string,
  sourceLabel: string,
  signatures: AiSignatureMatch[],
  c2paDetails: string[]
): { foundGoogle: boolean; foundMeta: boolean; digitalSource: string | null; foundC2pa: boolean } {
  let foundGoogle = false;
  let foundMeta = false;
  let digitalSource: string | null = null;
  let foundC2pa = false;

  if (/Made with Google AI|Google\s*(Gemini|Imagen|Veo)/i.test(text)) foundGoogle = true;
  if (/Made with Meta AI|Imagined with AI|Imagine with Meta|Meta\s*AI|Meta Platforms|Video\s*Seal|Meta\s*Emu|Movie\s*Gen/i.test(text)) {
    foundMeta = true;
  }

  const dstMatch = text.match(
    /(http:\/\/cv\.iptc\.org\/newscodes\/digitalsourcetype\/[a-zA-Z0-9_-]+|trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia)/i
  );
  if (dstMatch) digitalSource = dstMatch[1];

  if (/c2pa|jumb|Content Credentials|c2pa\.actions|c2pa\.claim/i.test(text)) {
    foundC2pa = true;
    const genMatch = text.match(/claim_generator[^a-zA-Z0-9]{1,8}([a-zA-Z0-9 _./-]{3,60})/i);
    if (genMatch && genMatch[1]) {
      c2paDetails.push(`Claim Generator: ${genMatch[1].trim()}`);
    }
    const actionMatch = text.match(/(c2pa\.(created|edited|converted|published))/gi);
    if (actionMatch) {
      const uniq = [...new Set(actionMatch)];
      c2paDetails.push(`Actions: ${uniq.join(', ')}`);
    }
  }

  for (const pat of AI_PATTERNS) {
    const m = text.match(pat.regex);
    if (m) {
      const already = signatures.some(
        (s) => s.provider === pat.provider && s.source === sourceLabel && s.evidence === pat.label
      );
      if (!already) {
        signatures.push({
          source: sourceLabel,
          provider: pat.provider,
          evidence: pat.label,
          confidence: pat.confidence,
        });
      }
    }
  }

  return { foundGoogle, foundMeta, digitalSource, foundC2pa };
}

export async function parseFileMetadata(file: File): Promise<ParsedFileMetadata> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);

  const chunks: ContainerChunkInfo[] = [];
  const entries: MetadataEntry[] = [];
  const rawTextBlocks: Array<{ label: string; content: string }> = [];
  const aiSignatures: AiSignatureMatch[] = [];
  const c2paDetails: string[] = [];

  let hasC2pa = false;
  let hasGoogleAiCredit = false;
  let hasMetaAiCredit = false;
  let digitalSourceType: string | null = null;
  let format: ParsedFileMetadata['format'] = 'UNKNOWN';

  const applyScan = (text: string, label: string) => {
    const res = scanStringForSignatures(text, label, aiSignatures, c2paDetails);
    if (res.foundC2pa) hasC2pa = true;
    if (res.foundGoogle) hasGoogleAiCredit = true;
    if (res.foundMeta) hasMetaAiCredit = true;
    if (res.digitalSource && !digitalSourceType) digitalSourceType = res.digitalSource;
  };

  // ── 1. PNG PARSER ──
  if (
    bytes.length > 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    format = 'PNG';
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const len = dv.getUint32(offset, false);
      const type = readAscii(bytes, offset + 4, 4);
      const dataStart = offset + 8;
      const dataEnd = Math.min(bytes.length, dataStart + len);
      const chunkBytes = bytes.subarray(dataStart, dataEnd);

      let highlight: ContainerChunkInfo['highlight'] = 'normal';
      let note: string | undefined;

      if (type === 'IHDR' && len >= 13) {
        const w = dv.getUint32(dataStart, false);
        const h = dv.getUint32(dataStart + 4, false);
        const bitDepth = bytes[dataStart + 8];
        note = `${w}×${h}px · ${bitDepth}-bit`;
        entries.push({ category: 'container', key: 'PNG IHDR', value: `${w} × ${h} px (${bitDepth}-bit)` });
      } else if (type === 'caBX') {
        hasC2pa = true;
        highlight = 'c2pa';
        note = 'C2PA Content Credentials (JUMBF)';
        c2paDetails.push(`PNG caBX Box (${len.toLocaleString()} bytes)`);
        const runs = extractPrintableRuns(chunkBytes, 5, 12000).join('\n');
        if (runs) {
          rawTextBlocks.push({ label: 'PNG caBX (C2PA JUMBF)', content: runs.slice(0, 6000) });
          applyScan(runs, 'PNG caBX (C2PA)');
          extractXmpFields(runs, entries);
        }
        aiSignatures.push({
          source: 'PNG caBX Chunk',
          provider: 'C2PA Content Credentials',
          evidence: `Phát hiện khối dữ liệu xác thực C2PA (caBX · ${len} bytes)`,
          confidence: 'verified',
        });
      } else if (type === 'tEXt') {
        highlight = 'meta';
        const nul = chunkBytes.indexOf(0);
        const key = nul > 0 ? decodeUtf8Safe(chunkBytes.subarray(0, nul)) : 'tEXt';
        const val = nul > 0 ? decodeUtf8Safe(chunkBytes.subarray(nul + 1)) : decodeUtf8Safe(chunkBytes);
        note = key;
        const isSusp = SUSPICIOUS_VALUE_RX.test(key + val);
        if (isSusp) highlight = 'ai';
        entries.push({
          category: isSusp ? 'ai' : 'xmp',
          key: `PNG tEXt:${key}`,
          value: val.slice(0, 260),
          suspicious: isSusp,
        });
        rawTextBlocks.push({ label: `PNG tEXt (${key})`, content: val.slice(0, 6000) });
        applyScan(`${key}: ${val}`, `PNG tEXt (${key})`);
        if (val.includes('<x:xmpmeta') || val.includes('rdf:RDF')) extractXmpFields(val, entries);
      } else if (type === 'iTXt') {
        highlight = 'meta';
        const nul = chunkBytes.indexOf(0);
        const key = nul > 0 ? decodeUtf8Safe(chunkBytes.subarray(0, nul)) : 'iTXt';
        let pos = nul + 1;
        const compFlag = chunkBytes[pos] ?? 0;
        pos += 2;
        const langEnd = chunkBytes.indexOf(0, pos);
        pos = langEnd >= 0 ? langEnd + 1 : pos;
        const transEnd = chunkBytes.indexOf(0, pos);
        pos = transEnd >= 0 ? transEnd + 1 : pos;
        const textBytes = chunkBytes.subarray(pos);
        const val = compFlag === 1 ? (await inflateZlib(textBytes)) ?? decodeUtf8Safe(textBytes) : decodeUtf8Safe(textBytes);
        note = key;
        if (/XML:com\.adobe\.xmp/i.test(key) || val.includes('<x:xmpmeta')) {
          extractXmpFields(val, entries);
        } else {
          entries.push({
            category: 'xmp',
            key: `PNG iTXt:${key}`,
            value: val.slice(0, 260),
            suspicious: SUSPICIOUS_VALUE_RX.test(val),
          });
        }
        rawTextBlocks.push({ label: `PNG iTXt (${key})`, content: val.slice(0, 8000) });
        applyScan(`${key} ${val}`, `PNG iTXt (${key})`);
        if (SUSPICIOUS_VALUE_RX.test(val)) highlight = 'ai';
      } else if (type === 'zTXt') {
        highlight = 'meta';
        const nul = chunkBytes.indexOf(0);
        const key = nul > 0 ? decodeUtf8Safe(chunkBytes.subarray(0, nul)) : 'zTXt';
        const compData = chunkBytes.subarray(nul + 2);
        const inflated = await inflateZlib(compData);
        const val = inflated ?? `[Compressed ${compData.length} bytes]`;
        note = `${key} (zlib)`;
        entries.push({
          category: 'xmp',
          key: `PNG zTXt:${key}`,
          value: val.slice(0, 260),
          suspicious: SUSPICIOUS_VALUE_RX.test(val),
        });
        rawTextBlocks.push({ label: `PNG zTXt (${key})`, content: val.slice(0, 6000) });
        applyScan(`${key} ${val}`, `PNG zTXt (${key})`);
      } else if (type === 'eXIf') {
        highlight = 'meta';
        note = 'Embedded EXIF';
        parseBasicExif(chunkBytes, entries);
        const runs = extractPrintableRuns(chunkBytes, 5, 4000).join('\n');
        if (runs) applyScan(runs, 'PNG eXIf');
      }

      if (type !== 'IDAT' || chunks.filter((c) => c.type === 'IDAT').length < 3) {
        chunks.push({ type, offset, size: len, note, highlight });
      }

      offset += 12 + len;
      if (type === 'IEND') break;
    }
  }
  // ── 2. JPEG PARSER ──
  else if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    format = 'JPEG';
    let offset = 2;
    let c2paSegmentBytes = 0;

    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd9 || marker === 0xda) {
        chunks.push({
          type: marker === 0xda ? 'SOS (Image Data)' : 'EOI',
          offset,
          size: bytes.length - offset,
          highlight: 'normal',
        });
        break;
      }
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }

      const segLen = dv.getUint16(offset + 2, false);
      const segStart = offset + 4;
      const segEnd = Math.min(bytes.length, offset + 2 + segLen);
      const segBytes = bytes.subarray(segStart, segEnd);

      const appNum = marker >= 0xe0 && marker <= 0xef ? marker - 0xe0 : -1;
      const label =
        appNum >= 0
          ? `APP${appNum}`
          : marker === 0xfe
          ? 'COM'
          : `0xFF${marker.toString(16).toUpperCase()}`;

      let highlight: ContainerChunkInfo['highlight'] = 'normal';
      let note: string | undefined;

      if (marker === 0xe1) {
        const head = readAscii(segBytes, 0, 32);
        if (head.startsWith('Exif')) {
          highlight = 'meta';
          note = 'EXIF Header';
          parseBasicExif(segBytes, entries);
          const runs = extractPrintableRuns(segBytes, 5, 4000).join('\n');
          if (runs) {
            applyScan(runs, 'JPEG APP1 (EXIF)');
            rawTextBlocks.push({ label: 'JPEG EXIF Strings', content: runs.slice(0, 3500) });
          }
        } else if (head.includes('http://ns.adobe.com/xap/1.0/')) {
          highlight = 'meta';
          note = 'XMP / IPTC Metadata';
          const nul = segBytes.indexOf(0);
          const xml = decodeUtf8Safe(segBytes.subarray(nul + 1));
          extractXmpFields(xml, entries);
          rawTextBlocks.push({ label: 'JPEG XMP XML', content: xml.slice(0, 8000) });
          applyScan(xml, 'JPEG APP1 (XMP)');
          if (SUSPICIOUS_VALUE_RX.test(xml)) highlight = 'ai';
        }
      } else if (marker === 0xeb) {
        const head = readAscii(segBytes, 0, 16);
        if (head.includes('JP') || readAscii(segBytes, 0, 48).includes('jumb')) {
          hasC2pa = true;
          highlight = 'c2pa';
          c2paSegmentBytes += segLen;
          note = 'JUMBF / C2PA Segment';
          const runs = extractPrintableRuns(segBytes, 5, 8000).join('\n');
          if (runs) {
            applyScan(runs, 'JPEG APP11 (C2PA JUMBF)');
            extractXmpFields(runs, entries);
            if (rawTextBlocks.filter((b) => b.label.includes('C2PA')).length < 2) {
              rawTextBlocks.push({ label: 'JPEG APP11 (C2PA JUMBF)', content: runs.slice(0, 6000) });
            }
          }
        }
      } else if (marker === 0xed) {
        highlight = 'meta';
        note = 'Photoshop / IPTC-IIM';
        const runs = extractPrintableRuns(segBytes, 5, 4000).join('\n');
        if (runs) {
          applyScan(runs, 'JPEG APP13 (IPTC)');
          if (SUSPICIOUS_VALUE_RX.test(runs)) highlight = 'ai';
          rawTextBlocks.push({ label: 'JPEG IPTC / APP13', content: runs.slice(0, 4000) });
        }
      } else if (marker === 0xfe) {
        highlight = 'meta';
        const txt = decodeUtf8Safe(segBytes).trim();
        note = 'Comment';
        if (txt) {
          entries.push({
            category: 'xmp',
            key: 'JPEG Comment',
            value: txt.slice(0, 260),
            suspicious: SUSPICIOUS_VALUE_RX.test(txt),
          });
          applyScan(txt, 'JPEG Comment');
        }
      }

      if (chunks.length < 30) {
        chunks.push({ type: label, offset, size: segLen, note, highlight });
      }
      offset += 2 + segLen;
    }

    if (c2paSegmentBytes > 0) {
      c2paDetails.unshift(`JPEG APP11 JUMBF (${c2paSegmentBytes.toLocaleString()} bytes)`);
      aiSignatures.push({
        source: 'JPEG APP11 JUMBF',
        provider: 'C2PA Content Credentials',
        evidence: `Phát hiện dữ liệu C2PA JUMBF (${c2paSegmentBytes.toLocaleString()} bytes)`,
        confidence: 'verified',
      });
    }
  }
  // ── 3. WEBP RIFF PARSER ──
  else if (
    bytes.length > 12 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WEBP'
  ) {
    format = 'WEBP';
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const fourcc = readAscii(bytes, offset, 4);
      const size = dv.getUint32(offset + 4, true);
      const start = offset + 8;
      const end = Math.min(bytes.length, start + size);
      const payload = bytes.subarray(start, end);

      let highlight: ContainerChunkInfo['highlight'] = 'normal';
      let note: string | undefined;

      if (fourcc === 'XMP ') {
        highlight = 'meta';
        note = 'XMP Metadata';
        const xml = decodeUtf8Safe(payload);
        extractXmpFields(xml, entries);
        rawTextBlocks.push({ label: 'WebP XMP', content: xml.slice(0, 8000) });
        applyScan(xml, 'WebP XMP');
        if (SUSPICIOUS_VALUE_RX.test(xml)) highlight = 'ai';
      } else if (fourcc === 'EXIF') {
        highlight = 'meta';
        note = 'EXIF Metadata';
        parseBasicExif(payload, entries);
        const runs = extractPrintableRuns(payload, 5, 4000).join('\n');
        if (runs) applyScan(runs, 'WebP EXIF');
      } else if (fourcc === 'C2PA' || fourcc === 'JUMB') {
        hasC2pa = true;
        highlight = 'c2pa';
        note = 'C2PA Content Credentials';
        c2paDetails.push(`WebP ${fourcc} Chunk (${size.toLocaleString()} bytes)`);
        const runs = extractPrintableRuns(payload, 5, 8000).join('\n');
        if (runs) {
          rawTextBlocks.push({ label: `WebP ${fourcc}`, content: runs.slice(0, 6000) });
          applyScan(runs, `WebP ${fourcc}`);
        }
      }

      chunks.push({ type: fourcc.trim(), offset, size, note, highlight });
      offset += 8 + size + (size % 2);
    }
  }
  // ── 4. MP4 / MOV ISO BMFF ATOM PARSER ──
  else if (
    bytes.length > 12 &&
    (readAscii(bytes, 4, 4) === 'ftyp' ||
      readAscii(bytes, 4, 4) === 'moov' ||
      readAscii(bytes, 4, 4) === 'wide')
  ) {
    format = 'MP4/MOV';
    const containerAtoms = new Set(['moov', 'trak', 'mdia', 'udta', 'meta', 'ilst']);
    const metaLeafAtoms = new Set([
      'udta',
      'meta',
      'ilst',
      'keys',
      'XMP_',
      '©too',
      '©swr',
      '©cmt',
      '©nam',
      '©ART',
      '©day',
      'desc',
      'hdlr',
    ]);

    const walkBoxes = (start: number, end: number, depth: number) => {
      let off = start;
      while (off + 8 <= end && chunks.length < 70) {
        let size = dv.getUint32(off, false);
        const type = readAscii(bytes, off + 4, 4);
        let headerSize = 8;
        if (size === 1 && off + 16 <= end) {
          size = dv.getUint32(off + 12, false);
          headerSize = 16;
        } else if (size === 0) {
          size = end - off;
        }
        if (size < headerSize || off + size > end + 8) break;

        const payloadStart = off + headerSize;
        const payloadEnd = Math.min(end, off + size);

        let highlight: ContainerChunkInfo['highlight'] = 'normal';
        let note: string | undefined;

        if (type === 'ftyp') {
          const brand = readAscii(bytes, payloadStart, Math.min(16, payloadEnd - payloadStart)).trim();
          note = brand;
          entries.push({ category: 'container', key: 'MP4 Brand (ftyp)', value: brand });
        } else if (type === 'uuid') {
          const uuidHex = Array.from(bytes.subarray(payloadStart, payloadStart + 16))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          // C2PA UUID OR Adobe XMP UUID (be7acfcb-97a9-42e8-9c71-999491e3afac)
          if (uuidHex === 'd8fec3d61b0e483c92975828877ec481') {
            hasC2pa = true;
            highlight = 'c2pa';
            note = 'C2PA Manifest UUID';
            c2paDetails.push(`MP4 C2PA UUID Box (${size.toLocaleString()} bytes)`);
            const runs = extractPrintableRuns(
              bytes.subarray(payloadStart + 16, Math.min(payloadEnd, payloadStart + 65536)),
              5,
              10000
            ).join('\n');
            if (runs) {
              rawTextBlocks.push({ label: 'MP4 C2PA UUID', content: runs.slice(0, 6000) });
              applyScan(runs, 'MP4 C2PA UUID');
              extractXmpFields(runs, entries);
            }
          } else if (uuidHex === 'be7acfcb97a942e89c71999491e3afac') {
            highlight = 'meta';
            note = 'MP4 XMP UUID';
            const xml = decodeUtf8Safe(
              bytes.subarray(payloadStart + 16, Math.min(payloadEnd, payloadStart + 65536))
            );
            rawTextBlocks.push({ label: 'MP4 XMP UUID', content: xml.slice(0, 8000) });
            applyScan(xml, 'MP4 XMP UUID');
            extractXmpFields(xml, entries);
            if (SUSPICIOUS_VALUE_RX.test(xml)) highlight = 'ai';
          } else {
            highlight = 'meta';
            note = `UUID ${uuidHex.slice(0, 12)}...`;
            const runs = extractPrintableRuns(
              bytes.subarray(payloadStart + 16, Math.min(payloadEnd, payloadStart + 32768)),
              5,
              5000
            ).join('\n');
            if (runs) {
              applyScan(runs, 'MP4 UUID Atom');
              extractXmpFields(runs, entries);
              if (SUSPICIOUS_VALUE_RX.test(runs)) highlight = 'ai';
            }
          }
        } else if (metaLeafAtoms.has(type)) {
          highlight = 'meta';
          const sampleLen = Math.min(payloadEnd - payloadStart, 48000);
          const runs = extractPrintableRuns(
            bytes.subarray(payloadStart, payloadStart + sampleLen),
            4,
            8000
          ).join('\n');
          if (runs) {
            applyScan(runs, `MP4 ${type} Atom`);
            extractXmpFields(runs, entries);
            if (SUSPICIOUS_VALUE_RX.test(runs)) highlight = 'ai';
            if (
              (type === '©too' || type === '©swr' || type === '©cmt' || type === 'desc') &&
              runs.trim()
            ) {
              entries.push({
                category: SUSPICIOUS_VALUE_RX.test(runs) ? 'ai' : 'container',
                key: `MP4 Atom (${type})`,
                value: runs.replace(/\s+/g, ' ').slice(0, 220),
                suspicious: SUSPICIOUS_VALUE_RX.test(runs),
              });
            }
            if (runs.length > 10 && rawTextBlocks.length < 6) {
              rawTextBlocks.push({ label: `MP4 Atom (${type})`, content: runs.slice(0, 5000) });
            }
          }
        }

        if (depth <= 2 || highlight !== 'normal') {
          chunks.push({
            type: `${'·'.repeat(depth)}${type}`,
            offset: off,
            size,
            note,
            highlight,
          });
        }

        if (containerAtoms.has(type) && depth < 4) {
          const childOffset = type === 'meta' ? payloadStart + 4 : payloadStart;
          walkBoxes(childOffset, payloadEnd, depth + 1);
        }

        off += size;
      }
    };

    walkBoxes(0, bytes.length, 0);
  }

  // Fallback lightweight string scan on first/last 64KB
  const headScan = extractPrintableRuns(bytes.subarray(0, Math.min(bytes.length, 65536)), 7, 8000).join('\n');
  if (headScan) applyScan(headScan, 'File Header Scan');
  if (bytes.length > 65536) {
    const tailScan = extractPrintableRuns(
      bytes.subarray(Math.max(0, bytes.length - 65536)),
      7,
      8000
    ).join('\n');
    if (tailScan) applyScan(tailScan, 'File Trailer Scan');
  }

  const uniqueC2pa = [...new Set(c2paDetails)];

  let detectedEcosystem: string | null = null;
  if (hasMetaAiCredit) detectedEcosystem = 'Meta AI (Imagine / Emu / Movie Gen)';
  else if (hasGoogleAiCredit) detectedEcosystem = 'Google AI (Gemini / Imagen / Veo)';
  else if (aiSignatures.length > 0) detectedEcosystem = aiSignatures[0].provider;

  return {
    format,
    fileName: file.name,
    fileSize: file.size,
    mimeType: file.type || 'unknown',
    hasC2pa,
    c2paDetails: uniqueC2pa,
    hasGoogleAiCredit,
    hasMetaAiCredit,
    detectedEcosystem,
    digitalSourceType,
    aiSignatures,
    entries,
    chunks,
    rawTextBlocks,
  };
}
