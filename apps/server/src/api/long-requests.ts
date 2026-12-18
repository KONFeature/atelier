import { Elysia } from "elysia";

/** Requests whose response may stay silent longer than Bun's idle timeout
 * (Elysia's default, 30 s): an MCP call's SSE response says nothing until its
 * tool returns (`exec` up to 600 s, `get_sandbox` waits up to 50 s, the admin
 * tools build images), and the HTTP `exec` route answers once its command
 * ends. Bun resets such a connection at the timeout, response pending or not. */
export function isLongRequest(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname === "/mcp/admin" ||
    /^\/v1\/sandboxes\/[^/]+\/exec$/.test(pathname)
  );
}

/** Lifts the idle timeout for those requests only (`server.timeout(req, 0)`),
 * so every other connection keeps it. */
export const longRequests = new Elysia({ name: "long-requests" }).onRequest(
  ({ request, server }) => {
    if (isLongRequest(new URL(request.url).pathname)) {
      server?.timeout(request, 0);
    }
  },
);
