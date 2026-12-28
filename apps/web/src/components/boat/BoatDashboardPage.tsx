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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatSandboxSummary } from "@t3tools/contracts/boat";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  BotIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SettingsIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "../../connection/catalog";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { boatEnvironment, startBoatThread, useBoatManagerEnvironmentId } from "../../state/boat";
import { useVisibleThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { BoatIcon } from "./BoatIcon";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

export interface BoatDashboardSearch {
  readonly sandbox?: string | undefined;
  readonly parent?: string | undefined;
}

function phaseBadgeVariant(
  phase: BoatSandboxLifecyclePhase,
): "success" | "warning" | "error" | "secondary" | "outline" {
  switch (phase) {
    case "running":
      return "success";
    case "starting":
    case "stopping":
      return "warning";
    case "error":
      return "error";
    case "stopped":
      return "secondary";
    case "unknown":
      return "outline";
  }
}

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

function formatEventTime(timestamp: number | null): string {
  if (timestamp === null) return "";
  const ms = timestamp > 1e12 ? timestamp : timestamp * 1_000;
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function BoatDashboardPage() {
  const gt = useGT();
  const messages = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/boat" });
  const managerEnvironmentId = useBoatManagerEnvironmentId();
  const { environments } = useEnvironments();
  const threads = useVisibleThreadShells();

  const sandboxesQuery = useEnvironmentQuery(
    managerEnvironmentId
      ? boatEnvironment.sandboxesQuery({ environmentId: managerEnvironmentId, input: {} })
      : null,
    messages,
  );
  const stopBoatSandbox = useAtomCommand(boatEnvironment.stopSandbox, { reportFailure: false });
  const resumeBoatSandbox = useAtomCommand(boatEnvironment.resumeSandbox, { reportFailure: false });
  const deleteBoatSandbox = useAtomCommand(boatEnvironment.deleteSandbox, { reportFailure: false });
  const removeCatalogEnvironment = useAtomCommand(environmentCatalog.remove, {
    reportFailure: false,
  });
  const retryNow = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });

  const [pendingActionKey, setPendingActionKey] = useState<string | null>(null);

  const allSandboxes = sandboxesQuery.data?.sandboxes ?? [];
  const sandboxes = search.parent
    ? allSandboxes.filter((s) => s.parentThreadId === search.parent)
    : allSandboxes;
  const selectedSandboxId =
    (search.sandbox && sandboxes.some((s) => s.id === search.sandbox) ? search.sandbox : null) ??
    sandboxes[0]?.id ??
    search.sandbox ??
    null;
  const selectedSandbox = sandboxes.find((s) => s.id === selectedSandboxId) ?? null;

  const environmentBySandboxId = new Map<string, EnvironmentId>();
  for (const env of environments) {
    const binding = boatSandboxOfEntry(env.entry);
    if (binding) {
      environmentBySandboxId.set(binding.sandboxId, env.environmentId);
    }
  }

  const runningCount = sandboxes.filter(
    (sandbox) => classifyBoatSandboxState(sandbox.state) === "running",
  ).length;

  const selectSandbox = (sandboxId: string) => {
    void navigate({
      to: "/boat",
      search: { sandbox: sandboxId, ...(search.parent ? { parent: search.parent } : {}) },
      replace: true,
    });
  };

  const runSandboxAction = async (
    sandbox: BoatSandboxSummary,
    action: "stop" | "resume" | "delete",
  ) => {
    if (!managerEnvironmentId || pendingActionKey !== null) return;
    if (action === "delete") {
      const confirmed = await requestConfirmDialog(
        gt`Permanently delete Boat VM ${{ name: sandbox.name }} (${{ sandboxId: sandbox.id }})? Any unpushed code on its disk will be lost.`,
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }

    const key = `${action}:${sandbox.id}`;
    setPendingActionKey(key);
    const input = { environmentId: managerEnvironmentId, input: { sandboxId: sandbox.id } };
    const result =
      action === "stop"
        ? await stopBoatSandbox(input)
        : action === "resume"
          ? await resumeBoatSandbox(input)
          : await deleteBoatSandbox(input);

    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              action === "stop"
                ? gt`Could not stop Boat VM`
                : action === "resume"
                  ? gt`Could not resume Boat VM`
                  : gt`Could not delete Boat VM`,
            description:
              failure instanceof Error
                ? (thrownErrorMessage(failure, messages) ?? failure.message)
                : gt`Boat VM operation failed.`,
          }),
        );
      }
      setPendingActionKey(null);
      return;
    }

    const pairedEnvId = environmentBySandboxId.get(sandbox.id);
    if (action === "resume" && pairedEnvId) {
      void retryNow(pairedEnvId);
    }
    if (action === "delete" && pairedEnvId) {
      await removeCatalogEnvironment(pairedEnvId);
    }

    toastManager.add({
      type: "success",
      title:
        action === "stop"
          ? gt`Boat VM stopped`
          : action === "resume"
            ? gt`Boat VM resumed`
            : gt`Boat VM deleted`,
      description:
        action === "stop"
          ? gt`Snapshotted ${{ sandboxId: sandbox.id }} and stopped billing.`
          : action === "resume"
            ? gt`Resumed ${{ sandboxId: sandbox.id }} and restarted T3 Code host.`
            : gt`Deleted ${{ sandboxId: sandbox.id }}.`,
    });
    sandboxesQuery.refresh();
    setPendingActionKey(null);
  };

  return (
    <SidebarInset
      {...workspaceAreaProps}
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
    >
      <WorkspacePageHeader>
        <WorkspaceBreadcrumb ariaLabel={gt`Boat VMs`}>
          <WorkspaceBreadcrumbItem>
            <BoatIcon className="size-4 text-muted-foreground" />
            <WorkspaceBreadcrumbText>
              <T>Boat VMs</T>
            </WorkspaceBreadcrumbText>
            {runningCount > 0 ? (
              <Badge variant="success" size="sm">
                <T>
                  <Var>{runningCount}</Var> running
                </T>
              </Badge>
            ) : null}
            {search.parent ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void navigate({ to: "/boat", search: {}, replace: true })}
              >
                <T>Show all VMs</T>
              </Button>
            ) : null}
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={!managerEnvironmentId || sandboxesQuery.isPending}
            onClick={() => sandboxesQuery.refresh()}
          >
            <RefreshCwIcon className="size-3.5" />
            <T>Refresh</T>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void navigate({ to: "/settings/connections", hash: "boat-vms" })}
          >
            <SettingsIcon className="size-3.5" />
            <T>Boat settings</T>
          </Button>
          <Button size="xs" disabled={!managerEnvironmentId} onClick={() => startBoatThread()}>
            <PlusIcon className="size-3.5" />
            <T>New Boat VM</T>
          </Button>
        </div>
      </WorkspacePageHeader>

      {managerEnvironmentId === null ? (
        <div className="p-6">
          <Alert variant="warning">
            <AlertDescription>
              <T>Connect a T3 Code environment to view and manage Boat VMs.</T>
            </AlertDescription>
          </Alert>
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border md:grid-cols-[20rem_minmax(0,1fr)] md:divide-x md:divide-y-0">
          <ScrollArea className="min-h-0">
            <div className="space-y-2 p-3">
              {sandboxesQuery.error ? (
                <Alert variant="error">
                  <AlertDescription>{sandboxesQuery.error}</AlertDescription>
                </Alert>
              ) : null}

              {sandboxesQuery.isPending && sandboxes.length === 0 ? (
                <div className="flex items-center gap-2 px-2 py-6 text-xs text-muted-foreground">
                  <Spinner size="xs" />
                  <T>Loading Boat VMs…</T>
                </div>
              ) : sandboxes.length === 0 ? (
                <div className="space-y-2 rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
                  <p>
                    <T>No Boat VMs found on this account yet.</T>
                  </p>
                  <Button size="xs" variant="outline" onClick={() => startBoatThread()}>
                    <BoatIcon className="size-3.5" />
                    <T>Start thread on Boat VM</T>
                  </Button>
                </div>
              ) : (
                sandboxes.map((sandbox) => {
                  const phase = classifyBoatSandboxState(sandbox.state);
                  const isSelected = sandbox.id === selectedSandboxId;
                  const remaining =
                    phase === "running"
                      ? formatBoatAutoStopCountdown(sandbox.archiveAfter, nowMs)
                      : null;
                  const cost = formatBoatCost(sandbox.costDollars);
                  const pairedEnvId = environmentBySandboxId.get(sandbox.id);
                  const vmThreads = pairedEnvId
                    ? threads.filter((t) => t.environmentId === pairedEnvId)
                    : [];

                  return (
                    <div
                      key={sandbox.id}
                      onClick={() => selectSandbox(sandbox.id)}
                      className={cn(
                        "cursor-pointer space-y-2 rounded-lg border p-3 transition-colors",
                        isSelected
                          ? "border-primary/60 bg-accent/50"
                          : "border-border/70 bg-card/40 hover:bg-accent/30",
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={cn("size-2 shrink-0 rounded-full", phaseDotClass(phase))}
                            />
                            <span className="truncate text-xs font-medium text-foreground">
                              {sandbox.role
                                ? `${sandbox.role} · ${sandbox.name || sandbox.id}`
                                : sandbox.name || sandbox.id}
                            </span>
                          </div>
                          <div className="mt-0.5 font-mono text-2xs text-muted-foreground">
                            {sandbox.id}
                            {sandbox.size ? ` · ${sandbox.size}` : ""}
                            {cost ? ` · ${cost}` : ""}
                          </div>
                          {sandbox.agentLabel ? (
                            <div className="mt-1 flex items-center gap-1 text-2xs text-muted-foreground">
                              <BotIcon className="size-3 shrink-0" />
                              <span className="truncate">{sandbox.agentLabel}</span>
                            </div>
                          ) : null}
                        </div>
                        <Badge variant={phaseBadgeVariant(phase)} size="sm">
                          {remaining ? `${sandbox.state} · ${remaining}` : sandbox.state}
                        </Badge>
                      </div>

                      {vmThreads.length > 0 ? (
                        <div className="space-y-1 border-t border-border/50 pt-2">
                          {vmThreads.slice(0, 3).map((thread) => (
                            <button
                              key={thread.id}
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                void navigate({
                                  to: "/$environmentId/$threadId",
                                  params: buildThreadRouteParams({
                                    environmentId: thread.environmentId,
                                    threadId: thread.id,
                                  }),
                                });
                              }}
                              className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              <MessageSquareIcon className="size-3 shrink-0" />
                              <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                              {phase === "stopped" ? (
                                <span className="shrink-0 text-3xs opacity-70">
                                  <T>read-only</T>
                                </span>
                              ) : null}
                            </button>
                          ))}
                        </div>
                      ) : null}

                      <div
                        className="flex items-center gap-1.5 pt-1"
                        onClick={(event) => event.stopPropagation()}
                      >
                        {phase === "stopped" ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={pendingActionKey !== null}
                            onClick={() => void runSandboxAction(sandbox, "resume")}
                          >
                            <PlayIcon className="size-3" />
                            {pendingActionKey === `resume:${sandbox.id}`
                              ? gt`Resuming…`
                              : gt`Resume`}
                          </Button>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={pendingActionKey !== null}
                            onClick={() => void runSandboxAction(sandbox, "stop")}
                          >
                            <SquareIcon className="size-3" />
                            {pendingActionKey === `stop:${sandbox.id}` ? gt`Stopping…` : gt`Stop`}
                          </Button>
                        )}
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={pendingActionKey !== null}
                          onClick={() => void runSandboxAction(sandbox, "delete")}
                        >
                          <Trash2Icon className="size-3 text-destructive" />
                        </Button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </ScrollArea>

          <div className="flex min-h-0 flex-col overflow-hidden">
            {selectedSandboxId ? (
              <BoatSandboxLogsPanel
                managerEnvironmentId={managerEnvironmentId}
                sandboxId={selectedSandboxId}
                sandbox={selectedSandbox}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
                <T>Select a Boat VM to inspect its logs and event history.</T>
              </div>
            )}
          </div>
        </div>
      )}
    </SidebarInset>
  );
}

function BoatSandboxLogsPanel({
  managerEnvironmentId,
  sandboxId,
  sandbox,
}: {
  readonly managerEnvironmentId: EnvironmentId;
  readonly sandboxId: string;
  readonly sandbox: BoatSandboxSummary | null;
}) {
  const messages = useMessages();
  const logsQuery = useEnvironmentQuery(
    boatEnvironment.sandboxLogsQuery({
      environmentId: managerEnvironmentId,
      input: { sandboxId },
    }),
    messages,
  );

  const state = logsQuery.data?.state ?? sandbox?.state ?? "unknown";
  const phase = classifyBoatSandboxState(state);
  const events = logsQuery.data?.events ?? [];
  const hostLogTail = logsQuery.data?.hostLogTail;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <ScrollTextIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-xs font-medium text-foreground">
            {sandbox?.name || sandboxId}
          </span>
          <span className="font-mono text-2xs text-muted-foreground">{sandboxId}</span>
          <Badge variant={phaseBadgeVariant(phase)} size="sm">
            {state}
          </Badge>
        </div>
        <Button
          size="xs"
          variant="ghost"
          disabled={logsQuery.isPending}
          onClick={() => logsQuery.refresh()}
        >
          <RefreshCwIcon className="size-3.5" />
          <T>Refresh logs</T>
        </Button>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-4 p-4">
          {logsQuery.error ? (
            <Alert variant="error">
              <AlertDescription>{logsQuery.error}</AlertDescription>
            </Alert>
          ) : null}

          {logsQuery.isPending && !logsQuery.data ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner size="xs" />
              <T>Loading VM logs and events…</T>
            </div>
          ) : null}

          {hostLogTail ? (
            <section className="space-y-1.5">
              <h3 className="text-xs font-medium text-foreground">
                <T>T3 Code host logs (live)</T>
              </h3>
              <pre className="max-h-72 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-2xs leading-relaxed text-foreground whitespace-pre-wrap break-words">
                {hostLogTail}
              </pre>
            </section>
          ) : phase === "stopped" ? (
            <div className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
              <T>
                This Boat VM is stopped (no billing). Live host stdout is unavailable while
                archived, but its Boat event timeline and cached T3 chats remain available below.
              </T>
            </div>
          ) : null}

          <section className="space-y-2">
            <h3 className="text-xs font-medium text-foreground">
              <T>Sandbox events</T>
            </h3>
            {events.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No events recorded for this sandbox yet.</T>
              </p>
            ) : (
              <div className="space-y-1.5">
                {events.map((event) => (
                  <div
                    key={event.id}
                    className="rounded-md border border-border/60 bg-card/40 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-2xs font-medium text-foreground">
                        {event.type}
                      </span>
                      {event.timestamp !== null ? (
                        <span className="font-mono text-3xs text-muted-foreground tabular-nums">
                          {formatEventTime(event.timestamp)}
                        </span>
                      ) : null}
                    </div>
                    {event.summary !== event.type ? (
                      <p className="mt-1 text-muted-foreground break-words">{event.summary}</p>
                    ) : null}
                    {event.detail ? (
                      <pre className="mt-1.5 max-h-40 overflow-auto rounded bg-muted/50 p-2 font-mono text-3xs text-muted-foreground whitespace-pre-wrap break-words">
                        {event.detail}
                      </pre>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}
