import { boatSandboxOfEntry } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  classifyBoatSandboxState,
  formatBoatAutoStopCountdown,
  formatBoatCost,
  type BoatSandboxLifecyclePhase,
} from "@t3tools/client-runtime/state/boat";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatSandboxSummary } from "@t3tools/contracts/boat";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  PlayIcon,
  ScrollTextIcon,
  SquareIcon,
} from "lucide-react";
import { useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import {
  boatEnvironment,
  useBoatManagerEnvironmentId,
  useBoatSandboxBinding,
} from "../../state/boat";
import { useVisibleThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BoatIcon } from "./BoatIcon";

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

function phaseSortOrder(phase: BoatSandboxLifecyclePhase): number {
  switch (phase) {
    case "running":
      return 0;
    case "starting":
      return 1;
    case "stopping":
      return 2;
    case "error":
      return 3;
    case "stopped":
      return 4;
    case "unknown":
      return 5;
  }
}

/**
 * Floating card stacked directly underneath ThreadDetailsCard showing only Boat VMs
 * attached to the active thread (its own Boat VM and/or any Boat sub-VMs it spawned).
 */
export function ThreadAttachedBoatVmsCard({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const managerEnvironmentId = useBoatManagerEnvironmentId();
  if (managerEnvironmentId === null) return null;
  return (
    <ThreadAttachedBoatVmsCardInner
      managerEnvironmentId={managerEnvironmentId}
      environmentId={environmentId}
      threadId={threadId}
    />
  );
}

function ThreadAttachedBoatVmsCardInner({
  managerEnvironmentId,
  environmentId,
  threadId,
}: {
  readonly managerEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const activeBinding = useBoatSandboxBinding(environmentId);
  const { environments } = useEnvironments();
  const threads = useVisibleThreadShells();
  const sandboxesQuery = useEnvironmentQuery(
    boatEnvironment.sandboxesQuery({ environmentId: managerEnvironmentId, input: {} }),
    messages,
  );
  const stopBoatSandbox = useAtomCommand(boatEnvironment.stopSandbox, { reportFailure: false });
  const resumeBoatSandbox = useAtomCommand(boatEnvironment.resumeSandbox, { reportFailure: false });
  const retryNow = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });

  const [pendingKey, setPendingKey] = useState<string | null>(null);

  const allSandboxes = sandboxesQuery.data?.sandboxes ?? [];
  const attachedById = new Map<string, BoatSandboxSummary>();
  for (const sandbox of allSandboxes) {
    const isThreadHostVm = activeBinding !== null && sandbox.id === activeBinding.sandboxId;
    const isSpawnedSubVm = sandbox.parentThreadId === threadId;
    if (isThreadHostVm || isSpawnedSubVm) {
      attachedById.set(sandbox.id, sandbox);
    }
  }

  const attachedSandboxes = [...attachedById.values()].sort((left, right) => {
    const leftIsHost = activeBinding !== null && left.id === activeBinding.sandboxId ? 0 : 1;
    const rightIsHost = activeBinding !== null && right.id === activeBinding.sandboxId ? 0 : 1;
    if (leftIsHost !== rightIsHost) return leftIsHost - rightIsHost;
    return (
      phaseSortOrder(classifyBoatSandboxState(left.state)) -
      phaseSortOrder(classifyBoatSandboxState(right.state))
    );
  });

  if (attachedSandboxes.length === 0) return null;

  const runningCount = attachedSandboxes.filter(
    (sandbox) => classifyBoatSandboxState(sandbox.state) === "running",
  ).length;
  const totalCostDollars = attachedSandboxes.reduce(
    (sum, sandbox) => sum + (sandbox.costDollars ?? 0),
    0,
  );
  const totalCostLabel = totalCostDollars > 0 ? formatBoatCost(totalCostDollars) : null;
  const hasSubVms = attachedSandboxes.some((sandbox) => sandbox.parentThreadId === threadId);

  const environmentBySandboxId = new Map<string, EnvironmentId>();
  for (const env of environments) {
    const binding = boatSandboxOfEntry(env.entry);
    if (binding) environmentBySandboxId.set(binding.sandboxId, env.environmentId);
  }

  const runAction = async (sandbox: BoatSandboxSummary, action: "stop" | "resume") => {
    if (pendingKey !== null) return;
    setPendingKey(`${action}:${sandbox.id}`);
    const input = { environmentId: managerEnvironmentId, input: { sandboxId: sandbox.id } };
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
      setPendingKey(null);
      return;
    }
    const pairedEnvId = environmentBySandboxId.get(sandbox.id);
    if (action === "resume" && pairedEnvId) {
      void retryNow(pairedEnvId);
    }
    sandboxesQuery.refresh();
    setPendingKey(null);
  };

  return (
    <div
      className="dropdown-glass isolate contain-paint flex max-h-72 min-h-0 shrink-0 flex-col overflow-hidden rounded-2xl"
      data-thread-boat-vms-card
    >
      <div className="flex items-center gap-1.5 border-b border-border/65 px-3 py-2">
        <BoatIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-2xs font-medium text-muted-foreground select-none">
          <T>Boat VMs</T>
        </span>
        {totalCostLabel ? (
          <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
            {totalCostLabel}
          </span>
        ) : null}
        {runningCount > 0 ? (
          <span className="shrink-0 rounded bg-success/12 px-1.5 py-0.5 text-3xs font-medium text-success-foreground tabular-nums">
            {gt`${plural(
              { count: runningCount },
              {
                one: part`Running ${{ count: runningCount }} VM`,
                other: part`Running ${{ count: runningCount }} VMs`,
              },
            )}`}
          </span>
        ) : (
          <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
            {attachedSandboxes.length}
          </span>
        )}
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Open Boat VMs dashboard`}
              onClick={() =>
                void navigate({
                  to: "/boat",
                  search: hasSubVms
                    ? { parent: threadId }
                    : activeBinding
                      ? { sandbox: activeBinding.sandboxId }
                      : {},
                })
              }
            />
          }
          label={gt`Open Boat VMs dashboard`}
        >
          <ExternalLinkIcon className="size-3" />
        </SharedTooltipTrigger>
      </div>

      <ScrollArea scrollFade className="min-h-0">
        <div className="divide-y divide-border/50 px-2 py-1">
          {attachedSandboxes.map((sandbox) => {
            const phase = classifyBoatSandboxState(sandbox.state);
            const remaining =
              phase === "running" ? formatBoatAutoStopCountdown(sandbox.archiveAfter, nowMs) : null;
            const cost = formatBoatCost(sandbox.costDollars);
            const pairedEnvId = environmentBySandboxId.get(sandbox.id);
            const vmThreads = pairedEnvId
              ? threads.filter((thread) => thread.environmentId === pairedEnvId)
              : [];
            const isWorking =
              pendingKey === `stop:${sandbox.id}` || pendingKey === `resume:${sandbox.id}`;

            return (
              <div key={sandbox.id} className="px-1 py-1.5">
                <div className="flex items-center gap-1.5">
                  <span className={cn("size-1.5 shrink-0 rounded-full", phaseDotClass(phase))} />
                  <button
                    type="button"
                    onClick={() =>
                      void navigate({
                        to: "/boat",
                        search: hasSubVms
                          ? { sandbox: sandbox.id, parent: threadId }
                          : { sandbox: sandbox.id },
                      })
                    }
                    className="min-w-0 flex-1 truncate text-left text-2xs font-medium text-foreground hover:underline"
                  >
                    {sandbox.role
                      ? `${sandbox.role} · ${sandbox.name}`
                      : sandbox.name || sandbox.id}
                  </button>
                  <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                    {remaining ?? (phase === "stopped" ? gt`off` : sandbox.state)}
                  </span>
                  <SharedTooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={gt`View logs for ${{ name: sandbox.name || sandbox.id }}`}
                        onClick={() =>
                          void navigate({
                            to: "/boat",
                            search: hasSubVms
                              ? { sandbox: sandbox.id, parent: threadId }
                              : { sandbox: sandbox.id },
                          })
                        }
                      />
                    }
                    label={gt`View VM logs`}
                  >
                    <ScrollTextIcon className="size-3" />
                  </SharedTooltipTrigger>
                  {phase === "stopped" ? (
                    <SharedTooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={isWorking || pendingKey !== null}
                          aria-label={gt`Resume Boat VM`}
                          onClick={() => void runAction(sandbox, "resume")}
                        />
                      }
                      label={gt`Resume VM`}
                    >
                      <PlayIcon className="size-3" />
                    </SharedTooltipTrigger>
                  ) : (
                    <SharedTooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={isWorking || pendingKey !== null}
                          aria-label={gt`Stop Boat VM`}
                          onClick={() => void runAction(sandbox, "stop")}
                        />
                      }
                      label={gt`Stop VM (stop billing)`}
                    >
                      <SquareIcon className="size-3" />
                    </SharedTooltipTrigger>
                  )}
                </div>

                {cost || sandbox.agentLabel || vmThreads.length > 0 ? (
                  <div className="mt-1 space-y-0.5 border-l border-border/60 pl-2">
                    {sandbox.agentLabel ? (
                      <button
                        type="button"
                        onClick={() =>
                          void navigate({
                            to: "/boat",
                            search: hasSubVms
                              ? { sandbox: sandbox.id, parent: threadId }
                              : { sandbox: sandbox.id },
                          })
                        }
                        className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-3xs text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                      >
                        <BotIcon className="size-2.5 shrink-0" />
                        <span className="truncate">{sandbox.agentLabel}</span>
                        {cost ? <span className="ml-auto shrink-0 font-mono">{cost}</span> : null}
                      </button>
                    ) : cost ? (
                      <div className="px-1 font-mono text-3xs text-muted-foreground">{cost}</div>
                    ) : null}

                    {vmThreads.slice(0, 4).map((thread) => {
                      const agentRunning = thread.latestRun?.status === "running";
                      const isCurrentThread =
                        thread.environmentId === environmentId && thread.id === threadId;
                      return (
                        <button
                          key={thread.id}
                          type="button"
                          onClick={() =>
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: buildThreadRouteParams({
                                environmentId: thread.environmentId,
                                threadId: thread.id,
                              }),
                            })
                          }
                          className={cn(
                            "flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-3xs hover:bg-accent/50 hover:text-foreground",
                            isCurrentThread
                              ? "font-medium text-foreground"
                              : "text-muted-foreground",
                          )}
                        >
                          <MessageSquareIcon className="size-2.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                          {agentRunning ? (
                            <span className="shrink-0 text-warning-foreground">
                              <T>active</T>
                            </span>
                          ) : (
                            <span className="shrink-0 truncate opacity-70">
                              {thread.modelSelection.model}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </ScrollArea>
    </div>
  );
}
