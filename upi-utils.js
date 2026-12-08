/**
 * Shared UPI URI parsing, formatting, expiry countdown, and clipboard utilities.
 * Works in both browser globals (window.UpiUtils) and Node CommonJS (for tests).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.UpiUtils = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const BASE_REDIRECT_URL = 'https://l1xky.github.io/upi-redirect/';

  function safeDecodeURIComponent(value) {
    if (typeof value !== 'string') return '';
    try {
      return decodeURIComponent(value);
    } catch (_err) {
      return value;
    }
  }

  /**
   * Parses query parameters from a UPI URI without corrupting `+` in timestamps/signatures.
   * For human-readable text fields (`pn`, `tn`, `mn`), `+` is also normalized to space.
   */
  function extractQueryParams(rawUri) {
    const queryIndex = rawUri.indexOf('?');
    if (queryIndex === -1) {
      return { entries: [], map: Object.create(null) };
    }

    const queryString = rawUri.slice(queryIndex + 1);
    const entries = [];
    const map = Object.create(null);

    const pairs = queryString.split('&');
    for (const pair of pairs) {
      if (!pair) continue;
      const eqIndex = pair.indexOf('=');
      const rawKey = eqIndex === -1 ? pair : pair.slice(0, eqIndex);
      const rawVal = eqIndex === -1 ? '' : pair.slice(eqIndex + 1);

      const key = safeDecodeURIComponent(rawKey).trim();
      const lowerKey = key.toLowerCase();

      // Preserve literal `+` for timestamps (`QRexpire`) and cryptographic signatures (`sign`).
      const preservePlus = lowerKey === 'qrexpire' || lowerKey === 'sign';
      const decodedVal = preservePlus
        ? safeDecodeURIComponent(rawVal)
        : safeDecodeURIComponent(rawVal.replace(/\+/g, ' '));

      entries.push({ key, value: decodedVal });
      if (!(lowerKey in map)) {
        map[lowerKey] = decodedVal;
      }
    }

    return { entries, map };
  }

  /**
   * Parses NPCI `QRexpire` timestamps.
   * Handles ISO-8601 (`2026-12-08T14:30:00+05:30`), space-corrupted `+` (`...T14:30:00 05:30`),
   * missing colon offsets (`+0530`), and 10/13-digit Unix epochs.
   */
  function parseQrExpire(rawValue) {
    if (!rawValue || typeof rawValue !== 'string' || !rawValue.trim()) {
      return { present: false, validFormat: false, date: null, timestampMs: null, raw: null };
    }

    const raw = rawValue.trim();
    let normalized = raw;

    // Pure numeric epoch (seconds or milliseconds)
    if (/^\d{10}$/.test(normalized)) {
      const ms = Number(normalized) * 1000;
      return { present: true, validFormat: true, date: new Date(ms), timestampMs: ms, raw };
    }
    if (/^\d{13}$/.test(normalized)) {
      const ms = Number(normalized);
      return { present: true, validFormat: true, date: new Date(ms), timestampMs: ms, raw };
    }

    // Restore `+` if an upstream encoder turned `+05:30` into ` 05:30`
    normalized = normalized.replace(/(\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s+(\d{2}:?\d{2})$/, '$1+$2');

    // Replace space separator between date and time with `T`
    normalized = normalized.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/, '$1T$2');

    // Normalize `+0530` -> `+05:30` for consistent JS Date.parse behavior
    normalized = normalized.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');

    const parsedMs = Date.parse(normalized);
    if (Number.isNaN(parsedMs)) {
      return { present: true, validFormat: false, date: null, timestampMs: null, raw };
    }

    return {
      present: true,
      validFormat: true,
      date: new Date(parsedMs),
      timestampMs: parsedMs,
      raw,
    };
  }

  /**
   * Validates and parses a `upi://` URI (supporting `upi://pay` and `upi://mandate`).
   */
  function parseUpiLink(rawString) {
    if (typeof rawString !== 'string') {
      return { valid: false, error: 'No UPI link provided.' };
    }

    const trimmed = rawString.trim();
    if (!trimmed) {
      return { valid: false, error: 'The UPI link is empty.' };
    }

    if (!/^upi:\/\//i.test(trimmed)) {
      return {
        valid: false,
        error: 'Link must start with "upi://" (for example, upi://pay?... or upi://mandate?...).',
      };
    }

    const afterScheme = trimmed.slice(6);
    const qIndex = afterScheme.indexOf('?');
    const action = (qIndex === -1 ? afterScheme : afterScheme.slice(0, qIndex)).toLowerCase().trim();

    if (!action) {
      return {
        valid: false,
        error: 'Incomplete UPI link: missing payment or mandate action after "upi://".',
      };
    }

    const { entries, map } = extractQueryParams(trimmed);

    if (entries.length === 0) {
      return {
        valid: false,
        error: 'Incomplete UPI link: missing query parameters (such as pa or pn).',
      };
    }

    const isMandate = action === 'mandate';
    const isPay = action === 'pay';
    const typeLabel = isMandate
      ? 'AutoPay Mandate'
      : isPay
        ? 'Standard Payment'
        : `UPI (${action})`;

    const pa = (map.pa || '').trim();
    const pn = (map.pn || '').trim();
    const am = (map.am || '').trim();
    const cu = (map.cu || 'INR').trim().toUpperCase();
    const amrule = (map.amrule || '').trim().toUpperCase();
    const tn = (map.tn || '').trim();
    const mn = (map.mn || '').trim();
    const recur = (map.recur || '').trim();
    const validitystart = (map.validitystart || '').trim();
    const validityend = (map.validityend || '').trim();
    const qrExpire = parseQrExpire(map.qrexpire);

    return {
      valid: true,
      raw: trimmed,
      action,
      isMandate,
      isPay,
      typeLabel,
      pa,
      pn,
      am,
      cu,
      amrule,
      tn,
      mn,
      recur,
      validitystart,
      validityend,
      qrExpire,
      params: entries,
    };
  }

  /**
   * Formats amount and optional mandate amount rule (`MAX` / `EXACT`).
   */
  function formatAmount(am, cu, amrule, isMandate) {
    const currency = (cu || 'INR').toUpperCase();
    const rule = (amrule || '').toUpperCase();

    if (!am || !am.trim()) {
      return {
        hasAmount: false,
        display: isMandate ? 'Flexible / Not specified' : 'Any amount (open)',
        label: isMandate ? 'Max / Exact Amount' : 'Amount',
        ruleLabel: '',
      };
    }

    const numeric = Number(am);
    let formattedNumber = am;
    if (!Number.isNaN(numeric) && Number.isFinite(numeric)) {
      const hasDecimals = am.includes('.') && !/\.00?$/.test(am);
      formattedNumber = new Intl.NumberFormat('en-IN', {
        minimumFractionDigits: hasDecimals ? 2 : (am.includes('.') ? 2 : 0),
        maximumFractionDigits: 2,
      }).format(numeric);
    }

    const symbol = currency === 'INR' ? '₹' : `${currency} `;
    let ruleLabel = '';
    let label = isMandate ? 'Max / Exact Amount' : 'Amount';

    if (rule === 'MAX') {
      ruleLabel = 'Up to (Max)';
      label = 'Max Amount';
    } else if (rule === 'EXACT') {
      ruleLabel = 'Fixed (Exact)';
      label = 'Exact Amount';
    }

    return {
      hasAmount: true,
      display: `${symbol}${formattedNumber}`,
      label,
      ruleLabel,
    };
  }

  /**
   * Formats a positive or negative millisecond delta into a compact human countdown.
   */
  function formatCountdown(diffMs) {
    const absSeconds = Math.floor(Math.abs(diffMs) / 1000);
    const days = Math.floor(absSeconds / 86400);
    const hours = Math.floor((absSeconds % 86400) / 3600);
    const minutes = Math.floor((absSeconds % 3600) / 60);
    const seconds = absSeconds % 60;

    const pad = (n) => String(n).padStart(2, '0');
    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (days > 0 || hours > 0) parts.push(`${pad(hours)}h`);
    if (days > 0 || hours > 0 || minutes > 0) parts.push(`${pad(minutes)}m`);
    parts.push(`${pad(seconds)}s`);

    return parts.join(' ');
  }

  function formatDateTime(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(date);
    } catch (_err) {
      return date.toLocaleString();
    }
  }

  function buildShareableUrl(upiLink) {
    return `${BASE_REDIRECT_URL}?link=${encodeURIComponent(upiLink)}`;
  }

  function buildLocalTestUrl(upiLink) {
    const encoded = encodeURIComponent(upiLink);
    if (typeof window !== 'undefined' && window.location && window.location.hostname === 'l1xky.github.io') {
      return `${BASE_REDIRECT_URL}?link=${encoded}`;
    }
    return `index.html?link=${encoded}`;
  }

  function buildWhatsAppShareUrl(parsed, shareUrl) {
    const target = parsed.pn || parsed.pa || 'UPI';
    const amt = formatAmount(parsed.am, parsed.cu, parsed.amrule, parsed.isMandate);
    const amountPart = amt.hasAmount ? ` (${amt.ruleLabel ? amt.ruleLabel + ' ' : ''}${amt.display})` : '';
    const kind = parsed.isMandate ? 'AutoPay Mandate' : 'UPI Payment';
    const text = `${kind} for ${target}${amountPart}:\n${shareUrl}`;
    return `https://wa.me/?text=${encodeURIComponent(text)}`;
  }

  async function copyToClipboard(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_err) {
        // Fallback below
      }
    }

    if (typeof document === 'undefined') return false;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.select();

    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch (_err) {
      copied = false;
    }
    document.body.removeChild(textarea);
    return copied;
  }

  let toastTimer = null;
  function showToast(message, variant) {
    if (typeof document === 'undefined') return;
    let el = document.getElementById('app-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'app-toast';
      el.className = 'toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }

    el.textContent = message;
    el.className = `toast toast--visible ${variant === 'error' ? 'toast--error' : 'toast--success'}`;

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove('toast--visible');
    }, 2600);
  }

  return {
    BASE_REDIRECT_URL,
    extractQueryParams,
    parseQrExpire,
    parseUpiLink,
    formatAmount,
    formatCountdown,
    formatDateTime,
    buildShareableUrl,
    buildLocalTestUrl,
    buildWhatsAppShareUrl,
    copyToClipboard,
    showToast,
  };
}));
