import test from "node:test";
import assert from "node:assert/strict";
import { FrameDecoder, supportsProtocolV2 } from "../lib/frames.mjs";

test("decoder yields one frame per line and tolerates CRLF", () => {
  const frames = [];
  const problems = [];
  const decoder = new FrameDecoder({
    frame: (frame) => frames.push(frame),
    problem: (problem) => problems.push(problem),
  });
  decoder.write('{"type":"ready"}\r\n{"type":"response","id":"req_1"}\n');
  assert.deepEqual(frames, [{ type: "ready" }, { type: "response", id: "req_1" }]);
  assert.deepEqual(problems, []);
});

test("decoder ignores blank lines and non-object JSON", () => {
  const frames = [];
  const problems = [];
  const decoder = new FrameDecoder({
    frame: (frame) => frames.push(frame),
    problem: (problem) => problems.push(problem),
  });
  decoder.write('\n  \n[1,2,3]\n{"type":"ready"}\n');
  assert.deepEqual(frames, [{ type: "ready" }]);
  assert.deepEqual(problems, []);
});

test("decoder reports invalid JSON without dropping the next frame", () => {
  const frames = [];
  const problems = [];
  const decoder = new FrameDecoder({
    frame: (frame) => frames.push(frame),
    problem: (problem) => problems.push(problem),
  });
  decoder.write('{not json}\n{"type":"ready"}\n');
  assert.deepEqual(frames, [{ type: "ready" }]);
  assert.deepEqual(problems, ["invalid-json"]);
});

test("supportsProtocolV2 requires the exact advertised limits", () => {
  const ready = {
    type: "ready",
    supportedProtocolVersions: [1, 2],
    maxFrameBytes: 1048576,
    maxReassembledFrameBytes: 67108864,
  };
  assert.equal(supportsProtocolV2(ready), true);
  assert.equal(supportsProtocolV2({ ...ready, maxFrameBytes: 1 }), false);
  assert.equal(supportsProtocolV2({ ...ready, supportedProtocolVersions: [1] }), false);
  assert.equal(supportsProtocolV2({ ...ready, type: "response" }), false);
});

test("decoder reassembles a v2 chunked frame", () => {
  const payload = JSON.stringify({ type: "big", text: "x".repeat(1024 * 1024) });
  const bytes = Buffer.from(payload, "utf8");
  const chunkSize = 256 * 1024;
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, offset + chunkSize));
  }
  const frames = [];
  const problems = [];
  const decoder = new FrameDecoder({
    frame: (frame) => frames.push(frame),
    problem: (problem) => problems.push(problem),
  });
  chunks.forEach((chunk, index) => {
    decoder.write(
      `${JSON.stringify({
        type: "rpc_chunk",
        chunkId: "chunk-1",
        index,
        count: chunks.length,
        byteLength: bytes.length,
        data: chunk.toString("base64"),
      })}\n`,
    );
  });
  assert.deepEqual(problems, []);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "big");
  assert.equal(frames[0].text.length, 1024 * 1024);
});

test("decoder rejects an out-of-order v2 chunk", () => {
  const problems = [];
  const decoder = new FrameDecoder({
    frame: () => {},
    problem: (problem) => problems.push(problem),
  });
  decoder.write(
    `${JSON.stringify({
      type: "rpc_chunk",
      chunkId: "chunk-1",
      index: 1,
      count: 2,
      byteLength: 2 * 1024 * 1024,
      data: Buffer.alloc(256 * 1024).toString("base64"),
    })}\n`,
  );
  assert.deepEqual(problems, ["out-of-order-chunk"]);
});
