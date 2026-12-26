import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const BOAT_SANDBOX_SIZES = ["small", "default", "large", "xlarge"] as const;
export const BoatSandboxSize = Schema.Literals(BOAT_SANDBOX_SIZES);
export type BoatSandboxSize = typeof BoatSandboxSize.Type;
export const DEFAULT_BOAT_SANDBOX_SIZE: BoatSandboxSize = "default";
export const DEFAULT_BOAT_SANDBOX_TTL_SECONDS = 3_600;

export const BoatSandboxTtlSeconds = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 2_592_000 })),
);
export type BoatSandboxTtlSeconds = typeof BoatSandboxTtlSeconds.Type;

export const BoatSettings = Schema.Struct({
  apiKey: SettingsSecretValue.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  defaultSize: BoatSandboxSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BOAT_SANDBOX_SIZE)),
  ),
  defaultTtlSeconds: BoatSandboxTtlSeconds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BOAT_SANDBOX_TTL_SECONDS)),
  ),
  defaultSnapshot: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type BoatSettings = typeof BoatSettings.Type;

export const DEFAULT_BOAT_SETTINGS: BoatSettings = Schema.decodeSync(BoatSettings)({});

export const BoatStatusResult = Schema.Struct({
  configured: Schema.Boolean,
  source: Schema.Literals(["settings", "env", "none"]),
});
export type BoatStatusResult = typeof BoatStatusResult.Type;

export const BoatProvisionStage = Schema.Literals([
  "creating_vm",
  "waiting_for_vm",
  "cloning_repo",
  "booting_host",
  "pairing",
]);
export type BoatProvisionStage = typeof BoatProvisionStage.Type;

export const BoatProvisionInput = Schema.Struct({
  idempotencyKey: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  name: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(120))),
  size: Schema.optionalKey(BoatSandboxSize),
  ttlSeconds: Schema.optionalKey(BoatSandboxTtlSeconds),
  snapshot: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(120))),
  gitRemoteUrl: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(2048))),
  gitBranch: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(256))),
  projectName: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(120))),
  parentThreadId: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(120))),
  role: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(80))),
});
export type BoatProvisionInput = typeof BoatProvisionInput.Type;

export const BoatProvisionProgressEvent = Schema.TaggedStruct("Progress", {
  stage: BoatProvisionStage,
  sandboxId: Schema.optionalKey(TrimmedNonEmptyString),
});

export const BoatProvisionReadyEvent = Schema.TaggedStruct("Ready", {
  sandboxId: TrimmedNonEmptyString,
  sandboxName: TrimmedNonEmptyString,
  size: BoatSandboxSize,
  hostUrl: TrimmedNonEmptyString,
  pairingCode: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  repoCloned: Schema.Boolean,
  cloneWarning: Schema.optionalKey(Schema.String),
});
export type BoatProvisionReadyEvent = typeof BoatProvisionReadyEvent.Type;

export const BoatProvisionStreamEvent = Schema.Union([
  BoatProvisionProgressEvent,
  BoatProvisionReadyEvent,
]);
export type BoatProvisionStreamEvent = typeof BoatProvisionStreamEvent.Type;

export const BoatSandboxIdInput = Schema.Struct({
  sandboxId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type BoatSandboxIdInput = typeof BoatSandboxIdInput.Type;

export const BoatSandboxActionResult = Schema.Struct({
  sandboxId: TrimmedNonEmptyString,
  status: Schema.String,
});
export type BoatSandboxActionResult = typeof BoatSandboxActionResult.Type;

export const BoatSandboxSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  state: Schema.String,
  size: Schema.optionalKey(BoatSandboxSize),
  ttlSeconds: Schema.NullOr(Schema.Number),
  archiveAfter: Schema.NullOr(Schema.String),
  createdAt: Schema.NullOr(Schema.String),
  stoppedAt: Schema.NullOr(Schema.String),
  costDollars: Schema.optionalKey(Schema.Number),
  costSeconds: Schema.optionalKey(Schema.Number),
  parentThreadId: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  agentLabel: Schema.optionalKey(Schema.String),
});
export type BoatSandboxSummary = typeof BoatSandboxSummary.Type;

export const BoatSandboxListResult = Schema.Struct({
  sandboxes: Schema.Array(BoatSandboxSummary),
});
export type BoatSandboxListResult = typeof BoatSandboxListResult.Type;

export const BoatSandboxEventSummary = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  timestamp: Schema.NullOr(Schema.Number),
  summary: Schema.String,
  detail: Schema.optionalKey(Schema.String),
});
export type BoatSandboxEventSummary = typeof BoatSandboxEventSummary.Type;

export const BoatSandboxLogsResult = Schema.Struct({
  sandboxId: TrimmedNonEmptyString,
  state: Schema.String,
  hostLogTail: Schema.optionalKey(Schema.String),
  events: Schema.Array(BoatSandboxEventSummary),
});
export type BoatSandboxLogsResult = typeof BoatSandboxLogsResult.Type;

export const BoatErrorCategory = Schema.Literals([
  "unconfigured",
  "unauthorized",
  "payment_required",
  "forbidden",
  "not_found",
  "conflict",
  "rate_limited",
  "unavailable",
  "timeout",
  "command_failed",
  "invalid_response",
  "unknown",
]);
export type BoatErrorCategory = typeof BoatErrorCategory.Type;

export class BoatError extends Schema.TaggedError<BoatError>()("BoatError", {
  operation: TrimmedNonEmptyString,
  category: BoatErrorCategory,
  statusCode: Schema.optionalKey(Schema.Number),
  sandboxId: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.category) {
      case "unconfigured":
        return "Boat API key is not configured. Add it in Settings → Environments or set BOAT_API_KEY on this server.";
      case "unauthorized":
        return "Boat rejected the API key. Check your Boat API key in Settings → Environments.";
      case "payment_required":
        return "Boat could not start this sandbox because the account requires billing or credits.";
      case "forbidden":
        return "Boat denied permission for this sandbox operation (or the chosen VM size requires a higher plan).";
      case "not_found":
        return this.sandboxId
          ? `Boat sandbox ${this.sandboxId} was not found.`
          : "The requested Boat resource or snapshot was not found.";
      case "conflict":
        return "Boat rejected this operation due to a conflicting sandbox state.";
      case "rate_limited":
        return "Boat rate-limited the request. Wait a moment and try again.";
      case "timeout":
        return `Timed out waiting for Boat during ${this.operation}.`;
      case "command_failed":
        return `Command failed inside the Boat VM during ${this.operation}.`;
      case "unavailable":
        return "Could not reach the Boat API or VM host.";
      case "invalid_response":
        return `Received an unexpected response from Boat during ${this.operation}.`;
      case "unknown":
        return this.statusCode !== undefined
          ? `Boat ${this.operation} failed (HTTP ${String(this.statusCode)}).`
          : `Boat ${this.operation} failed.`;
    }
  }
}
