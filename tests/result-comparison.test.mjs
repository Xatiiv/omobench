import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

// These production modules have type-only imports. Transpile with the project's
// compiler so the tests also run on the pinned Node 22.13 CI environment.
async function loadModule(path) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
}
const { readResultRecord } = await loadModule("../app/lib/result-record.ts");
const { comparisonExamples } = await loadModule("../app/data/comparison-examples.ts");
const { summarize } = await loadModule("../app/lib/evidence.ts");
const { assess, comparisonQuestions, suitabilityLabel, incompatibilities, metricDifference, rankRuns, eligibleLeaderboard, barPercent, comparisonHref, formatMetric, transportLabel, servingLabel, placementLabel, tokenizerLabel } = await loadModule("../app/lib/comparison.ts");

function fixture() {
  const checksum = `sha256:${"a".repeat(64)}`;
  return {
    schema_version: "1.0", run_id: "run-fixture-1234", started_at: "2026-01-01T00:00:00Z", configuration_fingerprint: checksum, execution_device: "cpu",
    model: { id: "Fixture/Model", revision: "immutable-fixture-revision", source: "https://example.invalid/fixture.gguf", quantization: "Q4_K_M" },
    runtime: { framework: "llama.cpp", version: "fixture-version", arguments: ["--threads", "4"], endpoint_type: "openai-compatible" },
    hardware: { cpu: "Fixture CPU", os: "Fixture Linux", ram_gb: 16, driver_version: null, gpus: [] },
    benchmark: { profile_id: "fixture-chat-v1", profile_sha256: checksum, runner: "guidellm", runner_version: "0.7.3" },
    results: { requests: { attempted: 50, succeeded: 50, failed: 0 }, latency_ms: { ttft: { p50: 100, p95: 200 }, inter_token: { p50: 20, p95: 40 } }, output_tokens_per_second: 12, total_tokens_per_second: 60, requests_per_second: 0.05, error_rate_percent: 0 },
    submission: { submitter: "fixture", run_kind: "initial" },
    artifacts: Object.fromEntries(["raw_runner_output", "runner_stdout_log", "environment_snapshot", "reproduce_markdown"].map(key => [key, { path: `fixture-${key}`, sha256: checksum }])),
  };
}
// A schema 1.0 record as read: its bare model.revision establishes no weights
// identity, so two of them are never counted as the same weights.
function legacyRecord() { return readResultRecord("test fixture", fixture()); }
// The same record with a typed weights identity, so that the tests about every
// other dimension compare runs whose weights are established as the same.
const FIXTURE_WEIGHTS = { fileCount: 1, identity: "content-hash", kind: "local-files",
  manifestSha256: `sha256:${"1".repeat(64)}`, provenance: "verified-at-run-start", repository: null, repositoryRevision: null };
function record() { return { ...legacyRecord(), weights: FIXTURE_WEIGHTS }; }
function entry(key, value, origin = "registry") { return { key, origin, result: { ...withServing(), outputTokensPerSecond: value, ttftP50: value } }; }

test("reads final measured latency, profile identity and reliability without recomputing throughput", () => {
  const result = record();
  assert.equal(result.itlP50, 20); assert.equal(result.itlP95, 40);
  assert.equal(result.outputTokensPerSecond, 12); assert.equal(result.errorRatePercent, 0);
  assert.equal(result.profileSha256, fixture().benchmark.profile_sha256);
});

test("different hardware, runtime and fingerprints remain comparable", () => {
  const base = example("example-reference");
  const other = { ...example("example-gpu-a"), framework: "vllm", frameworkVersion: "other-version",
    configurationFingerprint: `sha256:${"b".repeat(64)}`, runtimeArguments: ["--other-setting"] };
  assert.deepEqual(incompatibilities(base, other), []);
});

test("every workload identity difference excludes direct comparison", () => {
  for (const [field, value, expected] of [
    // Weights are judged by the typed identity: other files, a repository
    // commit instead of a fingerprint, or no identity at all.
    ["model", "Other/Model", "model"],
    ["weights", { ...FIXTURE_WEIGHTS, manifestSha256: `sha256:${"2".repeat(64)}` }, "different weights"],
    ["weights", { ...FIXTURE_WEIGHTS, identity: "repository-revision", kind: "repository", manifestSha256: null,
                  repository: "https://example.invalid/fixture", repositoryRevision: "f".repeat(40) }, "identified differently"],
    ["weights", null, "not established"],
    ["quantization", "Q8", "quantization"], ["profile", "fixture-extended-v1", "profile"],
    ["profileSha256", `sha256:${"b".repeat(64)}`, "checksum"], ["runnerVersion", "0.8.0", "runner"],
  ]) assert.match(incompatibilities(record(), { ...record(), [field]: value }).join(" "), new RegExp(expected, "i"));
});

test("unknown quantization cannot form a ranking even against itself", () => {
  const unknown = { ...withServing(), quantization: null };
  assert.deepEqual(incompatibilities(unknown, unknown), ["Quantization not recorded"]);
  assert.deepEqual(eligibleLeaderboard([{ key: "unknown", origin: "registry", result: unknown }], unknown, "registry"), []);
});

test("equal bare revisions on records without a typed identity are not the same weights", () => {
  // Schema 1.0 said "an immutable model revision or commit SHA" and never
  // recorded which; equal strings of that kind are not evidence of equal bytes,
  // with or without a source, whatever their length.
  for (const revision of ["immutable-fixture-revision", "f0caced9823778600314115bf0b96834a0e82f6024e2af96625147626a1d8158",
                          "2f3b082b1356a6123f7ed71e65aea340da25d53c"]) {
    for (const modelSource of [null, "https://example.invalid/fixture.gguf"]) {
      const legacy = { ...legacyRecord(), modelRevision: revision, modelSource };
      const verdict = assess(legacy, { ...legacy }, "exact");
      assert.ok(verdict.blockers.includes("Weights identity not established"), `${revision} ${modelSource}`);
      assert.match(verdict.reasons.join(" "), /does not say what it identifies/);
    }
  }
});

test("percentages describe values accurately and correctly favor lower latency", () => {
  assert.deepEqual(metricDifference(150, 100, true), { text: "50% higher than reference", favorable: true });
  assert.deepEqual(metricDifference(75, 100, false), { text: "25% lower than reference", favorable: true });
  assert.equal(metricDifference(150, 100, false).favorable, false);
  assert.equal(metricDifference(75, 100, true).favorable, false);
  assert.equal(metricDifference(100.001, 100, true).text, "<0.1% higher than reference");
});

test("zero and invalid references never produce infinite or fabricated percentages", () => {
  assert.equal(metricDifference(0, 0, true).text, "Same as reference");
  assert.equal(metricDifference(2, 0, true).text, "Reference is zero, no percentage");
  assert.equal(metricDifference(0, 100, false).text, "100% lower than reference");
  for (const value of [NaN, Infinity, -1]) assert.equal(metricDifference(value, 10, true).text, "Unavailable");
  assert.equal(metricDifference(Number.MAX_VALUE, Number.MIN_VALUE, true).favorable, null);
});

test("bar lengths are proportional with a true zero and no minimum invented fill", () => {
  assert.equal(barPercent(0, 100), 0); assert.equal(barPercent(25, 100), 25);
  assert.equal(barPercent(0, 0), 0); assert.equal(barPercent(120, 100), 100);
  assert.equal(barPercent(NaN, 100), 0);
});

test("very large or small finite metrics remain readable without rounding a positive value to zero", () => {
  assert.equal(formatMetric(0), "0");
  assert.equal(formatMetric(0.00001), "1E-5");
  assert.equal(formatMetric(1000000), "1E6");
  assert.ok(formatMetric(Number.MAX_VALUE).length < 12);
  assert.ok(metricDifference(1e10, 1, true).text.length < 40);
});

test("ranking reverses for latency, keeps ties, and does not mutate records", () => {
  const rows = [entry("b", 10), entry("a", 10), entry("c", 20)];
  const before = JSON.stringify(rows);
  assert.deepEqual(rankRuns(rows, "outputTokensPerSecond").map(r => [r.entry.key, r.rank]), [["c", 1], ["a", 2], ["b", 2]]);
  assert.deepEqual(rankRuns(rows, "ttftP50").map(r => [r.entry.key, r.rank]), [["a", 1], ["b", 1], ["c", 3]]);
  assert.equal(JSON.stringify(rows), before);
});

test("private, example and incompatible records never enter community rankings", () => {
  const rows = [entry("real", 10), entry("private", 999, "local"), entry("demo", 9999, "example"), { ...entry("other", 100), result: { ...record(), profile: "different-v1" } }];
  assert.deepEqual(eligibleLeaderboard(rows, withServing(), "registry").map(r => r.key), ["real"]);
  assert.deepEqual(eligibleLeaderboard(rows, withServing(), "example").map(r => r.key), ["demo"]);
  assert.deepEqual(eligibleLeaderboard([], record(), "registry"), []);
});

test("summary import rejects malformed counts, latencies and identity", () => {
  const mutations = [
    f => { f.schema_version = "2.0"; }, f => { f.run_id = "../../run"; },
    f => { f.benchmark.profile_sha256 = "unknown"; }, f => { f.model.revision = "latest"; },
    f => { f.results.output_tokens_per_second = NaN; }, f => { f.results.output_tokens_per_second = "12"; },
    f => { f.results.requests.failed = 1; }, f => { f.results.requests = { attempted: 0, succeeded: 0, failed: 0 }; },
    f => { f.results.requests = { attempted: 50.5, succeeded: 50.5, failed: 0 }; },
    f => { f.results.error_rate_percent = 10; }, f => { f.results.latency_ms.inter_token.p95 = 1; },
    f => { f.benchmark.runner = "other"; }, f => { f.hardware.ram_gb = 0; },
  ];
  for (const mutate of mutations) { const input = fixture(); mutate(input); assert.throws(() => readResultRecord("fixture", input)); }
  assert.throws(() => readResultRecord("fixture", { kind: "omobench-local-summary" }));
});

test("import checks do not masquerade as acceptance or evidence validation", () => {
  const input = fixture();
  input.results.requests = { attempted: 10, succeeded: 9, failed: 1 }; input.results.error_rate_percent = 10;
  assert.equal(readResultRecord("private preview", input).requests.succeeded, 9);
});

test("legacy GPU execution and missing quantization retain their interpretation", () => {
  const input = fixture(); delete input.execution_device;
  input.hardware.gpus = [{ model: "Fixture GPU", count: 1, memory_gb: 16 }]; input.model.quantization = null;
  assert.equal(readResultRecord("legacy", input).executionDevice, "gpu");
  assert.equal(readResultRecord("legacy", input).quantization, null);
});

test("compare links carry only an encoded public run ID", () => {
  assert.equal(comparisonHref("run-fixture-1234"), "/compare?run=run-fixture-1234");
  assert.equal(comparisonHref("a&token=secret"), "/compare?run=a%26token%3Dsecret");
});


// --- Schema 1.1: what served the result, beside what measured it -----------

function fact(value, provenance = "contributor-declared") {
  return { value, provenance: value === null ? "unknown" : provenance };
}

// A bridged AMD desktop. Entirely synthetic; no machine like this was measured.
function legacyBridgedFixture(overrides = {}) {
  const base = fixture();
  const checksum = `sha256:${"a".repeat(64)}`;
  return {
    ...base,
    schema_version: "1.1",
    execution_device: "gpu",
    runtime: { ...base.runtime, framework: "lmstudio", version: "b10621" },
    hardware: {
      cpu: "AMD Ryzen 7 9800X3D", os: "Windows 11 Pro", ram_gb: 64, driver_version: null,
      gpus: [{ vendor: "amd", model: "AMD Radeon RX 9070", memory_gb: 16, count: 1 }],
    },
    model: {
      ...base.model,
      served_model_id: "deepseek-r1-distill-qwen-14b",
      catalog_status: "catalogued",
      tokenizer: { source: "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B", kind: "huggingface",
                   loaded: "loaded-before-run", matches_served_weights: "not-verifiable-here",
                   identity: { class: "LlamaTokenizerFast", vocabulary_size: 152064 } },
      weights: { kind: "repository", repository: "https://example.invalid/weights",
                 repository_revision: "immutable-fixture-revision",
                 identity: "repository-revision", content: null },
    },
    environment: {
      metadata_version: "serving-environment-v1",
      relationship: "windows-host-wsl-runner",
      runner: { os: "Linux-6.6-WSL2", kind: "wsl2", python_version: "3.12.3", cpu: "x86_64", ram_gb: 31 },
      serving: {
        host: { os: fact("Windows 11 Pro"), cpu: fact("AMD Ryzen 7 9800X3D"), ram_gb: fact(64) },
        accelerators: [{ vendor: "amd", model: "AMD Radeon RX 9070", memory_gb: 16, count: 1,
                         role: "inference", provenance: "contributor-declared" }],
        placement: { mode: "gpu-only", detail: null, provenance: "contributor-declared" },
        runtime: { application: { name: "LM Studio", version: "0.3.31", provenance: "contributor-declared" },
                   engine: { name: "llama.cpp", version: "b10621", provenance: "contributor-declared" },
                   settings: [{ name: "context_length", value: "8192", provenance: "contributor-declared" }] },
      },
      transport: { kind: "windows-wsl-stdio-bridge", protocol: "HTTP/1.1",
                   bridge_version: "windows-stdio-http1-v1", overhead: "included-not-measured" },
    },
    configuration_fingerprint: checksum,
    ...overrides,
  };
}

function bridgedFixture(overrides = {}) {
  const document = legacyBridgedFixture();
  document.schema_version = "1.2";
  document.model.tokenizer.revision = "a".repeat(40);
  return { ...document, ...overrides };
}

function bridged(overrides) { return readResultRecord("bridged fixture", bridgedFixture(overrides)); }

test("a legacy 1.0 result still reads, and gains no facts it never recorded", () => {
  const result = legacyRecord();
  assert.equal(result.schemaVersion, "1.0");
  assert.equal(result.serving, null);
  assert.equal(result.tokenizer, null);
  assert.equal(result.weights, null);
  assert.equal(result.servedModelId, null);
  assert.equal(result.transportRecorded, false);
  assert.equal(result.metadataDeclaredAfterExecution, false);
});

test("a 1.0 result cannot carry serving metadata in place", () => {
  assert.throws(() => readResultRecord("mixed", { ...fixture(), environment: bridgedFixture().environment }), /schema 1.0/);
});

test("a bridged result reads its two environments separately", () => {
  const result = bridged();
  assert.equal(result.serving.relationship, "windows-host-wsl-runner");
  assert.equal(result.serving.runner.kind, "wsl2");
  assert.equal(result.hardware.cpu, "AMD Ryzen 7 9800X3D");
  assert.notEqual(result.hardware.cpu, result.serving.runner.cpu);
});

test("bridge latency is reported as included, never as corrected for", () => {
  const result = bridged();
  assert.equal(result.transport.overheadIncluded, true);
  assert.match(transportLabel(result), /inside every number/);
});

test("a legacy result says its transport was not separately recorded", () => {
  assert.match(transportLabel(record()), /not separately recorded/);
});

test("a fact and its origin have to agree", () => {
  for (const host of [
    { os: { value: null, provenance: "detected" }, cpu: fact("x"), ram_gb: fact(1) },
    { os: { value: "Windows", provenance: "unknown" }, cpu: fact("x"), ram_gb: fact(1) },
  ]) {
    const document = bridgedFixture();
    document.environment.serving.host = host;
    assert.throws(() => readResultRecord("bad fact", document));
  }
});

test("a result cannot describe its serving hardware two different ways", () => {
  const document = bridgedFixture();
  document.hardware.gpus = [{ vendor: "nvidia", model: "NVIDIA RTX 4090", memory_gb: 24, count: 1 }];
  assert.throws(() => readResultRecord("mismatched", document), /do not match/);
});

test("a card that was present but idle stays out of the result's hardware", () => {
  const document = bridgedFixture();
  document.environment.serving.accelerators.push({
    vendor: "intel", model: "Intel Arc A770", memory_gb: 16, count: 1,
    role: "present-not-used", provenance: "detected" });
  const result = readResultRecord("idle card", document);
  assert.equal(result.hardware.gpus.length, 1);
  assert.equal(result.serving.accelerators.length, 2);
});

test("a split placement has to say how the weights were split", () => {
  const document = bridgedFixture();
  document.environment.serving.placement = { mode: "cpu-gpu-offload", detail: null, provenance: "contributor-declared" };
  assert.throws(() => readResultRecord("split", document), /how the weights were split/);
  document.environment.serving.placement.detail = "32 of 49 layers on GPU";
  assert.match(placementLabel(readResultRecord("split", document)), /32 of 49 layers/);
});

test("a transport and a serving arrangement that describe different setups are refused", () => {
  const document = bridgedFixture();
  document.environment.relationship = "same-host";
  document.environment.runner.kind = "native";
  assert.throws(() => readResultRecord("mismatched setup", document), /different setups/);
});

test("a tokenizer that loaded is never read as a tokenizer that matches", () => {
  const result = bridged();
  assert.equal(result.tokenizer.loaded, "loaded-before-run");
  assert.match(tokenizerLabel(result), /loaded before the run/);
  const document = bridgedFixture();
  document.model.tokenizer.matches_served_weights = "yes";
  assert.throws(() => readResultRecord("claimed match", document), /nothing can establish/);
});

test("a served alias is kept apart from the canonical model", () => {
  const result = bridged();
  assert.equal(result.servedModelId, "deepseek-r1-distill-qwen-14b");
  assert.equal(result.model, "Fixture/Model");
});

test("content-hashed weights report the files they were hashed from", () => {
  const document = bridgedFixture();
  document.model.weights = { kind: "local-files", repository: null, repository_revision: null,
    identity: "content-hash",
    content: { manifest_sha256: `sha256:${"c".repeat(64)}`,
               files: [{ name: "a.gguf", bytes: 1, sha256: `sha256:${"d".repeat(64)}` },
                       { name: "b.gguf", bytes: 2, sha256: `sha256:${"e".repeat(64)}` }] } };
  const result = readResultRecord("hashed weights", document);
  assert.equal(result.weights.identity, "content-hash");
  assert.equal(result.weights.fileCount, 2);
  assert.equal(result.weights.repositoryRevision, null);
});

test("a proposed model is readable and labelled, not silently catalogued", () => {
  const document = bridgedFixture();
  document.model.catalog_status = "proposed";
  const result = readResultRecord("proposed", document);
  assert.equal(result.catalogStatus, "proposed");
  assert.throws(() => readResultRecord("proposed on 1.0", { ...fixture(), model: { ...fixture().model, catalog_status: "proposed" } }), /schema 1\.0 result cannot propose/);
});

// --- Schema 1.2: eligibility carried by the result, not by a list ----------

// The same bridged machine, submitting a model nobody has curated. It is not
// asking to be curated either: what makes it publishable travels with it.
function uncataloguedFixture(overrides = {}) {
  const document = bridgedFixture();
  document.schema_version = "1.2";
  document.model = {
    ...document.model,
    catalog_status: "uncatalogued",
    eligibility: {
      licence: "apache-2.0",
      licence_url: "https://example.invalid/licence",
      weights_publicly_downloadable: true,
      modality: "text-generation",
      publisher: "Fixture Lab",
      source: "https://example.invalid/weights",
      family: "Fixture",
      parameter_class: "14B",
      base_model: null,
      ...(overrides.eligibility ?? {}),
    },
    ...(overrides.model ?? {}),
  };
  return { ...document, ...(overrides.document ?? {}) };
}

test("an uncatalogued 1.2 result reads, keeping its status and its eligibility", () => {
  const result = readResultRecord("uncatalogued", uncataloguedFixture());
  assert.equal(result.schemaVersion, "1.2");
  assert.equal(result.catalogStatus, "uncatalogued");
  assert.equal(result.eligibility.licence, "apache-2.0");
  assert.equal(result.eligibility.weightsPubliclyDownloadable, true);
  assert.equal(result.eligibility.parameterClass, "14B");
  assert.equal(result.eligibility.baseModel, null);
  // Everything 1.1 recorded is still recorded. 1.2 adds; it does not replace.
  assert.equal(result.transport.kind, "windows-wsl-stdio-bridge");
  assert.equal(result.serving.relationship, "windows-host-wsl-runner");
});

test("the site shows an uncatalogued result's eligibility as what made it publishable", () => {
  const summary = summarize(readResultRecord("uncatalogued", uncataloguedFixture()));
  const section = summary.sections.find((entry) => entry.id === "eligibility");
  assert.ok(section, "an eligibility section is rendered");
  const rows = Object.fromEntries(section.rows.map((row) => [row.label, row]));
  assert.equal(rows["Licence"].value, "apache-2.0");
  assert.equal(rows["Weights publicly downloadable"].value, "Yes");
  assert.equal(rows["Modality"].value, "text-generation");
  // Declared, never verified here. The site says whose word each fact is.
  assert.equal(rows["Licence"].source, "stated by the contributor");
  assert.match(summary.qualifications.join(" "), /not catalogued and is not asking to be/);
  const status = summary.sections.find((entry) => entry.id === "model").rows
    .find((row) => row.label === "Catalog status");
  assert.match(status.value, /Not catalogued/);
});

test("a legacy result's eligibility section says nobody collected any, not that there is none", () => {
  for (const [name, document] of [["1.0", fixture()], ["1.1", legacyBridgedFixture()]]) {
    const summary = summarize(readResultRecord(name, document));
    const section = summary.sections.find((entry) => entry.id === "eligibility");
    assert.equal(section.rows[0].recorded, false, name);
    assert.match(section.rows[0].note, /collected none of this/, name);
    assert.doesNotMatch(summary.qualifications.join(" "), /not asking to be/, name);
  }
  // And a 1.0 result states no catalog status at all, because it never did.
  const legacy = summarize(readResultRecord("1.0", fixture()));
  const status = legacy.sections.find((entry) => entry.id === "model").rows
    .find((row) => row.label === "Catalog status");
  assert.equal(status.recorded, false);
});

test("weights nobody else can obtain are called out on the page", () => {
  const closed = uncataloguedFixture({ eligibility: { weights_publicly_downloadable: false } });
  const summary = summarize(readResultRecord("closed weights", closed));
  assert.match(summary.qualifications.join(" "), /nobody else can repeat this run/);
});

test("eligibility is a 1.2 statement and cannot appear on an older result", () => {
  const stale = uncataloguedFixture();
  stale.schema_version = "1.1";
  stale.model.catalog_status = "catalogued";
  assert.throws(() => readResultRecord("eligibility on 1.1", stale), /cannot carry model eligibility/);
  const older = { ...fixture(), model: { ...fixture().model, catalog_status: "uncatalogued" } };
  assert.throws(() => readResultRecord("uncatalogued on 1.0", older), /cannot be uncatalogued/);
});

test("an uncatalogued result with nothing to stand on is refused", () => {
  const bare = uncataloguedFixture();
  delete bare.model.eligibility;
  assert.throws(() => readResultRecord("bare", bare), /eligibility facts a reviewer reads/);
});

test("eligibility a reviewer could not check is refused rather than displayed", () => {
  assert.throws(
    () => readResultRecord("http licence", uncataloguedFixture({ eligibility: { licence_url: "http://example.invalid/licence" } })),
    /licence URL a reviewer cannot open/);
  assert.throws(
    () => readResultRecord("other modality", uncataloguedFixture({ eligibility: { modality: "image-generation" } })),
    /modality OmoBench's profiles do not measure/);
  assert.throws(
    () => readResultRecord("unstated weights", uncataloguedFixture({ eligibility: { weights_publicly_downloadable: "yes" } })),
    /whether its weights are publicly downloadable/);
});

test("a catalogued 1.2 result needs no eligibility block of its own", () => {
  const curated = uncataloguedFixture();
  curated.model.catalog_status = "catalogued";
  delete curated.model.eligibility;
  const result = readResultRecord("catalogued 1.2", curated);
  assert.equal(result.catalogStatus, "catalogued");
  assert.equal(result.eligibility, null);
});

test("metadata declared after the run is reported as such", () => {
  const document = bridgedFixture();
  document.submission = { ...document.submission, packaging: {
    metadata_declared_after_execution: true, derived_from_run_id: "run-original-1234",
    evidence_sha256: { "reproduce.md": `sha256:${"f".repeat(64)}` } } };
  assert.equal(readResultRecord("derived", document).metadataDeclaredAfterExecution, true);
});

// --- Comparison -------------------------------------------------------------

test("a bridged run is not mixed into a direct run's comparison", () => {
  const direct = record();
  const relayed = { ...direct, transport: bridged().transport, serving: bridged().serving,
                    tokenizer: bridged().tokenizer };
  assert.match(incompatibilities(direct, relayed).join(" "), /Different transport/);
});

test("two bridged runs stay comparable with each other", () => {
  assert.deepEqual(incompatibilities(bridged(), bridged()), []);
});

// --- A run that was not running ---------------------------------------------

function suspendedFixture(state = "suspended", seconds = 4296) {
  const document = bridgedFixture();
  document.execution = {
    contract: "bounded-execution-v1",
    limits: { inactivity_timeout_seconds: 300, request_deadline_seconds: 5400,
              measurement_ceiling_seconds: 5400, shutdown_grace_seconds: 60 },
    interruption: { state, observed_seconds: seconds, longest_seconds: seconds, events: [] },
  };
  return document;
}

test("a run suspended while measuring never ranks, whatever is asked of it", () => {
  const suspended = readResultRecord("suspended", suspendedFixture());
  for (const question of Object.keys(comparisonQuestions)) {
    const assessment = assess(bridged(), suspended, question);
    assert.equal(assessment.suitability, "unsuitable", question);
    assert.match(assessment.reasons.join(" "), /suspended for 4296 seconds/);
    assert.ok(assessment.blockers.includes("Suspended while measuring"), question);
  }
});

test("it does not matter which side of the comparison was suspended", () => {
  const suspended = readResultRecord("suspended", suspendedFixture());
  assert.match(assess(suspended, bridged()).reasons.join(" "), /This run was suspended/);
  assert.match(assess(bridged(), suspended).reasons.join(" "), /The other run was suspended/);
});

test("an unexplained gap is not treated as a suspension", () => {
  const gapped = readResultRecord("gap", suspendedFixture("gap", 119));
  assert.equal(assess(bridged(), gapped).suitability, "ranking");
});

test("an ambiguous clock jump does not rank, and is not called a suspension", () => {
  const jumped = readResultRecord("jump", suspendedFixture("clock-jump", 4296));
  const assessment = assess(bridged(), jumped);
  assert.equal(assessment.suitability, "unsuitable");
  assert.ok(assessment.blockers.includes("Clocks disagreed while measuring"));
  assert.match(assessment.reasons.join(" "), /no suspend recorded by the kernel/);
  assert.doesNotMatch(assessment.reasons.join(" "), /was suspended for/);
});

test("the website refuses an interruption state it does not understand", () => {
  const document = suspendedFixture();
  document.execution.interruption.state = "probably-fine";
  assert.throws(() => readResultRecord("unknown", document), /unknown interruption state/);
});

test("a run that recorded no execution block is unaffected", () => {
  assert.equal(assess(bridged(), bridged()).suitability, "ranking");
  assert.equal(record().execution, null);
});

test("a legacy result reads as not recorded rather than as not interrupted", () => {
  // The distinction the whole module turns on: nobody looked, which is not
  // the same claim as nothing happened.
  const legacy = record();
  assert.equal(legacy.schemaVersion, "1.0");
  assert.equal(legacy.execution, null);
  const modern = readResultRecord("modern", legacyBridgedFixture());
  assert.equal(modern.execution, null, "1.1 without the block is also 'not recorded'");
  assert.ok(!assess(legacy, legacy).blockers.some(text => /suspend|clock/i.test(text)));
});

test("the fields a recorded execution block exposes survive ingestion", () => {
  const ingested = readResultRecord("recorded", suspendedFixture("none", 0));
  assert.equal(ingested.execution.contract, "bounded-execution-v1");
  assert.equal(ingested.execution.limits.measurementCeilingSeconds, 5400);
  assert.equal(ingested.execution.limits.inactivityTimeoutSeconds, 300);
  assert.equal(ingested.execution.interruption.state, "none");
});

test("a schema 1.0 result may not carry an execution record", () => {
  const document = fixture();
  document.execution = suspendedFixture().execution;
  assert.throws(() => readResultRecord("legacy", document), /cannot carry an execution record/);
});

test("a split placement is not compared against an undivided one", () => {
  const document = bridgedFixture();
  document.environment.serving.placement = { mode: "cpu-gpu-offload", detail: "32 of 49 layers on GPU", provenance: "contributor-declared" };
  assert.match(incompatibilities(bridged(), readResultRecord("split", document)).join(" "), /weight placement/i);
});

test("different tokenizers are not compared as if they counted the same work", () => {
  const document = bridgedFixture();
  document.model.tokenizer.source = "Qwen/Qwen3-4B";
  assert.match(incompatibilities(bridged(), readResultRecord("other tokenizer", document)).join(" "), /tokenizer/i);
});

test("a proposed model does not join a catalogued leaderboard", () => {
  const document = bridgedFixture();
  document.model.catalog_status = "proposed";
  const proposed = readResultRecord("proposed", document);
  assert.match(incompatibilities(bridged(), proposed).join(" "), /proposed/i);
  assert.deepEqual(eligibleLeaderboard([{ key: "p", origin: "registry", result: proposed }], bridged(), "registry"), []);
});

test("legacy results stay readable but are not comparable on their weights", () => {
  const legacy = legacyRecord();
  assert.equal(legacy.modelRevision, "immutable-fixture-revision");
  assert.ok(incompatibilities(legacy, legacy).includes("Weights identity not established"));
  assert.ok(incompatibilities(record(), record()).includes("Tokenizer revision not recorded"));
});

test("serving labels say which arrangement produced the numbers", () => {
  assert.match(servingLabel(bridged()), /Windows host served/);
  assert.match(servingLabel(record()), /not recorded/i);
  assert.match(placementLabel(record()), /Not recorded/);
  assert.match(tokenizerLabel(record()), /Not recorded/);
});


// --- Comparable for which question? ----------------------------------------
//
// "Comparable" is a property of two runs and a question. Asking which of two
// machines is faster requires the hardware to differ; refusing that pair
// because their hardware differs answers a question nobody asked.

function withServing(overrides = {}) {
  const base = bridgedFixture();
  base.environment.relationship = "same-host";
  base.environment.runner.kind = "native";
  base.environment.transport = { kind: "direct", protocol: "HTTP/1.1", bridge_version: null,
                                 overhead: "none-direct" };
  base.hardware.gpus = [{ vendor: "amd", model: "AMD Radeon RX 9070", memory_gb: 16, count: 1 }];
  return readResultRecord("question fixture", { ...base, ...overrides });
}

test("a repeat of the same setup ranks, and says the workload is what matched", () => {
  const assessment = assess(withServing(), withServing(), "exact");
  assert.equal(assessment.suitability, "ranking");
  assert.deepEqual(assessment.blockers, []);
  assert.match(assessment.reasons.join(" "), /declared workload matches/);
  assert.equal(suitabilityLabel(assessment), "Recorded setup matches");
});

// Parse each variation just as the registry and private import do. The same
// pair goes through the question picker and the independent leaderboard.
function variant(change) {
  const raw = bridgedFixture();
  raw.run_id = "run-fixture-other";
  change(raw, raw.environment.serving);
  return readResultRecord("comparison variant", raw);
}
function ranked(a, b) {
  return eligibleLeaderboard([{ key: "peer", result: b, origin: "registry" }], a, "registry").length === 1;
}

test("a workload match need not be a repeat, and labels are not hardware facts", () => {
  const base = bridged();
  for (const change of [
    (r, s) => { r.hardware.cpu = s.host.cpu.value = "Other CPU"; },
    (r, s) => { r.hardware.ram_gb = s.host.ram_gb.value = 32; },
    (r, s) => { r.hardware.gpus[0].count = s.accelerators[0].count = 2; },
    (r, s) => { r.hardware.gpus[0].memory_gb = s.accelerators[0].memory_gb = 8; },
    (r, s) => { r.hardware.gpus[0].model = s.accelerators[0].model = "Other GPU"; },
  ]) {
    const other = variant(change);
    for (const [a, b] of [[base, other], [other, base]]) {
      assert.equal(ranked(a, b), true);
      assert.equal(assess(a, b, "hardware").suitability, "qualified");
      for (const q of ["exact", "runtime", "workload"]) assert.equal(assess(a, b, q).suitability, "unsuitable", q);
    }
  }
  const renamed = { ...base, hardware: { ...base.hardware, display: "Different formatting" } };
  assert.equal(assess(base, renamed, "exact").suitability, "ranking");
  assert.equal(assess(base, renamed, "hardware").suitability, "unsuitable");
});

test("host facts and per-card VRAM stay distinct even with a matching GPU label", () => {
  const hardware = (overrides = {}) => variant((r, s) => Object.assign(s.host, {
    cpu_cores: fact(8), cpu_threads: fact(16), ram_installed_gb: fact(64), ...overrides,
  }));
  for (const key of ["cpu_cores", "cpu_threads", "ram_installed_gb"]) {
    const changed = hardware({ [key]: fact(32) });
    assert.equal(assess(hardware(), changed, "workload").suitability, "unsuitable");
    assert.equal(assess(hardware(), changed, "exact").suitability, "unsuitable");
    assert.equal(ranked(hardware(), changed), true);
  }
  const two = variant((r, s) => {
    r.hardware.gpus[0].count = s.accelerators[0].count = 2;
    r.hardware.gpus[0].memory_gb = s.accelerators[0].memory_gb = 8;
  });
  assert.ok(assess(bridged(), two, "exact").blockers.includes("Different inference GPU layout"));
  const multi = reverse => variant((r, s) => {
    const extra = { vendor: "amd", model: "Other GPU", count: 1, memory_gb: 8 };
    r.hardware.gpus.push(extra);
    s.accelerators.push({ ...extra, role: "inference", provenance: "detected" });
    if (reverse) { r.hardware.gpus.reverse(); s.accelerators.reverse(); }
  });
  assert.equal(assess(multi(false), multi(true), "exact").suitability, "ranking");
});

test("app releases cannot prove a repeat or a runtime change", () => {
  for (const value of ["LM Studio 0.4.28 (build 2)", "lmstudio v0.4", "0.3.31"]) {
    const ambiguous = variant((r, s) => { r.runtime.version = s.runtime.engine.version = value; });
    assert.match(ambiguous.engineBuildIssue, /LM Studio/);
    assert.ok(assess(ambiguous, ambiguous, "exact").blockers.includes("Engine build unclear"));
    assert.ok(assess(bridged(), ambiguous, "runtime").blockers.includes("Engine build unclear"));
    assert.equal(ranked(bridged(), ambiguous), true);
    assert.match(assess(bridged(), ambiguous, "setups").missing.join(" "), /Engine build unclear/);
  }
  assert.equal(bridged().engineBuildIssue, undefined);
  const mislabeled = variant((r, s) => { s.runtime.engine.name = "LM Studio"; });
  assert.match(mislabeled.engineBuildIssue, /hosting application/);
});

test("hardware and runtime changes are disclosed together, never attributed to one", () => {
  const build = (r, s) => { r.runtime.version = s.runtime.engine.version = "another build"; };
  const base = bridged(), runtime = variant(build);
  assert.equal(assess(base, runtime, "runtime").suitability, "qualified");
  assert.equal(assess(base, runtime, "hardware").suitability, "unsuitable");
  const both = variant((r, s) => { build(r, s); r.hardware.cpu = s.host.cpu.value = "New CPU"; });
  for (const other of [runtime, both]) {
    assert.equal(assess(base, other, "exact").suitability, "unsuitable");
    assert.equal(ranked(base, other), true);
  }
  const pair = assess(base, both, "hardware");
  assert.equal(pair.suitability, "qualified");
  assert.match(pair.reasons.join(" "), /Hardware and runtime differ/);
  assert.match(pair.differences.join(" "), /Serving CPU.*Runtime build/);
});

test("tokenizer commits, local hashes and unknown revisions never silently agree", () => {
  for (const revision of ["b".repeat(40), "local-sha256:" + "c".repeat(64), null, "main"]) {
    const other = variant(r => { r.model.tokenizer.revision = revision; });
    for (const question of ["exact", "setups", "hardware", "runtime"]) {
      assert.match(assess(bridged(), other, question).blockers.join(" "), /tokenizer revision/i);
    }
    assert.equal(ranked(bridged(), other), false);
    assert.equal(assess(bridged(), other, "model").suitability, "qualified");
    if (revision === null || revision === "main") {
      assert.equal(ranked(other, other), false);
      assert.match(assess(other, other, "exact").missing.join(" "), /Tokenizer revision/);
    }
  }
});

test("repeat checks include engine, host application, server settings, arguments and split detail", () => {
  const base = bridged();
  for (const change of [
    (r, s) => { s.runtime.engine.name = "Different engine"; },
    (r, s) => { s.runtime.engine.version = "different"; },
    (r, s) => { s.runtime.application.version = "different"; },
    (r, s) => { s.runtime.settings.push({ name: "threads", ...fact("6") }); },
    r => { r.runtime.arguments.reverse(); },
    r => { r.hardware.driver_version = "other"; },
    r => { r.environment.transport.bridge_version = "another bridge version"; },
  ]) {
    const other = variant(change);
    assert.equal(assess(base, other, "exact").suitability, "unsuitable");
    assert.equal(ranked(base, other), true);
  }
  const split = detail => variant((r, s) => { s.placement = { ...s.placement, mode: "cpu-gpu-offload", detail }; });
  const a = split("32 layers"), b = split("33 layers");
  assert.equal(assess(a, b, "exact").suitability, "unsuitable");
  assert.equal(ranked(a, b), false);
  const settings = names => variant((r, s) => {
    s.runtime.settings.push(...names.map(name => ({ name, ...fact("4") })));
  });
  assert.equal(assess(settings(["threads", "batch"]), settings(["batch", "threads"]), "exact").suitability, "ranking");
});

test("a different model is unsuitable unless that is the question", () => {
  const other = { ...withServing(), model: "Qwen/Qwen3-4B" };
  assert.equal(assess(withServing(), other, "exact").suitability, "unsuitable");
  assert.equal(assess(withServing(), other, "hardware").suitability, "unsuitable");
  const asked = assess(withServing(), other, "model");
  assert.equal(asked.suitability, "qualified");
  assert.match(asked.differences.join(" "), /^Model: /);
  assert.match(asked.reasons.join(" "), /not comparable across models as a measure of work done/);
});

test("asking what one machine does holds that machine fixed", () => {
  // The whole point of the question: one computer, several workloads. Two
  // computers cannot answer it, however well matched they otherwise are.
  const otherModel = { ...withServing(), model: "Qwen/Qwen3-4B", modelRevision: "another-revision",
                       modelSource: "https://example.invalid/qwen.gguf", quantization: "Q8_0" };
  const asked = assess(withServing(), otherModel, "workload");
  assert.equal(asked.suitability, "qualified");
  assert.match(asked.differences.join(" "), /Model: /);

  const otherMachine = structuredClone(otherModel);
  otherMachine.serving.host.cpu.value = otherMachine.hardware.cpu = "Another CPU";
  const refused = assess(withServing(), otherMachine, "workload");
  assert.equal(refused.suitability, "unsuitable");
  assert.ok(refused.blockers.includes("Different serving CPU"));
});

test("comparing workloads on one machine does not rank the models against each other", () => {
  const other = { ...withServing(), model: "Qwen/Qwen3-4B", quantization: "Q8_0" };
  assert.match(assess(withServing(), other, "workload").reasons.join(" "),
    /not comparable across models as a measure of work done/);
  assert.match(comparisonQuestions.workload.detail, /quality of an answer/);
});

test("a different context window is a different measurement, not a faster one", () => {
  const document = bridgedFixture();
  document.environment.relationship = "same-host";
  document.environment.runner.kind = "native";
  document.environment.transport = { kind: "direct", protocol: "HTTP/1.1", bridge_version: null, overhead: "none-direct" };
  document.hardware.gpus = [{ vendor: "amd", model: "AMD Radeon RX 9070", memory_gb: 16, count: 1 }];
  document.environment.serving.runtime.settings = [
    { name: "context_length", value: "32768", provenance: "contributor-declared" }];
  const wider = readResultRecord("wider context", document);

  for (const question of ["exact", "hardware", "runtime"]) {
    const assessment = assess(withServing(), wider, question);
    assert.equal(assessment.suitability, "unsuitable", question);
    assert.ok(assessment.blockers.includes("Different context length"), question);
  }
  // A different model may well need a different window; that is the workload.
  assert.equal(assess(withServing(), wider, "workload").suitability, "qualified");
});

test("two missing context lengths cannot establish a repeat or a workload ranking", () => {
  const document = bridgedFixture();
  document.environment.relationship = "same-host";
  document.environment.runner.kind = "native";
  document.environment.transport = { kind: "direct", protocol: "HTTP/1.1", bridge_version: null, overhead: "none-direct" };
  document.hardware.gpus = [{ vendor: "amd", model: "AMD Radeon RX 9070", memory_gb: 16, count: 1 }];
  document.environment.serving.runtime.settings = [];
  const silent = readResultRecord("no context", document);
  assert.equal(assess(silent, silent, "exact").suitability, "unsuitable");
  assert.equal(ranked(silent, silent), false);
});

test("a split placement is a difference when the question is about hardware", () => {
  // The base fixture runs gpu-only; this one splits the weights across both.
  const document = bridgedFixture();
  document.environment.relationship = "same-host";
  document.environment.runner.kind = "native";
  document.environment.transport = { kind: "direct", protocol: "HTTP/1.1", bridge_version: null, overhead: "none-direct" };
  document.hardware.gpus = [{ vendor: "amd", model: "AMD Radeon RX 9070", memory_gb: 16, count: 1 }];
  document.environment.serving.placement = { mode: "cpu-gpu-offload", detail: "32 of 49 layers on GPU", provenance: "contributor-declared" };
  const split = readResultRecord("split", document);
  assert.equal(assess(withServing(), split, "exact").suitability, "unsuitable");
  assert.ok(assess(withServing(), split, "exact").blockers.includes("Different weight placement"));
  // A split alone establishes neither a hardware change nor a build change.
  assert.equal(assess(withServing(), split, "hardware").suitability, "unsuitable");
  assert.equal(assess(withServing(), split, "runtime").suitability, "unsuitable");
  assert.equal(assess(withServing(), split, "model").suitability, "unsuitable");
});

test("a bridged run is never comparable with a direct one, whatever is asked", () => {
  const relayed = readResultRecord("bridged", bridgedFixture());
  for (const question of ["exact", "hardware", "runtime", "model"]) {
    const assessment = assess(withServing(), relayed, question);
    assert.equal(assessment.suitability, "unsuitable", question);
    assert.match(assessment.reasons.join(" "), /never subtracted/);
    assert.ok(assessment.blockers.includes("Different transport"), question);
  }
});

test("serving on one machine and measuring on another is never set aside either", () => {
  const relayed = bridgedFixture();
  relayed.environment.transport = { kind: "direct", protocol: "HTTP/1.1", bridge_version: null, overhead: "none-direct" };
  relayed.environment.runner.kind = "native";
  // relationship stays windows-host-wsl-runner, which the reader is told about
  assert.throws(() => readResultRecord("mismatch", relayed), /different setups/);
});

test("information nobody recorded is stated rather than assumed away", () => {
  const legacy = record();
  const full = withServing();
  const assessment = assess(legacy, full, "hardware");
  assert.notEqual(assessment.suitability, "ranking");
  assert.match(assessment.missing.join(" "), /not recorded on/);
});

test("missing host facts are visible, including when both sides lack them", () => {
  for (const key of ["cpu", "ram_gb"]) {
    const gap = variant((r, s) => { s.host[key] = fact(null); });
    for (const q of ["exact", "workload", "runtime"]) {
      assert.equal(assess(gap, gap, q).suitability, "unsuitable");
      assert.ok(assess(gap, bridged(), q).missing.length > 0);
    }
  }
  assert.match(assess(record(), record(), "exact").missing.join(" "), /Tokenizer revision/);
});

test("both omitting quantization blocks a repeat", () => {
  const unknown = { ...withServing(), quantization: null };
  const assessment = assess(unknown, unknown, "exact");
  assert.equal(assessment.suitability, "unsuitable");
  assert.deepEqual(assessment.blockers, ["Quantization not recorded"]);
  assert.match(assessment.missing.join(" "), /not recorded on either run/);
});

test("a proposed model can be looked at but never ranked", () => {
  const proposed = withServing({ model: { ...bridgedFixture().model, catalog_status: "proposed" } });
  const assessment = assess(withServing(), proposed, "exact");
  assert.equal(assessment.suitability, "unsuitable");
  assert.match(assessment.reasons.join(" "), /measurements are real; its identity is still a request/);
  assert.equal(assess(withServing(), proposed, "model").suitability, "qualified");
});

test("ranking eligibility follows the setups question", () => {
  assert.deepEqual(incompatibilities(withServing(), withServing()), []);
  const other = { ...withServing(), model: "Other/Model" };
  assert.deepEqual(incompatibilities(withServing(), other), assess(withServing(), other, "setups").blockers);
  assert.deepEqual(eligibleLeaderboard(
    [{ key: "p", origin: "registry", result: other }], withServing(), "registry"), []);
});

test("the leaderboard stays strict however exploratory the question is", () => {
  const other = { ...withServing(), model: "Other/Model" };
  // assess() would allow this pair for a model question; the ranking does not.
  assert.equal(assess(withServing(), other, "model").suitability, "qualified");
  assert.deepEqual(eligibleLeaderboard(
    [{ key: "p", origin: "registry", result: other }], withServing(), "registry"), []);
});

test("every question explains itself before it is chosen", () => {
  for (const [key, value] of Object.entries(comparisonQuestions)) {
    assert.ok(value.title.length > 5, key);
    assert.ok(value.detail.length > 40, key);
  }
  assert.match(comparisonQuestions.model.detail, /do not measure the same semantic work/);
});

test("no composite score and no universal threshold is produced", () => {
  const assessment = assess(withServing(), withServing(), "hardware");
  for (const value of Object.values(assessment)) {
    assert.notEqual(typeof value, "number");
  }
  assert.ok(["ranking", "qualified", "unsuitable"].includes(assessment.suitability));
});

// The illustrative examples the comparison page offers before any real result
// exists. They are fictional and labelled as such on the page; what they have
// to do is demonstrate the explanations honestly, which means each one has to
// land where it claims to land.
const example = (key) => comparisonExamples.find((entry) => entry.key === key).result;
const verdict = (key, question) => assess(example("example-reference"), example(key), question).suitability;

test("the illustrative examples are not kept out of the public registry", () => {
  for (const entry of comparisonExamples) {
    assert.equal(entry.origin, "example");
    assert.match(entry.result.id, /^example-/);
    assert.equal(entry.result.submitter, "Illustrative setup");
  }
});

test("the uncatalogued example renders its eligibility and never joins a ranking of models", () => {
  const entry = comparisonExamples.find((candidate) => candidate.key === "example-uncatalogued");
  assert.ok(entry, "the preview carries a schema 1.2 example to render");
  assert.equal(entry.result.schemaVersion, "1.2");
  const summary = summarize(entry.result);
  const section = summary.sections.find((s) => s.id === "eligibility");
  assert.equal(section.rows.find((row) => row.label === "Licence").value, "apache-2.0");
  assert.match(summary.qualifications.join(" "), /not catalogued and is not asking to be/);
  // A different model on the same machine, with its own context window. Only
  // the question about what one machine does across workloads lets both of
  // those differ; asking for a repeat of the same setup says no, and so does
  // asking about models alone, because the context window is not the model.
  const verdictFor = (question) =>
    assess(example("example-reference"), entry.result, question).suitability;
  assert.equal(verdictFor("exact"), "unsuitable");
  assert.equal(verdictFor("workload"), "qualified");
  assert.ok(assess(example("example-reference"), entry.result, "model").blockers
    .includes("Different context length"));
});

test("the example hardware comparison qualifies for the leaderboard but is not a repeat", () => {
  assert.equal(verdict("example-cpu-b", "setups"), "ranking");
  assert.equal(verdict("example-cpu-b", "exact"), "unsuitable");
  assert.equal(verdict("example-cpu-b", "hardware"), "qualified");
  assert.equal(verdict("example-cpu-b", "runtime"), "unsuitable");
  assert.equal(verdict("example-cpu-b", "workload"), "unsuitable");
  const assessment = assess(example("example-reference"), example("example-cpu-b"), "hardware");
  assert.deepEqual(assessment.blockers, []);
  assert.ok(assessment.differences.some(text => text.startsWith("Serving CPU:")));
});

test("a confounded example is comparable only where the question allows it", () => {
  // The hardware, runtime and placement all changed.
  assert.equal(verdict("example-runtime-b", "exact"), "unsuitable");
  assert.equal(verdict("example-runtime-b", "hardware"), "qualified");
  assert.equal(verdict("example-runtime-b", "runtime"), "unsuitable");
  const strict = assess(example("example-reference"), example("example-runtime-b"), "exact");
  assert.ok(strict.blockers.includes("Different weight placement"));
  assert.ok(strict.reasons.some((text) => text.includes("Weight placement differs")));
});

test("an example with gaps reports what nobody recorded, by name", () => {
  const assessment = assess(example("example-reference"), example("example-missing"), "model");
  assert.ok(assessment.missing.some((text) => text.includes("Quantization is not recorded")));
  assert.ok(assessment.missing.some((text) => text.includes("Weights identity is not established on the other run")));
  // Unrecorded is not the same as different: the gaps are listed separately
  // from the differences, and nothing is invented to fill them.
  assert.ok(!assessment.missing.some((text) => text.includes("against")));
  assert.equal(verdict("example-missing", "exact"), "unsuitable");
});

test("a bridged example is comparable with a direct one under no question", () => {
  for (const question of Object.keys(comparisonQuestions)) {
    assert.equal(verdict("example-bridged", question), "unsuitable", question);
  }
  const assessment = assess(example("example-reference"), example("example-bridged"), "hardware");
  assert.ok(assessment.blockers.includes("Different transport"));
  assert.ok(assessment.reasons.some((text) => text.includes("never subtracted")));
});

test("a different-model example is comparable only when that is the question", () => {
  assert.equal(verdict("example-model-b", "exact"), "unsuitable");
  assert.equal(verdict("example-model-b", "hardware"), "unsuitable");
  assert.equal(verdict("example-model-b", "model"), "qualified");
  const assessment = assess(example("example-reference"), example("example-model-b"), "model");
  assert.ok(assessment.reasons.some((text) => text.includes("token is not a unit of meaning")));
  assert.ok(assessment.differences.some((text) => text.startsWith("Model:")));
});

test("only the directly comparable examples are offered for ranking", () => {
  const ranked = eligibleLeaderboard(comparisonExamples, example("example-reference"), "example");
  assert.deepEqual(ranked.map((entry) => entry.key).sort(),
                   ["example-cpu-b", "example-gpu-a", "example-reference"]);
});

test("a vision-language model retains its capability on a text-only run", () => {
  const record = readResultRecord("vl", uncataloguedFixture({ eligibility: { modality: "image-text-to-text" } }));
  assert.equal(record.eligibility.modality, "image-text-to-text");
});
