// Headless smoke test for the canvas frontend.
//
// Boots main.js in Node with a spec-checking Canvas stub (every method's
// argument count is validated against the HTML canvas spec, unknown methods
// throw), a minimal DOM stub, and a controllable clock, then drives:
// boot -> resize -> render frames -> shoot -> full playback -> banner.
// API payloads come from the real server (see FIXTURES below).
//
//   # regenerate fixtures, then:
//   node scripts/ui_smoke.mjs
//
// Exits non-zero on any exception, spec violation, or unknown canvas method.

import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const STATIC = new URL('../src/russian_pyramid/static/', import.meta.url);
const FIXTURES = {
  '/api/state': '/tmp/rp_fixture_state.json',
  '/api/shoot': '/tmp/rp_fixture_shoot.json',
  '/api/predict': '/tmp/rp_fixture_predict.json',
};

// ---------------------------------------------------------------- fake clock
let now = 0;
const rafQueue = [];
globalThis.performance = { now: () => now };
globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };

function pumpFrames(n, msPerFrame = 1000 / 60) {
  for (let i = 0; i < n; i++) {
    now += msPerFrame;
    const q = rafQueue.splice(0);
    for (const cb of q) cb(now);
  }
}

// ---------------------------------------------------------------- canvas stub
const violations = [];
const calls = {};

// method name -> [minArgs, maxArgs] per the HTML canvas spec
const CANVAS_SPEC = {
  arc: [5, 6], arcTo: [5, 5], ellipse: [7, 8], moveTo: [2, 2], lineTo: [2, 2],
  rect: [4, 4], fillRect: [4, 4], strokeRect: [4, 5], clearRect: [4, 4],
  bezierCurveTo: [6, 6], quadraticCurveTo: [4, 4], setLineDash: [1, 1],
  createLinearGradient: [4, 4], createRadialGradient: [6, 6],
  setTransform: [6, 6], translate: [2, 2], scale: [2, 2], rotate: [1, 1],
  fillText: [3, 4], strokeText: [3, 4], drawImage: [3, 9],
  beginPath: [0, 0], closePath: [0, 0], fill: [0, 1], stroke: [0, 1],
  clip: [0, 1], save: [0, 0], restore: [0, 0],
};

function gradientStub(name) {
  return {
    addColorStop: (offset, color) => {
      if (typeof offset !== 'number' || typeof color !== 'string') {
        violations.push(`${name}.addColorStop bad args: ${offset}, ${color}`);
      }
    },
  };
}

function makeCtx(name = 'ctx') {
  const store = {};
  return new Proxy({}, {
    get(_t, prop) {
      if (prop in store) return store[prop];
      if (prop === 'canvas') return null;
      if (prop.startsWith('create') && prop.endsWith('Gradient')) {
        return (...args) => {
          calls[prop] = (calls[prop] || 0) + 1;
          const [lo, hi] = CANVAS_SPEC[prop] ?? [0, 99];
          if (args.length < lo || args.length > hi) {
            violations.push(`${name}.${prop} wants ${lo}-${hi} args, got ${args.length}`);
          }
          return gradientStub(`${name}.${prop}`);
        };
      }
      const spec = CANVAS_SPEC[prop];
      if (spec) {
        return (...args) => {
          calls[prop] = (calls[prop] || 0) + 1;
          const [lo, hi] = spec;
          if (args.length < lo || args.length > hi) {
            violations.push(
              `${name}.${prop} wants ${lo}-${hi} args, got ${args.length}: ${JSON.stringify(args)}`);
          }
          for (const a of args) {
            if (typeof a === 'number' && !Number.isFinite(a)) {
              violations.push(`${name}.${prop} non-finite arg: ${args}`);
            }
          }
        };
      }
      throw new TypeError(`unknown canvas method: ${name}.${String(prop)}`);
    },
    set(_t, prop, value) { store[prop] = value; return true; },
  });
}

// ---------------------------------------------------------------- DOM stub
function makeElement(id) {
  const listeners = {};
  const el = {
    id,
    children: [],
    style: {},
    dataset: {},
    value: '',
    max: '',
    checked: false,
    disabled: false,
    title: '',
    className: '',
    innerHTML: '',
    textContent: '',
    width: 300,
    height: 150,
    getContext: () => makeCtx(`#${id}`),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 760 }),
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      for (const fn of listeners[ev?.type] || []) fn(ev);
    },
    appendChild: (child) => { el.children.push(child); return child; },
    remove: () => {},
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    querySelectorAll: () => [],
    classList: {
      add: () => {}, remove: () => {},
      toggle: () => {}, contains: () => false,
    },
    close: () => {}, showModal: () => {},
    insertAdjacentHTML: () => {},
  };
  return el;
}

const elements = new Map();
const getEl = (id) => {
  if (!elements.has(id)) elements.set(id, makeElement(id));
  return elements.get(id);
};

const winListeners = {};
globalThis.window = {
  devicePixelRatio: 2,
  addEventListener: (type, fn) => { (winListeners[type] ??= []).push(fn); },
  dispatchEvent: (ev) => { for (const fn of winListeners[ev?.type] || []) fn(ev); },
};
globalThis.document = {
  getElementById: getEl,
  createElement: (tag) => makeElement(tag),
  querySelectorAll: () => [],
  body: makeElement('body'),
};
globalThis.ResizeObserver = class {
  observe() {} unobserve() {} disconnect() {}
};

// ---------------------------------------------------------------- fetch stub
const fixtures = {};
for (const [path, file] of Object.entries(FIXTURES)) {
  fixtures[path] = JSON.parse(readFileSync(file, 'utf8'));
}
globalThis.fetch = async (path, opts) => {
  const body = opts?.body ? JSON.parse(opts.body) : {};
  let payload;
  if (path === '/api/aim') payload = fixtures['/api/state'].aim;
  else if (path === '/api/undo') payload = fixtures['/api/state'];
  else if (path === '/api/cue-ball') payload = { ...fixtures['/api/state'], cue_ball_id: body.id };
  else if (path === '/api/predict' && body.target_only) payload = fakeTargetPrediction();
  else if (fixtures[path]) payload = fixtures[path];
  else throw new Error(`unexpected fetch: ${path} ${JSON.stringify(body).slice(0, 80)}`);
  return { ok: true, status: 200, json: async () => payload };
};

// target-only prediction derived from the shot fixture: object ball "1"
function fakeTargetPrediction() {
  const f = fixtures['/api/shoot'].frames?.['1'] || { t: [], xyz: [] };
  const c = fixtures['/api/shoot'].frames?.cue || { t: [], xyz: [] };
  return {
    target: '1', path: { t: f.t, xyz: f.xyz }, potted: true, pocket: 'rt', contact: null,
    cue: { path: { t: c.t, xyz: c.xyz }, potted: false, pocket: null },
  };
}

// ---------------------------------------------------------------- drive it
// Force the 2D renderer: the harness has no WebGL.  Register the import-map
// equivalent so `import 'three'` resolves to the vendored copy.
globalThis.__RP_FORCE_2D__ = true;
register(new URL('./smoke-loader.mjs', import.meta.url));

const mainUrl = pathToFileURL(new URL('../src/russian_pyramid/static/js/main.js', import.meta.url).pathname)
  .href;
await import(mainUrl);

// wait for app.init() to settle
let app = null;
for (let i = 0; i < 100 && !app?.state; i++) {
  app = globalThis.__russianPyramidApp;
  await sleep(10);
}
if (!app?.state) throw new Error('app did not finish init');

// let debounced aim sync fire, then render a few idle frames
await sleep(400);
pumpFrames(5);

// initially no shots to replay -> playback controls are disabled
if (!getEl('pl-play').disabled || !getEl('pl-scrub').disabled) {
  violations.push('playback controls should be disabled when there are no attempts');
}

// aim interaction: rotate + power nudges, then render
app.nudgeAim(0.25);
app.nudgePower(0.5);
pumpFrames(3);

// verify Shift+pointerdown IMMEDIATELY aims toward the clicked target point, and drag updates target
const phiBeforeDown = app.aim.phi;
const wrapEl = getEl('table-wrap');
const canvasEl = getEl('table3d');
app.setAim({ phi: 0, a: 0.25, b: 0 }, false);
wrapEl.dispatchEvent({ type: 'pointerdown', button: 0, shiftKey: true, pointerId: 1, clientX: 250, clientY: 160, target: canvasEl });
const targetDown = app.renderer.tableFromClient(250, 160);
const previewDown = app.buildScene().aim;
// Verify the collinear aim ray (lineOrigin + t * dir, t > 0) passes straight through targetDown
const toTarget = [targetDown[0] - previewDown.lineOrigin[0], targetDown[1] - previewDown.lineOrigin[1]];
const perpErr = Math.abs(toTarget[0] * previewDown.dir[1] - toTarget[1] * previewDown.dir[0]);
const dotFwd = toTarget[0] * previewDown.dir[0] + toTarget[1] * previewDown.dir[1];
if (perpErr > 1e-4 || dotFwd <= 0) {
  violations.push(`Shift+pointerdown did not aim cue sightline directly at clicked target (perpErr=${perpErr}, dot=${dotFwd})`);
}
const phiAfterDown = app.aim.phi;
wrapEl.dispatchEvent({ type: 'pointermove', button: 0, shiftKey: true, pointerId: 1, clientX: 330, clientY: 160, target: canvasEl });
if (Math.abs(app.aim.phi - phiAfterDown) < 0.05) {
  violations.push('Shift+pointermove did not track moved target');
}
wrapEl.dispatchEvent({ type: 'pointerup', button: 0, shiftKey: true, pointerId: 1, clientX: 330, clientY: 160, target: canvasEl });
app.setAim({ phi: phiBeforeDown, a: 0, b: 0 }, false);

// spin clamp check: setting spin outside MAX_SPIN_R (0.50) clamps radius to <= 0.50
app.setAim({ a: 0, b: 0 }, false);
const centerAim = app.buildScene().aim;
app.setAim({ a: 0.4, b: 0.3 }, false);
const spinAim = app.buildScene().aim;
// verify dashed line (lineStart -> lineEnd) is collinear with cue stick (butt -> tip)
const cueVec = [
  spinAim.stick.tip[0] - spinAim.stick.butt[0],
  spinAim.stick.tip[1] - spinAim.stick.butt[1],
];
const cueLen = Math.hypot(cueVec[0], cueVec[1]) || 1;
for (const pt of [spinAim.lineOrigin, spinAim.lineStart, spinAim.lineEnd]) {
  const rel = [pt[0] - spinAim.stick.tip[0], pt[1] - spinAim.stick.tip[1]];
  const cross = Math.abs(rel[0] * cueVec[1] - rel[1] * cueVec[0]) / cueLen;
  if (cross > 1e-6) {
    violations.push(`dashed aiming line is not collinear with off-center cue stick (cross=${cross})`);
  }
}
const dTipX = spinAim.stick.tip[0] - centerAim.stick.tip[0];
const dTipY = spinAim.stick.tip[1] - centerAim.stick.tip[1];
const dButtX = spinAim.stick.butt[0] - centerAim.stick.butt[0];
const dButtY = spinAim.stick.butt[1] - centerAim.stick.butt[1];
if (Math.hypot(dTipX, dTipY) < 0.005 || Math.hypot(dTipX - dButtX, dTipY - dButtY) > 1e-6) {
  violations.push('cue stick did not shift in parallel horizontally when a != 0');
}
if (spinAim.stick.tipZ <= centerAim.stick.tipZ + 0.005 ||
    Math.abs((spinAim.stick.tipZ - centerAim.stick.tipZ) - (spinAim.stick.buttZ - centerAim.stick.buttZ)) > 1e-6) {
  violations.push('cue stick did not shift in parallel vertically when b != 0');
}

// deep draw spin (b = -0.68) stays within MAX_SPIN_R (0.72), while (0.9, 0.9) clamps to 0.72
app.setAim({ a: 0, b: -0.68 }, false);
if (Math.abs(app.aim.b + 0.68) > 1e-4) {
  violations.push(`deep draw spin b=-0.68 was prematurely clamped: b=${app.aim.b}`);
}
app.setAim({ a: 0.9, b: 0.9 }, false);
const spinR = Math.hypot(app.aim.a, app.aim.b);
if (spinR > 0.721 || spinR < 0.719) {
  violations.push(`spin was not clamped to MAX_SPIN_R (0.72): r=${spinR.toFixed(3)}`);
}
app.setAim({ a: 0, b: 0 }, false);
pumpFrames(3);

// shoot with the captured payload, verify potted target ball "1" is visible at start of playback
const preShotCueXY = app.cueXY().slice();
await app.shoot();
const sceneAtShotStart = app.buildScene();
if (!sceneAtShotStart.balls.some(b => b.id === '1')) {
  violations.push('potted target ball "1" disappeared at the start of shot playback');
}
if (!sceneAtShotStart.aim?.stick || sceneAtShotStart.aim.showLine !== false) {
  violations.push('cue stick missing (or dashed line not hidden) during shot playback');
}
const shootTipStart = sceneAtShotStart.aim.stick.tip.slice();
pumpFrames(8);
const shootTipAfter = app.buildScene().aim?.stick?.tip;
if (!shootTipAfter || Math.hypot(shootTipAfter[0] - shootTipStart[0], shootTipAfter[1] - shootTipStart[1]) < 0.02) {
  violations.push('cue stick did not animate forward when shooting');
}
// Regression: clicking / selecting a ball while live shot is still rolling must NOT abort animation
app.setFocusBall('1');
if (!app.isLiveShotRolling() || !app.playback.frames) {
  violations.push('selecting a ball mid-roll aborted the live shot animation');
}
app.playback.speed = 2;
let frames = 0;
while ((app.playback.playing || app.playback.time < app.playback.duration) && frames < 2000) {
  pumpFrames(1);
  frames++;
}
pumpFrames(5);

// after balls stop, the cue must stay parked at its pre-shot follow-through spot until a ball / C / R is chosen
{
  const parkedScene = app.buildScene();
  if (!app.isCueParked() || !parkedScene.aim?.stick || parkedScene.aim.showLine !== false) {
    violations.push('cue did not remain parked with aim line hidden after shot ended');
  }
  if (Math.hypot(parkedScene.aim.cue[0] - preShotCueXY[0], parkedScene.aim.cue[1] - preShotCueXY[1]) > 1e-5) {
    violations.push('cue teleported away from pre-shot strike spot before a new ball was chosen');
  }
}

// repeat the situation (undo), re-render; unparks cue and keeps playback controls active
await app.repeatSituation();
if (app.isCueParked()) {
  violations.push('repeatSituation did not unpark cue');
}
pumpFrames(3);
if (getEl('pl-play').disabled || getEl('pl-scrub').disabled) {
  violations.push('playback controls became disabled after repeatSituation even though attempt exists');
}

// choosing any ball ("1") switches the cue stick and active cueBallId to that ball
app.setFocusBall('1');
const sceneOn1 = app.buildScene();
const ball1 = sceneOn1.balls.find((b) => b.id === '1');
if (app.cueBallId !== '1' || !ball1?.isCue || !sceneOn1.aim ||
    Math.hypot(sceneOn1.aim.cue[0] - ball1.xy[0], sceneOn1.aim.cue[1] - ball1.xy[1]) > 1e-6) {
  violations.push('selecting ball "1" did not move the cue stick to ball "1"');
}
app.setFocusBall('cue');
pumpFrames(2);

// replay the attempt from history -> enters persistent Playback mode with locked Shot controls
app.setAim({ phi: 123.45, V0: 4.5 });
app.replayLast();
if (app.mode !== 'playback' || !getEl('power').disabled || !app.spinPad.disabled) {
  violations.push('replayLast did not enter playback mode and lock shot controls');
}
const replayTipStart = app.buildScene().aim?.stick?.tip?.slice();
pumpFrames(10);

// verify ball rotation quaternions and visible moving cue stick during replay
const sceneMid = app.buildScene();
if (!sceneMid.aim?.stick || sceneMid.aim.showLine !== false) {
  violations.push('cue stick not shown during replay');
}
if (!replayTipStart ||
    Math.hypot(sceneMid.aim.stick.tip[0] - replayTipStart[0], sceneMid.aim.stick.tip[1] - replayTipStart[1]) < 0.02) {
  violations.push('cue stick did not animate forward during replay');
}
for (const b of sceneMid.balls) {
  if (!b.quat || Math.abs(b.quat[3] - 1) < 1e-4) {
    violations.push(`ball ${b.id} did not rotate during playback`);
  }
}

// finish replay -> stays in Playback mode until user exits to Aim mode
let replayFrames = 0;
while ((app.playback.playing || app.playback.time < app.playback.duration) && replayFrames < 2000) {
  pumpFrames(1);
  replayFrames++;
}
if (app.mode !== 'playback' || !getEl('power').disabled || !app.spinPad.disabled) {
  violations.push('Playback mode exited automatically at end of replay instead of staying in Playback mode');
}
// Regression check: focusing cue ball from Playback mode must exit Playback mode cleanly and show the cue stick
app.focusCueBall();
if (app.mode !== 'aim' || getEl('power').disabled || app.spinPad.disabled || !app.buildScene().aim?.stick) {
  violations.push('focusCueBall() from Playback mode caused cue stick to disappear or left controls locked');
}
// Also check normal Playback -> Aim exit restores saved live aim
app.setAim({ phi: 123.45, V0: 4.5 });
app.replayLast();
app.setMode('aim');
if (app.mode !== 'aim' || getEl('power').disabled || app.spinPad.disabled ||
    Math.abs(app.aim.phi - 123.45) > 1e-3 || !app.buildScene().aim?.stick) {
  violations.push('Exiting Playback mode via Aim did not unlock controls and restore live aim');
}

// target-ball path toggle: debounced prediction lands in the scene, and
// switching it off clears it
app.setTargetPath(true);
pumpFrames(2);
await sleep(200);
pumpFrames(2);
const tpScene = app.buildScene();
if (!tpScene.targetPath || tpScene.targetPath.id !== '1' || tpScene.targetPath.pts.length < 2) {
  violations.push('target-ball path did not appear after enabling the toggle');
}
if (!tpScene.cuePath || tpScene.cuePath.pts.length < 2) {
  violations.push('cue-ball (svoyak) path missing while its toggle is on');
}
app.setTargetPath(false);
app.setCuePath(false);
pumpFrames(2);
const offScene = app.buildScene();
if (offScene.targetPath || offScene.cuePath) violations.push('ball paths still shown after disabling');
app.setCuePath(true);

// pot drop: the potted ball falls below the cloth after capture (and is gone in 2D)
{
  const payload = app.attemptShots.get(app.latestAttemptN());
  const pot = payload?.events?.find((e) => e.type === 'pocket');
  if (pot) {
    app.enterPlaybackForAttempt(app.latestAttemptN(), { autoPlay: false });
    const drop = app.playback.drops[pot.balls[0]];
    if (!drop || !(drop.settleT > 0)) violations.push('pot drop trajectory missing');
    const deep = drop && app.playback._dropPose(drop, drop.settleT);
    if (!deep || deep.xyz[2] > -0.05) violations.push(`potted ball did not settle in the basket (z=${deep?.xyz[2]})`);
    app.playback.seek(pot.t + drop.settleT);
    const vb = app.playback.visualBalls(app.staticBalls(), true).find((b) => b.id === pot.balls[0]);
    if (!vb?.hidden) violations.push('2D view still shows a ball that dropped into the pocket');
    app.setMode('aim');
  }
}

// verify 3D table + Russian Pyramid pocket geometry + aim dots/checkboxes build cleanly
const { Renderer3D } = await import(
  pathToFileURL(new URL('../src/russian_pyramid/static/js/render3d.js', import.meta.url).pathname).href
);
const r3dTest = Object.create(Renderer3D.prototype);
r3dTest.cloth = 'green';
r3dTest.ballR = app.ballRadius;
r3dTest.scene = { add() {} };
r3dTest._table(app.table);
r3dTest._overlayGroups();
if (!r3dTest.tableGroup || r3dTest.tableGroup.children.length < 30) {
  violations.push('3D table pocket/cushion geometry missing meshes');
}
if (r3dTest.fxGroup) {
  violations.push('wave/ripple fxGroup should be removed from Renderer3D');
}

// verify yellow aim dot vs red contact dot + ghost/red-dot checkboxes in 3D and scene
{
  const cueXY = app.cueXY();
  const objBall = app.staticBalls().find((b) => !b.isCue);
  if (objBall) {
    // 1. Dead-straight aim: both yellow aimDot and red contactDot sit on the front pole
    const straightPhi = Math.atan2(objBall.xy[1] - cueXY[1], objBall.xy[0] - cueXY[0]) * 180 / Math.PI;
    app.pred = null;
    app.setAim({ phi: (straightPhi + 360) % 360, a: 0, b: 0 });
    const scStraight = app.buildScene();
    if (!scStraight.aim?.aimDot || !scStraight.aim?.ghost) {
      violations.push('straight aim should produce both ghost ball and yellow aimDot');
    }
    r3dTest._syncAim(scStraight);
    if (!r3dTest.ghostBall.visible || !r3dTest.contactDot.visible || !r3dTest.aimDot.visible) {
      violations.push('straight aim with defaults should show ghostBall, contactDot, and aimDot');
    }

    // 2. Cut aim (~15 deg cut on the ball): yellow aimDot and red contactDot are both on the ball, at distinct spots
    const dist = Math.hypot(objBall.xy[0] - cueXY[0], objBall.xy[1] - cueXY[1]);
    const halfCutOffset = Math.asin(Math.min(0.9, (0.55 * app.ballRadius) / dist)) * 180 / Math.PI;
    app.pred = null;
    app.setAim({ phi: (straightPhi + halfCutOffset + 360) % 360, a: 0, b: 0 });
    const scCut = app.buildScene();
    r3dTest._syncAim(scCut);
    if (!r3dTest.aimDot.visible || !r3dTest.contactDot.visible) {
      violations.push('cut shot on the ball face should display both yellow aimDot and red contactDot');
    }
    const dotSep = r3dTest.aimDot.position.distanceTo(r3dTest.contactDot.position);
    if (dotSep < 0.004) {
      violations.push(`yellow aimDot and red contactDot did not separate on a cut shot (sep=${dotSep})`);
    }

    // 3. Independent checkboxes for Ghost ball and Red dot hint
    app.setGhostBall(false);
    const scNoGhost = app.buildScene();
    r3dTest._syncAim(scNoGhost);
    if (r3dTest.ghostBall.visible || r3dTest.ghostRing.visible || !r3dTest.contactDot.visible || !r3dTest.aimDot.visible) {
      violations.push('unchecking Ghost ball should hide ghostBall/ghostRing while keeping red contactDot and yellow aimDot');
    }
    app.setContactDot(false);
    const scNoDots = app.buildScene();
    r3dTest._syncAim(scNoDots);
    if (r3dTest.ghostBall.visible || r3dTest.contactDot.visible || !r3dTest.aimDot.visible) {
      violations.push('unchecking Red dot hint should hide contactDot while keeping yellow aimDot');
    }

    // 4. Thin cut (> 30 deg, outside ball edge): no yellow aimDot on ball; hiding ghost ball extends lineEnd to wallEnd
    const thinOffset = Math.asin(Math.min(0.9, (1.45 * app.ballRadius) / dist)) * 180 / Math.PI;
    app.pred = null;
    app.setGhostBall(true);
    app.setContactDot(true);
    app.setAim({ phi: (straightPhi + thinOffset + 360) % 360, a: 0, b: 0 });
    const scThinGhostOn = app.buildScene();
    app.setGhostBall(false);
    const scThinGhostOff = app.buildScene();
    if (scThinGhostOn.aim.aimDot !== null) {
      violations.push('thin cut outside the ball edge should not place a yellow aimDot on the ball');
    }
    if (Math.hypot(scThinGhostOff.aim.lineEnd[0] - scThinGhostOff.aim.wallEnd[0],
                   scThinGhostOff.aim.lineEnd[1] - scThinGhostOff.aim.wallEnd[1]) > 1e-6) {
      violations.push('with Ghost ball unchecked, thin-cut aim line should continue to sightEnd/wallEnd');
    }
    app.setGhostBall(true);
    app.setContactDot(true);
  }
}

// verify Armenian keyboard layout hotkeys work via KeyboardEvent.code, and Ctrl+Space does not shoot
{
  const gBefore = app.showGhostBall;
  globalThis.window.dispatchEvent({
    type: 'keydown', key: 'գ', code: 'KeyG', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
    target: { tagName: 'BODY' }, preventDefault() {},
  });
  if (app.showGhostBall === gBefore) {
    violations.push('Armenian layout hotkey Գ (KeyG) failed to toggle ghost ball');
  }
  globalThis.window.dispatchEvent({
    type: 'keydown', key: 'գ', code: 'KeyG', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
    target: { tagName: 'BODY' }, preventDefault() {},
  });

  const iBefore = app.showContactDot;
  globalThis.window.dispatchEvent({
    type: 'keydown', key: 'ի', code: 'KeyI', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
    target: { tagName: 'INPUT', type: 'checkbox' }, preventDefault() {},
  });
  if (app.showContactDot === iBefore) {
    violations.push('Armenian layout hotkey Ի (KeyI) failed when focus was on a checkbox');
  }
  globalThis.window.dispatchEvent({
    type: 'keydown', key: 'ի', code: 'KeyI', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
    target: { tagName: 'BODY' }, preventDefault() {},
  });

  const tBefore = app.showTargetPath;
  globalThis.window.dispatchEvent({
    type: 'keydown', key: 'տ', code: 'KeyT', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
    target: { tagName: 'BODY' }, preventDefault() {},
  });
  if (app.showTargetPath === tBefore) {
    violations.push('Armenian layout hotkey Տ (KeyT) failed to toggle target-ball path');
  }
  app.setTargetPath(tBefore);

  // Ctrl+Space (macOS input-source switcher) must NOT trigger shoot()
  const shotsBefore = app.attemptShots.size;
  globalThis.window.dispatchEvent({
    type: 'keydown', key: ' ', code: 'Space', shiftKey: false, altKey: false, ctrlKey: true, metaKey: false,
    target: { tagName: 'BODY' }, preventDefault() {},
  });
  await sleep(30);
  if (app.attemptShots.size !== shotsBefore || app.busy) {
    violations.push('Ctrl+Space (OS language switch) unexpectedly triggered shoot()');
  }

  // Regression: holding W then pressing Meta (macOS Command swallows keyup) must clear moveKeys
  globalThis.window.dispatchEvent({
    type: 'keydown', key: 'w', code: 'KeyW', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
    target: { tagName: 'BODY' }, preventDefault() {},
  });
  if (!app.interact.moveKeys.has('w')) {
    violations.push('WASD KeyW did not register in moveKeys');
  }
  globalThis.window.dispatchEvent({
    type: 'keydown', key: 'Meta', code: 'MetaLeft', shiftKey: false, altKey: false, ctrlKey: false, metaKey: true,
    target: { tagName: 'BODY' }, preventDefault() {},
  });
  if (app.interact.moveKeys.size !== 0) {
    violations.push('pressing Command (Meta) did not clear held WASD moveKeys (causes runaway camera on macOS)');
  }

  // Regression: every handled hotkey must call preventDefault() so macOS WKWebView never plays NSBeep()
  const hotkeyChecks = [
    { key: 'g', code: 'KeyG' },
    { key: 'i', code: 'KeyI' },
    { key: 't', code: 'KeyT' },
    { key: 'y', code: 'KeyY' },
    { key: 'c', code: 'KeyC' },
    { key: 'm', code: 'KeyM' },
    { key: 'ArrowLeft', code: 'ArrowLeft' },
    { key: 'ArrowRight', code: 'ArrowRight' },
    { key: 'ArrowUp', code: 'ArrowUp' },
    { key: 'ArrowDown', code: 'ArrowDown' },
    { key: 'Escape', code: 'Escape' },
    { key: '?', code: 'Slash', shiftKey: true },
  ];
  for (const hk of hotkeyChecks) {
    let prevented = false;
    globalThis.window.dispatchEvent({
      type: 'keydown',
      key: hk.key,
      code: hk.code,
      shiftKey: !!hk.shiftKey,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      target: { tagName: 'BODY' },
      preventDefault() { prevented = true; },
    });
    if (!prevented) {
      violations.push(`hotkey ${hk.code} did not call preventDefault() (triggers macOS alert beep)`);
    }
  }
  // Restore defaults toggled above
  if (app.mode !== 'aim') app.setMode('aim');
  app.setGhostBall(true);
  app.setContactDot(true);
  app.setTargetPath(false);
  app.setCuePath(true);
}

// verify 3D cue view places the cue ball near the bottom quarter (~23% from bottom)
// and keeps the look-ahead target clamped inside the room bounds near cushions
{
  const THREE = await import('three');
  r3dTest.camera = new THREE.PerspectiveCamera(42, 16 / 10, 0.05, 60);
  const ny = 0.062 + app.ballRadius;
  const cx = app.table.w / 2;
  const cy = app.table.l * 0.25;
  const pose = r3dTest._cueCameraPose(cx, cy, ny, 0, 1);
  r3dTest.camera.position.copy(pose.pos);
  r3dTest.camera.lookAt(pose.target);
  r3dTest.camera.updateMatrixWorld();
  const ballNdc = new THREE.Vector3(cx, ny, cy).project(r3dTest.camera);
  const bottomFrac = (ballNdc.y + 1) * 0.5;
  if (bottomFrac < 0.21 || bottomFrac > 0.25) {
    violations.push(`cue view vertical ball placement out of bottom-quarter range: ${(bottomFrac * 100).toFixed(1)}%`);
  }
  if (pose.target.z <= cy + 0.4) {
    violations.push(`cue view target did not look ahead of the cue ball (target.z=${pose.target.z}, cue.y=${cy})`);
  }
  // Aiming directly into a nearby left cushion must clamp target inside the room-pad box
  const railPose = r3dTest._cueCameraPose(0.08, app.table.l / 2, ny, -1, 0);
  if (railPose.target.x < -0.141) {
    violations.push(`cue view look-ahead target escaped cushion room clamp (x=${railPose.target.x})`);
  }
}

// ---------------------------------------------------------------- verdict
const required = ['arc', 'arcTo', 'fillRect', 'createRadialGradient', 'drawImage'];
for (const m of required) {
  if (!calls[m]) violations.push(`expected canvas method never called: ${m}`);
}
if (violations.length) {
  console.error(`UI SMOKE FAILED — ${violations.length} violation(s):`);
  for (const v of violations) console.error('  ' + v);
  process.exit(1);
}
console.log('UI smoke OK');
console.log(`  canvas calls: ${Object.entries(calls).map(([k, n]) => `${k}×${n}`).join(', ')}`);
console.log(`  playback: ${app.playback.time.toFixed(1)}s / ${app.playback.duration.toFixed(1)}s, ` +
            `banner shown: ${getEl('banner').className || '(none)'}`);
