/**
 * The small pixel illustrations above each step's heading: an envelope, a laptop, a key and so on,
 * each in front of a dithered sun. They're drawn in code in the same style as the ridgeline scene
 * (scene.tsx), one canvas pixel per art pixel, and scaled up without smoothing by pages.css. Every
 * colour is mixed from the theme tokens, so they follow light and dark. Decorative: hidden from
 * screen readers, since each step's heading says the same thing in words.
 *
 * The app copies these drawings by hand for its browser pages (`apps/desktop/src/ui/PixelArt.tsx`
 * in the app repository); a change to a drawing both use is made in both.
 */
import { useEffect, useRef } from "react";

type Rgb = [number, number, number];

/** The illustrations there are. */
export type ArtName =
  | "mail"
  | "laptop"
  | "laptopCheck"
  | "laptopX"
  | "laptopDown"
  | "key"
  | "hourglass"
  | "lock"
  | "phone"
  | "check"
  | "person"
  | "ticket"
  | "browserOff"
  | "note";

/** Which colour an art pixel takes: outline, fill, shade, grey, warm or strong warm. */
type Ink = "o" | "f" | "s" | "g" | "w" | "W";

// ---------- Palette ---------- //

/** Width and height of every illustration, in art pixels. */
const W = 24;
const H = 20;

/** Parses a computed colour: `#rgb`, `#rrggbb(aa)` or `rgb(a)(…)`. */
function parseColor(value: string): Rgb | null {
  const v = value.trim();
  if (v.startsWith("#")) {
    const hex =
      v.length === 4
        ? v
            .slice(1)
            .split("")
            .map((c) => c + c)
            .join("")
        : v.slice(1, 7);
    if (hex.length !== 6) return null;
    const n = Number.parseInt(hex, 16);
    return Number.isNaN(n) ? null : [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const m = v.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Blends `a` towards `b` by `t` (0 to 1). */
function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/** The colours for the tokens in effect on `el`, or `null` while they aren't readable. */
function readPalette(el: Element): Record<Ink, Rgb> | null {
  const style = getComputedStyle(el);
  const canvas = parseColor(style.getPropertyValue("--bg-canvas"));
  const raised = parseColor(style.getPropertyValue("--bg-raised"));
  const ink = parseColor(style.getPropertyValue("--ink"));
  const warm = parseColor(style.getPropertyValue("--scene-tint"));
  if (!canvas || !raised || !ink || !warm) return null;
  const dark = (canvas[0] + canvas[1] + canvas[2]) / 3 < 128;
  return {
    o: mix(ink, canvas, dark ? 0.15 : 0.08),
    f: dark ? mix(raised, ink, 0.03) : raised,
    s: mix(raised, ink, dark ? 0.14 : 0.1),
    g: mix(raised, ink, dark ? 0.42 : 0.38),
    w: mix(canvas, warm, dark ? 0.32 : 0.3),
    W: mix(canvas, warm, dark ? 0.8 : 0.78),
  };
}

// ---------- Drawing ---------- //

/** A grid of art pixels and the few shapes the illustrations are made of. */
class Sketch {
  readonly cells: (Ink | null)[] = new Array(W * H).fill(null);

  /** Colours one pixel, ignoring anything off the grid. */
  set(x: number, y: number, c: Ink | null): void {
    const i = Math.round(x);
    const j = Math.round(y);
    if (i >= 0 && j >= 0 && i < W && j < H) this.cells[j * W + i] = c;
  }

  /** A filled rectangle. */
  rect(x: number, y: number, w: number, h: number, c: Ink | null): void {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) this.set(i, j, c);
  }

  /** A filled rectangle with a one-pixel outline. */
  box(x: number, y: number, w: number, h: number, c: Ink): void {
    this.rect(x, y, w, h, c);
    this.rect(x, y, w, 1, "o");
    this.rect(x, y + h - 1, w, 1, "o");
    this.rect(x, y, 1, h, "o");
    this.rect(x + w - 1, y, 1, h, "o");
  }

  /** A one-pixel line (Bresenham). */
  line(x0: number, y0: number, x1: number, y1: number, c: Ink): void {
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let e = dx + dy;
    for (;;) {
      this.set(x0, y0, c);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * e;
      if (e2 >= dy) {
        e += dy;
        x0 += sx;
      }
      if (e2 <= dx) {
        e += dx;
        y0 += sy;
      }
    }
  }

  /** Calls `paint` for every pixel with its distance from (cx, cy). */
  around(
    cx: number,
    cy: number,
    paint: (x: number, y: number, d: number) => void,
  ): void {
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++)
        paint(x, y, Math.hypot(x + 0.5 - cx, y + 0.5 - cy));
  }

  /** A filled circle. */
  disc(cx: number, cy: number, r: number, c: Ink | null): void {
    this.around(cx, cy, (x, y, d) => {
      if (d <= r) this.set(x, y, c);
    });
  }

  /** A one-pixel circle. */
  ring(cx: number, cy: number, r: number, c: Ink): void {
    this.around(cx, cy, (x, y, d) => {
      if (d <= r && d > r - 1.1) this.set(x, y, c);
    });
  }

  /** The warm sun behind each object, dithered at its edge like the scene's. */
  sun(cx: number, cy: number, r: number): void {
    this.around(cx, cy, (x, y, d) => {
      if (d <= r - 1.5 || (d <= r + 0.5 && ((x + y) & 1) === 0))
        this.set(x, y, "w");
    });
  }

  /** A checkerboard of one colour over what's there. */
  dither(x: number, y: number, w: number, h: number, c: Ink): void {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++)
        if (((i + j) & 1) === 0) this.set(i, j, c);
  }

  /** The laptop several illustrations share, with an empty screen. */
  laptop(): void {
    this.sun(19.5, 5.5, 5);
    this.box(4, 3, 16, 11, "f");
    this.box(1, 14, 22, 3, "s");
    this.rect(9, 15, 6, 1, "g");
  }
}

/** How each illustration is drawn. */
const ARTS: Record<ArtName, (s: Sketch) => void> = {
  mail: (s) => {
    s.sun(19, 6, 5);
    s.box(2, 6, 19, 12, "f");
    s.line(2, 6, 11, 13, "o");
    s.line(20, 6, 11, 13, "o");
    s.dither(3, 14, 17, 3, "s");
    s.disc(11.5, 13.5, 2.2, "W");
  },
  laptop: (s) => {
    s.laptop();
    s.rect(6, 7, 2, 3, "g");
    s.rect(9, 7, 2, 3, "g");
    s.rect(12, 8, 1, 1, "g");
    s.rect(13, 7, 2, 3, "g");
    s.rect(16, 7, 2, 3, "W");
  },
  laptopCheck: (s) => {
    s.laptop();
    s.line(8, 8, 10, 10, "W");
    s.line(8, 9, 10, 11, "W");
    s.line(10, 10, 15, 5, "W");
    s.line(10, 11, 15, 6, "W");
  },
  laptopX: (s) => {
    s.laptop();
    s.line(9, 5, 14, 10, "g");
    s.line(14, 5, 9, 10, "g");
    s.line(10, 5, 15, 10, "g");
    s.line(15, 5, 10, 10, "g");
  },
  laptopDown: (s) => {
    s.laptop();
    s.rect(11, 5, 2, 4, "W");
    s.rect(9, 9, 6, 1, "W");
    s.rect(10, 10, 4, 1, "W");
    s.rect(11, 11, 2, 1, "W");
  },
  key: (s) => {
    s.sun(18, 5.5, 5);
    s.box(10, 9, 12, 3, "f");
    s.box(15, 11, 2, 4, "f");
    s.box(19, 11, 2, 5, "f");
    s.disc(6.5, 10.5, 5, "o");
    s.disc(6.5, 10.5, 4, "W");
    s.dither(3, 7, 7, 3, "w");
    s.disc(6.5, 10.5, 1.4, "f");
  },
  hourglass: (s) => {
    s.sun(18, 5, 5);
    // The glass, widest at the ends, with sand settled at the bottom
    for (let y = 4; y <= 16; y++) {
      const half = Math.abs(y - 10) * 0.7 + 0.8;
      const a = Math.round(11.5 - half);
      const b = Math.round(11.5 + half);
      s.rect(
        a,
        y,
        b - a + 1,
        1,
        y >= 13 ? "W" : y === 5 || y === 6 ? "w" : "f",
      );
      s.set(a, y, "o");
      s.set(b, y, "o");
    }
    s.rect(11, 10, 2, 3, "W");
    s.box(5, 2, 14, 2, "g");
    s.box(5, 17, 14, 2, "g");
  },
  lock: (s) => {
    s.sun(18, 4.5, 5);
    s.ring(12, 9, 5.5, "o");
    s.ring(12, 9, 4.5, "o");
    s.box(5, 9, 15, 10, "W");
    s.dither(6, 10, 13, 3, "w");
    s.disc(12.5, 13, 1.5, "o");
    s.rect(12, 14, 1, 3, "o");
  },
  phone: (s) => {
    s.sun(18, 5, 5);
    s.box(7, 1, 10, 18, "f");
    s.rect(10, 2, 4, 1, "o");
    s.rect(9, 8, 2, 3, "g");
    s.rect(12, 8, 2, 3, "g");
    s.rect(9, 12, 2, 3, "g");
    s.rect(12, 12, 2, 3, "W");
    s.rect(10, 16, 4, 1, "g");
  },
  check: (s) => {
    s.disc(11.5, 10.5, 8.5, "o");
    s.disc(11.5, 10.5, 7.5, "W");
    s.dither(5, 4, 13, 4, "w");
    s.line(7, 10, 10, 13, "f");
    s.line(7, 11, 10, 14, "f");
    s.line(10, 13, 16, 7, "f");
    s.line(10, 14, 16, 8, "f");
  },
  person: (s) => {
    s.sun(18, 5, 5);
    s.disc(9.5, 7.5, 3.8, "o");
    s.disc(9.5, 7.5, 2.8, "f");
    s.around(9.5, 19.5, (x, y, d) => {
      if (y >= 12 && d <= 7.5) s.set(x, y, d > 6.5 ? "o" : "f");
    });
    s.rect(2, 19, 16, 1, "o");
    s.rect(19, 11, 2, 7, "W");
    s.rect(16.5, 13.5, 7, 2, "W");
  },
  ticket: (s) => {
    s.sun(19, 4, 5);
    s.box(2, 6, 20, 11, "w");
    s.disc(2, 11.5, 2.2, null);
    s.disc(22, 11.5, 2.2, null);
    for (let y = 7; y <= 15; y += 2) s.set(16, y, "o");
    s.rect(5, 9, 8, 1, "o");
    s.rect(5, 12, 6, 1, "g");
    s.rect(18, 10, 2, 3, "W");
  },
  browserOff: (s) => {
    s.sun(19, 4, 5);
    s.box(2, 3, 20, 15, "f");
    s.rect(3, 4, 18, 2, "s");
    s.set(4, 4, "g");
    s.set(6, 4, "g");
    s.set(8, 4, "g");
    s.rect(2, 6, 20, 1, "o");
    s.ring(12, 12.5, 4.5, "W");
    s.ring(12, 12.5, 3.5, "W");
    s.line(9, 15, 15, 9, "W");
    s.line(9, 16, 15, 10, "W");
  },
  note: (s) => {
    s.sun(18.5, 4.5, 5);
    s.box(5, 2, 13, 17, "f");
    s.rect(14, 2, 4, 4, null);
    s.line(14, 2, 17, 5, "o");
    s.rect(14, 2, 1, 4, "o");
    s.rect(14, 5, 4, 1, "o");
    s.rect(7, 7, 7, 1, "g");
    s.rect(7, 10, 8, 1, "g");
    s.rect(7, 13, 5, 1, "g");
    s.rect(7, 15, 3, 1, "W");
  },
};

/** Paints `name` onto `cv` in the colours of the tokens in effect there. */
function paint(cv: HTMLCanvasElement, name: ArtName): void {
  const ctx = cv.getContext("2d");
  const palette = readPalette(cv);
  if (!ctx || !palette) return;
  const sketch = new Sketch();
  ARTS[name](sketch);

  // One canvas pixel per art pixel; CSS scales it up
  const img = ctx.createImageData(W, H);
  sketch.cells.forEach((ink, i) => {
    if (!ink) return;
    const [r, g, b] = palette[ink];
    img.data.set([r, g, b, 255], i * 4);
  });
  ctx.putImageData(img, 0, 0);
}

// ---------- Component ---------- //

/** One pixel illustration, repainted when the colour scheme changes. Decorative. */
export function Art({
  name,
  size = "md",
}: {
  name: ArtName;
  /** `md` above a heading; `sm` inside a card. */
  size?: "md" | "sm";
}) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const repaint = () => paint(cv, name);
    repaint();
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", repaint);
    return () => scheme.removeEventListener("change", repaint);
  }, [name]);

  return (
    <canvas
      ref={ref}
      className={`art art-${size}`}
      width={W}
      height={H}
      aria-hidden="true"
    />
  );
}
