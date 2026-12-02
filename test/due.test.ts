import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findCards: vi.fn(), areDue: vi.fn() }));

vi.mock('../src/utils/ankiClient.js', () => ({
  ANKI_CONNECT_URL: 'http://127.0.0.1:8765',
  ankiClient: { card: { findCards: mocks.findCards, areDue: mocks.areDue } },
}));

const { dueCardIds, findDueCards } = await import('../src/utils/due.js');

beforeEach(() => vi.clearAllMocks());

// AnkiConnect areDue reports new cards as due (their `due` is a queue position), so due
// checks go through Anki's `is:due` search instead.
describe('due checks', () => {
  it('findDueCards scopes the query to is:due', async () => {
    mocks.findCards.mockResolvedValue([2]);
    expect(await findDueCards('deck:"Spanish" tag:verbs')).toEqual([2]);
    expect(mocks.findCards).toHaveBeenCalledWith({ query: '(deck:"Spanish" tag:verbs) is:due' });
    expect(mocks.areDue).not.toHaveBeenCalled();
  });

  it('dueCardIds checks ids with a cid search, in chunks', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => i + 1);
    mocks.findCards.mockImplementation(async ({ query }: { query: string }) =>
      query.includes('cid:1,') ? [1, 3] : []
    );
    const due = await dueCardIds(ids);
    expect([...due]).toEqual([1, 3]);
    expect(mocks.findCards).toHaveBeenCalledTimes(3);
    expect(mocks.findCards.mock.calls[0]![0].query).toMatch(/^cid:1,2,3,.*,500 is:due$/);
    expect(mocks.areDue).not.toHaveBeenCalled();
  });
});
