import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppServerClient } from '../src/appServer.js';
import { DesktopIpcClient } from '../src/ipc.js';

/** A stand-in for `codex app-server` over stdio that reports its own process id. */
function writeFakeCodex(path: string, tag: string): void {
  const script = [
    '#!/usr/bin/env node',
    `// ${tag}`,
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    '  const message = JSON.parse(line);',
    '  if (message.id === undefined) return;',
    "  const result = message.method === 'initialize' ? { userAgent: 'fake', platformOs: 'macos' } : { pid: process.pid };",
    "  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');",
    '});',
  ].join('\n');
  const staging = `${path}.new`;
  writeFileSync(staging, script);
  chmodSync(staging, 0o755);
  // An app update swaps the file, so the path points to a new file.
  renameSync(staging, path);
}

describe('engine refresh after a Codex update', () => {
  const clients: AppServerClient[] = [];
  afterEach(() => {
    for (const client of clients.splice(0)) client.stop();
  });

  async function pid(client: AppServerClient): Promise<number> {
    return ((await client.request('ping', {})) as { pid: number }).pid;
  }

  it('restarts the reader once the binary on disk is replaced', async () => {
    const binary = join(mkdtempSync(join(tmpdir(), 'cdm-codex-')), 'codex');
    writeFakeCodex(binary, 'v1');
    const client = new AppServerClient({ binary, clientVersion: 'test', restartOnBinaryChange: true, binaryCheckIntervalMs: 0 });
    clients.push(client);
    const first = await pid(client);
    expect(await pid(client)).toBe(first);

    writeFakeCodex(binary, 'v2');
    expect(await pid(client)).not.toBe(first);
  });

  it('keeps a process that may run turns, even after an update', async () => {
    const binary = join(mkdtempSync(join(tmpdir(), 'cdm-codex-')), 'codex');
    writeFakeCodex(binary, 'v1');
    const client = new AppServerClient({ binary, clientVersion: 'test', binaryCheckIntervalMs: 0 });
    clients.push(client);
    const first = await pid(client);
    writeFakeCodex(binary, 'v2');
    expect(await pid(client)).toBe(first);
  });
});

describe('desktop IPC availability', () => {
  it('treats a socket file left behind by the app as unavailable, and a new listener as available', async () => {
    const socketPath = join(mkdtempSync(join(tmpdir(), 'cdm-ipc-')), 'ipc.sock');
    // A router killed without cleanup leaves its socket file behind, like ChatGPT 26.1120 and later.
    const router = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => console.log('up'))`]);
    await new Promise<void>((resolve) => router.stdout.once('data', () => resolve()));
    router.kill('SIGKILL');
    await new Promise<void>((resolve) => router.once('exit', () => resolve()));

    const client = new DesktopIpcClient({ socketPath });
    await expect(client.probe()).resolves.toBe(false);
    expect(client.isAvailable()).toBe(false);

    unlinkSync(socketPath);
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      expect(client.isAvailable()).toBe(true);
      await expect(client.probe()).resolves.toBe(true);
    } finally {
      server.close();
      client.close();
    }
  });
});
