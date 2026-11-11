import { assert } from "../lib.mjs";

const unknownToken = `lb_0123456789abcdef_${"a".repeat(43)}`;

export const checks = [
  {
    name: "auth: unknown tokens get 401 before any input validation",
    async run(ctx) {
      for (const [method, path] of [
        ["GET", "/v1/blobs/Not_A_Blob/entries"],
        ["GET", "/v1/blobs/missing/entries/a//b"],
        ["PUT", "/v1/blobs/missing/entries/bad%20path"],
        ["GET", "/v1/search?q="],
        ["GET", "/v1/blobs/missing/search?q="],
      ]) {
        const response = await ctx.request(path, {
          method,
          token: unknownToken,
          headers: method === "PUT" ? { "If-None-Match": "*" } : {},
          ...(method === "PUT" ? { body: "x" } : {}),
        });
        const body = await ctx.expectProblem(response, 401, "UNAUTHORIZED");
        assert.equal(body.status, 401, `${method} ${path}`);
      }
    },
  },
];
