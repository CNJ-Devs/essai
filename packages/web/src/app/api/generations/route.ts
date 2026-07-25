import { z } from "zod";
import { createExecutionBudget } from "@/lib/server/generation/budget";
import { parseMaybeEncryptedBody } from "@/lib/server/generation/encryption";
import { normalizeGenerationError } from "@/lib/server/generation/errors";
import {
  assertMatchingRequestFingerprint,
  buildDraftRequestFingerprint,
} from "@/lib/server/generation/fingerprint";
import { resolveProviderApiKey } from "@/lib/server/generation/keys";
import { callGenerationProvider } from "@/lib/server/generation/provider";
import { buildDraftGenerationPrompt } from "@/lib/server/generation/prompts";
import {
  generationCreateRequestSchema,
  generationSchemaVersion,
  providerDefaults,
  type GenerationError,
  type GenerationInput,
  type GenerationRecord,
} from "@/lib/server/generation/schemas";
import {
  buildTimedOutRecord,
  getGenerationRecord,
  getGenerationStoreMode,
  isRecordPastDeadline,
  saveGenerationRecord,
} from "@/lib/server/generation/store";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: Request) {
  const startedAt = Date.now();

  try {
    const parsed = await parseMaybeEncryptedBody(
      await request.json(),
      generationCreateRequestSchema,
    );

    if (!parsed.success) {
      return jsonError({
        code: "invalid_request",
        message: z.prettifyError(parsed.error),
        status: 400,
        startedAt,
      });
    }

    const input = parsed.data;
    const budget = createExecutionBudget(startedAt, input.timeoutMs);
    const model = input.model || providerDefaults[input.provider];
    const expiresAt = new Date(startedAt + input.ttlSeconds * 1000).toISOString();
    const preparedGenerations = await Promise.all(
      input.generations.map(async (generation) => {
        const canonicalRequestFingerprint = buildDraftRequestFingerprint({
          generation,
          model,
          options: input.options,
          provider: input.provider,
        });
        const requestFingerprintCandidates = [canonicalRequestFingerprint];

        // Early mobile builds omitted empty options before calculating the
        // fingerprint. Keep accepting that equivalent request shape.
        if (Object.keys(input.options).length === 0) {
          requestFingerprintCandidates.push(
            buildDraftRequestFingerprint({
              generation,
              model,
              provider: input.provider,
            }),
          );
        }

        assertMatchingRequestFingerprint(
          generation.requestFingerprint,
          requestFingerprintCandidates,
        );

        return {
          existingRecord: await getGenerationRecord(generation.id),
          generation,
          requestFingerprint:
            generation.requestFingerprint ?? canonicalRequestFingerprint,
        };
      }),
    );
    const existingGenerations = preparedGenerations.filter(
      (item) => item.existingRecord,
    );

    if (existingGenerations.length > 0) {
      const sameRequestIds = existingGenerations.flatMap((item) =>
        item.existingRecord?.requestFingerprint === item.requestFingerprint
          ? [item.generation.id]
          : [],
      );
      const conflictIds = existingGenerations.flatMap((item) =>
        item.existingRecord?.requestFingerprint !== item.requestFingerprint
          ? [item.generation.id]
          : [],
      );

      if (conflictIds.length > 0) {
        return jsonError({
          code: "generation_id_conflict",
          details: { ids: conflictIds },
          message: `Generation id already exists for a different request: ${conflictIds.join(", ")}.`,
          status: 409,
          startedAt,
        });
      }

      return jsonError({
        code: "generation_request_exists",
        details: { ids: sameRequestIds },
        message: `Generation request already exists: ${sameRequestIds.join(", ")}.`,
        status: 409,
        startedAt,
      });
    }

    const apiKey = await resolveProviderApiKey({
      explicitApiKey: input.apiKey,
      encryptedApiKey: input.encryptedApiKey,
      provider: input.provider,
      request,
    });

    const records = await Promise.all(
      preparedGenerations.map(async ({ generation, requestFingerprint }) => {
        const runningRecord = buildDraftRecord({
          budget,
          expiresAt,
          generation,
          model,
          provider: input.provider,
          requestFingerprint,
          status: "running",
        });

        await saveGenerationRecord(runningRecord, input.ttlSeconds);

        try {
          const prompt = buildDraftGenerationPrompt(generation.payload);
          const result = await callGenerationProvider({
            apiKey,
            budget,
            instructions: prompt.instructions,
            model,
            options: input.options,
            prompt: prompt.prompt,
            provider: input.provider,
          });
          const succeededRecord: GenerationRecord = {
            ...runningRecord,
            status: "succeeded",
            output: {
              content: result.content,
              promptChars: prompt.promptChars,
              promptTemplateVersion: prompt.promptTemplateVersion,
              usage: result.usage,
            },
            updatedAt: new Date().toISOString(),
          };
          const finalRecord = isRecordPastDeadline(runningRecord)
            ? buildTimedOutRecord(runningRecord)
            : succeededRecord;

          await saveGenerationRecord(finalRecord, input.ttlSeconds);
          return finalRecord;
        } catch (error) {
          const failure = normalizeGenerationError(error);
          const failedRecord: GenerationRecord = {
            ...runningRecord,
            status: "failed",
            error: toGenerationError(failure),
            updatedAt: new Date().toISOString(),
          };

          await saveGenerationRecord(failedRecord, input.ttlSeconds);
          return failedRecord;
        }
      }),
    );

    return Response.json({
      ok: true,
      ids: records.map((record) => record.id),
      records,
      store: getGenerationStoreMode(),
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    const failure = normalizeGenerationError(error);

    return jsonError({
      code: failure.code,
      message: failure.message,
      providerStatus: failure.providerStatus,
      status: failure.status,
      startedAt,
    });
  }
}

function buildDraftRecord({
  budget,
  expiresAt,
  generation,
  model,
  provider,
  requestFingerprint,
  status,
}: {
  budget: ReturnType<typeof createExecutionBudget>;
  expiresAt: string;
  generation: GenerationInput;
  model: string;
  provider: GenerationRecord["provider"];
  requestFingerprint: GenerationRecord["requestFingerprint"];
  status: GenerationRecord["status"];
}): GenerationRecord {
  const now = new Date().toISOString();

  return {
    schemaVersion: generationSchemaVersion,
    id: generation.id,
    kind: "draft",
    status,
    title: generation.title ?? null,
    provider,
    model,
    payload: generation.payload,
    output: null,
    error: null,
    requestFingerprint,
    workflowTimeoutMs: budget.workflowTimeoutMs,
    providerTimeoutMs: budget.providerTimeoutMs,
    finalizationReserveMs: budget.finalizationReserveMs,
    deadlineAt: new Date(budget.deadlineAt).toISOString(),
    createdAt: now,
    updatedAt: now,
    expiresAt,
  };
}

function toGenerationError(error: {
  code: string;
  message: string;
  providerStatus: number | null;
}): GenerationError {
  return {
    code: error.code,
    message: error.message,
    providerStatus: error.providerStatus,
  };
}

function jsonError({
  code,
  message,
  providerStatus,
  details,
  startedAt,
  status,
}: {
  code: string;
  details?: unknown;
  message: string;
  providerStatus?: number | null;
  startedAt: number;
  status: number;
}) {
  return Response.json(
    {
      ok: false,
      error: {
        code,
        details: details ?? null,
        message,
        providerStatus: providerStatus ?? null,
      },
      durationMs: Date.now() - startedAt,
    },
    { status },
  );
}
