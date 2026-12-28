import {
  BoatSandboxEventSummary,
  BoatSandboxSize,
  BoatSandboxSummary,
  BoatSandboxTtlSeconds,
} from "@t3tools/contracts/boat";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BoatService from "../../../boat/BoatService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const BoatAgentProvider = Schema.Literals([
  "claude-code",
  "codex",
  "opencode",
  "antigravity",
  "pi",
  "kimi-code",
]);

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BoatService.BoatService,
  ],
};

const BoatVmSpawnTool = Tool.make("boat_vm_spawn", {
  ...shared,
  description:
    "Spawn a fresh boat.dev Linux VM tagged with this thread as parent. Optionally clone a Git repo/branch, start from a saved snapshot, and launch an agent prompt inside the VM.",
  parameters: Schema.Struct({
    role: Schema.optionalKey(
      Schema.String.annotate({ description: "Short role label (e.g. 'Backend API')." }),
    ),
    name: Schema.optionalKey(Schema.String),
    size: Schema.optionalKey(BoatSandboxSize),
    ttlSeconds: Schema.optionalKey(BoatSandboxTtlSeconds),
    snapshot: Schema.optionalKey(Schema.String),
    gitRemoteUrl: Schema.optionalKey(Schema.String),
    gitBranch: Schema.optionalKey(Schema.String),
    prompt: Schema.optionalKey(
      Schema.String.annotate({ description: "Optional initial task for an agent inside this VM." }),
    ),
    provider: Schema.optionalKey(BoatAgentProvider),
    model: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    sandboxId: Schema.String,
    name: Schema.String,
    state: Schema.String,
    size: BoatSandboxSize,
    workspaceRoot: Schema.String,
    repoCloned: Schema.Boolean,
    cloneWarning: Schema.optionalKey(Schema.String),
    promptId: Schema.optionalKey(Schema.String),
    provider: Schema.optionalKey(Schema.String),
  }),
}).annotate(Tool.Destructive, false);

const BoatVmListTool = Tool.make("boat_vm_list", {
  ...shared,
  description:
    "List boat.dev VMs with state, role, auto-stop time, and cost. Pass onlyMine=true for sub-VMs spawned by this thread.",
  parameters: Schema.Struct({
    onlyMine: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    sandboxes: Schema.Array(BoatSandboxSummary),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const BoatVmPromptTool = Tool.make("boat_vm_prompt", {
  ...shared,
  description: "Start or continue a coding agent prompt inside a running boat.dev VM.",
  parameters: Schema.Struct({
    sandboxId: Schema.String,
    prompt: Schema.String,
    provider: Schema.optionalKey(BoatAgentProvider),
    model: Schema.optionalKey(Schema.String),
    conversationId: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    sandboxId: Schema.String,
    promptId: Schema.String,
    status: Schema.String,
    provider: Schema.String,
    model: Schema.optionalKey(Schema.NullOr(Schema.String)),
    conversationId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
}).annotate(Tool.Destructive, false);

const BoatVmExecTool = Tool.make("boat_vm_exec", {
  ...shared,
  description:
    "Run a shell command inside a running boat.dev VM and return exit code, stdout, and stderr.",
  parameters: Schema.Struct({
    sandboxId: Schema.String,
    command: Schema.String,
    cwd: Schema.optionalKey(Schema.String),
    timeoutSeconds: Schema.optionalKey(Schema.Int),
  }),
  success: Schema.Struct({
    success: Schema.Boolean,
    exitCode: Schema.NullOr(Schema.Number),
    stdout: Schema.String,
    stderr: Schema.String,
    timedOut: Schema.Boolean,
  }),
}).annotate(Tool.Destructive, false);

const BoatVmStatusTool = Tool.make("boat_vm_status", {
  ...shared,
  description:
    "Inspect a boat.dev VM's state, optional promptId run status, live host log tail, and recent events (works when stopped).",
  parameters: Schema.Struct({
    sandboxId: Schema.String,
    promptId: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    sandboxId: Schema.String,
    state: Schema.String,
    promptStatus: Schema.optionalKey(Schema.String),
    promptDone: Schema.optionalKey(Schema.Boolean),
    hostLogTail: Schema.optionalKey(Schema.String),
    events: Schema.Array(BoatSandboxEventSummary),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const BoatVmLifecycleTool = Tool.make("boat_vm_lifecycle", {
  ...shared,
  description:
    "Stop (snapshot & stop billing), resume, save a named snapshot (requires snapshotName), or permanently delete a boat.dev VM.",
  parameters: Schema.Struct({
    sandboxId: Schema.String,
    action: Schema.Literals(["stop", "resume", "snapshot", "delete"]),
    snapshotName: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    sandboxId: Schema.String,
    action: Schema.Literals(["stop", "resume", "snapshot", "delete"]),
    status: Schema.String,
  }),
}).annotate(Tool.Destructive, true);

export const BoatToolkit = Toolkit.make(
  BoatVmSpawnTool,
  BoatVmListTool,
  BoatVmPromptTool,
  BoatVmExecTool,
  BoatVmStatusTool,
  BoatVmLifecycleTool,
);
