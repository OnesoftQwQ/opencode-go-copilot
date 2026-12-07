/**
 * Guards the temperature/top_p request contract (issues #151, #152).
 *
 * Issue #151: OpenCode v2 no longer sends a temperature, so the extension's
 * default preset must leave both parameters out and let each model use its
 * own provider default.
 *
 * Issue #152: the serving route may reject the parameter
 * ("Unsupported parameter: 'temperature' is not supported with this model")
 * even when the catalog advertises support — gpt-6-luna does. Per-model
 * overrides must therefore win over the catalog.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const originalLoad = Module._load;
const presets = [
    { id: "default", label: "Default", temperature: 2, top_p: 1 },
    { id: "precise", label: "Precise", temperature: 0 },
    { id: "balanced", label: "Balanced", temperature: 1, top_p: 0.9 },
];
const settings = {
    "opencodego.modelPresets": presets,
    "opencodego.modelPresetValues": {
        "*": { balanced: { top_p: 0.97 } },
        "deepseek-v4.1-flash": { balanced: { temperature: 0.65 } },
        "deepseek-v4-pro": { balanced: { top_p: null } },
    },
};

const vscodeShim = {
    env: { language: "en" },
    workspace: {
        getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }),
    },
    window: {
        createOutputChannel: () => ({
            debug() {},
            info() {},
            warn() {},
            error() {},
            dispose() {},
        }),
    },
};

Module._load = function (request, parent, isMain) {
    if (request === "vscode") {
        return vscodeShim;
    }
    // The extension builds its dispatcher on the bundled undici; route those
    // requests through the global fetch stub installed by this script so the
    // checks stay offline.
    if (request === "undici") {
        return {
            Agent: class {},
            ProxyAgent: class {},
            fetch: (url, init) => globalThis.fetch(url, init),
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

// Serve a catalog that (like the real models.dev data) advertises temperature
// support for the GPT Luna models, so the override path is what the assertions
// cover. Both are served over the Responses protocol, where the parameter is
// rejected with 400 (verified against the live API).
const LUNA_MODELS = ["gpt-5.6-luna", "gpt-6-luna"];
const lunaEntry = (id) => ({
    id,
    name: id === "gpt-6-luna" ? "GPT-6 Luna" : "GPT-5.6 Luna",
    reasoning: true,
    tool_call: true,
    temperature: true,
    limit: { context: 1050000, output: 128000 },
});

const catalog = {
    models: Object.fromEntries(LUNA_MODELS.map((id) => ["openai/" + id, lunaEntry(id)])),
    providers: {
        "opencode-go": {
            id: "opencode-go",
            api: "https://opencode.ai/zen/go/v1/",
            name: "OpenCode Go",
            models: Object.fromEntries(LUNA_MODELS.map((id) => [id, lunaEntry(id)])),
        },
    },
};

globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => JSON.stringify(catalog),
});

try {
    require("../out/logger.js").logger.init();

    const { ensureModelsDevLoaded } = require("../out/modelsDev.js");
    await ensureModelsDevLoaded();

    const { buildCatalogModelInfo, getCatalogModelConfig } = require("../out/catalogModels.js");
    const { applyTemperaturePreset, DEFAULT_PRESET_ID, getModelPresets } = require("../out/temperaturePreset.js");
    const { OpenaiApi } = require("../out/openai/openaiApi.js");
    const { ResponsesApi } = require("../out/openai/responsesApi.js");
    const { AnthropicApi } = require("../out/anthropic/anthropicApi.js");

    // ── Issue #152: the GPT Luna models never receive temperature/top_p ──
    for (const modelId of LUNA_MODELS) {
        const luna = getCatalogModelConfig(modelId);
        assert.equal(luna.supportsTemperature, false, modelId + ": override must beat the catalog");

        const lunaWithPreset = { ...luna, temperature: 0, top_p: 0.9 };
        applyTemperaturePreset(lunaWithPreset, "balanced");
        assert.equal(lunaWithPreset.temperature, undefined, modelId);
        assert.equal(lunaWithPreset.top_p, undefined, modelId);
        assert.equal(buildCatalogModelInfo("opencode-go", modelId).configurationSchema.properties.modelPreset, undefined);

        const chatBody = new OpenaiApi(modelId).prepareRequestBody(
            { model: modelId, messages: [], stream: true },
            lunaWithPreset,
        );
        assert.equal("temperature" in chatBody, false, modelId + ": chat completion temperature");

        const responsesBody = new ResponsesApi(modelId).prepareRequestBody(
            { model: modelId, input: [], stream: true, store: false },
            lunaWithPreset,
        );
        assert.equal("temperature" in responsesBody, false, modelId + ": responses temperature");

        const anthropicBody = new AnthropicApi(modelId).prepareRequestBody(
            { max_tokens: 4096, messages: [] },
            lunaWithPreset,
        );
        assert.equal("temperature" in anthropicBody, false, modelId + ": anthropic temperature");
    }

    // ── Issue #151: the default preset sends nothing ──
    const flashId = "deepseek-v4.1-flash";
    const proId = "deepseek-v4-pro";
    const otherId = "other-model";
    const schema = buildCatalogModelInfo("opencode-go", flashId).configurationSchema.properties;
    assert.ok(schema.reasoningEffort.enum.includes("none"));
    assert.ok(!schema.reasoningEffort.enum.includes("disabled"));
    assert.deepEqual(schema.modelPreset.enum, ["default", "precise", "balanced"]);
    assert.equal(schema.modelPreset.default, DEFAULT_PRESET_ID);
    assert.equal(schema.modelPreset.enumDescriptions[2], "temperature 0.65 · top_p 0.97");

    const bodyFor = (id, presetId, enable_thinking) => {
        const model = { id, owned_by: "opencode", enable_thinking, temperature: 0, top_p: 1 };
        applyTemperaturePreset(model, presetId);
        return new OpenaiApi(id).prepareRequestBody({}, model);
    };
    for (const presetId of [DEFAULT_PRESET_ID, undefined, "no-such-preset"]) {
        const body = bodyFor(flashId, presetId, false);
        assert.equal("temperature" in body, false);
        assert.equal("top_p" in body, false);
    }
    const flashOff = bodyFor(flashId, "balanced", false);
    assert.deepEqual(flashOff.thinking, { type: "disabled" });
    assert.equal(flashOff.temperature, 0.65);
    assert.equal("top_p" in flashOff, false);
    const flashOn = bodyFor(flashId, "balanced", true);
    assert.equal("temperature" in flashOn, false);
    assert.equal(flashOn.top_p, 0.97);

    const proOff = bodyFor(proId, "balanced", false);
    assert.equal(proOff.temperature, 1);
    assert.equal("top_p" in proOff, false, "per-model null clears the wildcard value");
    const proOn = bodyFor(proId, "balanced", true);
    assert.equal("temperature" in proOn, false);
    assert.equal("top_p" in proOn, false);
    assert.equal(bodyFor(otherId, "precise", false).temperature, 0);
    assert.equal(bodyFor(otherId, "balanced", false).temperature, 1);
    assert.equal(bodyFor(otherId, "balanced", false).top_p, 0.97);
    assert.equal(getModelPresets(flashId)[0].temperature, undefined);

    console.log("test-temperature-preset: ok");
} catch (error) {
    console.error(error);
    process.exitCode = 1;
} finally {
    Module._load = originalLoad;
}
