import assert from "node:assert/strict";
import test from "node:test";
import { applyDryRun, coerceDryRun } from "./dry-run.ts";

const cases: Array<{ name: string; in: unknown; omit?: boolean; want?: boolean; wantErr?: boolean }> = [
  { name: "omitted", in: undefined, omit: true, want: false },
  { name: "null", in: null, want: false },
  { name: "empty", in: "", want: false },
  { name: "bool true", in: true, want: true },
  { name: "bool false", in: false, want: false },
  { name: "true", in: "true", want: true },
  { name: "false", in: "false", want: false },
  { name: "yes", in: "yes", want: true },
  { name: "on", in: "on", want: true },
  { name: "1", in: "1", want: true },
  { name: "0", in: "0", want: false },
  { name: "number 1", in: 1, want: true },
  { name: "number 0", in: 0, want: false },
  { name: "number 2", in: 2, want: true },
  { name: "array", in: ["yes"], wantErr: true },
  { name: "object", in: { on: true }, wantErr: true },
];

for (const tc of cases) {
  test(`dry_run ${tc.name}`, () => {
    const args: Record<string, unknown> = { phone_number: "+15551230000", message: "hi" };
    if (!tc.omit) args.dry_run = tc.in;
    if (tc.wantErr) {
      assert.throws(() => applyDryRun("send_message", args));
      return;
    }
    const out = applyDryRun("send_message", args);
    if (tc.omit) {
      assert.equal(Object.prototype.hasOwnProperty.call(out, "dry_run"), false);
      return;
    }
    assert.equal(out.dry_run, tc.want);
    assert.equal(coerceDryRun(tc.in), tc.want);
  });
}
