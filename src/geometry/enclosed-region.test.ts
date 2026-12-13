import { describe, expect, test } from 'bun:test';
import { findEnclosedRegion } from './enclosed-region';
import type { InputWay } from './planar';

let autoNode = 1;
function makeClosedBox(wayId: string, x0: number, y0: number, x1: number, y1: number, prefix = wayId): InputWay {
  const n1 = `${prefix}_1`;
  const n2 = `${prefix}_2`;
  const n3 = `${prefix}_3`;
  const n4 = `${prefix}_4`;
  return {
    id: wayId,
    isClosed: true,
    nodes: [
      { id: n1, loc: [x0, y0] },
      { id: n2, loc: [x1, y0] },
      { id: n3, loc: [x1, y1] },
      { id: n4, loc: [x0, y1] },
      { id: n1, loc: [x0, y0] },
    ],
  };
}

function makeLine(wayId: string, pts: Array<[number, number]>, ids?: string[]): InputWay {
  return {
    id: wayId,
    isClosed: false,
    nodes: pts.map((loc, i) => ({
      id: ids?.[i] ?? `${wayId}_n${autoNode++}`,
      loc,
    })),
  };
}

describe('findEnclosedRegion', () => {
  test('fills a simple block enclosed by 4 connected roads', () => {
    const ways: InputWay[] = [
      makeLine(
        'r1',
        [
          [0, 0],
          [0.001, 0],
        ],
        ['n1', 'n2'],
      ),
      makeLine(
        'r2',
        [
          [0.001, 0],
          [0.001, 0.001],
        ],
        ['n2', 'n3'],
      ),
      makeLine(
        'r3',
        [
          [0.001, 0.001],
          [0, 0.001],
        ],
        ['n3', 'n4'],
      ),
      makeLine(
        'r4',
        [
          [0, 0.001],
          [0, 0],
        ],
        ['n4', 'n1'],
      ),
    ];

    const region = findEnclosedRegion(ways, [0.0005, 0.0005]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(4);
    expect(region!.inners.length).toBe(0);
    expect(new Set(region!.outer.vertices.map((v) => v.osmNodeId))).toEqual(new Set(['n1', 'n2', 'n3', 'n4']));
  });

  test('fills a block enclosed by 4 crossing roads without shared nodes', () => {
    // 4 long roads forming a hashtag `#` with a central square [0.001..0.002] x [0.001..0.002]
    const ways: InputWay[] = [
      makeLine('h1', [
        [0, 0.001],
        [0.003, 0.001],
      ]),
      makeLine('h2', [
        [0, 0.002],
        [0.003, 0.002],
      ]),
      makeLine('v1', [
        [0.001, 0],
        [0.001, 0.003],
      ]),
      makeLine('v2', [
        [0.002, 0],
        [0.002, 0.003],
      ]),
    ];

    const region = findEnclosedRegion(ways, [0.0015, 0.0015]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(4);
    expect(region!.inners.length).toBe(0);
    // All 4 corners are synthetic intersections (no existing OSM node)
    expect(region!.outer.vertices.every((v) => v.osmNodeId === null)).toBe(true);

    // Clicking outside the central square (in the open arms of the `#`) returns null
    expect(findEnclosedRegion(ways, [0.0005, 0.0015])).toBeNull();
    expect(findEnclosedRegion(ways, [0.0015, 0.0005])).toBeNull();
  });

  test('returns null when one side is open (not enclosed)', () => {
    const ways: InputWay[] = [
      makeLine(
        'r1',
        [
          [0, 0],
          [0.001, 0],
        ],
        ['n1', 'n2'],
      ),
      makeLine(
        'r2',
        [
          [0.001, 0],
          [0.001, 0.001],
        ],
        ['n2', 'n3'],
      ),
      makeLine(
        'r3',
        [
          [0.001, 0.001],
          [0, 0.001],
        ],
        ['n3', 'n4'],
      ),
      // West side missing!
    ];

    expect(findEnclosedRegion(ways, [0.0005, 0.0005])).toBeNull();
  });

  test('fills a courtyard gap surrounded by 4 adjacent areas', () => {
    // 4 areas bordering a central gap [0.001..0.002] x [0.001..0.002]
    const ways: InputWay[] = [
      makeClosedBox('south', 0, 0, 0.003, 0.001),
      makeClosedBox('north', 0, 0.002, 0.003, 0.003),
      makeClosedBox('west', 0, 0.001, 0.001, 0.002),
      makeClosedBox('east', 0.002, 0.001, 0.003, 0.002),
    ];

    const region = findEnclosedRegion(ways, [0.0015, 0.0015]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(4);
    expect(region!.inners.length).toBe(0);
  });

  test('ignores a dead-end driveway (spur) poking into an enclosed block', () => {
    const ways: InputWay[] = [
      makeClosedBox('block', 0, 0, 0.002, 0.002),
      // Dead-end driveway poking from bottom center (0.001, 0) up to (0.001, 0.001)
      makeLine('driveway', [
        [0.001, 0],
        [0.001, 0.001],
      ]),
    ];

    const region = findEnclosedRegion(ways, [0.0005, 0.0015]);
    expect(region).not.toBeNull();
    // Outer ring has 5 vertices (4 corners + driveway junction on south edge), NO spur vertices
    expect(region!.outer.vertices.length).toBe(5);
    expect(region!.inners.length).toBe(0);
  });

  test('creates inner hole when an isolated island area is inside the enclosed region', () => {
    const ways: InputWay[] = [
      makeClosedBox('outer_park', 0, 0, 0.004, 0.004),
      makeClosedBox('building', 0.001, 0.001, 0.002, 0.002),
    ];

    // Click inside outer_park but outside building
    const region = findEnclosedRegion(ways, [0.0005, 0.0005]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(4);
    expect(region!.inners.length).toBe(1);
    expect(region!.inners[0]!.vertices.length).toBe(4);
    expect(region!.inners[0]!.matchingClosedWayId).toBe('building');
    expect(region!.netArea).toBeCloseTo(region!.outer.area - Math.abs(region!.inners[0]!.area), 3);

    // Click inside building -> returns building itself with 0 holes
    const insideBuilding = findEnclosedRegion(ways, [0.0015, 0.0015]);
    expect(insideBuilding).not.toBeNull();
    expect(insideBuilding!.outer.matchingClosedWayId).toBe('building');
    expect(insideBuilding!.inners.length).toBe(0);
  });

  test('handles nested islands (only direct holes become inner rings)', () => {
    // Park [0..0.006] contains Lake [0.001..0.005] which contains Island [0.002..0.004]
    const ways: InputWay[] = [
      makeClosedBox('park', 0, 0, 0.006, 0.006),
      makeClosedBox('lake', 0.001, 0.001, 0.005, 0.005),
      makeClosedBox('island', 0.002, 0.002, 0.004, 0.004),
    ];

    // Click in park (between park and lake) -> only lake should be an inner hole, NOT island!
    const parkRegion = findEnclosedRegion(ways, [0.0005, 0.0005]);
    expect(parkRegion).not.toBeNull();
    expect(parkRegion!.inners.length).toBe(1);
    expect(parkRegion!.inners[0]!.matchingClosedWayId).toBe('lake');

    // Click in lake (between lake and island) -> island is the inner hole!
    const lakeRegion = findEnclosedRegion(ways, [0.0015, 0.0015]);
    expect(lakeRegion).not.toBeNull();
    expect(lakeRegion!.outer.matchingClosedWayId).toBe('lake');
    expect(lakeRegion!.inners.length).toBe(1);
    expect(lakeRegion!.inners[0]!.matchingClosedWayId).toBe('island');

    // Click on island -> simple area with 0 holes
    const islandRegion = findEnclosedRegion(ways, [0.003, 0.003]);
    expect(islandRegion).not.toBeNull();
    expect(islandRegion!.outer.matchingClosedWayId).toBe('island');
    expect(islandRegion!.inners.length).toBe(0);
  });

  test('cancels a bridge connecting an island to the outer wall and keeps the island as a hole', () => {
    const ways: InputWay[] = [
      makeClosedBox('block', 0, 0, 0.004, 0.004),
      makeClosedBox('house', 0.0015, 0.0015, 0.0025, 0.0025),
      // Footpath bridge connecting south edge of block to south edge of house
      makeLine('footpath', [
        [0.002, 0],
        [0.002, 0.0015],
      ]),
    ];

    const region = findEnclosedRegion(ways, [0.0005, 0.002]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(5);
    expect(region!.inners.length).toBe(1);
    expect(region!.inners[0]!.vertices.length).toBe(5);
  });

  test('cleanly separates an island touching the outer boundary at a pinch vertex', () => {
    const ways: InputWay[] = [
      makeClosedBox('block', 0, 0, 0.004, 0.004),
      // Triangle island touching south edge of block at (0.002, 0)
      {
        id: 'pinched_island',
        isClosed: true,
        nodes: [
          { id: 'p1', loc: [0.002, 0] },
          { id: 'p2', loc: [0.0025, 0.001] },
          { id: 'p3', loc: [0.0015, 0.001] },
          { id: 'p1', loc: [0.002, 0] },
        ],
      },
    ];

    const region = findEnclosedRegion(ways, [0.0005, 0.002]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(5);
    expect(region!.inners.length).toBe(1);
    expect(region!.inners[0]!.vertices.length).toBe(3);
    expect(region!.inners[0]!.matchingClosedWayId).toBe('pinched_island');
  });

  test('combines two touching islands sharing a wall into a single clean hole', () => {
    const ways: InputWay[] = [
      makeClosedBox('block', 0, 0, 0.005, 0.005),
      makeClosedBox('b1', 0.001, 0.001, 0.002, 0.003),
      makeClosedBox('b2', 0.002, 0.001, 0.003, 0.003),
    ];

    const region = findEnclosedRegion(ways, [0.0005, 0.0005]);
    expect(region).not.toBeNull();
    expect(region!.inners.length).toBe(1);
    // Combined perimeter has 6 vertices (4 corners + 2 wall-junction vertices)
    expect(region!.inners[0]!.vertices.length).toBe(6);
  });

  test('ignores a free-standing 1D line segment inside an enclosed area', () => {
    const ways: InputWay[] = [
      makeClosedBox('block', 0, 0, 0.004, 0.004),
      makeLine('fence', [
        [0.001, 0.002],
        [0.003, 0.002],
      ]),
    ];

    const region = findEnclosedRegion(ways, [0.002, 0.001]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(4);
    expect(region!.inners.length).toBe(0);
  });

  test('works accurately at high latitudes (Oslo ~60 deg N)', () => {
    const lon = 10.75;
    const lat = 59.91;
    const d = 0.001;
    const ways: InputWay[] = [
      makeClosedBox('oslo_block', lon, lat, lon + d, lat + d),
      makeClosedBox('oslo_bldg', lon + d * 0.25, lat + d * 0.25, lon + d * 0.75, lat + d * 0.75),
    ];

    const region = findEnclosedRegion(ways, [lon + d * 0.1, lat + d * 0.1]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(4);
    expect(region!.inners.length).toBe(1);
    expect(region!.inners[0]!.matchingClosedWayId).toBe('oslo_bldg');
  });

  test('separates two islands touching corner-to-corner at a single pinch vertex', () => {
    const ways: InputWay[] = [
      makeClosedBox('block', 0, 0, 0.005, 0.005),
      makeClosedBox('b1', 0.001, 0.001, 0.002, 0.002),
      makeClosedBox('b2', 0.002, 0.002, 0.003, 0.003),
    ];

    const region = findEnclosedRegion(ways, [0.0005, 0.0005]);
    expect(region).not.toBeNull();
    expect(region!.inners.length).toBe(2);
    const matchedIds = new Set(region!.inners.map((r) => r.matchingClosedWayId));
    expect(matchedIds).toEqual(new Set(['b1', 'b2']));
  });

  test('ignores a branching dead-end road tree inside an enclosed block', () => {
    const ways: InputWay[] = [
      makeClosedBox('block', 0, 0, 0.004, 0.004),
      makeLine('stem', [
        [0.002, 0],
        [0.002, 0.002],
      ]),
      makeLine('left_branch', [
        [0.002, 0.002],
        [0.001, 0.002],
      ]),
      makeLine('right_branch', [
        [0.002, 0.002],
        [0.003, 0.002],
      ]),
    ];

    const region = findEnclosedRegion(ways, [0.0005, 0.003]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(5);
    expect(region!.inners.length).toBe(0);
  });

  test('cancels dangling stem on a lollipop island inside a block', () => {
    const ways: InputWay[] = [
      makeClosedBox('block', 0, 0, 0.005, 0.005),
      makeClosedBox('roundabout', 0.002, 0.002, 0.003, 0.003),
      makeLine('stem', [
        [0.0025, 0.002],
        [0.0025, 0.001],
      ]),
    ];

    const region = findEnclosedRegion(ways, [0.0005, 0.0005]);
    expect(region).not.toBeNull();
    expect(region!.outer.vertices.length).toBe(4);
    expect(region!.inners.length).toBe(1);
    expect(region!.inners[0]!.vertices.length).toBe(5);
  });
});
