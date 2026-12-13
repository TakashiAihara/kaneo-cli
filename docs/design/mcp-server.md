# Serving Kaneo as a remote MCP server

## Goal

A remote MCP client (a Claude custom connector, used from Claude Duet) reads and writes Kaneo boards every day without anyone signing in again.

Kaneo's own MCP endpoint (`/api/mcp`) does not serve that: it issues 30-day access tokens with no refresh token, and the client registration it hands out expires with them, so the connector stops working silently every 30 days and has to be added again. It does not take an API key either. An API key does not expire, so `kaneo mcp serve` holds one and puts a fixed bearer token in front of it.

## Shape

- `kaneo mcp serve [--host 127.0.0.1] [--port 8080]` serves `POST /mcp` until the process is stopped
- every request must carry `Authorization: Bearer $KANEO_MCP_TOKEN`; the token is read from the environment only (a flag shows in the process list) and must be at least 32 characters
- Kaneo is called with the API key the rest of the CLI resolves (`KANEO_API_KEY`, the profile, ...), so writes are made as that key's user; give it a user of its own to tell its writes apart
- the transport is MCP Streamable HTTP, stateless and JSON-only: one JSON-RPC message per POST, answered in the body. No session id, no SSE stream, so `GET` is 405. Batches are refused
- the default host is the loopback address; a deployment behind a reverse proxy passes `--host 0.0.0.0`

## Tools

A fixed allowlist over the API functions the commands use:

| tool                            | what it does                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `list_workspaces`               | workspaces the key can reach                                                    |
| `list_projects`                 | projects of a workspace                                                         |
| `list_tasks`                    | tasks of a project, optionally by status or priority                            |
| `get_task`                      | one task in full, by id or by project and number                                |
| `create_task`                   | a new task                                                                      |
| `update_task`                   | title, description, status, priority, due date, assignee; only the fields given |
| `list_comments` / `add_comment` | comments on a task                                                              |
| `search`                        | tasks, comments and activities in a workspace                                   |
| `list_labels` / `attach_label`  | workspace labels                                                                |
| `link_tasks`                    | a relation between two tasks                                                    |

Arguments are checked against a zod schema (unknown keys refused) before any request is made. A failure from Kaneo comes back as a tool result with `isError: true`, so the model can read it and correct itself.

## Options not taken

- passing the command line through (one `kaneo` tool taking argv): it would cover every command, but commands read local files and stdin, run configured hooks, and take `--api-url` / `--api-key`, so a remote caller could read the host's files or send the key elsewhere. Closing that would be a deny list over flags, which grows with every command
- OAuth: it is what Kaneo's own endpoint has, and the expiry is the problem this exists to avoid
- the MCP TypeScript SDK: the stateless JSON subset of the transport is a small handler, and the SDK would pull in an HTTP framework the single binary does not otherwise need

## Not covered

- tools beyond the table (time entries, custom fields, integrations, notifications)
- Origin validation: the transport asks for it against DNS rebinding, which needs a browser to send the credential on its own; the bearer token is a header only the caller sets
