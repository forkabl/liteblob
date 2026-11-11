import { assert } from "../lib.mjs";

export const checks = [
  {
    name: "health: liveness and unknown routes",
    async run(ctx) {
      const health = await ctx.request("/healthz");
      assert.equal(health.status, 200);
      await ctx.expectProblem(await ctx.request("/nope"), 404, "NOT_FOUND");
    },
  },
];
