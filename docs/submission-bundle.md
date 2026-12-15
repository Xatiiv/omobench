# Result submission bundle

## v1 scope

OmoBench v1 covers open-weight text-generation models served through an
OpenAI-compatible chat-completions endpoint.

CPU and GPU runs are both eligible for public v1 records: `--execution-device`
declares what actually performed inference, not merely what hardware is
installed. A run's quick **Save local report** JSON is still not a
public `result.json` and must not be placed under `results/` by hand, use
packaging (CLI or panel) to produce a schema-ready bundle instead.

There are two submission routes: **Review & share** in `omobench ui`, or the
[manual PR workflow](#manual-pull-request-workflow). Both preserve the same five
evidence files — six when the bundle also proposes a model for the catalog —
and go through CI and maintainer review. Packaging stays local;
uploading a branch/PR makes evidence visible according to GitHub repository
permissions. The website registry updates after merge and a build containing it.

## Model eligibility

Eligibility is a set of requirements, not a list. They are stated in full in
[model-eligibility.md](model-eligibility.md): licence, obtainable weights,
text-generation modality, immutable identity, versioned workload, acceptance
thresholds, artifacts and privacy, serving provenance, and execution.
`tools/validate_results.py` checks every one of them and names the one that is
missing.

`catalog/models/*.yaml` is a **curated recommendation**: models whose licence
and modality somebody has already checked, so a reviewer does not have to. A
model on it submits as `catalogued` and needs no eligibility block. A model
that is not on it submits as `uncatalogued` under schema 1.2, carrying
`model.eligibility` with the licence, a URL where that licence can be read,
whether anybody can obtain the weights, and the modality.

Each model is judged on its own terms. A gated repository whose terms anybody
may accept satisfies the obtainability requirement; one restricted to approved
organisations does not, and neither does a licence that forbids publishing
benchmark results. That another gated model is listed is not an argument about
any particular one.

A catalog entry requires non-empty `id`, `modality`, `source`, and `licence`
fields; a missing or malformed `catalog/models/*.yaml` file fails validation
with a clear error instead of silently accepting or rejecting every
submission.

The API identifier used during a run may be an alias. Packaging must use the
canonical catalog ID of the model actually served, and schema 1.1 records the
alias separately as `model.served_model_id` so the two are never confused.
Adding an alias does not make a different model eligible.

A model may also be **proposed** for the curated list: a bundle may carry
`model-proposal.json`, bound to that model, that run and that submitter, with
`model.catalog_status` set to `proposed`. The validator checks the proposal and
its relationship to the result, and rejects a second proposal for the same
model. A proposal is a request to add the model to the recommendations — it is
no longer the route to submitting a result, and accepting one is still a
separate, reviewed catalog change. The catalog's `initial_runtimes` field is
planning information, not an enforced runtime allowlist.

Schema 1.1 also records what served the model, separately from what measured
it, along with the weight identity, the tokenizer that counted the tokens, and
the transport. See [provenance.md](provenance.md). Schema 1.0 is unchanged and
stored 1.0 bundles keep exactly the meaning they were written with.

## Immutable model revisions

`model.revision` must identify an immutable model revision or commit SHA.
Registry validation rejects an empty revision and clearly mutable labels,
`main`, `master`, `HEAD` and `latest` (case-insensitive), because they can point
to different weights over time and break reproducibility.

### New submissions: a typed weights identity

A bundle a change adds must also say **what** its revision is, in
`model.weights` (schema 1.1 or later):

| `model.weights` | `model.revision` | Means |
| --- | --- | --- |
| `kind: local-files`, `identity: content-hash`, `content.files[]` | `sha256-manifest:<hash>` | The bytes of these exact files; every shard of a split model is listed |
| `kind: repository`, `identity: repository-revision`, `repository`, `repository_revision` | the same commit | A commit (40 or 64 hexadecimal characters) of that https repository |

Schema 1.2 records how it was established in `model.weights.provenance`:
`verified-at-run-start` (the file recorded when the run started, unchanged),
`contributor-selected` (files chosen and hashed after the run) or
`contributor-declared` (a repository commit stated, not hashed here).

Under the full new-submission checks, a revision that is a local path (a drive letter, a UNC
share, an absolute or relative POSIX path, `~`), any URL including `file://`,
or a bare string with no `model.weights` is refused: nothing reads meaning into
a value's length or shape. A schema 1.0 bundle cannot carry `model.weights`, so
it cannot be a new submission; package with `--provenance`.

`model.id` always stays the canonical catalog identity used for eligibility
and comparison, regardless of where the weights actually came from. The
optional `model.source` (set with `--model-source`) records the actual
weights source, ideally the exact download URL pinned to an immutable
revision and filename, for cases like a quantized re-export repository that
differs from `model.id`'s own repository (for example a GGUF conversion
maintained under a different namespace). **When `model.source` is supplied,
`model.revision` refers to that source's own repository, not to `model.id`'s
canonical upstream repository**, do not present it as a verified revision of
the upstream repo. Omitting `--model-source` keeps the historical
interpretation (`model.revision` refers to `model.id`'s own repository) and
existing bundles without `model.source` remain valid exactly as before.

Each benchmark submission occupies one directory:

```text
results/<model-slug>/<YYYY-MM-DD>-<run-id>/
  result.json
  guidellm-benchmarks.json.gz
  guidellm.stdout.log
  environment.json
  reproduce.md
```

`result.json` is the normalized summary. It must validate against
`schema/benchmark-run.schema.json` and record the exact model revision, runtime
version, normalized startup arguments, driver, hardware, runner version, and
profile hash.

The remaining files are the evidence for the summary:

- `guidellm-benchmarks.json.gz`, unmodified raw GuideLLM output, compressed.
- `guidellm.stdout.log`, the runner's standard output after redaction.
- `environment.json`, detected operating system, CPU, RAM, GPU, driver, and
  package-version information.
- `reproduce.md`, exact non-secret commands needed to recreate the run.

Never commit API keys, access tokens, private hostnames, serial numbers, user
prompts, model weights, or credentials. Inspect evidence before final packaging
and hashing; do not modify published bundles to conceal a problem. Automatic
endpoint redaction is not a substitute for reviewing all files and startup arguments.


### Runtime and submission checks

For LM Studio use `runtime.framework = lmstudio`. Record the inference engine
and its exact build in `environment.serving.runtime.engine`. Its version
must agree with `runtime.version`. Record the hosting application and its
release in `environment.serving.runtime.application`. An LM Studio label
in place of the engine or its build, or repeating the app version as the
engine build, makes that declaration ambiguous.

The validator identifies a new bundle by a `result.json` absent at the base
commit. Existing bundles retain their original validation rules.

- Pull request CI uses `python tools/validate_results.py --runtime-since <base>`
  to check new engine declarations independently of the weights rollout.
- `--new-since <base>` checks both runtime and typed weights on new results.
  The current source panel checks both before submission. Enforcing typed
  weights in registry CI is deferred while 0.1.3 is the public installer.
- With neither option, the validator runs the historical checks on all files.

## Create the local normalized summary

After a confirmed CPU or GPU run finishes successfully, package its staging
directory into a local `result.json`. This is a metadata template: replace the
model, revision, quantization, version, paths, submitter, and every runtime
argument with the actual values from that run.

```bash
omobench package \
  --run-dir .omobench-runs/run-EXAMPLE \
  --model Qwen/Qwen3-4B \
  --model-revision YOUR_IMMUTABLE_MODEL_REVISION \
  --quantization BF16 \
  --framework vllm \
  --framework-version YOUR_VLLM_VERSION \
  --execution-device gpu \
  --runtime-arg=--served-model-name=Qwen/Qwen3-4B \
  --profile chat-small-v2 \
  --submitter YOUR_GITHUB_USERNAME
```

Add `--model-source https://...` (an https URL, no embedded credentials) only
when the weights actually came from somewhere other than `--model`'s own
repository, for example a quantized re-export. Omit it entirely when the
weights came directly from `--model`'s own repository at `--model-revision`;
omitting it changes nothing about how the bundle is interpreted. The advanced
panel's package form prefills this field automatically for a run started from
a reviewed managed recipe, using that recipe's own pinned download URL.

The command reads the raw compressed GuideLLM report, local environment
snapshot, runner log, and reproduction file. It writes `result.json` beside
them, including hashes for every evidence file. It accepts only the pinned
GuideLLM v0.7.3 report format and does not contact GitHub.

Repeat `--runtime-arg=VALUE` for every setting; use the equals form when VALUE
starts with a dash, so argparse does not mistake it for another OmoBench option.
For a UI-created run, use the displayed inner
`.omobench-runs/ui/job-<id>/run-<id>/` path, not its parent job directory.

Packaging alone does not check catalog membership or all registry requirements.
Use **Package & validate** in the panel or the manual validator below. A green
validator result checks the implemented schema/catalog/artifact/duplicate rules;
it does not independently establish GPU execution or verify every acceptance
condition in the profile YAML. Inspect successful request counts, errors, and
raw output against the selected profile before submitting.

The model revision, quantization, framework version, and startup arguments are
deliberately supplied by the operator. An OpenAI-compatible endpoint cannot
reliably report those reproducibility-critical facts itself.

CPU and GPU results are both publishable. `--execution-device` describes what
actually performed inference, not merely what hardware is installed: pass
`--execution-device gpu` only after confirming the model server **genuinely
ran on the GPU** (the flag records that confirmation; it does not itself
verify or cause GPU execution), or `--execution-device cpu` for a confirmed
CPU-only run. A CPU package does not need GPU detection, VRAM, or a driver, its `hardware.gpus` is recorded empty even when the machine has an idle,
unused GPU, because that GPU did not perform inference.

## GPU vendor and memory

OmoBench reports NVIDIA, AMD, Intel, and other GPUs through available vendor
utilities and OS fallbacks. It does not install those utilities, and every
detection method is best-effort, see
[docs/quickstart.md](quickstart.md) for exactly how each vendor and OS
combination is detected. `hardware.gpus[].vendor` is optional in
`schema/benchmark-run.schema.json`; a `result.json` published before
vendor-neutral detection existed simply omits it and remains valid.

Some detection paths (notably the Windows CIM fallback) cannot safely
determine VRAM and record it as unknown rather than guessing. When
`omobench doctor` shows a detected GPU with no memory value, package that
run with:

```bash
omobench package --gpu-memory-gb 16 ...
```

Before doing so, confirm the real VRAM figure in the serving runtime's own
startup log or the OS hardware panel, `--gpu-memory-gb` only fills in a
memory value for a GPU `omobench doctor` already detected; it never invents
a GPU model or vendor, and `omobench package` still requires at least one
automatically detected GPU. It is rejected with a clear error if every
detected GPU already has a known memory value (nothing to fill in), and it
is rejected as ambiguous if GPUs with unknown memory span more than one
vendor/model class, since one value cannot be safely applied to more than
one kind of GPU. Applying it marks `hardware.detection.hardware` as
`user-confirmed` instead of `auto`.

## Runtime provenance

`--framework` records which server produced the endpoint and accepts:

- `vllm`
- `sglang`
- `llama.cpp`
- `lmstudio`
- `openai-compatible-other`, any other OpenAI-compatible server

Every `runtime` still requires an `endpoint_type` of `openai-compatible`;
these framework choices only record *what implements* that endpoint.

When `--framework openai-compatible-other` is used, `--server-description`
is required, a free-text description of the server (for example, "internal
gateway in front of a fine-tuned model"). `omobench package` fails clearly
if that framework is selected without a description:

```bash
omobench package --framework openai-compatible-other ...
# --server-description is required when --framework is openai-compatible-other.
```

`--server-description` is optional for the other frameworks. When supplied,
it is recorded as `runtime.server_description` in `result.json` and included
in the `configuration_fingerprint`, so changing only the description produces
a new configuration. Existing `result.json` files without
`runtime.server_description` remain valid; the field is optional in
`schema/benchmark-run.schema.json` except when `runtime.framework` is
`openai-compatible-other`.

`--model-source` behaves the same way: when supplied, it is recorded as
`model.source` and included in the `configuration_fingerprint`, so packaging
the same run once with a source and once without produces two different
configurations. Omitting `--model-source` leaves `model` exactly as before, the fingerprint for a run packaged without a source is unaffected by this
option's existence.

## Evidence that does not name you

A benchmark run writes down more than it measures. The runner records the
address it connected to and the path it wrote its own report to; the
reproduce instructions quote the command, output path and all. Left alone,
those publish a loopback port, a home directory and a checkout layout, and on
a server configured with a key they can publish the key.

Runs made from a current checkout are redacted as they are written — before
the raw report is compressed, and therefore before it is hashed, so the
published bytes and the recorded hash still agree. These replacements cover common patterns.

| In the evidence | Becomes |
| --- | --- |
| The endpoint this run was measured against | `<LOCAL_ENDPOINT>` |
| Any URL carrying credentials, host and all | `<LOCAL_ENDPOINT>` |
| Any other loopback address | `<LOCAL_ENDPOINT>` |
| An `api_key`, `access_token`, `secret` … field, or a `Bearer` header | `<REDACTED_CREDENTIAL>` |
| The staging directory, the checkout, a home directory | `<RUN_DIRECTORY>`, `<CHECKOUT>`, `<HOME>` |

Measurements are never touched. A field name like `prompt_tokens` or
`first_output_token_iteration` is not a credential and is left exactly as the
runner wrote it.

The source panel and registry validator check all referenced evidence,
`result.json` and any model proposal for home directories. The panel checks
the final bytes before either GitHub upload route. A personal path blocks
submission, but a complete local bundle remains available for inspection.
The privacy check refuses unreadable files and limits each scan to 64 MiB
after decompression. A public branch can expose files before CI runs.

### Evidence collected before that

Windows 0.1.3 and the 0.1.4 candidate can miss profile paths in wrapped
output. Use a current source checkout for the commands below. Look for
`/mnt/c/Users/[account]/` and other personal paths in the runner log and
decompressed report. Never upload an unreviewed copy.

Redaction at write time cannot reach backwards, and a run that already
happened is hours of real measurement that nothing would be gained by taking
again. Pass it through the same rules into a copy:

```bash
omobench scan-evidence --run-dir .omobench-runs/ui/job-<id>/run-<id>
omobench redact --run-dir .omobench-runs/ui/job-<id>/run-<id> \
                --output-dir .omobench-runs/run-<id>-redacted
```

The scan includes any existing result and proposal. The redacted copy
contains the four source artifacts only. Package it again with safe metadata,
regenerate any proposal, then scan the new bundle and inspect every file.
Keep the original. For an already submitted result, contact the maintainer
privately instead of posting the path or editing the published bundle.

`redact` reads the original and never writes to it. It prints each
distributable file's hash before and after, unpacks and repacks the
compressed report rather than skipping it, copies a file with nothing to
redact byte for byte so its hash does not move for no reason, and then scans
what it produced — a redaction nobody checked is not a redaction. Package
from the copy as usual.

`scan-evidence` changes nothing and can be run on anything, including a
bundle somebody else produced. `omobench repackage` refuses evidence that
still carries this material rather than rewriting it, because it copies bytes
and records their hashes as proof the derived bundle carries the same
measurements.

Neither command knows what a prompt or a model's own output may contain.
Review the five files before submitting either way.

## Repeats and duplicates

A `configuration_fingerprint` is a SHA-256 digest of the normalized model
revision, quantization, source (when supplied), framework and version,
startup arguments, hardware class, driver, and profile. A `run_id` identifies
one execution session. `execution_device` is deliberately **not** part of
this digest: `hardware.gpus` (always empty for a `cpu` run) already separates
a `cpu` configuration from a `gpu` one, which keeps a `gpu` result's
fingerprint identical to what pre-`execution_device` code computed for the
same configuration, an old GPU bundle and a freshly repackaged, otherwise
identical GPU run still collide under the duplicate check below.

- Same fingerprint and same raw-runner hash: accidental duplicate; rejected.
- Same fingerprint but a different raw-runner hash: valid repeat.
- Different submitter or host with the same configuration: valid replication.
- Changed model revision, quantization, model source, runtime, driver,
  hardware, arguments, or benchmark profile: a new configuration.

## Manual pull request workflow

Use this if you prefer Git commands, lack `gh` authentication/write access, or
need to add a catalog entry alongside a result. Work in a checkout where you
can push a feature branch; fork the project first if you lack upstream access.
With a fork, open the eventual PR against the upstream repository's `main`.

1. Inspect `git status --short` and preserve unrelated work. From a suitable
   clean base, create a new submission branch, for example
   `git switch -c submit/your-new-run-id`.
2. If using the panel's ZIP, extract it **at the checkout root**. It already
   contains `results/<model-slug>/<date>-<run-id>/`. Do not nest it inside another
   `results/`, and do not replace an existing bundle. The repository's
   `.gitattributes` turns line-ending conversion off for bundle files, so Git
   commits and checks them out byte for byte on every platform; do not
   override that with `git add --renormalize`.
3. For a directly packaged CLI run, copy the standard files instead. In the
   example below, replace the source path, model slug, date, and run ID first:

   ```bash
   RUN_DIR=".omobench-runs/run-YOUR_RUN_ID"
   RESULT_DIR="results/your-model/YYYY-MM-DD-run-YOUR_RUN_ID"
   mkdir -p results/your-model
   mkdir "$RESULT_DIR" &&
   cp "$RUN_DIR/result.json" "$RUN_DIR/guidellm-benchmarks.json.gz" \
     "$RUN_DIR/guidellm.stdout.log" "$RUN_DIR/environment.json" \
     "$RUN_DIR/reproduce.md" "$RESULT_DIR/"
   ```

   The final `mkdir` intentionally fails if the destination already exists.
   For UI evidence, use its inner run directory; never copy `job.json`, UI logs,
   or the whole `.omobench-runs/` tree into the public registry.
4. Install the validator dependency and check all bundles:

   ```bash
   python -m pip install -e './cli[ui]'
   python tools/validate_results.py
   ```

   If a model is absent from the catalog, add a legitimate entry in
   `catalog/models/` and validate again. Preserve the run's actual model identity.
5. Inspect all five files for completeness and private data, then stage only
   that bundle (and an intentional catalog entry, if needed). Replace the
   example paths and branch below before running:

   ```bash
   git add -- results/your-model/YYYY-MM-DD-run-YOUR_RUN_ID
   git diff --cached --check
   git diff --cached --stat
   git commit -m "Add benchmark evidence for your model"
   git push -u origin submit/your-new-run-id
   ```

6. Open a PR using the link Git prints, or GitHub's **Compare & pull request**.
   Describe the model, immutable revision, runtime, hardware, profile, actual GPU
   execution evidence, and local validation result. Review CI before merge.
   The website must subsequently build the merged commit to show the new result.

The browser panel's direct uploader also uses a new branch, but opens its PR
against the default branch of the displayed `origin` repository. If that is a
fork, it does not automatically create an upstream PR. Follow the manual route
above for an upstream submission.

## Continuous integration checks every submission

Opening a pull request against `results/` runs `tools/validate_results.py` in
GitHub Actions. It re-validates every `result.json` in the registry (not just
the one you added) against `schema/benchmark-run.schema.json`, then confirms
that each artifact path in `artifacts` is relative, stays inside its own
result directory, exists, and matches the recorded SHA-256 hash. The same
workflow runs the CLI's unit tests and the website's lint and build. CI
reports an invalid or tampered bundle on the pull request, and this check
should pass before the pull request is merged.

You can run the same check locally before opening a pull request:

```bash
python -m pip install -e './cli[ui]'
python tools/validate_results.py
```
