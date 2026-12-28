import type { BoatError } from "@t3tools/contracts/boat";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";

import * as BoatService from "../../../boat/BoatService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BoatToolkit } from "./tools.ts";

const mapBoatError = (error: BoatError) =>
  new OrchestratorMcpFailure({
    code:
      error.category === "not_found"
        ? "invalid_request"
        : error.category === "unconfigured" ||
            error.category === "unauthorized" ||
            error.category === "forbidden"
          ? "provider_unavailable"
          : "orchestration_error",
    message: error.message,
  });

export const layer = McpToolAccess.toLayer(BoatToolkit, {
  boat_vm_spawn: McpToolAccess.writes(
    (params) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const boat = yield* BoatService.BoatService;
        const parentThreadId = scope.thread?.threadId;
        const now = yield* Clock.currentTimeMillis;
        const nonce = yield* Random.nextIntBetween(1, 2_000_000_000);
        const idempotencyKey = `boat-${String(now)}-${String(nonce)}`;
        return yield* boat
          .spawnSubVm({
            idempotencyKey,
            ...(parentThreadId ? { parentThreadId } : {}),
            ...(params.role ? { role: params.role } : {}),
            ...(params.name ? { name: params.name } : {}),
            ...(params.size ? { size: params.size } : {}),
            ...(params.ttlSeconds !== undefined ? { ttlSeconds: params.ttlSeconds } : {}),
            ...(params.snapshot ? { snapshot: params.snapshot } : {}),
            ...(params.gitRemoteUrl ? { gitRemoteUrl: params.gitRemoteUrl } : {}),
            ...(params.gitBranch ? { gitBranch: params.gitBranch } : {}),
            ...(params.prompt ? { prompt: params.prompt } : {}),
            ...(params.provider ? { provider: params.provider } : {}),
            ...(params.model ? { model: params.model } : {}),
          })
          .pipe(Effect.mapError(mapBoatError));
      }),
    { linkedCallers: { refused: "spawn Boat VMs" } },
  ),

  boat_vm_list: McpToolAccess.reads(({ onlyMine }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const boat = yield* BoatService.BoatService;
      const result = yield* boat.listSandboxes().pipe(Effect.mapError(mapBoatError));
      const parentThreadId = scope.thread?.threadId;
      return {
        sandboxes:
          onlyMine && parentThreadId
            ? result.sandboxes.filter((sandbox) => sandbox.parentThreadId === parentThreadId)
            : result.sandboxes,
      };
    }),
  ),

  boat_vm_prompt: McpToolAccess.writes(
    (params) =>
      Effect.gen(function* () {
        const boat = yield* BoatService.BoatService;
        return yield* boat
          .promptSandbox({
            sandboxId: params.sandboxId,
            prompt: params.prompt,
            ...(params.provider ? { provider: params.provider } : {}),
            ...(params.model ? { model: params.model } : {}),
            ...(params.conversationId ? { conversationId: params.conversationId } : {}),
          })
          .pipe(Effect.mapError(mapBoatError));
      }),
    { linkedCallers: { refused: "prompt Boat VMs" } },
  ),

  boat_vm_exec: McpToolAccess.writes(
    (params) =>
      Effect.gen(function* () {
        const boat = yield* BoatService.BoatService;
        return yield* boat
          .runCommand({
            sandboxId: params.sandboxId,
            command: params.command,
            ...(params.cwd ? { cwd: params.cwd } : {}),
            ...(params.timeoutSeconds !== undefined
              ? { timeoutSeconds: params.timeoutSeconds }
              : {}),
          })
          .pipe(Effect.mapError(mapBoatError));
      }),
    { linkedCallers: { refused: "run commands in Boat VMs" } },
  ),

  boat_vm_status: McpToolAccess.reads(({ sandboxId, promptId }) =>
    Effect.gen(function* () {
      const boat = yield* BoatService.BoatService;
      const logs = yield* boat.getSandboxLogs({ sandboxId }).pipe(Effect.mapError(mapBoatError));
      const prompt = promptId
        ? yield* boat.getPromptStatus({ sandboxId, promptId }).pipe(Effect.mapError(mapBoatError))
        : null;
      return {
        sandboxId: logs.sandboxId,
        state: logs.state,
        ...(prompt ? { promptStatus: prompt.status, promptDone: prompt.done } : {}),
        ...(logs.hostLogTail ? { hostLogTail: logs.hostLogTail } : {}),
        events: logs.events,
      };
    }),
  ),

  boat_vm_lifecycle: McpToolAccess.writes(
    ({ sandboxId, action, snapshotName }) =>
      Effect.gen(function* () {
        const boat = yield* BoatService.BoatService;
        if (action === "snapshot") {
          const trimmed = snapshotName?.trim();
          if (!trimmed) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "snapshotName is required when action is 'snapshot'.",
            });
          }
          yield* boat
            .saveSnapshot({ sandboxId, name: trimmed })
            .pipe(Effect.mapError(mapBoatError));
          return { sandboxId, action, status: `saved:${trimmed}` };
        }
        const res =
          action === "stop"
            ? yield* boat.stopSandbox({ sandboxId }).pipe(Effect.mapError(mapBoatError))
            : action === "resume"
              ? yield* boat.resumeSandbox({ sandboxId }).pipe(Effect.mapError(mapBoatError))
              : yield* boat.deleteSandbox({ sandboxId }).pipe(Effect.mapError(mapBoatError));
        return { sandboxId, action, status: res.status };
      }),
    { linkedCallers: { refused: "manage Boat VM lifecycle" } },
  ),
});
