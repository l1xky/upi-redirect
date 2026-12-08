/**
 * QR Decoder & Redirect Link Generator Controller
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

  /* ========================================================================
     Multi-Pass Canvas Preprocessing + jsQR Decoding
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

  function runDecodePass(img, options) {
    const { targetMaxSide, smoothing, filter, label, bgColor } = options;
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    const maxDim = Math.max(natW, natH);

    let drawW = natW;
    let drawH = natH;
    if (targetMaxSide && maxDim > 0) {
      const ratio = targetMaxSide / maxDim;
      drawW = Math.max(1, Math.round(natW * ratio));
      drawH = Math.max(1, Math.round(natH * ratio));
    }

    const pad = Math.max(36, Math.round(Math.max(drawW, drawH) * 0.08));
    const cw = drawW + pad * 2;
    const ch = drawH + pad * 2;

    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = bgColor || '#ffffff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = smoothing;
    if (smoothing) {
      ctx.imageSmoothingQuality = 'high';
    }
    ctx.drawImage(img, pad, pad, drawW, drawH);

    const imageData = ctx.getImageData(0, 0, cw, ch);
    if (filter) {
      filter(imageData.data, cw, ch, pad);
    }

    const result = window.jsQR(imageData.data, cw, ch, {
      inversionAttempts: 'attemptBoth',
    });

    if (result && result.data) {
      return { text: result.data, strategy: label };
    }
    return null;
  }

  function decodeQrFromImage(img) {
    if (typeof window.jsQR !== 'function') {
      throw new Error('QR decoder library (jsQR) failed to load. Check your network connection or reload the page.');
    }

    const maxDim = Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height);

    const passes = [
      {
        label: 'Original + quiet-zone padding',
        targetMaxSide: maxDim > 1800 ? 1400 : null,
        smoothing: true,
        filter: null,
      },
      {
        label: 'Scaled (1000px) crisp + quiet zone',
        targetMaxSide: 1000,
        smoothing: false,
        filter: null,
      },
      {
        label: 'Grayscale contrast enhancement',
        targetMaxSide: maxDim < 900 ? 1100 : 1200,
        smoothing: true,
        filter: applyContrastGrayscale,
      },
      {
        label: 'Otsu adaptive binarization',
        targetMaxSide: 1200,
        smoothing: true,
        filter: (d, w, h, p) => applyOtsuBinarization(d, w, h, p),
      },
      {
        label: 'High-res upscale (1600px) + Otsu binarization',
        targetMaxSide: 1600,
        smoothing: true,
        filter: (d, w, h, p) => applyOtsuBinarization(d, w, h, p),
      },
      {
        label: 'Thresholded monochrome pass',
        targetMaxSide: 1100,
        smoothing: false,
        filter: (d, w, h, p) => applyOtsuBinarization(d, w, h, p, 145),
      },
      {
        label: 'Inverted dark canvas pass (transparent light QR)',
        targetMaxSide: 1100,
        smoothing: false,
        bgColor: '#000000',
        filter: null,
      },
    ];

    for (const pass of passes) {
      const hit = runDecodePass(img, pass);
      if (hit) return hit;
    }

    return null;
  }

  /* ========================================================================
     Error & Preview Helpers
     ======================================================================== */

  function showDecodeError(title, desc) {
    els.decodeErrorTitle.textContent = title;
    els.decodeErrorDesc.textContent = desc;
    els.decodeError.classList.remove('hidden');
  }

  function clearDecodeError() {
    els.decodeError.classList.add('hidden');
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
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      try {
        const decoded = decodeQrFromImage(img);
        if (!decoded) {
          URL.revokeObjectURL(objectUrl);
          showDecodeError(
            'No QR Code Detected',
            'Multi-pass jsQR could not locate a readable QR code. Try cropping closer to the QR square or pasting a sharper screenshot.'
          );
          return;
        }

        const parsed = parseUpiLink(decoded.text);
        if (!parsed.valid) {
          URL.revokeObjectURL(objectUrl);
          const previewSnippet = decoded.text.length > 90 ? `${decoded.text.slice(0, 90)}…` : decoded.text;
          showDecodeError(
            'QR Code Is Not a UPI Link',
            `Decoded payload "${previewSnippet}" does not start with upi://pay or upi://mandate.`
          );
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
      // Wait for pasted text to populate the textarea, then auto-generate if valid upi://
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
  }

  function init() {
    bindEvents();
    renderHistory();
  }

  init();
})();
