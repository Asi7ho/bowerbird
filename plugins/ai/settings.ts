// AI — settings. The provider, the API key and the model.
//
// The key is the only secret. It lives in the main process,
// never in the renderer: the settings UI writes it through
// api.ai.setKey (write-only) and checks it with
// api.ai.hasKey, and ai-chat reads it from the main
// process's own store. A plugin runs in the same renderer
// as the app and can call the bridge directly, so a key the
// renderer held could be read by any plugin. The provider
// and model are plain settings. The key is never shown back
// — the settings only say whether one is saved.
import type { PluginContext } from "bowerbird-plugin-api";

interface Provider {
  id: string;
  label: string;
  base: string;
  defaultModel: string;
}

// The main process allowlists these bases in
// electron/ai-allowlist.ts — keep the two in sync;
// tests/unit/ai-allowlist.test.ts checks it.
export const PROVIDERS: Provider[] = [
  { id: "openai", label: "OpenAI", base: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini" },
  { id: "ollama", label: "Ollama Cloud", base: "https://ollama.com/v1", defaultModel: "gpt-oss:120b" },
  // The rest all speak OpenAI-compatible chat completions with a
  // Bearer key, so they are just a base URL and a default model —
  // no new request shape. Anthropic (Claude) is the exception:
  // its API is a different shape (/v1/messages, x-api-key), so it
  // would need its own path in the main process, not a list entry.
  { id: "gemini", label: "Google Gemini", base: "https://generativelanguage.googleapis.com/v1beta/openai/", defaultModel: "gemini-2.5-flash" },
  { id: "grok", label: "xAI Grok", base: "https://api.x.ai/v1", defaultModel: "grok-4" },
  { id: "deepseek", label: "DeepSeek", base: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat" },
  { id: "mistral", label: "Mistral", base: "https://api.mistral.ai/v1", defaultModel: "mistral-small-latest" },
  { id: "openrouter", label: "OpenRouter", base: "https://openrouter.ai/api/v1", defaultModel: "openai/gpt-4o-mini" },
];

function providerById(id: string): Provider {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[0];
}

interface AiConfig {
  base: string;
  model: string;
}

const PROVIDER_KEY = "provider";
const MODEL_KEY = "model";

export async function getConfig(api: PluginContext): Promise<AiConfig | null> {
  const providerId = (await api.storage.get(PROVIDER_KEY)) as string | undefined;
  const provider = providerById(typeof providerId === "string" ? providerId : "openai");
  if (!(await hasKey(api))) return null;
  const model = (await api.storage.get(MODEL_KEY)) as string | undefined;
  return {
    base: provider.base,
    model: typeof model === "string" && model.trim() ? model.trim() : provider.defaultModel,
  };
}

export async function hasKey(api: PluginContext): Promise<boolean> {
  return api.ai.hasKey();
}

export function renderSettings(api: PluginContext, container: HTMLElement): void {
  container.textContent = "";

  // Provider.
  const providerField = document.createElement("div");
  providerField.className = "ai-field";
  const providerLabel = document.createElement("label");
  providerLabel.textContent = "Provider";
  const providerSelect = document.createElement("select");
  for (const p of PROVIDERS) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.label;
    providerSelect.appendChild(opt);
  }
  providerField.appendChild(providerLabel);
  providerField.appendChild(providerSelect);
  container.appendChild(providerField);

  // API key.
  const keyField = document.createElement("div");
  keyField.className = "ai-field";
  const keyLabel = document.createElement("label");
  keyLabel.textContent = "API key";
  const keyInput = document.createElement("input");
  keyInput.type = "password";
  keyInput.placeholder = "Paste your API key";
  keyInput.autocomplete = "off";
  keyField.appendChild(keyLabel);
  keyField.appendChild(keyInput);
  container.appendChild(keyField);

  const keyState = document.createElement("p");
  keyState.className = "ai-key-state";
  container.appendChild(keyState);

  // A notice when the saved key was removed at startup
  // because this computer has no secure store. Announced
  // politely when it appears: it is a status, not an error.
  const keyNotice = document.createElement("p");
  keyNotice.className = "ai-key-notice";
  keyNotice.setAttribute("aria-live", "polite");
  container.appendChild(keyNotice);

  // Model.
  const modelField = document.createElement("div");
  modelField.className = "ai-field";
  const modelLabel = document.createElement("label");
  modelLabel.textContent = "Model";
  const modelInput = document.createElement("input");
  modelInput.type = "text";
  modelInput.autocomplete = "off";
  modelField.appendChild(modelLabel);
  modelField.appendChild(modelInput);
  container.appendChild(modelField);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "ai-save";
  saveBtn.textContent = "Save";
  container.appendChild(saveBtn);

  const refresh = async (): Promise<void> => {
    const providerId = (await api.storage.get(PROVIDER_KEY)) as string | undefined;
    const provider = providerById(typeof providerId === "string" ? providerId : "openai");
    providerSelect.value = provider.id;
    const model = (await api.storage.get(MODEL_KEY)) as string | undefined;
    modelInput.value = typeof model === "string" && model.trim() ? model : provider.defaultModel;
    modelInput.placeholder = provider.defaultModel;
    const saved = await hasKey(api);
    keyState.removeAttribute("role");
    keyState.textContent = saved ? "Key saved." : "No key saved yet.";
    keyNotice.textContent = (await api.ai.keyNotice()) ?? "";
    keyInput.value = "";
    keyInput.placeholder = saved ? "Saved — paste a new key to replace it" : "Paste your API key";
  };

  providerSelect.addEventListener("change", async () => {
    const provider = providerById(providerSelect.value);
    await api.storage.set(PROVIDER_KEY, provider.id);
    // A new provider gets its default model; the user can change it after.
    await api.storage.set(MODEL_KEY, provider.defaultModel);
    await refresh();
  });

  saveBtn.addEventListener("click", async () => {
    const provider = providerById(providerSelect.value);
    await api.storage.set(PROVIDER_KEY, provider.id);
    const model = modelInput.value.trim();
    await api.storage.set(MODEL_KEY, model || provider.defaultModel);
    const key = keyInput.value.trim();
    if (key) {
      try {
        await api.ai.setKey(key);
      } catch (e) {
        // No secure store: the key was refused, not saved
        // in plain text. Say so instead of showing "Saved".
        // The refusal is an error, so it is announced as
        // one; the routine status in refresh() clears it.
        keyState.setAttribute("role", "alert");
        keyState.textContent = e instanceof Error ? e.message : "The key was not saved.";
        return;
      }
    }
    await refresh();
    saveBtn.textContent = "Saved";
    window.setTimeout(() => {
      saveBtn.textContent = "Save";
    }, 1500);
  });

  void refresh();
}
