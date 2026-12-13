# Serving Kaneo as a remote MCP server

## Goal

A remote MCP client (a Claude custom connector, used from Claude Duet) reads and writes Kaneo boards every day without anyone signing in again.

Kaneo's own MCP endpoint (`/api/mcp`) does not serve that: it issues 30-day access tokens with no refresh token, and the client registration it hands out expires with them, so the connector stops working silently every 30 days and has to be added again. It does not take an API key either. An API key does not expire, so `kaneo mcp serve` holds one and puts a fixed bearer token in front of it.

## Shape

- `kaneo mcp serve [--host 127.0.0.1] [--port 8080]` serves `POST /mcp` until SIGTERM or SIGINT, which let the calls in flight finish
- every request must carry `Authorization: Bearer $KANEO_MCP_TOKEN` (the scheme in any case); the token is read from the environment only (a flag shows in the process list) and must be at least 32 printable characters with no whitespace, so a value read from a file with its trailing newline is refused at start rather than matching no request
- Kaneo is called with the API key the rest of the CLI resolves (`KANEO_API_KEY`, the profile, ...). The start lists the key's workspaces once, so a refused key fails the start instead of every call. Writes are made as that key's user, and the token reaches everything that user can: the only scoping is to give the server a user of its own, added only to the workspaces it should touch
- the transport is MCP Streamable HTTP, stateless and JSON-only: one JSON-RPC message per POST, answered in the body. No session id, no SSE stream, so `GET` is 405
- protocol versions 2025-11-25 and 2025-06-18; 2025-03-26 is not offered because it allowed JSON-RPC batches, which are refused. A request whose `MCP-Protocol-Version` header names another version is refused with 400
- a request that carries an `Origin` header is refused with 403: a connector calls from a server and sends none, so one that does came through a browser, which the transport says to refuse unless the origin is allowed
- every tool call and every refused token is one line on stderr (`kaneo mcp: <tool> ok|error <ms>ms`), so a client that stopped calling or a caller guessing the token shows in the log
- the default host is the loopback address; a deployment behind a reverse proxy in a container passes `--host 0.0.0.0`. TLS is the proxy's job

## Tools

A fixed allowlist over the API functions the commands use:

| tool                            | what it does                                                                                  | reads only |
| ------------------------------- | --------------------------------------------------------------------------------------------- | ---------- |
| `list_workspaces`               | workspaces the key can reach                                                                  | yes        |
| `list_members`                  | members of a workspace (the ids `assigneeId` takes)                                           | yes        |
| `list_projects`                 | projects of a workspace                                                                       | yes        |
| `list_columns`                  | columns of a project (a column's slug is a status)                                            | yes        |
| `list_tasks`                    | tasks of a project, optionally by status or priority                                          | yes        |
| `get_task`                      | one task in full, by id or by project and number                                              | yes        |
| `create_task`                   | a new task                                                                                    | no         |
| `update_task`                   | status, title, description, priority, due date, assignee; only the fields given, status first | no         |
| `list_comments` / `add_comment` | comments on a task                                                                            | yes / no   |
| `search`                        | tasks, comments and activities in a workspace                                                 | yes        |
| `list_labels` / `attach_label`  | workspace labels                                                                              | yes / no   |
| `link_tasks`                    | a relation between two tasks                                                                  | no         |

- arguments are checked against a zod schema (unknown keys refused) before any request is made. Every input schema is a flat object: a union would become a top-level `anyOf`, which tool schemas for Claude do not take
- the "reads only" column is sent as the `readOnlyHint` annotation
- a failure from Kaneo comes back as a tool result with `isError: true`, so the model can read it and correct itself. `update_task` writes one field per request, as `task update` does (`PUT /task/{id}` needs every field), and a failure part-way names the field that failed and those already written

## Options not taken

- passing the command line through (one `kaneo` tool taking argv): it would cover every command, but commands read local files and stdin, run configured hooks, and take `--api-url` / `--api-key`, so a remote caller could read the host's files or send the key elsewhere. Closing that would be a deny list over flags, which grows with every command
- OAuth: it is what Kaneo's own endpoint has, and the expiry is the problem this exists to avoid
- the MCP TypeScript SDK: the stateless JSON subset of the transport is a small handler, and the SDK would pull in an HTTP framework the single binary does not otherwise need
- a fixed `idleTimeout` on the server (at most 255 s): a tool call has no upper bound (a 60 s rate-limit budget plus one `--timeout` per request to Kaneo, and a board reads every page), so any fixed value can be too short. The server keeps Bun's default of 10 s and lifts it with `server.timeout(req, 0)` once a request has the token, so a caller without it cannot hold a connection open. Measured on Bun 1.4.0: the default cuts a request without a body (curl GET, a POST without a body, a fetch from another process) at 12 s, and did not cut a POST with a body at 14, 25 or 40 s. A tool call is such a POST, so it was not cut, but that rests on behaviour Bun does not document. A test holds a 14 s call answering across upgrades, and a unit test holds the lift after the token check

## Not covered

- the CLI's own write guards: the refusal to write to an archived project without `--allow-archived`, `required_links`, and the duplicate-reference check on `task create`. They live in the commands and the local config, and the server runs where that config is not (a container). `list_projects` shows each project's `archivedAt`, so the model can see an archived project before writing to it
- tools beyond the table (time entries, custom fields, integrations, notifications, comment edits, label detach, relation removal, a task's start date)
- results are not capped in size: a board's tasks or a search's results come back whole
