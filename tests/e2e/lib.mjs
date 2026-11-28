// Helpers shared by every E2E check file. Checks only talk to the Worker over
// HTTP (or MCP), exactly as a real client would.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

export { assert };

export const unique = (prefix) => `${prefix}-${randomBytes(4).toString("hex")}`;

/** Builds the context passed to every check. */
export function context({ url, adminSecret }) {
  const base = url.replace(/\/$/, "");

  async function request(
    path,
    { method = "GET", token, headers = {}, body, json, redirect } = {},
  ) {
    const init = { method, headers: { ...headers }, redirect };
    if (token) init.headers.Authorization = `Bearer ${token}`;
    if (json !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(json);
    } else if (body !== undefined) {
      init.body = body;
    }
    return fetch(`${base}${path}`, init);
  }

  const admin = (path, options = {}) =>
    request(path, { ...options, token: adminSecret });

  return {
    url: base,
    adminSecret,
    request,
    admin,

    /** Creates a blob with a unique name and returns the name. */
    async createBlob(prefix = "e2e") {
      const name = unique(prefix);
      const response = await admin("/v1/admin/blobs", {
        method: "POST",
        json: { name },
      });
      assert.equal(
        response.status,
        201,
        `create blob: ${await response.text()}`,
      );
      return name;
    },

    /** Connects a blob and returns { id, token, install_command }. The token only works for that blob. */
    async connect(blob, label = unique("connection")) {
      const response = await admin(`/v1/admin/blobs/${blob}/connections`, {
        method: "POST",
        json: { label },
      });
      assert.equal(
        response.status,
        201,
        `connect blob: ${await response.clone().text()}`,
      );
      const body = await response.json();
      return {
        id: body.connection.id,
        token: body.token,
        install_command: body.install_command,
      };
    },

    /** Asserts an RFC 9457 problem response with the given status and code. */
    async expectProblem(response, status, code) {
      const text = await response.text();
      assert.equal(
        response.status,
        status,
        `expected ${status} ${code}, got ${response.status}: ${text}`,
      );
      assert.match(
        response.headers.get("content-type") ?? "",
        /application\/problem\+json/,
      );
      const body = JSON.parse(text);
      assert.equal(body.code, code);
      return body;
    },
  };
}
