/**
 * Receiver / Mobile Redirect Page Controller
 */
(function () {
  'use strict';

  const {
    parseUpiLink,
    formatAmount,
    formatCountdown,
    formatDateTime,
    copyToClipboard,
    showToast,
  } = window.UpiUtils;

  const els = {
    errorCard: document.getElementById('error-card'),
    errorTitle: document.getElementById('error-title'),
    errorMessage: document.getElementById('error-message'),

    detailsCard: document.getElementById('details-card'),
    detailsHeading: document.getElementById('details-heading'),
    typeBadge: document.getElementById('type-badge'),

    statusBanner: document.getElementById('status-banner'),
    statusIcon: document.getElementById('status-icon'),
    statusTitle: document.getElementById('status-title'),
    statusDesc: document.getElementById('status-desc'),

    amountLabel: document.getElementById('amount-label'),
    amountValue: document.getElementById('amount-value'),
    amountRule: document.getElementById('amount-rule'),
    expiryBadge: document.getElementById('expiry-badge'),
    expiryBadgeText: document.getElementById('expiry-badge-text'),

    metaPn: document.getElementById('meta-pn'),
    metaPa: document.getElementById('meta-pa'),
    metaType: document.getElementById('meta-type'),
    metaTn: document.getElementById('meta-tn'),
    rowRecur: document.getElementById('row-recur'),
    metaRecur: document.getElementById('meta-recur'),
    metaExpiryStatus: document.getElementById('meta-expiry-status'),
    metaExpiryCountdown: document.getElementById('meta-expiry-countdown'),

    openUpiBtn: document.getElementById('open-upi-btn'),
    copyUpiBtn: document.getElementById('copy-upi-btn'),
    rawUpiPre: document.getElementById('raw-upi-pre'),
  };

  let countdownInterval = null;

  function renderError(title, message) {
    els.detailsCard.classList.add('hidden');
    els.errorCard.classList.remove('hidden');
    els.errorTitle.textContent = title;
    els.errorMessage.textContent = message;
  }

  function setStatusExpired(parsed) {
    els.statusBanner.className = 'status-banner status-banner--expired';
    els.statusIcon.innerHTML =
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fb7185" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<circle cx="12" cy="12" r="10"></circle>' +
      '<line x1="15" y1="9" x2="9" y2="15"></line>' +
      '<line x1="9" y1="9" x2="15" y2="15"></line>' +
      '</svg>';
    els.statusTitle.textContent = 'This UPI link has expired';
    els.statusDesc.textContent = 'Automatic redirection was blocked because the QR expiry timestamp has passed. Request a fresh link from the sender.';

    els.expiryBadge.className = 'badge badge--expired';
    els.expiryBadgeText.textContent = 'Expired';

    els.metaExpiryStatus.textContent = `Expired (${formatDateTime(parsed.qrExpire.date)})`;
    els.metaExpiryCountdown.classList.remove('hidden');
    const elapsed = Date.now() - parsed.qrExpire.timestampMs;
    els.metaExpiryCountdown.textContent = `Expired ${formatCountdown(elapsed)} ago`;

    els.openUpiBtn.setAttribute('aria-disabled', 'true');
    els.openUpiBtn.removeAttribute('href');
    els.openUpiBtn.textContent = 'Link Expired — Cannot Open UPI App';
  }

  function setStatusValidWithExpiry(parsed, isRedirecting) {
    const remaining = parsed.qrExpire.timestampMs - Date.now();
    if (remaining <= 0) {
      if (countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
      }
      setStatusExpired(parsed);
      return false;
    }

    if (isRedirecting) {
      els.statusBanner.className = 'status-banner status-banner--redirecting';
      els.statusTitle.textContent = 'Opening your UPI app…';
      els.statusDesc.textContent = 'If your browser did not launch a UPI app automatically, tap “Open UPI App” below.';
    }

    els.expiryBadge.className = 'badge badge--valid';
    els.expiryBadgeText.textContent = `Valid • ${formatCountdown(remaining)}`;

    els.metaExpiryStatus.textContent = `Valid until ${formatDateTime(parsed.qrExpire.date)}`;
    els.metaExpiryCountdown.classList.remove('hidden');
    els.metaExpiryCountdown.textContent = `Expires in ${formatCountdown(remaining)}`;
    return true;
  }

  function populateDetails(parsed) {
    els.errorCard.classList.add('hidden');
    els.detailsCard.classList.remove('hidden');

    els.detailsHeading.textContent = parsed.isMandate ? 'UPI AutoPay Mandate' : 'UPI Payment Request';
    els.typeBadge.textContent = parsed.typeLabel;
    els.typeBadge.className = parsed.isMandate ? 'badge badge--mandate' : 'badge badge--pay';

    const amt = formatAmount(parsed.am, parsed.cu, parsed.amrule, parsed.isMandate);
    els.amountLabel.textContent = amt.label;
    els.amountValue.textContent = amt.display;
    els.amountValue.className = amt.hasAmount
      ? 'amount-hero__value'
      : 'amount-hero__value amount-hero__value--flexible';

    if (amt.ruleLabel) {
      els.amountRule.textContent = amt.ruleLabel;
      els.amountRule.classList.remove('hidden');
    } else {
      els.amountRule.classList.add('hidden');
    }

    els.metaPn.textContent = parsed.pn || 'Not specified';
    els.metaPa.textContent = parsed.pa || 'Not specified';
    els.metaType.textContent = parsed.typeLabel;
    els.metaTn.textContent = parsed.tn || parsed.mn || '—';

    if (parsed.recur) {
      els.rowRecur.hidden = false;
      els.metaRecur.textContent = parsed.recur;
    } else {
      els.rowRecur.hidden = true;
    }

    els.rawUpiPre.textContent = parsed.raw;
    els.openUpiBtn.setAttribute('href', parsed.raw);

    els.copyUpiBtn.addEventListener('click', async () => {
      const ok = await copyToClipboard(parsed.raw);
      showToast(ok ? 'UPI string copied to clipboard' : 'Could not copy automatically', ok ? 'success' : 'error');
    });

    // Expiry handling
    if (parsed.qrExpire.present) {
      if (!parsed.qrExpire.validFormat) {
        els.expiryBadge.className = 'badge badge--warn';
        els.expiryBadgeText.textContent = 'Unknown expiry';
        els.metaExpiryStatus.textContent = `Unrecognized format: ${parsed.qrExpire.raw}`;
        els.metaExpiryCountdown.classList.add('hidden');
        return true;
      }

      const isCurrentlyValid = setStatusValidWithExpiry(parsed, true);
      if (!isCurrentlyValid) {
        return false;
      }

      countdownInterval = setInterval(() => {
        setStatusValidWithExpiry(parsed, false);
      }, 1000);

      return true;
    }

    // No QRexpire present
    els.expiryBadge.className = 'badge badge--valid';
    els.expiryBadgeText.textContent = 'Valid • No Expiry';
    els.metaExpiryStatus.textContent = 'No expiry set (QRexpire not present)';
    els.metaExpiryCountdown.classList.add('hidden');
    return true;
  }

  function attemptRedirect(parsed) {
    // Allow details card to paint first so mobile users see payment metadata during handoff
    setTimeout(() => {
      if (parsed.qrExpire.present && parsed.qrExpire.validFormat && parsed.qrExpire.timestampMs <= Date.now()) {
        return;
      }
      window.location.href = parsed.raw;
    }, 180);

    // After a brief moment on desktop or if browser blocks intent, soften spinner text
    setTimeout(() => {
      if (parsed.qrExpire.present && parsed.qrExpire.validFormat && parsed.qrExpire.timestampMs <= Date.now()) {
        return;
      }
      if (document.visibilityState === 'visible') {
        els.statusBanner.className = 'status-banner status-banner--valid';
        els.statusIcon.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
          '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>' +
          '<polyline points="22 4 12 14.01 9 11.01"></polyline>' +
          '</svg>';
        els.statusTitle.textContent = 'Ready to open UPI app';
        els.statusDesc.textContent = 'Tap “Open UPI App” below on mobile, or copy the UPI string.';
      }
    }, 2200);
  }

  function init() {
    const searchParams = new URLSearchParams(window.location.search);
    const rawLink = searchParams.get('link');

    if (rawLink === null || rawLink.trim() === '') {
      renderError(
        'Missing UPI Link',
        'No ?link= parameter was provided in this URL. Generate a redirect link from a UPI QR code first.'
      );
      return;
    }

    const parsed = parseUpiLink(rawLink);
    if (!parsed.valid) {
      renderError('Invalid UPI Link', parsed.error);
      return;
    }

    const shouldRedirect = populateDetails(parsed);
    if (shouldRedirect) {
      attemptRedirect(parsed);
    }
  }

  init();
})();
