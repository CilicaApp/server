import { z } from "zod";
import {
  aiModelInputSchema,
  aiModelUpdateSchema,
  aiProviderInputSchema,
  aiProviderUpdateSchema,
} from "../../ai/providers.ts";
import {
  transcriptionProviderInputSchema,
  transcriptionProviderUpdateSchema,
} from "../../transcription/providers.ts";
import { operation } from "../operation.ts";

const idParams = z.object({ id: z.string().min(1) });
const keyBody = z.object({
  apiKey: z.string().trim().min(1).max(1000).nullable(),
});

/**
 * AI and transcription providers, their models and keys (plan §11, §13). Keys are write-only:
 * lists show whether one is set and its last four characters, never the key.
 */
export const providerOperations = [
  // ---------- AI providers ---------- //

  operation({
    id: "aiProviders.list",
    method: "GET",
    path: "/ai/providers",
    summary:
      "AI providers and the models offered through them. Keys show only whether they're set.",
    scope: "settings:read",
    handler: ({ services }) => services.aiProviders.list(),
  }),

  operation({
    id: "aiProviders.create",
    method: "POST",
    path: "/ai/providers",
    summary:
      "Add an AI provider: Anthropic, an OpenAI-compatible service, or Ollama. Leave the address empty for the standard one.",
    scope: "settings:write",
    status: 201,
    body: aiProviderInputSchema,
    handler: ({ services, input, actor }) =>
      services.aiProviders.createProvider(input.body, actor),
  }),

  operation({
    id: "aiProviders.update",
    method: "PATCH",
    path: "/ai/providers/:id",
    summary: "Change an AI provider's name or address, or turn it off and on.",
    scope: "settings:write",
    params: idParams,
    body: aiProviderUpdateSchema,
    handler: async ({ services, input, actor }) => {
      await services.aiProviders.updateProvider(
        input.params.id,
        input.body,
        actor,
      );
    },
  }),

  operation({
    id: "aiProviders.setKey",
    method: "PUT",
    path: "/ai/providers/:id/key",
    summary:
      "Replace an AI provider's API key, or remove it with null. Requests use the new key at once.",
    scope: "settings:write",
    destructive: true,
    params: idParams,
    body: keyBody,
    handler: async ({ services, input, actor }) => {
      await services.aiProviders.setProviderKey(
        input.params.id,
        input.body.apiKey,
        actor,
      );
    },
  }),

  operation({
    id: "aiProviders.delete",
    method: "DELETE",
    path: "/ai/providers/:id",
    summary: "Remove an AI provider and every model offered through it.",
    scope: "settings:write",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.aiProviders.deleteProvider(input.params.id, actor);
    },
  }),

  operation({
    id: "aiProviders.test",
    method: "POST",
    path: "/ai/providers/:id/test",
    summary:
      "Check that the provider answers at its address and accepts the key.",
    scope: "settings:write",
    params: idParams,
    handler: ({ services, input }) =>
      services.aiProviders.testProvider(input.params.id),
  }),

  // ---------- AI models ---------- //

  operation({
    id: "aiModels.create",
    method: "POST",
    path: "/ai/models",
    summary:
      "Offer a model. Its id is what the app sends; the upstream model is what the provider calls it. Credits per million tokens price it against plans' AI allowance.",
    scope: "settings:write",
    status: 201,
    body: aiModelInputSchema,
    handler: ({ services, input, actor }) =>
      services.aiProviders.createModel(input.body, actor),
  }),

  operation({
    id: "aiModels.update",
    method: "PATCH",
    path: "/ai/models/:id",
    summary:
      "Change a model's upstream name, display name, pricing or order, or turn it off and on.",
    scope: "settings:write",
    params: idParams,
    body: aiModelUpdateSchema,
    handler: async ({ services, input, actor }) => {
      await services.aiProviders.updateModel(
        input.params.id,
        input.body,
        actor,
      );
    },
  }),

  operation({
    id: "aiModels.delete",
    method: "DELETE",
    path: "/ai/models/:id",
    summary: "Stop offering a model.",
    scope: "settings:write",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.aiProviders.deleteModel(input.params.id, actor);
    },
  }),

  // ---------- Transcription providers ---------- //

  operation({
    id: "transcriptionProviders.list",
    method: "GET",
    path: "/transcription/providers",
    summary:
      "Cloud transcription providers. The enabled default is where people's audio goes. Keys show only whether they're set.",
    scope: "settings:read",
    handler: async ({ services }) => ({
      providers: await services.transcriptionProviders.list(),
    }),
  }),

  operation({
    id: "transcriptionProviders.create",
    method: "POST",
    path: "/transcription/providers",
    summary:
      "Add a transcription provider: Soniox, Deepgram, AssemblyAI, OpenAI or an OpenAI-compatible service. The first one becomes the default.",
    scope: "settings:write",
    status: 201,
    body: transcriptionProviderInputSchema,
    handler: ({ services, input, actor }) =>
      services.transcriptionProviders.create(input.body, actor),
  }),

  operation({
    id: "transcriptionProviders.update",
    method: "PATCH",
    path: "/transcription/providers/:id",
    summary:
      "Change a transcription provider's settings, turn it off and on, or make it the default.",
    scope: "settings:write",
    params: idParams,
    body: transcriptionProviderUpdateSchema,
    handler: async ({ services, input, actor }) => {
      await services.transcriptionProviders.update(
        input.params.id,
        input.body,
        actor,
      );
    },
  }),

  operation({
    id: "transcriptionProviders.setKey",
    method: "PUT",
    path: "/transcription/providers/:id/key",
    summary:
      "Replace a transcription provider's API key, or remove it with null. New streams use the new key.",
    scope: "settings:write",
    destructive: true,
    params: idParams,
    body: keyBody,
    handler: async ({ services, input, actor }) => {
      await services.transcriptionProviders.setKey(
        input.params.id,
        input.body.apiKey,
        actor,
      );
    },
  }),

  operation({
    id: "transcriptionProviders.delete",
    method: "DELETE",
    path: "/transcription/providers/:id",
    summary: "Remove a transcription provider. Streams already open finish.",
    scope: "settings:write",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.transcriptionProviders.remove(input.params.id, actor);
    },
  }),

  operation({
    id: "transcriptionProviders.test",
    method: "POST",
    path: "/transcription/providers/:id/test",
    summary:
      "Check that the provider answers at its address and accepts the key, by opening and ending a stream or listing models.",
    scope: "settings:write",
    params: idParams,
    handler: ({ services, input }) =>
      services.transcriptionProviders.test(input.params.id),
  }),
];
