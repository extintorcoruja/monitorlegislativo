import { createHash } from "node:crypto";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("Configure os secrets SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY no GitHub.");
}

const BASE = "https://www3.al.sp.gov.br/repositorio/dados-abertos/output/json/";
const DATASETS = {
  proposituras: { file: "proposituras.json", required: ["idDocumento"] },
  naturezas: { file: "naturezas-documento.json", required: ["idNatureza"] },
  autores: { file: "autores.json", required: ["idProcesso", "nomeAutor"] },
  tramitacao: { file: "tramitacao-atual.json", required: [] },
  regimes: { file: "regimes-tramitacao-proposituras.json", required: [] },
};

async function fetchWithRetry(url) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "MonitorLegislativo-ALESP-Sync/1.0" },
        signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const text = await response.text();
      const data = JSON.parse(text);
      if (!Array.isArray(data) || data.length === 0) throw new Error("JSON vazio ou fora do formato esperado");
      return { text, data };
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise(resolve => setTimeout(resolve, attempt * 3000));
    }
  }
  throw new Error("Falha ao baixar " + url + ": " + String(lastError));
}

async function upload(path, body) {
  const url = SUPABASE_URL.replace(/\/$/, "") + "/storage/v1/object/alesp-cache/" + path;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      authorization: "Bearer " + SERVICE_KEY,
      "content-type": "application/json",
      "x-upsert": "true",
    },
    body,
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error("Falha ao salvar " + path + " no armazenamento: HTTP " + response.status + " " + (await response.text()).slice(0, 500));
}

const now = new Date();
const snapshotId = now.toISOString().replace(/[-:.TZ]/g, "");
const metadata = {
  source: "ALESP Dados Abertos",
  updatedAt: now.toISOString(),
  snapshotId,
  datasets: {},
};

for (const [key, config] of Object.entries(DATASETS)) {
  const url = BASE + config.file;
  const { text, data } = await fetchWithRetry(url);
  if (Buffer.byteLength(text) > 100 * 1024 * 1024) {
    throw new Error(config.file + ": arquivo excede o limite de 100 MB configurado no armazenamento.");
  }
  const sample = data.find(item => item && typeof item === "object");
  if (!sample) throw new Error(config.file + ": nenhum registro válido.");
  for (const field of config.required) {
    if (!data.some(item => item && item[field] !== undefined && item[field] !== null && String(item[field]).trim() !== "")) {
      throw new Error(config.file + ": campo obrigatório ausente: " + field);
    }
  }
  const sha256 = createHash("sha256").update(text).digest("hex");
  const path = "snapshots/" + snapshotId + "/" + config.file;
  await upload(path, text);
  metadata.datasets[key] = {
    file: config.file,
    path,
    records: data.length,
    bytes: Buffer.byteLength(text),
    sha256,
    sourceUrl: url,
  };
  console.log("Validado e salvo: " + config.file + " (" + data.length + " registros)");
}

// Publica o ponteiro somente depois que os cinco arquivos foram baixados,
// validados e salvos. Uma execução incompleta nunca substitui a versão atual.
await upload("latest.json", JSON.stringify(metadata));
console.log("Sincronização concluída: " + snapshotId);
