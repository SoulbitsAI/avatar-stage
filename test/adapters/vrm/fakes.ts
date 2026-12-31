/**
 * Test doubles for the VRM adapter.
 *
 * No real `.vrm`/`.glb` and no GL context exist in CI: these fakes implement
 * the structural scene-graph surface the adapter reads (`VrmNodeLike`,
 * `VrmSkeletonLike`, `VrmLike`) and record loads, binds, renders and disposal
 * so tests can assert the bundle-facing behaviour (form S visibility, garment
 * attach, armature warnings, `hides`, the clothed-outfit guard).
 */

import type { ResolvedRenderSettings } from "../../../src/render.js";
import type {
  LoadedVrmModel,
  VrmBoneLike,
  VrmBoneNodeLike,
  VrmExpressionManagerLike,
  VrmHumanoidLike,
  VrmLike,
  VrmModelFormat,
  VrmModelLoadOptions,
  VrmMaterialLike,
  VrmModelLoader,
  VrmNodeLike,
  VrmSkeletonLike,
  VrmSpringBoneManagerLike,
  VrmViewport,
  VrmViewportFactory,
} from "../../../src/adapters/vrm/runtime.js";
import type { VrmViewRequest } from "../../../src/adapters/vrm/framing.js";

/** One fake bone (with a quaternion a fake spring runtime can rotate). */
export class FakeBone implements VrmBoneLike {
  name: string;
  visible = true;
  quaternion = { x: 0, y: 0, z: 0, w: 1 };

  constructor(name: string) {
    this.name = name;
  }
}

/** One fake skeleton. */
export class FakeSkeleton implements VrmSkeletonLike {
  bones: FakeBone[];

  constructor(boneNames: string[]) {
    this.bones = boneNames.map((name) => new FakeBone(name));
  }

  boneNames(): string[] {
    return this.bones.map((bone) => bone.name);
  }
}

/** Options for a fake scene node. */
export interface FakeNodeOptions {
  visible?: boolean;
  skinned?: boolean;
  skeleton?: FakeSkeleton | null;
  /** Material(s) of the node (0.12.1: `isMToonMaterial` decides the built-in style). */
  material?: VrmMaterialLike | VrmMaterialLike[] | null;
}

/** One fake scene node (three's `Object3D` / `SkinnedMesh` surface). */
export class FakeNode implements VrmNodeLike {
  name: string;
  visible: boolean;
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  isSkinnedMesh: boolean;
  skeleton: FakeSkeleton | null;
  material?: VrmMaterialLike | VrmMaterialLike[] | null;
  bindMatrix: unknown = { identity: true };
  bindCalls = 0;

  constructor(name: string, options: FakeNodeOptions = {}) {
    this.name = name;
    this.visible = options.visible ?? true;
    this.isSkinnedMesh = options.skinned ?? false;
    this.skeleton = options.skeleton ?? null;
    if (options.material !== undefined) this.material = options.material;
  }

  add(child: VrmNodeLike): void {
    const node = child as FakeNode;
    node.parent = this;
    this.children.push(node);
  }

  remove(child: VrmNodeLike): void {
    const node = child as FakeNode;
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    if (node.parent === this) node.parent = null;
  }

  bind(skeleton: VrmSkeletonLike, bindMatrix?: unknown): void {
    this.skeleton = skeleton as FakeSkeleton;
    if (bindMatrix !== undefined) this.bindMatrix = bindMatrix;
    this.bindCalls += 1;
  }

  /** Depth-first lookup by node name (first match). */
  find(name: string): FakeNode | null {
    if (this.name === name) return this;
    for (const child of this.children) {
      const found = child.find(name);
      if (found) return found;
    }
    return null;
  }

  /** Every node name in the subtree (depth-first). */
  names(): string[] {
    const list: string[] = [this.name];
    for (const child of this.children) list.push(...child.names());
    return list;
  }

  /** Every node in the subtree (depth-first). */
  all(): FakeNode[] {
    const list: FakeNode[] = [this];
    for (const child of this.children) list.push(...child.all());
    return list;
  }
}

/** A fake morph-target mesh node (shape names + influence array, 0.11.0). */
export class FakeMorphMesh extends FakeNode {
  morphTargetDictionary: Record<string, number>;
  morphTargetInfluences: number[];

  constructor(name: string, morphNames: string[]) {
    super(name, { skinned: true });
    this.morphTargetDictionary = {};
    this.morphTargetInfluences = [];
    morphNames.forEach((morph, index) => {
      this.morphTargetDictionary[morph] = index;
      this.morphTargetInfluences.push(0);
    });
  }

  value(name: string): number {
    const index = this.morphTargetDictionary[name];
    return index === undefined ? 0 : (this.morphTargetInfluences[index] ?? 0);
  }
}

/** A fake loaded model spec, keyed by URL in `FakeModelLoader`. */
export interface FakeModelSpec {
  root?: FakeNode;
  vrm?: VrmLike | null;
  /** Throw from the load (a corrupt file / network failure). */
  fail?: Error;
  /** Return an error for a load at `textureCap` (out-of-memory fake, 0.8.0). */
  failAtCap?: (textureCap: number | undefined) => Error | null;
  /** Set when the adapter disposed the model. */
  disposed?: boolean;
}

/** A recording model loader: resolves the specs added by URL. */
export class FakeModelLoader {
  readonly calls: Array<{ url: string; format: VrmModelFormat }> = [];
  readonly loadOptions: Array<{
    url: string;
    format: VrmModelFormat;
    options: VrmModelLoadOptions | undefined;
  }> = [];
  private readonly specs = new Map<string, FakeModelSpec>();

  add(url: string, spec: FakeModelSpec): this {
    this.specs.set(url, spec);
    return this;
  }

  spec(url: string): FakeModelSpec | undefined {
    return this.specs.get(url);
  }

  readonly load: VrmModelLoader = async (url, format, options) => {
    this.calls.push({ url, format });
    this.loadOptions.push({ url, format, options });
    const spec = this.specs.get(url);
    if (!spec) throw new Error(`no fake model registered for ${url}`);
    if (spec.fail) throw spec.fail;
    const capFailure = spec.failAtCap?.(options?.textureCap);
    if (capFailure) throw capFailure;
    if (!spec.root) throw new Error(`fake model for ${url} has no root`);
    const model: LoadedVrmModel = {
      root: spec.root,
      vrm: spec.vrm ?? null,
      dispose: () => {
        spec.disposed = true;
      },
    };
    return model;
  };
}

/** A recording normalized-bone node (three-vrm's normalized humanoid bone). */
export class FakeBoneNode implements VrmBoneNodeLike {
  name: string;
  quaternion = {
    x: 0,
    y: 0,
    z: 0,
    w: 1,
    set: (x: number, y: number, z: number, w: number): void => {
      this.quaternion.x = x;
      this.quaternion.y = y;
      this.quaternion.z = z;
      this.quaternion.w = w;
    },
  };
  /** Optional world position for framing tests (D295). */
  worldPosition?: [number, number, number];
  getWorldPosition?: (target: { x?: number; y?: number; z?: number }) => unknown;
  /** Optional world quaternion for the head-frame gaze (0.15.0). */
  getWorldQuaternion?: (target: {
    x?: number;
    y?: number;
    z?: number;
    w?: number;
  }) => unknown;

  constructor(name: string, worldPosition?: [number, number, number]) {
    this.name = name;
    if (worldPosition) {
      this.worldPosition = [...worldPosition];
      this.getWorldPosition = (target) => {
        target.x = worldPosition[0];
        target.y = worldPosition[1];
        target.z = worldPosition[2];
        return target;
      };
    }
  }
}

/** A fake humanoid returning a bone node only for bone names it was given. */
export class FakeHumanoid implements VrmHumanoidLike {
  private readonly nodes = new Map<string, FakeBoneNode>();

  constructor(boneNames: string[], positions?: Record<string, [number, number, number]>) {
    for (const name of boneNames) {
      this.nodes.set(name, new FakeBoneNode(name, positions?.[name]));
    }
  }

  getNormalizedBoneNode(name: string): VrmBoneNodeLike | null {
    return this.nodes.get(name) ?? null;
  }

  bone(name: string): FakeBoneNode | null {
    return this.nodes.get(name) ?? null;
  }
}

/** One recorded expression weight write. */
export interface ExpressionWrite {
  name: string;
  weight: number;
}

/**
 * A fake expression manager with a fixed expression set and a write log.
 * `getExpression` returns `null` for names not in the set.
 */
export class FakeExpressionManager implements VrmExpressionManagerLike {
  readonly expressions = new Set<string>();
  readonly writes: ExpressionWrite[] = [];
  readonly values = new Map<string, number>();

  constructor(expressionNames: string[] = []) {
    for (const name of expressionNames) this.expressions.add(name);
  }

  getExpression(name: string): unknown {
    return this.expressions.has(name) ? { name } : null;
  }

  setValue(name: string, weight: number): void {
    this.writes.push({ name, weight });
    this.values.set(name, weight);
  }

  /** Current applied weight of an expression (0 when never written). */
  value(name: string): number {
    return this.values.get(name) ?? 0;
  }

  /** Writes with the given expression name. */
  writesFor(name: string): number[] {
    return this.writes.filter((write) => write.name === name).map((write) => write.weight);
  }

  /** Distinct expression names written since creation (or cleared). */
  writtenNames(): string[] {
    return [...new Set(this.writes.map((write) => write.name))];
  }

  clearWrites(): void {
    this.writes.length = 0;
  }
}

/** The 18 standard VRM 1.0 expression presets (Draconia's set). */
export const VRM1_STANDARD_EXPRESSIONS = [
  "neutral",
  "happy",
  "angry",
  "sad",
  "relaxed",
  "surprised",
  "blink",
  "blinkLeft",
  "blinkRight",
  "aa",
  "ih",
  "ou",
  "ee",
  "oh",
  "lookUp",
  "lookDown",
  "lookLeft",
  "lookRight",
];

/** A fake `VRM` with only the surfaces the motion rig touches. */
export function fakeMotionVrm(options: {
  humanoid?: FakeHumanoid | null;
  expressionManager?: FakeExpressionManager | null;
}): VrmLike {
  return {
    humanoid: options.humanoid ?? null,
    expressionManager: options.expressionManager ?? null,
  };
}

/**
 * A fake three-vrm spring bone manager (0.13.0): records every `update(delta)`
 * and counts `reset()` / `setInitState()` calls. An optional `onUpdate` hook
 * lets a test rotate a simulated bone during `update`.
 */
export class FakeSpringBoneManager implements VrmSpringBoneManagerLike {
  readonly updates: number[] = [];
  resets = 0;
  initStates = 0;
  onUpdate: ((deltaSeconds: number) => void) | null = null;
  resetError: Error | null = null;

  update(deltaSeconds: number): void {
    this.updates.push(deltaSeconds);
    this.onUpdate?.(deltaSeconds);
  }

  reset(): void {
    this.resets += 1;
    if (this.resetError) throw this.resetError;
  }

  setInitState(): void {
    this.initStates += 1;
  }
}

/**
 * A fake `VRM` whose `update(delta)` forwards to a fake spring bone manager
 * (matching three-vrm's `VRM.update` calling `springBoneManager.update`).
 */
export function fakeSpringVrm(options: {
  manager: FakeSpringBoneManager;
  root?: FakeNode;
  humanoid?: FakeHumanoid | null;
  expressionManager?: FakeExpressionManager | null;
  springBoneManager?: FakeSpringBoneManager | null;
}): VrmLike {
  const manager = options.springBoneManager === undefined
    ? options.manager
    : options.springBoneManager;
  return {
    scene: options.root,
    humanoid: options.humanoid ?? null,
    expressionManager: options.expressionManager ?? null,
    ...(manager ? { springBoneManager: manager } : {}),
    update: (deltaSeconds: number) => {
      manager?.update(deltaSeconds);
    },
  };
}

/** A recording viewport (no GL). */
export class FakeViewport implements VrmViewport {
  readonly renders: Array<{ root: VrmNodeLike | null; dtSeconds: number }> = [];
  readonly renderHeads: Array<VrmBoneNodeLike | null | undefined> = [];
  readonly renderSettings: ResolvedRenderSettings[] = [];
  readonly viewRequests: Array<{ view: VrmViewRequest; durationMs?: number }> = [];
  graphicsErrorHandler: ((error: unknown) => void) | null = null;
  /** When set, the next render throws this error once (out-of-memory fake). */
  failNextRender: Error | null = null;
  /** Optional camera world position reported for the gaze look-at (0.15.0). */
  cameraPosition: [number, number, number] | null = null;
  disposed = false;

  render(root: VrmNodeLike | null, dtSeconds: number, headBone?: VrmBoneNodeLike | null): void {
    if (this.failNextRender) {
      const error = this.failNextRender;
      this.failNextRender = null;
      throw error;
    }
    this.renders.push({ root, dtSeconds });
    this.renderHeads.push(headBone);
  }

  setRender(settings: ResolvedRenderSettings): void {
    this.renderSettings.push(settings);
  }

  setView(view: VrmViewRequest, options?: { durationMs?: number }): void {
    this.viewRequests.push({ view, ...(options?.durationMs !== undefined ? { durationMs: options.durationMs } : {}) });
  }

  onGraphicsMemoryError(handler: (error: unknown) => void): void {
    this.graphicsErrorHandler = handler;
  }

  triggerGraphicsMemoryError(error: unknown): void {
    this.graphicsErrorHandler?.(error);
  }

  getCameraWorldPosition(): readonly [number, number, number] | null {
    return this.cameraPosition ? [...this.cameraPosition] : null;
  }

  dispose(): void {
    this.disposed = true;
  }
}

/** A viewport factory that hands back one recording viewport. */
export function fakeViewportFactory(): { viewport: FakeViewport; factory: VrmViewportFactory } {
  const viewport = new FakeViewport();
  return { viewport, factory: () => viewport };
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/** A resolved look document (the engine's `avatarManifestDTO` shape). */
export function resolvedLook(options: {
  id: string;
  variant?: string;
  manifest?: unknown;
  assets?: Array<Record<string, unknown>>;
  name?: string;
}): Record<string, unknown> {
  return {
    library_item_id: options.id,
    name: options.name ?? options.id,
    variant: options.variant ?? "vrm",
    manifest: options.manifest ?? {},
    provenance: {},
    assets: options.assets ?? [
      { id: `${options.id}-model`, kind: "model", mime: "model/gltf-binary", url: `/api/avatar/assets/${options.id}-model` },
    ],
  };
}

/** A model asset entry. */
export function modelAsset(id: string, url: string, options: { garment?: boolean } = {}): Record<string, unknown> {
  return {
    id,
    kind: "model",
    mime: "model/gltf-binary",
    url,
    ...(options.garment ? { flags: { garment: true } } : {}),
  };
}

/** The armature signature shared by the form B fixtures. */
export const ARMATURE = { bones: ["Hips", "Spine", "Head"], height_m: 1.6, scale: 1.0 };

/** A form R/S appearance document. */
export function lookDocument(options: {
  appearanceId?: string;
  stance?: string;
  look: Record<string, unknown>;
  state?: string | null;
}): Record<string, unknown> {
  return {
    appearance_id: options.appearanceId ?? "appearance-1",
    set_id: "soulbits.test",
    outfit_id: "default",
    stance: options.stance ?? "",
    nsfw: false,
    disabled: false,
    look: options.look,
    body: null,
    garments: [],
    garments_off: [],
    state: options.state ?? null,
  };
}

/** A form B appearance document. */
export function bodyDocument(options: {
  appearanceId?: string;
  body: Record<string, unknown>;
  garments: Array<Record<string, unknown>>;
  garmentsOff?: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    appearance_id: options.appearanceId ?? "appearance-1",
    set_id: "soulbits.test",
    outfit_id: "clothed",
    stance: "",
    nsfw: false,
    disabled: false,
    look: null,
    body: options.body,
    garments: options.garments,
    garments_off: options.garmentsOff ?? [],
    state: null,
  };
}

/** A form B body look whose manifest carries the armature signature. */
export function bodyLook(options: {
  id?: string;
  url?: string;
  manifest?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  const id = options.id ?? "body-1";
  const url = options.url ?? `/api/avatar/assets/${id}-model`;
  return resolvedLook({
    id,
    manifest: options.manifest ?? { armature: ARMATURE },
    assets: [modelAsset(`${id}-model`, url)],
  });
}

/** A garment look whose manifest carries the armature signature and `hides`. */
export function garmentLook(options: {
  id: string;
  url?: string;
  manifest?: Record<string, unknown>;
}): Record<string, unknown> {
  const url = options.url ?? `/api/avatar/assets/${options.id}-model`;
  return resolvedLook({
    id: options.id,
    manifest: options.manifest ?? { armature: ARMATURE, attach: "skinned" },
    assets: [modelAsset(`${options.id}-model`, url, { garment: true })],
  });
}
