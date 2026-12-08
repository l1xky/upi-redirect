/**
 * QR Decoder & Redirect Link Generator Controller
 * Engines: Native BarcodeDetector -> @zxing/browser -> Multi-pass jsQR + Sliding-Window Crops -> Interactive Cropper
 */
(function () {
  'use strict';

  const {
    parseUpiLink,
    formatAmount,
    formatCountdown,
    formatDateTime,
    buildShareableUrl,
    buildLocalTestUrl,
    buildWhatsAppShareUrl,
    copyToClipboard,
    showToast,
  } = window.UpiUtils;

  const HISTORY_STORAGE_KEY = 'upi_redirect_history_v1';
  const MAX_HISTORY_ITEMS = 5;

  const els = {
    dropzone: document.getElementById('dropzone'),
    fileInput: document.getElementById('file-input'),
    decodeError: document.getElementById('decode-error'),
    decodeErrorTitle: document.getElementById('decode-error-title'),
    decodeErrorDesc: document.getElementById('decode-error-desc'),

    cropperPanel: document.getElementById('cropper-panel'),
    cropperStage: document.getElementById('cropper-stage'),
    cropperImg: document.getElementById('cropper-img'),
    cropperBox: document.getElementById('cropper-box'),
    cropperStatus: document.getElementById('cropper-status'),
    cropperAutoZoomBtn: document.getElementById('cropper-auto-zoom-btn'),
    cropperCloseBtn: document.getElementById('cropper-close-btn'),

    rawUpiForm: document.getElementById('raw-upi-form'),
    rawUpiInput: document.getElementById('raw-upi-input'),
    clearInputBtn: document.getElementById('clear-input-btn'),

    outputEmpty: document.getElementById('output-empty'),
    outputPanel: document.getElementById('output-panel'),
    decodeStrategy: document.getElementById('decode-strategy'),
    outTypeBadge: document.getElementById('out-type-badge'),

    qrPreviewBox: document.getElementById('qr-preview-box'),
    qrPreviewImg: document.getElementById('qr-preview-img'),
    qrPreviewName: document.getElementById('qr-preview-name'),
    qrPreviewDims: document.getElementById('qr-preview-dims'),

    outPn: document.getElementById('out-pn'),
    outPa: document.getElementById('out-pa'),
    outAmountLabel: document.getElementById('out-amount-label'),
    outAm: document.getElementById('out-am'),
    outType: document.getElementById('out-type'),
    outTn: document.getElementById('out-tn'),
    outExpiryBadge: document.getElementById('out-expiry-badge'),
    outExpiryBadgeText: document.getElementById('out-expiry-badge-text'),
    outExpiryCountdown: document.getElementById('out-expiry-countdown'),

    shareUrlOutput: document.getElementById('share-url-output'),
    copyShareBtn: document.getElementById('copy-share-btn'),
    whatsappBtn: document.getElementById('whatsapp-btn'),
    testRedirectBtn: document.getElementById('test-redirect-btn'),
    outRawUpi: document.getElementById('out-raw-upi'),

    historyEmpty: document.getElementById('history-empty'),
    historyList: document.getElementById('history-list'),
    clearHistoryBtn: document.getElementById('clear-history-btn'),
  };

  let activeCountdownTimer = null;
  let activePreviewObjectUrl = null;
  let currentShareUrl = '';
  let zxingReaderInstance = null;

  const cropperState = {
    img: null,
    objectUrl: null,
    fileName: '',
    dragging: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    rect: null,
    autoZoomStep: 0,
    decoding: false,
  };

  const SLIDING_REGIONS = [
    { name: 'Center 60%', x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    { name: 'Center 75%', x: 0.125, y: 0.125, w: 0.75, h: 0.75 },
    { name: 'Top half', x: 0, y: 0, w: 1, h: 0.55 },
    { name: 'Bottom half', x: 0, y: 0.45, w: 1, h: 0.55 },
    { name: 'Top-Left quadrant', x: 0, y: 0, w: 0.55, h: 0.55 },
    { name: 'Top-Right quadrant', x: 0.45, y: 0, w: 0.55, h: 0.55 },
    { name: 'Bottom-Left quadrant', x: 0, y: 0.45, w: 0.55, h: 0.55 },
    { name: 'Bottom-Right quadrant', x: 0.45, y: 0.45, w: 0.55, h: 0.55 },
  ];

  function isUpiText(text) {
    return typeof text === 'string' && /^upi:\/\//i.test(text.trim());
  }

  function pickPreferredQrText(candidates) {
    const valid = candidates.filter((v) => typeof v === 'string' && v.trim() !== '');
    if (valid.length === 0) return null;
    const upi = valid.find((v) => isUpiText(v));
    return upi || valid[0];
  }

  /* ========================================================================
     Canvas Rendering & Image Preprocessing Helpers
     ======================================================================== */

  function computeLuminanceStats(data, width, height, pad) {
    const hist = new Uint32Array(256);
    const startX = pad;
    const endX = width - pad;
    const startY = pad;
    const endY = height - pad;
    let total = 0;

    for (let y = startY; y < endY; y++) {
      const rowOffset = y * width * 4;
      for (let x = startX; x < endX; x++) {
        const idx = rowOffset + x * 4;
        const lum = Math.round(0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]);
        hist[lum]++;
        total++;
      }
    }

    return { hist, total };
  }

  function findPercentileBounds(hist, total, lowPct, highPct) {
    const lowCount = Math.floor(total * lowPct);
    const highCount = Math.floor(total * highPct);
    let acc = 0;
    let low = 0;
    let high = 255;
    let foundLow = false;

    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (!foundLow && acc >= lowCount) {
        low = i;
        foundLow = true;
      }
      if (acc >= highCount) {
        high = i;
        break;
      }
    }
    return { low, high: Math.max(low + 1, high) };
  }

  function computeOtsuThreshold(hist, total) {
    if (total === 0) return 128;
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];

    let sumB = 0;
    let wB = 0;
    let maxVariance = -1;
    let threshold = 128;

    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = total - wB;
      if (wF === 0) break;

      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVariance) {
        maxVariance = between;
        threshold = t;
      }
    }

    return threshold;
  }

  function applyContrastGrayscale(data, width, height, pad) {
    const { hist, total } = computeLuminanceStats(data, width, height, pad);
    const { low, high } = findPercentileBounds(hist, total, 0.02, 0.98);
    const scale = 255 / (high - low);

    for (let y = pad; y < height - pad; y++) {
      const rowOffset = y * width * 4;
      for (let x = pad; x < width - pad; x++) {
        const idx = rowOffset + x * 4;
        const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        const stretched = Math.max(0, Math.min(255, Math.round((lum - low) * scale)));
        data[idx] = stretched;
        data[idx + 1] = stretched;
        data[idx + 2] = stretched;
        data[idx + 3] = 255;
      }
    }
  }

  function applyOtsuBinarization(data, width, height, pad, fixedThreshold) {
    applyContrastGrayscale(data, width, height, pad);
    let threshold = fixedThreshold;
    if (typeof threshold !== 'number') {
      const { hist, total } = computeLuminanceStats(data, width, height, pad);
      threshold = computeOtsuThreshold(hist, total);
    }

    for (let y = pad; y < height - pad; y++) {
      const rowOffset = y * width * 4;
      for (let x = pad; x < width - pad; x++) {
        const idx = rowOffset + x * 4;
        const val = data[idx] >= threshold ? 255 : 0;
        data[idx] = val;
        data[idx + 1] = val;
        data[idx + 2] = val;
        data[idx + 3] = 255;
      }
    }
  }

  function renderCanvasRegion(img, options) {
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    const sx = Math.max(0, Math.round(options.sx ?? 0));
    const sy = Math.max(0, Math.round(options.sy ?? 0));
    const sw = Math.max(1, Math.min(natW - sx, Math.round(options.sw ?? natW)));
    const sh = Math.max(1, Math.min(natH - sy, Math.round(options.sh ?? natH)));

    const maxDim = Math.max(sw, sh);
    let drawW = sw;
    let drawH = sh;
    if (options.targetMaxSide && maxDim > 0) {
      const ratio = options.targetMaxSide / maxDim;
      drawW = Math.max(1, Math.round(sw * ratio));
      drawH = Math.max(1, Math.round(sh * ratio));
    }

    const pad = options.addQuietZone === false
      ? 0
      : Math.max(36, Math.round(Math.max(drawW, drawH) * 0.08));
    const cw = drawW + pad * 2;
    const ch = drawH + pad * 2;

    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = options.bgColor || '#ffffff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = options.smoothing !== false;
    if (ctx.imageSmoothingEnabled) {
      ctx.imageSmoothingQuality = 'high';
    }
    ctx.drawImage(img, sx, sy, sw, sh, pad, pad, drawW, drawH);

    const imageData = ctx.getImageData(0, 0, cw, ch);
    if (options.filter) {
      options.filter(imageData.data, cw, ch, pad);
      ctx.putImageData(imageData, 0, 0);
    }

    return { canvas, imageData, width: cw, height: ch, pad };
  }

  /* ========================================================================
     Engine 1: Native BarcodeDetector API
     ======================================================================== */

  async function tryBarcodeDetector(img, file, region) {
    if (!('BarcodeDetector' in window)) return null;

    try {
      if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (Array.isArray(formats) && !formats.includes('qr_code')) {
          return null;
        }
      }

      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });

      // For cropped regions, detect directly on the cropped + padded canvas
      if (region) {
        const { canvas } = renderCanvasRegion(img, {
          sx: region.sx,
          sy: region.sy,
          sw: region.sw,
          sh: region.sh,
          targetMaxSide: Math.max(region.sw, region.sh) < 600 ? 900 : null,
          smoothing: true,
          addQuietZone: true,
        });
        const results = await detector.detect(canvas);
        const hit = pickPreferredQrText((results || []).map((r) => r && r.rawValue));
        return hit ? { text: hit, strategy: 'Native BarcodeDetector (cropped)' } : null;
      }

      // Full-image detection: try ImageBitmap first (respects EXIF orientation), then img, then padded canvas
      let bitmap = null;
      if (typeof createImageBitmap === 'function') {
        try {
          bitmap = await createImageBitmap(file || img);
        } catch (_err) {
          bitmap = null;
        }
      }

      try {
        const candidates = [];
        if (bitmap) candidates.push({ source: bitmap, label: 'Native BarcodeDetector' });
        candidates.push({ source: img, label: 'Native BarcodeDetector' });

        for (const candidate of candidates) {
          try {
            const results = await detector.detect(candidate.source);
            const hit = pickPreferredQrText((results || []).map((r) => r && r.rawValue));
            if (hit) return { text: hit, strategy: candidate.label };
          } catch (_err) {
            // Continue to next source
          }
        }

        const { canvas: paddedCanvas } = renderCanvasRegion(img, {
          targetMaxSide: null,
          smoothing: true,
          addQuietZone: true,
        });
        const paddedResults = await detector.detect(paddedCanvas);
        const paddedHit = pickPreferredQrText((paddedResults || []).map((r) => r && r.rawValue));
        if (paddedHit) {
          return { text: paddedHit, strategy: 'Native BarcodeDetector (quiet-zone padded)' };
        }
      } finally {
        if (bitmap && typeof bitmap.close === 'function') {
          bitmap.close();
        }
      }
    } catch (_err) {
      return null;
    }

    return null;
  }

  /* ========================================================================
     Engine 2: @zxing/browser (BrowserQRCodeReader)
     ======================================================================== */

  function getZxingReader() {
    if (zxingReaderInstance) return zxingReaderInstance;
    if (window.ZXingBrowser && typeof window.ZXingBrowser.BrowserQRCodeReader === 'function') {
      zxingReaderInstance = new window.ZXingBrowser.BrowserQRCodeReader();
      return zxingReaderInstance;
    }
    return null;
  }

  function extractZxingText(result) {
    if (!result) return null;
    if (typeof result.getText === 'function') return result.getText();
    if (typeof result.text === 'string') return result.text;
    return null;
  }

  async function tryZxingDecode(img, region) {
    const reader = getZxingReader();
    if (!reader) return null;

    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    let firstNonUpi = null;

    const tryCanvas = async (canvas, strategy) => {
      try {
        const res = await reader.decodeFromCanvas(canvas);
        const text = extractZxingText(res);
        if (!text) return null;
        if (isUpiText(text)) return { text, strategy };
        if (!firstNonUpi) firstNonUpi = { text, strategy };
      } catch (_err) {
        // NotFoundException expected when no QR is detected in this pass
      }
      return null;
    };

    if (region) {
      const cropNormal = renderCanvasRegion(img, {
        sx: region.sx,
        sy: region.sy,
        sw: region.sw,
        sh: region.sh,
        targetMaxSide: 1000,
        smoothing: true,
      }).canvas;
      const hit1 = await tryCanvas(cropNormal, 'ZXing-js (cropped)');
      if (hit1) return hit1;

      const cropContrast = renderCanvasRegion(img, {
        sx: region.sx,
        sy: region.sy,
        sw: region.sw,
        sh: region.sh,
        targetMaxSide: 1100,
        smoothing: true,
        filter: applyContrastGrayscale,
      }).canvas;
      const hit2 = await tryCanvas(cropContrast, 'ZXing-js (cropped + contrast)');
      return hit2 || firstNonUpi;
    }

    // Full-image ZXing attempts: padded canvas -> raw img -> contrast canvas -> center/halves
    const maxDim = Math.max(natW, natH);
    const paddedCanvas = renderCanvasRegion(img, {
      targetMaxSide: maxDim > 1800 ? 1500 : null,
      smoothing: true,
    }).canvas;
    const paddedHit = await tryCanvas(paddedCanvas, 'ZXing-js');
    if (paddedHit) return paddedHit;

    try {
      const imgRes = await reader.decodeFromImageElement(img);
      const text = extractZxingText(imgRes);
      if (text) {
        if (isUpiText(text)) return { text, strategy: 'ZXing-js (native image)' };
        if (!firstNonUpi) firstNonUpi = { text, strategy: 'ZXing-js (native image)' };
      }
    } catch (_err) {
      // Ignore
    }

    const contrastCanvas = renderCanvasRegion(img, {
      targetMaxSide: 1200,
      smoothing: true,
      filter: applyContrastGrayscale,
    }).canvas;
    const contrastHit = await tryCanvas(contrastCanvas, 'ZXing-js (contrast enhanced)');
    if (contrastHit) return contrastHit;

    // Sliding-window regions for ZXing on uncropped phone screenshots
    for (const win of SLIDING_REGIONS.slice(0, 4)) {
      const regionCanvas = renderCanvasRegion(img, {
        sx: win.x * natW,
        sy: win.y * natH,
        sw: win.w * natW,
        sh: win.h * natH,
        targetMaxSide: 1000,
        smoothing: true,
      }).canvas;
      const winHit = await tryCanvas(regionCanvas, `ZXing-js (${win.name})`);
      if (winHit) return winHit;
    }

    return firstNonUpi;
  }

  /* ========================================================================
     Engine 3: Multi-Pass jsQR + Sliding-Window Region Crops
     ======================================================================== */

  function runJsQrOnRegion(img, options) {
    const rendered = renderCanvasRegion(img, options);
    const result = window.jsQR(rendered.imageData.data, rendered.width, rendered.height, {
      inversionAttempts: 'attemptBoth',
    });

    if (result && result.data) {
      return { text: result.data, strategy: options.label };
    }
    return null;
  }

  function tryJsQr(img, region) {
    if (typeof window.jsQR !== 'function') {
      return null;
    }

    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    let firstNonUpi = null;

    const recordOrReturn = (hit) => {
      if (!hit) return null;
      if (isUpiText(hit.text)) return hit;
      if (!firstNonUpi) firstNonUpi = hit;
      return null;
    };

    if (region) {
      const cropPasses = [
        {
          label: 'jsQR (cropped)',
          sx: region.sx,
          sy: region.sy,
          sw: region.sw,
          sh: region.sh,
          targetMaxSide: 900,
          smoothing: true,
          filter: null,
        },
        {
          label: 'jsQR (cropped crisp)',
          sx: region.sx,
          sy: region.sy,
          sw: region.sw,
          sh: region.sh,
          targetMaxSide: 1000,
          smoothing: false,
          filter: null,
        },
        {
          label: 'jsQR (cropped + contrast)',
          sx: region.sx,
          sy: region.sy,
          sw: region.sw,
          sh: region.sh,
          targetMaxSide: 1100,
          smoothing: true,
          filter: applyContrastGrayscale,
        },
        {
          label: 'jsQR (cropped + Otsu)',
          sx: region.sx,
          sy: region.sy,
          sw: region.sw,
          sh: region.sh,
          targetMaxSide: 1200,
          smoothing: true,
          filter: (d, w, h, p) => applyOtsuBinarization(d, w, h, p),
        },
      ];

      for (const pass of cropPasses) {
        const upiHit = recordOrReturn(runJsQrOnRegion(img, pass));
        if (upiHit) return upiHit;
      }
      return firstNonUpi;
    }

    const maxDim = Math.max(natW, natH);
    const fullPasses = [
      {
        label: 'jsQR (quiet-zone padded)',
        targetMaxSide: maxDim > 1800 ? 1400 : null,
        smoothing: true,
        filter: null,
      },
      {
        label: 'jsQR (scaled 1000px crisp)',
        targetMaxSide: 1000,
        smoothing: false,
        filter: null,
      },
      {
        label: 'jsQR (grayscale contrast)',
        targetMaxSide: maxDim < 900 ? 1100 : 1200,
        smoothing: true,
        filter: applyContrastGrayscale,
      },
      {
        label: 'jsQR (Otsu binarization)',
        targetMaxSide: 1200,
        smoothing: true,
        filter: (d, w, h, p) => applyOtsuBinarization(d, w, h, p),
      },
      {
        label: 'jsQR (1600px + Otsu)',
        targetMaxSide: 1600,
        smoothing: true,
        filter: (d, w, h, p) => applyOtsuBinarization(d, w, h, p),
      },
      {
        label: 'jsQR (monochrome threshold)',
        targetMaxSide: 1100,
        smoothing: false,
        filter: (d, w, h, p) => applyOtsuBinarization(d, w, h, p, 145),
      },
      {
        label: 'jsQR (dark canvas transparent)',
        targetMaxSide: 1100,
        smoothing: false,
        bgColor: '#000000',
        filter: null,
      },
    ];

    for (const pass of fullPasses) {
      const upiHit = recordOrReturn(runJsQrOnRegion(img, pass));
      if (upiHit) return upiHit;
    }

    // Sliding-window region crops at full source resolution for uncropped screenshots & Telegram photos
    for (const win of SLIDING_REGIONS) {
      const sx = win.x * natW;
      const sy = win.y * natH;
      const sw = win.w * natW;
      const sh = win.h * natH;

      const cleanHit = recordOrReturn(runJsQrOnRegion(img, {
        label: `jsQR (${win.name} crop)`,
        sx,
        sy,
        sw,
        sh,
        targetMaxSide: 1000,
        smoothing: true,
        filter: null,
      }));
      if (cleanHit) return cleanHit;

      const otsuHit = recordOrReturn(runJsQrOnRegion(img, {
        label: `jsQR (${win.name} + Otsu)`,
        sx,
        sy,
        sw,
        sh,
        targetMaxSide: 1100,
        smoothing: true,
        filter: (d, w, h, p) => applyOtsuBinarization(d, w, h, p),
      }));
      if (otsuHit) return otsuHit;
    }

    return firstNonUpi;
  }

  /* ========================================================================
     Unified Multi-Engine Decode Pipeline
     ======================================================================== */

  async function decodeWithAllEngines(img, file, region) {
    let firstNonUpi = null;

    // 1. Native BarcodeDetector API
    const nativeHit = await tryBarcodeDetector(img, file, region);
    if (nativeHit) {
      if (isUpiText(nativeHit.text)) return nativeHit;
      firstNonUpi = nativeHit;
    }

    // 2. @zxing/browser fallback
    const zxingHit = await tryZxingDecode(img, region);
    if (zxingHit) {
      if (isUpiText(zxingHit.text)) return zxingHit;
      if (!firstNonUpi) firstNonUpi = zxingHit;
    }

    // 3. Multi-pass jsQR + sliding-window crops fallback
    const jsQrHit = tryJsQr(img, region);
    if (jsQrHit) {
      if (isUpiText(jsQrHit.text)) return jsQrHit;
      if (!firstNonUpi) firstNonUpi = jsQrHit;
    }

    if (!nativeHit && !zxingHit && typeof window.jsQR !== 'function' && !getZxingReader()) {
      throw new Error('QR decoder libraries failed to load and BarcodeDetector is unavailable in this browser.');
    }

    return firstNonUpi;
  }

  /* ========================================================================
     Error, Preview & Interactive Cropper Helpers
     ======================================================================== */

  function showDecodeError(title, desc) {
    els.decodeErrorTitle.textContent = title;
    els.decodeErrorDesc.textContent = desc;
    els.decodeError.classList.remove('hidden');
  }

  function clearDecodeError() {
    els.decodeError.classList.add('hidden');
  }

  function setCropperStatus(text) {
    if (!text) {
      els.cropperStatus.classList.add('hidden');
      els.cropperStatus.textContent = '';
      return;
    }
    els.cropperStatus.textContent = text;
    els.cropperStatus.classList.remove('hidden');
  }

  function closeCropper(revokeObjectUrl) {
    if (revokeObjectUrl && cropperState.objectUrl && cropperState.objectUrl !== activePreviewObjectUrl) {
      URL.revokeObjectURL(cropperState.objectUrl);
    }
    cropperState.img = null;
    cropperState.objectUrl = null;
    cropperState.fileName = '';
    cropperState.dragging = false;
    cropperState.pointerId = null;
    cropperState.rect = null;
    cropperState.autoZoomStep = 0;
    cropperState.decoding = false;

    els.cropperBox.classList.add('hidden');
    els.cropperImg.removeAttribute('src');
    els.cropperPanel.classList.add('hidden');
    setCropperStatus('');
  }

  function openCropper(img, objectUrl, fileName) {
    closeCropper(true);
    cropperState.img = img;
    cropperState.objectUrl = objectUrl;
    cropperState.fileName = fileName || 'Uploaded QR';
    cropperState.autoZoomStep = 0;

    els.cropperImg.src = objectUrl;
    els.cropperBox.classList.add('hidden');
    els.cropperPanel.classList.remove('hidden');
    setCropperStatus('Drag across the QR code or click Auto-Center Zoom.');
  }

  function renderSelectionBox(x, y, w, h) {
    els.cropperBox.style.left = `${x}px`;
    els.cropperBox.style.top = `${y}px`;
    els.cropperBox.style.width = `${w}px`;
    els.cropperBox.style.height = `${h}px`;
    els.cropperBox.classList.remove('hidden');
  }

  async function decodeFromCropBox(displayRect, label) {
    if (!cropperState.img || cropperState.decoding) return;
    const imgRect = els.cropperImg.getBoundingClientRect();
    if (!imgRect.width || !imgRect.height) return;

    const natW = cropperState.img.naturalWidth || cropperState.img.width;
    const natH = cropperState.img.naturalHeight || cropperState.img.height;
    const scaleX = natW / imgRect.width;
    const scaleY = natH / imgRect.height;

    const region = {
      sx: Math.max(0, Math.round(displayRect.x * scaleX)),
      sy: Math.max(0, Math.round(displayRect.y * scaleY)),
      sw: Math.max(10, Math.round(displayRect.w * scaleX)),
      sh: Math.max(10, Math.round(displayRect.h * scaleY)),
    };

    cropperState.decoding = true;
    setCropperStatus(`Scanning cropped area (${region.sw} × ${region.sh} px)…`);

    try {
      const decoded = await decodeWithAllEngines(cropperState.img, null, region);
      if (!decoded) {
        setCropperStatus('No QR found in this selection. Drag a slightly wider box (include the white border around the QR).');
        return;
      }

      const parsed = parseUpiLink(decoded.text);
      if (!parsed.valid) {
        const snippet = decoded.text.length > 90 ? `${decoded.text.slice(0, 90)}…` : decoded.text;
        showDecodeError(
          'QR Code Is Not a UPI Link',
          `Decoded payload "${snippet}" does not start with upi://pay or upi://mandate.`
        );
        setCropperStatus('Decoded QR in selection, but it is not a UPI link.');
        return;
      }

      const croppedCanvas = renderCanvasRegion(cropperState.img, {
        sx: region.sx,
        sy: region.sy,
        sw: region.sw,
        sh: region.sh,
        targetMaxSide: 600,
        smoothing: true,
        addQuietZone: true,
      }).canvas;
      const previewSrc = croppedCanvas.toDataURL('image/png');
      const fileName = cropperState.fileName;

      closeCropper(true);
      renderGeneratedResult(parsed, {
        strategyLabel: `Decoded via ${decoded.strategy} (${label})`,
        imageInfo: {
          src: previewSrc,
          objectUrl: null,
          name: `${fileName} (cropped)`,
          dims: `${region.sw} × ${region.sh} px`,
        },
      });
      showToast('QR decoded from cropped area', 'success');
    } catch (err) {
      setCropperStatus(err && err.message ? err.message : 'Failed to scan cropped region.');
    } finally {
      cropperState.decoding = false;
    }
  }

  function updateQrPreview(imageInfo) {
    if (activePreviewObjectUrl && (!imageInfo || imageInfo.src !== activePreviewObjectUrl)) {
      URL.revokeObjectURL(activePreviewObjectUrl);
      activePreviewObjectUrl = null;
    }

    if (!imageInfo) {
      els.qrPreviewBox.classList.add('hidden');
      els.qrPreviewImg.removeAttribute('src');
      return;
    }

    activePreviewObjectUrl = imageInfo.objectUrl || null;
    els.qrPreviewImg.src = imageInfo.src;
    els.qrPreviewName.textContent = imageInfo.name || 'QR Screenshot';
    els.qrPreviewDims.textContent = imageInfo.dims || '';
    els.qrPreviewBox.classList.remove('hidden');
  }

  /* ========================================================================
     Output Metadata & Live Expiry Countdown
     ======================================================================== */

  function updateOutputExpiry(parsed) {
    if (!parsed.qrExpire.present) {
      els.outExpiryBadge.className = 'badge badge--valid';
      els.outExpiryBadgeText.textContent = 'Valid • No Expiry';
      els.outExpiryCountdown.classList.add('hidden');
      return false;
    }

    if (!parsed.qrExpire.validFormat) {
      els.outExpiryBadge.className = 'badge badge--warn';
      els.outExpiryBadgeText.textContent = 'Unrecognized Expiry';
      els.outExpiryCountdown.classList.remove('hidden');
      els.outExpiryCountdown.textContent = parsed.qrExpire.raw;
      return false;
    }

    const diff = parsed.qrExpire.timestampMs - Date.now();
    if (diff <= 0) {
      els.outExpiryBadge.className = 'badge badge--expired';
      els.outExpiryBadgeText.textContent = 'Expired';
      els.outExpiryCountdown.classList.remove('hidden');
      els.outExpiryCountdown.textContent = `Expired ${formatCountdown(diff)} ago (${formatDateTime(parsed.qrExpire.date)})`;
      return false;
    }

    els.outExpiryBadge.className = 'badge badge--valid';
    els.outExpiryBadgeText.textContent = `Valid • ${formatCountdown(diff)}`;
    els.outExpiryCountdown.classList.remove('hidden');
    els.outExpiryCountdown.textContent = `Expires ${formatDateTime(parsed.qrExpire.date)}`;
    return true;
  }

  function renderGeneratedResult(parsed, meta) {
    clearDecodeError();

    if (activeCountdownTimer) {
      clearInterval(activeCountdownTimer);
      activeCountdownTimer = null;
    }

    els.outputEmpty.classList.add('hidden');
    els.outputPanel.classList.remove('hidden');

    els.decodeStrategy.textContent = meta.strategyLabel || 'Decoded successfully';
    els.outTypeBadge.textContent = parsed.typeLabel;
    els.outTypeBadge.className = parsed.isMandate ? 'badge badge--mandate' : 'badge badge--pay';

    updateQrPreview(meta.imageInfo || null);

    els.outPn.textContent = parsed.pn || 'Not specified';
    els.outPa.textContent = parsed.pa || 'Not specified';

    const amt = formatAmount(parsed.am, parsed.cu, parsed.amrule, parsed.isMandate);
    els.outAmountLabel.textContent = amt.label;
    els.outAm.textContent = amt.ruleLabel ? `${amt.display} (${amt.ruleLabel})` : amt.display;

    els.outType.textContent = parsed.typeLabel;
    els.outTn.textContent = parsed.tn || parsed.mn || '—';

    const shouldTick = updateOutputExpiry(parsed);
    if (shouldTick) {
      activeCountdownTimer = setInterval(() => {
        const stillValid = updateOutputExpiry(parsed);
        if (!stillValid && activeCountdownTimer) {
          clearInterval(activeCountdownTimer);
          activeCountdownTimer = null;
        }
      }, 1000);
    }

    const shareUrl = buildShareableUrl(parsed.raw);
    currentShareUrl = shareUrl;
    els.shareUrlOutput.value = shareUrl;
    els.whatsappBtn.href = buildWhatsAppShareUrl(parsed, shareUrl);
    els.testRedirectBtn.href = buildLocalTestUrl(parsed.raw);
    els.outRawUpi.textContent = parsed.raw;

    if (meta.syncInput !== false) {
      els.rawUpiInput.value = parsed.raw;
    }

    if (meta.saveHistory !== false) {
      saveToHistory(parsed, shareUrl);
    }
  }

  /* ========================================================================
     Session History (localStorage, last 5 items)
     ======================================================================== */

  function loadHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
      if (!raw) return [];
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch (_err) {
      return [];
    }
  }

  function writeHistory(items) {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items));
    } catch (_err) {
      // Ignore quota/private-mode storage errors
    }
  }

  function saveToHistory(parsed, shareUrl) {
    const existing = loadHistory().filter((item) => item && item.upiLink !== parsed.raw);
    const entry = {
      upiLink: parsed.raw,
      redirectUrl: shareUrl,
      payeeName: parsed.pn || parsed.pa || 'Unnamed Payee',
      payeeVpa: parsed.pa || '',
      amount: parsed.am || '',
      cu: parsed.cu || 'INR',
      amrule: parsed.amrule || '',
      isMandate: parsed.isMandate,
      typeLabel: parsed.typeLabel,
      qrExpireRaw: parsed.qrExpire.present ? parsed.qrExpire.raw : null,
      createdAt: Date.now(),
    };

    const updated = [entry, ...existing].slice(0, MAX_HISTORY_ITEMS);
    writeHistory(updated);
    renderHistory();
  }

  function renderHistory() {
    const items = loadHistory();

    if (items.length === 0) {
      els.historyEmpty.classList.remove('hidden');
      els.historyList.classList.add('hidden');
      els.clearHistoryBtn.classList.add('hidden');
      els.historyList.innerHTML = '';
      return;
    }

    els.historyEmpty.classList.add('hidden');
    els.historyList.classList.remove('hidden');
    els.clearHistoryBtn.classList.remove('hidden');
    els.historyList.innerHTML = '';

    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'history-item';

      const info = document.createElement('div');
      info.className = 'history-item__info';
      info.title = 'Click to load this link';
      info.addEventListener('click', () => {
        const parsed = parseUpiLink(item.upiLink);
        if (parsed.valid) {
          closeCropper(true);
          renderGeneratedResult(parsed, {
            strategyLabel: 'Loaded from session history',
            imageInfo: null,
            saveHistory: false,
          });
        }
      });

      const top = document.createElement('div');
      top.className = 'history-item__top';

      const name = document.createElement('span');
      name.className = 'history-item__name';
      name.textContent = item.payeeName;

      const typeBadge = document.createElement('span');
      typeBadge.className = item.isMandate ? 'badge badge--mandate' : 'badge badge--pay';
      typeBadge.textContent = item.isMandate ? 'Mandate' : 'Pay';

      top.appendChild(name);
      top.appendChild(typeBadge);

      const sub = document.createElement('div');
      sub.className = 'history-item__sub';

      const amt = formatAmount(item.amount, item.cu, item.amrule, item.isMandate);
      const amtSpan = document.createElement('span');
      amtSpan.textContent = amt.hasAmount ? amt.display : 'Open amount';
      sub.appendChild(amtSpan);

      if (item.payeeVpa) {
        const vpaSpan = document.createElement('span');
        vpaSpan.className = 'mono';
        vpaSpan.textContent = item.payeeVpa;
        sub.appendChild(vpaSpan);
      }

      info.appendChild(top);
      info.appendChild(sub);

      const actions = document.createElement('div');
      actions.className = 'history-item__actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn--secondary btn--icon';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyToClipboard(item.redirectUrl);
        showToast(ok ? 'Redirect link copied' : 'Copy failed', ok ? 'success' : 'error');
      });

      const openBtn = document.createElement('a');
      openBtn.href = buildLocalTestUrl(item.upiLink);
      openBtn.target = '_blank';
      openBtn.rel = 'noopener noreferrer';
      openBtn.className = 'btn btn--secondary btn--icon';
      openBtn.textContent = 'Test';

      actions.appendChild(copyBtn);
      actions.appendChild(openBtn);

      row.appendChild(info);
      row.appendChild(actions);
      els.historyList.appendChild(row);
    }
  }

  /* ========================================================================
     Input Processing (Image File, Clipboard Paste, Drag & Drop, Raw String)
     ======================================================================== */

  function processRawUpiText(rawText, strategyLabel) {
    closeCropper(true);
    const parsed = parseUpiLink(rawText);
    if (!parsed.valid) {
      showDecodeError('Invalid UPI Link', parsed.error);
      return;
    }

    renderGeneratedResult(parsed, {
      strategyLabel: strategyLabel || 'Generated from raw UPI string',
      imageInfo: null,
    });
    showToast('Redirect link ready', 'success');
  }

  function processImageFile(file, sourceLabel) {
    if (!file) return;
    if (file.type && !file.type.startsWith('image/')) {
      showDecodeError('Unsupported File Type', 'Please upload a PNG, JPG, or WEBP image containing a UPI QR code.');
      return;
    }

    clearDecodeError();
    closeCropper(true);

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = async () => {
      try {
        const decoded = await decodeWithAllEngines(img, file, null);
        if (!decoded) {
          showDecodeError(
            'Automatic Detection Failed',
            'Could not isolate a QR code automatically. Drag a selection box around the QR code below or tap Auto-Center Zoom.'
          );
          openCropper(img, objectUrl, file.name || sourceLabel || 'QR Image');
          return;
        }

        const parsed = parseUpiLink(decoded.text);
        if (!parsed.valid) {
          const previewSnippet = decoded.text.length > 90 ? `${decoded.text.slice(0, 90)}…` : decoded.text;
          showDecodeError(
            'QR Code Is Not a UPI Link',
            `Decoded payload "${previewSnippet}" does not start with upi://pay or upi://mandate. If another QR is in this photo, crop around it below.`
          );
          openCropper(img, objectUrl, file.name || sourceLabel || 'QR Image');
          return;
        }

        renderGeneratedResult(parsed, {
          strategyLabel: `Decoded via ${decoded.strategy}`,
          imageInfo: {
            src: objectUrl,
            objectUrl,
            name: file.name || sourceLabel || 'QR Image',
            dims: `${img.naturalWidth} × ${img.naturalHeight} px`,
          },
        });
        showToast('QR decoded & link generated', 'success');
      } catch (err) {
        URL.revokeObjectURL(objectUrl);
        showDecodeError('Decode Failed', err && err.message ? err.message : 'Unexpected error while decoding QR image.');
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      showDecodeError('Image Load Failed', 'The selected file could not be loaded as an image.');
    };

    img.src = objectUrl;
  }

  function bindCropperEvents() {
    const getLocalPoint = (e) => {
      const rect = els.cropperStage.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
        y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
      };
    };

    els.cropperStage.addEventListener('pointerdown', (e) => {
      if (!cropperState.img || cropperState.decoding) return;
      e.preventDefault();
      const pt = getLocalPoint(e);
      cropperState.dragging = true;
      cropperState.pointerId = e.pointerId;
      cropperState.startX = pt.x;
      cropperState.startY = pt.y;
      cropperState.rect = { x: pt.x, y: pt.y, w: 0, h: 0 };
      els.cropperStage.setPointerCapture(e.pointerId);
      renderSelectionBox(pt.x, pt.y, 0, 0);
    });

    els.cropperStage.addEventListener('pointermove', (e) => {
      if (!cropperState.dragging || e.pointerId !== cropperState.pointerId) return;
      const pt = getLocalPoint(e);
      const x = Math.min(cropperState.startX, pt.x);
      const y = Math.min(cropperState.startY, pt.y);
      const w = Math.abs(pt.x - cropperState.startX);
      const h = Math.abs(pt.y - cropperState.startY);
      cropperState.rect = { x, y, w, h };
      renderSelectionBox(x, y, w, h);
    });

    const finishDrag = (e) => {
      if (!cropperState.dragging || e.pointerId !== cropperState.pointerId) return;
      cropperState.dragging = false;
      if (els.cropperStage.hasPointerCapture(e.pointerId)) {
        els.cropperStage.releasePointerCapture(e.pointerId);
      }

      const rect = cropperState.rect;
      if (!rect || rect.w < 16 || rect.h < 16) {
        els.cropperBox.classList.add('hidden');
        setCropperStatus('Selection too small — drag a wider box around the QR code.');
        return;
      }

      decodeFromCropBox(rect, 'Manual crop');
    };

    els.cropperStage.addEventListener('pointerup', finishDrag);
    els.cropperStage.addEventListener('pointercancel', finishDrag);

    els.cropperAutoZoomBtn.addEventListener('click', () => {
      if (!cropperState.img || cropperState.decoding) return;
      const imgRect = els.cropperImg.getBoundingClientRect();
      if (!imgRect.width || !imgRect.height) return;

      const ratios = [0.55, 0.4, 0.28];
      const ratio = ratios[cropperState.autoZoomStep % ratios.length];
      cropperState.autoZoomStep++;

      const w = Math.round(imgRect.width * ratio);
      const h = Math.round(imgRect.height * ratio);
      const x = Math.round((imgRect.width - w) / 2);
      const y = Math.round((imgRect.height - h) / 2);

      renderSelectionBox(x, y, w, h);
      decodeFromCropBox({ x, y, w, h }, `Auto-Center ${Math.round(ratio * 100)}%`);
    });

    els.cropperCloseBtn.addEventListener('click', () => {
      closeCropper(true);
    });
  }

  function bindEvents() {
    // Dropzone click -> file picker
    els.dropzone.addEventListener('click', () => {
      els.fileInput.click();
    });

    els.dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        els.fileInput.click();
      }
    });

    els.fileInput.addEventListener('change', () => {
      const file = els.fileInput.files && els.fileInput.files[0];
      if (file) {
        processImageFile(file, 'Uploaded QR');
      }
      els.fileInput.value = '';
    });

    // Drag & Drop handlers
    ['dragenter', 'dragover'].forEach((evt) => {
      els.dropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        els.dropzone.classList.add('dropzone--active');
      });
    });

    ['dragleave', 'drop'].forEach((evt) => {
      els.dropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        els.dropzone.classList.remove('dropzone--active');
      });
    });

    els.dropzone.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length > 0) {
        processImageFile(files[0], 'Dropped QR');
      }
    });

    // Prevent browser from opening dropped images anywhere else on the page
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      if (!els.dropzone.contains(e.target)) {
        e.preventDefault();
      }
    });

    // Direct Clipboard Paste (Ctrl+V anywhere on the page)
    document.addEventListener('paste', (e) => {
      const clipboard = e.clipboardData;
      if (!clipboard) return;

      const items = clipboard.items || [];
      for (let i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.startsWith('image/')) {
          const blob = items[i].getAsFile();
          if (blob) {
            e.preventDefault();
            processImageFile(blob, 'Pasted Screenshot');
            return;
          }
        }
      }

      // If user pasted a upi:// string outside the textarea, auto-process it
      const activeEl = document.activeElement;
      const isTextField = activeEl === els.rawUpiInput || activeEl === els.shareUrlOutput;
      const text = clipboard.getData('text/plain');
      if (!isTextField && text && /^upi:\/\//i.test(text.trim())) {
        e.preventDefault();
        processRawUpiText(text, 'Pasted raw UPI string');
      }
    });

    // Raw UPI string form
    els.rawUpiForm.addEventListener('submit', (e) => {
      e.preventDefault();
      processRawUpiText(els.rawUpiInput.value, 'Generated from raw UPI string');
    });

    els.rawUpiInput.addEventListener('paste', () => {
      setTimeout(() => {
        const val = els.rawUpiInput.value.trim();
        if (/^upi:\/\//i.test(val)) {
          processRawUpiText(val, 'Generated from pasted UPI string');
        }
      }, 0);
    });

    els.clearInputBtn.addEventListener('click', () => {
      els.rawUpiInput.value = '';
      clearDecodeError();
      closeCropper(true);
      els.rawUpiInput.focus();
    });

    // Copy share URL
    els.copyShareBtn.addEventListener('click', async () => {
      if (!currentShareUrl) return;
      const ok = await copyToClipboard(currentShareUrl);
      showToast(ok ? 'Redirect link copied to clipboard' : 'Could not copy automatically', ok ? 'success' : 'error');
    });

    // Select full share URL on click for quick manual copy
    els.shareUrlOutput.addEventListener('focus', () => {
      els.shareUrlOutput.select();
    });

    // Clear history
    els.clearHistoryBtn.addEventListener('click', () => {
      try {
        localStorage.removeItem(HISTORY_STORAGE_KEY);
      } catch (_err) {
        // Ignore
      }
      renderHistory();
      showToast('Session history cleared', 'success');
    });

    bindCropperEvents();
  }

  function init() {
    bindEvents();
    renderHistory();
  }

  init();
})();
