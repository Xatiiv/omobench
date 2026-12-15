# OmoBench troubleshooting

Start with the [troubleshooting section of the user guide](user-guide.md#i-troubleshooting),
which covers the common problems (installer prerequisites, connecting, the
Windows bridge, tokenizers, model folders, hardware, memory, sleep, packaging
and GitHub). This page goes deeper, mostly for running OmoBench from a source
checkout. Use these checks in the terminal running OmoBench. Keep its Python
interpreter, checkout, and model server in the intended environment.

## My previous runs are missing after a Windows update

Check the active checkout in **Setup**. Each managed revision has its own
run folder. If the copy prompt was missing or a job did not appear,
[recover the complete job folder](windows-installer.md#recover-missing-runs).
Preserve the originals and skip any job that already exists at the destination.

## Linux paths fail in a MINGW64 terminal

`MINGW64` means Windows Git Bash. A Linux path such as
`/home/your-user/.venvs/omobench-runner/bin/activate` does not exist there.

Enter the installed Ubuntu distribution first:

```bash
wsl.exe -d Ubuntu
```

Wait for a Linux prompt, then follow [setup](quickstart.md#windows-enter-wsl-first).
Check every new terminal; one WSL terminal does not change the others.

## uvloop does not support Windows

The runner was being installed by native Windows Python. Run installation and
benchmark execution in WSL/Linux/macOS. Keep the Windows and Linux Python
environments separate. Do not remove the runner's pinned dependencies or install
it with `--no-deps` as a workaround.

## ui is an invalid command, or the ui extra is missing

Check the source and interpreter you are actually using:

```bash
git branch --show-current
git status --short
python -c 'import sys, omobench.cli; print(sys.executable); print(omobench.cli.__file__)'
```

If the checkout predates browser control, follow
[update an existing checkout](quickstart.md#update-an-existing-checkout).
Pulling `main` does not install a feature whose PR is still unmerged.

If the imported file points to another checkout, activate the intended Linux
environment and reinstall from the current repository:

```bash
python -m pip install -e './cli[ui,runner]'
python -m omobench.cli --help
```

Then start `python -m omobench.cli ui`. If this works but `omobench ui` does not,
check `command -v omobench` for an old executable on PATH. Do not change or
reinstall unrelated worktrees to repair this environment.

## The panel starts but no browser opens

Keep the command running and paste its full printed connection URL, including
`#token=...`, into your browser. On WSL, use the Windows browser. The token may
disappear from the address bar after loading; the page stores it for that tab.

A restart creates a new token, so reopen the newest printed URL. Do not share
that link or expose the panel through a public tunnel.

If the port is occupied, first check whether your own panel is already running.
Only one panel is allowed per checkout. A different service using port 8765 can
be avoided with:

```bash
omobench ui --port 8766
```

Use the new URL it prints. Changing the port does not permit a second controller
for the same checkout.

## Streaming connection fails

`GuideLLM 0.7.3 ready` confirms the benchmark runner is installed. It does not
mean a model is loaded or a model server is listening.

1. Check the model-server terminal/app. Wait for a successful model load and
   its listening address. If it crashed, resolve that before retrying OmoBench.
2. Enter that address, not the OmoBench panel's port. The example uses model
   server `8092` and panel `8765`.
3. Use the exact API identifier, not a shortened display name or file download URL.
4. Run the [model-list and streaming checks](model-server.md#verify-streaming-before-benchmarking)
   from the same WSL/Linux environment as the panel, before starting a benchmark.

A refused connection commonly means no listener or the wrong port. HTTP errors
can indicate the wrong identifier, missing model, or incompatible server
configuration. A timeout can mean slow loading/inference; a model listed by
`/v1/models` is not sufficient proof of readiness. The panel's short probe
timeout can expire while a cold server is still loading; let it become ready,
then retry. Retrying cannot repair a runtime crash.

If a Windows-hosted server responds from Windows but fails from WSL, tick the
Windows bridge option (**The server runs on Windows and this panel runs in WSL.
Connect through the Windows bridge.**) in a panel started by the companion, or
run a server in the same WSL environment. Do not replace localhost with a LAN
address: the panel accepts loopback endpoints only.
Authentication headers and redirects are also unsupported.

A server that answers a benchmark request with a redirect fails that request
rather than being followed, and this now applies to the benchmark itself and
not only to the panel's connection check. That is deliberate: a result names
the endpoint it was told to measure, so the requests behind it must go to that
endpoint and nowhere else. If your server redirects — some proxies add a
trailing-slash or HTTPS redirect — point OmoBench at the address it redirects
to.

## The managed model server will not start

If `omobench prepare`/`launch` reports that the runtime needs a shared library
such as `libgomp.so.1`, the download succeeded and the files are verified: the
distribution is simply missing a system package the `llama.cpp` build links
against. A fresh, minimal Ubuntu often is.

Install it once, from inside the distribution, using the exact command
OmoBench prints. On Debian and Ubuntu, `libgomp.so.1` comes from `libgomp1`:

```bash
# WSL/Linux shell, Debian/Ubuntu only
sudo apt update && sudo apt install -y libgomp1
```

On Fedora, Arch, openSUSE and others the package is named differently, so
OmoBench names the library and leaves the package to you rather than printing
an `apt` command that would not work. It never installs a system package
either way: that needs your Linux password, and changing a machine's packages
is not something a benchmark tool should do uninvited. Nothing is downloaded
again afterwards — the model and runtime stay installed and verified — so
re-running the same command picks up where it left off.

This is checked after preparation and again before launch, so it is reported
by name rather than as "the managed model server exited early with code 127".
The Python runner health check does not cover it: that establishes OmoBench and
GuideLLM import, while `llama-server` is a separate native executable with its
own library dependencies.

## A run never left its warmup phase

A run that never established its warmup boundary produces no measurement at
all, and OmoBench refuses to report one. The pinned runner starts its measured
window on the single event where the warmup boundary is recognised; if that
event never happens -- the run is stopped during warmup, or cancelled so that
the requests still outstanding are abandoned before they start -- the runner
falls back to treating the whole run as measured. That would present warmup
requests, and every latency figure derived from them, as results. OmoBench
detects it and says so rather than reporting a short measurement.

Give the run more time, or use `chat-small-extended-v1`, whose ceiling is 90
minutes. A run that ends *after* measurement began is fine: it reports the
requests it actually measured, with the warmup requests still excluded.

## Run is unavailable, slow, or interrupted

- **Run standard test** is disabled when the pinned runner is missing, native
  Windows is detected, another operation is active, or the tokenizer for the
  selected model has not been loaded yet. Check the setup message and the
  tokenizer status under the model choice.
- Start with `chat-small-v2`. Its duration constraint is 900 seconds; setup,
  warm-up/cool-down, and in-flight requests mean this is not an exact stopwatch
  deadline. CPU runs may be slow, and log output may arrive in bursts.
- Do not chat with the model or run another benchmark at the same time.
- **Cancel benchmark** stops OmoBench's CLI/runner processes; the separately
  started model server remains running.
- Ctrl+C in the panel terminal cancels an active benchmark and stops the panel.
  An abrupt interruption is labelled on restart. Partial evidence is kept, but
  failed/cancelled/interrupted runs cannot be packaged through the panel.
- If the whole WSL VM stops responding, use Microsoft's
  [WSL troubleshooting guide](https://learn.microsoft.com/en-us/windows/wsl/troubleshooting).
  Restarting WSL stops its running processes, including unrelated work.

## Packaging or submission fails

A CPU or GPU selection is only a declaration. A GPU package also needs
detected GPU metadata (a memory override can only fill unknown VRAM for
already-detected hardware); a CPU package needs none of that, no GPU
detection, VRAM, or driver is required, and any `--gpu-memory-gb` value is
rejected since no GPU performed inference. Either way, validation requires an
eligible model (catalogued, or declared with its licence and source), an
immutable weights identity, valid runtime details, and an intact evidence
bundle.

**Save local report** remains available on any run for a quick JSON
export; it is not the public `result.json` format, so do not copy it into
`results/` by hand, package the run instead.

The default route, **OmoBench community registry**, needs only **Sign in with
GitHub**; it creates or reuses your public fork and opens the pull request. See
[community submissions](community-submissions.md) for retries. The **Checkout
origin, existing GitHub CLI authentication** route instead needs `gh` installed
and authenticated in the panel's environment, with write access to the
displayed `origin` repository. Windows Git credentials are not automatically
WSL GitHub CLI credentials. Use `gh auth status` to check.

Without either, download the bundle and follow the
[manual PR workflow](submission-bundle.md#manual-pull-request-workflow). The
panel does not automatically add missing catalog entries.
Do not edit measured values or artifact hashes to make an invalid bundle pass.

## Validation reports hash mismatches on a Windows checkout

**Symptom.** `python tools/validate_results.py` reports `hash mismatch for …`
for published bundles you never touched, typically every `result.json`,
`environment.json`, `guidellm.stdout.log` and `reproduce.md`, while
`git status` says the tree is clean.

**Cause.** The checkout was made on Windows with `core.autocrlf=true` (Git for
Windows' default) before the repository's `.gitattributes` turned line-ending
conversion off for evidence files. Git rewrote their LF line endings as CRLF
when it wrote them to disk, so their bytes no longer match the SHA-256 values
recorded in `result.json`. Git still calls them unchanged because it compares
file timestamps before content. The evidence in the repository is intact;
only this checkout's copy differs. Running the validator from WSL against the
same folder does not help, because the files on disk are already converted.

**Fix, without losing local work.** Updating the checkout brings the rule, but
it does not rewrite files Git believes are unchanged, so restore them as
follows:

1. Update the checkout as usual (for example `git pull` on `main`).
2. Report, changing nothing:

   ```bash
   python tools/check_evidence_bytes.py
   ```

   It compares every tracked evidence file's bytes with the committed ones and
   lists each as converted line endings, a real local edit, a staged change,
   or missing.
3. If it lists only converted files, or you have checked the others, restore
   the converted ones:

   ```bash
   python tools/check_evidence_bytes.py --restore-line-endings
   ```

   This rewrites a file with its committed bytes only when the *only*
   difference is converted line endings and nothing is staged for it. Files
   with any other change, staged files, missing files and untracked files are
   reported and left exactly as they are; decide about those yourself.
4. Run `python tools/validate_results.py` again.

Do not use `git reset --hard`, `git clean`, or `git add --renormalize` on
`results/` to "fix" this: the first two can destroy local work, and the third
would stage the converted bytes as if they were the evidence. Do not edit
recorded hashes either. A fresh clone made after the rule was added is not
affected.
