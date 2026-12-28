import {
  BoatApi,
  Configuration,
  type PromptRequestProviderEnum,
  ResponseError,
  instanceOfCommandResponse,
  waitUntilReady,
} from "@boatdev/sdk";
import {
  BoatError,
  type BoatErrorCategory,
  type BoatProvisionInput,
  type BoatProvisionStreamEvent,
  type BoatSandboxActionResult,
  type BoatSandboxEventSummary,
  type BoatSandboxIdInput,
  type BoatSandboxListResult,
  type BoatSandboxLogsResult,
  BoatSandboxSize,
  type BoatSandboxSummary,
  type BoatStatusResult,
} from "@t3tools/contracts/boat";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { extractJsonObject, fromLenientJson } from "@t3tools/shared/schemaJson";
import type * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";

const BOAT_T3_HOST_PORT = 3773;
const BOAT_WORKSPACE_BASE_DIR = "/home/user/workspace";
const HOST_PROBE_INTERVAL = Duration.millis(1_500);
const HOST_PROBE_TIMEOUT = Duration.seconds(5);
const HOST_READY_MAX_ATTEMPTS = 45;

const decodeBoatSize = Schema.decodeUnknownOption(BoatSandboxSize);
const decodePairingOutput = Schema.decodeUnknownOption(
  fromLenientJson(Schema.Struct({ credential: Schema.String.check(Schema.isNonEmpty()) })),
);

const FIND_T3_BIN = [
  'export PATH="$HOME/.local/bin:$HOME/.t3/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
  'T3_BIN="$(command -v t3 2>/dev/null || find "$HOME/.local/bin" "$HOME/.t3" /usr/local/bin -maxdepth 3 -name t3 -type f -perm -111 2>/dev/null | head -n 1)"',
].join("\n");

const INSTALL_T3_SCRIPT = [
  "set -eu",
  FIND_T3_BIN,
  'if [ -n "${T3_BOAT_WORKSPACE_DIR:-}" ]; then mkdir -p "$T3_BOAT_WORKSPACE_DIR"; fi',
  'if [ -z "$T3_BIN" ]; then curl -fsSL https://t3.codes/install.sh | sh; ' + FIND_T3_BIN + "; fi",
  'if [ -z "$T3_BIN" ]; then echo "t3 binary not found after install" >&2; exit 1; fi',
  'mkdir -p "$HOME/.t3/userdata"',
  'if [ ! -f "$HOME/.t3/userdata/settings.json" ] && [ -n "${T3_BOAT_ENV_NAME:-}" ]; then',
  `  node -e 'const fs=require("node:fs");fs.writeFileSync(process.env.HOME+"/.t3/userdata/settings.json",JSON.stringify({environmentName:process.env.T3_BOAT_ENV_NAME,environmentIcon:"cloud"},null,2)+"\\n");'`,
  "fi",
].join("\n");

const START_T3_HOST_SCRIPT = [
  "set -eu",
  FIND_T3_BIN,
  'if [ -z "$T3_BIN" ]; then exit 1; fi',
  `if curl -fsS --max-time 2 http://127.0.0.1:${String(BOAT_T3_HOST_PORT)}/.well-known/t3/environment >/dev/null 2>&1; then exit 0; fi`,
  'mkdir -p "$HOME/.t3"',
  `exec "$T3_BIN" serve --host 0.0.0.0 --port ${String(BOAT_T3_HOST_PORT)} --no-browser >> "$HOME/.t3/boat-host.log" 2>&1`,
].join("\n");

const READ_HOST_LOG_SCRIPT =
  'if [ -f "$HOME/.t3/boat-host.log" ]; then tail -n 150 "$HOME/.t3/boat-host.log"; fi';

const CLONE_REPO_SCRIPT = [
  "set -eu",
  'mkdir -p "$(dirname "$T3_BOAT_WORKSPACE_DIR")"',
  'if [ -d "$T3_BOAT_WORKSPACE_DIR/.git" ]; then exit 0; fi',
  'if [ -n "${T3_BOAT_GIT_BRANCH:-}" ]; then',
  '  if git clone --branch "$T3_BOAT_GIT_BRANCH" "$T3_BOAT_GIT_REMOTE_URL" "$T3_BOAT_WORKSPACE_DIR"; then exit 0; fi',
  '  rm -rf "$T3_BOAT_WORKSPACE_DIR"',
  "fi",
  'git clone "$T3_BOAT_GIT_REMOTE_URL" "$T3_BOAT_WORKSPACE_DIR"',
].join("\n");

const CREATE_PAIRING_SCRIPT = [
  "set -eu",
  FIND_T3_BIN,
  'if [ -z "$T3_BIN" ]; then exit 1; fi',
  '"$T3_BIN" auth pairing create --ttl 5m --label "Boat VM" --json',
].join("\n");

export function deriveRepoDirectoryName(gitRemoteUrl: string, projectName?: string): string {
  const fromProject = projectName?.trim();
  const fromUrl = gitRemoteUrl
    .trim()
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "")
    .split(/[/:]/u)
    .pop()
    ?.trim();
  const sanitized = (fromProject || fromUrl || "")
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "");
  return sanitized.length === 0 || sanitized === "." || sanitized === ".."
    ? "repo"
    : sanitized.slice(0, 80);
}

export function normalizePublicHostUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/u, "");
}

function parsePairingCredential(stdout: string): string | null {
  const direct = decodePairingOutput(stdout);
  if (Option.isSome(direct)) return direct.value.credential;
  const extracted = extractJsonObject(stdout);
  if (extracted === stdout.trim()) return null;
  const fallback = decodePairingOutput(extracted);
  return Option.isSome(fallback) ? fallback.value.credential : null;
}

function categoryFromStatus(status: number): BoatErrorCategory {
  if (status === 401) return "unauthorized";
  if (status === 402) return "payment_required";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "unavailable";
  return "unknown";
}

const isBoatError = Schema.is(BoatError);

function toBoatError(operation: string, cause: unknown, sandboxId?: string): BoatError {
  if (isBoatError(cause)) return cause;
  if (cause instanceof ResponseError) {
    return new BoatError({
      operation,
      category: categoryFromStatus(cause.response.status),
      statusCode: cause.response.status,
      ...(sandboxId ? { sandboxId } : {}),
      cause,
    });
  }
  const message = cause instanceof Error ? cause.message.toLowerCase() : "";
  const category: BoatErrorCategory = message.includes("timed out")
    ? "timeout"
    : message.includes("terminal state")
      ? "unavailable"
      : "unavailable";
  return new BoatError({
    operation,
    category,
    ...(sandboxId ? { sandboxId } : {}),
    cause,
  });
}

function summarizeEvent(event: {
  readonly id?: string;
  readonly type: string;
  readonly timestamp?: number;
  readonly data?: Record<string, unknown>;
}): BoatSandboxEventSummary {
  const data = event.data ?? {};
  const textCandidate =
    (typeof data.message === "string" && data.message.trim()) ||
    (typeof data.command === "string" && data.command.trim()) ||
    (typeof data.content === "string" && data.content.trim()) ||
    (typeof data.text === "string" && data.text.trim()) ||
    (typeof data.error === "string" && data.error.trim()) ||
    (typeof data.state === "string" && data.state.trim()) ||
    "";
  const summary = textCandidate ? textCandidate.slice(0, 240) : event.type;
  let detail: string | undefined;
  const stdout = typeof data.stdout === "string" ? data.stdout.trim() : "";
  const stderr = typeof data.stderr === "string" ? data.stderr.trim() : "";
  if (stdout || stderr) {
    detail = [stdout, stderr].filter(Boolean).join("\n").slice(0, 4_000);
  } else if (textCandidate.length > 240) {
    detail = textCandidate.slice(0, 4_000);
  }
  return {
    id: event.id ?? `${event.type}-${String(event.timestamp ?? 0)}`,
    type: event.type,
    timestamp: typeof event.timestamp === "number" ? event.timestamp : null,
    summary,
    ...(detail ? { detail } : {}),
  };
}

export interface BoatSpawnSubVmInput {
  readonly idempotencyKey: string;
  readonly name?: string;
  readonly size?: BoatSandboxSize;
  readonly ttlSeconds?: number | null;
  readonly snapshot?: string;
  readonly gitRemoteUrl?: string;
  readonly gitBranch?: string;
  readonly parentThreadId?: string;
  readonly role?: string;
  readonly prompt?: string;
  readonly provider?: PromptRequestProviderEnum;
  readonly model?: string;
}

export interface BoatSpawnSubVmResult {
  readonly sandboxId: string;
  readonly name: string;
  readonly state: string;
  readonly size: BoatSandboxSize;
  readonly workspaceRoot: string;
  readonly repoCloned: boolean;
  readonly cloneWarning?: string;
  readonly promptId?: string;
  readonly provider?: string;
}

export interface BoatRunCommandResult {
  readonly success: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface BoatPromptSandboxResult {
  readonly sandboxId: string;
  readonly promptId: string;
  readonly status: string;
  readonly provider: string;
  readonly model?: string | null;
  readonly conversationId?: string | null;
}

export interface BoatPromptStatusResult {
  readonly sandboxId: string;
  readonly promptId: string;
  readonly status: string;
  readonly done: boolean;
}

export class BoatService extends Context.Service<
  BoatService,
  {
    readonly getStatus: () => Effect.Effect<BoatStatusResult, BoatError>;
    readonly provision: (
      input: BoatProvisionInput,
    ) => Stream.Stream<BoatProvisionStreamEvent, BoatError>;
    readonly spawnSubVm: (
      input: BoatSpawnSubVmInput,
    ) => Effect.Effect<BoatSpawnSubVmResult, BoatError>;
    readonly runCommand: (input: {
      readonly sandboxId: string;
      readonly command: string;
      readonly cwd?: string;
      readonly timeoutSeconds?: number;
    }) => Effect.Effect<BoatRunCommandResult, BoatError>;
    readonly promptSandbox: (input: {
      readonly sandboxId: string;
      readonly prompt: string;
      readonly provider?: PromptRequestProviderEnum;
      readonly model?: string;
      readonly conversationId?: string;
    }) => Effect.Effect<BoatPromptSandboxResult, BoatError>;
    readonly getPromptStatus: (input: {
      readonly sandboxId: string;
      readonly promptId: string;
    }) => Effect.Effect<BoatPromptStatusResult, BoatError>;
    readonly saveSnapshot: (input: {
      readonly sandboxId: string;
      readonly name: string;
    }) => Effect.Effect<{ readonly sandboxId: string; readonly name: string }, BoatError>;
    readonly listSandboxes: () => Effect.Effect<BoatSandboxListResult, BoatError>;
    readonly getSandboxLogs: (
      input: BoatSandboxIdInput,
    ) => Effect.Effect<BoatSandboxLogsResult, BoatError>;
    readonly stopSandbox: (
      input: BoatSandboxIdInput,
    ) => Effect.Effect<BoatSandboxActionResult, BoatError>;
    readonly resumeSandbox: (
      input: BoatSandboxIdInput,
    ) => Effect.Effect<BoatSandboxActionResult, BoatError>;
    readonly deleteSandbox: (
      input: BoatSandboxIdInput,
    ) => Effect.Effect<BoatSandboxActionResult, BoatError>;
  }
>()("t3/boat/BoatService") {}

const make = Effect.fn("BoatService.make")(function* (fetchApi?: typeof fetch) {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const httpClient = yield* HttpClient.HttpClient;
  const basePath = yield* Config.String("BOAT_API_BASE_URL").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map((value) => Option.getOrUndefined(value)?.trim().replace(/\/+$/u, "") || undefined),
  );

  const readEnvApiKey = () =>
    Config.Redacted("BOAT_API_KEY").pipe(
      Config.option,
      Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
      Effect.map(Option.filter((value) => Redacted.value(value).trim().length > 0)),
      Effect.map(Option.map((value) => Redacted.make(Redacted.value(value).trim()))),
    );

  const readSettings = () =>
    serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new BoatError({ operation: "read settings", category: "unknown", cause }),
      ),
    );

  const resolveBoatClient = Effect.fn("BoatService.resolveBoatClient")(function* () {
    const settings = yield* readSettings();
    const configured = settings.boat.apiKey;
    let rawKey: string | null = null;
    if (isSecretReference(configured)) {
      const resolved = yield* requireSettingsSecret(secretResolver, configured).pipe(
        Effect.mapError(
          (cause) =>
            new BoatError({ operation: "resolve API key", category: "unconfigured", cause }),
        ),
      );
      rawKey = resolved.trim() || null;
    } else if (configured.trim().length > 0) {
      rawKey = configured.trim();
    } else {
      const envKey = yield* readEnvApiKey();
      if (Option.isSome(envKey)) rawKey = Redacted.value(envKey.value);
    }

    if (!rawKey) {
      return yield* new BoatError({ operation: "authenticate", category: "unconfigured" });
    }
    const api = new BoatApi(
      new Configuration({
        accessToken: rawKey,
        ...(basePath ? { basePath } : {}),
        ...(fetchApi ? { fetchApi } : {}),
      }),
    );
    return { api, settings: settings.boat };
  });

  const callBoat = <A>(operation: string, fn: () => Promise<A>, sandboxId?: string) =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => toBoatError(operation, cause, sandboxId),
    });

  const ensureHostUrl = Effect.fn("BoatService.ensureHostUrl")(function* (
    api: BoatApi,
    sandboxId: string,
    existingUrl?: string | null,
  ) {
    if (existingUrl && existingUrl.trim().length > 0) {
      return normalizePublicHostUrl(existingUrl);
    }
    const hosted = yield* callBoat(
      "expose T3 host port",
      () =>
        api.hostPort({
          sandboxId,
          hostPortRequest: {
            port: BOAT_T3_HOST_PORT,
            _public: true,
            localhost: false,
            title: "T3 Code",
          },
        }),
      sandboxId,
    );
    if (!hosted.url) {
      return yield* new BoatError({
        operation: "expose T3 host port",
        category: "invalid_response",
        sandboxId,
      });
    }
    return normalizePublicHostUrl(hosted.url);
  });

  const bootT3Host = Effect.fn("BoatService.bootT3Host")(function* (input: {
    readonly api: BoatApi;
    readonly sandboxId: string;
    readonly hostUrl: string;
    readonly workspaceRoot?: string;
    readonly sandboxName?: string;
  }) {
    const installed = yield* callBoat(
      "install T3 host",
      () =>
        input.api.command({
          sandboxId: input.sandboxId,
          commandRequest: {
            command: INSTALL_T3_SCRIPT,
            timeoutSeconds: 300,
            env: {
              ...(input.workspaceRoot ? { T3_BOAT_WORKSPACE_DIR: input.workspaceRoot } : {}),
              ...(input.sandboxName ? { T3_BOAT_ENV_NAME: input.sandboxName } : {}),
            },
          },
        }),
      input.sandboxId,
    );
    if (
      !instanceOfCommandResponse(installed) ||
      !installed.success ||
      (installed.exitCode ?? 0) !== 0
    ) {
      return yield* new BoatError({
        operation: "install T3 host",
        category: "command_failed",
        sandboxId: input.sandboxId,
      });
    }

    yield* callBoat(
      "start T3 host",
      () =>
        input.api.command({
          sandboxId: input.sandboxId,
          commandRequest: { command: START_T3_HOST_SCRIPT, detached: true },
        }),
      input.sandboxId,
    );

    const probeUrl = `${input.hostUrl}/.well-known/t3/environment`;
    for (let attempt = 0; attempt < HOST_READY_MAX_ATTEMPTS; attempt += 1) {
      const ok = yield* httpClient.execute(HttpClientRequest.get(probeUrl)).pipe(
        Effect.timeout(HOST_PROBE_TIMEOUT),
        Effect.map((response) => response.status >= 200 && response.status < 300),
        Effect.orElseSucceed(() => false),
      );
      if (ok) return;
      yield* Effect.sleep(HOST_PROBE_INTERVAL);
    }
    return yield* new BoatError({
      operation: "wait for T3 host",
      category: "timeout",
      sandboxId: input.sandboxId,
    });
  });

  const getStatus = Effect.fn("BoatService.getStatus")(function* (): Effect.fn.Return<
    BoatStatusResult,
    BoatError
  > {
    const settings = yield* readSettings();
    if (isSecretReference(settings.boat.apiKey) || settings.boat.apiKey.trim().length > 0) {
      return { configured: true, source: "settings" };
    }
    return Option.isSome(yield* readEnvApiKey())
      ? { configured: true, source: "env" }
      : { configured: false, source: "none" };
  });

  const provisionEffect = Effect.fn("BoatService.provision")(function* (
    input: BoatProvisionInput,
    emit: (event: BoatProvisionStreamEvent) => Effect.Effect<void>,
  ) {
    const { api, settings } = yield* resolveBoatClient();
    const size = input.size ?? settings.defaultSize;
    const ttlSeconds =
      input.ttlSeconds !== undefined ? input.ttlSeconds : settings.defaultTtlSeconds;
    const snapshot = (input.snapshot ?? settings.defaultSnapshot).trim() || undefined;
    const gitRemoteUrl = input.gitRemoteUrl?.trim() || undefined;
    const gitBranch = input.gitBranch?.trim() || undefined;
    const rawProjectName = input.projectName?.trim() || undefined;
    const sandboxName =
      input.name?.trim() || (rawProjectName ? `boat-${rawProjectName}`.slice(0, 120) : "boat-vm");

    yield* emit({ _tag: "Progress", stage: "creating_vm" });
    const created = yield* callBoat("create Boat VM", () =>
      api.create({
        idempotencyKey: input.idempotencyKey,
        createSandboxRequest: {
          type: size,
          ttlSeconds,
          name: sandboxName,
          ...(snapshot ? { from: snapshot } : {}),
          labels: {
            source: "t3code",
            ...(input.parentThreadId?.trim()
              ? { parentThreadId: input.parentThreadId.trim() }
              : {}),
            ...(input.role?.trim() ? { role: input.role.trim() } : {}),
          },
          hostedPorts: [
            { port: BOAT_T3_HOST_PORT, _public: true, localhost: false, title: "T3 Code" },
          ],
        },
      }),
    );

    const sandboxId = created.sandbox.id;
    const preHostedUrl =
      created.hostedPorts?.find((entry) => entry.port === BOAT_T3_HOST_PORT && entry.url)?.url ??
      null;

    yield* emit({ _tag: "Progress", stage: "waiting_for_vm", sandboxId });
    const readySandbox = yield* callBoat(
      "wait for Boat VM",
      () => waitUntilReady(api, sandboxId, { intervalMs: 1_500, timeoutMs: 180_000 }),
      sandboxId,
    );

    const hostUrl = yield* ensureHostUrl(api, sandboxId, preHostedUrl);
    let workspaceRoot = BOAT_WORKSPACE_BASE_DIR;
    let projectName = rawProjectName || readySandbox.name?.trim() || sandboxName;
    let repoCloned = false;
    let cloneWarning: string | undefined;

    if (gitRemoteUrl) {
      yield* emit({ _tag: "Progress", stage: "cloning_repo", sandboxId });
      const repoDir = deriveRepoDirectoryName(gitRemoteUrl, rawProjectName);
      const targetDir = `${BOAT_WORKSPACE_BASE_DIR}/${repoDir}`;
      const cloneResult = yield* callBoat(
        "clone repository",
        () =>
          api.command({
            sandboxId,
            commandRequest: {
              command: CLONE_REPO_SCRIPT,
              timeoutSeconds: 180,
              env: {
                T3_BOAT_GIT_REMOTE_URL: gitRemoteUrl,
                T3_BOAT_WORKSPACE_DIR: targetDir,
                ...(gitBranch ? { T3_BOAT_GIT_BRANCH: gitBranch } : {}),
              },
            },
          }),
        sandboxId,
      ).pipe(Effect.option);

      if (
        Option.isSome(cloneResult) &&
        instanceOfCommandResponse(cloneResult.value) &&
        cloneResult.value.success &&
        (cloneResult.value.exitCode ?? 0) === 0
      ) {
        workspaceRoot = targetDir;
        projectName = rawProjectName || repoDir;
        repoCloned = true;
      } else {
        cloneWarning =
          "Could not clone the Git repository inside the Boat VM. Opened the default workspace instead.";
      }
    }

    yield* emit({ _tag: "Progress", stage: "booting_host", sandboxId });
    yield* bootT3Host({
      api,
      sandboxId,
      hostUrl,
      workspaceRoot,
      sandboxName: readySandbox.name?.trim() || sandboxName,
    });

    yield* emit({ _tag: "Progress", stage: "pairing", sandboxId });
    const pairingResult = yield* callBoat(
      "create pairing token",
      () =>
        api.command({
          sandboxId,
          commandRequest: { command: CREATE_PAIRING_SCRIPT, timeoutSeconds: 30 },
        }),
      sandboxId,
    );
    if (
      !instanceOfCommandResponse(pairingResult) ||
      !pairingResult.success ||
      (pairingResult.exitCode ?? 0) !== 0
    ) {
      return yield* new BoatError({
        operation: "create pairing token",
        category: "command_failed",
        sandboxId,
      });
    }
    const pairingCode = parsePairingCredential(pairingResult.stdout);
    if (!pairingCode) {
      return yield* new BoatError({
        operation: "parse pairing token",
        category: "invalid_response",
        sandboxId,
      });
    }

    yield* emit({
      _tag: "Ready",
      sandboxId,
      sandboxName: readySandbox.name?.trim() || sandboxName,
      size: Option.getOrElse(decodeBoatSize(readySandbox.type), () => size),
      hostUrl,
      pairingCode,
      workspaceRoot,
      projectName,
      repoCloned,
      ...(cloneWarning ? { cloneWarning } : {}),
    });
  });

  const provision = (
    input: BoatProvisionInput,
  ): Stream.Stream<BoatProvisionStreamEvent, BoatError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<BoatProvisionStreamEvent, BoatError | Cause.Done>();
        yield* provisionEffect(input, (event) =>
          Queue.offer(queue, event).pipe(Effect.asVoid),
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Queue.failCause(queue, exit.cause) : Queue.end(queue),
          ),
          Effect.forkScoped,
        );
        return Stream.fromQueue(queue);
      }),
    );

  const listSandboxes = Effect.fn("BoatService.listSandboxes")(function* (): Effect.fn.Return<
    BoatSandboxListResult,
    BoatError
  > {
    const { api } = yield* resolveBoatClient();
    const response = yield* callBoat("list Boat VMs", () => api.sandboxes({ limit: 100 }));
    const sandboxes: Array<BoatSandboxSummary> = response.sandboxes.map((sandbox) => {
      const size = decodeBoatSize(sandbox.type);
      const labels = sandbox.labels ?? {};
      const parentThreadId = labels.parentThreadId?.trim() || undefined;
      const role = labels.role?.trim() || undefined;
      const agentLabel = labels.agent?.trim() || undefined;
      return {
        id: sandbox.id,
        name: sandbox.name,
        state: sandbox.state,
        ...(Option.isSome(size) ? { size: size.value } : {}),
        ttlSeconds: sandbox.ttlSeconds ?? null,
        archiveAfter: sandbox.archiveAfter ? sandbox.archiveAfter.toISOString() : null,
        createdAt: sandbox.createdAt ? sandbox.createdAt.toISOString() : null,
        stoppedAt: sandbox.stoppedAt ? sandbox.stoppedAt.toISOString() : null,
        ...(sandbox.cost
          ? { costDollars: sandbox.cost.dollars, costSeconds: sandbox.cost.seconds }
          : {}),
        ...(parentThreadId ? { parentThreadId } : {}),
        ...(role ? { role } : {}),
        ...(agentLabel ? { agentLabel } : {}),
      };
    });
    return { sandboxes };
  });

  const spawnSubVm = Effect.fn("BoatService.spawnSubVm")(function* (
    input: BoatSpawnSubVmInput,
  ): Effect.fn.Return<BoatSpawnSubVmResult, BoatError> {
    const { api, settings } = yield* resolveBoatClient();
    const size = input.size ?? settings.defaultSize;
    const ttlSeconds =
      input.ttlSeconds !== undefined ? input.ttlSeconds : settings.defaultTtlSeconds;
    const snapshot = (input.snapshot ?? settings.defaultSnapshot).trim() || undefined;
    const gitRemoteUrl = input.gitRemoteUrl?.trim() || undefined;
    const gitBranch = input.gitBranch?.trim() || undefined;
    const role = input.role?.trim() || undefined;
    const sandboxName =
      input.name?.trim() ||
      (role ? `boat-${role.toLowerCase().replace(/[^a-z0-9-]+/gu, "-")}` : "boat-subvm").slice(
        0,
        120,
      );

    const created = yield* callBoat("spawn Boat sub-VM", () =>
      api.create({
        idempotencyKey: input.idempotencyKey,
        createSandboxRequest: {
          type: size,
          ttlSeconds,
          name: sandboxName,
          ...(snapshot ? { from: snapshot } : {}),
          labels: {
            source: "t3code",
            ...(input.parentThreadId?.trim()
              ? { parentThreadId: input.parentThreadId.trim() }
              : {}),
            ...(role ? { role } : {}),
            ...(input.provider ? { agent: input.provider } : {}),
          },
        },
      }),
    );

    const sandboxId = created.sandbox.id;
    const readySandbox = yield* callBoat(
      "wait for Boat sub-VM",
      () => waitUntilReady(api, sandboxId, { intervalMs: 1_500, timeoutMs: 180_000 }),
      sandboxId,
    );

    let workspaceRoot = BOAT_WORKSPACE_BASE_DIR;
    let repoCloned = false;
    let cloneWarning: string | undefined;
    if (gitRemoteUrl) {
      const repoDir = deriveRepoDirectoryName(gitRemoteUrl);
      const targetDir = `${BOAT_WORKSPACE_BASE_DIR}/${repoDir}`;
      const cloneResult = yield* callBoat(
        "clone repository in sub-VM",
        () =>
          api.command({
            sandboxId,
            commandRequest: {
              command: CLONE_REPO_SCRIPT,
              timeoutSeconds: 180,
              env: {
                T3_BOAT_GIT_REMOTE_URL: gitRemoteUrl,
                T3_BOAT_WORKSPACE_DIR: targetDir,
                ...(gitBranch ? { T3_BOAT_GIT_BRANCH: gitBranch } : {}),
              },
            },
          }),
        sandboxId,
      ).pipe(Effect.option);
      if (
        Option.isSome(cloneResult) &&
        instanceOfCommandResponse(cloneResult.value) &&
        cloneResult.value.success &&
        (cloneResult.value.exitCode ?? 0) === 0
      ) {
        workspaceRoot = targetDir;
        repoCloned = true;
      } else {
        cloneWarning = "Could not clone the Git repository inside the Boat sub-VM.";
      }
    }

    let promptId: string | undefined;
    let provider: string | undefined = input.provider;
    if (input.prompt?.trim()) {
      const prompted = yield* callBoat(
        "start Boat sub-VM prompt",
        () =>
          api.prompt({
            sandboxId,
            promptRequest: {
              prompt: input.prompt!.trim(),
              ...(input.provider ? { provider: input.provider } : {}),
              ...(input.model ? { model: input.model } : {}),
            },
          }),
        sandboxId,
      );
      promptId = prompted.promptId;
      provider = prompted.provider;
    }

    return {
      sandboxId,
      name: readySandbox.name?.trim() || sandboxName,
      state: readySandbox.state,
      size: Option.getOrElse(decodeBoatSize(readySandbox.type), () => size),
      workspaceRoot,
      repoCloned,
      ...(cloneWarning ? { cloneWarning } : {}),
      ...(promptId ? { promptId } : {}),
      ...(provider ? { provider } : {}),
    };
  });

  const runCommand = Effect.fn("BoatService.runCommand")(function* (input: {
    readonly sandboxId: string;
    readonly command: string;
    readonly cwd?: string;
    readonly timeoutSeconds?: number;
  }): Effect.fn.Return<BoatRunCommandResult, BoatError> {
    const { api } = yield* resolveBoatClient();
    const res = yield* callBoat(
      "run command in Boat VM",
      () =>
        api.command({
          sandboxId: input.sandboxId,
          commandRequest: {
            command: input.command,
            ...(input.cwd ? { cwd: input.cwd } : {}),
            timeoutSeconds: input.timeoutSeconds ?? 180,
          },
        }),
      input.sandboxId,
    );
    if (!instanceOfCommandResponse(res)) {
      return yield* new BoatError({
        operation: "run command in Boat VM",
        category: "invalid_response",
        sandboxId: input.sandboxId,
      });
    }
    return {
      success: res.success,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
    };
  });

  const promptSandbox = Effect.fn("BoatService.promptSandbox")(function* (input: {
    readonly sandboxId: string;
    readonly prompt: string;
    readonly provider?: PromptRequestProviderEnum;
    readonly model?: string;
    readonly conversationId?: string;
  }): Effect.fn.Return<BoatPromptSandboxResult, BoatError> {
    const { api } = yield* resolveBoatClient();
    const res = yield* callBoat(
      "prompt Boat VM agent",
      () =>
        api.prompt({
          sandboxId: input.sandboxId,
          promptRequest: {
            prompt: input.prompt,
            ...(input.provider ? { provider: input.provider } : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
          },
        }),
      input.sandboxId,
    );
    return {
      sandboxId: input.sandboxId,
      promptId: res.promptId,
      status: res.status,
      provider: res.provider,
      ...(res.model !== undefined ? { model: res.model } : {}),
      ...(res.conversationId !== undefined ? { conversationId: res.conversationId } : {}),
    };
  });

  const getPromptStatus = Effect.fn("BoatService.getPromptStatus")(function* (input: {
    readonly sandboxId: string;
    readonly promptId: string;
  }): Effect.fn.Return<BoatPromptStatusResult, BoatError> {
    const { api } = yield* resolveBoatClient();
    const res = yield* callBoat(
      "check Boat VM prompt status",
      () => api.promptRunStatus({ sandboxId: input.sandboxId, promptId: input.promptId }),
      input.sandboxId,
    );
    return {
      sandboxId: input.sandboxId,
      promptId: input.promptId,
      status: res.promptRun.status,
      done: res.promptRun.done,
    };
  });

  const saveSnapshot = Effect.fn("BoatService.saveSnapshot")(function* (input: {
    readonly sandboxId: string;
    readonly name: string;
  }): Effect.fn.Return<{ readonly sandboxId: string; readonly name: string }, BoatError> {
    const { api } = yield* resolveBoatClient();
    yield* callBoat(
      "save Boat VM snapshot",
      () =>
        api.saveSavedSnapshot({
          savedSnapshotSaveRequest: { sandboxId: input.sandboxId, name: input.name },
        }),
      input.sandboxId,
    );
    return { sandboxId: input.sandboxId, name: input.name };
  });

  const getSandboxLogs = Effect.fn("BoatService.getSandboxLogs")(function* (
    input: BoatSandboxIdInput,
  ): Effect.fn.Return<BoatSandboxLogsResult, BoatError> {
    const { api } = yield* resolveBoatClient();
    const info = yield* callBoat(
      "inspect Boat VM",
      () => api.get({ sandboxId: input.sandboxId }),
      input.sandboxId,
    );
    const eventsResult = yield* callBoat(
      "load Boat VM events",
      () => api.events({ sandboxId: input.sandboxId, limit: 100 }),
      input.sandboxId,
    ).pipe(Effect.orElseSucceed(() => ({ events: [] })));

    let hostLogTail: string | undefined;
    if (
      info.sandbox.state === "ready" ||
      info.sandbox.state === "idle" ||
      info.sandbox.state === "running"
    ) {
      const logCommand = yield* callBoat(
        "read T3 host logs",
        () =>
          api.command({
            sandboxId: input.sandboxId,
            commandRequest: { command: READ_HOST_LOG_SCRIPT, timeoutSeconds: 10 },
          }),
        input.sandboxId,
      ).pipe(Effect.option);
      if (Option.isSome(logCommand) && instanceOfCommandResponse(logCommand.value)) {
        const trimmed = logCommand.value.stdout.trim();
        if (trimmed.length > 0) hostLogTail = trimmed;
      }
    }

    return {
      sandboxId: input.sandboxId,
      state: info.sandbox.state,
      ...(hostLogTail ? { hostLogTail } : {}),
      events: eventsResult.events.map(summarizeEvent),
    };
  });

  const stopSandbox = Effect.fn("BoatService.stopSandbox")(function* (
    input: BoatSandboxIdInput,
  ): Effect.fn.Return<BoatSandboxActionResult, BoatError> {
    const { api } = yield* resolveBoatClient();
    const result = yield* callBoat(
      "stop Boat VM",
      () => api.stop({ sandboxId: input.sandboxId }),
      input.sandboxId,
    );
    return { sandboxId: input.sandboxId, status: result.sandbox?.state ?? result.status };
  });

  const resumeSandbox = Effect.fn("BoatService.resumeSandbox")(function* (
    input: BoatSandboxIdInput,
  ): Effect.fn.Return<BoatSandboxActionResult, BoatError> {
    const { api } = yield* resolveBoatClient();
    yield* callBoat(
      "resume Boat VM",
      () => api.resume({ sandboxId: input.sandboxId }),
      input.sandboxId,
    );
    const ready = yield* callBoat(
      "resume Boat VM",
      () => waitUntilReady(api, input.sandboxId, { intervalMs: 1_500, timeoutMs: 180_000 }),
      input.sandboxId,
    );
    const hostUrl = yield* ensureHostUrl(api, input.sandboxId);
    yield* bootT3Host({ api, sandboxId: input.sandboxId, hostUrl });
    return { sandboxId: input.sandboxId, status: ready.state };
  });

  const deleteSandbox = Effect.fn("BoatService.deleteSandbox")(function* (
    input: BoatSandboxIdInput,
  ): Effect.fn.Return<BoatSandboxActionResult, BoatError> {
    const { api } = yield* resolveBoatClient();
    const result = yield* callBoat(
      "delete Boat VM",
      () =>
        api.deleteSandbox({
          sandboxId: input.sandboxId,
          xAsciiConfirmDelete: input.sandboxId,
        }),
      input.sandboxId,
    );
    return { sandboxId: input.sandboxId, status: result.operation.status };
  });

  return BoatService.of({
    getStatus,
    provision,
    spawnSubVm,
    runCommand,
    promptSandbox,
    getPromptStatus,
    saveSnapshot,
    listSandboxes,
    getSandboxLogs,
    stopSandbox,
    resumeSandbox,
    deleteSandbox,
  });
});

export const makeLayer = (fetchApi?: typeof fetch) => Layer.effect(BoatService, make(fetchApi));

export const layer = makeLayer();
