import { type BoatSandboxBinding } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  classifyBoatSandboxState,
  formatBoatAutoStopCountdown,
  type BoatSandboxLifecyclePhase,
} from "@t3tools/client-runtime/state/boat";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatSandboxSummary } from "@t3tools/contracts/boat";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PlayIcon, ScrollTextIcon, SquareIcon } from "lucide-react";
import { useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import {
  boatEnvironment,
  useBoatManagerEnvironmentId,
  useBoatSandboxBinding,
} from "../../state/boat";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BoatIcon } from "./BoatIcon";
import { stackedThreadToast, toastManager } from "../ui/toast";

function phaseDotClass(phase: BoatSandboxLifecyclePhase): string {
  switch (phase) {
    case "running":
      return "bg-success";
    case "starting":
    case "stopping":
      return "bg-warning";
    case "error":
      return "bg-destructive";
    case "stopped":
    case "unknown":
      return "bg-muted-foreground/50";
  }
}

function useLiveBoatSandbox(binding: BoatSandboxBinding): {
  readonly managerEnvironmentId: EnvironmentId | null;
  readonly sandbox: BoatSandboxSummary | null;
  readonly phase: BoatSandboxLifecyclePhase;
  readonly refresh: () => void;
} {
  const messages = useMessages();
  const fallbackManagerId = useBoatManagerEnvironmentId();
  const managerEnvironmentId = binding.managerEnvironmentId ?? fallbackManagerId;
  const query = useEnvironmentQuery(
    managerEnvironmentId
      ? boatEnvironment.sandboxesQuery({ environmentId: managerEnvironmentId, input: {} })
      : null,
    messages,
  );
  const sandbox =
    query.data?.sandboxes.find((candidate) => candidate.id === binding.sandboxId) ?? null;
  const phase = classifyBoatSandboxState(sandbox?.state);
  return {
    managerEnvironmentId,
    sandbox,
    phase,
    refresh: query.refresh,
  };
}

/**
 * Compact non-interactive VM status indicator shown beside Boat-backed threads in the sidebar.
 * Returns null immediately for non-Boat threads without subscribing to any Boat query.
 */
export function SidebarBoatVmBadge({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const binding = useBoatSandboxBinding(environmentId);
  if (binding === null) return null;
  return <SidebarBoatVmBadgeInner binding={binding} />;
}

function SidebarBoatVmBadgeInner({ binding }: { readonly binding: BoatSandboxBinding }) {
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const { sandbox, phase } = useLiveBoatSandbox(binding);
  const remaining =
    phase === "running" ? formatBoatAutoStopCountdown(sandbox?.archiveAfter ?? null, nowMs) : null;

  const tooltipLabel = (() => {
    switch (phase) {
      case "running":
        return remaining
          ? gt`Boat VM running (${{ remaining }} until auto-stop)`
          : gt`Boat VM running`;
      case "starting":
        return gt`Boat VM starting…`;
      case "stopping":
        return gt`Boat VM stopping…`;
      case "stopped":
        return gt`Boat VM stopped (no billing, chat is read-only)`;
      case "error":
        return gt`Boat VM error`;
      case "unknown":
        return gt`Boat VM (${{ sandboxId: binding.sandboxId }})`;
    }
  })();

  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={tooltipLabel}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-3xs leading-none font-medium tabular-nums",
            phase === "running"
              ? "bg-success/12 text-success-foreground"
              : phase === "starting" || phase === "stopping"
                ? "bg-warning/12 text-warning-foreground"
                : phase === "error"
                  ? "bg-destructive/12 text-destructive"
                  : "bg-muted text-muted-foreground",
          )}
        />
      }
      side="top"
      label={tooltipLabel}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", phaseDotClass(phase))} />
      <BoatIcon aria-hidden className="size-2.5 shrink-0" />
      {remaining ? <span>{remaining}</span> : phase === "stopped" ? <span>{gt`off`}</span> : null}
    </SharedTooltipTrigger>
  );
}

/**
 * Compact Boat VM status pill + dropdown menu rendered in the thread header for Boat-backed threads.
 */
export function ChatHeaderBoatVmControl({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const binding = useBoatSandboxBinding(environmentId);
  if (binding === null) return null;
  return <ChatHeaderBoatVmControlInner environmentId={environmentId} binding={binding} />;
}

function ChatHeaderBoatVmControlInner({
  environmentId,
  binding,
}: {
  readonly environmentId: EnvironmentId;
  readonly binding: BoatSandboxBinding;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const { managerEnvironmentId, sandbox, phase, refresh } = useLiveBoatSandbox(binding);
  const stopBoatSandbox = useAtomCommand(boatEnvironment.stopSandbox, { reportFailure: false });
  const resumeBoatSandbox = useAtomCommand(boatEnvironment.resumeSandbox, { reportFailure: false });
  const retryNow = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const [pendingAction, setPendingAction] = useState<"stop" | "resume" | null>(null);

  const remaining =
    phase === "running" ? formatBoatAutoStopCountdown(sandbox?.archiveAfter ?? null, nowMs) : null;

  const statusText = (() => {
    if (pendingAction === "stop") return gt`Stopping VM…`;
    if (pendingAction === "resume") return gt`Resuming VM…`;
    switch (phase) {
      case "running":
        return remaining ? gt`VM · ${{ remaining }}` : gt`VM running`;
      case "starting":
        return gt`VM starting…`;
      case "stopping":
        return gt`VM stopping…`;
      case "stopped":
        return gt`VM stopped`;
      case "error":
        return gt`VM error`;
      case "unknown":
        return gt`Boat VM`;
    }
  })();

  const runAction = async (action: "stop" | "resume") => {
    if (!managerEnvironmentId || pendingAction !== null) return;
    setPendingAction(action);
    const input = { environmentId: managerEnvironmentId, input: { sandboxId: binding.sandboxId } };
    const result =
      action === "stop" ? await stopBoatSandbox(input) : await resumeBoatSandbox(input);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: action === "stop" ? gt`Could not stop Boat VM` : gt`Could not resume Boat VM`,
            description:
              failure instanceof Error
                ? (thrownErrorMessage(failure, messages) ?? failure.message)
                : gt`Boat VM operation failed.`,
          }),
        );
      }
      setPendingAction(null);
      return;
    }

    if (action === "resume") {
      void retryNow(environmentId);
      toastManager.add({
        type: "success",
        title: gt`Boat VM resumed`,
        description: gt`Reconnecting to ${{ sandboxId: binding.sandboxId }}.`,
      });
    } else {
      toastManager.add({
        type: "success",
        title: gt`Boat VM stopped`,
        description: gt`Snapshotted ${{ sandboxId: binding.sandboxId }} and stopped billing. Chat remains readable.`,
      });
    }
    refresh();
    setPendingAction(null);
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={pendingAction !== null}
            aria-label={gt`Boat VM controls for ${{ sandboxId: binding.sandboxId }}`}
          />
        }
      >
        <span className="inline-flex items-center gap-1.5 text-xs tabular-nums">
          <span className={cn("size-1.5 shrink-0 rounded-full", phaseDotClass(phase))} />
          <BoatIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{statusText}</span>
          <ChevronDownIcon className="size-3 text-muted-foreground" />
        </span>
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem
          onClick={() => {
            void navigate({ to: "/boat", search: { sandbox: binding.sandboxId } });
          }}
        >
          <ScrollTextIcon />
          <T>View VM logs & dashboard</T>
        </MenuItem>
        {managerEnvironmentId ? (
          <>
            <MenuSeparator />
            {phase === "stopped" ? (
              <MenuItem disabled={pendingAction !== null} onClick={() => void runAction("resume")}>
                <PlayIcon />
                <T>Resume Boat VM</T>
              </MenuItem>
            ) : (
              <MenuItem disabled={pendingAction !== null} onClick={() => void runAction("stop")}>
                <SquareIcon />
                <T>Stop Boat VM</T>
              </MenuItem>
            )}
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
