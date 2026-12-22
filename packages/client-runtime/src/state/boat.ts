import {
  BoatError,
  type BoatProvisionInput,
  type BoatProvisionReadyEvent,
  type BoatProvisionStreamEvent,
  type EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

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

export function createBoatEnvironment<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  const statusQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:boat:status",
    tag: WS_METHODS.boatGetStatus,
    staleTimeMs: 10_000,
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
    provision,
    stopSandbox,
    resumeSandbox,
    deleteSandbox,
  };
}
