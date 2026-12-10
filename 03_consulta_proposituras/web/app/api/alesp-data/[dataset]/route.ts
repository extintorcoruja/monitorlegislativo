const SOURCES: Record<string, string> = {
  "tramitacao-atual": "https://www3.al.sp.gov.br/repositorio/dados-abertos/output/json/tramitacao-atual.json",
  "regimes-tramitacao-proposituras": "https://www3.al.sp.gov.br/repositorio/dados-abertos/output/json/regimes-tramitacao-proposituras.json",
  "proposituras": "https://www3.al.sp.gov.br/repositorio/dados-abertos/output/json/proposituras.json",
  "naturezas-documento": "https://www3.al.sp.gov.br/repositorio/dados-abertos/output/json/naturezas-documento.json",
  "autores": "https://www3.al.sp.gov.br/repositorio/dados-abertos/output/json/autores.json",
};

export const maxDuration = 60;

export async function GET(
  _request: Request,
  context: { params: Promise<{ dataset: string }> }
) {
  const { dataset } = await context.params;
  const source = SOURCES[dataset];
  if (!source) {
    return Response.json({ error: "Conjunto de dados não permitido." }, { status: 404 });
  }

  try {
    const upstream = await fetch(source, {
      headers: {
        accept: "application/json",
        "user-agent": "MonitorLegislativo/1.0",
      },
      next: { revalidate: 3600 },
    });

    if (!upstream.ok) {
      return Response.json(
        { error: "A fonte oficial da ALESP respondeu HTTP " + upstream.status + "." },
        { status: 502, headers: { "Cache-Control": "no-store" } }
      );
    }

    const body = await upstream.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return Response.json(
        { error: "A fonte oficial não retornou JSON válido." },
        { status: 502, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (!Array.isArray(parsed)) {
      return Response.json(
        { error: "A fonte oficial retornou um formato JSON inesperado." },
        { status: 502, headers: { "Cache-Control": "no-store" } }
      );
    }

    return new Response(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
        "X-Data-Source": "ALESP",
        "X-Data-Dataset": dataset,
      },
    });
  } catch (error) {
    return Response.json(
      {
        error: "Não foi possível alcançar a fonte oficial da ALESP.",
        detail: error instanceof Error ? error.message : String(error),
      },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }
}
