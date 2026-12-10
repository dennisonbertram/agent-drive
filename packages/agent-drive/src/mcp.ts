import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AgentDriveClient } from './client.js';
import {
  resolveConnection,
  resolveDriveId,
  driveKeyEnvironmentName,
  keysForOrigin,
  machineName,
} from './config.js';
import { reportEnvBackupsInBackground } from './credentials.js';
import { autoSealHeldKeys, sealClientWithDeadline } from './account-seal.js';
import { createMcpServer } from './mcp-server.js';

export { createMcpServer, serveRemoteMcp } from './mcp-server.js';
export type { McpServerOptions } from './mcp-server.js';

export async function runMcp() {
  const connection = await resolveConnection();
  const saved = connection.config;
  reportEnvBackupsInBackground(connection.apiUrl, connection.apiKey);
  const apiOrigin = new URL(connection.apiUrl).origin;
  // One resolver for tools and sealing alike: env per drive, then the saved key — but only
  // when its recorded origin is this API's, so a foreign key is never served or sealed.
  const driveKey = (driveId: string) =>
    process.env[driveKeyEnvironmentName(driveId)]?.trim() ||
    process.env.AGENT_DRIVE_KEY?.trim() ||
    keysForOrigin(saved, apiOrigin)[driveId];
  const client = new AgentDriveClient({
    apiUrl: connection.apiUrl,
    apiKey: connection.apiKey,
    machine: machineName(),
    driveKey,
  });
  const server = createMcpServer(client, (driveId) =>
    resolveDriveId(driveId, saved, connection.apiUrl),
  );
  // Stdio connects first: sealing is background work and must never delay MCP startup. It
  // resolves keys per drive through the very same resolver the tools use.
  await server.connect(new StdioServerTransport());
  const seal = sealClientWithDeadline(connection.apiUrl, connection.apiKey, machineName());
  void autoSealHeldKeys({
    client: seal.client,
    config: saved,
    force: true,
    resolveKey: driveKey,
    deadline: seal.deadline,
    deadlineAt: seal.deadlineAt,
    warn: (line) => process.stderr.write(`${line}\n`),
  });
}
