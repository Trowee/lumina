import { esc, fmtBytes, fmtPct, reduceMotion } from './util.js';

let gid = 0;

/** Animated gradient ring (Apple Activity style). value: 0..1 */
export function ring({ value = 0, size = 160, stroke = 16, colors = ['var(--accent-3)', 'var(--accent)'], track = true }) {
  const id = `rg${++gid}`;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const off = c * (1 - Math.max(0, Math.min(1, value)));
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${colors[0]}"/><stop offset="1" stop-color="${colors[1]}"/></linearGradient></defs>
    ${track ? `<circle class="ring-track" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="${stroke}"/>` : ''}
    <circle class="ring-arc" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="url(#${id})" stroke-width="${stroke}" stroke-linecap="round"
      stroke-dasharray="${c}" stroke-dashoffset="${c}" data-off="${off}" transform="rotate(-90 ${size / 2} ${size / 2})"/>
  </svg>`;
}

/** Kick ring animations after insertion into the DOM. */
export function animateRings(root) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    root.querySelectorAll('.ring-arc[data-off]').forEach((a) => { a.style.strokeDashoffset = a.dataset.off; });
  }));
}

export function setRing(el, value) {
  const a = el?.querySelector('.ring-arc');
  if (!a) return;
  const c = parseFloat(a.getAttribute('stroke-dasharray'));
  a.style.strokeDashoffset = c * (1 - Math.max(0, Math.min(1, value)));
}

/** Indeterminate spinner ring for running scans. */
export function spinnerRing(size = 260, stroke = 14) {
  const id = `sp${++gid}`;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return `<svg viewBox="0 0 ${size} ${size}">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--accent-3)" stop-opacity="0"/><stop offset=".6" stop-color="var(--accent-3)"/><stop offset="1" stop-color="var(--accent)"/></linearGradient></defs>
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--fill-2)" stroke-width="${stroke}"/>
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="url(#${id})" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${c * 0.42} ${c}"/>
  </svg>`;
}

// ---------------------------------------------------------------- sunburst

const PALETTE = [
  [211, 100, 52], [262, 85, 64], [330, 95, 60], [28, 100, 54], [48, 100, 50], [140, 62, 48],
  [190, 85, 50], [242, 70, 62], [175, 70, 45], [0, 90, 61], [290, 70, 60], [95, 55, 48],
];

function easeOut(t) { return 1 - Math.pow(1 - t, 3); }

export class Sunburst {
  constructor(container, { onClick, onHover, onCenter } = {}) {
    this.el = container;
    this.canvas = document.createElement('canvas');
    container.prepend(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.onClick = onClick; this.onHover = onHover; this.onCenter = onCenter;
    this.segs = [];
    this.hover = null;
    this.progress = 1;
    this.tooltip = document.createElement('div');
    this.tooltip.className = 'tooltip glass-strong';
    document.body.appendChild(this.tooltip);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.canvas.addEventListener('mousemove', (e) => this.move(e));
    this.canvas.addEventListener('mouseleave', () => { this.hover = null; this.tooltip.classList.remove('show'); this.draw(); });
    this.canvas.addEventListener('click', (e) => this.click(e));
    this.resize();
  }

  destroy() { this.ro.disconnect(); this.tooltip.remove(); cancelAnimationFrame(this.raf); }

  resize() {
    const w = this.el.clientWidth;
    const dpr = window.devicePixelRatio || 1;
    this.size = w;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(w * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  /** node: NodeOut tree with children (depth-limited); labels for pseudo segments. */
  setData(node, { filesLabel = 'Files', otherLabel = 'Other', depth = 4 } = {}) {
    this.node = node;
    this.depth = depth;
    this.segs = [];
    const total = Math.max(1, node.size);
    const walk = (n, a0, a1, level, hue, path) => {
      if (level > depth) return;
      let a = a0;
      const span = a1 - a0;
      const kids = n.children || [];
      kids.forEach((c, i) => {
        const frac = c.size / Math.max(1, n.size);
        const s = span * frac;
        const h = level === 1 ? PALETTE[i % PALETTE.length] : hue;
        const seg = { a0: a, a1: a + s, level, node: c, hue: h, path: [...path, c.i], kind: c.file ? 'file' : 'dir', idx: i };
        if (s > 0.002) this.segs.push(seg);
        walk(c, a, a + s, level + 1, h, seg.path);
        a += s;
      });
      const own = (n.ownSize || 0);
      if (own > 0 && span * (own / Math.max(1, n.size)) > 0.004) {
        const s = span * (own / Math.max(1, n.size));
        this.segs.push({ a0: a, a1: a + s, level, node: { name: filesLabel, size: own }, hue: hue || [220, 10, 60], kind: 'files', path });
        a += s;
      }
      const rest = n.restSize || 0;
      if (rest > 0 && span * (rest / Math.max(1, n.size)) > 0.004) {
        const s = span * (rest / Math.max(1, n.size));
        this.segs.push({ a0: a, a1: a + s, level, node: { name: otherLabel, size: rest }, hue: [220, 8, 55], kind: 'rest', path });
      }
    };
    walk(node, 0, Math.PI * 2 * (node.size > 0 ? 1 : 0), 1, null, []);
    this.total = total;
    this.animate();
  }

  animate() {
    cancelAnimationFrame(this.raf);
    if (reduceMotion()) { this.progress = 1; this.draw(); return; }
    const t0 = performance.now();
    const step = (now) => {
      this.progress = Math.min(1, (now - t0) / 700);
      this.draw();
      if (this.progress < 1) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  geom() {
    const R = this.size / 2 - 4;
    const r0 = R * 0.34;
    const ring = (R - r0) / this.depth;
    return { cx: this.size / 2, cy: this.size / 2, R, r0, ring };
  }

  color(seg, alpha = 1, boost = 0) {
    const [h, s, l] = seg.hue;
    const dark = document.documentElement.dataset.theme === 'dark';
    if (seg.kind === 'rest' || seg.kind === 'files') {
      return `hsla(${h}, ${s}%, ${dark ? 42 + boost : 72 + boost}%, ${alpha * 0.75})`;
    }
    const lvl = seg.level - 1;
    const light = dark ? l - 4 + lvl * 7 + boost : l + lvl * 8 + boost;
    const sat = Math.max(30, s - lvl * 10);
    return `hsla(${h}, ${sat}%, ${Math.min(86, light)}%, ${alpha})`;
  }

  draw() {
    const { ctx } = this;
    if (!this.size) return;
    ctx.clearRect(0, 0, this.size, this.size);
    if (!this.segs.length) return;
    const { cx, cy, r0, ring } = this.geom();
    const p = easeOut(this.progress);
    const hoverPath = this.hover?.path?.join('/') ?? null;
    for (const seg of this.segs) {
      const a0 = seg.a0 * p - Math.PI / 2;
      const a1 = seg.a1 * p - Math.PI / 2;
      const inner = r0 + (seg.level - 1) * ring + 1.5;
      const outer = inner + ring * (0.94 - 0.06 * (seg.level - 1) / this.depth) * Math.min(1, p * 1.25);
      const gap = Math.min(0.012, (a1 - a0) * 0.12);
      if (a1 - a0 - gap <= 0.0005) continue;
      const isHover = this.hover === seg;
      const inPath = hoverPath !== null && seg.kind === 'dir' && hoverPath.startsWith(seg.path.join('/')) ;
      const dim = this.hover && !isHover && !inPath;
      ctx.beginPath();
      ctx.arc(cx, cy, outer + (isHover ? 4 : 0), a0 + gap / 2, a1 - gap / 2);
      ctx.arc(cx, cy, inner, a1 - gap / 2, a0 + gap / 2, true);
      ctx.closePath();
      ctx.fillStyle = this.color(seg, dim ? 0.38 : 1, isHover ? 8 : 0);
      ctx.fill();
    }
    // soft inner disc
    const g = ctx.createRadialGradient(cx, cy, r0 * 0.2, cx, cy, r0);
    const dark = document.documentElement.dataset.theme === 'dark';
    g.addColorStop(0, dark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.55)');
    g.addColorStop(1, dark ? 'rgba(255,255,255,0.02)' : 'rgba(255,255,255,0.2)');
    ctx.beginPath(); ctx.arc(cx, cy, r0 - 4, 0, Math.PI * 2); ctx.fillStyle = g; ctx.fill();
  }

  hit(e) {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left - this.size / 2;
    const y = e.clientY - rect.top - this.size / 2;
    const d = Math.hypot(x, y);
    const { r0, ring } = this.geom();
    if (d < r0) return 'center';
    const level = Math.floor((d - r0) / ring) + 1;
    let a = Math.atan2(y, x) + Math.PI / 2;
    if (a < 0) a += Math.PI * 2;
    return this.segs.find((s) => s.level === level && a >= s.a0 && a < s.a1) || null;
  }

  move(e) {
    const h = this.hit(e);
    const seg = h === 'center' ? null : h;
    this.canvas.style.cursor = h === 'center' || (seg && seg.kind === 'dir') ? 'pointer' : 'default';
    if (seg !== this.hover) { this.hover = seg; this.draw(); this.onHover?.(seg); }
    if (seg) {
      const pct = seg.node.size / Math.max(1, this.node.size);
      this.tooltip.innerHTML = `<b>${esc(seg.node.name)}</b>${fmtBytes(seg.node.size)} · ${fmtPct(pct, 1)}`;
      this.tooltip.style.left = `${e.clientX + 14}px`;
      this.tooltip.style.top = `${e.clientY + 14}px`;
      this.tooltip.classList.add('show');
    } else {
      this.tooltip.classList.remove('show');
    }
  }

  click(e) {
    const h = this.hit(e);
    if (h === 'center') { this.onCenter?.(); return; }
    if (h && h.kind === 'dir') this.onClick?.(h);
  }

  /** Colors of first-level segments (for legends). */
  legend() {
    return this.segs.filter((s) => s.level === 1).slice(0, 8).map((s) => ({ name: s.node.name, size: s.node.size, color: this.color(s) }));
  }
}
