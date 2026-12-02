import {
  InMemoryTransport,
  isJSONRPCErrorResponse,
  isJSONRPCResultResponse,
  LATEST_PROTOCOL_VERSION,
  type JSONRPCMessage,
} from '@modelcontextprotocol/server';
import { createServer, SERVER_VERSION } from './server.js';

/**
 * Command-line mode: runs one tool call in-process and prints the result, so agents (and
 * skills) can use anki-mcp from a shell without configuring an MCP client:
 *
 *   npx -y @arielbk/anki-mcp@latest call manage_decks '{"operation":"list"}'
 *
 * It drives the same server over an in-memory transport, so arguments are validated and
 * handled exactly as they are over stdio or HTTP.
 */

export const CLI_COMMANDS = ['call', 'tools', 'help', '--help', '-h', '--version', '-v'];

const USAGE = `anki-mcp ${SERVER_VERSION}

Usage:
  anki-mcp                           Start the MCP server on stdio (default)
  anki-mcp --http [--host=H --port=P] Start the MCP server over Streamable HTTP
  anki-mcp call <tool> [json]        Run one tool call and print the result
  anki-mcp call <tool> -             ...reading the JSON arguments from stdin
  anki-mcp tools                     List the tools
  anki-mcp tools <tool>              Show a tool's description and input schema
  anki-mcp --version

Examples:
  anki-mcp call manage_decks '{"operation":"list"}'
  anki-mcp call get_analytics '{"scope":"deck_overview","deckName":"Spanish"}'

Needs Anki running with the AnkiConnect add-on. Full reference:
https://github.com/arielbk/anki-mcp/blob/main/docs/tools.md`;

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
}

const defaultIO: CliIO = {
  stdout: (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`),
  stderr: (text) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`),
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  },
};

type ContentItem =
  | { type: 'text'; text: string }
  | { type: 'image' | 'audio'; mimeType: string; data: string }
  | { type: string; [key: string]: unknown };

interface ToolResult {
  content?: ContentItem[];
  isError?: boolean;
}

interface ToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
}

/** A minimal JSON-RPC client over an in-memory transport linked to a fresh server. */
async function openSession() {
  const server = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;

  clientTransport.onmessage = (message: JSONRPCMessage) => {
    if (!isJSONRPCResultResponse(message) && !isJSONRPCErrorResponse(message)) return;
    const waiter = pending.get(Number(message.id));
    if (!waiter) return;
    pending.delete(Number(message.id));
    if (isJSONRPCErrorResponse(message)) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  };

  await server.connect(serverTransport);
  await clientTransport.start();

  const request = <T>(method: string, params: Record<string, unknown> = {}) =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      void clientTransport.send({ jsonrpc: '2.0', id, method, params }).catch(reject);
    });

  await request('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'anki-mcp-cli', version: SERVER_VERSION },
  });
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  return {
    request,
    close: async () => {
      await clientTransport.close();
      await server.close();
    },
  };
}

function renderContent(content: ContentItem[] = []): string {
  return content
    .map((item) => {
      if (item.type === 'text') return (item as { text: string }).text;
      if (item.type === 'image' || item.type === 'audio') {
        const media = item as { mimeType: string; data: string };
        const bytes = Math.floor((media.data.length * 3) / 4);
        return `[${item.type}: ${media.mimeType}, ~${bytes} bytes; use the MCP server to view it]`;
      }
      return JSON.stringify(item);
    })
    .join('\n');
}

async function parseArgs(raw: string | undefined, io: CliIO): Promise<Record<string, unknown>> {
  // Stdin only on an explicit "-": agent shells often leave stdin open, which would hang.
  const text = raw === '-' ? await io.readStdin() : (raw ?? '');
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Arguments must be a JSON object: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Arguments must be a JSON object, e.g. \'{"operation":"list"}\'');
  }
  return parsed as Record<string, unknown>;
}

/** Runs a CLI command and returns the process exit code. */
export async function runCli(argv: string[], io: CliIO = defaultIO): Promise<number> {
  const [command, ...rest] = argv;

  if (command === '--version' || command === '-v') {
    io.stdout(SERVER_VERSION);
    return 0;
  }
  if (command === 'help' || command === '--help' || command === '-h' || command === undefined) {
    io.stdout(USAGE);
    return 0;
  }

  let session: Awaited<ReturnType<typeof openSession>> | undefined;
  try {
    if (command === 'tools') {
      session = await openSession();
      const { tools } = await session.request<{ tools: ToolInfo[] }>('tools/list');
      const name = rest[0];
      if (!name) {
        io.stdout(tools.map((t) => `${t.name}: ${t.title ?? ''}`).join('\n'));
        return 0;
      }
      const tool = tools.find((t) => t.name === name);
      if (!tool) {
        io.stderr(`Unknown tool "${name}". Tools: ${tools.map((t) => t.name).join(', ')}`);
        return 2;
      }
      io.stdout(
        `${tool.name}: ${tool.title ?? ''}\n\n${tool.description ?? ''}\n\nInput schema:\n${JSON.stringify(tool.inputSchema, null, 2)}`
      );
      return 0;
    }

    if (command === 'call') {
      const [name, rawArgs] = rest;
      if (!name) {
        io.stderr('Usage: anki-mcp call <tool> [json]. Run "anki-mcp tools" to list tools.');
        return 2;
      }
      const args = await parseArgs(rawArgs, io);
      session = await openSession();
      const result = await session.request<ToolResult>('tools/call', { name, arguments: args });
      const text = renderContent(result.content);
      if (result.isError) {
        io.stderr(text || 'Tool call failed');
        return 1;
      }
      io.stdout(text);
      return 0;
    }

    io.stderr(`Unknown command "${command}".\n\n${USAGE}`);
    return 2;
  } catch (error) {
    io.stderr((error as Error).message);
    return 1;
  } finally {
    await session?.close().catch(() => {});
  }
}
