/** Accounts shaped like `api.accounts()` output, for the rotation tests. */

import type { AccountInfo, AccountLimitInfo } from "@prifly/extension-api";

const HOUR = 3_600_000;

export function limit(
  label: string,
  usedPercent: number,
  resetsAt: number | null = null,
  title = label,
): AccountLimitInfo {
  return { label, title, usedPercent, resetsAt, windowMs: label === "5h" ? 5 * HOUR : 168 * HOUR };
}

/** A local login with the 5-hour and weekly limits at the given percentages. */
export function account(
  id: string,
  options: {
    five?: number;
    week?: number;
    extra?: AccountLimitInfo[];
    readAt?: number | null;
    resetsAt?: number | null;
    label?: string;
    email?: string;
    machineId?: string | null;
    configDir?: string | null;
    refused?: boolean;
  } = {},
): AccountInfo {
  const readAt = options.readAt === undefined ? 1_000 : options.readAt;
  return {
    id,
    email: options.email ?? `${id}@example.com`,
    label: options.label ?? id,
    machineId: options.machineId ?? null,
    configDir: options.configDir ?? null,
    refused: options.refused ?? false,
    startsNewSessions: false,
    readAt,
    limits:
      readAt === null
        ? []
        : [
            limit("5h", options.five ?? 0, options.resetsAt ?? null, "5-hour session"),
            limit("7d", options.week ?? 0, options.resetsAt ?? null, "Weekly, all models"),
            ...(options.extra ?? []),
          ],
    freeResets: null,
  };
}
