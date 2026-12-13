// Dream: WebGL renderer of the recorder slab. The film (or a procedural light while listening and developing) is softened, given a haze and shown through the grain of the material, or shown untouched in a clean window.

const VERT = `
attribute vec2 a;
varying vec2 v;
void main() { v = a * 0.5 + 0.5; gl_Position = vec4(a, 0.0, 1.0); }`;

const SOURCE = `
precision mediump float;
varying vec2 v;
uniform sampler2D tex;
uniform sampler2D tex2;
uniform float fade;
uniform int mode;
uniform float time;
uniform float level;
uniform vec2 crop;
uniform vec2 texel;
uniform float sharp;
vec3 pick(sampler2D t, vec2 uv) {
  if (sharp > 0.5) return texture2D(t, uv).rgb;
  return (texture2D(t, uv + texel * vec2(-0.5, -0.5)).rgb + texture2D(t, uv + texel * vec2(0.5, -0.5)).rgb
        + texture2D(t, uv + texel * vec2(-0.5, 0.5)).rgb + texture2D(t, uv + texel * vec2(0.5, 0.5)).rgb) * 0.25;
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) { return noise(p) * 0.6 + noise(p * 2.1 + 7.3) * 0.28 + noise(p * 4.3 + 2.1) * 0.12; }
void main() {
  if (mode == 3) {
    vec2 uv = (vec2(v.x, 1.0 - v.y) - 0.5) * crop + 0.5;
    vec3 c = pick(tex, uv);
    if (fade > 0.0) c = mix(c, pick(tex2, uv), fade);
    gl_FragColor = vec4(c, 1.0);
  } else if (mode == 1) {
    float t = time * 0.35;
    vec2 p = vec2(v.x * 3.2, v.y);
    float a = 0.0;
    a += smoothstep(0.75, 0.0, length(p - vec2(1.6 + sin(t * 1.3) * 0.9, 0.5 + cos(t * 1.7) * 0.2)));
    a += smoothstep(0.6, 0.0, length(p - vec2(1.6 + cos(t * 0.9 + 2.0) * 1.1, 0.5 + sin(t * 1.1) * 0.25))) * 0.8;
    a += smoothstep(0.5, 0.0, length(p - vec2(1.6 + sin(t * 0.7 + 4.0) * 1.2, 0.5))) * 0.6;
    float l = 0.06 + level * 1.25;
    gl_FragColor = vec4(vec3(1.0, 0.95, 0.88) * a * l, 1.0);
  } else {
    float t = time * 0.07;
    float n = fbm(vec2(v.x * 3.0 + t, v.y * 1.4 - t * 0.6));
    float m = fbm(vec2(v.x * 1.6 - t * 0.8, v.y * 1.1 + 5.0 + t));
    float breathe = 0.55 + 0.45 * sin(time * 0.5);
    float a = smoothstep(0.35, 0.8, n) * (0.35 + 0.65 * m) * (0.3 + 0.5 * breathe);
    gl_FragColor = vec4(vec3(0.92, 0.94, 1.0) * a, 1.0);
  }
}`;

const BLUR = `
precision mediump float;
varying vec2 v;
uniform sampler2D tex;
uniform vec2 dir;
void main() {
  vec3 c = texture2D(tex, v).rgb * 0.227027;
  c += (texture2D(tex, v + dir * 1.384615).rgb + texture2D(tex, v - dir * 1.384615).rgb) * 0.316216;
  c += (texture2D(tex, v + dir * 3.230769).rgb + texture2D(tex, v - dir * 3.230769).rgb) * 0.070270;
  gl_FragColor = vec4(c, 1.0);
}`;

const COMPOSE = `
precision highp float;
varying vec2 v;
uniform sampler2D light;
uniform sampler2D haze;
uniform vec2 size;
uniform float aspect;
uniform vec2 scr;
uniform float power;
uniform float sat;
uniform float gain;
uniform float grain;
uniform float feather;
uniform float halo;
uniform float dim;
uniform vec3 base;
uniform float dark;
uniform float raw;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float box(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
void main() {
  vec2 p = (v - 0.5) * vec2(aspect, 1.0);
  float px = 1.0 / size.y;
  vec2 body = vec2(aspect * 0.5 - 0.012, 0.488);
  float d = box(p, body, 0.3);
  float alpha = smoothstep(px, -px, d);
  if (alpha <= 0.0) { gl_FragColor = vec4(0.0); return; }

  vec2 fc = gl_FragCoord.xy;
  float fine = hash(floor(fc));
  float mott = noise(p * 9.0) * 0.6 + noise(p * 23.0 + 4.0) * 0.4;
  float pit = step(0.992, hash(floor(fc / 2.0) + 17.0));
  float g = 1.0 + (fine - 0.5) * 0.11 * grain + (mott - 0.5) * 0.10 * grain - pit * 0.16 * grain;

  float shade = 1.0 + (v.y - 0.5) * 0.10;
  float rim = smoothstep(0.0, -0.075, d);
  float amb = mix(1.0, mix(dim, 1.0, dark), power);
  vec3 mat = base * shade * mix(0.62, 1.0, rim) * amb;

  float wob = (noise(p * 5.0 + 11.0) - 0.5) * feather * 0.9;
  float sd = box(p, scr, 0.16) + wob;
  float mask = smoothstep(feather, -feather * 1.6, sd);
  vec2 uv = clamp(p / (scr * 2.0) + 0.5, 0.0, 1.0);
  vec3 c = texture2D(light, uv).rgb;
  if (raw > 0.5) {
    gl_FragColor = vec4(mix(mat * g, c, mask * power) * alpha, alpha);
    return;
  }
  vec3 h = texture2D(haze, uv).rgb;
  c = mix(c, max(c, h), halo);
  c = mix(c, h, halo * 0.2);
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c = max(mix(vec3(l), c, sat), 0.0) * gain;
  c = c / (1.0 + c * 0.18);

  vec3 glow = mat + c * (0.86 + 0.28 * mott * grain);
  glow /= max(1.0, max(glow.r, max(glow.g, glow.b)));
  vec3 through = mix(glow, c + mat * 0.35, dark);
  vec3 col = mix(mat, through, mask * power);
  col += c * dark * mask * power * 0.25;
  col *= g;
  gl_FragColor = vec4(col * alpha, alpha);
}`;

export const LOOKS = {
  surowy: { label: 'Bez rozmycia', width: 0, passes: [], halo: 0, sat: 1.0, gain: 1.0, grain: 0.25, feather: 0.0015, raw: true },
  ostry: { label: 'Czysty', width: 960, passes: [], halo: 0, sat: 1.12, gain: 1.0, grain: 0.25, feather: 0.02 },
  sen: { label: 'Sen', width: 512, passes: [1.0], halo: 0.5, sat: 1.3, gain: 1.04, grain: 0.45, feather: 0.032 },
  mgla: { label: 'Mgła', width: 384, passes: [1.0, 1.8], halo: 0.6, sat: 1.42, gain: 1.06, grain: 0.6, feather: 0.045 },
  szklo: { label: 'Mleczne szkło', width: 224, passes: [1.0, 2.0], halo: 0.3, sat: 1.5, gain: 1.06, grain: 0.8, feather: 0.055 },
};
export const DEFAULT_LOOK = 'sen';
export const MATERIALS = {
  beton: { label: 'Jasny beton', base: [0.63, 0.635, 0.63], dark: 0 },
  grafit: { label: 'Grafit', base: [0.085, 0.087, 0.092], dark: 1 },
};
export const SLAB_ASPECT = 2.7;
const SCREEN = [SLAB_ASPECT * 0.5 - 0.14, 0.375];
const HAZE_PASSES = [1.0, 2.0, 3.0];
const IDLE_DIM = 0.42;
const FILM_DIM = 0.24;
const RAW_MAX = 2560;

export class Device {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false, powerPreference: 'low-power' });
    if (!gl) throw new Error('WebGL');
    this.gl = gl;
    this.mode = 0;
    this.power = 0;
    this.targetPower = 0;
    this.level = 0;
    this.dim = 0.42;
    this.look = LOOKS[DEFAULT_LOOK];
    this.material = MATERIALS.beton;
    this.source = null;
    this.next = null;
    this.fade = 0;
    this.sourceSize = [1024, 512];
    this.running = false;
    this.raf = 0;
    this.last = 0;
    this.t0 = performance.now();
    this.onFrame = null;
    this.pixelWidth = null;
    this.crisp = false;

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.pSource = this.program(SOURCE);
    this.pBlur = this.program(BLUR);
    this.pCompose = this.program(COMPOSE);
    this.srcTex = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    this.srcTex2 = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    this.fbo = [this.target(), this.target()];
    this.hazeFbo = [this.target(), this.target()];
    this.fboSize = [0, 0];
    this.hazeSize = [0, 0];
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.tick = this.tick.bind(this);
    this.resize();
  }

  program(frag) {
    const gl = this.gl;
    const make = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, make(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, make(gl.FRAGMENT_SHADER, frag));
    gl.bindAttribLocation(p, 0, 'a');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }

  texture() {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  target() {
    const gl = this.gl;
    const tex = this.texture();
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fb };
  }

  sizeTargets() {
    const gl = this.gl;
    const w = this.look.raw ? Math.max(64, Math.min(RAW_MAX, Math.round((this.canvas.width * SCREEN[0] * 2) / SLAB_ASPECT))) : this.look.width;
    const h = Math.max(8, Math.round((w * SCREEN[1]) / SCREEN[0]));
    if (this.fboSize[0] === w && this.fboSize[1] === h) return;
    this.fboSize = [w, h];
    this.hazeSize = [Math.max(16, Math.round(w / 4)), Math.max(6, Math.round(h / 4))];
    for (const [targets, size] of [[this.fbo, this.fboSize], [this.hazeFbo, this.hazeSize]]) {
      for (const t of targets) {
        gl.bindTexture(gl.TEXTURE_2D, t.tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size[0], size[1], 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
    }
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.pixelWidth || Math.max(2, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(2, Math.round(w / SLAB_ASPECT / 2) * 2);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.render();
  }

  setLook(look, material) {
    if (look) this.look = look;
    if (material) this.material = material;
    this.render();
  }

  setPixelWidth(w) {
    this.pixelWidth = w || null;
    this.resize();
  }

  setLevel(x) { this.level += (x - this.level) * 0.35; }

  setNext(source, fade) {
    this.next = source || null;
    this.fade = source ? Math.min(1, Math.max(0, fade)) : 0;
  }

  show(mode, source, size) {
    this.mode = mode;
    this.source = source || null;
    this.next = null;
    this.fade = 0;
    if (size) this.sourceSize = size;
    this.targetPower = mode === 0 ? 0 : 1;
    if (mode === 0 && this.power < 0.01) this.stop();
    else this.start();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.last = 0;
    this.raf = requestAnimationFrame(this.tick);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.render();
  }

  hold() {
    if (!this.running) return;
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  tick(now) {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.tick);
    const slow = this.mode === 2 && Math.abs(this.power - this.targetPower) < 0.01;
    if (slow && now - this.last < 66) return;
    this.last = now;
    this.power += (this.targetPower - this.power) * 0.07;
    if (Math.abs(this.power - this.targetPower) < 0.004) this.power = this.targetPower;
    const dim = this.mode === 3 ? FILM_DIM : IDLE_DIM;
    this.dim += (dim - this.dim) * 0.07;
    if (Math.abs(this.dim - dim) < 0.003) this.dim = dim;
    this.render();
    if (this.onFrame) this.onFrame();
    if (this.mode === 0 && this.power === 0) this.stop();
    else if (this.mode === 3 && this.power === 1 && this.dim === FILM_DIM && this.source && this.source.readyState === undefined) this.hold();
  }

  render() {
    const gl = this.gl;
    const time = (performance.now() - this.t0) / 1000;
    this.sizeTargets();
    const [fw, fh] = this.fboSize;
    const [hw, hh] = this.hazeSize;
    gl.disable(gl.BLEND);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    let mode = this.mode;
    let fade = 0;
    const ready = (x) => (x.readyState === undefined ? x.complete && x.naturalWidth > 0 : x.readyState >= 2);
    if (mode === 3 && this.next && this.fade > 0 && ready(this.next)) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex2);
      try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.next); fade = this.fade; } catch (e) { fade = 0; }
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex2);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    if (mode === 3 && this.source && ready(this.source)) {
      try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.source); } catch (e) { mode = 2; }
    }
    const film = mode === 3;
    const raw = film && Boolean(this.look.raw);
    const crisp = raw && this.sourceSize[0] * 2 <= fw;
    if (crisp !== this.crisp) {
      this.crisp = crisp;
      const f = crisp ? gl.NEAREST : gl.LINEAR;
      for (const [unit, tex] of [[gl.TEXTURE1, this.srcTex2], [gl.TEXTURE0, this.srcTex]]) {
        gl.activeTexture(unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
      }
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo[0].fb);
    gl.viewport(0, 0, fw, fh);
    gl.useProgram(this.pSource.p);
    gl.uniform1i(this.pSource.u.tex, 0);
    gl.uniform1i(this.pSource.u.tex2, 1);
    gl.uniform1f(this.pSource.u.fade, fade);
    gl.uniform1i(this.pSource.u.mode, mode);
    gl.uniform1f(this.pSource.u.time, time);
    gl.uniform1f(this.pSource.u.level, this.level);
    const srcAspect = this.sourceSize[0] / this.sourceSize[1];
    const scrAspect = fw / fh;
    const crop = srcAspect > scrAspect ? [scrAspect / srcAspect, 1] : [1, srcAspect / scrAspect];
    gl.uniform2f(this.pSource.u.crop, crop[0], crop[1]);
    gl.uniform2f(this.pSource.u.texel, 1 / fw, 1 / fh);
    gl.uniform1f(this.pSource.u.sharp, raw ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    let read = 0;
    gl.useProgram(this.pBlur.p);
    gl.uniform1i(this.pBlur.u.tex, 0);
    const passes = film ? this.look.passes : [1.0, 2.2, 3.4].map((s) => (s * fw) / 112);
    for (const s of passes) {
      for (const dir of [[s / fw, 0], [0, s / fh]]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo[1 - read].fb);
        gl.bindTexture(gl.TEXTURE_2D, this.fbo[read].tex);
        gl.uniform2f(this.pBlur.u.dir, dir[0], dir[1]);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        read = 1 - read;
      }
    }

    const halo = film ? this.look.halo : 0;
    let hazeTex = this.fbo[read].tex;
    if (halo > 0) {
      let hr = 0;
      gl.viewport(0, 0, hw, hh);
      for (const s of HAZE_PASSES) {
        for (const dir of [[s / hw, 0], [0, s / hh]]) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, this.hazeFbo[hr].fb);
          gl.bindTexture(gl.TEXTURE_2D, hazeTex);
          gl.uniform2f(this.pBlur.u.dir, dir[0], dir[1]);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          hazeTex = this.hazeFbo[hr].tex;
          hr = 1 - hr;
        }
      }
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.pCompose.p);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, hazeTex);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbo[read].tex);
    const u = this.pCompose.u;
    gl.uniform1i(u.light, 0);
    gl.uniform1i(u.haze, 1);
    gl.uniform2f(u.size, this.canvas.width, this.canvas.height);
    gl.uniform1f(u.aspect, SLAB_ASPECT);
    gl.uniform2f(u.scr, SCREEN[0], SCREEN[1]);
    gl.uniform1f(u.power, this.power);
    gl.uniform1f(u.sat, film ? this.look.sat : 1.0);
    gl.uniform1f(u.gain, film ? this.look.gain : 1.0);
    gl.uniform1f(u.grain, this.look.grain);
    gl.uniform1f(u.feather, film ? this.look.feather : Math.max(0.06, this.look.feather));
    gl.uniform1f(u.halo, halo);
    gl.uniform1f(u.dim, this.dim);
    gl.uniform3f(u.base, this.material.base[0], this.material.base[1], this.material.base[2]);
    gl.uniform1f(u.dark, this.material.dark);
    gl.uniform1f(u.raw, raw ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
