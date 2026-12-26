import { createFileRoute } from "@tanstack/react-router";

import { BoatDashboardPage, type BoatDashboardSearch } from "../components/boat/BoatDashboardPage";

export const Route = createFileRoute("/_chat/boat")({
  validateSearch: (raw: Record<string, unknown>): BoatDashboardSearch => ({
    sandbox: typeof raw.sandbox === "string" && raw.sandbox.trim() ? raw.sandbox.trim() : undefined,
    parent: typeof raw.parent === "string" && raw.parent.trim() ? raw.parent.trim() : undefined,
  }),
  component: BoatDashboardPage,
});
