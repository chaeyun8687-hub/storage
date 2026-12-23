// 공부 기록장 바코드 인식 모듈 (ZXing-WASM 단일 엔진)
// - 실시간: 카메라 영상의 가운데 가로 띠만 잘라 100ms마다 검사 (후면 카메라, 연속 초점, 플래시)
// - 사진: 3개 영역(겹침)과 전체를 가로 1500px로 맞춰 검사 (tryHarder, tryRotate, tryInvert)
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
// 문자열 어디에서든 유효한 ISBN-13(우선) 또는 ISBN-10을 찾아 ISBN-13으로 돌려줘요.
export function extractIsbn(raw){
  const t = String(raw || '').toUpperCase();
  const digits = t.replace(/[^0-9]/g, '');
  for (let i = 0; i + 13 <= digits.length; i++) {
    const c = digits.slice(i, i + 13);
    if (isValidIsbn13(c)) return c;
  }
  const d10 = t.replace(/[^0-9X]/g, '');
  for (let i = 0; i + 10 <= d10.length; i++) {
    const c = d10.slice(i, i + 10);
    if (isValidIsbn10(c)) return isbn10To13(c);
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
let stream = null, track = null, videoEl = null, timer = null;
let running = false, busy = false, handled = false;
let torchOn = false, supportsTorch = false;
let tick = 0;

export async function startLiveScan({ elementId, onIsbn }){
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

  // 가로형 스캔 안내선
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

  const cv = document.createElement('canvas');
  const cx = cv.getContext('2d', { willReadFrequently: true });
  // 약 10프레임/초 (100ms 간격). 이전 검사가 끝나야 다음 검사를 해요.
  timer = setInterval(async () => {
    if (!running || busy || handled || !videoEl || !videoEl.videoWidth) return;
    busy = true;
    try {
      const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
      const sw = Math.round(vw * 0.8), sh = Math.round(vh * 0.32);
      const sx = Math.round((vw - sw) / 2), sy = Math.round((vh - sh) / 2);
      const outW = 1000, outH = Math.max(1, Math.round(sh * outW / sw));
      cv.width = outW; cv.height = outH;
      cx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, outW, outH);
      const img = cx.getImageData(0, 0, outW, outH);
      // 대부분은 빠른 옵션으로 검사하고, 5번에 한 번은 꼼꼼한 옵션(tryHarder, tryInvert)으로 검사해요.
      tick++;
      const harder = tick % 5 === 0;
      const results = await window.ZXingWASM.readBarcodes(img, {
        formats: ['EAN13'],
        tryHarder: harder,
        tryRotate: false,
        tryInvert: harder,
        maxNumberOfSymbols: 1,
      });
      for (const r of results || []) {
        const isbn = extractIsbn(r.text);
        if (isbn && running && !handled) {
          handled = true;
          vibrate();
          const done = onIsbn;
          stopLiveScan().then(() => done(isbn));   // 인식되면 카메라 자동 종료
          return;
        }
      }
    } catch (e) {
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
        tryHarder: true,
        tryRotate: true,
        tryInvert: true,
        maxNumberOfSymbols: 1,
      });
      for (const r of results || []) {
        const isbn = extractIsbn(r.text);
        if (isbn) { vibrate(); return isbn; }
      }
    }
    return null;
  } finally {
    cv.width = cv.height = 0;
    if (bmp.close) bmp.close();
  }
}
