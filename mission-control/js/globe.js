/* Mission Control globe: the simulated constellation drawn from engine state.

   Nothing here invents motion. Satellite positions are the engine's own ECI
   positions, the day/night terminator is the engine's sun vector, the
   particle-flux overlay is the engine's radiation model sampled on a grid,
   the crosslinks are the links the engine computed, and a moving packet is a
   transfer's real progress (sent GB / size GB) along its real route.

   Scene units: 1 unit = 1000 km. Earth axis = +Y. ECI (x, y, z) maps to the
   scene as (x, z, -y), and the earth group carries the rotation angle, so
   anything in geographic coordinates lives inside it. */

import * as THREE from '../../visualization/vendor/three.module.min.js';
import { OrbitControls } from '../../visualization/vendor/OrbitControls.js';
import { radiationGrid } from '../../sim/environment.js';
import { GROUND_STATIONS } from '../../sim/network.js';
import { eciAt, earthAngle, periodSec } from '../../sim/orbit.js';
import { ALT_KM } from '../../sim/state.js';

const KM = 1 / 1000;
const R = 6.371;
const RAD_W = 144, RAD_H = 72;

/* status colours, dark-tone values from styles/tokens.css */
const COL = {
  nominal: new THREE.Color('#3ad389'),
  watch: new THREE.Color('#ffca16'),
  fault: new THREE.Color('#ff6b5f'),
  off: new THREE.Color('#787d86'),
  white: new THREE.Color('#f4f4f2'),
  rad: new THREE.Color('#b48cff'),
};

export function eciToScene(p, out) {
  return out.set(p[0] * KM, p[2] * KM, -p[1] * KM);
}

export function latLonToLocal(lat, lon, r, out) {
  const la = lat * Math.PI / 180, lo = lon * Math.PI / 180;
  // ECEF (x, y, z) -> scene-local (x, z, -y), same mapping as ECI
  return out.set(r * Math.cos(la) * Math.cos(lo), r * Math.sin(la), -r * Math.cos(la) * Math.sin(lo));
}

export function buildEarth(tex) {
  const geo = new THREE.SphereGeometry(R, 128, 96);
  const mat = new THREE.ShaderMaterial({
    uniforms: { uMap: { value: tex }, uSun: { value: new THREE.Vector3(1, 0, 0) }, uHasMap: { value: tex ? 1 : 0 } },
    vertexShader: /* glsl */`
      varying vec2 vUv; varying vec3 vN; varying vec3 vP;
      void main() {
        vUv = uv;
        vN = normalize(mat3(modelMatrix) * normal);
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vP = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D uMap; uniform vec3 uSun; uniform float uHasMap;
      varying vec2 vUv; varying vec3 vN; varying vec3 vP;
      void main() {
        vec3 base = uHasMap > 0.5 ? texture2D(uMap, vUv).rgb : vec3(0.08, 0.12, 0.18);
        float l = dot(base, vec3(0.299, 0.587, 0.114));
        vec3 col = mix(vec3(l), base, 1.15) * 1.22 + 0.02;
        float oceanW = smoothstep(0.03, 0.20, base.b - max(base.r, base.g));
        col = mix(col, col * vec3(0.6, 0.85, 1.25), oceanW * 0.5);
        vec3 n = normalize(vN);
        float d = dot(n, normalize(uSun));
        float day = smoothstep(-0.10, 0.12, d);
        vec3 night = col * vec3(0.07, 0.085, 0.13) + vec3(0.004, 0.006, 0.012);
        col = mix(night, col, day);
        vec3 v = normalize(cameraPosition - vP);
        float rim = pow(1.0 - clamp(dot(v, n), 0.0, 1.0), 4.0);
        col += vec3(0.10, 0.28, 0.45) * rim * (0.08 + 0.25 * day);
        gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }`,
  });
  return new THREE.Mesh(geo, mat);
}

export function buildAtmosphere() {
  const geo = new THREE.SphereGeometry(R * 1.02, 96, 64);
  const mat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.BackSide, blending: THREE.AdditiveBlending,
    uniforms: { uColor: { value: new THREE.Color(0x54d2ff) } },
    vertexShader: /* glsl */`
      varying vec3 vN; varying vec3 vP;
      void main() {
        vN = normalize(mat3(modelMatrix) * normal);
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vP = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uColor; varying vec3 vN; varying vec3 vP;
      void main() {
        vec3 v = normalize(cameraPosition - vP);
        float f = pow(1.0 - abs(dot(v, vN)), 5.0);
        gl_FragColor = vec4(uColor, f * 0.75);
      }`,
  });
  return new THREE.Mesh(geo, mat);
}

export function buildRadiation() {
  const data = new Uint8Array(RAD_W * RAD_H);
  const tex = new THREE.DataTexture(data, RAD_W, RAD_H, THREE.RedFormat, THREE.UnsignedByteType);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  const geo = new THREE.SphereGeometry(R * 1.006, 96, 64);
  const mat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: { uRad: { value: tex }, uOpacity: { value: 1 } },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`
      uniform sampler2D uRad; uniform float uOpacity; varying vec2 vUv;
      void main() {
        float v = texture2D(uRad, vUv).r;
        float a = smoothstep(0.10, 0.85, v) * 0.62 * uOpacity;
        vec3 c = mix(vec3(0.55, 0.36, 1.0), vec3(1.0, 0.88, 1.0), smoothstep(0.62, 1.0, v));
        gl_FragColor = vec4(c, a);
      }`,
  });
  const mesh = new THREE.Mesh(geo, mat);
  return { mesh, tex, data, grid: new Float32Array(RAD_W * RAD_H) };
}

function pointsMaterial(kind) {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: { uScale: { value: 1 }, uTime: { value: 0 } },
    vertexShader: /* glsl */`
      attribute vec3 color; attribute float size; varying vec3 vC; uniform float uScale;
      void main() {
        vC = color;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = size * uScale;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: kind === 'ring' ? /* glsl */`
      varying vec3 vC;
      void main() {
        float r = length(gl_PointCoord - 0.5);
        float a = smoothstep(0.5, 0.46, r) * smoothstep(0.38, 0.42, r);
        if (a < 0.02) discard;
        gl_FragColor = vec4(vC, a);
      }` : /* glsl */`
      varying vec3 vC;
      void main() {
        float r = length(gl_PointCoord - 0.5);
        if (r > 0.5) discard;
        vec3 c = mix(vec3(0.02, 0.025, 0.03), vC, smoothstep(0.42, 0.33, r));
        gl_FragColor = vec4(c, smoothstep(0.5, 0.44, r));
      }`,
  });
}

function makePoints(n, kind) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('size', new THREE.BufferAttribute(new Float32Array(n), 1));
  g.setDrawRange(0, 0);
  const p = new THREE.Points(g, pointsMaterial(kind));
  p.frustumCulled = false;
  return p;
}

function makeLines(maxSeg, color, opacity) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(maxSeg * 6), 3));
  g.setDrawRange(0, 0);
  const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false }));
  l.frustumCulled = false;
  return l;
}

export function createGlobe(container, { onPick, onHover } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'globe-canvas';
  container.appendChild(canvas);
  const labels = document.createElement('div');
  labels.className = 'globe-labels';
  container.appendChild(labels);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.setClearColor(0x000000, 1);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 3000);
  camera.position.set(0, 9, 24);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.rotateSpeed = 0.45;
  controls.enablePan = false;
  controls.minDistance = 8.6;
  controls.maxDistance = 70;

  // sky
  const skyGeo = new THREE.SphereGeometry(900, 48, 32);
  const skyMat = new THREE.MeshBasicMaterial({ color: 0x5a6070, side: THREE.BackSide, depthWrite: false });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  sky.rotation.z = 0.35;
  scene.add(sky);

  const earthGroup = new THREE.Group();
  scene.add(earthGroup);
  const earth = buildEarth(null);
  earthGroup.add(earth);
  const rad = buildRadiation();
  earthGroup.add(rad.mesh);
  scene.add(buildAtmosphere());

  const loader = new THREE.TextureLoader();
  loader.load('../visualization/img/earth-blue-marble.webp', (t) => {
    t.anisotropy = 4;
    earth.material.uniforms.uMap.value = t;
    earth.material.uniforms.uHasMap.value = 1;
  }, undefined, () => {
    loader.load('../visualization/img/earth-blue-marble-1k.webp', (t) => {
      earth.material.uniforms.uMap.value = t;
      earth.material.uniforms.uHasMap.value = 1;
    });
  });
  loader.load('../visualization/img/night-sky.webp', (t) => { skyMat.map = t; skyMat.color.set(0x9aa0aa); skyMat.needsUpdate = true; });

  // ground stations (geographic, inside the rotating group)
  const gs = makePoints(GROUND_STATIONS.length, 'ring');
  {
    const pos = gs.geometry.attributes.position, col = gs.geometry.attributes.color, size = gs.geometry.attributes.size;
    const v = new THREE.Vector3();
    GROUND_STATIONS.forEach((g, i) => {
      latLonToLocal(g.lat, g.lon, R * 1.002, v);
      pos.setXYZ(i, v.x, v.y, v.z);
      col.setXYZ(i, 0.85, 0.88, 0.92);
      size.setX(i, 9);
    });
    gs.geometry.setDrawRange(0, GROUND_STATIONS.length);
  }
  earthGroup.add(gs);

  // orbital plane tracks
  const tracks = [];
  for (let p = 0; p < 3; p++) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(181 * 3), 3));
    const line = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xc8d2dc, transparent: true, opacity: 0.09, depthWrite: false }));
    line.frustumCulled = false;
    scene.add(line);
    tracks.push(line);
  }
  let tracksAt = -1e9;

  const links = makeLines(200, 0x9fc3dc, 0.20);
  scene.add(links);
  const route = makeLines(40, 0xf4f4f2, 0.95);
  scene.add(route);
  const sats = makePoints(64, 'disc');
  scene.add(sats);
  const rings = makePoints(160, 'ring');
  scene.add(rings);
  const packets = makePoints(16, 'disc');
  scene.add(packets);

  const state = {
    satPos: [], visible: [], radAt: -1e9, showRad: true, showLinks: true,
    follow: null, followDist: 19, selected: null, highlight: new Set(), labelFor: new Map(),
    width: 1, height: 1, lastT: performance.now(), userDragged: false,
  };

  controls.addEventListener('start', () => { state.follow = null; state.userDragged = true; });

  function resize() {
    const r = container.getBoundingClientRect();
    state.width = Math.max(1, r.width); state.height = Math.max(1, r.height);
    renderer.setSize(state.width, state.height, false);
    canvas.style.width = state.width + 'px';
    canvas.style.height = state.height + 'px';
    camera.aspect = state.width / state.height;
    camera.updateProjectionMatrix();
    const s = renderer.getPixelRatio();
    for (const m of [sats.material, rings.material, packets.material, gs.material]) m.uniforms.uScale.value = s;
  }
  new ResizeObserver(resize).observe(container);
  resize();

  /* ---- picking ---- */
  const tmp = new THREE.Vector3();
  function occluded(p) {
    const c = camera.position;
    const dx = p.x - c.x, dy = p.y - c.y, dz = p.z - c.z;
    const L = Math.hypot(dx, dy, dz);
    const ux = dx / L, uy = dy / L, uz = dz / L;
    const b = c.x * ux + c.y * uy + c.z * uz;
    const cc = c.x * c.x + c.y * c.y + c.z * c.z - R * R;
    const disc = b * b - cc;
    if (disc < 0) return false;
    const t1 = -b - Math.sqrt(disc);
    return t1 > 0 && t1 < L;
  }
  function toScreen(p, out) {
    tmp.copy(p).project(camera);
    out.x = (tmp.x * 0.5 + 0.5) * state.width;
    out.y = (-tmp.y * 0.5 + 0.5) * state.height;
    out.z = tmp.z;
    return out;
  }
  function nearestSat(x, y, maxPx = 18) {
    let best = null, bd = maxPx * maxPx;
    const s = { x: 0, y: 0, z: 0 };
    state.satPos.forEach((p, i) => {
      if (!p || occluded(p)) return;
      toScreen(p, s);
      if (s.z > 1) return;
      const d = (s.x - x) ** 2 + (s.y - y) ** 2;
      if (d < bd) { bd = d; best = i; }
    });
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
    const i = nearestSat(e.clientX - r.left, e.clientY - r.top);
    if (i != null && onPick) onPick(i);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (down || !onHover) return;
    const r = canvas.getBoundingClientRect();
    const i = nearestSat(e.clientX - r.left, e.clientY - r.top);
    canvas.style.cursor = i != null ? 'pointer' : 'grab';
    onHover(i);
  });

  /* ---- labels ---- */
  const labelEls = new Map();
  function setLabels(list) {
    // list: [{ idx, text, cls }]
    const keep = new Set();
    for (const L of list) {
      const key = L.idx;
      keep.add(key);
      let el = labelEls.get(key);
      if (!el) {
        el = document.createElement('div');
        el.className = 'glabel';
        labels.appendChild(el);
        labelEls.set(key, el);
      }
      if (el.textContent !== L.text) el.textContent = L.text;
      el.dataset.cls = L.cls || '';
    }
    for (const [k, el] of labelEls) if (!keep.has(k)) { el.remove(); labelEls.delete(k); }
  }
  function placeLabels() {
    const s = { x: 0, y: 0, z: 0 };
    for (const [idx, el] of labelEls) {
      const p = state.satPos[idx];
      if (!p || occluded(p)) { el.style.opacity = '0'; continue; }
      toScreen(p, s);
      if (s.z > 1) { el.style.opacity = '0'; continue; }
      el.style.opacity = '1';
      el.style.transform = `translate(${Math.round(s.x + 10)}px, ${Math.round(s.y - 22)}px)`;
    }
  }

  /* ---- per-frame update from engine state ---- */
  const v3 = new THREE.Vector3();
  const sunV = new THREE.Vector3();
  function update(S, view) {
    // earth rotation and the sun
    earthGroup.rotation.y = earthAngle(S.gmst0, S.t);
    eciToScene(S.sun, sunV).normalize();
    earth.material.uniforms.uSun.value.copy(sunV);

    // radiation overlay from the engine's own model
    rad.mesh.visible = state.showRad;
    if (state.showRad && Math.abs(S.t - state.radAt) >= 20) {
      radiationGrid(S.sw, S.t, S.sats.length ? S.sats.reduce((a, s) => a + s.alt, 0) / S.sats.length : ALT_KM, RAD_W, RAD_H, rad.grid);
      const k = 1 / Math.log10(300);
      for (let j = 0; j < RAD_H; j++) {
        const dst = (RAD_H - 1 - j) * RAD_W; // grid row 0 is +90 lat; texture row 0 is the south pole
        for (let i = 0; i < RAD_W; i++) {
          const f = rad.grid[j * RAD_W + i];
          rad.data[dst + i] = Math.max(0, Math.min(255, Math.round(Math.log10(Math.max(1, f)) * k * 255)));
        }
      }
      rad.tex.needsUpdate = true;
      state.radAt = S.t;
    }

    // plane tracks (RAAN drifts slowly, refresh every few minutes)
    if (Math.abs(S.t - tracksAt) > 240) {
      for (let p = 0; p < 3; p++) {
        const el = S.sats[p * 8].el;
        const T = periodSec(el.a);
        const pos = tracks[p].geometry.attributes.position;
        const e = [0, 0, 0];
        for (let i = 0; i <= 180; i++) {
          eciAt(el, S.t + (i / 180) * T, e);
          eciToScene(e, v3);
          pos.setXYZ(i, v3.x, v3.y, v3.z);
        }
        pos.needsUpdate = true;
      }
      tracksAt = S.t;
    }

    // satellites
    const pos = sats.geometry.attributes.position, col = sats.geometry.attributes.color, size = sats.geometry.attributes.size;
    const n = S.sats.length;
    for (let i = 0; i < n; i++) {
      const sat = S.sats[i];
      const p = state.satPos[i] || (state.satPos[i] = new THREE.Vector3());
      eciToScene(sat.eci, p);
      pos.setXYZ(i, p.x, p.y, p.z);
      const st = view.status ? view.status[i] : sat.status;
      const c = sat.mode === 'off' ? COL.off : (COL[st] || COL.nominal);
      const dim = sat.sunlit ? 1 : 0.78;
      col.setXYZ(i, c.r * dim, c.g * dim, c.b * dim);
      const big = view.selected === i || (view.focus && view.focus.has(i));
      size.setX(i, big ? 13 : 9.5);
    }
    pos.needsUpdate = true; col.needsUpdate = true; size.needsUpdate = true;
    sats.geometry.setDrawRange(0, n);

    // rings: selection, incident, radiation exposure
    const rp = rings.geometry.attributes.position, rc = rings.geometry.attributes.color, rs = rings.geometry.attributes.size;
    let m = 0;
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 260);
    for (let i = 0; i < n; i++) {
      const sat = S.sats[i], p = state.satPos[i];
      if (view.selected === i) { rp.setXYZ(m, p.x, p.y, p.z); rc.setXYZ(m, 1, 1, 1); rs.setX(m, 30); m++; }
      const st = view.status ? view.status[i] : sat.status;
      if (st === 'fault' || st === 'watch') {
        const c = COL[st];
        rp.setXYZ(m, p.x, p.y, p.z); rc.setXYZ(m, c.r, c.g, c.b); rs.setX(m, 20 + 10 * pulse); m++;
      }
      if (view.showExposure && sat.flux.total >= view.exposureMin) {
        rp.setXYZ(m, p.x, p.y, p.z); rc.setXYZ(m, COL.rad.r, COL.rad.g, COL.rad.b); rs.setX(m, 17); m++;
      }
    }
    rp.needsUpdate = true; rc.needsUpdate = true; rs.needsUpdate = true;
    rings.geometry.setDrawRange(0, m);

    // crosslinks
    links.visible = state.showLinks;
    if (state.showLinks) {
      const lp = links.geometry.attributes.position;
      let k = 0;
      for (const l of S.links.links) {
        if (k >= 200) break;
        const a = state.satPos[l.i], b = state.satPos[l.j];
        lp.setXYZ(2 * k, a.x, a.y, a.z); lp.setXYZ(2 * k + 1, b.x, b.y, b.z); k++;
      }
      lp.needsUpdate = true;
      links.geometry.setDrawRange(0, 2 * k);
    }

    // transfers in flight: route + packet at real progress
    const tp = route.geometry.attributes.position;
    const pp = packets.geometry.attributes.position, pc = packets.geometry.attributes.color, ps = packets.geometry.attributes.size;
    let segs = 0, pk = 0;
    for (const tr of S.transfers) {
      if (tr.state !== 'active') continue;
      const path = tr.path;
      const pts = path.map((i) => state.satPos[i]);
      const lens = [];
      let total = 0;
      for (let h = 0; h + 1 < pts.length; h++) {
        if (segs < 40) {
          tp.setXYZ(2 * segs, pts[h].x, pts[h].y, pts[h].z);
          tp.setXYZ(2 * segs + 1, pts[h + 1].x, pts[h + 1].y, pts[h + 1].z);
          segs++;
        }
        const d = pts[h].distanceTo(pts[h + 1]);
        lens.push(d); total += d;
      }
      const stalled = tr.stallUntil > S.t;
      const frac = Math.min(1, tr.sentGB / tr.sizeGB);
      // several packets spaced along the route make direction and speed visible
      for (let q = 0; q < 3 && pk < 16; q++) {
        let f = (frac + q * 0.04) % 1;
        if (q > 0 && f < frac) continue;
        let dist = f * total;
        let h = 0;
        while (h < lens.length - 1 && dist > lens[h]) { dist -= lens[h]; h++; }
        const a = pts[h], b = pts[h + 1] || pts[h];
        const u = lens[h] > 0 ? Math.min(1, dist / lens[h]) : 0;
        v3.copy(a).lerp(b, u);
        pp.setXYZ(pk, v3.x, v3.y, v3.z);
        const c = stalled ? COL.watch : COL.white;
        pc.setXYZ(pk, c.r, c.g, c.b);
        ps.setX(pk, q === 0 ? 9 : 6);
        pk++;
      }
    }
    tp.needsUpdate = true;
    route.geometry.setDrawRange(0, 2 * segs);
    pp.needsUpdate = true; pc.needsUpdate = true; ps.needsUpdate = true;
    packets.geometry.setDrawRange(0, pk);

    setLabels(view.labels || []);
  }

  /* ---- camera ---- */
  function follow(idx, dist = 19) { state.follow = idx; state.followDist = dist; }
  function stopFollow() { state.follow = null; }

  function render() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - state.lastT) / 1000);
    state.lastT = now;
    if (state.follow != null && state.satPos[state.follow]) {
      const p = state.satPos[state.follow];
      // look down on the satellite from above and slightly behind, earth limb in view
      v3.copy(p).normalize();
      const up = new THREE.Vector3(0, 1, 0);
      const side = new THREE.Vector3().crossVectors(v3, up).normalize();
      const want = v3.clone().multiplyScalar(state.followDist).addScaledVector(up, 2.2).addScaledVector(side, 3.2);
      // reduced motion: one cut to the view, then the camera stays put
      const still = document.documentElement.dataset.motion === 'reduce';
      const k = still ? 1 : 1 - Math.exp(-dt * 1.6);
      camera.position.lerp(want, k);
      if (still) state.follow = null;
    }
    controls.update();
    placeLabels();
    renderer.render(scene, camera);
  }

  return {
    update, render, follow, stopFollow,
    setRadiation(on) { state.showRad = on; state.radAt = -1e9; },
    setLinks(on) { state.showLinks = on; },
    get userDragged() { return state.userDragged; },
    canvas,
  };
}
