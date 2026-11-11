// RFC 9457 problem details for every HTTP error.

import type { ErrorHandler, NotFoundHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type ErrorCode, LiteblobError } from "../contracts";

const STATUS: Record<ErrorCode, [ContentfulStatusCode, string]> = {
  INVALID: [400, "Invalid request"],
  UNAUTHORIZED: [401, "Unauthorized"],
  NOT_FOUND: [404, "Not found"],
  ALREADY_EXISTS: [409, "Already exists"],
  CONFLICT: [412, "Version conflict"],
  TOO_LARGE: [413, "Too large"],
  UNSUPPORTED_MEDIA_TYPE: [415, "Unsupported media type"],
  PRECONDITION_REQUIRED: [428, "Precondition required"],
};

export function problem(
  error: LiteblobError,
  headers: Record<string, string> = {},
): Response {
  const [status, title] = STATUS[error.code];
  const body = {
    type: "about:blank",
    title,
    status,
    detail: error.message,
    code: error.code,
    ...(error.currentVersion === undefined
      ? {}
      : { current_version: error.currentVersion }),
  };
  const extra: Record<string, string> =
    error.code === "UNAUTHORIZED" && !("WWW-Authenticate" in headers)
      ? { "WWW-Authenticate": 'Bearer realm="liteblob"' }
      : {};
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/problem+json",
      ...extra,
      ...headers,
    },
  });
}

export const onError: ErrorHandler = (error) => {
  if (error instanceof LiteblobError) return problem(error);
  console.error("unhandled error", error);
  return new Response(
    JSON.stringify({
      type: "about:blank",
      title: "Internal error",
      status: 500,
      code: "INTERNAL",
    }),
    { status: 500, headers: { "Content-Type": "application/problem+json" } },
  );
};

export const notFound: NotFoundHandler = () =>
  problem(new LiteblobError("NOT_FOUND", "No such route"));
