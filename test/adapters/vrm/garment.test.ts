import { describe, expect, it } from "vitest";

import {
  ARMATURE_HEIGHT_TOLERANCE_M,
  ARMATURE_SCALE_TOLERANCE,
  applyHides,
  applyOutfitState,
  attachGarment,
  compareArmatures,
  detachGarment,
  findSkeleton,
} from "../../../src/adapters/vrm/garment.js";
import { ARMATURE, FakeNode, FakeSkeleton } from "./fakes.js";

describe("compareArmatures", () => {
  it("accepts an identical signature and a garment with fewer bones", () => {
    expect(compareArmatures(ARMATURE, ARMATURE)).toEqual({ compatible: true, reasons: [] });
    expect(
      compareArmatures(ARMATURE, { bones: ["Hips", "Spine"], height_m: 1.6, scale: 1.0 }),
    ).toEqual({ compatible: true, reasons: [] });
  });

  it("reports bones missing on the body", () => {
    const result = compareArmatures(ARMATURE, {
      bones: ["Hips", "Spine", "Tail"],
      height_m: 1.6,
      scale: 1.0,
    });
    expect(result.compatible).toBe(false);
    expect(result.reasons.join(" ")).toContain("Tail");
  });

  it("reports height and scale outside tolerance", () => {
    const height = compareArmatures(ARMATURE, {
      bones: ARMATURE.bones,
      height_m: ARMATURE.height_m + ARMATURE_HEIGHT_TOLERANCE_M + 0.01,
      scale: 1.0,
    });
    expect(height.compatible).toBe(false);
    expect(height.reasons.join(" ")).toContain("height");

    const scale = compareArmatures(ARMATURE, {
      bones: ARMATURE.bones,
      height_m: ARMATURE.height_m,
      scale: 1.0 + ARMATURE_SCALE_TOLERANCE + 0.01,
    });
    expect(scale.compatible).toBe(false);
    expect(scale.reasons.join(" ")).toContain("scale");

    // Within tolerance is compatible.
    const near = compareArmatures(ARMATURE, {
      bones: ARMATURE.bones,
      height_m: ARMATURE.height_m + ARMATURE_HEIGHT_TOLERANCE_M,
      scale: 1.0 + ARMATURE_SCALE_TOLERANCE,
    });
    expect(near.compatible).toBe(true);
  });

  it("skips a check when a side does not declare the value", () => {
    expect(compareArmatures({ bones: ARMATURE.bones }, { bones: ARMATURE.bones, height_m: 2 })).toEqual(
      { compatible: true, reasons: [] },
    );
  });
});

describe("applyOutfitState", () => {
  it("shows and hides the named nodes and reports missing names", () => {
    const root = new FakeNode("Root");
    const body = new FakeNode("Body");
    const alt = new FakeNode("BodyAlt");
    root.add(body);
    root.add(alt);
    alt.visible = false;

    const result = applyOutfitState(root, {
      show: ["Body", "Ghost"],
      hide: ["BodyAlt"],
    });
    expect(body.visible).toBe(true);
    expect(alt.visible).toBe(false);
    expect(result.missing).toEqual(["Ghost"]);
    expect(result.matched).toEqual(["Body", "BodyAlt"]);
  });

  it("hide wins when a node is in both lists and unnamed nodes keep their visibility", () => {
    const root = new FakeNode("Root");
    const both = new FakeNode("Both");
    const other = new FakeNode("Other", { visible: false });
    root.add(both);
    root.add(other);
    applyOutfitState(root, { show: ["Both"], hide: ["Both"] });
    expect(both.visible).toBe(false);
    expect(other.visible).toBe(false);
  });
});

describe("applyHides", () => {
  it("hides a named node wherever it sits and shows unnamed nodes", () => {
    const bodyRoot = new FakeNode("BodyRoot");
    const cover = new FakeNode("body_cover_top", { visible: true });
    const skin = new FakeNode("body_skin", { visible: false });
    bodyRoot.add(cover);
    bodyRoot.add(skin);
    const garmentRoot = new FakeNode("GarmentRoot");
    const braCover = new FakeNode("bra_cover_top");
    garmentRoot.add(braCover);
    bodyRoot.add(garmentRoot);

    const result = applyHides([bodyRoot], ["body_cover_top", "bra_cover_top", "missing_node"]);
    expect(cover.visible).toBe(false);
    expect(braCover.visible).toBe(false);
    // A node no worn garment names is shown.
    expect(skin.visible).toBe(true);
    expect(result.hidden).toEqual(["body_cover_top", "bra_cover_top"]);
    expect(result.missing).toEqual(["missing_node"]);
  });

  it("shows everything again when no garment names a node", () => {
    const root = new FakeNode("Root");
    const cover = new FakeNode("body_cover_top");
    root.add(cover);
    applyHides([root], ["body_cover_top"]);
    expect(cover.visible).toBe(false);
    applyHides([root], []);
    expect(cover.visible).toBe(true);
  });
});

describe("attachGarment", () => {
  it("re-binds skinned meshes to the body's bones in the garment's joint order", () => {
    const bodyRoot = new FakeNode("BodyRoot");
    const bodySkeleton = new FakeSkeleton(["Hips", "Spine", "Head"]);
    const bodyMesh = new FakeNode("Body", { skinned: true, skeleton: bodySkeleton });
    bodyRoot.add(bodyMesh);

    const garmentRoot = new FakeNode("GarmentRoot");
    const garmentSkeleton = new FakeSkeleton(["Spine", "Hips", "Tail"]);
    const garmentMesh = new FakeNode("Top", { skinned: true, skeleton: garmentSkeleton });
    garmentRoot.add(garmentMesh);

    const result = attachGarment(bodyRoot, garmentRoot, bodySkeleton);
    expect(result.attached).toBe(true);
    expect(result.skinnedMeshes).toBe(1);
    expect(result.rebound).toBe(1);
    expect(result.missingBones).toBe(1);
    // Joint order is preserved; the bones are the body's instances.
    expect(garmentSkeleton.boneNames()).toEqual(["Spine", "Hips", "Tail"]);
    expect(garmentSkeleton.bones[0]).toBe(bodySkeleton.bones[1]);
    expect(garmentSkeleton.bones[1]).toBe(bodySkeleton.bones[0]);
    expect(garmentMesh.bindCalls).toBe(1);
    expect(garmentRoot.parent).toBe(bodyRoot);
    expect(bodyRoot.children).toContain(garmentRoot);
  });

  it("attaches without a body skeleton and finds the body skeleton", () => {
    const bodyRoot = new FakeNode("BodyRoot");
    const bodySkeleton = new FakeSkeleton(["Hips"]);
    bodyRoot.add(new FakeNode("Body", { skinned: true, skeleton: bodySkeleton }));
    expect(findSkeleton(bodyRoot)).toBe(bodySkeleton);

    const garmentRoot = new FakeNode("GarmentRoot");
    const mesh = new FakeNode("Top", { skinned: true, skeleton: new FakeSkeleton(["Hips"]) });
    garmentRoot.add(mesh);
    const result = attachGarment(bodyRoot, garmentRoot, null);
    expect(result.attached).toBe(true);
    expect(result.rebound).toBe(0);
    expect(mesh.bindCalls).toBe(0);
    expect(bodyRoot.children).toContain(garmentRoot);
  });

  it("finds the skeleton that owns a named bone across all body skeletons (0.13.0)", () => {
    const bodyRoot = new FakeNode("BodyRoot");
    const first = new FakeSkeleton(["Hips", "Spine"]);
    const second = new FakeSkeleton(["Hair1", "Hair2"]);
    bodyRoot.add(new FakeNode("Body", { skinned: true, skeleton: first }));
    bodyRoot.add(new FakeNode("Hair", { skinned: true, skeleton: second }));
    expect(findSkeleton(bodyRoot, "Hips")).toBe(first);
    expect(findSkeleton(bodyRoot, "Hair1")).toBe(second);
    expect(findSkeleton(bodyRoot, "Tail")).toBeNull();
  });

  it("binds garment bones to the right body skeleton when the body has two (0.13.0)", () => {
    const bodyRoot = new FakeNode("BodyRoot");
    const first = new FakeSkeleton(["Hips", "Spine"]);
    const second = new FakeSkeleton(["Hair1", "Hair2"]);
    bodyRoot.add(new FakeNode("Body", { skinned: true, skeleton: first }));
    bodyRoot.add(new FakeNode("Hair", { skinned: true, skeleton: second }));

    const garmentRoot = new FakeNode("GarmentRoot");
    const garmentSkeleton = new FakeSkeleton(["Hips", "Hair1", "Tail"]);
    const garmentMesh = new FakeNode("Top", { skinned: true, skeleton: garmentSkeleton });
    garmentRoot.add(garmentMesh);
    const ownTail = garmentSkeleton.bones[2]!;
    const ownHair = garmentSkeleton.bones[1]!;

    const result = attachGarment(bodyRoot, garmentRoot, [first, second]);
    expect(result.rebound).toBe(1);
    expect(result.missingBones).toBe(1);
    expect(garmentSkeleton.bones[0]).toBe(first.bones[0]);
    expect(garmentSkeleton.bones[1]).toBe(second.bones[0]);
    expect(garmentSkeleton.bones[1]).not.toBe(ownHair);
    expect(garmentSkeleton.bones[2]).toBe(ownTail);
    expect(garmentMesh.bindCalls).toBe(1);
  });

  it("detaches a garment root from the body root", () => {
    const bodyRoot = new FakeNode("BodyRoot");
    const garmentRoot = new FakeNode("GarmentRoot");
    attachGarment(bodyRoot, garmentRoot, null);
    expect(bodyRoot.children).toContain(garmentRoot);
    expect(detachGarment(bodyRoot, garmentRoot)).toBe(true);
    expect(bodyRoot.children).not.toContain(garmentRoot);
    expect(garmentRoot.parent).toBeNull();
  });
});
