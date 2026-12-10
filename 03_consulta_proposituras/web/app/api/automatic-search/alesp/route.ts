export const runtime = "nodejs";
export const maxDuration = 60;

const DATASET_PATHS = {
  proposituras: "/api/alesp-data/proposituras",
  naturezas: "/api/alesp-data/naturezas-documento",
  autores: "/api/alesp-data/autores",
} as const;

function clean(value: unknown): string {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}
function norm(value: unknown): string {
  return clean(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}
function dateToIso(value: unknown): string {
  const v = clean(value);
  const m = v.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] + "-" + m[2] + "-" + m[3];
  const br = v.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return br ? br[3] + "-" + br[2] + "-" + br[1] : "";
}
function addDays(iso: string, days: number): string {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
async function fetchJson(request: Request, dataset: keyof typeof DATASET_PATHS, label: string): Promise<any[]> {
  const url = new URL(DATASET_PATHS[dataset], request.url).toString();
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "MonitorLegislativo/1.0" },
        cache: "no-store"
      });
      if (!response.ok) {
        lastError = "HTTP " + response.status;
        if (![408, 429, 500, 502, 503, 504].includes(response.status)) break;
      } else {
        const payload = await response.json();
        if (!Array.isArray(payload)) throw new Error(label + ": formato JSON inesperado; era esperada uma lista.");
        if (!payload.length) throw new Error(label + ": arquivo JSON vazio; consulta não validada.");
        return payload;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
  }
  throw new Error(label + ": falha após 3 tentativas (" + lastError + ").");
}
async function rpc(fn: string, args: unknown[]) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!base) throw new Error("Supabase não configurado.");
  const r = await fetch(process.env.SUPABASE_FUNCTION_URL || base.replace(/\/$/, "") + "/functions/v1/monitor-rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    body: JSON.stringify({ fn, args })
  });
  const p = await r.json().catch(() => null);
  if (!r.ok || !p?.ok) throw new Error(String(p?.message || "Erro ao consultar o backend."));
  return p.data;
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const token = clean(body?.token);
    const verificationId = clean(body?.verificationId);
    const responsible = clean(body?.responsible);
    if (!token || !verificationId) {
      return Response.json({ ok: false, message: "Sessão ou verificação não informada." }, { status: 400 });
    }

    const keywords = await rpc("getPalavras", [token]);
    if (!Array.isArray(keywords) || !keywords.length) throw new Error("Nenhum termo de apoio ativo.");
    const startDate = String(await rpc("getInicioPesquisaAutomatica", [token, "ALESP"]));

    const [proposituras, naturezas, autores] = await Promise.all([
      fetchJson(request, "proposituras", "ALESP proposituras.json"),
      fetchJson(request, "naturezas", "ALESP naturezas-documento.json"),
      fetchJson(request, "autores", "ALESP autores.json")
    ]);

    // Valida o contrato mínimo dos três conjuntos para evitar uma busca
    // aparentemente bem-sucedida com arquivos incompatíveis ou sem dados úteis.
    const validProposituras = proposituras.filter((item: any) =>
      item && typeof item === "object" && clean(item.idDocumento)
    );
    const validNaturezas = naturezas.filter((item: any) =>
      item && typeof item === "object" && clean(item.idNatureza) &&
      (clean(item.sgNatureza) || clean(item.nmNatureza))
    );
    const validAutores = autores.filter((item: any) =>
      item && typeof item === "object" && clean(item.idProcesso) && clean(item.nomeAutor)
    );
    if (!validProposituras.length) {
      throw new Error("ALESP: proposituras.json não contém registros com idDocumento.");
    }
    if (!validNaturezas.length) {
      throw new Error("ALESP: naturezas-documento.json não contém registros com idNatureza e sigla/nome.");
    }
    if (!validAutores.length) {
      throw new Error("ALESP: autores.json não contém registros com idProcesso e nomeAutor.");
    }

    // A versão JSON não disponibiliza dtEntradaSistema. dtPublicacao é apenas
    // uma aproximação e pode anteceder a entrada no sistema; usamos sobreposição
    // ampliada e mantemos a deduplicação no backend. A limitação fica no diagnóstico.
    const publicationOverlapDays = 365;
    const effectiveStart = addDays(startDate, -publicationOverlapDays);
    const natureById = new Map<string, { sigla: string; nome: string }>();
    for (const item of validNaturezas) {
      if (!item || typeof item !== "object") continue;
      const id = clean(item.idNatureza);
      const sigla = clean(item.sgNatureza);
      const nome = clean(item.nmNatureza);
      if (id && (sigla || nome)) natureById.set(id, { sigla, nome });
    }

    const authorsByProcess = new Map<string, string[]>();
    for (const author of validAutores) {
      if (!author || typeof author !== "object") continue;
      const processId = clean(author.idProcesso);
      const authorName = clean(author.nomeAutor);
      if (!processId || !authorName) continue;
      const names = authorsByProcess.get(processId) || [];
      if (!names.includes(authorName)) names.push(authorName);
      authorsByProcess.set(processId, names);
    }

    const rows = new Map<string, any>();
    const diagnostics = {
      source: "ALESP Dados Abertos JSON",
      propositurasUrl: new URL(DATASET_PATHS.proposituras, request.url).toString(),
      naturezasUrl: new URL(DATASET_PATHS.naturezas, request.url).toString(),
      autoresUrl: new URL(DATASET_PATHS.autores, request.url).toString(),
      startDate,
      effectiveStart,
      endDate: new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date()),
      propositurasLidas: proposituras.length,
      propositurasValidas: validProposituras.length,
      naturezasLidas: naturezas.length,
      naturezasValidas: validNaturezas.length,
      autoresLidos: autores.length,
      autoresValidos: validAutores.length,
      propositurasComAutor: authorsByProcess.size,
      registrosNoPeriodo: 0,
      correspondencias: 0,
      dateField: "dtPublicacao",
      dateLimitation: "dtEntradaSistema não existe no JSON; janela de publicação ampliada com sobreposição de 365 dias.",
      publicationOverlapDays
    };

    for (const p of validProposituras) {
      if (!p || typeof p !== "object") continue;
      const id = clean(p.idDocumento);
      if (!id) continue;
      const publicationDate = dateToIso(p.dtPublicacao);
      if (publicationDate && publicationDate < effectiveStart) continue;
      if (!publicationDate && clean(p.anoLegislativo) && /^\d{4}$/.test(clean(p.anoLegislativo)) &&
          Number(p.anoLegislativo) < Number(startDate.slice(0, 4)) - 1) continue;
      diagnostics.registrosNoPeriodo++;

      const natureId = clean(p.idNatureza);
      const nature = natureById.get(natureId);
      const type = nature?.sigla || nature?.nome || (natureId ? "Natureza " + natureId : "");
      const natureText = nature ? [nature.sigla, nature.nome].filter(Boolean).join(" ") : type;
      const authorText = (authorsByProcess.get(id) || []).join("; ");
      const searchable = norm([p.ementa, p.nroLegislativo, p.anoLegislativo, natureText, authorText].join(" "));
      const matched: string[] = [];
      let score = 0;
      for (const keyword of keywords) {
        const term = norm(keyword.termo);
        if (term && searchable.includes(term)) {
          matched.push(keyword.termo);
          score += Number(keyword.peso || 5);
        }
      }
      if (!matched.length) continue;

      const ementa = clean(p.ementa);
      const item = {
        verification_id: verificationId,
        source_code: "alesp",
        source_label: "ALESP",
        official_id: id,
        type,
        number_text: clean(p.nroLegislativo),
        year_text: clean(p.anoLegislativo),
        title: ementa,
        ementa,
        author_text: authorText,
        official_url: "https://www.al.sp.gov.br/propositura/?id=" + encodeURIComponent(id),
        matched_terms: matched,
        score,
        raw: p
      };

      const existing = rows.get(id);
      if (existing) {
        item.matched_terms = Array.from(new Set(existing.matched_terms.concat(matched)));
        item.score = Math.max(existing.score, score);
      }
      rows.set(id, item);
    }

    diagnostics.correspondencias = rows.size;
    if (!diagnostics.propositurasLidas) {
      throw new Error("ALESP: o JSON foi recebido, mas não contém registros. Consulta não validada.");
    }

    const providerResponse = {
      results: Array.from(rows.values()),
      errors: [],
      startDate,
      endDate: diagnostics.endDate,
      diagnostico: diagnostics
    };
    return Response.json(await rpc("salvarResultadosPesquisaAutomatica", [
      token, verificationId, "ALESP", responsible, providerResponse
    ]));
  } catch (error) {
    return Response.json({
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    }, { status: 502 });
  }
}
