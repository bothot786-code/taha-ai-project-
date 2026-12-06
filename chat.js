/**
 * AI Command & Project Generator - Chat Interface (Mirai & Multi-File Ready)
 */

const API_BASE = window.location.origin + "/api";

// User ID - persistent per browser
let userId = localStorage.getItem("ai_gen_user_id");
if (!userId) {
    userId = "user_" + Math.random().toString(36).substr(2, 12);
    localStorage.setItem("ai_gen_user_id", userId);
}

let clientFingerprint = localStorage.getItem("ai_gen_fingerprint") || "";

async function sha256Browser(text) {
    if (window.crypto?.subtle) {
        const data = new TextEncoder().encode(text);
        const digest = await crypto.subtle.digest("SHA-256", data);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
    }
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    return `fallback_${Math.abs(hash)}`;
}

function canvasFingerprint() {
    try {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        if (!ctx) return "no-canvas";
        canvas.width = 220;
        canvas.height = 40;
        ctx.textBaseline = "top";
        ctx.font = "16px Arial";
        ctx.fillStyle = "#8b5cf6";
        ctx.fillRect(0, 0, 220, 40);
        ctx.fillStyle = "#06b6d4";
        ctx.fillText("Taha Command Studio", 6, 8);
        return canvas.toDataURL().slice(-160);
    } catch {
        return "canvas-error";
    }
}

async function initClientFingerprint() {
    if (clientFingerprint) return clientFingerprint;
    const parts = [
        navigator.userAgent,
        navigator.language,
        navigator.languages?.join(",") || "",
        navigator.platform || "",
        Intl.DateTimeFormat().resolvedOptions().timeZone || "",
        `${screen.width}x${screen.height}x${screen.colorDepth}`,
        `${window.devicePixelRatio || 1}`,
        `${navigator.hardwareConcurrency || 0}`,
        `${navigator.deviceMemory || 0}`,
        `${navigator.maxTouchPoints || 0}`,
        canvasFingerprint()
    ];
    clientFingerprint = await sha256Browser(parts.join("|"));
    localStorage.setItem("ai_gen_fingerprint", clientFingerprint);
    return clientFingerprint;
}

function identityQuery() {
    const params = new URLSearchParams({ limit: "10", fingerprint: clientFingerprint || "" });
    return params.toString();
}

// Session ID - changes with each new chat
let sessionId = null;

// State
let conversationHistory = [];
let currentCode = "";
let currentCommandName = "";
let currentProjectFiles = [];
let controller = null;
let selectedFiles = [];
const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const generatedBatches = {};

// Configure Marked
if (typeof marked !== 'undefined') {
    marked.use({ breaks: true, gfm: true });
}

// Stop Generation
function stopGeneration() {
    if (controller) {
        controller.abort();
        controller = null;
        showToast("Generation stopped by user");

        updateButtonState("default");
        typing.classList.remove("active");
        chatInput.focus();
    }
}

// DOM Elements
const chatArea = document.getElementById("chatArea");
const chatContainer = document.getElementById("chatContainer");
const chatInput = document.getElementById("chatInput");
const sendBtn = document.getElementById("sendBtn");
const typing = document.getElementById("typing");
const welcome = document.getElementById("welcome");
const toast = document.getElementById("toast");
const fileInput = document.getElementById("fileInput");
const filePreview = document.getElementById("filePreview");

function autoResize(el) {
    el.style.height = "auto";
    const maxHeight = 200;

    if (el.scrollHeight > maxHeight) {
        el.style.height = maxHeight + "px";
        el.style.overflowY = "auto";
    } else {
        el.style.height = el.scrollHeight + "px";
        el.style.overflowY = "hidden";
    }
}

function handleKeyDown(e) {
    const isMobile = window.innerWidth <= 768;

    if (e.key === "Enter") {
        if (isMobile) {
            return;
        } else if (!e.shiftKey) {
            e.preventDefault();
            handleMainButtonClick();
        }
    }
}

function updateButtonState(state) {
    if (state === "loading") {
        sendBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12"></rect></svg>`;
        sendBtn.disabled = false;
    } else {
        sendBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" /></svg>`;
        sendBtn.disabled = false;
    }
}

function handleMainButtonClick() {
    if (controller) {
        stopGeneration();
    } else {
        sendMessage();
    }
}

// Detect if user asks for Mirai or multiple project files
function isMiraiOrProjectPrompt(text) {
    return /\b(mirai|project|sub[-\s]?file|files|main\.js|index\.js|package\.json)\b/i.test(text || "");
}

function buildEffectivePrompt(message) {
    if (!isMiraiOrProjectPrompt(message)) return message;
    return `${message}\n\n[Instruction: Provide Mirai-compatible code and separate complete files one by one (such as index.js, main.js, package.json, and sub-files as needed). Do not skip or combine files.]`;
}

// Extract files from backend data.files OR fallback from markdown blocks
function normalizeGeneratedFiles(data, fallbackCommandName = "command") {
    if (Array.isArray(data?.files) && data.files.length > 0) {
        return data.files.map((f, index) => ({
            filename: String(f.filename || f.name || `${fallbackCommandName}_${index + 1}.js`),
            content: String(f.content ?? f.code ?? "")
        })).filter(f => f.content.trim().length > 0);
    }

    if (data?.code && String(data.code).trim().length > 0) {
        const baseName = String(data.commandName || fallbackCommandName || "command").replace(/\.[^/.]+$/, "");
        return [{
            filename: `${baseName}.js`,
            content: String(data.code)
        }];
    }

    // Fallback: parse fenced blocks from reply if backend only returned markdown text
    const replyText = String(data?.reply || "");
    const blocks = [];
    const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let match;
    let idx = 0;

    while ((match = regex.exec(replyText)) !== null) {
        const lang = (match[1] || "").toLowerCase();
        const body = (match[2] || "").trim();
        if (!body) continue;

        // Check if a filename was written right before the code fence
        const before = replyText.slice(Math.max(0, match.index - 120), match.index);
        const fileMatch = before.match(/([a-zA-Z0-9_./-]+\.(?:js|json|py|html|css|sh|md))\s*:?\s*$/i);

        let filename = fileMatch ? fileMatch[1] : "";
        if (!filename) {
            if (lang === "json") filename = "package.json";
            else if (idx === 0) filename = "index.js";
            else if (idx === 1) filename = "main.js";
            else filename = `module_${idx + 1}.js`;
        }

        blocks.push({ filename, content: body });
        idx++;
    }

    return blocks;
}

function getLanguageClass(filename) {
    const ext = (String(filename || "").split(".").pop() || "").toLowerCase();
    if (ext === "json") return "language-json";
    if (ext === "py") return "language-python";
    if (ext === "html") return "language-markup";
    if (ext === "css") return "language-css";
    if (ext === "sh" || ext === "bash") return "language-bash";
    if (ext === "md") return "language-markdown";
    return "language-javascript";
}

// Send Message
async function sendMessage() {
    const message = chatInput.value.trim();
    if (!message) {
        if (selectedFiles.length > 0) {
            showToast("Please add a prompt for the attached file(s)");
        }
        return;
    }

    if (!sessionId) {
        sessionId = "session_" + Math.random().toString(36).substr(2, 12);
    }

    const filesToSend = selectedFiles.slice();
    const fileSummaries = filesToSend.map(file => ({
        name: file.name,
        size: file.size,
        type: file.type || "application/octet-stream"
    }));

    welcome.style.display = "none";
    chatContainer.style.display = "block";

    addUserMessage(message, fileSummaries);
    chatInput.value = "";
    clearSelectedFiles();

    chatInput.style.height = "auto";
    chatInput.style.overflowY = "hidden";

    const historyForRequest = conversationHistory.slice(-8).map(msg => ({
        role: msg.role,
        content: String(msg.content || "").slice(0, 6000)
    }));
    const historyText = fileSummaries.length
        ? `${message}\n\n[Attached files: ${fileSummaries.map(file => file.name).join(", ")}]`
        : message;
    conversationHistory.push({ role: "user", content: historyText });

    controller = new AbortController();
    const signal = controller.signal;

    typing.classList.add("active");
    updateButtonState("loading");
    scrollToBottom();

    const effectiveMessage = buildEffectivePrompt(message);
    const projectMode = isMiraiOrProjectPrompt(message);

    try {
        await initClientFingerprint();
        const fetchOptions = { method: "POST", signal };

        if (filesToSend.length > 0) {
            const formData = new FormData();
            formData.append("message", effectiveMessage);
            formData.append("rawMessage", message);
            formData.append("framework", "mirai");
            formData.append("multiFile", projectMode ? "true" : "false");
            formData.append("conversationHistory", JSON.stringify(historyForRequest));
            formData.append("currentCode", currentCode || "");
            formData.append("currentProjectFiles", JSON.stringify(currentProjectFiles));
            formData.append("userId", userId);
            formData.append("clientFingerprint", clientFingerprint || "");
            formData.append("sessionId", sessionId);
            filesToSend.forEach(file => formData.append("files", file, file.name));
            fetchOptions.body = formData;
        } else {
            fetchOptions.headers = { "Content-Type": "application/json" };
            fetchOptions.body = JSON.stringify({
                message: effectiveMessage,
                rawMessage: message,
                framework: "mirai",
                multiFile: projectMode,
                conversationHistory: historyForRequest,
                currentCode,
                currentProjectFiles,
                userId,
                clientFingerprint,
                sessionId
            });
        }

        const response = await fetch(`${API_BASE}/chat`, fetchOptions);
        const rawText = await response.text();
        let result;
        try {
            result = rawText ? JSON.parse(rawText) : {};
        } catch {
            result = { success: false, error: rawText || `HTTP ${response.status}` };
        }
        typing.classList.remove("active");

        if (!response.ok) {
            addAIMessage("Sorry, server returned an error: " + (result.error || result.message || `HTTP ${response.status}`));
        } else if (result.success) {
            const payload = result.data || {};
            const { reply, commandName, tokens, ai } = payload;
            const normalizedFiles = normalizeGeneratedFiles(payload, commandName || "mirai-command");

            conversationHistory.push({ role: "assistant", content: reply || "" });

            if (normalizedFiles.length > 0) {
                currentProjectFiles = normalizedFiles;
                currentCode = normalizedFiles[0].content;
                currentCommandName = commandName || normalizedFiles[0].filename.replace(/\.[^/.]+$/, "");
            }

            addAIMessage(reply, normalizedFiles, tokens, ai);
            if (normalizedFiles.length > 0) loadHistory();
        } else {
            addAIMessage("Sorry, I encountered an error: " + (result.error || "Unknown error"));
        }
    } catch (error) {
        typing.classList.remove("active");

        if (error.name === 'AbortError') {
            // Handled by stopGeneration
        } else {
            console.error("Error:", error);
            addAIMessage("Sorry, something went wrong: " + (error.message || "Please check the server."));
        }
    } finally {
        updateButtonState("default");
        controller = null;
        chatInput.focus();
        scrollToBottom();
    }
}

// Add User Message
function addUserMessage(text, files = []) {
    const div = document.createElement("div");
    div.className = "message user";

    const attachmentsHtml = files.length ? `
      <div class="user-attachments">
        ${files.map(file => `<span class="user-attachment-chip">${escapeHtml(file.name)} · ${formatFileSize(file.size)}</span>`).join("")}
      </div>
    ` : "";

    div.innerHTML = `
    <div class="message-inner">
      <div class="message-bubble">${escapeHtml(text)}${attachmentsHtml}</div>
    </div>
  `;
    chatContainer.appendChild(div);
}

// Add AI Message (Renders single or multiple project files separately)
function addAIMessage(text, files = [], tokens = null, ai = null) {
    const div = document.createElement("div");
    div.className = "message ai";

    let htmlContent = text || "";
    try {
        if (typeof marked !== 'undefined' && text) {
            htmlContent = marked.parse(text);
        } else {
            htmlContent = escapeHtml(text || "").replace(/\n/g, "<br>");
        }
    } catch (e) {
        console.error("Markdown parsing error:", e);
        htmlContent = escapeHtml(text || "").replace(/\n/g, "<br>");
    }

    const safeFiles = Array.isArray(files) ? files : [];
    const batchId = "batch_" + Math.random().toString(36).substr(2, 9);
    generatedBatches[batchId] = safeFiles;

    let bulkBarHtml = "";
    if (safeFiles.length > 1) {
        bulkBarHtml = `
      <div class="code-actions" style="margin: 12px 0 6px;">
        <button class="code-btn download-all-btn" onclick="downloadAllFiles('${batchId}')" title="Download All Files">
          <span>Download All (${safeFiles.length} files)</span>
        </button>
      </div>
    `;
    }

    const filesHtml = safeFiles.map((file, index) => `
      <div class="code-block">
        <div class="code-header">
          <span>${escapeHtml(file.filename || `file_${index + 1}.js`)}</span>
          <div class="code-actions">
            <button class="code-btn" onclick="copyFileByIndex('${batchId}', ${index})" title="Copy Code">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                <span>Copy</span>
            </button>
            <button class="code-btn" onclick="generatePastebinLink('${batchId}', ${index})" title="Generate Link">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
                    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
                </svg>
                <span>Link</span>
            </button>
            <button class="code-btn" onclick="downloadFileByIndex('${batchId}', ${index})" title="Download File">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                    <polyline points="7 10 12 15 17 10"></polyline>
                    <line x1="12" y1="15" x2="12" y2="3"></line>
                </svg>
                <span>Download</span>
            </button>
          </div>
        </div>
        <div class="code-body">
          <pre><code class="${getLanguageClass(file.filename)}">${escapeHtml(file.content)}</code></pre>
        </div>
      </div>
    `).join("");

    let tokenHtml = "";
    if (tokens && tokens.total > 0) {
        tokenHtml = `
        <div class="token-info">
            Tokens: <span class="token-count">${tokens.prompt}</span> prompt + 
            <span class="token-count">${tokens.completion}</span> completion = 
            <span class="token-total">${tokens.total}</span> total
        </div>
        `;
    }

    let aiInfoHtml = "";
    if (ai) {
        const fileText = ai.attachments ? ` · ${ai.attachments} file(s) used` : "";
        const fallbackText = ai.fallbackUsed ? " · legacy fallback used" : "";
        aiInfoHtml = `<div class="token-info">AI route: ${escapeHtml(ai.provider || "primary")}${fileText}${fallbackText}</div>`;
    }

    div.innerHTML = `
    <div class="message-inner">
      <div class="avatar">
        <svg viewBox="0 0 24 24" width="24" height="24">
          <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z" />
        </svg>
      </div>
      <div class="content">
        <div class="markdown-content">${htmlContent}</div>
        ${bulkBarHtml}
        ${filesHtml}
        ${tokenHtml}
        ${aiInfoHtml}
      </div>
    </div>
  `;

    chatContainer.appendChild(div);

    if (safeFiles.length > 0 && typeof Prism !== "undefined") {
        Prism.highlightAllUnder(div);
    }
}

// Use Example
function useExample(btn) {
    const text = btn.dataset.text || btn.textContent.trim();
    chatInput.value = text;
    autoResize(chatInput);
    chatInput.focus();
}

// File Attachments
function openFilePicker() {
    if (fileInput) fileInput.click();
}

function handleFileSelection(event) {
    const incoming = Array.from(event.target.files || []);
    if (!incoming.length) return;

    for (const file of incoming) {
        if (selectedFiles.length >= MAX_ATTACHMENTS) {
            showToast(`You can attach up to ${MAX_ATTACHMENTS} files`);
            break;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
            showToast(`${file.name} is larger than 20MB`);
            continue;
        }
        selectedFiles.push(file);
    }

    event.target.value = "";
    renderFilePreview();
}

function renderFilePreview() {
    if (!filePreview) return;
    if (!selectedFiles.length) {
        filePreview.style.display = "none";
        filePreview.innerHTML = "";
        return;
    }

    filePreview.style.display = "flex";
    filePreview.innerHTML = selectedFiles.map((file, index) => `
        <div class="file-chip" title="${escapeHtml(file.name)}">
            <span>${fileIcon(file)} ${escapeHtml(file.name)} · ${formatFileSize(file.size)}</span>
            <button type="button" onclick="removeSelectedFile(${index})" aria-label="Remove ${escapeHtml(file.name)}">×</button>
        </div>
    `).join("");
}

function removeSelectedFile(index) {
    selectedFiles.splice(index, 1);
    renderFilePreview();
}

function clearSelectedFiles() {
    selectedFiles = [];
    renderFilePreview();
}

function fileIcon(file) {
    const type = file.type || "";
    const name = (file.name || "").toLowerCase();
    if (type.startsWith("image/")) return "IMG";
    if (name.endsWith(".js") || name.endsWith(".ts") || name.endsWith(".jsx") || name.endsWith(".tsx")) return "JS";
    if (name.endsWith(".py")) return "PY";
    if (name.endsWith(".json")) return "JSON";
    return "FILE";
}

function formatFileSize(bytes) {
    const size = Number(bytes || 0);
    if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(2)} MB`;
    if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${size} B`;
}

// Start New Chat
function startNewChat() {
    conversationHistory = [];
    currentCode = "";
    currentCommandName = "";
    currentProjectFiles = [];
    sessionId = null;
    clearSelectedFiles();
    chatContainer.innerHTML = "";
    chatContainer.style.display = "none";
    welcome.style.display = "flex";
    document.getElementById("sidebar")?.classList.remove("open");
    document.getElementById("sidebarOverlay")?.classList.remove("open");
    showToast("New chat started");
}

// Copy Code (single or per-file)
function copyFileByIndex(batchId, index) {
    const file = generatedBatches[batchId]?.[index];
    const text = file ? file.content : currentCode;
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
        showToast(`Copied ${file?.filename || "code"}!`);
    });
}

function copyCode() {
    if (!currentCode) return;
    navigator.clipboard.writeText(currentCode).then(() => {
        showToast("Copied to clipboard!");
    });
}

// Generate Pastebin Link
async function generatePastebinLink(batchId = null, index = 0) {
    const file = batchId ? generatedBatches[batchId]?.[index] : null;
    const codeToUpload = file ? file.content : currentCode;
    const nameToUpload = file ? file.filename : (currentCommandName || "Generated Command");
    if (!codeToUpload) return;

    showToast(`Generating link for ${nameToUpload}...`);

    try {
        const response = await fetch(`${API_BASE}/pastebin`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                code: codeToUpload,
                name: nameToUpload
            })
        });

        const result = await response.json();

        if (result.success) {
            await navigator.clipboard.writeText(result.rawUrl);
            showToast("Raw URL copied to clipboard!");
        } else {
            showToast("Error: " + result.error);
        }
    } catch (error) {
        console.error("Link generation error:", error);
        showToast("Failed to generate link");
    }
}

// Download Single or All Files
function downloadFileByIndex(batchId, index) {
    const file = generatedBatches[batchId]?.[index];
    if (!file) return downloadCode();
    const rawName = String(file.filename || `file_${index + 1}.js`).split("/").pop();
    const filename = rawName.includes(".") ? rawName : `${rawName}.js`;
    const mimeType = filename.endsWith(".json") ? "application/json" : "text/plain;charset=utf-8";
    const blob = new Blob([file.content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Downloaded ${filename}`);
}

function downloadAllFiles(batchId) {
    const files = generatedBatches[batchId] || [];
    if (!files.length) return;
    files.forEach((_, idx) => {
        setTimeout(() => downloadFileByIndex(batchId, idx), idx * 250);
    });
}

function downloadCode() {
    if (!currentCode) return;
    const filename = `${currentCommandName || "command"}.js`;
    const blob = new Blob([currentCode], { type: "text/javascript" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Downloaded ${filename}`);
}

// Load History
async function loadHistory() {
    try {
        await initClientFingerprint();
        const response = await fetch(`${API_BASE}/history/${encodeURIComponent(userId)}?${identityQuery()}`);
        const result = await response.json();
        const list = document.getElementById("historyList");

        if (result.success && result.data.items.length > 0) {
            list.innerHTML = result.data.items.map(item => `
        <div class="history-item" title="${escapeHtml(item.prompt)}">
          <span class="history-item-text" onclick="loadHistoryItem('${escapeHtml(item.id)}')">
            ${escapeHtml(item.commandName || "Project")} - ${escapeHtml(String(item.prompt || "").slice(0, 25))}...
          </span>
          <button class="history-delete-btn" onclick="event.stopPropagation(); deleteHistoryItem('${escapeHtml(item.id)}')" title="Delete">
            <svg viewBox="0 0 24 24" fill="none">
              <path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14z"/>
              <line x1="10" y1="11" x2="10" y2="17"/>
              <line x1="14" y1="11" x2="14" y2="17"/>
            </svg>
          </button>
        </div>
      `).join("");
        } else {
            list.innerHTML = '<div class="history-item" style="color:var(--text-muted)">No recent chats</div>';
        }
    } catch (error) {
        console.error("Error loading history:", error);
    }
}

// Load History Item
async function loadHistoryItem(itemId) {
    try {
        await initClientFingerprint();
        const response = await fetch(`${API_BASE}/history/${encodeURIComponent(userId)}?${identityQuery()}`);
        const result = await response.json();

        if (result.success) {
            const item = result.data.items.find(i => String(i.id) === String(itemId));
            if (item) {
                welcome.style.display = "none";
                chatContainer.style.display = "block";
                chatContainer.innerHTML = "";

                const restoredFiles = normalizeGeneratedFiles(item, item.commandName || "command");
                addUserMessage(item.prompt);
                addAIMessage("Here's your generated Mirai code/project:", restoredFiles);

                currentProjectFiles = restoredFiles;
                currentCode = restoredFiles[0]?.content || item.code || "";
                currentCommandName = item.commandName || "command";
                conversationHistory = [
                    { role: "user", content: item.prompt },
                    { role: "assistant", content: JSON.stringify(restoredFiles) }
                ];
            }
        }
    } catch {
        showToast("Failed to load");
    }
}

// Scroll to Bottom
function scrollToBottom() {
    setTimeout(() => {
        chatArea.scrollTop = chatArea.scrollHeight;
    }, 100);
}

// Show Toast
function showToast(message) {
    toast.textContent = message;
    toast.classList.add("show");
    setTimeout(() => toast.classList.remove("show"), 2500);
}

// Format Text
function formatText(text) {
    return escapeHtml(text)
        .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\n/g, "<br>");
}

// Escape HTML
function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text ?? "";
    return div.innerHTML;
}

// Delete History Item
async function deleteHistoryItem(itemId) {
    try {
        await initClientFingerprint();
        const response = await fetch(`${API_BASE}/history/${encodeURIComponent(userId)}/${encodeURIComponent(itemId)}?fingerprint=${encodeURIComponent(clientFingerprint || "")}`, {
            method: "DELETE"
        });
        const result = await response.json();
        if (result.success) {
            showToast("Deleted!");
            loadHistory();
        } else {
            showToast("Failed to delete");
        }
    } catch {
        showToast("Error deleting");
    }
}

// Toggle Sidebar (Mobile)
function toggleSidebar() {
    const sidebar = document.getElementById("sidebar");
    const overlay = document.getElementById("sidebarOverlay");

    sidebar.classList.toggle("open");
    overlay.classList.toggle("open");
}

// Check if mobile
function checkMobile() {
    const mobileHeader = document.getElementById("mobileHeader");
    const closeBtn = document.getElementById("closeSidebarBtn");

    if (window.innerWidth <= 768) {
        if (mobileHeader) mobileHeader.style.display = "flex";
        if (closeBtn) closeBtn.style.display = "block";
    } else {
        if (mobileHeader) mobileHeader.style.display = "none";
        if (closeBtn) closeBtn.style.display = "none";
        document.getElementById("sidebar")?.classList.remove("open");
        document.getElementById("sidebarOverlay")?.classList.remove("open");
    }
}

// Init
document.addEventListener("DOMContentLoaded", async () => {
    await initClientFingerprint();
    loadHistory();
    chatInput.focus();
    checkMobile();
    if (fileInput) fileInput.addEventListener("change", handleFileSelection);
    window.addEventListener("resize", checkMobile);
});
