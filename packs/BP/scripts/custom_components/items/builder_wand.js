import { BlockPermutation, system, world } from "@minecraft/server";
import { BUILDER_WAND_PERSONAL_LIMIT_PROPERTY } from "../../commands/toggle_preview.js";
import {
  BUILD_MODES,
  PLACEMENT_STYLES,
  RANDOM_SOURCES,
  getBuildBlockType,
  getBuildMode,
  getLineLength,
  getPlacementStyle,
  getRandomRotation,
  getRandomSource,
  getReplacementBlockType,
  getReplacementRandom,
  getWallSize,
  readableTypeName
} from "../../commands/wand_modes.js";

const COOLDOWN_GROUP = "builder_wand";
const DEFAULT_MAX_PLACEMENTS = 64;
const HARD_MAX_PLACEMENTS = 512;
const USE_COOLDOWN_TICKS = 6;
const WAND_COMPONENT_ID = "builder_wands:builder_wand";
const OUTLINE_ENTITY_ID = "builder_wands:builder_wand_outline";
const PREVIEW_PROPERTY = "builder_wands:preview_enabled";
const PREVIEW_MODE_PROPERTY = "builder_wands:preview_mode";
const PREVIEW_MODE_FULL = "full";
const PREVIEW_MODE_SMART = "smart";
const OUTLINE_UPDATE_TICKS = 10;
const BLOCKLIST_TAG = "builder_wands:builder_wand_blocked";
const PROTECTED_BLOCK_TAGS = [
  BLOCKLIST_TAG,
  "travel_backpack:backpack",
  "bedrock_awakening:script_no_break"
];
const DIMENSION_IDS = ["overworld", "nether", "the_end"];
const DEFAULT_ENTITY_WIDTH = 0.6;
const DEFAULT_ENTITY_HEIGHT = 1.8;
const COLLISION_EPSILON = 0.0001;
const AREA_START_PROPERTY = "builder_wands:area_start";
const AREA_END_PROPERTY = "builder_wands:area_end";
const MAX_AREA_SCAN_VOLUME = 262144;
const IGNORED_COLLISION_ENTITY_TYPES = new Set([
  "minecraft:item",
  "minecraft:arrow"
]);
const BUILD_MODE_LABELS = Object.freeze({
  [BUILD_MODES.SURFACE]: "Surface",
  [BUILD_MODES.LINE]: "Line",
  [BUILD_MODES.WALL]: "Wall",
  [BUILD_MODES.AREA]: "Area",
  [BUILD_MODES.FILL]: "Fill",
  [BUILD_MODES.REPLACE]: "Replace"
});

const NEVER_COPY_BLOCKS = new Set([
  "minecraft:bee_nest",
  "minecraft:beehive"
]);

const FACE_NORMALS = {
  up: { x: 0, y: 1, z: 0 },
  down: { x: 0, y: -1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  east: { x: 1, y: 0, z: 0 },
  west: { x: -1, y: 0, z: 0 }
};

const handledTickByPlayerId = new Map();
const activeOutlinesByPlayerId = new Map();

const OUTLINE_EDGE_PROPERTIES = [
  "builder_wands:edge_x_y0_z0",
  "builder_wands:edge_x_y0_z1",
  "builder_wands:edge_x_y1_z0",
  "builder_wands:edge_x_y1_z1",
  "builder_wands:edge_y_x0_z0",
  "builder_wands:edge_y_x0_z1",
  "builder_wands:edge_y_x1_z0",
  "builder_wands:edge_y_x1_z1",
  "builder_wands:edge_z_x0_y0",
  "builder_wands:edge_z_x0_y1",
  "builder_wands:edge_z_x1_y0",
  "builder_wands:edge_z_x1_y1"
];

const OUTLINE_EDGE_DEFS = [
  { property: "builder_wands:edge_x_y0_z0", axis: "x", ySide: 0, zSide: 1 },
  { property: "builder_wands:edge_x_y0_z1", axis: "x", ySide: 0, zSide: 0 },
  { property: "builder_wands:edge_x_y1_z0", axis: "x", ySide: 1, zSide: 1 },
  { property: "builder_wands:edge_x_y1_z1", axis: "x", ySide: 1, zSide: 0 },
  { property: "builder_wands:edge_y_x0_z0", axis: "y", xSide: 0, zSide: 1 },
  { property: "builder_wands:edge_y_x0_z1", axis: "y", xSide: 0, zSide: 0 },
  { property: "builder_wands:edge_y_x1_z0", axis: "y", xSide: 1, zSide: 1 },
  { property: "builder_wands:edge_y_x1_z1", axis: "y", xSide: 1, zSide: 0 },
  { property: "builder_wands:edge_z_x0_y0", axis: "z", xSide: 0, ySide: 0 },
  { property: "builder_wands:edge_z_x0_y1", axis: "z", xSide: 0, ySide: 1 },
  { property: "builder_wands:edge_z_x1_y0", axis: "z", xSide: 1, ySide: 0 },
  { property: "builder_wands:edge_z_x1_y1", axis: "z", xSide: 1, ySide: 1 }
];

/**
 * Reads a block defensively, since unloaded chunks and world-height limits can
 * throw from dimension.getBlock.
 *
 * @param {import("@minecraft/server").Dimension} dimension Dimension to read from.
 * @param {{x: number, y: number, z: number}} location Block location.
 * @returns {import("@minecraft/server").Block|undefined} The block, when accessible.
 */
function safeBlockAt(dimension, location) {
  try {
    return dimension.getBlock(location);
  } catch {
    return undefined;
  }
}

/**
 * Checks whether an entity-like object can still be used by the script.
 *
 * @param {unknown} target Entity-like object.
 * @returns {boolean} True when the object is still valid.
 */
function isLiveObject(target) {
  try {
    return typeof target?.isValid === "function" ? target.isValid() : !!target?.isValid;
  } catch {
    return false;
  }
}

/**
 * @param {import("@minecraft/server").Player} player Player using the wand.
 * @returns {boolean} Whether inventory costs should be skipped.
 */
function isCreativePlayer(player) {
  try {
    return String(player.getGameMode?.() ?? "").toLowerCase() === "creative";
  } catch {
    return false;
  }
}

/**
 * Gets the player's inventory container while tolerating component failures.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {import("@minecraft/server").Container|undefined} Inventory container.
 */
function getInventory(player) {
  try {
    return player.getComponent("minecraft:inventory")?.container;
  } catch {
    return undefined;
  }
}

/**
 * Gets the currently selected item stack.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {import("@minecraft/server").ItemStack|undefined} Held item.
 */
function getHeldItem(player) {
  const inventory = getInventory(player);
  if (!inventory) return undefined;

  try {
    return inventory.getItem(player.selectedSlotIndex ?? 0);
  } catch {
    return undefined;
  }
}

/**
 * Counts every stack matching a type id in a container.
 *
 * @param {import("@minecraft/server").Container|undefined} container Inventory container.
 * @param {string} typeId Item type to count.
 * @returns {number} Total matching item amount.
 */
function countItems(container, typeId) {
  if (!container) return 0;

  let total = 0;
  for (let slot = 0; slot < container.size; slot++) {
    const stack = container.getItem(slot);
    if (stack?.typeId === typeId) total += stack.amount;
  }

  return total;
}

/**
 * Removes one matching item from the first compatible stack.
 *
 * @param {import("@minecraft/server").Container|undefined} container Inventory container.
 * @param {string} typeId Item type to remove.
 * @returns {boolean} True when one item was consumed.
 */
function takeOneItem(container, typeId) {
  if (!container) return false;

  for (let slot = 0; slot < container.size; slot++) {
    const stack = container.getItem(slot);
    if (stack?.typeId !== typeId) continue;

    if (stack.amount <= 1) {
      container.setItem(slot, undefined);
    } else {
      stack.amount -= 1;
      container.setItem(slot, stack);
    }

    return true;
  }

  return false;
}

/**
 * Gets the inventory slots eligible for random block placement.
 *
 * @param {import("@minecraft/server").Container|undefined} container Inventory container.
 * @param {string} source Configured inventory region.
 * @returns {number[]} Eligible slot indexes.
 */
function randomSourceSlots(container, source) {
  if (!container) return [];

  const slots = [];
  const first = source === RANDOM_SOURCES.INVENTORY ? 9 : 0;
  const last = source === RANDOM_SOURCES.HOTBAR ? Math.min(9, container.size) : container.size;
  for (let slot = first; slot < last; slot++) slots.push(slot);
  return slots;
}

/**
 * Creates a mutable pool of block items that can be assigned to placements.
 * Counts are reserved while the plan is built so survival mode never plans
 * more blocks than it can consume.
 *
 * @param {import("@minecraft/server").Container|undefined} container Inventory container.
 * @param {string} source Configured inventory region.
 * @param {boolean} creative Whether inventory consumption is skipped.
 * @returns {{slots: number[], materials: {typeId: string, permutation: import("@minecraft/server").BlockPermutation, remaining: number}[], total: number}} Random material pool.
 */
function createRandomMaterialPool(container, source, creative, excludedTypeId) {
  const slots = randomSourceSlots(container, source);
  const byType = new Map();

  for (const slot of slots) {
    const stack = container?.getItem(slot);
    if (stack?.typeId === excludedTypeId) continue;
    if (!stack || byType.has(stack.typeId)) {
      if (stack && byType.has(stack.typeId)) byType.get(stack.typeId).remaining += stack.amount;
      continue;
    }

    try {
      byType.set(stack.typeId, {
        typeId: stack.typeId,
        permutation: BlockPermutation.resolve(stack.typeId),
        remaining: stack.amount
      });
    } catch {}
  }

  const materials = [...byType.values()];
  return {
    slots,
    materials,
    total: creative ? Number.POSITIVE_INFINITY : materials.reduce((sum, entry) => sum + entry.remaining, 0)
  };
}

/**
 * Reserves one random block material for a planned placement.
 *
 * @param {{materials: {typeId: string, permutation: import("@minecraft/server").BlockPermutation, remaining: number}[]}} pool Random material pool.
 * @param {boolean} creative Whether finite counts can be ignored.
 * @returns {{typeId: string, permutation: import("@minecraft/server").BlockPermutation}|undefined} Selected material.
 */
function reserveRandomMaterial(pool, creative) {
  const available = pool.materials.filter((entry) => creative || entry.remaining > 0);
  if (available.length === 0) return undefined;

  const selected = available[Math.floor(Math.random() * available.length)];
  if (!creative) selected.remaining--;
  return selected;
}

/**
 * Removes one item from the allowed random-source slots only.
 *
 * @param {import("@minecraft/server").Container|undefined} container Inventory container.
 * @param {string} typeId Item type to remove.
 * @param {number[]} slots Allowed slots.
 * @returns {boolean} True when one item was consumed.
 */
function takeOneItemFromSlots(container, typeId, slots) {
  if (!container) return false;

  for (const slot of slots) {
    const stack = container.getItem(slot);
    if (stack?.typeId !== typeId) continue;

    if (stack.amount <= 1) container.setItem(slot, undefined);
    else {
      stack.amount--;
      container.setItem(slot, stack);
    }
    return true;
  }

  return false;
}

/**
 * Returns an item to the player's inventory and drops only an overflow stack.
 *
 * @param {import("@minecraft/server").Player} player Receiving player.
 * @param {import("@minecraft/server").Container|undefined} container Inventory container.
 * @param {import("@minecraft/server").ItemStack|undefined} itemStack Item to return.
 */
function giveItemToPlayer(player, container, itemStack) {
  if (!container || !itemStack) return;

  try {
    const overflow = container.addItem(itemStack);
    if (overflow) player.dimension.spawnItem(overflow, player.location);
  } catch {
    try {
      player.dimension.spawnItem(itemStack, player.location);
    } catch {}
  }
}

/**
 * Detects entities anchored inside a source block cell. Machine add-ons often
 * keep their inventory or state in an inanimate helper entity, so no entity
 * families are excluded here. Only this add-on's own preview entity is ignored.
 *
 * Query failures are treated as occupied so the wand never copies a block that
 * it could not verify safely.
 *
 * @param {import("@minecraft/server").Block} block Source block to inspect.
 * @param {Map<string, boolean>|undefined} cache Per-plan occupancy cache.
 * @returns {boolean} Whether the block cell contains a real entity.
 */
function blockContainsEntity(block, cache) {
  const key = blockKey(block.location);
  if (cache?.has(key)) return cache.get(key);

  let containsEntity = true;
  try {
    containsEntity = block.dimension
      .getEntitiesAtBlockLocation(block.location)
      .some((entity) => {
        if (!isLiveObject(entity)) return false;

        try {
          return entity.typeId !== OUTLINE_ENTITY_ID &&
            !IGNORED_COLLISION_ENTITY_TYPES.has(entity.typeId);
        } catch {
          return true;
        }
      });
  } catch {}

  cache?.set(key, containsEntity);
  return containsEntity;
}

/**
 * Decides whether a source block can be copied and whether a target block can
 * be overwritten by the wand.
 *
 * @param {import("@minecraft/server").Block|undefined} block Block to inspect.
 * @param {"source"|"target"} mode Validation mode.
 * @param {Map<string, boolean>|undefined} sourceEntityCache Per-plan source occupancy cache.
 * @returns {boolean} Whether the block passes the requested validation.
 */
function isUsableBlock(block, mode, sourceEntityCache) {
  if (!block) return false;

  const isAir = block.isAir !== undefined
    ? block.isAir
    : block.typeId === "minecraft:air" ||
      block.typeId === "minecraft:cave_air" ||
      block.typeId === "minecraft:void_air";
  const isFluid = block.typeId === "minecraft:water" || block.typeId === "minecraft:lava";

  if (mode === "target") return isAir || isFluid;
  if (isAir || isFluid) return false;
  if (blockContainsEntity(block, sourceEntityCache)) return false;
  if (NEVER_COPY_BLOCKS.has(block.typeId) || block.typeId?.includes("shulker")) return false;

  try {
    if (PROTECTED_BLOCK_TAGS.some((tag) => block.hasTag?.(tag))) return false;
  } catch {}

  try {
    if (PROTECTED_BLOCK_TAGS.some((tag) => block.permutation?.hasTag?.(tag))) return false;
  } catch {}

  return true;
}

/**
 * Checks whether Replace mode may safely overwrite a block. Containers, signs,
 * protected blocks, fluids, and blocks backed by helper entities are excluded.
 *
 * @param {import("@minecraft/server").Block|undefined} block Block to inspect.
 * @param {Map<string, boolean>|undefined} sourceEntityCache Per-plan occupancy cache.
 * @returns {boolean} Whether the block may be replaced.
 */
function isReplaceableBlock(block, sourceEntityCache) {
  if (!block || block.isAir) return false;
  if (block.typeId === "minecraft:water" || block.typeId === "minecraft:lava") return false;
  if (blockContainsEntity(block, sourceEntityCache)) return false;
  if (NEVER_COPY_BLOCKS.has(block.typeId) || block.typeId?.includes("shulker")) return false;

  try {
    if (block.getComponent?.("minecraft:inventory") || block.getComponent?.("minecraft:sign")) return false;
  } catch {
    return false;
  }

  try {
    if (PROTECTED_BLOCK_TAGS.some((tag) => block.hasTag?.(tag))) return false;
  } catch {}

  try {
    if (PROTECTED_BLOCK_TAGS.some((tag) => block.permutation?.hasTag?.(tag))) return false;
  } catch {}

  return true;
}

/**
 * Sends short player feedback without relying on one Bedrock API generation.
 *
 * @param {import("@minecraft/server").Player} player Target player.
 * @param {string} text Message to show.
 */
function showHint(player, text) {
  try {
    player.onScreenDisplay?.setActionBar?.(text);
    return;
  } catch {}

  try {
    player.setActionBar?.(text);
  } catch {}
}

/**
 * @param {import("@minecraft/server").Player} player Target player.
 * @param {string} soundId Bedrock sound id.
 * @param {number} [pitch=1] Playback pitch.
 */
function playUseSound(player, soundId, pitch = 1) {
  try {
    player.playSound(soundId, { volume: 0.7, pitch });
  } catch {}
}

/**
 * Damages the currently held wand once after a successful activation.
 *
 * @param {import("@minecraft/server").Player} player Player holding the wand.
 * @returns {boolean} True when the wand broke.
 */
function damageHeldWand(player) {
  if (isCreativePlayer(player)) return false;

  const inventory = getInventory(player);
  if (!inventory) return false;

  const slot = player.selectedSlotIndex ?? 0;
  const itemStack = inventory.getItem(slot);
  const durability = itemStack?.getComponent?.("minecraft:durability");
  if (!durability) return false;

  const nextDamage = durability.damage + 1;
  if (nextDamage >= durability.maxDurability) {
    inventory.setItem(slot, undefined);
    clearPlayerOutline(player.id);
    playUseSound(player, "random.break", 1);
    return true;
  }

  durability.damage = nextDamage;
  inventory.setItem(slot, itemStack);
  return false;
}

/**
 * Reads item-component v2 parameters from JSON and normalizes them into safe
 * runtime settings.
 *
 * @param {{max_placements?: unknown, maxPlacements?: unknown}|undefined} params Component params.
 * @returns {{maxPlacements: number}} Normalized wand settings.
 */
function readWandSettings(params) {
  const rawMaxPlacements = params?.max_placements ?? params?.maxPlacements;
  const maxPlacements = Math.floor(Number(rawMaxPlacements ?? DEFAULT_MAX_PLACEMENTS));

  return {
    maxPlacements: Number.isFinite(maxPlacements)
      ? Math.min(HARD_MAX_PLACEMENTS, Math.max(1, maxPlacements))
      : DEFAULT_MAX_PLACEMENTS
  };
}

/**
 * Applies the player's optional personal placement limit. Invalid or missing
 * values intentionally fall back to the limit configured on the wand tier.
 *
 * @param {import("@minecraft/server").Player} player Player using the wand.
 * @param {{maxPlacements: number}} settings Wand-tier settings.
 * @returns {{maxPlacements: number}} Effective settings for this player.
 */
function applyPersonalPlacementLimit(player, settings) {
  let personalLimit;
  try {
    personalLimit = player.getDynamicProperty(BUILDER_WAND_PERSONAL_LIMIT_PROPERTY);
  } catch {
    return settings;
  }

  if (!Number.isInteger(personalLimit) || personalLimit < 1 || personalLimit > HARD_MAX_PLACEMENTS) {
    return settings;
  }

  return { ...settings, maxPlacements: personalLimit };
}

/**
 * Gets the builder wand component from an item stack, if present.
 *
 * @param {import("@minecraft/server").ItemStack|undefined} itemStack Held item.
 * @returns {import("@minecraft/server").ItemCustomComponentInstance|undefined} Builder wand component.
 */
function getWandComponent(itemStack) {
  try {
    return itemStack?.getComponent?.(WAND_COMPONENT_ID);
  } catch {
    return undefined;
  }
}

/**
 * Reads the configured placement limit from the wand item currently in hand.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {{maxPlacements: number}|undefined} Wand settings, if holding a wand.
 */
function readHeldWandSettings(player) {
  const itemStack = getHeldItem(player);
  const component = getWandComponent(itemStack);
  if (!component) return undefined;

  return applyPersonalPlacementLimit(
    player,
    readWandSettings(component.customComponentParameters?.params)
  );
}

/**
 * Prevents the wand from placing blocks in cells occupied by entities.
 *
 * @param {import("@minecraft/server").Player} player Player using the wand.
 * @param {{targetBlock: import("@minecraft/server").Block}[]} plan Planned placements.
 * @returns {boolean} True when an entity blocks the planned area.
 */
function hasBlockedCell(player, plan) {
  if (!plan.length) return false;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const { targetBlock } of plan) {
    const { x, y, z } = targetBlock.location;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }

  let nearby = [];
  try {
    nearby = player.dimension.getEntities({
      location: { x: minX - 1, y: minY - 2, z: minZ - 1 },
      volume: {
        x: maxX - minX + 3,
        y: maxY - minY + 4,
        z: maxZ - minZ + 3
      },
      excludeFamilies: ["inanimate"]
    });
  } catch {
    return false;
  }

  for (const entity of nearby) {
    if (!isLiveObject(entity)) continue;

    try {
      if (IGNORED_COLLISION_ENTITY_TYPES.has(entity.typeId)) continue;
    } catch {}

    try {
      const families = entity.getComponent("minecraft:type_family");
      if (families?.hasTypeFamily?.("inanimate")) continue;
    } catch {}

    const location = entity.location;
    if (!location) continue;

    let width = DEFAULT_ENTITY_WIDTH;
    let height = DEFAULT_ENTITY_HEIGHT;
    try {
      const collision = entity.getComponent("minecraft:collision_box");
      if (Number.isFinite(collision?.width)) width = Math.max(0, collision.width);
      if (Number.isFinite(collision?.height)) height = Math.max(0, collision.height);
    } catch {}

    const half = width / 2;
    const entityBox = {
      minX: location.x - half,
      maxX: location.x + half,
      minY: location.y,
      maxY: location.y + height,
      minZ: location.z - half,
      maxZ: location.z + half
    };

    for (const { targetBlock } of plan) {
      const { x, y, z } = targetBlock.location;
      const touchesBlock =
        entityBox.maxX > x + COLLISION_EPSILON &&
        entityBox.minX < x + 1 - COLLISION_EPSILON &&
        entityBox.maxY > y + COLLISION_EPSILON &&
        entityBox.minY < y + 1 - COLLISION_EPSILON &&
        entityBox.maxZ > z + COLLISION_EPSILON &&
        entityBox.minZ < z + 1 - COLLISION_EPSILON;

      if (touchesBlock) return true;
    }
  }

  return false;
}

/**
 * Chooses the two axes that lie flat on the clicked block face.
 *
 * @param {{x: number, y: number, z: number}} normal Clicked face normal.
 * @returns {[{x: number, y: number, z: number}, {x: number, y: number, z: number}]} Plane axes.
 */
function planeAxesFor(normal) {
  if (normal.y !== 0) {
    return [
      { x: 1, y: 0, z: 0 },
      { x: 0, y: 0, z: 1 }
    ];
  }

  if (normal.x !== 0) {
    return [
      { x: 0, y: 1, z: 0 },
      { x: 0, y: 0, z: 1 }
    ];
  }

  return [
    { x: 1, y: 0, z: 0 },
    { x: 0, y: 1, z: 0 }
  ];
}

/**
 * Sorts offsets so the patch grows from the clicked block outward.
 *
 * @param {{u: number, v: number}} a First offset.
 * @param {{u: number, v: number}} b Second offset.
 * @returns {number} Sort comparison.
 */
function sortByBuildOrder(a, b) {
  const aRing = Math.max(Math.abs(a.u), Math.abs(a.v));
  const bRing = Math.max(Math.abs(b.u), Math.abs(b.v));
  if (aRing !== bRing) return aRing - bRing;

  const aWalk = Math.abs(a.u) + Math.abs(a.v);
  const bWalk = Math.abs(b.u) + Math.abs(b.v);
  if (aWalk !== bWalk) return aWalk - bWalk;

  if (a.u !== b.u) return a.u - b.u;
  return a.v - b.v;
}

/**
 * Resolves one plane offset into the source block and adjacent target block.
 *
 * @param {import("@minecraft/server").Block} originBlock Clicked block.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @param {[{x: number, y: number, z: number}, {x: number, y: number, z: number}]} axes Plane axes.
 * @param {string} sourceTypeId Block type that must be copied.
 * @param {{u: number, v: number}} offset Plane offset.
 * @param {Map<string, boolean>} sourceEntityCache Per-plan source occupancy cache.
 * @returns {{sourceBlock: import("@minecraft/server").Block, targetBlock: import("@minecraft/server").Block}|undefined} Placement pair.
 */
function placementAt(originBlock, faceNormal, axes, sourceTypeId, offset, sourceEntityCache) {
  const [uAxis, vAxis] = axes;
  const sourceLocation = {
    x: originBlock.location.x + uAxis.x * offset.u + vAxis.x * offset.v,
    y: originBlock.location.y + uAxis.y * offset.u + vAxis.y * offset.v,
    z: originBlock.location.z + uAxis.z * offset.u + vAxis.z * offset.v
  };

  const sourceBlock = safeBlockAt(originBlock.dimension, sourceLocation);
  if (
    sourceBlock?.typeId !== sourceTypeId ||
    !isUsableBlock(sourceBlock, "source", sourceEntityCache)
  ) return undefined;

  const targetBlock = safeBlockAt(originBlock.dimension, {
    x: sourceLocation.x + faceNormal.x,
    y: sourceLocation.y + faceNormal.y,
    z: sourceLocation.z + faceNormal.z
  });
  if (!isUsableBlock(targetBlock, "target")) return undefined;

  return { sourceBlock, targetBlock };
}

/**
 * Builds a connected list of offsets that preserve the wand's main feel:
 * start near the clicked block, keep same-type connectivity, then expand up to
 * the maximum allowed count.
 *
 * @param {import("@minecraft/server").Block} originBlock Clicked block.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @param {number} limit Maximum placements.
 * @param {Map<string, boolean>} sourceEntityCache Per-plan source occupancy cache.
 * @returns {{u: number, v: number}[]} Ordered offsets to place.
 */
function collectConnectedOffsets(originBlock, faceNormal, limit, sourceEntityCache) {
  const axes = planeAxesFor(faceNormal);
  const sourceTypeId = originBlock.typeId;
  const gridSide = Math.max(1, Math.floor(Math.sqrt(limit)));
  const low = -Math.floor((gridSide - 1) / 2);
  const high = Math.ceil((gridSide - 1) / 2);
  const square = [];
  const usable = new Map();

  for (let u = low; u <= high; u++) {
    for (let v = low; v <= high; v++) {
      const offset = { u, v };
      square.push(offset);
      if (placementAt(originBlock, faceNormal, axes, sourceTypeId, offset, sourceEntityCache)) {
        usable.set(`${u},${v}`, offset);
      }
    }
  }
  square.sort(sortByBuildOrder);

  const accepted = [];
  const acceptedKeys = new Set();
  const pending = [{ u: 0, v: 0 }];
  const pendingKeys = new Set(["0,0"]);

  function enqueueNeighbors(offset) {
    const neighbors = [
      { u: offset.u + 1, v: offset.v },
      { u: offset.u - 1, v: offset.v },
      { u: offset.u, v: offset.v + 1 },
      { u: offset.u, v: offset.v - 1 }
    ];

    for (const neighbor of neighbors) {
      const key = `${neighbor.u},${neighbor.v}`;
      if (acceptedKeys.has(key) || pendingKeys.has(key)) continue;

      const knownSquareOffset = usable.get(key);
      if (knownSquareOffset) {
        pending.push(knownSquareOffset);
        pendingKeys.add(key);
        continue;
      }

      if (!placementAt(originBlock, faceNormal, axes, sourceTypeId, neighbor, sourceEntityCache)) continue;
      pending.push(neighbor);
      pendingKeys.add(key);
    }
  }

  while (pending.length && accepted.length < limit) {
    pending.sort(sortByBuildOrder);

    const offset = pending.shift();
    const key = `${offset.u},${offset.v}`;
    if (acceptedKeys.has(key)) continue;

    const inSeedSquare = usable.has(key) || square.some((squareOffset) => squareOffset.u === offset.u && squareOffset.v === offset.v);
    if (inSeedSquare && !usable.has(key)) continue;
    if (
      !inSeedSquare &&
      !placementAt(originBlock, faceNormal, axes, sourceTypeId, offset, sourceEntityCache)
    ) continue;

    accepted.push(offset);
    acceptedKeys.add(key);
    enqueueNeighbors(offset);
  }

  return accepted;
}

/**
 * Converts the final offset list into source/target block pairs.
 *
 * @param {import("@minecraft/server").Block} originBlock Clicked block.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @param {number} limit Maximum placements.
 * @param {Map<string, boolean>} [sourceEntityCache=new Map()] Per-plan source occupancy cache.
 * @returns {{sourceBlock: import("@minecraft/server").Block, targetBlock: import("@minecraft/server").Block}[]} Placement plan.
 */
function planSurfacePlacements(originBlock, faceNormal, limit, sourceEntityCache = new Map()) {
  if (!isUsableBlock(originBlock, "source", sourceEntityCache)) return [];

  const axes = planeAxesFor(faceNormal);
  const sourceTypeId = originBlock.typeId;
  const plan = [];

  for (const offset of collectConnectedOffsets(
    originBlock,
    faceNormal,
    limit,
    sourceEntityCache
  )) {
    const placement = placementAt(
      originBlock,
      faceNormal,
      axes,
      sourceTypeId,
      offset,
      sourceEntityCache
    );
    if (placement) plan.push(placement);
    if (plan.length >= limit) break;
  }

  return plan;
}

/**
 * Selects the axis on the clicked face that most closely follows the player's
 * view. Ties prefer a horizontal axis so wall-facing line placement is stable.
 *
 * @param {import("@minecraft/server").Player} player Player placing the line.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @returns {{x: number, y: number, z: number}} Line axis.
 */
function lineAxisFor(player, faceNormal) {
  const [first, second] = planeAxesFor(faceNormal);
  let view = { x: 0, y: 0, z: 0 };
  try {
    view = player.getViewDirection();
  } catch {}

  const firstAlignment = Math.abs(view.x * first.x + view.y * first.y + view.z * first.z);
  const secondAlignment = Math.abs(view.x * second.x + view.y * second.y + view.z * second.z);
  if (Math.abs(firstAlignment - secondAlignment) < 0.0001) {
    return first.y === 0 ? first : second;
  }
  return secondAlignment > firstAlignment ? second : first;
}

/**
 * Resolves the material selected for Line or Wall mode. Missing or stale
 * selections inherit the clicked block and its complete permutation.
 *
 * @param {import("@minecraft/server").Player} player Player using the wand.
 * @param {string} mode Active build mode.
 * @param {import("@minecraft/server").Block} originBlock Clicked block.
 * @returns {{costTypeId: string, permutation: import("@minecraft/server").BlockPermutation}} Placement material.
 */
function placementMaterialFor(player, mode, originBlock) {
  const selectedTypeId = getBuildBlockType(player, mode);
  if (selectedTypeId) {
    try {
      return {
        costTypeId: selectedTypeId,
        permutation: inheritDirectionalStates(
          BlockPermutation.resolve(selectedTypeId),
          originBlock.permutation
        )
      };
    } catch {}
  }

  return {
    costTypeId: originBlock.typeId,
    permutation: originBlock.permutation
  };
}

const INHERITED_DIRECTIONAL_STATES = new Set([
  "block_face",
  "cardinal_direction",
  "direction",
  "door_hinge_bit",
  "facing_direction",
  "ground_sign_direction",
  "lever_direction",
  "pillar_axis",
  "rotation",
  "upside_down_bit",
  "vertical_half",
  "weirdo_direction"
]);

function normalizedStateId(stateId) {
  return stateId.includes(":") ? stateId.slice(stateId.lastIndexOf(":") + 1) : stateId;
}

function withCompatibleState(permutation, stateId, value) {
  try {
    return permutation.withState(stateId, value);
  } catch {}

  const normalized = normalizedStateId(stateId);
  if (normalized !== stateId) {
    try {
      return permutation.withState(normalized, value);
    } catch {}
  }
  return undefined;
}

function inheritDirectionalStates(permutation, sourcePermutation) {
  let inherited = permutation;
  let states;
  try {
    states = sourcePermutation.getAllStates();
  } catch {
    return inherited;
  }

  for (const [stateId, value] of Object.entries(states)) {
    if (!INHERITED_DIRECTIONAL_STATES.has(normalizedStateId(stateId))) continue;
    inherited = withCompatibleState(inherited, stateId, value) ?? inherited;
  }
  return inherited;
}

function excludesRandomRotation(typeId) {
  return typeId.endsWith("_fence") || typeId.endsWith("_wall") || typeId.includes("_glass_pane");
}

function shuffled(values) {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

function randomStateCandidates(stateId, currentValue) {
  const id = normalizedStateId(stateId);
  if (id === "ground_sign_direction" || id === "rotation") {
    return shuffled([...Array(16).keys()]);
  }
  if (id === "facing_direction") {
    return typeof currentValue === "number"
      ? shuffled([2, 3, 4, 5])
      : shuffled(["north", "south", "east", "west"]);
  }
  if (id === "direction" || id === "weirdo_direction") return shuffled([0, 1, 2, 3]);
  if (id === "cardinal_direction" || id === "block_face") {
    return shuffled(["north", "south", "east", "west"]);
  }
  if (id === "pillar_axis") return shuffled(["x", "y", "z"]);
  return [];
}

function randomizeBlockRotation(permutation) {
  if (!permutation || excludesRandomRotation(permutation.type.id)) return permutation;

  let rotated = permutation;
  let states;
  try {
    states = permutation.getAllStates();
  } catch {
    return permutation;
  }

  for (const [stateId, currentValue] of Object.entries(states)) {
    for (const candidate of randomStateCandidates(stateId, currentValue)) {
      const candidatePermutation = withCompatibleState(rotated, stateId, candidate);
      if (!candidatePermutation) continue;
      rotated = candidatePermutation;
      break;
    }
  }
  return rotated;
}

function modeUsesRandomMaterials(player, mode) {
  if (mode === BUILD_MODES.REPLACE) return getReplacementRandom(player);
  return (mode === BUILD_MODES.LINE || mode === BUILD_MODES.WALL || mode === BUILD_MODES.AREA) &&
    getPlacementStyle(player) !== PLACEMENT_STYLES.OUTLINE;
}

function placementWithMaterial(sourceBlock, targetBlock, fixedPermutation, randomPool, creative) {
  if (!randomPool) {
    return {
      sourceBlock,
      targetBlock,
      permutation: sourceBlock
        ? inheritDirectionalStates(fixedPermutation, sourceBlock.permutation)
        : fixedPermutation
    };
  }

  const material = reserveRandomMaterial(randomPool, creative);
  if (!material) return undefined;
  return {
    sourceBlock,
    targetBlock,
    permutation: sourceBlock
      ? inheritDirectionalStates(material.permutation, sourceBlock.permutation)
      : material.permutation,
    costTypeId: material.typeId,
    costSlots: randomPool.slots
  };
}

/**
 * Plans a straight row centered on the first target cell.
 *
 * @param {import("@minecraft/server").Player} player Player placing the line.
 * @param {import("@minecraft/server").Block} originBlock Clicked source block.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @param {number} limit Maximum placements.
 * @param {import("@minecraft/server").BlockPermutation} placementPermutation Block to place.
 * @param {Map<string, boolean>} sourceEntityCache Per-plan occupancy cache.
 * @returns {{sourceBlock: import("@minecraft/server").Block, targetBlock: import("@minecraft/server").Block, permutation: import("@minecraft/server").BlockPermutation}[]} Placement plan.
 */
function planLinePlacements(player, originBlock, faceNormal, limit, placementPermutation, sourceEntityCache, randomPool, creative) {
  if (!isUsableBlock(originBlock, "source", sourceEntityCache)) return [];

  const axis = lineAxisFor(player, faceNormal);
  const targetOrigin = {
    x: originBlock.location.x + faceNormal.x,
    y: originBlock.location.y + faceNormal.y,
    z: originBlock.location.z + faceNormal.z
  };
  const plan = [];
  let positiveOpen = true;
  let negativeOpen = true;

  for (let distance = 0; plan.length < limit && (distance === 0 || positiveOpen || negativeOpen); distance++) {
    const directions = distance === 0 ? [0] : [distance, -distance];
    for (const direction of directions) {
      if (direction > 0 && !positiveOpen) continue;
      if (direction < 0 && !negativeOpen) continue;

      const targetBlock = safeBlockAt(originBlock.dimension, {
        x: targetOrigin.x + axis.x * direction,
        y: targetOrigin.y + axis.y * direction,
        z: targetOrigin.z + axis.z * direction
      });
      if (!isUsableBlock(targetBlock, "target")) {
        if (direction === 0) return [];
        if (direction > 0) positiveOpen = false;
        if (direction < 0) negativeOpen = false;
        continue;
      }

      const placement = placementWithMaterial(originBlock, targetBlock, placementPermutation, randomPool, creative);
      if (!placement) return plan;
      plan.push(placement);
      if (plan.length >= limit) break;
    }
  }

  return plan;
}

/**
 * Chooses the horizontal wall axis perpendicular to the player's facing.
 *
 * @param {import("@minecraft/server").Player} player Player building the wall.
 * @returns {{x: number, y: number, z: number}} Horizontal wall axis.
 */
function wallAxisFor(player) {
  let view = { x: 0, y: 0, z: 1 };
  try {
    view = player.getViewDirection();
  } catch {}

  return Math.abs(view.x) >= Math.abs(view.z)
    ? { x: 0, y: 0, z: 1 }
    : { x: 1, y: 0, z: 0 };
}

/**
 * Plans a customizable vertical wall above a clicked floor-base block.
 *
 * @param {import("@minecraft/server").Player} player Player placing the wall.
 * @param {import("@minecraft/server").Block} originBlock Clicked source block.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @param {number} limit Maximum placements.
 * @param {{width: number, height: number}} wallSize Selected wall dimensions.
 * @param {import("@minecraft/server").BlockPermutation} placementPermutation Block to place.
 * @param {Map<string, boolean>} sourceEntityCache Per-plan occupancy cache.
 * @returns {{sourceBlock: import("@minecraft/server").Block, targetBlock: import("@minecraft/server").Block, permutation: import("@minecraft/server").BlockPermutation}[]} Placement plan.
 */
function planWallPlacements(player, originBlock, faceNormal, limit, wallSize, placementPermutation, sourceEntityCache, style, randomPool, creative) {
  if (faceNormal.y !== 1 || !isUsableBlock(originBlock, "source", sourceEntityCache)) return [];

  const horizontalAxis = wallAxisFor(player);
  const width = wallSize.width;
  const height = wallSize.height;
  const low = -Math.floor((width - 1) / 2);
  const plan = [];

  for (let yOffset = 0; yOffset < height && plan.length < limit; yOffset++) {
    for (let xOffset = low; xOffset < low + width && plan.length < limit; xOffset++) {
      const widthIndex = xOffset - low;
      if (style !== PLACEMENT_STYLES.RANDOM &&
        widthIndex !== 0 && widthIndex !== width - 1 &&
        yOffset !== 0 && yOffset !== height - 1) continue;

      const targetBlock = safeBlockAt(originBlock.dimension, {
        x: originBlock.location.x + horizontalAxis.x * xOffset,
        y: originBlock.location.y + 1 + yOffset,
        z: originBlock.location.z + horizontalAxis.z * xOffset
      });
      if (!isUsableBlock(targetBlock, "target")) continue;
      const placement = placementWithMaterial(originBlock, targetBlock, placementPermutation, randomPool, creative);
      if (!placement) return plan;
      plan.push(placement);
    }
  }

  return plan;
}

function readAreaPoint(player, propertyId) {
  try {
    const raw = player.getDynamicProperty(propertyId);
    if (typeof raw !== "string") return undefined;
    const point = JSON.parse(raw);
    if (typeof point?.dimensionId !== "string") return undefined;
    if (![point.x, point.y, point.z].every(Number.isInteger)) return undefined;
    return point;
  } catch {
    return undefined;
  }
}

function writeAreaPoint(player, propertyId, point) {
  player.setDynamicProperty(propertyId, point ? JSON.stringify(point) : undefined);
}

function clickedFacePoint(block, faceNormal) {
  return {
    dimensionId: block.dimension.id,
    x: block.location.x + faceNormal.x,
    y: block.location.y + faceNormal.y,
    z: block.location.z + faceNormal.z
  };
}

function formatAreaPoint(point) {
  return `${point.x}, ${point.y}, ${point.z}`;
}

function planAreaPlacements(dimension, start, end, limit, placementPermutation, style, randomPool, creative) {
  const min = {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    z: Math.min(start.z, end.z)
  };
  const max = {
    x: Math.max(start.x, end.x),
    y: Math.max(start.y, end.y),
    z: Math.max(start.z, end.z)
  };
  const volume = (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
  if (volume > MAX_AREA_SCAN_VOLUME) return { tooLarge: true, plan: [] };

  const plan = [];
  for (let y = min.y; y <= max.y && plan.length < limit; y++) {
    for (let x = min.x; x <= max.x && plan.length < limit; x++) {
      for (let z = min.z; z <= max.z && plan.length < limit; z++) {
        if (style !== PLACEMENT_STYLES.RANDOM &&
          x !== min.x && x !== max.x &&
          y !== min.y && y !== max.y &&
          z !== min.z && z !== max.z) continue;

        const targetBlock = safeBlockAt(dimension, { x, y, z });
        if (!isUsableBlock(targetBlock, "target")) continue;
        const placement = placementWithMaterial(undefined, targetBlock, placementPermutation, randomPool, creative);
        if (!placement) return { tooLarge: false, plan };
        plan.push(placement);
      }
    }
  }

  return { tooLarge: false, plan };
}

/**
 * Fills connected air in the plane of the clicked face. Unlike Surface mode,
 * it does not require matching support blocks behind every placement.
 *
 * @param {import("@minecraft/server").Block} originBlock Clicked boundary block.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @param {number} limit Maximum placements.
 * @param {import("@minecraft/server").BlockPermutation} placementPermutation Block to place.
 * @param {Map<string, boolean>} sourceEntityCache Per-plan occupancy cache.
 * @returns {{sourceBlock: import("@minecraft/server").Block, targetBlock: import("@minecraft/server").Block, permutation: import("@minecraft/server").BlockPermutation}[]} Placement plan.
 */
function planFillPlacements(originBlock, faceNormal, limit, placementPermutation, sourceEntityCache) {
  if (!isUsableBlock(originBlock, "source", sourceEntityCache)) return [];

  const pending = [{
    x: originBlock.location.x + faceNormal.x,
    y: originBlock.location.y + faceNormal.y,
    z: originBlock.location.z + faceNormal.z
  }];
  const visited = new Set([blockKey(pending[0])]);
  const plan = [];
  const [firstAxis, secondAxis] = planeAxesFor(faceNormal);
  const neighbors = [firstAxis, secondAxis].flatMap((axis) => [
    axis,
    { x: -axis.x, y: -axis.y, z: -axis.z }
  ]);

  for (let index = 0; index < pending.length && plan.length < limit; index++) {
    const location = pending[index];
    const targetBlock = safeBlockAt(originBlock.dimension, location);
    if (!targetBlock?.isAir) continue;

    plan.push({ sourceBlock: originBlock, targetBlock, permutation: placementPermutation });
    for (const offset of neighbors) {
      const neighbor = {
        x: location.x + offset.x,
        y: location.y + offset.y,
        z: location.z + offset.z
      };
      const key = blockKey(neighbor);
      if (visited.has(key)) continue;
      visited.add(key);
      pending.push(neighbor);
    }
  }

  return plan;
}

/**
 * Plans replacement of a connected same-type surface in the clicked face plane.
 *
 * @param {import("@minecraft/server").Block} originBlock First block to replace.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @param {number} limit Maximum replacements.
 * @param {import("@minecraft/server").BlockPermutation} replacement Replacement permutation.
 * @param {Map<string, boolean>} sourceEntityCache Per-plan occupancy cache.
 * @returns {{targetBlock: import("@minecraft/server").Block, permutation: import("@minecraft/server").BlockPermutation}[]} Replacement plan.
 */
function planReplacementPlacements(originBlock, faceNormal, limit, replacement, sourceEntityCache, randomPool, creative) {
  if (!isReplaceableBlock(originBlock, sourceEntityCache)) return [];
  if (!randomPool && originBlock.typeId === replacement?.type.id) return [];

  const sourceTypeId = originBlock.typeId;
  const [uAxis, vAxis] = planeAxesFor(faceNormal);
  const pending = [{ u: 0, v: 0 }];
  const pendingKeys = new Set(["0,0"]);
  const plan = [];

  while (pending.length > 0 && plan.length < limit) {
    pending.sort(sortByBuildOrder);
    const offset = pending.shift();
    const block = safeBlockAt(originBlock.dimension, {
      x: originBlock.location.x + uAxis.x * offset.u + vAxis.x * offset.v,
      y: originBlock.location.y + uAxis.y * offset.u + vAxis.y * offset.v,
      z: originBlock.location.z + uAxis.z * offset.u + vAxis.z * offset.v
    });
    if (block?.typeId !== sourceTypeId || !isReplaceableBlock(block, sourceEntityCache)) continue;

    const placement = placementWithMaterial(block, block, replacement, randomPool, creative);
    if (!placement) return plan;
    plan.push(placement);
    const neighbors = [
      { u: offset.u + 1, v: offset.v },
      { u: offset.u - 1, v: offset.v },
      { u: offset.u, v: offset.v + 1 },
      { u: offset.u, v: offset.v - 1 }
    ];
    for (const neighbor of neighbors) {
      const key = `${neighbor.u},${neighbor.v}`;
      if (pendingKeys.has(key)) continue;
      pendingKeys.add(key);
      pending.push(neighbor);
    }
  }

  return plan;
}

/**
 * Routes placement planning through the player's selected mode.
 *
 * @param {import("@minecraft/server").Player} player Player using the wand.
 * @param {import("@minecraft/server").Block} originBlock Clicked block.
 * @param {{x: number, y: number, z: number}} faceNormal Clicked face normal.
 * @param {number} limit Maximum placements.
 * @param {Map<string, boolean>} sourceEntityCache Per-plan occupancy cache.
 * @returns {{mode: string, costTypeId?: string, plan: {sourceBlock?: import("@minecraft/server").Block, targetBlock: import("@minecraft/server").Block, permutation?: import("@minecraft/server").BlockPermutation}[]}} Routed plan.
 */
function planForPlayerMode(player, originBlock, faceNormal, limit, sourceEntityCache, randomPool, creative = false) {
  const mode = getBuildMode(player);

  if (mode === BUILD_MODES.REPLACE) {
    const costTypeId = getReplacementBlockType(player);
    if (getReplacementRandom(player)) {
      return {
        mode,
        costTypeId,
        plan: planReplacementPlacements(
          originBlock,
          faceNormal,
          limit,
          undefined,
          sourceEntityCache,
          randomPool,
          creative
        )
      };
    }
    if (!costTypeId) return { mode, costTypeId, plan: [] };

    let replacement;
    try {
      replacement = BlockPermutation.resolve(costTypeId);
    } catch {
      return { mode, costTypeId, plan: [] };
    }

    return {
      mode,
      costTypeId,
      plan: planReplacementPlacements(originBlock, faceNormal, limit, replacement, sourceEntityCache)
    };
  }

  if (mode === BUILD_MODES.LINE) {
    const material = placementMaterialFor(player, mode, originBlock);
    const style = getPlacementStyle(player);
    const lineLimit = Math.min(limit, getLineLength(player, limit));
    return {
      mode,
      costTypeId: material.costTypeId,
      plan: planLinePlacements(
        player,
        originBlock,
        faceNormal,
        lineLimit,
        material.permutation,
        sourceEntityCache,
        style === PLACEMENT_STYLES.OUTLINE ? undefined : randomPool,
        creative
      )
    };
  }
  if (mode === BUILD_MODES.WALL) {
    const material = placementMaterialFor(player, mode, originBlock);
    const wallSize = getWallSize(player, limit);
    const style = getPlacementStyle(player);
    return {
      mode,
      costTypeId: material.costTypeId,
      plan: planWallPlacements(
        player,
        originBlock,
        faceNormal,
        limit,
        wallSize,
        material.permutation,
        sourceEntityCache,
        style,
        style === PLACEMENT_STYLES.OUTLINE ? undefined : randomPool,
        creative
      )
    };
  }
  if (mode === BUILD_MODES.FILL) {
    const material = placementMaterialFor(player, mode, originBlock);
    return {
      mode,
      costTypeId: material.costTypeId,
      plan: planFillPlacements(
        originBlock,
        faceNormal,
        limit,
        material.permutation,
        sourceEntityCache
      )
    };
  }
  const costTypeId = originBlock.typeId;
  return { mode, costTypeId, plan: planSurfacePlacements(originBlock, faceNormal, limit, sourceEntityCache) };
}

/**
 * @param {{x: number, y: number, z: number}} location Block location.
 * @returns {string} Stable block location key.
 */
function blockKey(location) {
  return `${location.x},${location.y},${location.z}`;
}

/**
 * Reads the player's preview rendering mode.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {string} Preview mode id.
 */
function getPreviewMode(player) {
  return player.getDynamicProperty(PREVIEW_MODE_PROPERTY) === PREVIEW_MODE_SMART
    ? PREVIEW_MODE_SMART
    : PREVIEW_MODE_FULL;
}

/**
 * Removes one preview entity safely.
 *
 * @param {import("@minecraft/server").Entity|undefined} entity Entity to remove.
 */
function removeOutlineEntity(entity) {
  try {
    if (isLiveObject(entity)) entity.remove();
  } catch {}
}

/**
 * Clears all preview entities owned by one player.
 *
 * @param {string} playerId Player id.
 */
function clearPlayerOutline(playerId) {
  const outline = activeOutlinesByPlayerId.get(playerId);
  if (!outline) return;

  for (const entity of outline.entities) removeOutlineEntity(entity);
  activeOutlinesByPlayerId.delete(playerId);
}

/**
 * Clears previews for players who left the world.
 *
 * @param {Set<string>} activePlayerIds Current player ids.
 */
function clearOfflineOutlines(activePlayerIds) {
  for (const playerId of activeOutlinesByPlayerId.keys()) {
    if (!activePlayerIds.has(playerId)) clearPlayerOutline(playerId);
  }
}

/**
 * Removes any leftover outline entities after reload.
 */
function cleanupOutlineEntities() {
  for (const dimensionId of DIMENSION_IDS) {
    try {
      const dimension = world.getDimension(dimensionId);
      for (const entity of dimension.getEntities({ type: OUTLINE_ENTITY_ID })) {
        removeOutlineEntity(entity);
      }
    } catch {}
  }

  activeOutlinesByPlayerId.clear();
}

/**
 * Collects all outline entity IDs that are still owned by this script run.
 *
 * @returns {Set<string>} Currently tracked outline entity ids.
 */
function getTrackedOutlineEntityIds() {
  const trackedIds = new Set();

  for (const outline of activeOutlinesByPlayerId.values()) {
    for (const entity of outline.entities) {
      if (!isLiveObject(entity)) continue;

      try {
        trackedIds.add(entity.id);
      } catch {}
    }
  }

  return trackedIds;
}

/**
 * Removes loaded outline entities that survived a script reload and no longer
 * belong to any active preview tracked in memory.
 */
function cleanupOrphanedOutlineEntities() {
  const trackedIds = getTrackedOutlineEntityIds();

  for (const dimensionId of DIMENSION_IDS) {
    try {
      const dimension = world.getDimension(dimensionId);
      for (const entity of dimension.getEntities({ type: OUTLINE_ENTITY_ID })) {
        if (trackedIds.has(entity.id)) continue;
        removeOutlineEntity(entity);
      }
    } catch {}
  }
}

/**
 * Gets the blocks currently targeted by the held Builder Wand preview.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {import("@minecraft/server").Block[]} Target blocks to outline.
 */
function getPreviewBlocks(player) {
  const settings = readHeldWandSettings(player);
  if (!settings) return [];

  let hit;
  try {
    hit = player.getBlockFromViewDirection({
      maxDistance: 8,
      includeLiquidBlocks: false,
      includePassableBlocks: false
    });
  } catch {
    return [];
  }

  const faceNormal = FACE_NORMALS[String(hit?.face ?? "").toLowerCase()];
  if (!hit?.block || !faceNormal) return [];

  const creative = isCreativePlayer(player);
  const inventory = getInventory(player);
  const mode = getBuildMode(player);
  if (mode === BUILD_MODES.AREA) return [];

  const randomPool = modeUsesRandomMaterials(player, mode)
    ? createRandomMaterialPool(
      inventory,
      getRandomSource(player),
      creative,
      mode === BUILD_MODES.REPLACE ? hit.block.typeId : undefined
    )
    : undefined;
  const costTypeId = mode === BUILD_MODES.REPLACE
    ? getReplacementBlockType(player)
    : placementMaterialFor(player, mode, hit.block).costTypeId;
  if ((!randomPool && !costTypeId) || (randomPool && randomPool.materials.length === 0)) return [];

  const available = randomPool
    ? (creative ? settings.maxPlacements : randomPool.total)
    : (creative ? settings.maxPlacements : countItems(inventory, costTypeId));
  if (available <= 0) return [];

  return planForPlayerMode(
    player,
    hit.block,
    faceNormal,
    Math.min(settings.maxPlacements, available),
    new Map(),
    randomPool,
    creative
  ).plan
    .map(({ targetBlock }) => targetBlock);
}

/**
 * Builds a compact signature so unchanged previews do not respawn entities.
 *
 * @param {import("@minecraft/server").Player} player Player owning the outline.
 * @param {import("@minecraft/server").Block[]} blocks Preview blocks.
 * @param {string} mode Preview rendering mode.
 * @returns {string} Preview signature.
 */
function getOutlineSignature(player, blocks, mode) {
  if (!blocks.length) return "";
  return `${player.dimension.id};${mode};${blocks.map((block) => blockKey(block.location)).join("|")}`;
}

function sideCandidates(value, side) {
  return side === 0 ? [value - 1, value] : [value, value + 1];
}

/**
 * Gets the four block cells touching one edge of a block.
 *
 * @param {{x: number, y: number, z: number}} location Block location.
 * @param {{axis: string, xSide?: number, ySide?: number, zSide?: number}} edgeDef Edge definition.
 * @returns {{x: number, y: number, z: number}[]} Neighboring cells around the edge.
 */
function cellsAroundEdge(location, edgeDef) {
  const cells = [];

  if (edgeDef.axis === "x") {
    for (const y of sideCandidates(location.y, edgeDef.ySide)) {
      for (const z of sideCandidates(location.z, edgeDef.zSide)) cells.push({ x: location.x, y, z });
    }
  } else if (edgeDef.axis === "y") {
    for (const x of sideCandidates(location.x, edgeDef.xSide)) {
      for (const z of sideCandidates(location.z, edgeDef.zSide)) cells.push({ x, y: location.y, z });
    }
  } else {
    for (const x of sideCandidates(location.x, edgeDef.xSide)) {
      for (const y of sideCandidates(location.y, edgeDef.ySide)) cells.push({ x, y, z: location.z });
    }
  }

  return cells;
}

/**
 * @param {number[]} selectedIndexes Selected cell indexes around an edge.
 * @returns {boolean} Whether the edge should be visible.
 */
function shouldShowEdge(selectedIndexes) {
  if (selectedIndexes.length === 1 || selectedIndexes.length === 3) return true;
  return selectedIndexes.length === 2 &&
    ((selectedIndexes[0] === 0 && selectedIndexes[1] === 3) ||
      (selectedIndexes[0] === 1 && selectedIndexes[1] === 2));
}

/**
 * Builds a per-block map of visible outline edge properties.
 *
 * @param {import("@minecraft/server").Block[]} blocks Preview blocks.
 * @returns {Map<string, Set<string>>} Visible edge properties by block key.
 */
function createOutlineEdgeMap(blocks) {
  const selected = new Set(blocks.map((block) => blockKey(block.location)));
  const edgeMap = new Map();

  for (const block of blocks) {
    const currentKey = blockKey(block.location);

    for (const edgeDef of OUTLINE_EDGE_DEFS) {
      const cells = cellsAroundEdge(block.location, edgeDef);
      const selectedIndexes = [];
      const selectedKeys = [];

      for (let index = 0; index < cells.length; index++) {
        const key = blockKey(cells[index]);
        if (!selected.has(key)) continue;

        selectedIndexes.push(index);
        selectedKeys.push(key);
      }

      if (!shouldShowEdge(selectedIndexes)) continue;
      if (selectedKeys.sort()[0] !== currentKey) continue;

      if (!edgeMap.has(currentKey)) edgeMap.set(currentKey, new Set());
      edgeMap.get(currentKey).add(edgeDef.property);
    }
  }

  return edgeMap;
}

/**
 * Applies synced edge properties to one outline entity.
 *
 * @param {import("@minecraft/server").Entity} entity Outline entity.
 * @param {Set<string>} visibleEdges Visible edge property ids.
 */
function applyOutlineEdges(entity, visibleEdges) {
  for (const property of OUTLINE_EDGE_PROPERTIES) {
    try {
      entity.setProperty(property, visibleEdges.has(property));
    } catch {}
  }
}

/**
 * Replaces a player's preview outline with entities that match the given block
 * list.
 *
 * @param {import("@minecraft/server").Player} player Player owning the outline.
 * @param {import("@minecraft/server").Block[]} blocks Blocks to outline.
 */
function setPlayerOutline(player, blocks) {
  const mode = getPreviewMode(player);
  const signature = getOutlineSignature(player, blocks, mode);
  const previous = activeOutlinesByPlayerId.get(player.id);

  if (!signature) {
    clearPlayerOutline(player.id);
    return;
  }

  if (previous?.signature === signature && previous.entities.length > 0 && previous.entities.every(isLiveObject)) return;

  clearPlayerOutline(player.id);

  const entities = [];
  const fullBlockEdges = new Set(OUTLINE_EDGE_PROPERTIES);
  const smartEdgeMap = mode === PREVIEW_MODE_SMART ? createOutlineEdgeMap(blocks) : undefined;

  for (const block of blocks) {
    const visibleEdges = mode === PREVIEW_MODE_SMART
      ? smartEdgeMap.get(blockKey(block.location))
      : fullBlockEdges;
    if (!visibleEdges || visibleEdges.size === 0) continue;

    try {
      const { x, y, z } = block.location;
      const entity = block.dimension.spawnEntity(OUTLINE_ENTITY_ID, {
        x: x + 0.5,
        y,
        z: z + 0.5
      });
      applyOutlineEdges(entity, visibleEdges);
      entities.push(entity);
    } catch {}
  }

  if (entities.length > 0) {
    activeOutlinesByPlayerId.set(player.id, { signature, entities });
  } else {
    activeOutlinesByPlayerId.delete(player.id);
  }
}

function executePlacementPlan(player, plan, mode, inventory, creative, defaultCostTypeId) {
  if (hasBlockedCell(player, plan)) {
    showHint(player, "\u00a7cEntity in the way");
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }

  let placed = 0;
  const randomRotation = getRandomRotation(player);
  for (const { sourceBlock, targetBlock, permutation, costTypeId, costSlots } of plan) {
    const previousPermutation = targetBlock.permutation;
    let replacedItem;
    if (!creative && mode === BUILD_MODES.REPLACE) {
      try {
        replacedItem = targetBlock.getItemStack(1, true);
      } catch {}
    }

    try {
      const requestedPermutation = permutation ?? sourceBlock.permutation;
      targetBlock.setPermutation(
        randomRotation
          ? randomizeBlockRotation(requestedPermutation)
          : requestedPermutation
      );
    } catch {
      break;
    }

    const materialCost = costTypeId ?? defaultCostTypeId;
    const paid = creative || (costSlots
      ? takeOneItemFromSlots(inventory, materialCost, costSlots)
      : takeOneItem(inventory, materialCost));
    if (!paid) {
      try {
        targetBlock.setPermutation(previousPermutation);
      } catch {}
      break;
    }

    if (mode === BUILD_MODES.REPLACE) giveItemToPlayer(player, inventory, replacedItem);
    placed++;
  }

  if (placed > 0) {
    try {
      player.startItemCooldown(COOLDOWN_GROUP, USE_COOLDOWN_TICKS);
    } catch {}

    if (!damageHeldWand(player)) playUseSound(player, "place.stone", 1.1);
    const verb = mode === BUILD_MODES.REPLACE ? "Replaced" : "Placed";
    showHint(
      player,
      `\u00a7a${verb} ${placed} block${placed === 1 ? "" : "s"} \u00a77\u2022 ${BUILD_MODE_LABELS[mode]}`
    );
  } else {
    playUseSound(player, "note.bass", 0.75);
  }

  return placed;
}

/**
 * Places the planned block copies and pays the inventory cost.
 */
function useBuilderWand(player, clickedBlock, faceNormal, settings) {
  const sourceEntityCache = new Map();
  const mode = getBuildMode(player);
  const replacementRandom = mode === BUILD_MODES.REPLACE && getReplacementRandom(player);
  const replacementTypeId = mode === BUILD_MODES.REPLACE ? getReplacementBlockType(player) : undefined;

  if (mode === BUILD_MODES.REPLACE && !replacementRandom && !replacementTypeId) {
    showHint(player, "\u00a7cChoose a replacement block in the mode selector");
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }
  if (mode === BUILD_MODES.WALL && faceNormal.y !== 1) {
    showHint(player, "\u00a7cWall mode needs the top face of a floor-base block");
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }

  const validOrigin = mode === BUILD_MODES.REPLACE
    ? isReplaceableBlock(clickedBlock, sourceEntityCache)
    : isUsableBlock(clickedBlock, "source", sourceEntityCache);
  if (!validOrigin) {
    showHint(player, "\u00a7cForbidden block");
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }

  const creative = isCreativePlayer(player);
  const inventory = getInventory(player);
  const randomPool = modeUsesRandomMaterials(player, mode)
    ? createRandomMaterialPool(
      inventory,
      getRandomSource(player),
      creative,
      mode === BUILD_MODES.REPLACE ? clickedBlock.typeId : undefined
    )
    : undefined;
  const costTypeId = replacementTypeId ?? placementMaterialFor(player, mode, clickedBlock).costTypeId;
  if (randomPool && randomPool.materials.length === 0) {
    showHint(player, "\u00a7cNo block items found in the configured random source");
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }

  const available = randomPool
    ? (creative ? settings.maxPlacements : randomPool.total)
    : (creative ? settings.maxPlacements : countItems(inventory, costTypeId));
  if (available <= 0) {
    showHint(player, `\u00a7cYou need ${readableTypeName(costTypeId)}`);
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }

  const { plan } = planForPlayerMode(
    player,
    clickedBlock,
    faceNormal,
    Math.min(settings.maxPlacements, available),
    sourceEntityCache,
    randomPool,
    creative
  );
  if (plan.length === 0) {
    showHint(player, "\u00a7eNo valid blocks found");
    playUseSound(player, "note.bass", 0.75);
    return 0;
  }

  return executePlacementPlan(player, plan, mode, inventory, creative, costTypeId);
}

function useAreaWand(player, clickedBlock, faceNormal, settings) {
  const point = clickedFacePoint(clickedBlock, faceNormal);
  const start = readAreaPoint(player, AREA_START_PROPERTY);
  const end = readAreaPoint(player, AREA_END_PROPERTY);

  if (!start || end || start.dimensionId !== point.dimensionId) {
    writeAreaPoint(player, AREA_START_PROPERTY, point);
    writeAreaPoint(player, AREA_END_PROPERTY, undefined);
    showHint(player, `\u00a7aArea start marked \u00a77• ${formatAreaPoint(point)}`);
    playUseSound(player, "random.orb", 1.1);
    return 0;
  }

  writeAreaPoint(player, AREA_END_PROPERTY, point);
  const creative = isCreativePlayer(player);
  const inventory = getInventory(player);
  const style = getPlacementStyle(player);
  const randomPool = style === PLACEMENT_STYLES.OUTLINE
    ? undefined
    : createRandomMaterialPool(inventory, getRandomSource(player), creative);
  const material = placementMaterialFor(player, BUILD_MODES.AREA, clickedBlock);

  if (randomPool && randomPool.materials.length === 0) {
    showHint(player, "\u00a7cArea end saved, but no block items were found in the configured random source");
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }

  const available = randomPool
    ? (creative ? settings.maxPlacements : randomPool.total)
    : (creative ? settings.maxPlacements : countItems(inventory, material.costTypeId));
  if (available <= 0) {
    showHint(player, `\u00a7cArea end saved, but you need ${readableTypeName(material.costTypeId)}`);
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }

  const result = planAreaPlacements(
    clickedBlock.dimension,
    start,
    point,
    Math.min(settings.maxPlacements, available),
    material.permutation,
    style,
    randomPool,
    creative
  );
  if (result.tooLarge) {
    showHint(player, "\u00a7cArea end saved, but the selected volume is too large");
    playUseSound(player, "note.bass", 0.65);
    return 0;
  }
  if (result.plan.length === 0) {
    showHint(player, "\u00a7eArea end saved, but no valid blocks were found");
    playUseSound(player, "note.bass", 0.75);
    return 0;
  }

  return executePlacementPlan(
    player,
    result.plan,
    BUILD_MODES.AREA,
    inventory,
    creative,
    material.costTypeId
  );
}

/**
 * Handles the custom item component event and prevents same-tick duplicate
 * calls from double placing.
 *
 * @param {import("@minecraft/server").ItemComponentUseOnEvent} eventData Use-on event.
 * @param {{max_placements?: unknown, maxPlacements?: unknown}|undefined} params Component params.
 */
function handleUseOn(eventData, params) {
  const player = eventData.source ?? eventData.player;
  if (!eventData.itemStack) return;
  if (!isLiveObject(player) || player.typeId !== "minecraft:player") return;

  const faceNormal = FACE_NORMALS[String(eventData.blockFace ?? "").toLowerCase()];
  if (!faceNormal || !eventData.block) return;

  const previousTick = handledTickByPlayerId.get(player.id) ?? -1;
  if (previousTick === system.currentTick) return;

  handledTickByPlayerId.set(player.id, system.currentTick);
  const settings = applyPersonalPlacementLimit(player, readWandSettings(params));
  if (getBuildMode(player) === BUILD_MODES.AREA) {
    useAreaWand(player, eventData.block, faceNormal, settings);
  } else {
    useBuilderWand(player, eventData.block, faceNormal, settings);
  }
}

system.beforeEvents.startup.subscribe(({ itemComponentRegistry }) => {
  itemComponentRegistry.registerCustomComponent(WAND_COMPONENT_ID, {
    onUseOn(eventData, componentData = {}) {
      handleUseOn(eventData, componentData.params);
    }
  });
});

world.afterEvents.worldLoad.subscribe(() => {
  system.runTimeout(cleanupOutlineEntities, 1);
});

system.run(cleanupOutlineEntities);

system.runInterval(() => {
  const players = world.getPlayers();
  const activePlayerIds = new Set(players.map((player) => player.id));
  clearOfflineOutlines(activePlayerIds);

  for (const player of players) {
    try {
      if (player.getDynamicProperty(PREVIEW_PROPERTY) === false) {
        clearPlayerOutline(player.id);
        continue;
      }
      setPlayerOutline(player, getPreviewBlocks(player));
    } catch {
      clearPlayerOutline(player.id);
    }
  }

  cleanupOrphanedOutlineEntities();
}, OUTLINE_UPDATE_TICKS);
