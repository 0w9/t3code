import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BOAT_SANDBOX_SIZES,
  type BoatSandboxSize,
  DEFAULT_BOAT_SANDBOX_SIZE,
  DEFAULT_BOAT_SANDBOX_TTL_SECONDS,
} from "@t3tools/contracts/boat";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import { useGT, useMessages } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { boatEnvironment } from "../../state/boat";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const TTL_NEVER_VALUE = "never";

const BOAT_TTL_OPTIONS: ReadonlyArray<{
  readonly value: string;
  readonly seconds: number | null;
}> = [
  { value: "1800", seconds: 1_800 },
  { value: "3600", seconds: 3_600 },
  { value: "7200", seconds: 7_200 },
  { value: "14400", seconds: 14_400 },
  { value: "28800", seconds: 28_800 },
  { value: "86400", seconds: 86_400 },
  { value: TTL_NEVER_VALUE, seconds: null },
];

function ttlSelectValue(ttlSeconds: number | null): string {
  return ttlSeconds === null ? TTL_NEVER_VALUE : String(ttlSeconds);
}

function parseTtlSelectValue(raw: string): number | null {
  if (raw === TTL_NEVER_VALUE) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 60 ? parsed : DEFAULT_BOAT_SANDBOX_TTL_SECONDS;
}

export function BoatSettingsSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const canEdit = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const boatSettings = useEnvironmentSettings(environmentId, (settings) => settings.boat);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const boatStatus = useEnvironmentQuery(
    boatEnvironment.statusQuery({ environmentId, input: {} }),
    messages,
  );

  const sizeLabel = (size: BoatSandboxSize) => {
    switch (size) {
      case "small":
        return gt`Small (2 vCPU · 4 GB)`;
      case "default":
        return gt`Default (4 vCPU · 8 GB)`;
      case "large":
        return gt`Large (8 vCPU · 16 GB)`;
      case "xlarge":
        return gt`XLarge (16 vCPU · 32 GB)`;
    }
  };

  const ttlLabel = (rawValue: string) => {
    switch (rawValue) {
      case "1800":
        return gt`30 minutes`;
      case "3600":
        return gt`1 hour`;
      case "7200":
        return gt`2 hours`;
      case "14400":
        return gt`4 hours`;
      case "28800":
        return gt`8 hours`;
      case "86400":
        return gt`24 hours`;
      case TTL_NEVER_VALUE:
        return gt`Never auto-stop`;
      default:
        return gt`${{ seconds: rawValue }}s`;
    }
  };

  const currentTtlValue = ttlSelectValue(boatSettings.defaultTtlSeconds);
  const hasKnownTtlOption = BOAT_TTL_OPTIONS.some((option) => option.value === currentTtlValue);
  const apiKeyDescription =
    boatStatus.data?.source === "env" &&
    !isSecretReference(boatSettings.apiKey) &&
    boatSettings.apiKey.length === 0
      ? gt`Using BOAT_API_KEY from the server environment. Enter a key here to override it.`
      : gt`Stored securely on this server and never sent back to clients. Falls back to BOAT_API_KEY when empty.`;

  const saveApiKey = (nextValue: SettingsSecretValue) => {
    updateSettings({ boat: { apiKey: nextValue } });
    boatStatus.refresh();
  };

  return (
    <SettingsSection
      {...setting("boat-vms")}
      title={gt`Boat VMs`}
      description={gt`Spin up fresh boat.dev Linux VMs as remote T3 Code environments for isolated threads.`}
    >
      <SettingsRow
        {...setting("boat-api-key")}
        title={gt`Boat API key`}
        description={apiKeyDescription}
        control={
          <div className="w-full sm:w-80">
            <SecretSourceInput
              environmentId={environmentId}
              sources={secretSources}
              value={boatSettings.apiKey}
              placeholder="boat_..."
              aria-label={gt`Boat API key`}
              disabled={!canEdit}
              onCommit={(nextLiteral) => saveApiKey(nextLiteral)}
              onSecretChange={(reference) => saveApiKey(reference ?? "")}
            />
          </div>
        }
      />

      <SettingsRow
        {...setting("boat-default-size")}
        title={gt`Default VM size`}
        description={gt`Hardware profile used when launching a new Boat VM.`}
        control={
          <Select
            value={boatSettings.defaultSize ?? DEFAULT_BOAT_SANDBOX_SIZE}
            disabled={!canEdit}
            onValueChange={(next) => {
              if (next === null) return;
              updateSettings({ boat: { defaultSize: next as BoatSandboxSize } });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Default VM size`}>
              <SelectValue>{(value: BoatSandboxSize) => sizeLabel(value)}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {BOAT_SANDBOX_SIZES.map((size) => (
                <SelectItem key={size} value={size}>
                  {sizeLabel(size)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        {...setting("boat-default-ttl")}
        title={gt`Default auto-stop TTL`}
        description={gt`Automatically snapshot and stop idle Boat VMs to prevent unexpected billing.`}
        control={
          <Select
            value={currentTtlValue}
            disabled={!canEdit}
            onValueChange={(next) => {
              if (next === null) return;
              updateSettings({ boat: { defaultTtlSeconds: parseTtlSelectValue(next) } });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt`Default auto-stop TTL`}
            >
              <SelectValue>{(value: string) => ttlLabel(value)}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {BOAT_TTL_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {ttlLabel(option.value)}
                </SelectItem>
              ))}
              {!hasKnownTtlOption ? (
                <SelectItem value={currentTtlValue}>{ttlLabel(currentTtlValue)}</SelectItem>
              ) : null}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        {...setting("boat-default-snapshot")}
        title={gt`Base snapshot`}
        description={gt`Optional Boat saved snapshot name (for example a snapshot with dependencies or t3 pre-installed).`}
        control={
          <div className="w-full sm:w-72">
            <DraftInput
              dir="ltr"
              value={boatSettings.defaultSnapshot}
              placeholder={gt`None (fresh Ubuntu VM)`}
              aria-label={gt`Base snapshot`}
              disabled={!canEdit}
              spellCheck={false}
              onCommit={(nextValue) => {
                updateSettings({ boat: { defaultSnapshot: nextValue.trim() } });
              }}
            />
          </div>
        }
      />
    </SettingsSection>
  );
}
