import assert from "node:assert/strict";
import { test } from "node:test";
import { TURNOVER_TYPES, canBeStolen } from "./game-state.ts";

test("only a live-ball turnover can be stolen", () => {
  assert.deepEqual(TURNOVER_TYPES.map(t => t[0]).filter(k => canBeStolen([k])), ["bad_pass", "ball_handling", "other"]);
  assert.equal(canBeStolen([]), true, "no type recorded: still ask");
  assert.equal(canBeStolen(undefined), true);
});
