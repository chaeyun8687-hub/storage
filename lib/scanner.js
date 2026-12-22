// 공부 기록장 바코드 인식 모듈
// - 실시간: html5-qrcode (후면 카메라, 10fps, 가로형 EAN-13 스캔 영역, 연속 초점, 플래시)
// - 사진: ZXing-WASM (3개 영역 분할, 가로 1500px 재표본화, tryHarder/tryRotate/tryInvert)
// 라이브러리는 lib 폴더 안에 있어서 외부 CDN을 쓰지 않아요.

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

/* ---------- 실시간 인식 (html5-qrcode) ---------- */
let qr = null;          // 실행 중인 Html5Qrcode
let handled = false;    // 한 번 인식하면 중복 호출 무시
let torchOn = false;
let supportsTorch = false;

export async function startLiveScan({ elementId, onIsbn }){
  await stopLiveScan();
  const lib = window.__Html5QrcodeLibrary__;
  if (!lib) throw new Error('html5-qrcode 로드 실패');
  const { Html5Qrcode, Html5QrcodeSupportedFormats } = lib;
  handled = false;
  qr = new Html5Qrcode(elementId, {
    formatsToSupport: [Html5QrcodeSupportedFormats.EAN_13],
    useBarCodeDetectorIfSupported: true,
    verbose: false,
  });
  const config = {
    fps: 10,
    // 가로로 긴 스캔 영역 (EAN-13은 가로 바코드)
    qrbox: (vw, vh) => ({
      width: Math.floor(Math.min(vw * 0.85, 380)),
      height: Math.floor(Math.min(vh * 0.3, 130)),
    }),
    disableFlip: true,
  };
  await qr.start(
    { facingMode: 'environment' },           // 후면 카메라 우선
    config,
    (text) => {
      if (handled) return;
      const isbn = extractIsbn(text);
      if (!isbn) return;
      handled = true;
      vibrate();
      const done = onIsbn;
      stopLiveScan().then(() => done(isbn));  // 인식되면 카메라 자동 종료
    },
    () => {}                                  // 프레임마다 나는 '찾는 중' 오류는 무시
  );

  // 연속 자동 초점, 플래시 가능 여부 (지원 기기에서만)
  const caps = (qr.getRunningTrackCapabilities && qr.getRunningTrackCapabilities()) || {};
  try {
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      await qr.applyVideoConstraints({ advanced: [{ focusMode: 'continuous' }] });
    }
  } catch (e) {}
  supportsTorch = !!caps.torch;
  torchOn = false;
  return { torch: supportsTorch };
}

export async function toggleTorch(){
  if (!qr || !supportsTorch) return false;
  const next = !torchOn;
  try {
    await qr.applyVideoConstraints({ advanced: [{ torch: next }] });
    torchOn = next;
  } catch (e) { return torchOn; }
  return torchOn;
}

export async function stopLiveScan(){
  if (!qr) return;
  const h = qr;
  qr = null;
  try { if (torchOn) await h.applyVideoConstraints({ advanced: [{ torch: false }] }); } catch (e) {}
  torchOn = false;
  try { if (h.isScanning) await h.stop(); } catch (e) {}
  try { h.clear(); } catch (e) {}
}

/* ---------- 사진 인식 (ZXing-WASM) ---------- */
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
