// Youth Speak AR - web app.
// Flow: Start -> point at the floor, then aim where the wall meets the floor and tap "Place here" -> the logo animates in, pinned in the room, and loops
//       -> tap the logo -> the agenda opens -> tap a session -> brief -> directions.
//       Directions: tap "Directions to the room" -> scan a Youth Speak QR sign -> glowing arrows on the floor lead to the door.
//       Line around a person: as soon as the camera sees someone, a patterned line winds around them
//       (person-worker.js, MoveNet). The portal (rings around a person) is in the code but switched off.
//       Scavenger hunt: point the camera at the real pen -> a trained image model recognises it -> claim points.
//
// World tracking: 8th Wall XR Engine (lib/xr). This product includes the XR Engine software developed by
// Niantic Spatial, Inc. Copyright (c) 2026 Niantic Spatial, Inc. Licensed under the XR Engine License Agreement
// (lib/xr/LICENSE), which also contains the disclaimer of warranties.
// 3D: three.js (MIT). Object recognition: TensorFlow.js (Apache 2.0).

import * as THREE from 'three';

window.THREE = THREE; // the XR engine's three.js module looks for THREE here

const APP_VERSION = 'v30';

// Size: when placed, the agenda card fills this share of the screen width (0.5 = half).
// Larger = bigger agenda. With the brief open, card + brief together fill about twice this.
const FIT_WIDTH = 0.65;
const DEFAULT_DISTANCE_M = 1.5;
const EYE_HEIGHT_M = 1.5; // height the phone is assumed to start at; sets the scale of the room

const $ = (sel) => document.querySelector(sel);

// ---------------------------------------------------------------- storage (points stay on this phone)

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: progress not saved */ }
  },
};
const foundMap = () => store.get('ysf_found', {});
const score = () => store.get('ysf_score', 0);
const isFound = (item) => Boolean(foundMap()[item.id]);

function claim(item) {
  if (isFound(item)) return false;
  const f = foundMap();
  f[item.id] = true;
  store.set('ysf_found', f);
  store.set('ysf_score', score() + item.points);
  setTimeout(sendScore, 0); // update the live leaderboard
  return true;
}

function resetProgress() {
  store.set('ysf_found', {});
  store.set('ysf_score', 0);
  setTimeout(sendScore, 0);
}

// ---------------------------------------------------------------- tiny DOM helper (text is always set as text, never HTML)

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else if (value !== false && value != null) node.setAttribute(key, value);
  }
  for (const child of children) if (child != null) node.append(child);
  return node;
}

// ---------------------------------------------------------------- state

let content = null;
let logo = null;          // the animated logo (see createLogo)
let placedGroup = null;   // pinned in the room
let xrCamera = null;
let xrRenderer = null;
let cameraVideo = null;   // the live camera picture (used by the pen detector)
let renderedFrames = 0;

let running = false;      // camera + tracking started
let placed = false;
let tracking = 'LIMITED'; // NORMAL once the engine has a good lock on the room
let inView = false;
let lastSeenAt = 0;
let agendaOpen = false;
let selectedSession = -1;
let currentSheet = null;  // { kind, id }
const discoveryCooldown = new Map();

// ---------------------------------------------------------------- start

async function loadContent() {
  const res = await fetch('content.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error('content.json could not be loaded');
  return res.json();
}

function setStatus(text, isError = false) {
  const s = $('#start-status');
  s.textContent = text;
  s.classList.toggle('error', isError);
}

function waitForXR8(timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (window.XR8) { resolve(window.XR8); return; }
    const timer = setTimeout(() => reject(new Error('xr-timeout')), timeoutMs);
    window.addEventListener('xrloaded', () => { clearTimeout(timer); resolve(window.XR8); }, { once: true });
  });
}

function sizeCanvas() {
  const canvas = $('#xr');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(window.innerWidth * dpr);
  canvas.height = Math.round(window.innerHeight * dpr);
  sizeFx();
}

async function start() {
  const button = $('#btn-start');
  if (!window.isSecureContext) {
    setStatus('The camera only works on a secure address (https://). Open the GitHub Pages link.', true);
    return;
  }

  // These must happen inside the tap, before anything is awaited:
  // iPhone asks for motion access (needed to track the room), and the logo videos get permission to play.
  const motionAsks = [];
  for (const E of [window.DeviceMotionEvent, window.DeviceOrientationEvent]) {
    if (E && typeof E.requestPermission === 'function') motionAsks.push(E.requestPermission().catch(() => 'denied'));
  }
  logo = logo || createLogo();
  logo.prime();
  unlockCharacterVideos();
  unlockAudio();

  button.disabled = true;
  setStatus('Starting the camera...');
  const slowNote = setTimeout(() => setStatus('Still loading the AR engine... this can take up to 20 seconds on the first visit.'), 6000);
  const fail = (text) => { clearTimeout(slowNote); setStatus(text, true); button.disabled = false; };

  let XR8;
  try {
    content = content || await loadContent();
    await loadFonts();
    const answers = await Promise.all(motionAsks);
    if (answers.includes('denied')) {
      fail('Motion access is needed to pin the agenda in the room. Close Safari completely, open the link again and tap Allow.');
      return;
    }
    XR8 = await waitForXR8();
  } catch (e) {
    fail(e && e.message === 'xr-timeout'
      ? 'The AR engine did not load. Check your connection and reload the page.'
      : 'Could not load the agenda (content.json). Check that all files were uploaded.');
    return;
  }

  buildStage();
  sizeCanvas();
  window.addEventListener('resize', sizeCanvas);

  XR8.XrController.configure({ scale: 'responsive', disableWorldTracking: false });
  XR8.addCameraPipelineModules([
    XR8.GlTextureRenderer.pipelineModule(), // draws the camera picture
    XR8.Threejs.pipelineModule(),           // a three.js camera that follows the phone
    XR8.XrController.pipelineModule(),      // world tracking
    {
      name: 'youthspeak',
      onStart: () => {
        const { scene, camera, renderer } = XR8.Threejs.xrScene();
        xrCamera = camera;
        xrScene = scene;
        camera.position.set(0, EYE_HEIGHT_M, 0);
        XR8.XrController.updateCameraProjectionMatrix({ origin: camera.position, facing: camera.quaternion });
        attachStage(scene, renderer);
        buildMegaphone(scene);
        // PORTAL - switched off for now. To bring it back, remove the // in front of the next line
        // and in front of the portal lines in updateChrome() and under "wire up", and the <!-- --> around
        // the Portal and Take photo buttons in index.html.
        // buildPortal(scene);
        setTimeout(() => { if (!personFinding) startPersonFinder(); }, 6000);
        // Opened from a Youth Speak sign with the phone's own camera (?spot=C).
        if (spotFromLink) setTimeout(() => flash(`You scanned sign ${spotFromLink}. Open the agenda, pick a session and tap "Directions to the room"`, 7000), 1500);
        running = true;
        runningSince = Date.now();
        clearTimeout(slowNote);
        $('#start').hidden = true;
        updateChrome();
      },
      onCameraStatusChange: ({ status, video }) => {
        if (status === 'hasVideo' && video) cameraVideo = video;
        if (status === 'failed') fail('The camera did not start. Allow camera access for this site in your browser settings, then reload.');
      },
      // Runs after the engine has moved the three.js camera and before it draws the frame,
      // so the agenda is drawn in exactly the same frame as the camera picture.
      onUpdate: ({ processCpuResult }) => {
        const reality = processCpuResult && processCpuResult.reality;
        if (reality && reality.trackingStatus && reality.trackingStatus !== tracking) {
          tracking = reality.trackingStatus;
          normalSince = tracking === 'NORMAL' ? Date.now() : 0;
          updateChrome();
        }
        const ready = trackingReady();
        if (ready !== wasReady) { wasReady = ready; updateChrome(); }
        // The person finder starts once the room tracking has settled, so it never disturbs it.
        if (ready && !personFinding) startPersonFinder();
        if (!xrCamera) return;
        logo.draw();
        updateStage();
        updateInView();
        updateAimLabel();
        updateCharacter3D();
        updateMegaphone(frameDt());
        updateCar3D();
        updateTie3D();
        updateTiles();
      },
      onRender: () => {
        if (!xrCamera) return;
        renderedFrames++;
        if (photoWanted) capturePhoto();
        if (personFinding) grabPersonFrame();
        if (nav.active) grabQrFrame();
        // LINE - the patterned line around a person is switched off for now (the megaphone took its place).
        // To bring it back, remove the // in front of the next line.
        // drawBodyLine();
        if (scanning) grabScanFrame();
      },
      onException: (e) => {
        if (e && e.type === 'permission') fail('Camera and motion access are needed. Allow them for this site, then reload.');
      },
    },
  ]);
  XR8.run({ canvas: $('#xr'), allowedDevices: XR8.XrConfig.device().ANY });
}
let wasReady = false;
let lastUpdateAt = 0;
function frameDt() {
  const now = performance.now();
  const dt = lastUpdateAt ? Math.min(100, now - lastUpdateAt) : 16;
  lastUpdateAt = now;
  return dt;
}

// ---------------------------------------------------------------- the stage, pinned in the room
// The logo, the agenda card and the brief are drawn with WebGL in the same picture as the camera,
// in the same frame. (In v10 they were web page elements laid over the camera, which lag a frame
// behind the camera picture and seem to swim.)
// Everything is laid out in the pixels of the agenda design: the stage is 1231 x 1727, the card
// 1089 wide at (0, 367), the logo centred above it, the brief to its right.
// When placed, the stage is sized so the card fills FIT_WIDTH of the screen width.

const STAGE_W = 1231, STAGE_H = 1727;
const CARD_BOX = { x: 0, y: 367, w: 1089 };
const BACK_CARD_X = STAGE_W - CARD_BOX.w;         // the back is the front mirrored
const LOGO_BOX = { x: 360.25, y: -40, w: 368.5, h: 440.6 };      // centred above the card
const BACK_LOGO_X = 502.25;                       // centred above the back of the card
const BRIEF_BOX = { x: 1149, w: 900 };
const SOLO = { dx: 71.25, dy: 683.5, scale: 1.9 };   // logo alone: big, in the middle of the stage
const SLIDE_PX = (BRIEF_BOX.x + BRIEF_BOX.w - STAGE_W) / 2; // shift so card + brief are centred
const BRIEF_FIT = Math.min(1, (0.94 / FIT_WIDTH) * CARD_BOX.w / (BRIEF_BOX.x + BRIEF_BOX.w)); // card + brief fit 94% of the screen
const OPEN_MS = 600, BRIEF_MS = 380;

// Youth Speak visual identity (YouthSpeak V02 "Mozaik"): colours, type and mosaic tiles.
const YS = {
  astro: '#7552CC',     // main colour
  palinic: '#371A69',   // text and contrast
  marsh: '#AD8AFF',     // tiles
  gold: '#FFC83D',      // accent 1
  orange: '#FF914D',    // accent 2
  lavender: '#F3EFFF',  // background
  line: '#DCD3F7',
  muted: '#6E5F99',
};
const FONT = 'Lato, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const HEAD = `Unbounded, ${FONT}`;  // headlines: Unbounded ExtraBold (as used in the guidelines file), mixed case
const LABEL = `Raleway, ${FONT}`;   // labels, pills, dates: Raleway ExtraBold, spaced capitals
const font = (weight, size, family = FONT) => `${weight} ${size}px ${family}`;

let stage = null;     // meshes, canvases and tap areas (see buildStage)
let openT = 0;        // 0 = logo alone, 1 = agenda open (animated)
let briefT = 0;       // 0 = no brief, 1 = brief shown (animated)
let lastFrameAt = 0;

// Design pixels (y down, origin top-left of the stage) -> stage space (y up, origin in the middle).
const sx = (px) => px - STAGE_W / 2;
const sy = (py) => STAGE_H / 2 - py;

function loadFonts() {
  if (!document.fonts || !document.fonts.load) return Promise.resolve();
  const sample = 'AaZz09ČčĆćĐđŠšŽž';
  const faces = [font(300, 40), font(400, 40), font(700, 40), font(900, 40), font(800, 40, 'Unbounded'), font(800, 40, 'Raleway')];
  const all = Promise.all(faces.map((f) => document.fonts.load(f, sample).catch(() => null)));
  return Promise.race([all, new Promise((r) => setTimeout(r, 4000))]);
}

function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// One mosaic tile of size s at (x, y). Shapes from the identity: drop (speech bubble), leaf, quarter circle,
// half circle, circle, ring, square, dot.
function tile(ctx, kind, x, y, s, color, turn = 0) {
  ctx.save();
  ctx.translate(x + s / 2, y + s / 2);
  ctx.rotate((turn * Math.PI) / 2);
  ctx.translate(-s / 2, -s / 2);
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.beginPath();
  const r = s / 2;
  const corners = (tl, tr, br, bl) => {
    ctx.moveTo(tl, 0);
    ctx.lineTo(s - tr, 0); if (tr) ctx.arcTo(s, 0, s, tr, tr);
    ctx.lineTo(s, s - br); if (br) ctx.arcTo(s, s, s - br, s, br);
    ctx.lineTo(bl, s); if (bl) ctx.arcTo(0, s, 0, s - bl, bl);
    ctx.lineTo(0, tl); if (tl) ctx.arcTo(0, 0, tl, 0, tl);
    ctx.closePath();
  };
  switch (kind) {
    case 'drop': corners(r, r, r, 0); ctx.fill(); break;
    case 'leaf': corners(r, 0, r, 0); ctx.fill(); break;
    case 'quarter': ctx.moveTo(0, s); ctx.lineTo(0, 0); ctx.arc(0, s, s, -Math.PI / 2, 0); ctx.closePath(); ctx.fill(); break;
    case 'half': ctx.moveTo(0, s); ctx.arc(r, s, r, Math.PI, 0); ctx.closePath(); ctx.fill(); break;
    case 'circle': ctx.arc(r, r, r, 0, Math.PI * 2); ctx.fill(); break;
    case 'ring': ctx.lineWidth = s * 0.17; ctx.arc(r, r, r - s * 0.085, 0, Math.PI * 2); ctx.stroke(); break;
    case 'square': ctx.rect(0, 0, s, s); ctx.fill(); break;
    case 'dot': ctx.arc(r, r, s * 0.18, 0, Math.PI * 2); ctx.fill(); break;
    default: break;
  }
  ctx.restore();
}

// A solid card with the identity's rounded corners.
function paintSurface(ctx, w, h, color, radius = 112) {
  ctx.save();
  roundRect(ctx, 0, 0, w, h, radius);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

// Kept for the arrival card: the main purple with a small mosaic.
function paintCard(ctx, w, h) {
  paintSurface(ctx, w, h, YS.astro, Math.min(112, h * 0.18));
  ctx.save();
  roundRect(ctx, 0, 0, w, h, Math.min(112, h * 0.18));
  ctx.clip();
  const s = h * 0.2;
  tile(ctx, 'quarter', w - 2 * s, h - s, s, YS.gold, 0);
  tile(ctx, 'drop', w - s, h - s, s, YS.marsh, 2);
  tile(ctx, 'circle', w - s, h - 2 * s, s, YS.orange);
  ctx.restore();
}

// Text on one line, shrunk if it is wider than maxWidth.
function fitText(ctx, text, x, y, weight, size, maxWidth, family = FONT) {
  let s = size;
  ctx.font = font(weight, s, family);
  while (s > 12 && ctx.measureText(text).width > maxWidth) {
    s -= 2;
    ctx.font = font(weight, s, family);
  }
  ctx.fillText(text, x, y);
}

// Spaced capitals (Raleway ExtraBold), drawn letter by letter so it works in every browser.
function spacedText(ctx, text, x, y, size, color, align = 'left', spacing = 0.14, maxWidth = 0) {
  const t = String(text).toUpperCase();
  let s = size;
  const widthAt = (sz) => { ctx.font = font(800, sz, LABEL); return [...t].reduce((a, ch) => a + ctx.measureText(ch).width + sz * spacing, 0) - sz * spacing; };
  let w = widthAt(s);
  while (maxWidth && w > maxWidth && s > 12) { s -= 2; w = widthAt(s); }
  ctx.font = font(800, s, LABEL);
  ctx.fillStyle = color;
  ctx.textAlign = 'left';
  let cx = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
  for (const ch of t) { ctx.fillText(ch, cx, y); cx += ctx.measureText(ch).width + s * spacing; }
}

function wrapLines(ctx, text, maxWidth) {
  const lines = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const test = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(test).width > maxWidth) { lines.push(line); line = word; } else line = test;
    }
    lines.push(line);
  }
  return lines;
}

// A pill button: filled or outlined, with a spaced-capitals label.
function pill(ctx, x, y, w, h, { fill = null, stroke = null, color = '#fff', label = '', size = 30 } = {}) {
  roundRect(ctx, x, y, w, h, h / 2);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.lineWidth = 4; ctx.strokeStyle = stroke; ctx.stroke(); }
  ctx.textBaseline = 'middle';
  spacedText(ctx, label, x + w / 2, y + h / 2 + 2, size, color, 'center', 0.12, w - 50);
}

const BULLETS = [['drop', YS.astro], ['quarter', YS.gold], ['half', YS.orange], ['circle', YS.marsh], ['square', YS.astro], ['leaf', YS.gold]];
const ROW_H = 150, ROWS_TOP = 330;

function cardHeight() {
  return ROWS_TOP + content.sessions.length * ROW_H + 70 + 116 + 96;
}

// The agenda card, after the identity's "Agenda" template: lavender card, "Agenda" in Unbounded,
// a row per session with a mosaic bullet, the time in Raleway and the title in Lato.
function drawCard() {
  const { cardCanvas: cv } = stage;
  const w = CARD_BOX.w, h = cardHeight();
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  paintSurface(ctx, w, h, YS.lavender);
  // mosaic accent next to the title (the logo sits on the top-right corner)
  tile(ctx, 'drop', 640, 92, 96, YS.astro, 3);
  tile(ctx, 'quarter', 736, 92, 96, YS.gold, 1);
  ctx.fillStyle = YS.palinic;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  fitText(ctx, 'Agenda', 92, 200, 800, 124, 520, HEAD);
  ctx.textBaseline = 'alphabetic';
  spacedText(ctx, content.agendaLabel || content.forumTitle, 98, 262, 32, YS.astro, 'left', 0.16, 860);

  const areas = [];
  let y = ROWS_TOP;
  content.sessions.forEach((s, i) => {
    const selected = i === selectedSession;
    if (selected) { roundRect(ctx, 60, y + 10, w - 120, ROW_H - 20, 40); ctx.fillStyle = '#E4DAFF'; ctx.fill(); }
    ctx.fillStyle = YS.line;
    ctx.fillRect(92, y, w - 184, 3);
    const [kind, color] = BULLETS[i % BULLETS.length];
    tile(ctx, kind, 96, y + ROW_H / 2 - 22, 44, color);
    ctx.textBaseline = 'middle';
    spacedText(ctx, s.time, 176, y + ROW_H / 2 + 2, 40, YS.astro, 'left', 0.04);
    ctx.fillStyle = YS.palinic;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    fitText(ctx, s.title, 360, y + 70, 700, 46, w - 360 - 110);
    ctx.fillStyle = YS.muted;
    fitText(ctx, s.room, 360, y + 114, 400, 34, w - 360 - 110);
    areas.push({ x: 60, y, w: w - 120, h: ROW_H, name: `session${i}`, tap: () => showBrief(i) });
    y += ROW_H;
  });
  ctx.fillStyle = YS.line;
  ctx.fillRect(92, y, w - 184, 3);
  y += 70;
  pill(ctx, 92, y, 450, 116, { fill: YS.astro, color: '#fff', label: 'Scavenger hunt', size: 30 });
  pill(ctx, 572, y, 425, 116, { stroke: YS.astro, color: YS.astro, label: 'Close agenda', size: 30 });
  areas.push({ x: 572, y, w: 425, h: 116, name: 'close', tap: closeAgenda });
  areas.push({ x: 92, y, w: 450, h: 116, name: 'hunt', tap: openHunt });
  stage.cardAreas = areas;
  stage.cardH = h;
  refreshTexture('card', cv);
}

// The brief, after the identity's speaker template: purple card, gold label pill, Unbounded title, mosaic corner.
function drawBrief(index) {
  const s = content.sessions[index];
  const { briefCanvas: cv } = stage;
  const w = BRIEF_BOX.w, pad = 84, inner = w - pad * 2;
  const measure = cv.getContext('2d');
  measure.font = font(800, 72, HEAD);
  const titleLines = wrapLines(measure, s.title, inner - 150);
  measure.font = font(700, 40);
  const speakerLines = wrapLines(measure, `Speaker: ${s.speaker}`, inner);
  measure.font = font(400, 40);
  const briefLines = wrapLines(measure, s.brief, inner);
  const textH = 64 + 50 + titleLines.length * 92 + 30 + speakerLines.length * 56 + 24 + briefLines.length * 56;
  const buttonsH = 116 + 28 + 116;
  const h = Math.max(stage.cardH, 96 + textH + 70 + buttonsH + 96);

  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  paintSurface(ctx, w, h, YS.astro);
  ctx.save(); roundRect(ctx, 0, 0, w, h, 112); ctx.clip();
  tile(ctx, 'circle', w - 190, 70, 120, YS.marsh);
  tile(ctx, 'quarter', w - 190, 190, 120, YS.gold, 0);
  tile(ctx, 'drop', w - 310, 190, 120, YS.orange, 1);
  ctx.restore();
  // label pill: room and time
  const label = `${s.room}  ·  ${s.time}`;
  ctx.font = font(800, 28, LABEL);
  const lw = Math.min(inner - 150, [...label].reduce((a, ch) => a + ctx.measureText(ch.toUpperCase()).width + 28 * 0.14, 0) + 60);
  roundRect(ctx, pad, 96, lw, 64, 32); ctx.fillStyle = YS.gold; ctx.fill();
  ctx.textBaseline = 'middle';
  spacedText(ctx, label, pad + lw / 2, 96 + 34, 28, YS.palinic, 'center', 0.14, lw - 40);
  // title, speaker, brief
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  let y = 96 + 64 + 50;
  ctx.fillStyle = '#fff';
  ctx.font = font(800, 72, HEAD);
  for (const line of titleLines) { y += 72; ctx.fillText(line, pad, y); y += 14; }
  y += 30;
  ctx.font = font(700, 40);
  for (const line of speakerLines) { y += 48; ctx.fillText(line, pad, y); y += 8; }
  y += 24;
  ctx.font = font(400, 40);
  ctx.globalAlpha = 0.92;
  for (const line of briefLines) { y += 48; ctx.fillText(line, pad, y); y += 8; }
  ctx.globalAlpha = 1;
  const yClose = h - 96 - 116, yDirs = yClose - 28 - 116;
  pill(ctx, pad, yDirs, inner, 116, { fill: YS.gold, color: YS.palinic, label: 'Directions to the room', size: 32 });
  pill(ctx, pad, yClose, inner, 116, { stroke: '#fff', color: '#fff', label: 'Close brief', size: 32 });
  stage.briefAreas = [
    { x: pad, y: yDirs, w: inner, h: 116, name: 'directions', tap: () => openDirections(index) },
    { x: pad, y: yClose, w: inner, h: 116, name: 'closeBrief', tap: closeBrief },
  ];
  stage.briefH = h;
  refreshTexture('brief', cv);
}

// The back, seen from behind: dark purple with the slogan and a mosaic band.
function drawBackCard() {
  const cv = stage.backCanvas;
  const w = CARD_BOX.w, h = stage.cardH;
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  paintSurface(ctx, w, h, YS.palinic);
  ctx.save(); roundRect(ctx, 0, 0, w, h, 112); ctx.clip();
  const s = w / 6, ky = h - s * 2;
  const band = [['drop', YS.astro, 0], ['quarter', YS.gold, 1], ['circle', YS.orange, 0], ['half', YS.marsh, 0], ['ring', YS.gold, 0], ['leaf', YS.astro, 0],
    ['square', YS.marsh, 0], ['drop', YS.orange, 2], ['half', YS.gold, 2], ['circle', YS.astro, 0], ['quarter', YS.orange, 3], ['dot', YS.gold, 0]];
  band.forEach(([k, c, t], i) => tile(ctx, k, (i % 6) * s, ky + Math.floor(i / 6) * s, s, c, t));
  ctx.restore();
  const [l1, l2] = (content.slogan || 'Every voice is|part of the picture.').split('|');
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#fff';
  fitText(ctx, l1, 92, 300, 800, 96, w - 184, HEAD);
  ctx.fillStyle = YS.gold;
  fitText(ctx, l2 || '', 92, 420, 800, 96, w - 184, HEAD);
  spacedText(ctx, content.forumTitle, 98, 520, 32, YS.marsh, 'left', 0.16, w - 190);
  refreshTexture('back', cv);
}

function makeTexture(canvas, mipmaps = true) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.SRGBColorSpace;
  t.generateMipmaps = mipmaps;
  t.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  if (stage.maxAniso) t.anisotropy = Math.min(8, stage.maxAniso);
  return t;
}

// A canvas that changed size needs a new texture; one that only changed its pixels just a re-upload.
function refreshTexture(key, canvas) {
  const mesh = stage[`${key}Mesh`];
  const old = mesh.material.map;
  if (old && old.image === canvas && old.userData.w === canvas.width && old.userData.h === canvas.height) {
    old.needsUpdate = true;
    return;
  }
  if (old) old.dispose();
  const t = makeTexture(canvas);
  t.userData = { w: canvas.width, h: canvas.height };
  mesh.material.map = t;
  mesh.material.needsUpdate = true;
}

function plane(renderOrder) {
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, side: THREE.FrontSide, toneMapped: false }),
  );
  m.renderOrder = renderOrder;
  m.visible = false;
  return m;
}

function buildStage() {
  const mk = () => document.createElement('canvas');
  stage = { cardCanvas: mk(), briefCanvas: mk(), backCanvas: mk(), cardAreas: [], briefAreas: [], cardH: 1360, briefH: 1360 };

  stage.front = new THREE.Group();   // logo, card, brief: seen from the front
  stage.back = new THREE.Group();    // seen when you walk behind it
  stage.back.rotation.y = Math.PI;
  stage.back.position.z = -2;

  stage.cardMesh = plane(1);
  stage.briefMesh = plane(1);
  stage.logoMesh = plane(2);
  stage.backMesh = plane(1);
  stage.backLogoMesh = plane(2);
  stage.front.add(stage.cardMesh, stage.briefMesh, stage.logoMesh);
  stage.back.add(stage.backMesh, stage.backLogoMesh);

  stage.cardMesh.userData.onTap = (uv) => tapArea(stage.cardAreas, uv, CARD_BOX.w, stage.cardH);
  stage.briefMesh.userData.onTap = (uv) => tapArea(stage.briefAreas, uv, BRIEF_BOX.w, stage.briefH);
  stage.logoMesh.userData.onTap = () => { toggleAgenda(); return true; };
  stage.backLogoMesh.userData.onTap = stage.logoMesh.userData.onTap;

  placedGroup = new THREE.Group();
  placedGroup.add(stage.front, stage.back);
  placedGroup.visible = false;
}

// Called once the XR engine has made its three.js scene.
function attachStage(scene, renderer) {
  xrRenderer = renderer;
  stage.maxAniso = renderer && renderer.capabilities ? renderer.capabilities.getMaxAnisotropy() : 1;
  drawCard();
  drawBackCard();
  const logoTex = makeTexture(logo.canvas, false);
  stage.logoTex = logoTex;
  stage.logoMesh.material.map = logoTex;
  stage.backLogoMesh.material.map = logoTex;
  scene.add(placedGroup);
}

function tapArea(areas, uv, w, h) {
  const x = uv.x * w, y = (1 - uv.y) * h;
  const hit = areas.find((a) => x >= a.x && x <= a.x + a.w && y >= a.y && y <= a.y + a.h);
  if (hit) hit.tap();
  return true; // a tap on the card itself is used up even if it missed a button
}

const ease = (t) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
const mix = (a, b, t) => a + (b - a) * t;

// Puts a mesh with its top-left corner at design pixel (x, y), size w x h, scaled s around point (ox, oy).
function layout(mesh, x, y, w, h, z, s = 1, ox = x + w / 2, oy = y + h / 2) {
  const cx = ox + (x + w / 2 - ox) * s, cy = oy + (y + h / 2 - oy) * s;
  mesh.position.set(sx(cx), sy(cy), z);
  mesh.scale.set(w * s, h * s, 1);
}

// Every frame: animate opening and closing, and keep the logo picture up to date.
function updateStage() {
  const now = performance.now();
  const dt = lastFrameAt ? Math.min(100, now - lastFrameAt) : 16;
  lastFrameAt = now;
  updatePortal(dt);
  updateNav(dt);
  openT = Math.min(1, Math.max(0, openT + (agendaOpen ? 1 : -1) * (dt / OPEN_MS)));
  const briefWanted = agendaOpen && selectedSession >= 0;
  briefT = Math.min(1, Math.max(0, briefT + (briefWanted ? 1 : -1) * (dt / BRIEF_MS)));
  const e = ease(openT), b = ease(briefT);

  if (logo.takeDirty()) stage.logoTex.needsUpdate = true;
  if (!placed) return;

  // Logo: big in the middle when alone, on the card's corner when the agenda is open.
  const ls = mix(SOLO.scale, 1, e);
  const lx = LOGO_BOX.x + mix(SOLO.dx, 0, e), ly = LOGO_BOX.y + mix(SOLO.dy, 0, e);
  layout(stage.logoMesh, lx, ly, LOGO_BOX.w, LOGO_BOX.h, 4, ls);
  stage.logoMesh.visible = logo.phase !== 'hidden';
  const blx = BACK_LOGO_X + mix(-SOLO.dx, 0, e);
  layout(stage.backLogoMesh, blx, ly, LOGO_BOX.w, LOGO_BOX.h, 4, ls);
  stage.backLogoMesh.visible = stage.logoMesh.visible;

  // Card: grows out of the logo above its middle.
  const ch = stage.cardH;
  layout(stage.cardMesh, CARD_BOX.x, CARD_BOX.y, CARD_BOX.w, ch, 0, mix(0.15, 1, e), CARD_BOX.x + 0.5 * CARD_BOX.w, CARD_BOX.y + 0.02 * ch);
  stage.cardMesh.material.opacity = Math.min(1, e * 1.6);
  stage.cardMesh.visible = openT > 0.02;
  layout(stage.backMesh, BACK_CARD_X, CARD_BOX.y, CARD_BOX.w, ch, 0);
  stage.backMesh.material.opacity = e;
  stage.backMesh.visible = openT > 0.02;

  // Brief: fades in on the right, and everything slides left so card + brief stay centred.
  layout(stage.briefMesh, BRIEF_BOX.x, CARD_BOX.y, BRIEF_BOX.w, stage.briefH, 0);
  stage.briefMesh.material.opacity = b;
  stage.briefMesh.visible = briefT > 0.02;
  // With the bigger agenda, card + brief are wider than the screen: shrink them a little while the brief is open.
  const k = mix(1, BRIEF_FIT, b);
  stage.front.scale.set(k, k, 1);
  stage.front.position.x = -SLIDE_PX * b * k;
}

// ---------------------------------------------------------------- placing it

// The engine needs about a second of steady tracking before anything is pinned, or it drifts.
let normalSince = 0;
let runningSince = 0;
const TRACKING_SETTLE_MS = 1000;
const TRACKING_GIVE_UP_MS = 12000; // after this, placing is allowed anyway
let wasSteady = false; // once tracking has been steady, placing stays allowed even if it flickers
function trackingReady() {
  if (wasSteady) return true;
  const now = Date.now();
  if (tracking === 'NORMAL' && normalSince && now - normalSince >= TRACKING_SETTLE_MS) wasSteady = true;
  return wasSteady || (runningSince > 0 && now - runningSince > TRACKING_GIVE_UP_MS);
}

// Pin the stage upright, facing you, on the wall you are aiming at, sized to fit the screen.
function placeHere() {
  if (!running || !xrCamera) return;
  if (!placed && !trackingReady()) { updateChrome(); return; }
  const pos = xrCamera.position.clone();
  const forward = new THREE.Vector3();
  xrCamera.getWorldDirection(forward);
  forward.y = 0;
  if (forward.lengthSq() < 1e-4) forward.set(0, 0, -1);
  forward.normalize();

  // How far the wall is. Best: the dot is on the line where the wall meets the floor, and the floor
  // (which the engine tracks well) gives the exact distance. Then the agenda sits ON the wall and
  // does not slide against it when you move. Otherwise: real points straight ahead, or 1.5 m.
  const aim = wallDistance();
  const distance = aim.distance;

  // How wide the screen is at that distance, from the camera's field of view.
  const e0 = xrCamera.projectionMatrix.elements[0] || 3.4;
  const screenWidthM = (2 * distance) / e0;
  const metresPerPx = (FIT_WIDTH * screenWidthM) / CARD_BOX.w;

  placedGroup.position.set(pos.x + forward.x * distance, pos.y - 0.05, pos.z + forward.z * distance);
  placedGroup.rotation.set(0, Math.atan2(-forward.x, -forward.z), 0);
  placedGroup.scale.setScalar(metresPerPx);
  placedGroup.updateMatrixWorld(true);
  placedGroup.visible = true;
  placedInfo = { distance: Number(distance.toFixed(2)), how: aim.how, cardWidthM: Number((CARD_BOX.w * metresPerPx).toFixed(2)) };

  placed = true;
  agendaOpen = false;
  portalOpen = false;
  portalT = 0;
  if (portal) portal.group.visible = false;
  selectedSession = -1;
  openT = 0;
  briefT = 0;
  drawCard();
  inView = true;
  lastSeenAt = Date.now();
  logo.appear();
  updateStage();
  updateChrome();
}
let placedInfo = null;

const _aimRay = new THREE.Raycaster();
const _centre = new THREE.Vector2(0, 0);
function wallDistance() {
  const pos = xrCamera.position;
  xrCamera.updateMatrixWorld();
  xrCamera.projectionMatrixInverse.copy(xrCamera.projectionMatrix).invert();
  _aimRay.setFromCamera(_centre, xrCamera);
  const ground = floorPoint(_aimRay.ray.origin, _aimRay.ray.direction);
  if (ground) {
    const d = Math.hypot(ground.x - pos.x, ground.z - pos.z);
    if (d > 0.5 && d < 8) return { distance: d - 0.02, how: 'floor' };
  }
  try {
    const hits = window.XR8.XrController.hitTest(0.5, 0.5, ['FEATURE_POINT']) || [];
    const ahead = hits
      .map((h) => Math.hypot(h.position.x - pos.x, h.position.z - pos.z))
      .filter((d) => d > 0.6 && d < 6)
      .sort((a, b) => a - b);
    if (ahead.length) return { distance: ahead[0] - 0.03, how: 'points' };
  } catch { /* fall back to the fixed distance */ }
  return { distance: DEFAULT_DISTANCE_M, how: 'guess' };
}

// Before placing: show under the dot how far the wall is.
let lastAimLabel = 0;
function updateAimLabel() {
  const label = $('#reticle-label');
  if (!label || placed || !trackingReady() || Date.now() - lastAimLabel < 150) return;
  lastAimLabel = Date.now();
  const aim = wallDistance();
  label.textContent = aim.how === 'floor' ? `wall at ${aim.distance.toFixed(1)} m` : 'aim lower: where the wall meets the floor';
  $('#reticle').classList.toggle('locked', aim.how === 'floor');
}

// ---------------------------------------------------------------- tapping it

const raycaster = new THREE.Raycaster();
const tapPoint = new THREE.Vector2();
let pressAt = null;

function tapTargets() {
  return [stage.logoMesh, stage.backLogoMesh, stage.briefMesh, stage.cardMesh]
    .filter((m) => m.visible && (m.material.opacity > 0.5 || m === stage.logoMesh || m === stage.backLogoMesh));
}

function onStageTap(clientX, clientY) {
  if (!placed || !xrCamera || currentSheet) return false;
  tapPoint.set((clientX / window.innerWidth) * 2 - 1, -(clientY / window.innerHeight) * 2 + 1);
  xrCamera.updateMatrixWorld();
  xrCamera.projectionMatrixInverse.copy(xrCamera.projectionMatrix).invert();
  placedGroup.updateMatrixWorld(true);
  raycaster.setFromCamera(tapPoint, xrCamera);
  for (const hit of raycaster.intersectObjects(tapTargets(), false)) {
    const handler = hit.object.userData.onTap;
    if (handler && handler(hit.uv)) return true;
  }
  return false;
}

// Screen position of a part of the stage (used by the automated tests to tap it).
function screenPointOf(name) {
  let mesh = null, px = 0, py = 0;
  if (name === 'logo') {
    mesh = stage.logoMesh;
  } else {
    const inBrief = stage.briefAreas.find((a) => a.name === name);
    const inCard = stage.cardAreas.find((a) => a.name === name);
    const a = inBrief || inCard;
    if (!a) return null;
    mesh = inBrief ? stage.briefMesh : stage.cardMesh;
    const w = inBrief ? BRIEF_BOX.w : CARD_BOX.w, h = inBrief ? stage.briefH : stage.cardH;
    px = (a.x + a.w / 2) / w - 0.5;
    py = 0.5 - (a.y + a.h / 2) / h;
  }
  const v = new THREE.Vector3(px, py, 0);
  mesh.updateMatrixWorld(true);
  mesh.localToWorld(v);
  v.project(xrCamera);
  return { x: (v.x + 1) / 2 * window.innerWidth, y: (1 - v.y) / 2 * window.innerHeight, onScreen: Math.abs(v.x) < 1 && Math.abs(v.y) < 1 && v.z < 1 };
}

// ---------------------------------------------------------------- in view or not

// Replays the logo intro when you come back to it after looking away, and saves battery while it is off-screen.
// Points of the stage (design pixels) used to decide whether any part of it is on screen.
const VIEW_PX = [[615, 863], [0, 367], [1089, 367], [0, 1727], [1089, 1727], [1030, 206]];
const BRIEF_PX = [[1599, 1047], [2049, 367], [2049, 1727]];
const projected = new THREE.Vector3();
function anyPointOnScreen() {
  const pts = briefT > 0.5 ? VIEW_PX.concat(BRIEF_PX) : VIEW_PX;
  for (const [x, y] of pts) {
    projected.set(sx(x), sy(y), 0);
    stage.front.localToWorld(projected);
    projected.project(xrCamera);
    if (projected.z < 1 && Math.abs(projected.x) < 1 && Math.abs(projected.y) < 1) return true;
  }
  return false;
}

function updateInView() {
  if (!placed) return;
  const now = Date.now();
  const visible = anyPointOnScreen();
  if (visible && !inView) {
    inView = true;
    if (!agendaOpen && now - lastSeenAt > 3000) logo.appear(); else logo.wake();
    updateChrome();
  } else if (!visible && inView) {
    inView = false;
    logo.sleep();
    updateChrome();
  }
  if (visible) lastSeenAt = now;
}

function openAgenda() {
  if (portalOpen) closePortal();
  agendaOpen = true;
  updateChrome();
}

function closeAgenda() {
  agendaOpen = false;
  updateChrome();
}

function toggleAgenda() {
  if (logo.phase === 'hidden') return;
  if (agendaOpen) closeAgenda(); else openAgenda();
}

function showBrief(index) {
  selectedSession = index;
  drawCard();
  drawBrief(index);
  updateChrome();
}

function closeBrief() {
  selectedSession = -1;
  drawCard();
  updateChrome();
}

// ---------------------------------------------------------------- the portal
// "Portal" in the bottom bar: rings in the Youth Speak colours burst out of the logo and form a tunnel
// in the room, big enough to stand in. They stay pinned like the agenda, so you can walk around and
// through them. "Take photo" saves the view with a small Youth Speak frame.

const PORTAL_RINGS = 9;
const PORTAL_OPEN_MS = 1700, PORTAL_CLOSE_MS = 700;
const PORTAL_FRONT_M = 0.8;      // how far the tunnel reaches out from the wall
const PORTAL_CENTRE_M = 1.05;    // height of the tunnel's middle near you (a standing person fits inside)
const RING_PALETTE = {
  purple: '#7552CC', light: '#AD8AFF', deep: '#371A69', mid: '#FF914D',
  ink: '#371A69', lavender: '#FFC83D', white: '#ffffff',
};
// Front to back, these are the patterns. Each ring: pattern, inner hole (share of the radius), colours.
const RING_DESIGNS = [
  { kind: 'checker', hole: 0.72, a: RING_PALETTE.ink, b: RING_PALETTE.white },
  { kind: 'flower', hole: 0.66, a: RING_PALETTE.light, b: RING_PALETTE.white },
  { kind: 'text', hole: 0.8, a: RING_PALETTE.deep, b: RING_PALETTE.white },
  { kind: 'sunburst', hole: 0.62, a: RING_PALETTE.purple, b: RING_PALETTE.lavender },
  { kind: 'logos', hole: 0.7, a: RING_PALETTE.white, b: RING_PALETTE.purple },
  { kind: 'zigzag', hole: 0.68, a: RING_PALETTE.mid, b: RING_PALETTE.white },
  { kind: 'stripes', hole: 0.6, a: RING_PALETTE.ink, b: RING_PALETTE.light },
  { kind: 'dots', hole: 0.7, a: RING_PALETTE.purple, b: RING_PALETTE.white },
  { kind: 'checker', hole: 0.64, a: RING_PALETTE.deep, b: RING_PALETTE.lavender },
];

let portal = null;        // { group, rings: [{ mesh, from, to, size, spin, delay }] }
let portalOpen = false;
let portalT = 0;          // 0 = closed, 1 = fully out (animated)
let photoWanted = false;
let lastPhoto = null;     // { url, blob }

const logoStill = new Image();
logoStill.src = 'logo/logo.png';

// Paths for one wedge of an annulus.
function wedge(ctx, c, r0, r1, a0, a1) {
  ctx.beginPath();
  ctx.arc(c, c, r1, a0, a1);
  ctx.arc(c, c, r0, a1, a0, true);
  ctx.closePath();
}

function drawRingTexture(design) {
  const S = 512, c = S / 2, R = 250, r = R * design.hole;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');
  const { a, b } = design;
  const band = R - r;

  switch (design.kind) {
    case 'checker': {
      const segs = 28, rows = 2;
      for (let row = 0; row < rows; row++) {
        const r0 = r + (band * row) / rows, r1 = r + (band * (row + 1)) / rows;
        for (let s = 0; s < segs; s++) {
          ctx.fillStyle = (s + row) % 2 ? a : b;
          wedge(ctx, c, r0, r1, (s / segs) * Math.PI * 2, ((s + 1) / segs) * Math.PI * 2 + 0.002);
          ctx.fill();
        }
      }
      break;
    }
    case 'sunburst': {
      const segs = 40;
      for (let s = 0; s < segs; s++) {
        ctx.fillStyle = s % 2 ? a : b;
        wedge(ctx, c, r, R, (s / segs) * Math.PI * 2, ((s + 1) / segs) * Math.PI * 2 + 0.002);
        ctx.fill();
      }
      ctx.lineWidth = 6;
      ctx.strokeStyle = RING_PALETTE.ink;
      for (const rr of [r + 3, R - 3]) { ctx.beginPath(); ctx.arc(c, c, rr, 0, Math.PI * 2); ctx.stroke(); }
      break;
    }
    case 'stripes': {
      const n = 7;
      for (let i = n - 1; i >= 0; i--) {
        ctx.fillStyle = i % 2 ? a : b;
        ctx.beginPath();
        ctx.arc(c, c, r + (band * (i + 1)) / n, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'destination-out';
      ctx.beginPath(); ctx.arc(c, c, r, 0, Math.PI * 2); ctx.fill();
      ctx.globalCompositeOperation = 'source-over';
      break;
    }
    case 'flower': {
      const petals = 14, pr = band * 0.42;
      ctx.fillStyle = a;
      ctx.beginPath(); ctx.arc(c, c, R - pr, 0, Math.PI * 2); ctx.fill();
      for (let i = 0; i < petals; i++) {
        const ang = (i / petals) * Math.PI * 2;
        ctx.beginPath(); ctx.arc(c + Math.cos(ang) * (R - pr), c + Math.sin(ang) * (R - pr), pr, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = b;
      for (let i = 0; i < petals; i++) {
        const ang = (i / petals) * Math.PI * 2;
        ctx.beginPath(); ctx.arc(c + Math.cos(ang) * (R - pr), c + Math.sin(ang) * (R - pr), pr * 0.32, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = RING_PALETTE.deep;
      ctx.beginPath(); ctx.arc(c, c, r + band * 0.22, 0, Math.PI * 2); ctx.fill();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.beginPath(); ctx.arc(c, c, r, 0, Math.PI * 2); ctx.fill();
      ctx.globalCompositeOperation = 'source-over';
      break;
    }
    case 'zigzag': {
      ctx.fillStyle = a;
      wedge(ctx, c, r, R, 0, Math.PI * 2); ctx.fill();
      const teeth = 30, mid = r + band / 2, h = band * 0.34;
      ctx.fillStyle = b;
      ctx.beginPath();
      for (let i = 0; i <= teeth * 2; i++) {
        const ang = (i / (teeth * 2)) * Math.PI * 2;
        const rr = i % 2 ? mid + h : mid - h;
        const x = c + Math.cos(ang) * rr, y = c + Math.sin(ang) * rr;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      for (let i = teeth * 2; i >= 0; i--) {
        const ang = (i / (teeth * 2)) * Math.PI * 2 + 0.06;
        const rr = (i % 2 ? mid + h : mid - h) - band * 0.16;
        ctx.lineTo(c + Math.cos(ang) * rr, c + Math.sin(ang) * rr);
      }
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'dots': {
      ctx.fillStyle = a;
      wedge(ctx, c, r, R, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = b;
      for (const [rr, n, size, off] of [[r + band * 0.3, 22, band * 0.13, 0], [r + band * 0.72, 30, band * 0.12, 0.5]]) {
        for (let i = 0; i < n; i++) {
          const ang = ((i + off) / n) * Math.PI * 2;
          ctx.beginPath(); ctx.arc(c + Math.cos(ang) * rr, c + Math.sin(ang) * rr, size, 0, Math.PI * 2); ctx.fill();
        }
      }
      break;
    }
    case 'text': {
      ctx.fillStyle = a;
      wedge(ctx, c, r, R, 0, Math.PI * 2); ctx.fill();
      const words = `${content.forumTitle}  •  `.repeat(3);
      const size = band * 0.62;
      ctx.font = font(900, size);
      ctx.fillStyle = b;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const rr = r + band / 2;
      const total = ctx.measureText(words).width;
      const fit = (Math.PI * 2 * rr) / total; // squeeze or stretch the letters to go exactly once around
      let ang = -Math.PI / 2;
      for (const ch of words) {
        const w = ctx.measureText(ch).width * fit;
        ang += w / rr / 2;
        ctx.save();
        ctx.translate(c + Math.cos(ang) * rr, c + Math.sin(ang) * rr);
        ctx.rotate(ang + Math.PI / 2);
        ctx.fillText(ch, 0, 0);
        ctx.restore();
        ang += w / rr / 2;
      }
      break;
    }
    case 'logos': {
      ctx.fillStyle = a;
      wedge(ctx, c, r, R, 0, Math.PI * 2); ctx.fill();
      ctx.lineWidth = 5;
      ctx.strokeStyle = b;
      for (const rr of [r + 4, R - 4]) { ctx.beginPath(); ctx.arc(c, c, rr, 0, Math.PI * 2); ctx.stroke(); }
      const n = 11, h = band * 0.78, w = h * (LOGO_W / LOGO_H);
      for (let i = 0; i < n; i++) {
        const ang = (i / n) * Math.PI * 2;
        ctx.save();
        ctx.translate(c + Math.cos(ang) * (r + band / 2), c + Math.sin(ang) * (r + band / 2));
        ctx.rotate(ang + Math.PI / 2);
        if (logoStill.complete && logoStill.naturalWidth) ctx.drawImage(logoStill, -w / 2, -h / 2, w, h);
        else { ctx.fillStyle = b; ctx.beginPath(); ctx.arc(0, 0, h / 3, 0, Math.PI * 2); ctx.fill(); }
        ctx.restore();
      }
      break;
    }
    default: break;
  }
  return cv;
}

async function buildPortal(scene) {
  try { await logoStill.decode(); } catch { /* the logo ring falls back to dots */ }
  const group = new THREE.Group(); // the rings live directly in the room
  group.visible = false;
  const rings = RING_DESIGNS.slice(0, PORTAL_RINGS).map((design, i) => {
    const tex = makeTexture(drawRingTexture(design));
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }),
    );
    mesh.renderOrder = 3;
    group.add(mesh);
    return { mesh, index: i, hole: design.hole, spin: (i % 2 ? -1 : 1) * (0.25 + ((i * 37) % 10) / 16), angle: i * 0.7 };
  });

  // An invisible stand-in for the person's body. It hides the parts of the rings that pass behind them,
  // so the rings look like they go around the person.
  const body = new THREE.Mesh(
    new THREE.CapsuleGeometry(PERSON_RADIUS_M, 1, 6, 16),
    new THREE.MeshBasicMaterial({ colorWrite: false }),
  );
  body.renderOrder = -1;
  body.visible = false;

  scene.add(group, body);
  portal = { group, rings, body, wall: new THREE.Object3D(), logoHeight: 1.45 };
}

// The tunnel's shape: from the logo on the wall (small, high) out to you (big, at the height of a person).
// Positions are in the wall's own frame: x along the wall, y = height above the floor, z = out from the wall.
function ringTarget(i, n, logoHeight) {
  const t = n === 1 ? 1 : i / (n - 1);              // 0 = at the wall, 1 = nearest to you
  const front = n - 1 - i;                          // RING_DESIGNS is listed front first
  return {
    z: 0.08 + t * (PORTAL_FRONT_M - 0.08),
    y: mix(logoHeight, PORTAL_CENTRE_M, Math.pow(t, 0.8)),
    x: Math.sin(front * 1.9) * 0.14 * t,
    tiltX: Math.sin(front * 2.3 + 1) * 0.32,   // rings lean a little in different directions,
    tiltY: Math.cos(front * 1.7) * 0.42,       // like the loose stack in the reference video
    size: mix(0.55, 1.95, t),
  };
}

function openPortal() {
  if (!placed || !portal) return;
  if (agendaOpen) closeAgenda();
  selectedSession = -1;
  // The tunnel starts at the logo and points out of the wall, towards where you placed it from.
  portal.wall.position.set(placedGroup.position.x, 0, placedGroup.position.z);
  portal.wall.rotation.set(0, placedGroup.rotation.y, 0);
  portal.wall.updateMatrixWorld(true);
  portal.logoHeight = placedGroup.position.y;
  portal.group.visible = true;
  portalOpen = true;
  startPersonFinder();
  updateChrome();
}

function closePortal() {
  portalOpen = false;
  stopPersonFinder();
  updateChrome();
}

function togglePortal() {
  if (portalOpen) closePortal(); else openPortal();
}

const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _e = new THREE.Euler();
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3();
const AXIS_X = new THREE.Vector3(1, 0, 0), AXIS_Y = new THREE.Vector3(0, 1, 0), AXIS_Z = new THREE.Vector3(0, 0, 1);

// Where each ring sits in the tunnel (world position + rotation).
function tunnelPose(ring, e, out) {
  const n = portal.rings.length;
  const order = n - 1 - ring.index;
  const goal = ringTarget(order, n, portal.logoHeight);
  const sway = Math.sin(performance.now() / 900 + ring.index) * 0.06;
  _v.set(goal.x * e, mix(portal.logoHeight, goal.y, e), mix(0.03, goal.z, e));
  out.pos.copy(portal.wall.localToWorld(_v));
  _e.set((goal.tiltX + sway) * e, (goal.tiltY - sway) * e, ring.angle);
  out.quat.copy(portal.wall.quaternion).multiply(_q.setFromEuler(_e));
  out.size = goal.size;
}

// Where each ring sits around the person: hoops at different heights that tilt, wobble and circle around them.
function orbitPose(ring, now, out) {
  const n = portal.rings.length;
  const k = ring.index;
  const h = person.height;
  const t = now / 1000;
  const base = 0.2 + (k / (n - 1)) * (h - 0.15);
  const y = Math.min(h + 0.15, Math.max(0.08, base + Math.sin(t * 1.1 + k * 0.8) * 0.16));
  out.pos.set(person.pos.x, y, person.pos.z);
  // Hoop size: the hole must be wider than the body.
  const outer = Math.max(0.95, (PERSON_RADIUS_M + 0.12) * 2 / ring.hole) + (k % 3) * 0.12;
  out.size = outer;
  const precess = t * (0.5 + (k % 4) * 0.12) * (k % 2 ? -1 : 1) + k * 1.3;
  const tilt = 0.28 + 0.14 * Math.sin(t * 0.8 + k);
  out.quat.setFromAxisAngle(AXIS_Y, precess)
    .multiply(_q.setFromAxisAngle(AXIS_X, tilt))
    .multiply(_q2.setFromAxisAngle(AXIS_X, -Math.PI / 2))
    .multiply(_q.setFromAxisAngle(AXIS_Z, ring.angle));
}

const poseA = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), size: 1 };
const poseB = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), size: 1 };

function updatePortal(dt) {
  if (!portal) return;
  const now = performance.now();
  portalT = Math.min(1, Math.max(0, portalT + (portalOpen ? dt / PORTAL_OPEN_MS : -dt / PORTAL_CLOSE_MS)));
  updatePerson(dt, now);
  const wantOrbit = portalOpen && person.found;
  orbitT = Math.min(1, Math.max(0, orbitT + (wantOrbit ? dt / ORBIT_IN_MS : -dt / ORBIT_OUT_MS)));

  portal.body.visible = portalT > 0 && orbitT > 0.3 && person.found;
  if (portal.body.visible) {
    portal.body.position.set(person.pos.x, person.height / 2, person.pos.z);
    portal.body.scale.set(1, person.height / (1 + 2 * PERSON_RADIUS_M), 1);
  }

  if (portalT === 0) {
    portal.group.visible = false;
    return;
  }
  portal.group.visible = true;
  const n = portal.rings.length;
  for (const ring of portal.rings) {
    // Rings are listed front first; the ones nearest the wall come out first.
    const order = n - 1 - ring.index;
    const delay = (order / n) * 0.45;
    const local = Math.min(1, Math.max(0, (portalT - delay) / (1 - delay)));
    const e = portalOpen ? easeOutBack(local) : ease(local);
    ring.angle += (ring.spin * dt) / 1000 * (1 + (1 - local) * 6 + orbitT * 1.5); // spin faster while flying and swirling

    tunnelPose(ring, e, poseA);
    let pos = poseA.pos, quat = poseA.quat, size = poseA.size;
    if (orbitT > 0) {
      orbitPose(ring, now, poseB);
      // Each ring leaves at a slightly different moment, and flies in an arc.
      const stagger = (ring.index / n) * 0.35;
      const f = ease(Math.min(1, Math.max(0, (orbitT - stagger) / (1 - stagger))));
      pos = _v2.copy(poseA.pos).lerp(poseB.pos, f);
      pos.y += Math.sin(Math.PI * f) * 0.35;
      quat = _q2.copy(poseA.quat).slerp(poseB.quat, f);
      size = mix(poseA.size, poseB.size, f);
    }
    ring.mesh.position.copy(pos);
    ring.mesh.quaternion.copy(quat);
    const s = Math.max(0.001, size * mix(0.12, 1, Math.max(e, orbitT)));
    ring.mesh.scale.set(s, s, 1);
    ring.mesh.material.opacity = Math.min(1, local * 3);
    ring.mesh.visible = local > 0;
  }
}

function easeOutBack(t) {
  const k = 1.4;
  const u = t - 1;
  return 1 + (k + 1) * u * u * u + k * u * u;
}

// ---------------------------------------------------------------- finding a person for the portal
// While the portal is open, a few times a second the camera picture goes to a body-point model
// (MoveNet, person-worker.js). When it sees a person, the rings fly over and swirl around them,
// and follow them as they move. Where the person stands is worked out from their feet on the floor
// (or, if the feet are out of the picture, from how wide their shoulders look).

const PERSON_RADIUS_M = 0.19;      // the body stand-in that hides ring parts behind the person
const PERSON_EVERY_MS = 110;
const PERSON_LOST_MS = 1500;       // rings go back to the wall after this long without seeing anyone
const ORBIT_IN_MS = 1300, ORBIT_OUT_MS = 1100;
const SHOULDER_WIDTH_M = 0.38;
const KP = { nose: 0, lShoulder: 5, rShoulder: 6, lHip: 11, rHip: 12, lAnkle: 15, rAnkle: 16 };

const person = {
  found: false, lastSeen: 0, pos: new THREE.Vector3(), target: new THREE.Vector3(),
  height: 1.7, targetHeight: 1.7, score: 0, ms: 0, how: '', screen: null,
};
let orbitT = 0;
let personWorker = null;
let personState = 'none'; // none | loading | ready | error
let personFinding = false;
let personBusy = false;
let personBusySince = 0;
let personLastGrab = 0;
let personScratch = null;
let personRequest = null;   // camera + picture layout at the moment the picture was taken
let personRequestId = 0;

function startPersonFinder() {
  personFinding = true;
  if (personState === 'none' || personState === 'error') loadPersonFinder();
}

function stopPersonFinder() {
  personFinding = false;
  person.found = false;
}

function loadPersonFinder() {
  if (personWorker) personWorker.terminate();
  personState = 'loading';
  try {
    personWorker = new Worker('person-worker.js?v=30');
  } catch (e) {
    console.warn('Person finder:', e);
    personState = 'error';
    return;
  }
  personWorker.onmessage = (e) => {
    const msg = e.data;
    if (msg.type === 'ready') { personState = 'ready'; updateChrome(); }
    else if (msg.type === 'error') {
      console.warn('Person finder:', msg.message);
      personBusy = false;
      if (msg.during !== 'detect') { personState = 'error'; updateChrome(); }
    } else if (msg.type === 'pose') {
      personBusy = false;
      handlePose(msg);
    }
  };
  personWorker.onerror = (e) => { console.warn('Person worker error:', e.message); personState = 'error'; updateChrome(); };
  personWorker.postMessage({ type: 'load', base: new URL('person-model/', location.href).href, wasmBase: new URL('lib/tf/', location.href).href, extras: true });
}

// The whole camera picture as shown on screen, fitted into a 384 x 384 square (the finder shrinks it for the body
// and cuts the hand and the face out of it at full detail).
function grabPersonFrame() {
  const now = Date.now();
  if (personBusy && now - personBusySince > 3000) personBusy = false;
  if (!personFinding || personState !== 'ready' || personBusy || now - personLastGrab < PERSON_EVERY_MS) return;
  if (scanning || nav.active || currentSheet || rewardOpen || document.hidden) return; // pause during the hunt, directions or a panel
  const v = cameraVideo;
  if (!v || v.readyState < 2 || !v.videoWidth || !xrCamera) return;
  personLastGrab = now;
  const W = window.innerWidth, H = window.innerHeight, vw = v.videoWidth, vh = v.videoHeight;
  const scale = Math.max(W / vw, H / vh);
  const sw = W / scale, sh = H / scale;           // the part of the video that is on screen
  const S = 384, fit = S / Math.max(sw, sh);
  const dw = sw * fit, dh = sh * fit, ox = (S - dw) / 2, oy = (S - dh) / 2;
  if (!personScratch) { personScratch = document.createElement('canvas'); personScratch.width = personScratch.height = S; }
  const ctx = personScratch.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, S, S);
  ctx.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, ox, oy, dw, dh);
  const pixels = ctx.getImageData(0, 0, S, S).data.buffer;
  xrCamera.updateMatrixWorld();
  personRequest = {
    id: ++personRequestId, ox, oy, dw, dh, S,
    world: xrCamera.matrixWorld.clone(),
    projInv: xrCamera.projectionMatrix.clone().invert(),
    camPos: new THREE.Vector3().setFromMatrixPosition(xrCamera.matrixWorld),
  };
  personBusy = true;
  personBusySince = now;
  personWorker.postMessage({ type: 'detect', pixels, size: S, id: personRequest.id, wantHand: true, wantFace: true }, [pixels]);
}

// A body point (model coordinates) -> a ray from the camera into the room, as the camera was when the picture was taken.
function pointRay(req, points, index) {
  const y = points[index * 3] * req.S, x = points[index * 3 + 1] * req.S;
  const nx = ((x - req.ox) / req.dw) * 2 - 1, ny = -(((y - req.oy) / req.dh) * 2 - 1);
  const p = new THREE.Vector3(nx, ny, 0.5).applyMatrix4(req.projInv).applyMatrix4(req.world);
  return { dir: p.sub(req.camPos).normalize(), score: points[index * 3 + 2], sx: (nx + 1) / 2, sy: (1 - ny) / 2 };
}

function floorPoint(origin, dir, floorY = 0) {
  if (dir.y > -0.02) return null;
  const t = (floorY - origin.y) / dir.y;
  return t > 0 ? origin.clone().addScaledVector(dir, t) : null;
}

function handlePose(msg) {
  const { points, id, ms } = msg;
  const req = personRequest;
  if (!req || req.id !== id || !personFinding) return;
  person.ms = ms;
  handleMegaphone(req, msg);
  const r = (k) => pointRay(req, points, k);
  const ls = r(KP.lShoulder), rs = r(KP.rShoulder), lh = r(KP.lHip), rh = r(KP.rHip);
  const torso = (ls.score + rs.score + lh.score + rh.score) / 4;
  person.score = torso;
  window.__lastPose = { torso: Number(torso.toFixed(2)), ms };
  if (torso < 0.3 || ls.score < 0.25 || rs.score < 0.25) return; // no clear person in view

  // For the line around the person: all body points in screen pixels.
  const screen = [];
  for (let k = 0; k < 17; k++) {
    const q = r(k);
    screen.push({ x: q.sx * window.innerWidth, y: q.sy * window.innerHeight, s: q.score });
  }
  setBodyPoints(screen);
  const wasFound = person.found;

  const cam = req.camPos;
  const la = r(KP.lAnkle), ra = r(KP.rAnkle), nose = r(KP.nose);
  const feet = [la, ra].filter((a) => a.score > 0.3);
  let ground = null;
  if (feet.length) {
    const dir = feet.reduce((acc, a) => acc.add(a.dir), new THREE.Vector3()).normalize();
    ground = floorPoint(cam, dir);
    if (ground && Math.hypot(ground.x - cam.x, ground.z - cam.z) > 12) ground = null;
  }
  let how = 'feet';
  if (!ground) {
    // Feet not visible: judge the distance by how wide the shoulders look.
    how = 'shoulders';
    const angle = ls.dir.angleTo(rs.dir);
    const dist = Math.min(8, Math.max(0.6, SHOULDER_WIDTH_M / Math.max(angle, 0.01)));
    const mid = ls.dir.clone().add(rs.dir).normalize();
    const p = cam.clone().addScaledVector(mid, dist);
    ground = new THREE.Vector3(p.x, 0, p.z);
  }
  // Height: where the nose ray passes above the spot the person stands on.
  let height = 1.7;
  if (how === 'feet' && nose.score > 0.3) {
    const horiz = Math.hypot(ground.x - cam.x, ground.z - cam.z);
    const dh = Math.hypot(nose.dir.x, nose.dir.z);
    if (dh > 0.05) height = Math.min(2.1, Math.max(1.0, cam.y + nose.dir.y * (horiz / dh) + 0.12));
  }

  person.target.set(ground.x, 0, ground.z);
  person.targetHeight = height;
  if (!person.found) { person.pos.copy(person.target); person.height = height; }
  person.found = true;
  person.lastSeen = performance.now();
  person.how = how;
  person.screen = { x: Number(((ls.sx + rs.sx) / 2).toFixed(2)), y: Number(((ls.sy + lh.sy) / 2).toFixed(2)) };
  if (!wasFound) updateChrome();
}

function updatePerson(dt, now) {
  if (person.found && now - person.lastSeen > PERSON_LOST_MS) { person.found = false; updateChrome(); }
  if (!person.found) return;
  const f = 1 - Math.exp(-dt / 180); // glide towards the newest position, so the rings move smoothly
  person.pos.lerp(person.target, f);
  person.height += (person.targetHeight - person.height) * f;
}

// ---------------------------------------------------------------- taking a photo

function takePhoto() {
  if (!running) return;
  photoWanted = true; // the picture is copied right after the next frame is drawn (see onRender)
}

function capturePhoto() {
  photoWanted = false;
  const src = $('#xr');
  const w = src.width, h = src.height;
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const ctx = out.getContext('2d');
  try { ctx.drawImage(src, 0, 0, w, h); } catch (e) { console.warn('Photo:', e); return; }

  // A small Youth Speak frame along the bottom.
  const u = w / 390;
  const barH = 64 * u;
  const g = ctx.createLinearGradient(0, h - barH * 1.8, 0, h);
  g.addColorStop(0, 'rgba(43, 26, 102, 0)');
  g.addColorStop(1, 'rgba(43, 26, 102, 0.75)');
  ctx.fillStyle = g;
  ctx.fillRect(0, h - barH * 1.8, w, barH * 1.8);
  const lh = 46 * u, lw = lh * (LOGO_W / LOGO_H);
  if (logoStill.complete && logoStill.naturalWidth) ctx.drawImage(logoStill, 16 * u, h - barH + (barH - lh) / 2 - 6 * u, lw, lh);
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = font(900, 22 * u);
  ctx.fillText(content.forumTitle, 16 * u + lw + 10 * u, h - barH / 2 - 6 * u);

  const url = out.toDataURL('image/jpeg', 0.9);
  out.toBlob((blob) => {
    lastPhoto = { url, blob };
    showPhoto();
  }, 'image/jpeg', 0.9);
}

function showPhoto() {
  if (!lastPhoto) return;
  const file = lastPhoto.blob ? new File([lastPhoto.blob], 'youth-speak-portal.jpg', { type: 'image/jpeg' }) : null;
  const canShare = file && navigator.canShare && navigator.canShare({ files: [file] });
  openSheet('photo', null,
    el('h2', {}, 'Your portal photo'),
    el('img', { class: 'photo', src: lastPhoto.url, alt: 'Photo of the Youth Speak portal' }),
    canShare
      ? el('button', { class: 'btn primary', onclick: () => navigator.share({ files: [file], title: content.forumTitle }).catch(() => {}) }, 'Share or save')
      : el('a', { class: 'btn primary link-btn', href: lastPhoto.url, download: 'youth-speak-portal.jpg' }, 'Download'),
    el('p', { class: 'muted' }, 'You can also press and hold the photo to save it.'),
    el('button', { class: 'btn', onclick: closeSheet }, 'Back to the portal'),
  );
}

// ---------------------------------------------------------------- the line around a person
// As soon as the camera is on, the person finder (person-worker.js, MoveNet) looks for a person a few
// times a second. When it sees one, a patterned Youth Speak line winds around them: a spiral round the
// head, out along each arm and back, down the body, and in figure-eights between the legs. Where the
// line goes behind the body it is hidden by a simple body shape, so it looks like it wraps around them.
// It is drawn on a see-through layer over the camera picture (#fx), in screen pixels.

const LINE_LOOP_S = 9;           // seconds for the head of the line to go once around the whole route
const LINE_LENGTH = 0.42;        // how much of the route the line covers at a time (0..1)
const LINE_SAMPLES = 260;
const LINE_COLOURS = { edge: '#371A69', body: '#7552CC', stripe: '#FFC83D' }; // Palinic, Astro, Zlatna
const KP_SMOOTH_MS = 70;         // smoothing of the body points (higher = calmer but slower to follow)

const body2d = {
  points: Array.from({ length: 17 }, () => ({ x: 0, y: 0, s: 0, tx: 0, ty: 0, ts: 0 })),
  presence: 0,     // 0..1, fades in when someone is found and out when they are lost
  seenAt: 0,
  route: null,     // the sections of the route, rebuilt every frame from the body points
  length: 0,
};
let fxCanvas = null, fxCtx = null, fxBack = null, fxBackCtx = null, fxDpr = 1;

function sizeFx() {
  fxCanvas = fxCanvas || $('#fx');
  if (!fxCanvas) return;
  fxDpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(window.innerWidth * fxDpr), h = Math.round(window.innerHeight * fxDpr);
  if (fxCanvas.width !== w || fxCanvas.height !== h) { fxCanvas.width = w; fxCanvas.height = h; }
  fxCtx = fxCanvas.getContext('2d');
  if (!fxBack) fxBack = document.createElement('canvas');
  if (fxBack.width !== w || fxBack.height !== h) { fxBack.width = w; fxBack.height = h; }
  fxBackCtx = fxBack.getContext('2d');
}

// New body points from the person finder, already in screen pixels.
function setBodyPoints(screenPoints) {
  for (let i = 0; i < 17; i++) {
    const p = body2d.points[i], q = screenPoints[i];
    p.tx = q.x; p.ty = q.y; p.ts = q.s;
    if (body2d.presence < 0.05 || p.s < 0.1) { p.x = q.x; p.y = q.y; } // jump, don't glide in from far away
  }
  body2d.seenAt = performance.now();
}

function smoothBodyPoints(dt) {
  const f = 1 - Math.exp(-dt / KP_SMOOTH_MS);
  for (const p of body2d.points) {
    p.x += (p.tx - p.x) * f;
    p.y += (p.ty - p.y) * f;
    p.s += (p.ts - p.s) * f;
  }
}

const ok = (p, min = 0.3) => p && p.s >= min;
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, s: Math.min(a.s, b.s) });
const dist2d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// The route around the body, as a list of sections. Each section runs from point A to point B and winds
// around that line: 'helix' = a spiral round a limb, 'eight' = figure-eights round both legs.
// A section's turns are whole or half numbers, so every section starts and ends exactly on its line:
// the sections join up into one continuous loop.
function buildRoute() {
  const P = body2d.points;
  const [nose, lEye, rEye, lEar, rEar, lS, rS, lE, rE, lW, rW, lH, rH, lK, rK, lA, rA] = P;
  if (!ok(lS) || !ok(rS)) return null;
  const sw = Math.max(20, dist2d(lS, rS));               // shoulder width in pixels: the size of everything
  const neck = mid(lS, rS);
  const route = [];
  const helix = (A, B, r, turns) => route.push({ kind: 'helix', A, B, r, turns });

  // Head: up from the neck in a spiral and back down.
  const headPts = [nose, lEye, rEye, lEar, rEar].filter((p) => ok(p, 0.25));
  if (headPts.length) {
    const hx = headPts.reduce((a, p) => a + p.x, 0) / headPts.length;
    const hy = headPts.reduce((a, p) => a + p.y, 0) / headPts.length;
    const headTop = { x: hx + (hx - neck.x) * 0.55, y: hy + (hy - neck.y) * 0.55 };
    helix(neck, headTop, sw * 0.5, 1);
    helix(headTop, neck, sw * 0.58, 1);
  }
  // Arms: out along each arm, round the hand and back.
  for (const [S, E, W] of [[rS, rE, rW], [lS, lE, lW]]) {
    helix(neck, S, sw * 0.18, 0.5);
    if (ok(E)) {
      helix(S, E, sw * 0.34, 1);
      if (ok(W)) { helix(E, W, sw * 0.3, 1); helix(W, E, sw * 0.4, 1); }
      helix(E, S, sw * 0.44, 1);
    }
    helix(S, neck, sw * 0.18, 0.5);
  }
  // Body and legs.
  if (ok(lH) && ok(rH)) {
    const hips = mid(lH, rH);
    helix(neck, hips, sw * 0.78, 1.5);
    const knees = ok(lK) && ok(rK) ? mid(lK, rK) : null;
    const ankles = ok(lA, 0.25) && ok(rA, 0.25) ? mid(lA, rA) : null;
    const feet = ankles || knees;
    if (feet) {
      const spreadTop = dist2d(lH, rH) / 2, spreadEnd = ankles ? dist2d(lA, rA) / 2 : dist2d(lK, rK) / 2;
      const legR = sw * 0.16;
      route.push({ kind: 'eight', A: hips, B: feet, a0: spreadTop + legR * 1.6, a1: spreadEnd + legR * 1.6, turns: 2 });
      route.push({ kind: 'eight', A: feet, B: hips, a0: spreadEnd + legR * 2.1, a1: spreadTop + legR * 2.1, turns: 1.5, flip: true });
    }
    helix(hips, neck, sw * 0.9, 1);
  }
  // Each section's length, to move along the route at an even speed.
  let total = 0;
  for (const sec of route) {
    let len = 0, prev = sectionPoint(sec, 0);
    for (let i = 1; i <= 24; i++) { const p = sectionPoint(sec, i / 24); len += Math.hypot(p.x - prev.x, p.y - prev.y); prev = p; }
    sec.len = Math.max(1, len);
    sec.start = total;
    total += sec.len;
  }
  body2d.length = total;
  return { route, sw };
}

// A point on a section (s = 0..1): position on screen + depth (> 0 in front of the body, < 0 behind it).
function sectionPoint(sec, s) {
  const dx = sec.B.x - sec.A.x, dy = sec.B.y - sec.A.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len, ny = dx / len;                   // across the line
  const x0 = sec.A.x + dx * s, y0 = sec.A.y + dy * s;
  const phi = Math.PI * 2 * sec.turns * s;
  if (sec.kind === 'eight') {
    // Figure-eights round both legs: across one leg in front, back behind it, through the gap, round the other.
    const a = mix(sec.a0, sec.a1, s);
    const side = Math.sin(phi) * (sec.flip ? -1 : 1);
    return { x: x0 + nx * a * side, y: y0 + ny * a * side, d: Math.sin(phi) * Math.cos(phi) * (sec.flip ? -1 : 1) };
  }
  const o = Math.sin(phi);
  return { x: x0 + nx * sec.r * o, y: y0 + ny * sec.r * o, d: Math.cos(phi) };
}

function routePoint(route, u) {
  const L = body2d.length;
  let at = ((u % 1) + 1) % 1 * L;
  for (const sec of route) {
    if (at <= sec.start + sec.len) return sectionPoint(sec, (at - sec.start) / sec.len);
  }
  const last = route.at(-1);
  return sectionPoint(last, 1);
}

// A simple body shape (head, chest, arms, legs) used to hide the parts of the line that pass behind the person.
function paintBodyShape(ctx, sw) {
  const P = body2d.points;
  const [nose, , , lEar, rEar, lS, rS, lE, rE, lW, rW, lH, rH, lK, rK, lA, rA] = P;
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#000';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const limb = (pts, w) => {
    const good = pts.filter((p) => ok(p, 0.25));
    if (good.length < 2) return;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(good[0].x, good[0].y);
    for (const p of good.slice(1)) ctx.lineTo(p.x, p.y);
    ctx.stroke();
  };
  if (ok(nose, 0.25)) {
    const r = Math.max(sw * 0.24, ok(lEar, 0.25) && ok(rEar, 0.25) ? dist2d(lEar, rEar) * 0.62 : 0);
    ctx.beginPath(); ctx.arc(nose.x, nose.y - r * 0.15, r, 0, Math.PI * 2); ctx.fill();
    limb([nose, mid(lS, rS)], sw * 0.3); // neck
  }
  if (ok(lH, 0.25) && ok(rH, 0.25)) {
    ctx.beginPath();
    ctx.moveTo(lS.x, lS.y); ctx.lineTo(rS.x, rS.y); ctx.lineTo(rH.x, rH.y); ctx.lineTo(lH.x, lH.y);
    ctx.closePath(); ctx.fill();
    ctx.lineWidth = sw * 0.22; ctx.stroke();
  } else {
    limb([lS, rS], sw * 0.35);
  }
  limb([rS, rE, rW], sw * 0.22);
  limb([lS, lE, lW], sw * 0.22);
  limb([rH, rK, rA], sw * 0.3);
  limb([lH, lK, lA], sw * 0.3);
}

// One stretch of the patterned line: dark edge, purple band, white stripes that run along it.
const CHUNK = 5; // points per stroke: the width steps down along the line in small pieces
function strokeLine(ctx, pts, widths, flow) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (let pass = 0; pass < 3; pass++) {
    let travelled = 0;
    for (let i = 0; i < pts.length - 1; i += CHUNK) {
      const end = Math.min(pts.length - 1, i + CHUNK);
      const w = widths[end];
      let seg = 0;
      ctx.beginPath();
      ctx.moveTo(pts[i].x, pts[i].y);
      for (let j = i + 1; j <= end; j++) { ctx.lineTo(pts[j].x, pts[j].y); seg += Math.hypot(pts[j].x - pts[j - 1].x, pts[j].y - pts[j - 1].y); }
      if (pass === 0) { ctx.setLineDash([]); ctx.strokeStyle = LINE_COLOURS.edge; ctx.lineWidth = w + Math.max(3, w * 0.35); }
      else if (pass === 1) { ctx.setLineDash([]); ctx.strokeStyle = LINE_COLOURS.body; ctx.lineWidth = w; }
      else {
        const dash = Math.max(4, w * 0.9);
        ctx.setLineDash([dash, dash]);
        ctx.lineDashOffset = travelled + flow;
        ctx.strokeStyle = LINE_COLOURS.stripe;
        ctx.lineWidth = w * 0.5;
        ctx.lineCap = 'butt';
      }
      ctx.stroke();
      travelled += seg;
    }
    ctx.lineCap = 'round';
  }
  ctx.setLineDash([]);
}

let lineDrawnAt = 0;
function drawBodyLine() {
  if (!fxCtx) sizeFx();
  if (!fxCtx) return;
  const now = performance.now();
  const dt = lineDrawnAt ? Math.min(100, now - lineDrawnAt) : 16;
  lineDrawnAt = now;
  const seen = now - body2d.seenAt < PERSON_LOST_MS && !currentSheet && !scanning && !rewardOpen;
  body2d.presence = Math.min(1, Math.max(0, body2d.presence + (seen ? dt / 350 : -dt / 450)));
  smoothBodyPoints(dt);

  const ctx = fxCtx;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
  if (body2d.presence <= 0) { body2d.route = null; return; }
  const built = buildRoute();
  body2d.route = built;
  if (!built || !built.route.length) return;
  const { route, sw } = built;

  // The stretch of the route the line covers right now, sampled from its tail to its head.
  const head = (now / 1000 / LINE_LOOP_S) % 1;
  const width = Math.min(36, Math.max(8, sw * 0.15));
  const front = [], back = [];
  let run = null, runFront = null;
  for (let i = 0; i <= LINE_SAMPLES; i++) {
    const t = i / LINE_SAMPLES;
    const p = routePoint(route, head - LINE_LENGTH * (1 - t));
    const isFront = p.d >= 0;
    // Thin tail, full width at the head; a little wider where it passes in front, narrower behind.
    const w = width * (0.25 + 0.75 * Math.pow(t, 0.7)) * (0.8 + 0.25 * p.d);
    if (isFront !== runFront) {
      if (run) run.pts.push(p), run.widths.push(w); // close the gap between front and back pieces
      run = { pts: [], widths: [] };
      (isFront ? front : back).push(run);
      runFront = isFront;
    }
    run.pts.push(p);
    run.widths.push(w);
  }

  const flow = -(now / 1000) * width * 6; // stripes run towards the head of the line
  ctx.setTransform(fxDpr, 0, 0, fxDpr, 0, 0);
  ctx.globalAlpha = body2d.presence;

  // Behind the body: drawn on a separate layer, then the body shape is cut out of it.
  const bctx = fxBackCtx;
  bctx.setTransform(1, 0, 0, 1, 0, 0);
  bctx.clearRect(0, 0, fxBack.width, fxBack.height);
  bctx.setTransform(fxDpr, 0, 0, fxDpr, 0, 0);
  for (const r of back) strokeLine(bctx, r.pts, r.widths, flow);
  bctx.globalCompositeOperation = 'destination-out';
  paintBodyShape(bctx, sw);
  bctx.globalCompositeOperation = 'source-over';
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = body2d.presence * 0.9;
  ctx.drawImage(fxBack, 0, 0);

  // In front of the body.
  ctx.setTransform(fxDpr, 0, 0, fxDpr, 0, 0);
  ctx.globalAlpha = body2d.presence;
  for (const r of front) strokeLine(ctx, r.pts, r.widths, flow);
  ctx.globalAlpha = 1;
}

// ---------------------------------------------------------------- animated logo
// Phone browsers cannot play a video with a see-through background, so each logo video stores two
// black-and-white shapes side by side: left = where the purple goes, right = where the white megaphone goes.
// Every frame is rebuilt on a canvas from those two shapes, which gives a transparent animation
// on iPhone and Android alike.

const LOGO_W = 460, LOGO_H = 550;
const LOGO_RGB = [117, 82, 204]; // Astro Purple #7552CC

function createLogo() {
  const canvas = el('canvas', { width: LOGO_W, height: LOGO_H });
  const ctx = canvas.getContext('2d');
  const scratch = document.createElement('canvas');
  scratch.width = LOGO_W * 2;
  scratch.height = LOGO_H;
  const sctx = scratch.getContext('2d', { willReadFrequently: true });
  const out = ctx.createImageData(LOGO_W, LOGO_H);
  const level = (v) => (v < 12 ? 0 : v > 243 ? 255 : v); // cleans up video compression noise

  const ext = document.createElement('video').canPlayType('video/mp4; codecs="avc1.4D401F"') ? 'mp4' : 'webm';
  const makeVideo = (name, loops) => {
    const v = document.createElement('video');
    v.muted = true;
    v.defaultMuted = true;
    v.playsInline = true;
    v.setAttribute('muted', '');
    v.setAttribute('playsinline', '');
    v.preload = 'auto';
    v.loop = loops;
    v.src = `logo/${name}.${ext}`;
    return v;
  };
  const intro = makeVideo('intro', false); // plays once when the wall is recognised
  const loop = makeVideo('loop', true);    // then this one repeats
  const still = new Image();               // fallback if the phone refuses to play the videos
  still.src = 'logo/logo.png';

  let phase = 'hidden'; // hidden | intro | loop | still
  let dirty = false;    // the picture changed since the 3D view last copied it
  let lastTime = -1;
  let drewFrame = false;
  let watchdog = 0;

  const isActive = (v) => (phase === 'intro' && v === intro) || (phase === 'loop' && v === loop);

  function showStill() {
    if (phase === 'hidden') return;
    phase = 'still';
    intro.pause();
    loop.pause();
    const paint = () => { ctx.clearRect(0, 0, LOGO_W, LOGO_H); ctx.drawImage(still, 0, 0, LOGO_W, LOGO_H); dirty = true; };
    if (still.complete && still.naturalWidth) paint(); else still.onload = paint;
  }

  function startLoop() {
    phase = 'loop';
    lastTime = -1;
    if (loop.error) { showStill(); return; }
    try { loop.currentTime = 0; } catch { /* not loaded yet: starts at 0 anyway */ }
    loop.play().catch(showStill);
  }

  intro.addEventListener('ended', () => { if (phase === 'intro') startLoop(); });
  intro.addEventListener('error', () => { if (phase === 'intro') showStill(); });
  loop.addEventListener('error', () => { if (phase === 'loop') showStill(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isActive(loop)) loop.play().catch(() => {});
  });

  return {
    canvas,
    get phase() { return phase; },
    takeDirty() { const d = dirty; dirty = false; return d; },

    prime() {
      for (const v of [intro, loop]) {
        const p = v.play();
        if (p) p.then(() => { if (!isActive(v)) v.pause(); }).catch(() => {});
      }
    },

    // Play the intro once, then the loop.
    appear() {
      phase = 'intro';
      lastTime = -1;
      drewFrame = false;
      ctx.clearRect(0, 0, LOGO_W, LOGO_H);
      dirty = true;
      loop.pause();
      if (intro.error) { showStill(); return; }
      try { intro.currentTime = 0; } catch { /* not loaded yet */ }
      intro.play().catch(showStill);
      clearTimeout(watchdog);
      watchdog = setTimeout(() => { if (phase === 'intro' && !drewFrame) showStill(); }, 2500);
    },

    sleep() { if (phase === 'loop') loop.pause(); },
    wake() { if (phase === 'loop') loop.play().catch(() => {}); },

    // Called every frame from the render loop.
    draw() {
      const v = phase === 'intro' ? intro : phase === 'loop' ? loop : null;
      if (!v || v.readyState < 2) return;
      const t = v.currentTime;
      if (t === lastTime) return;
      lastTime = t;
      let src;
      try {
        sctx.drawImage(v, 0, 0, LOGO_W * 2, LOGO_H);
        src = sctx.getImageData(0, 0, LOGO_W * 2, LOGO_H).data;
      } catch { showStill(); return; }
      const dst = out.data;
      const [pr, pg, pb] = LOGO_RGB;
      for (let y = 0, o = 0; y < LOGO_H; y++) {
        let i = y * LOGO_W * 8;      // this row in the left half (purple shape)
        let j = i + LOGO_W * 4;      // same row in the right half (white shape)
        for (let x = 0; x < LOGO_W; x++, i += 4, j += 4, o += 4) {
          const a = level(src[i]);
          const w = level(src[j]);
          if (w === 0) {
            dst[o] = pr; dst[o + 1] = pg; dst[o + 2] = pb; dst[o + 3] = a;
          } else {
            const t = a + w;
            dst[o] = (pr * a + 255 * w) / t;
            dst[o + 1] = (pg * a + 255 * w) / t;
            dst[o + 2] = (pb * a + 255 * w) / t;
            dst[o + 3] = t > 255 ? 255 : t;
          }
        }
      }
      ctx.putImageData(out, 0, 0);
      drewFrame = true;
      dirty = true;
    },
  };
}

// ---------------------------------------------------------------- recognising the real pen
// An image model in the Teachable Machine format (hunt-model/): MobileNetV2 image features plus a small
// part trained on videos of the pen and of the room without it. It runs in a background worker
// (pen-worker.js) on the processor, so it cannot slow down or freeze the AR view. A few times a second
// the middle of the camera picture is sent to it. Its classes are named after the hunt objects
// (e.g. "Pen") plus a "Nothing" class. See README: "The pen detector".

const SCAN_EVERY_MS = 350;
const LOAD_TIMEOUT_MS = 45000;
let scanning = false;
let modelState = 'none'; // none | loading | ready | missing | error
let modelLabels = [];
let modelSize = 224;
let worker = null;
let loadTimer = 0;
let lastGrab = 0;
let inferring = false;
let inferringSince = 0;
const streaks = new Map();
let scratch = null;

function modelBase() {
  const base = content.huntModel || 'hunt-model/';
  return new URL(base.endsWith('/') ? base : `${base}/`, location.href).href;
}

function setModelState(state) {
  modelState = state;
  if (currentSheet && currentSheet.kind === 'hunt') openHunt();
  updateChrome();
}

function ensureModel() {
  if (!content || modelState === 'loading' || modelState === 'ready') return;
  if (worker) worker.terminate();
  modelState = 'loading';
  updateChrome();
  try {
    worker = new Worker('pen-worker.js?v=30');
  } catch (e) {
    console.warn('Hunt worker:', e);
    setModelState('error');
    return;
  }
  worker.onmessage = (e) => {
    const msg = e.data;
    if (msg.type === 'ready') {
      clearTimeout(loadTimer);
      modelLabels = msg.labels;
      modelSize = msg.size;
      setModelState('ready');
    } else if (msg.type === 'missing') {
      clearTimeout(loadTimer);
      setModelState('missing');
    } else if (msg.type === 'error') {
      console.warn('Hunt detector:', msg.message);
      inferring = false;
      if (msg.during !== 'classify') { clearTimeout(loadTimer); setModelState('error'); }
    } else if (msg.type === 'result') {
      inferring = false;
      handlePrediction(msg.probs, msg.ms);
    }
  };
  worker.onerror = (e) => { console.warn('Hunt worker error:', e.message); clearTimeout(loadTimer); setModelState('error'); };
  worker.postMessage({ type: 'load', base: modelBase(), wasmBase: new URL('lib/tf/', location.href).href });
  clearTimeout(loadTimer);
  loadTimer = setTimeout(() => { if (modelState === 'loading') setModelState('error'); }, LOAD_TIMEOUT_MS);
}

function startScanning() {
  unlockCharacterVideos(); // this is a tap: lets the character speak with sound later
  closeSheet();
  streaks.clear();
  scanning = true;
  if (modelState !== 'ready') ensureModel();
  for (const item of content.hunt) if (item.model) loadCarModel(item.model).catch(() => {}); // ready before it is found
  for (const item of content.hunt) if (item.popModel) loadGlb(item.popModel).catch(() => {});
  updateChrome();
}

function stopScanning() {
  scanning = false;
  streaks.clear();
  updateChrome();
}

// The middle square of what the screen shows, taken from the camera video (cheap, no graphics read-back).
function grabScanFrame() {
  const now = Date.now();
  if (inferring && now - inferringSince > 3000) inferring = false; // never wait forever for an answer
  if (modelState !== 'ready' || inferring || now - lastGrab < SCAN_EVERY_MS) return;
  const v = cameraVideo;
  if (!v || v.readyState < 2 || !v.videoWidth) return;
  lastGrab = now;
  const vw = v.videoWidth, vh = v.videoHeight;
  // The video fills the screen and is cropped at the sides or the top and bottom.
  const scale = Math.max(window.innerWidth / vw, window.innerHeight / vh);
  const side = Math.min(window.innerWidth, window.innerHeight) / scale;
  if (!scratch) scratch = document.createElement('canvas');
  scratch.width = scratch.height = modelSize;
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(v, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, modelSize, modelSize);
  const pixels = ctx.getImageData(0, 0, modelSize, modelSize).data.buffer;
  inferring = true;
  inferringSince = now;
  worker.postMessage({ type: 'classify', pixels }, [pixels]);
}

function handlePrediction(probs, ms) {
  let best = 0;
  for (let i = 1; i < probs.length; i++) if (probs[i] > probs[best]) best = i;
  const label = String(modelLabels[best] || '').trim().toLowerCase();
  window.__lastPrediction = { label, p: probs[best], ms };
  if (!scanning) return;
  const item = content.hunt.find((h) => String(h.modelClass || '').trim().toLowerCase() === label);
  const threshold = (item && item.confidence) || content.huntConfidence || 0.9; // an object can have its own (content.json -> hunt -> confidence)
  if (item && probs[best] >= threshold) {
    const n = (streaks.get(item.id) || 0) + 1;
    streaks.clear();
    streaks.set(item.id, n);
    if (n >= 3) { // seen in 3 checks in a row (about one second) to avoid false alarms
      stopScanning();
      onHuntObjectFound(item);
    }
  } else {
    streaks.clear();
  }
}

// ---------------------------------------------------------------- scavenger hunt

function onHuntObjectFound(item) {
  if (rewardOpen) return;
  if (currentSheet && currentSheet.kind !== 'hunt') return; // don't interrupt directions or the leaderboard
  const until = discoveryCooldown.get(item.id) || 0;
  if (Date.now() < until) return;
  showReward(item);
}

// ---------------------------------------------------------------- the character in the room, next to the object
// When an object is found, its character appears in the room right next to it: life-size (head and shoulders,
// about 60 cm tall), in the video's own colours, standing on the same surface as the object (a table, a shelf).
// He stays there like the agenda does: walk around, step back, he keeps his spot and turns to face you.
// "+100" pops up above his head. A soft shadow under him keeps him on the surface.

const CHAR_WIDTH_FILL = 1.05;        // he is this wide on the screen (of the screen's width) when he appears: big ...
const CHAR_WIDTH_M = [0.04, 3];      // ... (the room's own scale is only a guess, so this is just a safety range, in metres)
const CHAR_BACK_M = 0.09;            // he sits this far behind the object, on the same table
const CHAR_IN_MS = 550, CHAR_OUT_MS = 450;
const CHAR_POINTS_AT_MS = 700, CHAR_POINTS_FOR_MS = 6500;

let xrScene = null;
let char3d = null; // see showCharacter3D
const _hv = new THREE.Vector3(), _hv2 = new THREE.Vector3();

// Where the object is: the middle of the screen (the detector looks at the middle square), at the depth
// of the nearest tracked point there, or on the floor, or 70 cm away if the room gives no clue.
function objectPoint() {
  xrCamera.updateMatrixWorld();
  xrCamera.projectionMatrixInverse.copy(xrCamera.projectionMatrix).invert();
  _aimRay.setFromCamera(_centre, xrCamera);
  const o = _aimRay.ray.origin.clone(), d = _aimRay.ray.direction.clone();
  try {
    const hits = (window.XR8.XrController.hitTest(0.5, 0.5, ['FEATURE_POINT']) || [])
      .map((h) => new THREE.Vector3(h.position.x, h.position.y, h.position.z))
      .filter((p) => { const t = p.distanceTo(o); return t > 0.25 && t < 3; })
      .sort((a, b) => a.distanceTo(o) - b.distanceTo(o));
    if (hits.length) return { point: hits[0], how: 'points' };
  } catch { /* use the floor or the guess */ }
  const ground = floorPoint(o, d);
  if (ground && ground.distanceTo(o) < 3) return { point: ground, how: 'floor' };
  return { point: o.addScaledVector(d, 0.7), how: 'guess' };
}

// The video as it is: picture from the left half, see-through where the cut-out (right half) is black.
function characterMaterial(texture) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: { map: { value: texture }, opacity: { value: 0 } },
    vertexShader: `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
      uniform sampler2D map; uniform float opacity; varying vec2 vUv;
      void main() {
        vec2 uv = clamp(vUv, vec2(0.002), vec2(0.998));
        vec3 rgb = texture2D(map, vec2(uv.x * 0.5, uv.y)).rgb;
        float a = texture2D(map, vec2(0.5 + uv.x * 0.5, uv.y)).r;
        a = smoothstep(0.03, 0.97, a);
        gl_FragColor = vec4(rgb, a * opacity);
      }`,
  });
}

function shadowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 64);
  g.addColorStop(0, 'rgba(25,12,50,0.45)');
  g.addColorStop(1, 'rgba(25,12,50,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

// "+100 points" in the identity: a gold circle with an orange drop and a marshmallow quarter.
function pointsTexture(newly, points) {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const ctx = c.getContext('2d');
  tile(ctx, 'drop', 330, 48, 112, YS.orange, 0);
  tile(ctx, 'quarter', 52, 320, 112, YS.marsh, 0);
  ctx.fillStyle = YS.gold;
  ctx.beginPath(); ctx.arc(256, 256, 176, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = YS.palinic;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  fitText(ctx, newly ? `+${points}` : '✓', 256, 282, 800, newly ? 112 : 150, 300, HEAD);
  spacedText(ctx, newly ? 'points' : 'counted', 256, 344, 30, YS.palinic, 'center', 0.16);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}


// ---------------------------------------------------------------- following the object on the screen
// The detector only says "the pen is somewhere in the middle". To keep the character glued to it, a tiny tracker
// follows a patch of the camera picture (the part with the most detail near the middle, i.e. the pen) a dozen
// times a second, and the character is put where that patch touches the table (the ray through it meets the
// table's height). So he follows the pen when it is moved and the phone's own wobble cannot shake him loose.
const TRK_S = 128, TRK_T = 44, TRK_R = 22, TRK_STEP = 2, TRK_EVERY_MS = 60;
let grabCanvas = null;

// The middle square of the screen, taken from the camera video, as S x S RGBA.
function grabSquare(S) {
  const v = cameraVideo;
  if (!v || v.readyState < 2 || !v.videoWidth) return null;
  const W = window.innerWidth, H = window.innerHeight, vw = v.videoWidth, vh = v.videoHeight;
  const scale = Math.max(W / vw, H / vh);
  const sideV = Math.min(W, H) / scale;
  if (!grabCanvas) grabCanvas = document.createElement('canvas');
  grabCanvas.width = grabCanvas.height = S;
  const ctx = grabCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(v, (vw - sideV) / 2, (vh - sideV) / 2, sideV, sideV, 0, 0, S, S);
  return ctx.getImageData(0, 0, S, S).data;
}
// A point of that square (0..S) -> normalised screen coordinates (-1..1).
function squareToNdc(u, v, S) {
  const W = window.innerWidth, H = window.innerHeight, side = Math.min(W, H);
  const sx = W / 2 - side / 2 + (u / S) * side, sy = H / 2 - side / 2 + (v / S) * side;
  return [(sx / W) * 2 - 1, -((sy / H) * 2 - 1)];
}
const _pr = new THREE.Vector3();
// Where the ray through a screen point meets the horizontal plane at height y (null if it never does).
function rayToPlane(ndcX, ndcY, y, out = new THREE.Vector3(), maxT = 4) {
  xrCamera.updateMatrixWorld();
  xrCamera.projectionMatrixInverse.copy(xrCamera.projectionMatrix).invert();
  _pr.set(ndcX, ndcY, 0.5).unproject(xrCamera).sub(xrCamera.position).normalize();
  if (_pr.y > -0.04) return null;
  const t = (y - xrCamera.position.y) / _pr.y;
  if (!(t > 0.08 && t < maxT)) return null;
  return out.copy(xrCamera.position).addScaledVector(_pr, t);
}
function toGray(rgba, S) {
  const g = new Uint8Array(S * S);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  return g;
}
// The patch's pixels (every TRK_STEP-th one), minus their average.
function trkPatch(g, cx, cy) {
  const h = TRK_T >> 1, out = [];
  let sum = 0;
  for (let y = -h; y < h; y += TRK_STEP) for (let x = -h; x < h; x += TRK_STEP) { const v = g[(cy + y) * TRK_S + cx + x]; out.push(v); sum += v; }
  const m = sum / out.length;
  return Float32Array.from(out, (v) => v - m);
}
function trkInit(gray) {
  const h = (TRK_T >> 1) + 1;
  let best = null;
  for (let dy = -24; dy <= 24; dy += 8) for (let dx = -24; dx <= 24; dx += 8) {
    const cx = TRK_S / 2 + dx, cy = TRK_S / 2 + dy;
    if (cx < h || cy < h || cx > TRK_S - h || cy > TRK_S - h) continue;
    const p = trkPatch(gray, cx, cy);
    let v = 0; for (let i = 0; i < p.length; i++) v += p[i] * p[i];
    const score = (v / p.length) * (1 - Math.hypot(dx, dy) / 80);   // detail, with a lean towards the middle
    if (!best || score > best.score) best = { cx, cy, score, tpl: p };
  }
  return best ? { x: best.cx, y: best.cy, tpl: best.tpl, lost: 0, score: 0 } : { x: TRK_S / 2, y: TRK_S / 2, tpl: trkPatch(gray, TRK_S / 2, TRK_S / 2), lost: 0, score: 0 };
}
function trkStep(trk, gray) {
  const h = (TRK_T >> 1) + 1, tpl = trk.tpl, n = tpl.length;
  let bx = trk.x, by = trk.y, bs = Infinity;
  const x0 = Math.max(h, trk.x - TRK_R), x1 = Math.min(TRK_S - h, trk.x + TRK_R);
  const y0 = Math.max(h, trk.y - TRK_R), y1 = Math.min(TRK_S - h, trk.y + TRK_R);
  const half = TRK_T >> 1;
  for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) {
    let sum = 0;
    for (let y = -half; y < half; y += TRK_STEP) { const row = (cy + y) * TRK_S + cx; for (let x = -half; x < half; x += TRK_STEP) sum += gray[row + x]; }
    const m = sum / n;
    let sad = 0, k = 0;
    for (let y = -half; y < half && sad < bs; y += TRK_STEP) { const row = (cy + y) * TRK_S + cx; for (let x = -half; x < half; x += TRK_STEP, k++) sad += Math.abs(gray[row + x] - m - tpl[k]); }
    if (sad < bs) { bs = sad; bx = cx; by = cy; }
  }
  const score = bs / n;                       // average brightness difference per sample
  trk.score = score;
  if (score < 18) {                           // a good match: move there, and learn the new look a little
    trk.x = bx; trk.y = by; trk.lost = 0;
    if (score < 10) { const np = trkPatch(gray, bx, by); for (let i = 0; i < n; i++) tpl[i] += (np[i] - tpl[i]) * 0.12; }
  } else {
    trk.lost++;                               // not found: stay where he was
  }
  return trk;
}

// ---------------------------------------------------------------- which way the toy car faces
// Finds the blue toy in the camera picture, its long axis, and which end is the nose. The nose is told from the
// tail by the shape (the nose is lower and narrower, the tail is blunt and carries most of the mass). Seen
// straight from the front or the back those clues fail; then the car just drives away from you.
function carAxisFromRgba(rgba, S) {
  const mask = new Uint8Array(S * S), dark = new Uint8Array(S * S);
  for (let i = 0, j = 0; i < S * S; i++, j += 4) {
    const r = rgba[j] / 255, g = rgba[j + 1] / 255, b = rgba[j + 2] / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (mx < 0.24) { dark[i] = 1; continue; }
    if (mx < 0.3 || d / mx < 0.38 || mx !== b) continue;      // blue is the strongest channel and it is a vivid colour
    const h = 60 * (4 + (r - g) / d);                         // hue in degrees (blue range: about 190..250)
    if (h >= 185 && h <= 250) mask[i] = 1;
  }
  // the blue blob nearest the middle (big and central wins)
  const lab = new Int32Array(S * S);
  let bestId = 0, bestScore = 0, id = 0;
  const stack = [];
  for (let i = 0; i < S * S; i++) {
    if (!mask[i] || lab[i]) continue;
    id++; lab[i] = id; stack.length = 0; stack.push(i);
    let area = 0, sx = 0, sy = 0;
    while (stack.length) {
      const k = stack.pop(); area++; const x = k % S, y = (k / S) | 0; sx += x; sy += y;
      if (x > 0 && mask[k - 1] && !lab[k - 1]) { lab[k - 1] = id; stack.push(k - 1); }
      if (x < S - 1 && mask[k + 1] && !lab[k + 1]) { lab[k + 1] = id; stack.push(k + 1); }
      if (y > 0 && mask[k - S] && !lab[k - S]) { lab[k - S] = id; stack.push(k - S); }
      if (y < S - 1 && mask[k + S] && !lab[k + S]) { lab[k + S] = id; stack.push(k + S); }
    }
    const score = area / (1 + Math.hypot(sx / area - S / 2, sy / area - S / 2) / S * 3);
    if (area > 150 && score > bestScore) { bestScore = score; bestId = id; }
  }
  if (!bestId) return null;
  // the body, plus the black parts of the car (wheels, tail) right next to it
  const R = 7, body = new Uint8Array(S * S), tmp = new Uint8Array(S * S), near = new Uint8Array(S * S);
  for (let i = 0; i < S * S; i++) body[i] = lab[i] === bestId ? 1 : 0;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let m = 0; for (let k = Math.max(0, x - R); k <= Math.min(S - 1, x + R) && !m; k++) m = body[y * S + k]; tmp[y * S + x] = m; }
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let m = 0; for (let k = Math.max(0, y - R); k <= Math.min(S - 1, y + R) && !m; k++) m = tmp[k * S + x]; near[y * S + x] = m; }
  const px = [], py = [];
  for (let i = 0; i < S * S; i++) if (body[i] || (dark[i] && near[i])) { px.push(i % S); py.push((i / S) | 0); }
  const N = px.length;
  let cx = 0, cy = 0; for (let i = 0; i < N; i++) { cx += px[i]; cy += py[i]; } cx /= N; cy /= N;
  let sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < N; i++) { const dx = px[i] - cx, dy = py[i] - cy; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy), ax = [Math.cos(ang), Math.sin(ang)], nm = [-ax[1], ax[0]];
  let lo = Infinity, hi = -Infinity, mean = 0;
  const pr = new Float32Array(N), pp = new Float32Array(N);
  for (let i = 0; i < N; i++) { pr[i] = (px[i] - cx) * ax[0] + (py[i] - cy) * ax[1]; pp[i] = (px[i] - cx) * nm[0] + (py[i] - cy) * nm[1]; lo = Math.min(lo, pr[i]); hi = Math.max(hi, pr[i]); mean += pr[i]; }
  mean /= N;
  const L = hi - lo;
  if (L < 20) return null;
  const thick = (a, b) => { let mn = Infinity, mx = -Infinity; for (let i = 0; i < N; i++) if (pr[i] >= a && pr[i] < b) { mn = Math.min(mn, pp[i]); mx = Math.max(mx, pp[i]); } return mx > mn ? mx - mn : 0; };
  const tPlus = thick(hi - 0.28 * L, hi - 0.08 * L), tMinus = thick(lo + 0.08 * L, lo + 0.28 * L);
  const skew = (mean - (lo + hi) / 2) / L;                       // > 0: the mass sits towards +axis = the tail
  const vote = Math.max(-1, Math.min(1, -skew / 0.03)) + Math.max(-1, Math.min(1, (tMinus - tPlus) / Math.max(tMinus, tPlus, 1) / 0.15));
  const sign = vote >= 0 ? 1 : -1;                               // which end of the axis is the nose
  return { c: [cx, cy], ax, ext: L, noseSign: sign, conf: Math.abs(vote) / 2, skew, thick: [tPlus, tMinus], area: N, mid: [(lo + hi) / 2] };
}
const _hd = new THREE.Vector3(), _hn = new THREE.Vector3(), _ht = new THREE.Vector3();
// The car's heading on the table (a unit vector along the floor towards its nose), or null.
function carHeadingOnPlane(rgba, S, planeY) {
  const a = carAxisFromRgba(rgba, S);
  if (!a) return null;
  const half = a.ext * 0.3;                                      // two points a little way from the middle of the car
  const mid = a.mid[0];
  const at = (t) => squareToNdc(a.c[0] + a.ax[0] * (mid + t * half), a.c[1] + a.ax[1] * (mid + t * half), S);
  const n = at(a.noseSign), tl = at(-a.noseSign);
  const pn = rayToPlane(n[0], n[1], planeY, _hn, 60), pt = rayToPlane(tl[0], tl[1], planeY, _ht, 60);
  if (!pn || !pt) return { dir: null, axis: a };
  _hd.set(pn.x - pt.x, 0, pn.z - pt.z);
  if (_hd.length() < 1e-4) return { dir: null, axis: a };
  _hd.normalize();
  xrCamera.getWorldDirection(_pr); _pr.y = 0; _pr.normalize();
  const along = _hd.dot(_pr);                                    // 1 = nose points away from you, -1 = towards you
  const edgeOn = Math.abs(along) > 0.8 || a.conf < 0.12;        // seen from the front or the back: the clues are unreliable
  if (edgeOn && along < 0) _hd.negate();                         // ... so it drives away from you
  return { dir: _hd.clone(), axis: a, guessed: edgeOn, along };
}

function showCharacter3D(item, video, newly) {
  if (char3d) removeCharacter3D();
  if (!xrScene || !xrCamera || !video) return false;
  const { point, how } = objectPoint();
  const cam = xrCamera.position;
  const planeY = point.y;                               // the table (or floor) the object stands on

  // Lock onto the object in the picture, and find where on the table it is.
  const rgba = grabSquare(TRK_S);
  const trk = rgba ? trkInit(toGray(rgba, TRK_S)) : null;
  const pen = point.clone();
  if (trk) { const [nx, ny] = squareToNdc(trk.x, trk.y, TRK_S); rayToPlane(nx, ny, planeY, pen); }

  // as wide on the screen as fits, standing just behind the object
  const flat0 = _hv.set(pen.x - cam.x, 0, pen.z - cam.z);
  const dist = Math.max(0.2, flat0.length());
  const halfView = 1 / Math.max(0.2, xrCamera.projectionMatrix.elements[0]); // tan of half the sideways view
  const width = Math.min(CHAR_WIDTH_M[1], Math.max(CHAR_WIDTH_M[0], CHAR_WIDTH_FILL * 2 * halfView * (dist + CHAR_BACK_M)));
  const height = width * (342 / 412);

  const texture = new THREE.VideoTexture(video);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;

  const group = new THREE.Group();
  const bust = new THREE.Mesh(new THREE.PlaneGeometry(width, height), characterMaterial(texture));
  bust.renderOrder = 6;
  group.add(bust);
  xrScene.add(group);

  // a soft shadow right under him, so he stands on the table
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(width * 1.05, width * 0.36),
    new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false, opacity: 0, toneMapped: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.renderOrder = 5;
  xrScene.add(shadow);

  const points = new THREE.Sprite(new THREE.SpriteMaterial({ map: pointsTexture(newly, item.points), transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
  points.renderOrder = 8;
  points.visible = false;
  xrScene.add(points);

  char3d = { item, video, texture, group, bust, shadow, points, point, how, planeY, width, height, trk, trkAt: 0,
    pen, penSmooth: pen.clone(), yaw: null, centre: new THREE.Vector3(pen.x, planeY + height / 2, pen.z),
    start: performance.now(), lastAt: performance.now(), closing: 0, onScreen: false };
  placeCharacter(char3d, 1);
  return true;
}

// Puts him just behind the object (seen from the phone), his bottom edge on the table, facing the phone.
const _cd = new THREE.Vector3();
function placeCharacter(c, k) {
  const cam = xrCamera.position;
  c.penSmooth.lerp(c.pen, k);
  _cd.set(c.penSmooth.x - cam.x, 0, c.penSmooth.z - cam.z);
  const len = _cd.length() || 1;
  _cd.multiplyScalar(1 / len);
  const x = c.penSmooth.x + _cd.x * CHAR_BACK_M, z = c.penSmooth.z + _cd.z * CHAR_BACK_M;
  const want = Math.atan2(cam.x - x, cam.z - z);
  if (c.yaw === null) c.yaw = want;
  else { let d = want - c.yaw; d = Math.atan2(Math.sin(d), Math.cos(d)); c.yaw += d * Math.min(1, k * 1.2); }
  c.centre.set(x, c.planeY + c.height / 2, z);
  c.group.rotation.y = c.yaw;
  c.shadow.position.set(x - _cd.x * 0.01, c.planeY + 0.003, z - _cd.z * 0.01);
  c.shadow.rotation.z = -c.yaw;
  c.point.copy(c.penSmooth);
}

function updateCharacter3D() {
  if (!char3d) return;
  const now = performance.now();
  const t = now - char3d.start;
  const secs = t / 1000;
  let fade = Math.min(1, t / CHAR_IN_MS);
  if (char3d.closing) {
    fade = 1 - Math.min(1, (now - char3d.closing) / CHAR_OUT_MS);
    if (fade <= 0) { removeCharacter3D(); return; }
  }
  const rise = (1 - easeOutCubic(Math.min(1, t / CHAR_IN_MS))) * 0.04; // he rises a little as he fades in
  char3d.bust.material.uniforms.opacity.value = fade;
  char3d.shadow.material.opacity = fade * 0.9;

  // follow the object: the tracker (a dozen times a second) says where it is in the picture
  const dtf = Math.min(0.1, (now - char3d.lastAt) / 1000); char3d.lastAt = now;
  if (char3d.trk && now - char3d.trkAt > TRK_EVERY_MS) {
    char3d.trkAt = now;
    const rgba = grabSquare(TRK_S);
    if (rgba) {
      trkStep(char3d.trk, toGray(rgba, TRK_S));
      if (char3d.trk.lost === 0) {
        const [nx, ny] = squareToNdc(char3d.trk.x, char3d.trk.y, TRK_S);
        rayToPlane(nx, ny, char3d.planeY, char3d.pen);
      }
    }
  }
  placeCharacter(char3d, 1 - Math.exp(-dtf / 0.07));
  const g = char3d.group;
  g.position.set(char3d.centre.x, char3d.centre.y - rise, char3d.centre.z);

  // "+100" pops up above his head, bobs, then floats up and fades
  const pt = t - CHAR_POINTS_AT_MS;
  const p = char3d.points;
  if (pt > 0 && pt < CHAR_POINTS_FOR_MS + 900) {
    p.visible = true;
    const popIn = easeOutBack(Math.min(1, pt / 650));
    const leave = Math.max(0, (pt - CHAR_POINTS_FOR_MS) / 900);
    const k = Math.max(0.5, char3d.height / 0.62);
    p.scale.setScalar(0.27 * k * popIn);
    p.position.set(g.position.x, g.position.y + char3d.height / 2 + 0.2 * k + Math.sin(secs * 2) * 0.012 + leave * 0.2, g.position.z);
    p.material.opacity = (1 - leave) * fade;
  } else {
    p.visible = false;
  }

  // Is he on the screen? If not, tell the user which way to turn.
  _hv.copy(g.position).applyMatrix4(xrCamera.matrixWorldInverse);
  const behind = _hv.z > 0;
  _hv2.copy(g.position).project(xrCamera);
  const onScreen = !behind && Math.abs(_hv2.x) < 1.05 && Math.abs(_hv2.y) < 1.1;
  char3d.onScreen = onScreen;
  const look = $('#reward-look');
  const name = (char3d.item.character && char3d.item.character.name || 'him').split(' ').pop();
  const text = onScreen || char3d.closing ? '' : behind ? `Turn around to see ${name}` : _hv.x < 0 ? `←  ${name} is to your left` : `${name} is to your right  →`;
  if (look.textContent !== text) { look.textContent = text; look.hidden = !text; }
}

const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

function closeCharacter3D() {
  if (char3d && !char3d.closing) char3d.closing = performance.now();
  const look = $('#reward-look');
  look.hidden = true; look.textContent = '';
}

function removeCharacter3D() {
  if (!char3d) return;
  for (const o of [char3d.group, char3d.shadow, char3d.points]) {
    if (o.parent) o.parent.remove(o);
    // Geometry and pictures are freed; the materials are kept, so the GPU programs they share stay alive
    // (freeing a program that the camera renderer restores afterwards upsets WebGL).
    o.traverse((m) => {
      if (m.geometry && !m.isSprite) m.geometry.dispose();
      if (m.material && m.material.map) m.material.map.dispose();
    });
  }
  char3d.texture.dispose();
  char3d = null;
}

// ---------------------------------------------------------------- the megaphone
// Point the phone at a guest. When the camera sees their hand, the megaphone from the Youth Speak logo appears
// in it (white, with a purple outline, like a sticker) and follows the hand, pointing away from their face.
// When the guest opens their mouth and talks, the phone's microphone picks up their voice and plays it loud
// through the phone's speaker with a megaphone sound, while the logo's sound arcs and mosaic tiles burst out of
// the megaphone. The hand and the mouth are found by the person finder (person-worker.js).
// Nothing is recorded or sent anywhere: the voice goes straight from the microphone to the speaker.
// The pictures logo/megaphone.png and logo/megaphone-waves.png are cut out of logo/logo.png.

const MEGA_HAND_SCORE = 0.3;     // how sure the hand finder must be that it sees a hand (0..1) ...
const MEGA_RAISED_SCORE = 0.05;  // ... or this much when the hand is raised (wrist above the elbow): that is the
                                 // gesture for taking the megaphone, and a hand seen from the side scores low
const MEGA_LOST_MS = 800;        // the megaphone stays this long after the hand was last seen
const MEGA_WIDTH_M = 0.36;       // real size of the megaphone (its picture's width, in metres)
const MOUTH_OPEN = 0.035;        // mouth opening (above the person's own closed-mouth level) that counts as open
const MOUTH_CLOSE = 0.022;       // ... and below this it counts as closed again
const VOICE_MIN_DB = -52;        // the microphone must hear at least this much to let the voice through
const MEGA_GAIN = 3.2;           // how loud the megaphone plays the voice (1 = as picked up)
const MIC_IDLE_MS = 9000;        // the microphone is switched off this long after the megaphone disappears

// Where things are in logo/megaphone.png (518 x 388 pixels): the hand holds it at GRIP; the sound comes out at BELL;
// pointing from the mouthpiece to the bell, the picture's megaphone is turned up by BASE_ANGLE.
const MEGA_PX = { w: 518, h: 388, grip: [214, 288], bell: [414, 180], mouthpiece: [50, 318] };
const MEGA_BASE_ANGLE = Math.atan2(MEGA_PX.mouthpiece[1] - MEGA_PX.bell[1], MEGA_PX.bell[0] - MEGA_PX.mouthpiece[0]);
// ... and in logo/megaphone-waves.png (228 x 318): the inner edge of the small arc.
const WAVES_PX = { w: 228, h: 318, inner: [40, 168] };

const mega = {
  sprite: null, tex: null, texFlip: null, shown: 0, visible: false, lastHand: 0, side: '', handScore: 0,
  pos: new THREE.Vector3(), target: new THREE.Vector3(), angle: 0, targetAngle: 0, flip: false,
  open: 0, baseline: 0.03, mouthOpen: false, lastFace: 0, speaking: false, level: -100,
  waves: [], tiles: [], spawn: 0,
};

function loadMegaTexture(url, flip) {
  const t = new THREE.TextureLoader().load(url);
  t.colorSpace = THREE.SRGBColorSpace;
  if (flip) { t.repeat.x = -1; t.offset.x = 1; } // mirrored, for a megaphone pointing left
  return t;
}

function buildMegaphone(scene) {
  mega.tex = loadMegaTexture('logo/megaphone.png', false);
  mega.texFlip = loadMegaTexture('logo/megaphone.png', true);
  mega.wavesTex = loadMegaTexture('logo/megaphone-waves.png', false);
  mega.wavesTexFlip = loadMegaTexture('logo/megaphone-waves.png', true);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: mega.tex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
  s.center.set(MEGA_PX.grip[0] / MEGA_PX.w, 1 - MEGA_PX.grip[1] / MEGA_PX.h); // turns around the hand
  s.renderOrder = 9;
  s.visible = false;
  scene.add(s);
  mega.sprite = s;

  // the logo's sound arcs, sent out of the bell while the guest talks
  for (let i = 0; i < 5; i++) {
    const w = new THREE.Sprite(new THREE.SpriteMaterial({ map: mega.wavesTex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    w.renderOrder = 10;
    w.visible = false;
    scene.add(w);
    mega.waves.push({ sprite: w, t: 1, life: 1, from: new THREE.Vector3(), dir: new THREE.Vector3(), angle: 0, flip: false });
  }
  // and mosaic tiles in the identity colours
  const tileKinds = [['drop', YS.gold], ['quarter', YS.orange], ['circle', YS.marsh], ['half', YS.gold], ['square', YS.astro], ['drop', YS.orange]];
  for (const [kind, colour] of tileKinds) {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    tile(c.getContext('2d'), kind, 4, 4, 56, colour, 0);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const t = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    t.visible = false; t.renderOrder = 10;
    scene.add(t);
    mega.tiles.push({ sprite: t, t: 1, life: 1, vel: new THREE.Vector3(), spin: 0 });
  }
}

// A point of the camera picture (0..1 of the square sent to the finder) -> a ray into the room.
function frameRay(req, x, y) {
  const nx = ((x * req.S - req.ox) / req.dw) * 2 - 1, ny = -(((y * req.S - req.oy) / req.dh) * 2 - 1);
  const p = new THREE.Vector3(nx, ny, 0.5).applyMatrix4(req.projInv).applyMatrix4(req.world);
  return p.sub(req.camPos).normalize();
}

// Called with every answer from the person finder.
function handleMegaphone(req, msg) {
  const now = performance.now();
  const pts = msg.points;
  const P = (k) => ({ y: pts[k * 3], x: pts[k * 3 + 1], s: pts[k * 3 + 2] });
  const angle = (a, b) => frameRay(req, a.x, a.y).angleTo(frameRay(req, b.x, b.y));

  // the mouth
  const f = msg.face;
  if (f && f.score > 0.5) {
    mega.lastFace = now;
    mega.open = f.open;
    // everyone's closed mouth looks a little different (lips, beards): follow their lowest level
    mega.baseline = Math.min(mega.baseline + 0.0015, Math.max(0, f.open));
    const above = f.open - mega.baseline;
    if (!mega.mouthOpen && above > MOUTH_OPEN) mega.mouthOpen = true;
    else if (mega.mouthOpen && above < MOUTH_CLOSE) mega.mouthOpen = false;
    mega.mouth = f.mouth;
    mega.faceSize = f.size;
  } else if (now - mega.lastFace > 600) {
    mega.mouthOpen = false;
  }

  if (mega.forced !== undefined && mega.forced !== null) mega.mouthOpen = mega.forced;
  const h = msg.hand;
  if (!h) return;
  const wr = P(h.side === 'left' ? 9 : 10), el = P(h.side === 'left' ? 7 : 8);
  const gap = Math.hypot(h.points[0][0] - wr.x, h.points[0][1] - wr.y); // the hand must start at the body's wrist
  const raised = el.s > 0.3 && wr.y < el.y;
  const isHand = gap < 0.06 && (h.score >= MEGA_HAND_SCORE || (raised && (h.score >= MEGA_RAISED_SCORE || wr.s > 0.5)));
  mega.lastCheck = { side: h.side, score: Number(h.score.toFixed(3)), gap: Number(gap.toFixed(3)), raised, isHand };
  if (!isHand) return;
  // keep holding the hand that already has the megaphone, unless it has not been seen for a while
  if (mega.visible && h.side !== mega.side && now - mega.lastHand < 400) return;

  // the grip: the middle of the palm
  const palm = [0, 5, 9, 13, 17].reduce((a, i) => ({ x: a.x + h.points[i][0] / 5, y: a.y + h.points[i][1] / 5 }), { x: 0, y: 0 });
  // how far away the guest is: from the shoulders, the face or the hand itself (in that order)
  const ls = P(5), rs = P(6);
  let dist;
  if (ls.s > 0.3 && rs.s > 0.3) dist = SHOULDER_WIDTH_M / Math.max(angle(ls, rs), 0.01);
  else if (f && f.score > 0.5) dist = 0.19 / Math.max(angle(f.mouth, { x: f.mouth.x, y: f.mouth.y + f.size }), 0.01); // forehead to chin is about 19 cm
  if (!dist) {
    const a = { x: h.points[0][0], y: h.points[0][1] }, b = { x: h.points[9][0], y: h.points[9][1] };
    dist = 0.095 / Math.max(angle(a, b), 0.01); // wrist to the middle knuckle is about 9.5 cm
  }
  dist = Math.min(6, Math.max(0.35, dist - 0.12)); // the hand is usually a little in front of the body
  mega.target.copy(req.camPos).addScaledVector(frameRay(req, palm.x, palm.y), dist);

  // which way it points on the screen: away from the mouth (or the nose); straight out to the side when the
  // hand is right at the mouth. Screen angles here: 0 = to the right, positive = upwards.
  const nose = P(0);
  const mouth = mega.mouth && now - mega.lastFace < 800 ? mega.mouth : (nose.s > 0.3 ? { x: nose.x, y: nose.y + 0.02 } : null);
  let dx, dy;
  if (mouth) {
    dx = palm.x - mouth.x; dy = mouth.y - palm.y;
    const faceSize = mega.faceSize || (ls.s > 0.3 && rs.s > 0.3 ? Math.hypot(ls.x - rs.x, ls.y - rs.y) * 0.6 : 0.08);
    if (Math.hypot(dx, dy) < faceSize * 0.6) { dx = Math.sign(dx || 1); dy = 0.3; } // at the mouth: out to the side
  } else {
    // no face in view: the way the forearm goes
    dx = h.points[9][0] - h.points[0][0]; dy = h.points[0][1] - h.points[9][1];
  }
  mega.targetAngle = Math.atan2(dy, dx);

  if (!mega.visible || now - mega.lastHand > MEGA_LOST_MS) {
    mega.pos.copy(mega.target);
    mega.angle = mega.targetAngle;
  }
  mega.palmScreen = { x: Math.round(((palm.x * req.S - req.ox) / req.dw) * window.innerWidth), y: Math.round(((palm.y * req.S - req.oy) / req.dh) * window.innerHeight) };
  mega.side = h.side;
  mega.handScore = h.score;
  mega.lastHand = now;
  mega.dist = dist;
  if (!mega.visible) {
    mega.visible = true;
    startMic();
    updateChrome();
  }
}

// Puts a sprite's picture the right way round for a screen angle: mirrored when it points to the left,
// so the megaphone is never upside down. Returns the sprite's turn.
function aimSprite(sprite, angle, base, tex, texFlip, centerX) {
  const left = Math.cos(angle) < 0;
  const map = left ? texFlip : tex;
  if (sprite.material.map !== map) { sprite.material.map = map; sprite.material.needsUpdate = true; }
  sprite.center.x = left ? 1 - centerX : centerX;
  sprite.material.rotation = left ? angle - (Math.PI - base) : angle - base;
  return left;
}

const _camRight = new THREE.Vector3(), _camUp = new THREE.Vector3(), _dir = new THREE.Vector3();
const shortAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

function updateMegaphone(dt) {
  if (!mega.sprite) return;
  const now = performance.now();
  const paused = rewardOpen || currentSheet || scanning || nav.active;
  if (mega.visible && (paused || now - mega.lastHand > MEGA_LOST_MS)) {
    mega.visible = false;
    mega.mouthOpen = false;
    updateChrome();
  }
  mega.shown = Math.min(1, Math.max(0, mega.shown + (mega.visible ? dt / 220 : -dt / 260)));
  const s = mega.sprite;
  s.visible = mega.shown > 0;
  const k = 1 - Math.exp(-dt / 90); // glide to the newest hand position
  mega.pos.lerp(mega.target, k);
  mega.angle += shortAngle(mega.targetAngle - mega.angle) * k;
  // the screen's right and up, in the room: the megaphone and its waves move along the screen
  _camRight.setFromMatrixColumn(xrCamera.matrixWorld, 0).normalize();
  _camUp.setFromMatrixColumn(xrCamera.matrixWorld, 1).normalize();
  _dir.copy(_camRight).multiplyScalar(Math.cos(mega.angle)).addScaledVector(_camUp, Math.sin(mega.angle));
  if (s.visible) {
    s.position.copy(mega.pos);
    mega.flip = aimSprite(s, mega.angle, MEGA_BASE_ANGLE, mega.tex, mega.texFlip, MEGA_PX.grip[0] / MEGA_PX.w);
    // it pops in, and bobs a little to the voice while the guest talks
    const pop = mega.visible ? easeOutBack(mega.shown) : mega.shown;
    const beat = mega.speaking ? 1 + 0.06 * Math.max(0, Math.min(1, (mega.level + 60) / 40)) : 1;
    s.scale.set(MEGA_WIDTH_M * pop * beat, MEGA_WIDTH_M * (MEGA_PX.h / MEGA_PX.w) * pop * beat, 1);
  }

  // speaking = megaphone in the hand, mouth open and a voice heard by the microphone
  const level = micLevel();
  mega.level = level;
  if (level > VOICE_MIN_DB) mega.voiceUntil = now + 350; // short pauses between words don't count as silence
  const speaking = mega.visible && mega.mouthOpen && (mic.state !== 'on' || now < (mega.voiceUntil || 0));
  if (speaking !== mega.speaking) { mega.speaking = speaking; updateChrome(); }
  setMegaphoneVoice(speaking && mic.state === 'on');
  if (mic.state === 'on' && !mega.visible && now - mega.lastHand > MIC_IDLE_MS) stopMic();

  // sound arcs and tiles out of the bell
  const scale = MEGA_WIDTH_M / MEGA_PX.w; // metres per picture pixel
  const bx = (MEGA_PX.bell[0] - MEGA_PX.grip[0]) * scale, by = (MEGA_PX.grip[1] - MEGA_PX.bell[1]) * scale;
  const reach = Math.hypot(bx, by);
  const bell = _hv.copy(mega.pos).addScaledVector(_dir, reach);
  mega.bell = bell.clone();
  const loud = speaking ? Math.min(1, Math.max(0.35, (level + 60) / 40)) : 0;
  mega.spawn += speaking ? dt * (0.003 + loud * 0.004) : 0;
  while (mega.spawn >= 1) {
    mega.spawn -= 1;
    const w = mega.waves.find((x) => x.t >= 1);
    if (w) { w.t = 0; w.life = 750 + Math.random() * 250; w.from.copy(bell); w.dir.copy(_dir); w.angle = mega.angle; w.size = 0.8 + loud * 0.4; }
    if (Math.random() < 0.7) {
      const t = mega.tiles.find((x) => x.t >= 1);
      if (t) {
        t.t = 0; t.life = 900 + Math.random() * 500;
        t.sprite.position.copy(bell);
        t.vel.copy(_dir).multiplyScalar(0.5 + Math.random() * 0.45)
          .addScaledVector(_camUp, (Math.random() - 0.35) * 0.5).addScaledVector(_camRight, (Math.random() - 0.5) * 0.3);
        t.size = 0.035 + Math.random() * 0.03;
        t.spin = (Math.random() - 0.5) * 6;
      }
    }
  }
  for (const w of mega.waves) {
    if (w.t >= 1) { w.sprite.visible = false; continue; }
    w.t = Math.min(1, w.t + dt / w.life);
    const e = easeOutCubic(w.t);
    w.sprite.visible = true;
    w.sprite.position.copy(w.from).addScaledVector(w.dir, 0.01 + e * 0.13); // they stay close to the bell, growing like in the logo
    aimSprite(w.sprite, w.angle, MEGA_BASE_ANGLE, mega.wavesTex, mega.wavesTexFlip, WAVES_PX.inner[0] / WAVES_PX.w);
    w.sprite.center.y = 1 - WAVES_PX.inner[1] / WAVES_PX.h;
    const size = WAVES_PX.w * scale * w.size * (0.7 + e * 0.8);
    w.sprite.scale.set(size, size * (WAVES_PX.h / WAVES_PX.w), 1);
    w.sprite.material.opacity = Math.min(1, w.t / 0.1) * (1 - Math.max(0, (w.t - 0.5) / 0.5));
  }
  for (const t of mega.tiles) {
    if (t.t >= 1) { t.sprite.visible = false; continue; }
    t.t = Math.min(1, t.t + dt / t.life);
    t.sprite.visible = true;
    t.sprite.position.addScaledVector(t.vel, dt / 1000);
    t.vel.multiplyScalar(Math.pow(0.35, dt / 1000));
    t.sprite.material.rotation += t.spin * dt / 1000;
    t.sprite.scale.setScalar(t.size * (t.t < 0.15 ? t.t / 0.15 : 1));
    t.sprite.material.opacity = 1 - Math.max(0, (t.t - 0.6) / 0.4);
  }
}

// ---------------------------------------------------------------- the megaphone's sound
// microphone -> megaphone sound (only the voice band, a little grit, squeezed loud) -> volume gate -> speaker.
// The gate only opens while the guest's mouth is open and a voice is heard, so the room noise and the person
// holding the phone stay quiet. If the phone starts to howl (its speaker heard by its own microphone), the
// volume drops for a moment by itself.

let audioCtx = null;
const mic = { state: 'off', stream: null, source: null, analyser: null, outAnalyser: null, gate: null, master: null, buf: null, fbuf: null, howl: 0, duckUntil: 0 };

// iPhone only allows sound that is started by a tap: prepare it on the Start tap.
function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = audioCtx || new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const b = audioCtx.createBuffer(1, 1, 22050), s = audioCtx.createBufferSource(); // a silent blip unlocks it
    s.buffer = b; s.connect(audioCtx.destination); s.start(0);
  } catch (e) { console.warn('Audio:', e); }
}

function megaphoneCurve(amount) {
  const n = 1024, curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = ((1 + amount) * x) / (1 + amount * Math.abs(x));
  }
  return curve;
}

async function startMic() {
  if (mic.state !== 'off' || !audioCtx || !navigator.mediaDevices) return;
  mic.state = 'asking';
  try {
    // keep the sound on the loudspeaker while the microphone is on (newer iPhones)
    if (navigator.audioSession) { try { navigator.audioSession.type = 'play-and-record'; } catch { /* older phones */ } }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false }, video: false });
    if (audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {});
    const a = audioCtx;
    const source = a.createMediaStreamSource(stream);
    const analyser = a.createAnalyser(); analyser.fftSize = 1024;
    const hp = a.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 380;
    const lp = a.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3600;
    const peak = a.createBiquadFilter(); peak.type = 'peaking'; peak.frequency.value = 1700; peak.Q.value = 1.1; peak.gain.value = 9;
    const shaper = a.createWaveShaper(); shaper.curve = megaphoneCurve(9); shaper.oversample = '2x';
    const comp = a.createDynamicsCompressor(); comp.threshold.value = -30; comp.ratio.value = 10; comp.attack.value = 0.003; comp.release.value = 0.15;
    const gate = a.createGain(); gate.gain.value = 0;
    const master = a.createGain(); master.gain.value = MEGA_GAIN;
    const outAnalyser = a.createAnalyser(); outAnalyser.fftSize = 2048;
    source.connect(analyser);
    source.connect(hp); hp.connect(lp); lp.connect(peak); peak.connect(shaper); shaper.connect(comp); comp.connect(gate);
    gate.connect(master); master.connect(outAnalyser); outAnalyser.connect(a.destination);
    Object.assign(mic, { state: 'on', stream, source, analyser, outAnalyser, gate, master,
      buf: new Float32Array(analyser.fftSize), fbuf: new Float32Array(outAnalyser.frequencyBinCount) });
  } catch (e) {
    console.warn('Microphone:', e && e.name);
    mic.state = 'denied';
  }
  updateChrome();
}

function stopMic() {
  if (mic.state !== 'on') return;
  for (const t of mic.stream.getTracks()) t.stop();
  try { mic.source.disconnect(); mic.master.disconnect(); mic.outAnalyser.disconnect(); } catch { /* already gone */ }
  Object.assign(mic, { state: 'off', stream: null, source: null, analyser: null, outAnalyser: null, gate: null, master: null });
}

// How loud the microphone hears it right now, in dB (-100 = silence).
function micLevel() {
  if (mic.state !== 'on') return -100;
  mic.analyser.getFloatTimeDomainData(mic.buf);
  let sum = 0;
  for (let i = 0; i < mic.buf.length; i++) sum += mic.buf[i] * mic.buf[i];
  return 10 * Math.log10(sum / mic.buf.length + 1e-10);
}

function setMegaphoneVoice(on) {
  if (mic.state !== 'on') return;
  const t = audioCtx.currentTime;
  // howl check: one tone far louder than everything else, for a few frames in a row
  mic.outAnalyser.getFloatFrequencyData(mic.fbuf);
  let max = -200, sum = 0, n = 0;
  for (let i = 8; i < mic.fbuf.length * 0.5; i++) { const v = mic.fbuf[i]; if (v > max) max = v; sum += v; n++; }
  const howling = max > -45 && max - sum / n > 38;
  mic.howl = howling ? mic.howl + 1 : Math.max(0, mic.howl - 1);
  if (mic.howl > 6) { mic.duckUntil = performance.now() + 1500; mic.howl = 0; }
  const duck = performance.now() < mic.duckUntil ? 0.3 : 1;
  mic.gate.gain.setTargetAtTime(on ? 1 : 0, t, on ? 0.015 : 0.12);
  mic.master.gain.setTargetAtTime(MEGA_GAIN * duck, t, 0.05);
}

// ---------------------------------------------------------------- the car: a 3D model that comes to life
// When the toy car is found, the 3D car (models/car.glb, the Nevera animation: 5 seconds) appears on it:
// a cyan hologram scans in from the ground up (0.3-1.5 s), turns into the real car in the toy's colours
// (1.6 s), revs and raises its wing, then launches away from you across the room (2.8-5 s).
// The animation is made in Blender; two invisible markers inside the model steer the hologram:
//   FX_Scan    - its height is the scan line; its size jumps when the car should turn solid.
//   FX_Forward - a point on the ground 5 car-metres ahead (gives the ground height).

const CAR_PAINT = { Paint: 0x2f8fe0, Rim: 0xe9edf2, Glass: 0x2a9aa8, Caliper: 0x111418 }; // the toy: blue, white wheels, teal glass
const CAR_END_S = 4.95;      // the model's last frame hides the car; stop just before it
const CAR_SCREEN = 0.95;     // how big the car is drawn: its length = this part of the screen's width, where the toy is.
                             // (The room's scale is a guess on a desk, so a size in centimetres would come out tiny.)
const CAR_HOLO_COLOR = new THREE.Color(0.05, 0.9, 1.6);
let GLTFLoaderClass = null;
let carModelPromise = null;
let car3d = null;
let carLights = null;

async function loadCarModel(url) {
  if (!carModelPromise) {
    carModelPromise = (async () => {
      if (!GLTFLoaderClass) ({ GLTFLoader: GLTFLoaderClass } = await import('./lib/three/loaders/GLTFLoader.js'));
      return new Promise((resolve, reject) => new GLTFLoaderClass().load(url, resolve, undefined, reject));
    })();
    carModelPromise.catch(() => { carModelPromise = null; });
  }
  return carModelPromise;
}

// Shiny paint needs something to reflect: a soft studio light made once (three.js RoomEnvironment).
async function carEnvironment() {
  if (carLights) return carLights;
  const { RoomEnvironment } = await import('./lib/three/environments/RoomEnvironment.js');
  const pmrem = new THREE.PMREMGenerator(xrRenderer);
  const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  // (the generator is kept: freeing it deletes GPU programs the camera renderer still switches back to)
  const hemi = new THREE.HemisphereLight(0xffffff, 0x445566, 1.2);
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(0.4, 1, 0.6);
  carLights = { env, hemi, sun };
  return carLights;
}

function carHologramMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: { color: { value: CAR_HOLO_COLOR }, scanY: { value: 0 }, baseY: { value: 0 }, carScale: { value: 1 }, time: { value: 0 } },
    vertexShader: `
      varying vec3 vWorld; varying vec3 vNormal;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `
      uniform vec3 color; uniform float scanY, baseY, carScale, time;
      varying vec3 vWorld; varying vec3 vNormal;
      void main() {
        float y = vWorld.y;
        if (y > scanY) discard;                                  // everything above the scan line is not there yet
        float s = max(carScale, 1e-5);
        float h = (y - baseY) / s;                               // height in car metres
        vec3 v = normalize(cameraPosition - vWorld);
        float fres = pow(1.0 - clamp(abs(dot(normalize(vNormal), v)), 0.0, 1.0), 2.0);
        float lines = step(0.5, fract(h * 40.0));
        float edge = 1.0 - clamp(((scanY - y) / s) / 0.05, 0.0, 1.0);
        float rnd = fract(sin(floor(time * 24.0) * 12.9898) * 43758.5453);
        float flick = 1.0 - 0.2 * step(0.93, rnd);
        float k = (0.06 + fres * 1.1 + lines * 0.35 + edge * 7.0) * flick * 0.35;
        gl_FragColor = vec4(color * k, 1.0);
      }`,
  });
}

async function showCar3D(item, newly) {
  removeCar3D();
  if (!xrScene || !xrCamera) return false;
  const token = {};
  car3d = { token, item, loading: true, start: 0, done: false, closing: 0 };
  const { point } = objectPoint();
  const camPos = xrCamera.position.clone();
  // which way the toy faces, from the camera picture right now (before the model has even loaded)
  let heading = null;
  try { const shot = grabSquare(256); if (shot) heading = carHeadingOnPlane(shot, 256, point.y); } catch (e) { console.warn('Car heading:', e); }
  let gltf, lights;
  try {
    [gltf, lights] = await Promise.all([loadCarModel(item.model), carEnvironment()]);
  } catch (e) {
    console.warn('Car model:', e);
    if (car3d && car3d.token === token) { car3d = null; showRewardActions(); }
    return false;
  }
  if (!car3d || car3d.token !== token) return false; // closed while loading

  const scene = gltf.scene.clone(true); // a fresh copy each time (the animation moves its parts)
  const clip = gltf.animations[0];
  // real and hologram materials for every part of the car
  const holo = carHologramMaterial();
  const parts = [];
  scene.traverse((o) => {
    if (!o.isMesh) return;
    if (o.name.startsWith('FX_')) { o.visible = false; return; }
    const real = o.material.clone();
    const tint = CAR_PAINT[real.name];
    if (tint !== undefined) real.color.setHex(tint);
    if (real.name === 'Paint') { real.metalness = 0.35; real.roughness = 0.28; }
    if (real.name === 'Glass') { real.transparent = true; real.opacity = 0.75; real.metalness = 0.1; real.roughness = 0.05; }
    if (real.name === 'Headlight' || real.name === 'Taillight') { real.emissive = real.color.clone(); real.emissiveIntensity = 1.5; }
    real.envMap = lights.env;
    real.envMapIntensity = 1.2;
    o.material = holo;
    o.renderOrder = 7;
    o.frustumCulled = false; // it moves far: never let three.js hide it early
    parts.push({ mesh: o, real });
  });

  // size: the model is a real car (about 4.7 m); draw it as long as the toy
  scene.updateMatrixWorld(true);
  const box = new THREE.Box3();
  for (const { mesh } of parts) box.expandByObject(mesh); // the car only, not the invisible markers
  const size = box.getSize(new THREE.Vector3());
  const halfView = 1 / Math.max(0.2, xrCamera.projectionMatrix.elements[0]); // tan of half the sideways view
  const viewWidth = 2 * Math.max(0.15, point.distanceTo(camPos)) * halfView;  // how wide the screen is at the toy
  const length = Math.max(item.modelLengthM || 0.08, (item.modelScreen || CAR_SCREEN) * viewWidth);
  const scale = length / Math.max(size.x, size.z, 1e-6);
  const holder = new THREE.Group();
  holder.add(scene);
  holder.scale.setScalar(scale);
  // on the toy, on its surface, and driving away from you (the model drives towards +X)
  holder.position.set(point.x, point.y - box.min.y * scale, point.z);
  const away = new THREE.Vector3(point.x - camPos.x, 0, point.z - camPos.z);
  if (away.lengthSq() < 1e-6) { xrCamera.getWorldDirection(away); away.y = 0; }
  if (heading && heading.dir) { away.copy(heading.dir); window.__carHeading = { dir: heading.dir.toArray().map((n) => Number(n.toFixed(2))), guessed: heading.guessed, along: Number(heading.along.toFixed(2)), conf: Number(heading.axis.conf.toFixed(2)) }; }
  else window.__carHeading = { dir: null };
  holder.rotation.y = Math.atan2(-away.z, away.x);   // drives the way the toy faces (or away from you if that can't be told)
  xrScene.add(holder, lights.hemi, lights.sun);

  const mixer = new THREE.AnimationMixer(scene);
  const action = mixer.clipAction(clip);
  action.setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();

  const points = new THREE.Sprite(new THREE.SpriteMaterial({ map: pointsTexture(newly, item.points), transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
  points.renderOrder = 8;
  points.visible = false;
  xrScene.add(points);

  Object.assign(car3d, {
    loading: false, holder, scene, mixer, action, holo, parts, points, scale, solid: false, minScan: Infinity,
    scan: scene.getObjectByName('FX_Scan'), forward: scene.getObjectByName('FX_Forward'),
    start: performance.now(), lastAt: performance.now(), base: holder.position.clone(),
  });
  return true;
}

const _cv = new THREE.Vector3(), _cs = new THREE.Vector3();
function updateCar3D() {
  const c = car3d;
  if (!c || c.loading) return;
  const now = performance.now();
  const dt = Math.min(0.1, (now - c.lastAt) / 1000);
  c.lastAt = now;
  const t = c.frozen !== undefined ? c.frozen : Math.min(CAR_END_S, (now - c.start) / 1000);
  c.mixer.setTime(t);
  c.holo.uniforms.time.value = t;

  // hologram -> real car when the scan marker grows
  if (c.scan) {
    c.scan.getWorldScale(_cs);
    const s = Math.abs(_cs.x);
    c.minScan = Math.min(c.minScan, s);
    const solid = s > c.minScan * 10;
    if (solid !== c.solid) {
      c.solid = solid;
      for (const p of c.parts) p.mesh.material = solid ? p.real : c.holo;
    }
    c.scan.getWorldPosition(_cv);
    c.holo.uniforms.scanY.value = _cv.y;
    c.holo.uniforms.baseY.value = c.base.y;
    c.holo.uniforms.carScale.value = c.scale;
  }

  // "+100" above the car while it revs, then it floats up and fades
  const p = c.points;
  const pt = (now - c.start) - 1700;
  if (pt > 0 && pt < 4200) {
    p.visible = true;
    const leave = Math.max(0, (pt - 3300) / 900);
    p.scale.setScalar(c.scale * 2.2 * easeOutBack(Math.min(1, pt / 600)));
    p.position.copy(c.base).add(_cv.set(0, c.scale * 2.6 + leave * 0.1, 0));
    p.material.opacity = 1 - leave;
  } else {
    p.visible = false;
  }

  // gone: show the buttons, and tidy up a moment later
  if (t >= CAR_END_S && !c.done) {
    c.done = true;
    c.holder.visible = false;
    if (rewardState && rewardState.car) showRewardActions();
  }
}

function closeCar3D() { removeCar3D(); }

function removeCar3D() {
  const c = car3d;
  car3d = null;
  if (!c || c.loading) return;
  c.mixer.stopAllAction();
  for (const o of [c.holder, c.points]) if (o.parent) o.parent.remove(o);
  if (carLights) { carLights.hemi.parent && carLights.hemi.parent.remove(carLights.hemi); carLights.sun.parent && carLights.sun.parent.remove(carLights.sun); }
  c.points.material.map.dispose();
  // the cloned materials are kept (they share GPU programs); the cloned geometry is shared with the loaded model
}


// ---------------------------------------------------------------- the kravata popping out of the real tie
// When the camera finds the rolled-up tie, a big purple 3D kravata (models/kravata.glb, the "Purple Kravata 3D"
// model) bursts out of it: it shoots up spinning in a spray of mosaic tiles, hangs there turning and swaying while
// the story is on screen, then spins faster and dives back into the real tie with a last burst. It follows the
// real tie like Penkala follows the pen (the same little tracker) and stands on the same table.
const TIE_POP_S = 0.95, TIE_HOLD_S = 6.2, TIE_DIVE_S = 1.0;       // timeline (seconds)
const TIE_SCREEN_H = 0.36;                                         // how tall it is drawn, as a part of the screen height
const TIE_TILES = 22;
let tie3d = null;
const glbCache = new Map();
async function loadGlb(url) {
  if (!glbCache.has(url)) {
    const pr = (async () => {
      if (!GLTFLoaderClass) ({ GLTFLoader: GLTFLoaderClass } = await import('./lib/three/loaders/GLTFLoader.js'));
      return new Promise((resolve, reject) => new GLTFLoaderClass().load(url, resolve, undefined, reject));
    })();
    pr.catch(() => glbCache.delete(url));
    glbCache.set(url, pr);
  }
  return glbCache.get(url);
}

async function showTie3D(item, newly) {
  removeTie3D();
  if (!xrScene || !xrCamera) return false;
  const token = {};
  tie3d = { token, loading: true };
  const { point } = objectPoint();
  const planeY = point.y;
  // lock onto the tie in the picture right away (the model may take a moment to load)
  const rgba = grabSquare(TRK_S);
  const trk = rgba ? trkInit(toGray(rgba, TRK_S)) : null;
  const at = point.clone();
  if (trk) { const [nx, ny] = squareToNdc(trk.x, trk.y, TRK_S); rayToPlane(nx, ny, planeY, at); }
  let gltf, lights;
  try {
    [gltf, lights] = await Promise.all([loadGlb(item.popModel), carEnvironment()]);
  } catch (e) {
    console.warn('Kravata model:', e);
    if (tie3d && tie3d.token === token) { tie3d = null; showRewardActions(); }
    return false;
  }
  if (!tie3d || tie3d.token !== token) return false;

  const model = gltf.scene.clone(true);
  const mats = [];
  model.traverse((o) => {
    if (!o.isMesh) return;
    if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals();
    const m = new THREE.MeshPhysicalMaterial({ map: o.material.map, roughness: 0.55, metalness: 0, sheen: 0.6, sheenRoughness: 0.5,
      sheenColor: new THREE.Color(0x9c7fe8), clearcoat: 0.15, clearcoatRoughness: 0.6, side: THREE.DoubleSide, transparent: true });
    if (m.map) m.map.colorSpace = THREE.SRGBColorSpace;
    m.envMap = lights.env; m.envMapIntensity = 1.1;
    o.material = m; o.renderOrder = 7; o.frustumCulled = false;
    mats.push(m);
  });
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3()), mid = box.getCenter(new THREE.Vector3());
  model.position.sub(mid);                            // turn about its own middle
  const spin = new THREE.Group(); spin.add(model);
  const holder = new THREE.Group(); holder.add(spin);
  // as tall as part of the screen at the tie's distance
  const dist = Math.max(0.2, Math.hypot(at.x - xrCamera.position.x, at.z - xrCamera.position.z));
  const halfH = 1 / Math.max(0.2, xrCamera.projectionMatrix.elements[5]);           // tan of half the upward view
  const height = TIE_SCREEN_H * 2 * halfH * Math.hypot(dist, xrCamera.position.y - planeY);
  const scale = height / Math.max(size.y, 1e-6);
  spin.scale.setScalar(scale);
  xrScene.add(holder, lights.hemi, lights.sun);

  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 0.45),
    new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false, opacity: 0, toneMapped: false }));
  shadow.rotation.x = -Math.PI / 2; shadow.renderOrder = 5;
  shadow.scale.setScalar(size.x * scale * 3.2);
  xrScene.add(shadow);

  const points = new THREE.Sprite(new THREE.SpriteMaterial({ map: pointsTexture(newly, item.points), transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
  points.renderOrder = 8; points.visible = false;
  xrScene.add(points);

  // mosaic tiles for the bursts
  const kinds = ['drop', 'leaf', 'quarter', 'half', 'circle', 'ring', 'square', 'dot'];
  const colours = [YS.astro, YS.marsh, YS.gold, YS.orange, YS.palinic, YS.gold];
  const bits = [];
  for (let i = 0; i < TIE_TILES; i++) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tileTexture(kinds[i % kinds.length], colours[i % colours.length]), transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    sp.renderOrder = 9; sp.visible = false;
    xrScene.add(sp);
    bits.push({ sp, t0: -1, life: 1, from: new THREE.Vector3(), vel: new THREE.Vector3(), size: 0.1, spin: 0 });
  }

  Object.assign(tie3d, { loading: false, item, holder, spin, model, mats, shadow, points, bits, scale, height, planeY,
    trk, trkAt: 0, at, atSmooth: at.clone(), start: performance.now(), lastAt: performance.now(), done: false, burst2: false });
  tieBurst(tie3d, 0, height * 0.9);
  return true;
}

// Sends the mosaic tiles flying out of the tie, starting at time t (seconds into the animation).
function tieBurst(c, t, reach) {
  for (const b of c.bits) {
    const a = Math.random() * Math.PI * 2, up = 0.6 + Math.random() * 1.4;
    b.t0 = t + Math.random() * 0.12; b.life = 0.9 + Math.random() * 0.8;
    b.vel.set(Math.cos(a), up, Math.sin(a)).normalize().multiplyScalar(reach * (0.9 + Math.random() * 1.1));
    b.size = c.height * (0.06 + Math.random() * 0.08); b.spin = (Math.random() - 0.5) * 8;
  }
}

const _tieR = new THREE.Vector3();
function updateTie3D() {
  const c = tie3d;
  if (!c || c.loading) return;
  const now = performance.now();
  const t = c.frozen !== undefined ? c.frozen : (now - c.start) / 1000;
  const dtf = Math.min(0.1, (now - c.lastAt) / 1000); c.lastAt = now;
  // follow the real tie (the tracker, a dozen times a second)
  if (c.trk && now - c.trkAt > TRK_EVERY_MS) {
    c.trkAt = now;
    const rgba = grabSquare(TRK_S);
    if (rgba) {
      trkStep(c.trk, toGray(rgba, TRK_S));
      if (c.trk.lost === 0) { const [nx, ny] = squareToNdc(c.trk.x, c.trk.y, TRK_S); rayToPlane(nx, ny, c.planeY, c.at); }
    }
  }
  c.atSmooth.lerp(c.at, 1 - Math.exp(-dtf / 0.08));
  const base = c.atSmooth, H = c.height;
  const hover = c.planeY + H * 0.5;                   // its middle hangs here: the tip of the blade just above the tie
  const end = TIE_POP_S + TIE_HOLD_S;
  let y, s, turn, fade = 1, tilt = 0;
  if (t < TIE_POP_S) {                                // 1. pops out, spinning up
    const k = t / TIE_POP_S;
    s = easeOutBack(Math.min(1, k * 1.15));
    y = c.planeY + (hover - c.planeY) * easeOutCubic(k);
    turn = (1 - easeOutCubic(k)) * Math.PI * 4;
  } else if (t < end) {                               // 2. hangs there: turns to show both sides, sways, bobs
    const h = t - TIE_POP_S;
    s = 1;
    y = hover + Math.sin(h * 1.8) * H * 0.025;
    turn = Math.sin(h * 0.9) * 1.1;
    tilt = Math.sin(h * 2.3) * 0.08;
  } else {                                            // 3. spins faster and dives back into the tie
    const k = Math.min(1, (t - end) / TIE_DIVE_S);
    const e = k * k;
    s = Math.max(0.001, 1 - e);
    y = hover + (c.planeY - hover) * e;
    turn = Math.sin(TIE_HOLD_S * 0.9) * 1.1 + e * Math.PI * 6;
    fade = 1 - Math.max(0, (k - 0.85) / 0.15);
    if (!c.burst2 && k > 0.8) { c.burst2 = true; tieBurst(c, t, H * 0.7); }
  }
  // face the phone, plus the turn
  const face = Math.atan2(xrCamera.position.x - base.x, xrCamera.position.z - base.z);
  c.holder.position.set(base.x, y, base.z);
  c.holder.rotation.set(0, face, 0);
  c.spin.rotation.set(0, turn, tilt);
  c.spin.scale.setScalar(c.scale * s);
  for (const m of c.mats) m.opacity = fade;
  c.shadow.position.set(base.x, c.planeY + 0.003, base.z);
  c.shadow.material.opacity = Math.min(1, s) * 0.8 * fade;

  // "+100" above it while it hangs there
  const pt = t - (TIE_POP_S + 0.2);
  if (pt > 0 && pt < 4.2) {
    const leave = Math.max(0, (pt - 3.3) / 0.9);
    c.points.visible = true;
    c.points.scale.setScalar(H * 0.34 * easeOutBack(Math.min(1, pt / 0.6)));
    _tieR.set(1, 0, 0).applyQuaternion(xrCamera.quaternion); _tieR.y = 0; _tieR.normalize();   // the screen's left, along the floor
    c.points.position.set(base.x - _tieR.x * H * 0.42, y + H * 0.25 + leave * H * 0.2, base.z - _tieR.z * H * 0.42);
    c.points.material.opacity = 1 - leave;
  } else c.points.visible = false;

  // the tiles
  for (const b of c.bits) {
    const bt = t - b.t0;
    if (b.t0 < 0 || bt < 0 || bt > b.life) { b.sp.visible = false; continue; }
    const k = bt / b.life;
    b.sp.visible = true;
    b.sp.position.set(base.x + b.vel.x * bt, c.planeY + H * 0.1 + b.vel.y * bt - 2.2 * H * bt * bt, base.z + b.vel.z * bt);
    b.sp.scale.setScalar(b.size * (k < 0.15 ? k / 0.15 : 1) * (1 - k * 0.4));
    b.sp.material.rotation = b.spin * bt;
    b.sp.material.opacity = 1 - Math.max(0, (k - 0.6) / 0.4);
  }

  if (t >= end + TIE_DIVE_S + 0.9 && !c.done) {
    c.done = true;
    c.holder.visible = false; c.shadow.visible = false;
    if (rewardState && rewardState.tie) showRewardActions();
  }
}

function removeTie3D() {
  const c = tie3d;
  tie3d = null;
  if (!c || c.loading) return;
  for (const o of [c.holder, c.shadow, c.points, ...c.bits.map((b) => b.sp)]) if (o.parent) o.parent.remove(o);
  if (carLights && !car3d) { carLights.hemi.parent && carLights.hemi.parent.remove(carLights.hemi); carLights.sun.parent && carLights.sun.parent.remove(carLights.sun); }
  c.points.material.map.dispose(); c.shadow.geometry.dispose(); c.shadow.material.map.dispose();
  // the materials are kept alive (shared GPU programs); the model's geometry is shared with the loaded file
}

// ---------------------------------------------------------------- mosaic stickers on the floor and walls
// All the time, pieces of the Youth Speak mosaic (drop, leaf, quarter, half, circle, ring, square, dot) in the
// identity colours pop up on the floor and on the walls around you, stay a few seconds and fade away.
// Floor: anywhere the camera sees the floor. Walls: the wall the agenda is on (once placed), and any other
// surface the room tracking has found points on. Decoration only.

const TILE_EVERY_MS = 900;          // a new sticker about this often ...
const TILE_MAX = 12;                // ... with at most this many at a time
const TILE_LIFE_MS = [3500, 6500];  // how long one stays
const TILE_SIZE_M = [0.14, 0.32];   // how big (metres)
const TILE_KINDS = ['drop', 'leaf', 'quarter', 'half', 'circle', 'ring', 'square', 'dot'];
const TILE_COLOURS = [YS.astro, YS.marsh, YS.gold, YS.orange, YS.palinic, YS.astro, YS.gold];

const tiles = { list: [], lastAt: 0, textures: new Map(), geo: null };
const _tr = new THREE.Raycaster(), _tn = new THREE.Vector2(), _tp = new THREE.Plane(), _tq = new THREE.Vector3();

function tileTexture(kind, colour) {
  const key = kind + colour;
  let t = tiles.textures.get(key);
  if (!t) {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    tile(c.getContext('2d'), kind, 8, 8, 112, colour, 0);
    t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    tiles.textures.set(key, t);
  }
  return t;
}

const pick = (a) => a[Math.floor(Math.random() * a.length)];
const between = ([a, b]) => a + Math.random() * (b - a);

// A spot for a new sticker: on the floor, or on a wall, somewhere the camera is looking. null = none found.
function tileSpot() {
  const cam = xrCamera.position;
  xrCamera.updateMatrixWorld();
  xrCamera.projectionMatrixInverse.copy(xrCamera.projectionMatrix).invert();
  const wall = Math.random() < 0.45;
  if (wall) {
    const sx = Math.random() * 0.8 + 0.1, sy = Math.random() * 0.6 + 0.15; // screen, 0..1 from the top left
    _tn.set(sx * 2 - 1, -(sy * 2 - 1));
    _tr.setFromCamera(_tn, xrCamera);
    // the agenda's wall, if it is placed
    if (placed && placedGroup) {
      const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(placedGroup.quaternion);
      _tp.setFromNormalAndCoplanarPoint(normal, placedGroup.position);
      if (_tr.ray.intersectPlane(_tp, _tq) && _tq.distanceTo(cam) > 0.6 && _tq.distanceTo(cam) < 7 && _tq.y > 0.2 && _tq.y < 2.6) {
        return { pos: _tq.clone().addScaledVector(normal, 0.01), normal };
      }
    }
    // any other surface the tracking has points on
    try {
      const hits = window.XR8.XrController.hitTest(sx, sy, ['FEATURE_POINT']) || [];
      const h = hits.map((x) => new THREE.Vector3(x.position.x, x.position.y, x.position.z))
        .filter((p) => p.distanceTo(cam) > 0.6 && p.distanceTo(cam) < 6 && p.y > 0.3)[0];
      if (h) {
        const normal = new THREE.Vector3(cam.x - h.x, 0, cam.z - h.z).normalize(); // stuck flat, facing you
        return { pos: h, normal };
      }
    } catch { /* no hit test: use the floor */ }
  }
  // the floor: a random spot in the lower part of the screen
  for (let i = 0; i < 4; i++) {
    _tn.set(Math.random() * 1.8 - 0.9, -(Math.random() * 0.75 + 0.1));
    _tr.setFromCamera(_tn, xrCamera);
    const g = floorPoint(_tr.ray.origin, _tr.ray.direction);
    if (g && g.distanceTo(cam) > 0.7 && g.distanceTo(cam) < 6) return { pos: g.setY(0.004), normal: new THREE.Vector3(0, 1, 0) };
  }
  return null;
}

function spawnTile(now) {
  const spot = tileSpot();
  if (!spot) return;
  if (!tiles.geo) tiles.geo = new THREE.PlaneGeometry(1, 1);
  const m = new THREE.Mesh(tiles.geo, new THREE.MeshBasicMaterial({
    map: tileTexture(pick(TILE_KINDS), pick(TILE_COLOURS)), transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, opacity: 0,
  }));
  m.renderOrder = 0;
  m.position.copy(spot.pos);
  m.lookAt(_tq.copy(spot.pos).add(spot.normal));  // the plane faces out of the surface
  m.rotateZ(Math.floor(Math.random() * 4) * Math.PI / 2); // tiles turn in quarter steps, like the mosaic
  xrScene.add(m);
  tiles.list.push({ mesh: m, born: now, life: between(TILE_LIFE_MS), size: between(TILE_SIZE_M), spin: (Math.random() - 0.5) * 0.4 });
}

function updateTiles() {
  if (!xrScene || !xrCamera || document.hidden) return;
  const now = performance.now();
  const calm = tracking === 'NORMAL' || trackingReady();
  if (calm && now - tiles.lastAt > TILE_EVERY_MS && tiles.list.length < TILE_MAX) {
    tiles.lastAt = now;
    spawnTile(now);
  }
  for (let i = tiles.list.length - 1; i >= 0; i--) {
    const t = tiles.list[i];
    const age = now - t.born;
    if (age > t.life) {
      xrScene.remove(t.mesh);
      t.mesh.material.dispose();
      tiles.list.splice(i, 1);
      continue;
    }
    const pop = easeOutBack(Math.min(1, age / 420));
    const fade = Math.min(1, (t.life - age) / 500);
    t.mesh.scale.setScalar(t.size * Math.max(0.001, pop) * (0.75 + 0.25 * fade));
    t.mesh.material.opacity = Math.min(1, age / 200) * fade * 0.95;
    t.mesh.rotateZ(t.spin * 0.016);
  }
}

// ---------------------------------------------------------------- found an object: the reward
// The object's character (for the pen: Slavoljub Penkala) appears in the room next to the object (see above)
// and speaks, with subtitles fixed at the bottom of the screen, and the points pop up above his head.
// If the room view is not available, he appears at the bottom of the screen instead. The points are added straight away (once per object).
// The animation is stored like the logo: the picture on the left half, a cut-out matte on the right half,
// so he appears without the black background on every phone.

let rewardOpen = false;
let rewardState = null;   // { item, video, raf, lastTime }
const characterVideos = new Map();
let rewardScratch = null;

function characterVideo(item) {
  const c = item && item.character;
  if (!c || !c.video) return null;
  let v = characterVideos.get(item.id);
  if (!v) {
    v = document.createElement('video');
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.preload = 'auto';
    v.src = c.video;
    characterVideos.set(item.id, v);
  }
  return v;
}

// iPhone only plays a video with sound if it was started by a tap once. Do that (muted, for a moment)
// on the taps that come before a find: Start and "Find the objects".
function unlockCharacterVideos() {
  if (!content) return;
  for (const item of content.hunt) {
    const v = characterVideo(item);
    if (!v || v.dataset.unlocked) continue;
    v.muted = true;
    const p = v.play();
    if (p) p.then(() => { v.pause(); v.currentTime = 0; v.dataset.unlocked = '1'; }).catch(() => {});
  }
}

function setRewardLine(text) {
  const line = $('#reward-line');
  if (line.textContent === text) return;
  line.textContent = text;
  $('#reward-subs').classList.toggle('empty', !text);
}

function showReward(item) {
  const newly = claim(item);
  closeSheet();
  if (rewardState) closeReward(false);
  rewardOpen = true;
  const c = item.character || {};
  $('#reward-kicker').textContent = newly ? 'You found' : 'Found again';
  $('#reward-title').textContent = item.name;
  $('#points-plus').textContent = newly ? `+${item.points}` : '✓';
  $('#points-label').textContent = newly ? 'points' : 'already counted';
  $('#reward-total').textContent = `Your points: ${score()}`;
  $('#reward-who').textContent = c.name || item.name;
  $('#reward-who').hidden = !c.name;
  $('#reward-actions').hidden = true;
  $('#reward-sound').hidden = true;
  $('#reward-skip').hidden = false;
  $('#reward-subs').hidden = false;
  setRewardLine('');
  const reward = $('#reward');
  reward.hidden = false;
  reward.classList.remove('in');
  void reward.offsetWidth; // restart the entrance animations
  reward.classList.add('in');
  updateChrome();

  const canvas = $('#reward-canvas');
  if (item.popModel) {
    // The kravata: a 3D tie pops out of the real one; the line and fact stay on screen.
    reward.classList.add('ar');
    canvas.hidden = true;
    rewardState = { item, video: null, raf: 0, lastTime: -1, inRoom: true, tie: true };
    setRewardLine([item.line, item.fact].filter(Boolean).join('  '));
    showTie3D(item, newly);
    return;
  }
  if (item.model) {
    // A 3D model with its own animation (the car): it plays in the room, the line and fact stay on screen.
    reward.classList.add('ar');
    canvas.hidden = true;
    rewardState = { item, video: null, raf: 0, lastTime: -1, inRoom: true, car: true };
    setRewardLine([item.line, item.fact].filter(Boolean).join('  '));
    showCar3D(item, newly);
    return;
  }
  const v = characterVideo(item);
  const inRoom = Boolean(v) && showCharacter3D(item, v, newly);
  reward.classList.toggle('ar', inRoom);
  canvas.hidden = !v || inRoom;
  rewardState = { item, video: v, raf: 0, lastTime: -1, inRoom };
  if (!v) {
    // No character video yet: show the object's line and fact instead.
    setRewardLine([item.line, item.fact].filter(Boolean).join('  '));
    setTimeout(() => { if (rewardState && rewardState.item === item) showRewardActions(); }, 1800);
    return;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  try { v.currentTime = 0; } catch { /* not loaded yet: starts at 0 */ }
  v.muted = false;
  v.onended = () => { setRewardLine(''); showRewardActions(); };
  v.onerror = () => { canvas.hidden = true; closeCharacter3D(); setRewardLine([item.line, item.fact].filter(Boolean).join('  ')); showRewardActions(); };
  v.play().catch(() => {
    // Sound not allowed without a tap: play silently and offer a sound button.
    v.muted = true;
    $('#reward-sound').hidden = false;
    v.play().catch(() => { showRewardActions(); });
  });
  const tick = () => {
    if (!rewardState || rewardState.video !== v) return;
    if (!inRoom) drawCharacterFrame(v, canvas);
    const t = v.currentTime;
    const cue = (c.subtitles || []).find((q) => t >= q.start && t < q.end);
    setRewardLine(cue ? cue.text : '');
    rewardState.raf = requestAnimationFrame(tick);
  };
  rewardState.raf = requestAnimationFrame(tick);
}

// Rebuilds one frame with a see-through background from the two halves of the video.
function drawCharacterFrame(v, canvas) {
  if (v.readyState < 2 || !v.videoWidth) return;
  if (rewardState.lastTime === v.currentTime) return;
  rewardState.lastTime = v.currentTime;
  const w = v.videoWidth / 2, h = v.videoHeight;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  if (!rewardScratch) rewardScratch = document.createElement('canvas');
  rewardScratch.width = w * 2; rewardScratch.height = h;
  const sctx = rewardScratch.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(v, 0, 0, w * 2, h);
  const src = sctx.getImageData(0, 0, w * 2, h).data;
  const ctx = canvas.getContext('2d');
  const out = ctx.createImageData(w, h);
  const dst = out.data;
  for (let y = 0, o = 0; y < h; y++) {
    let i = y * w * 8, j = i + w * 4;
    for (let x = 0; x < w; x++, i += 4, j += 4, o += 4) {
      dst[o] = src[i]; dst[o + 1] = src[i + 1]; dst[o + 2] = src[i + 2];
      const a = src[j];
      dst[o + 3] = a < 8 ? 0 : a > 247 ? 255 : a;
    }
  }
  ctx.putImageData(out, 0, 0);
}

function showRewardActions() {
  $('#reward-subs').hidden = !$('#reward-line').textContent; // no empty box once he has finished
  $('#reward-skip').hidden = true;
  $('#reward-sound').hidden = true;
  $('#reward-actions').hidden = false;
}

function closeReward(refresh = true) {
  if (rewardState) {
    cancelAnimationFrame(rewardState.raf);
    if (rewardState.video) { rewardState.video.pause(); rewardState.video.onended = null; rewardState.video.onerror = null; }
    cooldown(rewardState.item);
  }
  rewardState = null;
  rewardOpen = false;
  closeCharacter3D();
  closeCar3D();
  removeTie3D();
  $('#reward').hidden = true;
  if (refresh) updateChrome();
}

function skipReward() {
  if (!rewardState) return;
  cancelAnimationFrame(rewardState.raf);
  if (rewardState.video) rewardState.video.pause();
  setRewardLine('');
  showRewardActions();
}

function cooldown(item) {
  discoveryCooldown.set(item.id, Date.now() + 10000);
}

function openHunt() {
  const found = content.hunt.filter(isFound).length;
  if (modelState === 'none') ensureModel(); // start loading early, without blocking the sheet
  const list = el('ul', { class: 'list' });
  for (const item of content.hunt) {
    const done = isFound(item);
    list.append(el('li', { class: done ? 'done' : '' },
      el('span', {}, `${done ? '✓' : '?'}  ${item.name}`),
      el('span', { class: 'pts' }, `${item.points} pts`),
    ));
  }
  openSheet('hunt', null,
    el('h2', {}, 'Scavenger hunt'),
    el('p', {}, 'Find the hidden objects around the venue and point your camera at them.'),
    el('p', { class: 'big' }, `Your points: ${score()}   |   Found: ${found} of ${content.hunt.length}`),
    list,
    modelState === 'missing'
      ? el('p', { class: 'note' }, 'The object detector has not been added yet. See the README: "Train the pen detector".')
      : modelState === 'error'
        ? el('button', { class: 'btn primary', onclick: () => { modelState = 'none'; startScanning(); } }, 'Try loading the object detector again')
        : el('button', { class: 'btn primary', onclick: startScanning }, 'Find the objects (start scanning)'),
    el('button', { class: 'btn', onclick: openLeaderboard }, 'Live leaderboard'),
    el('button', { class: 'btn', onclick: closeSheet }, 'Close'),
    el('button', { class: 'btn small', onclick: () => { resetProgress(); openHunt(); } }, 'Reset progress (testing)'),
  );
}

// ---------------------------------------------------------------- the live leaderboard (Firebase Firestore)
// Every player picks a nickname once. Their points are saved in a free Firebase database (Cloud Firestore,
// collection "scores", one entry per phone), and the leaderboard shows the top players from every phone,
// refreshing every few seconds while it is open. It talks to Firestore's web address directly (REST), so no
// extra library is needed. The project and web key are in content.json -> leaderboard; while those are empty
// the leaderboard shows the sample players instead.

const BOARD_REFRESH_MS = 6000;
const BOARD_TOP = 25;
const NAME_MAX = 18;

const board = { timer: 0, rows: null, error: '', sending: null };

const boardConfig = () => {
  const c = content && content.leaderboard;
  return c && c.projectId && c.apiKey ? c : null;
};
const boardUrl = (path) => {
  const c = boardConfig();
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(c.projectId)}/databases/(default)/documents${path}`;
};

// One id per phone (stays on this phone), used as the player's entry in the database.
function playerId() {
  let id = store.get('ysf_player', '');
  if (!id) {
    const a = new Uint8Array(10);
    crypto.getRandomValues(a);
    id = Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
    store.set('ysf_player', id);
  }
  return id;
}
const playerName = () => store.get('ysf_name', '');

const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);

// Saves this phone's name and points (when a name is set). Quietly retried on the next change if offline.
async function sendScore() {
  const c = boardConfig();
  const name = playerName();
  if (!c || !name) return;
  const fields = {
    name: { stringValue: name },
    points: { integerValue: String(score()) },
    found: { integerValue: String(content.hunt.filter(isFound).length) },
    updated: { timestampValue: new Date().toISOString() },
  };
  const mask = Object.keys(fields).map((f) => `updateMask.fieldPaths=${f}`).join('&');
  board.sending = fetch(`${boardUrl(`/scores/${playerId()}`)}?${mask}&key=${encodeURIComponent(c.apiKey)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  }).then((r) => { if (!r.ok) throw new Error(`save ${r.status}`); })
    .catch((e) => console.warn('Leaderboard:', e.message));
  return board.sending;
}

async function fetchBoard() {
  const c = boardConfig();
  const r = await fetch(`${boardUrl(':runQuery')}?key=${encodeURIComponent(c.apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'scores' }],
      orderBy: [{ field: { fieldPath: 'points' }, direction: 'DESCENDING' }],
      limit: BOARD_TOP,
    } }),
  });
  if (!r.ok) throw new Error(`load ${r.status}`);
  const me = playerId();
  return (await r.json()).filter((x) => x.document).map((x) => ({
    name: cleanName(x.document.fields.name && x.document.fields.name.stringValue) || 'Player',
    points: Number(x.document.fields.points && x.document.fields.points.integerValue) || 0,
    you: x.document.name.endsWith(`/${me}`),
  }));
}

function boardList(rows) {
  const list = el('ul', { class: 'list board' });
  rows.forEach((r, i) => list.append(el('li', { class: r.you ? 'you done' : '' },
    el('span', {}, `${i + 1}.  ${r.name}${r.you ? '  (you)' : ''}`),
    el('span', { class: 'pts' }, `${r.points} pts`),
  )));
  return list;
}

function nameForm(after) {
  const input = el('input', { type: 'text', maxlength: String(NAME_MAX), placeholder: 'Your nickname', autocomplete: 'nickname', value: playerName() });
  input.className = 'name-input';
  const save = async () => {
    const n = cleanName(input.value);
    if (!n) { input.focus(); return; }
    store.set('ysf_name', n);
    await sendScore();
    after();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  return el('div', { class: 'name-form' }, input, el('button', { class: 'btn primary', onclick: save }, 'Save name'));
}

function stopBoardRefresh() { clearInterval(board.timer); board.timer = 0; }

function openLeaderboard() {
  stopBoardRefresh();
  const live = boardConfig();
  if (!live) {
    const rows = [...content.sampleLeaderboard.map((r) => ({ ...r, you: false })), { name: playerName() || 'You', points: score(), you: true }];
    rows.sort((a, b) => (b.points - a.points) || (Number(b.you) - Number(a.you)));
    openSheet('leaderboard', null,
      el('h2', {}, 'Leaderboard'),
      el('p', { class: 'muted' }, 'Sample players: the live leaderboard is switched on in content.json (leaderboard).'),
      boardList(rows),
      el('button', { class: 'btn primary', onclick: openHunt }, 'Back to the hunt'),
      el('button', { class: 'btn', onclick: closeSheet }, 'Close'));
    return;
  }
  if (!playerName()) {
    openSheet('leaderboard', null,
      el('h2', {}, 'Live leaderboard'),
      el('p', {}, 'Pick a nickname to join the leaderboard. Everyone at the forum can see it.'),
      nameForm(openLeaderboard),
      el('button', { class: 'btn', onclick: openHunt }, 'Back to the hunt'));
    return;
  }
  const status = el('p', { class: 'muted' }, 'Loading…');
  const holder = el('div', {});
  const draw = async () => {
    try {
      if (board.sending) await board.sending;
      const rows = await fetchBoard();
      if (!currentSheet || currentSheet.kind !== 'leaderboard') return;
      if (!rows.some((r) => r.you) && score() > 0) rows.push({ name: playerName(), points: score(), you: true });
      holder.replaceChildren(rows.length ? boardList(rows) : el('p', {}, 'No scores yet. Be the first!'));
      status.textContent = `Live · ${rows.length} player${rows.length === 1 ? '' : 's'}`;
    } catch (e) {
      status.textContent = 'Could not reach the leaderboard. Check the connection; it tries again by itself.';
    }
  };
  openSheet('leaderboard', null,
    el('h2', {}, 'Live leaderboard'),
    status,
    holder,
    el('p', { class: 'muted small' }, `You are "${playerName()}" with ${score()} points.`),
    el('button', { class: 'btn primary', onclick: openHunt }, 'Back to the hunt'),
    el('button', { class: 'btn', onclick: () => openSheet('leaderboard', null, el('h2', {}, 'Change your nickname'), nameForm(openLeaderboard)) }, 'Change nickname'),
    el('button', { class: 'btn', onclick: closeSheet }, 'Close'));
  sendScore();
  draw();
  board.timer = setInterval(() => {
    if (!currentSheet || currentSheet.kind !== 'leaderboard') { stopBoardRefresh(); return; }
    draw();
  }, BOARD_REFRESH_MS);
}

// ---------------------------------------------------------------- directions (2D map + steps)

function directionSteps(s) {
  const steps = ['Stand with your back to the agenda.'];
  if (s.ahead > 0) steps.push(`Walk about ${s.ahead} m straight ahead.`);
  if (s.side) steps.push(`${s.ahead > 0 ? 'Turn' : 'Go'} ${s.side > 0 ? 'right' : 'left'} and walk about ${Math.abs(s.side)} m.`);
  steps.push(`${s.room} is there.`);
  return steps;
}

function svg(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function buildMap(target) {
  const pts = content.sessions.map((s) => ({ x: s.side || 0, y: s.ahead || 0 }));
  const xs = [0, ...pts.map((p) => p.x)];
  const ys = [0, ...pts.map((p) => p.y)];
  const minX = Math.min(...xs) - 3, maxX = Math.max(...xs) + 3;
  const maxY = Math.max(...ys) + 2.5, minY = -1.5;
  const W = 340, scale = W / (maxX - minX), H = Math.round((maxY - minY) * scale);
  const X = (x) => (x - minX) * scale;
  const Y = (y) => H - (y - minY) * scale;

  const map = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'map', role: 'img', 'aria-label': `Map from the agenda to ${content.sessions[target].room}` });
  // 1 m grid
  for (let gx = Math.ceil(minX); gx <= maxX; gx++) map.append(svg('line', { x1: X(gx), y1: 0, x2: X(gx), y2: H, stroke: '#e6deff', 'stroke-width': 1 }));
  for (let gy = Math.ceil(minY); gy <= maxY; gy++) map.append(svg('line', { x1: 0, y1: Y(gy), x2: W, y2: Y(gy), stroke: '#e6deff', 'stroke-width': 1 }));
  // wall with the poster
  map.append(svg('line', { x1: 0, y1: Y(0), x2: W, y2: Y(0), stroke: '#371a69', 'stroke-width': 3 }));
  map.append(svg('rect', { x: X(0) - 14, y: Y(0) - 3, width: 28, height: 9, fill: '#371a69' }));
  const posterLabel = svg('text', { x: X(0), y: Y(0) + 24, 'text-anchor': 'middle', 'font-size': 12, fill: '#6e5f99' });
  posterLabel.textContent = 'Agenda (start)';
  map.append(posterLabel);

  // route
  const s = content.sessions[target];
  const route = `M${X(0)} ${Y(0.6)} L${X(0)} ${Y(s.ahead || 0)} L${X(s.side || 0)} ${Y(s.ahead || 0)}`;
  map.append(svg('path', { d: route, fill: 'none', stroke: '#7552cc', 'stroke-width': 4, 'stroke-dasharray': '8 6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  map.append(svg('circle', { cx: X(0), cy: Y(0.6), r: 6, fill: '#7552cc' }));

  // rooms
  content.sessions.forEach((r, i) => {
    const on = i === target;
    map.append(svg('circle', { cx: X(r.side || 0), cy: Y(r.ahead || 0), r: on ? 9 : 6, fill: on ? '#7552cc' : '#ad8aff' }));
    const label = svg('text', { x: X(r.side || 0), y: Y(r.ahead || 0) - 14, 'text-anchor': 'middle', 'font-size': on ? 14 : 12, 'font-weight': on ? 700 : 400, fill: on ? '#371a69' : '#6e5f99' });
    label.textContent = r.room;
    map.append(label);
  });
  return map;
}


// ---------------------------------------------------------------- AR directions with QR signs
// "Directions to the room" on a brief starts AR directions when the room is on the floor plan
// (content.json -> navigation). Scan the nearest Youth Speak sign: its QR code says which spot it is,
// and its four corners tell the app exactly where the sign hangs and which way it faces. That ties the
// floor plan to the room the phone is tracking. A row of glowing arrows then lies on the floor along the
// route and pulses towards the door; it stays where it is until you scan the next sign, which redraws it.
// Rooms that are not on the plan keep the 2D map.

const NAV_SCAN_MS = 220;        // how often the camera picture is checked for a QR code while scanning
const NAV_RESCAN_MS = 450;      // ... and while walking (any sign you pass corrects the position)
const NAV_CARROT_M = 2.2;       // the arrow points at the spot on the route this far ahead of you
const NAV_ARRIVE_M = 1.3;       // "You've arrived" when this close to the door
const NAV_OFFROUTE_M = 4;       // further than this from the route = ask to scan a sign again
const ARROW_AHEAD_M = 1.6, ARROW_BELOW_M = 0.35;

const nav = {
  active: false, phase: 'off',  // off | scan | guide | arrived
  sessionIndex: -1, room: '', destNode: '',
  spot: null, transform: null, route: null, length: 0, remaining: 0, offRoute: false,
  pending: null, lastAnchorAt: 0, arrivedAt: 0, hint: '', lost: false, lastCam: null, floorAnchor: false,
  floorY: 0, rescanUntil: 0, hist: [], lastRemaining: null, lastRemAt: 0, sawNormal: false, badSince: 0,
  arrow: null, label: null, labelText: '', card: null,
  trail: null, trailItems: [], trailCount: 0, trailPts: [], trailLens: [], trailRing: null, trailBuiltAt: 0,
};
let qrWorker = null, qrState = 'none', qrBusy = false, qrBusySince = 0, qrLastGrab = 0, qrScratch = null, qrRequest = null, qrRequestId = 0;
let flashText = '', flashUntil = 0;
const spotFromLink = (() => { try { return new URLSearchParams(location.search).get('spot'); } catch { return null; } })();

function flash(text, ms = 2600) {
  flashText = text;
  flashUntil = Date.now() + ms;
  updateChrome();
  setTimeout(updateChrome, ms + 50);
}

const navData = () => (content && content.navigation) || null;
const navDestFor = (room) => { const n = navData(); return n && n.rooms ? n.rooms[room] : null; };

function openDirections(index) {
  const s = content.sessions[index];
  if (running && navDestFor(s.room)) startNavigation(index);
  else openMapDirections(index);
}

function startNavigation(index) {
  const s = content.sessions[index];
  closeSheet();
  if (agendaOpen) closeAgenda();
  Object.assign(nav, { active: true, phase: 'scan', sessionIndex: index, room: s.room, destNode: navDestFor(s.room), spot: null, transform: null, route: null, offRoute: false, pending: null, hint: '' });
  ensureQrWorker();
  ensureNavObjects();
  if (nav.trail) nav.trail.visible = false;
  nav.lost = false; nav.lastCam = null;
  flash('Look at the floor for the Youth Speak QR code', 5000);
  if (placedGroup) placedGroup.visible = false; // the agenda waits on its wall while you walk
  updateChrome();
}

function stopNavigation() {
  Object.assign(nav, { active: false, phase: 'off', route: null, transform: null, pending: null, rescanUntil: 0, lost: false });
  if (nav.arrow) nav.arrow.visible = false;
  if (nav.trail) nav.trail.visible = false;
  if (nav.label) nav.label.visible = false;
  if (nav.card) nav.card.visible = false;
  if (placedGroup && placed) placedGroup.visible = true;
  closeSheet();
  updateChrome();
}

function ensureQrWorker() {
  if (qrWorker) return;
  qrState = 'loading';
  try { qrWorker = new Worker('qr-worker.js?v=30'); } catch (e) { console.warn('QR reader:', e); qrState = 'error'; return; }
  qrWorker.onmessage = (e) => {
    const msg = e.data;
    qrBusy = false;
    if (qrState !== 'ready') { qrState = 'ready'; updateChrome(); }
    if (msg.type === 'qr' && msg.found) handleQr(msg.found, msg.id);
    window.__lastQr = msg.found ? { text: msg.found.text, ms: msg.ms } : { text: null, ms: msg.ms };
  };
  qrWorker.onerror = (e) => { console.warn('QR worker error:', e.message); qrState = 'error'; updateChrome(); };
}

// The whole camera picture as the screen shows it (a QR code anywhere on the screen is found, not just in the middle).
function grabQrFrame() {
  const now = Date.now();
  if (qrBusy && now - qrBusySince > 3000) qrBusy = false;
  const every = nav.phase === 'scan' ? NAV_SCAN_MS : NAV_RESCAN_MS;
  if (!qrWorker || qrBusy || now - qrLastGrab < every || nav.phase === 'arrived' || currentSheet) return;
  const v = cameraVideo;
  if (!v || v.readyState < 2 || !v.videoWidth || !xrCamera) return;
  qrLastGrab = now;
  const W = window.innerWidth, H = window.innerHeight, vw = v.videoWidth, vh = v.videoHeight;
  const scale = Math.max(W / vw, H / vh);
  const srcW = W / scale, srcH = H / scale;     // the part of the video the screen shows, in video pixels
  const k = Math.min(1, 720 / Math.max(srcW, srcH));
  const Sw = Math.max(160, Math.round(srcW * k)), Sh = Math.max(160, Math.round(srcH * k));
  if (!qrScratch) qrScratch = document.createElement('canvas');
  qrScratch.width = Sw; qrScratch.height = Sh;
  const ctx = qrScratch.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(v, (vw - srcW) / 2, (vh - srcH) / 2, srcW, srcH, 0, 0, Sw, Sh);
  const pixels = ctx.getImageData(0, 0, Sw, Sh).data.buffer;
  xrCamera.updateMatrixWorld();
  qrRequest = {
    id: ++qrRequestId, Sw, Sh, W, H,
    world: xrCamera.matrixWorld.clone(),
    projInv: xrCamera.projectionMatrix.clone().invert(),
    camPos: new THREE.Vector3().setFromMatrixPosition(xrCamera.matrixWorld),
  };
  qrBusy = true;
  qrBusySince = now;
  qrWorker.postMessage({ pixels, w: Sw, h: Sh, id: qrRequest.id }, [pixels]);
}

function parseSpot(text) {
  const t = String(text || '').trim();
  try { const u = new URL(t); const s = u.searchParams.get('spot'); if (s) return { id: s, floor: u.searchParams.get('floor') === '1' }; } catch { /* not a link */ }
  const m = t.match(/^YS-SPOT:(\w+)$/i);
  return m ? { id: m[1], floor: false } : null;
}

// Solve the 3x3 homography that maps the sign's corners (metres on the sign) to where the camera sees them.
function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = src[i], [x, y] = dst[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  }
  for (let c = 0; c < 8; c++) {                 // Gaussian elimination with pivoting
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  return [...b.map((v, i) => v / A[i][i]), 1];
}

// Where the sign is in the room: its centre and the direction it faces (out of the wall).
function qrPose(req, corners, size) {
  const h = size / 2;
  const U = [[-h, h], [h, h], [h, -h], [-h, -h]];     // top-left, top-right, bottom-right, bottom-left
  const Q = corners.map(([cx, cy]) => {
    const sx = (cx / req.Sw) * req.W;
    const sy = (cy / req.Sh) * req.H;
    const p = new THREE.Vector3((sx / req.W) * 2 - 1, -((sy / req.H) * 2 - 1), 0.5).applyMatrix4(req.projInv);
    return [p.x / -p.z, p.y / -p.z];
  });
  const Hm = homography(U, Q);
  if (!Hm) return null;
  const h1 = [Hm[0], Hm[3], Hm[6]], h2 = [Hm[1], Hm[4], Hm[7]], h3 = [Hm[2], Hm[5], Hm[8]];
  let lam = 2 / (Math.hypot(...h1) + Math.hypot(...h2));
  if (h3[2] * lam < 0) lam = -lam;
  const r1 = h1.map((v) => v * lam), r2 = h2.map((v) => v * lam), t = h3.map((v) => v * lam);
  const [tl, tr, br, bl] = U.map(([u, v]) => new THREE.Vector3(
    r1[0] * u + r2[0] * v + t[0], r1[1] * u + r2[1] * v + t[1], -(r1[2] * u + r2[2] * v + t[2]),
  ).applyMatrix4(req.world));
  const centre = tl.clone().add(tr).add(br).add(bl).multiplyScalar(0.25);
  const right = tr.clone().sub(tl).add(br.clone().sub(bl)).multiplyScalar(0.5);
  const up = tl.clone().sub(bl).add(tr.clone().sub(br)).multiplyScalar(0.5);
  const normal = new THREE.Vector3().crossVectors(right, up).normalize();
  if (normal.dot(req.camPos.clone().sub(centre)) < 0) normal.negate();
  const dist = centre.distanceTo(req.camPos);
  const ratio = right.length() / Math.max(1e-6, up.length());
  if (!(dist > 0.2 && dist < 8) || ratio < 0.6 || ratio > 1.6) return null;
  const upDir = up.clone().normalize();
  return { centre, normal, up: upDir, dist };
}

function handleQr(found, id) {
  const req = qrRequest;
  if (!req || req.id !== id || !nav.active) return;
  const n = navData();
  const parsed = parseSpot(found.text);
  const spotId = parsed && parsed.id, floor = Boolean(parsed && parsed.floor);
  const spot = spotId && n && n.spots[spotId];
  if (!spot) { if (nav.phase === 'scan') flash('That QR code is not a Youth Speak direction sign'); return; }
  const now = performance.now();
  // Any sign, at any time, corrects the position: no need to stop. (The very same sign again only after a few seconds.)
  if (nav.phase === 'guide' && nav.spot === spotId && !nav.lost && !nav.offRoute && now - nav.lastAnchorAt < 6000) return;
  const pose = qrPose(req, found.corners, (floor ? (n.floorQrSizeCm || 17) : (n.qrSizeCm || 12)) / 100);
  if (!pose) return;
  // A floor sheet lies flat, a wall sign stands up: a code that is the wrong way round for its kind is ignored.
  if (floor ? Math.abs(pose.normal.y) < 0.6 : Math.abs(pose.normal.y) > 0.8) { if (nav.phase === 'scan') flash(floor ? 'Hold the phone over the floor sheet' : 'Aim at the sign on the wall'); return; }
  // A floor sheet also tells the floor level and the engine's scale: the sheet is lying on the floor, and its size is known
  // (17 cm), so how far below the phone it is, in real metres, gives the real height of the phone. The engine's own idea of
  // that height (the floor is at y = 0) says how much its units differ from metres. Arrows are then put on the real floor
  // (no sliding about as you walk) and spaced in real metres.
  let k = 1, floorY = 0, centre = pose.centre;
  if (floor && n.floorScale === false) floorY = pose.centre.y;   // content.json -> navigation -> floorScale: false switches the scale estimate off
  else if (floor) {
    const hm = req.camPos.y - pose.centre.y;                       // real metres from the phone down to the sheet
    if (hm > 0.3) {
      k = Math.max(0.75, Math.min(1.4, req.camPos.y / hm));        // engine units per metre (kept to a sane range)
      if (Math.abs(k - 1) < 0.06) k = 1;
      centre = req.camPos.clone().add(pose.centre.clone().sub(req.camPos).multiplyScalar(k));
      floorY = centre.y;
    } else floorY = pose.centre.y;
  }
  window.__lastQrPose = { spot: spotId, floor, dist: Number(pose.dist.toFixed(2)), k: Number(k.toFixed(2)), floorY: Number(floorY.toFixed(2)), normal: pose.normal.toArray().map((v) => Number(v.toFixed(2))), up: pose.up.toArray().map((v) => Number(v.toFixed(2))) };
  // Two matching readings in a row, so a blurry frame can't put the arrows in the wrong place.
  const heading = floor ? pose.up : pose.normal;
  const p = nav.pending;
  if (p && p.spotId === spotId && now - p.at < 1500 && p.centre.distanceTo(centre) < 0.5) {
    anchorAt(spotId, spot, p.centre.clone().add(centre).multiplyScalar(0.5), p.heading.clone().add(heading).normalize(), floor, (p.k + k) / 2, (p.floorY + floorY) / 2);
    nav.pending = null;
  } else {
    nav.pending = { spotId, at: now, centre, heading, k, floorY };
  }
}

// A wall sign: its facing (out of the wall) = the spot's facing. A floor sheet: the way the top of the code
// points = the spot's facing, and its place on the plan is the nearest point of the corridor.
function floorSpotPlan(spot) {
  let best = null;
  for (const [a, b] of navData().edges) {
    const pr = projectOnSegment(spot, navNode(a), navNode(b));
    if (!best || pr.d < best.d) best = pr;
  }
  return best ? best.q : { x: spot.x, y: spot.y };
}
function anchorAt(spotId, spot, centre, heading, floor = false, k = 1, floorY = 0) {
  const nw = new THREE.Vector2(heading.x, heading.z);
  if (nw.length() < 0.3) return; // pointing straight up or down: no direction to use
  nw.normalize();
  const theta = Math.atan2(nw.y, nw.x) - Math.atan2(spot.ny, spot.nx);
  const at = floor ? floorSpotPlan(spot) : { x: spot.x, y: spot.y };
  nav.transform = { cos: Math.cos(theta), sin: Math.sin(theta), ox: centre.x, oz: centre.z, px: at.x, py: at.y, k };
  nav.lost = false; nav.lastCam = null; nav.floorAnchor = floor; nav.floorY = floorY; nav.rescanUntil = 0;
  nav.hist.length = 0; nav.lastRemaining = null; nav.sawNormal = false; nav.badSince = 0;
  const wasGuiding = nav.phase === 'guide';
  nav.spot = spotId;
  nav.lastAnchorAt = performance.now();
  nav.route = planRoute(toPlan(xrCamera.position), nav.destNode);
  nav.length = polylineLength(nav.route);
  nav.phase = 'guide';
  nav.offRoute = false;
  buildTrail();
  flash(wasGuiding ? `Sign ${spotId}: position updated` : `Found sign ${spotId}. Follow the purple arrows on the floor`);
}

function toWorld(px, py) {
  const T = nav.transform, dx = px - T.px, dy = py - T.py, k = T.k || 1;
  return { x: T.ox + k * (dx * T.cos - dy * T.sin), z: T.oz + k * (dx * T.sin + dy * T.cos) };
}
function toPlan(v) {
  const T = nav.transform, dx = (v.x - T.ox) / (T.k || 1), dz = (v.z - T.oz) / (T.k || 1);
  return { x: T.px + dx * T.cos + dz * T.sin, y: T.py - dx * T.sin + dz * T.cos };
}

// ----- the floor plan as a small graph: corridor points joined by straight walkways
function navNode(id) { const n = navData().nodes[id]; return { x: n.x, y: n.y }; }
function graphPath(from, to) {
  const n = navData(), dist = {}, prev = {}, todo = new Set(Object.keys(n.nodes));
  for (const k of todo) dist[k] = Infinity;
  dist[from] = 0;
  const nbrs = (k) => n.edges.filter((e) => e[0] === k || e[1] === k).map((e) => (e[0] === k ? e[1] : e[0]));
  while (todo.size) {
    let u = null;
    for (const k of todo) if (u === null || dist[k] < dist[u]) u = k;
    if (dist[u] === Infinity) break;
    todo.delete(u);
    if (u === to) break;
    for (const v of nbrs(u)) {
      const a = navNode(u), b = navNode(v), d = dist[u] + Math.hypot(a.x - b.x, a.y - b.y);
      if (d < dist[v]) { dist[v] = d; prev[v] = u; }
    }
  }
  if (dist[to] === Infinity) return null;
  const path = [to];
  while (path[0] !== from) path.unshift(prev[path[0]]);
  return { path, length: dist[to] };
}
function projectOnSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy || 1e-9;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2));
  const q = { x: a.x + dx * t, y: a.y + dy * t };
  return { q, t, d: Math.hypot(p.x - q.x, p.y - q.y) };
}
// From where you stand: step onto the nearest walkway, then the shortest way to the door.
function planRoute(me, destNode) {
  const n = navData();
  // The corridor you are standing in = the nearest walkway (never a shortcut through a wall).
  let near = null;
  for (const [a, b] of n.edges) {
    const pr = projectOnSegment(me, navNode(a), navNode(b));
    if (!near || pr.d < near.pr.d - 1e-6) near = { a, b, pr };
  }
  let best = null;
  if (near) {
    for (const end of [near.a, near.b]) {
      const g = graphPath(end, destNode);
      if (!g) continue;
      const E = navNode(end);
      const cost = Math.hypot(near.pr.q.x - E.x, near.pr.q.y - E.y) + g.length;
      if (!best || cost < best.cost) best = { cost, q: near.pr.q, path: g.path };
    }
  }
  if (!best) return [me, navNode(destNode)];
  const pts = [me, best.q, ...best.path.map(navNode)];
  return pts.filter((p, i) => i === 0 || Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) > 0.05);
}
function polylineLength(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y); return L; }
function projectOnPolyline(pts, p) {
  let best = { s: 0, d: Infinity }, acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], L = Math.hypot(b.x - a.x, b.y - a.y), pr = projectOnSegment(p, a, b);
    if (pr.d < best.d) best = { s: acc + pr.t * L, d: pr.d };
    acc += L;
  }
  return best;
}
function pointAt(pts, s) {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], L = Math.hypot(b.x - a.x, b.y - a.y);
    if (acc + L >= s) { const t = L ? (s - acc) / L : 0; return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }; }
    acc += L;
  }
  return pts.at(-1);
}

// ----- the floor arrows' set-up, the label and the arrival card
function labelCanvas(text, cv = document.createElement('canvas')) {
  cv.width = 640; cv.height = 140;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
  roundRect(ctx, 6, 6, 628, 128, 64);
  ctx.fillStyle = 'rgba(55, 26, 105, 0.92)';
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  fitText(ctx, text, 320, 74, 800, 56, 580, HEAD);
  return cv;
}

function ensureNavObjects() {
  if (nav.arrow) return;
  const { scene } = window.XR8.Threejs.xrScene();
  const shape = new THREE.Shape();
  shape.moveTo(-0.055, -0.2); shape.lineTo(0.055, -0.2); shape.lineTo(0.055, 0.03); shape.lineTo(0.14, 0.03);
  shape.lineTo(0, 0.24); shape.lineTo(-0.14, 0.03); shape.lineTo(-0.055, 0.03); shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.03, bevelEnabled: true, bevelThickness: 0.006, bevelSize: 0.006, bevelSegments: 2 });
  geo.rotateX(-Math.PI / 2);   // lies flat, tip pointing forward (-z)
  geo.translate(0, -0.025, 0);
  const mesh = new THREE.Mesh(geo, [
    new THREE.MeshBasicMaterial({ color: 0xffc83d, toneMapped: false, depthTest: false }),   // top: Zlatna (gold)
    new THREE.MeshBasicMaterial({ color: 0x371a69, toneMapped: false, depthTest: false }),   // edges: Palinic purple
  ]);
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 30), new THREE.LineBasicMaterial({ color: 0xffffff, toneMapped: false, depthTest: false }));
  mesh.renderOrder = 10; edges.renderOrder = 11;
  const tilt = new THREE.Group();
  tilt.scale.setScalar(1.25);
  tilt.add(mesh, edges);
  const arrow = new THREE.Group();
  arrow.add(tilt);
  arrow.visible = false;
  arrow.renderOrder = 6;
  const labelTex = makeTexture(labelCanvas(''), false);
  const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: labelTex, depthTest: false, transparent: true, toneMapped: false }));
  label.scale.set(0.38, 0.083, 1);
  label.renderOrder = 12;
  label.visible = false;
  const card = new THREE.Mesh(new THREE.PlaneGeometry(0.72, 0.48), new THREE.MeshBasicMaterial({ transparent: true, depthTest: false, toneMapped: false }));
  card.renderOrder = 12;
  card.visible = false;
  // The glowing arrows lying on the floor along the route (built by buildTrail when a sign is scanned).
  const trail = new THREE.Group();
  trail.visible = false;
  // Just the pointed head of an arrow (a chevron, like the arrow in the logo): purple, with a yellow tip.
  const head = new THREE.Shape();
  head.moveTo(0, 0.28); head.lineTo(0.36, -0.08); head.lineTo(0.36, -0.26); head.lineTo(0, 0.06);
  head.lineTo(-0.36, -0.26); head.lineTo(-0.36, -0.08); head.closePath();
  const tipShape = new THREE.Shape();
  tipShape.moveTo(0, 0.28); tipShape.lineTo(0.28, 0); tipShape.lineTo(0.0675, 0); tipShape.lineTo(0, 0.06);
  tipShape.lineTo(-0.0675, 0); tipShape.lineTo(-0.28, 0); tipShape.closePath();
  const flat = new THREE.ShapeGeometry(head);
  flat.rotateX(-Math.PI / 2);          // flat on the floor, tip pointing forward (-z)
  const flatTip = new THREE.ShapeGeometry(tipShape);
  flatTip.rotateX(-Math.PI / 2);
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.34, 0.46, 48).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0x7552cc, transparent: true, opacity: 0, depthTest: false, toneMapped: false, side: THREE.DoubleSide }));
  ring.renderOrder = 5; ring.visible = false;
  trail.add(ring);
  scene.add(arrow, label, card, trail);
  Object.assign(nav, { arrow, label, card, labelTex, trail, trailFlat: flat, trailTip: flatTip, trailRing: ring });
}

function setLabel(text) {
  if (text === nav.labelText) return;
  nav.labelText = text;
  labelCanvas(text, nav.labelTex.image);
  nav.labelTex.needsUpdate = true;
}

function arrive() {
  nav.phase = 'arrived';
  nav.arrivedAt = performance.now();
  nav.arrow.visible = false;
  nav.trail.visible = false;
  nav.label.visible = false;
  const s = content.sessions[nav.sessionIndex];
  const cv = document.createElement('canvas');
  cv.width = 900; cv.height = 600;
  const ctx = cv.getContext('2d');
  paintCard(ctx, 900, 600);
  ctx.textBaseline = 'middle';
  spacedText(ctx, "You've arrived", 80, 150, 36, YS.gold, 'left', 0.16);
  ctx.fillStyle = '#fff'; ctx.textAlign = 'left';
  fitText(ctx, nav.room, 76, 280, 800, 120, 560, HEAD);
  fitText(ctx, `${s.title}  ·  ${s.time}`, 80, 410, 700, 44, 560);
  const tex = makeTexture(cv);
  nav.card.material.map = tex;
  nav.card.material.opacity = 1;
  nav.card.material.needsUpdate = true;
  // In front of you, at eye height, facing you.
  const cam = xrCamera.position, fwd = new THREE.Vector3();
  xrCamera.getWorldDirection(fwd); fwd.y = 0; fwd.normalize();
  nav.card.position.set(cam.x + fwd.x * 1.4, cam.y - 0.05, cam.z + fwd.z * 1.4);
  nav.card.lookAt(cam.x, cam.y - 0.05, cam.z);
  nav.card.visible = true;
  updateChrome();
}


// ----- the glowing floor arrows: they lie on the floor along the whole route, pulse towards the door and
// stay exactly where they are until you scan the next sign (which redraws them from the new position).
const _trailPurple = new THREE.Color(0x7552cc), _trailGold = new THREE.Color(0xffc83d);
const TRAIL_FADE_FROM_M = 4, TRAIL_FADE_TO_M = 7;
const TRAIL_STEP_M = 1.1, TRAIL_FIRST_M = 0.9, TRAIL_MAX = 48, TRAIL_FLOOR_Y = 0.015;
function trailItem() {
  const mat = (color) => new THREE.MeshBasicMaterial({ color, transparent: true, depthTest: false, toneMapped: false, side: THREE.DoubleSide });
  const body = new THREE.Mesh(nav.trailFlat, mat(0x7552cc));     // Astro purple
  const tip = new THREE.Mesh(nav.trailTip, mat(0xffc83d));       // Zlatna yellow, the part that pulses
  const edge = new THREE.Mesh(nav.trailFlat, mat(0xffffff));
  edge.scale.setScalar(1.14); edge.position.y = -0.004;
  tip.position.y = 0.004;
  edge.renderOrder = 6; body.renderOrder = 7; tip.renderOrder = 8;
  const g = new THREE.Group();
  g.add(edge, body, tip);
  nav.trail.add(g);
  return { g, fill: body, tip, edge };
}
function buildTrail() {
  if (!nav.trail || !nav.route || !nav.transform) return;
  const L = nav.length;
  let n = 0;
  nav.trailPts = [];
  for (let s = TRAIL_FIRST_M; s < L - 0.5 && n < TRAIL_MAX; s += TRAIL_STEP_M, n++) {
    const a = pointAt(nav.route, s), b = pointAt(nav.route, Math.min(L, s + 0.3));
    const wa = toWorld(a.x, a.y), wb = toWorld(b.x, b.y);
    const dx = wb.x - wa.x, dz = wb.z - wa.z;
    if (!nav.trailItems[n]) nav.trailItems[n] = trailItem();
    const it = nav.trailItems[n];
    it.g.position.set(wa.x, nav.floorY + TRAIL_FLOOR_Y, wa.z);
    it.g.rotation.y = Math.atan2(-dx, -dz);
    it.s = s;
    it.g.visible = true;
  }
  for (let i = n; i < nav.trailItems.length; i++) nav.trailItems[i].g.visible = false;
  nav.trailCount = n;
  // a ring that keeps swelling at the door
  const door = pointAt(nav.route, L), wd = toWorld(door.x, door.y);
  nav.trailRing.position.set(wd.x, nav.floorY + TRAIL_FLOOR_Y, wd.z);
  nav.trailRing.visible = true;
  nav.trail.visible = true;
  nav.trailBuiltAt = performance.now();
}
function updateTrail(s) {
  if (!nav.trail || !nav.trailCount) return;
  const t = performance.now() / 1000;
  const born = Math.min(1, (performance.now() - nav.trailBuiltAt) / 700);
  for (let i = 0; i < nav.trailCount; i++) {
    const it = nav.trailItems[i];
    // A wave of light runs along the arrows towards the door.
    const k = 0.5 + 0.5 * Math.sin((t * 1.5 - i * 0.16) * Math.PI * 2);
    const pop = easeOutBack(Math.min(1, Math.max(0, born * 1.6 - i * 0.03)));     // they unfold one after another
    const passed = it.s < s - 0.7;                                                 // you walked over it: let it go
    const sc = (0.95 + 0.1 * k) * 1.25 * (nav.transform.k || 1) * pop * (passed ? 0.01 : 1);
    it.g.scale.setScalar(Math.max(0.001, sc));
    // Only the next few metres are drawn (far ones would show the phone's drift): they fade out with distance.
    const cx = it.g.position.x - xrCamera.position.x, cz = it.g.position.z - xrCamera.position.z;
    const far = 1 - Math.min(1, Math.max(0, (Math.hypot(cx, cz) / (nav.transform.k || 1) - TRAIL_FADE_FROM_M) / (TRAIL_FADE_TO_M - TRAIL_FADE_FROM_M)));
    // Astro purple arrowhead; its yellow tip pulses, and the pulse runs along the row towards the door.
    it.fill.material.opacity = 0.92 * far;
    it.edge.material.opacity = 0.7 * far;
    it.tip.material.opacity = (0.3 + 0.7 * k) * far;
    it.tip.scale.setScalar(0.96 + 0.1 * k);
    it.g.visible = !passed && far > 0.02;
  }
  const r = (t * 0.9) % 1;
  nav.trailRing.scale.setScalar((0.7 + r * 1.5) * (nav.transform.k || 1));
  nav.trailRing.material.opacity = 0.85 * (1 - r) * born;
}

const _navFwd = new THREE.Vector3(), _navTarget = new THREE.Vector3(), _navDir = new THREE.Vector3(), _navFace = new THREE.Vector3();
const _navSide = new THREE.Vector3(), _navBack = new THREE.Vector3(), _navBasis = new THREE.Matrix4(), _navQuat = new THREE.Quaternion();
function updateNav(dt) {
  if (!nav.active || !nav.arrow) return;
  if (nav.phase === 'arrived') {
    const age = performance.now() - nav.arrivedAt;
    nav.card.material.opacity = Math.max(0, Math.min(1, (8000 - age) / 1000));
    if (age > 8000) stopNavigation();
    return;
  }
  if (nav.phase !== 'guide') { nav.arrow.visible = false; nav.trail.visible = false; nav.label.visible = false; return; }
  const cam = xrCamera.position;
  // If the phone's tracking jumps, slips or is lost, the arrows can no longer be trusted: hide them and ask for a new
  // scan (any sign will do, there is no need to stop). Signs of trouble: a jump between two frames, "walking" faster than
  // a person can, the engine reporting poor tracking for a while, or the distance to the door suddenly leaping.
  const tNow = performance.now(), kk = nav.transform.k || 1;
  if (nav.lastCam && Math.hypot(cam.x - nav.lastCam.x, cam.z - nav.lastCam.z) / kk > 1.0 && dt < 250) nav.lost = true;
  nav.lastCam = nav.lastCam || new THREE.Vector3(); nav.lastCam.copy(cam);
  nav.hist.push([tNow, cam.x, cam.z]);
  while (nav.hist.length && tNow - nav.hist[0][0] > 700) nav.hist.shift();
  if (nav.hist.length > 3 && Math.hypot(cam.x - nav.hist[0][1], cam.z - nav.hist[0][2]) / kk > 2.4) nav.lost = true;
  if (tracking === 'NORMAL') { nav.sawNormal = true; nav.badSince = 0; }
  else if (nav.sawNormal) { if (!nav.badSince) nav.badSince = tNow; else if (tNow - nav.badSince > 1500) nav.lost = true; }
  if (nav.lost) {
    nav.trail.visible = false; nav.arrow.visible = false;
    setLabel('Scan the next QR code'); nav.label.visible = true;
    xrCamera.getWorldDirection(_navTarget);
    _navSide.set(0, 1, 0).applyQuaternion(xrCamera.quaternion);
    nav.label.position.copy(cam).addScaledVector(_navTarget, 1.2).addScaledVector(_navSide, -0.2);
    const h = 'lost'; if (h !== nav.hint) { nav.hint = h; updateChrome(); }
    return;
  }
  const me = toPlan(cam);
  const { s, d } = projectOnPolyline(nav.route, me);
  nav.remaining = Math.max(0, nav.length - s);
  nav.offRoute = d > NAV_OFFROUTE_M;
  if (nav.lastRemaining !== null && tNow - nav.lastRemAt < 800 && Math.abs(nav.remaining - nav.lastRemaining) > 2.5) { nav.lost = true; nav.lastRemaining = null; return; }
  nav.lastRemaining = nav.remaining; nav.lastRemAt = tNow;
  if (nav.rescanUntil && tNow > nav.rescanUntil) { nav.rescanUntil = 0; updateChrome(); }
  if (nav.remaining < NAV_ARRIVE_M) { arrive(); return; }
  const carrot = pointAt(nav.route, Math.min(nav.length, s + NAV_CARROT_M));
  const cw = toWorld(carrot.x, carrot.y);
  const dx = cw.x - cam.x, dz = cw.z - cam.z;
  const yaw = Math.atan2(-dx, -dz);
  xrCamera.getWorldDirection(_navFwd); const pitchUp = _navFwd.y; _navFwd.y = 0;
  if (_navFwd.lengthSq() < 1e-4) _navFwd.set(0, 0, -1);
  _navFwd.normalize();
  nav.arrow.visible = false;                       // (the old floating arrow is gone: the arrows lie on the floor now)
  nav.trail.visible = true;
  updateTrail(s);
  // The label rides in front of the phone, a little below the middle of the screen.
  xrCamera.getWorldDirection(_navTarget);
  _navSide.set(0, 1, 0).applyQuaternion(xrCamera.quaternion);
  nav.label.position.copy(cam).addScaledVector(_navTarget, 1.2).addScaledVector(_navSide, -0.2);
  nav.label.visible = true;
  const facing = Math.atan2(-_navFwd.x, -_navFwd.z);
  let off = yaw - facing; off = Math.atan2(Math.sin(off), Math.cos(off));
  const metres = Math.max(1, Math.round(nav.remaining));
  const justFound = performance.now() - nav.lastAnchorAt < 7000;
  setLabel(Math.abs(off) > 2.2 ? 'Turn around' : justFound && pitchUp > -0.12 ? 'Tilt down to see the arrows' : `${nav.room}  ·  ${metres} m`);
  const hint = nav.offRoute ? 'off' : String(metres);
  if (hint !== nav.hint) { nav.hint = hint; updateChrome(); }
}

// ----- the 2D map: the floor plan with the route, kept as a backup
function buildPlanMap(destNode) {
  const n = navData();
  const pts = [...Object.values(n.nodes), ...Object.values(n.spots)];
  const minX = Math.min(...pts.map((p) => p.x)) - 3.5, maxX = Math.max(...pts.map((p) => p.x)) + 3;
  const minY = Math.min(...pts.map((p) => p.y)) - 2.5, maxY = Math.max(...pts.map((p) => p.y)) + 2.5;
  const W = 340, k = W / (maxX - minX), H = Math.round((maxY - minY) * k);
  const X = (x) => (x - minX) * k, Y = (y) => (y - minY) * k;
  const map = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'map', role: 'img', 'aria-label': `Floor plan with the way to ${nav.room || 'the room'}` });
  for (const [a, b] of n.edges) {
    const A = n.nodes[a], B = n.nodes[b];
    map.append(svg('line', { x1: X(A.x), y1: Y(A.y), x2: X(B.x), y2: Y(B.y), stroke: '#e6deff', 'stroke-width': Math.max(8, (n.corridorWidthM || 1.6) * k), 'stroke-linecap': 'round' }));
  }
  const route = nav.route || planRoute(n.spots[n.startSpot || 'A'], destNode);
  map.append(svg('path', { d: 'M' + route.map((p) => `${X(p.x)} ${Y(p.y)}`).join(' L'), fill: 'none', stroke: '#7552cc', 'stroke-width': 4, 'stroke-dasharray': '8 6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  map.append(svg('circle', { cx: X(route[0].x), cy: Y(route[0].y), r: 7, fill: '#7552cc', stroke: '#fff', 'stroke-width': 2 }));
  const here = svg('text', { x: X(route[0].x) + 10, y: Y(route[0].y) - 10, 'font-size': 12, 'font-weight': 700, fill: '#371a69' });
  here.textContent = nav.route ? 'You' : 'Agenda';
  map.append(here);
  for (const [id, sp] of Object.entries(n.spots)) {
    map.append(svg('rect', { x: X(sp.x) - 7, y: Y(sp.y) - 7, width: 14, height: 14, rx: 3, fill: '#371a69' }));
    const t = svg('text', { x: X(sp.x), y: Y(sp.y) + 4, 'text-anchor': 'middle', 'font-size': 10, 'font-weight': 700, fill: '#fff' });
    t.textContent = id; map.append(t);
  }
  for (const [room, node] of Object.entries(n.rooms)) {
    const p = n.nodes[node], on = node === destNode;
    map.append(svg('circle', { cx: X(p.x), cy: Y(p.y), r: on ? 9 : 6, fill: on ? '#7552cc' : '#ad8aff' }));
    const t = svg('text', { x: X(p.x), y: Y(p.y) - 14, 'text-anchor': 'middle', 'font-size': on ? 14 : 12, 'font-weight': on ? 700 : 400, fill: on ? '#371a69' : '#6e5f99' });
    t.textContent = room; map.append(t);
  }
  return map;
}

function openMapDirections(index) {
  const s = content.sessions[index];
  const dest = navDestFor(s.room);
  if (!dest) {
    const distance = Math.round(Math.abs(s.ahead || 0) + Math.abs(s.side || 0));
    const steps = el('ol', { class: 'steps' }, ...directionSteps(s).map((t) => el('li', {}, t)));
    openSheet('directions', index,
      el('h2', {}, `Directions to ${s.room}`),
      el('p', { class: 'muted' }, `${s.title}  |  ${s.time}  |  about ${distance} m`),
      buildMap(index),
      steps,
      el('button', { class: 'btn primary', onclick: closeSheet }, 'Done'),
    );
    return;
  }
  const route = nav.route || planRoute(navData().spots[navData().startSpot || 'A'], dest);
  const metres = Math.round(nav.active && nav.phase === 'guide' ? nav.remaining : polylineLength(route));
  const buttons = nav.active
    ? [el('button', { class: 'btn primary', onclick: closeSheet }, 'Back to the AR arrow'), el('button', { class: 'btn', onclick: stopNavigation }, 'Stop directions')]
    : [el('button', { class: 'btn primary', onclick: () => startNavigation(index) }, 'Start AR directions'), el('button', { class: 'btn', onclick: closeSheet }, 'Done')];
  openSheet('directions', index,
    el('h2', {}, `Directions to ${s.room}`),
    el('p', { class: 'muted' }, `${s.title}  |  ${s.time}  |  about ${metres} m`),
    buildPlanMap(dest),
    el('p', { class: 'muted' }, 'Purple squares are the Youth Speak signs with QR codes. Scan any of them for the AR arrow.'),
    ...buttons,
  );
}

// ---------------------------------------------------------------- sheet + chrome

function openSheet(kind, id, ...children) {
  const body = $('#sheet-body');
  body.querySelectorAll('video').forEach((v) => v.pause());
  body.replaceChildren(...children);
  body.scrollTop = 0;
  currentSheet = { kind, id };
  $('#sheet').hidden = false;
  updateChrome();
}

function closeSheet() {
  const body = $('#sheet-body');
  body.querySelectorAll('video').forEach((v) => v.pause());
  body.replaceChildren();
  currentSheet = null;
  $('#sheet').hidden = true;
  updateChrome();
}

function updateChrome() {
  const banner = $('#banner');
  let hint = null;
  const covered = Boolean(currentSheet) || rewardOpen;
  if (running && !covered) {
    if (flashUntil > Date.now()) {
      hint = flashText;
    } else if (nav.active) {
      hint = nav.phase === 'arrived' ? `You've arrived at ${nav.room}`
        : nav.phase === 'scan' ? (qrState === 'error' ? 'The QR reader could not load. Tap "Show map" for the map.' : 'Look at the floor for the Youth Speak QR code and fit it in the square')
        : nav.lost ? 'Lost track of the room. Scan the nearest QR code on the floor to carry on'
        : nav.rescanUntil ? 'Look at the floor and scan the next QR code'
        : nav.offRoute ? 'Lost the way? Look at the floor and scan the nearest QR code'
        : `Follow the purple arrows to ${nav.room}  \u00b7  ${Math.max(1, Math.round(nav.remaining))} m`;
    } else if (scanning) {
      hint = modelState === 'loading' ? 'Loading the object detector... (a few seconds the first time)'
        : modelState === 'error' ? 'The object detector could not load. Tap "Stop scanning" and try again.'
        : 'Point the camera at the hidden object';
    } else if (mega.visible) {
      hint = mic.state === 'denied' ? 'Megaphone! Allow the microphone for this site to make it loud'
        : mic.state === 'asking' ? 'Megaphone! Tap Allow so it can make their voice loud'
        : mega.speaking ? 'Megaphone on air \u2022 their voice is loud'
        : 'Megaphone in hand! Ask them to open their mouth and speak';
    } else if (!placed) {
      hint = trackingReady()
        ? 'Aim the dot where the wall meets the floor, then tap "Place here"'
        : 'Point the camera at the floor and move the phone slowly from side to side';
    } else if (tracking !== 'NORMAL') {
      hint = 'Lost track of the room: point at the floor or furniture and move slowly';
    } else if (portalOpen) {
      hint = person.found ? 'The rings found someone! Tap "Take photo"'
        : personState === 'loading' ? 'Getting the portal ready... (a few seconds the first time)'
        : 'Point the camera at a friend: the rings will fly over and swirl around them';
    } else if (!inView) {
      hint = 'Look around to find the agenda';
    } else if (!agendaOpen) {
      hint = 'Tap the logo to open the agenda';
    } else if (selectedSession < 0) {
      hint = 'Tap a session to see its brief';
    } else {
      hint = 'The brief is to the right of the agenda →';
    }
  }
  banner.hidden = hint === null;
  if (hint) banner.textContent = hint;

  $('#bar').hidden = !running || covered;
  $('#reticle').hidden = !running || placed || scanning || nav.active || covered;
  const rescanning = nav.active && nav.phase === 'guide' && (nav.lost || nav.offRoute || nav.rescanUntil > 0);
  $('#scan-frame').hidden = !running || !(scanning || (nav.active && nav.phase === 'scan') || rescanning) || covered;
  $('#scan-frame').classList.toggle('soft', rescanning && !(nav.phase === 'scan'));
  $('#btn-nav-scan').hidden = !(nav.active && nav.phase === 'guide');
  $('#btn-place').hidden = scanning || portalOpen || nav.active;
  $('#btn-nav-map').hidden = !nav.active;
  $('#btn-nav-stop').hidden = !nav.active;
  // PORTAL - switched off for now:
  // $('#btn-portal').hidden = !placed || scanning;
  // $('#btn-portal').textContent = portalOpen ? 'Close portal' : 'Portal';
  // $('#btn-photo').hidden = !portalOpen || scanning;
  $('#btn-hunt').hidden = portalOpen || nav.active;
  $('#btn-place').textContent = placed ? 'Move here' : 'Place here';
  $('#btn-place').disabled = !placed && !trackingReady();
  $('#btn-stop-scan').hidden = !scanning;
}

// ---------------------------------------------------------------- wire up

$('#btn-start').addEventListener('click', start);
// iPhone ignores "no zoom" in the page settings: block pinch and double-tap zoom so the view stays put.
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });
$('#btn-place').addEventListener('click', placeHere);
// Taps on the agenda: the screen point is traced into the room to see what it hits.
$('#xr').addEventListener('pointerdown', (e) => { pressAt = { x: e.clientX, y: e.clientY, t: Date.now() }; });
$('#xr').addEventListener('pointerup', (e) => {
  const p = pressAt;
  pressAt = null;
  if (!p || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 20 || Date.now() - p.t > 800) return;
  onStageTap(e.clientX, e.clientY);
});
$('#btn-hunt').addEventListener('click', openHunt);
// PORTAL - switched off for now:
// $('#btn-portal').addEventListener('click', togglePortal);
// $('#btn-photo').addEventListener('click', takePhoto);
$('#btn-stop-scan').addEventListener('click', stopScanning);
$('#btn-nav-map').addEventListener('click', () => openMapDirections(nav.sessionIndex));
$('#reward-skip').addEventListener('click', skipReward);
$('#reward-sound').addEventListener('click', () => {
  const v = rewardState && rewardState.video;
  if (v) { v.muted = false; v.play().catch(() => {}); }
  $('#reward-sound').hidden = true;
});
$('#reward-continue').addEventListener('click', () => { closeReward(); startScanning(); });
$('#reward-list').addEventListener('click', () => { closeReward(); openHunt(); });
$('#btn-nav-stop').addEventListener('click', stopNavigation);
$('#btn-nav-scan').addEventListener('click', () => { nav.rescanUntil = performance.now() + 15000; nav.pending = null; qrLastGrab = 0; updateChrome(); });
$('#app-version').textContent = APP_VERSION;

loadContent()
  .then((c) => { content = c; })
  .catch(() => { /* retried on Start */ });

// A small hook for automated testing.
window.__ysf = {
  get reward() {
    return { open: rewardOpen, line: $('#reward-line').textContent, actions: !$('#reward-actions').hidden, plus: $('#points-plus').textContent,
      t: rewardState && rewardState.video ? Number(rewardState.video.currentTime.toFixed(1)) : null, muted: rewardState && rewardState.video ? rewardState.video.muted : null };
  },
  showReward(id) { showReward(content.hunt.find((h) => h.id === id)); },
  get car() {
    if (!car3d) return null;
    if (car3d.loading) return { loading: true };
    const r = (v) => v.toArray().map((n) => Number(n.toFixed(2)));
    const p = new THREE.Vector3(); car3d.scene.getObjectByName('CAR_Root').getWorldPosition(p);
    return { solid: car3d.solid, done: car3d.done, t: Number(((performance.now() - car3d.start) / 1000).toFixed(2)), base: r(car3d.base), carAt: r(p),
      scale: Number(car3d.scale.toFixed(4)), points: car3d.points.visible,
      scanY: Number(car3d.holo.uniforms.scanY.value.toFixed(3)), baseY: Number(car3d.holo.uniforms.baseY.value.toFixed(3)),
      box: (() => { const b = new THREE.Box3(); for (const q of car3d.parts) b.expandByObject(q.mesh); return [r(b.min), r(b.max)]; })(),
      mat: car3d.parts[0].mesh.material.type };
  },
  get tie() {
    const c = tie3d; if (!c) return null; if (c.loading) return { loading: true };
    const r = (v) => v.toArray().map((n) => Number(n.toFixed(3)));
    const v = c.holder.position.clone().project(xrCamera);
    return { t: Number(((performance.now() - c.start) / 1000).toFixed(2)), done: c.done, at: r(c.at), pos: r(c.holder.position), height: Number(c.height.toFixed(3)),
      scale: Number(c.spin.scale.x.toFixed(4)), screen: [Math.round((v.x + 1) / 2 * innerWidth), Math.round((1 - v.y) / 2 * innerHeight)], tiles: c.bits.filter((b) => b.sp.visible).length, points: c.points.visible };
  },
  freezeTie(t) { if (tie3d && !tie3d.loading) tie3d.frozen = t; }, // test only: hold the kravata animation at t seconds
  freezeCar(t) { if (car3d && !car3d.loading) car3d.frozen = t; }, // test only: hold the car animation at t seconds
  bigCar() { content.hunt.find((h) => h.id === 'car').modelLengthM = 0.45; }, // test only: a bigger car to look at
  get tiles() { return tiles.list.map((t) => ({ floor: Math.abs(t.mesh.position.y) < 0.01, pos: t.mesh.position.toArray().map((n) => Number(n.toFixed(2))) })); },
  get board() { return { live: Boolean(boardConfig()), name: playerName(), id: playerId() }; },
  get character() {
    if (!char3d) return null;
    const r = (v) => v.toArray().map((n) => Number(n.toFixed(2)));
    return { how: char3d.how, object: r(char3d.point), centre: r(char3d.group.position), camera: r(xrCamera.position),
      distance: Number(Math.hypot(char3d.group.position.x - xrCamera.position.x, char3d.group.position.z - xrCamera.position.z).toFixed(2)),
      onScreen: char3d.onScreen, closing: Boolean(char3d.closing), pointsVisible: char3d.points.visible, look: $('#reward-look').textContent };
  },
  get megaphone() {
    const r = (v) => v.toArray().map((n) => Number(n.toFixed(2)));
    return { visible: mega.visible, shown: Number(mega.shown.toFixed(2)), side: mega.side, handScore: Number(mega.handScore.toFixed(2)),
      pos: r(mega.pos), angle: Math.round(mega.angle * 180 / Math.PI), flip: mega.flip, dist: Number((mega.dist || 0).toFixed(2)), open: Number(mega.open.toFixed(3)), baseline: Number(mega.baseline.toFixed(3)),
      mouthOpen: mega.mouthOpen, speaking: mega.speaking, mic: mic.state, level: Math.round(mega.level),
      palm: mega.palmScreen, check: mega.lastCheck, screen: (() => { const v = mega.sprite.position.clone().project(xrCamera); return { x: Math.round((v.x + 1) / 2 * innerWidth), y: Math.round((1 - v.y) / 2 * innerHeight) }; })(),
      bell: mega.bell ? (() => { const v = mega.bell.clone().project(xrCamera); return [Math.round((v.x + 1) / 2 * innerWidth), Math.round((1 - v.y) / 2 * innerHeight)]; })() : null,
      wavePos: mega.waves.filter((w) => w.t < 1).map((w) => { const v = w.sprite.position.clone().project(xrCamera); return [Math.round((v.x + 1) / 2 * innerWidth), Math.round((1 - v.y) / 2 * innerHeight), Number(w.sprite.scale.x.toFixed(3))]; }),
      waves: mega.waves.filter((w) => w.t < 1).length, tiles: mega.tiles.filter((t) => t.t < 1).length };
  },
  showMegaphoneAt(dist, degrees) { // test only: a megaphone in front of the phone, as if a hand held it there
    const f = new THREE.Vector3(); xrCamera.getWorldDirection(f);
    mega.target.copy(xrCamera.position).addScaledVector(f, dist); mega.pos.copy(mega.target);
    mega.targetAngle = mega.angle = degrees * Math.PI / 180; mega.lastHand = performance.now() + 600000;
    if (!mega.visible) { mega.visible = true; startMic(); updateChrome(); }
  },
  fakeMouth(open) { mega.forced = open; mega.mouthOpen = Boolean(open); }, // test only (null = back to the camera)
  lookAway(radians) { // test only: turns the character around the phone, as if the user turned the other way
    if (!char3d || !xrCamera) return;
    const c = xrCamera.position, g = char3d.group.position, cos = Math.cos(radians), sin = Math.sin(radians);
    const x = g.x - c.x, z = g.z - c.z;
    const px = char3d.pen.x - c.x, pz = char3d.pen.z - c.z;
    char3d.pen.x = char3d.penSmooth.x = c.x + px * cos + pz * sin; char3d.pen.z = char3d.penSmooth.z = c.z - px * sin + pz * cos;
    placeCharacter(char3d, 1);
  },
  get state() {
    return { running, placed, tracking, ready: trackingReady(), inView, agendaOpen, logo: logo ? logo.phase : null, selectedSession,
      sheet: currentSheet, scanning, modelState, frames: renderedFrames, score: score(), found: foundMap(),
      placedInfo, openT: Number(openT.toFixed(2)), briefT: Number(briefT.toFixed(2)),
      portal: portalOpen, portalT: Number(portalT.toFixed(2)), portalBuilt: Boolean(portal),
      orbitT: Number(orbitT.toFixed(2)), personState, personFinding,
      line: { presence: Number(body2d.presence.toFixed(2)), sections: body2d.route ? body2d.route.route.length : 0, routePx: Math.round(body2d.length) },
      person: { found: person.found, how: person.how, score: Number(person.score.toFixed(2)), ms: person.ms, screen: person.screen,
        pos: person.pos.toArray().map((n) => Number(n.toFixed(2))), height: Number(person.height.toFixed(2)) },
      photo: lastPhoto ? { bytes: lastPhoto.blob ? lastPhoto.blob.size : 0, length: lastPhoto.url.length } : null };
  },
  togglePortal,
  takePhoto,
  get nav() {
    return { active: nav.active, phase: nav.phase, room: nav.room, spot: nav.spot, remaining: Number(nav.remaining.toFixed(2)), offRoute: nav.offRoute,
      lost: nav.lost, floor: nav.floorAnchor, k: nav.transform ? nav.transform.k : null, floorY: nav.floorY, rescan: nav.rescanUntil > 0, routeLen: Number((nav.length || 0).toFixed(2)), label: nav.labelText, qrState, arrowVisible: Boolean(nav.trail && nav.trail.visible && nav.trailCount), trailCount: nav.trailCount, trailShown: nav.trailItems.slice(0, nav.trailCount).filter((i) => i.g.visible).length,
      route: nav.route ? nav.route.map((p) => [Number(p.x.toFixed(2)), Number(p.y.toFixed(2))]) : null };
  },
  spinNav(a) { // test only: turns the floor plan about the phone (as if the sign had hung on another wall)
    const T = nav.transform; if (!T || !xrCamera) return;
    const c = xrCamera.position, dx = T.ox - c.x, dz = T.oz - c.z, cs = Math.cos(a), sn = Math.sin(a);
    T.ox = c.x + dx * cs - dz * sn; T.oz = c.z + dx * sn + dz * cs;
    const th = Math.atan2(T.sin, T.cos) + a; T.cos = Math.cos(th); T.sin = Math.sin(th);
    nav.route = planRoute(toPlan(xrCamera.position), nav.destNode); nav.length = polylineLength(nav.route); buildTrail();
  },
  async analyseCar(url, box) { // test only: the toy's long axis and nose in a photo (box = [x0, y0, x1, y1] in pixels)
    const img = new Image(); img.src = url; await img.decode();
    const S = 256, cv = document.createElement('canvas'); cv.width = cv.height = S;
    const [x0, y0, x1, y1] = box, side = Math.max(x1 - x0, y1 - y0) * 1.6, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    cv.getContext('2d').drawImage(img, cx - side / 2, cy - side / 2, side, side, 0, 0, S, S);
    const a = carAxisFromRgba(cv.getContext('2d').getImageData(0, 0, S, S).data, S);
    return a && { nose: [Number((a.ax[0] * a.noseSign).toFixed(2)), Number((a.ax[1] * a.noseSign).toFixed(2))], conf: Number(a.conf.toFixed(2)), skew: Number(a.skew.toFixed(3)), thick: a.thick, area: a.area };
  },
  charScreen() { // test only: where the character (and the tracked patch) are on the screen
    if (!char3d) return null;
    const v = char3d.group.position.clone().project(xrCamera), b = char3d.group.position.clone().setY(char3d.planeY).project(xrCamera);
    const px = (n) => Math.round((n + 1) / 2 * innerWidth), py = (n) => Math.round((1 - n) / 2 * innerHeight);
    const wPx = Math.round(char3d.width / (2 * (1 / xrCamera.projectionMatrix.elements[0]) * Math.hypot(char3d.group.position.x - xrCamera.position.x, char3d.group.position.z - xrCamera.position.z)) * innerWidth);
    return { centre: [px(v.x), py(v.y)], base: [px(b.x), py(b.y)], widthPx: wPx, widthM: Number(char3d.width.toFixed(2)), trkScreen: char3d.trk && [Math.round(char3d.trk.x / TRK_S * Math.min(innerWidth, innerHeight) + (innerWidth - Math.min(innerWidth, innerHeight)) / 2), Math.round(char3d.trk.y / TRK_S * Math.min(innerWidth, innerHeight) + (innerHeight - Math.min(innerWidth, innerHeight)) / 2)], yawDeg: (() => { const f = new THREE.Vector3(); xrCamera.getWorldDirection(f); return [Math.round(Math.atan2(f.x, -f.z) * 180 / Math.PI), Math.round(Math.asin(f.y) * 180 / Math.PI)]; })(), trk: char3d.trk && [Math.round(char3d.trk.x), Math.round(char3d.trk.y), Number(char3d.trk.score.toFixed(1)), char3d.trk.lost] };
  },
  forceLost() { nav.lost = true; }, // test only
  trailScreen() { // test only: where the floor arrows are on the screen
    xrCamera.updateMatrixWorld();
    return { cam: xrCamera.position.toArray().map((n) => Number(n.toFixed(2))), items: nav.trailItems.slice(0, nav.trailCount).map((i) => {
      const v = i.g.position.clone().project(xrCamera);
      return [Number(i.g.position.x.toFixed(2)), Number(i.g.position.z.toFixed(2)), Math.round((v.x + 1) / 2 * innerWidth), Math.round((1 - v.y) / 2 * innerHeight), v.z < 1 ? 'front' : 'behind', Number(i.g.scale.x.toFixed(2)), Number(i.fill.material.opacity.toFixed(2)), i.g.visible, nav.trail.visible];
    }) };
  },
  startNavigation,
  stopNavigation,
  openDirections,
  placeMeAt(x, y) { // test only: pretends the phone is at this spot of the floor plan
    if (!nav.transform || !xrCamera) return;
    const w = toWorld(x, y);
    nav.transform.ox += xrCamera.position.x - w.x; nav.transform.oz += xrCamera.position.z - w.z;
  },
  walk(metresForward) { // test only: pretends the phone moved forward (moves the anchor the other way)
    if (!nav.transform || !xrCamera) return;
    const f = new THREE.Vector3(); xrCamera.getWorldDirection(f); f.y = 0; f.normalize();
    nav.transform.ox -= f.x * metresForward; nav.transform.oz -= f.z * metresForward;
  },
  placeHere,
  screenPointOf,
  turn(radians) { if (placedGroup) placedGroup.rotation.y += radians; }, // lets a test look at the back
  // Lets a test "step back": moves the agenda and the portal further away.
  away(metres) {
    for (const g of [placedGroup, portal && portal.group]) {
      if (!g) continue;
      const back = new THREE.Vector3(0, 0, -1).applyQuaternion(g.quaternion).multiplyScalar(metres);
      g.position.add(back);
    }
  },
};
