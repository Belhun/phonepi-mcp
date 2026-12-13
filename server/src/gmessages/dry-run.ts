const DRY_RUN_TOOLS = new Set(["send_message", "react_to_message"]);

/** Coerce dry_run before it is forwarded. Invalid values throw so they cannot send. */
export function coerceDryRun(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) throw new Error("invalid dry_run");
    return value !== 0;
  }
  if (typeof value === "string") {
    switch (value.trim().toLowerCase()) {
      case "":
      case "false":
      case "0":
      case "no":
      case "off":
        return false;
      case "true":
      case "1":
      case "yes":
      case "on":
        return true;
      default:
        throw new Error("invalid dry_run");
    }
  }
  throw new Error("invalid dry_run");
}

export function applyDryRun(
  openmessageTool: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  if (!DRY_RUN_TOOLS.has(openmessageTool) || !Object.prototype.hasOwnProperty.call(args, "dry_run")) {
    return args;
  }
  return { ...args, dry_run: coerceDryRun(args.dry_run) };
}
