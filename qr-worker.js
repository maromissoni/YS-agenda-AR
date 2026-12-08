// Youth Speak AR - QR code reader for the directions, running in a background worker.
// jsQR (Apache 2.0) finds a QR code in a picture and returns its text and its four corners.
// The corners tell the app exactly where the sign hangs and which way it faces.
/* global jsQR */
importScripts('lib/qr/jsQR.js?v=23');

self.onmessage = (e) => {
  const { pixels, w, h, id } = e.data;
  const t0 = performance.now();
  let found = null;
  try {
    const code = jsQR(new Uint8ClampedArray(pixels), w, h, { inversionAttempts: 'dontInvert' });
    if (code && code.data) {
      const L = code.location;
      found = {
        text: code.data,
        corners: [L.topLeftCorner, L.topRightCorner, L.bottomRightCorner, L.bottomLeftCorner].map((p) => [p.x, p.y]),
      };
    }
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err), id });
    return;
  }
  postMessage({ type: 'qr', found, id, ms: Math.round(performance.now() - t0) });
};
