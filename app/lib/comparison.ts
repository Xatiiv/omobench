import type { ResultRecord } from "./result-record";

export type MetricKey = "outputTokensPerSecond" | "ttftP50" | "ttftP95" | "itlP50" | "itlP95";
export type ComparisonEntry = { key: string; origin: "registry" | "local" | "example"; result: ResultRecord };
export const metrics: Record<MetricKey, { title: string; unit: string; higher: boolean }> = {
  outputTokensPerSecond: { title: "Output throughput", unit: "tok/s", higher: true },
  ttftP50: { title: "First token, p50", unit: "ms", higher: false },
  ttftP95: { title: "First token, p95", unit: "ms", higher: false },
  itlP50: { title: "Between tokens, p50", unit: "ms", higher: false },
  itlP95: { title: "Between tokens, p95", unit: "ms", higher: false },
};

// How this result's requests reached its server, for a reader rather than a
// schema. A 1.0 result records nothing here: the registry refused bridged
// evidence outright, so it was a direct run, and this says which of the two
// established that.
export function transportLabel(result: ResultRecord): string {
  if (result.transport.kind === "windows-wsl-stdio-bridge") {
    return "Windows–WSL bridge · its latency is inside every number here";
  }
  return result.transportRecorded ? "Direct to the server" : "Direct (not separately recorded)";
}

export function servingLabel(result: ResultRecord): string {
  if (!result.serving) return "Serving environment not recorded";
  return result.serving.relationship === "windows-host-wsl-runner"
    ? "Windows host served, WSL2 runner measured"
    : "One host served and measured";
}

export function placementLabel(result: ResultRecord): string {
  const mode = result.serving?.placement.mode ?? "unknown";
  if (mode === "cpu-gpu-offload") {
    return `Split CPU/GPU — ${result.serving?.placement.detail ?? "split not recorded"}`;
  }
  if (mode === "unknown") return "Not recorded";
  return mode === "cpu-only" ? "CPU only" : "GPU only";
}

// The context window the server was started with, where the contributor
// declared it. "Not recorded" is its own answer: a 1.0 result never collected
// it, and a 1.1 result only has it if somebody wrote it down.
export function contextLabel(result: ResultRecord): string {
  const value = context(result);
  return value ? `${value} tokens` : "Not recorded";
}

export function quantizationLabel(result: ResultRecord): string {
  return result.quantization?.trim() || "Not recorded";
}

export function runtimeLabel(result: ResultRecord): string {
  const engine = result.serving?.engine;
  const application = result.serving?.application;
  if (result.engineBuildIssue) {
    const host = application ? `${application.name} ${application.version}` : result.framework;
    return `${host} · Engine build unclear`;
  }
  const build = engine?.name
    ? `${engine.name} ${engine.version ?? ""}`.trim()
    : `${result.framework} ${result.frameworkVersion}`.trim();
  // The hosting application's release and the engine build it embeds are two
  // different versions, so they are never run together into one string.
  return application ? `${build} · hosted by ${application.name} ${application.version}` : build;
}

export function tokenizerLabel(result: ResultRecord): string {
  if (!result.tokenizer) return "Not recorded";
  const loaded = result.tokenizer.loaded === "loaded-before-run"
    ? "loaded before the run" : "not loaded by OmoBench";
  return `${result.tokenizer.source} · ${result.tokenizer.revision ?? "revision not recorded"} · ${loaded}`;
}

// The leaderboard assesses the workload. A repeat additionally holds the
// recorded setup fixed. Exploratory questions never change leaderboard entry.
export type ComparisonQuestion = "setups" | "exact" | "hardware" | "runtime" | "model" | "workload";
export type Suitability = "ranking" | "qualified" | "unsuitable";

export const comparisonQuestions: Record<ComparisonQuestion, { title: string; detail: string }> = {
  setups: {
    title: "Same workload across setups",
    detail: "Compare whole setups on the leaderboard workload. Hardware, runtime and settings can all affect the result.",
  },
  exact: {
    title: "Repeat of the same setup",
    detail: "Check that the workload, serving hardware, runtime build, placement and recorded settings match. Matching records cannot prove it was the same physical machine.",
  },
  hardware: {
    title: "Different hardware",
    detail: "Compare different recorded hardware on the same workload. Check for changes in runtime, placement and settings before attributing a difference to hardware.",
  },
  runtime: {
    title: "Different serving runtime",
    detail: "Compare engine or application builds on matching serving hardware. Check placement and settings for other changes.",
  },
  model: {
    title: "Explore models",
    detail: "Explore models on the same benchmark profile. Token rates across models do not measure the same semantic work or answer quality.",
  },
  workload: {
    title: "Workloads on matching hardware",
    detail: "Keep the recorded CPU, RAM and inference devices fixed. Explore workloads on that hardware. Speed cannot tell you the quality of an answer.",
  },
};

type Dimension = {
  id: string;
  label: string;
  varies: ComparisonQuestion[];
  value: (result: ResultRecord) => string | null;
  blocker: string;
  group?: "hardware" | "runtime";
  // Optional details (e.g. installed RAM alongside reported RAM) can be
  // absent on both sides. One-sided evidence cannot establish a fixed match.
  optional?: boolean;
};

const machineChanges: ComparisonQuestion[] = ["setups", "hardware", "model"];
const softwareChanges: ComparisonQuestion[] = ["setups", "hardware", "runtime", "model", "workload"];

function gpuLayout(r: ResultRecord): string | null {
  if (r.executionDevice === "cpu") return "CPU only";
  if (!r.hardware.gpus.length || r.hardware.gpus.some(g => !g.model || !g.count || !g.memoryGb)) return null;
  // Compare inference cards only. Ignore enumeration order, preserve each
  // model's count and capacity. Two 8 GB cards are not one 16 GB card.
  return r.hardware.gpus.map(g => `${g.count} × ${g.vendor ?? "unspecified"} ${g.model} (${g.memoryGb} GB each)`)
    .sort().join(" + ");
}

function context(r: ResultRecord): string | null {
  const values = r.serving?.settings.filter(s => s.name === "context_length");
  if (values?.length !== 1 || values[0].provenance === "unknown") return null;
  const tokens = Number(values[0].value);
  return Number.isSafeInteger(tokens) && tokens > 0 ? String(tokens) : null;
}

function settings(r: ResultRecord): string | null {
  if (!r.serving) return null;
  const rest = r.serving.settings.filter(s => s.name !== "context_length");
  if (rest.some(s => !s.value.trim() || s.provenance === "unknown")) return null;
  return JSON.stringify(rest.map(s => [s.name, s.value]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function tokenizerRevision(r: ResultRecord): string | null {
  if (r.tokenizer?.loaded !== "loaded-before-run") return null;
  const value = r.tokenizer.revision;
  return value && /^(?:[a-f0-9]{40}|local-sha256:[a-f0-9]{64})$/i.test(value) ? value.toLowerCase() : null;
}

const dimensions: Dimension[] = [
  // Fixed under every question. The workload has to be the same workload, and
  // a relay inside every request is not a property of the thing measured.
  {
    id: "profile", label: "Benchmark profile", varies: [], blocker: "Different benchmark profile",
    value: (r) => r.profile || null,
  },
  {
    id: "profileBytes", label: "Profile checksum", varies: [],
    blocker: "Different or missing profile checksum", value: (r) => r.profileSha256 || null,
  },
  {
    id: "runner", label: "Runner version", varies: [],
    blocker: "Different or missing runner version", value: (r) => r.runnerVersion || null,
  },
  {
    id: "transport", label: "Transport", varies: [], blocker: "Different transport",
    value: (r) => r.transport.kind,
  },
  {
    id: "arrangement", label: "Serving arrangement", varies: [],
    blocker: "Different serving arrangement",
    value: (r) => r.serving?.relationship ?? "same-host",
  },

  // The model and the bytes behind it. Only exploration of models and workloads lets these
  // differ, and then only with the warning that token rates across models do
  // not measure the same work.
  { id: "model", label: "Model", varies: ["model", "workload"], blocker: "Different model",
    value: (r) => r.model || null },
  {
    // Judged by weightsIdentity() below, not by string equality: an
    // identity nobody established is never an agreement, and a file
    // fingerprint and a repository commit are different kinds of thing, and
    // a bare revision with no recorded kind establishes neither.
    id: "weights", label: "Weights", varies: ["model", "workload"],
    blocker: "Different weights", value: (r) => describeWeights(weightsIdentity(r)),
  },
  {
    id: "quantization", label: "Quantization", varies: ["model", "workload"],
    blocker: "Different quantization",
    value: (r) => (r.quantization?.trim() ? r.quantization : null),
  },
  {
    id: "tokenizer", label: "Tokenizer", varies: ["model", "workload"],
    blocker: "Different or unrecorded tokenizer source",
    value: (r) => r.tokenizer ? `${r.tokenizer.kind} · ${r.tokenizer.source}` : null,
  },
  {
    id: "tokenizerRevision", label: "Tokenizer revision", varies: ["model", "workload"],
    blocker: "Different tokenizer revision", value: tokenizerRevision,
  },
  {
    id: "catalog", label: "Catalog status", varies: ["model", "workload"],
    blocker: "One model is proposed, not catalogued",
    // Three states, and only one of them is a pending request. An
    // uncatalogued result was accepted on its own declared eligibility; it is
    // not waiting on anybody, so it is not held out of a ranking as if it were.
    value: (r) => (r.catalogStatus === "proposed" ? "proposed, not catalogued" : "catalogued"),
  },

  {
    id: "placement", label: "Weight placement", varies: ["hardware", "runtime", "workload"],
    blocker: "Different weight placement",
    value: r => {
      const placement = r.serving?.placement;
      if (!placement || placement.mode === "unknown") return null;
      if (placement.mode !== "cpu-gpu-offload") return placement.mode;
      return placement.detail ? `split CPU/GPU · ${placement.detail}` : null;
    },
  },
  {
    id: "context", label: "Context length", varies: ["workload"],
    blocker: "Different context length", value: context,
  },
  {
    id: "cpu", label: "Serving CPU", group: "hardware", varies: machineChanges,
    blocker: "Different serving CPU", value: r => {
      const cpu = r.serving ? r.serving.host.cpu.value : r.hardware.cpu;
      return cpu && cpu === r.hardware.cpu ? cpu : null;
    },
  },
  {
    id: "cores", label: "CPU cores", group: "hardware", varies: machineChanges, optional: true,
    blocker: "Different CPU core count", value: r => r.serving?.host.cpuCores?.value?.toString() ?? null,
  },
  {
    id: "threads", label: "CPU threads", group: "hardware", varies: machineChanges, optional: true,
    blocker: "Different CPU thread count", value: r => r.serving?.host.cpuThreads?.value?.toString() ?? null,
  },
  {
    id: "ram", label: "Reported RAM (GB)", group: "hardware", varies: machineChanges,
    blocker: "Different reported RAM",
    value: r => {
      const ram = r.serving ? r.serving.host.ramGb.value : r.hardware.ramGb;
      return ram && ram === r.hardware.ramGb ? String(ram) : null;
    },
  },
  {
    id: "installed", label: "Installed RAM (GB)", group: "hardware", varies: machineChanges, optional: true,
    blocker: "Different installed RAM", value: r => r.serving?.host.ramInstalledGb?.value?.toString() ?? null,
  },
  {
    id: "gpus", label: "Inference GPUs", group: "hardware", varies: machineChanges,
    blocker: "Different inference GPU layout", value: gpuLayout,
  },
  {
    id: "device", label: "Execution device", group: "hardware", varies: machineChanges,
    blocker: "Different execution device", value: r => r.executionDevice,
  },
  {
    id: "runtime", label: "Runtime build", group: "runtime", varies: softwareChanges,
    blocker: "Different runtime build", value: r => `${r.framework} · ${r.frameworkVersion}`,
  },
  {
    id: "engine", label: "Inference engine", group: "runtime", varies: softwareChanges,
    blocker: "Different inference engine", value: r => r.serving?.engine.version && r.serving.engine.provenance !== "unknown"
      ? `${r.serving.engine.name} · ${r.serving.engine.version}` : null,
  },
  {
    id: "app", label: "Serving application", group: "runtime", varies: softwareChanges, optional: true,
    blocker: "Different serving application", value: r => r.serving?.application
      ? `${r.serving.application.name} · ${r.serving.application.version}` : null,
  },
  {
    id: "os", label: "Serving OS", varies: softwareChanges, blocker: "Different serving OS",
    value: r => r.serving ? r.serving.host.os.value : r.hardware.os,
  },
  {
    id: "driver", label: "GPU driver", varies: softwareChanges, optional: true,
    blocker: "Different GPU driver", value: r => r.hardware.driverVersion,
  },
  {
    id: "bridge", label: "Bridge version", varies: softwareChanges, optional: true,
    blocker: "Different bridge version", value: r => r.transport.bridgeVersion,
  },
  {
    id: "protocol", label: "Transport protocol", varies: softwareChanges,
    blocker: "Different transport protocol", value: r => r.transportRecorded ? r.transport.protocol : null,
  },
  {
    id: "settings", label: "Other server settings", varies: softwareChanges,
    blocker: "Different server settings", value: settings,
  },
  {
    id: "arguments", label: "Runtime arguments", varies: softwareChanges,
    blocker: "Different runtime arguments", value: r => JSON.stringify(r.runtimeArguments),
  },
];

export type ComparisonAssessment = {
  suitability: Suitability;
  question: ComparisonQuestion;
  // The short statements that exclude a pair for this particular question.
  blockers: string[];
  // Why it is what it is, in prose, for the reader rather than the filter.
  reasons: string[];
  missing: string[];
  differences: string[];
};

// --- weights identity ---------------------------------------------------------

// A value recorded as a revision that names a place instead of bytes: a drive,
// a share, an absolute or relative path, a home directory, or any URL.
const PATH_LIKE = /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\|\/\/|\/|~|\.{1,2}(?:[\\/]|$))/;
const URL_LIKE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const MOVING = new Set(["main", "master", "head", "latest"]);

export type WeightsIdentity =
  | { established: true; kind: "file-fingerprint" | "repository-commit"; key: string; label: string;
      provenance: string | null }
  | { established: false; why: string };

/** What a record establishes about its weights, typed, without guessing from a string's shape. */
export function weightsIdentity(result: ResultRecord): WeightsIdentity {
  const weights = result.weights;
  if (weights?.identity === "content-hash" && weights.manifestSha256) {
    return { established: true, kind: "file-fingerprint", key: weights.manifestSha256,
      label: `file fingerprint ${weights.manifestSha256}`, provenance: weights.provenance };
  }
  if (weights?.identity === "repository-revision" && weights.repository && weights.repositoryRevision) {
    return { established: true, kind: "repository-commit", key: `${weights.repository}@${weights.repositoryRevision}`,
      label: `${weights.repository} at ${weights.repositoryRevision}`, provenance: weights.provenance };
  }
  // No typed identity. The record stays readable and its revision is shown
  // wherever the run is, but a bare model.revision never establishes which
  // bytes ran: its contract was "an immutable model revision or commit SHA"
  // and never recorded which of those a value is, nor checked it against
  // anything. Two equal strings of that kind are equal strings, not the same
  // weights, so they are never read as agreeing. Nothing about a value's
  // length or shape changes that.
  const revision = (result.modelRevision ?? "").trim();
  if (!revision) return { established: false, why: "no weights revision is recorded" };
  if (URL_LIKE.test(revision)) return { established: false, why: `the recorded revision (${revision}) is a URL, which names a place, not bytes` };
  if (PATH_LIKE.test(revision) || revision.includes("\\") || revision.includes("/")) {
    return { established: false, why: `the recorded revision (${revision}) is a local folder path, which identifies no bytes` };
  }
  if (MOVING.has(revision.toLowerCase())) return { established: false, why: `the recorded revision (${revision}) is a label that moves` };
  return { established: false,
    why: `the recorded revision (${revision}) does not say what it identifies: a repository commit, a file hash or `
      + "something else. The record was made before weights identities were typed, and nothing in it establishes which" };
}

function describeWeights(identity: WeightsIdentity): string | null {
  return identity.established ? identity.label : null;
}

const KIND_WORDS = {
  "file-fingerprint": "a fingerprint of the model files",
  "repository-commit": "a repository commit",
} as const;

function compareWeights(left: ResultRecord, right: ResultRecord):
    { same: true; note?: string } | { same: false; blocker: string; reason: string } {
  const a = weightsIdentity(left), b = weightsIdentity(right);
  if (!a.established || !b.established) {
    const parts = [!a.established ? `the reference run: ${a.why}` : null, !b.established ? `the other run: ${b.why}` : null]
      .filter(Boolean).join("; ");
    return { same: false, blocker: "Weights identity not established",
      reason: `Whether these runs used the same weights cannot be established (${parts}).` };
  }
  if (a.kind !== b.kind) {
    return { same: false, blocker: "Weights identified differently",
      reason: `One run identifies its weights by ${KIND_WORDS[a.kind]} and the other by ${KIND_WORDS[b.kind]}; `
        + "the two are not interchangeable, so they cannot be shown to be the same bytes." };
  }
  if (a.key !== b.key) {
    return { same: false, blocker: "Different weights", reason: `Different weights: ${a.label} against ${b.label}.` };
  }
  const chosen = [a, b].some(id => id.provenance === "contributor-selected");
  return { same: true, note: chosen
    ? "Weights: the same file fingerprint, at least one chosen by its contributor after the run rather than verified as the file served."
    : undefined };
}

export function isDirectQuestion(question: ComparisonQuestion): boolean {
  return question === "setups" || question === "exact";
}

export function assess(
  reference: ResultRecord,
  candidate: ResultRecord,
  question: ComparisonQuestion = "exact",
): ComparisonAssessment {
  const blockers: string[] = [];
  const reasons: string[] = [];
  const missing: string[] = [];
  const differences: string[] = [];
  const changed = new Set<NonNullable<Dimension["group"]>>();
  const exploratory = !isDirectQuestion(question);
  const exclude = (blocker: string, reason: string) => {
    blockers.push(blocker);
    reasons.push(reason);
  };

  for (const dimension of dimensions) {
    const allowed = dimension.varies.includes(question);
    if (dimension.group === "runtime" && dimension.id !== "app"
        && (reference.engineBuildIssue || candidate.engineBuildIssue)) {
      // The top-level version repeats the engine build. Neither copy is
      // evidence for or against an engine change when the build is unclear.
      if (dimension.id === "runtime") {
        const side = reference.engineBuildIssue && candidate.engineBuildIssue ? "both runs"
          : reference.engineBuildIssue ? "the reference run" : "the other run";
        const explanation = `Engine build unclear on ${side}. Check the original runtime declarations.`;
        missing.push(explanation);
        if (question === "exact" || question === "runtime") exclude("Engine build unclear", explanation);
      }
      continue;
    }
    if (dimension.id === "weights") {
      for (const [result, where] of [[reference, "the reference run"], [candidate, "the other run"]] as const) {
        if (!weightsIdentity(result).established) missing.push(`Weights identity is not established on ${where}`);
      }
      const verdict = compareWeights(reference, candidate);
      if (verdict.same) {
        if (verdict.note) differences.push(verdict.note);
      } else if (allowed) {
        differences.push(`Weights: ${verdict.reason}`);
      } else {
        exclude(verdict.blocker, `${verdict.reason} This comparison holds the weights fixed.`);
      }
      continue;
    }
    const left = dimension.value(reference);
    const right = dimension.value(candidate);
    if (left === null || right === null) {
      if (dimension.id === "app" && left === right) continue;
      if (dimension.id === "bridge" && reference.transport.kind === "direct" && candidate.transport.kind === "direct") continue;
      if (dimension.id === "driver" && reference.executionDevice === "cpu" && candidate.executionDevice === "cpu") continue;
      const side = left === right ? "either run" : left === null ? "the reference run" : "the other run";
      const gap = `${dimension.label} is not recorded on ${side}`;
      missing.push(gap);
      if (!allowed && !(dimension.optional && left === right)) {
        exclude(`${dimension.label} not recorded`, gap + ".");
      }
      continue;
    }
    if (dimension.id === "catalog" && left === right && reference.catalogStatus === "proposed" && !allowed) {
      exclude("Proposed model", "Proposed models are excluded from the leaderboard.");
    }
    if (left === right) continue;
    // A CPU-only and a GPU-only run can share a leaderboard workload.
    // Neither can be an exact repeat of the other.
    if (dimension.id === "placement" && (question === "setups" || question === "model")
        && [left, right].every(v => v === "cpu-only" || v === "gpu-only")) {
      differences.push(`Weight placement: ${left} against ${right}`);
      continue;
    }
    if (dimension.group) changed.add(dimension.group);
    if (allowed) {
      differences.push(`${dimension.label}: ${left} against ${right}`);
      continue;
    }
    exclude(dimension.blocker, dimension.id === "transport"
      ? `Different transport: ${left} against ${right}. Bridge latency was never subtracted.`
      : dimension.id === "catalog"
      ? "One model is proposed. Its measurements are real; its identity is still a request, so it does not join a ranking."
      : `${dimension.label} differs (${left} against ${right}). This question holds it fixed.`);
  }

  if (question === "hardware" && !changed.has("hardware")) {
    exclude("No hardware difference established", "Choose runs with a recorded difference in serving hardware.");
  }
  if (question === "runtime" && !changed.has("runtime") && !blockers.includes("Engine build unclear")) {
    exclude("No runtime difference established", "Choose runs with a different engine or application build.");
  }
  if (changed.has("hardware") && changed.has("runtime")) {
    reasons.push("Hardware and runtime differ. The measurements describe both changes together.");
  }

  // A run that cannot be shown to have been running throughout never ranks,
  // whatever the question. The registry refuses such a bundle, so one should
  // not be here at all — but a bundle can be read from a file, a fork or a
  // branch that never went through the registry, and a measurement that may
  // contain time the machine was not running is not a measurement of the
  // model under any question somebody might ask of it.
  //
  // The two states are kept apart in what they say, because only one of them
  // is a conclusion: a confirmed suspension, against two clocks that
  // disagreed while the kernel recorded nothing.
  for (const [record, side] of [[reference, "This run"], [candidate, "The other run"]] as const) {
    const state = record.execution?.interruption?.state;
    if (state !== "suspended" && state !== "clock-jump") continue;
    const seconds = Math.round(record.execution?.interruption?.observedSeconds ?? 0);
    blockers.push(state === "suspended" ? "Suspended while measuring" : "Clocks disagreed while measuring");
    reasons.push(state === "suspended"
      ? `${side} was suspended for ${seconds} seconds while it was measuring. Nothing in a `
        + "benchmark can tell a paused machine from slow inference, so that time is inside its "
        + "latencies. It is kept for diagnosis and does not rank."
      : `${side} had its wall clock and monotonic clock disagree by ${seconds} seconds while it `
        + "was measuring, with no suspend recorded by the kernel. That is either a pause it was "
        + "never told about or an adjusted clock, and nothing establishes which, so it is not "
        + "established that the machine was running throughout. It does not rank.");
  }

  const suitability = blockers.length ? "unsuitable" : exploratory ? "qualified" : "ranking";
  if (suitability === "ranking") {
    reasons.unshift(question === "exact"
      ? "The declared workload matches, as do the recorded hardware, runtime, placement and settings."
      : "The declared workload matches. This ranking compares complete setups.");
  }
  // Said whenever the models differ on purpose, which is both questions that
  // let them. Measuring one machine across workloads is still not a ranking
  // of the workloads, and nothing here is a statement about answer quality.
  if ((question === "model" || question === "workload")
      && differences.some((text) => text.startsWith("Model:"))) {
    reasons.push("Token rates are not comparable across models as a measure of work done: a "
      + "token is not a unit of meaning, and two models do not spend them alike.");
  }
  return { suitability, question, blockers, reasons, missing, differences };
}

export function suitabilityLabel(assessment: ComparisonAssessment): string {
  if (assessment.suitability === "ranking") {
    return assessment.question === "exact" ? "Recorded setup matches" : "Same workload";
  }
  if (assessment.suitability === "qualified") return "Comparable, with qualifications";
  return "Not comparable for this question";
}

// Compare declared workloads, not configuration fingerprints: fingerprints
// include the hardware and runtime that people specifically want to compare.
export function incompatibilities(reference: ResultRecord, candidate: ResultRecord): string[] {
  return assess(reference, candidate, "setups").blockers;
}

export function metricDifference(value: number, reference: number, higher: boolean): { text: string; favorable: boolean | null } {
  if (![value, reference].every(n => Number.isFinite(n) && n >= 0)) return { text: "Unavailable", favorable: null };
  if (value === reference) return { text: "Same as reference", favorable: null };
  if (reference === 0) return { text: "Reference is zero, no percentage", favorable: null };
  const percent = (value - reference) / reference * 100;
  if (!Number.isFinite(percent)) return { text: "Difference outside display range", favorable: null };
  const magnitude = Math.abs(percent);
  const amount = magnitude < 0.1 ? "<0.1" : magnitude >= 1e6 ? formatMetric(magnitude) : new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(magnitude);
  return { text: `${amount}% ${percent > 0 ? "higher" : "lower"} than reference`, favorable: higher ? percent > 0 : percent < 0 };
}

export function formatMetric(value: number): string {
  return new Intl.NumberFormat("en-US", {
    maximumSignificantDigits: 4,
    notation: value >= 1e6 || (value > 0 && value < 0.001) ? "scientific" : "standard",
  }).format(value);
}

export function barPercent(value: number, maximum: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(maximum) || value < 0 || maximum <= 0) return 0;
  return Math.min(100, value / maximum * 100);
}

export function rankRuns(entries: ComparisonEntry[], metric: MetricKey): Array<{ entry: ComparisonEntry; rank: number }> {
  const sorted = entries.filter(entry => Number.isFinite(entry.result[metric]) && entry.result[metric] >= 0)
    .slice().sort((a, b) => {
      const delta = a.result[metric] - b.result[metric];
      return (metrics[metric].higher ? -delta : delta) || a.key.localeCompare(b.key);
    });
  let rank = 0;
  return sorted.map((entry, index) => {
    if (index === 0 || entry.result[metric] !== sorted[index - 1].result[metric]) rank = index + 1;
    return { entry, rank };
  });
}

export function eligibleLeaderboard(entries: ComparisonEntry[], reference: ResultRecord, mode: "registry" | "example") {
  return entries.filter(entry => entry.origin === mode && incompatibilities(reference, entry.result).length === 0);
}

export function comparisonHref(id: string, peers: string[] = []): string {
  const query = peers.length ? `&peers=${peers.map(encodeURIComponent).join(",")}` : "";
  return `/compare?run=${encodeURIComponent(id)}${query}`;
}
