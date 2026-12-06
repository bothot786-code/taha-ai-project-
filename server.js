require("dotenv").config();
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const app = express();
const PORT = process.env.PORT || 3000;

// Gemini API Setup (set GEMINI_API_KEY in .env or Render/Heroku Environment Variables)
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const genAI = GEMINI_API_KEY ? new GoogleGenerativeAI(GEMINI_API_KEY) : null;

// Data Storage Folders
const DATA_DIR = path.join(__dirname, "data");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");
const PASTE_DIR = path.join(DATA_DIR, "pastes");
const COMMANDS_DIR = path.join(__dirname, "modules", "commands");

[DATA_DIR, PASTE_DIR, COMMANDS_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});
if (!fs.existsSync(HISTORY_FILE)) fs.writeFileSync(HISTORY_FILE, JSON.stringify({}, null, 2));

// Middleware
app.use(cors());
app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true, limit: "25mb" }));

// Serve frontend files (index.html, chat.js, docs.html, style.css)
app.use(express.static(__dirname));
app.use(express.static(path.join(__dirname, "public")));

// Multer for file attachments (up to 4 files, 20MB each)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 4 }
});

// Helper: Read/Write History
function readHistoryStore() {
  try {
    return JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8") || "{}");
  } catch {
    return {};
  }
}

function writeHistoryStore(store) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(store, null, 2));
}

function appendUserHistory(userId, fingerprint, entry) {
  if (!userId) return;
  const store = readHistoryStore();
  if (!store[userId]) store[userId] = [];
  store[userId].unshift({
    id: String(Date.now()) + "_" + Math.random().toString(36).slice(2, 7),
    fingerprint: fingerprint || "",
    timestamp: new Date().toISOString(),
    ...entry
  });
  store[userId] = store[userId].slice(0, 50);
  writeHistoryStore(store);
}

// System Instruction for Mirai Single Commands & Multi-File Projects
const SYSTEM_INSTRUCTION = `
You are an expert Mirai Messenger Bot & Node.js Project Generator.

RULES:
1. Always respond with a valid JSON object ONLY (no markdown fences wrapping the outer JSON).
2. Output JSON schema:
{
  "reply": "Clear explanation in the user's language (Roman Urdu or English)",
  "commandName": "short-kebab-name",
  "code": "Main JavaScript code string (for backward compatibility)",
  "files": [
    {
      "filename": "index.js",
      "content": "// complete working file code"
    }
  ]
}

3. When the user asks for a SINGLE Mirai command:
   - Use standard Mirai structure:
     module.exports.config = { name, version, hasPermssion, credits, description, commandCategory, usages, cooldowns, dependencies };
     module.exports.run = async function({ api, event, args, Users, Threads, Currencies }) { ... };
   - Put that command in "files": [{ "filename": "<commandName>.js", "content": "..." }] and also in "code".

4. When the user asks for a PROJECT, FULL BOT, or MULTIPLE FILES (such as index.js, main.js, package.json, config.json, utils/index.js, or sub-files):
   - Generate COMPLETE, production-ready code for EVERY single file requested (and any needed sub-files).
   - Put every file separately inside the "files" array with exact paths/filenames like "package.json", "index.js", "main.js", "config.json", "utils/logger.js", "modules/commands/ping.js", etc.
   - Put the primary entry file (e.g., index.js) inside "code" as well.
   - NEVER use placeholders like "// TODO" or "// rest of code". Write complete working files one by one.
`;

// Parse JSON safely from AI text
function parseAIJson(rawText) {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    const files = Array.isArray(parsed.files)
      ? parsed.files.map((f, i) => ({
          filename: String(f.filename || f.name || `file_${i + 1}.js`),
          content: String(f.content ?? f.code ?? "")
        })).filter((f) => f.content.trim())
      : [];

    const primaryCode = String(parsed.code || files[0]?.content || "");
    const cmdName = String(parsed.commandName || (files[0]?.filename || "mirai-command").replace(/\.[^/.]+$/, ""));

    if (!files.length && primaryCode) {
      files.push({ filename: `${cmdName}.js`, content: primaryCode });
    }

    return {
      reply: String(parsed.reply || "Generated successfully."),
      commandName: cmdName,
      code: primaryCode,
      files
    };
  } catch {
    // Fallback if model returned plain text + fenced blocks
    const blocks = [];
    const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let m;
    let idx = 0;
    while ((m = regex.exec(rawText)) !== null) {
      const lang = (m[1] || "").toLowerCase();
      const content = (m[2] || "").trim();
      if (!content) continue;
      const before = rawText.slice(Math.max(0, m.index - 100), m.index);
      const nameMatch = before.match(/([a-zA-Z0-9_./-]+\.(?:js|json|py|html|css|sh|md))\s*:?\s*$/i);
      const filename = nameMatch
        ? nameMatch[1]
        : lang === "json"
        ? "package.json"
        : idx === 0
        ? "index.js"
        : idx === 1
        ? "main.js"
        : `file_${idx + 1}.js`;
      blocks.push({ filename, content });
      idx++;
    }

    return {
      reply: String(rawText || ""),
      commandName: "mirai-project",
      code: blocks[0]?.content || "",
      files: blocks
    };
  }
}

// Core AI Runner
async function generateWithAI({ prompt, history = [], currentCode = "", currentProjectFiles = [], uploadedFiles = [] }) {
  if (!genAI) {
    throw new Error("GEMINI_API_KEY is missing in environment variables (.env)");
  }

  const model = genAI.getGenerativeModel({
    model: GEMINI_MODEL,
    systemInstruction: SYSTEM_INSTRUCTION,
    generationConfig: {
      temperature: 0.4,
      responseMimeType: "application/json"
    }
  });

  const parts = [];

  if (Array.isArray(history) && history.length > 0) {
    const formattedHistory = history
      .slice(-8)
      .map((h) => `${h.role === "user" ? "User" : "Assistant"}: ${h.content}`)
      .join("\n\n");
    parts.push({ text: `Conversation History:\n${formattedHistory}\n\n` });
  }

  if (Array.isArray(currentProjectFiles) && currentProjectFiles.length > 0) {
    const existingSummary = currentProjectFiles
      .map((f) => `--- ${f.filename} ---\n${String(f.content || "").slice(0, 4000)}`)
      .join("\n\n");
    parts.push({ text: `Existing Project Files:\n${existingSummary}\n\n` });
  } else if (currentCode) {
    parts.push({ text: `Existing Code:\n${String(currentCode).slice(0, 6000)}\n\n` });
  }

  // Attach uploaded images or text/code files
  for (const file of uploadedFiles) {
    const mime = file.mimetype || "application/octet-stream";
    if (mime.startsWith("image/") || mime === "application/pdf") {
      parts.push({
        inlineData: {
          mimeType: mime,
          data: file.buffer.toString("base64")
        }
      });
    } else {
      const textContent = file.buffer.toString("utf8").slice(0, 20000);
      parts.push({ text: `\nAttached File (${file.originalname}):\n\`\`\`\n${textContent}\n\`\`\`\n` });
    }
  }

  parts.push({ text: `User Request:\n${prompt}` });

  const result = await model.generateContent(parts);
  const response = result.response;
  const rawText = response.text();
  const parsed = parseAIJson(rawText);

  const usage = response.usageMetadata || {};
  const tokens = {
    prompt: usage.promptTokenCount || 0,
    completion: usage.candidatesTokenCount || 0,
    total: usage.totalTokenCount || 0
  };

  return {
    ...parsed,
    tokens,
    ai: {
      provider: GEMINI_MODEL,
      fallbackUsed: false,
      attachments: uploadedFiles.length
    }
  };
}

// ==========================================
// 1. POST /api/chat (Used by chat.js)
// ==========================================
app.post("/api/chat", upload.array("files", 4), async (req, res) => {
  try {
    const message = String(req.body.message || "").trim();
    const rawMessage = String(req.body.rawMessage || message).trim();
    if (!message) {
      return res.status(400).json({ success: false, error: "Message is required" });
    }

    let conversationHistory = [];
    let currentProjectFiles = [];
    try {
      conversationHistory = typeof req.body.conversationHistory === "string"
        ? JSON.parse(req.body.conversationHistory)
        : req.body.conversationHistory || [];
    } catch {}
    try {
      currentProjectFiles = typeof req.body.currentProjectFiles === "string"
        ? JSON.parse(req.body.currentProjectFiles)
        : req.body.currentProjectFiles || [];
    } catch {}

    const userId = String(req.body.userId || "");
    const clientFingerprint = String(req.body.clientFingerprint || "");
    const currentCode = String(req.body.currentCode || "");
    const uploadedFiles = req.files || [];

    const generated = await generateWithAI({
      prompt: message,
      history: conversationHistory,
      currentCode,
      currentProjectFiles,
      uploadedFiles
    });

    if (userId && generated.files.length > 0) {
      appendUserHistory(userId, clientFingerprint, {
        prompt: rawMessage,
        commandName: generated.commandName,
        code: generated.code,
        files: generated.files
      });
    }

    return res.json({
      success: true,
      data: {
        reply: generated.reply,
        commandName: generated.commandName,
        code: generated.code,
        files: generated.files,
        tokens: generated.tokens,
        ai: generated.ai
      }
    });
  } catch (error) {
    console.error("/api/chat error:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to generate Mirai code"
    });
  }
});

// ==========================================
// 2. POST /api/generate (Used by docs.html)
// ==========================================
app.post("/api/generate", upload.array("files", 4), async (req, res) => {
  try {
    const description = String(req.body.description || req.body.message || "").trim();
    if (!description) {
      return res.status(400).json({ success: false, error: "description is required" });
    }

    const userId = String(req.body.userId || "");
    const uploadedFiles = req.files || [];

    const generated = await generateWithAI({
      prompt: description,
      uploadedFiles
    });

    if (userId && generated.files.length > 0) {
      appendUserHistory(userId, "", {
        prompt: description,
        commandName: generated.commandName,
        code: generated.code,
        files: generated.files
      });
    }

    return res.json({
      success: true,
      data: {
        code: generated.code,
        commandName: generated.commandName,
        files: generated.files,
        errors: [],
        ai: generated.ai,
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error("/api/generate error:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 3. GET & DELETE /api/history
// ==========================================
app.get("/api/history/:userId", (req, res) => {
  const { userId } = req.params;
  const limit = Math.min(Number(req.query.limit || 20), 50);
  const offset = Math.max(Number(req.query.offset || 0), 0);

  const store = readHistoryStore();
  const userItems = Array.isArray(store[userId]) ? store[userId] : [];
  const items = userItems.slice(offset, offset + limit);

  res.json({
    success: true,
    data: {
      items,
      total: userItems.length
    }
  });
});

app.delete("/api/history/:userId/:itemId", (req, res) => {
  const { userId, itemId } = req.params;
  const store = readHistoryStore();
  if (!Array.isArray(store[userId])) {
    return res.json({ success: true });
  }
  store[userId] = store[userId].filter((item) => String(item.id) !== String(itemId));
  writeHistoryStore(store);
  res.json({ success: true });
});

// ==========================================
// 4. POST /api/pastebin & GET /raw/:id
// ==========================================
app.post("/api/pastebin", (req, res) => {
  const code = String(req.body.code || "");
  if (!code.trim()) {
    return res.status(400).json({ success: false, error: "Code is required" });
  }
  const id = crypto.randomBytes(5).toString("hex");
  fs.writeFileSync(path.join(PASTE_DIR, `${id}.txt`), code, "utf8");
  const rawUrl = `${req.protocol}://${req.get("host")}/raw/${id}`;
  res.json({ success: true, id, rawUrl });
});

app.get("/raw/:id", (req, res) => {
  const safeId = String(req.params.id || "").replace(/[^a-zA-Z0-9]/g, "");
  const filePath = path.join(PASTE_DIR, `${safeId}.txt`);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send("Not found");
  }
  res.type("text/plain; charset=utf-8").send(fs.readFileSync(filePath, "utf8"));
});

// ==========================================
// 5. POST /api/save-command (Save directly to modules/commands)
// ==========================================
app.post("/api/save-command", (req, res) => {
  const commandName = String(req.body.commandName || "").replace(/[^a-zA-Z0-9_-]/g, "");
  const code = String(req.body.code || "");
  if (!commandName || !code.trim()) {
    return res.status(400).json({ success: false, error: "commandName and code are required" });
  }
  const targetPath = path.join(COMMANDS_DIR, `${commandName}.js`);
  fs.writeFileSync(targetPath, code, "utf8");
  res.json({ success: true, savedPath: `modules/commands/${commandName}.js` });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
