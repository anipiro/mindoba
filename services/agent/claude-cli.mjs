// Second model backend: the Claude Code CLI in headless mode.
// Used when no ANTHROPIC_API_KEY is set. The CLI runs the same model with the
// same system prompt and reaches the same MCP tools through the Guard; it signs
// in with the Claude Code login on this machine, so no API key is needed.
// Its built-in tools (shell, files, web) are switched off: the model can call
// the Guard's MCP tools and nothing else.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { DATA_DIR, MERCHANTS, url, APPROVAL_TIMEOUT_MS } from '../../shared/config.mjs';
import { SYSTEM_PROMPT } from './loop.mjs';

const BINARY = process.env.CLAUDE_CLI || 'claude';
// Read on every run: a shop can join while Mindoba is running.
const servers = () => ['guard', ...MERCHANTS];

export function cliAvailable() {
  try {
    return spawnSync(BINARY, ['--version'], { encoding: 'utf8', timeout: 15_000 }).status === 0;
  } catch {
    return false;
  }
}

/** "mcp__guard__get_mandate" -> "get_mandate", "mcp__eleqtroni__search_products" -> "eleqtroni__search_products" */
const toolName = (name) => name.replace(/^mcp__guard__/, '').replace(/^mcp__/, '');

function resultText(content) {
  if (typeof content === 'string') return content;
  return (content || []).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

/**
 * Runs one user turn. `session.cli` keeps the CLI conversation id between turns.
 * Emits the same events as the API loop, so the console does not know the difference.
 */
export async function runTurnWithCli({ session, text, image, emit }) {
  const workdir = path.join(DATA_DIR, 'agent-cli', session.id);
  fs.mkdirSync(workdir, { recursive: true });
  const promptFile = path.join(workdir, 'system-prompt.txt');
  const mcpFile = path.join(workdir, 'mcp.json');
  fs.writeFileSync(promptFile, SYSTEM_PROMPT);
  fs.writeFileSync(
    mcpFile,
    JSON.stringify({
      mcpServers: Object.fromEntries(
        servers().map((name) => [name, { type: 'http', url: `${url('guard')}/mcp/${name}`, headers: { 'x-mandate-id': session.mandateId } }]),
      ),
    }),
  );

  const first = !session.cli;
  session.cli ||= crypto.randomUUID();
  const args = [
    '--print',
    '--output-format', 'stream-json',
    '--verbose',
    // With a picture the message goes in as a structured block list instead of plain text.
    ...(image ? ['--input-format', 'stream-json'] : []),
    '--mcp-config', mcpFile,
    '--strict-mcp-config',
    '--system-prompt-file', promptFile,
    '--tools', '',
    '--allowedTools', ...servers().map((name) => `mcp__${name}`),
    '--setting-sources', 'project',
    ...(process.env.AGENT_MODEL ? ['--model', process.env.AGENT_MODEL] : []),
    ...(first ? ['--session-id', session.cli] : ['--resume', session.cli]),
  ];

  // A nested CLI must not think it is running inside another Claude Code session.
  const env = { ...process.env, MCP_TOOL_TIMEOUT: String(APPROVAL_TIMEOUT_MS + 30_000) };
  for (const key of Object.keys(env)) {
    if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_')) delete env[key];
  }

  const child = spawn(BINARY, args, { cwd: workdir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(
    image
      ? `${JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: image.media_type, data: image.data } },
              { type: 'text', text },
            ],
          },
        })}\n`
      : text,
  );

  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  let failed = null;

  for await (const line of readline.createInterface({ input: child.stdout })) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.type === 'assistant') {
      for (const block of message.message?.content || []) {
        if (block.type === 'thinking' && block.thinking) emit({ type: 'thinking', text: block.thinking });
        if (block.type === 'text' && block.text.trim()) emit({ type: 'assistant_text', text: block.text });
        if (block.type === 'tool_use') emit({ type: 'tool_call', id: block.id, name: toolName(block.name), input: block.input });
      }
    } else if (message.type === 'user') {
      for (const block of Array.isArray(message.message?.content) ? message.message.content : []) {
        if (block.type === 'tool_result') {
          emit({ type: 'tool_result', id: block.tool_use_id, output: resultText(block.content), is_error: Boolean(block.is_error) });
        }
      }
    } else if (message.type === 'result' && message.is_error) {
      failed = message.result || message.subtype || 'the CLI reported an error';
    }
  }

  const code = await new Promise((resolve) => child.on('close', resolve));
  if (failed || code !== 0) {
    if (first) session.cli = null; // the conversation was never created, so the next turn starts a new one
    throw new Error(`Claude CLI: ${failed || stderr.trim().split('\n').pop() || `exit code ${code}`}`);
  }
}
