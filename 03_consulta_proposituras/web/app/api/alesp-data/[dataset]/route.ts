import { createHash } from "node:crypto";

export const runtime = "nodejs";
export const maxDuration = 30;

const DATASETS: Record<string, string> = {
  "tramitacao-atual": "tramitacao",
  "regimes-tramitacao-proposituras": "regimes",
  "proposituras": "proposituras",
  "naturezas-documento": "naturezas",
  "autores": "autores",
};

const MAX_CACHE_AGE_MS = 48 * 60 * 60 * 1000;

function storageUrl(path: string) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error("Armazenamento seguro da ALESP não configurado.");
  return {
    url: base.replace(/\/$/, "") + "/storage/v1/object/alesp-cache/" + path,
    key,
  };
}

async function readStoredObject(path: string): Promise<string> {
  const { url, key } = storageUrl(path);
  const response = await fetch(url, {
    headers: { apikey: key, authorization: "Bearer " + key },
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    throw new Error("Não foi possível ler a cópia validada da ALESP (HTTP " + response.status + ").");
  }
  return response.text();
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ dataset: string }> },
) {
  const { dataset } = await context.params;
  const key = DATASETS[dataset];
  if (!key) {
    return Response.json({ error: "Conjunto de dados não permitido." }, { status: 404 });
  }

  try {
    const statusText = await readStoredObject("latest.json");
    const status = JSON.parse(statusText);
    const updatedAt = Date.parse(String(status?.updatedAt || ""));
    if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > MAX_CACHE_AGE_MS) {
      return Response.json(
        { error: "A cópia validada dos dados da ALESP está desatualizada. Aguardando nova sincronização." },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }

    const item = status?.datasets?.[key];
    if (!item || typeof item.path !== "string" || typeof item.sha256 !== "string") {
      throw new Error("O conjunto solicitado não consta na última sincronização completa da ALESP.");
    }

    const body = await readStoredObject(item.path);
    const actualHash = createHash("sha256").update(body).digest("hex");
    if (actualHash !== item.sha256) {
      throw new Error("A cópia armazenada da ALESP não passou na conferência de integridade.");
    }

    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("A cópia armazenada da ALESP está vazia ou tem formato inválido.");
    }

    return new Response(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600",
        "X-Data-Source": "ALESP-cache-validado",
        "X-Data-Dataset": dataset,
        "X-Data-Updated-At": new Date(updatedAt).toISOString(),
        "X-Data-Records": String(parsed.length),
      },
    });
  } catch (error) {
    return Response.json(
      {
        error: error instanceof Error ? error.message : "Falha ao consultar a cópia validada da ALESP.",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
