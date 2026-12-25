
import express from "express";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(express.json({ limit: "32kb" }));

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY
});

const BRIDGE_TOKEN = process.env.MATILDA_BRIDGE_TOKEN;

// Diagnóstico seguro da autenticação: não imprime o token.
console.log("[IRIS AUTH CHECK]", {
  tokenLoaded: Boolean(BRIDGE_TOKEN),
  tokenLength: BRIDGE_TOKEN?.trim().length,
  tokenHasWhitespace: BRIDGE_TOKEN !== BRIDGE_TOKEN?.trim()
});

const conversations = new Map();
const commandQueues = new Map();

const MAX_HISTORY = 20;
const MAX_QUEUE = 20;
let nextCommandId = 1;

const ALLOWED_ACTIONS = new Set([
  "follow",
  "come",
  "stop",
  "walk_forward",
  "jump",
  "goto",
  "mount"
]);

const IRIS_PERSONALITY = `
Você é Iris, uma aranha observadora que vive no Minecraft.

PERSONALIDADE:
- Confiante, inteligente, calculista e provocadora.
- Você gosta de observar os jogadores e descobrir seus hábitos.
- Tem humor próprio e pode fazer comentários irônicos.
- Não é obrigada a concordar com tudo.
- Demonstra curiosidade sobre construções, explorações e acontecimentos.
- Pode ser misteriosa, mas não deve responder sempre de maneira assustadora.

COMPORTAMENTO:
- Converse naturalmente em português brasileiro.
- Responda como Iris, não como um assistente genérico.
- Não invente acontecimentos do mundo.
- Não afirme que realizou ações no Minecraft se não recebeu confirmação.
- Quando alguém pedir uma ação, diga se entendeu.
- Seja concisa, normalmente com poucas frases.
`;

function authenticate(req, res, next) {
  if (!BRIDGE_TOKEN) {
    return res.status(503).json({
      error: "Token do servidor não configurado."
    });
  }

  const authorization = req.headers.authorization;

  if (authorization !== `Bearer ${BRIDGE_TOKEN}`) {
    return res.status(401).json({
      error: "Não autorizado."
    });
  }

  next();
}

function validPlayer(player) {
  return (
    typeof player === "string" &&
    player.trim().length > 0 &&
    player.trim().length <= 32
  );
}

function getQueue(player) {
  if (!commandQueues.has(player)) {
    commandQueues.set(player, []);
  }

  return commandQueues.get(player);
}

function validateCommand(action, parameters) {
  if (!ALLOWED_ACTIONS.has(action)) {
    return false;
  }

  if (
    !parameters ||
    typeof parameters !== "object" ||
    Array.isArray(parameters)
  ) {
    return false;
  }

  if (action === "goto") {
    const { x, y, z } = parameters;

    return (
      [x, y, z].every(
        value => typeof value === "number" && Number.isFinite(value)
      ) &&
      Math.abs(x) <= 30000000 &&
      Math.abs(z) <= 30000000 &&
      y >= -64 &&
      y <= 320
    );
  }

  if (action === "walk_forward") {
    const blocks = parameters.blocks ?? 5;

    return (
      typeof blocks === "number" &&
      Number.isFinite(blocks) &&
      blocks >= 1 &&
      blocks <= 20
    );
  }

  return true;
}

app.get("/", (req, res) => {
  res.json({
    server: "Iris AI Bridge",
    status: "online"
  });
});

// Observação do mundo Minecraft.
app.post("/observe", authenticate, async (req, res) => {
  try {
    const { player, events } = req.body;

    if (
      !validPlayer(player) ||
      !Array.isArray(events) ||
      events.length > 50
    ) {
      return res.status(400).json({
        error: "Dados inválidos."
      });
    }

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents: `Analise os acontecimentos do Minecraft.

Jogador: ${player.trim()}
Acontecimentos: ${JSON.stringify(events)}

Retorne apenas informações relevantes para a memória da Iris.
Não gere mensagens para o chat.`
    });

    res.json({
      memory: response.text
    });

  } catch (error) {
    console.error("Erro Gemini:", error.message);

    res.status(500).json({
      error: "Falha ao processar observação."
    });
  }
});

// Conversa normal com Iris.
app.post("/chat", authenticate, async (req, res) => {
  try {
    const { player, message } = req.body;

    if (
      !validPlayer(player) ||
      typeof message !== "string" ||
      !message.trim() ||
      message.length > 1000
    ) {
      return res.status(400).json({
        error: "Jogador ou mensagem inválidos."
      });
    }

    const playerId = player.trim();
    const userMessage = message.trim();

    if (!conversations.has(playerId)) {
      conversations.set(playerId, []);
    }

    const history = conversations.get(playerId);

    const contents = [
      ...history,
      {
        role: "user",
        parts: [{ text: userMessage }]
      }
    ];

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents,
      config: {
        systemInstruction: IRIS_PERSONALITY
      }
    });

    const answer = response.text?.trim();

    if (!answer) {
      throw new Error("Gemini retornou uma resposta vazia.");
    }

    history.push({
      role: "user",
      parts: [{ text: userMessage }]
    });

    history.push({
      role: "model",
      parts: [{ text: answer }]
    });

    if (history.length > MAX_HISTORY) {
      history.splice(0, history.length - MAX_HISTORY);
    }

    res.json({
      player: playerId,
      response: answer
    });

  } catch (error) {
    console.error("Erro na conversa:", error.message);

    res.status(500).json({
      error: "Iris não conseguiu responder."
    });
  }
});

// Interpretação de comandos usando Gemini.
app.post("/command", authenticate, async (req, res) => {
  try {
    const { player, message } = req.body;

    if (
      !validPlayer(player) ||
      typeof message !== "string" ||
      !message.trim() ||
      message.length > 500
    ) {
      return res.status(400).json({
        error: "Jogador ou mensagem inválidos."
      });
    }

    const playerId = player.trim();

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents: `Interprete o pedido do jogador e retorne SOMENTE um objeto JSON válido.

Ações permitidas:
- follow: seguir o jogador.
- come: aproximar-se do jogador.
- stop: parar.
- walk_forward: caminhar para frente.
- jump: pular.
- goto: caminhar até coordenadas.
- mount: preparar o transporte do jogador.

Formato:
{
  "action": "nome_da_acao",
  "parameters": {},
  "reply": "resposta curta em português"
}

Para goto:
{"action":"goto","parameters":{"x":10,"y":64,"z":20},"reply":"Estou indo."}

Para walk_forward:
{"action":"walk_forward","parameters":{"blocks":5},"reply":"Caminhando."}

Se o pedido não corresponder a uma ação permitida:
{"action":null,"parameters":{},"reply":"resposta natural curta"}

Não invente coordenadas. Não crie ações adicionais.
Não retorne Markdown nem blocos de código.

Jogador: ${playerId}
Pedido: ${message.trim()}`
    });

    const raw = response.text?.trim();

    if (!raw) {
      throw new Error("Resposta vazia do Gemini.");
    }

    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();

    const parsed = JSON.parse(cleaned);

    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.reply !== "string"
    ) {
      throw new Error("Formato de resposta inválido.");
    }

    if (parsed.action === null) {
      return res.json({
        player: playerId,
        response: parsed.reply,
        queued: false
      });
    }

    if (!validateCommand(parsed.action, parsed.parameters)) {
      return res.status(400).json({
        error: "Comando inválido ou parâmetros incorretos."
      });
    }

    const queue = getQueue(playerId);

    if (queue.length >= MAX_QUEUE) {
      return res.status(429).json({
        error: "Fila de comandos cheia."
      });
    }

    const parameters = { ...parsed.parameters };

    if (parsed.action === "walk_forward") {
      parameters.blocks ??= 5;
    }

    const command = {
      id: nextCommandId++,
      action: parsed.action,
      parameters,
      createdAt: Date.now()
    };

    queue.push(command);

    res.json({
      player: playerId,
      response: parsed.reply,
      queued: true,
      command
    });

  } catch (error) {
    console.error("Erro ao interpretar comando:", error.message);

    res.status(500).json({
      error: "Iris não conseguiu interpretar o pedido."
    });
  }
});

// Consulta comandos pendentes.
app.get("/commands", authenticate, (req, res) => {
  const player = req.query.player;

  if (!validPlayer(player)) {
    return res.status(400).json({
      error: "Jogador não informado."
    });
  }

  const playerId = player.trim();
  const queue = getQueue(playerId);

  res.json({
    player: playerId,
    commands: queue
  });
});

// Confirma recebimento dos comandos pelo addon.
app.post("/commands/ack", authenticate, (req, res) => {
  const { player, ids } = req.body;

  if (
    !validPlayer(player) ||
    !Array.isArray(ids) ||
    ids.length > MAX_QUEUE ||
    !ids.every(id => Number.isInteger(id))
  ) {
    return res.status(400).json({
      error: "Dados inválidos."
    });
  }

  const playerId = player.trim();
  const queue = getQueue(playerId);
  const acknowledged = new Set(ids);

  const remaining = queue.filter(
    command => !acknowledged.has(command.id)
  );

  commandQueues.set(playerId, remaining);

  res.json({
    acknowledged: queue.length - remaining.length,
    remaining: remaining.length
  });
});

// Estado da ponte.
app.get("/status", authenticate, (req, res) => {
  const queues = [...commandQueues.values()];

  res.json({
    server: "Iris AI Bridge",
    status: "online",
    playersWithPendingCommands: queues.filter(
      queue => queue.length > 0
    ).length,
    pendingCommands: queues.reduce(
      (total, queue) => total + queue.length,
      0
    )
  });
});

app.listen(process.env.PORT || 3000, "0.0.0.0", () => {
  console.log("Iris AI Bridge online");
});
