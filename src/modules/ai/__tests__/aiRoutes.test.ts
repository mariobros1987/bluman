import { describe, it, expect, beforeEach, vi } from 'vitest';

const TENANT = '00000000-0000-0000-0000-000000000001';

const stato = {
  runs: [] as any[],
  approvals: [] as any[],
  prompts: [] as any[],
  policies: [] as any[],
  grants: [] as any[],
};

vi.mock('../../../util/prismaClient.js', async (importOriginal) => {
  const reale = await importOriginal<typeof import('../../../util/prismaClient.js')>();

  const utente = (args: any) => {
    const id = args?.where?.id;
    if (id === 'usr-advisor')
      return { id, tenantId: TENANT, ruolo: 'advisor', stato: 'attivo', sessionVersion: 0 };
    if (id === 'usr-collab')
      return {
        id,
        tenantId: TENANT,
        ruolo: 'collaboratore_interno',
        stato: 'attivo',
        sessionVersion: 0,
      };
    return null;
  };

  const finto: any = {
    user: {
      findUnique: async (args: any) => utente(args),
      findFirst: async (args: any) => utente(args),
      findMany: async () => [],
    },
    progetto: {
      findFirst: async (args: any) => ({
        id: args?.where?.id || 'prj-1',
        tenantId: TENANT,
        nome: 'Holding Malta',
        cliente: { nome: 'Acme Ltd', tipo: 'company' },
      }),
    },
    auditLog: { create: async () => ({}) },
    aiRun: {
      findFirst: async (args: any) => stato.runs.find((r) => r.id === args?.where?.id && r.tenantId === args?.where?.tenantId) || null,
      findMany: async (args: any) => stato.runs.filter((r) => r.tenantId === args?.where?.tenantId),
      create: async (args: any) => {
        const r = { id: `run-${Date.now()}`, createdAt: new Date(), ...args.data };
        stato.runs.push(r);
        return r;
      },
      update: async (args: any) => {
        const i = stato.runs.findIndex((r) => r.id === args.where.id);
        if (i >= 0) {
          Object.assign(stato.runs[i], args.data);
          return stato.runs[i];
        }
        return null;
      },
    },
    aiApproval: {
      upsert: async (args: any) => {
        const r = { id: `appr-${Date.now()}`, ...args.create, ...args.update };
        stato.approvals.push(r);
        return r;
      },
    },
    promptTemplate: {
      findFirst: async (args: any) => {
        return stato.prompts.find((p) => p.taskType === args?.where?.taskType && p.status === 'ACTIVE') || {
          id: 'pt-system-1',
          tenantId: null,
          taskType: args?.where?.taskType,
          version: 1,
          status: 'ACTIVE',
          systemPrompt: 'System prompt di prova',
          userPromptTemplate: 'User template {{clienteNome}}',
          outputSchema: null,
          maxSensitivity: 'L2',
        };
      },
      findMany: async () => stato.prompts,
      create: async (args: any) => {
        const p = { id: `prompt-${Date.now()}`, ...args.data, createdAt: new Date() };
        stato.prompts.push(p);
        return p;
      },
      update: async (args: any) => args.data,
      updateMany: async () => ({ count: 1 }),
    },
    aiRoutingPolicy: {
      findUnique: async () => ({
        allowedProviders: ['claude'],
        maxSensitivity: 'L2',
        requireApproval: true,
      }),
      findMany: async () => stato.policies,
      upsert: async (args: any) => args.create,
    },
    aiApproverGrant: {
      findFirst: async () => null,
      upsert: async (args: any) => args.create,
      deleteMany: async () => ({ count: 1 }),
    },
    $transaction: async (ops: any[]) => Promise.all(ops),
  };

  return { ...reale, prisma: finto, prismaAmministrativo: () => finto };
});

const { buildServer } = await import('../../../server.js');
const { InMemoryApp } = await import('../../../adapters/inMemoryApp.js');
const { signJwt } = await import('../../../util/jwt.js');

const TOKEN_ADVISOR = signJwt({
  userId: 'usr-advisor',
  tenantId: TENANT,
  email: 'advisor@studio.example',
  ruolo: 'advisor',
  sessionVersion: 0,
});

const TOKEN_COLLAB = signJwt({
  userId: 'usr-collab',
  tenantId: TENANT,
  email: 'collab@studio.example',
  ruolo: 'collaboratore_interno',
  sessionVersion: 0,
});

const server = () => buildServer(new InMemoryApp()) as any;
const auth = (token = TOKEN_ADVISOR) => ({ authorization: `Bearer ${token}` });

beforeEach(() => {
  stato.runs = [];
  stato.approvals = [];
  stato.prompts = [];
  stato.policies = [];
  stato.grants = [];
});

describe('AI Layer — Rotte Fastify (WP12)', () => {
  it('GET /ai/prompts restituisce i template disponibili', async () => {
    const res = await server().inject({
      method: 'GET',
      url: '/ai/prompts',
      headers: auth(),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.prompts).toBeDefined();
  });

  it('POST /ai/prompts è vietato ai collaboratori (403) e consentito agli advisor (201)', async () => {
    const payload = {
      taskType: 'ENGAGEMENT_LETTER',
      systemPrompt: 'System prompt personalizzato con più di dieci caratteri',
      userPromptTemplate: 'User prompt personalizzato con più di dieci caratteri',
      maxSensitivity: 'L2',
    };

    const resCollab = await server().inject({
      method: 'POST',
      url: '/ai/prompts',
      headers: auth(TOKEN_COLLAB),
      payload,
    });
    expect(resCollab.statusCode).toBe(403);

    const resAdvisor = await server().inject({
      method: 'POST',
      url: '/ai/prompts',
      headers: auth(TOKEN_ADVISOR),
      payload,
    });
    expect(resAdvisor.statusCode).toBe(201);
    expect(resAdvisor.json().prompt).toBeDefined();
  });

  it('PUT /ai/policies è vietato ai collaboratori (403) e aggiorna la policy per gli advisor', async () => {
    const payload = {
      taskType: 'ENGAGEMENT_LETTER',
      allowedProviders: ['claude'],
      maxSensitivity: 'L2',
      requireApproval: true,
    };

    const resCollab = await server().inject({
      method: 'PUT',
      url: '/ai/policies',
      headers: auth(TOKEN_COLLAB),
      payload,
    });
    expect(resCollab.statusCode).toBe(403);

    const resAdvisor = await server().inject({
      method: 'PUT',
      url: '/ai/policies',
      headers: auth(TOKEN_ADVISOR),
      payload,
    });
    expect(resAdvisor.statusCode).toBe(200);
    expect(resAdvisor.json().policy).toBeDefined();
  });

  it('GET /ai/runs/:id restituisce 404 se il run non esiste', async () => {
    const res = await server().inject({
      method: 'GET',
      url: '/ai/runs/non-existent-id',
      headers: auth(),
    });

    expect(res.statusCode).toBe(404);
  });

  it('POST /ai/runs/:id/approval registra approvazione e aggiorna lo stato', async () => {
    // Inserisci un run in stato AWAITING_APPROVAL
    const fakeRun = {
      id: 'run-test-123',
      tenantId: TENANT,
      taskType: 'ENGAGEMENT_LETTER',
      requestedById: 'usr-collab',
      status: 'AWAITING_APPROVAL',
      output: 'Testo bozza AI',
    };
    stato.runs.push(fakeRun);

    const res = await server().inject({
      method: 'POST',
      url: '/ai/runs/run-test-123/approval',
      headers: auth(TOKEN_ADVISOR),
      payload: {
        decision: 'APPROVED',
        comment: 'Approvato senza modifiche',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().decision).toBe('APPROVED');
    expect(fakeRun.status).toBe('APPROVED');
  });
});
