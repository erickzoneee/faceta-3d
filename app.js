/* =========================================================================
   FACETA — Lógica principal
   - Visor 3D (Three.js) en hero, cotizador y contacto
   - Drag & drop STL → cálculo de volumen, peso, tiempo, precio
   - Cotización en vivo + comparador de materiales
   - WhatsApp con mensaje pre-armado
   ========================================================================= */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

/* =========================================================================
   CONFIGURACIÓN — edita aquí precios, número y branding
   ========================================================================= */
const CONFIG = {
  brand: 'Faceta',
  whatsapp: '525615550445', // Mexico (52) + 10 dígitos
  currency: 'MXN',
  minimumOrder: 50,         // pedido mínimo en MXN
  setupFee: 0,              // costo fijo de preparación

  materials: {
    PLA:  { rate: 3.00, density: 1.24, minPerGram: 1.2, label: 'PLA',  desc: 'Decorativo' },
    PETG: { rate: 4.50, density: 1.27, minPerGram: 1.6, label: 'PETG', desc: 'Resistente' },
    TPU:  { rate: 7.00, density: 1.21, minPerGram: 2.5, label: 'TPU',  desc: 'Flexible' }
  },

  setupTimeMin: 10,         // tiempo fijo de preparación por trabajo (minutos)
  shellFraction: 0.10,      // % del volumen ocupado por paredes/perímetros

  /* Descuento por volumen — escalonado.
     `qty` = cantidad mínima para entrar al tier; `discount` = fracción 0–1.
     Editable: ajusta los umbrales y porcentajes a tu gusto. */
  quantityTiers: [
    { qty: 1,  discount: 0.00 },
    { qty: 5,  discount: 0.05 },
    { qty: 10, discount: 0.10 },
    { qty: 25, discount: 0.15 },
    { qty: 50, discount: 0.20 }
  ],
  maxQuantity: 500
};

const COLOR_NAMES = {
  '#F4C2C2': 'Rosa',
  '#BCE3CB': 'Menta',
  '#B8C9F1': 'Lavanda',
  '#F8DEB1': 'Durazno',
  '#2D2D33': 'Negro mate',
  '#F7F4EE': 'Crudo'
};

/* =========================================================================
   ESTADO GLOBAL
   ========================================================================= */
const state = {
  material: 'PLA',
  infill: 20,         // %
  scale: 100,         // %
  color: '#F4C2C2',
  quantity: 1,        // unidades a producir
  modelName: null,    // null = sin modelo cargado
  // Geometría / métricas
  volume_mm3: 0,
  triangleCount: 0,
  bbox: null,
  dims: null,
  // Upsell
  nfcAddon: false     // ¿agrega NFC + Web?
};

/* =========================================================================
   UTILIDADES
   ========================================================================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function showToast(msg, ms = 2400) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  requestAnimationFrame(() => t.classList.add('is-visible'));
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    t.classList.remove('is-visible');
    setTimeout(() => { t.hidden = true; }, 300);
  }, ms);
}

function format$(n) {
  if (!isFinite(n)) return '—';
  return n.toLocaleString('es-MX', { maximumFractionDigits: 0 });
}

function formatTime(minutes) {
  if (!isFinite(minutes) || minutes <= 0) return '—';
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return m === 0 ? `${h} h` : `${h}h ${m}m`;
}

/* Volumen exacto de una malla cerrada (suma de tetrahedros con signo).
   Soporta geometría indexada (común en geometrías procedurales de Three.js)
   y no indexada (común en STL). */
function computeMeshVolume(geometry) {
  const pos = geometry.attributes.position;
  const arr = pos.array;
  const idx = geometry.index;
  let v = 0;

  if (idx) {
    const ia = idx.array;
    for (let i = 0; i < ia.length; i += 3) {
      const a = ia[i] * 3, b = ia[i+1] * 3, c = ia[i+2] * 3;
      v += signedTetraVolume(
        arr[a],   arr[a+1], arr[a+2],
        arr[b],   arr[b+1], arr[b+2],
        arr[c],   arr[c+1], arr[c+2]
      );
    }
  } else {
    for (let i = 0; i < arr.length; i += 9) {
      v += signedTetraVolume(
        arr[i],   arr[i+1], arr[i+2],
        arr[i+3], arr[i+4], arr[i+5],
        arr[i+6], arr[i+7], arr[i+8]
      );
    }
  }
  return Math.abs(v);
}

function getTriangleCount(geometry) {
  return geometry.index
    ? geometry.index.count / 3
    : geometry.attributes.position.count / 3;
}
function signedTetraVolume(p1x,p1y,p1z, p2x,p2y,p2z, p3x,p3y,p3z) {
  return (
    p1x * (p2y * p3z - p3y * p2z) +
    p2x * (p3y * p1z - p1y * p3z) +
    p3x * (p1y * p2z - p2y * p1z)
  ) / 6;
}

/* Animación numérica suave */
function animateNumber(el, from, to, duration = 600) {
  const start = performance.now();
  const fmt = (v) => format$(Math.round(v));
  cancelAnimationFrame(el._raf);
  function tick(now) {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = fmt(from + (to - from) * eased);
    if (t < 1) el._raf = requestAnimationFrame(tick);
  }
  el._raf = requestAnimationFrame(tick);
}

/* =========================================================================
   CÁLCULO DE COTIZACIÓN
   computeQuote devuelve precio UNITARIO (peso, tiempo, unidad).
   El total con descuento por volumen lo arma computeOrder().
   ========================================================================= */
function computeQuote(material = state.material) {
  const m = CONFIG.materials[material];
  if (!state.volume_mm3 || !m) {
    return { weight: 0, time: 0, unitPrice: 0 };
  }
  const scaleFactor = Math.pow(state.scale / 100, 3);
  const volume_cm3 = (state.volume_mm3 * scaleFactor) / 1000;

  // Densidad efectiva: paredes + relleno
  const fillFraction = state.infill / 100;
  const effectiveFraction = CONFIG.shellFraction + (1 - CONFIG.shellFraction) * fillFraction;
  const weight = volume_cm3 * effectiveFraction * m.density;

  const time = weight * m.minPerGram + CONFIG.setupTimeMin;

  let unitPrice = weight * m.rate + CONFIG.setupFee;
  unitPrice = Math.max(unitPrice, CONFIG.minimumOrder);

  return { weight, time, unitPrice };
}

/* Devuelve el tier activo para una cantidad dada. */
function tierFor(qty) {
  const tiers = CONFIG.quantityTiers;
  let active = tiers[0];
  for (const t of tiers) {
    if (qty >= t.qty) active = t;
  }
  return active;
}

/* Devuelve el siguiente tier (para nudge "lleva X más para…"). */
function nextTier(qty) {
  return CONFIG.quantityTiers.find(t => qty < t.qty) || null;
}

/* Cotización completa para la orden: unidad → subtotal → descuento → total. */
function computeOrder(material = state.material, quantity = state.quantity) {
  const q = computeQuote(material);
  const qty = Math.max(1, Math.min(CONFIG.maxQuantity, quantity | 0));
  const subtotal = q.unitPrice * qty;
  const tier = tierFor(qty);
  const discount = subtotal * tier.discount;
  const total = subtotal - discount;
  const totalTime = q.time * qty;
  return {
    weight: q.weight,
    time: q.time,
    unitPrice: q.unitPrice,
    quantity: qty,
    subtotal,
    discountRate: tier.discount,
    discount,
    total,
    totalTime
  };
}

let _lastPrice = 0;

function refreshUI() {
  const o = computeOrder();
  // Peso, tiempo, material en meta
  $('#weightMeta').textContent = o.weight ? `${o.weight.toFixed(1)} g` : '— g';
  $('#timeMeta').textContent = o.time ? formatTime(o.totalTime) : '— h';
  $('#materialMeta').textContent = state.material;

  // Desglose por unidad/subtotal/descuento (visible si qty > 1)
  const breakdown = $('#priceBreakdown');
  if (breakdown) {
    const showBreakdown = o.quantity > 1 && o.unitPrice > 0;
    breakdown.hidden = !showBreakdown;
    if (showBreakdown) {
      $('#pbUnit').textContent = `$${format$(o.unitPrice)}`;
      $('#pbQtyLabel').textContent = `× ${o.quantity}`;
      $('#pbSubtotal').textContent = `$${format$(o.subtotal)}`;
      const discRow = $('#pbDiscountRow');
      if (o.discount > 0) {
        discRow.hidden = false;
        $('#pbDiscountLabel').textContent = `Descuento ${Math.round(o.discountRate * 100)}%`;
        $('#pbDiscount').textContent = `−$${format$(o.discount)}`;
      } else {
        discRow.hidden = true;
      }
    }
  }

  // Precio total con animación
  const priceEl = $('#priceNum');
  if (o.total) {
    animateNumber(priceEl, _lastPrice, o.total, 500);
    _lastPrice = o.total;
  } else {
    priceEl.textContent = '—';
    _lastPrice = 0;
  }

  // Escalera de tiers de descuento por volumen
  refreshTiers(o);

  // Comparador entre materiales (totales con descuento aplicado)
  const compare = $('#priceCompare');
  if (state.volume_mm3) {
    compare.hidden = false;
    $$('.alt-pill').forEach(pill => {
      const mat = pill.dataset.alt;
      const altTotal = computeOrder(mat).total;
      pill.textContent = `${mat} $${format$(altTotal)}`;
      pill.style.opacity = mat === state.material ? '1' : '0.6';
    });
  } else {
    compare.hidden = true;
  }

  // Botón WhatsApp habilitado solo con modelo cargado
  $('#orderBtn').disabled = !state.modelName;
}

function refreshTiers(o) {
  const tiersEl = $('#volTiers');
  const hintEl = $('#volHint');
  if (!tiersEl || !hintEl) return;

  const qty = o.quantity;
  const active = tierFor(qty);
  // Marcar tier activo y los superados
  $$('.vol-tier', tiersEl).forEach(el => {
    const tQty = +el.dataset.qty;
    el.classList.toggle('is-reached', qty >= tQty);
    el.classList.toggle('is-active', tQty === active.qty);
  });

  // Hint contextual
  if (!state.volume_mm3) {
    hintEl.textContent = 'Sube un modelo para ver el descuento.';
    hintEl.classList.remove('is-celebrate', 'is-nudge');
    return;
  }
  const next = nextTier(qty);
  if (next) {
    const need = next.qty - qty;
    const pct = Math.round(next.discount * 100);
    hintEl.textContent = `Lleva ${need} más para ahorrar ${pct}%.`;
    hintEl.classList.remove('is-celebrate');
    hintEl.classList.add('is-nudge');
  } else {
    hintEl.textContent = `¡Máximo descuento aplicado (${Math.round(active.discount * 100)}%)!`;
    hintEl.classList.add('is-celebrate');
    hintEl.classList.remove('is-nudge');
  }
}

/* =========================================================================
   ESCENA THREE.JS — helpers compartidos
   ========================================================================= */
function makeRenderer(container, { alpha = true } = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  container.appendChild(renderer.domElement);

  const resize = () => {
    const r = container.getBoundingClientRect();
    renderer.setSize(r.width, r.height, false);
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
  };
  resize();
  return { renderer, resize };
}

function makeLights(scene, { intensity = 1 } = {}) {
  const ambient = new THREE.HemisphereLight(0xfff5e8, 0xb8c9f1, 0.55 * intensity);
  scene.add(ambient);

  const key = new THREE.DirectionalLight(0xffffff, 1.2 * intensity);
  key.position.set(4, 6, 5);
  scene.add(key);

  const fill = new THREE.DirectionalLight(0xb8c9f1, 0.5 * intensity);
  fill.position.set(-5, 2, -3);
  scene.add(fill);

  const rim = new THREE.DirectionalLight(0xf4c2c2, 0.4 * intensity);
  rim.position.set(3, -4, -5);
  scene.add(rim);
}

function makeMaterial(color = state.color) {
  return new THREE.MeshPhysicalMaterial({
    color,
    roughness: 0.55,
    metalness: 0.0,
    clearcoat: 0.25,
    clearcoatRoughness: 0.4,
    sheen: 0.3,
    sheenColor: new THREE.Color(0xffffff)
  });
}

/* =========================================================================
   HERO — composición decorativa rotando
   ========================================================================= */
function initHero() {
  const container = $('#heroCanvas');
  if (!container) return;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  camera.position.set(0, 0.5, 6);

  const { renderer, resize } = makeRenderer(container);
  makeLights(scene, { intensity: 1.1 });

  // Composición: icosaedro central + toroide + esfera flotante
  const group = new THREE.Group();

  const ico = new THREE.Mesh(
    new THREE.IcosahedronGeometry(1.1, 0),
    new THREE.MeshPhysicalMaterial({
      color: 0xb8c9f1, roughness: 0.4, metalness: 0,
      clearcoat: 0.4, flatShading: true
    })
  );
  group.add(ico);

  const torus = new THREE.Mesh(
    new THREE.TorusGeometry(1.7, 0.18, 16, 60),
    new THREE.MeshPhysicalMaterial({
      color: 0xf4c2c2, roughness: 0.5, metalness: 0,
      clearcoat: 0.3
    })
  );
  torus.rotation.x = Math.PI / 2.4;
  torus.rotation.y = 0.4;
  group.add(torus);

  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(0.35, 32, 32),
    new THREE.MeshPhysicalMaterial({
      color: 0xbce3cb, roughness: 0.3, metalness: 0,
      clearcoat: 0.5
    })
  );
  sphere.position.set(1.6, 1.2, 0.5);
  group.add(sphere);

  const cube = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.5, 0.5),
    new THREE.MeshPhysicalMaterial({
      color: 0xf8deb1, roughness: 0.6, metalness: 0,
      clearcoat: 0.2
    })
  );
  cube.position.set(-1.5, -1.2, 0.3);
  cube.rotation.set(0.3, 0.4, 0.2);
  group.add(cube);

  scene.add(group);

  const onResize = () => {
    const r = container.getBoundingClientRect();
    camera.aspect = r.width / r.height;
    camera.updateProjectionMatrix();
    resize();
  };
  window.addEventListener('resize', onResize);
  onResize();

  let t = 0;
  function animate() {
    t += 0.005;
    group.rotation.y = t * 0.6;
    group.rotation.x = Math.sin(t) * 0.15;
    sphere.position.y = 1.2 + Math.sin(t * 1.5) * 0.15;
    cube.rotation.y = t * 0.8;
    cube.rotation.x = t * 0.5;
    renderer.render(scene, camera);
    requestAnimationFrame(animate);
  }
  animate();
}

/* =========================================================================
   VISOR PRINCIPAL — cotizador con drop STL
   ========================================================================= */
const viewerCtx = {
  scene: null,
  camera: null,
  renderer: null,
  controls: null,
  mesh: null,
  wireframe: null,
  showWire: false
};

function initViewer() {
  const container = $('#viewer');
  if (!container) return;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
  camera.position.set(60, 50, 80);

  const { renderer, resize } = makeRenderer(container);
  makeLights(scene);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.minDistance = 5;
  controls.maxDistance = 5000;

  // Plano de tierra suave
  const ground = new THREE.Mesh(
    new THREE.CircleGeometry(200, 64),
    new THREE.MeshBasicMaterial({ color: 0xf7f4ee, transparent: true, opacity: 0.5 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.01;
  scene.add(ground);

  Object.assign(viewerCtx, { scene, camera, renderer, controls });

  // Modelo placeholder (icosaedro decorativo) hasta que el usuario suba un STL
  loadPlaceholder();

  const onResize = () => {
    const r = container.getBoundingClientRect();
    camera.aspect = r.width / r.height;
    camera.updateProjectionMatrix();
    resize();
  };
  window.addEventListener('resize', onResize);
  onResize();

  function animate() {
    if (!state.modelName && viewerCtx.mesh) {
      viewerCtx.mesh.rotation.y += 0.005;
    }
    controls.update();
    renderer.render(scene, camera);
    requestAnimationFrame(animate);
  }
  animate();
}

function clearMesh() {
  if (viewerCtx.mesh) {
    viewerCtx.scene.remove(viewerCtx.mesh);
    viewerCtx.mesh.geometry?.dispose?.();
    viewerCtx.mesh.material?.dispose?.();
    viewerCtx.mesh = null;
  }
  if (viewerCtx.wireframe) {
    viewerCtx.scene.remove(viewerCtx.wireframe);
    viewerCtx.wireframe.geometry?.dispose?.();
    viewerCtx.wireframe.material?.dispose?.();
    viewerCtx.wireframe = null;
  }
}

function loadPlaceholder() {
  clearMesh();
  // Geometría decorativa que invita a "subir tu modelo"
  const geo = new THREE.IcosahedronGeometry(20, 0);
  const mat = new THREE.MeshPhysicalMaterial({
    color: state.color,
    roughness: 0.45,
    metalness: 0,
    clearcoat: 0.3,
    flatShading: true,
    transparent: true,
    opacity: 0.85
  });
  const mesh = new THREE.Mesh(geo, mat);
  viewerCtx.scene.add(mesh);
  viewerCtx.mesh = mesh;

  // Resetear estado
  state.modelName = null;
  state.volume_mm3 = 0;
  state.triangleCount = 0;
  state.bbox = null;
  state.dims = null;

  $('#viewerInfo').hidden = true;
  $('#viewerToolbar').hidden = true;
  $('#dropZone').classList.remove('is-hidden');

  refreshUI();
}

function loadGeometry(geometry, modelName) {
  clearMesh();

  // Centrar y normalizar posición
  geometry.computeBoundingBox();
  geometry.computeVertexNormals();
  const bbox = geometry.boundingBox.clone();
  const center = bbox.getCenter(new THREE.Vector3());
  geometry.translate(-center.x, -center.y, -center.z);
  geometry.computeBoundingBox();

  const finalBbox = geometry.boundingBox;
  const size = finalBbox.getSize(new THREE.Vector3());
  // Apoyar la pieza en el "suelo"
  geometry.translate(0, size.y / 2, 0);

  const material = makeMaterial(state.color);
  const mesh = new THREE.Mesh(geometry, material);
  viewerCtx.scene.add(mesh);
  viewerCtx.mesh = mesh;

  // Encuadrar la cámara y ajustar límites de zoom al tamaño del modelo
  const maxDim = Math.max(size.x, size.y, size.z);
  const distance = maxDim * 1.8;
  viewerCtx.camera.position.set(distance, distance * 0.7, distance);
  viewerCtx.camera.lookAt(0, size.y / 2, 0);
  viewerCtx.camera.near = Math.max(0.01, maxDim * 0.005);
  viewerCtx.camera.far  = Math.max(2000, maxDim * 30);
  viewerCtx.camera.updateProjectionMatrix();
  // minDistance debe ser MAYOR que el radio del bounding sphere para que
  // la cámara nunca entre dentro del modelo (backface culling lo haría desaparecer)
  viewerCtx.controls.minDistance = maxDim * 0.4;
  viewerCtx.controls.maxDistance = maxDim * 12;
  viewerCtx.controls.target.set(0, size.y / 2, 0);
  viewerCtx.controls.update();

  // Calcular volumen (mm³ asumiendo unidad de STL = mm)
  const volume = computeMeshVolume(geometry);
  const triCount = getTriangleCount(geometry);

  state.modelName = modelName;
  state.volume_mm3 = volume;
  state.triangleCount = triCount;
  state.bbox = finalBbox;
  state.dims = size;

  // Actualizar info
  $('#dimX').textContent = `${size.x.toFixed(0)} × ${size.y.toFixed(0)} × ${size.z.toFixed(0)} mm`;
  $('#volStat').textContent = `${(volume / 1000).toFixed(1)} cm³`;
  $('#triStat').textContent = triCount.toLocaleString('es-MX');
  $('#viewerInfo').hidden = false;
  $('#viewerToolbar').hidden = false;
  $('#dropZone').classList.add('is-hidden');

  refreshUI();
}

/* =========================================================================
   STL — carga desde archivo
   ========================================================================= */
function loadSTLFromFile(file) {
  if (!file) return;
  const ok = /\.stl$/i.test(file.name);
  if (!ok) {
    showToast('Sólo archivos .STL por ahora');
    return;
  }
  if (file.size > 50 * 1024 * 1024) {
    showToast('El archivo es muy grande (máx. 50MB)');
    return;
  }

  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const loader = new STLLoader();
      const geometry = loader.parse(e.target.result);
      loadGeometry(geometry, file.name);
    } catch (err) {
      console.error(err);
      showToast('No se pudo leer el STL');
    }
  };
  reader.onerror = () => showToast('Error al leer archivo');
  reader.readAsArrayBuffer(file);
}

/* =========================================================================
   DROP ZONE & FILE INPUT
   ========================================================================= */
function initDropZone() {
  const dropZone = $('#dropZone');
  const fileInput = $('#fileInput');
  const uploadBtn = $('#uploadBtn');
  const viewer = $('#viewer');
  const viewerCard = viewer.parentElement;

  uploadBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) loadSTLFromFile(e.target.files[0]);
    e.target.value = '';
  });

  // Drag & drop sobre toda la tarjeta del visor
  ['dragenter', 'dragover'].forEach(ev => {
    viewerCard.addEventListener(ev, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('is-hidden');
      dropZone.classList.add('is-dragging');
    });
  });
  ['dragleave', 'dragend'].forEach(ev => {
    viewerCard.addEventListener(ev, (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.relatedTarget && viewerCard.contains(e.relatedTarget)) return;
      dropZone.classList.remove('is-dragging');
      if (state.modelName) dropZone.classList.add('is-hidden');
    });
  });
  viewerCard.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('is-dragging');
    const file = e.dataTransfer.files[0];
    if (file) loadSTLFromFile(file);
  });

  // Toolbar
  $('#resetView').addEventListener('click', () => {
    if (!viewerCtx.mesh || !state.dims) return;
    const maxDim = Math.max(state.dims.x, state.dims.y, state.dims.z);
    const d = maxDim * 1.8;
    viewerCtx.camera.position.set(d, d * 0.7, d);
    viewerCtx.controls.target.set(0, state.dims.y / 2, 0);
    viewerCtx.controls.update();
  });

  $('#toggleWire').addEventListener('click', (e) => {
    if (!viewerCtx.mesh) return;
    viewerCtx.showWire = !viewerCtx.showWire;
    e.currentTarget.classList.toggle('is-active', viewerCtx.showWire);
    if (viewerCtx.showWire) {
      const wire = new THREE.Mesh(
        viewerCtx.mesh.geometry,
        new THREE.MeshBasicMaterial({ color: 0x1f1f24, wireframe: true, transparent: true, opacity: 0.18 })
      );
      wire.position.copy(viewerCtx.mesh.position);
      wire.rotation.copy(viewerCtx.mesh.rotation);
      wire.scale.copy(viewerCtx.mesh.scale);
      viewerCtx.wireframe = wire;
      viewerCtx.scene.add(wire);
    } else if (viewerCtx.wireframe) {
      viewerCtx.scene.remove(viewerCtx.wireframe);
      viewerCtx.wireframe.material.dispose();
      viewerCtx.wireframe = null;
    }
  });

  $('#changeFile').addEventListener('click', () => {
    loadPlaceholder();
  });
}

/* =========================================================================
   CONTROLES — material, infill, escala, color
   ========================================================================= */
function initControls() {
  // Material cards
  $$('.material-card').forEach(card => {
    card.addEventListener('click', () => {
      const mat = card.dataset.material;
      if (mat === state.material) return;
      state.material = mat;
      $$('.material-card').forEach(c => {
        c.classList.toggle('is-active', c === card);
        c.setAttribute('aria-checked', c === card);
      });
      refreshUI();
    });
  });

  // Infill
  const infillSlider = $('#infillSlider');
  infillSlider.addEventListener('input', () => {
    state.infill = +infillSlider.value;
    $('#infillValue').textContent = `${state.infill}%`;
    refreshUI();
  });

  // Scale
  const scaleSlider = $('#scaleSlider');
  scaleSlider.addEventListener('input', () => {
    state.scale = +scaleSlider.value;
    $('#scaleValue').textContent = `${state.scale}%`;
    if (viewerCtx.mesh && state.modelName) {
      const s = state.scale / 100;
      viewerCtx.mesh.scale.set(s, s, s);
      if (viewerCtx.wireframe) viewerCtx.wireframe.scale.set(s, s, s);
    }
    refreshUI();
  });

  // Color
  $$('.color-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const color = chip.dataset.color;
      state.color = color;
      $$('.color-chip').forEach(c => {
        c.classList.toggle('is-active', c === chip);
        c.setAttribute('aria-checked', c === chip);
      });
      if (viewerCtx.mesh) {
        viewerCtx.mesh.material.color.set(color);
      }
    });
  });

  // Cantidad — stepper + tiers
  const qtyInput = $('#qtyInput');
  qtyInput?.addEventListener('input', () => {
    setQuantity(qtyInput.value);
  });
  qtyInput?.addEventListener('blur', () => {
    qtyInput.value = state.quantity;
  });

  $$('.qty-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const delta = +btn.dataset.qty;
      setQuantity(state.quantity + delta);
    });
  });

  // Click directo en un tier salta a esa cantidad
  $$('.vol-tier').forEach(t => {
    t.addEventListener('click', () => {
      setQuantity(+t.dataset.qty);
    });
  });
}

/* Setter centralizado de cantidad — clamp y refresh. */
function setQuantity(n) {
  const v = Math.max(1, Math.min(CONFIG.maxQuantity, parseInt(n, 10) || 1));
  state.quantity = v;
  const inp = $('#qtyInput');
  if (inp && inp.value != v) inp.value = v;
  refreshUI();
}

/* =========================================================================
   WHATSAPP — generar mensaje
   ========================================================================= */
function buildWhatsAppMessage() {
  const o = computeOrder();
  const colorName = COLOR_NAMES[state.color] || state.color;
  const lines = [
    `Hola ${CONFIG.brand}, quiero pedir una impresión 3D:`,
    ``,
    `• Modelo: ${state.modelName || '—'}`,
    `• Material: ${state.material} (${CONFIG.materials[state.material].desc.toLowerCase()})`,
    `• Color: ${colorName}`,
    `• Relleno: ${state.infill}%`,
    `• Escala: ${state.scale}%`,
    `• Cantidad: ${o.quantity} ${o.quantity === 1 ? 'unidad' : 'unidades'}`,
    ``,
    `Estimación:`,
    `• Peso por pieza: ${o.weight.toFixed(1)} g`,
    `• Tiempo total: ${formatTime(o.totalTime)}`,
  ];

  if (o.quantity > 1) {
    lines.push(`• Precio unitario: $${format$(o.unitPrice)} ${CONFIG.currency}`);
    lines.push(`• Subtotal: $${format$(o.subtotal)} ${CONFIG.currency}`);
    if (o.discount > 0) {
      lines.push(`• Descuento por volumen (${Math.round(o.discountRate * 100)}%): −$${format$(o.discount)} ${CONFIG.currency}`);
    }
  }
  lines.push(`• Total: $${format$(o.total)} ${CONFIG.currency}`);

  if (state.nfcAddon) {
    lines.push(``);
    lines.push(`✨ ADICIONAL: Producto Conectado (NFC + Web a la medida)`);
    lines.push(`Quiero que esta pieza lleve chip NFC y página web. Cotízame el extra según mi caso.`);
  }

  lines.push(``);
  lines.push(`¿Cuándo lo puedo recoger?`);
  return encodeURIComponent(lines.join('\n'));
}

function initWhatsApp() {
  $('#orderBtn').addEventListener('click', () => {
    if (!state.modelName) {
      showToast('Sube un modelo primero');
      return;
    }
    const url = `https://wa.me/${CONFIG.whatsapp}?text=${buildWhatsAppMessage()}`;
    window.open(url, '_blank', 'noopener');
  });
}

/* =========================================================================
   CATÁLOGO — items procedurales
   ========================================================================= */
/* CATÁLOGO de productos.
   - `image` (opcional): PNG sin fondo en `assets/products/`. Si existe, la
     tarjeta lo muestra animado. Si no carga, fallback al 3D procedural.
   - `build()` (opcional): geometría procedural usada en el cotizador
     cuando el usuario hace clic en la tarjeta.
   - `defaultQty`: cantidad inicial al abrir el cotizador (útil para
     productos tipo "Set de 4"). */
const CATALOG = [
  {
    name: 'Maceta hexagonal',
    desc: 'Geométrica · 8 cm de alto',
    basePrice: 95,
    accent1: '#BCE3CB',
    accent2: '#F7F4EE',
    image: 'assets/products/maceta-hexagonal.png',
    defaultQty: 1,
    build: () => new THREE.CylinderGeometry(28, 24, 80, 6, 1, false)
  },
  {
    name: 'Posavasos faceta',
    desc: 'Set de 4 · 9 cm',
    basePrice: 60,
    accent1: '#F4C2C2',
    accent2: '#F8DEB1',
    image: 'assets/products/posavasos.png',
    defaultQty: 4,
    build: () => new THREE.CylinderGeometry(45, 45, 6, 8, 1, false)
  },
  {
    name: 'Soporte celular',
    desc: 'Universal · 70°',
    basePrice: 110,
    accent1: '#B8C9F1',
    accent2: '#F7F4EE',
    image: 'assets/products/soporte-celular.png',
    defaultQty: 1,
    build: () => new THREE.BoxGeometry(80, 100, 60)
  },
  {
    name: 'Organizador modular',
    desc: 'Apilable · 10×10 cm',
    basePrice: 140,
    accent1: '#F8DEB1',
    accent2: '#BCE3CB',
    image: 'assets/products/organizador.png',
    defaultQty: 2,
    build: () => new THREE.BoxGeometry(100, 60, 100)
  },
  {
    name: 'Llavero personalizable',
    desc: 'Con tu nombre',
    basePrice: 35,
    accent1: '#F4C2C2',
    accent2: '#B8C9F1',
    image: 'assets/products/llavero.png',
    defaultQty: 1,
    build: () => new THREE.TorusGeometry(20, 4, 16, 32)
  },
  {
    name: 'Vasija ondulada',
    desc: 'Decorativa · 12 cm',
    basePrice: 165,
    accent1: '#BCE3CB',
    accent2: '#B8C9F1',
    image: 'assets/products/vasija-ondulada.png',
    defaultQty: 1,
    build: () => {
      // Lathe cerrado: arranca y termina en r=0 → sólido manifold
      const points = [new THREE.Vector2(0, 0)];
      const SEGS = 40;
      for (let i = 0; i <= SEGS; i++) {
        const t = i / SEGS;
        const y = t * 120;
        const r = 26 + Math.sin(t * Math.PI * 3) * 7 + (1 - t) * 6;
        points.push(new THREE.Vector2(r, y));
      }
      points.push(new THREE.Vector2(0, 120));
      return new THREE.LatheGeometry(points, 56);
    }
  }
];

function makeCatalogPreview(container, item) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 1000);

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  container.appendChild(renderer.domElement);

  makeLights(scene, { intensity: 1.0 });

  const geometry = item.build();
  geometry.computeBoundingBox();
  const size = geometry.boundingBox.getSize(new THREE.Vector3());
  const center = geometry.boundingBox.getCenter(new THREE.Vector3());
  geometry.translate(-center.x, -center.y, -center.z);
  geometry.computeVertexNormals();

  const material = new THREE.MeshPhysicalMaterial({
    color: item.accent1,
    roughness: 0.45,
    metalness: 0,
    clearcoat: 0.3
  });
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);

  const maxDim = Math.max(size.x, size.y, size.z);
  const distance = maxDim * 2.0;
  camera.position.set(distance, distance * 0.5, distance);
  camera.lookAt(0, 0, 0);

  const resize = () => {
    const r = container.getBoundingClientRect();
    if (r.width === 0) return;
    renderer.setSize(r.width, r.height, false);
    camera.aspect = r.width / r.height;
    camera.updateProjectionMatrix();
  };
  resize();

  let t = Math.random() * 10;
  function animate() {
    t += 0.005;
    mesh.rotation.y = t * 0.5;
    mesh.rotation.x = Math.sin(t * 0.7) * 0.1;
    renderer.render(scene, camera);
    requestAnimationFrame(animate);
  }
  animate();

  return { scene, camera, renderer, mesh, geometry, resize };
}

/* Render del thumbnail con PNG: imagen flotante + sombra suave + tilt. */
function makeCatalogImageThumb(thumb, item) {
  thumb.classList.add('cat-thumb-img');
  thumb.innerHTML = `
    <span class="cat-img-shadow" aria-hidden="true"></span>
    <img class="cat-img" src="${item.image}" alt="${item.name}" draggable="false" />
  `;
  // Tilt reactivo al mouse (efecto 3D suave, sólo en hover/desktop)
  thumb.addEventListener('mousemove', (e) => {
    const r = thumb.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width - 0.5;
    const py = (e.clientY - r.top) / r.height - 0.5;
    thumb.style.setProperty('--tilt-x', `${py * -8}deg`);
    thumb.style.setProperty('--tilt-y', `${px *  8}deg`);
  });
  thumb.addEventListener('mouseleave', () => {
    thumb.style.setProperty('--tilt-x', '0deg');
    thumb.style.setProperty('--tilt-y', '0deg');
  });
}

function initCatalog() {
  const grid = $('#catalogGrid');
  if (!grid) return;

  const previews = [];

  CATALOG.forEach((item) => {
    const card = document.createElement('article');
    card.className = 'cat-item';
    card.style.setProperty('--cat-c1', item.accent1);
    card.style.setProperty('--cat-c2', item.accent2);
    card.innerHTML = `
      <div class="cat-thumb"></div>
      <div class="cat-info">
        <span class="cat-name">${item.name}</span>
        <span class="cat-desc">${item.desc}</span>
        <div class="cat-foot">
          <span class="cat-price">desde $${item.basePrice}<small> ${CONFIG.currency}</small></span>
          <span class="cat-cta">Cotizar</span>
        </div>
      </div>
    `;
    grid.appendChild(card);

    const thumb = card.querySelector('.cat-thumb');

    // Si tiene imagen, intentamos cargarla. Si falla, fallback a 3D procedural.
    if (item.image) {
      const probe = new Image();
      probe.onload = () => makeCatalogImageThumb(thumb, item);
      probe.onerror = () => {
        // Imagen aún no existe → render procedural como fallback
        requestAnimationFrame(() => {
          const ctx = makeCatalogPreview(thumb, item);
          previews.push(ctx);
        });
      };
      probe.src = item.image;
    } else {
      requestAnimationFrame(() => {
        const ctx = makeCatalogPreview(thumb, item);
        previews.push(ctx);
      });
    }

    card.addEventListener('click', () => {
      if (typeof item.build === 'function') {
        const fresh = item.build();
        loadGeometry(fresh, item.name);
      }
      // Cantidad por defecto del item (e.g. Set de 4 → qty 4)
      const dq = item.defaultQty || 1;
      setQuantity(dq);
      $('#cotizador').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  window.addEventListener('resize', () => {
    previews.forEach(p => p.resize && p.resize());
  });
}

/* =========================================================================
   ESCENA DE CONTACTO — orbe minimalista
   ========================================================================= */
function initContactCanvas() {
  const container = $('#contactCanvas');
  if (!container) return;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
  camera.position.set(0, 0, 5);

  const { renderer, resize } = makeRenderer(container);
  makeLights(scene, { intensity: 0.9 });

  const group = new THREE.Group();

  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(1.2, 64, 64),
    new THREE.MeshPhysicalMaterial({
      color: 0xbce3cb, roughness: 0.4, metalness: 0,
      clearcoat: 0.4
    })
  );
  group.add(sphere);

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(1.7, 0.04, 16, 64),
    new THREE.MeshBasicMaterial({ color: 0xf7f4ee, transparent: true, opacity: 0.7 })
  );
  ring.rotation.x = Math.PI / 2;
  group.add(ring);

  const orbit = new THREE.Mesh(
    new THREE.SphereGeometry(0.18, 32, 32),
    new THREE.MeshPhysicalMaterial({ color: 0xf4c2c2, roughness: 0.3 })
  );
  group.add(orbit);

  scene.add(group);

  const onResize = () => {
    const r = container.getBoundingClientRect();
    camera.aspect = r.width / r.height || 1;
    camera.updateProjectionMatrix();
    resize();
  };
  window.addEventListener('resize', onResize);
  onResize();

  let t = 0;
  function animate() {
    t += 0.01;
    group.rotation.y = t * 0.3;
    orbit.position.set(Math.cos(t) * 1.7, 0, Math.sin(t) * 1.7);
    renderer.render(scene, camera);
    requestAnimationFrame(animate);
  }
  animate();
}

/* =========================================================================
   DIALOGS — modal de foto y drawer de FAQ
   ========================================================================= */
function openDialog(dialogEl) {
  if (!dialogEl) return;
  if (typeof dialogEl.showModal === 'function') {
    dialogEl.showModal();
  } else {
    dialogEl.setAttribute('open', '');
  }
}
function closeDialog(dialogEl) {
  if (!dialogEl) return;
  if (typeof dialogEl.close === 'function') {
    dialogEl.close();
  } else {
    dialogEl.removeAttribute('open');
  }
}

function initDialogs() {
  const photoModal = $('#photoModal');
  const faqDrawer = $('#faqDrawer');

  // Trigger del botón "?" en cotizador
  $('#photoHelpBtn')?.addEventListener('click', () => openDialog(photoModal));

  // FAB de ayuda → drawer FAQ
  $('#fabHelp')?.addEventListener('click', () => openDialog(faqDrawer));

  // Cerrar en cualquier botón [data-close-modal]
  $$('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => {
      const d = btn.closest('dialog');
      closeDialog(d);
    });
  });

  // Click en el backdrop cierra (si el clic es directo en el dialog, no en .modal-card / .drawer-card)
  [photoModal, faqDrawer].forEach(d => {
    d?.addEventListener('click', (e) => {
      if (e.target === d) closeDialog(d);
    });
  });
}

/* =========================================================================
   UPSELL — Producto Conectado dentro del cotizador
   ========================================================================= */
function setUpsellExpanded(open) {
  const toggle = $('#upsellToggle');
  const panel = $('#upsellPanel');
  if (!toggle || !panel) return;
  toggle.setAttribute('aria-expanded', String(open));
  panel.hidden = !open;
}

function flashUpsell() {
  const upsell = $('#upsell');
  if (!upsell) return;
  upsell.classList.remove('is-pulse');
  // forzar reflow para reiniciar animación
  void upsell.offsetWidth;
  upsell.classList.add('is-pulse');
}

function initUpsell() {
  const toggle = $('#upsellToggle');
  const check = $('#upsellCheck');
  const upsell = $('#upsell');

  toggle?.addEventListener('click', () => {
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    setUpsellExpanded(!expanded);
  });

  check?.addEventListener('change', () => {
    state.nfcAddon = check.checked;
    upsell.classList.toggle('is-active', check.checked);
    if (check.checked) flashUpsell();
  });

  // Triggers que abren el upsell desde fuera (nav y hero pista)
  $$('[data-trigger="upsell"]').forEach(link => {
    link.addEventListener('click', (e) => {
      // Permitir que el href #cotizador haga su scroll, y luego abrimos el upsell
      setTimeout(() => {
        setUpsellExpanded(true);
        flashUpsell();
        $('#upsell')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 350);
    });
  });
}

/* =========================================================================
   INIT — todo
   ========================================================================= */
function init() {
  initHero();
  initViewer();
  initDropZone();
  initControls();
  initWhatsApp();
  initCatalog();
  initContactCanvas();
  initDialogs();
  initUpsell();
  refreshUI();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
