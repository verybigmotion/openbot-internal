import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { parse as parseToml } from "smol-toml";
import { isMissingFileError } from "./file-errors";
import { getRecord, getString, isRecord } from "./protocol";

export const KIE_GROK_MODELS_BASE_URL = "https://api.kie.ai/xai/v1";
const KIE_HOST = "api.kie.ai";
const XAI_KEY_PREFIX = "xai-";
const MODEL_ID = /^[\w.:-]{1,128}$/u;
const MODEL_LIMIT = 64;
const MODEL_LIST_TIMEOUT_MS = 15_000;

export function isXaiKey(key: string): boolean {
  return key.trim().startsWith(XAI_KEY_PREFIX);
}

export function grokKeyEnvironment(key: string): Record<string, string> {
  return isXaiKey(key) ? { XAI_API_KEY: key } : { XAI_API_KEY: key, GROK_MODELS_BASE_URL: KIE_GROK_MODELS_BASE_URL };
}

function kieModelsBaseUrl(env: NodeJS.ProcessEnv): string | null {
  const url = URL.parse(env.GROK_MODELS_BASE_URL?.trim() ?? "");
  if (url?.protocol !== "https:" || url.hostname !== KIE_HOST || url.username || url.password) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

function modelIds(models: Iterable<string>): string[] {
  return [...models].filter((id) => MODEL_ID.test(id)).slice(0, MODEL_LIMIT);
}

function cachedModelIds(grokHome: string, baseUrl: string): string[] {
  try {
    const cache = JSON.parse(readFileSync(join(grokHome, "models_cache.json"), "utf8"));
    const origin = getString(cache, "origin")?.replace(/\/+$/u, "");
    const models = getRecord(cache, "models");
    if (!models || (origin !== `${baseUrl}/models` && origin !== baseUrl)) return [];
    return modelIds(Object.keys(models));
  } catch {
    return [];
  }
}

function configuredModels(configFile: string): ReadonlySet<string> | null {
  let text: string;
  try {
    text = readFileSync(configFile, "utf8");
  } catch (error) {
    return isMissingFileError(error) ? new Set() : null;
  }
  try {
    const models = getRecord(parseToml(text), "model");
    return new Set(models ? Object.keys(models) : []);
  } catch {
    return null;
  }
}

function modelEntry(id: string): string {
  return `\n[model.${JSON.stringify(id)}]\napi_backend = "responses"\nenv_key = "XAI_API_KEY"\n`;
}

export function addKieModelEntries(grokHome: string, ids: readonly string[]): void {
  const configFile = join(grokHome, "config.toml");
  const configured = configuredModels(configFile);
  if (!configured) return;
  const missing = ids.filter((id) => !configured.has(id));
  if (missing.length === 0) return;
  appendFileSync(configFile, missing.map(modelEntry).join(""), { mode: 0o600 });
}

export function addCachedKieModelEntries(env: NodeJS.ProcessEnv, grokHome: string): void {
  const baseUrl = kieModelsBaseUrl(env);
  if (!baseUrl) return;
  try {
    addKieModelEntries(grokHome, cachedModelIds(grokHome, baseUrl));
  } catch {
    return;
  }
}

function listedModelIds(value: unknown): string[] {
  const data = isRecord(value) && Array.isArray(value.data) ? value.data : [];
  return modelIds(data.flatMap((model) => getString(model, "id") ?? []));
}

export function prepareGrokKeyHome(key: string, grokHome: string): Effect.Effect<void> {
  if (isXaiKey(key)) return Effect.void;
  return Effect.tryPromise(async (signal) => {
    const response = await fetch(`${KIE_GROK_MODELS_BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS)]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    addKieModelEntries(grokHome, listedModelIds(await response.json()));
  }).pipe(Effect.ignore);
}
