import {mat4} from 'gl-matrix';
import {Color} from '@maplibre/maplibre-gl-style-spec';
import {DepthMode} from '../depth_mode';
import {StencilMode} from '../stencil_mode';
import {CullFaceMode} from '../cull_face_mode';
import {mercatorZfromAltitude} from '../../geo/mercator_coordinate';
import {clamp} from '../../util/util';
import {modelUniformValues} from '../program/model_program';
import {coverSignature, readModelPlacements} from '../../render/model/model_placement';
import {buildModelGeometry} from '../../render/model/model_geometry';
import {ModelBloom} from '../../render/model/model_bloom';
import {ModelGroundHalo} from '../../render/model/model_ground_halo';

import type {Painter, RenderOptions} from '../../render/painter';
import type {TileManager} from '../../tile/tile_manager';
import type {ModelStyleLayer} from '../../style/style_layer/model_style_layer';
import type {OverscaledTileID} from '../../tile/tile_id';
import type {PlacedInstance} from '../../render/model/model_placement';
import type {BuiltModels, BuiltGroup, BuiltPart} from '../../render/model/model_geometry';
import type {Mesh} from '../../render/mesh';
import type {Context} from '../context';
import type {Texture, TextureFilter, TextureWrap} from '../texture';

// Grow/fade zoom band, verbatim from native `building_extrusion_zoom_ramp.hpp`:
// models rise from the ground over [14, 15] (z-scale) so they stay in sync with
// the fill-extrusion height reveal, with a shorter alpha fade over [14, 14.6]
// (a mesh collapsed onto the ground plane at grow~0 has coplanar, z-fighting
// faces and must fade in). Both ends are integer-aligned deliberately.
const GROW_ZOOM_START = 14.0;
const GROW_ZOOM_END = 15.0;
const FADE_ZOOM_END = 14.6;

function growFactor(zoom: number): number {
    return clamp((zoom - GROW_ZOOM_START) / (GROW_ZOOM_END - GROW_ZOOM_START), 0, 1);
}
function fadeFactor(zoom: number): number {
    return clamp((zoom - GROW_ZOOM_START) / (FADE_ZOOM_END - GROW_ZOOM_START), 0, 1);
}

/**
 * Test/determinism knob (the web analogue of native's `MLN_MODEL_NO_DEBOUNCE`):
 * when true, the one-frame rebuild debounce is disabled so a placement rebuild
 * happens the same frame the cover changes. Not style surface — render tests and
 * demos set it for deterministic screenshots.
 */
let modelNoDebounce = false;
export function setModelNoDebounce(value: boolean) {
    modelNoDebounce = value;
}

type ModelRenderState = {
    /** The context that holds the resources below. They are lost with it. */
    context: Context;
    built: BuiltModels | null;
    builtCoverSig: string | null;
    lastCoverSig: string | null;
    placementKey: string | null;
    featureCount: number;
    registryVersion: number;
    /** The last placement set, retained so the selected instance can be re-baked
     * into its own silhouette geometry on selection change (fork-internal bloom). */
    instances: PlacedInstance[];
    /** Increments on every base-geometry rebuild; the selection silhouette
     * re-bakes when its epoch falls behind (placements may have moved). */
    builtEpoch: number;
    // ── Fork-internal (HataHub) selection-bloom fields ──
    /** The feature id whose silhouette `selectionBuilt` currently holds. */
    selectionId: string | number | null;
    /** The `builtEpoch` the current `selectionBuilt` was baked against. */
    selectionEpoch: number;
    /** One-instance baked geometry for the selected feature's silhouette, or null. */
    selectionBuilt: BuiltModels | null;
    /** The selected instance's placement (anchor presence gate), for the ground halo. */
    selectionInstance: PlacedInstance | null;
    /** The post-process (half-res mask target + composite program), lazily created. */
    bloom: ModelBloom | null;
    /** The gold ground disc pooled under the selected model (fork-internal), lazily created. */
    groundHalo: ModelGroundHalo | null;
};

const renderStates = new WeakMap<ModelStyleLayer, ModelRenderState>();

function getState(layer: ModelStyleLayer, context: Context): ModelRenderState {
    let state = renderStates.get(layer);
    if (state?.context !== context) {
        state = {
            context,
            built: null, builtCoverSig: null, lastCoverSig: null, placementKey: null,
            featureCount: 0, registryVersion: -1, instances: [], builtEpoch: 0,
            selectionId: null, selectionEpoch: -1, selectionBuilt: null, selectionInstance: null,
            bloom: null, groundHalo: null
        };
        renderStates.set(layer, state);
    }
    return state;
}

export function drawModel(painter: Painter, tileManager: TileManager, layer: ModelStyleLayer, coords: OverscaledTileID[], _renderOptions: RenderOptions) {
    // Only ever draws in the translucent (depth-correct 3D) pass.
    if (painter.renderPass !== 'translucent') return;

    const opacity = layer.paint.get('model-opacity');
    if (opacity <= 0) return;

    const modelManager = painter.style.modelManager;
    const state = getState(layer, painter.context);
    const registryVersion = modelManager.version;

    ensureGeometry(painter, tileManager, layer, coords, state, registryVersion);

    if (!state.built || state.built.groups.length === 0) {
        // Nothing to draw — also drop any lingering selection geometry.
        if (state.bloom) state.bloom.reset();
        if (state.groundHalo) state.groundHalo.reset();
        return;
    }

    // Fork-internal (HataHub): selection cues. The SCREEN-SPACE bloom draws UNDER
    // the models (before `drawGroups`); the GROUND HALO draws AFTER them (so the
    // model body occludes the disc centre). Both are gated to the selected instance.
    const selectionActive = ensureSelection(painter, layer, state);
    if (selectionActive) {
        const bloom = (state.bloom ||= new ModelBloom());
        // 1. Half-res white silhouette mask of the selected instance.
        const prev = bloom.beginSilhouette(painter);
        drawSilhouette(painter, layer, state.selectionBuilt, bloom);
        bloom.endSilhouette(painter, prev);
        // 2. Composite the blurred, breathing #FDB912 halo onto the main target.
        bloom.composite(painter, opacity);
        // 3. Breathe: request the next frame so the pulse animates. This loop runs
        //    ONLY while something is selected — deselecting stops it, so an idle
        //    map with no selection issues zero repaints.
        painter.style.map.triggerRepaint();
    } else {
        if (state.bloom) state.bloom.reset();
        if (state.groundHalo) state.groundHalo.reset();
    }

    drawGroups(painter, layer, state.built, opacity);

    // Gold ground disc pooled under the selected model — drawn AFTER the bodies so
    // the depth-written geometry occludes the disc centre and only the rings around
    // the footprint show (the mobile app's ground glow-rings: fixed 105/85/68 m
    // circles, NOT footprint-scaled). Complements the screen-space bloom above.
    if (selectionActive && state.selectionInstance) {
        const group = state.selectionBuilt.groups[0];
        const halo = (state.groundHalo ||= new ModelGroundHalo());
        halo.draw(painter, layer, group.anchorFx, group.anchorFy, group.lat0, opacity);
    }
}

/**
 * Fork-internal (HataHub): reconcile the selection silhouette geometry with the
 * current `map.setModelSelection(...)` id. Re-bakes a ONE-instance
 * `BuiltModels` for the selected feature whenever the selection changes or the
 * base geometry rebuilt under it (placements may have moved). Returns whether a
 * drawable silhouette exists for this frame.
 */
function ensureSelection(painter: Painter, _layer: ModelStyleLayer, state: ModelRenderState): boolean {
    const selectedId = painter.style.getModelSelection();
    const needsRebuild = selectedId !== state.selectionId || state.selectionEpoch !== state.builtEpoch;

    if (needsRebuild) {
        if (state.selectionBuilt) {
            state.selectionBuilt.destroy();
            state.selectionBuilt = null;
        }
        state.selectionInstance = null;
        if (selectedId !== null) {
            const chosen = state.instances.filter(
                (inst) => inst.featureId !== undefined && String(inst.featureId) === String(selectedId)
            );
            if (chosen.length > 0) {
                state.selectionBuilt = buildModelGeometry(painter.context, chosen, painter.style.modelManager);
                state.selectionInstance = chosen[0];
            }
        }
        state.selectionId = selectedId;
        state.selectionEpoch = state.builtEpoch;
    }

    return !!state.selectionBuilt && state.selectionBuilt.groups.length > 0;
}

/**
 * Fork-internal (HataHub): draw the selected instance's model parts SOLID WHITE
 * into the currently-bound (half-res) mask target, reusing the `model` program
 * and the per-frame group matrix (so the silhouette tracks the model's grow ramp
 * exactly). Flat (untextured) white → the fragment outputs `u_color`; unblended
 * Replace → any covered texel becomes (1,1,1,1); coverage is read from `.r`.
 * Contact shadows are intentionally excluded — only the model body silhouettes.
 */
function drawSilhouette(painter: Painter, layer: ModelStyleLayer, built: BuiltModels, bloom: ModelBloom) {
    const context = painter.context;
    const transform = painter.transform;
    const worldSize = transform.worldSize;
    const grow = growFactor(transform.zoom);
    const program = painter.useProgram('model', null, true);

    for (const group of built.groups) {
        const matrix = groupMatrix(mat4.create(), transform.modelViewProjectionMatrix, group, worldSize, grow);
        for (const part of group.parts) {
            drawMesh(
                program, context, painter, layer, part.mesh, matrix,
                bloom.silhouetteColor, false,
                bloom.silhouetteDepthMode, bloom.silhouetteStencilMode, bloom.silhouetteColorMode
            );
        }
    }
}

/**
 * Rebuild the baked geometry only when it can have changed: a different cover
 * (FNV early-out), a different placement set, or a registry change (a model
 * finished loading). A cover still churning under fast camera motion debounces
 * one frame — the existing world-anchored geometry keeps rendering meanwhile.
 */
function ensureGeometry(
    painter: Painter,
    tileManager: TileManager,
    layer: ModelStyleLayer,
    coords: OverscaledTileID[],
    state: ModelRenderState,
    registryVersion: number
) {
    const coverSig = coverSignature(coords);
    const sourceSame = registryVersion === state.registryVersion;

    // Nothing changed since the last build — draw the cached geometry.
    if (state.built && coverSig === state.builtCoverSig && sourceSame) return;

    // Debounce: cover is still moving and the registry is unchanged — hold the
    // existing (world-anchored, still-correct) geometry one more frame.
    if (!modelNoDebounce && sourceSame && state.built && coverSig !== state.lastCoverSig) {
        state.lastCoverSig = coverSig;
        return;
    }
    state.lastCoverSig = coverSig;

    const placements = readModelPlacements(coords, tileManager, layer, painter.style._availableImages || []);
    const changed = !state.built ||
        placements.placementKey !== state.placementKey ||
        placements.instances.length !== state.featureCount ||
        registryVersion !== state.registryVersion;

    if (changed) {
        if (state.built) state.built.destroy();
        state.built = buildModelGeometry(painter.context, placements.instances, painter.style.modelManager);
        state.placementKey = placements.placementKey;
        state.featureCount = placements.instances.length;
        state.instances = placements.instances;
        // A rebuild may have moved/added/removed placements: force the selection
        // silhouette to re-bake against the fresh instance set (fork-internal).
        state.builtEpoch++;
    }
    state.builtCoverSig = coverSig;
    state.registryVersion = registryVersion;
}

function drawGroups(painter: Painter, layer: ModelStyleLayer, built: BuiltModels, opacity: number) {
    const context = painter.context;
    const gl = context.gl;
    const transform = painter.transform;
    const zoom = transform.zoom;
    const worldSize = transform.worldSize;
    const grow = growFactor(zoom);
    const fade = fadeFactor(zoom);

    const program = painter.useProgram('model', null, true);
    const colorMode = painter.colorModeForRenderPass();
    const stencilMode = StencilMode.disabled;
    const depthModelParts = new DepthMode(gl.LEQUAL, DepthMode.ReadWrite, painter.depthRangeFor3D);
    // Contact shadows test depth (so terrain/buildings occlude them) but do not
    // write it, so they never occlude the models drawn on top.
    const depthShadow = new DepthMode(gl.LEQUAL, DepthMode.ReadOnly, painter.depthRangeFor3D);

    // Known limitation (parity-consistent with native): model geometry is placed
    // against the mercator ground plane and is NOT draped onto 3D terrain — a model
    // over an elevated tile floats at sea-level z rather than following the terrain
    // mesh. Native's model layer has the same behavior (its geometry tweaker uses the
    // flat nearClippedProjMatrix, no terrain elevation sample), so this is a shared
    // parity gap to close in both renderers together, not a gl-js-only regression.

    for (const group of built.groups) {
        const matrix = groupMatrix(mat4.create(), transform.modelViewProjectionMatrix, group, worldSize, grow);

        // Contact shadow first (premultiplied black, deepening on the grow ramp).
        if (group.shadow && group.shadowTexture) {
            bindTexture(context, group.shadowTexture, gl.LINEAR, gl.CLAMP_TO_EDGE);
            const shadowColor = new Color(grow, grow, grow, grow, true);
            // The shadow quad's z-scale is a fixed 1.0, NOT the grow ramp: native's
            // shadow tweaker uses `scale(pxPerMeter, pxPerMeter, 1.0)` while its model
            // tweaker uses `scale(pxPerMeter, pxPerMeter, zoomGrow(zoom))`
            // (render_model_layer.cpp:366 vs the parts tweaker). Only the shadow's
            // *color* deepens on the grow ramp (shadowColor above); its near-ground
            // zLift must not be pulled toward the plane by grow. Above z15 grow==1.0
            // so this is a no-op at the render-golden camera, but it matches native
            // across the [14,15] grow band where the two z-scales diverge.
            const shadowMatrix = groupMatrix(mat4.create(), transform.modelViewProjectionMatrix, group, worldSize, 1);
            drawMesh(program, context, painter, layer, group.shadow, shadowMatrix, shadowColor, true, depthShadow, stencilMode, colorMode);
        }

        for (const part of group.parts) {
            let color: Color;
            if (part.textured) {
                bindTexture(context, part.texture, part.nearest ? gl.NEAREST : gl.LINEAR, part.nearest ? gl.CLAMP_TO_EDGE : gl.REPEAT, part.nearest ? null : gl.LINEAR_MIPMAP_NEAREST);
                color = new Color(fade, fade, fade, opacity * fade, true);
            } else {
                const c = part.color;
                color = new Color(c[0] * fade, c[1] * fade, c[2] * fade, c[3] * opacity * fade, true);
            }
            drawMesh(program, context, painter, layer, part.mesh, matrix, color, part.textured, depthModelParts, stencilMode, colorMode);
        }
    }
}

/**
 * Per-frame group matrix: baked ground-meters (relative to the group anchor)
 * → clip. Anchor → world pixels via `worldSize`; meters → world pixels (x/y)
 * via `pxPerMeter` at the anchor latitude; z stays meters (the MVP matrix bakes
 * the meters→clip z scale) and is scaled by the grow ramp so the model rises.
 * Ported from native's per-frame tweaker in `render_model_layer.cpp`.
 */
function groupMatrix(out: mat4, viewProj: mat4, group: BuiltGroup, worldSize: number, grow: number): mat4 {
    const pxPerMeter = mercatorZfromAltitude(1, group.lat0) * worldSize;
    mat4.translate(out, viewProj, [group.anchorFx * worldSize, group.anchorFy * worldSize, 0]);
    mat4.scale(out, out, [pxPerMeter, pxPerMeter, grow]);
    return out;
}

function bindTexture(context: Context, texture: Texture, filter: TextureFilter, wrap: TextureWrap, minFilter?: TextureFilter | null) {
    context.activeTexture.set(context.gl.TEXTURE0);
    texture.bind(filter, wrap, minFilter);
}

function drawMesh(
    program: ReturnType<Painter['useProgram']>,
    context: Painter['context'],
    painter: Painter,
    layer: ModelStyleLayer,
    mesh: Mesh,
    matrix: mat4,
    color: Color,
    textured: boolean,
    depthMode: Readonly<DepthMode>,
    stencilMode: Readonly<StencilMode>,
    colorMode: ReturnType<Painter['colorModeForRenderPass']>
) {
    const uniforms = modelUniformValues(matrix, color, textured);
    program.draw(
        context, context.gl.TRIANGLES, depthMode, stencilMode, colorMode, CullFaceMode.disabled,
        uniforms, null, undefined, layer.id, mesh.vertexBuffer, mesh.indexBuffer, mesh.segments,
        layer.paint, painter.transform.zoom
    );
}

// Keep the linter aware these BuiltPart fields are used above.
export type {BuiltPart};
