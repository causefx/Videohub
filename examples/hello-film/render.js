// Renders the film to MP4 in 2-second chunks with headless Edge/Chrome (puppeteer-core) + ffmpeg.
//
//   node render.js [workers]          → render/chunks/c_000.mp4 … (+ render/video.mp4 and render/<name>.mp4 when run by hand)
//   ONLY=2,3 node render.js           → re-renders only chunks 2 and 3 (VideoHub's partial re-render)
//   PREVIEW=1 node render.js          → half size, 30 fps, render/preview/video.mp4 (quick look)
//   node render.js snap 1.5 4 8.2     → snaps/<t>.jpg stills
//
// What VideoHub reads from this file (docs/PROJECT-CONTRACT.md): FPS, CH (frames per chunk) and the word "chunks" make
// it a chunked ("family A") script; process.env.ONLY means it can re-render single chunks; VW/VH give the size;
// PAGE is the page it opens. VideoHub runs it as `node render.js <workers>` in this folder with DUR, WK, ONLY, PREVIEW,
// FPS, VIDEOHUB_ENCODER and VIDEOHUB_JOB in the environment, then joins the chunks and adds the sound itself (audio/mix.wav,
// or .videohub/project.json render.mux): with VIDEOHUB_JOB set this script stops after the chunks. Keep those names if you
// adapt this script.
//
// Speed (docs/RENDER-SPEED.md in the VideoHub folder):
// - Frames: when the page has one canvas of exactly VW x VH that holds the whole picture (this template does), one of
//   two paths takes it; any other page is captured as PNG screenshots (lossless).
//   gpu: the graphics card draws the canvas and encodes it as well (the browser's own H.264 encoder); a frame never comes
//        back to main memory, only the finished chunk does. Used when the browser and the card can do it.
//   raw: the pixels are read from the canvas, handed to a Web Worker and sent to this script over a local WebSocket (built
//        in: no package needed); ffmpeg gets raw RGBA (lossless, no JPEG) and encodes it.
//   VIDEOHUB_TRANSPORT = auto (gpu, else raw, else screenshots) | raw | png. All chunks of a film come from one path: a
//   partial or resumed render follows the chunks already there. Every frame is a pure function of t, so workers can
//   render in parallel.
// - Encoder: VIDEOHUB_ENCODER = auto | nvenc | amf | qsv | x264 (auto: the first graphics-card encoder whose test
//   encode works, else x264). A named encoder that does not work here falls back to x264. It is ffmpeg's encoder (raw and
//   screenshots): naming one, here or in the render dialog, keeps the gpu path off.
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

// a package from this folder's node_modules, else the one VideoHub ships with (VIDEOHUB_DIR is set by the queue)
function load(name, near) {
  const tries = [() => require(name)];
  for (const d of [process.env.VIDEOHUB_DIR, process.env.VIDEOHUB_HOME, near].filter(Boolean)) tries.push(() => require(require.resolve(name, { paths: [d] })));
  for (const t of tries) { try { return t(); } catch (e) { } }
  return null;
}
function loadPuppeteer() {
  const p = load('puppeteer-core'); if (p) return p;
  console.error('puppeteer-core not found: run "npm install" in this folder (or render through VideoHub, which ships it).');
  process.exit(2);
}
// the browser: CHROME env (the film's own choice), else the hub's browser (VIDEOHUB_BROWSER), else Edge/Chrome/Chromium
function browserPath() {
  const c = [process.env.CHROME, process.env.VIDEOHUB_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', path.join(os.homedir(), 'AppData/Local/Google/Chrome/Application/chrome.exe')].filter(Boolean);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable']) { if (dir && !/snap|flatpak/i.test(dir)) c.push(path.join(dir, name)); }
  for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) for (const name of ['Google Chrome', 'Microsoft Edge', 'Chromium']) c.push(path.join(dir, name + '.app', 'Contents', 'MacOS', name));
  const f = c.find(x => {
    if (!fs.existsSync(x) || /[\\/](snap|flatpak)[\\/]/i.test(x)) return false;
    try { const real = fs.realpathSync(x), st = fs.statSync(real); if (!st.isFile() || /[\\/](snap|flatpak)[\\/]/i.test(real)) return false; fs.accessSync(real, fs.constants.X_OK); if (st.size < 65536 && /snap run|\/snap\/|flatpak run/.test(String(fs.readFileSync(real, 'utf8')))) return false; } catch { return false; }
    return true;
  });
  if (!f) { console.error('No native Edge, Chrome or Chromium found (set VIDEOHUB_BROWSER to its executable).'); process.exit(2); }
  return f;
}
const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || 'ffprobe';

const PREVIEW = process.env.PREVIEW === '1';
const FPS = +(process.env.FPS || 30), DUR = +(process.env.DUR || 10), CH = 60, VW = 1920, VH = 1080;
const PAGE = process.env.PAGE || 'index.html';
const fps = PREVIEW ? Math.min(FPS, 30) : FPS, scale = PREVIEW ? 0.5 : 1, TOTAL = Math.round(DUR * fps);
const OUT = PREVIEW ? path.resolve('render/preview') : path.resolve('render/chunks');
const TRANSPORT = String(process.env.VIDEOHUB_TRANSPORT || 'auto').toLowerCase();
// what happens once the chunks are made: a preview is renamed, a partial render stops, a render run by VideoHub's queue
// (VIDEOHUB_JOB) stops too (the queue joins the chunks and lays the sound itself: doing it here as well only wrote the
// same film a second time), and a render run by hand joins the chunks and adds audio/mix.wav
const afterChunks = env => env.PREVIEW === '1' ? 'preview' : env.ONLY ? 'partial' : env.VIDEOHUB_JOB ? 'queue' : 'join';

// ---------- encoders (the same table as VideoHub's server/encoders.js; quality checked against a lossless reference)
const ENCODER_ARGS = {
  nvenc: [['-c:v', 'h264_nvenc', '-preset', 'p7', '-tune', 'hq', '-rc', 'vbr', '-cq', '20', '-b:v', '0', '-maxrate', '250M', '-bufsize', '500M', '-level', '5.2', '-spatial-aq', '1', '-temporal-aq', '1', '-rc-lookahead', '32', '-bf', '3', '-b_ref_mode', 'middle']],
  amf: [['-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '14', '-qp_p', '16', '-qp_b', '18', '-bf', '3'],
    ['-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '14', '-qp_p', '16', '-qp_b', '18']],
  qsv: [['-c:v', 'h264_qsv', '-preset', 'veryslow', '-global_quality', '18', '-look_ahead', '1']],
  vaapi: [['-vaapi_device', '/dev/dri/renderD128', '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-qp', '18']],
  videotoolbox: [['-c:v', 'h264_videotoolbox', '-q:v', '65'], ['-c:v', 'h264_videotoolbox', '-b:v', '10M']],
  x264: [['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16']],
  lossless: [['-c:v', 'libx264rgb', '-preset', 'ultrafast', '-qp', '0']],   // for checks only (huge files)
};
const probe = args => spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=640x360:r=30', '-frames:v', '5', '-pix_fmt', 'yuv420p', ...args, '-f', 'null', '-'], { stdio: 'ignore', timeout: 20000, windowsHide: true }).status === 0;
function pickEncoder() {
  const want = String(process.env.VIDEOHUB_ENCODER || 'auto').toLowerCase();
  const works = n => { const candidates = ENCODER_ARGS[n] || []; return (n === 'videotoolbox' && os.arch?.() !== 'arm64' ? [...candidates].reverse() : candidates).find(probe) || null; };
  if (want === 'x264' || want === 'lossless') return { name: want, args: ENCODER_ARGS[want][0] };
  for (const n of want === 'auto' ? (process.env.VIDEOHUB_ENCODER_ORDER?.split(',') || ({ Linux: ['nvenc', 'vaapi', 'qsv'], Darwin: ['videotoolbox'] })[os.type?.()] || ['nvenc', 'amf', 'qsv']) : [want]) { const a = works(n); if (a) return { name: n, args: a }; }
  if (want !== 'auto') console.log(`encoder ${want} does not work on this PC: using x264`);
  return { name: 'x264', args: ENCODER_ARGS.x264[0] };
}
let ENC = null, MATRIX = 'bt601';   // bt709 only to match the film's other chunks when those came from the gpu path
// ffmpeg for one chunk: raw RGBA frames or PNG screenshots in, the chosen encoder out
function encoder(input, out) {
  const inArgs = input === 'raw' ? ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${VW}x${VH}`, '-framerate', String(fps), '-i', '-']
    : ['-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-'];
  // RGB → YUV with the BT.601 matrix (what x264 got before; old and new chunks of a film match) and the file says so:
  // left to itself AMF marks its output BT.709, so players showed BT.601 colours as BT.709 (a visible shift)
  const size = input === 'raw' && scale !== 1 ? `${Math.round(VW * scale)}:${Math.round(VH * scale)}:flags=bicubic:` : '';
  const encodeArgs = [...ENC.args], filterAt = encodeArgs.indexOf('-vf'), extraFilter = filterAt >= 0 ? encodeArgs.splice(filterAt, 2)[1] : '';
  const pix = ENC.name === 'lossless' ? ['-pix_fmt', 'rgb24'] : ['-vf', `scale=${size}out_color_matrix=${MATRIX}:out_range=tv${extraFilter ? ',' + extraFilter : ''}`, '-pix_fmt', 'yuv420p', '-colorspace', MATRIX === 'bt709' ? 'bt709' : 'smpte170m', '-color_range', 'tv'];
  if (ENC.name === 'lossless' && size) pix.unshift('-vf', `scale=${size.slice(0, -1)}`);
  return spawn(FFMPEG, ['-y', '-loglevel', 'error', ...inArgs, ...encodeArgs, ...pix, '-r', String(fps), out], { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
}

// ---------- page side, both canvas paths (runs in the page): is the canvas the whole picture? null, or why not
function pageCheck(VW, VH) {
  try { window.renderOut(0); } catch (e) { return 'renderOut(0) failed'; }
  const cs = [...document.querySelectorAll('canvas')];
  if (cs.length !== 1) return cs.length + ' canvases on the page';
  const c = cs[0];
  if (c.width !== VW || c.height !== VH) return `the canvas is ${c.width}x${c.height}, not ${VW}x${VH}`;
  const r = c.getBoundingClientRect();
  if (Math.round(r.left) || Math.round(r.top) || Math.round(r.width) !== VW || Math.round(r.height) !== VH) return 'the canvas is not shown at 0,0 at full size';
  for (let e = c; e && e !== document.documentElement; e = e.parentElement) {
    const s = getComputedStyle(e);
    if (s.opacity !== '1' || s.filter !== 'none' || s.mixBlendMode !== 'normal' || s.clipPath !== 'none' || (s.maskImage && s.maskImage !== 'none')) return 'the canvas or a parent has opacity, a filter, a blend mode or a mask';
  }
  for (const e of document.body.querySelectorAll('*')) {
    if (e === c || e.contains(c) || /^(SCRIPT|STYLE|LINK|META|TEMPLATE|NOSCRIPT|TITLE)$/.test(e.tagName)) continue;
    const s = getComputedStyle(e); if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity === 0) continue;
    const b = e.getBoundingClientRect(); if (b.width > 0 && b.height > 0 && b.right > 0 && b.bottom > 0 && b.left < VW && b.top < VH) return `another visible element (<${e.tagName.toLowerCase()}>) over the page`;
  }
  for (const e of [document.documentElement, document.body, c.parentElement]) for (const ps of ['::before', '::after']) { const s = e && getComputedStyle(e, ps); if (s && s.content && s.content !== 'none' && s.content !== 'normal') return 'a ::before/::after element on the page'; }
  const g = c.getContext('2d');   // the page's own context (null when it is WebGL)
  const cs2 = g && g.getContextAttributes ? g.getContextAttributes().colorSpace : 'srgb';
  if (cs2 && cs2 !== 'srgb') return 'the canvas colour space is ' + cs2;
  return g || c.getContext('webgl2') || c.getContext('webgl') ? null : 'the canvas has no 2D or WebGL context';
}
// ---------- page side of the raw path: read the canvas every frame and pass it to a worker that sends it over the
// WebSocket; at most 2 frames in flight (the script acks each one)
function pageRaw(VW, VH, url) {
  const c = document.querySelector('canvas'), g = c.getContext('2d');
  let read, flip = false;
  if (g) read = () => g.getImageData(0, 0, VW, VH).data.buffer;
  else {
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    flip = true;   // WebGL rows come bottom-up; read in the same task as the drawing (no preserveDrawingBuffer needed)
    read = () => { const px = new Uint8Array(VW * VH * 4); gl.readPixels(0, 0, VW, VH, gl.RGBA, gl.UNSIGNED_BYTE, px); return px.buffer; };
  }
  const src = `let ws;onmessage=e=>{const m=e.data;if(m.url){ws=new WebSocket(m.url);ws.binaryType='arraybuffer';ws.onopen=()=>postMessage({open:1});ws.onmessage=()=>postMessage({ack:1});ws.onerror=()=>postMessage({err:'the frame socket failed'});ws.onclose=()=>postMessage({err:'the frame socket closed'});return}
const px=new Uint8Array(m.buf),W=m.w*4;if(m.flip){const t=new Uint8Array(W);for(let a=0,b=m.h-1;a<b;a++,b--){const A=a*W,B=b*W;t.set(px.subarray(A,A+W));px.copyWithin(A,B,B+W);px.set(t,B)}}
const u=new Uint32Array(m.buf);for(let i=0;i<u.length;i++)if((u[i]>>>24)!==255){postMessage({err:'transparent pixels in frame '+m.f});return}ws.send(new Blob([px]))}`;   // a Blob, not the ArrayBuffer: ~2.5x faster through Chromium's socket (measured)
  const wk = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  const st = { inflight: 0, err: null, wake: null, open: false };
  wk.onmessage = e => { const d = e.data; if (d.ack) st.inflight--; if (d.err) st.err = d.err; if (d.open) st.open = true; const w = st.wake; st.wake = null; if (w) w(); };
  wk.onerror = e => { st.err = 'worker: ' + (e.message || e); const w = st.wake; st.wake = null; if (w) w(); };
  const wait = () => new Promise(r => { st.wake = r; });
  window.__vhRaw = {
    open: async () => { wk.postMessage({ url }); while (!st.open && !st.err) await wait(); if (st.err) throw new Error(st.err); },
    chunk: async (a, b, fps) => {
      const errors = [];
      for (let f = a; f < b; f++) {
        while (st.inflight >= 2 && !st.err) await wait();
        if (st.err) throw new Error(st.err);
        try { window.renderOut(f / fps); } catch (e) { if (errors.length < 20) errors.push('t=' + f / fps + ' ' + (e.stack || e)); }
        const buf = read(); st.inflight++; wk.postMessage({ buf, flip, w: VW, h: VH, f }, [buf]);
      }
      while (st.inflight > 0 && !st.err) await wait();
      if (st.err) throw new Error(st.err);
      return errors;
    },
  };
  return null;
}

// ---------- page side of the gpu path: the canvas is copied to a second one on the graphics card, checked and prepared
// there, and encoded there. Sets window.__vhGpu and returns null, or says why this browser cannot do it
async function pageGpu(VW, VH, OW, OH, fps, QP, CARD) {
  if (!window.VideoEncoder) return 'this browser has no video encoder';
  const cfg = { codec: 'avc1.640034', width: OW, height: OH, framerate: fps, hardwareAcceleration: 'prefer-hardware', latencyMode: 'quality', bitrateMode: 'quantizer', avc: { format: 'annexb' } };
  const able = await VideoEncoder.isConfigSupported(cfg).catch(() => null);
  if (!able || !able.supported) return 'this browser has no graphics-card H.264 encoder for this size';
  const film = document.querySelector('canvas'), out = new OffscreenCanvas(OW, OH);
  const gl = out.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'high-performance' });
  if (!gl) return 'this browser has no WebGL 2';
  const program = main => {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, 'out vec2 at;void main(){vec2 p=vec2(gl_VertexID&1,gl_VertexID>>1)*2.;at=vec2(p.x,1.-p.y);gl_Position=vec4(p*2.-1.,0,1);}'],
      [gl.FRAGMENT_SHADER, 'uniform sampler2D film;uniform float limited;in vec2 at;out vec4 o;void main(){vec4 c=texture(film,at);' + main + '}']]) {
      const sh = gl.createShader(type); gl.shaderSource(sh, '#version 300 es\nprecision highp float;' + src); gl.compileShader(sh); gl.attachShader(p, sh);
    }
    gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('shader: ' + gl.getProgramInfoLog(p));
    return p;
  };
  // Video players expect limited range (Y 16-235, colour 16-240). The browser's encoder converts RGB to full-range BT.709, so
  // the picture is squeezed first by exactly the amount that makes that conversion give the limited-range numbers
  // (gpuMux writes the header to match). limited = 0 for a browser whose encoder already makes limited range.
  // Fewer levels show as rings in dark glows, so the brightness is not rounded but dithered (8x8 ordered pattern) to whole ones
  const paint = program('vec3 w=vec3(.2126,.7152,.0722),v=16.+224.*c.rgb-5.*dot(c.rgb,w);int x=int(gl_FragCoord.x),y=int(gl_FragCoord.y)^x;'
    + 'float t=(float((y&1)<<5|(x&1)<<4|(y&2)<<2|(x&2)<<1|(y&4)>>1|(x&4)>>2)+.5)/64.,l=dot(v,w);o=vec4(mix(c.rgb,(v+floor(l+t)-l)/255.,limited),1.);'), uLimited = gl.getUniformLocation(paint, 'limited');
  // The page behind the canvas would show through a pixel that is not opaque: every frame marks those in a small map (one
  // cell = 8x8 pixels), read once per chunk. (An occlusion query would be shorter, but gave false alarms on an NVIDIA card.)
  const holes = program('float a=1.;ivec2 b=ivec2(gl_FragCoord.xy)*8,s=textureSize(film,0);for(int i=0;i<64;i++){ivec2 q=b+ivec2(i&7,i>>3);if(all(lessThan(q,s)))a=min(a,texelFetch(film,q,0).a);}if(a>.998)discard;o=vec4(1);');
  const MW = Math.ceil(VW / 8), MH = Math.ceil(VH / 8), map = gl.createFramebuffer(), cells = new Uint8Array(MW * MH * 4);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture()); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, MW, MH);
  gl.bindFramebuffer(gl.FRAMEBUFFER, map); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gl.getParameter(gl.TEXTURE_BINDING_2D), 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture()); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, VW, VH);
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  let limited = 1;
  // frames a..b-1 (draw(f) returns the canvas to take) as one H.264 stream that starts with a key frame.
  // Moving film grain would take hundreds of Mbit/s at QP.most (players cannot follow), so a chunk whose frames need far more
  // bits per pixel than a clean picture is encoded again, coarser: 1 QP saves about .193 bits per pixel of noise (measured), and
  // the size it ends at is close to what NVENC makes of the same grain on the raw path. Only the chunk's own pictures decide
  const encode = async (a, b, draw, coarser = 0) => {
    const parts = [], r = { frames: 0, holes: false, space: null, data: '', qp: QP.most + coarser }, fine = Math.min(r.qp, QP.fine + 2 * coarser);
    let size = 0, err = null, wake = null, plain = 0, plains = 0;   // plain: bytes of the frames between the finer ones
    const tooFine = () => { const bpp = plains ? plain * 8 / plains / (OW * OH) : 0; return coarser || bpp <= QP.clean ? 0 : Math.min(24, Math.round((bpp - QP.clean * (bpp / QP.clean) ** .45) / .193)); };
    const enc = new VideoEncoder({
      output: (k, m) => { const u = new Uint8Array(k.byteLength); k.copyTo(u); parts.push(u); size += u.length; if (r.frames++ % QP.every) { plain += u.length; plains++; } const cs = m && m.decoderConfig && m.decoderConfig.colorSpace; if (cs) r.space = { matrix: cs.matrix, fullRange: cs.fullRange }; },
      error: e => { err = e; if (wake) wake(); },
    });
    enc.ondequeue = () => { if (wake) wake(); };
    enc.configure(cfg);
    gl.bindFramebuffer(gl.FRAMEBUFFER, map); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    for (let f = a; f < b; f++) {
      while (enc.encodeQueueSize > 3 && !err) await new Promise(r => { wake = r; });
      if (err) throw err;
      if (plains >= 8 && plains < 16 && tooFine() >= 4) { enc.close(); return encode(a, b, draw, tooFine()); }   // plain to see already: no need to finish this pass
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, draw(f));   // in the same task as the drawing (a WebGL canvas may be cleared after it)
      gl.bindFramebuffer(gl.FRAMEBUFFER, map); gl.viewport(0, 0, MW, MH); gl.useProgram(holes); gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, OW, OH); gl.useProgram(paint); gl.uniform1f(uLimited, limited); gl.drawArrays(gl.TRIANGLES, 0, 3);
      const v = new VideoFrame(out, { timestamp: Math.round((f - a) * 1e6 / fps), duration: Math.round(1e6 / fps) });
      enc.encode(v, { keyFrame: (f - a) % 250 === 0, avc: { quantizer: (f - a) % QP.every ? r.qp : fine } }); v.close();
    }
    await enc.flush(); enc.close();
    if (tooFine() >= 2) return encode(a, b, draw, tooFine());
    gl.bindFramebuffer(gl.FRAMEBUFFER, map); gl.readPixels(0, 0, MW, MH, gl.RGBA, gl.UNSIGNED_BYTE, cells); r.holes = cells.some(v => v);
    if (gl.isContextLost()) throw new Error('the graphics card was reset');
    const all = new Uint8Array(size); let at = 0; for (const u of parts) { all.set(u, at); at += u.length; }
    if (all.toBase64) r.data = all.toBase64(); else { let t = ''; for (let i = 0; i < size; i += 32768) t += String.fromCharCode(...all.subarray(i, i + 32768)); r.data = btoa(t); }
    return r;
  };
  const card = new OffscreenCanvas(VW, VH), g = card.getContext('2d');   // 4x4 plain colours
  CARD.forEach((rgb, i) => { g.fillStyle = `rgb(${rgb})`; g.fillRect((i % 4) * VW / 4, Math.floor(i / 4) * VH / 4, VW / 4 + 1, VH / 4 + 1); });
  const { space } = await encode(0, 1, () => card);
  if (space && space.fullRange === false) limited = 0;
  window.__vhGpu = {
    card: () => encode(0, 2, () => card),
    chunk: async (a, b) => {
      const errors = [], r = await encode(a, b, f => { if (f === a) errors.length = 0; try { window.renderOut(f / fps); } catch (e) { if (errors.length < 20) errors.push('t=' + f / fps + ' ' + (e.stack || e)); } return film; });
      return { ...r, errors };
    },
  };
  return null;
}

// ---------- one browser per worker: the page, and how it hands over frames
async function openPage(br, sockets, id) {
  const p = await br.newPage();
  p.on('pageerror', e => console.error('PAGE ERROR', e.message));
  await p.setViewport({ width: VW, height: VH, deviceScaleFactor: 1 });
  await p.goto(pathToFileURL(path.resolve(PAGE)).href);
  await p.waitForFunction('window.READY === true', { timeout: 120000 });
  const cdp = await p.target().createCDPSession();
  const shot = async (t, format = 'png') => {
    const err = await p.evaluate(t => { try { window.renderOut(t); return null; } catch (e) { return String(e.stack || e); } }, t);
    if (err) console.error('t=' + t, err);
    const { data } = await cdp.send('Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality: 92 } : {}), optimizeForSpeed: true, clip: { x: 0, y: 0, width: VW, height: VH, scale } });
    return Buffer.from(data, 'base64');
  };
  let raw = null;
  if (sockets && TRANSPORT !== 'png') {
    const why = await p.evaluate(pageCheck, VW, VH).catch(e => 'page check failed: ' + e.message) || await p.evaluate(pageRaw, VW, VH, `ws://127.0.0.1:${sockets.port}/?w=${id}`).catch(e => 'page check failed: ' + e.message);
    if (why) console.log(`[w${id}] frames: PNG screenshots (${why})`);
    else {
      const conn = sockets.wait(id);
      await p.evaluate(() => window.__vhRaw.open());
      raw = await conn;
      console.log(`[w${id}] frames: raw canvas pixels`);
    }
  }
  return { page: p, shot, raw };
}

// the frame server: one WebSocket per worker page (a minimal built-in server: no package needed, and it streams each
// frame to ffmpeg as it arrives, unmasked in place, instead of collecting 8 MB messages first; the "ws" package spent
// ~15 ms of this script's single thread per 1080p frame doing that and capped renders at ~30 fps)
function frameServer() {
  const http = require('http'), crypto = require('crypto');
  return new Promise((resolve, reject) => {
    const waiting = new Map();   // worker id → the page that is about to connect (a restarted page connects again)
    const srv = http.createServer((q, r) => { r.writeHead(404); r.end(); });
    srv.on('upgrade', (req, sock) => {
      const id = new URL(req.url, 'http://x').searchParams.get('w'), w = waiting.get(id), key = req.headers['sec-websocket-key'];
      if (!w || !key) return sock.destroy();
      waiting.delete(id); sock.setNoDelay(true);
      sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
      w(wsConn(sock));
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => srv.close(), wait: id => new Promise(r => waiting.set(String(id), r)) }));
  });
}
// XOR the client mask into b in place (phase = payload bytes already unmasked), 4 bytes at a time where aligned
function unmask(b, m, ph) {
  let i = 0; const n = b.length;
  while (i < n && ((b.byteOffset + i) & 3)) { b[i] ^= m[(ph + i) & 3]; i++; }
  const words = (n - i) >> 2;
  if (words) { const k = (ph + i) & 3, m32 = new Uint32Array(new Uint8Array([m[k], m[(k + 1) & 3], m[(k + 2) & 3], m[(k + 3) & 3]]).buffer)[0], u = new Uint32Array(b.buffer, b.byteOffset + i, words); for (let j = 0; j < words; j++) u[j] ^= m32; i += words * 4; }
  while (i < n) { b[i] ^= m[(ph + i) & 3]; i++; }
}
// a WebSocket connection read as a stream: c.onData(piece) for each piece of a binary message, c.onEnd() when it ends
function wsConn(sock) {
  const c = { sock, onData: null, onEnd: null, closed: false, send: t => { const b = Buffer.from(t); sock.write(Buffer.concat([Buffer.from([0x81, b.length]), b])); } };
  let head = null, left = 0, mask = null, ph = 0, op = 0, fin = false, ctl = null, cop = 0;
  const done = () => {
    if (ctl) { const o = cop; const body = Buffer.concat(ctl); ctl = null; if (o === 8) { c.closed = true; sock.end(); } else if (o === 9) sock.write(Buffer.concat([Buffer.from([0x8a, body.length]), body])); return; }
    if (fin && c.onEnd) c.onEnd();
  };
  sock.on('data', d => {
    let buf = head ? Buffer.concat([head, d]) : d, i = 0; head = null;
    while (i < buf.length) {
      if (left > 0) {
        const n = Math.min(left, buf.length - i), piece = buf.subarray(i, i + n);
        unmask(piece, mask, ph); ph = (ph + n) & 3; left -= n; i += n;
        if (ctl) ctl.push(Buffer.from(piece)); else if (c.onData) c.onData(piece);
        if (!left) done();
        continue;
      }
      if (buf.length - i < 2) { head = Buffer.from(buf.subarray(i)); break; }
      const b0 = buf[i], b1 = buf[i + 1], l7 = b1 & 0x7f, hl = 2 + (l7 === 126 ? 2 : l7 === 127 ? 8 : 0) + (b1 & 0x80 ? 4 : 0);
      if (buf.length - i < hl) { head = Buffer.from(buf.subarray(i)); break; }
      const len = l7 === 126 ? buf.readUInt16BE(i + 2) : l7 === 127 ? Number(buf.readBigUInt64BE(i + 2)) : l7;
      mask = b1 & 0x80 ? Buffer.from(buf.subarray(i + hl - 4, i + hl)) : Buffer.alloc(4); ph = 0; i += hl; left = len;
      const o = b0 & 0x0f;
      if (o >= 8) { ctl = []; cop = o; } else { if (o) op = o; fin = !!(b0 & 0x80); }
      if (!left) done();
    }
  });
  sock.on('close', () => { c.closed = true; }); sock.on('error', () => { c.closed = true; });
  return c;
}

// one chunk through the raw path: frames arrive in order on the socket and go to ffmpeg piece by piece. A frame is acked
// (the page keeps at most 2 in flight) once ffmpeg's pipe holds at most one frame; above two frames the socket pauses
// and resumes on 'drain'
async function rawChunk(w, a, b, tmp, hold) {
  const FRAME = VW * VH * 4, ff = hold.ff = encoder('raw', tmp), s = w.raw, sock = s.sock;
  let n = 0, got = 0, acks = 0, paused = false, bad = null;
  const flush = () => { if (ff.stdin.writableLength <= FRAME) for (; acks > 0; acks--) s.send('k'); };
  const onDrain = () => { if (paused) { paused = false; sock.resume(); } flush(); };
  ff.stdin.on('drain', onDrain); ff.stdin.on('error', () => { });
  s.onData = piece => { got += piece.length; ff.stdin.write(piece); if (!paused && ff.stdin.writableLength > 2 * FRAME) { paused = true; sock.pause(); } };
  s.onEnd = () => { n++; if (got !== FRAME && !bad) bad = `frame ${n} has ${got} bytes, not ${FRAME}`; got = 0; acks++; flush(); };
  const closed = new Promise(r => ff.on('close', r));
  try {
    const errors = await Promise.race([w.page.evaluate((a, b, fps) => window.__vhRaw.chunk(a, b, fps), a, b, fps), closed.then(code => { throw new Error('ffmpeg stopped (code ' + code + ')'); })]);
    for (const e of errors) console.error(e);
    if (bad) throw new Error(bad);
    if (n !== b - a) throw new Error(`chunk got ${n} of ${b - a} frames`);
  } catch (e) { try { ff.kill(); } catch (x) { } throw e; }
  finally { s.onData = s.onEnd = null; ff.stdin.off('drain', onDrain); paused = false; sock.resume(); }   // resume before end(): a paused socket would keep the last frame back
  ff.stdin.end(); return { ff, code: await closed };
}
// ---------- the gpu path, script side
// four finer frames a second: they carry the dither of still areas, which the frames after them keep (without them dark glows
// had twice the banding of the raw path)
// clean: bits per pixel a frame may take before it counts as grainy (a preview is only for a quick look: any)
const GPU_QP = { most: 14, fine: 6, every: Math.max(1, Math.round(fps / 4)), clean: PREVIEW ? 1e9 : .32 }, OW = Math.round(VW * scale), OH = Math.round(VH * scale);
const CARD = [[0, 0, 0], [255, 255, 255], [128, 128, 128], [16, 16, 16], [255, 0, 0], [0, 255, 0], [0, 0, 255], [5, 6, 11], [0, 255, 255], [255, 0, 255], [255, 255, 0], [64, 64, 64], [224, 172, 105], [25, 227, 255], [255, 46, 136], [200, 200, 200]];
// the H.264 of one chunk → its mp4: copied, not encoded again; both the stream header and the mp4 say what the pixels are
// (limited-range BT.709). Every frame's time is set here: a bare H.264 stream carries none, and ffmpeg's guess squeezed the
// last frames of a chunk together
function gpuMux(data, out, hold = {}) {
  let ts = Number.isInteger(fps) ? fps : 90000; while (ts < 10000) ts *= 2;   // ticks per second: what ffmpeg picks for its own chunks
  const ff = hold.ff = spawn(FFMPEG, ['-y', '-loglevel', 'error', '-f', 'h264', '-framerate', String(fps), '-i', '-', '-c', 'copy', '-bsf:v', `h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1,setts=ts=round(N/${fps}/TB):duration=round(1/${fps}/TB):time_base=1/${ts}`, '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', out], { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
  ff.stdin.on('error', () => { }); ff.stdin.end(Buffer.from(data, 'base64'));
  return new Promise(r => { ff.on('close', r); ff.on('error', () => r(-1)); });
}
// can this page use the gpu path? null, or why not. The first page also sends a card of known colours through all of it, and
// the decoded card must show them: a browser or driver that converts differently is caught here, not in the film
async function gpuOpen(w, id, checked) {
  const why = await w.page.evaluate(pageCheck, VW, VH) || await w.page.evaluate(pageGpu, VW, VH, OW, OH, fps, GPU_QP, CARD);
  if (why || checked) return why;
  const file = path.join(OUT, `check_w${id}.tmp.mp4`), r = await w.page.evaluate(() => window.__vhGpu.card());
  const code = await gpuMux(r.data, file);
  const px = code === 0 ? spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=4:4:flags=neighbor+accurate_rnd+full_chroma_int', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { windowsHide: true, timeout: 20000 }).stdout : null;
  fs.rmSync(file, { force: true });
  const off = px && px.length === 48 ? Math.max(...CARD.flat().map((v, i) => Math.abs(v - px[i]))) : 255;
  return off > 4 ? `the colour check failed: off by ${off} of 255` : null;
}
async function gpuChunk(w, a, b, tmp, hold) {
  const r = await w.page.evaluate((a, b) => window.__vhGpu.chunk(a, b), a, b);
  for (const e of r.errors) console.error(e);
  if (r.holes) throw Object.assign(new Error('transparent pixels'), { noGpu: true });
  if (r.frames !== b - a) throw new Error(`chunk got ${r.frames} of ${b - a} frames`);
  if (r.qp > GPU_QP.most && !gpuChunk.told) { gpuChunk.told = true; console.log(`grainy picture: encoded coarser where it needs it (first at frame ${a}: qp ${r.qp})`); }
  return { code: await gpuMux(r.data, tmp, hold) };
}
async function shotChunk(w, a, b, tmp, hold) {
  const ff = hold.ff = encoder('png', tmp), closed = new Promise(r => ff.on('close', r));
  for (let f = a; f < b; f++) { const buf = await w.shot(f / fps); if (!ff.stdin.write(buf)) await new Promise(r => ff.stdin.once('drain', r)); }
  ff.stdin.end(); return { ff, code: await closed };
}

(async () => {
  const puppeteer = loadPuppeteer(), exe = browserPath();
  // 2D canvases are drawn in software: Chromium moves a canvas that is read back often (the raw path) to software
  // drawing anyway, and with both paths on the same rasteriser raw frames and screenshots are pixel-identical (WebGL is
  // not affected). The gpu path is the other way round: nothing is read back, so the graphics card draws them
  const launch = hw => puppeteer.launch({ executablePath: exe, headless: 'new', protocolTimeout: 0, args: ['--allow-file-access-from-files', '--force-device-scale-factor=1', '--hide-scrollbars', ...(hw ? [] : ['--disable-accelerated-2d-canvas'])] });

  if (process.argv[2] === 'snap') {
    const br = await launch(), w = await openPage(br, null, 0); fs.mkdirSync('snaps', { recursive: true });
    for (const a of process.argv.slice(3)) fs.writeFileSync(`snaps/${a}.jpg`, await w.shot(+a, 'jpeg'));
    await br.close(); return;
  }

  const W = Math.max(1, +process.argv[2] || +process.env.WK || 2);
  fs.mkdirSync(OUT, { recursive: true });
  const chunkFrames = PREVIEW ? TOTAL : CH, nCh = Math.ceil(TOTAL / chunkFrames);
  const cf = c => path.join(OUT, `c_${String(c).padStart(3, '0')}.mp4`);
  const only = !PREVIEW && process.env.ONLY ? process.env.ONLY.split(',').map(Number) : null;
  // a chunk already on disk is kept (a stopped render resumes); VideoHub moves the chunks it wants again out of the way
  const queue = []; for (let c = 0; c < nCh; c++) if ((PREVIEW || !fs.existsSync(cf(c))) && (!only || only.includes(c))) queue.push(c);
  console.log(`${queue.length}/${nCh} chunks to render`);   // VideoHub reads this line and the "chunk N ok — D done" ones for its progress bar
  if (!queue.length) { console.log('done 0s'); return; }
  // the path of this render: gpu unless it was turned off or the film's other chunks (partial or resumed render) came from raw
  const kept = PREVIEW ? null : Array.from({ length: nCh }, (_, c) => c).find(c => !queue.includes(c) && fs.existsSync(cf(c)));
  if (kept != null && /bt709/.test(spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_space', '-of', 'csv=p=0', cf(kept)], { encoding: 'utf8', windowsHide: true, timeout: 20000 }).stdout || '')) MATRIX = 'bt709';
  const gpu = { on: TRANSPORT !== 'raw' && TRANSPORT !== 'png' && /^(auto)?$/i.test(process.env.VIDEOHUB_ENCODER || '') && (kept == null || MATRIX === 'bt709'), made: [], checked: false };
  const ffmpegEncodes = () => { ENC = pickEncoder(); console.log(`encoder: ${ENC.name} (${ENC.args[1]})`); };
  if (gpu.on) console.log(`encoder: graphics card, in the browser (H.264 qp ${GPU_QP.most}/${GPU_QP.fine})`); else ffmpegEncodes();
  const sockets = TRANSPORT === 'png' ? null : await frameServer().catch(e => { console.log('frames: PNG screenshots (' + e.message + ')'); return null; });
  const T0 = Date.now(); let done = 0, frames = 0;
  // a chunk that takes far longer than it should (a hung page or ffmpeg) is killed and rendered again, up to 3 times
  const budget = n => 60000 + n * 2000;
  // the gpu path does not work for this film: the whole render goes to the raw path, chunks already made included (one film, one path)
  const noGpu = why => {
    if (!gpu.on) return; gpu.on = false; console.log(`frames: not on the graphics card (${why})`); ffmpegEncodes();
    for (const c of gpu.made.splice(0)) { fs.rmSync(cf(c), { force: true }); queue.push(c); done--; frames -= Math.min(TOTAL, (c + 1) * chunkFrames) - c * chunkFrames; }
    queue.sort((x, y) => x - y);
  };
  const quit = async br => { try { await Promise.race([br.close(), new Promise(r => setTimeout(r, 5000))]); } catch (e) { } try { br.process() && br.process().kill(); } catch (e) { } };
  const open = async id => {
    if (gpu.on) {
      const br = await launch(true); let w = null, why;
      try { w = await openPage(br, null, id); why = await gpuOpen(w, id, gpu.checked); gpu.checked = true; } catch (e) { why = e.message; }
      if (!why && gpu.on) { console.log(`[w${id}] frames: drawn and encoded on the graphics card`); return { br, w: { ...w, gpu: true } }; }
      await quit(br); noGpu(why);
    }
    const br = await launch(false); return { br, w: await openPage(br, sockets, id) };
  };
  await Promise.all(Array.from({ length: Math.min(W, queue.length) }, async (_, id) => {
    let { br, w } = await open(id);
    const restart = async () => { await quit(br); ({ br, w } = await open(id)); };
    while (queue.length) {
      if (w.gpu && !gpu.on) await restart();
      const c = queue.shift(), a = c * chunkFrames, b = Math.min(TOTAL, a + chunkFrames), tmp = cf(c) + '.tmp.mp4';
      if (c == null) break;
      for (let attempt = 1; ; attempt++) {
        const hold = {}; let timer = null;
        const run = (w.gpu ? gpuChunk : w.raw ? rawChunk : shotChunk)(w, a, b, tmp, hold).then(r => r.code);
        const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error(`chunk ${c} took longer than ${budget(b - a) / 1000}s`), { timeout: true })), budget(b - a)); });
        try {
          const code = await Promise.race([run, timeout]);
          if (code !== 0) throw new Error(`ffmpeg failed on chunk ${c} (code ${code})`);
          break;
        } catch (e) {
          run.catch(() => { }); try { hold.ff && hold.ff.kill(); } catch (x) { }
          if (w.gpu && (e.noGpu || attempt >= 2)) { noGpu(`chunk ${c}: ${e.message}`); await restart(); continue; }
          if (/transparent pixels/.test(e.message) && w.raw) { console.log(`[w${id}] frames: PNG screenshots (${e.message})`); w.raw = null; continue; }   // the screenshot shows the page behind: not the same picture
          if (attempt >= 4) throw e;
          console.log(`[w${id}] chunk ${c}: ${e.message}; trying again (${attempt}/3)`);
          await restart();
        } finally { clearTimeout(timer); }
      }
      if (w.gpu && !gpu.on) { fs.rmSync(tmp, { force: true }); queue.unshift(c); continue; }   // another worker just left the gpu path
      if (w.gpu) gpu.made.push(c);
      fs.renameSync(tmp, cf(c));
      done++; frames += b - a; console.log(`[w${id}] chunk ${c} ok — ${done} done, ${queue.length} queued, ${((Date.now() - T0) / 1000).toFixed(0)}s`);
    }
    await br.close();
  }));
  if (sockets) sockets.close();
  const sec = (Date.now() - T0) / 1000;
  console.log(`rendered ${frames} frames in ${sec.toFixed(1)}s (${(frames / sec).toFixed(1)} fps, encoder ${gpu.on ? 'graphics card, in the browser' : ENC.name})`);

  const next = afterChunks(process.env);
  if (next === 'preview') { fs.renameSync(cf(0), path.join(OUT, 'video.mp4')); console.log('preview done: render/preview/video.mp4'); return; }
  if (next === 'partial') { console.log('partial done'); return; }
  if (next === 'queue') { console.log('chunks done: VideoHub joins them and adds the sound'); return; }
  // run by hand: the joined picture, and the film with its sound
  fs.writeFileSync('render/list.txt', Array.from({ length: nCh }, (_, c) => `file '${cf(c).split(path.sep).join('/')}'`).join('\n'));
  execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', 'render/list.txt', '-c', 'copy', 'render/video.mp4']);
  if (fs.existsSync('audio/mix.wav')) {
    const name = path.basename(process.cwd());
    execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-i', 'render/video.mp4', '-i', 'audio/mix.wav', '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', `render/${name}.mp4`]);
    console.log(`done: render/${name}.mp4`);
  }
  console.log('done', sec.toFixed(0) + 's');
})().catch(e => { console.error(e.stack || e); process.exit(1); });
