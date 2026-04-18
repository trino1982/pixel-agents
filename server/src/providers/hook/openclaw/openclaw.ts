/**
 * OpenClaw HookProvider — second CLI/agent provider for pixel-agents.
 *
 * Unlike Claude Code, OpenClaw is a persistent WebSocket daemon, not a
 * per-session CLI. A bridge process (the runeclaw app) connects to the
 * OpenClaw gateway, subscribes to session events, and POSTs a normalized
 * hook-shaped payload to pixel-agents' HTTP server at
 * `POST /api/hooks/openclaw`. This provider then normalizes those payloads
 * into the canonical `AgentEvent` union.
 *
 * Because OpenClaw has no `.jsonl` transcript files, this provider sets
 * agents to `hooksOnly: true` (see AgentState in `src/types.ts`). The
 * optional file-fallback methods (`getSessionDirs`, `parseTranscriptLine`,
 * etc.) are intentionally omitted.
 *
 * Bridge → server POST body shape:
 *   {
 *     hook_event_name: "PreToolUse" | "PostToolUse" | "Stop" | ...,
 *     session_id:      "<openclaw-session-key>",
 *     ...provider-specific fields (tool_name, tool_input, agent_id, etc.)
 *   }
 *
 * See also: discussion #178 (OpenClaw adapter) and PR #41 (prior art).
 */

import {
  BASH_COMMAND_DISPLAY_MAX_LENGTH,
  TASK_DESCRIPTION_DISPLAY_MAX_LENGTH,
} from '../../../constants.js';
import type { AgentEvent, HookProvider } from '../../../provider.js';

// ────────────────────────────────────────────────────────────────────
// Tool-name mapping: OpenClaw → Claude-style
//
// OpenClaw uses lowercase snake_case for tool names (exec, read, write,
// web_fetch, ...). We remap to Claude-style (Bash, Read, Write, WebFetch)
// so the existing formatToolStatus + typing/reading animations in the
// webview engine continue to work unchanged.
//
// Add new mappings here rather than at call sites.
// ────────────────────────────────────────────────────────────────────

const OPENCLAW_TO_CLAUDE_TOOL = new Map<string, string>([
  ['exec', 'Bash'],
  ['bash', 'Bash'],
  ['shell', 'Bash'],
  ['read', 'Read'],
  ['read_file', 'Read'],
  ['write', 'Write'],
  ['write_file', 'Write'],
  ['edit', 'Edit'],
  ['edit_file', 'Edit'],
  ['patch', 'Edit'],
  ['glob', 'Glob'],
  ['grep', 'Grep'],
  ['search', 'Grep'],
  ['web_fetch', 'WebFetch'],
  ['fetch', 'WebFetch'],
  ['web_search', 'WebSearch'],
  ['search_web', 'WebSearch'],
  ['task', 'Task'],
  ['subagent', 'Agent'],
  ['agent', 'Agent'],
  ['ask_user', 'AskUserQuestion'],
]);

function mapToolName(raw: string): string {
  const lower = raw.toLowerCase();
  return OPENCLAW_TO_CLAUDE_TOOL.get(lower) ?? raw;
}

// ────────────────────────────────────────────────────────────────────
// formatToolStatus — identical to claude.ts for mapped names; falls
// back gracefully for anything else.
// ────────────────────────────────────────────────────────────────────

function basename(p: unknown): string {
  if (typeof p !== 'string') return '';
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

function formatToolStatus(toolName: string, input?: unknown): string {
  const canonical = mapToolName(toolName);
  const inp = (input ?? {}) as Record<string, unknown>;
  switch (canonical) {
    case 'Read':
      return `Reading ${basename(inp.file_path ?? inp.path)}`;
    case 'Edit':
      return `Editing ${basename(inp.file_path ?? inp.path)}`;
    case 'Write':
      return `Writing ${basename(inp.file_path ?? inp.path)}`;
    case 'Bash': {
      const cmd = (inp.command as string) ?? (inp.cmd as string) ?? (inp.shell as string) ?? '';
      return `Running: ${
        cmd.length > BASH_COMMAND_DISPLAY_MAX_LENGTH
          ? cmd.slice(0, BASH_COMMAND_DISPLAY_MAX_LENGTH) + '\u2026'
          : cmd
      }`;
    }
    case 'Glob':
      return 'Searching files';
    case 'Grep':
      return 'Searching code';
    case 'WebFetch':
      return 'Fetching web content';
    case 'WebSearch':
      return 'Searching the web';
    case 'Task':
    case 'Agent': {
      const desc = typeof inp.description === 'string' ? inp.description : '';
      return desc
        ? `Subtask: ${
            desc.length > TASK_DESCRIPTION_DISPLAY_MAX_LENGTH
              ? desc.slice(0, TASK_DESCRIPTION_DISPLAY_MAX_LENGTH) + '\u2026'
              : desc
          }`
        : 'Running subtask';
    }
    case 'AskUserQuestion':
      return 'Waiting for your answer';
    default:
      return `Using ${canonical}`;
  }
}

// ────────────────────────────────────────────────────────────────────
// normalizeHookEvent — single OpenClaw-specific normalization boundary.
//
// All raw OpenClaw hook payload fields are read HERE AND ONLY HERE.
// Downstream (hookEventHandler.ts) sees only the normalized AgentEvent.
// ────────────────────────────────────────────────────────────────────

function normalizeHookEvent(
  raw: Record<string, unknown>,
): { sessionId: string; event: AgentEvent } | null {
  const eventName = raw.hook_event_name;
  const sessionId = raw.session_id;
  if (typeof eventName !== 'string' || typeof sessionId !== 'string') {
    return null;
  }

  switch (eventName) {
    case 'PreToolUse': {
      const rawName = typeof raw.tool_name === 'string' ? raw.tool_name : '';
      const toolName = mapToolName(rawName);
      const toolInput =
        typeof raw.tool_input === 'object' && raw.tool_input !== null
          ? (raw.tool_input as Record<string, unknown>)
          : {};
      // OpenClaw carries a stable tool id (tool_id) — prefer it; synthesize
      // otherwise so we can correlate PreToolUse/PostToolUse.
      const toolId = typeof raw.tool_id === 'string' ? raw.tool_id : `openclaw-tool-${Date.now()}`;
      return {
        sessionId,
        event: {
          kind: 'toolStart',
          toolId,
          toolName,
          input: toolInput,
        },
      };
    }

    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const toolId = typeof raw.tool_id === 'string' ? raw.tool_id : 'current';
      return { sessionId, event: { kind: 'toolEnd', toolId } };
    }

    case 'Stop':
      return { sessionId, event: { kind: 'turnEnd' } };

    case 'UserPromptSubmit':
      return { sessionId, event: { kind: 'userTurn' } };

    case 'SubagentStart': {
      const rawName =
        typeof raw.agent_type === 'string'
          ? raw.agent_type
          : typeof raw.tool_name === 'string'
            ? raw.tool_name
            : 'unknown';
      const toolName = mapToolName(rawName);
      const parentToolId = typeof raw.parent_tool_id === 'string' ? raw.parent_tool_id : 'current';
      const toolId =
        typeof raw.tool_id === 'string' ? raw.tool_id : `openclaw-sub-${rawName}-${Date.now()}`;
      return {
        sessionId,
        event: {
          kind: 'subagentStart',
          parentToolId,
          toolId,
          toolName,
          input: raw,
        },
      };
    }

    case 'SubagentStop': {
      const parentToolId = typeof raw.parent_tool_id === 'string' ? raw.parent_tool_id : 'current';
      const toolId = typeof raw.tool_id === 'string' ? raw.tool_id : 'current';
      return {
        sessionId,
        event: { kind: 'subagentEnd', parentToolId, toolId },
      };
    }

    case 'PermissionRequest':
      return { sessionId, event: { kind: 'permissionRequest' } };

    case 'Notification': {
      // Match Claude's notification_type vocabulary for consistency
      const notificationType =
        typeof raw.notification_type === 'string' ? raw.notification_type : '';
      if (notificationType === 'permission_prompt') {
        return { sessionId, event: { kind: 'permissionRequest' } };
      }
      if (notificationType === 'idle_prompt') {
        return { sessionId, event: { kind: 'turnEnd' } };
      }
      return null;
    }

    case 'SessionStart':
      return {
        sessionId,
        event: {
          kind: 'sessionStart',
          source: typeof raw.source === 'string' ? raw.source : undefined,
        },
      };

    case 'SessionEnd':
      return {
        sessionId,
        event: {
          kind: 'sessionEnd',
          reason: typeof raw.reason === 'string' ? raw.reason : undefined,
        },
      };

    default:
      return null;
  }
}

// ────────────────────────────────────────────────────────────────────
// Hook installation — no-op for OpenClaw.
//
// Claude Code installs hooks into `~/.claude/settings.json`. OpenClaw is
// a persistent WebSocket daemon; its "hook" mechanism is a separate bridge
// process that subscribes to the WS and POSTs normalized events to our
// server. That bridge is the runeclaw app itself, so hook installation
// here is a no-op that always reports installed.
// ────────────────────────────────────────────────────────────────────

function installHooks(_serverUrl: string, _authToken: string): Promise<void> {
  // TODO(runeclaw-bridge): write a pointer file to ~/.openclaw/pixel-agents
  // containing { serverUrl, authToken } so a standalone bridge binary can
  // pick them up. For in-process bridges (runeclaw Tauri shell), the
  // connection parameters are passed directly at construction time.
  return Promise.resolve();
}

function uninstallHooks(): Promise<void> {
  return Promise.resolve();
}

function areHooksInstalled(): Promise<boolean> {
  // OpenClaw's bridge is either running (delivering events) or not.
  // Since the server sees incoming POSTs regardless of this flag, we
  // return true to avoid the UI showing a misleading "hooks not installed"
  // state. Bridge health is observed via actual event throughput.
  return Promise.resolve(true);
}

// ────────────────────────────────────────────────────────────────────
// The provider
// ────────────────────────────────────────────────────────────────────

export const openclawProvider: HookProvider = {
  kind: 'hook',
  id: 'openclaw',
  displayName: 'OpenClaw',

  normalizeHookEvent,

  installHooks,
  uninstallHooks,
  areHooksInstalled,

  formatToolStatus,
  // OpenClaw's delegation tool set: `sessions_send` (coordinator →
  // agent) and subagent spawning. These tools are long-running by nature
  // — don't fire the permission/idle timer for them.
  permissionExemptTools: new Set([
    'Task',
    'Agent',
    'AskUserQuestion',
    'sessions_send',
    'session_send',
  ]),
  subagentToolNames: new Set(['Task', 'Agent', 'subagent']),

  // File fallback is intentionally omitted — OpenClaw is hooks-only
  // (no JSONL transcripts). `agent.hooksOnly` should be set to true on
  // agents created by this provider.
};
