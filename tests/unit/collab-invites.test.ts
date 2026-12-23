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
});
