// server.mjs

// 1. Carregar variáveis de ambiente
import dotenv from "dotenv";
dotenv.config();
console.log("[ARCA] OPENAI_API_KEY carregada?", !!process.env.OPENAI_API_KEY);

// 2. Imports principais
import express from "express";
import cors from "cors";
import multer from "multer";
import OpenAI from "openai";
import { createRequire } from "module";

// 3. pdf-parse via require (melhor compatibilidade com Node ESM)
const require = createRequire(import.meta.url);
let pdfParse;
try {
  pdfParse = require("pdf-parse");
  console.log("[ARCA] pdf-parse carregado. typeof =", typeof pdfParse);
} catch (err) {
  console.error("[ARCA] Falha ao carregar pdf-parse:", err);
}

// 4. App Express básico
const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.static("public"));

// Upload em memória
const upload = multer({ storage: multer.memoryStorage() });

// 5. Cliente OpenAI
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

// 6. Helpers numéricos

/** Converte "164.991,96" -> 164991.96 */
function parsePtBrNumber(str) {
  if (!str) return null;
  const limpo = str.replace(/\s/g, "").replace(/\./g, "").replace(",", ".");
  const n = Number(limpo);
  return Number.isFinite(n) ? n : null;
}

/** Formata número em BRL só para logs (não vai para o front) */
function fmtBRL(n) {
  if (!Number.isFinite(n)) return "N/A";
  return n.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
  });
}

/**
 * Tenta achar no texto algo como:
 * "Investimentos totais R$ 164.991,96"
 */
function extrairInvestimentosTotais(texto) {
  const regex = /Investimentos\s+totais[^\d]*([\d\.\,]+)/i;
  const m = texto.match(regex);
  if (!m) return null;
  const valor = parsePtBrNumber(m[1]);
  return valor;
}

// 7. Prompt “cérebro” da ARCA – com foco em NÃO DUPLICAR valores
const SYSTEM_PROMPT = `
Você é um assistente financeiro especialista em carteiras brasileiras
no padrão "Grão Planejamento - Carteira de investimento" e na metodologia ARCA.

SEU OBJETIVO:
- Ler o texto da carteira (extraído do PDF).
- Identificar os investimentos e como cada parte está DESTINADA:
  • Independência financeira (carteira de longo prazo ARCA)
  • Reserva de emergência
  • Projetos / objetivos específicos (viagem, casa, carro, filhos, etc.)
- Retornar APENAS um JSON com uma LISTA de itens, no formato:

[
  {
    "name": "string com o nome do produto + objetivo (se fizer sentido)",
    "value": 1234.56,
    "type": "aBr" | "r" | "c" | "aInt" | "projeto" | "reserva" | "naoClass"
  }
]

ONDE:
- "value" É SEMPRE O VALOR DESTINADO A UM OBJETIVO ESPECÍFICO (NÃO o "saldo investido" duplicado).
- A soma de TODOS os "value" deve ficar o mais próxima possível do "Investimentos totais" da carteira
  (diferença de centavos é aceitável).

REGRAS DE CLASSIFICAÇÃO (type):
- "aBr"  (Ações Brasil)  = ações BR, BDRs de ações BR, ETFs de ações Brasil, fundos de ações Brasil.
- "r"    (Real Estate)   = FIIs, fundos imobiliários, imóveis de renda.
- "c"    (Caixa / RF)    = Tesouro, CDB, LCI, LCA, conta remunerada, fundos de renda fixa, fundos DI, etc.
- "aInt" (Ativos ext.)   = ETFs internacionais, ações no exterior, BDRs de ETFs globais, cripto usada como diversificação internacional.
- "projeto"              = qualquer valor destinado a objetivos do tipo: viagem, casa, carro, enxoval, faculdade, filhos, intercâmbio, etc.
- "reserva"              = valores claramente descritos como "reserva de emergência", "reserva emergencial", "reserva", "colchão de segurança".
- "naoClass"             = quando não for possível classificar com segurança.

MUITO IMPORTANTE — SOBRE DUPLICAÇÕES:
Os relatórios da "Grão Planejamento - Carteira de investimento" costumam ter, para cada produto:
1) Um "saldo investido" total do produto. Exemplo:
   - "CDB PicPay • Saldo investido R$ 10.000,00"
2) Em seguida, a distribuição por objetivos:
   - "Independência financeira R$ 7.000,00"
   - "Reserva de emergência R$ 3.000,00"

NUNCA faça isso:
- NÃO crie um item de JSON com o "saldo investido" (R$ 10.000,00) E MAIS os itens dos objetivos.
  Isso DUPLICARIA o mesmo dinheiro.

COMO VOCÊ DEVE PROCEDER:
- Use sempre os valores POR OBJETIVO para montar o JSON (Independência, Reserva, Projetos, etc.).
- Trate o "saldo investido" apenas como um número de conferência, NÃO como um item adicional.
- No exemplo do CDB acima, o JSON correto teria dois itens:
  [
    { "name": "CDB PicPay – Independência financeira", "value": 7000.00, "type": "c" },
    { "name": "CDB PicPay – Reserva de emergência",     "value": 3000.00, "type": "reserva" }
  ]
  e NENHUM item separado com "Saldo investido R$ 10.000,00".

MAPPINGS ENTRE OBJETIVO E TYPE:
- Se o texto do objetivo indicar "Independência financeira", "IF", "aposentadoria", "liberdade financeira",
  então:
  • Se o produto for FII, fundo imobiliário, imóvel de renda → type = "r"
  • Se o produto for ação Brasil, fundo de ações Brasil, ETF de ações BR → type = "aBr"
  • Se for CDB, Tesouro, LCI, LCA, fundo DI ou RF, conta remunerada → type = "c"
  • Se for ETF internacional, BDR com exposição externa, cripto de diversificação → type = "aInt"

- Se o objetivo indicar "Reserva de emergência", "reserva emergencial", "colchão de segurança", etc.:
  → type = "reserva"

- Se o objetivo indicar claramente um projeto (ex.: viagem, casa, carro, filhos, intercâmbio, faculdade, etc.):
  → type = "projeto"

- Se não ficar claro, mas o produto puder ser classificado pela classe (ações, FII, RF, internacional)
  E o objetivo parecer de independência financeira de longo prazo → use a classe correta (aBr, r, c, aInt).
- Se não for possível entender, use "naoClass".

PADRÃO PARA O CAMPO "name":
- Use um nome descritivo que ajude depois no front a identificar o que é o quê.
- Em geral: "<nome do produto> – <objetivo>".
  Ex.: "CDB PicPay – Independência financeira", "HGLG11 – Projeto Casa", "Tesouro Selic – Reserva de emergência".

VALIDAÇÃO DE SOMA:
- Você receberá no prompt o valor aproximado de "Investimentos totais" (quando estiver disponível).
- A soma de todos os "value" do JSON deve ficar o mais próxima possível desse valor.
- Se houver divergência muito grande, priorize NÃO duplicar valores de "saldo investido".
- Nunca invente números: use somente valores explícitos no texto.
- Se houver mais valores individuais de objetivo do que o total, priorize uma interpretação que evite
  contar duas vezes o mesmo recurso.

SAÍDA:
- Retorne APENAS o JSON.
- Nada de explicações, comentários ou texto fora do JSON.
`;

// 8. Função que conversa com a OpenAI usando TEXTO (PDF já convertido)
async function analisarTextoCarteira(texto) {
  const totalInvestido = extrairInvestimentosTotais(texto);
  const totalStr = totalInvestido
    ? fmtBRL(totalInvestido)
    : "não encontrado com segurança";

  const userPrompt = `
Você vai analisar o texto bruto de uma carteira no padrão "Grão Planejamento - Carteira de investimento".

O valor de "Investimentos totais" identificado no texto é (se disponível):
  → ${totalStr}

Use ESSE valor como referência de conferência para NÃO DUPLICAR saldos e fazer a soma dos "value"
do JSON o mais próxima possível desse total.

Lembre-se:
- Use SEMPRE os valores por objetivo (Independência financeira, Reserva, Projetos, etc.).
- NÃO crie entradas separadas só com "Saldo investido" se já tiver os mesmos valores distribuídos por objetivo.
- Classifique cada fatia conforme as regras do sistema.

Texto da carteira (trecho relevante):
"""
${texto.slice(0, 16000)}
"""
`;

  const completion = await openai.chat.completions.create({
    model: "gpt-4.1-mini",
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ],
    temperature: 0.1,
  });

  const raw = completion.choices[0]?.message?.content?.trim() || "";

  try {
    const parsed = JSON.parse(raw);

    if (!Array.isArray(parsed)) {
      throw new Error("JSON retornado não é um array.");
    }

    // Log de conferência das somas
    const soma = parsed.reduce((acc, it) => acc + (Number(it.value) || 0), 0);
    console.log("[ARCA] Soma dos values do JSON:", fmtBRL(soma));
    if (totalInvestido) {
      console.log(
        "[ARCA] Investimentos totais declarados no PDF:",
        fmtBRL(totalInvestido)
      );
      const diffAbs = Math.abs(soma - totalInvestido);
      const diffPct = (diffAbs / totalInvestido) * 100;
      console.log(
        `[ARCA] Diferença entre JSON e PDF: ${fmtBRL(
          diffAbs
        )} (~${diffPct.toFixed(2)}%)`
      );
    }

    return parsed;
  } catch (e) {
    console.error("[ARCA] Erro ao fazer parse do JSON da IA:", e);
    console.error("Resposta bruta foi:\n", raw);
    throw new Error("A resposta da IA não veio em JSON válido.");
  }
}

// 9. Rota principal: recebe PDF e devolve JSON de ativos
app.post("/analyze-arca", upload.single("file"), async (req, res) => {
  try {
    const file = req.file;

    if (!file) {
      return res.status(400).json({ error: "Nenhum arquivo foi enviado." });
    }

    if (file.mimetype !== "application/pdf") {
      return res.status(400).json({
        error: "Tipo de arquivo não suportado neste momento. Envie um PDF.",
      });
    }

    if (!pdfParse || typeof pdfParse !== "function") {
      console.error(
        "[ARCA] pdf-parse não está disponível ou não é função. typeof=",
        typeof pdfParse
      );
      return res.status(500).json({
        error:
          "Falha interna ao carregar o módulo de leitura de PDF (pdf-parse).",
      });
    }

    let texto = "";
    try {
      const result = await pdfParse(file.buffer);
      texto = result.text || "";
    } catch (err) {
      console.error("[ARCA] Erro ao extrair texto com pdf-parse:", err);
      return res.status(500).json({
        error:
          "Não foi possível extrair texto do PDF enviado. Verifique se o arquivo não está corrompido ou protegido.",
      });
    }

    if (!texto.trim()) {
      return res.status(400).json({
        error: "Não foi possível extrair texto significativo do PDF enviado.",
      });
    }

    // Chama a IA para montar a lista de ativos com regra de não-duplicação
    const ativos = await analisarTextoCarteira(texto);

    if (!Array.isArray(ativos)) {
      return res.status(500).json({
        error: "A resposta da IA não está no formato de lista (array).",
      });
    }

    return res.json(ativos);
  } catch (err) {
    console.error("Erro em /analyze-arca:", err);

    // Tratamento mais amigável para erros de quota / autenticação
    if (err?.status === 429 || err?.code === "insufficient_quota") {
      return res.status(429).json({
        error:
          "Limite de uso da API foi excedido (quota). Verifique seu plano e billing na OpenAI.",
        detail: err.message,
      });
    }
    if (err?.status === 401 || err?.code === "invalid_api_key") {
      return res.status(401).json({
        error:
          "Erro de autenticação na OpenAI (API key inválida ou não configurada).",
        detail: err.message,
      });
    }

    return res.status(500).json({
      error: "Erro interno ao analisar a carteira.",
      detail: err.message,
    });
  }
});

// 10. Sobe o servidor
app.listen(port, () => {
  console.log(`Servidor ARCA rodando em http://localhost:${port}`);
});
