import { useAtomValue } from "@effect/atom-react";
import { boatSandboxOfEntry, type BoatSandboxBinding } from "@t3tools/client-runtime/connection";
import { createBoatEnvironment } from "@t3tools/client-runtime/state/boat";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom } from "./server";

export const boatEnvironment = createBoatEnvironment(connectionAtomRuntime);

const boatManagerEnvironmentIdAtom = Atom.make((get): EnvironmentId | null => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentServerConfigsAtom);
  const primaryId = get(primaryEnvironmentIdAtom);
  if (
    primaryId &&
    connectedIds.includes(primaryId) &&
    configs.get(primaryId)?.environment.capabilities.boatSandboxes === true
  ) {
    return primaryId;
  }
  return (
    connectedIds.find((id) => configs.get(id)?.environment.capabilities.boatSandboxes === true) ??
    null
  );
}).pipe(Atom.withLabel("boat:manager-environment-id"));

const boatSandboxesSupportedAtom = Atom.make(
  (get) => get(boatManagerEnvironmentIdAtom) !== null,
).pipe(Atom.withLabel("boat:sandboxes-supported"));

const boatSandboxBindingByEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): BoatSandboxBinding | null => {
    const presentation = get(environmentPresentations.presentationsAtom).get(environmentId);
    return presentation ? boatSandboxOfEntry(presentation.entry) : null;
  }).pipe(Atom.withLabel(`boat:binding:${environmentId}`)),
);

export function useBoatManagerEnvironmentId(): EnvironmentId | null {
  return useAtomValue(boatManagerEnvironmentIdAtom);
}

export function useBoatSandboxesSupported(): boolean {
  return useAtomValue(boatSandboxesSupportedAtom);
}

export function useBoatSandboxBinding(environmentId: EnvironmentId): BoatSandboxBinding | null {
  return useAtomValue(boatSandboxBindingByEnvironmentAtom(environmentId));
}

export interface StartBoatThreadRequest {
  readonly managerEnvironmentId?: EnvironmentId | null;
  readonly gitRemoteUrl?: string | null;
  readonly gitBranch?: string | null;
  readonly projectName?: string | null;
}

export const startBoatThreadRequestAtom = Atom.make<StartBoatThreadRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("boat:start-thread-request"),
);

export function startBoatThread(request: StartBoatThreadRequest = {}): void {
  if (appAtomRegistry.get(startBoatThreadRequestAtom) !== null) return;
  appAtomRegistry.set(startBoatThreadRequestAtom, request);
}

export function clearStartBoatThreadRequest(): void {
  appAtomRegistry.set(startBoatThreadRequestAtom, null);
}

export function waitForEnvironmentConnected(
  environmentId: EnvironmentId,
  timeoutMs = 30_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const isConnected = () =>
      appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom).includes(environmentId);

    if (isConnected()) {
      resolve(true);
      return;
    }

    let settled = false;
    const finish = (connected: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(connected);
    };

    const unsubscribe = appAtomRegistry.subscribe(
      environmentSummaries.connectedEnvironmentIdsAtom,
      (ids) => {
        if (ids.includes(environmentId)) {
          finish(true);
        }
      },
    );

    const timer = setTimeout(() => finish(isConnected()), timeoutMs);
  });
}

export function waitForProjectLoaded(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  timeoutMs = 15_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const atom = environmentProjects.projectAtom({ environmentId, projectId });
    if (appAtomRegistry.get(atom) !== null) {
      resolve(true);
      return;
    }

    let settled = false;
    const finish = (loaded: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(loaded);
    };

    const unsubscribe = appAtomRegistry.subscribe(atom, (project) => {
      if (project !== null) {
        finish(true);
      }
    });

    const timer = setTimeout(() => finish(appAtomRegistry.get(atom) !== null), timeoutMs);
  });
}
