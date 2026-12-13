import { writeSync } from "node:fs";
import { apiKey, type App } from "./app";
import { noArgs, type Command, type RunContext } from "./args";
import { handle, MCP_PATH } from "../mcp/server";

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
        "Serve a fixed set of Kaneo tools (workspaces, projects, tasks, comments,\n" +
        `search, labels, relations) as a remote MCP server at ${MCP_PATH}.\n\n` +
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
        if (token.length < MIN_TOKEN_LENGTH) {
          throw new Error(`KANEO_MCP_TOKEN must be set to at least ${MIN_TOKEN_LENGTH} characters`);
        }
        const port = Number(flags.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid --port ${flags.port}`);

        const server = Bun.serve({ hostname: String(flags.host), port, fetch: (req) => handle(req, token) });
        writeSync(2, `kaneo: MCP server listening on http://${server.hostname}:${server.port}${MCP_PATH}\n`);
        // Runs until the process is stopped; run() returning would exit it.
        await new Promise(() => {});
      },
    },
  ],
};
