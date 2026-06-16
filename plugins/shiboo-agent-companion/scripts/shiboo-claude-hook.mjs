#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";

const AGENT = "claude-code";
const REQUEST_TIMEOUT_MS = Number(process.env.SHIBOO_AGENT_REPLY_TIMEOUT_MS || 55_000);
const POLL_MS = 350;
const BASE_DIR = process.env.SHIBOO_AGENT_COMPANION_BASE_DIR || "/tmp/shiboo-agent-companion";
const REQUEST_DIR = join(BASE_DIR, "requests");
const RESPONSE_DIR = join(BASE_DIR, "responses");
const DISABLED_DIR = join(BASE_DIR, "disabled");
const SUPPRESS_STOP_DIR = join(BASE_DIR, "suppress-stop");
const DISMISS_DIR = join(BASE_DIR, "dismiss");
const CONTROL_DIR = join(BASE_DIR, "control");
const DEBUG_DIR = join(BASE_DIR, "debug");
const DEBUG_LOG = join(DEBUG_DIR, "claude-hook.log");

await main().catch((error) => {
  debugLog("fatal", { error: error?.stack || error?.message || String(error) });
  console.error(`[shiboo-agent-companion] ${error?.message || String(error)}`);
  process.exit(0);
});

async function main() {
  if (process.argv[2] === "--control") {
    handleCliControl(
      process.argv[3],
      process.argv[4] || process.env.CLAUDE_SESSION_ID || "unknown",
    );
    return;
  }

  const rawInput = process.env.SHIBOO_AGENT_HOOK_INPUT || readStdin();
  const input = JSON.parse(rawInput || "{}");
  debugLog("invoked", {
    event: input.hook_event_name || "",
    sessionId: input.session_id || "",
    cwd: input.cwd || process.cwd(),
    keys: Object.keys(input).sort(),
  });
  if (process.env.SHIBOO_AGENT_COMPANION_DEBUG === "1") {
    console.error(`[shiboo-agent-companion] event=${input.hook_event_name || ""}`);
  }
  const eventName = input.hook_event_name || "";
  const sessionId = String(input.session_id || "unknown");

  if (isTerminalSessionEvent(eventName)) {
    openSessionDeeplink("agent-end", sessionId, "session_end");
    writeControlEvent("end", sessionId, "session_end");
    debugLog("session-ended", { sessionId, event: eventName });
    return;
  }

  const status = statusForHook(input);
  const summary = summaryForHook(input);
  const latestUserText = latestUserTextForHook(input);
  const shibooCommand = shibooCommandForText(latestUserText);

  if (shibooCommand && handleShibooCommand(shibooCommand, sessionId)) {
    return;
  }

  if (isDisabled(sessionId)) {
    if (isReenableRequest(latestUserText)) {
      enableSession(sessionId);
      writeControlEvent("listen", sessionId);
      debugLog("enabled-by-natural-language", { sessionId });
      console.error("[shiboo-agent-companion] Shiboo Agent Companion enabled for this session.");
      return;
    }
    debugLog("disabled-session", { sessionId });
    return;
  }

  if (eventName === "Stop" && consumeSuppressStop(sessionId)) {
    debugLog("suppressed-control-command-stop", { sessionId });
    return;
  }

  if (eventName === "Notification") {
    handleNotification(input, sessionId);
    return;
  }

  if (eventName === "StopFailure") {
    debugLog("ignored-stop-failure", { sessionId, status });
    return;
  }

  if (!["Stop", "PermissionRequest"].includes(eventName)) {
    debugLog("ignored-event", { event: eventName });
    return;
  }
  if (eventName === "Stop" && !summary.trim()) {
    debugLog("ignored-empty-stop", {
      sessionId,
      stopHookActive: input.stop_hook_active === true,
      rawSummary: truncate(String(input.last_assistant_message || ""), 300),
    });
    return;
  }

  if (!isShibooRunning()) {
    debugLog("shiboo-not-running", { sessionId, event: eventName });
    return;
  }

  const response = await requestReply(input, sessionId, status, summary);
  if (!response) {
    debugLog("no-response", { event: eventName, sessionId });
    return;
  }

  if (response.action === "disable_for_session") {
    disableSession(sessionId);
    writeControlEvent("mute", sessionId);
    debugLog("disabled-by-user", { sessionId });
    console.error(`[shiboo-agent-companion] ${disabledMessage()}`);
    return;
  }
  if (response.action === "dismiss") {
    debugLog("dismissed", { sessionId });
    return;
  }
  if (response.action !== "send" || !response.text?.trim()) {
    debugLog("empty-response", { sessionId, action: response.action });
    return;
  }

  if (eventName === "PermissionRequest") {
    respondToPermission(response.text, response.addRule || buildAddRule(input));
    return;
  }

  respondToStop(input, response.text);
}

async function requestReply(input, sessionId, status, summary) {
  if (process.env.SHIBOO_AGENT_COMPANION_DEBUG === "1") {
    console.error("[shiboo-agent-companion] creating request");
  }
  const { requestPath, responsePath } = createRequest(input, sessionId, status, summary);
  debugLog("request-created", { requestPath, responsePath, status });
  openDeeplink(requestPath, sessionId, status);

  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const response = readResponse(responsePath, sessionId);
    if (response) {
      debugLog("response-read", {
        responsePath,
        action: response.action,
        hasText: Boolean(response.text?.trim()),
      });
      return response;
    }
    await sleep(POLL_MS);
  }
  openSessionDeeplink("agent-dismiss", sessionId, status);
  writeDismissEvent(sessionId, status);
  return null;
}

function createRequest(input, sessionId, status, summary) {
  mkdirSync(REQUEST_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(RESPONSE_DIR, { recursive: true, mode: 0o700 });

  const opaque = `${sanitize(sessionId)}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const requestPath = join(REQUEST_DIR, `${opaque}.json`);
  const tempRequestPath = join(REQUEST_DIR, `${opaque}.json.tmp`);
  const responsePath = join(RESPONSE_DIR, `${opaque}.json`);
  const cwd = input.cwd || process.cwd();
  const addRule = input.hook_event_name === "PermissionRequest" ? buildAddRule(input) : undefined;
  const request = {
    version: 1,
    sessionId,
    agent: AGENT,
    status,
    contextLabel: contextLabel(cwd),
    cwd,
    summary: truncate(summary, 8_000),
    responsePath,
    ...(addRule != null ? { addRule } : {}),
  };
  writeFileSync(tempRequestPath, JSON.stringify(request, null, 2), { mode: 0o600 });
  renameSync(tempRequestPath, requestPath);
  return { requestPath, responsePath };
}

// Claude `Notification` hooks cannot block, so they cannot inject a reply the way
// `Stop`/`PermissionRequest` do. We only surface idle prompts as a non-blocking
// idle card in Shiboo; permission prompts are handled by the dedicated
// `PermissionRequest` hook (and Claude often omits `notification_type` for them).
function handleNotification(input, sessionId) {
  if (!isIdleNotification(input)) {
    debugLog("ignored-notification", { sessionId, notificationType: input.notification_type });
    return;
  }
  if (!isShibooRunning()) {
    debugLog("idle-notification-shiboo-not-running", { sessionId });
    return;
  }
  const summary = summaryForHook(input) || "Claude is idle and waiting for your next instruction.";
  const { requestPath } = createRequest(input, sessionId, "idle", summary);
  openDeeplink(requestPath, sessionId, "idle");
  debugLog("idle-notification-surfaced", { sessionId });
}

function isIdleNotification(input) {
  if (input.notification_type === "idle_prompt") {
    return true;
  }
  if (input.notification_type) {
    return false;
  }
  // `notification_type` is frequently missing (anthropics/claude-code#11964), so
  // fall back to the message text. Stay conservative: only treat it as idle when
  // the message looks like an idle prompt and shows no sign of being a permission
  // prompt (which the dedicated PermissionRequest hook already handles). This
  // avoids surfacing a duplicate idle card next to the permission prompt.
  const message = String(input.message || "").toLowerCase();
  const looksIdle = /waiting for your (next |)input|waiting for your next/.test(message);
  const looksPermission = /\b(permission|approve|allow|tool use|run )\b/.test(message);
  return looksIdle && !looksPermission;
}

function isShibooRunning() {
  if (process.env.SHIBOO_AGENT_COMPANION_ASSUME_RUNNING === "1") {
    return true;
  }
  try {
    const result = spawnSync("pgrep", ["-f", "Shiboo Voice"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return result.status === 0;
  } catch (error) {
    debugLog("shiboo-running-check-failed", { error: error?.message || String(error) });
    return false;
  }
}

function openDeeplink(requestPath, sessionId, status) {
  if (process.env.SHIBOO_AGENT_COMPANION_NO_OPEN === "1") {
    debugLog("deeplink-skipped", { requestPath, status });
    return;
  }
  const url =
    `shiboo://agent-update?agent=${encodeURIComponent(AGENT)}` +
    `&status=${encodeURIComponent(status)}` +
    `&sessionId=${encodeURIComponent(sessionId)}` +
    `&request=${encodeURIComponent(requestPath)}`;
  const result = spawnSync("open", [url], { stdio: "ignore" });
  debugLog("deeplink-opened", {
    requestPath,
    status,
    exitCode: result.status,
    error: result.error?.message,
  });
}

function openSessionDeeplink(action, sessionId, detail) {
  if (process.env.SHIBOO_AGENT_COMPANION_NO_OPEN === "1") {
    debugLog("session-deeplink-skipped", { action, sessionId, detail });
    return;
  }
  if (!isShibooRunning()) {
    debugLog("session-deeplink-shiboo-not-running", { action, sessionId, detail });
    return;
  }
  const detailKey = action === "agent-end" ? "reason" : "status";
  const url =
    `shiboo://${action}?agent=${encodeURIComponent(AGENT)}` +
    `&${detailKey}=${encodeURIComponent(detail)}` +
    `&sessionId=${encodeURIComponent(String(sessionId || "unknown"))}`;
  const result = spawnSync("open", [url], { stdio: "ignore" });
  debugLog("session-deeplink-opened", {
    action,
    sessionId,
    detail,
    exitCode: result.status,
    error: result.error?.message,
  });
}

function writeDismissEvent(sessionId, status) {
  mkdirSync(DISMISS_DIR, { recursive: true, mode: 0o700 });
  const opaque = `${sanitize(sessionId || "unknown")}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const dismissPath = join(DISMISS_DIR, `${opaque}.json`);
  const tempDismissPath = join(DISMISS_DIR, `${opaque}.json.tmp`);
  writeFileSync(
    tempDismissPath,
    JSON.stringify(
      {
        version: 1,
        agent: AGENT,
        sessionId: String(sessionId || "unknown"),
        status,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  renameSync(tempDismissPath, dismissPath);
  debugLog("dismiss-event-written", { dismissPath, sessionId, status });
}

function writeControlEvent(action, sessionId, reason) {
  mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });
  const opaque = `${sanitize(sessionId || "unknown")}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const controlPath = join(CONTROL_DIR, `${opaque}.json`);
  const tempControlPath = join(CONTROL_DIR, `${opaque}.json.tmp`);
  const payload = {
    version: 1,
    agent: AGENT,
    action,
    sessionId: String(sessionId || "unknown"),
  };
  if (reason) {
    payload.reason = reason;
  }
  writeFileSync(tempControlPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  renameSync(tempControlPath, controlPath);
  debugLog("control-event-written", { controlPath, action, sessionId, reason });
}

function readResponse(responsePath, sessionId) {
  if (!existsSync(responsePath)) {
    return null;
  }
  try {
    const response = JSON.parse(readFileSync(responsePath, "utf8"));
    if (response.version !== 1 || response.sessionId !== sessionId) {
      return null;
    }
    unlinkSync(responsePath);
    return response;
  } catch (error) {
    debugLog("response-read-failed", { responsePath, error: error?.message || String(error) });
    return null;
  }
}

function respondToStop(input, text) {
  debugLog("respond-stop", { sessionId: input.session_id || "", chars: text.length });
  const reason = [
    "User replied via Shiboo Agent Companion. Continue the session using this reply as the next user instruction.",
    "",
    text,
  ].join("\n");
  process.stdout.write(
    JSON.stringify({
      suppressOutput: true,
      decision: "block",
      reason,
    }),
  );
}

function respondToPermission(text, addRule) {
  debugLog("respond-permission", { chars: text.length });
  const normalized = text.trim().toLowerCase();
  const allowSession = /^allow_session\b/.test(normalized);
  const allow = allowSession || /^(allow|approve|yes|y|ok|run|go ahead)\b/.test(normalized);
  const deny = /^(deny|reject|no|n|stop|cancel)\b/.test(normalized);
  const behavior = allow && !deny ? "allow" : "deny";
  const decision = { behavior };
  if (behavior === "allow" && allowSession && addRule) {
    decision.addRule = addRule;
  }
  if (behavior === "deny") {
    decision.message = text.trim() || "Denied from Shiboo Agent Companion.";
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision,
      },
    }),
  );
}

function buildAddRule(input) {
  const toolName = String(input.tool_name || "").trim();
  if (!toolName) return null;
  const toolInput = input.tool_input || {};
  let scope = null;
  if (toolName === "Bash") {
    scope = typeof toolInput.command === "string" ? toolInput.command.trim() : null;
  } else if (["Edit", "Write", "Read", "MultiEdit"].includes(toolName)) {
    scope = typeof toolInput.file_path === "string" ? toolInput.file_path.trim() : null;
  } else if (toolName === "WebFetch") {
    scope = typeof toolInput.url === "string" ? toolInput.url.trim() : null;
  } else if (toolName === "WebSearch") {
    scope = typeof toolInput.query === "string" ? toolInput.query.trim() : null;
  }
  return scope ? `${toolName}(${scope})` : `${toolName}(*)`;
}

function statusForHook(input) {
  switch (input.hook_event_name) {
    case "PermissionRequest":
      return "permission";
    case "StopFailure":
      return "error";
    case "Notification":
      return input.notification_type === "permission_prompt" ? "permission" : "idle";
    case "Stop":
    default:
      return "completed";
  }
}

function isTerminalSessionEvent(eventName) {
  return ["SessionEnd", "SessionExit"].includes(eventName);
}

function summaryForHook(input) {
  const directSummary = usefulSummary(input.last_assistant_message);
  if (directSummary) {
    return directSummary;
  }
  const transcriptSummary = transcriptSummaryForHook(input);
  if (transcriptSummary) {
    return transcriptSummary;
  }
  if (input.hook_event_name === "Notification" && input.notification_type === "idle_prompt") {
    return "";
  }
  const notificationSummary = usefulSummary(
    [input.title, input.message].filter(Boolean).join("\n"),
  );
  if (notificationSummary) {
    return notificationSummary;
  }
  if (input.tool_name) {
    return `Permission requested for ${input.tool_name}.\n${JSON.stringify(input.tool_input || {}, null, 2)}`;
  }
  return "";
}

function usefulSummary(value) {
  const text = String(value || "").trim();
  if (!text || isNonActionableSummary(text)) {
    return "";
  }
  return text;
}

function isNonActionableSummary(text) {
  const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
  return [
    /^need input\.?$/,
    /^claude is waiting for your input\.?$/,
    /^user replied via shiboo agent companion\b/,
    /^stop hook error\b/,
  ].some((pattern) => pattern.test(normalized));
}

function transcriptSummaryForHook(input) {
  const transcriptPath = expandHome(input.transcript_path || "");
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return "";
  }

  try {
    const lines = readFileSync(transcriptPath, "utf8").trimEnd().split(/\n/).slice(-250).reverse();
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      const text = usefulSummary(assistantTextFromTranscriptEntry(entry));
      if (text) {
        return text;
      }
    }
  } catch (error) {
    debugLog("transcript-summary-failed", {
      transcriptPath,
      error: error?.message || String(error),
    });
  }
  return "";
}

function latestUserTextForHook(input) {
  const transcriptPath = expandHome(input.transcript_path || "");
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return "";
  }

  try {
    const lines = readFileSync(transcriptPath, "utf8").trimEnd().split(/\n/).slice(-250).reverse();
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      const text = userTextFromTranscriptEntry(entry);
      if (text.trim()) {
        return text;
      }
    }
  } catch (error) {
    debugLog("user-text-read-failed", {
      transcriptPath,
      error: error?.message || String(error),
    });
  }
  return "";
}

function assistantTextFromTranscriptEntry(entry) {
  if (entry?.message?.role && entry.message.role !== "assistant") {
    return "";
  }
  const candidates = [
    entry?.message?.content,
    entry?.content,
    entry?.response?.content,
    entry?.text,
  ];
  return candidates.map(contentToText).find((text) => text.trim()) || "";
}

function userTextFromTranscriptEntry(entry) {
  if (entry?.message?.role && entry.message.role !== "user") {
    return "";
  }
  const candidates = [
    entry?.message?.content,
    entry?.content,
    entry?.request?.content,
    entry?.prompt,
    entry?.text,
  ];
  return candidates.map(contentToText).find((text) => text.trim()) || "";
}

function contentToText(content) {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item?.type === "text" && typeof item.text === "string") return item.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function expandHome(path) {
  const text = String(path || "");
  if (text === "~") {
    return process.env.HOME || text;
  }
  if (text.startsWith("~/")) {
    return join(process.env.HOME || "", text.slice(2));
  }
  return text;
}

function contextLabel(cwd) {
  const branch = gitBranch(cwd);
  return branch ? `${basename(cwd)} - ${branch}` : basename(cwd);
}

function gitBranch(cwd) {
  try {
    return execFileSync("git", ["branch", "--show-current"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function readStdin() {
  return readFileSync(0, "utf8");
}

function sanitize(value) {
  return (
    String(value)
      .replace(/[^a-zA-Z0-9_.-]/g, "_")
      .slice(0, 120) || "session"
  );
}

function truncate(value, maxChars) {
  const text = String(value || "");
  return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;
}

function disabledPath(sessionId) {
  mkdirSync(DISABLED_DIR, { recursive: true, mode: 0o700 });
  return join(DISABLED_DIR, `${AGENT}-${sanitize(sessionId)}`);
}

function disableSession(sessionId) {
  writeFileSync(disabledPath(sessionId), new Date().toISOString(), { mode: 0o600 });
}

function enableSession(sessionId) {
  try {
    unlinkSync(disabledPath(sessionId));
  } catch {
    // Missing marker means already enabled.
  }
}

function sessionStatus(sessionId) {
  return isDisabled(sessionId) ? "disabled" : "enabled";
}

function shibooCommandForText(text) {
  const normalized = String(text || "")
    .trim()
    .toLowerCase();
  if (normalized === "/shiboo-listen") return "listen";
  if (normalized === "/shiboo-mute") return "mute";
  if (normalized === "/shiboo-status") return "status";
  return null;
}

function handleShibooCommand(command, sessionId) {
  if (command === "listen") {
    enableSession(sessionId);
    writeControlEvent("listen", sessionId);
    suppressNextStop(sessionId);
    debugLog("enabled-by-command", { sessionId });
    console.error("[shiboo-agent-companion] Shiboo Agent Companion enabled for this session.");
    return true;
  }
  if (command === "mute") {
    disableSession(sessionId);
    writeControlEvent("mute", sessionId);
    suppressNextStop(sessionId);
    debugLog("disabled-by-command", { sessionId });
    console.error(`[shiboo-agent-companion] ${disabledMessage()}`);
    return true;
  }
  if (command === "status") {
    suppressNextStop(sessionId);
    console.error(
      `[shiboo-agent-companion] Shiboo Agent Companion is ${sessionStatus(sessionId)} for this session.`,
    );
    return true;
  }
  return false;
}

function handleCliControl(command, sessionId) {
  if (command === "listen") {
    enableSession(sessionId);
    writeControlEvent("listen", sessionId);
    suppressNextStop(sessionId);
    console.log("Shiboo Agent Companion enabled for this session.");
    return;
  }
  if (command === "mute") {
    disableSession(sessionId);
    writeControlEvent("mute", sessionId);
    suppressNextStop(sessionId);
    console.log(disabledMessage());
    return;
  }
  if (command === "status") {
    suppressNextStop(sessionId);
    console.log(`Shiboo Agent Companion is ${sessionStatus(sessionId)} for this session.`);
    return;
  }
  if (command === "end") {
    openSessionDeeplink("agent-end", sessionId, "unknown");
    writeControlEvent("end", sessionId, "unknown");
    suppressNextStop(sessionId);
    console.log("Shiboo Agent Companion session end sent.");
    return;
  }
  console.log("Usage: shiboo-claude-hook.mjs --control listen|mute|status|end [session-id]");
}

function isReenableRequest(text) {
  const normalized = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  return [
    "reenable companion",
    "re-enable companion",
    "enable companion",
    "turn companion back on",
    "enable agent companion",
  ].includes(normalized);
}

function disabledMessage() {
  return "Shiboo Agent Companion disabled for this session. Re-enable with /shiboo-listen, ask the agent to reenable companion, or enable it from Shiboo Settings.";
}

function suppressStopPath(sessionId) {
  mkdirSync(SUPPRESS_STOP_DIR, { recursive: true, mode: 0o700 });
  return join(SUPPRESS_STOP_DIR, `${AGENT}-${sanitize(sessionId)}`);
}

function suppressNextStop(sessionId) {
  writeFileSync(suppressStopPath(sessionId), new Date().toISOString(), { mode: 0o600 });
}

function consumeSuppressStop(sessionId) {
  const path = suppressStopPath(sessionId);
  if (!existsSync(path)) return false;
  try {
    unlinkSync(path);
  } catch {
    // If another hook consumed it, treat it as consumed.
  }
  return true;
}

function debugLog(message, details = {}) {
  try {
    mkdirSync(DEBUG_DIR, { recursive: true, mode: 0o700 });
    appendFileSync(
      DEBUG_LOG,
      `${new Date().toISOString()} ${message} ${JSON.stringify(details)}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Debug logging must never break Claude Code hook protocol output.
  }
}

function isDisabled(sessionId) {
  return existsSync(disabledPath(sessionId));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
