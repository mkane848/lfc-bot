import type { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/db/index.js';
import {
  listings,
  servers,
  type ListingRow,
  type NewListingRow,
  type NewServerRow,
} from '../../src/db/schema.js';
import { formatDigest, runDigest, splitDigestMessage } from '../../src/services/digest.js';
import { getServerConfig } from '../../src/services/digest-state.js';
import { DIGEST_SECTION_CAP, DISCORD_MESSAGE_MAX_LENGTH } from '../../src/utils/constants.js';
import { setupTestDb } from '../helpers/db.js';
import {
  enableGames,
  FAKE_GAME_ID,
  registerFakeGame,
  unregisterFakeGame,
} from '../helpers/games.js';

setupTestDb();

function listing(overrides: Partial<ListingRow> = {}): ListingRow {
  return {
    id: 1,
    serverId: '200',
    userId: 'u1',
    username: 'alice',
    intent: 'have',
    accepts: 'cash',
    game: 'mtg',
    language: 'en',
    cardName: 'Black Lotus',
    cardNameNormalized: 'black lotus',
    cardSet: 'LEA',
    cardImageUrl: null,
    finish: null,
    variant: null,
    collectorNumber: null,
    marketUrl: null,
    condition: 'nm',
    gradingCompany: null,
    grade: null,
    priceCents: 4500000,
    quantity: 1,
    notes: null,
    status: 'active',
    expiresAt: 2,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('formatDigest', () => {
  it('groups listings by intent with headings', () => {
    const text = formatDigest([
      listing({ id: 1, intent: 'have', cardName: 'Black Lotus', username: 'alice' }),
      listing({ id: 2, intent: 'want', cardName: 'Force of Will', priceCents: null }),
      listing({ id: 3, intent: 'have', accepts: 'trade', cardName: 'Tarmogoyf', condition: 'lp' }),
    ]);
    expect(text).toContain('NEW HAVES (2)');
    expect(text).toContain('NEW WANTS (1)');
    expect(text).toContain('- Black Lotus (LEA) — NM — $45,000.00 — @alice');
  });

  it('omits empty sections', () => {
    const text = formatDigest([listing({ id: 1, intent: 'have' })]);
    expect(text).not.toContain('NEW WANTS');
  });

  it('appends a Manapool link when available', () => {
    const text = formatDigest([
      listing({
        id: 1,
        intent: 'have',
        marketUrl: 'https://manapool.com/card/lea/232/black-lotus',
      }),
    ]);
    expect(text).toContain('[View on Manapool](https://manapool.com/card/lea/232/black-lotus)');
  });

  it('caps each section and notes overflow', () => {
    const rows = Array.from({ length: DIGEST_SECTION_CAP + 5 }, (_, i) =>
      listing({ id: i + 1, intent: 'have', cardName: `Card ${i + 1}` }),
    );
    const text = formatDigest(rows);
    expect(text).toContain('NEW HAVES (30)');
    expect(text).toContain('+5 more');
    expect(text).toContain('- Card 1 (LEA)');
    expect(text).not.toContain('- Card 26 (LEA)');
  });
});

describe('splitDigestMessage', () => {
  it('returns a digest that fits as a single message', () => {
    expect(splitDigestMessage('Heading\n\nNEW HAVES (1)\n- Black Lotus')).toEqual([
      'Heading\n\nNEW HAVES (1)\n- Black Lotus',
    ]);
  });

  it('splits a long digest into messages under the limit without losing a line', () => {
    const rows = Array.from({ length: DIGEST_SECTION_CAP * 2 }, (_, i) =>
      listing({
        id: i + 1,
        intent: i % 2 === 0 ? 'have' : 'want',
        cardName: `Ragavan, Nimble Pilferer ${i + 1}`,
        marketUrl: `https://manapool.com/card/mh2/${i + 1}/ragavan-nimble-pilferer`,
      }),
    );
    const text = `Daily Listing Digest\n\n${formatDigest(rows)}`;
    expect(text.length).toBeGreaterThan(DISCORD_MESSAGE_MAX_LENGTH);

    const messages = splitDigestMessage(text);

    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) {
      expect(message.length).toBeLessThanOrEqual(DISCORD_MESSAGE_MAX_LENGTH);
    }
    const lines = (value: string) => value.split('\n').filter((line) => line !== '');
    expect(messages.flatMap(lines)).toEqual(lines(text));
  });

  it('starts a new message at a section heading rather than splitting a section that fits', () => {
    const haves = `NEW HAVES (2)\n- ${'a'.repeat(30)}\n- ${'b'.repeat(30)}`;
    const wants = `NEW WANTS (2)\n- ${'c'.repeat(30)}\n- ${'d'.repeat(30)}`;

    const messages = splitDigestMessage(`${haves}\n\n${wants}`, 100);

    expect(messages).toEqual([haves, wants]);
  });

  it('hard-splits a single line longer than the limit instead of dropping it', () => {
    const messages = splitDigestMessage('x'.repeat(250), 100);

    expect(messages).toEqual(['x'.repeat(100), 'x'.repeat(100), 'x'.repeat(50)]);
  });
});

const serverRow: NewServerRow = {
  id: '500',
  digestMode: 'channel',
  digestCron: '0 9 * * *',
  digestTimezone: 'UTC',
  enabledGames: '["mtg"]',
  adminChannelId: 'channel-1',
  digestDmUserId: null,
  lastDigestAt: 0,
  removedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

function addListing(overrides: Partial<NewListingRow> = {}): void {
  getDb()
    .insert(listings)
    .values({
      serverId: '500',
      userId: 'u1',
      username: 'alice',
      intent: 'have',
      accepts: 'cash',
      game: 'mtg',
      cardName: 'Black Lotus',
      cardNameNormalized: 'black lotus',
      cardSet: null,
      cardImageUrl: null,
      finish: null,
      variant: null,
      collectorNumber: null,
      marketUrl: null,
      condition: 'nm',
      priceCents: 100,
      quantity: 1,
      notes: null,
      status: 'active',
      expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...overrides,
    } satisfies NewListingRow)
    .run();
}

/** Add enough listings with printings and Manapool links to overflow one message. */
function addBusyDaysListings(count: number): void {
  for (let i = 0; i < count; i++) {
    addListing({
      intent: i % 2 === 0 ? 'have' : 'want',
      cardName: 'Ragavan, Nimble Pilferer',
      cardNameNormalized: 'ragavan nimble pilferer',
      cardSet: 'MH2',
      collectorNumber: String(100 + i),
      marketUrl: `https://manapool.com/card/mh2/${100 + i}/ragavan-nimble-pilferer`,
    });
  }
}

function fakeClientWithChannelSend(send: (message: string) => Promise<unknown>): Client {
  return {
    channels: {
      fetch: vi.fn().mockResolvedValue({
        isTextBased: () => true,
        isSendable: () => true,
        send,
      }),
    },
  } as unknown as Client;
}

describe('runDigest delivery retry', () => {
  it('succeeds and advances the watermark when a transient send failure is retried', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing();
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient 503'))
      .mockResolvedValueOnce(undefined);
    const client = fakeClientWithChannelSend(send);

    const result = await runDigest(client, getServerConfig('500')!, 'scheduled');

    expect(result.sent).toBe(true);
    expect(result.channelOk).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(getServerConfig('500')!.lastDigestAt).toBeGreaterThan(0);
  });

  it('suppresses mention parsing so a display name like "everyone" cannot mass-ping the channel', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing();
    const send = vi.fn().mockResolvedValue(undefined);
    const client = fakeClientWithChannelSend(send);

    await runDigest(client, getServerConfig('500')!, 'scheduled');

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ allowedMentions: { parse: [] } }));
  });

  it('gives up after repeated failures and leaves the watermark unchanged', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing();
    const send = vi.fn().mockRejectedValue(new Error('persistent failure'));
    const client = fakeClientWithChannelSend(send);

    const result = await runDigest(client, getServerConfig('500')!, 'scheduled');

    expect(result.sent).toBe(false);
    expect(result.channelOk).toBe(false);
    expect(getServerConfig('500')!.lastDigestAt).toBe(0);
    expect(send).toHaveBeenCalledTimes(3);
  }, 10_000);
});

describe('runDigest on a busy day', () => {
  it('sends a digest longer than one message as several, each within the limit', async () => {
    getDb().insert(servers).values(serverRow).run();
    addBusyDaysListings(30);
    const send = vi.fn().mockResolvedValue(undefined);
    const client = fakeClientWithChannelSend(send);

    const result = await runDigest(client, getServerConfig('500')!, 'scheduled');

    expect(result.sent).toBe(true);
    expect(send.mock.calls.length).toBeGreaterThan(1);
    for (const [options] of send.mock.calls as Array<[{ content: string }]>) {
      expect(options.content.length).toBeLessThanOrEqual(DISCORD_MESSAGE_MAX_LENGTH);
      expect(options).toEqual(expect.objectContaining({ allowedMentions: { parse: [] } }));
    }
    expect(getServerConfig('500')!.lastDigestAt).toBeGreaterThan(0);
  });

  it('leaves the watermark unchanged when a later message fails, so nothing is dropped', async () => {
    getDb().insert(servers).values(serverRow).run();
    addBusyDaysListings(30);
    const send = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('persistent failure'));
    const client = fakeClientWithChannelSend(send);

    const result = await runDigest(client, getServerConfig('500')!, 'scheduled');

    expect(result.sent).toBe(false);
    expect(result.channelOk).toBe(false);
    expect(getServerConfig('500')!.lastDigestAt).toBe(0);
  }, 10_000);
});

describe('formatDigest language, grade and game', () => {
  it('shows a graded slab as its grade instead of "Graded"', () => {
    const text = formatDigest([
      listing({ condition: 'graded', gradingCompany: 'PSA', grade: '10' }),
    ]);
    expect(text).toContain('- Black Lotus (LEA) — PSA 10 — $45,000.00 — @alice');
  });

  it('shows a non-English listing’s language after its condition, and nothing for English', () => {
    expect(formatDigest([listing({ language: 'ja' })])).toContain('(LEA) — NM — JA — $45,000.00');
    expect(formatDigest([listing()])).not.toMatch(/ — EN\b/);
  });

  it('adds the game’s short name only when asked, for a server with several games', () => {
    expect(formatDigest([listing()], { showGame: true })).toContain('(LEA) — NM — MTG —');
    expect(formatDigest([listing()])).not.toContain('MTG');
  });
});

describe('formatDigest across games', () => {
  beforeEach(() => {
    registerFakeGame({
      fallbackMarketUrl: () => 'https://fake.example/fallback',
    });
  });

  afterEach(() => {
    unregisterFakeGame();
  });

  it('labels the link with the listing’s own marketplace', () => {
    const text = formatDigest([
      listing({ id: 1, marketUrl: 'https://manapool.com/card/lea/232/black-lotus' }),
      listing({ id: 2, game: FAKE_GAME_ID, marketUrl: 'https://fake.example/product/7' }),
    ]);
    expect(text).toContain('[View on Manapool](https://manapool.com/card/lea/232/black-lotus)');
    expect(text).toContain('[View on FakeMarket](https://fake.example/product/7)');
  });

  it('falls back to the listing’s own game for a link it never stored, never another game’s', () => {
    const text = formatDigest([
      listing({ id: 1, collectorNumber: '232' }),
      listing({ id: 2, game: FAKE_GAME_ID, cardName: 'Fake Card' }),
      listing({ id: 3, cardName: 'No Number' }),
    ]);
    expect(text).toContain('[View on Manapool](https://manapool.com/card/lea/232/black-lotus)');
    expect(text).toContain(
      'Fake Card (LEA) — NM — $45,000.00 — @alice — [View on FakeMarket](https://fake.example/fallback)',
    );
    expect(text.endsWith('- No Number (LEA) — NM — $45,000.00 — @alice')).toBe(true);
  });

  it('keeps a stored link, with a generic label, when the listing’s game is no longer registered', () => {
    unregisterFakeGame();
    const text = formatDigest([
      listing({ game: FAKE_GAME_ID, marketUrl: 'https://fake.example/product/7' }),
    ]);
    expect(text).toContain('[View on Market](https://fake.example/product/7)');
  });
});

describe('runDigest across games', () => {
  beforeEach(() => {
    registerFakeGame();
  });

  afterEach(() => {
    unregisterFakeGame();
  });

  async function digestText(): Promise<string> {
    const send = vi.fn().mockResolvedValue(undefined);
    await runDigest(fakeClientWithChannelSend(send), getServerConfig('500')!, 'scheduled');
    return (send.mock.calls as Array<[{ content: string }]>).map(([o]) => o.content).join('\n');
  }

  it('leaves out the listings of a game the server has disabled, and keeps them stored', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing({ cardName: 'Magic Card', cardNameNormalized: 'magic card' });
    addListing({
      game: FAKE_GAME_ID,
      cardName: 'Fake Card',
      cardNameNormalized: 'fake card',
    });

    const text = await digestText();

    expect(text).toContain('Magic Card');
    expect(text).not.toContain('Fake Card');
    expect(getDb().select().from(listings).all()).toHaveLength(2);
  });

  it('includes them again, tagged with their game, once the game is enabled', async () => {
    getDb().insert(servers).values(serverRow).run();
    enableGames('500', ['mtg', FAKE_GAME_ID]);
    addListing({ cardName: 'Magic Card', cardNameNormalized: 'magic card' });
    addListing({ game: FAKE_GAME_ID, cardName: 'Fake Card', cardNameNormalized: 'fake card' });

    const text = await digestText();

    expect(text).toContain('Magic Card — NM — MTG');
    expect(text).toContain('Fake Card — NM — FKG');
  });

  it('never sends a listing that a digest skipped while its game was disabled', async () => {
    getDb().insert(servers).values(serverRow).run();
    // Posted first, so its id is behind the last one sent even within one millisecond.
    addListing({ game: FAKE_GAME_ID, cardName: 'Fake Card', cardNameNormalized: 'fake card' });
    addListing({ cardName: 'Magic Card', cardNameNormalized: 'magic card' });
    const first = await digestText();
    expect(first).toContain('Magic Card');
    expect(first).not.toContain('Fake Card');

    enableGames('500', ['mtg', FAKE_GAME_ID]);

    expect(await digestText()).toBe('');
  });

  it('still sends them if no digest went out while the game was disabled', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing({ game: FAKE_GAME_ID, cardName: 'Fake Card', cardNameNormalized: 'fake card' });
    expect(await digestText()).toBe('');

    enableGames('500', ['mtg', FAKE_GAME_ID]);

    expect(await digestText()).toContain('Fake Card');
  });

  it('does not tag the game on a server that only has one', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing();
    expect(await digestText()).not.toContain('MTG');
  });

  it('sends nothing, and keeps the watermark, when the only new listings belong to a disabled game', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing({ game: FAKE_GAME_ID });
    const send = vi.fn().mockResolvedValue(undefined);

    const result = await runDigest(
      fakeClientWithChannelSend(send),
      getServerConfig('500')!,
      'scheduled',
    );

    expect(result.sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(getServerConfig('500')!.lastDigestAt).toBe(0);
  });
});

// Counterexamples found by `tests/models/digest.model.test.ts`. An `it.fails` is
// a known bug, kept as an expected failure until fixed: flip it to `it` with the fix.
describe('runDigest watermark', () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('puts a listing posted while a digest is being sent into the next digest', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing();
    const first = vi.fn(async () => {
      // Posted after the run selected its listings, before delivery finished.
      await pause(2);
      addListing({
        userId: 'u2',
        cardName: 'Posted Mid-Send',
        cardNameNormalized: 'posted mid-send',
      });
      await pause(2);
    });
    await runDigest(fakeClientWithChannelSend(first), getServerConfig('500')!, 'scheduled');

    // Typed as the helper's parameter; `channel.send` is really given `{ content, ... }`.
    const second = vi.fn<(message: string) => Promise<unknown>>();
    second.mockResolvedValue(undefined);
    await runDigest(fakeClientWithChannelSend(second), getServerConfig('500')!, 'scheduled');

    // The watermark was set to when the first delivery finished, past the new listing.
    const sent = second.mock.calls
      .map(([options]) => (options as unknown as { content: string }).content)
      .join('\n');
    expect(sent).toContain('Posted Mid-Send');
  });

  it('does not send a listing twice when two digests run at once', async () => {
    // A scheduled run and `/admin digest` read the same watermark.
    getDb().insert(servers).values(serverRow).run();
    addListing();
    const send = vi.fn(() => pause(2));

    await Promise.all([
      runDigest(fakeClientWithChannelSend(send), getServerConfig('500')!, 'scheduled'),
      runDigest(fakeClientWithChannelSend(send), getServerConfig('500')!, 'manual'),
    ]);

    expect(send).toHaveBeenCalledTimes(1);
  });
});

function fakeClientWithDmSend(send: (message: string) => Promise<unknown>): Client {
  return {
    channels: { fetch: vi.fn() },
    users: {
      fetch: vi.fn().mockResolvedValue({ send }),
    },
  } as unknown as Client;
}

function serverRowDm(overrides: Partial<NewServerRow> = {}): NewServerRow {
  return {
    ...serverRow,
    digestMode: 'dm',
    digestDmUserId: 'dm-user-1',
    adminChannelId: null,
    ...overrides,
  };
}

function serverRowBoth(): NewServerRow {
  return {
    ...serverRow,
    digestMode: 'both',
    digestDmUserId: 'dm-user-1',
    adminChannelId: 'channel-1',
  };
}

describe('runDigest edge cases', () => {
  it('returns sent=false with no calls when there are no listings to deliver', async () => {
    getDb().insert(servers).values(serverRow).run();
    const client = fakeClientWithChannelSend(vi.fn());

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.sent).toBe(false);
    expect(result.listingCount).toBe(0);
    expect(result.channelOk).toBe(false);
    expect(result.dmOk).toBe(false);
  });

  it('treats a missing adminChannelId as channelOk=false and leaves the watermark unchanged', async () => {
    getDb()
      .insert(servers)
      .values({ ...serverRow, adminChannelId: null })
      .run();
    addListing();
    const send = vi.fn().mockResolvedValue(undefined);
    const client = fakeClientWithChannelSend(send);

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.sent).toBe(false);
    expect(result.channelOk).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(getServerConfig('500')!.lastDigestAt).toBe(0);
  });

  it('treats a non-text channel as a failure', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing();
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => false,
          isSendable: () => false,
        }),
      },
    } as unknown as Client;

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.sent).toBe(false);
    expect(result.channelOk).toBe(false);
    expect(getServerConfig('500')!.lastDigestAt).toBe(0);
  });
});

describe('runDigest DM delivery', () => {
  it('sends to a user via DM and advances the watermark when digestMode=dm', async () => {
    getDb().insert(servers).values(serverRowDm()).run();
    addListing();
    const send = vi.fn().mockResolvedValue(undefined);
    const client = fakeClientWithDmSend(send);

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.sent).toBe(true);
    expect(result.dmOk).toBe(true);
    expect(result.channelOk).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(getServerConfig('500')!.lastDigestAt).toBeGreaterThan(0);
  });

  it('skips DM when digestDmUserId is null and reports dmOk=false', async () => {
    getDb()
      .insert(servers)
      .values({ ...serverRowDm(), digestDmUserId: null })
      .run();
    addListing();
    const client = fakeClientWithDmSend(vi.fn());

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.sent).toBe(false);
    expect(result.dmOk).toBe(false);
    expect(getServerConfig('500')!.lastDigestAt).toBe(0);
  });

  it('treats a null user (fetched but missing from cache) as dmOk=false', async () => {
    getDb().insert(servers).values(serverRowDm()).run();
    addListing();
    const client = {
      channels: { fetch: vi.fn() },
      users: { fetch: vi.fn().mockResolvedValue(null) },
    } as unknown as Client;

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.dmOk).toBe(false);
    expect(result.sent).toBe(false);
  });

  it('treats a thrown DM send as a failure and retries', async () => {
    getDb().insert(servers).values(serverRowDm()).run();
    addListing();
    const send = vi.fn().mockRejectedValue(new Error('persistent DM failure'));
    const client = fakeClientWithDmSend(send);

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.sent).toBe(false);
    expect(send).toHaveBeenCalledTimes(3);
  }, 10_000);
});

describe('runDigest both delivery', () => {
  it('sends to both the channel and the DM when digestMode=both', async () => {
    getDb().insert(servers).values(serverRowBoth()).run();
    addListing();
    const channelSend = vi.fn().mockResolvedValue(undefined);
    const dmSend = vi.fn().mockResolvedValue(undefined);
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          isSendable: () => true,
          send: channelSend,
        }),
      },
      users: {
        fetch: vi.fn().mockResolvedValue({ send: dmSend }),
      },
    } as unknown as Client;

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.sent).toBe(true);
    expect(result.channelOk).toBe(true);
    expect(result.dmOk).toBe(true);
    expect(channelSend).toHaveBeenCalledTimes(1);
    expect(dmSend).toHaveBeenCalledTimes(1);
  });

  it('still succeeds when only the DM succeeds but the channel fails', async () => {
    getDb().insert(servers).values(serverRowBoth()).run();
    addListing();
    const channelSend = vi.fn().mockRejectedValue(new Error('channel 500'));
    const dmSend = vi.fn().mockResolvedValue(undefined);
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          isSendable: () => true,
          send: channelSend,
        }),
      },
      users: {
        fetch: vi.fn().mockResolvedValue({ send: dmSend }),
      },
    } as unknown as Client;

    const result = await runDigest(client, getServerConfig('500')!, 'manual');

    expect(result.sent).toBe(true);
    expect(result.channelOk).toBe(false);
    expect(result.dmOk).toBe(true);
  });
});

describe('runDigest while another run is in flight', () => {
  it('lets the next run start once the first has finished', async () => {
    getDb().insert(servers).values(serverRow).run();
    addListing();
    const send = vi.fn().mockResolvedValue(undefined);
    await runDigest(fakeClientWithChannelSend(send), getServerConfig('500')!, 'scheduled');

    addListing({ userId: 'u2', cardName: 'Later Card', cardNameNormalized: 'later card' });
    const result = await runDigest(
      fakeClientWithChannelSend(send),
      getServerConfig('500')!,
      'manual',
    );

    expect(result.sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('joins a run on another server only for that server', async () => {
    getDb().insert(servers).values(serverRow).run();
    getDb()
      .insert(servers)
      .values({ ...serverRow, id: '501' })
      .run();
    addListing();
    addListing({ serverId: '501', userId: 'u2' });
    const send = vi.fn(() => new Promise((resolve) => setTimeout(resolve, 2)));

    await Promise.all([
      runDigest(fakeClientWithChannelSend(send), getServerConfig('500')!, 'scheduled'),
      runDigest(fakeClientWithChannelSend(send), getServerConfig('501')!, 'scheduled'),
    ]);

    expect(send).toHaveBeenCalledTimes(2);
  });
});
