// 공부 기록장 바코드 인식 모듈 (ZXing-WASM 단일 엔진)
// - 실시간 기본 스캔: 가운데 가로 띠를 100ms마다 빠르게 검사 (tryHarder 끔)
// - 실시간 정밀 스캔: 기본 스캔으로 1.5초 동안 못 읽으면, 가운데·위·아래·전체를 돌아가며
//   tryHarder·tryRotate로 검사 (정밀 검사는 250ms 간격, 8번에 한 번 반전 검사)
// - 사진: 3개 영역(겹침)과 전체를 가로 1500px로 맞춰 검사
// - 모든 검사는 EAN-5 부가코드를 무시(eanAddOnSymbol: Ignore)하고 EAN-13 본 코드만 봐요.
// - 바코드 결과는 978/979로 시작하고 체크섬이 맞는 EAN-13만 ISBN으로 받아요.
// 모든 라이브러리는 lib 폴더 안에 있어요.

/* ---------- ISBN 검증·변환 ---------- */
function isbn13Check(d){
  let s = 0;
  for (let i = 0; i < 12; i++) s += +d[i] * (i % 2 ? 3 : 1);
  return String((10 - s % 10) % 10);
}
export function isValidIsbn13(c){
  return /^97[89]\d{10}$/.test(c) && isbn13Check(c) === c[12];
}
function isValidIsbn10(c){
  if (!/^\d{9}[\dX]$/.test(c)) return false;
  let s = 0;
  for (let i = 0; i < 10; i++) s += (c[i] === 'X' ? 10 : +c[i]) * (10 - i);
  return s % 11 === 0;
}
// ISBN-10 → ISBN-13 (978 접두사 + 새 체크섬)
export function isbn10To13(c10){
  const base = '978' + c10.slice(0, 9);
  return base + isbn13Check(base);
}
// 바코드 결과 전용: 숫자 13자리이고 978/979로 시작하며 체크섬이 맞아야 ISBN이에요.
// (일반 상품 바코드나 체크섬이 틀린 결과는 null)
export function barcodeToIsbn(text){
  const d = String(text || '').replace(/\D/g, '');
  return d.length === 13 && isValidIsbn13(d) ? d : null;
}
// 글자(OCR·직접 입력)에서 ISBN을 찾아 ISBN-13으로 돌려줘요.
// "ISBN" 표기 바로 뒤를 먼저 보고, 숫자 덩어리마다 체크섬을 확인해요.
// ISBN-10(마지막 자리 X 포함)은 검증 후 ISBN-13으로 바꿔요.
export function extractIsbn(raw){
  const t = String(raw || '').toUpperCase();
  const chunks = [];
  const re = /ISBN/g; let m;
  while ((m = re.exec(t))) chunks.push(t.slice(m.index + 4, m.index + 45));
  chunks.push(t);
  for (const chunk of chunks) {
    const runs = chunk.match(/[0-9X](?:[- ]?[0-9X])*/g) || [];
    for (const run of runs) {
      const d = run.replace(/[^0-9X]/g, '');
      for (let i = 0; i + 13 <= d.length; i++) {
        const c = d.slice(i, i + 13);
        if (isValidIsbn13(c)) return c;
      }
      for (let i = 0; i + 10 <= d.length; i++) {
        const c = d.slice(i, i + 10);
        if (isValidIsbn10(c)) return isbn10To13(c);
      }
    }
  }
  return null;
}

export function vibrate(){
  try { if (navigator.vibrate) navigator.vibrate(120); } catch (e) {}
}

/* ---------- ZXing-WASM 준비 ---------- */
let zxReady = null;
function zxing(){
  if (!zxReady) {
    zxReady = window.ZXingWASM.prepareZXingModule({
      overrides: { locateFile: (p) => 'lib/' + p.split('/').pop() },
      fireImmediately: true,
    });
  }
  return zxReady;
}
// 엔진을 미리 준비해 두면 첫 인식이 빨라요.
export function warmUp(){ return zxing().catch(() => {}); }

/* ---------- 실시간 인식 (카메라 + ZXing-WASM) ---------- */
const BASIC_MS = 1500;    // 기본 스캔으로 이 시간 동안 못 읽으면 정밀 스캔 시작
const PRECISE_GAP = 250;  // 정밀 스캔 최소 간격(ms)
// 영상 안에서 검사할 영역 (영상 크기에 대한 비율)
const REGIONS = [
  { name: '가운데', x: 0.10, y: 0.34, w: 0.80, h: 0.32 },
  { name: '위쪽',   x: 0.10, y: 0.10, w: 0.80, h: 0.32 },
  { name: '아래쪽', x: 0.10, y: 0.58, w: 0.80, h: 0.32 },
  { name: '전체',   x: 0.00, y: 0.00, w: 1.00, h: 1.00 },
];
let stream = null, track = null, videoEl = null, timer = null;
let running = false, busy = false, handled = false;
let torchOn = false, supportsTorch = false;
let startedAt = 0, lastPrecise = 0, tick = 0, onLogFn = null;
let log = [], stats = null;

const newStats = () => ({ basic: { n: 0, hit: 0, ms: 0 }, precise: { n: 0, hit: 0, ms: 0 }, isbnHit: 0 });
export function getScanReport(){
  if (!stats) return '아직 인식 기록이 없어요.';
  const f = (s, label) => `${label} ${s.n}회 · 바코드 검출 ${s.hit}회 · 평균 ${s.n ? Math.round(s.ms / s.n) : 0}ms`;
  return [
    f(stats.basic, '기본 스캔'), f(stats.precise, '정밀 스캔'),
    `ISBN 인식 성공 ${stats.isbnHit}회`,
    '--- 최근 기록 ---', ...log.slice(-20),
  ].join('\n');
}
function note(line){
  log.push(`${new Date().toLocaleTimeString('ko-KR')} ${line}`);
  if (log.length > 60) log = log.slice(-60);
  onLogFn?.(getScanReport());
}

// 영역을 잘라 흰 여백(Quiet Zone)을 붙인 뒤 ImageData로 돌려줘요.
let cv = null, cx = null;
function frameOf(region, outW){
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  const sx = Math.round(vw * region.x), sy = Math.round(vh * region.y);
  const sw = Math.round(vw * region.w), sh = Math.round(vh * region.h);
  const pad = Math.round(outW * 0.05), inner = outW - pad * 2;
  const outH = Math.max(1, Math.round(sh * inner / sw));
  if (!cv) { cv = document.createElement('canvas'); cx = cv.getContext('2d', { willReadFrequently: true }); }
  cv.width = outW; cv.height = outH;
  cx.fillStyle = '#fff'; cx.fillRect(0, 0, outW, outH);
  cx.drawImage(videoEl, sx, sy, sw, sh, pad, 0, inner, outH);
  return cx.getImageData(0, 0, outW, outH);
}

export async function startLiveScan({ elementId, onIsbn, onLog }){
  await stopLiveScan();
  const box = document.getElementById(elementId);
  if (!box) throw new Error('scan box missing');
  box.innerHTML = '';
  box.style.position = 'relative';

  videoEl = document.createElement('video');
  videoEl.setAttribute('playsinline', '');
  videoEl.muted = true;
  videoEl.autoplay = true;
  box.append(videoEl);

  // 가로형 스캔 안내선 (가운데 영역과 같은 위치)
  const guide = document.createElement('div');
  guide.style.cssText = 'position:absolute;left:50%;top:50%;width:80%;height:32%;transform:translate(-50%,-50%);border:3px solid #fff;border-radius:10px;box-shadow:0 0 0 999px rgba(0,0,0,.35);pointer-events:none';
  box.append(guide);

  // 후면 카메라 우선, 고해상도 요청
  stream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: { ideal: 'environment' },
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 30 },
    },
    audio: false,
  });
  track = stream.getVideoTracks()[0];
  videoEl.srcObject = stream;
  await videoEl.play();

  // 연속 자동 초점, 플래시 (지원 기기에서만)
  const caps = (track.getCapabilities && track.getCapabilities()) || {};
  try {
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    }
  } catch (e) {}
  supportsTorch = !!caps.torch;
  torchOn = false;

  await zxing();
  running = true;
  handled = false;
  busy = false;
  startedAt = performance.now();
  lastPrecise = 0;
  tick = 0;
  onLogFn = onLog || null;
  log = [];
  stats = newStats();
  note('인식 시작 (기본 스캔)');

  // 약 10프레임/초 (100ms 간격). 이전 검사가 끝나야 다음 검사를 해요.
  timer = setInterval(async () => {
    if (!running || busy || handled || !videoEl || !videoEl.videoWidth) return;
    busy = true;
    try {
      const now = performance.now();
      const precise = now - startedAt >= BASIC_MS && now - lastPrecise >= PRECISE_GAP;
      if (precise) lastPrecise = now;
      const region = precise ? REGIONS[tick % REGIONS.length] : REGIONS[0];
      tick++;
      const mode = precise ? 'precise' : 'basic';
      const opts = {
        formats: ['EAN13'],
        eanAddOnSymbol: 'Ignore',
        maxNumberOfSymbols: 1,
        tryHarder: precise,
        tryRotate: precise,
        tryInvert: precise && tick % 8 === 0,
        tryDenoise: false,
      };
      const t0 = performance.now();
      const img = frameOf(region, precise && region.name !== '전체' ? 1200 : 1000);
      const results = (await window.ZXingWASM.readBarcodes(img, opts)) || [];
      const ms = Math.round(performance.now() - t0);
      const s = stats[mode];
      s.n++; s.ms += ms;
      let isbn = null, raw = '';
      for (const r of results) {
        raw = r.text || raw;
        isbn = barcodeToIsbn(r.text);
        if (isbn) break;
      }
      if (results.length) s.hit++;
      note(`[${mode === 'basic' ? '기본' : '정밀'} · ${region.name}] ${ms}ms ` +
        (results.length ? `바코드 ${raw} → ${isbn ? 'ISBN 체크섬 OK' : 'ISBN 아님(접두·체크섬 불일치)'}` : '검출 없음'));
      if (isbn && running && !handled) {
        handled = true;
        stats.isbnHit++;
        note(`ISBN ${isbn} 인식 완료`);
        vibrate();
        const done = onIsbn;
        stopLiveScan().then(() => done(isbn));   // 인식되면 카메라 자동 종료
        return;
      }
    } catch (e) {
      note('검사 오류: ' + (e?.message || e));
    } finally {
      busy = false;
    }
  }, 100);

  return { torch: supportsTorch };
}

export async function toggleTorch(){
  if (!track || !supportsTorch) return false;
  const next = !torchOn;
  try {
    await track.applyConstraints({ advanced: [{ torch: next }] });
    torchOn = next;
  } catch (e) {}
  return torchOn;
}

export async function stopLiveScan(){
  running = false;
  if (timer) { clearInterval(timer); timer = null; }
  if (track && torchOn) { try { await track.applyConstraints({ advanced: [{ torch: false }] }); } catch (e) {} }
  torchOn = false;
  if (stream) stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
  stream = null; track = null;
  if (videoEl) { try { videoEl.srcObject = null; } catch (e) {} videoEl.remove(); videoEl = null; }
}

/* ---------- 사진 인식 ---------- */
async function loadBitmap(file){
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch (e) { return await createImageBitmap(file); }
}

// 사진을 위·가운데·아래 3영역(서로 겹침)과 전체로 나눠 각각 가로 1500px로 맞춘 뒤 검사해요.
export async function scanPhoto(file, onStatus){
  await zxing();
  const bmp = await loadBitmap(file);
  const W = bmp.width, H = bmp.height;
  const regions = [
    { name: '위쪽',   box: [0, 0,        W, H * 0.42] },
    { name: '가운데', box: [0, H * 0.29, W, H * 0.42] },
    { name: '아래쪽', box: [0, H * 0.58, W, H * 0.42] },
    { name: '전체',   box: [0, 0,        W, H] },
  ];
  const cv = document.createElement('canvas');
  try {
    for (let i = 0; i < regions.length; i++) {
      const { name, box } = regions[i];
      onStatus?.(`사진 분석 중… (${name} ${i + 1}/${regions.length})`);
      await new Promise(r => setTimeout(r, 0));
      const [sx, sy, sw, sh] = box.map(Math.round);
      const outW = 1500, outH = Math.max(1, Math.round(sh * outW / sw));
      cv.width = outW; cv.height = outH;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, outW, outH);
      const imageData = ctx.getImageData(0, 0, outW, outH);
      const results = await window.ZXingWASM.readBarcodes(imageData, {
        formats: ['EAN13'],
        eanAddOnSymbol: 'Ignore',
        tryHarder: true,
        tryRotate: true,
        tryInvert: true,
        maxNumberOfSymbols: 1,
      });
      for (const r of results || []) {
        const isbn = barcodeToIsbn(r.text);
        if (isbn) { vibrate(); return isbn; }
      }
    }
    return null;
  } finally {
    cv.width = cv.height = 0;
    if (bmp.close) bmp.close();
  }
}
