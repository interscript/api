/**
 * The neural model index: a generated projection of interscript-ml's
 * models.yaml (the IMF v1 contract). Regenerate with
 * `npm run gen:models` from a checkout of interscript/interscript-ml.
 */
import index from "./generated/models.json";
const data = index;
export function listModels() {
    return data.models;
}
/** The current id for `id`: itself, or its rename target. */
export function resolveModelId(id) {
    return data.aliases?.[id] ?? id;
}
export function getModel(id) {
    const current = resolveModelId(id);
    return data.models.find((m) => m.id === current);
}
export const MODELS_INDEX_VERSION = data.version;
