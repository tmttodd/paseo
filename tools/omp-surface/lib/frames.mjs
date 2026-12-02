import { spawn } from "node:child_process";

const V2_FRAME_BYTES = 1024 * 1024;
const V2_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const V2_CHUNK_BYTES = 256 * 1024;
const V2_BASE64_CHARS = Math.ceil(V2_CHUNK_BYTES / 3) * 4;
const V2_MAX_CHUNKS = Math.ceil(V2_REASSEMBLED_BYTES / V2_CHUNK_BYTES);

/** The same predicate Paseo uses before it negotiates the chunked transport. */
export function supportsProtocolV2(ready) {
  return (
    ready?.type === "ready" &&
    Array.isArray(ready.supportedProtocolVersions) &&
    ready.supportedProtocolVersions.includes(2) &&
    ready.maxFrameBytes === V2_FRAME_BYTES &&
    ready.maxReassembledFrameBytes === V2_REASSEMBLED_BYTES
  );
}

function objectFrame(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function chunkHeader(frame) {
  const { chunkId, index, count, byteLength, data } = frame;
  if (
    typeof chunkId !== "string" ||
    chunkId.length === 0 ||
    chunkId.length > 128 ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 2 ||
    count > V2_MAX_CHUNKS ||
    index >= count ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < V2_FRAME_BYTES ||
    byteLength > V2_REASSEMBLED_BYTES ||
    typeof data !== "string" ||
    data.length === 0
  ) {
    return null;
  }
  return { id: chunkId, index, count, byteLength, data };
}

function chunkBytes(data) {
  if (data.length > V2_BASE64_CHARS) return null;
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength > V2_CHUNK_BYTES || bytes.toString("base64") !== data) return null;
  return bytes;
}

/**
 * Line-delimited JSON decoder with the optional v2 chunked frame transport.
 * It mirrors packages/server/src/server/agent/providers/jsonl-frame-decoder.ts
 * so the probe exercises the same framing the provider does.
 */
export class FrameDecoder {
  constructor(receiver) {
    this.receiver = receiver;
    this.lineBuffer = "";
    this.assembly = null;
  }

  write(text) {
    this.lineBuffer += text;
    let newline = this.lineBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.lineBuffer.slice(0, newline).replace(/\r$/, "");
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (line.trim()) this.consumeLine(line);
      newline = this.lineBuffer.indexOf("\n");
    }
  }

  consumeLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.receiver.problem("invalid-json", { error, line });
      return;
    }
    const frame = objectFrame(parsed);
    if (!frame) return;
    if (frame.type !== "rpc_chunk") {
      this.receiver.frame(frame);
      return;
    }
    this.consumeChunk(frame);
  }

  consumeChunk(frame) {
    const header = chunkHeader(frame);
    if (!header) {
      this.drop("invalid-chunk", frame);
      return;
    }
    const bytes = chunkBytes(header.data);
    if (!bytes) {
      this.drop("invalid-base64");
      return;
    }
    if (!this.assembly) {
      if (header.index !== 0) {
        this.receiver.problem("out-of-order-chunk");
        return;
      }
      this.assembly = {
        id: header.id,
        count: header.count,
        byteLength: header.byteLength,
        parts: [],
        bytes: 0,
      };
    }
    const assembly = this.assembly;
    if (
      assembly.id !== header.id ||
      assembly.count !== header.count ||
      assembly.byteLength !== header.byteLength ||
      assembly.parts.length !== header.index
    ) {
      this.drop("out-of-order-chunk");
      return;
    }
    assembly.parts.push(bytes);
    assembly.bytes += bytes.byteLength;
    if (assembly.bytes > assembly.byteLength) {
      this.drop("chunk-length-mismatch");
      return;
    }
    if (assembly.parts.length < assembly.count) return;
    this.assembly = null;
    if (assembly.bytes !== assembly.byteLength) {
      this.receiver.problem("chunk-length-mismatch");
      return;
    }
    this.finishAssembly(assembly.parts);
  }

  finishAssembly(parts) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
      const frame = objectFrame(JSON.parse(text));
      if (frame) this.receiver.frame(frame);
      else this.receiver.problem("invalid-chunk-payload");
    } catch (error) {
      this.receiver.problem("invalid-chunk-payload", error);
    }
  }

  drop(problem, detail) {
    this.assembly = null;
    this.receiver.problem(problem, detail);
  }
}

/**
 * A minimal OMP RPC client. It sends one JSON object per line and resolves a
 * request from the matching `{ type: "response", id }` frame. It is deliberately
 * dependency-free so the probe can run against any OMP binary.
 */
export class JsonlRpcClient {
  constructor({ command, args = [], cwd, env, defaultTimeoutMs = 30_000 }) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.child = null;
    this.frames = [];
    this.problems = [];
    this.stderr = "";
    this.pending = new Map();
    this.nextId = 1;
    this.exited = false;
    this.exitError = null;
    this.decoder = new FrameDecoder({
      frame: (frame) => this.handleFrame(frame),
      problem: (problem, detail) => this.problems.push({ problem, detail }),
    });
  }

  start() {
    this.child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.decoder.write(chunk));
    this.child.stdin.on("error", (error) => this.failAll(error));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
      if (this.stderr.length > 16_384) this.stderr = this.stderr.slice(-16_384);
    });
    this.child.on("error", (error) => this.failAll(error));
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitError = new Error(
        `OMP exited code=${code ?? "null"} signal=${signal ?? "null"}\n${this.stderr}`,
      );
      this.failAll(this.exitError);
    });
    return this;
  }

  handleFrame(frame) {
    this.frames.push(frame);
    if (frame.type === "response" && typeof frame.id === "string") {
      const pending = this.pending.get(frame.id);
      if (pending) {
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        pending.resolve(frame);
      }
    }
  }

  waitForReady(timeoutMs = 20_000) {
    const existing = this.frames.find((frame) => frame.type === "ready");
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = () => {
        if (this.exited) {
          reject(this.exitError ?? new Error("OMP exited before ready"));
          return;
        }
        const ready = this.frames.find((frame) => frame.type === "ready");
        if (ready) {
          resolve(ready);
          return;
        }
        if (Date.now() - started > timeoutMs) {
          reject(new Error(`Timed out waiting for OMP ready after ${timeoutMs}ms`));
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    });
  }

  request(command, timeoutMs = this.defaultTimeoutMs) {
    if (this.exited) return Promise.reject(this.exitError ?? new Error("OMP is closed"));
    const id = `req_${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${command.type}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    });
  }

  failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async close() {
    if (!this.child || this.exited) return;
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    const exited = await Promise.race([
      new Promise((resolve) => this.child.once("exit", () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 2_000)),
    ]);
    if (!exited) {
      this.child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!this.exited) this.child.kill("SIGKILL");
    }
  }
}
