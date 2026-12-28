import { z } from "zod";

/**
 * MCP-side transport parameter shared by every tool wrapped in
 * `withT`: the DEFAULT local session unless exactly one of
 * `machine` / `remote` / `session` is given, explicitly. The three
 * name different places a command could run (a saved SSH machine, an
 * SSH target, a named LOCAL session), so they are mutually exclusive
 * — at most one, validated with a message that says so.
 */
export const TransportSchema = z
  .object({
    machine: z
      .string()
      .min(1)
      .optional()
      .describe("Registered machine label/id — run there"),
    remote: z
      .string()
      .min(1)
      .optional()
      .describe("SSH target — run on a remote herdr session"),
    session: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Named LOCAL herdr session (`herdr --session <name>`) — run there instead of the default session",
      ),
  })
  .refine((v) => [v.machine, v.remote, v.session].filter(Boolean).length <= 1, {
    message:
      "machine, remote and session are mutually exclusive — pass at most one",
  });

export type TransportParams = z.infer<typeof TransportSchema>;

export function toTransport(v: TransportParams | undefined) {
  return (
    pick(
      "machine",
      v?.machine,
      (label) => ({ kind: "machine", label }) as const,
    ) ??
    pick(
      "remote",
      v?.remote,
      (sshTarget) => ({ kind: "remote", sshTarget }) as const,
    ) ??
    pick("session", v?.session, (name) => ({ kind: "session", name }) as const)
  );
}

function pick<T, R>(
  name: string,
  value: T | undefined,
  make: (v: T) => R,
): R | undefined {
  // An empty string is NOT "not given": it builds its kind, and the spec
  // layer's nonEmptyText refuses it — never a silent run on the default session.
  if (value === undefined || value === null) return undefined;
  void name;
  return make(value);
}
