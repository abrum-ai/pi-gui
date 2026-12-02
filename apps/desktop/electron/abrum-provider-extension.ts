import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/**
 * "Login mit Abrum": a built-in provider that signs in through the browser and uses the person's
 * Abrum AI allowance through Abrum's OpenAI-compatible gateway (OpenRouter EU, zero retention).
 */
export const ABRUM_PROVIDER_ID = "abrum";
const ABRUM_URL = (process.env.ABRUM_URL ?? "https://app.abrum.ai").replace(/\/+$/, "");
const LOGIN_TIMEOUT_MS = 10 * 60_000;

interface AbrumModel {
  readonly id: string;
  readonly name: string;
  readonly context_window: number;
  readonly max_tokens: number;
  readonly input: ("text" | "image")[];
  readonly reasoning: boolean;
  readonly default?: boolean;
  readonly cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

function isAbrumModel(value: unknown): value is AbrumModel {
  if (!value || typeof value !== "object") return false;
  const model = value as Record<string, unknown>;
  return (
    typeof model.id === "string" &&
    typeof model.name === "string" &&
    typeof model.context_window === "number" &&
    typeof model.max_tokens === "number" &&
    Array.isArray(model.input) &&
    typeof model.cost === "object" &&
    model.cost !== null
  );
}

async function fetchModels(signal?: AbortSignal): Promise<AbrumModel[]> {
  const response = await fetch(`${ABRUM_URL}/api/ai/v1/models`, {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
      : AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Abrum models: HTTP ${response.status}`);
  const data = ((await response.json()) as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new Error("Abrum models: invalid response");
  return data.filter(isAbrumModel);
}

function toModelConfig(model: AbrumModel) {
  const vendor = model.id.split("/")[0] ?? "";
  return {
    id: model.id,
    name: model.name,
    input: model.input,
    reasoning: model.reasoning,
    contextWindow: model.context_window,
    maxTokens: model.max_tokens,
    cost: model.cost,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: vendor === "anthropic" || vendor === "openai",
      supportsUsageInStreaming: true,
      thinkingFormat: "openrouter" as const,
      ...(vendor === "anthropic" ? { cacheControlFormat: "anthropic" as const } : {}),
    },
  };
}

/** Wait for the browser to hand the key to a loopback callback; only 127.0.0.1 listens. */
function loopbackLogin(onAuth: (url: string) => void, signal?: AbortSignal): Promise<string> {
  const state = randomBytes(24).toString("base64url");
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      const key = url.searchParams.get("key") ?? "";
      if (url.searchParams.get("state") !== state || !/^abrum_[A-Za-z0-9_-]{43}$/.test(key)) {
        response
          .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
          .end("Ungültige Anmeldung.");
        return;
      }
      response
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(
          '<!doctype html><meta charset="utf-8"><title>Abrum</title><body style="font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0"><p>Verbunden. Du kannst zu pi zurückkehren.</p></body>',
        );
      finish();
      resolve(key);
    });
    const timer = setTimeout(() => {
      finish();
      reject(new Error("Anmeldung bei Abrum ist abgelaufen."));
    }, LOGIN_TIMEOUT_MS);
    const abort = () => {
      finish();
      reject(new Error("Anmeldung abgebrochen."));
    };
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      server.close();
    }
    signal?.addEventListener("abort", abort, { once: true });
    server.on("error", (error) => {
      finish();
      reject(error);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      onAuth(`${ABRUM_URL}/connect/pi?port=${port}&state=${state}`);
    });
  });
}

export function createAbrumProviderExtension(cacheDir: string): ExtensionFactory {
  const cachePath = path.join(cacheDir, "abrum-models.json");
  const readCache = (): AbrumModel[] => {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
      return Array.isArray(parsed) ? parsed.filter(isAbrumModel) : [];
    } catch {
      return [];
    }
  };
  const writeCache = (models: AbrumModel[]) => {
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(cachePath, JSON.stringify(models));
    } catch {
      // The cache only helps offline starts.
    }
  };

  return async (pi) => {
    let models = readCache();
    try {
      models = await fetchModels();
      writeCache(models);
    } catch (error) {
      console.warn("[abrum] model list unavailable, using cache:", (error as Error).message);
    }
    pi.registerProvider(ABRUM_PROVIDER_ID, {
      name: "Abrum",
      baseUrl: `${ABRUM_URL}/api/ai/v1`,
      api: "openai-completions",
      authHeader: true,
      models: models.map(toModelConfig),
      async refreshModels(context) {
        const fresh = await fetchModels(context.signal);
        writeCache(fresh);
        return fresh.map(toModelConfig);
      },
      oauth: {
        name: "Abrum",
        async login(callbacks) {
          callbacks.onProgress?.("Anmeldung im Browser …");
          const key = await loopbackLogin(
            (url) =>
              callbacks.onAuth({ url, instructions: "Bestätige im Browser mit „Verbinden“." }),
            callbacks.signal,
          );
          // Agent keys do not expire; they end when revoked under Konnektoren → Agenten.
          return { access: key, refresh: key, expires: Date.now() + 10 * 365 * 24 * 3600_000 };
        },
        async refreshToken(credentials) {
          return { ...credentials, expires: Date.now() + 10 * 365 * 24 * 3600_000 };
        },
        getApiKey(credentials) {
          return credentials.access;
        },
      },
    });
  };
}
