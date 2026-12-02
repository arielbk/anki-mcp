import { beforeEach, describe, expect, it, vi } from 'vitest';

// Replace the real AnkiConnect client: these tests must never reach Anki.
const mocks = vi.hoisted(() => ({
  deckNamesAndIds: vi.fn(),
}));

vi.mock('../src/utils/ankiClient.js', () => ({
  ANKI_CONNECT_URL: 'http://127.0.0.1:8765',
  ankiClient: {
    deck: { deckNamesAndIds: mocks.deckNamesAndIds },
  },
}));

const { runCli } = await import('../src/cli.js');

function io(stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (t: string) => out.push(t),
      stderr: (t: string) => err.push(t),
      readStdin: async () => stdin,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deckNamesAndIds.mockResolvedValue({ Default: 1, Spanish: 2 });
});

describe('cli', () => {
  it('call runs a tool and prints its text', async () => {
    const t = io();
    const code = await runCli(['call', 'manage_decks', '{"operation":"list"}'], t.io);
    expect(code).toBe(0);
    expect(t.out.join('\n')).toMatch(/Spanish \(ID: 2\)/);
    expect(t.err).toEqual([]);
  });

  it('call reads arguments from stdin with -', async () => {
    const t = io('{"operation":"list"}');
    const code = await runCli(['call', 'manage_decks', '-'], t.io);
    expect(code).toBe(0);
    expect(t.out.join('\n')).toMatch(/Default/);
  });

  it('call exits 1 and prints to stderr on a validation error', async () => {
    const t = io();
    const code = await runCli(['call', 'manage_decks', '{"operation":"nope"}'], t.io);
    expect(code).toBe(1);
    expect(t.err.join('\n')).toMatch(/operation/);
    expect(t.out).toEqual([]);
  });

  it('call rejects arguments that are not a JSON object', async () => {
    for (const bad of ['not json', '[1,2]', '"x"']) {
      const t = io();
      expect(await runCli(['call', 'manage_decks', bad], t.io)).toBe(1);
      expect(t.err.join('\n')).toMatch(/JSON object/);
    }
  });

  it('call without a tool name prints usage and exits 2', async () => {
    const t = io();
    expect(await runCli(['call'], t.io)).toBe(2);
    expect(t.err.join('\n')).toMatch(/Usage/);
  });

  it('tools lists every tool and describes one', async () => {
    const list = io();
    expect(await runCli(['tools'], list.io)).toBe(0);
    expect(list.out.join('\n')).toMatch(/manage_flashcards/);
    expect(list.out.join('\n')).toMatch(/get_analytics/);

    const one = io();
    expect(await runCli(['tools', 'manage_decks'], one.io)).toBe(0);
    expect(one.out.join('\n')).toMatch(/Input schema/);
    expect(one.out.join('\n')).toMatch(/set_display_order/);

    const unknown = io();
    expect(await runCli(['tools', 'nope'], unknown.io)).toBe(2);
  });

  it('--version and help print without touching Anki', async () => {
    const v = io();
    expect(await runCli(['--version'], v.io)).toBe(0);
    expect(v.out[0]).toBeTruthy();
    const h = io();
    expect(await runCli(['help'], h.io)).toBe(0);
    expect(h.out.join('\n')).toMatch(/anki-mcp call <tool>/);
    expect(mocks.deckNamesAndIds).not.toHaveBeenCalled();
  });
});
