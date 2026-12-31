import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readManagedOmpModels } from "./custom-model.ts";
import { buildModelUnavailableError, selectModelCandidates, type OmpModelRef } from "./session-model-recovery.ts";

type Selection = OmpModelRef & { role?: string; thinkingLevel?: string };
const BOOTSTRAP = "openai/gpt-5.2";
const MANAGED_FILES = new Set(["pi-desktop-extensions", "pi-desktop-managed.yml", "pi-rpc-bootstrap.json", "pi-selected-model.json"]);

async function rememberedSelection(profileDir: string): Promise<Selection | null> {
  let text: string;
  try {
    text = await readFile(join(profileDir, "pi-selected-model.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(text);
  if (typeof parsed?.unavailable?.provider === "string" && typeof parsed.unavailable.modelId === "string") {
    const { provider, modelId } = parsed.unavailable;
    const models = await readManagedOmpModels(profileDir, provider);
    throw buildModelUnavailableError({ provider, modelId }, selectModelCandidates(models, provider));
  }
  if (typeof parsed?.provider !== "string" || typeof parsed.modelId !== "string") return null;
  return {
    provider: parsed.provider,
    modelId: parsed.modelId,
    ...(typeof parsed.role === "string" && parsed.role.trim() && parsed.role.length <= 80 ? { role: parsed.role.trim() } : {}),
    ...(typeof parsed.thinkingLevel === "string" && ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(parsed.thinkingLevel)
      ? { thinkingLevel: parsed.thinkingLevel } : {}),
  };
}

/** A dead default can prevent RPC from reaching open_session at all. Settings
 * and explicit replacements must therefore bypass it before process launch. */
export async function resolveOmpStartupModel(
  profileDir: string, settings: boolean, bootstrapRetry: boolean, explicit?: OmpModelRef,
): Promise<{ selectedModel: Selection | null; modelArg?: string }> {
  if (settings) return { selectedModel: null, modelArg: BOOTSTRAP };
  const selectedModel = explicit ?? await rememberedSelection(profileDir);
  if (selectedModel) {
    const { provider, modelId } = selectedModel;
    const models = await readManagedOmpModels(profileDir, provider);
    if (models && !models.some(row => row.id === modelId)) {
      throw buildModelUnavailableError(selectedModel, selectModelCandidates(models, provider));
    }
    return { selectedModel, modelArg: `${provider}/${modelId}` };
  }

  // Only seed a fresh profile. An invalidated selection is not a first run.
  const files = await readdir(profileDir);
  const fresh = files.every(name => MANAGED_FILES.has(name));
  if (fresh && !files.includes("pi-rpc-bootstrap.json")) {
    await writeFile(join(profileDir, "pi-rpc-bootstrap.json"), JSON.stringify({ model: BOOTSTRAP }), { encoding: "utf8", mode: 0o600 });
  }
  return fresh || bootstrapRetry || files.includes("pi-rpc-bootstrap.json")
    ? { selectedModel: null, modelArg: BOOTSTRAP } : { selectedModel: null };
}
