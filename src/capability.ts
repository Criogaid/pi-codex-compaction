// Own model eligibility and endpoint identity; authentication supplies the effective base URL.
import type { Api, Model } from "@earendil-works/pi-ai";
import { CODEX_API, isObject } from "./protocol.ts";

// Name-matched models need a Responses payload with an input array and a query-free request URL.
export const RESPONSES_APIS: readonly Api[] = ["openai-responses", CODEX_API];

export interface ProviderIdentity {
  readonly provider: string;
  readonly api: Api;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly endpoint: string;
}
export interface CapableModel {
  readonly model: Model<Api>;
  readonly identity: ProviderIdentity;
  readonly transport: "provider" | "sse";
}

export function normalizeUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("URL must use HTTP or HTTPS");
  if (url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error("URL must not contain credentials, a query, or a fragment");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.toString().replace(/\/$/, "");
}
/** Use Pi's Codex route for that adapter and the Responses route for other APIs. */
export function deriveEndpoint(baseUrl: string, api: Api): string {
  if (api !== CODEX_API) return `${baseUrl}/responses`;
  if (baseUrl.endsWith("/codex/responses")) return baseUrl;
  if (baseUrl.endsWith("/codex")) return `${baseUrl}/responses`;
  return `${baseUrl}/codex/responses`;
}

export function capableModel(model: Model<Api> | undefined, effectiveBaseUrl?: string): CapableModel | undefined {
  if (!model) return undefined;
  // Pi preserves extension metadata but its built-in compatibility type does not declare it.
  const compat: unknown = model.compat;
  const configured = isObject(compat) ? compat.remoteCompaction : undefined;
  if (configured === undefined) {
    if (!RESPONSES_APIS.includes(model.api) || !model.id.toLowerCase().includes("gpt")) return undefined;
  } else if (!isObject(configured) || configured.protocol !== "v2" ||
      (configured.endpoint !== undefined && typeof configured.endpoint !== "string")) return undefined;
  try {
    const configuredBaseUrl = normalizeUrl(model.baseUrl);
    const baseUrl = effectiveBaseUrl === undefined ? configuredBaseUrl : normalizeUrl(effectiveBaseUrl);
    const override = configured?.endpoint;
    const endpoint = typeof override === "string" ? normalizeUrl(override) : deriveEndpoint(baseUrl, model.api);
    if (override !== undefined && new URL(baseUrl).origin !== new URL(endpoint).origin) return undefined;
    return {
      model,
      identity: { provider: model.provider, api: model.api, modelId: model.id, baseUrl, endpoint },
      // Explicit routes need the checked HTTP fetch. Pi's Codex socket pool keys on
      // session and account alone, and can resend despite a zero retry budget.
      transport: model.api === "openai-responses" && override === undefined ? "provider" : "sse",
    };
  } catch {
    // An invalid URL makes the model ineligible for V2 and opaque replay.
    return undefined;
  }
}

/** Compare provider and API before authentication resolves the endpoint. */
export function sameProvider(
  left: Pick<ProviderIdentity, "provider" | "api">,
  right: { readonly provider: string; readonly api: string },
): boolean {
  return left.provider === right.provider && left.api === right.api;
}

export function sameModel(
  left: Pick<ProviderIdentity, "provider" | "api" | "modelId">,
  right: Pick<Model<Api>, "provider" | "api" | "id">,
): boolean {
  return sameProvider(left, right) && left.modelId === right.id;
}

/**
 * Codex keeps compaction items across model switches on one backend and narrows that only by
 * the server's comp_hash, which Pi does not expose. Checkpoints therefore bind to the backend.
 */
export function sameBackend(left: ProviderIdentity, right: ProviderIdentity): boolean {
  return sameProvider(left, right) && left.baseUrl === right.baseUrl && left.endpoint === right.endpoint;
}
