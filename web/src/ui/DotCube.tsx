import { useEffect, useRef } from "react";

/**
 * The hero's picture of the desk: a room drawn in dots (a sparse cube), a solid block turning inside it, and
 * orders flying in from all sides. Each order is visible until it crosses the room's wall, then it's gone: sealed.
 * Canvas 2D, a few hundred squares a frame. Pauses off screen and in background tabs; one still frame when the
 * visitor prefers reduced motion. Leans toward the pointer a little.
 */

type V3 = [number, number, number];

/** Dots on the six faces of a cube of half-size h, n per edge. */
function cubeDots(h: number, n: number): V3[] {
  const out: V3[] = [];
  const step = (2 * h) / (n - 1);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const a = -h + i * step;
      const b = -h + j * step;
      out.push([a, b, -h], [a, b, h]);
      if (i > 0 && i < n - 1) {
        out.push([a, -h, b], [a, h, b]);
        if (j > 0 && j < n - 1) out.push([-h, a, b], [h, a, b]);
      }
    }
  return out;
}

/** The cube's twelve edges as dots, denser than its faces, so the room reads as a room. */
function edgeDots(h: number, n: number): V3[] {
  const out: V3[] = [];
  for (let i = 0; i <= n; i++) {
    const t = -h + (2 * h * i) / n;
    for (const s1 of [-h, h])
      for (const s2 of [-h, h]) {
        out.push([t, s1, s2], [s1, t, s2], [s1, s2, t]);
      }
  }
  return out;
}

const rot = (p: V3, yaw: number, pitch: number): V3 => {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const x = p[0] * cy + p[2] * sy;
  const z = -p[0] * sy + p[2] * cy;
  const y = p[1] * cp - z * sp;
  return [x, y, p[1] * sp + z * cp];
};

type Packet = { from: V3; born: number; life: number; buy: boolean };

export function DotCube({ className }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // the room: faint walls, bright dense edges; the block: a solid, brighter cube with its own edges
    const room = cubeDots(1, 7);
    const roomEdges = edgeDots(1, 90);
    const block = cubeDots(0.46, 12);
    const blockEdges = edgeDots(0.46, 40);
    const field: V3[] = Array.from({ length: 170 }, () => {
      const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, r = 1.9 + Math.random() * 1.6;
      const q = Math.sqrt(1 - u * u);
      return [r * q * Math.cos(th), r * u, r * q * Math.sin(th)];
    });
    const packets: Packet[] = [];
    let pulse = 0;
    let w = 0, h = 0, dpr = 1;
    let tx = 0, ty = 0, px = 0, py = 0; // pointer lean, target and current

    const size = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      const r = canvas.getBoundingClientRect();
      w = r.width;
      h = r.height;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
    };
    size();
    const ro = new ResizeObserver(() => {
      size();
      if (still) draw(0);
    });
    ro.observe(canvas);

    const onMove = (e: PointerEvent) => {
      tx = (e.clientX / window.innerWidth - 0.5) * 0.5;
      ty = (e.clientY / window.innerHeight - 0.5) * 0.3;
    };
    window.addEventListener("pointermove", onMove, { passive: true });

    const D = 6.5;
    function draw(t: number) {
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.globalCompositeOperation = "lighter";
      const scale = Math.min(w, h) * 0.23;
      const cx = w / 2, cy = h / 2;
      px += (tx - px) * 0.05;
      py += (ty - py) * 0.05;
      const yaw = t * 0.00018 + px + 0.6;
      const pitch = 0.52 + Math.sin(t * 0.0003) * 0.06 + py;

      const dot = (p: V3, base: number, r: number, g: number, b: number, a: number) => {
        const k = D / (D - p[2]);
        const s = base * k;
        const x = cx + p[0] * scale * k;
        const y = cy + p[1] * scale * k;
        const depth = (p[2] + 1.8) / 3.6; // 0 far .. 1 near
        ctx.fillStyle = `rgba(${r},${g},${b},${Math.max(0.04, Math.min(1, a * (0.35 + depth * 0.75)))})`;
        ctx.fillRect(x - s / 2, y - s / 2, s, s);
      };

      for (const f of field) dot(rot(f, yaw * 0.4, pitch * 0.6), 1.3, 140, 247, 222, 0.16);
      for (const p of room) dot(rot(p, yaw, pitch), 1.4, 140, 247, 222, 0.14);
      for (const p of roomEdges) dot(rot(p, yaw, pitch), 1.8, 140, 247, 222, 0.5);
      const glow = 0.5 + pulse * 0.4;
      const byaw = -yaw * 1.6, bpitch = pitch + 0.25;
      for (const p of block) dot(rot(p, byaw, bpitch), 2.2, 185, 252, 236, glow * 0.55);
      for (const p of blockEdges) dot(rot(p, byaw, bpitch), 2.4, 214, 255, 245, glow + 0.3);

      // orders: in from far away, visible until they cross the wall (|coord| < 1), then sealed
      if (!still && Math.random() < 0.05) {
        const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, q = Math.sqrt(1 - u * u);
        packets.push({ from: [3 * q * Math.cos(th), 3 * u, 3 * q * Math.sin(th)], born: t, life: 1700 + Math.random() * 900, buy: Math.random() < 0.5 });
      }
      for (let i = packets.length - 1; i >= 0; i--) {
        const k = packets[i];
        const a = (t - k.born) / k.life;
        if (a >= 1) {
          packets.splice(i, 1);
          pulse = Math.min(1, pulse + 0.35);
          continue;
        }
        for (let j = 0; j < 7; j++) {
          const e = Math.max(0, a - j * 0.018);
          const m = 1 - e * e; // eases in toward the centre
          const p: V3 = [k.from[0] * m, k.from[1] * m, k.from[2] * m];
          const inside = Math.max(Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2])) < 1;
          if (inside) break; // past the wall: nobody outside sees it any more
          const [r, g, b] = k.buy ? [61, 220, 132] : [255, 92, 116];
          dot(rot(p, yaw, pitch), j === 0 ? 3.2 : 2.2, r, g, b, 1 - j * 0.13);
        }
      }
      pulse *= 0.96;
    }

    let raf = 0;
    let visible = true;
    const loop = (t: number) => {
      draw(t);
      raf = requestAnimationFrame(loop);
    };
    const start = () => {
      if (!raf && visible && !document.hidden && !still) raf = requestAnimationFrame(loop);
    };
    const stop = () => {
      cancelAnimationFrame(raf);
      raf = 0;
    };
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible) start();
      else stop();
    });
    io.observe(canvas);
    const onVis = () => (document.hidden ? stop() : start());
    document.addEventListener("visibilitychange", onVis);
    if (still) draw(0);
    else start();
    return () => {
      stop();
      ro.disconnect();
      io.disconnect();
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);
  return <canvas ref={ref} className={className} aria-hidden="true" tabIndex={-1} />;
}
