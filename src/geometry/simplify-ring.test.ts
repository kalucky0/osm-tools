import { describe, expect, test } from 'bun:test';
import { simplifyRing } from './simplify-ring';
import type { Vec2 } from './vec';

const free = (n: number) => new Array<boolean>(n).fill(false);

describe('simplifyRing', () => {
  test('drops free points on straight edges', () => {
    const pts: Vec2[] = [
      [0, 0],
      [5, 0],
      [10, 0],
      [10, 10],
      [5, 10.1],
      [0, 10],
    ];
    expect(simplifyRing(pts, free(6), 0.3)).toEqual([0, 2, 3, 5]);
  });

  test('keeps fixed points even when they lie on a straight edge', () => {
    const pts: Vec2[] = [
      [0, 0],
      [5, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    expect(simplifyRing(pts, [false, true, false, false, false], 0.3)).toEqual([0, 1, 2, 3, 4]);
  });

  test('thins a round corner and keeps the real corners', () => {
    // Square 0..20 with its top-right corner rounded by a 3 m arc in 15° steps
    const arc: Vec2[] = [];
    for (let k = 0; k <= 6; k++) {
      const a = (k * Math.PI) / 12;
      arc.push([17 + 3 * Math.cos(a), 17 + 3 * Math.sin(a)]);
    }
    const pts: Vec2[] = [[0, 0], [20, 0], ...arc, [0, 20]];
    const kept = simplifyRing(pts, free(pts.length), 0.3);
    expect(kept).toContain(0);
    expect(kept).toContain(pts.length - 1);
    expect(kept.length).toBeLessThan(pts.length);
    // Every dropped point stays within the tolerance of the simplified outline
    for (let i = 0; i < pts.length; i++) {
      if (kept.includes(i)) continue;
      const next = kept.find((k) => k > i) ?? kept[0]!;
      const prev = [...kept].reverse().find((k) => k < i) ?? kept[kept.length - 1]!;
      const [a, b, p] = [pts[prev]!, pts[next]!, pts[i]!];
      const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
      expect(Math.abs(cross) / Math.hypot(b[0] - a[0], b[1] - a[1])).toBeLessThanOrEqual(0.3);
    }
  });

  test('never returns fewer than 3 points', () => {
    const pts: Vec2[] = [
      [0, 0],
      [10, 0],
      [10, 0.1],
      [0, 0.1],
    ];
    expect(simplifyRing(pts, free(4), 0.3)).toEqual([0, 1, 2, 3]);
  });

  test('leaves a triangle as it is', () => {
    const pts: Vec2[] = [
      [0, 0],
      [10, 0],
      [5, 0.01],
    ];
    expect(simplifyRing(pts, free(3), 0.3)).toEqual([0, 1, 2]);
  });
});
