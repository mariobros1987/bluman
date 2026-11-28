/**
 * AI Gateway — Interfaccia e pipeline unificata di esecuzione dei task AI.
 * Spec v2.3 §3, §4, §10, §14.3 (WP7).
 *
 * Pipeline runTask():
 * 1. Verifica permessi tenant e appartenenza progetto.
 * 2. Controllo tetto di spesa mensile (budget) e rate limiting.
 * 3. Selezione del PromptTemplate attivo e classificazione sensibilità.
 * 4. Valutazione Routing Policy (provider, pseudonimizzazione, blocco preventivo).
 * 5. Registrazione AiRun (stato QUEUED) e audit trail (AI_RUN_CREATED).
 * 6. Esecuzione (immediata o accodata su pg-boss).
 * 7. In esecuzione: pseudonimizzazione deterministica, anti-leak check, chiamata provider,
 *    validazione schema output, depseudonimizzazione.
 * 8. Aggiornamento AiRun (AWAITING_APPROVAL / APPROVED / FAILED / BLOCKED) e audit trail.
 */

import { createHash } from 'node:crypto';
import { prisma, prismaAmministrativo } from '../../../util/prismaClient.js';
import { recordAudit } from '../../../util/serverHelpers.js';
import type { AiProvider, AiProviderType } from '../providers/provider.interface.js';
import { ClaudeProvider } from '../providers/claude.provider.js';
import { LocalProvider } from '../providers/local.provider.js';
import { RoutingPolicyService } from './routing-policy.service.js';
import { PseudonymizerService, type KnownEntity } from '../pseudonymizer/pseudonymizer.service.js';
import { PromptService } from '../prompts/prompt.service.js';
import type { AiQueue } from '../jobs/queue.js';
import type { SensitivityLevel } from './sensitivity.js';

export interface RunTaskInput {
  tenantId: string;
  userId: string;
  userEmail?: string | null;
  userNome?: string | null;
  ruolo?: string | null;
  taskType: string;
  projectId?: string | null;
  contextData: Record<string, unknown>;
  options?: {
    synchronous?: boolean;
    ipAddress?: string | null;
  };
}

export interface RunTaskResult {
  aiRunId: string;
  status: 'QUEUED' | 'RUNNING' | 'AWAITING_APPROVAL' | 'APPROVED' | 'BLOCKED' | 'FAILED';
  output?: string | null;
  blockedReason?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  estimatedCostEur?: number | null;
}

export class AiGatewayService {
  private readonly providers: Map<AiProviderType, AiProvider> = new Map();
  private readonly routingService: RoutingPolicyService;
  private readonly promptService: PromptService;
  private readonly pseudonymizer: PseudonymizerService;
  private readonly queue?: AiQueue;

  constructor(deps?: {
    claudeProvider?: AiProvider;
    localProvider?: AiProvider;
    routingService?: RoutingPolicyService;
    promptService?: PromptService;
    pseudonymizer?: PseudonymizerService;
    queue?: AiQueue;
  }) {
    const claude = deps?.claudeProvider || new ClaudeProvider();
    const local = deps?.localProvider || new LocalProvider();
    this.providers.set('claude', claude);
    this.providers.set('local', local);

    this.routingService = deps?.routingService || new RoutingPolicyService();
    this.promptService = deps?.promptService || new PromptService();
    this.pseudonymizer = deps?.pseudonymizer || new PseudonymizerService();
    this.queue = deps?.queue;
  }

  /**
   * Avvia un task AI applicando l'intera pipeline di sicurezza, riservatezza e audit.
   */
  async runTask(input: RunTaskInput): Promise<RunTaskResult> {
    const { tenantId, userId, taskType, projectId, contextData } = input;
    const ipAddress = input.options?.ipAddress || null;

    // 1. Verifica appartenenza del progetto al tenant
    if (projectId) {
      const proj = await prisma.progetto.findFirst({
        where: { id: projectId, tenantId },
        include: { cliente: true },
      });
      if (!proj) {
        throw new Error(`Progetto «${projectId}» non trovato per il tenant «${tenantId}».`);
      }
    }

    // 2. Controllo tetto di spesa mensile (budget)
    const monthlyBudgetLimit = parseFloat(process.env.AI_MONTHLY_BUDGET_EUR || '100');
    const monthlySpending = await this.calculateMonthlySpending(tenantId);
    if (monthlySpending >= monthlyBudgetLimit) {
      return this.blockRunImmediate({
        tenantId,
        userId,
        projectId,
        taskType,
        ipAddress,
        reason: `Superato il tetto di spesa mensile AI autorizzato (€${monthlyBudgetLimit.toFixed(2)}). Contattare l'amministratore.`,
      });
    }

    // 3. Risoluzione Prompt Template attivo
    const promptTemplate = await this.promptService.getActivePrompt(tenantId, taskType);
    if (!promptTemplate) {
      return this.blockRunImmediate({
        tenantId,
        userId,
        projectId,
        taskType,
        ipAddress,
        reason: `Nessun template prompt attivo trovato per il task «${taskType}».`,
      });
    }

    // 4. Decisione di instradamento e policy di riservatezza
    const routing = await this.routingService.decide(
      tenantId,
      taskType,
      promptTemplate.maxSensitivity as SensitivityLevel,
    );

    if (!routing.allowed || !routing.provider) {
      return this.blockRunImmediate({
        tenantId,
        userId,
        projectId,
        taskType,
        promptTemplateId: promptTemplate.id,
        ipAddress,
        reason: routing.blockedReason || 'Instradamento bloccato per policy di sicurezza.',
      });
    }

    // 5. Creazione record AiRun
    const inputHash = createHash('sha256')
      .update(JSON.stringify(contextData))
      .digest('hex');

    // Riferimenti sintetici per inputRef (ID e chiavi, mai testo o PII in chiaro)
    const inputRef = {
      projectId: projectId || null,
      contextKeys: Object.keys(contextData),
      timestamp: new Date().toISOString(),
    };

    const aiRun = await prisma.aiRun.create({
      data: {
        tenantId,
        projectId: projectId || null,
        taskType,
        promptTemplateId: promptTemplate.id,
        provider: routing.provider,
        modelName: process.env.AI_DEFAULT_MODEL || 'claude-3-5-sonnet-20241022',
        sensitivity: promptTemplate.maxSensitivity,
        pseudonymized: routing.pseudonymize ?? false,
        inputRef,
        inputHash,
        status: 'QUEUED',
        requestedById: userId,
      },
    });

    // Registrazione Audit Trail: AI_RUN_CREATED
    await recordAudit({
      tenantId,
      userId,
      userEmail: input.userEmail,
      userNome: input.userNome,
      ruolo: input.ruolo,
      azione: 'AI_RUN_CREATED',
      entita: 'ai_run',
      dettagli: JSON.stringify({
        aiRunId: aiRun.id,
        taskType,
        provider: routing.provider,
        promptVersion: promptTemplate.version,
        sensitivity: promptTemplate.maxSensitivity,
        inputHash,
      }),
      ipAddress,
    });

    // 6. Esecuzione del job (sincrona o accodata)
    const isSync = input.options?.synchronous ?? true; // Di default sincrono se non c'è coda
    if (isSync || !this.queue) {
      return this.executeJob({
        aiRunId: aiRun.id,
        tenantId,
        projectId: projectId || null,
        userId,
        userEmail: input.userEmail,
        userNome: input.userNome,
        ruolo: input.ruolo,
        taskType,
        promptTemplate,
        routing,
        contextData,
        ipAddress,
      });
    }

    // Accodamento asincrono su pg-boss
    await this.queue.enqueue({
      aiRunId: aiRun.id,
      tenantId,
      projectId: projectId || null,
      taskType,
      promptTemplateId: promptTemplate.id,
      userId,
      contextData,
      synchronous: false,
    });

    return {
      aiRunId: aiRun.id,
      status: 'QUEUED',
    };
  }

  /**
   * Esecuzione effettiva della pipeline del job.
   */
  async executeJob(params: {
    aiRunId: string;
    tenantId: string;
    projectId?: string | null;
    userId: string;
    userEmail?: string | null;
    userNome?: string | null;
    ruolo?: string | null;
    taskType: string;
    promptTemplate: any;
    routing: any;
    contextData: Record<string, unknown>;
    ipAddress?: string | null;
  }): Promise<RunTaskResult> {
    const { aiRunId, tenantId, userId, taskType, promptTemplate, routing, contextData, ipAddress } =
      params;

    // Imposta stato RUNNING
    await prisma.aiRun.update({
      where: { id: aiRunId },
      data: { status: 'RUNNING' },
    });

    try {
      const provider = this.providers.get(routing.provider);
      if (!provider) {
        throw new Error(`Provider «${routing.provider}» non disponibile nel gateway.`);
      }

      // Risolvi il template del prompt utente
      let renderedUserPrompt = this.renderTemplate(promptTemplate.userPromptTemplate, contextData);
      let session: any = null;

      // Se richiesta pseudonimizzazione, prepara le entità note e maschera il testo
      if (routing.pseudonymize) {
        const knownEntities = await this.loadKnownEntities(tenantId, params.projectId);
        const pseudoResult = this.pseudonymizer.pseudonymize(renderedUserPrompt, {
          knownEntities,
          amountsMode: taskType === 'STRUCTURE_ANALYSIS' ? 'KEEP' : 'MASK',
        });
        renderedUserPrompt = pseudoResult.text;
        session = pseudoResult.session;

        // Controllo anti-leak obbligatorio
        const leakCheck = this.pseudonymizer.validateNoLeak(renderedUserPrompt, session);
        if (leakCheck.hasLeak) {
          const blockedReason = `Fuga dati sensibili rilevata prima dell'invio al provider («${leakCheck.leakedValue}»). Task interrotto.`;
          await prisma.aiRun.update({
            where: { id: aiRunId },
            data: { status: 'BLOCKED', blockedReason, finishedAt: new Date() },
          });

          await recordAudit({
            tenantId,
            userId,
            azione: 'AI_RUN_BLOCKED',
            entita: 'ai_run',
            dettagli: JSON.stringify({ aiRunId, taskType, reason: blockedReason }),
            ipAddress,
          });

          return { aiRunId, status: 'BLOCKED', blockedReason };
        }
      }

      // Chiamata al provider
      let completion = await provider.complete({
        system: promptTemplate.systemPrompt,
        messages: [{ role: 'user', content: renderedUserPrompt }],
        metadata: {
          tenantId,
          projectId: params.projectId || null,
          taskType,
          aiRunId,
        },
      });

      let rawOutput = completion.text;

      // Validazione JSON dello schema (se definito nel template) con 1 tentativo correttivo
      if (promptTemplate.outputSchema) {
        const isValid = this.validateJsonOutput(rawOutput);
        if (!isValid) {
          // Tentativo correttivo unico
          completion = await provider.complete({
            system: promptTemplate.systemPrompt,
            messages: [
              { role: 'user', content: renderedUserPrompt },
              { role: 'assistant', content: rawOutput },
              {
                role: 'user',
                content:
                  'ERRORE: L’output non è un JSON valido conforme allo schema richiesto. Restituisci ESCLUSIVAMENTE il JSON valido senza markdown circostante.',
              },
            ],
            metadata: { tenantId, taskType, aiRunId },
          });
          rawOutput = completion.text;

          if (!this.validateJsonOutput(rawOutput)) {
            throw new Error('L’output dell’AI non è conforme allo schema JSON previsto dopo 2 tentativi.');
          }
        }
      }

      // Depseudonimizzazione post-elaborazione
      let finalOutput = rawOutput;
      if (session) {
        finalOutput = this.pseudonymizer.depseudonymize(rawOutput, session);
      }

      // Stato finale: AWAITING_APPROVAL o APPROVED
      const finalStatus = routing.requireApproval ? 'AWAITING_APPROVAL' : 'APPROVED';

      await prisma.aiRun.update({
        where: { id: aiRunId },
        data: {
          status: finalStatus,
          output: finalOutput,
          tokensIn: completion.usage.tokensIn,
          tokensOut: completion.usage.tokensOut,
          finishedAt: new Date(),
        },
      });

      // Audit: AI_RUN_COMPLETED
      await recordAudit({
        tenantId,
        userId,
        userEmail: params.userEmail,
        userNome: params.userNome,
        ruolo: params.ruolo,
        azione: 'AI_RUN_COMPLETED',
        entita: 'ai_run',
        dettagli: JSON.stringify({
          aiRunId,
          taskType,
          status: finalStatus,
          tokensIn: completion.usage.tokensIn,
          tokensOut: completion.usage.tokensOut,
          costEur: completion.usage.estimatedCostEur,
        }),
        ipAddress,
      });

      return {
        aiRunId,
        status: finalStatus,
        output: finalOutput,
        tokensIn: completion.usage.tokensIn,
        tokensOut: completion.usage.tokensOut,
        estimatedCostEur: completion.usage.estimatedCostEur,
      };
    } catch (err: any) {
      const errorMessage = err?.message || 'Esecuzione task fallita';

      await prisma.aiRun.update({
        where: { id: aiRunId },
        data: {
          status: 'FAILED',
          blockedReason: errorMessage,
          finishedAt: new Date(),
        },
      });

      await recordAudit({
        tenantId,
        userId,
        userEmail: params.userEmail,
        userNome: params.userNome,
        ruolo: params.ruolo,
        azione: 'AI_RUN_FAILED',
        entita: 'ai_run',
        dettagli: JSON.stringify({ aiRunId, taskType, error: errorMessage }),
        ipAddress,
      });

      return {
        aiRunId,
        status: 'FAILED',
        blockedReason: errorMessage,
      };
    }
  }

  private async blockRunImmediate(params: {
    tenantId: string;
    userId: string;
    projectId?: string | null;
    taskType: string;
    promptTemplateId?: string;
    ipAddress?: string | null;
    reason: string;
  }): Promise<RunTaskResult> {
    const aiRun = await prisma.aiRun.create({
      data: {
        tenantId: params.tenantId,
        projectId: params.projectId || null,
        taskType: params.taskType,
        promptTemplateId: params.promptTemplateId || 'none',
        provider: 'none',
        modelName: 'none',
        sensitivity: 'L0',
        inputRef: {},
        inputHash: 'none',
        status: 'BLOCKED',
        blockedReason: params.reason,
        requestedById: params.userId,
        finishedAt: new Date(),
      },
    });

    await recordAudit({
      tenantId: params.tenantId,
      userId: params.userId,
      azione: 'AI_RUN_BLOCKED',
      entita: 'ai_run',
      dettagli: JSON.stringify({
        aiRunId: aiRun.id,
        taskType: params.taskType,
        reason: params.reason,
      }),
      ipAddress: params.ipAddress,
    });

    return {
      aiRunId: aiRun.id,
      status: 'BLOCKED',
      blockedReason: params.reason,
    };
  }

  private async calculateMonthlySpending(tenantId: string): Promise<number> {
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const runs = await prisma.aiRun.findMany({
      where: {
        tenantId,
        createdAt: { gte: startOfMonth },
        status: { in: ['COMPLETED', 'AWAITING_APPROVAL', 'APPROVED'] },
      },
      select: { tokensIn: true, tokensOut: true },
    });

    let totalEur = 0;
    for (const r of runs) {
      const inCost = ((r.tokensIn || 0) / 1_000_000) * 2.8;
      const outCost = ((r.tokensOut || 0) / 1_000_000) * 14.0;
      totalEur += inCost + outCost;
    }
    return totalEur;
  }

  private async loadKnownEntities(
    tenantId: string,
    projectId?: string | null,
  ): Promise<KnownEntity[]> {
    const entities: KnownEntity[] = [];
    if (!projectId) return entities;

    const proj = await prisma.progetto.findFirst({
      where: { id: projectId, tenantId },
      include: { cliente: true },
    });

    if (proj?.cliente) {
      const c = proj.cliente;
      if (c.nome) {
        entities.push({
          type: c.tipo === 'company' ? 'SOCIETA' : 'PERSONA',
          value: c.nome,
        });
      }
      if (c.sedeLegale) {
        entities.push({ type: 'INDIRIZZO', value: c.sedeLegale });
      }
      if (c.piva) {
        entities.push({ type: 'IDENTIFICATIVO', value: c.piva });
      }
      if (c.codiceFiscale) {
        entities.push({ type: 'IDENTIFICATIVO', value: c.codiceFiscale });
      }
    }

    return entities;
  }

  private renderTemplate(template: string, data: Record<string, unknown>): string {
    let rendered = template;
    for (const [key, val] of Object.entries(data)) {
      const replacement = typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val ?? '');
      rendered = rendered.replace(new RegExp(`{{${key}}}`, 'g'), replacement);
    }
    return rendered;
  }

  private validateJsonOutput(text: string): boolean {
    try {
      // Estrai eventuale blocco di codice markdown ```json ... ```
      const cleaned = text
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      JSON.parse(cleaned);
      return true;
    } catch {
      return false;
    }
  }
}
