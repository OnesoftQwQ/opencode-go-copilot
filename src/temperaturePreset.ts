import * as vscode from "vscode";
import type { ModelPreset, ModelPresetValues, OpenCodeGoModelItem } from "./types";

/** Use the provider's sampling defaults. */
export const DEFAULT_PRESET_ID = "default";

/** Resolve the preset catalog and sampling values for one model. */
export function getModelPresets(modelId: string): ModelPreset[] {
    const config = vscode.workspace.getConfiguration();
    const catalog = config.get<ModelPreset[]>("opencodego.modelPresets", []);
    const values = config.get<Record<string, Record<string, ModelPresetValues>>>("opencodego.modelPresetValues", {});
    const presets = new Map<string, ModelPreset>([
        [DEFAULT_PRESET_ID, { id: DEFAULT_PRESET_ID, label: "Default" }],
    ]);
    for (const preset of catalog) {
        if (typeof preset?.id !== "string" || !preset.id.trim() || typeof preset.label !== "string") continue;
        if (preset.id === DEFAULT_PRESET_ID) {
            presets.set(preset.id, { id: preset.id, label: preset.label });
            continue;
        }
        if (presets.has(preset.id)) continue;

        const merged = { ...preset, ...values?.["*"]?.[preset.id], ...values?.[modelId]?.[preset.id] };
        const { temperature, top_p } = merged;
        presets.set(preset.id, {
            id: preset.id,
            label: preset.label,
            temperature: typeof temperature === "number" && temperature >= 0 && temperature <= 2 ? temperature : undefined,
            top_p: typeof top_p === "number" && top_p >= 0 && top_p <= 1 ? top_p : undefined,
        });
    }
    return [...presets.values()];
}

/** Apply the model's selected sampling preset to a chat request. */
export function applyTemperaturePreset(model: OpenCodeGoModelItem, presetId: unknown): void {
    const preset = model.supportsTemperature !== false && typeof presetId === "string" && presetId !== DEFAULT_PRESET_ID
        ? getModelPresets(model.id).find(({ id }) => id === presetId)
        : undefined;
    model.temperature = preset?.temperature;
    model.top_p = preset?.top_p;

    // These DeepSeek routes only honor each sampling parameter in the documented mode.
    if (model.id === "deepseek-v4.1-flash" || model.id === "deepseek-v4-flash") {
        if (model.enable_thinking) model.temperature = undefined;
        else model.top_p = undefined;
    }
    if (model.id === "deepseek-v4-pro" && model.enable_thinking) {
        model.temperature = undefined;
        model.top_p = undefined;
    }
}
