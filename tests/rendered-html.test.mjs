import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync } from "node:fs";

const { default: worker } = await import("../dist/server/index.js");

async function render(route) {
  const response = await worker.fetch(
    new Request(`http://localhost${route}`, { headers: { accept: "text/html" } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);
  return response.text();
}

test("renders OmoBench with a route to the benchmark and published registry data", async () => {
  const html = await render("/");
  assert.match(html, /<title>OmoBench/);
  assert.match(html, /href="\/run"/);
  assert.match(html, /Put your AI/);
  assert.doesNotMatch(html, /Illustrative local data|Initial coverage plan|No benchmark results published yet/i);
  assert.match(html, /Benchmark registry/i);
});

test("offers the verified public Windows installer alongside the local launcher", async () => {
  const html = await render("/run");
  assert.match(html, /href="omobench:\/\/open"/);
  assert.match(html, /Download for Windows/);
  assert.match(html, /href="https:\/\/github\.com\/Xatiiv\/omobench\/releases\/download\/windows-v0\.1\.3\/OmoBenchSetup\.exe"/);
  assert.match(html, /a567c6a585404d7460c88eeb914bafd2a6c845de16f2974bbdeb702fa3d66ab3/);
  assert.match(html, /7d4a74f1278a/);
  assert.match(html, /package in the same session/);
  assert.match(html, /WSL path/);
  assert.match(html, /#public-windows-013/);
  assert.match(html, /This build is unsigned/);
  assert.match(html, /manual Linux installation step/);
  assert.doesNotMatch(html, /Public download coming soon/);
  assert.match(html, /WSL2/);
});

test("a historical app label does not masquerade as an engine build", async () => {
  const html = await render("/runs/run-0d674f322862");
  assert.match(html, /Engine build unclear/);
  assert.match(html, /LM Studio 0\.4\.23/);
  assert.match(html, /LM Studio 0\.4\.28/);
});

test("comparison starts with registry data and a private import path, never fictional measurements", async () => {
  const html = await render("/compare");
  assert.match(html, /See how your/);
  const resultFiles = readdirSync(new URL("../results/", import.meta.url), { recursive: true }).filter(path => path.endsWith("result.json"));
  if (!resultFiles.length) assert.match(html, /No community runs are included/);
  assert.match(html, /Open your result.json/);
  assert.match(html, /Illustrative preview/);
  assert.match(html, /never uploaded/);
  assert.doesNotMatch(html, /Example CPU setup A/);
});

test("the home page links to the visual comparison workspace", async () => {
  const html = await render("/");
  assert.match(html, /href="\/compare"/);
  assert.match(html, /Compare setups/);
});
