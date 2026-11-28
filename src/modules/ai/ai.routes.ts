/**
 * Rotte HTTP Fastify per il modulo AI Layer.
 * Spec v2.3 §6, §14.2, §14.3 (WP12).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../util/prismaClient.js';
import { ipReale } from '../../util/serverHelpers.js';
import {
  createTaskSchema,
  submitApprovalSchema,
  createPromptSchema,
  updatePolicySchema,
  grantApproverSchema,
} from './ai.schemas.js';
import { AiGatewayService } from './gateway/ai-gateway.service.js';
import { ApprovalService } from './approvals/approval.service.js';
import { PromptService } from './prompts/prompt.service.js';

export async function registraRotteAi(
  server: FastifyInstance,
  options?: {
    gatewayService?: AiGatewayService;
    approvalService?: ApprovalService;
    promptService?: PromptService;
  },
): Promise<void> {
  const gateway = options?.gatewayService || new AiGatewayService();
  const approvalService = options?.approvalService || new ApprovalService();
  const promptService = options?.promptService || new PromptService();

  const soloAmministratore = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (req.ruolo !== 'advisor' && req.ruolo !== 'super_admin') {
      reply.code(403).send({ errore: 'Operazione riservata all’amministratore dello studio.' });
      return true;
    }
    return false;
  };

  // 1. POST /ai/tasks — Avvio di un task AI
  server.post('/ai/tasks', async (req: any, reply) => {
    const parsed = createTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ errore: 'Dati richiesta non validi', dettagli: parsed.error.format() });
    }

    const { taskType, projectId, contextData, synchronous } = parsed.data;

    try {
      const result = await gateway.runTask({
        tenantId: req.tenantId,
        userId: req.user?.userId || 'usr-operator',
        userEmail: req.user?.email,
        userNome: req.user?.nome,
        ruolo: req.ruolo,
        taskType,
        projectId,
        contextData,
        options: {
          synchronous,
          ipAddress: ipReale(req),
        },
      });

      return reply.code(201).send(result);
    } catch (err: any) {
      return reply.code(500).send({ errore: err?.message || 'Impossibile avviare il task AI' });
    }
  });

  // 2. GET /ai/runs/:id — Dettaglio stato e output di un task
  server.get('/ai/runs/:id', async (req: any, reply) => {
    const { id } = req.params as { id: string };

    const run = await prisma.aiRun.findFirst({
      where: { id, tenantId: req.tenantId },
      include: {
        approval: true,
        promptTemplate: {
          select: { version: true, taskType: true, maxSensitivity: true },
        },
      },
    });

    if (!run) {
      return reply.code(404).send({ errore: `Task AI «${id}» non trovato.` });
    }

    return reply.send({ run });
  });

  // 3. GET /ai/runs — Storico task per tenant (e opzionalmente progetto)
  server.get('/ai/runs', async (req: any, reply) => {
    const { projectId, taskType, status } = req.query as {
      projectId?: string;
      taskType?: string;
      status?: string;
    };

    const where: any = { tenantId: req.tenantId };
    if (projectId) where.projectId = projectId;
    if (taskType) where.taskType = taskType;
    if (status) where.status = status;

    const runs = await prisma.aiRun.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { approval: true },
    });

    return reply.send({ runs });
  });

  // 4. POST /ai/runs/:id/approval — Approvazione o rifiuto umano
  server.post('/ai/runs/:id/approval', async (req: any, reply) => {
    const { id } = req.params as { id: string };
    const parsed = submitApprovalSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ errore: 'Dati approvazione non validi', dettagli: parsed.error.format() });
    }

    try {
      const result = await approvalService.decide({
        tenantId: req.tenantId,
        aiRunId: id,
        userId: req.user?.userId || 'usr-approver',
        userEmail: req.user?.email,
        userNome: req.user?.nome,
        ruolo: req.ruolo,
        decision: parsed.data.decision,
        finalText: parsed.data.finalText,
        comment: parsed.data.comment,
        ipAddress: ipReale(req),
      });

      return reply.send(result);
    } catch (err: any) {
      return reply.code(400).send({ errore: err?.message || 'Decisione non valida o non autorizzata' });
    }
  });

  // 5. GET /ai/prompts — Elenco template prompt
  server.get('/ai/prompts', async (req: any, reply) => {
    const { taskType } = req.query as { taskType?: string };
    const prompts = await promptService.listPrompts(req.tenantId, taskType);
    return reply.send({ prompts });
  });

  // 6. POST /ai/prompts — Creazione nuova bozza template (DRAFT)
  server.post('/ai/prompts', async (req: any, reply) => {
    if (soloAmministratore(req, reply)) return;

    const parsed = createPromptSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ errore: 'Dati template non validi', dettagli: parsed.error.format() });
    }

    try {
      const prompt = await promptService.createDraft({
        tenantId: req.tenantId,
        taskType: parsed.data.taskType,
        systemPrompt: parsed.data.systemPrompt,
        userPromptTemplate: parsed.data.userPromptTemplate,
        outputSchema: parsed.data.outputSchema,
        maxSensitivity: parsed.data.maxSensitivity,
        createdById: req.user?.userId || 'usr-admin',
      });
      return reply.code(201).send({ prompt });
    } catch (err: any) {
      return reply.code(500).send({ errore: err?.message || 'Impossibile creare il prompt' });
    }
  });

  // 7. POST /ai/prompts/:id/activate — Attivazione di una versione di prompt
  server.post('/ai/prompts/:id/activate', async (req: any, reply) => {
    if (soloAmministratore(req, reply)) return;

    const { id } = req.params as { id: string };
    try {
      const active = await promptService.activatePrompt(id, req.tenantId);
      return reply.send({ prompt: active });
    } catch (err: any) {
      return reply.code(400).send({ errore: err?.message || 'Attivazione fallita' });
    }
  });

  // 8. GET /ai/policies — Elenco policy di routing
  server.get('/ai/policies', async (req: any, reply) => {
    const policies = await prisma.aiRoutingPolicy.findMany({
      where: { tenantId: req.tenantId },
    });
    return reply.send({ policies });
  });

  // 9. PUT /ai/policies — Aggiornamento policy di routing
  server.put('/ai/policies', async (req: any, reply) => {
    if (soloAmministratore(req, reply)) return;

    const parsed = updatePolicySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ errore: 'Dati policy non validi', dettagli: parsed.error.format() });
    }

    const { taskType, allowedProviders, maxSensitivity, requireApproval } = parsed.data;

    const updated = await prisma.aiRoutingPolicy.upsert({
      where: {
        tenantId_taskType: {
          tenantId: req.tenantId,
          taskType,
        },
      },
      create: {
        tenantId: req.tenantId,
        taskType,
        allowedProviders,
        maxSensitivity,
        requireApproval,
      },
      update: {
        allowedProviders,
        maxSensitivity,
        requireApproval,
      },
    });

    return reply.send({ policy: updated });
  });

  // 10. POST /ai/approvers — Assegnazione grant approvatore (RBAC)
  server.post('/ai/approvers', async (req: any, reply) => {
    if (soloAmministratore(req, reply)) return;

    const parsed = grantApproverSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ errore: 'Dati grant non validi', dettagli: parsed.error.format() });
    }

    await approvalService.grantApprover({
      tenantId: req.tenantId,
      targetUserId: parsed.data.userId,
      taskType: parsed.data.taskType,
      grantedById: req.user?.userId || 'usr-admin',
    });

    return reply.send({ success: true, message: 'Permesso approvatore assegnato con successo.' });
  });
}
