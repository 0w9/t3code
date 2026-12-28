import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BoatError,
  type BoatProvisionInput,
  type BoatProvisionReadyEvent,
  type BoatProvisionStreamEvent,
} from "@t3tools/contracts/boat";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcStreamCommand,
  type EnvironmentRpcCommandStream,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

export interface BoatProvisionCommandInput {
  readonly environmentId: EnvironmentId;
  readonly input: BoatProvisionInput;
  readonly onProgress?: (event: BoatProvisionStreamEvent) => void;
}

export type BoatSandboxLifecyclePhase =
  | "running"
  | "starting"
  | "stopping"
  | "stopped"
  | "error"
  | "unknown";

export function classifyBoatSandboxState(
  state: string | null | undefined,
): BoatSandboxLifecyclePhase {
  switch (state) {
    case "ready":
    case "idle":
    case "running":
      return "running";
    case "init":
    case "provisioning":
    case "provisioned":
    case "cloning":
    case "resuming":
      return "starting";
    case "archiving":
    case "stopping":
      return "stopping";
    case "archived":
    case "stopped":
    case "cancelled":
      return "stopped";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

export function formatBoatAutoStopCountdown(
  archiveAfter: string | null | undefined,
  nowMs: number,
): string | null {
  if (!archiveAfter) return null;
  const targetMs = Date.parse(archiveAfter);
  if (!Number.isFinite(targetMs)) return null;
  const remainingSec = Math.max(0, Math.round((targetMs - nowMs) / 1_000));
  if (remainingSec < 60) return "<1m";
  const totalMinutes = Math.round(remainingSec / 60);
  if (totalMinutes < 60) return `${String(totalMinutes)}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${String(hours)}h ${String(minutes)}m` : `${String(hours)}h`;
}

export function formatBoatCost(costDollars: number | undefined): string | null {
  if (costDollars === undefined || !Number.isFinite(costDollars) || costDollars <= 0) return null;
  if (costDollars < 0.01) return "<$0.01";
  return `$${costDollars.toFixed(2)}`;
}

export function createBoatEnvironment<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  const statusQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:boat:status",
    tag: WS_METHODS.boatGetStatus,
    staleTimeMs: 10_000,
  });

  const sandboxesQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:boat:sandboxes",
    tag: WS_METHODS.boatListSandboxes,
    staleTimeMs: 15_000,
    refreshIntervalMs: 30_000,
  });

  const sandboxLogsQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:boat:sandbox-logs",
    tag: WS_METHODS.boatGetSandboxLogs,
    staleTimeMs: 5_000,
  });

  const provision = createEnvironmentRpcStreamCommand(runtime, {
    label: "environment-data:boat:provision",
    tag: WS_METHODS.boatProvision,
    execute: Effect.fn("clientRuntime.boat.provision")(function* (
      stream: EnvironmentRpcCommandStream<typeof WS_METHODS.boatProvision>,
      target: BoatProvisionCommandInput,
    ) {
      const readyRef = yield* Ref.make<Option.Option<BoatProvisionReadyEvent>>(Option.none());
      yield* stream.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            target.onProgress?.(event);
          }).pipe(
            Effect.andThen(
              event._tag === "Ready" ? Ref.set(readyRef, Option.some(event)) : Effect.void,
            ),
          ),
        ),
      );
      const ready = yield* Ref.get(readyRef);
      if (Option.isNone(ready)) {
        return yield* new BoatError({
          operation: "provision",
          category: "invalid_response",
        });
      }
      return ready.value;
    }),
  });

  const stopSandbox = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:boat:stop-sandbox",
    tag: WS_METHODS.boatStopSandbox,
  });

  const resumeSandbox = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:boat:resume-sandbox",
    tag: WS_METHODS.boatResumeSandbox,
  });

  const deleteSandbox = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:boat:delete-sandbox",
    tag: WS_METHODS.boatDeleteSandbox,
  });

  return {
    statusQuery,
    sandboxesQuery,
    sandboxLogsQuery,
    provision,
    stopSandbox,
    resumeSandbox,
    deleteSandbox,
  };
}
