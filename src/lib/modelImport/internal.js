// Internal loopback call helpers for the model-import core. Mirrors the
// private helpers in src/app/api/models/test/ping.js (kept in sync by hand;
// don't import from there — this module must stay usable outside a request
// context, e.g. from the future daily auto-import job).
//
// Auth is the CLI token only: never attach an API key. The dashboard guard
// accepts a valid x-9r-cli-token on deny-by-default /api/* paths, and the
// candidate-listing route (GET /api/providers/[id]/models) is not
// local-only — so no Bearer api key is needed or sent.
import { UPDATER_CONFIG } from "@/shared/constants/config";
import { getConsistentMachineId } from "@/shared/utils/machineId";

const CLI_TOKEN_SALT = "9r-cli-auth";

export function internalBaseUrl() {
  return `http://127.0.0.1:${process.env.PORT || UPDATER_CONFIG.appPort}`;
}

export async function getInternalHeaders() {
  return {
    "Content-Type": "application/json",
    "x-9r-cli-token": await getConsistentMachineId(CLI_TOKEN_SALT),
  };
}
