/* Live sky globe: real satellites at SGP4 positions computed from live elements.

   What is drawn, and where it comes from:
   - every object: one instanced draw call; positions from the propagation
     worker (sky/worker.js), extrapolated between worker frames with a
     second-order step (position, velocity, gravity), so the frame rate does not
     depend on the catalog size;
   - brightness: sunlit or in the Earth's shadow, from the worker's shadow test
     against the real Sun position (sky/sun.js);
   - the Earth's rotation: GMST at the displayed instant; day and night from the
     same Sun;
   - the selected object's orbit (inertial), ground track (past and future,
     Earth-fixed), coverage footprint, and the ground sites;
   - the radiation layer: the model of sim/environment.js fed with live inputs.

   Scene units: 1 unit = 1000 km, Earth axis +Y. TEME (x, y, z) maps to the
   scene as (x, z, -y); the Earth group carries GMST, so anything Earth-fixed
   lives inside it. */

import * as THREE from '../../../visualization/vendor/three.module.min.js';
import { OrbitControls } from '../../../visualization/vendor/OrbitControls.js';
import { buildEarth, buildAtmosphere, buildRadiation, latLonToLocal } from '../globe.js';
import { radiationGrid } from '../../../sim/environment.js';

const KM = 1 / 1000;
const R = 6.371;
const MU = 398600.4418;
const RAD_W = 144, RAD_H = 72;

export const GROUP_STYLE = {
  stations: { color: '#ffffff', size: 7.5, label: 'Space stations' },
  weather: { color: '#5ec8ff', size: 5, label: 'Weather' },
  resource: { color: '#b9a6ff', size: 5, label: 'Earth observation' },
  iridium: { color: '#ff8fcf', size: 4.5, label: 'Iridium' },
  oneweb: { color: '#7fe3e0', size: 3.6, label: 'OneWeb' },
  starlink: { color: '#9fb2cf', size: 2.6, label: 'Starlink' },
  leo: { color: '#e4e1d8', size: 2.8, label: 'Other active LEO' },
};

function instancedMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending,
    uniforms: { uViewport: { value: new THREE.Vector2(1, 1) }, uPixel: { value: 1 }, uSel: { value: -1 }, uHover: { value: -1 } },
    vertexShader: /* glsl */`
      attribute vec3 iPos; attribute vec3 iColor; attribute float iSize; attribute float iState;
      uniform vec2 uViewport; uniform float uPixel; uniform float uSel; uniform float uHover;
      varying vec3 vC; varying vec2 vUv; varying float vA;
      void main() {
        float hidden = step(iState, 0.5);            // 0 = not drawn
        float shade = iState > 1.5 ? 0.38 : 1.0;      // 2 = in the Earth's shadow
        float id = float(gl_InstanceID);
        float sel = (abs(id - uSel) < 0.5 || abs(id - uHover) < 0.5) ? 1.0 : 0.0;
        vC = iColor * shade;
        vA = 1.0 - hidden;
        vUv = position.xy;
        vec4 clip = projectionMatrix * viewMatrix * vec4(iPos, 1.0);
        float px = (iSize + sel * 6.0) * uPixel * (1.0 - hidden);
        clip.xy += position.xy * px / uViewport * clip.w * 2.0;
        gl_Position = clip;
      }`,
    fragmentShader: /* glsl */`
      varying vec3 vC; varying vec2 vUv; varying float vA;
      void main() {
        float r = length(vUv) * 2.0;
        if (r > 1.0 || vA < 0.5) discard;
        float core = smoothstep(1.0, 0.35, r);
        gl_FragColor = vec4(vC * core, core);
      }`,
  });
}

function ringSprite() {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3));
  const m = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: false,
    uniforms: { uSize: { value: 26 }, uColor: { value: new THREE.Color('#ffffff') } },
    vertexShader: 'uniform float uSize; void main(){ gl_PointSize = uSize; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: `uniform vec3 uColor; void main(){ float r = length(gl_PointCoord - 0.5);
      float a = smoothstep(0.5, 0.46, r) * smoothstep(0.38, 0.42, r); if (a < 0.02) discard; gl_FragColor = vec4(uColor, a); }`,
  });
  const p = new THREE.Points(g, m);
  p.frustumCulled = false;
  p.renderOrder = 10;
  return p;
}

function lineObj(max, color, opacity, dashed = false) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(max * 3), 3));
  g.setDrawRange(0, 0);
  const mat = dashed
    ? new THREE.LineDashedMaterial({ color, transparent: true, opacity, depthWrite: false, dashSize: 0.12, gapSize: 0.09 })
    : new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
  const l = new THREE.Line(g, mat);
  l.frustumCulled = false;
  return l;
}

const IMG = (f) => new URL(`../../../visualization/img/${f}`, import.meta.url).href;

/* Options: onPick and onHover for selection; reducedMotion() stops the drift;
   interactive: false makes a backdrop (no drag, zoom or picking, so the page
   scrolls through it); cameraAt sets the opening camera position. */
export function createSkyGlobe(container, { onPick, onHover, reducedMotion = () => false, interactive = true, cameraAt = null, spin = 0.35 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'globe-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Globe showing real satellites at positions computed from public orbital elements. Use the search or the list to select one.');
  container.appendChild(canvas);
  const labels = document.createElement('div');
  labels.className = 'globe-labels';
  container.appendChild(labels);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
  const maxDpr = Math.min(2, window.devicePixelRatio || 1);
  let dpr = maxDpr;
  renderer.setPixelRatio(dpr);
  renderer.setClearColor(0x000000, 1);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, 0.05, 3000);
  camera.position.set(...(cameraAt || [-8, 10, 25]));
  const controls = new OrbitControls(camera, canvas);
  controls.enabled = interactive;
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.rotateSpeed = 0.45;
  controls.enablePan = false;
  controls.minDistance = 7.4;
  controls.maxDistance = 120;
  controls.autoRotateSpeed = spin;

  // star sky and the Earth
  const skyMat = new THREE.MeshBasicMaterial({ color: 0x5a6070, side: THREE.BackSide, depthWrite: false });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(900, 48, 32), skyMat);
  sky.rotation.z = 0.35;
  scene.add(sky);
  const earthGroup = new THREE.Group();
  scene.add(earthGroup);
  const earth = buildEarth(null);
  earthGroup.add(earth);
  const rad = buildRadiation();
  rad.mesh.visible = false;
  earthGroup.add(rad.mesh);
  scene.add(buildAtmosphere());
  const loader = new THREE.TextureLoader();
  const setMap = (t) => { t.anisotropy = 4; earth.material.uniforms.uMap.value = t; earth.material.uniforms.uHasMap.value = 1; };
  // the small sheet first, for a fast first view; the full one after
  loader.load(IMG('earth-blue-marble-1k.webp'), (t) => {
    setMap(t);
    loader.load(IMG('earth-blue-marble.webp'), setMap);
  });
  loader.load(IMG('night-sky.webp'), (t) => { skyMat.map = t; skyMat.color.set(0x70767f); skyMat.needsUpdate = true; });

  // instanced objects
  const quad = new THREE.PlaneGeometry(1, 1);
  let geo = null;
  let cap = 0;
  let iPos, iColor, iSize, iState;
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), instancedMaterial());
  mesh.frustumCulled = false;
  scene.add(mesh);
  /* Capacity grows by building a new geometry: replacing attributes on a
     geometry the renderer has already bound is not reliably picked up. */
  function ensure(n) {
    if (n <= cap) return;
    cap = Math.max(n, Math.ceil(cap * 1.5), 2048);
    const grow = (old, size) => { const a = new Float32Array(cap * size); if (old) a.set(old.array.subarray(0, Math.min(old.array.length, a.length))); return a; };
    iPos = new THREE.InstancedBufferAttribute(grow(iPos, 3), 3); iPos.setUsage(THREE.DynamicDrawUsage);
    iColor = new THREE.InstancedBufferAttribute(grow(iColor, 3), 3);
    iSize = new THREE.InstancedBufferAttribute(grow(iSize, 1), 1);
    iState = new THREE.InstancedBufferAttribute(grow(iState, 1), 1); iState.setUsage(THREE.DynamicDrawUsage);
    const g = new THREE.InstancedBufferGeometry();
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    g.setAttribute('iPos', iPos); g.setAttribute('iColor', iColor); g.setAttribute('iSize', iSize); g.setAttribute('iState', iState);
    if (geo) geo.dispose();
    geo = g;
    mesh.geometry = g;
  }

  // selection layers
  const ring = ringSprite();
  scene.add(ring);
  const orbit = lineObj(361, 0xffffff, 0.35);
  scene.add(orbit);
  const trackPast = lineObj(400, 0xffffff, 0.28, true);
  const trackFuture = lineObj(400, 0xffffff, 0.85);
  earthGroup.add(trackPast, trackFuture);
  const foot = lineObj(129, 0x9fd7ff, 0.75);
  earthGroup.add(foot);
  const footFill = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: 0x9fd7ff, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide }));
  footFill.frustumCulled = false;
  earthGroup.add(footFill);
  const sites = new THREE.Group();
  earthGroup.add(sites);

  const state = {
    n: 0, sel: -1, hover: -1, visible: null, colors: null, base: null, vel: null, flags: null, baseMs: 0,
    cpuPos: null, width: 1, height: 1, layers: { tracks: true, footprint: true, sites: true, radiation: false },
    siteList: [], siteLabels: [], idle: 0, interacted: false, frameMs: 16, slowFor: 0, fastFor: 0,
  };

  controls.addEventListener('start', () => { state.interacted = true; controls.autoRotate = false; state.idle = 0; });

  function resize() {
    const r = container.getBoundingClientRect();
    state.width = Math.max(1, r.width); state.height = Math.max(1, r.height);
    renderer.setSize(state.width, state.height, false);
    canvas.style.width = `${state.width}px`;
    canvas.style.height = `${state.height}px`;
    camera.aspect = state.width / state.height;
    camera.updateProjectionMatrix();
    mesh.material.uniforms.uViewport.value.set(state.width, state.height);
    mesh.material.uniforms.uPixel.value = 1;
    ring.material.uniforms.uSize.value = 26 * renderer.getPixelRatio();
  }
  new ResizeObserver(resize).observe(container);
  resize();

  /* ---- objects ---- */
  const col = new THREE.Color();
  function setObjects(objects) {
    state.n = objects.length;
    ensure(state.n);
    for (let i = 0; i < state.n; i++) {
      const st = GROUP_STYLE[objects[i].group] || GROUP_STYLE.leo;
      col.set(st.color);
      iColor.setXYZ(i, col.r, col.g, col.b);
      iSize.setX(i, st.size);
    }
    iColor.needsUpdate = true; iSize.needsUpdate = true;
    geo.instanceCount = state.n;
    iPos.needsUpdate = true; iState.needsUpdate = true;
    state.cpuPos = new Float32Array(state.n * 3);
    state.visible = state.visible && state.visible.length === state.n ? state.visible : new Uint8Array(state.n).fill(1);
  }
  function setVisible(mask) { state.visible = mask; }

  /* worker frame: TEME positions (km), velocities, flags */
  function setFrame(ms, pos, vel, flags) {
    state.base = pos; state.vel = vel; state.flags = flags; state.baseMs = ms;
  }

  /* ---- selection layers ---- */
  const v3 = new THREE.Vector3();
  function setTrack(track) {
    const { teme, ecef, ok, splitIdx } = track || {};
    for (const [line, from, to] of [[trackPast, 0, splitIdx], [trackFuture, splitIdx, ok ? ok.length : 0]]) {
      const pos = line.geometry.attributes.position;
      let k = 0;
      if (track) {
        for (let i = from; i < to && k < 400; i++) {
          if (!ok[i]) continue;
          const x = ecef[i * 3], y = ecef[i * 3 + 1], z = ecef[i * 3 + 2];
          const r = Math.hypot(x, y, z);
          const s = (R * 1.003) / r;
          pos.setXYZ(k++, x * s, z * s, -y * s);
        }
      }
      pos.needsUpdate = true;
      line.geometry.setDrawRange(0, k);
      line.computeLineDistances();
    }
    const opos = orbit.geometry.attributes.position;
    let k = 0;
    if (track && track.orbit) {
      const t = track.orbit;
      for (let i = 0; i < t.length / 3 && k < 361; i++) opos.setXYZ(k++, t[i * 3] * KM, t[i * 3 + 2] * KM, -t[i * 3 + 1] * KM);
    }
    opos.needsUpdate = true;
    orbit.geometry.setDrawRange(0, k);
  }

  function setFootprint(lat, lon, halfDeg) {
    if (lat == null) { foot.geometry.setDrawRange(0, 0); footFill.visible = false; return; }
    const D = Math.PI / 180;
    const la = lat * D, lo = lon * D, h = halfDeg * D;
    const pos = foot.geometry.attributes.position;
    const fill = [];
    const c = latLonToLocal(lat, lon, R * 1.002, new THREE.Vector3());
    for (let i = 0; i <= 128; i++) {
      const az = (i / 128) * Math.PI * 2;
      const pla = Math.asin(Math.sin(la) * Math.cos(h) + Math.cos(la) * Math.sin(h) * Math.cos(az));
      const plo = lo + Math.atan2(Math.sin(az) * Math.sin(h) * Math.cos(la), Math.cos(h) - Math.sin(la) * Math.sin(pla));
      latLonToLocal(pla / D, plo / D, R * 1.002, v3);
      pos.setXYZ(i, v3.x, v3.y, v3.z);
      if (i) fill.push(c.x, c.y, c.z, ...prev, v3.x, v3.y, v3.z);
      var prev = [v3.x, v3.y, v3.z]; // eslint-disable-line no-var
    }
    pos.needsUpdate = true;
    foot.geometry.setDrawRange(0, 129);
    footFill.geometry.setAttribute('position', new THREE.Float32BufferAttribute(fill, 3));
    footFill.visible = state.layers.footprint;
  }

  function setSites(list) {
    state.siteList = list;
    while (sites.children.length) sites.remove(sites.children[0]);
    for (const el of state.siteLabels) el.remove();
    state.siteLabels = [];
    const g = new THREE.BufferGeometry();
    const arr = [];
    for (const s of list) { latLonToLocal(s.lat, s.lon, R * 1.002, v3); arr.push(v3.x, v3.y, v3.z); }
    g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    const m = new THREE.PointsMaterial({ color: 0xf4f4f2, size: 7, sizeAttenuation: false, transparent: true, opacity: 0.9, depthWrite: false });
    const p = new THREE.Points(g, m);
    sites.add(p);
    for (const s of list) {
      const el = document.createElement('span');
      el.className = 'gl gl-site';
      el.textContent = s.name;
      el.setAttribute('aria-hidden', 'true');
      labels.appendChild(el);
      state.siteLabels.push(el);
    }
  }

  function setRadiation(sw, altKm = 550) {
    if (!sw) { rad.mesh.visible = false; return; }
    radiationGrid(sw, 0, altKm, RAD_W, RAD_H, rad.grid);
    const k = 1 / Math.log10(300);
    for (let j = 0; j < RAD_H; j++) {
      const dst = (RAD_H - 1 - j) * RAD_W;
      for (let i = 0; i < RAD_W; i++) {
        const f = rad.grid[j * RAD_W + i];
        rad.data[dst + i] = Math.max(0, Math.min(255, Math.round(Math.log10(Math.max(1, f)) * k * 255)));
      }
    }
    rad.tex.needsUpdate = true;
    rad.mesh.visible = state.layers.radiation;
    let max = 0;
    for (let i = 0; i < rad.grid.length; i++) if (rad.grid[i] > max) max = rad.grid[i];
    return max;
  }

  function setLayer(name, on) {
    state.layers[name] = on;
    if (name === 'radiation') rad.mesh.visible = on;
    if (name === 'sites') { sites.visible = on; for (const el of state.siteLabels) el.hidden = !on; }
    if (name === 'tracks') { trackPast.visible = on; trackFuture.visible = on; orbit.visible = on; }
    if (name === 'footprint') { foot.visible = on; footFill.visible = on && foot.geometry.drawRange.count > 0; }
  }

  /* ---- picking ---- */
  const tmp = new THREE.Vector3();
  function occluded(x, y, z) {
    const c = camera.position;
    const dx = x - c.x, dy = y - c.y, dz = z - c.z;
    const L = Math.hypot(dx, dy, dz);
    const ux = dx / L, uy = dy / L, uz = dz / L;
    const b = c.x * ux + c.y * uy + c.z * uz;
    const cc = c.x * c.x + c.y * c.y + c.z * c.z - R * R;
    const disc = b * b - cc;
    if (disc < 0) return false;
    const t1 = -b - Math.sqrt(disc);
    return t1 > 0 && t1 < L;
  }
  function toScreen(x, y, z, out) {
    tmp.set(x, y, z).project(camera);
    out.x = (tmp.x * 0.5 + 0.5) * state.width;
    out.y = (-tmp.y * 0.5 + 0.5) * state.height;
    out.z = tmp.z;
    return out;
  }
  function nearest(px, py, maxPx = 14) {
    let best = -1, bd = maxPx * maxPx;
    const s = { x: 0, y: 0, z: 0 };
    const P = state.cpuPos;
    if (!P) return -1;
    for (let i = 0; i < state.n; i++) {
      if (!state.visible[i] || !state.flags || !(state.flags[i] & 1)) continue;
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      toScreen(x, y, z, s);
      if (s.z > 1 || s.x < -20 || s.y < -20 || s.x > state.width + 20 || s.y > state.height + 20) continue;
      const d = (s.x - px) ** 2 + (s.y - py) ** 2;
      if (d < bd && !occluded(x, y, z)) { bd = d; best = i; }
    }
    return best;
  }
  let down = null;
  canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
  canvas.addEventListener('pointerup', (e) => {
    if (!down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    down = null;
    if (moved > 5) return;
    const r = canvas.getBoundingClientRect();
    const i = nearest(e.clientX - r.left, e.clientY - r.top);
    if (onPick) onPick(i);
  });
  let hoverAt = 0;
  canvas.addEventListener('pointermove', (e) => {
    if (e.buttons) return;
    const now = performance.now();
    if (now - hoverAt < 60) return;
    hoverAt = now;
    const r = canvas.getBoundingClientRect();
    const i = nearest(e.clientX - r.left, e.clientY - r.top, 10);
    if (i !== state.hover) { state.hover = i; canvas.style.cursor = i >= 0 ? 'pointer' : ''; if (onHover) onHover(i); }
  });
  canvas.addEventListener('pointerleave', () => { if (state.hover !== -1) { state.hover = -1; if (onHover) onHover(-1); } });

  /* ---- labels ---- */
  const selLabel = document.createElement('span');
  selLabel.className = 'gl gl-sel';
  selLabel.setAttribute('aria-hidden', 'true');
  const hovLabel = document.createElement('span');
  hovLabel.className = 'gl';
  hovLabel.setAttribute('aria-hidden', 'true');
  labels.append(selLabel, hovLabel);
  const scr = { x: 0, y: 0, z: 0 };
  function placeLabel(el, i, text) {
    if (i < 0 || !state.cpuPos) { el.hidden = true; return; }
    const P = state.cpuPos;
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    toScreen(x, y, z, scr);
    if (scr.z > 1 || occluded(x, y, z)) { el.hidden = true; return; }
    el.hidden = false;
    if (el.textContent !== text) el.textContent = text;
    el.style.transform = `translate(${Math.round(scr.x + 12)}px, ${Math.round(scr.y - 9)}px)`;
  }

  /* ---- fly to ---- */
  let fly = null;
  let flyPending = -1;
  function flyTo(i) {
    if (i < 0) return;
    const P = state.cpuPos;
    // no position yet (first worker frame not in, or the object just loaded): fly when it is
    if (!P || !state.flags || state.flags.length <= i || !(state.flags[i] & 1) || Math.hypot(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]) < R) { flyPending = i; return; }
    flyPending = -1;
    const p = new THREE.Vector3(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
    const dist = Math.max(14, p.length() * 2.1);
    const to = p.clone().normalize().multiplyScalar(dist);
    if (reducedMotion()) { camera.position.copy(to); controls.update(); return; }
    fly = { from: camera.position.clone(), to, t0: performance.now(), dur: 900 };
    controls.autoRotate = false;
  }

  /* ---- per frame ---- */
  const sunV = new THREE.Vector3();
  let names = [];
  function setNames(list) { names = list; }
  function update(ms, gmst, sunDir, view) {
    earthGroup.rotation.y = gmst;
    sunV.set(sunDir[0], sunDir[2], -sunDir[1]).normalize();
    earth.material.uniforms.uSun.value.copy(sunV);
    state.sel = view.sel; mesh.material.uniforms.uSel.value = view.sel; mesh.material.uniforms.uHover.value = state.hover;
    // extrapolate the worker's frame to the displayed instant
    if (state.base && state.base.length === state.n * 3) {
      const dt = (ms - state.baseMs) / 1000;
      const B = state.base, V = state.vel, F = state.flags, P = state.cpuPos, out = iPos.array, st = iState.array, vis = state.visible;
      for (let i = 0; i < state.n; i++) {
        const k = i * 3;
        const f = F[i];
        if (!(f & 1) || !vis[i]) { st[i] = 0; continue; }
        const x = B[k], y = B[k + 1], z = B[k + 2];
        const r2 = x * x + y * y + z * z;
        const g = -MU / (r2 * Math.sqrt(r2)) * 0.5 * dt * dt;
        const px = x + V[k] * dt + g * x, py = y + V[k + 1] * dt + g * y, pz = z + V[k + 2] * dt + g * z;
        P[k] = px * KM; P[k + 1] = pz * KM; P[k + 2] = -py * KM;
        out[k] = P[k]; out[k + 1] = P[k + 1]; out[k + 2] = P[k + 2];
        st[i] = f & 2 ? 2 : 1;
      }
      iPos.needsUpdate = true; iState.needsUpdate = true;
    }
    // selection ring
    if (view.sel >= 0 && state.cpuPos && state.flags && (state.flags[view.sel] & 1)) {
      const P = state.cpuPos;
      ring.geometry.attributes.position.setXYZ(0, P[view.sel * 3], P[view.sel * 3 + 1], P[view.sel * 3 + 2]);
      ring.geometry.attributes.position.needsUpdate = true;
      ring.visible = !occluded(P[view.sel * 3], P[view.sel * 3 + 1], P[view.sel * 3 + 2]);
    } else ring.visible = false;
    placeLabel(selLabel, view.sel, view.sel >= 0 ? names[view.sel] || '' : '');
    placeLabel(hovLabel, state.hover !== view.sel ? state.hover : -1, state.hover >= 0 ? names[state.hover] || '' : '');
    // ground site labels
    if (state.layers.sites) {
      state.siteList.forEach((s, j) => {
        latLonToLocal(s.lat, s.lon, R * 1.002, v3);
        v3.applyMatrix4(earthGroup.matrixWorld);
        toScreen(v3.x, v3.y, v3.z, scr);
        const el = state.siteLabels[j];
        const hide = scr.z > 1 || occluded(v3.x * 1.01, v3.y * 1.01, v3.z * 1.01) || v3.dot(camera.position) < 0;
        el.hidden = hide;
        if (!hide) el.style.transform = `translate(${Math.round(scr.x + 8)}px, ${Math.round(scr.y - 8)}px)`;
      });
    }
    // camera: fly, or drift slowly while nobody is touching it
    if (flyPending >= 0) flyTo(flyPending);
    const now = performance.now();
    if (fly) {
      const u = Math.min(1, (now - fly.t0) / fly.dur);
      const e = u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
      camera.position.lerpVectors(fly.from, fly.to, e);
      if (u >= 1) fly = null;
    }
    controls.autoRotate = !state.interacted && !reducedMotion() && view.autoRotate !== false;
    controls.update();
  }

  /* adaptive quality: lower the pixel ratio when frames run long, raise it
     again when they are short */
  let last = performance.now();
  function render() {
    const now = performance.now();
    const dt = now - last;
    last = now;
    state.frameMs = state.frameMs * 0.92 + dt * 0.08;
    if (state.frameMs > 24) { state.slowFor += dt; state.fastFor = 0; } else if (state.frameMs < 14) { state.fastFor += dt; state.slowFor = 0; }
    if (state.slowFor > 1500 && dpr > 0.75) { dpr = Math.max(0.75, dpr - 0.5); renderer.setPixelRatio(dpr); resize(); state.slowFor = 0; }
    if (state.fastFor > 6000 && dpr < maxDpr) { dpr = Math.min(maxDpr, dpr + 0.5); renderer.setPixelRatio(dpr); resize(); state.fastFor = 0; }
    renderer.render(scene, camera);
  }

  return {
    canvas, setObjects, setVisible, setFrame, setTrack, setFootprint, setSites, setRadiation, setLayer, setNames,
    update, render, flyTo, resize,
    get quality() { return { dpr, frameMs: state.frameMs }; },
    get hover() { return state.hover; },
    cpuPositionOf(i) { const P = state.cpuPos; return P ? [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]] : null; },
    nearestOnScreen: nearest,
  };
}
