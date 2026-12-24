import { describe, expect, it } from 'vitest';
import { buildApiApp } from '../../apps/api/src/app';
import { InMemoryBackendStore } from '../../apps/api/src/store/memory';

describe('Short-code WebRTC signaling relay', () => {
  it('creates a 6-character invite code and exchanges offer/answer SDP', async () => {
    const app = await buildApiApp({
      store: new InMemoryBackendStore(),
      jwtSecret: 'test-secret-32-chars-minimum-len',
      wsUrl: 'ws://localhost:4001',
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/collab/invites',
      payload: { offerSdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n' },
    });
    expect(createRes.statusCode).toBe(201);
    const { code } = createRes.json();
    expect(code).toMatch(/^[A-Z0-9]{6}$/);

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/collab/invites/${code}`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().offerSdp).toContain('v=0');

    const pollBefore = await app.inject({
      method: 'GET',
      url: `/api/v1/collab/invites/${code}/answer`,
    });
    expect(pollBefore.json()).toEqual({ ready: false, answerSdp: null });

    const ansRes = await app.inject({
      method: 'POST',
      url: `/api/v1/collab/invites/${code}/answer`,
      payload: { answerSdp: 'v=0\r\no=- 456 2 IN IP4 127.0.0.1\r\n' },
    });
    expect(ansRes.statusCode).toBe(200);

    const pollAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/collab/invites/${code}/answer`,
    });
    expect(pollAfter.json().ready).toBe(true);
    expect(pollAfter.json().answerSdp).toContain('456');

    await app.close();
  });

  it('relays peer messages over the HTTP inbox and paginates the backlog', async () => {
    const app = await buildApiApp({
      store: new InMemoryBackendStore(),
      jwtSecret: 'test-secret-32-chars-minimum-len',
      wsUrl: 'ws://localhost:4001',
    });

    for (let i = 1; i <= 125; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/collab/relay-http/ABCDEF/send',
        payload: { clientId: 'peer-a', data: `msg-${i}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, seq: i });
    }

    const firstPoll = await app.inject({
      method: 'GET',
      url: '/api/v1/collab/relay-http/ABCDEF/poll?clientId=peer-b&after=0',
    });
    expect(firstPoll.statusCode).toBe(200);
    const page1 = firstPoll.json() as {
      messages: Array<{ seq: number; clientId: string; data: string }>;
      nextSeq: number;
    };
    expect(page1.messages).toHaveLength(120);
    expect(page1.messages[0]).toMatchObject({ seq: 1, data: 'msg-1' });
    expect(page1.messages[119]).toMatchObject({ seq: 120, data: 'msg-120' });
    // Must resume at the last delivered message, not the room's latest seq.
    expect(page1.nextSeq).toBe(120);

    const secondPoll = await app.inject({
      method: 'GET',
      url: `/api/v1/collab/relay-http/ABCDEF/poll?clientId=peer-b&after=${page1.nextSeq}`,
    });
    const page2 = secondPoll.json() as typeof page1;
    expect(page2.messages.map((m) => m.data)).toEqual([
      'msg-121',
      'msg-122',
      'msg-123',
      'msg-124',
      'msg-125',
    ]);
    expect(page2.nextSeq).toBe(125);

    // A client never receives its own messages back.
    const ownPoll = await app.inject({
      method: 'GET',
      url: '/api/v1/collab/relay-http/ABCDEF/poll?clientId=peer-a&after=0',
    });
    expect(ownPoll.json().messages).toEqual([]);
    expect(ownPoll.json().nextSeq).toBe(125);

    const outbound = await app.inject({
      method: 'POST',
      url: '/api/v1/collab/relay-http/ABCDEF/send',
      payload: { clientId: 'peer-b', data: 'reply' },
    });
    expect(outbound.json()).toEqual({ ok: true, seq: 126 });

    const replyPoll = await app.inject({
      method: 'GET',
      url: '/api/v1/collab/relay-http/ABCDEF/poll?clientId=peer-a&after=125',
    });
    expect(replyPoll.json().messages).toEqual([
      { seq: 126, clientId: 'peer-b', data: 'reply' },
    ]);

    const badCode = await app.inject({
      method: 'GET',
      url: '/api/v1/collab/relay-http/nope/poll?clientId=peer-a&after=0',
    });
    expect(badCode.statusCode).toBe(400);

    await app.close();
  });
});
