import type { Metadata } from "next";
import Link from "next/link";
import { SiteHeader } from "@/components/product/site-header";
import { Badge } from "@/components/ui/badge";
import { comparisonHref, runtimeLabel } from "@/app/lib/comparison";
import { summarize } from "@/app/lib/evidence";
import { demoResults, type DemoResult } from "@/app/data/demo-results";
import {
  getRegistryResult,
  type RegistryResult,
} from "@/app/data/registry-results";

const expectedArtifacts = [
  ["result.json", "The normalized, schema-validated benchmark summary."],
  ["guidellm-benchmarks.json.gz", "The compressed raw measurement output from GuideLLM."],
  ["guidellm.stdout.log", "The runner log, with local endpoint details redacted."],
  ["environment.json", "Detected operating system, accelerator, driver, CPU, and memory details."],
  ["reproduce.md", "The exact command, configuration, and notes needed to repeat the run."],
];

type RunDetailsProps = {
  params: Promise<{ runId: string }>;
};

function formatMetric(value: number, suffix = ""): string {
  return `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value)}${suffix}`;
}

function formatStartedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}

function DetailShell({
  badge,
  children,
}: Readonly<{
  badge: React.ReactNode;
  children: React.ReactNode;
}>) {
  return (
    <main className="product-page min-h-screen text-slate-50">
      <div className="mx-auto max-w-6xl px-6 py-8 sm:px-10 lg:px-12">
        <SiteHeader active="results" />
        <div className="mt-8">{badge}</div>
        {children}
      </div>
    </main>
  );
}

function LocalRunDetails({ result }: Readonly<{ result: RegistryResult }>) {
  const reproducibilityFields = [
    [result.modelSource ? "Model revision (of weights source)" : "Model revision", result.modelRevision],
    ...(result.modelSource ? [["Weights source", result.modelSource]] : []),
    ["Runtime", runtimeLabel(result)],
    ["Runtime arguments", result.runtimeArguments.length ? result.runtimeArguments.join(" ") : "None recorded"],
    ["GuideLLM", result.runnerVersion],
    ["CPU / RAM", `${result.hardware.cpu} · ${formatMetric(result.hardware.ramGb, " GB")}`],
    ["Operating system", result.hardware.os],
    ["Driver version", result.hardware.driverVersion ?? "Not reported"],
    ["Configuration fingerprint", result.configurationFingerprint],
    ["Source commit", result.sourceCommit ?? "Not recorded"],
  ];

  return (
    <DetailShell
      badge={
        <Badge className="border-brand-400/30 bg-brand-400/10 text-brand-200" variant="outline">
          Registry evidence
        </Badge>
      }
    >
      <section className="border-b border-white/10 py-14">
        <Link className="font-mono text-xs text-brand-300 transition hover:text-brand-200 hover:underline" href="/#local-results">
          ← Back to results
        </Link>
        <p className="mt-8 font-mono text-xs uppercase tracking-[0.22em] text-brand-300">Registry run record</p>
        <h1 className="mt-3 max-w-4xl text-4xl font-semibold tracking-[-0.04em] sm:text-5xl">
          {result.model} on {result.hardware.display}{result.eligibility?.modality === "image-text-to-text" ? " · text-only workload" : ""}
        </h1>
        <p className="mt-5 max-w-3xl text-lg leading-8 text-slate-300">
          This record is included in this website build. Inspect its measurements, declared setup and evidence metadata below. Inclusion in a local preview alone does not establish community review.
        </p>
      </section>

      {result.engineBuildIssue && <p className="mt-5 rounded-lg border border-amber-300/40 p-4 text-sm text-amber-100">
        <strong>Engine build unclear.</strong> {result.engineBuildIssue} The original values are in the evidence below.
        Use this result for whole-system measurements only.
      </p>}
      <Link className="product-button mt-6" href={comparisonHref(result.id)}>Compare this setup ↗</Link>

      <section className="grid gap-4 py-10 sm:grid-cols-2 lg:grid-cols-6">
        {[
          ["Execution device", result.executionDevice.toUpperCase()],
          ["Profile", result.profile],
          ["Runtime", runtimeLabel(result)],
          ["Quantization", result.quantization ?? "Unspecified"],
          ["Transport", result.transport.kind === "windows-wsl-stdio-bridge" ? "Windows–WSL bridge" : "Direct"],
          ["Run started", formatStartedAt(result.startedAt)],
        ].map(([label, value]) => (
          <div className="rounded-xl border border-white/10 bg-white/[0.025] p-5" key={label}>
            <p className="font-mono text-xs uppercase tracking-[0.16em] text-slate-500">{label}</p>
            <p className="mt-3 text-sm font-medium text-slate-100">{value}</p>
          </div>
        ))}
      </section>

      <section className="grid gap-4 border-y border-white/10 py-10 lg:grid-cols-[0.9fr_1.1fr]">
        <div className="rounded-xl border border-brand-400/20 bg-brand-400/[0.035] p-6">
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-brand-300">Performance summary</p>
          <dl className="mt-6 space-y-4">
            {[
              ["Time to first token, p50", formatMetric(result.ttftP50, " ms")],
              ["Time to first token, p95", formatMetric(result.ttftP95, " ms")],
              ["Inter-token latency, p50", formatMetric(result.itlP50, " ms")],
              ["Inter-token latency, p95", formatMetric(result.itlP95, " ms")],
              ["Output tokens per second", formatMetric(result.outputTokensPerSecond)],
              ["Total tokens per second", formatMetric(result.totalTokensPerSecond)],
              ["Requests per second", formatMetric(result.requestsPerSecond)],
              ["Error rate", formatMetric(result.errorRatePercent, "%")],
            ].map(([label, value]) => (
              <div className="flex items-end justify-between gap-4 border-b border-white/10 pb-4 last:border-0 last:pb-0" key={label}>
                <dt className="text-sm text-slate-400">{label}</dt>
                <dd className="font-mono text-lg font-medium text-slate-100">{value}</dd>
              </div>
            ))}
          </dl>
        </div>

        <div className="rounded-xl border border-white/10 bg-white/[0.025] p-6">
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-slate-500">Reproducibility record</p>
          <dl className="mt-5 space-y-3 text-sm">
            {reproducibilityFields.map(([label, value]) => (
              <div className="grid gap-2 border-b border-white/10 pb-3 last:border-0 last:pb-0 sm:grid-cols-[9rem_1fr]" key={label}>
                <dt className="text-slate-400">{label}</dt>
                <dd className="break-all font-mono text-xs text-slate-200">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section className="border-b border-white/10 py-10" id="provenance">
        <p className="font-mono text-xs uppercase tracking-[0.18em] text-slate-500">What served this model</p>
        <h2 className="mt-2 text-2xl font-semibold tracking-tight">What this evidence says.</h2>
        <div className="mt-4 space-y-2">
          {summarize(result).qualifications.map((qualification) => (
            <p className="max-w-3xl text-sm leading-6 text-slate-400" key={qualification}>{qualification}</p>
          ))}
        </div>
        <div className="mt-6 grid gap-4 lg:grid-cols-2">
          {summarize(result).sections.map((section) => (
            <div className="rounded-xl border border-white/10 bg-white/[0.025] p-6" key={section.id}>
              <p className="font-mono text-xs uppercase tracking-[0.16em] text-slate-500">{section.title}</p>
              <dl className="mt-5 space-y-3 text-sm">
                {section.rows.map((row, index) => (
                  <div className="grid gap-1 border-b border-white/10 pb-3 last:border-0 last:pb-0 sm:grid-cols-[11rem_1fr]" key={`${section.id}-${row.label}-${index}`}>
                    <dt className="text-slate-400">{row.label}</dt>
                    <dd className="break-words">
                      <span className={row.recorded ? "font-mono text-xs text-slate-200" : "font-mono text-xs italic text-slate-500"}>{row.value}</span>
                      {row.source ? <span className="mt-1 block text-[0.7rem] leading-5 text-slate-500">{row.source}</span> : null}
                      {row.note ? <span className="mt-1 block text-[0.7rem] leading-5 text-slate-500">{row.note}</span> : null}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </section>

      <section className="py-12" id="evidence">
        <div className="flex flex-col gap-3 border-b border-white/10 pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-slate-500">Evidence bundle</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight">Files retained with this result.</h2>
          </div>
          <Badge className="border-white/15 bg-white/5 text-slate-300" variant="outline">{result.runKind} run · {result.submitter}</Badge>
        </div>
        <div className="mt-6 grid gap-3 md:grid-cols-2">
          <article className="rounded-xl border border-white/10 bg-white/[0.025] p-5">
            <p className="font-mono text-sm text-slate-100">result.json</p>
            <p className="mt-2 text-sm leading-6 text-slate-400">Normalized summary used to render this registry record.</p>
          </article>
          {result.artifacts.map((artifact) => (
            <article className="rounded-xl border border-white/10 bg-white/[0.025] p-5" key={artifact.path}>
              <p className="font-mono text-sm text-slate-100">{artifact.path}</p>
              <p className="mt-2 text-sm leading-6 text-slate-400">{artifact.label}</p>
              <p className="mt-3 break-all font-mono text-xs text-slate-500">{artifact.sha256}</p>
            </article>
          ))}
        </div>
      </section>
    </DetailShell>
  );
}

function DemoRunDetails({ result }: Readonly<{ result: DemoResult }>) {
  return (
    <DetailShell
      badge={
        <Badge className="border-brand-300/30 bg-brand-300/10 text-brand-200" variant="outline">
          Illustrative local data
        </Badge>
      }
    >
      <section className="border-b border-white/10 py-14">
        <Link className="font-mono text-xs text-brand-300 transition hover:text-brand-200 hover:underline" href="/compare">
          ← Compare setups
        </Link>
        <p className="mt-8 font-mono text-xs uppercase tracking-[0.22em] text-brand-300">Run record preview</p>
        <h1 className="mt-3 max-w-4xl text-4xl font-semibold tracking-[-0.04em] sm:text-5xl">
          {result.model} on {result.hardware}
        </h1>
        <p className="mt-5 max-w-3xl text-lg leading-8 text-slate-300">
          This is the shape of an OmoBench result page. Its metrics are demonstration values only; the reproducibility fields and raw evidence intentionally remain unfilled until a real run is executed.
        </p>
      </section>

      <section className="grid gap-4 py-10 sm:grid-cols-2 lg:grid-cols-4">
        {[
          ["Profile", result.profile],
          ["Framework", result.framework],
          ["Quantization", result.quantization],
          ["Hardware", result.hardware],
        ].map(([label, value]) => (
          <div className="rounded-xl border border-white/10 bg-white/[0.025] p-5" key={label}>
            <p className="font-mono text-xs uppercase tracking-[0.16em] text-slate-500">{label}</p>
            <p className="mt-3 text-sm font-medium text-slate-100">{value}</p>
          </div>
        ))}
      </section>

      <section className="grid gap-4 border-y border-white/10 py-10 lg:grid-cols-[1fr_1fr]">
        <div className="rounded-xl border border-brand-400/20 bg-brand-400/[0.035] p-6">
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-brand-300">Performance summary</p>
          <dl className="mt-6 space-y-4">
            <div className="flex items-end justify-between gap-4 border-b border-white/10 pb-4">
              <dt className="text-sm text-slate-400">Time to first token</dt>
              <dd className="font-mono text-2xl font-medium text-slate-100">{result.ttft}</dd>
            </div>
            <div className="flex items-end justify-between gap-4">
              <dt className="text-sm text-slate-400">Output tokens per second</dt>
              <dd className="font-mono text-2xl font-medium text-brand-300">{result.outputTokensPerSecond}</dd>
            </div>
          </dl>
        </div>

        <div className="rounded-xl border border-white/10 bg-white/[0.025] p-6">
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-slate-500">Reproducibility record</p>
          <p className="mt-3 text-sm leading-6 text-slate-400">A genuine result replaces every pending field below with detected, versioned values.</p>
          <dl className="mt-6 space-y-3 text-sm">
            {[
              ["Model revision", "Pending a real run"],
              ["Runtime version", "Pending a real run"],
              ["Runtime arguments", "Pending a real run"],
              ["GPU driver and memory", "Pending a real run"],
              ["GuideLLM version", "Pending a real run"],
              ["Configuration fingerprint", "Pending a real run"],
            ].map(([label, value]) => (
              <div className="flex items-center justify-between gap-6 border-b border-white/10 pb-3 last:border-0 last:pb-0" key={label}>
                <dt className="text-slate-400">{label}</dt>
                <dd className="font-mono text-xs text-slate-300">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section className="py-12">
        <div className="flex flex-col gap-3 border-b border-white/10 pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-slate-500">Evidence bundle</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight">What a real submission will retain.</h2>
          </div>
          <Badge className="border-white/15 bg-white/5 text-slate-300" variant="outline">Awaiting real run</Badge>
        </div>
        <div className="mt-6 grid gap-3 md:grid-cols-2">
          {expectedArtifacts.map(([name, description]) => (
            <article className="rounded-xl border border-white/10 bg-white/[0.025] p-5" key={name}>
              <p className="font-mono text-sm text-slate-100">{name}</p>
              <p className="mt-2 text-sm leading-6 text-slate-400">{description}</p>
            </article>
          ))}
        </div>
      </section>
    </DetailShell>
  );
}

function ResultNotFound() {
  return (
    <main className="min-h-screen bg-slate-950 px-6 py-12 text-slate-50 sm:px-10">
      <div className="mx-auto max-w-3xl rounded-2xl border border-white/10 bg-white/[0.025] p-8">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-brand-200">Result not found</p>
        <h1 className="mt-3 text-3xl font-semibold">There is no local record with this ID.</h1>
        <p className="mt-3 max-w-xl leading-7 text-slate-400">Return to the comparison page and choose an available packaged result or an illustrative row.</p>
        <Link className="mt-6 inline-flex rounded-md bg-brand-400 px-4 py-2.5 text-sm font-medium text-slate-950 transition hover:bg-brand-300" href="/">
          Back to OmoBench
        </Link>
      </div>
    </main>
  );
}

export async function generateMetadata({ params }: RunDetailsProps): Promise<Metadata> {
  const { runId } = await params;
  const path = `/runs/${encodeURIComponent(runId)}`;
  const result = getRegistryResult(runId);
  if (result) {
    const title = `${result.model} on ${result.hardware.display} · OmoBench`;
    const description = `Published OmoBench result ${result.id}: ${result.profile} workload, with its measurements, configuration and evidence.`;
    return { title, description, alternates: { canonical: path }, openGraph: { url: path, title, description } };
  }
  // Illustrative examples are labelled as such on the page and are not
  // published results, so search engines are asked not to index them.
  const title = "Example run · OmoBench";
  return { title, alternates: { canonical: path }, openGraph: { url: path, title }, robots: { index: false } };
}

export default async function RunDetails({ params }: RunDetailsProps) {
  const { runId } = await params;
  const localResult = getRegistryResult(runId);

  if (localResult) {
    return <LocalRunDetails result={localResult} />;
  }

  const demoResult = demoResults.find((candidate) => candidate.id === runId);
  if (demoResult) {
    return <DemoRunDetails result={demoResult} />;
  }

  return <ResultNotFound />;
}
