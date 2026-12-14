import type { Vec2 } from '../geometry/vec';

export type EntityId = string;
export type NodeId = string;
export type WayId = string;
export type RelationId = string;
export type Tags = Record<string, string>;

export interface OsmEntityBase {
  readonly type: 'node' | 'way' | 'relation';
  readonly id: EntityId;
  readonly tags: Tags;
  readonly version?: number;
  geometry(graph: IdGraph): 'point' | 'vertex' | 'line' | 'area' | 'relation';
  isDegenerate(): boolean;
}

export interface IdNode extends OsmEntityBase {
  readonly type: 'node';
  readonly id: NodeId;
  readonly loc: Vec2;
  move(loc: Vec2): IdNode;
  update(attrs: Partial<{ loc: Vec2; tags: Tags }>): IdNode;
}

export interface IdWay extends OsmEntityBase {
  readonly type: 'way';
  readonly id: WayId;
  readonly nodes: NodeId[];
  isClosed(): boolean;
  isArea(): boolean;
  first(): NodeId | undefined;
  last(): NodeId | undefined;
  close(): IdWay;
  addNode(id: NodeId, index?: number): IdWay;
  update(attrs: Partial<{ nodes: NodeId[]; tags: Tags }>): IdWay;
}

export interface IdRelationMember {
  type: 'node' | 'way' | 'relation';
  id: EntityId;
  role: string;
}

export interface IdRelation extends OsmEntityBase {
  readonly type: 'relation';
  readonly id: RelationId;
  readonly members: IdRelationMember[];
  isMultipolygon(): boolean;
  isComplete(graph: IdGraph): boolean;
  update(attrs: Partial<{ members: IdRelationMember[]; tags: Tags }>): IdRelation;
}

export type IdEntity = IdNode | IdWay | IdRelation;

export interface IdGraph {
  entities: Record<EntityId, IdEntity | undefined>;
  hasEntity(id: EntityId): IdEntity | undefined;
  entity(id: EntityId): IdEntity;
  childNodes(way: IdWay): IdNode[];
  parentWays(entity: IdEntity): IdWay[];
  parentRelations(entity: IdEntity): IdRelation[];
  replace(entity: IdEntity): IdGraph;
  remove(entity: IdEntity): IdGraph;
}

export type IdAction = (graph: IdGraph) => IdGraph;

export interface IdExtent {
  readonly 0: Vec2;
  readonly 1: Vec2;
  padByMeters?(meters: number): IdExtent;
  extend?(other: IdExtent | Vec2): IdExtent;
  contains?(other: IdExtent | Vec2): boolean;
}

export interface IdProjection {
  (loc: Vec2): Vec2;
  invert(point: Vec2): Vec2;
  scale(): number;
  translate(): Vec2;
}

export interface IdD3Selection<T extends Element = Element> {
  node(): T | null;
  empty(): boolean;
  size(): number;
  select<E extends Element = Element>(selector: string): IdD3Selection<E>;
  selectAll<E extends Element = Element>(selector: string): IdD3Selection<E>;
  classed(name: string, value: boolean): IdD3Selection<T>;
  classed(name: string): boolean;
  attr(name: string, value: string | number | null): IdD3Selection<T>;
  call(fn: (...args: any[]) => any, ...args: any[]): IdD3Selection<T>;
  on(typename: string, listener: ((...args: any[]) => void) | null, capture?: boolean): IdD3Selection<T>;
}

export interface IdMode {
  id: string;
  button?: string;
  enter(): void;
  exit(): void;
  selectedIDs?(): EntityId[];
  activeID?(): EntityId | undefined;
}

export interface IdSelectMode extends IdMode {
  newFeature(val: boolean): IdSelectMode;
}

export interface IdBehavior {
  (selection: IdD3Selection<SVGSVGElement>): void;
  off: (selection: IdD3Selection<SVGSVGElement>) => void;
}

export interface IdKeybinding {
  on(codes: string | string[], callback: ((event: KeyboardEvent) => void) | null, capture?: boolean): IdKeybinding;
}

export interface IdMap {
  extent(): IdExtent;
  zoom(): number;
  minzoom(val?: number): number | IdMap;
  mouse(event?: Event): Vec2 | null;
  mouseCoordinates(): Vec2;
  editableDataEnabled(skipZoomCheck?: boolean): boolean;
  dblclickZoomEnable(val?: boolean): boolean | IdMap;
  isTransformed(): boolean;
  surface: IdD3Selection<SVGSVGElement>;
  on(event: string, listener: ((...args: any[]) => void) | null): IdMap;
}

export interface IdFeatures {
  filter(entities: IdEntity[], graph: IdGraph): IdEntity[];
  isHidden(entity: IdEntity, graph: IdGraph, geometry: string): boolean;
  on(event: string, listener: ((...args: any[]) => void) | null): IdFeatures;
}

export interface IdHistory {
  graph(): IdGraph;
  intersects(extent: IdExtent): IdEntity[];
  on(event: string, listener: ((...args: any[]) => void) | null): IdHistory;
}

export interface IdFlash {
  (): unknown;
  duration(ms: number): IdFlash;
  label(text: string | ((selection: IdD3Selection) => void)): IdFlash;
  iconName(name: string): IdFlash;
  iconClass(cls: string): IdFlash;
}

export interface IdTooltip {
  (selection: IdD3Selection): void;
  placement(val: 'top' | 'bottom' | 'left' | 'right'): IdTooltip;
  title(val: () => string): IdTooltip;
  keys(val: () => string[] | null): IdTooltip;
  scrollContainer(val: IdD3Selection): IdTooltip;
}

export interface IdUI {
  flash: IdFlash;
  checkOverflow(selector: string, reset?: boolean): void;
  sidebar: {
    hover(entity?: IdEntity | null): void;
    select(ids: EntityId[] | null, newFeature?: boolean): void;
  };
}

export interface IdContext {
  version: string;
  projection: IdProjection;
  init(): IdContext;
  graph(): IdGraph;
  history(): IdHistory;
  map(): IdMap;
  surface(): IdD3Selection<SVGSVGElement>;
  container(): IdD3Selection<HTMLElement>;
  containerNode(): HTMLElement | null;
  features(): IdFeatures;
  ui(): IdUI;
  keybinding(): IdKeybinding;
  mode(): IdMode | undefined;
  enter(mode: IdMode): void;
  install(behavior: IdBehavior): void;
  uninstall(behavior: IdBehavior): void;
  editable(): boolean;
  minEditableZoom(): number;
  hasEntity(id: EntityId): IdEntity | undefined;
  entity(id: EntityId): IdEntity;
  selectedIDs(): EntityId[];
  /** The OSM API service, or null when iD runs without one. */
  connection(): unknown;
  /** Loads the full entity and its parent relations; `callback` runs once per request. */
  loadEntity(id: EntityId, callback?: (err?: unknown) => void): void;
  perform(...args: [...IdAction[], string] | IdAction[]): void;
  on(event: string, listener: ((...args: any[]) => void) | null): IdContext;
}

export interface IdNamespace {
  coreContext(): IdContext;
  osmNode: new (props?: { id?: NodeId; loc?: Vec2; tags?: Tags }) => IdNode;
  osmWay: new (props?: { id?: WayId; nodes?: NodeId[]; tags?: Tags }) => IdWay;
  osmRelation: new (props?: { id?: RelationId; members?: IdRelationMember[]; tags?: Tags }) => IdRelation;
  actionAddEntity(entity: IdEntity): IdAction;
  actionAddVertex(wayId: WayId, nodeId: NodeId, index?: number): IdAction;
  modeBrowse(context: IdContext): IdMode;
  modeSelect(context: IdContext, selectedIDs: EntityId[]): IdSelectMode;
  geoExtent: {
    (min?: Vec2 | [Vec2, Vec2], max?: Vec2): IdExtent;
    new (min?: Vec2 | [Vec2, Vec2], max?: Vec2): IdExtent;
  };
  utilKeybinding?(namespace: string): IdKeybinding;
  uiTooltip(): IdTooltip;
  localizer?: { languageCode(): string };
}

declare global {
  interface Window {
    iD?: IdNamespace;
    context?: IdContext;
    id?: IdContext;
    __osmToolsInitialized?: boolean;
  }
}
