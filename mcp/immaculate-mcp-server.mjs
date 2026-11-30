#!/usr/bin/env node
/**
 * Immaculate SDK Agent Builder — Zero-Dependency Model Context Protocol (MCP) Stdio Server.
 *
 * Exposes Arobi Assurance governed execution, poison-resistant Familiar MemoryVault
 * (Spherical Quarantine + Overlap-Weighted Hybrid RRF k=60), standalone RFC 6962
 * offline verification, Gno.land AnchorCheckpoint tx generation, and cross-harness
 * Whisper Agent Bus handoffs over standard JSON-RPC 2.0 stdio so Claude, Antigravity,
 * Ullumii, gnosh.ai, and gnomcp clients can call the SDK natively.
 */

import readline from 'node:readline';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOOLS, createGovernedState, handleToolCall } from './governed-tools.mjs';

const state = createGovernedState();




const SERVER_INFO = {
  name: 'immaculate-sdk-agent-mcp',
  version: '1.1.0',
};

if (process.argv.includes('--print-gnosh-mcp')) {
  const scriptPath = fileURLToPath(import.meta.url);
  const cfg = {
    command: 'node',
    args: [scriptPath],
    env: {
      IMMACULATE_AGENT_ID: process.env.IMMACULATE_AGENT_ID || 'gnosh-familiar',
    },
  };
  console.log(`gnosh mcp add-json immaculate-sdk '${JSON.stringify(cfg)}'`);
  process.exit(0);
}





// In-memory governed Familiar MemoryVault & Assurance Session for live MCP turns











function send(msg) {
  if (!process.stdout.writable) return;
  try {
    process.stdout.write(JSON.stringify(msg) + '\n');
  } catch {
    // Ignore broken pipe during harness teardown.
  }
}

let shuttingDown = false;
function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    rl.close();
  } catch {
    // Ignore close races.
  }
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
process.stdin.on('error', (err) => {
  if (!err || err.code === 'EOF' || err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
    gracefulShutdown();
    return;
  }
  gracefulShutdown();
});
process.stdout.on('error', (err) => {
  if (!err || err.code === 'EPIPE' || err.code === 'EOF' || err.code === 'ERR_STREAM_DESTROYED') {
    gracefulShutdown();
    return;
  }
  gracefulShutdown();
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => {
  if (!shuttingDown) {
    shuttingDown = true;
    process.exitCode = 0;
  }
});
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
    return;
  }

  const { id, method, params } = req;
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: SERVER_INFO,
          capabilities: { tools: {} },
        },
      });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'shutdown') {
      send({ jsonrpc: '2.0', id, result: null });
      setImmediate(gracefulShutdown);
    } else if (method === 'exit') {
      gracefulShutdown();
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const data = await handleToolCall(state, params?.name, params?.arguments || {});
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
        },
      });
    } else if (id !== undefined && id !== null) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    if (id !== undefined && id !== null) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(err.message || err) } });
    }
  }
});
