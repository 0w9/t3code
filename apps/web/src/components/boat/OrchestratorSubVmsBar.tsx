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
import { type BoatSandboxSummary, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  MessageSquareIcon,
  PlayIcon,
  SailboatIcon,
  ScrollTextIcon,
  SquareIcon,
} from "lucide-react";
import { useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { boatEnvironment, useBoatManagerEnvironmentId } from "../../state/boat";
import { useVisibleThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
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

/**
 * Compact expandable sub-VM fleet strip shown at the top of an orchestrator thread
 * whenever that thread has spawned one or more Boat sub-VMs.
 */
export function OrchestratorSubVmsBar({ threadId }: { readonly threadId: ThreadId }) {
  const managerEnvironmentId = useBoatManagerEnvironmentId();
  if (managerEnvironmentId === null) return null;
  return (
    <OrchestratorSubVmsBarInner managerEnvironmentId={managerEnvironmentId} threadId={threadId} />
  );
}

function OrchestratorSubVmsBarInner({
  managerEnvironmentId,
  threadId,
}: {
  readonly managerEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const { environments } = useEnvironments();
  const threads = useVisibleThreadShells();
  const sandboxesQuery = useEnvironmentQuery(
    boatEnvironment.sandboxesQuery({ environmentId: managerEnvironmentId, input: {} }),
    messages,
  );
  const stopBoatSandbox = useAtomCommand(boatEnvironment.stopSandbox, { reportFailure: false });
  const resumeBoatSandbox = useAtomCommand(boatEnvironment.resumeSandbox, { reportFailure: false });
  const retryNow = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });

  const [expanded, setExpanded] = useState(true);
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  const subVms = (sandboxesQuery.data?.sandboxes ?? []).filter(
    (sandbox) => sandbox.parentThreadId === threadId,
  );
  if (subVms.length === 0) return null;

  const runningCount = subVms.filter(
    (sandbox) => classifyBoatSandboxState(sandbox.state) === "running",
  ).length;
  const totalCostDollars = subVms.reduce((sum, vm) => sum + (vm.costDollars ?? 0), 0);
  const totalCostLabel = formatBoatCost(totalCostDollars);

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
    <div className="shrink-0 border-b border-border bg-muted/25 px-4 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground hover:opacity-80"
        >
          {expanded ? (
            <ChevronDownIcon className="size-3.5 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-3.5 text-muted-foreground" />
          )}
          <SailboatIcon className="size-3.5 text-muted-foreground" />
          <span>
            <T>Sub-VMs</T>
          </span>
          <Badge variant={runningCount > 0 ? "success" : "secondary"} size="sm">
            <T>
              <Var>{runningCount}</Var>/<Var>{subVms.length}</Var> running
            </T>
          </Badge>
          {totalCostLabel ? (
            <span className="font-mono text-2xs text-muted-foreground">{totalCostLabel}</span>
          ) : null}
        </button>

        <Button
          size="xs"
          variant="ghost"
          onClick={() => void navigate({ to: "/boat", search: { parent: threadId } })}
        >
          <ScrollTextIcon className="size-3.5" />
          <T>Open fleet & logs</T>
        </Button>
      </div>

      {expanded ? (
        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {subVms.map((sandbox) => {
            const phase = classifyBoatSandboxState(sandbox.state);
            const remaining =
              phase === "running" ? formatBoatAutoStopCountdown(sandbox.archiveAfter, nowMs) : null;
            const cost = formatBoatCost(sandbox.costDollars);
            const pairedEnvId = environmentBySandboxId.get(sandbox.id);
            const vmThreads = pairedEnvId
              ? threads.filter((thread) => thread.environmentId === pairedEnvId)
              : [];

            return (
              <div
                key={sandbox.id}
                className="space-y-1.5 rounded-lg border border-border/70 bg-card/60 p-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className={cn("size-2 shrink-0 rounded-full", phaseDotClass(phase))} />
                      <span className="truncate text-xs font-medium text-foreground">
                        {sandbox.role || sandbox.name || sandbox.id}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-3xs text-muted-foreground">
                      {sandbox.id}
                      {remaining ? ` · ${remaining}` : ` · ${sandbox.state}`}
                      {cost ? ` · ${cost}` : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`View VM logs`}
                      onClick={() =>
                        void navigate({
                          to: "/boat",
                          search: { sandbox: sandbox.id, parent: threadId },
                        })
                      }
                    >
                      <ScrollTextIcon className="size-3" />
                    </Button>
                    {phase === "stopped" ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        disabled={pendingKey !== null}
                        aria-label={gt`Resume Boat VM`}
                        onClick={() => void runAction(sandbox, "resume")}
                      >
                        <PlayIcon className="size-3" />
                      </Button>
                    ) : (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        disabled={pendingKey !== null}
                        aria-label={gt`Stop Boat VM`}
                        onClick={() => void runAction(sandbox, "stop")}
                      >
                        <SquareIcon className="size-3" />
                      </Button>
                    )}
                  </div>
                </div>

                {sandbox.agentLabel ? (
                  <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                    <BotIcon className="size-3 shrink-0" />
                    <span className="truncate">{sandbox.agentLabel}</span>
                  </div>
                ) : null}

                {vmThreads.length > 0 ? (
                  <div className="space-y-0.5 border-t border-border/50 pt-1.5">
                    {vmThreads.slice(0, 2).map((thread) => (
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
                        className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <MessageSquareIcon className="size-3 shrink-0" />
                        <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
