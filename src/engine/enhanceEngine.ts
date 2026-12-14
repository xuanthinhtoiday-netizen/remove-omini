export type EnhancePreset = 'anime4k' | 'photo-cas' | 'waifu-balanced' | 'ultra-crisp';

export interface EnhanceSettings {
  preset: EnhancePreset;
  /** Resolution scale multiplier: 1, 1.5, 2, 3, or 4 */
  scale: number;
  /** Sharpening / detail reconstruction intensity (0 - 100) */
  sharpness: number;
  /** Edge-preserving bilateral denoise level (0 = off, 1 = low, 2 = medium, 3 = high) */
  denoiseLevel: 0 | 1 | 2 | 3;
  /** Subtle micro-contrast & clarity boost (0 - 100) */
  clarity: number;
}

export const DEFAULT_ENHANCE_SETTINGS: EnhanceSettings = {
  preset: 'anime4k',
  scale: 2,
  sharpness: 65,
  denoiseLevel: 1,
  clarity: 20,
};

export const ENHANCE_PRESETS: Array<{
  id: EnhancePreset;
  name: string;
  tag: string;
  description: string;
  defaults: Pick<EnhanceSettings, 'sharpness' | 'denoiseLevel' | 'clarity'>;
}> = [
  {
    id: 'anime4k',
    name: 'Anime4K',
    tag: 'Nét vẽ & 2D',
    description: 'Tái tạo viền nét mảnh, khử răng cưa & giữ màu phẳng chuẩn Anime4K v4.',
    defaults: { sharpness: 70, denoiseLevel: 1, clarity: 15 },
  },
  {
    id: 'photo-cas',
    name: 'Photo CAS',
    tag: 'Ảnh & Video thật',
    description: 'AMD FidelityFX Contrast Adaptive Sharpening: tăng nét tự nhiên không viền halo.',
    defaults: { sharpness: 62, denoiseLevel: 1, clarity: 22 },
  },
  {
    id: 'waifu-balanced',
    name: 'Waifu2x Balanced',
    tag: 'Đa dụng',
    description: 'Cân bằng giữa khử nhiễu nén JPEG/H.264 và làm nét chi tiết cho ảnh AI / đồ họa.',
    defaults: { sharpness: 58, denoiseLevel: 2, clarity: 18 },
  },
  {
    id: 'ultra-crisp',
    name: 'Ultra Crisp',
    tag: 'Phục hồi mờ',
    description: 'Tăng cường độ nét & độ tương phản cục bộ mạnh cho ảnh/video mờ hoặc độ phân giải thấp.',
    defaults: { sharpness: 88, denoiseLevel: 2, clarity: 35 },
  },
];

export function computeOutputDimensions(
  srcW: number,
  srcH: number,
  scale: number,
  maxDim: number,
  evenForVideo = false
): { width: number; height: number; clamped: boolean } {
  let w = Math.max(2, Math.round(srcW * scale));
  let h = Math.max(2, Math.round(srcH * scale));
  let clamped = false;

  if (w > maxDim || h > maxDim) {
    const ratio = Math.min(maxDim / w, maxDim / h);
    w = Math.max(2, Math.round(w * ratio));
    h = Math.max(2, Math.round(h * ratio));
    clamped = true;
  }

  if (evenForVideo) {
    w = Math.max(2, w & ~1);
    h = Math.max(2, h & ~1);
  }

  return { width: w, height: h, clamped };
}

export function isWebGL2Supported(): boolean {
  try {
    const c = document.createElement('canvas');
    return Boolean(c.getContext('webgl2'));
  } catch {
    return false;
  }
}

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

// Pass 1: Edge-preserving 5x5 Bilateral Denoise (inspired by Waifu2x Noise Reduction)
const DENOISE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform float uStrength; // 0..3
out vec4 fragColor;

void main() {
  vec3 center = texture(uTex, vUv).rgb;
  if (uStrength <= 0.01) {
    fragColor = vec4(center, 1.0);
    return;
  }

  float sigmaS = 1.15 + uStrength * 0.45;
  float sigmaR = 0.042 + uStrength * 0.036;
  float inv2S2 = 1.0 / (2.0 * sigmaS * sigmaS);
  float inv2R2 = 1.0 / (2.0 * sigmaR * sigmaR);

  vec3 acc = vec3(0.0);
  float wSum = 0.0;

  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      vec2 offset = vec2(float(dx), float(dy)) * uTexelSize;
      vec3 sampleRgb = texture(uTex, vUv + offset).rgb;
      float d2 = float(dx * dx + dy * dy);
      vec3 diff = sampleRgb - center;
      float c2 = dot(diff, diff);
      float w = exp(-d2 * inv2S2 - c2 * inv2R2);
      acc += sampleRgb * w;
      wSum += w;
    }
  }

  fragColor = vec4(acc / max(wSum, 1e-5), 1.0);
}
`;

// Pass 2: 16-tap Catmull-Rom Bicubic Upscaler (crisper & cleaner than bilinear)
const BICUBIC_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uSrcSize;
uniform int uFlipY;
out vec4 fragColor;

vec4 cubicWeights(float f) {
  float f2 = f * f;
  float f3 = f2 * f;
  return vec4(
    -0.5 * f3 + f2 - 0.5 * f,
     1.5 * f3 - 2.5 * f2 + 1.0,
    -1.5 * f3 + 2.0 * f2 + 0.5 * f,
     0.5 * f3 - 0.5 * f2
  );
}

void main() {
  vec2 uv = uFlipY == 1 ? vec2(vUv.x, 1.0 - vUv.y) : vUv;
  vec2 coord = uv * uSrcSize - 0.5;
  vec2 base = floor(coord);
  vec2 f = coord - base;

  vec4 wx = cubicWeights(f.x);
  vec4 wy = cubicWeights(f.y);
  vec2 invSize = 1.0 / uSrcSize;

  vec3 color = vec3(0.0);
  vec3 minC = vec3(1.0);
  vec3 maxC = vec3(0.0);

  for (int j = -1; j <= 2; j++) {
    float wyj = (j == -1) ? wy.x : (j == 0 ? wy.y : (j == 1 ? wy.z : wy.w));
    vec3 rowColor = vec3(0.0);
    for (int i = -1; i <= 2; i++) {
      float wxi = (i == -1) ? wx.x : (i == 0 ? wx.y : (i == 1 ? wx.z : wx.w));
      vec2 sampleUv = clamp((base + vec2(float(i), float(j)) + 0.5) * invSize, vec2(0.0), vec2(1.0));
      vec3 s = texture(uTex, sampleUv).rgb;
      rowColor += s * wxi;
      if (i >= 0 && i <= 1 && j >= 0 && j <= 1) {
        minC = min(minC, s);
        maxC = max(maxC, s);
      }
    }
    color += rowColor * wyj;
  }

  // Anti-ringing clamp to suppress bicubic overshoot halos
  vec3 clamped = clamp(color, minC - 0.03, maxC + 0.03);
  fragColor = vec4(clamp(clamped, 0.0, 1.0), 1.0);
}
`;

// Pass 3: Super-Resolution Detail Reconstruction (Anime4K Line Push + FidelityFX CAS + Clarity)
const ENHANCE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform int uMode;       // 0=anime4k, 1=photo-cas, 2=waifu-balanced, 3=ultra-crisp
uniform float uSharp;    // 0..1
uniform float uClarity;  // 0..1
out vec4 fragColor;

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

vec3 sampleOff(vec2 off) {
  return texture(uTex, clamp(vUv + off * uTexelSize, vec2(0.0), vec2(1.0))).rgb;
}

// AMD FidelityFX Contrast Adaptive Sharpening (CAS)
vec3 applyCAS(vec3 c, vec3 n, vec3 s, vec3 w, vec3 e, vec3 nw, vec3 ne, vec3 sw, vec3 se, float strength) {
  vec3 mn = min(min(min(n, s), min(w, e)), c);
  vec3 mn2 = min(mn, min(min(nw, ne), min(sw, se)));
  mn += mn2;

  vec3 mx = max(max(max(n, s), max(w, e)), c);
  vec3 mx2 = max(mx, max(max(nw, ne), max(sw, se)));
  mx += mx2;

  vec3 rcpM = 1.0 / max(mx, vec3(1e-4));
  vec3 amp = clamp(min(mn, 2.0 - mx) * rcpM, 0.0, 1.0);
  amp = sqrt(amp);

  float peak = -1.0 / mix(8.0, 4.6, clamp(strength, 0.0, 1.0));
  vec3 wt = amp * peak;
  vec3 rcpW = 1.0 / (1.0 + 4.0 * wt);

  vec3 outC = (c + (n + s + w + e) * wt) * rcpW;
  return clamp(outC, 0.0, 1.0);
}

// Anime4K-inspired gradient-guided line tightening & edge restoration
vec3 applyAnime4K(vec3 c, vec3 n, vec3 s, vec3 w, vec3 e, vec3 nw, vec3 ne, vec3 sw, vec3 se, float strength) {
  float lc = luma(c);
  float ln = luma(n);
  float ls = luma(s);
  float lw = luma(w);
  float le = luma(e);
  float lnw = luma(nw);
  float lne = luma(ne);
  float lsw = luma(sw);
  float lse = luma(se);

  // Sobel gradient
  float gx = (lne + 2.0 * le + lse) - (lnw + 2.0 * lw + lsw);
  float gy = (lsw + 2.0 * ls + lse) - (lnw + 2.0 * ln + lne);
  float grad = sqrt(gx * gx + gy * gy);

  // Push blurry edge pixels toward the darkest/sharpest line neighbor (thinning & crisping)
  vec3 minN = min(min(n, s), min(w, e));
  vec3 minAll = min(minN, min(min(nw, ne), min(sw, se)));
  vec3 maxN = max(max(n, s), max(w, e));

  float edgeMask = smoothstep(0.06, 0.42, grad);
  // Darken line cores slightly for crisp anime ink lines while protecting bright highlights
  float darkPull = clamp((lc - luma(minAll)) * 1.8, 0.0, 1.0) * edgeMask * strength * 0.48;
  vec3 thinned = mix(c, minAll, darkPull);

  // Follow with anti-ringing CAS for clean edge pop
  vec3 cas = applyCAS(thinned, n, s, w, e, nw, ne, sw, se, strength * 0.85);
  return clamp(cas, min(minAll, c) - 0.02, max(maxN, c) + 0.02);
}

void main() {
  vec3 c  = sampleOff(vec2( 0.0,  0.0));
  vec3 n  = sampleOff(vec2( 0.0, -1.0));
  vec3 s  = sampleOff(vec2( 0.0,  1.0));
  vec3 w  = sampleOff(vec2(-1.0,  0.0));
  vec3 e  = sampleOff(vec2( 1.0,  0.0));
  vec3 nw = sampleOff(vec2(-1.0, -1.0));
  vec3 ne = sampleOff(vec2( 1.0, -1.0));
  vec3 sw = sampleOff(vec2(-1.0,  1.0));
  vec3 se = sampleOff(vec2( 1.0,  1.0));

  vec3 res = c;

  if (uMode == 0) {
    // Anime4K
    res = applyAnime4K(c, n, s, w, e, nw, ne, sw, se, uSharp);
  } else if (uMode == 1) {
    // Photo CAS
    res = applyCAS(c, n, s, w, e, nw, ne, sw, se, uSharp);
  } else if (uMode == 2) {
    // Waifu2x Balanced: blend subtle Anime4K edge restoration + CAS
    vec3 a4k = applyAnime4K(c, n, s, w, e, nw, ne, sw, se, uSharp * 0.65);
    vec3 cas = applyCAS(c, n, s, w, e, nw, ne, sw, se, uSharp * 0.85);
    res = mix(cas, a4k, 0.45);
  } else {
    // Ultra Crisp: CAS + wide-radius unsharp detail boost with halo clamping
    vec3 cas = applyCAS(c, n, s, w, e, nw, ne, sw, se, min(1.0, uSharp * 1.15));
    vec3 n2 = sampleOff(vec2( 0.0, -2.0));
    vec3 s2 = sampleOff(vec2( 0.0,  2.0));
    vec3 w2 = sampleOff(vec2(-2.0,  0.0));
    vec3 e2 = sampleOff(vec2( 2.0,  0.0));
    vec3 wideBlur = (n2 + s2 + w2 + e2 + n + s + w + e) * 0.125;
    vec3 detail = cas - wideBlur;
    res = clamp(cas + detail * (uSharp * 0.36), 0.0, 1.0);
  }

  // Subtle local clarity / micro-contrast with highlight & shadow roll-off
  if (uClarity > 0.01) {
    vec3 blur = (n + s + w + e + nw + ne + sw + se + c) / 9.0;
    float lum = luma(res);
    float midtoneWeight = 1.0 - pow(abs(lum * 2.0 - 1.0), 1.6);
    vec3 micro = (res - blur) * (uClarity * 0.55 * midtoneWeight);
    res = clamp(res + micro, 0.0, 1.0);
  }

  fragColor = vec4(res, 1.0);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('Không thể tạo WebGL2 shader.');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'Shader compile error';
    gl.deleteShader(sh);
    throw new Error(log);
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error('Không thể tạo WebGL2 program.');
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'Program link error';
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

function createTexture(gl: WebGL2RenderingContext, w: number, h: number): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('Không thể tạo WebGL2 texture.');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  return tex;
}

function presetToModeInt(preset: EnhancePreset): number {
  switch (preset) {
    case 'anime4k':
      return 0;
    case 'photo-cas':
      return 1;
    case 'waifu-balanced':
      return 2;
    case 'ultra-crisp':
      return 3;
  }
}

/**
 * Reusable WebGL2 GPU Super-Resolution & Sharpening Pipeline.
 * Keeps shader programs and intermediate FBOs warm across frames for 60fps preview
 * and fast WebCodecs video upscaling.
 */
export class WebGLEnhancePipeline {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private vao: WebGLVertexArrayObject | null;

  private progDenoise: WebGLProgram;
  private progBicubic: WebGLProgram;
  private progEnhance: WebGLProgram;

  private srcTex: WebGLTexture | null = null;
  private denoiseTex: WebGLTexture | null = null;
  private upscaleTex: WebGLTexture | null = null;
  private fboDenoise: WebGLFramebuffer | null = null;
  private fboUpscale: WebGLFramebuffer | null = null;

  private allocSrcW = 0;
  private allocSrcH = 0;
  private allocDstW = 0;
  private allocDstH = 0;

  constructor() {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('Trình duyệt không hỗ trợ WebGL2 GPU.');
    }

    this.canvas = canvas;
    this.gl = gl;
    this.vao = gl.createVertexArray();
    this.progDenoise = linkProgram(gl, VERTEX_SHADER_SRC, DENOISE_FRAG_SRC);
    this.progBicubic = linkProgram(gl, VERTEX_SHADER_SRC, BICUBIC_FRAG_SRC);
    this.progEnhance = linkProgram(gl, VERTEX_SHADER_SRC, ENHANCE_FRAG_SRC);
    this.fboDenoise = gl.createFramebuffer();
    this.fboUpscale = gl.createFramebuffer();
  }

  private ensureTargets(srcW: number, srcH: number, dstW: number, dstH: number) {
    const gl = this.gl;

    if (!this.srcTex || this.allocSrcW !== srcW || this.allocSrcH !== srcH) {
      if (this.srcTex) gl.deleteTexture(this.srcTex);
      if (this.denoiseTex) gl.deleteTexture(this.denoiseTex);

      this.srcTex = createTexture(gl, srcW, srcH);
      this.denoiseTex = createTexture(gl, srcW, srcH);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboDenoise);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this.denoiseTex,
        0
      );
      this.allocSrcW = srcW;
      this.allocSrcH = srcH;
    }

    if (!this.upscaleTex || this.allocDstW !== dstW || this.allocDstH !== dstH) {
      if (this.upscaleTex) gl.deleteTexture(this.upscaleTex);
      this.upscaleTex = createTexture(gl, dstW, dstH);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboUpscale);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this.upscaleTex,
        0
      );
      this.canvas.width = dstW;
      this.canvas.height = dstH;
      this.allocDstW = dstW;
      this.allocDstH = dstH;
    }
  }

  /**
   * Processes an image/canvas source on GPU and returns the internal WebGL canvas
   * containing the upscaled & sharpened result at (dstW, dstH).
   */
  public render(
    source: TexImageSource,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
    settings: EnhanceSettings
  ): HTMLCanvasElement {
    const gl = this.gl;
    this.ensureTargets(srcW, srcH, dstW, dstH);

    gl.bindVertexArray(this.vao);

    // Upload source image (flip Y once on upload so WebGL texture coords match image top-down)
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

    // Pass 1: Bilateral Denoise (at source resolution)
    let afterDenoiseTex = this.srcTex!;
    if (settings.denoiseLevel > 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboDenoise);
      gl.viewport(0, 0, srcW, srcH);
      gl.useProgram(this.progDenoise);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.uniform1i(gl.getUniformLocation(this.progDenoise, 'uTex'), 0);
      gl.uniform2f(gl.getUniformLocation(this.progDenoise, 'uTexelSize'), 1 / srcW, 1 / srcH);
      gl.uniform1f(gl.getUniformLocation(this.progDenoise, 'uStrength'), settings.denoiseLevel);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      afterDenoiseTex = this.denoiseTex!;
    }

    // Pass 2: 16-tap Catmull-Rom Bicubic Upscale -> fboUpscale (dstW x dstH)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboUpscale);
    gl.viewport(0, 0, dstW, dstH);
    gl.useProgram(this.progBicubic);
    gl.bindTexture(gl.TEXTURE_2D, afterDenoiseTex);
    gl.uniform1i(gl.getUniformLocation(this.progBicubic, 'uTex'), 0);
    gl.uniform2f(gl.getUniformLocation(this.progBicubic, 'uSrcSize'), srcW, srcH);
    gl.uniform1i(gl.getUniformLocation(this.progBicubic, 'uFlipY'), 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 3: Anime4K / CAS / Waifu2x Detail Reconstruction + Clarity -> Screen Canvas
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, dstW, dstH);
    gl.useProgram(this.progEnhance);
    gl.bindTexture(gl.TEXTURE_2D, this.upscaleTex);
    gl.uniform1i(gl.getUniformLocation(this.progEnhance, 'uTex'), 0);
    gl.uniform2f(gl.getUniformLocation(this.progEnhance, 'uTexelSize'), 1 / dstW, 1 / dstH);
    gl.uniform1i(gl.getUniformLocation(this.progEnhance, 'uMode'), presetToModeInt(settings.preset));
    gl.uniform1f(gl.getUniformLocation(this.progEnhance, 'uSharp'), settings.sharpness / 100);
    gl.uniform1f(gl.getUniformLocation(this.progEnhance, 'uClarity'), settings.clarity / 100);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.bindVertexArray(null);
    return this.canvas;
  }

  public dispose() {
    const gl = this.gl;
    if (this.srcTex) gl.deleteTexture(this.srcTex);
    if (this.denoiseTex) gl.deleteTexture(this.denoiseTex);
    if (this.upscaleTex) gl.deleteTexture(this.upscaleTex);
    if (this.fboDenoise) gl.deleteFramebuffer(this.fboDenoise);
    if (this.fboUpscale) gl.deleteFramebuffer(this.fboUpscale);
    if (this.vao) gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.progDenoise);
    gl.deleteProgram(this.progBicubic);
    gl.deleteProgram(this.progEnhance);
  }
}

/**
 * Software Canvas2D fallback when WebGL2 is unavailable:
 * high-quality bicubic smoothing + lightweight unsharp mask.
 */
export function enhanceImageFallback2D(
  source: HTMLImageElement | HTMLCanvasElement,
  dstW: number,
  dstH: number,
  settings: EnhanceSettings
): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = dstW;
  out.height = dstH;
  const ctx = out.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, dstW, dstH);

  const amount = (settings.sharpness / 100) * 0.9;
  if (amount <= 0.02) return out;

  const imgData = ctx.getImageData(0, 0, dstW, dstH);
  const src = new Uint8ClampedArray(imgData.data);
  const dst = imgData.data;

  for (let y = 1; y < dstH - 1; y++) {
    const row = y * dstW;
    for (let x = 1; x < dstW - 1; x++) {
      const idx = (row + x) * 4;
      for (let c = 0; c < 3; c++) {
        const center = src[idx + c];
        const avg =
          (src[idx - 4 + c] +
            src[idx + 4 + c] +
            src[idx - dstW * 4 + c] +
            src[idx + dstW * 4 + c]) *
          0.25;
        dst[idx + c] = Math.max(0, Math.min(255, Math.round(center + (center - avg) * amount)));
      }
    }
  }
  ctx.putImageData(imgData, 0, 0);
  return out;
}
