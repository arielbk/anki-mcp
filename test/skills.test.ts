import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FLASHCARD_GUIDELINES } from '../src/prompts/index.js';
import { createServer } from '../src/server.js';

// Guards the skills in skills/ against drifting from the server they drive.

const SKILLS_DIR = join(import.meta.dirname, '..', 'skills');
const skills = readdirSync(SKILLS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => ({
    dir: d.name,
    text: readFileSync(join(SKILLS_DIR, d.name, 'SKILL.md'), 'utf8'),
  }));

async function toolEnums() {
  const server = createServer();
  const client = new Client({ name: 'skills-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const { tools } = await client.listTools();
  const enums = new Map<string, Set<string>>();
  for (const tool of tools) {
    const props = (tool.inputSchema as { properties?: Record<string, { enum?: string[] }> })
      .properties;
    const values = props?.operation?.enum ?? props?.scope?.enum ?? [];
    enums.set(tool.name, new Set(values));
  }
  await client.close();
  return enums;
}

describe('skills', () => {
  it('has the expected skills', () => {
    expect(skills.map((s) => s.dir).sort()).toEqual([
      'anki-make-flashcards',
      'anki-quiz',
      'anki-study-plan',
    ]);
  });

  it.each(skills)('$dir has valid frontmatter and the CLI fallback', ({ dir, text }) => {
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
    expect(frontmatter).toBeTruthy();
    expect(frontmatter).toMatch(new RegExp(`^name: ${dir}$`, 'm'));
    const description = /^description: (.+)$/m.exec(frontmatter ?? '')?.[1] ?? '';
    expect(description.length).toBeGreaterThan(50);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(text).toContain('npx -y @arielbk/anki-mcp@latest call');
  });

  it('only uses tools, operations and scopes the server has', async () => {
    const enums = await toolEnums();
    // `tool` `{"operation":"x"...}` or `tool` `{"scope":"x"...}`, possibly across a line break.
    const call = /`(\w+)`\s+`\{"(?:operation|scope)":"(\w+)"/g;
    let checked = 0;
    for (const { dir, text } of skills) {
      for (const [, tool, op] of text.matchAll(call)) {
        expect(enums.has(tool!), `${dir}: unknown tool ${tool}`).toBe(true);
        expect(enums.get(tool!)?.has(op!), `${dir}: ${tool} has no ${op}`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(15);
  });

  it('card-writing reference carries the same rules as the MCP prompt', () => {
    const reference = readFileSync(
      join(SKILLS_DIR, 'anki-make-flashcards', 'references', 'card-writing.md'),
      'utf8'
    );
    const rules = FLASHCARD_GUIDELINES.split('## Rules\n')[1]!.split('\n\n')[0]!.split('\n');
    expect(rules.length).toBe(11);
    for (const rule of rules) expect(reference).toContain(rule);
  });
});
