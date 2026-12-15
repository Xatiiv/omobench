"""Packaging a run whose server and runner were not the same environment.

The case this exists for: a model served by LM Studio on Windows, measured by a
GuideLLM runner inside WSL2, over the explicit loopback bridge. That run used
to be unpublishable -- not because anything was wrong with it, but because
schema 1.0 has one hardware host and no way to say which of the two it is.

Everything here uses synthetic evidence. Nothing runs a model.
"""
from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path

import provenance_fixtures as fixtures
from omobench import model_identity, serving_metadata
from omobench.cli import package_local_run, repackage_local_run, sha256_file
from test_cli import base_package_args, copy_repo_tree_for_registry_validation


class PackagingFixture(unittest.TestCase):
    """A temporary checkout with the real schema, catalog, profiles and validator."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        copy_repo_tree_for_registry_validation(self.root)
        previous = Path.cwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, previous)

    def declaration(self, document: dict) -> str:
        return fixtures.write_declaration(self.root / "provenance.json", document)

    def package(self, run: Path, **overrides) -> tuple[int, dict | None]:
        defaults = dict(framework="lmstudio", framework_version="b10621",
                        quantization="Q4_K_M", runtime_arg=[])
        defaults.update(overrides)
        code = package_local_run(base_package_args(run, **defaults))
        path = run / "result.json"
        return code, json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None

    def validate(self, run: Path) -> list[str]:
        from omobench.ui_submission import validate_bundle
        return validate_bundle(self.root, run)


class BridgedPackagingTests(PackagingFixture):
    def test_a_bridged_run_packages_with_a_complete_declaration(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, result = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()))
        self.assertEqual(code, 0)
        self.assertEqual(result["schema_version"], "1.1")
        self.assertEqual(result["environment"]["relationship"], "windows-host-wsl-runner")
        self.assertEqual(result["environment"]["transport"]["kind"], "windows-wsl-stdio-bridge")
        self.assertEqual(result["environment"]["transport"]["overhead"], "included-not-measured")
        self.assertEqual(self.validate(run), [])

    def test_the_serving_host_is_not_the_wsl_runner(self) -> None:
        """The bug this whole schema exists to prevent."""
        run = fixtures.bridged_run(self.root)
        _, result = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()))
        self.assertEqual(result["hardware"]["os"], "Windows 11 Pro 10.0.26200")
        self.assertEqual(result["hardware"]["cpu"], "AMD Ryzen 7 9800X3D")
        self.assertIn("WSL2", result["environment"]["runner"]["os"])
        self.assertEqual(result["environment"]["runner"]["kind"], "wsl2")
        self.assertNotEqual(result["hardware"]["cpu"], result["environment"]["runner"]["cpu"])

    def test_declared_serving_hardware_is_never_recorded_as_detected(self) -> None:
        run = fixtures.bridged_run(self.root)
        _, result = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()))
        host = result["environment"]["serving"]["host"]
        for field in ("os", "cpu", "ram_gb"):
            self.assertEqual(host[field]["provenance"], "contributor-declared")
        self.assertEqual(result["hardware"]["detection"]["hardware"], "user-confirmed")

    def test_a_bridged_run_without_a_declaration_is_refused_with_the_remedy(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, result = self.package(run)
        self.assertEqual(code, 2)
        self.assertIsNone(result)

    def test_the_refusal_names_what_is_needed_rather_than_calling_it_local_only(self) -> None:
        run = fixtures.bridged_run(self.root)
        import io
        from contextlib import redirect_stderr
        stderr = io.StringIO()
        with redirect_stderr(stderr):
            self.package(run)
        message = stderr.getvalue()
        self.assertIn("--provenance", message)
        self.assertIn("serving machine", message)
        self.assertNotIn("local-only", message)

    def test_a_direct_run_cannot_be_declared_as_a_bridged_one(self) -> None:
        run = fixtures.single_host_run(self.root)
        code, _ = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()),
            framework="vllm", framework_version="0.11.0")
        self.assertEqual(code, 2)

    def test_a_bridged_run_cannot_be_declared_as_a_single_host(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(
            run, provenance=self.declaration(fixtures.single_host_declaration()))
        self.assertEqual(code, 2)

    def test_machine_overrides_are_refused_when_the_serving_host_is_declared(self) -> None:
        """Two places to put the serving CPU is one place too many."""
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()),
            cpu="Something Else")
        self.assertEqual(code, 2)


class UnchangedBehaviourTests(PackagingFixture):
    def test_a_direct_run_without_a_declaration_still_packages_as_1_0(self) -> None:
        run = fixtures.single_host_run(self.root)
        code, result = self.package(run, framework="vllm", framework_version="0.11.0")
        self.assertEqual(code, 0)
        self.assertEqual(result["schema_version"], "1.0")
        self.assertNotIn("environment", result)
        self.assertNotIn("served_model_id", result["model"])
        self.assertEqual(self.validate(run), [])

    def test_the_1_0_fingerprint_is_byte_for_byte_what_it_always_was(self) -> None:
        """Adding 1.1 must not move an existing configuration's fingerprint."""
        run = fixtures.single_host_run(self.root)
        _, result = self.package(run, framework="vllm", framework_version="0.11.0")
        from omobench.cli import sha256_json
        expected = sha256_json({
            "model": {"id": "Qwen/Qwen3-4B", "revision": "abc123", "quantization": "Q4_K_M"},
            "runtime": {"framework": "vllm", "version": "0.11.0", "arguments": [],
                        "endpoint_type": "openai-compatible"},
            "hardware": {k: result["hardware"][k]
                         for k in ("os", "cpu", "ram_gb", "gpus", "driver_version")},
            "benchmark": {"profile_id": result["benchmark"]["profile_id"],
                          "profile_sha256": result["benchmark"]["profile_sha256"]},
        })
        self.assertEqual(result["configuration_fingerprint"], expected)

    def test_a_declaration_changes_nothing_about_the_saved_evidence(self) -> None:
        run = fixtures.bridged_run(self.root)
        before = {name: sha256_file(run / name) for name in
                  ("guidellm-benchmarks.json.gz", "guidellm.stdout.log",
                   "environment.json", "reproduce.md")}
        self.package(run, provenance=self.declaration(fixtures.bridged_declaration()))
        after = {name: sha256_file(run / name) for name in before}
        self.assertEqual(before, after)

    def test_the_single_host_route_records_its_own_snapshot_as_detected(self) -> None:
        """One machine's run-time snapshot really is a reading of the server."""
        run = fixtures.single_host_run(self.root)
        _, result = self.package(
            run, provenance=self.declaration(fixtures.single_host_declaration()),
            framework="vllm", framework_version="0.11.0")
        host = result["environment"]["serving"]["host"]
        self.assertEqual(host["cpu"]["provenance"], "detected")
        self.assertEqual(result["environment"]["transport"]["kind"], "direct")
        self.assertEqual(result["environment"]["transport"]["overhead"], "none-direct")
        self.assertEqual(self.validate(run), [])


class HardwareShapeTests(PackagingFixture):
    def package_serving(self, serving: dict, **overrides):
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration()
        declaration["serving"].update(serving)
        return run, self.package(
            run, provenance=self.declaration(declaration), **overrides)

    def test_a_cpu_only_serving_host_records_no_inference_accelerator(self) -> None:
        run, (code, result) = self.package_serving(
            {"accelerators": [], "placement": {"mode": "cpu-only"}},
            execution_device="cpu")
        self.assertEqual(code, 0)
        self.assertEqual(result["hardware"]["gpus"], [])
        self.assertEqual(result["environment"]["serving"]["placement"]["mode"], "cpu-only")
        self.assertEqual(self.validate(run), [])

    def test_an_idle_gpu_on_a_cpu_run_is_recorded_as_present_not_used(self) -> None:
        run, (code, result) = self.package_serving(
            {"accelerators": [{"vendor": "amd", "model": "AMD Radeon RX 9070",
                               "memory_gb": 16.0, "count": 1, "role": "present-not-used"}],
             "placement": {"mode": "cpu-only"}},
            execution_device="cpu")
        self.assertEqual(code, 0)
        self.assertEqual(result["hardware"]["gpus"], [])
        self.assertEqual(result["environment"]["serving"]["accelerators"][0]["role"],
                         "present-not-used")
        self.assertEqual(self.validate(run), [])

    def test_a_detected_device_on_a_cpu_run_is_recorded_as_not_having_served(self) -> None:
        """The CPU declaration resolves it; leaving it unknown would not."""
        run = fixtures.single_host_run(self.root)
        declaration = fixtures.single_host_declaration()
        declaration["serving"].pop("accelerators")
        declaration["serving"]["placement"] = {"mode": "cpu-only"}
        code, result = self.package(
            run, provenance=self.declaration(declaration),
            framework="vllm", framework_version="0.11.0", execution_device="cpu")
        self.assertEqual(code, 0)
        self.assertEqual(result["hardware"]["gpus"], [])
        device = result["environment"]["serving"]["accelerators"][0]
        self.assertEqual(device["role"], "present-not-used")
        self.assertEqual(device["provenance"], "detected")
        self.assertEqual(self.validate(run), [])

    def test_a_gpu_run_leaves_an_unclaimed_device_unresolved(self) -> None:
        """Nothing in a GPU declaration says which of several did the work."""
        run = fixtures.single_host_run(self.root)
        declaration = fixtures.single_host_declaration()
        declaration["serving"]["accelerators"] = [
            {"vendor": "nvidia", "model": "NVIDIA GeForce RTX 4090", "memory_gb": 24.0,
             "count": 1, "role": "inference"},
            {"vendor": "intel", "model": "Intel Arc A770", "memory_gb": 16.0, "count": 1},
        ]
        code, result = self.package(run, provenance=self.declaration(declaration),
                                    framework="vllm", framework_version="0.11.0")
        self.assertEqual(code, 0)
        roles = [device["role"] for device in result["environment"]["serving"]["accelerators"]]
        self.assertIn("unknown", roles)

    def test_a_cpu_run_cannot_claim_a_gpu_performed_inference(self) -> None:
        _, (code, _) = self.package_serving({"placement": {"mode": "cpu-only"}},
                                            execution_device="cpu")
        self.assertEqual(code, 2)

    def test_multiple_identical_gpus_collapse_into_one_counted_entry(self) -> None:
        run, (code, result) = self.package_serving(
            {"accelerators": [
                {"vendor": "nvidia", "model": "NVIDIA RTX 4090", "memory_gb": 24.0,
                 "count": 2, "role": "inference"}],
             "placement": {"mode": "gpu-only"}})
        self.assertEqual(code, 0)
        self.assertEqual(result["hardware"]["gpus"],
                         [{"vendor": "nvidia", "model": "NVIDIA RTX 4090",
                           "memory_gb": 24.0, "count": 2}])
        self.assertEqual(self.validate(run), [])

    def test_different_gpus_stay_separate_entries(self) -> None:
        run, (code, result) = self.package_serving(
            {"accelerators": [
                {"vendor": "nvidia", "model": "NVIDIA RTX 4090", "memory_gb": 24.0,
                 "count": 1, "role": "inference"},
                {"vendor": "nvidia", "model": "NVIDIA RTX 3090", "memory_gb": 24.0,
                 "count": 1, "role": "inference"}],
             "placement": {"mode": "gpu-only"}})
        self.assertEqual(code, 0)
        self.assertEqual([gpu["model"] for gpu in result["hardware"]["gpus"]],
                         ["NVIDIA RTX 3090", "NVIDIA RTX 4090"])
        self.assertEqual(self.validate(run), [])

    def test_mixed_cpu_gpu_offload_records_how_the_weights_were_split(self) -> None:
        run, (code, result) = self.package_serving(
            {"placement": {"mode": "cpu-gpu-offload", "detail": "32 of 49 layers on GPU"}})
        self.assertEqual(code, 0)
        placement = result["environment"]["serving"]["placement"]
        self.assertEqual(placement["mode"], "cpu-gpu-offload")
        self.assertEqual(placement["detail"], "32 of 49 layers on GPU")
        self.assertEqual(self.validate(run), [])

    def test_mixed_offload_without_its_split_is_refused(self) -> None:
        _, (code, _) = self.package_serving({"placement": {"mode": "cpu-gpu-offload"}})
        self.assertEqual(code, 2)

    def test_an_accelerator_with_unknown_memory_is_refused_rather_than_guessed(self) -> None:
        _, (code, _) = self.package_serving(
            {"accelerators": [{"vendor": "amd", "model": "AMD Radeon RX 9070",
                               "memory_gb": None, "count": 1, "role": "inference"}]})
        self.assertEqual(code, 2)

    def test_an_unknown_serving_cpu_is_refused_rather_than_borrowed_from_wsl(self) -> None:
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration()
        declaration["serving"]["host"].pop("cpu")
        code, _ = self.package(run, provenance=self.declaration(declaration))
        self.assertEqual(code, 2)


class ApplicationAndEngineTests(PackagingFixture):
    def test_the_lm_studio_release_and_the_llama_cpp_build_are_both_kept(self) -> None:
        run = fixtures.bridged_run(self.root)
        _, result = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()))
        runtime = result["environment"]["serving"]["runtime"]
        self.assertEqual(runtime["application"], {"name": "LM Studio", "version": "0.3.31",
                                                  "provenance": "contributor-declared"})
        self.assertEqual(runtime["engine"]["version"], "b10621")
        self.assertEqual(result["runtime"]["version"], "b10621")
        self.assertNotEqual(runtime["application"]["version"], runtime["engine"]["version"])

    def test_an_application_version_recorded_as_the_runtime_version_is_rejected(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()),
            framework_version="0.3.31")
        self.assertEqual(code, 2)
        self.assertFalse((run / "result.json").exists())

    def test_application_label_in_both_build_fields_fails_before_writing(self) -> None:
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration()
        for build in ("LM Studio 0.4.28 (build 2)", "lmstudio v0.4.28", "0.3.31"):
            with self.subTest(build=build):
                declaration["serving"]["runtime"]["engine"]["version"] = build
                code, result = self.package(run, provenance=self.declaration(declaration),
                                            framework_version=build)
                self.assertEqual(code, 2)
                self.assertIsNone(result)

    def test_serving_settings_that_change_the_measurement_are_recorded(self) -> None:
        run = fixtures.bridged_run(self.root)
        _, result = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()))
        settings = {entry["name"]: entry["value"]
                    for entry in result["environment"]["serving"]["runtime"]["settings"]}
        self.assertEqual(settings, {"context_length": "8192", "gpu_layers": "49"})


class WeightIdentityPackagingTests(PackagingFixture):
    def test_a_quantization_repository_is_recorded_beside_the_canonical_model(self) -> None:
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration(weights={
            "kind": "repository",
            "repository": "https://huggingface.co/unsloth/Qwen3-4B-GGUF",
            "repository_revision": "a" * 40})
        code, result = self.package(run, provenance=self.declaration(declaration),
                                    model_revision="a" * 40)
        self.assertEqual(code, 0)
        self.assertEqual(result["model"]["id"], "Qwen/Qwen3-4B")
        self.assertEqual(result["model"]["weights"]["repository"],
                         "https://huggingface.co/unsloth/Qwen3-4B-GGUF")
        self.assertEqual(result["model"]["weights"]["identity"], "repository-revision")
        self.assertEqual(self.validate(run), [])

    def test_local_weights_are_identified_by_hashing_their_actual_bytes(self) -> None:
        folder = self.root / "weights"
        folder.mkdir()
        (folder / "model.gguf").write_bytes(b"synthetic weight bytes")
        manifest = model_identity.weight_manifest([folder / "model.gguf"], root=folder)
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration(weights={
            "kind": "local-files", "manifest": manifest})
        code, result = self.package(
            run, provenance=self.declaration(declaration),
            model_revision=model_identity.manifest_revision(manifest))
        self.assertEqual(code, 0)
        self.assertEqual(result["model"]["weights"]["identity"], "content-hash")
        self.assertEqual(result["model"]["weights"]["content"]["files"][0]["name"], "model.gguf")
        self.assertEqual(self.validate(run), [])

    def test_a_sharded_weight_set_is_one_identity_over_every_shard(self) -> None:
        folder = self.root / "weights"
        folder.mkdir()
        shards = []
        for index in range(1, 4):
            shard = folder / f"model-0000{index}-of-00003.safetensors"
            shard.write_bytes(f"shard {index}".encode())
            shards.append(shard)
        manifest = model_identity.weight_manifest(shards, root=folder)
        run = fixtures.bridged_run(self.root)
        code, result = self.package(
            run,
            provenance=self.declaration(fixtures.bridged_declaration(
                weights={"kind": "local-files", "manifest": manifest})),
            model_revision=model_identity.manifest_revision(manifest))
        self.assertEqual(code, 0)
        self.assertEqual(len(result["model"]["weights"]["content"]["files"]), 3)
        self.assertEqual(self.validate(run), [])

    def test_a_revision_that_does_not_match_the_manifest_is_refused(self) -> None:
        folder = self.root / "weights"
        folder.mkdir()
        (folder / "model.gguf").write_bytes(b"synthetic weight bytes")
        manifest = model_identity.weight_manifest([folder / "model.gguf"], root=folder)
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(
            run,
            provenance=self.declaration(fixtures.bridged_declaration(
                weights={"kind": "local-files", "manifest": manifest})),
            model_revision="sha256-manifest:" + "0" * 64)
        self.assertEqual(code, 2)

    def test_a_file_checksum_offered_as_a_repository_commit_is_refused(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(run, provenance=self.declaration(
            fixtures.bridged_declaration(weights={
                "kind": "repository",
                "repository": "https://huggingface.co/unsloth/Qwen3-4B-GGUF",
                "repository_revision": "sha256-manifest:" + "0" * 64})))
        self.assertEqual(code, 2)

    def test_a_weights_revision_disagreeing_with_the_model_revision_is_refused(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(run, provenance=self.declaration(
            fixtures.bridged_declaration(weights={
                "kind": "repository",
                "repository": "https://huggingface.co/unsloth/Qwen3-4B-GGUF",
                "repository_revision": "b" * 40})), model_revision="a" * 40)
        self.assertEqual(code, 2)


class TokenizerRecordTests(PackagingFixture):
    def test_the_tokenizer_that_counted_the_tokens_is_recorded(self) -> None:
        run = fixtures.bridged_run(self.root)
        _, result = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()))
        tokenizer = result["model"]["tokenizer"]
        self.assertEqual(tokenizer["source"], "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B")
        self.assertEqual(tokenizer["loaded"], "loaded-before-run")
        self.assertEqual(tokenizer["identity"]["vocabulary_size"], 152064)

    def test_a_successful_load_is_never_recorded_as_a_match(self) -> None:
        run = fixtures.bridged_run(self.root)
        _, result = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()))
        self.assertEqual(result["model"]["tokenizer"]["matches_served_weights"],
                         "not-verifiable-here")

    def test_no_override_records_the_served_identifier_as_a_default(self) -> None:
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration()
        declaration.pop("tokenizer")
        _, result = self.package(run, provenance=self.declaration(declaration))
        tokenizer = result["model"]["tokenizer"]
        self.assertEqual(tokenizer["kind"], "served-model-default")
        self.assertEqual(tokenizer["source"], "deepseek-r1-distill-qwen-14b")
        self.assertEqual(tokenizer["loaded"], "not-checked")


class ModelProposalPackagingTests(PackagingFixture):
    PROPOSAL = {
        "family": "DeepSeek",
        "parameter_class": "14B",
        "source": "https://huggingface.co/deepseek-ai/DeepSeek-R1-Distill-Qwen-99B",
        "licence": "MIT",
        "weights_publicly_downloadable": True,
        "rationale": "Measured on an AMD desktop; no catalog entry exists yet.",
        "initial_runtimes": ["lmstudio"],
    }

    def test_an_uncatalogued_model_can_be_proposed_with_its_result(self) -> None:
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration(
            catalog_status="proposed", proposal=self.PROPOSAL)
        code, result = self.package(run, provenance=self.declaration(declaration),
                                    model="deepseek-ai/DeepSeek-R1-Distill-Qwen-99B")
        self.assertEqual(code, 0)
        self.assertEqual(result["model"]["catalog_status"], "proposed")
        proposal = json.loads((run / "model-proposal.json").read_text(encoding="utf-8"))
        self.assertEqual(proposal["status"], "proposed")
        self.assertEqual(proposal["proposed_id"], "deepseek-ai/DeepSeek-R1-Distill-Qwen-99B")
        self.assertEqual(proposal["for_run_id"], result["run_id"])
        self.assertEqual(proposal["proposed_by"], result["submission"]["submitter"])

    def test_an_uncatalogued_model_without_a_proposal_is_refused(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(
            run, provenance=self.declaration(fixtures.bridged_declaration()),
            model="deepseek-ai/DeepSeek-R1-Distill-Qwen-99B")
        self.assertEqual(code, 2)

    def test_a_proposal_for_an_already_catalogued_model_is_refused(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(run, provenance=self.declaration(
            fixtures.bridged_declaration(catalog_status="proposed", proposal=self.PROPOSAL)))
        self.assertEqual(code, 2)

    def test_a_proposal_cannot_be_made_for_weights_that_are_not_public(self) -> None:
        run = fixtures.bridged_run(self.root)
        proposal = {**self.PROPOSAL, "weights_publicly_downloadable": False}
        code, _ = self.package(run, provenance=self.declaration(
            fixtures.bridged_declaration(catalog_status="proposed", proposal=proposal)),
            model="deepseek-ai/DeepSeek-R1-Distill-Qwen-99B")
        self.assertEqual(code, 2)

    def test_a_proposal_is_removed_when_a_repackage_no_longer_makes_one(self) -> None:
        run = fixtures.bridged_run(self.root)
        self.package(run, provenance=self.declaration(fixtures.bridged_declaration(
            catalog_status="proposed", proposal=self.PROPOSAL)),
            model="deepseek-ai/DeepSeek-R1-Distill-Qwen-99B")
        self.assertTrue((run / "model-proposal.json").is_file())
        self.package(run, provenance=self.declaration(fixtures.bridged_declaration()),
                     force=True)
        self.assertFalse((run / "model-proposal.json").exists())


class UncataloguedModelTests(PackagingFixture):
    """A model nobody curated, packaged on the strength of its own facts.

    The curated list stopped being the set of models allowed to exist. What
    replaces membership is the set of requirements membership used to stand
    for, stated in the bundle so a reviewer checks the same things either
    way. See docs/model-eligibility.md.
    """

    ELIGIBILITY = {
        "licence": "apache-2.0",
        "licence_url": "https://huggingface.co/someone/Model-7B/blob/main/LICENSE",
        "weights_publicly_downloadable": True,
        "modality": "text-generation",
        "publisher": "someone",
        "family": "Model",
        "parameter_class": "7B",
    }

    def package_custom(self, **declaration):
        # The shared fixture declares a catalogued model; a custom one has to
        # say what it actually is.
        declaration.setdefault("catalog_status", "uncatalogued")
        run = fixtures.single_host_run(self.root)
        document = fixtures.single_host_declaration(**declaration)
        return self.package(
            run, model="someone/Model-7B", framework="vllm", framework_version="0.11.0",
            execution_device="gpu", provenance=self.declaration(document))

    def test_an_uncatalogued_model_packages_as_schema_1_2(self) -> None:
        code, result = self.package_custom(eligibility=dict(self.ELIGIBILITY))
        self.assertEqual(code, 0)
        self.assertEqual(result["schema_version"], "1.2")
        self.assertEqual(result["model"]["catalog_status"], "uncatalogued")
        self.assertEqual(result["model"]["eligibility"]["licence"], "apache-2.0")
        self.assertTrue(result["model"]["eligibility"]["weights_publicly_downloadable"])

    def test_no_proposal_is_needed(self) -> None:
        """The whole point: a proposal is a route, not a toll."""
        code, _ = self.package_custom(eligibility=dict(self.ELIGIBILITY))
        self.assertEqual(code, 0)
        self.assertFalse((self.root / ".omobench-runs" / "run-fixture-1234"
                          / "model-proposal.json").exists())

    def test_a_catalogued_model_still_packages_as_1_1(self) -> None:
        """Nothing already published changes meaning, or version."""
        run = fixtures.single_host_run(self.root)
        code, result = self.package(
            run, framework="vllm", framework_version="0.11.0", execution_device="gpu",
            provenance=self.declaration(fixtures.single_host_declaration()))
        self.assertEqual(code, 0)
        self.assertEqual(result["schema_version"], "1.1")
        self.assertNotIn("eligibility", result["model"])

    def test_saying_nothing_at_all_explains_what_is_needed(self) -> None:
        errors = io.StringIO()
        with redirect_stderr(errors):
            code, _ = self.package_custom()
        self.assertEqual(code, 2)
        self.assertIn("not on the curated list, which is fine", errors.getvalue())
        self.assertIn("whether anybody can download the weights", errors.getvalue())

    def test_weights_nobody_else_can_get_are_refused_at_packaging(self) -> None:
        eligibility = dict(self.ELIGIBILITY, weights_publicly_downloadable=False)
        errors = io.StringIO()
        with redirect_stderr(errors):
            code, _ = self.package_custom(eligibility=eligibility)
        self.assertEqual(code, 2)
        self.assertIn("benchmarked here but not published", errors.getvalue())

    def test_another_modality_is_refused_at_packaging(self) -> None:
        eligibility = dict(self.ELIGIBILITY, modality="image-classification")
        errors = io.StringIO()
        with redirect_stderr(errors):
            code, _ = self.package_custom(eligibility=eligibility)
        self.assertEqual(code, 2)
        self.assertIn("measure text generation", errors.getvalue())

    def test_a_licence_nobody_can_read_is_refused(self) -> None:
        eligibility = dict(self.ELIGIBILITY, licence_url="see the repository")
        errors = io.StringIO()
        with redirect_stderr(errors):
            code, _ = self.package_custom(eligibility=eligibility)
        self.assertEqual(code, 2)
        self.assertIn("nobody can open is not one anybody can check", errors.getvalue())

    def test_a_fine_tune_keeps_its_own_identity(self) -> None:
        """A fine-tune is not its base, and must not be filed under it."""
        eligibility = dict(self.ELIGIBILITY, base_model="Qwen/Qwen3-4B")
        code, result = self.package_custom(eligibility=eligibility)
        self.assertEqual(code, 0)
        self.assertEqual(result["model"]["id"], "someone/Model-7B")
        self.assertEqual(result["model"]["eligibility"]["base_model"], "Qwen/Qwen3-4B")

    def test_a_fine_tune_may_not_name_itself_as_its_base(self) -> None:
        eligibility = dict(self.ELIGIBILITY, base_model="someone/Model-7B")
        errors = io.StringIO()
        with redirect_stderr(errors):
            code, _ = self.package_custom(eligibility=eligibility)
        self.assertEqual(code, 2)
        self.assertIn("A fine-tune's base is a different model", errors.getvalue())

    def test_a_curated_model_cannot_be_passed_off_as_custom(self) -> None:
        run = fixtures.single_host_run(self.root)
        document = fixtures.single_host_declaration(
            catalog_status="uncatalogued", eligibility=dict(self.ELIGIBILITY))
        errors = io.StringIO()
        with redirect_stderr(errors):
            code, _ = self.package(
                run, framework="vllm", framework_version="0.11.0", execution_device="gpu",
                provenance=self.declaration(document))
        self.assertEqual(code, 2)
        self.assertIn("already on the curated list", errors.getvalue())


class InterruptedRunTests(PackagingFixture):
    """A run the machine slept through, and what is still possible with it."""

    def suspended_bundle(self) -> Path:
        run = fixtures.single_host_run(self.root)
        code, result = self.package(
            run, framework="vllm", framework_version="0.11.0", execution_device="gpu",
            provenance=self.declaration(fixtures.single_host_declaration()))
        self.assertEqual(code, 0)
        self.assertEqual(result["schema_version"], "1.1")
        result["execution"] = {
            "contract": "bounded-execution-v1",
            "limits": {"inactivity_timeout_seconds": 300.0, "request_deadline_seconds": 900.0,
                       "measurement_ceiling_seconds": 900.0, "shutdown_grace_seconds": 60.0},
            "supervisor": {"fired": False, "reason": None, "escalated": False,
                           "at_seconds": None, "detail": ""},
            "interruption": {"state": "suspended", "observed_seconds": 4296.0,
                             "longest_seconds": 4296.0,
                             "events": [{"kind": "suspended", "seconds": 4296.0,
                                         "started_at": "2026-11-06T03:47:26+00:00",
                                         "ended_at": "2026-11-06T04:59:26+00:00"}]},
            "sleep_prevention": {"requested": True, "held": False,
                                 "mechanism": "windows-power-request-v1", "request": None,
                                 "detail": "Windows refused the request (error 5)."},
        }
        (run / "result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        return run

    def test_an_uninterrupted_run_records_that_it_was_not(self) -> None:
        run = fixtures.single_host_run(self.root)
        code, result = self.package(
            run, framework="vllm", framework_version="0.11.0", execution_device="gpu",
            provenance=self.declaration(fixtures.single_host_declaration()))
        self.assertEqual(code, 0)
        # The fixture's environment.json carries no execution record, so none
        # is invented: "nobody looked" is not "nothing happened".
        self.assertNotIn("execution", result)
        self.assertEqual(self.validate(run), [])

    def test_a_suspended_run_is_refused_for_its_own_reason(self) -> None:
        """Not an acceptance failure, and not said as one."""
        errors = self.validate(self.suspended_bundle())
        interruption = [error for error in errors if "interruption:" in error]
        self.assertTrue(interruption, errors)
        self.assertIn("suspended for 4296.0 seconds", interruption[0])
        self.assertIn("not a measurement of the model", interruption[0])
        self.assertIn("stays available for diagnosis", interruption[0])
        self.assertEqual([error for error in errors if "acceptance:" in error], [])

    def test_it_stays_inspectable_and_downloadable(self) -> None:
        """Acceptance criteria block publication, not looking at your own run."""
        from omobench.ui_submission import bundle_archive, prepare_submission

        run = self.suspended_bundle()
        preview = prepare_submission(self.root, run)
        self.assertFalse(preview["can_submit"])
        self.assertEqual(len(preview["files"]), 5)
        self.assertIn("suspended", preview["message"])
        self.assertGreater(len(bundle_archive(self.root, run)), 0)

    def test_submission_itself_stays_shut(self) -> None:
        from omobench.ui_submission import UIError, bundle_snapshot

        run = self.suspended_bundle()
        with self.assertRaises(UIError):
            bundle_snapshot(self.root, run)  # strict: no allow_unacceptable

    def test_a_repackage_takes_the_record_from_the_evidence_not_the_result(self) -> None:
        """Which is what stops one being carried where it was never earned.

        The record describes what happened while the benchmark ran, so it
        lives in the run's own evidence. A derived bundle reads it from
        there. Editing a result.json to claim one -- which is exactly what
        this fixture did -- gets you nowhere, because repackaging never reads
        the old result for it.
        """
        run = self.suspended_bundle()
        destination = self.root / ".omobench-runs" / "run-fixture-1234-rebuilt"
        code = repackage_local_run(argparse.Namespace(
            run_dir=str(run),
            provenance=self.declaration(fixtures.single_host_declaration(
                result={"model": "Qwen/Qwen3-4B", "model_revision": "abc123",
                        "quantization": "Q4_K_M", "framework": "vllm",
                        "framework_version": "0.11.0", "execution_device": "gpu",
                        "submitter": "local-tester", "profile": "chat-small-v1",
                        "runtime_args": []})),
            output_dir=str(destination), submitter=None, force=True))
        self.assertEqual(code, 0)
        rebuilt = json.loads((destination / "result.json").read_text(encoding="utf-8"))
        # The evidence was copied byte for byte, and the evidence is where the
        # record lives -- so a derived bundle cannot quietly lose it.
        self.assertNotIn("execution", rebuilt)


class RepackagingTests(PackagingFixture):
    def repackage(self, run: Path, declaration: dict, **overrides) -> tuple[int, Path]:
        destination = self.root / ".omobench-runs" / "run-fixture-1234-repackaged"
        arguments = dict(run_dir=str(run), provenance=self.declaration(declaration),
                         output_dir=str(destination), submitter=None, force=False)
        arguments.update(overrides)
        return repackage_local_run(argparse.Namespace(**arguments)), destination

    @staticmethod
    def result_section(**overrides) -> dict:
        section = {"model": "Qwen/Qwen3-4B", "model_revision": "abc123",
                   "quantization": "Q4_K_M", "framework": "lmstudio",
                   "framework_version": "b10621", "execution_device": "gpu",
                   "submitter": "local-tester", "profile": "chat-small-v1",
                   "runtime_args": []}
        section.update(overrides)
        return section

    def test_a_finished_bridged_run_is_repackaged_without_rerunning_it(self) -> None:
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration(result=self.result_section())
        code, destination = self.repackage(run, declaration)
        self.assertEqual(code, 0)
        result = json.loads((destination / "result.json").read_text(encoding="utf-8"))
        self.assertEqual(result["schema_version"], "1.1")
        self.assertEqual(result["hardware"]["cpu"], "AMD Ryzen 7 9800X3D")
        self.assertEqual(self.validate(destination), [])

    def test_evidence_that_still_names_the_contributor_is_refused(self) -> None:
        """Repackaging copies bytes and records their hashes, so it cannot
        quietly rewrite them: it says what is there and points at the step
        whose output can be checked."""
        run = fixtures.bridged_run(self.root)
        log = run / "guidellm.stdout.log"
        log.write_text(log.read_text(encoding="utf-8")
                       + "\nwrote /home/someone/private/out.json\n", encoding="utf-8")
        import io
        from contextlib import redirect_stderr

        errors = io.StringIO()
        with redirect_stderr(errors):
            code, destination = self.repackage(
                run, fixtures.bridged_declaration(result=self.result_section()))
        self.assertEqual(code, 2)
        self.assertIn("a home directory", errors.getvalue())
        self.assertIn("omobench redact", errors.getvalue())
        self.assertFalse(destination.exists())

    def test_the_original_evidence_is_left_exactly_as_it_was(self) -> None:
        run = fixtures.bridged_run(self.root)
        before = {path.name: sha256_file(path) for path in sorted(run.iterdir())}
        self.repackage(run, fixtures.bridged_declaration(result=self.result_section()))
        after = {path.name: sha256_file(path) for path in sorted(run.iterdir())}
        self.assertEqual(before, after)

    def test_the_derived_bundle_carries_the_same_measurements(self) -> None:
        run = fixtures.bridged_run(self.root)
        _, destination = self.repackage(
            run, fixtures.bridged_declaration(result=self.result_section()))
        for name in ("guidellm-benchmarks.json.gz", "guidellm.stdout.log",
                     "environment.json", "reproduce.md"):
            self.assertEqual(sha256_file(run / name), sha256_file(destination / name), name)

    def test_the_derived_result_links_back_to_the_evidence_it_came_from(self) -> None:
        run = fixtures.bridged_run(self.root)
        _, destination = self.repackage(
            run, fixtures.bridged_declaration(result=self.result_section()))
        packaging = json.loads(
            (destination / "result.json").read_text(encoding="utf-8"))["submission"]["packaging"]
        self.assertIs(packaging["metadata_declared_after_execution"], True)
        self.assertEqual(packaging["evidence_sha256"]["guidellm-benchmarks.json.gz"],
                         sha256_file(run / "guidellm-benchmarks.json.gz"))

    def test_metadata_supplied_afterwards_cannot_claim_to_have_been_detected(self) -> None:
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration(result=self.result_section())
        declaration["serving"]["probe"] = {
            "kind": serving_metadata.HARDWARE_PROBE_KIND,
            "os": "Windows 11 Pro 10.0.26200", "cpu": "AMD Ryzen 7 9800X3D", "ram_gb": 64.0,
            "accelerators": []}
        code, _ = self.repackage(run, declaration)
        self.assertEqual(code, 2)

    def test_a_run_missing_its_measurements_says_exactly_what_cannot_be_recovered(self) -> None:
        run = fixtures.bridged_run(self.root)
        (run / "guidellm-benchmarks.json.gz").unlink()
        import io
        from contextlib import redirect_stderr
        stderr = io.StringIO()
        with redirect_stderr(stderr):
            code, _ = self.repackage(
                run, fixtures.bridged_declaration(result=self.result_section()))
        self.assertEqual(code, 2)
        self.assertIn("guidellm-benchmarks.json.gz", stderr.getvalue())
        self.assertIn("Nothing can reconstruct them", stderr.getvalue())

    def test_repackaging_never_writes_over_the_original_directory(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, _ = self.repackage(
            run, fixtures.bridged_declaration(result=self.result_section()),
            output_dir=str(run))
        self.assertEqual(code, 2)

    def test_an_existing_derived_bundle_is_not_replaced_without_force(self) -> None:
        run = fixtures.bridged_run(self.root)
        declaration = fixtures.bridged_declaration(result=self.result_section())
        self.repackage(run, declaration)
        code, _ = self.repackage(run, declaration)
        self.assertEqual(code, 2)

    def test_a_result_section_is_refused_when_packaging_directly(self) -> None:
        run = fixtures.bridged_run(self.root)
        code, _ = self.package(run, provenance=self.declaration(
            fixtures.bridged_declaration(result=self.result_section())))
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
