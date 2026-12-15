# Compare benchmark results

Open **Compare** in the website navigation. Choose a reference run, then select
up to three compatible runs. Setup cards show hardware, runtime, measured
request counts and errors. The charts compare output throughput and final
first-token / inter-token latency, with a median (p50) or tail (p95) selector.

Higher output throughput is better. Lower latency is better. Percentage
differences describe the metric value relative to the chosen reference, not a
composite score. Each chart starts at zero and has its own scale. A zero reference
does not produce a percentage or an infinite improvement claim.

## What are you comparing?

Start with **Same workload across setups** to see how complete systems
performed. Choose **Repeat of the same setup** to check whether two runs
describe the same configuration. The question changes which runs you can
inspect side by side. The leaderboard always uses the first rule.

For example, changing the inference engine build on one PC can leave both
runs on the leaderboard. The new run fails the repeat check. Choose
**Different serving runtime** to inspect the effect of that change. If the
CPU also changed, choose **Different hardware** and look for **Hardware and
runtime differ**. Either change may have affected the result.

**Why this comparison?** lists differences and missing facts. Expand the
excluded runs to see which check failed. Exploratory charts show raw values
without percentage gains or a winner. See the
[question table](guided-workflow.md#comparison-questions) for all six views.

## What counts as compatible

Every view requires the same benchmark profile ID and checksum, GuideLLM
version, transport and serving arrangement. Bridge latency is included in
the measurements. Direct and Windows–WSL bridge runs stay separate. A
suspension or unexplained clock jump rules out comparison.

### Same workload across setups

The leaderboard also requires the following.

- Matching model ID and quantization. A proposed model is ineligible.
- Matching typed weights identity. Use the same file fingerprint
  (`sha256-manifest:`) or the same repository and commit. A fingerprint
  and a repository commit identify different things. A bare revision,
  folder path or moving label cannot establish a match. The page flags a
  file chosen after the run.
- The same recorded context length and tokenizer source, kind and revision.
  The revision identifies the loaded snapshot commit or local tokenizer file
  hash. Missing revisions cannot establish equal token counts, even when
  the repository names agree.
- Consistent placement. CPU-only and GPU-only runs can share a leaderboard.
  Split runs need the same recorded split detail and stay separate from
  runs where the weights were all on one device.

The leaderboard orders published runs, including repeated measurements.
Ties share a rank. Hardware, operating system, runtime builds and other
settings can vary. Expand a row to inspect differences from the reference.
Filtering the list never changes the matching rules. Private results and
fictional examples never join the community leaderboard.

**Engine build unclear** means the engine was labelled as LM Studio,
its build repeats the application release or the two build fields disagree.
The evidence retains the original declarations. These runs can be explored
as whole setups, with a warning, but cannot establish a repeat or isolate
a runtime change. An application version alone cannot identify the engine.

### Repeat of the same setup

A repeat must also match the serving CPU, reported RAM, execution device,
inference GPU models, counts and VRAM per card. Two 8 GB cards differ from
one 16 GB card. An installed card that did no inference is ignored.
Recorded core counts, thread counts and installed RAM are checked separately.

The check also compares the serving OS, transport protocol, bridge version,
runtime and engine builds,
hosting application, placement, other recorded server settings and ordered
startup arguments. Setting order does not matter. Missing required facts
block a repeat. Optional details such as driver versions must agree if
either run records them. Missing details are shown separately.

Matching declarations cannot prove that the same physical machine served
both runs or that an unrecorded setting stayed the same. Keep the model file,
server settings and connection fixed when collecting repeats.

## Compare a private result

In the panel, complete a run, then in **Review & share** choose **Package &
validate** and **Review submission files**. Extract `result.json` from the ZIP
that **Download complete bundle** saves. No GitHub sign-in is needed for this.

On the website, choose **Open your result.json**, or expand **Or paste a packaged
result**. The importer expects a normalized OmoBench v1 record, not the raw
GuideLLM output or the panel's separate local-summary download. The limit is
1 MiB. A local file is held only in the current browser tab, never uploaded,
stored in browser storage, put in a share URL or added to community rankings.
Remove it with **Remove local result**, or reload to clear it.

The browser checks the fields it uses, basic request arithmetic and finite
metrics. It does **not** validate the complete evidence bundle, profile acceptance
thresholds, catalog eligibility or actual device execution. An imported run is
always labelled private and unreviewed. Publication still uses the existing
validator and submission review process.

Registry detail pages offer **Compare this setup**. Their link includes only
the run ID. A run absent from the current website build produces a visible
message, not a substitute measurement.

## Empty registry and examples

With no published results, the page reports zero runs and explains how to add
evidence. **Illustrative preview** is an explicit opt-in demonstration using
fictional setup names and simulated values. A persistent notice labels that
mode. Examples never mix with imported or registry results and never enter the
community leaderboard.

Community results appear after evidence review, merge and a website build.
Running a benchmark locally or opening a private file does not publish it.

## Verification

`tests/result-comparison.test.mjs` exercises the production parser and comparison
functions, including mismatched workloads, zero denominators, lower-is-better
sorting, ties and exclusion of private/example data. Rendered-page tests cover
the empty registry and entry points. The guided-panel VM harness verifies that
the export preserves the reviewed normalized result. CI runs the website tests
after the production build.
