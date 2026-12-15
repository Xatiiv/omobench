"use strict";

const $ = (id) => document.getElementById(id);
const activeStates = new Set(["running", "cancelling", "packaging", "preparing", "submitting"]);
let selected = null;
let setup = null;
let jobs = [];
let pending = false;
let preview = null;
const incoming = new URLSearchParams(location.hash.slice(1)).get("token");
if (incoming) {
  sessionStorage.setItem("omobench-token", incoming);
  history.replaceState(null, "", location.pathname);
}
const token = sessionStorage.getItem("omobench-token") || "";

// The same component the guided recipes mount, with the stages OmoBench can
// actually observe here: it did not download these weights, did not start this
// server and did not load its model, so those stages do not exist on this route.
const dashboard = new BenchmarkDashboard($("dashboard-mount"), {
  stages: BenchmarkDashboard.EXTERNAL_STAGES,
  stageNote: "Your server is already running; these are OmoBench's own runner stages",
  downloadProgress: false,
  serverLog: false,
});
let runStartedAt = null;
let lastKnownStageIndex = 0;
let requirements = null;

// GuideLLM's own accumulator.timings.status, mapped in telemetry.py. Without a
// snapshot the only honest statement is that OmoBench started its runner: it
// cannot see warmup or measurement until the runner reports them.
function externalStageKey(job, telemetry) {
  if (!["running", "cancelling"].includes(job.status)) return null;
  if (telemetry && telemetry.available) {
    if (telemetry.stage) return telemetry.stage === "starting" ? "starting_runner" : telemetry.stage;
    return "benchmarking";
  }
  return "starting_runner";
}

function notice(message, error = false) {
  $("notice").textContent = message;
  $("notice").classList.toggle("error", error);
  $("notice").hidden = !message;
}

async function api(path, data, binary = false) {
  const headers = {"X-OmoBench-Token": token};
  const options = {headers};
  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
    options.method = "POST";
    options.body = JSON.stringify(data);
  }
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json();
    throw new Error(body.error || "The request failed.");
  }
  return binary ? response.blob() : response.json();
}

function updateButtons() {
  const busy = pending || jobs.some((job) => activeStates.has(job.status));
  // The tokenizer is the one gate beyond the runner itself: the workload is
  // built and counted with it, so Run waits until the runner's own interpreter
  // has loaded it and encoded a sample prompt for the model chosen now.
  $("start-run").disabled = busy || !setup?.can_execute || !tokenizerReady();
  // The rest is advisory, never a gate. An uncatalogued model does not stop a
  // run -- the measurements would be just as real. What this does is make
  // sure nobody spends an hour discovering it.
  const outstanding = workflow ? workflow.blocking.run.length : 0;
  $("run-caution").hidden = !outstanding;
  if (outstanding) {
    const labels = workflow.checks
      .filter((item) => item.blocks === "run" && item.state !== "ok")
      .map((item) => item.label);
    $("run-caution").textContent =
      `${outstanding} thing(s) are not established yet: ${labels.join("; ")}. `
      + "You can still start the benchmark; these are the ones that would stop it or waste it.";
  }
  $("test-connection").disabled = busy;
  // Clicks are ignored while another request is in flight, so these are
  // disabled for exactly that long rather than silently doing nothing.
  ["connect-server", "serving-read", "detect-details"].forEach((id) => { $(id).disabled = pending; });
  $("package-button").disabled = busy || !setup?.can_validate;
  $("prepare-button").disabled = busy;
  $("download-bundle").disabled = busy;
  $("submit-button").disabled = busy || !preview?.can_submit || !$("submit-confirmed").checked;
  $("cancel-button").disabled = pending || jobs.find((job) => job.id === selected)?.status === "cancelling";
}

async function action(work) {
  if (pending) return;
  pending = true;
  notice("");
  updateButtons();
  try { await work(); }
  catch (error) { notice(error.message, true); }
  finally { pending = false; updateButtons(); }
}

function option(value, label = value) {
  const el = document.createElement("option");
  el.value = value;
  el.textContent = label;
  return el;
}

function fact(list, term, description) {
  const dt = document.createElement("dt"), dd = document.createElement("dd");
  dt.textContent = term; dd.textContent = description;
  list.append(dt, dd);
}

// What this profile will do, and what its result has to clear, before it runs
// rather than in a validator message afterwards. Everything shown is read from
// the profile's own declaration; nothing here predicts how long a particular
// machine will take.
function profileDetail() {
  if (!setup) return;
  const id = $("profile").value;
  const spec = setup.profiles[id];
  const brief = (setup.profile_briefings || {})[id] || {};
  const load = spec.profile.includes("streams=16") ? "16 streams" : "1 stream";
  // max_requests is the runner's total request budget, including warmup and
  // cooldown -- never label it "measured requests" here.
  $("profile-detail").textContent = `${spec.input_tokens.toLocaleString()} input tokens · ${spec.output_tokens} requested output tokens · ${load} · maximum ${spec.max_requests} total requests, including warmup and cooldown · up to ${spec.max_duration_seconds / 60} min`;

  const facts = $("profile-facts");
  facts.replaceChildren();
  if (brief.measured_requests) {
    fact(facts, "What it executes", `${brief.warmup_requests} warmup + ${brief.measured_requests} measured`
      + ` + ${brief.cooldown_requests} cooldown = ${brief.total_requests} requests.`
      + " Warmup and cooldown are excluded from every number.");
  }
  fact(facts, "When it stops", `Whichever comes first: the ${spec.max_requests}-request budget,`
    + ` or ${spec.max_duration_seconds / 60} minutes.`);
  if (brief.seconds_per_request_budget) {
    fact(facts, "Time the budget allows",
      `${brief.seconds_per_request_budget.toFixed(0)} seconds per request on average.`
      + " That is the ceiling divided by the request budget, not an estimate for your machine.");
  }
  if (brief.request_timeout_seconds) {
    fact(facts, "Stalled request", `A request that goes ${brief.request_timeout_seconds} seconds`
      + " without producing its next chunk fails. A slow but steady response is not a stall.");
  }

  $("profile-qualifies").textContent = brief.minimum_successful_requests
    ? `To qualify for the public registry this profile needs at least ${brief.minimum_successful_requests}`
      + ` successful measured requests and an error rate no higher than ${brief.maximum_error_rate_percent}%.`
      + " A benchmark that finishes is not automatically a result the registry takes."
    : "";
  $("profile-ceiling").textContent = "If the ceiling arrives before the request budget is done, the"
    + " request still streaming is cancelled, and a cancelled request counts as attempted and not"
    + " successful — so a run that ends on the clock usually misses the error rate above."
    + (brief.longer_alternative
      ? ` ${brief.longer_alternative} is the same workload with a longer ceiling.` : "");
}

// Which source is serving this page. Installing a newer companion does not
// change it: a managed installation keeps running the revision it was built
// with until an upgrade switches it over, and a checkout somebody selected
// runs whatever is in that checkout. So the panel says so itself, instead of
// leaving it to be inferred from a version file about a different program.
function renderSourceRevision(answer) {
  const dt = document.createElement("dt"), dd = document.createElement("dd");
  dt.textContent = "Panel source";
  if (!answer || !answer.revision) {
    dd.textContent = "Not recorded";
    dd.classList.add("unrecorded");
  } else {
    const short = answer.revision.slice(0, 12);
    dd.textContent = answer.source === "installer"
      ? `${short} · installed`
      : `${short} · checkout${answer.dirty ? ", edited since" : ""}`;
  }
  if (answer && answer.detail) dd.title = `${answer.detail}${answer.path ? ` (${answer.path})` : ""}`;
  $("machine").append(dt, dd);
}

async function refreshSetup() {
  setup = await api("/api/setup");
  $("runner-status").textContent = setup.runner_message;
  $("runner-status").classList.toggle("error", !setup.can_execute);
  const env = setup.environment;
  $("machine").replaceChildren();
  const facts = [["CPU", env.cpu || "Unknown"], ["RAM", env.ram_gb ? `${env.ram_gb} GB` : "Unknown"],
    ["GPU", (env.gpus || []).map((gpu) => `${gpu.model}${gpu.memory_gb ? ` · ${gpu.memory_gb} GB` : " · VRAM unknown"}`).join("; ") || "None detected"],
    ["Platform", env.operating_system], ["GuideLLM", env.guidellm || "Not installed"]];
  facts.forEach(([label, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = label; dd.textContent = value; $("machine").append(dt, dd);
  });
  renderSourceRevision(setup.source_revision);
  const currentProfile = $("profile").value;
  // A profile whose declared phases its runner does not enforce is offered for
  // reproducing earlier results, labelled, and never pre-selected.
  const contracts = setup.profile_contracts || {};
  const legacy = (id) => contracts[id] && contracts[id].declaration_matches_execution === false;
  const ids = Object.keys(setup.profiles).sort((a, b) => Number(legacy(a)) - Number(legacy(b)));
  $("profile").replaceChildren(...ids.map((id) => option(id, legacy(id) ? `${id} (legacy)` : id)));
  // Standard chat is the default everybody runs, so results compare. The
  // others stay available under More tests, unchanged.
  $("profile").value = currentProfile
    || (ids.includes("chat-small-v2") ? "chat-small-v2" : ids.find((id) => !legacy(id)) || ids[0]);
  renderProfileName();
  const framework = $("framework").value;
  $("framework").replaceChildren(...setup.frameworks.map((id) => option(id)));
  $("framework").value = framework || "llama.cpp";
  $("catalog-models").replaceChildren(...setup.catalog.map((id) => option(id)));
  profileDetail(); updateButtons();
}

function renderJobs() {
  $("runs-list").replaceChildren();
  if (!jobs.length) {
    const empty = document.createElement("p"); empty.className = "hint"; empty.textContent = "No runs yet."; $("runs-list").append(empty);
  }
  jobs.forEach((job) => {
    const button = document.createElement("button"), meta = document.createElement("span");
    button.type = "button"; button.className = "run-item";
    button.classList.toggle("selected", selected === job.id); button.textContent = job.model;
    meta.textContent = `${job.execution_device.toUpperCase()} · ${job.status} · ${new Date(job.created_at).toLocaleDateString()}`;
    button.append(meta); button.addEventListener("click", () => action(() => selectRun(job.id))); $("runs-list").append(button);
  });
  updateButtons();
}

function renderRun(job, telemetry = null) {
  // A response that arrived after the selection moved on must never overwrite
  // the run now on screen.
  if (job.id !== selected) return;
  $("run-panel").hidden = false;
  $("run-title").textContent = job.model;
  $("run-transport").hidden = !job.transport;
  $("run-transport").textContent = job.transport
    ? "Measured through the Windows bridge: the model ran on Windows, the benchmark runner in WSL. "
      + "The bridge's own latency is inside every number here and is never subtracted. This run can "
      + "be submitted once you describe the machine that served the model, below."
    : "";
  $("run-status").textContent = `${job.execution_device.toUpperCase()} · ${job.status}`;
  const duration = Math.max(0, Math.floor((new Date(job.finished_at || Date.now()) - new Date(job.created_at)) / 1000));
  $("run-meta").textContent = `${job.profile} · ${Math.floor(duration / 60)}m ${duration % 60}s · ${new Date(job.created_at).toLocaleString()}`
    + (job.tokenizer ? ` · tokenizer ${job.tokenizer}` : "");

  const active = ["running", "cancelling"].includes(job.status);
  const stageKey = externalStageKey(job, telemetry);
  if (stageKey) lastKnownStageIndex = Math.max(lastKnownStageIndex, dashboard.stageIndex(stageKey));
  dashboard.render({
    stageKey,
    lastKnownStageIndex,
    cancelling: job.status === "cancelling",
    runActive: active,
    telemetry,
    maxDurationSeconds: setup?.profiles?.[job.profile]?.max_duration_seconds,
    startedAt: runStartedAt,
    logText: job.log || "Waiting for the runner…",
  });
  $("cancel-button").hidden = !active;
  $("cancel-button").textContent = job.status === "cancelling" ? "Cancelling…" : "Cancel benchmark";
  $("cancel-button").disabled = pending || job.status === "cancelling";
  $("start-over-button").hidden = active;
  if (!active) {
    dashboard.finish({
      ok: job.status === "completed" && !!job.summary,
      status: job.status,
      // The runner on this route is OmoBench's own CLI process, which the
      // controller starts before the job exists at all.
      runnerStarted: true,
      errorMessage: job.error,
      createdAt: job.created_at,
      finishedAt: job.finished_at,
    });
  }

  $("metrics").hidden = !job.summary;
  $("download-summary").hidden = !job.summary;
  $("local-note").hidden = !job.summary || job.execution_device !== "cpu";
  if (job.summary) $("metrics").replaceChildren(...BenchmarkDashboard.metricCards(job.summary));
  $("run-path").textContent = job.run_path ? `Evidence: ${job.run_path}` : "";
  $("package-panel").hidden = !job.summary;
  $("package-panel-device").textContent = `${job.execution_device.toUpperCase()} evidence`;
  $("gpu-memory-field").hidden = job.execution_device === "cpu";
  $("validation-result").hidden = !job.validation;
  if (job.validation) {
    $("validation-result").textContent = job.validation.valid ? "Bundle validation passed. Review the files before submission." : job.validation.errors.join("\n");
    $("validation-result").classList.toggle("error", !job.validation.valid);
  }
  // Reviewable bundles can be inspected and downloaded even when the registry
  // will not take them yet; the preview says why and keeps submission shut.
  $("prepare-button").hidden = !(job.validation?.valid || job.validation?.reviewable);
  $("submission-link").hidden = true;
  const pr = job.submission?.pull_request_url;
  if (typeof pr === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr)) {
    const link = document.createElement("a"); link.href = pr; link.target = "_blank"; link.rel = "noopener"; link.textContent = "Open pull request on GitHub ↗";
    $("submission-link").replaceChildren(link); $("submission-link").hidden = false;
  }
}

// The whole set of publication requirements at once, before packaging is
// attempted. Local export never depends on any of them.
function renderRequirements(report) {
  requirements = report;
  $("publication-checklist").replaceChildren(...report.items.map((item) => {
    const li = document.createElement("li");
    li.className = `status-item ${item.ok === null ? "pending" : item.ok ? "ok" : "fail"}`;
    const strong = document.createElement("strong"), span = document.createElement("span");
    strong.textContent = item.label; span.textContent = item.detail;
    li.append(strong, span);
    return li;
  }));
  const missing = report.items.filter((item) => item.ok === false).length;
  $("publication-summary").textContent = missing
    ? `${missing} requirement${missing === 1 ? "" : "s"} still missing for a community submission. Your measurements are already saved, and "Save local report" works regardless.`
    : "Every requirement this panel can check is satisfied. Packaging and the registry validator remain the authority.";
}

async function selectRun(id) {
  selected = id; preview = null; requirements = null;
  $("submission-preview").hidden = true; $("submit-confirmed").checked = false;
  $("publication-checklist").replaceChildren(); $("publication-summary").textContent = "";
  const job = await api(`/api/runs/${id}`);
  if (selected !== id) return;
  selectedJob = job; detectedNow = []; aliasSuggestion = null;
  $("package-form").reset(); $("package-model").value = job.model; $("framework").value = "llama.cpp"; frameworkChanged();
  clearEditMarks();
  // Prefilled from the run, not typed: a canonical identity recorded with an
  // earlier packaging of this run may replace it.
  $("package-model").dataset.filledBy = "the identifier this run sent";
  // The identifier the run sent is a serving alias unless the curated list
  // already knows it; record it as that, and let the canonical identity be
  // confirmed separately.
  if (!(setup && (setup.catalog || []).includes(job.model)) && !$("served-model-id").value) {
    $("served-model-id").value = job.model;
  }
  const reused = applyCaptured(job);
  restoreWeightsIdentity(job);
  renderDetected(reused, []);
  // Verified managed-run metadata, when present, so packaging never requires typing a source by hand.
  $("package-model-source").value = job.model_source || "";
  runStartedAt = new Date(job.created_at).getTime();
  lastKnownStageIndex = 0;
  dashboard.prepareForRun({
    subtitle: `${job.model} · ${job.profile} · ${job.execution_device.toUpperCase()} declared`
      + (job.tokenizer ? ` · tokenizer ${job.tokenizer}` : ""),
  });
  // Best-effort: a run without telemetry (an older job, or one whose observer
  // disabled itself) still renders, honestly reporting it as unavailable.
  const telemetry = await api(`/api/runs/${id}/telemetry`).catch(() => null);
  if (selected !== id) return;
  renderRun(job, telemetry); renderJobs();
  // Reopening a saved run recomputes where it got to and what its evidence
  // says, rather than leaving the previous run's answers on screen.
  await refreshWorkflow();
  await refreshEvidence(id, Boolean(job.packaged));
}

function download(blob, name) {
  const url = URL.createObjectURL(blob), a = document.createElement("a");
  a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function frameworkChanged() {
  const generic = $("framework").value === "openai-compatible-other";
  $("description-field").hidden = !generic; $("server-description").required = generic;
}

$("profile").addEventListener("change", profileDetail);
$("framework").addEventListener("change", frameworkChanged);
$("refresh-setup").addEventListener("click", () => action(refreshSetup));
$("new-run").addEventListener("click", () => { $("configure").scrollIntoView({behavior: "smooth"}); $("endpoint").focus(); });
// Staged rather than pass/fail: "the server answered" and "this benchmark can
// run" are different claims, and the report says which one each stage made.
let lastServerCheck = null;
function renderServerCheck(report) {
  lastServerCheck = { ...report, model: $("model").value.trim() };
  const state = { ok: "ok", failed: "fail", unknown: "pending", skipped: "pending" };
  $("server-check").replaceChildren(...report.stages.map((stage) => {
    const li = document.createElement("li");
    li.className = `status-item ${state[stage.state] || "pending"}`;
    const strong = document.createElement("strong"), span = document.createElement("span");
    strong.textContent = stage.title;
    span.textContent = stage.detail;
    li.append(strong, span);
    // The tokenizer stage answers four separate questions; a passing syntax
    // check must not be read as a loaded, matching tokenizer.
    (stage.checks || []).forEach((check) => {
      const line = document.createElement("span");
      line.className = "sub-check";
      line.textContent = `${TOKENIZER_CHECK_LABELS[check.id] || check.id}: ${check.state} — ${check.detail}`;
      li.append(line);
    });
    return li;
  }));
  // Offered by the server itself, so the identifier can be chosen rather than typed.
  const served = report.models || [];
  $("served-models").replaceChildren(...served.map((id) => option(id)));
  const failed = report.stages.filter((stage) => stage.state === "failed");
  $("connection-result").textContent = report.ready
    ? `Ready for the checks performed, from: ${report.checked_from.toLowerCase()}.`
    : failed.length
    ? `${failed.length} check${failed.length === 1 ? "" : "s"} did not pass. ${report.checked_from}.`
    : `Some checks could not be completed. ${report.checked_from}.`;
  $("connection-result").classList.toggle("error", failed.length > 0);
  $("server-check-unknowns").replaceChildren(...report.not_established.map((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    return li;
  }));
  $("server-check-limits").hidden = false;
}


// --- Where you are, and what is in the way --------------------------------
// One request answers all of it: the six stages, and every check grouped by
// whether it would stop a run, a package or a submission. Three surfaces
// deciding for themselves whether a run is ready is three chances to disagree.
let workflow = null;

// The shared stages, gates, completion states and evidence summary. The guided
// page mounts the same component; the rules themselves live server-side.
const workflowView = new WorkflowView();

function workflowRequest() {
  const data = Object.fromEntries(new FormData($("package-form")));
  const enriched = withProvenance(data);
  enriched.endpoint = $("endpoint").value;
  enriched.tokenizer = $("tokenizer").value;
  enriched.windows_bridge = $("windows-bridge").checked;
  // Which model this run is about. A custom model chosen in the selector is
  // the canonical identity; the packaging field and the connect form are the
  // same answer typed in two other places, and whichever is filled in wins in
  // that order. Nothing here substitutes a different model for the one that
  // ran -- it only decides which field the contributor is using to name it.
  enriched.model = (!$("custom-workload").hidden && $("custom-model-id").value.trim())
    || $("package-model").value.trim() || $("model").value.trim();
  if (!$("custom-workload").hidden) {
    const revision = $("custom-revision").value.trim();
    if (revision && !enriched.model_revision) enriched.model_revision = revision;
    const quantisation = $("custom-quantisation").value.trim();
    if (quantisation && !enriched.quantization) enriched.quantization = quantisation;
    const runtime = $("custom-runtime").value.trim();
    if (runtime && !enriched.framework) enriched.framework = runtime;
    const build = $("custom-runtime-version").value.trim();
    if (build && !enriched.framework_version) enriched.framework_version = build;
  }
  if (selected) enriched.job = selected;
  return enriched;
}

function renderWorkflow(report) {
  workflow = report;
  workflowView.render(report);
  renderCatalogStatus(report.proposal);
  renderCustomEligibility(report);
  renderReviewSummary();
}

// The same answer the checklist gives, repeated beside the fields it is about,
// because that is where somebody filling them in is looking. It reports the
// server's verdict; it never computes one of its own.
//
// A complete declaration is one requirement met, not a submission cleared.
// Saying "publishable" here would merge four separate things: what the
// contributor has written down, whether a reviewer agrees with the licence,
// whether the run met the profile's thresholds, and whether everything else
// the registry asks for is present. Each is decided by somebody different, so
// each is said separately.
function renderCustomEligibility(report) {
  const notice = $("custom-eligibility");
  const checks = report.checks || [];
  const item = checks.find((check) => check.id === "eligibility");
  if (!item || $("custom-workload").hidden) { notice.hidden = true; return; }
  notice.hidden = false;
  notice.classList.toggle("error", item.state === "blocked");
  if (item.state !== "ok") {
    notice.textContent = item.state === "unknown"
      ? "Nothing declared yet. These four facts are what a public submission needs about the "
        + "model; the benchmark itself needs none of them."
      : `This declaration is incomplete. Still needed: ${item.observed}.`;
    return;
  }
  // What is left, named rather than summarised, from the server's own list.
  const label = (id) => (checks.find((check) => check.id === id) || {}).label || id;
  const remaining = ((report.blocking || {}).submit || [])
    .filter((id) => id !== "eligibility").map(label);
  notice.textContent =
    "Model eligibility is complete: a licence, a URL where it can be read, publicly "
    + "downloadable weights and a model type are all declared. That is this "
    + "model's eligibility, not permission to submit this result. Nothing here is checked: "
    + "a reviewer reads the licence itself, and the run still has to meet the profile's own "
    + "acceptance thresholds for successful requests and error rate. "
    + (remaining.length
       ? `Still outstanding for submission: ${remaining.join("; ")}.`
       : "Nothing else is outstanding for submission; the checklist below is the authority.");
}


// --- Connect, choose a model, confirm the hardware ----------------------------
//
// One path: connect to the server the person already runs, choose one of the
// models it reports, say where it runs, run the standard test. What is read
// here describes the machine at the moment the run starts, and the confirmed
// answer is recorded with the run itself.

let servedMetadata = {};
let servingRead = null;        // { source, host, devices }

function renderProfileName() {
  const id = $("profile").value;
  const standard = id === "chat-small-v2";
  $("profile-name").textContent = standard ? "Standard chat" : `${id}`;
  $("profile-summary").textContent = standard
    ? "chat-small-v2 — the same short chat workload everybody runs, so results compare."
    : "A different test from More tests. Results compare only with the same test.";
}
$("profile").addEventListener("change", renderProfileName);

function chooseModel(id, how) {
  $("model").value = id;
  $("model").dispatchEvent(new Event("input", { bubbles: true }));
  lastServerCheck = { server_metadata: servedMetadata[id] || null, model: id };
  $("connect-status").textContent = how;
  resolveModel(id);
}

// The served identifier stays what every request sends. The tokenizer is
// found separately -- a verified choice for this same model, the model file's
// own metadata, then a name match offered once for confirmation -- and is
// loaded and used to encode a sample in the runner before Run is enabled.
var modelResolution = null;    // what /api/model-resolve said for the current model
var tokenizerVerified = null;  // { model, source, revision } once it loaded and encoded
var tokenizerByPerson = false; // typed under Advanced: an override, never replaced

function tokenizerSource() { return $("tokenizer").value.trim() || $("model").value.trim(); }
function tokenizerReady() {
  return !!tokenizerVerified && tokenizerVerified.model === $("model").value.trim()
    && tokenizerVerified.source === tokenizerSource();
}
function tokenizerStatus(text, kind = "") {
  $("model-identity").hidden = false;
  $("tokenizer-status").textContent = text;
  $("tokenizer-status").className = kind;
  $("tokenizer-summary").textContent = tokenizerReady() ? `${tokenizerVerified.source} · ready` : "not checked yet";
  updateButtons();
}
function invalidateTokenizer() {
  // A check belongs to one model and one source; any change makes it stale.
  if (tokenizerVerified && !tokenizerReady()) tokenizerVerified = null;
  updateButtons();
}

function radioList(container, name, items, render) {
  container.replaceChildren(...items.map((item, index) => {
    const label = document.createElement("label"); label.className = "check";
    const radio = document.createElement("input"); radio.type = "radio"; radio.name = name; radio.value = String(index);
    const text = document.createElement("span"); text.textContent = render(item);
    label.append(radio, text); return label;
  }));
  if (items.length === 1) container.querySelector("input").checked = true;
}

function chosenModelFiles() {
  const files = modelResolution && modelResolution.served_model_id === $("model").value.trim()
    ? modelResolution.files : null;
  if (!files || !files.groups || !files.groups.length) return null;
  if (files.groups.length === 1) return files.groups[0].complete ? files.groups[0].files : null;
  const picked = document.querySelector('input[name="model_file_choice"]:checked');
  const group = picked ? files.groups[Number(picked.value)] : null;
  return group && group.complete ? group.files : null;
}

function renderModelFiles(files) {
  const choose = $("model-file-choose");
  choose.hidden = true;
  const status = $("model-file-status");
  if (!files || files.state === "no-root") {
    status.textContent = "Model folder not set. Set it under Model folder so OmoBench can read the model file and record which file the run used.";
    return;
  }
  if (files.state === "unreadable-root") { status.textContent = `The model folder could not be read: ${files.detail || ""}`; return; }
  if (files.state === "none") { status.textContent = `No model file for this model was found in ${files.root}.`; return; }
  const describe = (group) => `${group.files.length > 1 ? `${group.files.length} files, ` : ""}${group.files[0]}`
    + `${group.quantization ? ` · ${group.quantization}` : ""}${group.complete ? "" : ` · incomplete: ${group.missing} missing`}`;
  if (files.state === "found") {
    status.textContent = `Model file: ${describe(files.groups[0])}. Its identity is recorded when the run starts; it is fingerprinted after the run.`;
    return;
  }
  status.textContent = "Several files match this model. Choose the one your server has loaded, so the run records the right one.";
  choose.hidden = false;
  radioList($("model-file-list"), "model_file_choice", files.groups, describe);
}

async function resolveModel(id) {
  id = (id || "").trim();
  modelResolution = null; invalidateTokenizer();
  $("tokenizer-choose").hidden = true; $("tokenizer-fetch").hidden = true; $("tokenizer-fetch-plan").textContent = "";
  if (!id) { $("model-identity").hidden = true; return; }
  if (!tokenizerByPerson) $("tokenizer").value = "";
  tokenizerStatus("Finding the tokenizer for this model…");
  let report;
  try {
    report = await api("/api/model-resolve", { served_model_id: id, server_metadata: servedMetadata[id] || null });
  } catch (error) { tokenizerStatus(`Could not look the model up: ${error.message}`, "error"); return; }
  if ($("model").value.trim() !== id) return;  // the choice changed meanwhile
  modelResolution = report;
  renderModelFiles(report.files);
  if (tokenizerByPerson) { await verifyTokenizer($("tokenizer").value.trim(), "entered-by-you"); return; }
  const tokenizer = report.tokenizer || {};
  if (!tokenizer.needs_confirmation && tokenizer.source) {
    $("tokenizer").value = tokenizer.source;
    await verifyTokenizer(tokenizer.source, tokenizer.state, tokenizer.reason);
    return;
  }
  const candidates = tokenizer.candidates || [];
  if (candidates.length) {
    $("tokenizer-choose").hidden = false;
    $("tokenizer-choose-why").textContent = tokenizer.reason || "";
    radioList($("tokenizer-candidates"), "tokenizer_choice", candidates,
      (c) => `${c.source} · ${c.basis === "catalog-name" ? "curated catalog, by name" : c.basis === "huggingface-name" ? "Hugging Face, by name" : c.basis}`);
    tokenizerStatus("One question before the run: confirm where this model comes from.");
    return;
  }
  tokenizerStatus(tokenizer.reason || "No tokenizer was found for this model. Enter one under Advanced: tokenizer.", "error");
  $("tokenizer-details").open = true;
}

// Loads the tokenizer in the runner's own interpreter and encodes a sample.
// Offline first: a cached tokenizer needs no network. Downloading is a
// separate, explicit act.
async function verifyTokenizer(source, basis, why = "") {
  const model = $("model").value.trim();
  if (!source || !model) return;
  tokenizerStatus(`Checking ${source}: loading it in the runner and encoding a sample prompt…`);
  let report;
  try {
    report = await api("/api/tokenizer-preflight", {
      tokenizer: source, model, network: "none",
      identity_key: modelResolution && modelResolution.identity_key, basis,
    });
  } catch (error) { tokenizerStatus(`The tokenizer check could not run: ${error.message}`, "error"); return; }
  if ($("model").value.trim() !== model || tokenizerSource() !== source) return;
  if (report.ok) {
    tokenizerVerified = { model, source, revision: report.revision || null };
    const revision = report.revision ? ` · revision ${report.revision.replace(/^local-sha256:/, "local ").slice(0, 14)}` : "";
    tokenizerStatus(`Tokenizer ready: ${source}${revision}. Loaded from the local cache and encoded a sample prompt `
      + `(${report.encoded_tokens || "some"} tokens). ${why}`.trim(), "ok");
    $("tokenizer-fetch").hidden = true;
    return;
  }
  // The backend says what kind of failure this was and what would help; a
  // download is offered only when it can (files absent from the cache), or as
  // a retry once a network or access problem has been dealt with.
  showTokenizerFailure(source, report, false);
  $("tokenizer-fetch").onclick = () => action(async () => {
    const plan = await api("/api/tokenizer-download-plan", { tokenizer: source });
    $("tokenizer-fetch-plan").textContent = `From ${plan.source} into ${plan.destination}.`;
    tokenizerStatus(`Downloading the tokenizer files for ${source}…`);
    const fetched = await api("/api/tokenizer-preflight", {
      tokenizer: source, model, network: "download",
      identity_key: modelResolution && modelResolution.identity_key, basis,
    });
    if ($("model").value.trim() !== model || tokenizerSource() !== source) return;
    if (fetched.ok) {
      tokenizerVerified = { model, source, revision: fetched.revision || null };
      $("tokenizer-fetch").hidden = true;
      tokenizerStatus(`Tokenizer ready: ${source}. Downloaded, loaded and encoded a sample prompt; next time it works offline.`, "ok");
    } else {
      showTokenizerFailure(source, fetched, true);
    }
  });
}

// Recovery the backend can name: only "download" means a download can help;
// a network or access problem may be fixed and the download tried again.
const TOKENIZER_DOWNLOAD_HELPS = new Set(["download"]);
const TOKENIZER_RETRY_DOWNLOAD = new Set(["fix-network", "fix-access"]);

function showTokenizerFailure(source, report, afterDownload) {
  const recovery = report.recovery || "";
  const offer = TOKENIZER_DOWNLOAD_HELPS.has(recovery) || TOKENIZER_RETRY_DOWNLOAD.has(recovery);
  const text = recovery === "download" && !afterDownload
    ? `${source} is not on this machine yet. Download its tokenizer files (a few megabytes, never the model weights) to continue.`
    : `${source} cannot be used yet: ${report.message}`;
  tokenizerStatus(text, "error");
  $("tokenizer-fetch").hidden = !offer;
  $("tokenizer-fetch").textContent = afterDownload || TOKENIZER_RETRY_DOWNLOAD.has(recovery)
    ? "Try the download again" : "Download the tokenizer files";
  // Choosing a different source is done under Advanced: tokenizer.
  if (recovery === "choose-source") $("tokenizer-details").open = true;
}

$("tokenizer-confirm").addEventListener("click", () => action(async () => {
  const picked = document.querySelector('input[name="tokenizer_choice"]:checked');
  const candidates = (modelResolution && modelResolution.tokenizer && modelResolution.tokenizer.candidates) || [];
  const candidate = picked ? candidates[Number(picked.value)] : null;
  if (!candidate) throw new Error("Choose the repository your server's model comes from.");
  $("tokenizer").value = candidate.source;
  $("tokenizer-choose").hidden = true;
  await verifyTokenizer(candidate.source, "confirmed-by-you");
}));

$("tokenizer").addEventListener("input", () => {
  tokenizerByPerson = !!$("tokenizer").value.trim();
  invalidateTokenizer();
  tokenizerStatus(tokenizerByPerson ? "Override entered. Press Check tokenizer, or it is checked when you leave the field." : "");
});
$("tokenizer").addEventListener("change", () => action(async () => {
  const source = $("tokenizer").value.trim();
  if (source) await verifyTokenizer(source, "entered-by-you");
  else { tokenizerByPerson = false; await resolveModel($("model").value); }
}));

// The model folder: remembered by the panel, Windows paths accepted.
async function loadSettings() {
  const settings = await api("/api/settings").catch(() => null);
  if (!settings) return;
  $("model-root").value = settings.model_root || "";
  if (!$("weights-folder").value.trim() && settings.model_root) $("weights-folder").value = settings.model_root;
  $("model-root-summary").textContent = settings.model_root
    ? (settings.model_root_readable ? settings.model_root : `${settings.model_root} · cannot be read`)
    : "not set";
}
$("model-root-save").addEventListener("click", () => action(async () => {
  const settings = await api("/api/settings", { model_root: $("model-root").value.trim() });
  $("model-root-status").textContent = settings.model_root ? `Saved. Reading ${settings.model_root}.` : "Cleared.";
  await loadSettings();
  if ($("model").value.trim()) await resolveModel($("model").value);
}));
loadSettings();

$("connect-server").addEventListener("click", () => action(async () => {
  $("connect-status").textContent = "Connecting…";
  $("model-choice").hidden = true;
  const report = await api("/api/served-models", {
    endpoint: $("endpoint").value, windows_bridge: $("windows-bridge").checked,
  });
  servedMetadata = report.server_metadata || {};
  const models = report.models || [];
  $("served-models").replaceChildren(...models.map((id) => option(id)));
  if (!models.length) {
    $("model-manual").hidden = false;
    $("connect-status").textContent = report.reachable === false
      ? `No answer: ${report.detail || "the server did not respond"}`
      : `Connected, but the server did not list its models${report.detail ? ` (${report.detail})` : ""}. Enter the model ID below.`;
    return;
  }
  $("model-choice").hidden = false;
  $("model-choice-list").replaceChildren(...models.map((id) => {
    const label = document.createElement("label"); label.className = "check";
    const radio = document.createElement("input"); radio.type = "radio"; radio.name = "model_choice"; radio.value = id;
    radio.addEventListener("change", () => chooseModel(id, `Using ${id}.`));
    const text = document.createElement("span");
    const facts = servedMetadata[id];
    text.textContent = facts && facts.quantization ? `${id} · ${facts.quantization}` : id;
    label.append(radio, text);
    return label;
  }));
  if (models.length === 1) {
    $("model-choice-list").querySelector("input").checked = true;
    chooseModel(models[0], `Connected. Your server serves one model: ${models[0]}.`);
  } else {
    $("model").value = "";
    $("connect-status").textContent = `Connected. Your server reports ${models.length} models; choose the one to test.`;
  }
  await refreshWorkflow();
}));

$("model-manual-toggle").addEventListener("click", () => {
  $("model-manual").hidden = false;
  $("model").focus();
});
$("model").addEventListener("change", () => resolveModel($("model").value.trim()));
$("model").addEventListener("input", invalidateTokenizer);

// What the hardware read found. On Windows behind the bridge the companion
// reads it there; otherwise this machine is the server.
$("serving-read").addEventListener("click", () => action(async () => {
  $("serving-read-status").textContent = "Reading…";
  const bridged = $("windows-bridge").checked;
  let host = {}, devices = [], source;
  if (bridged) {
    const probe = await api("/api/serving-probe", { windows_bridge: true });
    host = { os: probe.os, cpu: probe.cpu, ram_gb: probe.ram_gb,
             cpu_cores: probe.cpu_cores ?? null, cpu_threads: probe.cpu_threads ?? null,
             ram_installed_gb: probe.ram_installed_gb ?? null };
    // Dedicated memory only, as the driver reports it. Null stays null: shared
    // graphics memory is never counted as VRAM.
    devices = (probe.accelerators || []).map((d) => ({ vendor: d.vendor, model: d.model, count: d.count || 1,
                                                        memory_gb: d.memory_gb ?? null }));
    source = "read on the Windows machine by the companion";
  } else {
    const env = (setup && setup.environment) || {};
    host = { os: env.operating_system, cpu: env.cpu, ram_gb: env.ram_gb };
    devices = (env.gpus || []).map((g) => ({ vendor: g.vendor || "other", model: g.model, count: g.count || 1,
                                              memory_gb: g.memory_gb || null }));
    source = "this machine, which is the server";
  }
  servingRead = { source, host, devices };
  renderServingRead();
}));

function renderServingRead() {
  const read = servingRead;
  if (!read) return;
  const cores = read.host.cpu_cores ? `${read.host.cpu_cores} cores${read.host.cpu_threads ? `, ${read.host.cpu_threads} threads` : ""}` : null;
  const memory = read.host.ram_installed_gb
    ? `${read.host.ram_installed_gb} GB installed${read.host.ram_gb ? ` (${read.host.ram_gb} GB usable)` : ""}`
    : read.host.ram_gb ? `${read.host.ram_gb} GB` : null;
  const rows = [["Serving OS", read.host.os], ["Processor", read.host.cpu], ["Cores", cores], ["Memory", memory],
    ["Graphics", read.devices.map((d) => `${d.count > 1 ? `${d.count} × ` : ""}${d.model} · `
      + `${d.memory_gb ? `${d.memory_gb} GB dedicated` : "VRAM not reported"}`).join("; ") || "None found"]];
  $("serving-host").replaceChildren(...rows.filter(([, v]) => v).flatMap(([label, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = label; dd.textContent = value; return [dt, dd];
  }));
  $("serving-read-status").textContent = `From ${read.source}.`;
  // The runner's own memory is a different machine's when bridged, and is
  // said separately so nobody reads it as the server's.
  const env = (setup && setup.environment) || {};
  $("runner-memory-note").textContent = $("windows-bridge").checked && env.ram_gb
    ? `OmoBench's runner runs in WSL with ${env.ram_gb} GB of memory. That is not the serving machine and is not recorded as it.`
    : "";
  const list = $("card-choice-list");
  list.replaceChildren(...read.devices.map((device, index) => {
    const label = document.createElement("label"); label.className = "check";
    const radio = document.createElement("input"); radio.type = "checkbox"; radio.name = "card_choice"; radio.value = String(index);
    const text = document.createElement("span");
    text.textContent = `${device.model}${device.memory_gb ? ` · ${device.memory_gb} GB` : ""}`;
    label.append(radio, text);
    return label;
  }));
  // A sole card is a suggestion, preselected; several are a question.
  if (read.devices.length === 1) {
    list.querySelector("input").checked = true;
    list.querySelector("span").textContent += " (the only card found)";
  }
  placementChanged();
}

function placement() {
  const chosen = document.querySelector('input[name="placement_choice"]:checked');
  return chosen ? chosen.value : null;
}

function placementChanged() {
  const mode = placement();
  const usesCard = mode === "gpu-only" || mode === "cpu-gpu-offload";
  $("card-choice").hidden = !usesCard || !servingRead || !servingRead.devices.length;
  $("split-detail-field").hidden = mode !== "cpu-gpu-offload";
  if (mode) $("execution-device").value = mode === "cpu-only" ? "cpu" : "gpu";
}
document.querySelectorAll('input[name="placement_choice"]').forEach((radio) => radio.addEventListener("change", placementChanged));

// The declaration sent with the run. Null when nothing was chosen.
function confirmedServing() {
  const mode = placement();
  if (!mode) return null;
  const devices = (servingRead && servingRead.devices) || [];
  // Every card ticked took part in inference; the others were present only.
  const used = new Set(Array.from(document.querySelectorAll('input[name="card_choice"]:checked'), (box) => Number(box.value)));
  if (mode !== "cpu-only") {
    if (!devices.length) return { error: "Read the serving hardware, or choose CPU only." };
    if (!used.size) return { error: "Tick the card or cards that run the model." };
  }
  if (mode === "cpu-gpu-offload" && !$("split-detail").value.trim()) {
    return { error: "Say how the weights were split, as your server reports it." };
  }
  return {
    placement: { mode, ...(mode === "cpu-gpu-offload" ? { detail: $("split-detail").value.trim() } : {}) },
    accelerators: devices.map((device, index) => ({
      vendor: device.vendor, model: device.model, count: device.count || 1,
      ...(device.memory_gb ? { memory_gb: device.memory_gb } : {}),
      role: mode !== "cpu-only" && used.has(index) ? "inference" : "present-not-used",
    })),
    host: servingRead ? Object.fromEntries(Object.entries(servingRead.host).filter(([, value]) => value !== null && value !== undefined)) : {},
    informed_by: servingRead ? [servingRead.source] : [],
  };
}

// In Review the licence section sits beside fields that already hold the
// model ID, revision, quantisation and runtime; its own copies would be a
// second answer to the same question, so they are not shown.
["custom-model-id", "custom-revision", "custom-quantisation", "custom-runtime",
 "custom-runtime-version", "custom-tokenizer"].forEach((id) => {
  const label = $(id) && $(id).closest ? $(id).closest("label") : null;
  if (label) label.hidden = true;
});

// --- Review & submit: one summary, and details filled from evidence ---------
//
// The rule for every fill below: an established fact goes into an empty field,
// with its source named; a field somebody typed into is never overwritten; and
// anything read from the machine *now* is not attached to a run that finished
// before this panel started without that person confirming it still applies.

let selectedJob = null;
let detectedNow = [];
let aliasSuggestion = null;

const EDITABLE = "#package-form input, #package-form select, #package-form textarea, "
  + "#identity-block input";

function clearEditMarks() {
  document.querySelectorAll(EDITABLE).forEach((element) => {
    delete element.dataset.userEdited; delete element.dataset.filledBy;
  });
}

document.addEventListener("input", (event) => {
  const target = event.target;
  if (target && target.matches && target.matches(EDITABLE) && event.isTrusted !== false) {
    target.dataset.userEdited = "1";
  }
});

function field(name) {
  return document.querySelector(`#package-form [name="${name}"]`) || $(name);
}

// Fill one field if it is empty and nobody edited it. Returns what happened,
// for the "Filled in for you" list: a fill, a kept value, or nothing.
function fill(element, value, label, source) {
  if (!element || value === undefined || value === null || String(value).trim() === "") return null;
  const text = String(value).trim();
  const current = (element.value || "").trim();
  if (current === text) return null;
  if (current && (element.dataset.userEdited || element.dataset.filledBy === undefined)) {
    return { label, value: current, source: `kept your value; ${source} says ${text}`, kept: true };
  }
  element.value = text;
  element.dataset.filledBy = source;
  return { label, value: text, source };
}

function applyCaptured(job) {
  // What the run itself recorded when it ran -- a managed recipe knows its
  // exact revision, quantisation and runtime build -- comes first.
  const ran = "recorded with this run when it ran";
  const own = job ? [
    fill(field("model_revision"), job.model_revision, "Weights revision", ran),
    fill(field("quantization"), job.quantization, "Quantisation", ran),
    fill(field("framework_version"), job.framework_version, "Runtime build", ran),
  ] : [];
  if (job && job.framework && !$("framework").dataset.userEdited
      && $("framework").querySelector(`option[value="${job.framework}"]`)) {
    $("framework").value = job.framework; frameworkChanged();
  }
  const atStart = job && job.serving_at_start;
  if (atStart) {
    const before = "confirmed by you before this run started";
    const host = atStart.host || {};
    own.push(fill($("serving-os"), host.os, "Serving OS", before));
    own.push(fill($("serving-cpu"), host.cpu, "Serving processor", before));
    own.push(fill($("serving-ram-gb"), host.ram_gb, "Serving memory (GB)", before));
    if ((atStart.accelerators || []).length && !$("serving-accelerators").value.trim()) {
      $("serving-accelerators").value = atStart.accelerators.map((d) =>
        [d.vendor, d.model, d.memory_gb ?? "", d.count ?? 1, d.role].join(", ")).join("\n");
      own.push({ label: "Graphics cards", value: atStart.accelerators.map((d) => `${d.model} (${d.role})`).join("; "), source: before });
    }
    if ((atStart.placement || {}).mode && $("serving-placement").value === "unknown") {
      $("serving-placement").value = atStart.placement.mode;
      own.push({ label: "Weight placement", value: atStart.placement.mode, source: before });
    }
    own.push(fill($("serving-placement-detail"), (atStart.placement || {}).detail, "Placement detail", before));
  }
  const captured = (job && job.captured) || null;
  if (!captured) return own.filter(Boolean);
  const source = "recorded with this run when it was packaged";
  const results = [...own,
    fill($("package-model"), captured.model, "Model", source),
    fill($("served-model-id"), captured.served_model_id, "Served identifier", source),
    fill(field("model_revision"), captured.model_revision, "Weights revision", source),
    fill(field("model_source"), captured.model_source, "Weights source", source),
    fill(field("quantization"), captured.quantization, "Quantisation", source),
    fill(field("framework_version"), captured.framework_version, "Runtime build", source),
    fill($("submitter"), captured.submitter, "Submitter", source),
  ];
  if (captured.framework && $("framework").querySelector(`option[value="${captured.framework}"]`)
      && !$("framework").dataset.userEdited) {
    $("framework").value = captured.framework; frameworkChanged();
    results.push({ label: "Framework", value: captured.framework, source });
  }
  const serving = captured.serving;
  if (serving && typeof serving === "object") {
    const host = serving.host || {};
    const value = (fact) => (fact && typeof fact === "object" ? fact.value : fact);
    results.push(fill($("serving-os"), value(host.os), "Serving OS", source));
    results.push(fill($("serving-cpu"), value(host.cpu), "Serving processor", source));
    results.push(fill($("serving-ram-gb"), value(host.ram_gb), "Serving memory", source));
    if (Array.isArray(serving.accelerators) && serving.accelerators.length && !$("serving-accelerators").value.trim()) {
      $("serving-accelerators").value = serving.accelerators.map((device) => [device.vendor, device.model,
        device.memory_gb ?? "", device.count ?? 1, device.role || "unknown"].join(", ")).join("\n");
      results.push({ label: "Accelerators", value: `${serving.accelerators.length} recorded`, source });
    }
    const placement = serving.placement || {};
    if (placement.mode && $("serving-placement").value === "unknown") {
      $("serving-placement").value = placement.mode;
      results.push({ label: "Weight placement", value: placement.mode, source });
    }
    results.push(fill($("serving-placement-detail"), placement.detail, "Placement detail", source));
    const runtime = serving.runtime || {};
    results.push(fill($("serving-engine"), (runtime.engine || {}).name, "Inference engine", source));
    results.push(fill($("serving-application"), (runtime.application || {}).name, "Serving application", source));
    results.push(fill($("serving-application-version"), (runtime.application || {}).version, "Application version", source));
    if (Array.isArray(runtime.settings) && runtime.settings.length && !$("serving-settings").value.trim()) {
      $("serving-settings").value = runtime.settings.map((s) => `${s.name} = ${s.value}`).join("\n");
      results.push({ label: "Server settings", value: `${runtime.settings.length} recorded`, source });
    }
  }
  if (captured.weights && captured.weights.manifest && !$("weights-manifest").value.trim()) {
    $("weights-manifest").value = JSON.stringify(captured.weights.manifest);
    results.push({ label: "Weights fingerprint", value: "recorded", source });
  }
  renderAccelerators(); renderSettings();
  return results.filter(Boolean);
}

function renderDetected(filled, now) {
  const shown = (filled || []).filter(Boolean);
  $("review-detected").hidden = shown.length === 0;
  $("review-detected-list").replaceChildren(...shown.map((item) => {
    const li = document.createElement("li");
    li.className = `status-item ${item.kept ? "pending" : "pass"}`;
    const strong = document.createElement("strong"), span = document.createElement("span");
    strong.textContent = `${item.label}: ${item.value}`;
    span.textContent = item.source;
    li.append(strong, span);
    return li;
  }));
  detectedNow = now || [];
  $("review-now").hidden = detectedNow.length === 0;
  $("review-now-confirmed").checked = false;
  $("review-now-apply").disabled = true;
  $("review-now-list").replaceChildren(...detectedNow.map((item) => {
    const li = document.createElement("li");
    li.className = "status-item pending";
    const strong = document.createElement("strong"), span = document.createElement("span");
    strong.textContent = `${item.label}: ${item.value}`;
    span.textContent = item.source;
    li.append(strong, span);
    return li;
  }));
}

$("review-now-confirmed").addEventListener("change", () => {
  $("review-now-apply").disabled = !$("review-now-confirmed").checked;
});
$("review-now-apply").addEventListener("click", () => {
  if (!$("review-now-confirmed").checked) return;
  const applied = detectedNow.map((item) => item.apply()).flat().filter(Boolean)
    .map((item) => ({ ...item, source: `${item.source}, confirmed by you for this run` }));
  renderDetected(applied, []);
  renderAccelerators(); renderSettings(); scheduleWorkflowRefresh();
});

// What the machine and the server say *now*. Returned as deferred fills so a
// historical run can hold them for confirmation instead of applying them.
function machineFacts(probe, metadata) {
  const facts = [];
  const add = (label, value, source, apply) => {
    if (value === undefined || value === null || String(value).trim() === "") return;
    facts.push({ label, value: String(value), source, apply });
  };
  if (probe) {
    const source = "read from the Windows machine by the companion";
    add("Serving OS", probe.os, source, () => fill($("serving-os"), probe.os, "Serving OS", source));
    add("Serving processor", probe.cpu, source, () => fill($("serving-cpu"), probe.cpu, "Serving processor", source));
    add("Serving memory", probe.ram_gb ? `${probe.ram_gb} GB` : null, source,
      () => fill($("serving-ram-gb"), probe.ram_gb, "Serving memory (GB)", source));
    const devices = probe.accelerators || [];
    if (devices.length) {
      add("Graphics cards", devices.map((d) => d.model).join("; "), `${source}. Finding a card is not evidence it did the inference`,
        () => {
          if ($("serving-accelerators").value.trim()) {
            return { label: "Graphics cards", value: "kept the cards already listed", source, kept: true };
          }
          // Memory and role are left for the person: Windows misreports
          // video memory for large cards, and detection says nothing about use.
          $("serving-accelerators").value = devices.map((d) =>
            [d.vendor, d.model, "", d.count ?? 1, "unknown"].join(", ")).join("\n");
          return { label: "Graphics cards", value: devices.map((d) => d.model).join("; "), source };
        });
    }
  }
  if (metadata) {
    const source = metadata.source || "the server's own model API";
    add("Quantisation", metadata.quantization, source,
      () => fill(field("quantization"), metadata.quantization, "Quantisation", source));
    add("Inference engine", metadata.engine, `${source}, from the model's ${metadata.compatibility_type} format`,
      () => fill($("serving-engine"), metadata.engine, "Inference engine", source));
    add("Serving application", "LM Studio", "LM Studio's own API answered",
      () => {
        const results = [fill($("serving-application"), "LM Studio", "Serving application", "LM Studio's own API answered")];
        if ($("framework").value === "llama.cpp" && !$("framework").dataset.userEdited
            && $("framework").querySelector('option[value="lmstudio"]')) {
          $("framework").value = "lmstudio"; frameworkChanged();
          results.push({ label: "Framework", value: "lmstudio", source: "LM Studio's own API answered" });
        }
        return results;
      });
  }
  return facts;
}

async function detectDetails() {
  if (!selectedJob) throw new Error("Choose a run first; details describe one run.");
  $("detect-status").textContent = "Looking…";
  const filled = [...applyCaptured(selectedJob)];

  // The signed-in GitHub account is who is submitting.
  const auth = await api("/api/github/auth").catch(() => null);
  const login = auth && auth.account && auth.account.login;
  if (login) filled.push(fill($("submitter"), login, "Submitter", "your signed-in GitHub account"));

  // A serving alias may name a curated model. Offered, never applied.
  const alias = $("served-model-id").value.trim();
  const canonical = $("package-model").value.trim();
  const catalog = (setup && setup.catalog) || [];
  aliasSuggestion = null;
  if (alias && !catalog.includes(canonical)) {
    const report = await api("/api/model-suggestions", { served_model_id: alias }).catch(() => null);
    if (report && report.candidates && report.candidates.length === 1) aliasSuggestion = report.candidates[0];
  }

  // The curated list's own licence record, for a curated model.
  const curated = curatedRecord($("package-model").value.trim());
  if (curated && curated.licence) {
    filled.push({ label: "Licence", value: curated.licence,
      source: "the curated list's record of this model; nothing else to declare" });
  }

  // The machine and the server, as they are now.
  // Whether this run was served from Windows is in the run's own record. The
  // Connect form's checkbox describes the next run, and is unticked when a
  // saved result is reopened, so it cannot be what decides this.
  const runTransport = String((selectedJob.transport || {}).kind || "");
  const bridged = runTransport.startsWith("windows") || $("windows-bridge").checked;
  let probeError = null;
  const probe = bridged
    ? await api("/api/serving-probe", { windows_bridge: true }).catch((error) => { probeError = error.message; return null; })
    : null;
  // What the server said about *this run's* model, and nothing about any
  // other model the same server happens to list.
  const runModel = selectedJob.model;
  const metadata = servedMetadata[runModel]
    || (lastServerCheck && lastServerCheck.model === runModel ? lastServerCheck.server_metadata : null);
  // A probe and a server check describe the machine when they ran, which is
  // not when the benchmark ran -- even a benchmark that finished minutes ago
  // in this same panel. So they are never attached to a run on their own:
  // every one is held for the person to confirm, and once confirmed it is
  // recorded as their declaration. Nothing here marks the probe as detected
  // evidence of the run (servingProbeRead stays as it was), because it was
  // not captured while the run was being served.
  const now = machineFacts(probe, metadata);
  if (metadata && metadata.max_context_length) {
    filled.push({ label: "Largest context the model file supports", value: `${metadata.max_context_length} tokens`,
      source: `${metadata.source}. This is the file's limit, not the context your server was started with`, kept: true });
  }
  renderDetected(filled.filter(Boolean), now);
  renderAccelerators(); renderSettings();
  const missing = [];
  if (!bridged) missing.push("the serving hardware (this run was not served through the Windows bridge, so describe its machine under All details)");
  else if (!probe) missing.push(`the serving hardware (${probeError || "the companion did not answer"})`);
  if (!metadata) missing.push("LM Studio's model details (start LM Studio, then press Connect under Connect your model server)");
  $("detect-status").textContent = missing.length
    ? `Done. Not read: ${missing.join("; ")}.` : "Done.";
  // Shown now, with the status, rather than after the next refresh.
  renderReviewSummary();
  scheduleWorkflowRefresh();
}

function curatedRecord(id) {
  if (!id || !workloadAnswer) return null;
  for (const family of workloadAnswer.families || []) {
    for (const model of family.models || []) {
      if (model.id === id) return { licence: family.licence, gated: family.gated };
    }
  }
  return null;
}

$("detect-details").addEventListener("click", () => action(async () => {
  try { await detectDetails(); }
  catch (error) { $("detect-status").textContent = `Not done: ${error.message}`; }
}));

// --- accelerators as cards ------------------------------------------------------

const ROLE_TEXT = { inference: "Did the inference", "present-not-used": "Installed, not used", unknown: "Not sure yet" };

function renderAccelerators() {
  let devices;
  try { devices = parseAccelerators($("serving-accelerators").value); }
  catch { $("accelerator-cards").replaceChildren(); return; }
  $("accelerator-cards").replaceChildren(...devices.map((device, index) => {
    const card = document.createElement("div");
    card.className = "accelerator-card";
    const title = document.createElement("p");
    title.className = "accelerator-title";
    title.textContent = `${device.model}${device.count > 1 ? ` × ${device.count}` : ""}`;
    const memory = document.createElement("label");
    memory.textContent = "Memory (GB)";
    const memoryInput = document.createElement("input");
    memoryInput.inputMode = "decimal"; memoryInput.value = device.memory_gb ?? "";
    memoryInput.placeholder = "From your server's hardware panel";
    memory.append(memoryInput);
    const role = document.createElement("label");
    role.textContent = "What it did";
    const roleSelect = document.createElement("select");
    Object.entries(ROLE_TEXT).forEach(([value, text]) => roleSelect.append(option(value, text)));
    roleSelect.value = device.role;
    role.append(roleSelect);
    const write = () => {
      const lines = $("serving-accelerators").value.split(/\r?\n/).filter((l) => l.trim());
      const parts = lines[index].split(",").map((s) => s.trim());
      while (parts.length < 5) parts.push("");
      parts[2] = memoryInput.value.trim(); parts[3] = parts[3] || "1"; parts[4] = roleSelect.value;
      lines[index] = parts.join(", ");
      $("serving-accelerators").value = lines.join("\n");
      $("serving-accelerators").dataset.userEdited = "1";
      scheduleWorkflowRefresh(); renderReviewSummary();
    };
    memoryInput.addEventListener("change", write);
    roleSelect.addEventListener("change", write);
    card.append(title, memory, role);
    return card;
  }));
}

$("serving-accelerators").addEventListener("input", renderAccelerators);
$("accelerator-add").addEventListener("click", () => {
  const vendor = prompt("Vendor: nvidia, amd, intel, apple or other", "amd");
  if (!vendor) return;
  const model = prompt("Card name, as your server or Windows shows it", "");
  if (!model) return;
  const lines = $("serving-accelerators").value.split(/\r?\n/).filter((l) => l.trim());
  lines.push([vendor.trim(), model.trim(), "", "1", "unknown"].join(", "));
  $("serving-accelerators").value = lines.join("\n");
  $("serving-accelerators").dataset.userEdited = "1";
  renderAccelerators(); scheduleWorkflowRefresh();
});

// --- the two settings that matter most, as fields ----------------------------

const SETTING_FIELDS = { context_length: "setting-context-length", gpu_layers: "setting-gpu-layers" };

function renderSettings() {
  let settings = [];
  try { settings = parseSettings($("serving-settings").value); } catch { return; }
  Object.entries(SETTING_FIELDS).forEach(([name, id]) => {
    const found = settings.find((s) => s.name === name);
    if (document.activeElement !== $(id)) $(id).value = found ? found.value : "";
  });
}

Object.entries(SETTING_FIELDS).forEach(([name, id]) => {
  $(id).addEventListener("input", () => {
    let settings = [];
    try { settings = parseSettings($("serving-settings").value); } catch { settings = []; }
    settings = settings.filter((s) => s.name !== name);
    const value = $(id).value.trim();
    if (value) settings.push({ name, value });
    $("serving-settings").value = settings.map((s) => `${s.name} = ${s.value}`).join("\n");
    $("serving-settings").dataset.userEdited = "1";
    scheduleWorkflowRefresh();
  });
});
$("serving-settings").addEventListener("input", renderSettings);

// --- identify the model file you used ----------------------------------------

$("weights-list").addEventListener("click", () => action(async () => {
  const directory = $("weights-folder").value.trim();
  if (!directory) throw new Error("Enter the folder that holds the model file.");
  const report = await api("/api/weight-identity", { directory });
  $("weights-result").textContent = report.message;
  $("weights-files").replaceChildren(...(report.candidates || []).map((candidate) => {
    const li = document.createElement("li");
    const label = document.createElement("label"); label.className = "check";
    const box = document.createElement("input"); box.type = "checkbox"; box.value = candidate.name;
    const text = document.createElement("span");
    text.textContent = `${candidate.name} · ${formatBytes(candidate.bytes)}`;
    label.append(box, text); li.append(label);
    return li;
  }));
  $("weights-hash").hidden = !(report.candidates || []).length;
}));

$("weights-hash").addEventListener("click", () => action(async () => {
  const files = [...document.querySelectorAll("#weights-files input:checked")].map((box) => box.value);
  if (!files.length) throw new Error("Select the file you ran. A model split into parts needs every part.");
  if (!$("weights-manual-confirmed").checked) {
    $("weights-result").textContent = "Tick the confirmation first: only you can say these are the files this run used.";
    return;
  }
  $("weights-result").textContent = "Reading every byte of the selected file(s). For a large model this takes a few minutes.";
  // Recorded on this run, as chosen by you, exactly like a file chosen under
  // Identify model file; packaging then uses it without anything copied across.
  const report = await api(`/api/runs/${selected}/weights`, {
    root: $("weights-folder").value.trim(), files, confirm: true });
  renderWeights(report);
  $("weights-result").textContent = report.state === "identified"
    ? `Identified ${report.files.length} file(s) and recorded them on this run as chosen by you. Packaging uses this fingerprint: ${report.revision}.`
    : (report.message || "");
}));


// --- the summary --------------------------------------------------------------

// Where each check's field is edited, so "Fill in" can take somebody there.
const CHECK_FIELDS = {
  model: "package-model", model_revision: '[name="model_revision"]',
  framework_version: '[name="framework_version"]', submitter: "submitter",
  serving: "serving-os", quantization: '[name="quantization"]',
};

function goTo(target) {
  $("review-all-details").open = true;
  const element = target.startsWith("[") ? document.querySelector(`#package-form ${target}`) : $(target);
  if (!element) return;
  const enclosing = element.closest && element.closest("details");
  if (enclosing) enclosing.open = true;
  if (element.scrollIntoView) element.scrollIntoView({ block: "center" });
  if (element.focus) element.focus();
}

function renderReviewSummary() {
  if (!$("review-summary")) return;
  // Licence and downloadability are asked only for a model the curated list
  // does not already describe. The model ID they describe is the one above.
  const canonical = $("package-model").value.trim();
  const curatedList = (setup && setup.catalog) || [];
  $("custom-workload").hidden = !canonical || curatedList.includes(canonical);
  $("custom-model-id").value = canonical;
  const job = selectedJob;
  const facts = [];
  let devices = [];
  try { devices = parseAccelerators($("serving-accelerators").value); } catch { devices = []; }
  const used = devices.filter((d) => d.role === "inference");
  const placement = { "cpu-only": "CPU only", "gpu-only": "GPU only", "cpu-gpu-offload": "split CPU/GPU" }[$("serving-placement").value];
  const hardware = used.length ? used.map((d) => d.model).join(" + ")
    : devices.length ? `${devices.map((d) => d.model).join(" + ")} (not yet confirmed as doing the inference)`
    : $("serving-cpu").value.trim() ? `CPU · ${$("serving-cpu").value.trim()}` : "Not described yet";
  facts.push(["Hardware", placement ? `${hardware} · ${placement}` : hardware]);
  const quant = field("quantization").value.trim();
  facts.push(["Model", `${$("package-model").value.trim() || "Not set"}${quant ? ` · ${quant}` : " · quantisation not recorded"}`]);
  const results = job && job.summary && job.summary.results;
  facts.push(["Output speed", results
    ? `${Number(results.output_tokens_per_second).toFixed(1)} tokens/s` : "No measurements on this run"]);
  if (results) {
    facts.push(["First token", `${Math.round(results.latency_ms.ttft.p50)} ms (median)`]);
    facts.push(["Requests", `${results.requests.succeeded} of ${results.requests.attempted} succeeded`]);
  }
  facts.push(["Submitter", $("submitter").value.trim() || "Not set"]);
  $("review-facts").replaceChildren(...facts.flatMap(([label, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = label; dd.textContent = value;
    return [dt, dd];
  }));

  // Readiness and what is left both come from the one workflow report, for
  // the run that is selected. Nothing here decides anything on its own.
  const report = workflow || {};
  const checks = report.checks || [];
  const blocking = report.blocking || {};
  const blockedPackage = (blocking.package || []).length > 0;
  const blockedSubmit = (blocking.submit || []).length > 0;
  $("review-readiness").textContent = !job ? "Choose a run to review."
    : !results ? "This run has no measurements, so there is nothing to package."
    : blockedPackage ? "Not ready to package yet. What is left is below."
    : blockedSubmit ? "Ready to package. Submitting publicly still needs what is listed below."
    : "Ready to package and submit.";
  $("review-readiness").className = `review-readiness ${!blockedPackage && !blockedSubmit && results ? "ok" : "pending"}`;

  const needed = [];
  const blockers = new Set([...(blocking.package || []), ...(blocking.submit || [])]);
  // Requirements a person cannot type -- the run's own acceptance, whether it
  // was interrupted -- are facts about the run, decided when it is packaged.
  // They are said once, in the readiness line, rather than listed as fields.
  const RUN_FACTS = new Set(["acceptance", "uninterrupted", "measurements"]);
  const pendingFacts = checks.filter((check) => blockers.has(check.id) && RUN_FACTS.has(check.id));
  checks.filter((check) => blockers.has(check.id) && !RUN_FACTS.has(check.id)).forEach((check) => {
    // While a likely match is waiting to be confirmed, that question is the
    // model's open item; the gate's longer explanation would say it twice.
    if (check.id === "catalog" && aliasSuggestion) return;
    const target = CHECK_FIELDS[check.field] || (check.id === "eligibility" ? "custom-licence" : null);
    needed.push({ label: check.label, detail: check.recovery || check.detail || "", target });
  });
  if (pendingFacts.length && results) {
    $("review-readiness").textContent += " "
      + pendingFacts.map((check) => check.id === "acceptance"
        ? "Whether the run met the profile's acceptance thresholds is checked when you package it."
        : `${check.label}: ${check.recovery || check.detail || "checked when you package"}`).join(" ");
  }
  if (aliasSuggestion && blockers.has("catalog")) {
    needed.unshift({
      label: `Is this ${aliasSuggestion.id}?`,
      detail: `${aliasSuggestion.reason} This names the model, not the file: the exact quantised weights you ran are recorded separately, under weights revision.`,
      action: { text: `Use ${aliasSuggestion.id}`, run: () => {
        $("package-model").value = aliasSuggestion.id; $("package-model").dataset.userEdited = "1";
        aliasSuggestion = null; scheduleWorkflowRefresh(); renderReviewSummary();
      } },
    });
  }
  // The page's own questions, which packaging would otherwise refuse with an
  // error: a card nobody has said did the inference, and a split nobody
  // has described. They gate nothing new; they ask before the validator does.
  if (devices.some((d) => d.role === "unknown")) {
    needed.push({ label: "Which card did the inference?",
      detail: "A card being present is not evidence it was used. Set each card to what it did — the one that ran the model to “Did the inference”, any others to “Installed, not used”.",
      target: "accelerator-cards" });
  }
  if (devices.length && $("serving-placement").value === "unknown") {
    needed.push({ label: "Where were the weights?",
      detail: "Your server knows: all on the card (GPU only), or split between the card and the CPU. OmoBench cannot read this from LM Studio.",
      target: "serving-placement" });
  }
  if ($("serving-placement").value === "cpu-gpu-offload" && !$("serving-placement-detail").value.trim()) {
    needed.push({ label: "How were the weights split?", detail: "As your server reports it, e.g. 32 of 49 layers on GPU.",
      target: "serving-placement-detail" });
  }
  $("review-needed").hidden = !job || needed.length === 0;
  $("review-needed-list").replaceChildren(...needed.map((item) => {
    const li = document.createElement("li");
    li.className = "status-item fail";
    const strong = document.createElement("strong"), span = document.createElement("span");
    strong.textContent = item.label; span.textContent = item.detail;
    li.append(strong, span);
    if (item.action || item.target) {
      const button = document.createElement("button");
      button.type = "button"; button.className = "secondary";
      button.textContent = item.action ? item.action.text : "Fill in";
      button.addEventListener("click", item.action ? item.action.run : () => goTo(item.target));
      li.append(button);
    }
    return li;
  }));
}

async function refreshWorkflow() {
  renderWorkflow(await api("/api/workflow", workflowRequest()));
}

// The checks describe what is in the form, so they follow the form. Without
// this the panel tells you a revision is missing while it is on screen, and
// only catches up when something else happens to ask.
let workflowTimer = null, workflowPending = false;
function scheduleWorkflowRefresh() {
  clearTimeout(workflowTimer);
  workflowTimer = setTimeout(async () => {
    if (workflowPending) return scheduleWorkflowRefresh();
    workflowPending = true;
    try { await refreshWorkflow(); } catch { /* the next edit asks again */ }
    finally { workflowPending = false; }
  }, 700);
}
// The custom-model panel is not a form element, so it is listened to by name.
// What is typed there decides whether the model may be published, which is a
// check like any other and follows the fields the same way.
["run-form", "package-form", "custom-workload"].forEach((id) => {
  $(id).addEventListener("input", scheduleWorkflowRefresh);
  $(id).addEventListener("change", scheduleWorkflowRefresh);
});

// Moving between stages reveals, it never resets: every field stays exactly as
// it was typed, so fixing something earlier costs nothing later.
document.querySelectorAll(".step-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    const target = $(tab.dataset.target);
    if (!target || target.hidden) {
      notice("That step is not available yet. The checks above say what it is waiting for.");
      return;
    }
    const open = target.closest("details");
    if (open) open.open = true;
    target.scrollIntoView({behavior: "smooth", block: "start"});
  });
});

// --- Catalogued, or proposed ----------------------------------------------
function renderCatalogStatus(proposal) {
  if (!proposal || !proposal.model) { $("catalog-status").hidden = true; return; }
  $("catalog-status").hidden = false;
  $("catalog-status-summary").textContent = proposal.summary;
  $("catalog-status").classList.toggle("error", Boolean(proposal.conflict));
  const route = proposal.catalogued ? "Through the curated list"
    : proposal.eligibility_declared ? "Through its declared licence and downloadability"
    : proposal.document ? "Through a proposal for review"
    : "Not settled yet: declare its licence and downloadability, or propose it";
  const rows = [
    ["On the curated list?", proposal.catalogued ? "Yes" : "No"],
    ["How it can be published", route],
  ];
  if (proposal.conflict) rows.push(["Conflict", proposal.conflict]);
  $("catalog-status-items").replaceChildren(...rows.map(([label, value]) => {
    const li = document.createElement("li");
    li.className = "status-item pending";
    const strong = document.createElement("strong"), span = document.createElement("span");
    strong.textContent = label; span.textContent = value;
    li.append(strong, span);
    return li;
  }));
  $("catalog-status-review").textContent = proposal.review_note;
  // Opened only when it is the route left, and never closed over the
  // contributor's work. A model with its own eligibility declared needs no
  // proposal, so opening one would be asking for something already answered.
  if (proposal.required && $("model-proposal-section").hidden) {
    $("model-proposal-section").hidden = false;
  }
}

$("check-proposal").addEventListener("click", () => action(async () => {
  const data = workflowRequest();
  const status = await api("/api/model-proposal", data);
  $("proposal-status").hidden = false;
  $("proposal-status").classList.toggle("error", Boolean(status.error));
  $("proposal-status-summary").textContent = status.summary;
  $("proposal-missing").replaceChildren(...(status.missing || []).map((field) => {
    const li = document.createElement("li");
    li.className = "status-item fail";
    const strong = document.createElement("strong");
    strong.textContent = `Still needed: ${field.replace(/_/g, " ")}`;
    li.append(strong);
    return li;
  }));
  // What lands on this machine, and what a reviewer would be asked to decide.
  $("proposal-saved").textContent = status.document
    ? `Saved beside the evidence as ${status.saved_as} and uploaded with it. ${status.review_note}`
    : status.review_note;
  $("proposal-preview").hidden = !status.document;
  if (status.document) $("proposal-json").textContent = JSON.stringify(status.document, null, 2);
}));

// --- Six states, none of them assumed -------------------------------------
async function refreshEvidence(jobId, packaged = true) {
  // Packaging is what writes the normalized result an evidence summary reads.
  // Before that there is nothing to summarise, and asking anyway would make
  // the endpoint refuse a question the panel already knows the answer to.
  if (!packaged) return workflowView.renderEvidence(null);
  workflowView.renderEvidence(await api(`/api/runs/${jobId}/evidence`).catch(() => null));
}

$("test-connection").addEventListener("click", () => action(async () => {
  $("connection-result").textContent = "Checking the address, this environment, the server, its model list and one streaming request…";
  renderServerCheck(await api("/api/server-check", {
    endpoint: $("endpoint").value, model: $("model").value, tokenizer: $("tokenizer").value,
    windows_bridge: $("windows-bridge").checked,
  }));
  await refreshWorkflow();
}));
$("run-form").addEventListener("submit", (event) => {
  event.preventDefault(); action(async () => {
    const data = Object.fromEntries(new FormData(event.target)); data.device_confirmed = $("device-confirmed").checked;
    data.windows_bridge = $("windows-bridge").checked;
    delete data.placement_choice; delete data.card_choice;
    if (!$("model").value.trim()) throw new Error("Connect to your server and choose a model first.");
    const serving = confirmedServing();
    if (!serving) throw new Error("Say where your server runs the model, under Confirm the serving hardware.");
    if (serving.error) throw new Error(serving.error);
    data.serving_at_start = serving;
    if (!tokenizerReady()) throw new Error("Wait for the tokenizer check to finish, or fix it under Advanced: tokenizer.");
    data.tokenizer = tokenizerVerified.source === data.model ? "" : tokenizerVerified.source;
    const files = chosenModelFiles();
    if (files) data.model_files = files;
    if (servedMetadata[data.model]) data.server_metadata = servedMetadata[data.model];
    delete data.model_file_choice; delete data.tokenizer_choice;
    const job = await api("/api/runs", data); jobs = await api("/api/runs");
    await selectRun(job.id); $("run-panel").scrollIntoView({behavior: "smooth"});
  });
});
// Cancels OmoBench's own runner process group only. The model server is
// started and owned by the contributor, and is never signalled from here.
$("cancel-button").addEventListener("click", () => action(async () => renderRun(await api(`/api/runs/${selected}/cancel`, {}))));
$("start-over-button").textContent = "Start another run";
$("start-over-button").addEventListener("click", () => { $("configure").scrollIntoView({behavior: "smooth"}); $("endpoint").focus(); });
$("download-summary").addEventListener("click", () => action(async () => {
  const report = await api(`/api/runs/${selected}/local-report`);
  download(new Blob([JSON.stringify(report, null, 2) + "\n"], {type: "application/json"}), `${selected}-local-report.json`);
}));
$("check-requirements").addEventListener("click", () => action(async () => {
  const data = withProvenance(Object.fromEntries(new FormData($("package-form"))));
  renderRequirements(await api(`/api/runs/${selected}/requirements`, data));
  await refreshWorkflow();
}));
const TOKENIZER_CHECK_LABELS = {
  syntax: "Identifier accepted",
  files: "Files located",
  loaded: "Loaded offline",
  compatibility: "Matches the served weights",
};

$("check-tokenizer").addEventListener("click", () => action(async () => {
  const report = await api("/api/tokenizer-check", {tokenizer: $("tokenizer").value, model: $("model").value});
  $("tokenizer-result").replaceChildren(...(report.checks || []).map((check) => {
    const line = document.createElement("span");
    line.className = "sub-check";
    line.textContent = `${TOKENIZER_CHECK_LABELS[check.id] || check.id}: ${check.state} — ${check.detail}`;
    return line;
  }));
  if (!report.checks) $("tokenizer-result").textContent = report.message;
  $("tokenizer-result").classList.toggle("error", !report.ok);
}));
// --- The machine that served the model ---------------------------------
// Where inference happened is not always where this panel is running, and on a
// bridged run it definitely is not. None of this is filled in from the runner:
// what WSL can see of its Windows host says nothing about what served the
// model, so every field here is the contributor's own statement and is
// recorded as one.
const ACCELERATOR_ROLES = ["inference", "present-not-used", "unknown"];

function parseAccelerators(value) {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 2) throw new Error(`Each accelerator needs at least a vendor and a model: "${line}"`);
    const [vendor, model, memory, count, role] = parts;
    const entry = {vendor: vendor.toLowerCase(), model, count: count ? Number(count) : 1,
                   role: role || "unknown"};
    entry.memory_gb = memory ? Number(memory) : null;
    if (entry.memory_gb !== null && !(entry.memory_gb > 0)) throw new Error(`Accelerator memory must be a number of gigabytes: "${line}"`);
    if (!Number.isInteger(entry.count) || entry.count < 1) throw new Error(`Accelerator count must be a whole number: "${line}"`);
    if (!ACCELERATOR_ROLES.includes(entry.role)) throw new Error(`An accelerator's role is one of ${ACCELERATOR_ROLES.join(", ")}: "${line}"`);
    return entry;
  });
}

function parseSettings(value) {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const index = line.indexOf("=");
    if (index < 1) throw new Error(`Each serving setting is "name = value": "${line}"`);
    return {name: line.slice(0, index).trim(), value: line.slice(index + 1).trim()};
  });
}

function servingDeclaration(data) {
  const host = {};
  if ($("serving-os").value.trim()) host.os = $("serving-os").value.trim();
  if ($("serving-cpu").value.trim()) host.cpu = $("serving-cpu").value.trim();
  if ($("serving-ram-gb").value) host.ram_gb = Number($("serving-ram-gb").value);
  // The engine is what executed the weights. The framework above is how
  // OmoBench classifies the server, and for an application that embeds an
  // engine the two are different things -- LM Studio is not llama.cpp.
  const engine = {name: $("serving-engine").value.trim() || data.framework,
                  version: data.framework_version};
  const serving = {host, accelerators: parseAccelerators($("serving-accelerators").value),
                   runtime: {engine, settings: parseSettings($("serving-settings").value)}};
  const placement = $("serving-placement").value;
  if (placement !== "unknown") {
    serving.placement = {mode: placement};
    const detail = $("serving-placement-detail").value.trim();
    if (detail) serving.placement.detail = detail;
  }
  if ($("serving-application").value.trim() || $("serving-application-version").value.trim()) {
    serving.runtime.application = {name: $("serving-application").value.trim(),
                                   version: $("serving-application-version").value.trim()};
  }
  return serving;
}

function weightsDeclaration() {
  const raw = $("weights-manifest").value.trim();
  if (!raw) return null;
  let manifest;
  try { manifest = JSON.parse(raw); } catch { throw new Error("The weight manifest is not valid JSON. Paste what `omobench weights` printed, unchanged."); }
  return {kind: "local-files", manifest};
}

function proposalDeclaration() {
  if ($("model-proposal-section").hidden) return null;
  const declaration = {
    family: $("proposal-family").value.trim(),
    parameter_class: $("proposal-parameter-class").value.trim(),
    source: $("proposal-source").value.trim(),
    licence: $("proposal-licence").value.trim(),
    rationale: $("proposal-rationale").value.trim(),
    weights_publicly_downloadable: $("proposal-public").checked,
  };
  // An open section nobody has typed into is not a proposal. The panel used
  // to open this by itself for any uncatalogued model, and treating that as a
  // started proposal would make it beat a complete eligibility declaration --
  // which would be the panel answering a question on the contributor's
  // behalf, in favour of the slower route.
  const written = Object.values(declaration).some(
    (value) => (typeof value === "string" ? value !== "" : value === true));
  return written ? declaration : null;
}

// Everything the packager needs beyond the schema 1.0 fields, collected in one
// place so the two forms cannot disagree about what was declared.
// What the custom-model panel says makes this model publishable. Only the
// four required facts gate a submission; the rest are recorded as given and
// omitted when blank, because an empty string is not an answer.
//
// Nothing here is verified by the panel. It is the contributor's word, it is
// labelled as such everywhere it is shown, and the registry's validator is
// what actually decides.
function eligibilityDeclaration() {
  // Only what is on screen is being declared. Switching back to a curated
  // workload leaves the typed fields alone -- nothing a contributor wrote is
  // thrown away -- but it stops them describing a run they are not about.
  if ($("custom-workload").hidden) return null;
  const field = (id) => $(id).value.trim();
  const licence = field("custom-licence");
  const licenceUrl = field("custom-licence-url");
  // A model nobody named is not a declaration about anything.
  if (!field("custom-model-id")) return null;
  if (!licence && !licenceUrl && !$("custom-downloadable").checked) return null;
  const declaration = {
    licence,
    licence_url: licenceUrl,
    weights_publicly_downloadable: $("custom-downloadable").checked,
    modality: field("custom-modality") || "text-generation",
  };
  for (const [key, id] of [["publisher", "custom-publisher"], ["source", "custom-source"],
                           ["base_model", "custom-base-model"]]) {
    const value = field(id);
    if (value) declaration[key] = value;
  }
  return declaration;
}

function withProvenance(data) {
  const enriched = {...data};
  enriched.served_model_id = $("served-model-id").value.trim();
  enriched.serving = servingDeclaration(data);
  const weights = weightsDeclaration();
  if (weights) enriched.weights = weights;
  const proposal = proposalDeclaration();
  if (proposal) { enriched.proposal = proposal; enriched.catalog_status = "proposed"; }
  // A custom model is submitted on what makes it publishable, not on
  // membership of a list it is not asking to join. A proposal, if one was
  // written, is the older route and keeps precedence: it is an explicit
  // request for review, and silently overriding it would answer a question
  // the contributor asked somebody else.
  const eligibility = eligibilityDeclaration();
  if (eligibility && !proposal) {
    enriched.eligibility = eligibility;
    enriched.catalog_status = "uncatalogued";
  }
  // The probe the companion took as this run started is evidence of this
  // run; one read afterwards is only a reading of the machine now.
  const reviewed = jobs.find((job) => job.id === selected);
  if (reviewed && reviewed.hardware_at_start) enriched.probe = "run";
  // A request for the probe the panel read itself, not a document from here.
  else if (servingProbeRead) enriched.probe = true;
  // The model file identified for this run is stored with the run, and the
  // server attaches it, re-checking that the file has not changed.
  delete enriched.serving_os; delete enriched.serving_cpu; delete enriched.serving_ram_gb;
  delete enriched.serving_placement; delete enriched.serving_placement_detail;
  delete enriched.serving_accelerators; delete enriched.serving_application;
  delete enriched.serving_engine;
  delete enriched.serving_application_version; delete enriched.serving_settings;
  delete enriched.weights_manifest; delete enriched.proposal_family;
  delete enriched.proposal_parameter_class; delete enriched.proposal_source;
  delete enriched.proposal_licence; delete enriched.proposal_rationale;
  return enriched;
}

// Asks the companion to read the Windows machine's hardware, where it lives.
// What comes back fills the fields; what it cannot know stays empty rather
// than being guessed at, and the page never sends a probe document of its own.
let servingProbeRead = false;
$("read-serving-hardware").addEventListener("click", () => action(async () => {
  $("serving-probe-result").textContent = "Asking the companion to read this machine's hardware…";
  const probe = await api("/api/serving-probe", {windows_bridge: $("windows-bridge").checked});
  servingProbeRead = true;
  if (probe.os) $("serving-os").value = probe.os;
  if (probe.cpu) $("serving-cpu").value = probe.cpu;
  if (probe.ram_gb) $("serving-ram-gb").value = String(probe.ram_gb);
  const lines = (probe.accelerators || []).map((device) =>
    // Memory is left out on purpose: see the note the probe returns.
    [device.vendor, device.model, "", String(device.count ?? 1), "unknown"].join(", "));
  if (lines.length) $("serving-accelerators").value = lines.join("\n");
  $("serving-probe-result").textContent = probe.note;
}));

$("suggest-model").addEventListener("click", () => action(async () => {
  const alias = $("served-model-id").value.trim() || $("model").value.trim();
  const report = await api("/api/model-suggestions", {served_model_id: alias});
  $("model-suggestions").hidden = false;
  $("model-suggestion-message").textContent = report.message;
  // Offered, never applied: a serving alias is not evidence of which weights
  // were loaded, so the choice stays the contributor's.
  $("model-suggestion-list").replaceChildren(...report.candidates.map((candidate) => {
    const li = document.createElement("li"), reason = document.createElement("span");
    const use = document.createElement("button");
    use.type = "button"; use.className = "secondary"; use.textContent = `Use ${candidate.id}`;
    use.addEventListener("click", () => {
      $("package-model").value = candidate.id;
      $("model-proposal-section").hidden = true;
    });
    li.textContent = candidate.id; reason.className = "sub-check";
    reason.textContent = candidate.reason; li.append(reason, use); return li;
  }));
  $("model-proposal-section").hidden = report.candidates.length > 0
    || report.catalog.includes($("package-model").value.trim());
}));

const PREFLIGHT_LABELS = {
  syntax: "Usable identifier",
  files: "Files where the loader looks",
  loaded: "Loaded by the runner's own interpreter",
  compatibility: "Matches the served weights",
};

function renderPreflight(report) {
  $("tokenizer-preflight").hidden = false;
  $("tokenizer-preflight").classList.toggle("error", !report.ok);
  $("tokenizer-preflight-message").textContent = report.message;
  $("tokenizer-preflight-checks").replaceChildren(...(report.checks || []).map((check) => {
    const li = document.createElement("li"), detail = document.createElement("span");
    li.textContent = `${PREFLIGHT_LABELS[check.id] || check.id}: ${check.state}`;
    detail.className = "sub-check"; detail.textContent = check.detail;
    li.append(detail); return li;
  }));
  $("tokenizer-suggestion").hidden = !report.suggestion;
  if (report.suggestion) {
    $("tokenizer-suggestion-reason").textContent = report.suggestion.reason;
    $("tokenizer-use-suggestion").onclick = () => { $("tokenizer").value = report.suggestion.source; };
  }
  // A download is a separate, named act with a visible source and destination,
  // offered only when the backend says it can help.
  $("tokenizer-download").hidden = report.ok
    || !(TOKENIZER_DOWNLOAD_HELPS.has(report.recovery) || TOKENIZER_RETRY_DOWNLOAD.has(report.recovery));
}

// The same check Connect runs, for an override typed under Advanced.
$("load-tokenizer").addEventListener("click", () => action(async () => {
  await verifyTokenizer(tokenizerSource(), $("tokenizer").value.trim() ? "entered-by-you" : "served-id");
  await refreshWorkflow();
}));

$("tokenizer-download-confirm").addEventListener("click", () => action(async () => {
  const source = $("tokenizer").value.trim() || $("model").value.trim();
  const plan = await api("/api/tokenizer-download-plan", {tokenizer: source});
  $("tokenizer-download-plan").textContent =
    `From ${plan.source} into ${plan.destination}. ${plan.downloads} ${plan.never_downloads}`;
  renderPreflight(await api("/api/tokenizer-preflight", {
    tokenizer: source, model: $("model").value, network: "download",
  }));
}));

// --- Which model file this run used ------------------------------------
// Fingerprinted after the run, never during it. "Model file verified" is
// said only for the file recorded when the run started and unchanged since;
// a file chosen now is recorded as chosen, after a confirmation.
let identifiedWeights = null;  // { job, manifest, revision, verified }

// Only this run's own packaging field. The custom-model revision in Connect
// belongs to the setup, not to a run, and is not reset when another run is
// opened; filling it from one run would carry that run's fingerprint into the
// next.
function revisionInputs() {
  return [document.querySelector('#package-form [name="model_revision"]')].filter(Boolean);
}
// Fills empty revision inputs from the identified file; never overwrites one.
function fillRevisionFrom(revision) {
  revisionInputs().forEach((input) => { if (!input.value.trim()) input.value = revision; });
}
function revisionAgreement(revision) {
  const typed = revisionInputs().map((input) => input.value.trim()).find((value) => value && value !== revision);
  return typed
    ? `The revision field holds ${typed}, which is not this file's fingerprint; packaging will refuse that. Clear it to use ${revision}.`
    : "Packaging uses this fingerprint as the weights revision and checks the file is unchanged first.";
}

// A reload or a reopened run shows the identity already recorded on the run.
function restoreWeightsIdentity(job) {
  identifiedWeights = null;
  $("weights-status").hidden = true;
  const stored = job.weights_identity;
  if (!stored) return;
  identifiedWeights = { job: job.id, manifest: stored.manifest, revision: stored.revision,
                        verified: stored.provenance === "verified-at-run-start" };
  fillRevisionFrom(stored.revision);
  $("weights-status").hidden = false;
  $("weights-status").classList.remove("error");
  $("weights-choose").hidden = true;
  const how = stored.provenance === "verified-at-run-start"
    ? "Model file verified: the file recorded when this run started, unchanged when it was fingerprinted."
    : "Model file recorded as chosen by you: fingerprinted after the run, not called verified.";
  $("weights-message").textContent = `${how} ${revisionAgreement(stored.revision)}`;
  $("weights-details").hidden = false;
  const files = (stored.manifest && stored.manifest.files || []).map((file) => file.name);
  const facts = [["Revision", stored.revision], ["Files", files.join("\n")],
    ["How", stored.provenance], ["Identified", stored.identified_at || "not recorded"]];
  $("weights-facts").replaceChildren(...facts.flatMap(([label, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = label; dd.textContent = value; return [dt, dd];
  }));
}

function renderWeights(report) {
  const box = $("weights-status");
  box.hidden = false;
  box.classList.toggle("error", report.state === "changed");
  $("weights-choose").hidden = true; $("weights-details").hidden = true;
  if (report.state === "identified") {
    identifiedWeights = { job: selected, manifest: report.manifest, revision: report.revision, verified: report.verified };
    $("weights-message").textContent = (report.verified
      ? `Model file verified: ${report.files.join(", ")} is the file recorded when this run started, unchanged since.`
      : `Model file recorded as chosen by you: ${report.files.join(", ")}. It was found after the run, so it is not called verified.`)
      + " " + revisionAgreement(report.revision);
    $("weights-details").hidden = false;
    const facts = [["Revision", report.revision], ["Files", report.files.join("\n")],
      ["Size", `${(report.bytes / 1e9).toFixed(2)} GB`], ["How", report.reused_fingerprint ? "Fingerprint reused: the file is unchanged since it was last hashed" : "Hashed now"]];
    $("weights-facts").replaceChildren(...facts.flatMap(([label, value]) => {
      const dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = label; dd.textContent = value; return [dt, dd];
    }));
    fillRevisionFrom(report.revision);
    scheduleWorkflowRefresh();
    return;
  }
  identifiedWeights = null;
  if (report.state === "no-root" || report.state === "changed") {
    $("weights-message").textContent = report.message;
  }
  if (report.state === "choose") {
    const groups = report.groups || [];
    $("weights-message").textContent = groups.length
      ? "This run did not record its model file. Choose the one it used from your model folder."
      : `No model file for ${report.match === "none" ? "this model" : "it"} was found in ${report.root}.`;
    if (groups.length) {
      $("weights-choose").hidden = false;
      radioList($("weights-groups"), "weights_group", groups, (g) =>
        `${g.files.length > 1 ? `${g.files.length} files, ` : ""}${g.files[0]}${g.quantization ? ` · ${g.quantization}` : ""}${g.complete ? "" : " · incomplete"}`);
      $("weights-choose-button").onclick = () => action(async () => {
        const picked = document.querySelector('input[name="weights_group"]:checked');
        // Said beside the button, not in the page notice far above it.
        if (!picked) { $("weights-message").textContent = "Choose the model file this run used."; return; }
        if (!$("weights-confirmed").checked) {
          $("weights-message").textContent = "Tick the confirmation first: this file was found today, so only you can say it is the one this run used.";
          return;
        }
        $("weights-message").textContent = "Fingerprinting the chosen file. Large files take a while; the run is not affected.";
        renderWeights(await api(`/api/runs/${selected}/weights`, { files: groups[Number(picked.value)].files, confirm: true }));
      });
    }
  }
}

$("identify-weights").addEventListener("click", () => action(async () => {
  $("weights-status").hidden = false;
  $("weights-message").textContent = "Looking for the file this run used…";
  // One folder: the one under 'Folder containing the model file' when it is
  // filled in (it starts as the saved model folder), else the saved one.
  const folder = $("weights-folder").value.trim();
  renderWeights(await api(`/api/runs/${selected}/weights`, folder ? { root: folder } : {}));
}));

// What happened to the last Package press, said next to the button that was
// pressed -- the page-level notice is many screens above it.
function packageStatus(message, kind = "pending", items = []) {
  const box = $("package-status");
  box.hidden = !message;
  box.className = `notice package-status ${kind === "error" ? "error" : ""}`;
  const text = document.createElement("p"); text.textContent = message;
  const list = document.createElement("ul");
  items.forEach((item) => {
    const li = document.createElement("li");
    const strong = document.createElement("strong"); strong.textContent = item.label;
    li.append(strong, document.createTextNode(item.detail ? ` — ${item.detail}` : ""));
    if (item.target) {
      const go = document.createElement("button");
      go.type = "button"; go.className = "secondary"; go.textContent = "Fill in";
      go.addEventListener("click", () => goTo(item.target));
      li.append(" ", go);
    }
    list.append(li);
  });
  box.replaceChildren(text, ...(items.length ? [list] : []));
  // The button that was pressed can be at the bottom edge of the screen;
  // bring the answer into view without jumping away from it.
  if (message && box.scrollIntoView) box.scrollIntoView({ block: "nearest" });
}

$("package-form").addEventListener("submit", (event) => {
  event.preventDefault(); action(async () => {
   try {
    packageStatus("Checking what packaging needs…");
    const data = withProvenance(Object.fromEntries(new FormData(event.target)));
    const application = data.serving.runtime.application;
    if (application && (!application.name || !application.version)) {
      throw new Error("Enter both Serving application and Application version, or leave both blank for a standalone engine.");
    }
    data.runtime_args = data.runtime_args.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const currentJob = jobs.find((job) => job.id === selected);
    data.gpu_memory_gb = data.gpu_memory_gb && currentJob?.execution_device !== "cpu" ? Number(data.gpu_memory_gb) : null;
    if (data.framework !== "openai-compatible-other") data.server_description = "";
    preview = null; $("submission-preview").hidden = true; $("submit-confirmed").checked = false;
    renderRequirements(await api(`/api/runs/${selected}/requirements`, data));
    // Packaging is gated on what packaging needs, and nothing else. A model
    // awaiting catalog review belongs to the registry's gate: the bundle built
    // from this evidence is just as valid without that decision, and refusing
    // to build it would throw the run away over a decision somebody else has
    // to make. (A submitter is different: the bundle records one.)
    if (requirements.blocks_packaging.length) {
      const blocking = new Set(requirements.blocks_packaging);
      const items = (requirements.checks || []).filter((check) => blocking.has(check.label))
        .map((check) => ({ label: check.label, detail: check.recovery || check.detail || "",
                           target: CHECK_FIELDS[check.field] || null }));
      packageStatus("Not packaged yet. Your measurements are kept; this is what packaging still needs:",
        "error", items.length ? items : requirements.blocks_packaging.map((label) => ({ label })));
      return;
    }
    packageStatus("Packaging and validating the evidence…");
    const packaged = await api(`/api/runs/${selected}/package`, data);
    renderRun(packaged);
    await refreshWorkflow();
    await refreshEvidence(selected);
    const validation = packaged.validation || {};
    packageStatus(validation.valid
      ? "Packaged and validated. The bundle is ready to review below."
      : `Packaged, but the registry validator did not accept it: ${(validation.errors || []).join(" ") || "see the result below"}`,
      validation.valid ? "ok" : "error");
   } catch (error) {
    packageStatus(`Not packaged: ${error.message}`, "error");
   }
  });
});
const community = new CommunitySubmission(api, () => {
  preview = null;
  $("submission-preview").hidden = true;
  $("submit-confirmed").checked = false;
  $("submit-button").disabled = true;
});

$("prepare-button").addEventListener("click", () => action(async () => {
  const reviewingJob = selected, ticket = community.ticket();
  const prepared = await api(`/api/runs/${reviewingJob}/prepare`, { mode: ticket.mode });
  if (selected !== reviewingJob || !community.current(ticket)) return;
  preview = prepared;
  $("repository").textContent = community.destination(preview);
  $("submission-files").replaceChildren(...preview.files.map((file) => {
    const li = document.createElement("li"), detail = document.createElement("span");
    li.textContent = `${file.path} · ${(file.bytes / 1024).toFixed(1)} KiB`; detail.textContent = `SHA-256 ${file.sha256}`; li.append(detail); return li;
  }));
  $("result-json").textContent = JSON.stringify(preview.result, null, 2);
  $("pr-description").textContent = preview.title + "\n\n" + preview.body;
  $("github-message").textContent = preview.message || "Creates a new branch and PR. Your local branch and files stay as they are. CI and review follow on GitHub.";
  $("submit-confirmed").checked = false; $("submission-preview").hidden = false;
}));
$("download-bundle").addEventListener("click", () => action(async () => download(await api(`/api/runs/${selected}/bundle`, undefined, true), `${selected}-submission.zip`)));
$("submit-confirmed").addEventListener("change", updateButtons);
$("submit-button").addEventListener("click", () => action(async () => {
  notice("Uploading the reviewed bundle and creating a pull request. This may take a minute…");
  renderRun(await api(`/api/runs/${selected}/submit`, community.payload(preview, $("submit-confirmed").checked)));
  notice("Submission available on GitHub. Follow its checks and maintainer review there."); $("submit-confirmed").checked = false;
}));

// Exactly one polling loop for the whole page: selecting another run changes
// what it asks for, it never starts a second loop.
async function poll() {
  try {
    if (!pending) {
      jobs = await api("/api/runs"); renderJobs();
      if (selected) {
        const id = selected;
        const job = await api(`/api/runs/${id}`);
        const telemetry = await api(`/api/runs/${id}/telemetry`).catch(() => null);
        if (id === selected) renderRun(job, telemetry);
      }
    }
  } catch (error) { notice(`Local panel connection: ${error.message} Keep omobench ui running.`, true); }
  finally { setTimeout(poll, 1500); }
}


// Byte sizes, said the way a person reads them. Moved here from the guided
// page when its managed-setup flow became a component of this one.
function formatBytes(value) {
  if (value === null || value === undefined) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value, index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
  return `${size.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

// -- Hardware first, then a workload for it -----------------------------------
//
// OmoBench measures hardware, so the panel opens with the machine and asks
// what to put on it. One selector, curated workloads grouped by family and
// "Custom model..." in the same list, because a custom model is a choice of
// workload and not a different mode of the application.

let workloadAnswer = null;

const managedSetup = new ManagedSetup({
  api,
  formatBytes,
  onStage: ({ job, active, kind }) => {
    if (!active && kind === "setup") return;
    $("managed-error").hidden = true;
    notice(kind === "setup"
      ? `Preparing: ${job.status}${job.progress && job.progress.total
          ? ` (${formatBytes(job.progress.done)} of ${formatBytes(job.progress.total)})` : ""}`
      : `Managed run: ${job.status}`);
  },
  onFinished: async ({ success, message, benchmarkJobId }) => {
    notice(success ? "Managed run finished." : `Managed run did not finish: ${message || ""}`,
           !success);
    jobs = await api("/api/runs").catch(() => jobs);
    renderJobs();
    if (benchmarkJobId) await selectRun(benchmarkJobId);
  },
});

function hardwareRow(label, value) {
  const dt = document.createElement("dt"), dd = document.createElement("dd");
  dt.textContent = label;
  dd.textContent = value === null || value === undefined ? "Not recorded" : value;
  if (value === null || value === undefined) dd.classList.add("unrecorded");
  return [dt, dd];
}

function renderHardware(hardware) {
  const facts = $("hardware-facts");
  const rows = [];
  // Three different numbers, named as three different things. An allocation
  // is a ceiling, not free memory, and neither is the computer's own total.
  rows.push(...hardwareRow("Serving device", hardware.device === "gpu" ? "GPU" : "CPU"));
  rows.push(...hardwareRow("Placement", hardware.placement));
  rows.push(...hardwareRow("Free in the serving environment",
    hardware.serving_available_gb === null ? null : `${hardware.serving_available_gb} GB`));
  rows.push(...hardwareRow("That environment's ceiling",
    hardware.serving_allocation_gb === null ? null : `${hardware.serving_allocation_gb} GB`));
  if (hardware.serving_vram_gb !== null && hardware.serving_vram_gb !== undefined) {
    rows.push(...hardwareRow("Accelerator memory", `${hardware.serving_vram_gb} GB`));
  }
  if (hardware.physical_ram_gb !== null && hardware.physical_ram_gb !== undefined) {
    rows.push(...hardwareRow("Physical computer", `${hardware.physical_ram_gb} GB`));
  }
  facts.replaceChildren(...rows);
  $("hardware-placement").textContent = hardware.bridged
    ? "Bridged: server and runner on one computer"
    : hardware.device === "gpu" ? "GPU serving" : "CPU serving";
  $("hardware-source").textContent = `Read from: ${hardware.source || "nothing yet"}.`;
  $("hardware-shared").textContent = hardware.shared_host_note || "";
}

const VERDICT_WORD = {
  "fits": "Completed a profile on memory like this",
  "completion-unverified": "Completion unverified",
  "marginal": "Limited headroom",
  "too-large": "Larger than the memory here",
  "unknown": "Not established",
};

function workloadOptions(answer) {
  const options = [];
  answer.families.forEach((family) => {
    family.models.forEach((model) => {
      model.options.forEach((option) => {
        options.push({ family, model, option });
      });
    });
  });
  return options;
}

function renderWorkloadChoices(answer) {
  const select = $("workload-select");
  const groups = [];
  answer.families.forEach((family) => {
    const group = document.createElement("optgroup");
    group.label = family.gated ? `${family.family} (accept terms to download)` : family.family;
    family.models.forEach((model) => {
      model.options.forEach((option) => {
        const item = document.createElement("option");
        item.value = `${model.id}|${option.quantisation}|${option.runtime}`;
        item.textContent = `${model.id} · ${option.quantisation} · ${option.runtime}`
          + ` — ${VERDICT_WORD[option.verdict]}`;
        group.append(item);
      });
    });
    groups.push(group);
  });
  // In the same list, deliberately: choosing your own model is a choice of
  // workload, not a different mode of the application.
  const custom = document.createElement("optgroup");
  custom.label = "Your own";
  const customItem = document.createElement("option");
  customItem.value = "custom";
  customItem.textContent = "Custom model\u2026";
  custom.append(customItem);
  groups.push(custom);
  select.replaceChildren(...groups);

  $("workload-caveats").replaceChildren(...answer.qualifications.map((line) => {
    const li = document.createElement("li");
    li.className = "status-item pending";
    li.textContent = line;
    return li;
  }));
}

function describeSelection(answer, value) {
  if (value === "custom") return null;
  return workloadOptions(answer).find(
    ({ model, option }) => `${model.id}|${option.quantisation}|${option.runtime}` === value) || null;
}

async function chooseWorkload(value) {
  const chosen = describeSelection(workloadAnswer, value);
  // (The licence fields are shown by Review, for a model not on the list.)
  $("workload-detail").hidden = !chosen;
  if (!chosen) {
    await managedSetup.select(null);
    return;
  }
  const { family, model, option } = chosen;

  const facts = $("workload-facts");
  const rows = [];
  rows.push(...hardwareRow("Model", model.id));
  rows.push(...hardwareRow("Quantisation", option.quantisation));
  rows.push(...hardwareRow("Runtime", option.runtime));
  rows.push(...hardwareRow("Context", model.context_tokens ? `${model.context_tokens} tokens` : null));
  rows.push(...hardwareRow("Weight file", option.weights_gb ? `${option.weights_gb} GB`
    + (option.weights_measured ? "" : " (estimate)") : null));
  rows.push(...hardwareRow("Loaded footprint", option.load_memory_gb
    ? `${option.load_memory_gb} GB${option.load_measured ? " (measured)" : " (estimate)"}` : null));
  rows.push(...hardwareRow("Memory to complete a profile",
    option.completion_requirement_gb === null ? null : `${option.completion_requirement_gb} GB`));
  facts.replaceChildren(...rows);

  // The verdict, and what kind of claim it is. An estimate is advisory and
  // says so rather than borrowing the authority of a measurement.
  $("workload-fit").textContent = `${VERDICT_WORD[option.verdict]}.`
    + (option.basis === "estimated" ? " This is an advisory estimate, not a measurement." : "")
    + (option.headroom_note ? ` ${option.headroom_note}` : "");
  $("workload-evidence").textContent = option.benchmark === "never-run"
    ? "No benchmark of this workload has been recorded here."
    : `Previous benchmark: ${option.benchmark}. ${option.benchmark_note || ""}`;
  $("workload-licence").textContent = `${family.licence || "Licence not recorded"}`
    + (family.verified ? ` · model card read ${family.verified}` : " · not re-verified")
    + (family.gate_note ? ` · ${family.gate_note}` : "");

  await managedSetup.select({
    managed_recipe: option.managed_recipe,
    model_id: model.id,
    suggested_storage_dir: workloadAnswer.suggested_storage_dir,
  });
}

async function refreshWorkloads() {
  const bridged = $("windows-bridge") ? $("windows-bridge").checked : false;
  workloadAnswer = await api("/api/workloads", {
    placement: $("execution-device") && $("execution-device").value === "gpu" ? "gpu-only" : "cpu-only",
    windows_bridge: bridged,
  }).catch(() => null);
  if (!workloadAnswer) return;
  renderHardware(workloadAnswer.hardware);
  renderWorkloadChoices(workloadAnswer);
  await chooseWorkload($("workload-select").value);
}

async function init() {
  try {
    if (!token) throw new Error("Open the full connection link printed by omobench ui, including its #token part.");
    community.refresh();
    await refreshSetup();
    await refreshWorkloads();
    // A download or managed run still going from a previous session is
    // adopted rather than abandoned.
    await managedSetup.recover();
    jobs = await api("/api/runs"); renderJobs();
    if (jobs.length) await selectRun(jobs[0].id);
    else await refreshWorkflow();
    poll();
  } catch (error) { notice(error.message, true); $("runner-status").hidden = true; }
}
$("workload-select").addEventListener("change", (event) =>
  action(() => chooseWorkload(event.target.value)));
$("managed-recheck").addEventListener("click", () => action(() => managedSetup.refresh()));
$("managed-start").addEventListener("click", () => action(() => managedSetup.start()));
if ($("execution-device")) {
  $("execution-device").addEventListener("change", () => action(refreshWorkloads));
}
if ($("windows-bridge")) {
  $("windows-bridge").addEventListener("change", () => action(refreshWorkloads));
}
updateButtons(); init();
