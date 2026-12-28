import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type BoatProvisionStage, DEFAULT_BOAT_SANDBOX_SIZE } from "@t3tools/contracts/boat";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef } from "react";

import { connectPairing as connectPairingAtom } from "../../connection/onboarding";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "../../lib/utils";
import {
  boatEnvironment,
  clearStartBoatThreadRequest,
  startBoatThread,
  type StartBoatThreadRequest,
  waitForEnvironmentConnected,
  waitForProjectLoaded,
} from "../../state/boat";
import { useProjects } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

type LaunchStage = BoatProvisionStage | "connecting" | "opening_thread";

export function BoatThreadLauncher({ request }: { readonly request: StartBoatThreadRequest }) {
  const gt = useGT();
  const navigate = useNavigate();
  const primaryEnvironment = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();

  const managerEnvironment =
    (request.managerEnvironmentId
      ? environments.find((env) => env.environmentId === request.managerEnvironmentId)
      : null) ??
    (primaryEnvironment?.serverConfig?.environment.capabilities.boatSandboxes === true
      ? primaryEnvironment
      : null) ??
    environments.find(
      (env) =>
        env.connection.phase === "connected" &&
        env.serverConfig?.environment.capabilities.boatSandboxes === true,
    ) ??
    primaryEnvironment ??
    null;

  const managerEnvironmentId: EnvironmentId | null = managerEnvironment?.environmentId ?? null;

  const activeProjectRef = activeThread
    ? { environmentId: activeThread.environmentId, projectId: activeThread.projectId }
    : activeDraftThread
      ? { environmentId: activeDraftThread.environmentId, projectId: activeDraftThread.projectId }
      : defaultProjectRef;

  const activeProject = activeProjectRef
    ? (projects.find(
        (project) =>
          project.environmentId === activeProjectRef.environmentId &&
          project.id === activeProjectRef.projectId,
      ) ?? null)
    : null;

  const detectedRemoteUrl =
    request.gitRemoteUrl ?? activeProject?.repositoryIdentity?.locator.remoteUrl ?? "";
  const detectedProjectName = request.projectName ?? activeProject?.title ?? "";

  const notifyMissingEnvironment = useStableCallback(() => {
    toastManager.add({
      type: "warning",
      title: gt`No connected environment`,
      description: gt`Connect an environment before starting a Boat VM.`,
    });
    clearStartBoatThreadRequest();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- surfaces a toast and clears the launch request when no connected environment can manage Boat VMs
  useEffect(() => {
    if (managerEnvironmentId !== null) return;
    notifyMissingEnvironment();
  }, [managerEnvironmentId, notifyMissingEnvironment]);

  if (managerEnvironmentId === null) {
    return null;
  }

  return (
    <BoatThreadLaunchRunner
      request={request}
      managerEnvironmentId={managerEnvironmentId}
      initialGitRemoteUrl={detectedRemoteUrl}
      initialGitBranch={request.gitBranch ?? ""}
      initialProjectName={detectedProjectName}
      onOpenSettings={() => {
        void navigate({ to: "/settings/connections", hash: "boat-vms" });
      }}
      handleNewThread={handleNewThread}
    />
  );
}

function BoatThreadLaunchRunner({
  request,
  managerEnvironmentId,
  initialGitRemoteUrl,
  initialGitBranch,
  initialProjectName,
  onOpenSettings,
  handleNewThread,
}: {
  readonly request: StartBoatThreadRequest;
  readonly managerEnvironmentId: EnvironmentId;
  readonly initialGitRemoteUrl: string;
  readonly initialGitBranch: string;
  readonly initialProjectName: string;
  readonly onOpenSettings: () => void;
  readonly handleNewThread: ReturnType<typeof useHandleNewThread>["handleNewThread"];
}) {
  const gt = useGT();
  const messages = useMessages();
  const boatSettings = useEnvironmentSettings(managerEnvironmentId, (settings) => settings.boat);
  const boatStatus = useEnvironmentQuery(
    boatEnvironment.statusQuery({ environmentId: managerEnvironmentId, input: {} }),
    messages,
  );
  const provisionBoat = useAtomCommand(boatEnvironment.provision, { reportFailure: false });
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  const startedRef = useRef(false);

  const hasSavedKey =
    isSecretReference(boatSettings.apiKey) || boatSettings.apiKey.trim().length > 0;
  const configurationKnown = hasSavedKey || boatStatus.data !== null || !boatStatus.isPending;
  const isConfigured = hasSavedKey || boatStatus.data?.configured === true;

  const gitRemoteUrl = initialGitRemoteUrl.trim();
  const gitBranch = initialGitBranch.trim();
  const projectName = initialProjectName.trim();
  const shouldClone = gitRemoteUrl.length > 0;
  const configuredSize = boatSettings.defaultSize ?? DEFAULT_BOAT_SANDBOX_SIZE;
  const configuredTtl = boatSettings.defaultTtlSeconds;
  const configuredSnapshot = boatSettings.defaultSnapshot.trim();

  const stageLabel = (stage: LaunchStage) => {
    switch (stage) {
      case "creating_vm":
        return gt`Creating Boat VM…`;
      case "waiting_for_vm":
        return gt`Waiting for VM to boot…`;
      case "cloning_repo":
        return gt`Cloning repository…`;
      case "booting_host":
        return gt`Booting T3 Code host…`;
      case "pairing":
        return gt`Creating pairing credential…`;
      case "connecting":
        return gt`Connecting remote environment…`;
      case "opening_thread":
        return gt`Opening thread…`;
    }
  };

  const runLaunch = async () => {
    if (!isConfigured) {
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Boat API key not configured`,
          description: gt`Configure a Boat API key in Settings → Environments (or set BOAT_API_KEY on the server).`,
          actionProps: {
            children: gt`Boat settings`,
            onClick: () => {
              toastManager.close(toastId);
              onOpenSettings();
            },
          },
        }),
      );
      clearStartBoatThreadRequest();
      return;
    }

    let currentSandboxId: string | null = null;
    const toastId = toastManager.add({
      type: "loading",
      timeout: 0,
      title: gt`Starting Boat VM`,
      description: stageLabel("creating_vm"),
    });

    const updateProgress = (stage: LaunchStage, sandboxId?: string) => {
      if (sandboxId) currentSandboxId = sandboxId;
      toastManager.update(toastId, {
        type: "loading",
        timeout: 0,
        title: currentSandboxId
          ? gt`Starting Boat VM (${{ sandboxId: currentSandboxId }})`
          : gt`Starting Boat VM`,
        description: stageLabel(stage),
      });
    };

    const failToast = (description: string) => {
      toastManager.update(
        toastId,
        stackedThreadToast({
          type: "error",
          timeout: 10_000,
          title: gt`Could not start Boat VM`,
          description,
          actionProps: {
            children: gt`Retry`,
            onClick: () => {
              toastManager.close(toastId);
              startBoatThread(request);
            },
          },
          data: {
            secondaryActionProps: {
              children: gt`Boat settings`,
              onClick: () => {
                toastManager.close(toastId);
                onOpenSettings();
              },
            },
          },
        }),
      );
      clearStartBoatThreadRequest();
    };

    const idempotencyKey = randomUUID();
    const vmName = projectName.length > 0 ? `boat-${projectName}` : undefined;
    const provisionResult = await provisionBoat({
      environmentId: managerEnvironmentId,
      input: {
        idempotencyKey,
        size: configuredSize,
        ttlSeconds: configuredTtl,
        ...(vmName ? { name: vmName } : {}),
        ...(configuredSnapshot.length > 0 ? { snapshot: configuredSnapshot } : {}),
        ...(shouldClone ? { gitRemoteUrl } : {}),
        ...(shouldClone && gitBranch.length > 0 ? { gitBranch } : {}),
        ...(projectName.length > 0 ? { projectName } : {}),
      },
      onProgress: (event) => {
        if (event._tag === "Progress") {
          updateProgress(event.stage, event.sandboxId);
        } else {
          currentSandboxId = event.sandboxId;
        }
      },
    });

    if (provisionResult._tag === "Failure") {
      if (isAtomCommandInterrupted(provisionResult)) {
        toastManager.close(toastId);
        clearStartBoatThreadRequest();
        return;
      }
      const failure = squashAtomCommandFailure(provisionResult);
      failToast(
        failure instanceof Error
          ? (thrownErrorMessage(failure, messages) ?? failure.message)
          : gt`Failed to provision Boat VM.`,
      );
      return;
    }

    const ready = provisionResult.value;
    updateProgress("connecting", ready.sandboxId);

    const pairResult = await connectPairing({
      host: ready.hostUrl,
      pairingCode: ready.pairingCode,
      boatSandbox: {
        sandboxId: ready.sandboxId,
        managerEnvironmentId,
        name: ready.sandboxName,
        size: ready.size,
      },
    });

    if (pairResult._tag === "Failure") {
      if (isAtomCommandInterrupted(pairResult)) {
        toastManager.close(toastId);
        clearStartBoatThreadRequest();
        return;
      }
      const failure = squashAtomCommandFailure(pairResult);
      failToast(
        failure instanceof Error
          ? (thrownErrorMessage(failure, messages) ?? failure.message)
          : gt`Boat VM booted, but T3 Code could not pair with it.`,
      );
      return;
    }

    const boatEnvironmentId = pairResult.value;
    const connected = await waitForEnvironmentConnected(boatEnvironmentId, 30_000);
    if (!connected) {
      failToast(
        gt`Boat VM (${{ sandboxId: ready.sandboxId }}) was added, but did not finish connecting in time. You can retry or manage it in Settings → Environments.`,
      );
      return;
    }

    updateProgress("opening_thread", ready.sandboxId);
    const projectId = ProjectId.make(randomUUID());
    const createProjectResult = await createProject({
      environmentId: boatEnvironmentId,
      input: {
        projectId,
        title: ready.projectName,
        workspaceRoot: ready.workspaceRoot,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
      },
    });

    if (createProjectResult._tag === "Failure") {
      if (isAtomCommandInterrupted(createProjectResult)) {
        toastManager.close(toastId);
        clearStartBoatThreadRequest();
        return;
      }
      const failure = squashAtomCommandFailure(createProjectResult);
      failToast(
        failure instanceof Error
          ? (thrownErrorMessage(failure, messages) ?? failure.message)
          : gt`Connected to the Boat VM, but could not open its workspace project.`,
      );
      return;
    }

    await waitForProjectLoaded(boatEnvironmentId, projectId, 15_000);
    await handleNewThread(scopeProjectRef(boatEnvironmentId, projectId));
    clearStartBoatThreadRequest();

    if (ready.cloneWarning) {
      toastManager.update(
        toastId,
        stackedThreadToast({
          type: "warning",
          timeout: 8_000,
          title: gt`Boat VM ready (repository not cloned)`,
          description: ready.cloneWarning,
        }),
      );
    } else {
      toastManager.update(toastId, {
        type: "success",
        timeout: 5_000,
        title: gt`Boat VM ready`,
        description: gt`Started thread on ${{ name: ready.sandboxName }} (${{ sandboxId: ready.sandboxId }}).`,
      });
    }
  };

  const stableRunLaunch = useStableCallback(runLaunch);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs Boat VM provisioning in the background with toast progress once API key availability is known
  useEffect(() => {
    if (!configurationKnown || startedRef.current) return;
    startedRef.current = true;
    void stableRunLaunch();
  }, [configurationKnown, stableRunLaunch]);

  return null;
}
