# Local result registry

The website reads only normalized `result.json` files from this directory.
Keep the complete evidence bundle beside each summary:

```text
results/<model-slug>/<YYYY-MM-DD>-<run-id>/
  result.json
  guidellm-benchmarks.json.gz
  guidellm.stdout.log
  environment.json
  reproduce.md
```

After `omobench package` creates a local evidence bundle under
`.omobench-runs/`, copy the entire run directory here. Restart `npm run dev`
so the website includes the new `result.json`.

Do not place samples, hand-written metrics, secrets, or incomplete runs in
`results/`. The comparison table treats every loaded result as a genuine local
benchmark record.

## Privacy correction · 15 December 2026

The seven runs published through 20 November remain in the registry. A
maintainer-authorised correction replaced two absolute run-directory paths
in each runner log with `<RUN_DIRECTORY>` and updated only the corresponding
log digest in each `result.json`. All measurements, raw reports, environment
files, reproduction instructions and model declarations remain unchanged.
The correction applies to the current registry. Older Git history and
previously downloaded copies can still include the original paths.
