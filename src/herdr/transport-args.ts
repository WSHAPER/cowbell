import { parseOrThrow as v } from "../parse.js";
import * as sc from "./schemas.js";
import type { Spec } from "./spec.js";

/**
 * Where a command runs. LOCAL (the default session) is the default
 * everywhere; the other kinds are OPT-IN per call, never a silent
 * fallback — mixing places silently is how fleets get lost, so the
 * caller must say so explicitly every time. A remote herdr session's
 * workspaces/agents are invisible in the local UI (`machine`, a saved
 * SSH machine; `remote`, an SSH target); so are those of a NAMED
 * session of THIS machine (`session`) in the default session's UI.
 */
export type Transport =
  | { kind: "machine"; label: string }
  | { kind: "remote"; sshTarget: string }
  | { kind: "session"; name: string };

/**
 * The CLI global of each kind, as `herdr --help` (0.9.5) documents
 * them: `--machine <label-or-id>`, `--remote <target>`, and the
 * usage form `herdr --session <name> [options]` (`--session <name>`,
 * "Use or create a named persistent session").
 */
const TRANSPORT_FLAG = {
  machine: "--machine",
  remote: "--remote",
  session: "--session",
} as const;

/** The value each kind hands to its global — exhaustive by kind. */
function valueOf(t: Transport): string {
  switch (t.kind) {
    case "machine":
      return t.label;
    case "remote":
      return t.sshTarget;
    case "session":
      return t.name;
  }
}

/** Insert the transport globals after the binary name. */
export function withTransport(spec: Spec, t?: Transport): Spec {
  if (!t) return spec;
  t = v("withTransport", sc.transport, t);
  const [binMaybe, ...rest] = spec.argv;
  const bin = binMaybe ?? "herdr";
  return {
    argv: [bin, TRANSPORT_FLAG[t.kind], valueOf(t), ...rest],
    surface: spec.surface,
  };
}
