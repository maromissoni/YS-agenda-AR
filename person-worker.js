// Youth Speak AR - finds a guest, their hand and their mouth, in a background worker (for the megaphone).
// 1. MoveNet Lightning (Google, Apache 2.0): 17 body points of one person.
// 2. Hand landmarks (MediaPipe Hands lite, Google, Apache 2.0): 21 points of the hand, looked for around each wrist.
// 3. Face mesh (MediaPipe Face Mesh, Google, Apache 2.0): 468 face points, looked for around the head; used for the mouth.
// TensorFlow.js versions from the Human library's model collection (MIT).
// Everything runs on the processor (WebAssembly), so it never competes with the AR camera.
// Pictures stay on the phone: nothing is sent anywhere or stored.
/* global tf */
importScripts('lib/tf/tf.min.js?v=24', 'lib/tf/tf-backend-wasm.min.js?v=24');

let body = null, hand = null, face = null;
const POSE = 192, HAND = 224, FACE = 192;
let handTurn = 0;
const ROT_SIGN = 1; // turning direction of tf.image.rotateWithOffset (checked with test pictures) // which wrist to look at this time (they take turns, to keep it fast)

async function load({ base, wasmBase, extras }) {
  tf.wasm.setWasmPaths(wasmBase);
  if (!(await tf.setBackend('wasm'))) await tf.setBackend('cpu');
  await tf.ready();
  body = await tf.loadGraphModel(`${base}model.json`);
  tf.tidy(() => body.execute(tf.zeros([1, POSE, POSE, 3], 'int32'))); // warm up
  if (extras) {
    [hand, face] = await Promise.all([
      tf.loadGraphModel(`${base}handlandmark-lite.json`),
      tf.loadGraphModel(`${base}facemesh.json`),
    ]);
    tf.tidy(() => { hand.execute(tf.zeros([1, HAND, HAND, 3])); face.execute(tf.zeros([1, FACE, FACE, 3])); });
  }
  postMessage({ type: 'ready', size: POSE, backend: tf.getBackend(), extras: Boolean(hand && face) });
}

const sigmoid = (v) => 1 / (1 + Math.exp(-v));

// A square around (cx, cy) with side `size`, all in 0..1 of the picture -> [y1, x1, y2, x2] for cropAndResize.
const box = (cx, cy, size) => [cy - size / 2, cx - size / 2, cy + size / 2, cx + size / 2];

function detect({ pixels, size, id, wantHand, wantFace }) {
  const t0 = performance.now();
  const image = new ImageData(new Uint8ClampedArray(pixels), size, size);
  const frame = tf.browser.fromPixels(image); // size x size x 3, int32
  const out = { type: 'pose', id };
  try {
    const pts = tf.tidy(() => body.execute(tf.image.resizeBilinear(frame, [POSE, POSE]).toInt().expandDims(0)).dataSync());
    out.points = Array.from(pts); // 17 x [y, x, score], each 0..1
    const P = (k) => ({ y: pts[k * 3], x: pts[k * 3 + 1], s: pts[k * 3 + 2] });
    const ls = P(5), rs = P(6);
    const shoulders = ls.s > 0.25 && rs.s > 0.25 ? Math.hypot(ls.x - rs.x, ls.y - rs.y) : 0;
    const floatFrame = (hand || face) ? frame.toFloat().div(255).expandDims(0) : null;

    // the mouth: face mesh on a square around the head
    if (face && wantFace) {
      const nose = P(0), le = P(1), re = P(2), lear = P(3), rear = P(4);
      if (nose.s > 0.3 && (le.s > 0.3 || re.s > 0.3)) {
        const eyes = le.s > 0.3 && re.s > 0.3 ? Math.hypot(le.x - re.x, le.y - re.y) : 0;
        const ears = lear.s > 0.3 && rear.s > 0.3 ? Math.hypot(lear.x - rear.x, lear.y - rear.y) : 0;
        const s = Math.max(eyes * 4.2, ears * 2.0, shoulders * 0.75, 0.04);
        const b = box(nose.x, nose.y + s * 0.02, s);
        const res = tf.tidy(() => {
          const crop = tf.image.cropAndResize(floatFrame, [b], [0], [FACE, FACE]);
          const r = face.execute(crop);
          const flag = r.find((t) => t.shape[t.shape.length - 1] === 1);
          const mesh = r.find((t) => t.shape[t.shape.length - 1] === 1404);
          return { flag: flag.dataSync()[0], mesh: mesh.dataSync() };
        });
        const m = (i) => ({ x: b[1] + (res.mesh[i * 3] / FACE) * s, y: b[0] + (res.mesh[i * 3 + 1] / FACE) * s });
        const top = m(13), bottom = m(14), forehead = m(10), chin = m(152), lc = m(61), rc = m(291);
        const faceH = Math.hypot(forehead.x - chin.x, forehead.y - chin.y) || 1;
        out.face = {
          score: res.flag > 1 || res.flag < 0 ? sigmoid(res.flag) : res.flag,
          open: Math.hypot(top.x - bottom.x, top.y - bottom.y) / faceH,   // 0 = closed, about 0.1+ = wide open
          wide: Math.hypot(lc.x - rc.x, lc.y - rc.y) / faceH,
          mouth: { x: (top.x + bottom.x) / 2, y: (top.y + bottom.y) / 2 },
          size: faceH,
        };
      }
    }

    // the hand: hand landmarks on a square around one wrist (left and right take turns)
    if (hand && wantHand) {
      const sides = [[9, 7], [10, 8]].filter(([w]) => P(w).s > 0.2);
      if (sides.length) {
        const [w, e] = sides[handTurn++ % sides.length];
        const wr = P(w), el = P(e);
        let cx = wr.x, cy = wr.y, s = Math.max(shoulders * 0.8, 0.08), turn = 0;
        if (el.s > 0.2) {
          const fx = wr.x - el.x, fy = wr.y - el.y, fl = Math.hypot(fx, fy);
          cx += fx * 0.55; cy += fy * 0.55;           // the hand continues the forearm
          s = Math.max(s, fl * 1.5);
          turn = Math.atan2(fy, fx) + Math.PI / 2;    // how far the forearm is turned away from pointing up
        }
        // The hand finder works best on an upright hand: turn the picture so the forearm points up, then cut.
        const b = box(cx, cy, s);
        const res = tf.tidy(() => {
          const upright = turn ? tf.image.rotateWithOffset(floatFrame, ROT_SIGN * turn, 0, [cx, cy]) : floatFrame;
          const crop = tf.image.cropAndResize(upright, [b], [0], [HAND, HAND]);
          const [score, keys] = hand.execute(crop, ['Identity_1', 'Identity']); // score is already 0..1
          return { score: score.dataSync()[0], keys: keys.dataSync() };
        });
        const cos = Math.cos(turn), sin = Math.sin(turn);
        const k = [];
        for (let i = 0; i < 21; i++) {
          const x = b[1] + (res.keys[i * 3] / HAND) * s - cx, y = b[0] + (res.keys[i * 3 + 1] / HAND) * s - cy;
          k.push([cx + x * cos - y * sin, cy + x * sin + y * cos]); // turn the points back
        }
        out.hand = { side: w === 9 ? 'left' : 'right', score: res.score, points: k, box: [cx, cy, s] };
      }
    }
    if (floatFrame) floatFrame.dispose();
  } finally {
    frame.dispose();
  }
  out.ms = Math.round(performance.now() - t0);
  postMessage(out);
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'load') {
    load(msg).catch((err) => postMessage({ type: 'error', message: String(err && err.message || err) }));
  } else if (msg.type === 'detect' && body) {
    try { detect(msg); } catch (err) { postMessage({ type: 'error', message: String(err && err.message || err), during: 'detect' }); }
  }
};
