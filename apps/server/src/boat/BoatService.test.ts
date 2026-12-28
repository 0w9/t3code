import { assert, describe, it } from "@effect/vitest";
import type { BoatProvisionStreamEvent } from "@t3tools/contracts/boat";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ServerSettings from "../serverSettings.ts";
import {
  BoatService,
  deriveRepoDirectoryName,
  makeLayer,
  normalizePublicHostUrl,
} from "./BoatService.ts";

interface RecordedFetch {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown> | null;
}

const STUB_SANDBOX = {
  id: "bx_test1234",
  name: "boat-demo",
  state: "ready",
  type: "default",
  desktopAvailable: false,
  snapshotAvailable: true,
};

function createTestEnv(options: {
  readonly settingsApiKey?: string;
  readonly envApiKey?: string;
  readonly respond?: (req: RecordedFetch) => Response | undefined;
}) {
  const requests: Array<RecordedFetch> = [];
  const fetchApi: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const record: RecordedFetch = { method, url, headers, body };
    requests.push(record);
    const custom = options.respond?.(record);
    if (custom) return custom;

    const json = (payload: unknown) =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (method === "POST" && url.endsWith("/sandboxes")) {
      return json({
        ok: true,
        type: "sandbox.created",
        status: "provisioning",
        ttlSeconds: 3600,
        sandbox: { ...STUB_SANDBOX, state: "provisioning" },
        hostedPorts: [{ port: 3773, url: "https://bx-test1234-3773.on.boat.dev/" }],
      });
    }
    if (method === "POST" && url.endsWith("/prompt")) {
      return json({
        ok: true,
        type: "prompt.queued",
        id: "bx_test1234",
        promptId: "pr_123",
        status: "queued",
        provider: String(body?.provider ?? "claude-code"),
        promptRun: {
          id: "pr_123",
          promptId: "pr_123",
          sandboxId: "bx_test1234",
          status: "queued",
          done: false,
        },
      });
    }
    if (method === "POST" && url.endsWith("/saved-snapshots")) {
      return json({ ok: true, type: "saved_snapshot.saving", name: String(body?.name ?? "base") });
    }
    if (method === "GET" && url.includes("/sandboxes?")) {
      return json({
        ok: true,
        type: "sandbox.list",
        sandboxes: [
          {
            ...STUB_SANDBOX,
            ttlSeconds: 3600,
            archiveAfter: "2026-01-01T01:00:00.000Z",
            cost: { since: "2026-01-01T00:00:00.000Z", seconds: 120, dollars: 0.05 },
            labels: {
              source: "t3code",
              parentThreadId: "thread-orch-1",
              role: "Backend API",
              agent: "claude-code",
            },
          },
        ],
      });
    }
    if (method === "GET" && url.includes("/sandboxes/bx_test1234/events")) {
      return json({
        ok: true,
        type: "events.list",
        id: "bx_test1234",
        events: [
          {
            id: "evt_1",
            type: "sandbox.started",
            timestamp: 1735689600,
            data: { message: "VM booted" },
          },
        ],
      });
    }
    if (method === "GET" && url.endsWith("/sandboxes/bx_test1234")) {
      return json({ ok: true, type: "sandbox.info", sandbox: STUB_SANDBOX });
    }
    if (method === "POST" && url.endsWith("/commands")) {
      const cmd = String(body?.command ?? "");
      if (body?.detached) {
        return json({
          ok: true,
          type: "command.started",
          pid: 101,
          processId: 101,
          command: cmd,
          startedAt: "2026-01-01T00:00:00.000Z",
        });
      }
      return json({
        ok: true,
        type: "command.finished",
        success: true,
        exitCode: 0,
        stdout: cmd.includes("auth pairing create")
          ? JSON.stringify({ credential: "t3p_pair_123" })
          : cmd.includes("boat-host.log")
            ? "Listening on http://0.0.0.0:3773"
            : "",
        stderr: "",
        timedOut: false,
      });
    }
    if (method === "POST" && url.endsWith("/host")) {
      return json({ ok: true, type: "port.hosted", url: "https://bx-test1234-3773.on.boat.dev" });
    }
    if (method === "POST" && url.endsWith("/stop")) {
      return json({
        ok: true,
        type: "sandbox.stopped",
        id: "bx_test1234",
        status: "archiving",
        sandbox: { ...STUB_SANDBOX, state: "archiving" },
      });
    }
    if (method === "POST" && url.endsWith("/resume")) {
      return json({ ok: true, type: "sandbox.resumed", id: "bx_test1234", status: "resuming" });
    }
    if (method === "DELETE" && url.endsWith("/sandboxes/bx_test1234")) {
      return json({
        ok: true,
        type: "sandbox.deleting",
        operation: {
          id: "del_1",
          kind: "sandbox",
          targetId: "bx_test1234",
          reason: "explicit",
          status: "pending",
          attemptCount: 1,
          requestedAt: "2026-01-01T00:00:00.000Z",
          completedAt: null,
        },
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
    boat: { ...DEFAULT_SERVER_SETTINGS.boat, apiKey: options.settingsApiKey ?? "" },
  });
  const baseLayer = makeLayer(fetchApi).pipe(
    Layer.provide(
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(settingsLayer),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ ok: true }))),
          ),
        ),
      ),
    ),
    Layer.provideMerge(
      ConfigProvider.layer(
        ConfigProvider.fromEnv(
          options.envApiKey ? { env: { BOAT_API_KEY: options.envApiKey } } : {},
        ),
      ),
    ),
  );

  return { layer: baseLayer, requests };
}

describe("BoatService helpers", () => {
  it("derives safe repository directory names and normalizes host URLs", () => {
    assert.strictEqual(deriveRepoDirectoryName("https://github.com/org/my-repo.git"), "my-repo");
    assert.strictEqual(
      deriveRepoDirectoryName("git@github.com:org/t3code.git", "T3 Code"),
      "T3-Code",
    );
    assert.strictEqual(deriveRepoDirectoryName("../evil/path"), "path");
    assert.strictEqual(
      normalizePublicHostUrl("https://abc-3773.on.boat.dev/?token=secret#frag"),
      "https://abc-3773.on.boat.dev",
    );
  });
});

describe("BoatService", () => {
  it.effect("falls back to BOAT_API_KEY env var when settings key is empty", () => {
    const env = createTestEnv({ envApiKey: "boat_env_secret" });
    return Effect.gen(function* () {
      const boat = yield* BoatService;
      assert.deepStrictEqual(yield* boat.getStatus(), { configured: true, source: "env" });
      yield* boat.stopSandbox({ sandboxId: "bx_test1234" });
      assert.strictEqual(env.requests[0]?.headers.get("authorization"), "Bearer boat_env_secret");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect(
    "provisions a Boat VM via @boatdev/sdk, clones repo, boots host, and emits Ready",
    () => {
      const env = createTestEnv({ settingsApiKey: "boat_settings_secret" });
      return Effect.gen(function* () {
        const boat = yield* BoatService;
        const events: ReadonlyArray<BoatProvisionStreamEvent> = yield* Stream.runCollect(
          boat.provision({
            idempotencyKey: "idem-1",
            gitRemoteUrl: "https://github.com/pingdotgg/t3code.git",
            projectName: "t3code",
          }),
        );
        const stages = events
          .filter(
            (e): e is Extract<BoatProvisionStreamEvent, { _tag: "Progress" }> =>
              e._tag === "Progress",
          )
          .map((e) => e.stage);
        assert.deepStrictEqual(stages, [
          "creating_vm",
          "waiting_for_vm",
          "cloning_repo",
          "booting_host",
          "pairing",
        ]);
        const ready = events.find((e) => e._tag === "Ready");
        assert.isDefined(ready);
        if (ready && ready._tag === "Ready") {
          assert.strictEqual(ready.sandboxId, "bx_test1234");
          assert.strictEqual(ready.hostUrl, "https://bx-test1234-3773.on.boat.dev");
          assert.strictEqual(ready.pairingCode, "t3p_pair_123");
          assert.strictEqual(ready.workspaceRoot, "/home/user/workspace/t3code");
          assert.isTrue(ready.repoCloned);
        }
        const createReq = env.requests.find(
          (r) => r.method === "POST" && r.url.endsWith("/sandboxes"),
        );
        assert.strictEqual(createReq?.headers.get("idempotency-key"), "idem-1");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("resumes a stopped Boat VM and restarts t3 serve", () => {
    const env = createTestEnv({ settingsApiKey: "boat_settings_secret" });
    return Effect.gen(function* () {
      const boat = yield* BoatService;
      const result = yield* boat.resumeSandbox({ sandboxId: "bx_test1234" });
      assert.strictEqual(result.status, "ready");
      assert.isTrue(
        env.requests.some((r) => r.url.endsWith("/commands") && r.body?.detached === true),
      );
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("sends X-Ascii-Confirm-Delete header when deleting a Boat VM", () => {
    const env = createTestEnv({ settingsApiKey: "boat_settings_secret" });
    return Effect.gen(function* () {
      const boat = yield* BoatService;
      const result = yield* boat.deleteSandbox({ sandboxId: "bx_test1234" });
      assert.strictEqual(result.status, "pending");
      const deleteReq = env.requests.find((r) => r.method === "DELETE");
      assert.strictEqual(deleteReq?.headers.get("x-ascii-confirm-delete"), "bx_test1234");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("lists Boat VMs with cost and auto-stop metadata", () => {
    const env = createTestEnv({ settingsApiKey: "boat_settings_secret" });
    return Effect.gen(function* () {
      const boat = yield* BoatService;
      const result = yield* boat.listSandboxes();
      assert.strictEqual(result.sandboxes.length, 1);
      assert.strictEqual(result.sandboxes[0]?.id, "bx_test1234");
      assert.strictEqual(result.sandboxes[0]?.costDollars, 0.05);
      assert.strictEqual(result.sandboxes[0]?.archiveAfter, "2026-01-01T01:00:00.000Z");
      assert.strictEqual(result.sandboxes[0]?.parentThreadId, "thread-orch-1");
      assert.strictEqual(result.sandboxes[0]?.role, "Backend API");
      assert.strictEqual(result.sandboxes[0]?.agentLabel, "claude-code");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("spawns a labeled sub-VM with an initial prompt and saves snapshots", () => {
    const env = createTestEnv({ settingsApiKey: "boat_settings_secret" });
    return Effect.gen(function* () {
      const boat = yield* BoatService;
      const spawned = yield* boat.spawnSubVm({
        idempotencyKey: "sub-1",
        parentThreadId: "thread-orch-1",
        role: "Backend API",
        prompt: "Build the auth routes",
        provider: "claude-code",
      });
      assert.strictEqual(spawned.sandboxId, "bx_test1234");
      assert.strictEqual(spawned.promptId, "pr_123");
      const createReq = env.requests.find(
        (r) => r.method === "POST" && r.url.endsWith("/sandboxes"),
      );
      assert.deepStrictEqual(createReq?.body?.labels, {
        source: "t3code",
        parentThreadId: "thread-orch-1",
        role: "Backend API",
        agent: "claude-code",
      });
      const snap = yield* boat.saveSnapshot({ sandboxId: "bx_test1234", name: "hiddenkeys-base" });
      assert.strictEqual(snap.name, "hiddenkeys-base");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("reads host logs when running and events even when stopped", () => {
    const runningEnv = createTestEnv({ settingsApiKey: "boat_settings_secret" });
    const stoppedEnv = createTestEnv({
      settingsApiKey: "boat_settings_secret",
      respond: (req) =>
        req.method === "GET" && req.url.endsWith("/sandboxes/bx_test1234")
          ? new Response(
              JSON.stringify({
                ok: true,
                type: "sandbox.info",
                sandbox: { ...STUB_SANDBOX, state: "archived" },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          : undefined,
    });
    return Effect.gen(function* () {
      const runningLogs = yield* BoatService.pipe(
        Effect.flatMap((boat) => boat.getSandboxLogs({ sandboxId: "bx_test1234" })),
        Effect.provide(runningEnv.layer),
      );
      assert.strictEqual(runningLogs.hostLogTail, "Listening on http://0.0.0.0:3773");
      assert.strictEqual(runningLogs.events[0]?.summary, "VM booted");

      const stoppedLogs = yield* BoatService.pipe(
        Effect.flatMap((boat) => boat.getSandboxLogs({ sandboxId: "bx_test1234" })),
        Effect.provide(stoppedEnv.layer),
      );
      assert.strictEqual(stoppedLogs.state, "archived");
      assert.isUndefined(stoppedLogs.hostLogTail);
      assert.strictEqual(stoppedLogs.events[0]?.summary, "VM booted");
    });
  });
});
