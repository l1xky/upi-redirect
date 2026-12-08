# UPI Redirect

A lightweight, privacy-first static web app hosted on GitHub Pages (`https://l1xky.github.io/upi-redirect/`) that converts UPI Payment (`upi://pay`) and AutoPay Mandate (`upi://mandate`) QR codes into shareable HTTPS redirect links for seamless mobile handoff.

Everything runs 100% client-side in the browser—no backend, no tracking, and no QR images ever leave your device.

## Project Structure

- [`index.html`](index.html) & [`redirect.js`](redirect.js) — **Receiver / Mobile Redirect Page**: reads `?link=...`, validates `upi://`, displays payee/mandate metadata & live `QRexpire` countdown, auto-launches the UPI app on load when valid, and provides fallback **Open UPI App** and **Copy UPI String** actions.
- [`make.html`](make.html) & [`generator.js`](generator.js) — **QR Decoder & Link Generator Dashboard**: decodes UPI QR images locally using native `BarcodeDetector` (primary), [`@zxing/browser`](https://github.com/zxing-js/browser) (fallback), and multi-pass [`jsQR`](https://github.com/cozmo/jsQR) with sliding-window region crops & interactive drag-to-crop recovery, or raw `upi://` text input, and generates shareable redirect URLs with a 5-item `localStorage` history.
- [`upi-utils.js`](upi-utils.js) — Shared UPI URI parser, `QRexpire` timestamp parser, amount/countdown formatters, and clipboard/toast helpers.
- [`styles.css`](styles.css) — Shared responsive dark-mode UI stylesheet.

## How It Works

### 1. Generating a Redirect Link (`make.html`)
1. Open `https://l1xky.github.io/upi-redirect/make.html`.
2. Provide a QR code or UPI string using any input method:
   - Press `Ctrl+V` / `Cmd+V` anywhere on the page to paste a screenshot directly from your clipboard.
   - Drag and drop a `PNG`, `JPG`, or `WEBP` QR image onto the dropzone.
   - Click the dropzone to pick a file.
   - Or paste a raw `upi://pay?...` / `upi://mandate?...` string into the text box.
3. The generator extracts and previews metadata (`pn`, `pa`, `am`, `amrule`, `tn`, request type, and `QRexpire` countdown) and produces:
   ```text
   https://l1xky.github.io/upi-redirect/?link=<encodeURIComponent(upiPayload)>
   ```
4. Use **Copy Redirect Link**, **Share via WhatsApp**, or **Test Redirect**, or inspect the **Raw UPI Payload**.

### 2. Mobile Redirection (`index.html`)
1. When a recipient opens `https://l1xky.github.io/upi-redirect/?link=upi%3A%2F%2F...`, `redirect.js` decodes and validates the `upi://` payload.
2. Payment or AutoPay mandate details are rendered immediately on screen.
3. If `QRexpire` is present:
   - **Valid**: Displays an emerald status badge with a live ticking countdown and automatically triggers `window.location.href = upiLink`.
   - **Expired**: Blocks auto-redirection, disables the launch button, and displays a crimson expired notice.
4. If a mobile in-app browser blocks automatic deep linking, the user can tap **Open UPI App** (`<a href="upi://...">`) or **Copy UPI String**.

## Deploying on GitHub Pages

1. Push the repository contents to GitHub (repository name `upi-redirect` under user `l1xky`).
2. In GitHub **Settings → Pages**, set **Source** to **Deploy from a branch**, select `main` (root `/`), and save.
3. Access the receiver at `https://l1xky.github.io/upi-redirect/` and the generator at `https://l1xky.github.io/upi-redirect/make.html`.

## Local Preview

Serve the directory over HTTP (recommended so clipboard APIs and local test links work smoothly):

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080/make.html`.
