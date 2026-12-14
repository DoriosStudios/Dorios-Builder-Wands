import {
  BlockPermutation,
  EntitySwingSource,
  system,
  world
} from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { BUILDER_WAND_PERSONAL_LIMIT_PROPERTY } from "./toggle_preview.js";

const WAND_COMPONENT_ID = "builder_wands:builder_wand";
const OUTLINE_ENTITY_ID = "builder_wands:builder_wand_outline";
const BUILD_MODE_PROPERTY = "builder_wands:build_mode";
const REPLACEMENT_BLOCK_PROPERTY = "builder_wands:replacement_block";
const REPLACEMENT_RANDOM_PROPERTY = "builder_wands:replacement_random";
const LINE_BLOCK_PROPERTY = "builder_wands:line_block";
const WALL_BLOCK_PROPERTY = "builder_wands:wall_block";
const AREA_BLOCK_PROPERTY = "builder_wands:area_block";
const FILL_BLOCK_PROPERTY = "builder_wands:fill_block";
const PLACEMENT_STYLE_PROPERTY = "builder_wands:placement_style";
const RANDOM_SOURCE_PROPERTY = "builder_wands:random_source";
const RANDOM_ROTATION_PROPERTY = "builder_wands:random_rotation";
const LINE_LENGTH_PROPERTY = "builder_wands:line_length";
const WALL_WIDTH_PROPERTY = "builder_wands:wall_width";
const WALL_HEIGHT_PROPERTY = "builder_wands:wall_height";
const INTERACTION_REACH = 5.5;
const MIN_PLACEMENT_LIMIT = 1;
const MAX_PLACEMENT_LIMIT = 512;
const MIN_SHAPE_SIZE = 1;
const MAX_SHAPE_SIZE = 64;

export const BUILD_MODES = Object.freeze({
  SURFACE: "surface",
  LINE: "line",
  WALL: "wall",
  AREA: "area",
  FILL: "fill",
  REPLACE: "replace"
});

export const PLACEMENT_STYLES = Object.freeze({
  OUTLINE: "outline",
  RANDOM_OUTLINE: "random_outline",
  RANDOM: "random"
});

export const RANDOM_SOURCES = Object.freeze({
  HOTBAR: "hotbar",
  INVENTORY: "inventory",
  ALL: "all"
});

const VALID_BUILD_MODES = new Set(Object.values(BUILD_MODES));
const MODE_LABELS = Object.freeze({
  [BUILD_MODES.SURFACE]: "Surface",
  [BUILD_MODES.LINE]: "Line",
  [BUILD_MODES.WALL]: "Wall",
  [BUILD_MODES.AREA]: "Area",
  [BUILD_MODES.FILL]: "Fill",
  [BUILD_MODES.REPLACE]: "Replace"
});
const MODE_BLOCK_PROPERTIES = Object.freeze({
  [BUILD_MODES.LINE]: LINE_BLOCK_PROPERTY,
  [BUILD_MODES.WALL]: WALL_BLOCK_PROPERTY,
  [BUILD_MODES.AREA]: AREA_BLOCK_PROPERTY,
  [BUILD_MODES.FILL]: FILL_BLOCK_PROPERTY
});
const VALID_PLACEMENT_STYLES = new Set(Object.values(PLACEMENT_STYLES));
const RANDOM_SOURCE_VALUES = [RANDOM_SOURCES.HOTBAR, RANDOM_SOURCES.INVENTORY, RANDOM_SOURCES.ALL];
const RANDOM_SOURCE_LABELS = ["Hotbar", "Inventory (without hotbar)", "All (inventory + hotbar)"];
const STYLE_LABELS = Object.freeze({
  [PLACEMENT_STYLES.OUTLINE]: "Outline",
  [PLACEMENT_STYLES.RANDOM_OUTLINE]: "Random Outline",
  [PLACEMENT_STYLES.RANDOM]: "Random"
});
const openFormsByPlayerId = new Set();
const lastStyleCycleTickByPlayerId = new Map();

/**
 * @param {import("@minecraft/server").ItemStack|undefined} itemStack Item to inspect.
 * @returns {boolean} Whether the stack is a Builder Wand.
 */
function isBuilderWand(itemStack) {
  try {
    return !!itemStack?.getComponent?.(WAND_COMPONENT_ID);
  } catch {
    return false;
  }
}

/**
 * Reads the selected build mode, falling back to the original surface mode.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {string} Selected build mode.
 */
export function getBuildMode(player) {
  try {
    const mode = player.getDynamicProperty(BUILD_MODE_PROPERTY);
    return VALID_BUILD_MODES.has(mode) ? mode : BUILD_MODES.SURFACE;
  } catch {
    return BUILD_MODES.SURFACE;
  }
}

/**
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {string|undefined} Selected replacement block type id.
 */
export function getReplacementBlockType(player) {
  try {
    const typeId = player.getDynamicProperty(REPLACEMENT_BLOCK_PROPERTY);
    return typeof typeId === "string" && typeId.length > 0 ? typeId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {boolean} Whether Replace mode uses random inventory blocks.
 */
export function getReplacementRandom(player) {
  try {
    return player.getDynamicProperty(REPLACEMENT_RANDOM_PROPERTY) === true;
  } catch {
    return false;
  }
}

/**
 * Reads the optional material selected for Line, Wall, or Area mode. An undefined
 * value means the mode inherits the block being looked at.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @param {string} mode Line, Wall, or Area mode.
 * @returns {string|undefined} Selected block type, or undefined for inheritance.
 */
export function getBuildBlockType(player, mode) {
  const propertyId = MODE_BLOCK_PROPERTIES[mode];
  if (!propertyId) return undefined;

  try {
    const typeId = player.getDynamicProperty(propertyId);
    return typeof typeId === "string" && typeId.length > 0 ? typeId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {string} Active geometric placement style.
 */
export function getPlacementStyle(player) {
  try {
    const style = player.getDynamicProperty(PLACEMENT_STYLE_PROPERTY);
    return VALID_PLACEMENT_STYLES.has(style) ? style : PLACEMENT_STYLES.OUTLINE;
  } catch {
    return PLACEMENT_STYLES.OUTLINE;
  }
}

/**
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {string} Inventory region used by random placement.
 */
export function getRandomSource(player) {
  try {
    const source = player.getDynamicProperty(RANDOM_SOURCE_PROPERTY);
    return RANDOM_SOURCE_VALUES.includes(source) ? source : RANDOM_SOURCES.ALL;
  } catch {
    return RANDOM_SOURCES.ALL;
  }
}

/**
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {boolean} Whether compatible placed blocks receive a random rotation.
 */
export function getRandomRotation(player) {
  try {
    return player.getDynamicProperty(RANDOM_ROTATION_PROPERTY) === true;
  } catch {
    return false;
  }
}

/**
 * @param {import("@minecraft/server").Player} player Player changing style.
 * @returns {string} Newly selected style.
 */
function cyclePlacementStyle(player) {
  const styles = Object.values(PLACEMENT_STYLES);
  const current = getPlacementStyle(player);
  const next = styles[(styles.indexOf(current) + 1) % styles.length];
  player.setDynamicProperty(PLACEMENT_STYLE_PROPERTY, next);
  showHint(player, `§aPlacement style: ${STYLE_LABELS[next]}`);
  return next;
}

/**
 * Reads a bounded integer dynamic property with a computed fallback.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @param {string} propertyId Dynamic property id.
 * @param {number} fallback Fallback value.
 * @param {number} maximum Highest accepted value.
 * @returns {number} Normalized integer setting.
 */
function getIntegerSetting(player, propertyId, fallback, maximum) {
  let value;
  try {
    value = player.getDynamicProperty(propertyId);
  } catch {}

  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number >= 1
    ? Math.min(maximum, number)
    : Math.min(maximum, Math.max(1, Math.floor(fallback)));
}

/**
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @param {number} fallback Default length when unset.
 * @returns {number} Selected line length.
 */
export function getLineLength(player, fallback) {
  return getIntegerSetting(player, LINE_LENGTH_PROPERTY, fallback, MAX_PLACEMENT_LIMIT);
}

/**
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @param {number} fallbackLimit Effective placement limit used for defaults.
 * @returns {{width: number, height: number}} Selected wall dimensions.
 */
export function getWallSize(player, fallbackLimit) {
  const defaultWidth = Math.max(1, Math.floor(Math.sqrt(fallbackLimit)));
  const defaultHeight = Math.max(1, Math.ceil(fallbackLimit / defaultWidth));
  return {
    width: getIntegerSetting(player, WALL_WIDTH_PROPERTY, defaultWidth, MAX_SHAPE_SIZE),
    height: getIntegerSetting(player, WALL_HEIGHT_PROPERTY, defaultHeight, MAX_SHAPE_SIZE)
  };
}

/**
 * Reads the effective limit shown when the parameter form first opens.
 *
 * @param {import("@minecraft/server").Player} player Player holding a wand.
 * @returns {number} Current personal or wand-tier limit.
 */
function getPlacementLimitForForm(player) {
  let personalLimit;
  try {
    personalLimit = player.getDynamicProperty(BUILDER_WAND_PERSONAL_LIMIT_PROPERTY);
  } catch {}
  if (Number.isInteger(personalLimit) && personalLimit >= MIN_PLACEMENT_LIMIT) {
    return Math.min(MAX_PLACEMENT_LIMIT, personalLimit);
  }

  try {
    const component = player
      .getComponent("minecraft:inventory")
      ?.container
      ?.getItem(player.selectedSlotIndex ?? 0)
      ?.getComponent(WAND_COMPONENT_ID);
    const params = component?.customComponentParameters?.params;
    const rawLimit = params?.max_placements ?? params?.maxPlacements;
    const tierLimit = Math.floor(Number(rawLimit));
    if (Number.isFinite(tierLimit)) {
      return Math.min(MAX_PLACEMENT_LIMIT, Math.max(MIN_PLACEMENT_LIMIT, tierLimit));
    }
  } catch {}

  return 64;
}

/**
 * Turns a namespaced identifier into readable fallback text.
 *
 * @param {string|undefined} typeId Identifier to format.
 * @returns {string} Readable name.
 */
export function readableTypeName(typeId) {
  if (!typeId) return "Not selected";
  const path = typeId.includes(":") ? typeId.split(":").slice(1).join(":") : typeId;
  return path
    .split("_")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * @param {import("@minecraft/server").Player} player Target player.
 * @param {string} text Action-bar text.
 */
function showHint(player, text) {
  try {
    player.onScreenDisplay?.setActionBar?.(text);
  } catch {}
}

/**
 * Collects inventory items whose type identifiers can resolve to blocks.
 *
 * @param {import("@minecraft/server").Player} player Player to inspect.
 * @returns {{typeId: string, amount: number, localizationKey?: string}[]} Candidate blocks.
 */
function getReplacementCandidates(player) {
  let container;
  try {
    container = player.getComponent("minecraft:inventory")?.container;
  } catch {
    return [];
  }
  if (!container) return [];

  const candidates = new Map();
  for (let slot = 0; slot < container.size; slot++) {
    const stack = container.getItem(slot);
    if (!stack || isBuilderWand(stack)) continue;

    try {
      BlockPermutation.resolve(stack.typeId);
    } catch {
      continue;
    }

    const existing = candidates.get(stack.typeId);
    if (existing) {
      existing.amount += stack.amount;
      continue;
    }

    let localizationKey;
    try {
      localizationKey = stack.localizationKey;
    } catch {}
    candidates.set(stack.typeId, {
      typeId: stack.typeId,
      amount: stack.amount,
      localizationKey
    });
  }

  return [...candidates.values()].sort((a, b) => a.typeId.localeCompare(b.typeId));
}

/**
 * Creates a translated inventory-block label for an action-form button.
 *
 * @param {{typeId: string, amount: number, localizationKey?: string}} candidate Candidate block.
 * @returns {import("@minecraft/server").RawMessage|string} Button label.
 */
function candidateButtonLabel(candidate) {
  return candidate.localizationKey
    ? {
        rawtext: [
          { translate: candidate.localizationKey },
          { text: `\n§8${candidate.typeId} §7×${candidate.amount}` }
        ]
      }
    : `${readableTypeName(candidate.typeId)}\n§8${candidate.typeId} §7×${candidate.amount}`;
}

/**
 * Opens the block picker used by Replace mode.
 *
 * @param {import("@minecraft/server").Player} player Player choosing a block.
 * @returns {Promise<boolean>} Whether a replacement block was selected.
 */
async function showReplacementPicker(player) {
  const candidates = getReplacementCandidates(player);
  if (candidates.length === 0) {
    showHint(player, "§cCarry at least one placeable block to use Replace mode");
    return false;
  }

  while (true) {
    const random = getReplacementRandom(player);
    const form = new ActionFormData()
      .title("Replacement Block")
      .body("Enable Random or choose a fixed replacement block.")
      .button(`${random ? "§a☑ §aRandom" : "§7☐ §eRandom"}\n§7Use the configured inventory source`);

    for (const candidate of candidates) form.button(candidateButtonLabel(candidate));

    const response = await form.show(player);
    if (response.canceled || response.selection === undefined) return false;

    if (response.selection === 0) {
      const enabled = !random;
      player.setDynamicProperty(REPLACEMENT_RANDOM_PROPERTY, enabled);
      player.setDynamicProperty(BUILD_MODE_PROPERTY, BUILD_MODES.REPLACE);
      showHint(player, `§aReplace Random: ${enabled ? "On" : "Off"}`);
      continue;
    }

    const selected = candidates[response.selection - 1];
    if (!selected) return false;

    player.setDynamicProperty(REPLACEMENT_BLOCK_PROPERTY, selected.typeId);
    player.setDynamicProperty(REPLACEMENT_RANDOM_PROPERTY, false);
    player.setDynamicProperty(BUILD_MODE_PROPERTY, BUILD_MODES.REPLACE);
    showHint(player, `§aReplace mode §7• ${readableTypeName(selected.typeId)}`);
    return true;
  }
}

/**
 * Selects the material used by Line, Wall, or Area mode. The first entry preserves
 * the original behavior by inheriting the block targeted during placement.
 *
 * @param {import("@minecraft/server").Player} player Player choosing a material.
 * @param {string} mode Line, Wall, or Area mode.
 * @returns {Promise<boolean>} Whether a material choice was made.
 */
async function showBuildBlockPicker(player, mode) {
  const propertyId = MODE_BLOCK_PROPERTIES[mode];
  if (!propertyId) return false;

  const candidates = getReplacementCandidates(player);
  const form = new ActionFormData()
    .title(`${MODE_LABELS[mode]} Block`)
    .body("Choose the block this mode will place.")
    .button("§eInherit Block\n§7Use the block being looked at");

  for (const candidate of candidates) form.button(candidateButtonLabel(candidate));

  const response = await form.show(player);
  if (response.canceled || response.selection === undefined) return false;

  if (response.selection === 0) {
    player.setDynamicProperty(propertyId, undefined);
    player.setDynamicProperty(BUILD_MODE_PROPERTY, mode);
    showHint(player, `§a${MODE_LABELS[mode]} mode §7• Inherit Block`);
    return true;
  }

  const selected = candidates[response.selection - 1];
  if (!selected) return false;

  player.setDynamicProperty(propertyId, selected.typeId);
  player.setDynamicProperty(BUILD_MODE_PROPERTY, mode);
  showHint(player, `§a${MODE_LABELS[mode]} mode §7• ${readableTypeName(selected.typeId)}`);
  return true;
}

/**
 * Opens the single form containing all numeric Builder Wand parameters.
 *
 * @param {import("@minecraft/server").Player} player Player editing parameters.
 * @returns {Promise<boolean>} Whether parameters were saved.
 */
async function showParametersForm(player) {
  const placementLimit = getPlacementLimitForForm(player);
  const lineLength = getLineLength(player, placementLimit);
  const wallSize = getWallSize(player, placementLimit);
  const randomSourceIndex = Math.max(0, RANDOM_SOURCE_VALUES.indexOf(getRandomSource(player)));
  const randomRotation = getRandomRotation(player);
  const form = new ModalFormData()
    .title("Builder Wand Parameters")
    .slider("Personal placement limit", MIN_PLACEMENT_LIMIT, MAX_PLACEMENT_LIMIT, {
      defaultValue: placementLimit,
      valueStep: 1
    })
    .slider("Line length", MIN_SHAPE_SIZE, MAX_PLACEMENT_LIMIT, {
      defaultValue: lineLength,
      valueStep: 1
    })
    .slider("Wall width", MIN_SHAPE_SIZE, MAX_SHAPE_SIZE, {
      defaultValue: wallSize.width,
      valueStep: 1
    })
    .slider("Wall height", MIN_SHAPE_SIZE, MAX_SHAPE_SIZE, {
      defaultValue: wallSize.height,
      valueStep: 1
    })
    .dropdown("Random block source", RANDOM_SOURCE_LABELS, {
      defaultValueIndex: randomSourceIndex
    })
    .toggle("Randomize block rotation (except fences, glass panes and walls)", {
      defaultValue: randomRotation
    })
    .submitButton("Save Parameters");

  const response = await form.show(player);
  if (response.canceled || !response.formValues) return false;

  const [nextLimit, nextLineLength, nextWallWidth, nextWallHeight, nextRandomSourceIndex, nextRandomRotation] = response.formValues;
  const values = [nextLimit, nextLineLength, nextWallWidth, nextWallHeight, nextRandomSourceIndex];
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value)) ||
    typeof nextRandomRotation !== "boolean") return false;

  const savedLimit = Math.min(MAX_PLACEMENT_LIMIT, Math.max(MIN_PLACEMENT_LIMIT, Math.floor(nextLimit)));
  const savedLineLength = Math.min(MAX_PLACEMENT_LIMIT, Math.max(MIN_SHAPE_SIZE, Math.floor(nextLineLength)));
  const savedWallWidth = Math.min(MAX_SHAPE_SIZE, Math.max(MIN_SHAPE_SIZE, Math.floor(nextWallWidth)));
  const savedWallHeight = Math.min(MAX_SHAPE_SIZE, Math.max(MIN_SHAPE_SIZE, Math.floor(nextWallHeight)));
  player.setDynamicProperty(BUILDER_WAND_PERSONAL_LIMIT_PROPERTY, savedLimit);
  player.setDynamicProperty(LINE_LENGTH_PROPERTY, savedLineLength);
  player.setDynamicProperty(WALL_WIDTH_PROPERTY, savedWallWidth);
  player.setDynamicProperty(WALL_HEIGHT_PROPERTY, savedWallHeight);
  const savedRandomSource = RANDOM_SOURCE_VALUES[Math.floor(nextRandomSourceIndex)] ?? RANDOM_SOURCES.ALL;
  player.setDynamicProperty(RANDOM_SOURCE_PROPERTY, savedRandomSource);
  player.setDynamicProperty(RANDOM_ROTATION_PROPERTY, nextRandomRotation);
  showHint(
    player,
    `§aParameters saved §7• Limit ${savedLimit} • Line ${savedLineLength} • Wall ${savedWallWidth}×${savedWallHeight} • Random ${RANDOM_SOURCE_LABELS[RANDOM_SOURCE_VALUES.indexOf(savedRandomSource)]} • Rotation ${nextRandomRotation ? "On" : "Off"}`
  );
  return true;
}

/**
 * Opens the Builder Wand mode selector.
 *
 * @param {import("@minecraft/server").Player} player Player opening the form.
 */
async function showModeForm(player) {
  const playerId = player.id;
  try {
    const currentMode = getBuildMode(player);
    const replacement = getReplacementBlockType(player);
    const replacementRandom = getReplacementRandom(player);
    const placementLimit = getPlacementLimitForForm(player);
    const lineLength = getLineLength(player, placementLimit);
    const wallSize = getWallSize(player, placementLimit);
    const lineBlock = getBuildBlockType(player, BUILD_MODES.LINE);
    const wallBlock = getBuildBlockType(player, BUILD_MODES.WALL);
    const areaBlock = getBuildBlockType(player, BUILD_MODES.AREA);
    const fillBlock = getBuildBlockType(player, BUILD_MODES.FILL);
    const placementStyle = getPlacementStyle(player);
    const randomSource = getRandomSource(player);
    const randomRotation = getRandomRotation(player);
    const selected = (mode) => currentMode === mode ? "§a✓ §r" : "";
    const form = new ActionFormData()
      .title("Builder Wand Mode")
      .body(
        `Current mode: §e${MODE_LABELS[currentMode]}§r • Style: §e${STYLE_LABELS[placementStyle]}§r\n` +
        `Random source: §e${RANDOM_SOURCE_LABELS[RANDOM_SOURCE_VALUES.indexOf(randomSource)]}§r\n` +
        `Replacement: §e${replacementRandom ? "Random" : readableTypeName(replacement)}§r\n§7Hit a block to cycle geometric placement style.`
      )
      .button(`${selected(BUILD_MODES.SURFACE)}Surface\n§7Extend a connected face`)
      .button(`${selected(BUILD_MODES.LINE)}Line\n§7${lineBlock ? readableTypeName(lineBlock) : "Inherit Block"}`)
      .button(`${selected(BUILD_MODES.WALL)}Wall\n§7${wallBlock ? readableTypeName(wallBlock) : "Inherit Block"}`)
      .button(`${selected(BUILD_MODES.AREA)}Area\n§7${areaBlock ? readableTypeName(areaBlock) : "Inherit Block"}`)
      .button(`${selected(BUILD_MODES.FILL)}Fill\n§7${fillBlock ? readableTypeName(fillBlock) : "Inherit Block"}`)
      .button(`${selected(BUILD_MODES.REPLACE)}Replace\n§7${replacementRandom ? "Random" : readableTypeName(replacement)}`)
      .button(`Parameters\n§7Limit ${placementLimit} • Line ${lineLength} • Wall ${wallSize.width}×${wallSize.height} • Rotation ${randomRotation ? "On" : "Off"}`);

    const response = await form.show(player);
    if (response.canceled || response.selection === undefined) return;

    if (response.selection === 6) {
      await showParametersForm(player);
      return;
    }

    const modes = [
      BUILD_MODES.SURFACE,
      BUILD_MODES.LINE,
      BUILD_MODES.WALL,
      BUILD_MODES.AREA,
      BUILD_MODES.FILL,
      BUILD_MODES.REPLACE
    ];
    const mode = modes[response.selection];
    if (!mode) return;

    if (mode === BUILD_MODES.REPLACE) {
      await showReplacementPicker(player);
      return;
    }

    if (mode === BUILD_MODES.LINE || mode === BUILD_MODES.WALL ||
      mode === BUILD_MODES.AREA || mode === BUILD_MODES.FILL) {
      await showBuildBlockPicker(player, mode);
      return;
    }

    player.setDynamicProperty(BUILD_MODE_PROPERTY, mode);
    showHint(player, `§aBuilder Wand mode: ${MODE_LABELS[mode]}`);
  } catch {
    showHint(player, "§cCould not open the Builder Wand mode selector");
  } finally {
    openFormsByPlayerId.delete(playerId);
  }
}

/**
 * Checks that a swing did not target a reachable block or meaningful entity.
 *
 * @param {import("@minecraft/server").Player} player Player who swung.
 * @returns {boolean} Whether the swing was performed into empty air.
 */
function isAirSwing(player) {
  try {
    if (player.getBlockFromViewDirection({
      maxDistance: INTERACTION_REACH,
      includeLiquidBlocks: false,
      includePassableBlocks: false
    })?.block) return false;
  } catch {}

  try {
    return !player.getEntitiesFromViewDirection({ maxDistance: INTERACTION_REACH })
      .some(({ entity }) => {
        const typeId = entity?.typeId;
        return typeId &&
          typeId !== OUTLINE_ENTITY_ID &&
          typeId !== "minecraft:item" &&
          typeId !== "minecraft:arrow";
      });
  } catch {
    return true;
  }
}

world.afterEvents.playerSwingStart.subscribe((event) => {
  const { player } = event;
  if (!isBuilderWand(event.heldItemStack)) return;

  const mode = getBuildMode(player);
  const usesPlacementStyle = mode === BUILD_MODES.LINE ||
    mode === BUILD_MODES.WALL ||
    mode === BUILD_MODES.AREA;
  if (usesPlacementStyle && event.swingSource === EntitySwingSource.Mine) {
    const lastCycleTick = lastStyleCycleTickByPlayerId.get(player.id) ?? -20;
    if (system.currentTick - lastCycleTick >= 6) {
      lastStyleCycleTickByPlayerId.set(player.id, system.currentTick);
      cyclePlacementStyle(player);
    }
    return;
  }

  if (!player?.isSneaking) return;
  if (event.swingSource !== EntitySwingSource.Attack && event.swingSource !== EntitySwingSource.None) return;
  if (!isAirSwing(player) || openFormsByPlayerId.has(player.id)) return;

  openFormsByPlayerId.add(player.id);
  system.run(() => void showModeForm(player));
});
