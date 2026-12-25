import { writeSync } from "node:fs";
import { apiKey, type App } from "./app";
import { noArgs, type Command, type RunContext } from "./args";
import { handle, MCP_PATH } from "../mcp/server";
import { listWorkspaces } from "../api/kaneo";

// Long enough that guessing it is not the cheap way in.
const MIN_TOKEN_LENGTH = 32;

export const mcpCommand: Command<App> = {
  name: "mcp",
  short: "Serve Kaneo as a remote MCP server",
  children: [
    {
      name: "serve",
      short: "Serve the Kaneo tools over MCP (Streamable HTTP) until stopped",
      long:
        "Serve a fixed set of Kaneo tools (workspaces, members, projects, columns,\n" +
        `tasks, comments, search, labels, relations) as a remote MCP server at ${MCP_PATH}.\n\n` +
        "Every request must carry `Authorization: Bearer <token>`, where the token\n" +
        `is KANEO_MCP_TOKEN (at least ${MIN_TOKEN_LENGTH} characters). The server calls Kaneo\n` +
        "with the configured API key, which does not expire, so a client given the\n" +
        "token never has to sign in again.",
      args: noArgs("kaneo mcp serve"),
      flags: [
        { name: "host", type: "string", usage: "address to listen on", defaultValue: "127.0.0.1" },
        { name: "port", type: "string", usage: "port to listen on", defaultValue: "8080" },
      ],
      run: async ({ flags, app }: RunContext<App>) => {
        apiKey(app);
        const token = process.env.KANEO_MCP_TOKEN ?? "";
        // Printable ASCII without spaces: a value with a trailing newline from a
        // secret file would start the server and then match no header ever sent.
        if (token.length < MIN_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(token)) {
          throw new Error(
            `KANEO_MCP_TOKEN must be set to at least ${MIN_TOKEN_LENGTH} printable characters, with no whitespace`,
          );
        }
        const portText = String(flags.port);
        const port = Number(portText);
        if (!/^\d+$/.test(portText) || port > 65535) throw new Error(`invalid --port ${JSON.stringify(portText)}`);
        // A key that is refused fails the start, not every tool call after it.
        await listWorkspaces();

        const server = Bun.serve({ hostname: String(flags.host), port, fetch: (req, srv) => handle(req, token, srv) });
        writeSync(2, `kaneo: MCP server listening on ${new URL(MCP_PATH, server.url)}\n`);
        // Runs until the process is stopped; run() returning would exit it.
        // SIGTERM and SIGINT let the calls in flight finish first.
        await new Promise<void>((resolve) => {
          const stop = () => void server.stop().then(resolve);
          process.once("SIGTERM", stop);
          process.once("SIGINT", stop);
        });
      },
    },
  ],
};
