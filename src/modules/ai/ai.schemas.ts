/**
 * Schemi Zod di validazione per le rotte dell'AI Layer.
 * Spec v2.3 §6, §14.2 (WP12).
 */

import { z } from 'zod';

export const createTaskSchema = z.object({
  taskType: z.string().min(1, 'taskType obbligatorio'),
  projectId: z.string().optional().nullable(),
  contextData: z.record(z.string(), z.unknown()).optional().transform((v) => v ?? {}),
  synchronous: z.boolean().optional().transform((v) => v ?? true),
});

export const submitApprovalSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED', 'EDITED']),
  finalText: z.string().optional().nullable(),
  comment: z.string().optional().nullable(),
});

export const createPromptSchema = z.object({
  taskType: z.string().min(1, 'taskType obbligatorio'),
  systemPrompt: z.string().min(10, 'systemPrompt deve contenere almeno 10 caratteri'),
  userPromptTemplate: z.string().min(10, 'userPromptTemplate deve contenere almeno 10 caratteri'),
  maxSensitivity: z.enum(['L0', 'L1', 'L2', 'L3']),
  outputSchema: z.record(z.string(), z.unknown()).optional().nullable(),
});

export const updatePolicySchema = z.object({
  taskType: z.string().min(1, 'taskType obbligatorio'),
  allowedProviders: z.array(z.enum(['claude', 'local'])).min(1, 'Almeno un provider ammesso'),
  maxSensitivity: z.enum(['L0', 'L1', 'L2', 'L3']),
  requireApproval: z.boolean().default(true),
});

export const grantApproverSchema = z.object({
  userId: z.string().min(1, 'userId obbligatorio'),
  taskType: z.string().optional().nullable(),
});
