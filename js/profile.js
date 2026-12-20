// Elevation profile on a <canvas>, shaded by path class, with hover/touch readout.
import { CLS_COLOR } from './graph.js';

export function profileData(route) {
  const d = [0], z = [], cls = [];
  const legs = [route.ascent, route.descent];
  legs.forEach((leg, li) => {
    leg.pts.forEach((p, i) => {
      if (li === 1 && i === 0) return;
      if (z.length) d.push(d[d.length - 1] + leg.steps[i - 1].d);
      z.push(p[2]);
      cls.push(i === 0 ? leg.steps[0]?.cls ?? 0 : leg.steps[i - 1].cls);
    });
  });
  const pts = [...route.ascent.pts, ...route.descent.pts.slice(1)];
  return { d, z, cls, pts, summitIdx: route.ascent.pts.length - 1 };
}

export function drawProfile(canvas, P, fmt, cursor = -1) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const pad = { l: 52, r: 10, t: 10, b: 22 };
  const xMax = P.d[P.d.length - 1] || 1;
  let zMin = Math.min(...P.z), zMax = Math.max(...P.z);
  const span = Math.max(50, zMax - zMin);
  zMin -= span * 0.05; zMax += span * 0.08;
  const X = (v) => pad.l + (v / xMax) * (W - pad.l - pad.r);
  const Y = (v) => H - pad.b - ((v - zMin) / (zMax - zMin)) * (H - pad.t - pad.b);
  P._map = { X, Y, xMax, pad, W };

  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue('--ink').trim() || '#222';
  const mute = css.getPropertyValue('--mute').trim() || '#888';

  // grid + labels
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillStyle = mute; ctx.strokeStyle = mute; ctx.globalAlpha = 0.35; ctx.lineWidth = 1;
  for (let k = 0; k <= 4; k++) {
    const zv = zMin + ((zMax - zMin) * k) / 4, y = Y(zv);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
  }
  ctx.globalAlpha = 1;
  for (let k = 0; k <= 4; k++) {
    const zv = zMin + ((zMax - zMin) * k) / 4;
    ctx.textAlign = 'right'; ctx.fillText(fmt.elev(zv), pad.l - 4, Y(zv) + 4);
  }
  for (let k = 0; k <= 5; k++) {
    const dv = (xMax * k) / 5;
    ctx.textAlign = k === 0 ? 'left' : k === 5 ? 'right' : 'center';
    ctx.fillText(fmt.dist(dv), X(dv), H - 6);
  }

  // shaded fill per segment by class
  for (let i = 1; i < P.d.length; i++) {
    ctx.fillStyle = CLS_COLOR[P.cls[i]] + '55';
    ctx.beginPath();
    ctx.moveTo(X(P.d[i - 1]), Y(zMin)); ctx.lineTo(X(P.d[i - 1]), Y(P.z[i - 1]));
    ctx.lineTo(X(P.d[i]), Y(P.z[i])); ctx.lineTo(X(P.d[i]), Y(zMin));
    ctx.closePath(); ctx.fill();
  }
  ctx.strokeStyle = ink; ctx.lineWidth = 1.6; ctx.beginPath();
  P.d.forEach((dv, i) => (i ? ctx.lineTo(X(dv), Y(P.z[i])) : ctx.moveTo(X(dv), Y(P.z[i]))));
  ctx.stroke();

  // summit marker
  const sx = X(P.d[P.summitIdx]);
  ctx.setLineDash([3, 3]); ctx.strokeStyle = mute;
  ctx.beginPath(); ctx.moveTo(sx, pad.t); ctx.lineTo(sx, H - pad.b); ctx.stroke(); ctx.setLineDash([]);

  if (cursor >= 0) {
    const cx = X(P.d[cursor]), cy = Y(P.z[cursor]);
    ctx.strokeStyle = ink; ctx.beginPath(); ctx.moveTo(cx, pad.t); ctx.lineTo(cx, H - pad.b); ctx.stroke();
    ctx.fillStyle = ink; ctx.beginPath(); ctx.arc(cx, cy, 3.5, 0, 7); ctx.fill();
    const txt = `${fmt.dist(P.d[cursor])} · ${fmt.elev(P.z[cursor])}`;
    ctx.textAlign = cx > W - 120 ? 'right' : 'left';
    ctx.fillText(txt, cx + (cx > W - 120 ? -6 : 6), pad.t + 10);
  }
}

export function attachProfileHover(canvas, getP, fmt, onHover) {
  const handler = (ev) => {
    const P = getP();
    if (!P?._map) return;
    const r = canvas.getBoundingClientRect();
    const x = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
    const { pad, W, xMax } = P._map;
    const dv = Math.max(0, Math.min(1, (x - pad.l) / (W - pad.l - pad.r))) * xMax;
    let lo = 0, hi = P.d.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (P.d[m] < dv) lo = m + 1; else hi = m; }
    drawProfile(canvas, P, fmt, lo);
    onHover(lo);
  };
  canvas.addEventListener('pointermove', handler);
  canvas.addEventListener('pointerdown', handler);
  canvas.addEventListener('pointerleave', () => { const P = getP(); if (P) drawProfile(canvas, P, fmt); onHover(-1); });
}
