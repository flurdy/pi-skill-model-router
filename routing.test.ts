import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { loadRouterConfig, queryModelPolicies, type UsageLedgerConfig } from "./config.ts";
import modelTierRouter, { reconcileUsageLedger, type UsageLedgerPort } from "./index.ts";
import type { UsageRecordV1 } from "./usage.ts";
import {
	canonicalPath,
	decideTier,
	maxThinkingLevel,
	parseSkillRouting,
	permitsImplicitRouting,
	requiresConsentConfirmation,
	resolveCandidatePolicy,
	selectCandidate,
	selectRouteCandidate,
	type RouteDecisionRecord,
	type TierRoute,
} from "./routing.ts";

function model(provider: string, id: string): Model<Api> {
	return { provider, id } as Model<Api>;
}

function assistantMessage(provider: string, modelId: string): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-completions",
		provider,
		model: modelId,
		content: [],
		usage: {
			input: 10,
			output: 4,
			cacheRead: 2,
			cacheWrite: 0,
			totalTokens: 16,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.UTC(2026, 6, 16),
	};
}

const standard: TierRoute = {
	rank: 20,
	thinking: "high",
	candidates: [
		{ model: "missing/first", metered: false },
		{ model: "provider/model/id", metered: false },
	],
};

class FakeUsageLedger implements UsageLedgerPort {
	starts = 0;
	drains = 0;
	private readonly healthState: { pending: number; dropped: number; writeErrors: number };
	private readonly events: string[];
	private readonly name: string;

	constructor(
		healthState = { pending: 0, dropped: 0, writeErrors: 0 },
		events: string[] = [],
		name = "ledger",
	) {
		this.healthState = healthState;
		this.events = events;
		this.name = name;
	}

	start(): void {
		this.starts++;
		this.events.push(`${this.name}:start`);
	}

	health(): { pending: number; dropped: number; writeErrors: number } {
		return this.healthState;
	}

	enqueue(_record: UsageRecordV1): void {}

	async drain(): Promise<void> {
		this.drains++;
		this.events.push(`${this.name}:drain`);
	}

	async drainWithin(_timeoutMs: number): Promise<void> {
		await this.drain();
	}

	async readRecords(): Promise<{ records: UsageRecordV1[]; skipped: number }> {
		return { records: [], skipped: 0 };
	}
}

describe("skill routing metadata", () => {
	it("extracts router fields and ignores Claude and second-opinion model fields", () => {
		const metadata = parseSkillRouting(`---
name: review
model: haiku
model-tier: premium
model-cost-policy: deliberate-premium
model-metered-policy: ask-above-standard
model-second-opinion-tier: independent-reasoning
effort: xhigh
---
Body
`);
		assert.deepEqual(metadata, {
			tier: "premium",
			costPolicy: "deliberate-premium",
			meteredPolicy: "ask-above-standard",
			effort: "xhigh",
		});
	});
});

describe("tier decisions", () => {
	it("establishes a first tier and permits only higher-ranked upgrades", () => {
		const economy = { tier: "economy", rank: 10 };
		const standard = { tier: "standard", rank: 20 };
		const premium = { tier: "premium", rank: 40 };
		assert.equal(decideTier(undefined, economy), "initial");
		assert.equal(decideTier(economy, standard), "upgrade");
		assert.equal(decideTier(standard, premium), "upgrade");
		assert.equal(decideTier(premium, economy), "retain-lower");
	});

	it("uses ranks rather than names for private routes", () => {
		const privateLow = { tier: "private-low", rank: 25 };
		const privateHigh = { tier: "private-high", rank: 30 };
		assert.equal(decideTier(privateLow, privateHigh), "upgrade");
		assert.equal(decideTier(privateHigh, privateLow), "retain-lower");
	});

	it("retains the root route for equal-ranked tiers", () => {
		assert.equal(decideTier({ tier: "premium", rank: 40 }, { tier: "private-equivalent", rank: 40 }), "retain-equal");
	});

	it("permits thinking upgrades but not downgrades", () => {
		assert.equal(maxThinkingLevel("medium", "xhigh"), "xhigh");
		assert.equal(maxThinkingLevel("high", "low"), "high");
		assert.equal(maxThinkingLevel("max", "xhigh"), "max");
	});
});

describe("candidate selection", () => {
	it("requires confirmation only for unresolved metered or unknown-cost consent", () => {
		assert.equal(requiresConsentConfirmation({ meteredClassification: true, consentPolicy: "ask" }), true);
		assert.equal(requiresConsentConfirmation({ meteredClassification: "unknown", consentPolicy: "ask" }), true);
		assert.equal(requiresConsentConfirmation({ meteredClassification: true, consentPolicy: "allow" }), false);
		assert.equal(requiresConsentConfirmation({ meteredClassification: "unknown", consentPolicy: "allow" }), true);
		assert.equal(requiresConsentConfirmation({ meteredClassification: false, consentPolicy: "not-needed" }), false);
		assert.equal(permitsImplicitRouting({ meteredClassification: "unknown", consentPolicy: "allow" }), false);
		assert.equal(permitsImplicitRouting({ meteredClassification: true, consentPolicy: "allow" }), true);
	});

	it("resolves global and project candidate policy without allowing project downgrades", () => {
		const metered = { metered: true, consent: "allow" as const };
		const unmetered = { metered: false, consent: "ask" as const };
		assert.deepEqual(resolveCandidatePolicy({ model: "provider/model", metered: true }, "global", metered), {
			meteredClassification: true,
			consentPolicy: "allow",
		});
		assert.deepEqual(resolveCandidatePolicy({ model: "provider/model", metered: false }, "project", metered), {
			meteredClassification: true,
			consentPolicy: "allow",
		});
		assert.deepEqual(resolveCandidatePolicy({ model: "provider/model", metered: true }, "project", unmetered), {
			meteredClassification: true,
			consentPolicy: "ask",
		});
		assert.deepEqual(resolveCandidatePolicy({ model: "provider/model", metered: false }, "project"), {
			meteredClassification: "unknown",
			consentPolicy: "ask",
		});
		assert.deepEqual(resolveCandidatePolicy({ model: "provider/model" }, "global", metered), {
			meteredClassification: true,
			consentPolicy: "allow",
		});
		assert.deepEqual(resolveCandidatePolicy({ model: "provider/model" }, "global"), {
			meteredClassification: "unknown",
			consentPolicy: "ask",
		});
		assert.deepEqual(resolveCandidatePolicy({ model: "provider/model" }, "project", unmetered), {
			meteredClassification: false,
			consentPolicy: "not-needed",
		});
	});

	it("uses only exact configured candidates for pre-launch selection", () => {
		const selected = selectCandidate(standard, [model("provider", "model/id"), model("other", "first")]);
		assert.deepEqual(selected, { model: "provider/model/id", metered: false });
	});

	it("does not broaden to arbitrary available models when configured candidates are exhausted", () => {
		assert.equal(selectCandidate(standard, [model("provider", "different")]), undefined);
	});

	it("draws weighted candidates at cumulative boundaries after eligibility filtering", () => {
		const route: TierRoute = {
			rank: 20,
			thinking: "high",
			selection: "weighted-random",
			candidates: [
				{ model: "provider/a", metered: false, weight: 3 },
				{ model: "provider/b", metered: true, weight: 1 },
			],
		};
		const available = [model("provider", "a"), model("provider", "b")];
		assert.equal(selectRouteCandidate(route, available, () => true, () => 0).candidate?.model, "provider/a");
		assert.equal(selectRouteCandidate(route, available, () => true, () => 0.749).candidate?.model, "provider/a");
		assert.equal(selectRouteCandidate(route, available, () => true, () => 0.75).candidate?.model, "provider/b");
		const filtered = selectRouteCandidate(route, available, (candidate) => !candidate.metered, () => 0.99);
		assert.equal(filtered.candidate?.model, "provider/a");
		assert.deepEqual(filtered.pool, [{ model: "provider/a", weight: 3 }]);
		const availableFallback = selectRouteCandidate(route, [model("provider", "b")], () => true, () => 0);
		assert.equal(availableFallback.candidate?.model, "provider/b");
		assert.deepEqual(availableFallback.pool, [{ model: "provider/b", weight: 1 }]);
	});

	it("records only configured availability exclusions without changing selection", () => {
		const route: TierRoute = {
			rank: 20,
			thinking: "high",
			candidates: [
				{ model: "provider/disabled", enabled: false },
				{ model: "provider/missing" },
				{ model: "provider/selected" },
			],
		};

		const selection = selectRouteCandidate(route, [model("provider", "disabled"), model("provider", "selected")]);

		assert.equal(selection.candidate?.model, "provider/selected");
		assert.deepEqual(selection.exclusions, [
			{ model: "provider/disabled", reason: "disabled" },
			{ model: "provider/missing", reason: "not-available" },
		]);
	});

	it("excludes disabled weighted candidates from selection", () => {
		const mixed: TierRoute = {
			rank: 20,
			thinking: "high",
			selection: "weighted-random",
			candidates: [
				{ model: "provider/disabled", metered: false, weight: 100, enabled: false },
				{ model: "provider/enabled", metered: false, weight: 1 },
			],
		};
		const available = [model("provider", "disabled"), model("provider", "enabled")];
		const selected = selectRouteCandidate(mixed, available, () => true, () => 0);
		assert.equal(selected.candidate?.model, "provider/enabled");
		assert.deepEqual(selected.pool, [{ model: "provider/enabled", weight: 1 }]);

		const allDisabled: TierRoute = {
			...mixed,
			candidates: mixed.candidates.map((candidate) => ({ ...candidate, enabled: false })),
		};
		assert.deepEqual(selectRouteCandidate(allDisabled, available), {
			candidate: undefined,
			policy: "weighted-random",
			pool: [],
			exclusions: [
				{ model: "provider/disabled", reason: "disabled" },
				{ model: "provider/enabled", reason: "disabled" },
			],
		});
	});
});

describe("configuration", () => {
	it("defaults implicit baselines to downshift and accepts the global floor policy", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		for (const policy of [undefined, "downshift", "floor"]) {
			writeFileSync(join(root, "model-tier-router.json"), JSON.stringify({ implicitBaselinePolicy: policy }));
			const result = loadRouterConfig({ agentDir: root, cwd: join(root, "project"), projectTrusted: false });
			assert.equal(result.config.implicitBaselinePolicy, policy ?? "downshift");
			assert.deepEqual(result.warnings, []);
		}
	});

	it("falls back to floor with a warning for invalid implicit baseline policy", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		for (const policy of [null, false, 1, {}, ["downshift"], "typo"]) {
			writeFileSync(join(root, "model-tier-router.json"), JSON.stringify({ implicitBaselinePolicy: policy }));
			const result = loadRouterConfig({ agentDir: root, cwd: join(root, "project"), projectTrusted: false });
			assert.equal(result.config.implicitBaselinePolicy, "floor");
			assert.match(result.warnings.join("\n"), /implicitBaselinePolicy.*invalid.*floor/);
		}
	});

	it("ignores project implicit baseline policies without weakening the global choice", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const cwd = join(root, "project");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		for (const globalPolicy of ["floor", "downshift"]) {
			for (const projectPolicy of ["floor", "downshift", "typo"]) {
				writeFileSync(join(root, "model-tier-router.json"), JSON.stringify({ implicitBaselinePolicy: globalPolicy }));
				writeFileSync(join(cwd, ".pi", "model-tier-router.json"), JSON.stringify({ implicitBaselinePolicy: projectPolicy }));
				const result = loadRouterConfig({ agentDir: root, cwd, projectTrusted: true });
				assert.equal(result.config.implicitBaselinePolicy, globalPolicy);
				assert.match(result.warnings.join("\n"), /implicitBaselinePolicy is global-only and was ignored/);
			}
		}
	});

	it("ships only the portable three-tier taxonomy", () => {
		const example = JSON.parse(
			readFileSync(new URL("./model-tier-router.example.json", import.meta.url), "utf8"),
		) as { modelPolicies: Record<string, { metered: boolean; consent: string }>; tiers: Record<string, TierRoute> };
		const { tiers } = example;
		assert.deepEqual(example.modelPolicies, {
			"provider/cheap-model-id": { metered: false },
			"provider/workflow-model-id": { metered: false },
			"provider/premium-model-id": { metered: true, consent: "allow" },
		});
		assert.deepEqual(Object.keys(tiers), ["economy", "standard", "premium"]);
		assert.deepEqual(tiers.economy.candidates, [{ model: "provider/cheap-model-id" }]);
		assert.deepEqual(tiers.standard.candidates, [{ model: "provider/workflow-model-id" }]);
		assert.deepEqual(tiers.premium.candidates, [{ model: "provider/premium-model-id" }]);
		assert.ok(tiers.economy.rank < tiers.standard.rank);
		assert.ok(tiers.standard.rank < tiers.premium.rank);
	});

	it("ships a validated, credential-free opinionated policy example", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "model-tier-router.json"),
			readFileSync(new URL("./model-tier-router.opinionated.example.json", import.meta.url), "utf8"),
		);

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.deepEqual(result.warnings, []);
		assert.deepEqual(Object.keys(result.config.tiers), ["economy", "standard", "premium"]);
		assert.deepEqual(result.config.usageLedger, { enabled: true, retentionDays: 30, maxBytes: 10 * 1024 * 1024 });
		assert.deepEqual(result.config.tiers.economy.candidates, [
			{ model: "openai-codex/gpt-5.6-luna", weight: 6 },
			{ model: "anthropic/claude-haiku-4-5", weight: 1 },
			{ model: "google/gemini-3.5-flash", weight: 1 },
		]);
		assert.deepEqual(result.config.tiers.standard.candidates, [
			{ model: "openai-codex/gpt-5.6-terra", weight: 3 },
			{ model: "anthropic/claude-sonnet-5", weight: 1 },
		]);
		assert.deepEqual(result.config.tiers.premium.candidates, [
			{ model: "openai-codex/gpt-5.6-sol", weight: 3 },
			{ model: "anthropic/claude-fable-5", weight: 1 },
			{ model: "anthropic/claude-opus-4-8", weight: 1 },
		]);
		assert.equal(result.config.tiers.economy.selection, "weighted-random");
		assert.equal(result.config.tiers.standard.selection, "weighted-random");
		assert.equal(result.config.tiers.premium.selection, "weighted-random");
		assert.ok(result.config.tiers.economy.rank < result.config.tiers.standard.rank);
		assert.ok(result.config.tiers.standard.rank < result.config.tiers.premium.rank);
	});

	it("loads global configuration and merges trusted project tiers", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "model-tier-router.json"),
			JSON.stringify({
				enabled: true,
				restoreAfterRun: false,
				tiers: {
					standard: { rank: 20, thinking: "high", candidates: [{ model: "global/standard", metered: false }] },
					cheap: { rank: 10, thinking: "low", candidates: [] },
				},
			}),
		);
		writeFileSync(
			join(cwd, ".pi", "model-tier-router.json"),
			JSON.stringify({
				tiers: {
					standard: { rank: 25, thinking: "medium", candidates: [{ model: "project/standard", metered: true }] },
				},
			}),
		);

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: true });
		assert.equal("restoreAfterRun" in result.config, false);
		assert.equal(result.config.tiers.standard.rank, 25);
		assert.equal(result.config.tiers.standard.candidates[0]?.model, "project/standard");
		assert.equal(result.config.tiers.cheap.rank, 10);
		assert.equal(result.loadedPaths.length, 2);
	});

	it("keeps arbitrary private tier names syntactically valid", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "model-tier-router.json"),
			JSON.stringify({
				tiers: {
					"private-review": { rank: 30, thinking: "high", candidates: [{ model: "private/review", metered: false }] },
				},
			}),
		);

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.equal(result.config.tiers["private-review"]?.candidates[0]?.model, "private/review");
	});

	it("ignores an untrusted project override", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({ enabled: true }));
		writeFileSync(join(cwd, ".pi", "model-tier-router.json"), JSON.stringify({ enabled: false }));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.equal(result.config.enabled, true);
		assert.deepEqual(result.loadedPaths, [join(agentDir, "model-tier-router.json")]);
	});

	it("loads an opt-in usage ledger only from global configuration", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({ usageLedger: { enabled: true, retentionDays: 14, maxBytes: 4096 } }));
		writeFileSync(join(cwd, ".pi", "model-tier-router.json"), JSON.stringify({ usageLedger: { enabled: false, retentionDays: 7, maxBytes: 2048 } }));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: true });
		assert.deepEqual(result.config.usageLedger, { enabled: true, retentionDays: 14, maxBytes: 4096 });
		assert.match(result.warnings.join("\n"), /usageLedger is global-only and was ignored/);
	});

	it("loads global exact-model consent and derives conservative classification floors", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "model-tier-router.json"),
			JSON.stringify({
				modelPolicies: {
					"provider/allowed": { metered: true, consent: "allow" },
					"provider/conflict": { metered: false, consent: "allow" },
					"provider/invalid-consent": { metered: true, consent: "forever" },
					"provider/missing-metered": { consent: "allow" },
					invalid: { metered: true, consent: "allow" },
				},
				tiers: {
					first: { rank: 10, thinking: "low", candidates: [
						{ model: "provider/allowed", metered: true },
						{ model: "provider/conflict", metered: true },
						{ model: "provider/shared", metered: false },
					] },
					second: { rank: 20, thinking: "high", candidates: [
						{ model: "provider/shared", metered: true },
						{ model: "provider/invalid-consent", metered: true },
					] },
				},
			}),
		);

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.deepEqual(result.config.modelPolicies["provider/allowed"], { metered: true, consent: "allow" });
		assert.deepEqual(result.config.modelPolicies["provider/conflict"], { metered: false, consent: "allow" });
		assert.deepEqual(result.config.modelPolicies["provider/shared"], { metered: true, consent: "ask" });
		assert.deepEqual(result.config.modelPolicies["provider/invalid-consent"], { metered: true, consent: "ask" });
		assert.deepEqual(result.config.tiers.first.candidates[0], { model: "provider/allowed", metered: true });
		assert.equal(result.config.modelPolicies["provider/missing-metered"], undefined);
		assert.equal(result.config.modelPolicies.invalid, undefined);
		assert.match(result.warnings.join("\n"), /provider\/conflict.*conflicts with global candidate classification/);
		assert.match(result.warnings.join("\n"), /provider\/shared.*conflicting global candidate classifications/);
		assert.match(result.warnings.join("\n"), /provider\/invalid-consent.*invalid consent/);
		assert.match(result.warnings.join("\n"), /provider\/missing-metered.*boolean metered flag/);
		assert.match(result.warnings.join("\n"), /modelPolicies key "invalid" must use provider\/model/);
	});

	it("ignores project model policies and treats project-only unmetered candidates as unknown-cost", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({
			modelPolicies: { "provider/known": { metered: true, consent: "allow" } },
			tiers: { standard: { rank: 20, thinking: "high", candidates: [{ model: "provider/known", metered: true }] } },
		}));
		writeFileSync(join(cwd, ".pi", "model-tier-router.json"), JSON.stringify({
			modelPolicies: {
				"provider/known": { metered: false, consent: "allow" },
				"provider/project-only": { metered: false, consent: "allow" },
			},
			tiers: {
				standard: { rank: 25, thinking: "medium", candidates: [{ model: "provider/known", metered: false }] },
				private: { rank: 30, thinking: "high", candidates: [{ model: "provider/project-only", metered: false }] },
			},
		}));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: true });
		assert.deepEqual(result.config.modelPolicies["provider/known"], { metered: true, consent: "allow" });
		assert.equal(result.config.modelPolicies["provider/project-only"], undefined);
		assert.equal(result.config.tierSources.standard, "project");
		assert.equal(result.config.tierSources.private, "project");
		assert.deepEqual(
			resolveCandidatePolicy(result.config.tiers.standard.candidates[0]!, result.config.tierSources.standard!, result.config.modelPolicies["provider/known"]),
			{ meteredClassification: true, consentPolicy: "allow" },
		);
		assert.deepEqual(
			resolveCandidatePolicy(result.config.tiers.private.candidates[0]!, result.config.tierSources.private!, result.config.modelPolicies["provider/project-only"]),
			{ meteredClassification: "unknown", consentPolicy: "ask" },
		);
		assert.match(result.warnings.join("\n"), /modelPolicies is global-only and was ignored/);
		assert.match(result.warnings.join("\n"), /provider\/project-only.*unknown-cost/);
	});

	it("validates weighted-random tiers and disables malformed weighted routing", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({ tiers: {
			weighted: {
				rank: 20,
				thinking: "high",
				selection: "weighted-random",
				candidates: [
					{ model: "provider/a", metered: false, weight: 3 },
					{ model: "provider/b", metered: true, weight: 1 },
				],
			},
			invalid: {
				rank: 30,
				thinking: "high",
				selection: "weighted-random",
				candidates: [{ model: "provider/c", metered: false, weight: 0 }],
			},
			overMaximum: {
				rank: 31,
				thinking: "high",
				selection: "weighted-random",
				candidates: [{ model: "provider/large", metered: false, weight: 101 }],
			},
			fractional: {
				rank: 32,
				thinking: "high",
				selection: "weighted-random",
				candidates: [{ model: "provider/fractional", metered: false, weight: 1.5 }],
			},
			ordered: {
				rank: 40,
				thinking: "high",
				candidates: [{ model: "provider/d", metered: false, weight: 2 }],
			},
			malformed: {
				rank: 50,
				thinking: "high",
				selection: "weighted-random",
				candidates: [
					{ model: "provider/paid", metered: true, weight: 1 },
					{ model: "provider/broken" },
				],
			},
		} }));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.equal(result.config.tiers.weighted.selection, "weighted-random");
		assert.deepEqual(result.config.tiers.weighted.candidates.map((candidate) => candidate.weight), [3, 1]);
		assert.equal(result.config.tiers.invalid.selection, "weighted-random");
		assert.equal(result.config.tiers.invalid.routingDisabled, true);
		assert.equal(selectRouteCandidate(result.config.tiers.invalid, [model("provider", "c")]).candidate, undefined);
		assert.equal(result.config.tiers.overMaximum.routingDisabled, true);
		assert.equal(selectRouteCandidate(result.config.tiers.overMaximum, [model("provider", "large")]).candidate, undefined);
		assert.equal(result.config.tiers.fractional.routingDisabled, true);
		assert.equal(selectRouteCandidate(result.config.tiers.fractional, [model("provider", "fractional")]).candidate, undefined);
		assert.equal(result.config.tiers.ordered.selection, "first-available");
		assert.equal(result.config.tiers.ordered.candidates[0]?.weight, undefined);
		assert.equal(result.config.tiers.malformed.routingDisabled, true);
		assert.equal(selectRouteCandidate(result.config.tiers.malformed, [model("provider", "paid")]).candidate, undefined);
		assert.match(result.warnings.join("\n"), /weight must be an integer from 1 to 100; tier routing disabled/);
		assert.match(result.warnings.join("\n"), /weight is ignored by first-available selection/);
	});

	it("warns about duplicate candidates without changing configured selection share", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({ tiers: {
			standard: {
				rank: 20,
				thinking: "high",
				selection: "weighted-random",
				candidates: [
					{ model: "provider/repeated", weight: 3 },
					{ model: "provider/repeated", weight: 1 },
				],
			},
		} }));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });

		assert.match(result.warnings.join("\n"), /tier standard candidate 2 duplicates provider\/repeated/);
		assert.deepEqual(result.config.tiers.standard.candidates, [
			{ model: "provider/repeated", weight: 3 },
			{ model: "provider/repeated", weight: 1 },
		]);
		assert.equal(selectRouteCandidate(result.config.tiers.standard, [model("provider", "repeated")], () => true, () => 0.9).candidate?.weight, 1);
	});

	it("loads an explicit disabled candidate without disabling its weighted tier", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({ tiers: {
			standard: {
				rank: 20,
				thinking: "high",
				selection: "weighted-random",
				candidates: [
					{ model: "provider/disabled", weight: 100, enabled: false },
					{ model: "provider/enabled", weight: 1 },
				],
			},
		} }));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.deepEqual(result.warnings, []);
		assert.equal(result.config.tiers.standard.routingDisabled, undefined);
		assert.deepEqual(result.config.tiers.standard.candidates, [
			{ model: "provider/disabled", weight: 100, enabled: false },
			{ model: "provider/enabled", weight: 1 },
		]);
	});

	it("fails closed on an invalid explicit selection policy instead of defaulting to first-available", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({ tiers: {
			typo: {
				rank: 60,
				thinking: "high",
				selection: "weighted_random",
				candidates: [
					{ model: "provider/paid", metered: true, weight: 3 },
					{ model: "provider/free", metered: false, weight: 1 },
				],
			},
		} }));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.equal(result.config.tiers.typo.selection, "first-available");
		assert.equal(result.config.tiers.typo.routingDisabled, true);
		assert.equal(
			selectRouteCandidate(result.config.tiers.typo, [model("provider", "paid"), model("provider", "free")]).candidate,
			undefined,
		);
		assert.match(result.warnings.join("\n"), /has an invalid selection policy; tier routing disabled/);
		assert.doesNotMatch(result.warnings.join("\n"), /weight is ignored by first-available selection/);
	});

	it("allows policy-first candidates and fails closed when classification is unresolved", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "model-tier-router.json"),
			JSON.stringify({
				modelPolicies: { "provider/policy": { metered: true, consent: "allow" } },
				tiers: {
					premium: { rank: 40, thinking: "high", candidates: [{ model: "provider/policy" }, { model: "provider/unresolved" }, { model: "provider/invalid", metered: "false" }] },
				},
			}),
		);

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.deepEqual(result.config.tiers.premium.candidates, [{ model: "provider/policy" }, { model: "provider/unresolved" }]);
		assert.deepEqual(
			resolveCandidatePolicy(result.config.tiers.premium.candidates[0]!, "global", result.config.modelPolicies["provider/policy"]),
			{ meteredClassification: true, consentPolicy: "allow" },
		);
		assert.deepEqual(
			resolveCandidatePolicy(result.config.tiers.premium.candidates[1]!, "global", result.config.modelPolicies["provider/unresolved"]),
			{ meteredClassification: "unknown", consentPolicy: "ask" },
		);
		assert.match(result.warnings.join("\n"), /metered must be boolean when provided/);
	});

	it("loads optional candidate thinking in both selection policies without changing other fields", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({ tiers: {
			ordered: {
				rank: 20,
				thinking: "high",
				candidates: [{ model: "provider/a", metered: false, thinking: "low" }, { model: "provider/b", metered: false }],
			},
			weighted: {
				rank: 30,
				thinking: "high",
				selection: "weighted-random",
				candidates: [
					{ model: "provider/repeated", weight: 3, thinking: "off" },
					{ model: "provider/repeated", weight: 1, thinking: "max" },
				],
			},
		} }));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		assert.equal(result.config.tiers.ordered.thinking, "high");
		assert.equal(result.config.tiers.ordered.routingDisabled, undefined);
		assert.deepEqual(result.config.tiers.ordered.candidates, [
			{ model: "provider/a", metered: false, thinking: "low" },
			{ model: "provider/b", metered: false },
		]);
		assert.equal(result.config.tiers.weighted.routingDisabled, undefined);
		assert.deepEqual(result.config.tiers.weighted.candidates, [
			{ model: "provider/repeated", weight: 3, thinking: "off" },
			{ model: "provider/repeated", weight: 1, thinking: "max" },
		]);
		assert.deepEqual(
			selectRouteCandidate(result.config.tiers.weighted, [model("provider", "repeated")], () => true, () => 0.9).pool,
			[{ model: "provider/repeated", weight: 3 }, { model: "provider/repeated", weight: 1 }],
		);
		assert.equal(selectRouteCandidate(result.config.tiers.weighted, [model("provider", "repeated")], () => true, () => 0.9).candidate?.thinking, "max");
		assert.match(result.warnings.join("\n"), /duplicates provider\/repeated/);
		assert.doesNotMatch(result.warnings.join("\n"), /thinking/);
	});

	it("disables a tier with malformed candidate thinking but keeps its billing classification", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		const invalidValues: unknown[] = ["turbo", "", "High", 3, null, ["low"]];
		const tiers: Record<string, unknown> = {};
		for (const [index, value] of invalidValues.entries()) {
			tiers[`ordered${index}`] = {
				rank: 20 + index,
				thinking: "high",
				candidates: [{ model: `provider/ordered${index}`, metered: false, thinking: value }, { model: "provider/fallback", metered: false }],
			};
		}
		tiers.weighted = {
			rank: 40,
			thinking: "high",
			selection: "weighted-random",
			candidates: [{ model: "provider/paid", metered: true, weight: 1, thinking: "ultra" }, { model: "provider/free", metered: false, weight: 1 }],
		};
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({ tiers }));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: false });
		const warnings = result.warnings.join("\n");
		for (const index of invalidValues.keys()) {
			const tier = result.config.tiers[`ordered${index}`]!;
			assert.equal(tier.routingDisabled, true, `ordered${index}`);
			assert.deepEqual(tier.candidates, [{ model: `provider/ordered${index}`, metered: false }, { model: "provider/fallback", metered: false }]);
			assert.equal(selectRouteCandidate(tier, [model("provider", `ordered${index}`), model("provider", "fallback")]).candidate, undefined);
			assert.match(warnings, new RegExp(`tier ordered${index} candidate 1 thinking must be one of off, minimal, low, medium, high, xhigh, max; tier routing disabled`));
		}
		assert.equal(result.config.tiers.weighted.routingDisabled, true);
		assert.deepEqual(result.config.tiers.weighted.candidates.map((candidate) => candidate.weight), [1, 1]);
		assert.equal(selectRouteCandidate(result.config.tiers.weighted, [model("provider", "paid"), model("provider", "free")]).candidate, undefined);
		assert.equal(result.config.modelPolicies["provider/paid"]?.metered, true);
		assert.deepEqual(
			queryModelPolicies(agentDir, ["provider/paid", "provider/ordered0"]).policies.map((policy) => [policy.meteredClassification, policy.basis]),
			[[true, "inline"], [false, "inline"]],
		);
	});

	it("replaces global candidate thinking with a trusted project tier", () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(agentDir, "model-tier-router.json"), JSON.stringify({
			modelPolicies: { "provider/shared": { metered: false } },
			tiers: { standard: { rank: 20, thinking: "high", candidates: [{ model: "provider/shared", thinking: "xhigh" }] } },
		}));
		writeFileSync(join(cwd, ".pi", "model-tier-router.json"), JSON.stringify({
			tiers: { standard: { rank: 20, thinking: "medium", candidates: [{ model: "provider/shared" }] } },
		}));

		const result = loadRouterConfig({ agentDir, cwd, projectTrusted: true });
		assert.equal(result.config.tierSources.standard, "project");
		assert.deepEqual(result.config.tiers.standard.candidates, [{ model: "provider/shared" }]);
		assert.equal(result.config.tiers.standard.thinking, "medium");
	});
});

describe("usage ledger reload", () => {
	const config: UsageLedgerConfig = { enabled: true, retentionDays: 30, maxBytes: 4096 };

	it("reuses an unchanged ledger with pending records and health state", async () => {
		const ledger = new FakeUsageLedger({ pending: 2, dropped: 3, writeErrors: 1 });
		const managed = await reconcileUsageLedger(
			{ ledger, config },
			{ ...config },
			() => assert.fail("unchanged configuration must not create a ledger"),
		);

		assert.equal(managed.ledger, ledger);
		assert.deepEqual(managed.ledger?.health(), { pending: 2, dropped: 3, writeErrors: 1 });
		assert.equal(ledger.starts, 0);
		assert.equal(ledger.drains, 0);
	});

	it("drains before replacing or disabling a ledger", async () => {
		const events: string[] = [];
		const current = new FakeUsageLedger(undefined, events, "current");
		const replacement = new FakeUsageLedger(undefined, events, "replacement");
		const nextConfig = { ...config, maxBytes: 8192 };

		const replaced = await reconcileUsageLedger(
			{ ledger: current, config },
			nextConfig,
			() => replacement,
		);
		const disabled = await reconcileUsageLedger(replaced, undefined, () => assert.fail("disabled configuration must not create a ledger"));

		assert.deepEqual(events, ["current:drain", "replacement:start", "replacement:drain"]);
		assert.equal(replaced.ledger, replacement);
		assert.equal(replaced.config, nextConfig);
		assert.deepEqual(disabled, { ledger: undefined, config: undefined });
	});
});

describe("path safety", () => {
	it("canonicalises symlinked skill paths", async () => {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-"));
		const skillDir = join(root, "real-skill");
		mkdirSync(skillDir);
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: test\ndescription: test\n---\n");
		symlinkSync(skillDir, join(root, "linked-skill"));
		assert.equal(await canonicalPath("linked-skill/SKILL.md", root), join(skillDir, "SKILL.md"));
	});
});

type EventHandler = (event: any, ctx: any) => unknown;

interface HarnessSkill {
	tier: string;
	rank: number;
	effort?: string;
	costPolicy?: string;
	meteredPolicy?: string;
	metered?: boolean;
	candidates?: Array<{ model: string; metered?: boolean; weight?: number; enabled?: boolean; thinking?: string }>;
	selection?: "first-available" | "weighted-random";
	configure?: boolean;
	available?: boolean;
	project?: boolean;
}

interface RouterHarnessOptions {
	initialModel?: Model<Api>;
	initialThinking?: string;
	onConfirm?: () => Promise<void>;
	onSetModel?: (target: Model<Api>) => Promise<void>;
	clampThinking?: (requested: string, modelId: string) => string;
	confirm?: boolean;
	disabledModels?: unknown;
	hasUI?: boolean;
	idle?: boolean;
	legacyRestoreAfterRun?: boolean;
	modelPolicies?: Record<string, { metered: boolean; consent?: string }>;
	random?: () => number;
	routeImplicitSkillReads?: boolean;
	implicitBaselinePolicy?: string;
	setModelResults?: Record<string, boolean[]>;
	skillAliases?: unknown;
	extraCommands?: Array<Record<string, any>>;
}

interface RouterHarness {
	ctx: any;
	emit(event: string, payload?: Record<string, unknown>): Promise<unknown[]>;
	stageSkill(name: string, options?: { streamingBehavior?: "steer" | "followUp" }): Promise<void>;
	startSkill(name: string): Promise<void>;
	invokeSkill(name: string, options?: { streamingBehavior?: "steer" | "followUp" }): Promise<void>;
	loadSkillsForTurn(...names: string[]): Promise<void>;
	readSkill(name: string): Promise<void>;
	invokeCommand(name: string, args?: string): Promise<void>;
	writeDisabledModels(policy: unknown): void;
	cwd: string;
	invokeTool(name: string, params: unknown): Promise<any>;
	selectManually(next: Model<Api>): Promise<void>;
	setIdle(next: boolean): void;
	setModelPolicies(policies: Record<string, { metered: boolean; consent?: string }>): void;
	setTierRoute(tier: string, route: unknown): void;
	confirmations: Array<{ title: string; message: string }>;
	modelSelectionAttempts: string[];
	modelSelections: string[];
	thinkingSelections: string[];
	notifications: string[];
	notificationEvents: Array<{ message: string; type: "info" | "warning" | "error" | undefined }>;
	usageRecords: UsageRecordV1[];
}

async function createRouterHarness(
	skills: Record<string, HarnessSkill>,
	options: RouterHarnessOptions = {},
): Promise<RouterHarness> {
	const root = mkdtempSync(join(tmpdir(), "model-tier-router-events-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const skillDir = join(root, "skills");
	const homeDir = join(root, "home");
	const writeDisabledModels = (policy: unknown) => writeFileSync(
		join(homeDir, ".agents", "disabled-models.json"),
		typeof policy === "string" ? policy : JSON.stringify(policy),
	);
	mkdirSync(join(homeDir, ".agents"), { recursive: true });
	if (options.disabledModels !== undefined) writeDisabledModels(options.disabledModels);
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	mkdirSync(skillDir, { recursive: true });

	const commands: Array<Record<string, any>> = [];
	const skillsByName = new Map<string, Skill>();
	const globalTiers: Record<string, unknown> = {
		baseline: { rank: 0, thinking: "low", candidates: [{ model: "provider/original", metered: false }] },
	};
	const projectTiers: Record<string, unknown> = {};
	for (const [name, skill] of Object.entries(skills)) {
		const path = join(skillDir, `${name}.md`);
		const routingMetadata = [
			`model-tier: ${skill.tier}`,
			skill.effort ? `effort: ${skill.effort}` : undefined,
			skill.costPolicy ? `model-cost-policy: ${skill.costPolicy}` : undefined,
			skill.meteredPolicy ? `model-metered-policy: ${skill.meteredPolicy}` : undefined,
		].filter((line): line is string => line !== undefined);
		writeFileSync(path, `---\nname: ${name}\ndescription: test\n${routingMetadata.join("\n")}\n---\nRun ${name}.\n`);
		const sourceInfo = {
			path,
			source: "skill",
			scope: "project" as const,
			origin: "top-level" as const,
			baseDir: skillDir,
		};
		commands.push({
			name: `skill:${name}`,
			source: "skill",
			sourceInfo,
		});
		skillsByName.set(name, {
			name,
			description: "test",
			filePath: path,
			baseDir: skillDir,
			sourceInfo,
			disableModelInvocation: false,
		});
		if (skill.configure !== false) {
			const tiers = skill.project ? projectTiers : globalTiers;
			tiers[skill.tier] = {
				rank: skill.rank,
				thinking: "high",
				selection: skill.selection,
				candidates: skill.candidates ?? [{ model: `provider/${skill.tier}`, metered: skill.metered ?? false }],
			};
		}
	}
	commands.push(...(options.extraCommands ?? []));
	const globalConfigPath = join(agentDir, "model-tier-router.json");
	const writeGlobalConfig = (modelPolicies = options.modelPolicies ?? {}) => writeFileSync(
		globalConfigPath,
		JSON.stringify({
			enabled: true,
			routeImplicitSkillReads: options.routeImplicitSkillReads ?? true,
			implicitBaselinePolicy: options.implicitBaselinePolicy,
			...(options.skillAliases === undefined ? {} : { skillAliases: options.skillAliases }),
			modelPolicies,
			...(options.legacyRestoreAfterRun === undefined ? {} : { restoreAfterRun: options.legacyRestoreAfterRun }),
			tiers: globalTiers,
		}),
	);
	writeGlobalConfig();
	if (Object.keys(projectTiers).length > 0) {
		writeFileSync(join(cwd, ".pi", "model-tier-router.json"), JSON.stringify({ tiers: projectTiers }));
	}

	const original = model("provider", "original");
	let currentModel = options.initialModel ?? original;
	let thinking = options.initialThinking ?? "low";
	const available = [
		original,
		model("provider", "manual"),
		...Object.values(skills)
			.filter((skill) => skill.available !== false)
			.flatMap((skill) => (skill.candidates ?? [{ model: `provider/${skill.tier}`, metered: skill.metered ?? false }])
				.map((candidate) => {
					const separator = candidate.model.indexOf("/");
					return model(candidate.model.slice(0, separator), candidate.model.slice(separator + 1));
				})),
	];
	const handlers = new Map<string, EventHandler[]>();
	const registeredCommands = new Map<string, { handler: (args: string, ctx: any) => unknown }>();
	const registeredTools = new Map<string, { execute: (...args: any[]) => unknown }>();
	const setModelResults = new Map(
		Object.entries(options.setModelResults ?? {}).map(([id, results]) => [id, [...results]]),
	);
	let idle = options.idle ?? true;
	const confirmations: Array<{ title: string; message: string }> = [];
	const modelSelectionAttempts: string[] = [];
	const modelSelections: string[] = [];
	const thinkingSelections: string[] = [];
	const notifications: string[] = [];
	const notificationEvents: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
	const usageRecords: UsageRecordV1[] = [];

	const ctx = {
		cwd,
		hasUI: options.hasUI ?? true,
		mode: "tui",
		get model() {
			return currentModel;
		},
		get thinkingLevel() {
			return thinking;
		},
		modelRegistry: { getAvailable: () => available },
		isIdle: () => idle,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "test-session" },
		ui: {
			confirm: async (title: string, message: string) => {
				confirmations.push({ title, message });
				await options.onConfirm?.();
				return options.confirm ?? true;
			},
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notifications.push(message);
				notificationEvents.push({ message, type });
			},
			setStatus: () => undefined,
		},
	};

	async function emit(event: string, payload: Record<string, unknown> = {}): Promise<unknown[]> {
		const results: unknown[] = [];
		for (const handler of handlers.get(event) ?? []) results.push(await handler({ type: event, ...payload }, ctx));
		return results;
	}

	const pi = {
		on(event: string, handler: EventHandler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand(name: string, command: { handler: (args: string, ctx: any) => unknown }) {
			registeredCommands.set(name, command);
		},
		registerTool(tool: { name: string; execute: (...args: any[]) => unknown }) {
			registeredTools.set(tool.name, tool);
		},
		getCommands: () => commands,
		getThinkingLevel: () => thinking,
		setThinkingLevel(next: string) {
			thinking = options.clampThinking?.(next, currentModel.id) ?? next;
			thinkingSelections.push(thinking);
		},
		async setModel(next: Model<Api>) {
			const id = `${next.provider}/${next.id}`;
			modelSelectionAttempts.push(id);
			const configuredResults = setModelResults.get(id);
			if ((configuredResults?.shift() ?? true) === false) return false;
			const previousModel = currentModel;
			currentModel = next;
			modelSelections.push(id);
			await emit("model_select", { model: next, previousModel, source: "set" });
			await options.onSetModel?.(next);
			return true;
		},
	} as unknown as ExtensionAPI;

	modelTierRouter(pi, {
		agentDir,
		homeDir,
		random: options.random,
		usageLedger: {
			start() {},
			health: () => ({ pending: 0, dropped: 0, writeErrors: 0 }),
			enqueue: (record) => usageRecords.push(record),
			drain: async () => undefined,
			drainWithin: async () => undefined,
			readRecords: async () => ({ records: [...usageRecords], skipped: 0 }),
		},
	});
	await emit("session_start", { reason: "startup" });

	async function stageSkill(name: string, options: { streamingBehavior?: "steer" | "followUp" } = {}): Promise<void> {
		await emit("input", {
			text: `/skill:${name}`,
			source: "interactive",
			streamingBehavior: options.streamingBehavior,
		});
	}

	async function startSkill(name: string): Promise<void> {
		const command = commands.find((item) => item.name === `skill:${name}`);
		assert.ok(command);
		await emit("before_agent_start", {
			messageType: "user",
			prompt: `<skill name="${name}" location="${command.sourceInfo.path}">\nReferences are relative to ${skillDir}.\n\nRun ${name}.\n</skill>`,
			systemPromptOptions: { skills: [] },
		});
	}

	return {
		ctx,
		cwd,
		writeDisabledModels,
		emit,
		stageSkill,
		startSkill,
		async invokeSkill(name, options = {}) {
			await stageSkill(name, options);
			if (!options.streamingBehavior) await startSkill(name);
		},
		async loadSkillsForTurn(...names) {
			const loaded = names.map((name) => skillsByName.get(name));
			assert.ok(loaded.every((skill) => skill !== undefined));
			await emit("before_agent_start", {
				messageType: "user",
				prompt: "Use a loaded skill when relevant.",
				systemPromptOptions: { skills: loaded },
			});
		},
		async readSkill(name) {
			const skill = skillsByName.get(name);
			assert.ok(skill);
			await emit("tool_call", { toolName: "read", toolCallId: `read-${name}`, input: { path: skill.filePath } });
		},
		async invokeCommand(name, args = "") {
			const command = registeredCommands.get(name);
			assert.ok(command);
			await command.handler(args, ctx);
		},
		async invokeTool(name, params) {
			const tool = registeredTools.get(name);
			assert.ok(tool);
			return tool.execute("tool-id", params, new AbortController().signal, undefined, ctx);
		},
		async selectManually(next) {
			const previousModel = currentModel;
			currentModel = next;
			await emit("model_select", { model: next, previousModel, source: "set" });
		},
		setIdle(next) {
			idle = next;
		},
		setModelPolicies(policies) {
			writeGlobalConfig(policies);
		},
		setTierRoute(tier, route) {
			globalTiers[tier] = route;
			writeGlobalConfig();
		},
		confirmations,
		modelSelectionAttempts,
		modelSelections,
		thinkingSelections,
		notifications,
		notificationEvents,
		usageRecords,
	};
}

it("read-only policy tool returns structured fresh evidence without model side effects", async () => {
	const harness = await createRouterHarness({}, { modelPolicies: { "provider/free": { metered: false } } });
	const result = await harness.invokeTool("model_policy_evidence", { models: ["provider/free"] });
	assert.equal(result.isError, undefined);
	assert.equal(result.content.length, 1);
	assert.deepEqual(result.details.policies, [{
		model: "provider/free", meteredClassification: false, consentPolicy: "not-needed", basis: "explicit",
	}]);
	assert.equal(JSON.parse(result.content[0].text).source.revision, result.details.source.revision);
	assert.deepEqual(harness.modelSelectionAttempts, []);
	assert.deepEqual(harness.thinkingSelections, []);
	assert.deepEqual(harness.confirmations, []);
	assert.deepEqual(harness.usageRecords, []);
});

it("read-only policy tool fails safely without exposing parser details", async () => {
	const harness = await createRouterHarness({});
	const result = await harness.invokeTool("model_policy_evidence", { models: ["opus"] });
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /1..32 exact provider\/model identities/);
	assert.equal(result.details, undefined);
});

it("policy command queries fresh global evidence without routing or consent side effects", async () => {
	const harness = await createRouterHarness({}, { modelPolicies: { "provider/paid": { metered: true, consent: "allow" } } });
	await harness.invokeCommand("model-tier", "policy provider/paid");
	assert.match(harness.notifications.at(-1)!, /^\{/, "policy command must return evidence, not usage help");
	assert.equal(JSON.parse(harness.notifications.at(-1)!).policies[0].consentPolicy, "allow");
	harness.setModelPolicies({ "provider/paid": { metered: true, consent: "ask" } });
	await harness.invokeCommand("model-tier", "policy provider/paid");
	assert.equal(JSON.parse(harness.notifications.at(-1)!).policies[0].consentPolicy, "ask");
	await harness.invokeCommand("model-tier", "policy opus");
	assert.match(harness.notifications.at(-1)!, /1..32 exact provider\/model identities/);
	assert.deepEqual(harness.modelSelectionAttempts, []);
	assert.deepEqual(harness.thinkingSelections, []);
	assert.deepEqual(harness.confirmations, []);
	assert.deepEqual(harness.usageRecords, []);
});

function lastRouteDecision(harness: RouterHarness): RouteDecisionRecord {
	const status = harness.notifications.at(-1);
	assert.ok(status, "expected /model-tier status output");
	const line = status.split("\n").find((entry) => entry.startsWith("last route decision: "));
	assert.ok(line, "expected a normalized route-decision record in status output");
	return JSON.parse(line.slice("last route decision: ".length)) as RouteDecisionRecord;
}

describe("first implicit route", () => {
	const skills = {
		scan: { tier: "economy", rank: 10, effort: "medium" },
		build: { tier: "standard", rank: 20, effort: "high" },
		audit: { tier: "premium", rank: 40, effort: "xhigh" },
	};

	it("downshifts a default standard baseline to economy with skill effort and restores both", async () => {
		const harness = await createRouterHarness(skills, {
			initialModel: model("provider", "standard"), initialThinking: "high",
		});
		await harness.loadSkillsForTurn("scan");
		await harness.readSkill("scan");
		assert.deepEqual(harness.modelSelections, ["provider/economy"]);
		assert.deepEqual(harness.thinkingSelections, ["medium"]);
		assert.deepEqual(harness.confirmations, []);
		await harness.invokeCommand("model-tier", "status");
		assert.match(harness.notifications.at(-1)!, /implicit baseline policy: downshift/);
		assert.equal(lastRouteDecision(harness).reason, "initial-downshift");
		assert.equal(lastRouteDecision(harness).effectiveTier, "economy");
		assert.equal(lastRouteDecision(harness).restoration, "pending");
		assert.deepEqual(lastRouteDecision(harness).warnings, []);
		await harness.emit("message_end", { message: assistantMessage("provider", "economy") });
		assert.equal(harness.usageRecords[0]?.tier, "economy");
		assert.equal(harness.usageRecords[0]?.thinking, "medium");
		await harness.emit("agent_settled");
		assert.deepEqual(harness.modelSelections, ["provider/economy", "provider/standard"]);
		assert.deepEqual(harness.thinkingSelections, ["medium", "high"]);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).restoration, "restored");
	});

	it("retains a premium baseline under floor policy without owning restoration", async () => {
		const harness = await createRouterHarness(skills, { initialThinking: "xhigh", implicitBaselinePolicy: "floor" });
		await harness.selectManually(model("provider", "premium"));
		await harness.loadSkillsForTurn("build");
		await harness.readSkill("build");

		assert.equal(harness.ctx.model.id, "premium");
		assert.equal(harness.ctx.thinkingLevel, "xhigh");
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.deepEqual(harness.thinkingSelections, []);
		assert.deepEqual(harness.confirmations, []);
		assert.deepEqual(harness.notificationEvents.at(-1), {
			message: "model-tier: kept provider/premium (thinking:xhigh) — baseline premium above standard for build",
			type: "info",
		});
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "baseline-retain-lower");
		assert.equal(lastRouteDecision(harness).effectiveTier, "(baseline)");
		assert.equal(lastRouteDecision(harness).restoration, "not-applicable");
		assert.deepEqual(lastRouteDecision(harness).warnings, []);
		assert.match(harness.notifications.at(-1)!, /active tier: \(none\)/);
		assert.match(harness.notifications.at(-1)!, /warnings: \(none\)/);

		await harness.emit("message_end", { message: assistantMessage("provider", "premium") });
		await harness.emit("agent_settled");
		assert.deepEqual(harness.usageRecords, []);
		assert.deepEqual(harness.modelSelectionAttempts, []);
	});

	it("retains an equal-rank baseline without drawing or raising thinking", async () => {
		let draws = 0;
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 20, effort: "xhigh", selection: "weighted-random", candidates: [
				{ model: "provider/standard", metered: false, weight: 1 },
				{ model: "provider/peer", metered: false, weight: 1 },
			] },
		}, { initialModel: model("provider", "peer"), random: () => { draws++; return 0; } });
		await harness.loadSkillsForTurn("build");
		await harness.readSkill("build");

		assert.equal(harness.ctx.model.id, "peer");
		assert.equal(harness.ctx.thinkingLevel, "low");
		assert.equal(draws, 0);
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.deepEqual(harness.notificationEvents.at(-1), {
			message: "model-tier: kept provider/peer (thinking:low) — already standard for build",
			type: "info",
		});
		assert.doesNotMatch(harness.notifications.at(-1)!, /explicit \/skill:/);
		await harness.readSkill("build");
		assert.equal(
			harness.notificationEvents.filter(({ message }) => message.startsWith("model-tier: kept ")).length,
			1,
		);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "baseline-retain-equal");
		assert.deepEqual(lastRouteDecision(harness).warnings, []);
	});

	for (const rank of [20, 40]) {
		for (const invalid of ["selection", "weight"]) {
			it(`warns about invalid ${invalid} before retaining a rank-${rank} baseline`, async () => {
				let draws = 0;
				const harness = await createRouterHarness({
					...skills,
					peer: { tier: "peer", rank },
				}, {
					initialModel: model("provider", "peer"),
					initialThinking: "max",
					implicitBaselinePolicy: "floor",
					random: () => { draws++; return 0; },
				});
				harness.setTierRoute("standard", {
					rank: 20,
					thinking: "high",
					selection: invalid === "selection" ? "invalid" : "weighted-random",
					candidates: [{ model: "provider/standard", metered: false, weight: invalid === "weight" ? 0 : 1 }],
				});
				await harness.invokeCommand("model-tier", "reload");
				await harness.loadSkillsForTurn("build");
				await harness.readSkill("build");

				assert.deepEqual(harness.notificationEvents.at(-1), {
					message: "model-tier: invalid configuration disabled routing for standard; see /model-tier status config warnings; retained provider/peer",
					type: "warning",
				});
				await harness.readSkill("build");
				assert.equal(harness.notificationEvents.filter(({ message }) => message.includes("invalid configuration disabled routing")).length, 1);
				assert.equal(harness.notificationEvents.some(({ message }) => message.startsWith("model-tier: kept ")), false);
				await harness.invokeCommand("model-tier", "status");
				assert.equal(lastRouteDecision(harness).reason, "invalid-tier-configuration");
				assert.equal(lastRouteDecision(harness).restoration, "not-applicable");
				assert.match(lastRouteDecision(harness).warnings.join("\n"), /invalid configuration disabled routing/);
				await harness.emit("agent_settled");
				assert.equal(draws, 0);
				assert.deepEqual(harness.modelSelectionAttempts, []);
				assert.deepEqual(harness.thinkingSelections, []);
				assert.deepEqual(harness.confirmations, []);
				assert.equal(harness.ctx.model.id, "peer");
				assert.equal(harness.ctx.thinkingLevel, "max");
			});
		}
	}

	it("retains an unconfigured baseline without inferring rank from its name", async () => {
		const harness = await createRouterHarness(skills, {
			initialModel: model("unconfigured", "economy"), initialThinking: "max",
		});
		await harness.loadSkillsForTurn("build", "audit");
		await harness.readSkill("build");
		await harness.readSkill("audit");

		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.deepEqual(harness.thinkingSelections, []);
		assert.equal(harness.notificationEvents.at(-1)?.type, "warning");
		assert.equal(harness.notificationEvents.at(-1)?.message,
			"model-tier: current model unconfigured/economy is not enabled in any valid tier; kept it (thinking:max) while reading audit. Use /skill:audit to request routing.");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "baseline-unknown");
		assert.match(lastRouteDecision(harness).warnings.join("\n"), /not enabled in any valid tier/);
	});

	it("retains a baseline whose ranks lie on both sides of the requested tier", async () => {
		const harness = await createRouterHarness({
			...skills,
			other: { tier: "other", rank: 10, candidates: [{ model: "provider/premium", metered: false }] },
		}, { initialModel: model("provider", "premium") });
		await harness.loadSkillsForTurn("build");
		await harness.readSkill("build");

		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.equal(harness.notificationEvents.at(-1)?.type, "warning");
		assert.equal(harness.notificationEvents.at(-1)?.message,
			"model-tier: current model provider/premium belongs to tiers ranked both above and below standard (premium, other); kept it (thinking:low) while reading build. Use /skill:build to request routing.");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "baseline-ambiguous");
	});

	describe("baseline in several tiers at different ranks", () => {
		const shared = { model: "provider/shared", metered: false };
		const sharedIn = (...tiers: string[]) => Object.fromEntries(Object.entries(skills).map(([name, skill]) => [
			name,
			tiers.includes(skill.tier)
				? { ...skill, candidates: [{ model: `provider/${skill.tier}`, metered: false }, shared] }
				: skill,
		]));

		for (const [skill, tier] of [["build", "standard"], ["audit", "premium"]] as const) {
			it(`retains it without drawing when it already belongs to the requested ${tier} tier`, async () => {
				let draws = 0;
				const harness = await createRouterHarness(sharedIn("standard", "premium"), {
					initialModel: model("provider", "shared"), initialThinking: "medium", random: () => { draws++; return 0; },
				});
				await harness.loadSkillsForTurn(skill);
				await harness.readSkill(skill);

				assert.equal(draws, 0);
				assert.deepEqual(harness.modelSelectionAttempts, []);
				assert.deepEqual(harness.thinkingSelections, []);
				assert.deepEqual(harness.notificationEvents.at(-1), {
					message: `model-tier: kept provider/shared (thinking:medium) — already ${tier} for ${skill}`,
					type: "info",
				});
				await harness.invokeCommand("model-tier", "status");
				assert.equal(lastRouteDecision(harness).reason, "baseline-retain-equal");
				assert.deepEqual(lastRouteDecision(harness).warnings, []);
			});
		}

		it("upgrades through the usual route when every membership ranks below the requested tier", async () => {
			const harness = await createRouterHarness(sharedIn("economy", "standard"), {
				initialModel: model("provider", "shared"), initialThinking: "max",
			});
			await harness.loadSkillsForTurn("audit");
			await harness.readSkill("audit");

			assert.deepEqual(harness.modelSelections, ["provider/premium"]);
			assert.equal(harness.ctx.thinkingLevel, "max");
			await harness.invokeCommand("model-tier", "status");
			assert.equal(lastRouteDecision(harness).reason, "initial");
		});

		it("downshifts when every membership ranks above the requested tier", async () => {
			const harness = await createRouterHarness(sharedIn("standard", "premium"), {
				initialModel: model("provider", "shared"), initialThinking: "xhigh",
			});
			await harness.loadSkillsForTurn("scan");
			await harness.readSkill("scan");

			assert.deepEqual(harness.modelSelections, ["provider/economy"]);
			assert.equal(harness.ctx.thinkingLevel, "medium");
			await harness.invokeCommand("model-tier", "status");
			assert.equal(lastRouteDecision(harness).reason, "initial-downshift");
		});

		it("retains it under floor policy when every membership ranks above the requested tier", async () => {
			const harness = await createRouterHarness(sharedIn("standard", "premium"), {
				initialModel: model("provider", "shared"), implicitBaselinePolicy: "floor",
			});
			await harness.loadSkillsForTurn("scan");
			await harness.readSkill("scan");

			assert.deepEqual(harness.modelSelectionAttempts, []);
			assert.deepEqual(harness.notificationEvents.at(-1), {
				message: "model-tier: kept provider/shared (thinking:low) — baseline standard, premium above economy for scan",
				type: "info",
			});
			await harness.invokeCommand("model-tier", "status");
			assert.equal(lastRouteDecision(harness).reason, "baseline-retain-lower");
		});

		it("ignores a disabled membership that would otherwise match the requested tier", async () => {
			const harness = await createRouterHarness(sharedIn("economy", "premium"), {
				initialModel: model("provider", "shared"),
			});
			harness.setTierRoute("standard", {
				rank: 20, thinking: "high",
				candidates: [{ model: "provider/standard", metered: false }, { ...shared, enabled: false }],
			});
			await harness.invokeCommand("model-tier", "reload");
			await harness.loadSkillsForTurn("build");
			await harness.readSkill("build");

			assert.deepEqual(harness.modelSelectionAttempts, []);
			await harness.invokeCommand("model-tier", "status");
			assert.equal(lastRouteDecision(harness).reason, "baseline-ambiguous");
		});
	});

	it("accepts multiple baseline memberships when all have the same rank", async () => {
		const harness = await createRouterHarness({
			...skills,
			other: { tier: "other", rank: 20, candidates: [{ model: "provider/standard", metered: false }] },
		}, { initialModel: model("provider", "standard"), initialThinking: "max" });
		await harness.loadSkillsForTurn("audit");
		await harness.readSkill("audit");

		assert.deepEqual(harness.modelSelections, ["provider/premium"]);
		assert.equal(harness.ctx.thinkingLevel, "max");
	});

	for (const disabled of ["candidate", "tier"] as const) {
		it(`does not use a disabled ${disabled} to classify the baseline`, async () => {
			const harness = await createRouterHarness({
				...skills,
				other: { tier: "other", rank: 10, candidates: [{ model: "provider/excluded", metered: false }] },
			}, { initialModel: model("provider", "excluded") });
			harness.setTierRoute("other", {
				rank: 10, thinking: "high", selection: disabled === "tier" ? "invalid" : "first-available",
				candidates: [{ model: "provider/excluded", metered: false, enabled: disabled !== "candidate" }],
			});
			await harness.invokeCommand("model-tier", "reload");
			await harness.loadSkillsForTurn("build");
			await harness.readSkill("build");

			assert.deepEqual(harness.modelSelectionAttempts, []);
			await harness.invokeCommand("model-tier", "status");
			assert.equal(lastRouteDecision(harness).reason, "baseline-unknown");
		});
	}

	it("allows a later upgrade after retaining a baseline and restores its original thinking", async () => {
		const harness = await createRouterHarness(skills, {
			initialModel: model("provider", "standard"), initialThinking: "max",
		});
		await harness.loadSkillsForTurn("build", "audit");
		await harness.readSkill("build");
		await harness.readSkill("audit");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/premium"]);
		assert.equal(harness.ctx.thinkingLevel, "max");

		await harness.emit("agent_settled");
		assert.equal(harness.ctx.model.id, "standard");
		assert.equal(harness.ctx.thinkingLevel, "max");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/premium", "provider/standard"]);
	});

	it("preserves baseline thinking requests through clamping and a later upgrade", async () => {
		const harness = await createRouterHarness(skills, {
			initialThinking: "max",
			clampThinking: (level, id) => id === "standard" && level === "max" ? "high" : level,
		});
		await harness.loadSkillsForTurn("build", "audit");
		await harness.readSkill("build");
		await harness.readSkill("audit");
		assert.deepEqual(harness.thinkingSelections, ["high", "max"]);
	});

	it("leaves baseline thinking untouched when an upgrade is unavailable or cannot switch", async () => {
		for (const unavailable of [true, false]) {
			const harness = await createRouterHarness({
				build: { ...skills.build, available: !unavailable },
			}, { initialThinking: "max", setModelResults: { "provider/standard": [false] } });
			await harness.loadSkillsForTurn("build");
			await harness.readSkill("build");
			await harness.emit("agent_settled");
			assert.deepEqual(harness.modelSelections, []);
			assert.deepEqual(harness.thinkingSelections, []);
			assert.equal(harness.ctx.thinkingLevel, "max");
			assert.equal(harness.notificationEvents.at(-1)?.type, "warning");
			assert.match(harness.notificationEvents.at(-1)?.message ?? "", unavailable ? /no available candidate/ : /could not select/);
		}
	});

	it("keeps the first explicit route authoritative over a higher or unknown baseline", async () => {
		for (const baseline of [model("provider", "premium"), model("unknown", "model")]) {
			const harness = await createRouterHarness(skills, { initialModel: baseline, initialThinking: "max" });
			await harness.invokeSkill("build");
			assert.equal(harness.ctx.model.id, "standard");
			assert.equal(harness.ctx.thinkingLevel, "high");
			await harness.emit("agent_settled");
			assert.equal(harness.ctx.model, baseline);
			assert.equal(harness.ctx.thinkingLevel, "max");
		}
	});
});

describe("implicit downshift safeguards", () => {
	const skills = {
		scan: { tier: "economy", rank: 10, effort: "medium" },
		build: { tier: "standard", rank: 20, effort: "high" },
		audit: { tier: "premium", rank: 40, effort: "xhigh" },
	};

	it("makes one weighted downshift draw from spend-eligible candidates", async () => {
		let draws = 0;
		const harness = await createRouterHarness({
			...skills,
			scan: { ...skills.scan, selection: "weighted-random", candidates: [
				{ model: "provider/unknown", weight: 100 },
				{ model: "provider/ask", metered: true, weight: 100 },
				{ model: "provider/allowed", weight: 1 },
			] },
		}, {
			initialModel: model("provider", "standard"), initialThinking: "high",
			modelPolicies: { "provider/allowed": { metered: true, consent: "allow" } },
			random: () => { draws++; return 0; },
		});
		await harness.loadSkillsForTurn("scan");
		await harness.readSkill("scan");
		assert.equal(draws, 1);
		assert.deepEqual(harness.confirmations, []);
		assert.deepEqual(harness.modelSelections, ["provider/allowed"]);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).consentBasis, "configured");
		assert.deepEqual(lastRouteDecision(harness).selectionPool, [{ model: "provider/allowed", weight: 1 }]);
	});

	for (const metered of [true, undefined]) {
		it(`skips ${metered ? "metered-ask" : "unknown-cost"} first-available downshifts without fallback or repeated warnings`, async () => {
			const harness = await createRouterHarness({
				...skills,
				scan: { ...skills.scan, candidates: [
					{ model: "provider/economy", metered },
					{ model: "provider/free", metered: false },
				] },
			}, { initialModel: model("provider", "standard"), initialThinking: "high" });
			await harness.loadSkillsForTurn("scan");
			await harness.readSkill("scan");
			await harness.readSkill("scan");
			assert.equal(harness.notifications.filter((line) => line.includes("implicit skill reads do not prompt")).length, 1);
			await harness.invokeCommand("model-tier", "status");
			assert.equal(lastRouteDecision(harness).reason, `${metered ? "metered" : "unknown-cost"}-implicit-skip`);
			assert.equal(lastRouteDecision(harness).restoration, "not-applicable");
			await harness.emit("agent_settled");
			assert.deepEqual(harness.confirmations, []);
			assert.deepEqual(harness.modelSelectionAttempts, []);
			assert.deepEqual(harness.thinkingSelections, []);
			assert.equal(harness.ctx.thinkingLevel, "high");
		});
	}

	for (const unavailable of [true, false]) {
		it(`retains original thinking after ${unavailable ? "unavailable" : "failed"} downshift selection without retrying`, async () => {
			let draws = 0;
			const harness = await createRouterHarness({
				...skills,
				scan: { ...skills.scan, available: !unavailable, selection: "weighted-random", candidates: [
					{ model: "provider/economy", metered: false, weight: 1 },
					{ model: "provider/alternative", metered: false, weight: 1 },
				] },
			}, {
				initialModel: model("provider", "standard"), initialThinking: "high",
				setModelResults: { "provider/economy": [false] }, random: () => { draws++; return 0; },
			});
			await harness.loadSkillsForTurn("scan");
			await harness.readSkill("scan");
			await harness.invokeCommand("model-tier", "status");
			assert.equal(lastRouteDecision(harness).reason, unavailable ? "no-eligible-candidate" : "model-switch-failed");
			assert.equal(lastRouteDecision(harness).restoration, "not-applicable");
			await harness.emit("agent_settled");
			assert.equal(draws, unavailable ? 0 : 1);
			assert.deepEqual(harness.modelSelectionAttempts, unavailable ? [] : ["provider/economy"]);
			assert.deepEqual(harness.modelSelections, []);
			assert.deepEqual(harness.thinkingSelections, []);
			assert.equal(harness.ctx.thinkingLevel, "high");
		});
	}

	it("uses tier thinking when a downward skill omits effort", async () => {
		const harness = await createRouterHarness({ ...skills, scan: { tier: "economy", rank: 10 } }, {
			initialModel: model("provider", "standard"), initialThinking: "max",
		});
		await harness.loadSkillsForTurn("scan");
		await harness.readSkill("scan");
		assert.deepEqual(harness.thinkingSelections, ["high"]);
	});

	it("retains the downward skill thinking request through clamping and nested upgrades", async () => {
		const harness = await createRouterHarness({
			...skills, scan: { ...skills.scan, effort: "xhigh" },
		}, {
			initialModel: model("provider", "premium"), initialThinking: "max",
			clampThinking: (level, id) => id === "economy" ? "off" : level,
		});
		await harness.loadSkillsForTurn("scan", "build");
		await harness.readSkill("scan");
		await harness.invokeCommand("model-tier", "status");
		assert.match(harness.notifications.at(-1)!, /requested thinking: xhigh/);
		await harness.readSkill("build");
		assert.deepEqual(harness.thinkingSelections, ["off", "xhigh"]);
		await harness.emit("agent_settled");
		assert.equal(harness.ctx.thinkingLevel, "max");
	});

	it("does not downshift an active route for nested or queued skills", async () => {
		const harness = await createRouterHarness(skills, {
			initialModel: model("provider", "premium"), initialThinking: "max",
		});
		await harness.loadSkillsForTurn("build", "scan");
		await harness.readSkill("build");
		harness.setIdle(false);
		await harness.invokeSkill("scan", { streamingBehavior: "steer" });
		await harness.invokeSkill("scan", { streamingBehavior: "followUp" });
		await harness.readSkill("scan");
		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.deepEqual(harness.thinkingSelections, ["high"]);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "retain-lower");
		assert.equal(lastRouteDecision(harness).effectiveTier, "standard");
		harness.setIdle(true);
		await harness.emit("agent_settled");
		assert.equal(harness.ctx.model.id, "premium");
		assert.equal(harness.ctx.thinkingLevel, "max");
	});

	it("preserves an idle manual model choice with off until routing is reenabled", async () => {
		const harness = await createRouterHarness(skills, { initialThinking: "max" });
		await harness.invokeCommand("model-tier", "off");
		await harness.selectManually(model("provider", "premium"));
		await harness.loadSkillsForTurn("scan");
		await harness.readSkill("scan");
		await harness.invokeSkill("scan");
		await harness.emit("agent_settled");
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.deepEqual(harness.thinkingSelections, []);
		assert.equal(harness.ctx.model.id, "premium");
		assert.equal(harness.ctx.thinkingLevel, "max");
		await harness.invokeCommand("model-tier", "on");
		await harness.loadSkillsForTurn("scan");
		await harness.readSkill("scan");
		assert.deepEqual(harness.modelSelections, ["provider/economy"]);
	});

	it("leaves a manual override made during downshift selection authoritative", async () => {
		const harness = await createRouterHarness(skills, {
			initialModel: model("provider", "standard"), initialThinking: "high",
			onSetModel: async () => { await harness.selectManually(model("provider", "manual")); },
		});
		await harness.loadSkillsForTurn("scan");
		await harness.readSkill("scan");
		await harness.emit("message_end", { message: assistantMessage("provider", "manual") });
		await harness.emit("agent_settled");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/economy"]);
		assert.deepEqual(harness.thinkingSelections, []);
		assert.deepEqual(harness.usageRecords, []);
		assert.equal(harness.ctx.model.id, "manual");
	});

	it("blocks additional downshifts while restoration is owed and retries the original baseline", async () => {
		const harness = await createRouterHarness(skills, {
			initialModel: model("provider", "premium"), initialThinking: "max",
			setModelResults: { "provider/premium": [false, false, true] },
		});
		await harness.loadSkillsForTurn("build", "scan");
		await harness.readSkill("build");
		await harness.emit("agent_settled");
		await harness.loadSkillsForTurn("scan");
		await harness.readSkill("scan");
		assert.match(harness.notifications.join("\n"), /skipped scan while restoration.*owed/);
		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		await harness.emit("agent_settled");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard", "provider/premium", "provider/premium", "provider/premium"]);
		assert.equal(harness.ctx.model.id, "premium");
		assert.equal(harness.ctx.thinkingLevel, "max");
	});
});

describe("manual selection authority", () => {
	const skills = { audit: { tier: "premium", rank: 40, effort: "xhigh" } };

	it("stops routing after a manual selection during a turn before any routed run exists", async () => {
		const harness = await createRouterHarness(skills, { initialModel: model("provider", "manual") });
		await harness.loadSkillsForTurn("audit");
		harness.setIdle(false);
		await harness.selectManually(model("provider", "original"));
		await harness.readSkill("audit");
		assert.deepEqual(harness.modelSelectionAttempts, []);
		await harness.invokeCommand("model-tier", "status");
		assert.match(harness.notifications.at(-1)!, /manual model override: true/);

		harness.setIdle(true);
		await harness.emit("agent_settled");
		await harness.loadSkillsForTurn("audit");
		await harness.readSkill("audit");
		assert.deepEqual(harness.modelSelections, ["provider/premium"]);
	});

	it("uses an idle manual selection as the next baseline rather than a permanent lock", async () => {
		const harness = await createRouterHarness(skills, { initialModel: model("provider", "manual") });
		await harness.selectManually(model("provider", "original"));
		await harness.loadSkillsForTurn("audit");
		await harness.readSkill("audit");
		assert.deepEqual(harness.modelSelections, ["provider/premium"]);
	});

	it("does not route over a manual selection made while initial consent is pending", async () => {
		const harness = await createRouterHarness({ audit: { ...skills.audit, metered: true } }, {
			onConfirm: async () => { await harness.selectManually(model("provider", "manual")); },
		});
		await harness.invokeSkill("audit");
		assert.equal(harness.confirmations.length, 1);
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.deepEqual(harness.thinkingSelections, []);
		await harness.emit("agent_settled");
		assert.equal(harness.ctx.model.id, "manual");
	});

	it("does not route over a manual selection made while nested consent is pending", async () => {
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 20 }, audit: { ...skills.audit, metered: true },
		}, { onConfirm: async () => { await harness.selectManually(model("provider", "manual")); } });
		await harness.invokeSkill("build");
		await harness.invokeSkill("audit");
		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.deepEqual(harness.thinkingSelections, ["high"]);
		await harness.emit("agent_settled");
		assert.equal(harness.ctx.model.id, "manual");
	});

	it("does not claim routing or change thinking after another selection during a model switch", async () => {
		const harness = await createRouterHarness(skills, {
			onSetModel: async () => { await harness.selectManually(model("provider", "manual")); },
		});
		await harness.invokeSkill("audit");
		assert.deepEqual(harness.thinkingSelections, []);
		await harness.emit("message_end", { message: assistantMessage("provider", "manual") });
		await harness.emit("agent_settled");
		assert.deepEqual(harness.usageRecords, []);
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/premium"]);
		assert.equal(harness.ctx.model.id, "manual");
	});

	it("does not restore thinking over another selection during restoration", async () => {
		const harness = await createRouterHarness(skills, {
			onSetModel: async (target) => {
				if (target.id === "original") await harness.selectManually(model("provider", "manual"));
			},
		});
		await harness.invokeSkill("audit");
		await harness.emit("agent_settled");
		assert.deepEqual(harness.thinkingSelections, ["xhigh"]);
		assert.equal(harness.ctx.model.id, "manual");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).restoration, "cancelled-by-manual-override");
	});
});

describe("extension lifecycle", () => {
	it("routes economy, standard, and premium while honoring declared effort", async () => {
		const harness = await createRouterHarness({
			scan: { tier: "economy", rank: 10, effort: "low" },
			build: { tier: "standard", rank: 20, effort: "high" },
			review: { tier: "premium", rank: 40, effort: "xhigh" },
		});

		await harness.invokeSkill("scan");
		await harness.invokeSkill("build");
		await harness.invokeSkill("review");

		assert.deepEqual(harness.modelSelections, ["provider/economy", "provider/standard", "provider/premium"]);
		assert.deepEqual(harness.thinkingSelections, ["low", "high", "xhigh"]);
	});

	it("stages explicit routing until the expanded skill starts, then restores after settlement", async () => {
		const harness = await createRouterHarness({ review: { tier: "standard", rank: 20, effort: "medium" } });
		await harness.stageSkill("review");
		assert.deepEqual(harness.modelSelections, []);

		await harness.startSkill("review");
		assert.deepEqual(harness.confirmations, []);
		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.equal(harness.ctx.model.id, "standard");
		assert.match(harness.notifications.join("\n"), /review → standard → provider\/standard \(thinking:medium\)/);
		await harness.invokeCommand("model-tier", "status");
		assert.deepEqual(lastRouteDecision(harness), {
			requestedTier: "standard",
			effectiveTier: "standard",
			candidate: { model: "provider/standard", metered: false },
			effectiveModel: { provider: "provider", model: "standard" },
			thinkingLevel: "medium",
			meteredClassification: false,
			consentPolicy: "not-needed",
			consentBasis: "not-needed",
			selectionPolicy: "first-available",
			selectionPool: [{ model: "provider/standard", weight: 1 }],
			candidateExclusions: [],
			reason: "initial",
			warnings: [],
			restoration: "pending",
		});

		await harness.emit("agent_settled");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).restoration, "restored");
		assert.deepEqual(harness.modelSelections, ["provider/standard", "provider/original"]);
		assert.deepEqual(harness.thinkingSelections, ["medium", "low"]);
		assert.match(harness.notifications.join("\n"), /restored provider\/original \(thinking:low\)/);
	});

	it("restores even when a legacy configuration opt-out is present", async () => {
		const harness = await createRouterHarness(
			{ review: { tier: "standard", rank: 20 } },
			{ legacyRestoreAfterRun: false },
		);
		await harness.invokeSkill("review");
		await harness.emit("agent_settled");

		assert.deepEqual(harness.modelSelections, ["provider/standard", "provider/original"]);
		assert.equal(harness.ctx.model.id, "original");
	});

	it("defers non-idle settlement and restores before the next run", async () => {
		const harness = await createRouterHarness(
			{ build: { tier: "standard", rank: 20 } },
			{ idle: false },
		);
		await harness.invokeSkill("build");
		await harness.emit("agent_settled");

		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard"]);
		assert.equal(harness.ctx.model.id, "standard");
		assert.match(harness.notifications.join("\n"), /deferred restoration of provider\/original while another run is active/);
		await harness.invokeCommand("model-tier", "status");
		assert.match(harness.notifications.join("\n"), /restoration owed: true/);

		await harness.emit("before_agent_start", { messageType: "user", prompt: "Continue unrelated work.", systemPromptOptions: { skills: [] } });

		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard", "provider/original"]);
		assert.equal(harness.ctx.model.id, "original");
	});

	it("retries a failed restoration before the next run", async () => {
		const harness = await createRouterHarness(
			{ build: { tier: "standard", rank: 20 } },
			{ setModelResults: { "provider/original": [false, true] } },
		);
		await harness.invokeSkill("build");
		await harness.emit("agent_settled");

		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard", "provider/original"]);
		assert.equal(harness.ctx.model.id, "standard");
		assert.match(harness.notifications.join("\n"), /could not restore provider\/original; will retry before the next run/);

		await harness.emit("before_agent_start", { messageType: "user", prompt: "Continue unrelated work.", systemPromptOptions: { skills: [] } });

		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard", "provider/original", "provider/original"]);
		assert.equal(harness.ctx.model.id, "original");
		assert.match(harness.notifications.join("\n"), /restored provider\/original/);
	});

	it("preserves owed attribution and blocks new routes until manual escape", async () => {
		const harness = await createRouterHarness(
			{
				build: { tier: "standard", rank: 20 },
				audit: { tier: "premium", rank: 40 },
			},
			{ setModelResults: { "provider/original": [false, false] } },
		);
		await harness.invokeSkill("build");
		await harness.emit("message_end", { message: assistantMessage("provider", "standard") });
		await harness.emit("agent_settled");
		await harness.invokeSkill("audit");
		await harness.emit("message_end", { message: assistantMessage("provider", "standard") });

		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard", "provider/original", "provider/original"]);
		assert.equal(harness.ctx.model.id, "standard");
		assert.match(harness.notifications.join("\n"), /skipped audit while restoration of provider\/original is owed/);
		assert.equal(harness.usageRecords.length, 2);
		assert.equal(harness.usageRecords[0]?.routeRunId, harness.usageRecords[1]?.routeRunId);
		assert.deepEqual(harness.usageRecords.map((record) => record.responseIndex), [1, 2]);

		await harness.selectManually(model("provider", "manual"));
		await harness.invokeSkill("audit");

		assert.equal(harness.ctx.model.id, "premium");
		assert.deepEqual(harness.modelSelections, ["provider/standard", "provider/premium"]);
	});

	it("retries owed restoration eagerly during shutdown even when the agent is not idle", async () => {
		const harness = await createRouterHarness(
			{ build: { tier: "standard", rank: 20 } },
			{ setModelResults: { "provider/original": [false, true] } },
		);
		await harness.invokeSkill("build");
		await harness.emit("agent_settled");
		harness.setIdle(false);
		await harness.emit("session_shutdown", { reason: "quit" });

		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard", "provider/original", "provider/original"]);
		assert.equal(harness.ctx.model.id, "original");
	});

	it("simulates configured setModel failures without changing the active model", async () => {
		const harness = await createRouterHarness(
			{ review: { tier: "standard", rank: 20 } },
			{ setModelResults: { "provider/standard": [false] } },
		);
		await harness.invokeSkill("review");

		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard"]);
		assert.deepEqual(harness.modelSelections, []);
		assert.equal(harness.ctx.model.id, "original");
		assert.match(harness.notifications.join("\n"), /could not select provider\/standard/);
	});

	it("requires and captures explicit metered confirmation without skill policy metadata", async () => {
		const harness = await createRouterHarness({
			review: { tier: "premium", rank: 40, metered: true },
		});
		await harness.invokeSkill("review");

		assert.equal(harness.confirmations.length, 1);
		assert.match(harness.confirmations[0]?.message ?? "", /review requests premium → provider\/premium/);
		assert.deepEqual(harness.modelSelections, ["provider/premium"]);
	});

	it("does not fall through to another candidate after metered consent is declined", async () => {
		const harness = await createRouterHarness(
			{
				review: {
					tier: "premium",
					rank: 40,
					selection: "weighted-random",
					candidates: [
						{ model: "provider/paid", metered: true, weight: 1 },
						{ model: "provider/free", metered: false, weight: 3 },
					],
				},
			},
			{ confirm: false, random: () => 0 },
		);
		await harness.invokeSkill("review");
		assert.equal(harness.confirmations.length, 1);
		assert.match(harness.confirmations[0]?.message ?? "", /provider\/paid/);
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.equal(harness.ctx.model.id, "original");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).selectionPolicy, "weighted-random");
		assert.deepEqual(lastRouteDecision(harness).selectionPool, [
			{ model: "provider/paid", weight: 1 },
			{ model: "provider/free", weight: 3 },
		]);
	});

	it("does not fall through a first-available tier after the first candidate is declined", async () => {
		const harness = await createRouterHarness(
			{
				review: {
					tier: "premium",
					rank: 40,
					candidates: [
						{ model: "provider/paid", metered: true },
						{ model: "provider/free", metered: false },
					],
				},
			},
			{ confirm: false },
		);

		await harness.invokeSkill("review");
		assert.equal(harness.confirmations.length, 1);
		assert.match(harness.confirmations[0]?.message ?? "", /provider\/paid/);
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.equal(harness.ctx.model.id, "original");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "metered-declined");
		assert.equal(lastRouteDecision(harness).selectionPolicy, "first-available");
		assert.deepEqual(lastRouteDecision(harness).selectionPool, [
			{ model: "provider/paid", weight: 1 },
			{ model: "provider/free", weight: 1 },
		]);
	});

	it("does not fall through after a weighted model switch fails", async () => {
		const harness = await createRouterHarness(
			{
				review: {
					tier: "premium",
					rank: 40,
					selection: "weighted-random",
					candidates: [
						{ model: "provider/paid", metered: true, weight: 1 },
						{ model: "provider/free", metered: false, weight: 3 },
					],
				},
			},
			{ random: () => 0, setModelResults: { "provider/paid": [false] } },
		);
		await harness.invokeSkill("review");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/paid"]);
		assert.deepEqual(harness.modelSelections, []);
		assert.equal(harness.ctx.model.id, "original");
	});

	it("filters metered ask candidates from implicit and headless weighted pools", async () => {
		const skill = {
			review: {
				tier: "premium",
				rank: 40,
				selection: "weighted-random" as const,
				candidates: [
					{ model: "provider/paid", metered: true, weight: 3 },
					{ model: "provider/free", metered: false, weight: 1 },
				],
			},
		};
		const implicit = await createRouterHarness(skill, { random: () => 0 });
		await implicit.loadSkillsForTurn("review");
		await implicit.readSkill("review");
		assert.deepEqual(implicit.confirmations, []);
		assert.deepEqual(implicit.modelSelections, ["provider/free"]);

		const headless = await createRouterHarness(skill, { hasUI: false, random: () => 0 });
		await headless.invokeSkill("review");
		assert.deepEqual(headless.confirmations, []);
		assert.deepEqual(headless.modelSelections, ["provider/free"]);

		const unknownCost = await createRouterHarness(
			{
				review: {
					tier: "project-weighted",
					rank: 40,
					project: true,
					selection: "weighted-random",
					candidates: [
						{ model: "provider/unknown", metered: false, weight: 3 },
						{ model: "provider/free", metered: false, weight: 1 },
					],
				},
			},
			{
				modelPolicies: { "provider/free": { metered: false } },
				random: () => 0,
			},
		);
		await unknownCost.loadSkillsForTurn("review");
		await unknownCost.readSkill("review");
		assert.deepEqual(unknownCost.confirmations, []);
		assert.deepEqual(unknownCost.modelSelections, ["provider/free"]);
		await unknownCost.invokeCommand("model-tier", "status");
		assert.deepEqual(lastRouteDecision(unknownCost).selectionPool, [{ model: "provider/free", weight: 1 }]);
		assert.equal(lastRouteDecision(unknownCost).meteredClassification, false);
		assert.equal(lastRouteDecision(unknownCost).consentPolicy, "not-needed");

		let draws = 0;
		const empty = await createRouterHarness(
			{
				review: {
					tier: "premium",
					rank: 40,
					selection: "weighted-random",
					candidates: [{ model: "provider/paid", metered: true, weight: 1 }],
				},
			},
			{ hasUI: false, random: () => { draws++; return 0; } },
		);
		await empty.invokeSkill("review");
		assert.equal(draws, 0);
		assert.deepEqual(empty.modelSelectionAttempts, []);
		empty.ctx.hasUI = true;
		await empty.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(empty).reason, "no-eligible-candidate");
		assert.deepEqual(lastRouteDecision(empty).selectionPool, []);
	});

	it("reports a disabled tier distinctly and keeps its config warning in status", async () => {
		let draws = 0;
		const harness = await createRouterHarness(
			{
				review: {
					tier: "standard",
					rank: 20,
					selection: "weighted-random",
					candidates: [{ model: "provider/free", metered: false, weight: 1 }],
				},
			},
			{ random: () => { draws++; return 0; } },
		);

		harness.setTierRoute("standard", {
			rank: 20,
			thinking: "high",
			selection: "weighted-random",
			candidates: [{ model: "provider/free", metered: false, weight: 0 }],
		});
		await harness.invokeCommand("model-tier", "reload");
		await harness.invokeSkill("review");

		assert.equal(draws, 0);
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.equal(harness.ctx.model.id, "original");
		assert.equal(harness.notificationEvents.at(-1)?.type, "warning");
		assert.match(harness.notificationEvents.at(-1)?.message ?? "", /invalid configuration disabled routing/);
		await harness.emit("agent_settled");

		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "invalid-tier-configuration");
		const status = harness.notifications.at(-1) ?? "";
		assert.match(status, /config warnings:.*weight must be an integer from 1 to 100; tier routing disabled/);
		assert.match(status, /warnings: \(none\)/);
	});

	it("honors global allow for explicit and implicit metered routes", async () => {
		const skills = { review: { tier: "premium", rank: 40, candidates: [{ model: "provider/premium" }] } };
		const options = { modelPolicies: { "provider/premium": { metered: true, consent: "allow" } } };
		const explicit = await createRouterHarness(skills, options);
		await explicit.invokeSkill("review");
		assert.deepEqual(explicit.confirmations, []);
		assert.deepEqual(explicit.modelSelections, ["provider/premium"]);
		await explicit.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(explicit).consentPolicy, "allow");
		assert.equal(lastRouteDecision(explicit).consentBasis, "configured");

		const implicit = await createRouterHarness(skills, options);
		await implicit.loadSkillsForTurn("review");
		await implicit.readSkill("review");
		assert.deepEqual(implicit.confirmations, []);
		assert.deepEqual(implicit.modelSelections, ["provider/premium"]);

		const headless = await createRouterHarness(skills, { ...options, hasUI: false });
		await headless.invokeSkill("review");
		assert.deepEqual(headless.confirmations, []);
		assert.deepEqual(headless.modelSelections, ["provider/premium"]);
	});

	it("applies one exact global model policy consistently across tiers", async () => {
		const harness = await createRouterHarness(
			{
				build: { tier: "standard", rank: 20, candidates: [{ model: "provider/shared" }] },
				audit: { tier: "premium", rank: 40, candidates: [{ model: "provider/shared" }] },
			},
			{ modelPolicies: { "provider/shared": { metered: true, consent: "allow" } } },
		);

		await harness.invokeSkill("build");
		await harness.invokeSkill("audit");
		assert.deepEqual(harness.confirmations, []);
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/shared", "provider/shared"]);
		await harness.invokeCommand("model-tier", "status");
		const decision = lastRouteDecision(harness);
		assert.equal(decision.requestedTier, "premium");
		assert.deepEqual(decision.candidate, { model: "provider/shared" });
		assert.equal(decision.meteredClassification, true);
		assert.equal(decision.consentPolicy, "allow");
		assert.equal(decision.consentBasis, "configured");
		assert.equal(decision.reason, "upgrade");
	});

	it("keeps globally allowed metered models disabled when implicit routing is off", async () => {
		const harness = await createRouterHarness(
			{ review: { tier: "premium", rank: 40, metered: true } },
			{
				modelPolicies: { "provider/premium": { metered: true, consent: "allow" } },
				routeImplicitSkillReads: false,
			},
		);
		await harness.loadSkillsForTurn("review");
		await harness.readSkill("review");
		assert.deepEqual(harness.modelSelectionAttempts, []);
	});

	it("applies reloaded consent only to later routes without changing the active route", async () => {
		const harness = await createRouterHarness(
			{
				build: { tier: "standard", rank: 20 },
				review: { tier: "premium", rank: 40, metered: true },
			},
			{ confirm: false },
		);
		await harness.invokeSkill("build");
		assert.equal(harness.ctx.model.id, "standard");

		harness.setModelPolicies({ "provider/premium": { metered: true, consent: "allow" } });
		await harness.invokeCommand("model-tier", "reload");
		assert.equal(harness.ctx.model.id, "standard");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard"]);

		await harness.invokeSkill("review");
		assert.equal(harness.confirmations.length, 0);
		assert.deepEqual(harness.modelSelections, ["provider/standard", "provider/premium"]);
	});

	it("uses reloaded weighted configuration for later independent draws", async () => {
		const harness = await createRouterHarness(
			{
				review: {
					tier: "standard",
					rank: 20,
					selection: "weighted-random",
					candidates: [
						{ model: "provider/a", metered: false, weight: 9 },
						{ model: "provider/b", metered: false, weight: 1 },
					],
				},
			},
			{ random: () => 0.5 },
		);
		await harness.invokeSkill("review");
		assert.equal(harness.ctx.model.id, "a");
		await harness.emit("agent_settled");

		harness.setTierRoute("standard", {
			rank: 20,
			thinking: "high",
			selection: "weighted-random",
			candidates: [
				{ model: "provider/a", metered: false, weight: 1 },
				{ model: "provider/b", metered: false, weight: 9 },
			],
		});
		await harness.invokeCommand("model-tier", "reload");
		await harness.invokeSkill("review");
		assert.equal(harness.ctx.model.id, "b");
	});

	it("fails closed for a project-only candidate claiming to be unmetered", async () => {
		const harness = await createRouterHarness(
			{ review: { tier: "private", rank: 30, metered: false, project: true } },
			{ confirm: true },
		);
		await harness.invokeSkill("review");
		assert.equal(harness.confirmations.length, 1);
		assert.match(harness.confirmations[0]?.message ?? "", /cost: unknown/);
		assert.deepEqual(harness.modelSelections, ["provider/private"]);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).meteredClassification, "unknown");
		assert.equal(lastRouteDecision(harness).consentPolicy, "ask");
		assert.equal(lastRouteDecision(harness).consentBasis, "confirmed");

		const implicit = await createRouterHarness(
			{ review: { tier: "private", rank: 30, metered: false, project: true } },
		);
		await implicit.loadSkillsForTurn("review");
		await implicit.readSkill("review");
		assert.deepEqual(implicit.confirmations, []);
		assert.deepEqual(implicit.modelSelectionAttempts, []);
		assert.match(implicit.notifications.join("\n"), /skipped unknown-cost provider\/private/);
	});

	it("simulates declined and unavailable metered confirmation", async () => {
		const skill = { review: { tier: "premium", rank: 40, metered: true, meteredPolicy: "unrecognised-policy" } };
		const declined = await createRouterHarness(skill, { confirm: false });
		await declined.invokeSkill("review");
		assert.equal(declined.confirmations.length, 1);
		assert.deepEqual(declined.modelSelectionAttempts, []);
		assert.equal(declined.ctx.model.id, "original");
		assert.match(declined.notifications.join("\n"), /declined metered provider\/premium/);
		await declined.invokeCommand("model-tier", "status");
		assert.deepEqual(lastRouteDecision(declined), {
			requestedTier: "premium",
			effectiveTier: "premium",
			candidate: { model: "provider/premium", metered: true },
			effectiveModel: { provider: "provider", model: "original" },
			thinkingLevel: "low",
			meteredClassification: true,
			consentPolicy: "ask",
			consentBasis: "declined",
			selectionPolicy: "first-available",
			selectionPool: [{ model: "provider/premium", weight: 1 }],
			candidateExclusions: [],
			reason: "metered-declined",
			warnings: ["declined metered provider/premium for premium"],
			restoration: "not-applicable",
		});

		const headless = await createRouterHarness(skill, { hasUI: false });
		await headless.invokeSkill("review");
		assert.deepEqual(headless.confirmations, []);
		assert.deepEqual(headless.modelSelectionAttempts, []);
		assert.equal(headless.ctx.model.id, "original");
	});

	it("routes an unmetered implicit skill only after its loaded file is read", async () => {
		const harness = await createRouterHarness({ review: { tier: "standard", rank: 20 } });
		await harness.loadSkillsForTurn("review");
		assert.deepEqual(harness.modelSelections, []);

		await harness.readSkill("review");
		assert.deepEqual(harness.confirmations, []);
		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
	});

	it("skips an initial metered implicit skill read without prompting or changing the model", async () => {
		const harness = await createRouterHarness({
			review: { tier: "premium", rank: 40, metered: true },
		});
		await harness.loadSkillsForTurn("review");

		await harness.readSkill("review");

		assert.deepEqual(harness.confirmations, []);
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.deepEqual(harness.thinkingSelections, []);
		assert.equal(harness.ctx.model.id, "original");
		assert.match(harness.notifications.join("\n"), /implicit skill reads do not prompt/);
	});

	it("skips a nested metered implicit skill read without prompting or changing the active route", async () => {
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 20 },
			audit: { tier: "premium", rank: 40, effort: "xhigh", metered: true, meteredPolicy: "ask-above-standard" },
			quick: { tier: "economy", rank: 10 },
		});
		await harness.invokeSkill("build");
		await harness.loadSkillsForTurn("audit");

		await harness.readSkill("audit");

		assert.deepEqual(harness.confirmations, []);
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard"]);
		assert.deepEqual(harness.thinkingSelections, ["high", "xhigh"]);
		assert.equal(harness.ctx.model.id, "standard");
		assert.match(harness.notifications.join("\n"), /implicit skill reads do not prompt/);

		await harness.invokeSkill("quick");
		await harness.invokeCommand("model-tier", "status");
		assert.deepEqual(lastRouteDecision(harness).candidate, { model: "provider/standard", metered: false });
		assert.equal(lastRouteDecision(harness).meteredClassification, false);
		assert.equal(lastRouteDecision(harness).consentPolicy, "not-needed");
	});

	it("retains the active model and raises thinking after a nested explicit route is declined", async () => {
		const harness = await createRouterHarness(
			{
				build: { tier: "standard", rank: 20, effort: "medium" },
				audit: { tier: "premium", rank: 40, effort: "xhigh", metered: true },
			},
			{ confirm: false },
		);

		await harness.invokeSkill("build");
		await harness.invokeSkill("audit");
		assert.equal(harness.confirmations.length, 1);
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard"]);
		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.deepEqual(harness.thinkingSelections, ["medium", "xhigh"]);
		assert.equal(harness.ctx.model.id, "standard");

		await harness.invokeCommand("model-tier", "status");
		const decision = lastRouteDecision(harness);
		assert.equal(decision.requestedTier, "premium");
		assert.equal(decision.effectiveTier, "standard");
		assert.equal(decision.thinkingLevel, "xhigh");
		assert.equal(decision.consentBasis, "declined");
		assert.equal(decision.reason, "metered-declined");
		assert.equal(decision.restoration, "pending");
	});

	it("discards stale routes when a later input handler changes the request", async () => {
		const harness = await createRouterHarness({ review: { tier: "standard", rank: 20 } });
		await harness.stageSkill("review");
		await harness.emit("before_agent_start", { messageType: "user", prompt: "A later input handler changed the request", systemPromptOptions: { skills: [] } });

		assert.deepEqual(harness.modelSelections, []);
	});

	it("keeps the active route when a skill is queued during streaming", async () => {
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 20 },
			audit: { tier: "premium", rank: 40 },
		});
		await harness.invokeSkill("build");
		await harness.stageSkill("audit", { streamingBehavior: "followUp" });

		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.equal(harness.ctx.model.id, "standard");
		assert.match(harness.notifications.join("\n"), /skipped routing queued \/skill:audit/);

		await harness.emit("agent_settled");
		assert.equal(harness.ctx.model.id, "original");
	});

	it("reports computed candidate exclusions in route status", async () => {
		const harness = await createRouterHarness({
			build: {
				tier: "standard",
				rank: 20,
				candidates: [
					{ model: "provider/disabled", metered: false, enabled: false },
					{ model: "provider/standard", metered: false },
				],
			},
			missing: { tier: "unavailable", rank: 30, available: false },
		});

		await harness.invokeSkill("build");
		await harness.invokeCommand("model-tier", "status");
		assert.deepEqual(lastRouteDecision(harness).candidateExclusions, [
			{ model: "provider/disabled", reason: "disabled" },
		]);

		await harness.emit("agent_settled");
		await harness.invokeSkill("missing");
		await harness.invokeCommand("model-tier", "status");
		assert.deepEqual(lastRouteDecision(harness).candidateExclusions, [
			{ model: "provider/unavailable", reason: "not-available" },
		]);
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard", "provider/original"]);
	});

	it("skips workspace-disabled candidates and reports the rule", async () => {
		const harness = await createRouterHarness({
			build: {
				tier: "standard",
				rank: 20,
				candidates: [
					{ model: "provider/denied", metered: false },
					{ model: "provider/standard", metered: false },
				],
			},
		});
		harness.writeDisabledModels({
			version: 1,
			rules: [{ id: "work", roots: [harness.cwd], models: ["provider/denied"], reason: "not licensed here" }],
		});

		await harness.invokeSkill("build");
		await harness.invokeCommand("model-tier", "status");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard"]);
		assert.deepEqual(lastRouteDecision(harness).candidateExclusions, [
			{ model: "provider/denied", reason: "disabled-by-policy", detail: "work: not licensed here" },
		]);
		assert.match(harness.notifications.at(-1) ?? "", /disabled models: .*disabled-models\.json \(matched rules: work\)/);
	});

	it("removes disabled candidates from a weighted pool and stops when every candidate is disabled", async () => {
		const harness = await createRouterHarness({
			build: {
				tier: "standard",
				rank: 20,
				selection: "weighted-random",
				candidates: [
					{ model: "provider/denied", metered: false, weight: 100 },
					{ model: "provider/allowed", metered: false, weight: 1 },
				],
			},
		}, { random: () => 0 });
		const deny = (models: string[]) => harness.writeDisabledModels({ version: 1, rules: [{ id: "work", roots: [harness.cwd], models }] });
		deny(["provider/denied"]);
		await harness.invokeSkill("build");
		await harness.invokeCommand("model-tier", "status");
		assert.deepEqual(lastRouteDecision(harness).selectionPool, [{ model: "provider/allowed", weight: 1 }]);
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/allowed"]);

		await harness.emit("agent_settled");
		deny(["provider/denied", "provider/allowed"]);
		await harness.invokeSkill("build");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "no-eligible-candidate");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/allowed", "provider/original"]);
		assert.equal(harness.ctx.model.id, "original");
	});

	it("ignores rules for other paths and stops routing on a malformed policy", async () => {
		const harness = await createRouterHarness({ build: { tier: "standard", rank: 20 } });
		harness.writeDisabledModels({ version: 1, rules: [{ id: "elsewhere", roots: [`${harness.cwd}-other`], models: ["provider/standard"] }] });
		await harness.invokeSkill("build");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard"]);

		await harness.emit("agent_settled");
		harness.writeDisabledModels("{ not json");
		await harness.invokeSkill("build");
		await harness.invokeCommand("model-tier", "status");
		assert.deepEqual(harness.modelSelectionAttempts, ["provider/standard", "provider/original"]);
		assert.equal(harness.ctx.model.id, "original");
		assert.equal(lastRouteDecision(harness).reason, "disabled-models-policy-invalid");
		assert.match(harness.notifications.join("\n"), /disabled-model policy .*malformed JSON; routing stopped/);
		assert.match(harness.notifications.at(-1) ?? "", /disabled models: .*invalid: malformed JSON/);
	});

	it("rechecks the policy after consent and before switching", async () => {
		let harness: RouterHarness | undefined;
		harness = await createRouterHarness(
			{ build: { tier: "premium", rank: 30, metered: true } },
			{
				modelPolicies: { "provider/premium": { metered: true, consent: "ask" } },
				onConfirm: async () => harness?.writeDisabledModels({
					version: 1,
					rules: [{ id: "late", roots: [harness.cwd], models: ["provider/premium"] }],
				}),
			},
		);
		await harness.invokeSkill("build");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(harness.confirmations.length, 1);
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.equal(lastRouteDecision(harness).reason, "disabled-by-policy-after-confirmation");
		assert.equal(harness.ctx.model.id, "original");
	});

	it("draws once for each successful higher-tier weighted upgrade", async () => {
		let draws = 0;
		const harness = await createRouterHarness(
			{
				build: {
					tier: "standard",
					rank: 20,
					selection: "weighted-random",
					candidates: [{ model: "provider/a", metered: false, weight: 1 }],
				},
				audit: {
					tier: "premium",
					rank: 40,
					selection: "weighted-random",
					candidates: [{ model: "provider/b", metered: false, weight: 1 }],
				},
			},
			{ random: () => { draws++; return 0; } },
		);
		await harness.invokeSkill("build");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "initial");
		await harness.invokeSkill("audit");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "upgrade");
		assert.equal(draws, 2);
		assert.deepEqual(harness.modelSelections, ["provider/a", "provider/b"]);
	});

	it("does not redraw weighted candidates for retained nested tiers", async () => {
		let draws = 0;
		const harness = await createRouterHarness(
			{
				build: {
					tier: "standard",
					rank: 20,
					selection: "weighted-random",
					candidates: [
						{ model: "provider/a", metered: false, weight: 1 },
						{ model: "provider/b", metered: false, weight: 1 },
					],
				},
				peer: { tier: "standard-peer", rank: 20 },
				quick: { tier: "economy", rank: 10 },
			},
			{ random: () => { draws++; return 0; } },
		);
		await harness.invokeSkill("build");
		await harness.invokeSkill("peer");
		assert.equal(draws, 1);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).requestedTier, "standard-peer");
		assert.equal(lastRouteDecision(harness).effectiveTier, "standard");
		assert.equal(lastRouteDecision(harness).reason, "retain-equal");
		assert.deepEqual(lastRouteDecision(harness).candidate, { model: "provider/a", metered: false, weight: 1 });
		assert.deepEqual(lastRouteDecision(harness).selectionPool, [
			{ model: "provider/a", weight: 1 },
			{ model: "provider/b", weight: 1 },
		]);

		await harness.invokeSkill("quick");
		assert.equal(draws, 1);
		assert.equal(harness.ctx.model.id, "a");
	});

	it("raises nested effort without downgrading the active model or thinking", async () => {
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 20, effort: "medium" },
			"deep-check": { tier: "economy", rank: 10, effort: "xhigh" },
			"quick-check": { tier: "economy", rank: 10, effort: "low" },
		});
		await harness.invokeSkill("build");
		await harness.invokeSkill("deep-check");
		await harness.invokeSkill("quick-check");

		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.deepEqual(harness.thinkingSelections, ["medium", "xhigh"]);
		assert.match(harness.notifications.join("\n"), /raised thinking to xhigh for nested deep-check/);
		assert.equal(harness.ctx.model.id, "standard");
		await harness.emit("message_end", { message: assistantMessage("provider", "standard") });
		await harness.invokeCommand("model-tier", "status");
		assert.deepEqual(lastRouteDecision(harness), {
			requestedTier: "economy",
			effectiveTier: "standard",
			candidate: { model: "provider/standard", metered: false },
			effectiveModel: { provider: "provider", model: "standard" },
			thinkingLevel: "xhigh",
			meteredClassification: false,
			consentPolicy: "not-needed",
			consentBasis: "not-applicable",
			selectionPolicy: "first-available",
			selectionPool: [{ model: "provider/standard", weight: 1 }],
			candidateExclusions: [],
			reason: "retain-lower",
			warnings: [],
			restoration: "pending",
		});
		assert.deepEqual(harness.usageRecords.map((record) => [record.tier, record.thinking]), [["standard", "xhigh"]]);
	});

	it("preserves requested effort across model-specific clamping and later upgrades", async () => {
		const harness = await createRouterHarness(
			{
				deep: { tier: "limited", rank: 20, effort: "xhigh" },
				upgrade: { tier: "capable", rank: 40, effort: "low" },
			},
			{
				clampThinking: (requested, modelId) => modelId === "limited" && requested === "xhigh" ? "high" : requested,
			},
		);
		await harness.invokeSkill("deep");
		await harness.invokeSkill("upgrade");

		assert.deepEqual(harness.modelSelections, ["provider/limited", "provider/capable"]);
		assert.deepEqual(harness.thinkingSelections, ["high", "xhigh"]);
	});

	it("raises effort even when a higher-tier model is unavailable", async () => {
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 30, effort: "medium" },
			audit: { tier: "unavailable", rank: 40, effort: "xhigh", available: false },
		});
		await harness.invokeSkill("build");
		await harness.invokeSkill("audit");

		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.deepEqual(harness.thinkingSelections, ["medium", "xhigh"]);
		assert.equal(harness.ctx.model.id, "standard");
	});

	it("keeps status and ledger attribution aligned after a nested switch failure", async () => {
		const harness = await createRouterHarness(
			{
				build: {
					tier: "standard",
					rank: 20,
					candidates: [
						{ model: "provider/disabled-standard", enabled: false },
						{ model: "provider/standard", metered: false },
					],
				},
				audit: {
					tier: "premium",
					rank: 40,
					candidates: [
						{ model: "provider/disabled-premium", enabled: false },
						{ model: "provider/premium", metered: false },
					],
				},
				quick: { tier: "economy", rank: 10 },
			},
			{ setModelResults: { "provider/premium": [false] } },
		);
		await harness.invokeSkill("build");
		await harness.invokeSkill("audit");
		await harness.emit("message_end", { message: assistantMessage("provider", "standard") });
		await harness.invokeCommand("model-tier", "status");

		assert.deepEqual(lastRouteDecision(harness), {
			requestedTier: "premium",
			effectiveTier: "standard",
			candidate: { model: "provider/premium", metered: false },
			effectiveModel: { provider: "provider", model: "standard" },
			thinkingLevel: "high",
			meteredClassification: false,
			consentPolicy: "not-needed",
			consentBasis: "not-needed",
			selectionPolicy: "first-available",
			selectionPool: [{ model: "provider/premium", weight: 1 }],
			candidateExclusions: [{ model: "provider/disabled-premium", reason: "disabled" }],
			reason: "model-switch-failed",
			warnings: ["could not select provider/premium; retained provider/standard"],
			restoration: "pending",
		});
		assert.deepEqual(harness.usageRecords.map((record) => [record.tier, record.thinking]), [["standard", "high"]]);

		await harness.invokeSkill("quick");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "retain-lower");
		assert.deepEqual(lastRouteDecision(harness).candidateExclusions, [
			{ model: "provider/disabled-standard", reason: "disabled" },
		]);
	});

	it("does not route nested skills after a manual model selection", async () => {
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 20 },
			audit: { tier: "premium", rank: 40 },
		});
		await harness.invokeSkill("build");
		await harness.selectManually(model("provider", "manual"));
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).restoration, "cancelled-by-manual-override");
		await harness.invokeSkill("audit");

		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.equal(harness.ctx.model.id, "manual");
		assert.match(harness.notifications.join("\n"), /skipped audit after a manual model selection/);

		await harness.emit("agent_settled");
		assert.equal(harness.ctx.model.id, "manual");
	});

	it("attributes finalized responses across a nested tier upgrade", async () => {
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 20 },
			audit: { tier: "premium", rank: 40 },
		});
		await harness.invokeSkill("build");
		await harness.emit("message_end", { message: assistantMessage("provider", "standard") });
		await harness.invokeSkill("audit");
		await harness.emit("message_end", { message: assistantMessage("provider", "premium") });

		assert.equal(harness.usageRecords.length, 2);
		assert.equal(harness.usageRecords[0]?.tier, "standard");
		assert.equal(harness.usageRecords[1]?.tier, "premium");
		assert.equal(harness.usageRecords[0]?.routeRunId, harness.usageRecords[1]?.routeRunId);
		assert.deepEqual(harness.usageRecords.map((record) => record.responseIndex), [1, 2]);
		assert.deepEqual(harness.usageRecords[1]?.routedSkills, ["build", "audit"]);
	});

	it("starts fresh attribution for each routed run after settlement", async () => {
		const harness = await createRouterHarness({ build: { tier: "standard", rank: 20 } });
		await harness.invokeSkill("build");
		await harness.emit("message_end", { message: assistantMessage("provider", "standard") });
		await harness.emit("agent_settled");
		await harness.invokeSkill("build");
		await harness.emit("message_end", { message: assistantMessage("provider", "standard") });

		assert.equal(harness.usageRecords.length, 2);
		assert.notEqual(harness.usageRecords[0]?.routeRunId, harness.usageRecords[1]?.routeRunId);
		assert.deepEqual(harness.usageRecords.map((record) => record.responseIndex), [1, 1]);
	});

	it("stops attribution after a manual override or settlement", async () => {
		const harness = await createRouterHarness({ build: { tier: "standard", rank: 20 } });
		await harness.invokeSkill("build");
		await harness.selectManually(model("provider", "manual"));
		await harness.emit("message_end", { message: assistantMessage("provider", "manual") });
		assert.equal(harness.usageRecords.length, 0);

		const settled = await createRouterHarness({ build: { tier: "standard", rank: 20 } });
		await settled.invokeSkill("build");
		await settled.emit("agent_settled");
		await settled.emit("message_end", { message: assistantMessage("provider", "original") });
		assert.equal(settled.usageRecords.length, 0);
	});

	it("treats inherited object keys as unknown tiers", async () => {
		const harness = await createRouterHarness({ inherited: { tier: "toString", rank: 20, configure: false } });
		await harness.invokeSkill("inherited");

		assert.deepEqual(harness.modelSelections, []);
		assert.match(harness.notifications.join("\n"), /unknown or unconfigured tier toString/);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).consentPolicy, "not-applicable");
		assert.equal(lastRouteDecision(harness).consentBasis, "not-applicable");
	});
});

describe("candidate thinking preferences", () => {
	function statusLine(harness: RouterHarness, prefix: string): string | undefined {
		return harness.notifications.at(-1)?.split("\n").find((line) => line.startsWith(prefix));
	}

	it("prefers candidate thinking over skill effort and tier thinking, then restores the original", async () => {
		const harness = await createRouterHarness(
			{ build: { tier: "standard", rank: 20, effort: "medium", candidates: [{ model: "provider/standard", metered: false, thinking: "low" }] } },
			{ initialThinking: "xhigh" },
		);
		await harness.invokeSkill("build");
		assert.deepEqual(harness.thinkingSelections, ["low"]);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(statusLine(harness, "requested thinking: "), "requested thinking: low");
		assert.equal(statusLine(harness, "active thinking: "), "active thinking: low");
		assert.deepEqual(lastRouteDecision(harness).candidate, { model: "provider/standard", metered: false, thinking: "low" });
		assert.equal(lastRouteDecision(harness).thinkingLevel, "low");
		await harness.emit("message_end", { message: assistantMessage("provider", "standard") });
		assert.equal(harness.usageRecords[0]?.thinking, "low");

		await harness.emit("agent_settled");
		assert.deepEqual(harness.modelSelections, ["provider/standard", "provider/original"]);
		assert.deepEqual(harness.thinkingSelections, ["low", "xhigh"]);
	});

	it("falls back to skill effort, then tier thinking, when a candidate omits thinking", async () => {
		const harness = await createRouterHarness({
			quick: { tier: "economy", rank: 10, effort: "medium" },
			build: { tier: "standard", rank: 20 },
		});
		await harness.invokeSkill("quick");
		await harness.emit("agent_settled");
		await harness.invokeSkill("build");
		assert.deepEqual(harness.thinkingSelections, ["medium", "low", "high"]);
	});

	it("applies the drawn weighted candidate's thinking without changing selection shares", async () => {
		const candidates = [
			{ model: "provider/a", metered: false, weight: 1, thinking: "minimal" },
			{ model: "provider/b", metered: false, weight: 3, thinking: "xhigh" },
		];
		for (const [draw, expectedModel, expectedThinking] of [[0, "provider/a", "minimal"], [0.9, "provider/b", "xhigh"]] as const) {
			const harness = await createRouterHarness(
				{ build: { tier: "standard", rank: 20, effort: "medium", selection: "weighted-random", candidates } },
				{ random: () => draw },
			);
			await harness.invokeSkill("build");
			assert.deepEqual(harness.modelSelections, [expectedModel]);
			assert.deepEqual(harness.thinkingSelections, [expectedThinking]);
			await harness.invokeCommand("model-tier", "status");
			assert.deepEqual(lastRouteDecision(harness).selectionPool, [{ model: "provider/a", weight: 1 }, { model: "provider/b", weight: 3 }]);
		}
	});

	it("applies distinct preferences for the same model in different tiers", async () => {
		const harness = await createRouterHarness({
			quick: { tier: "economy", rank: 10, candidates: [{ model: "provider/shared", metered: false, thinking: "low" }] },
			deep: { tier: "premium", rank: 40, candidates: [{ model: "provider/shared", metered: false, thinking: "xhigh" }] },
		});
		await harness.invokeSkill("quick");
		await harness.emit("agent_settled");
		await harness.invokeSkill("deep");
		assert.deepEqual(harness.modelSelections, ["provider/shared", "provider/original", "provider/shared"]);
		assert.deepEqual(harness.thinkingSelections, ["low", "low", "xhigh"]);
	});

	it("does not let a lower candidate preference cap a nested upgrade or clamped request", async () => {
		const harness = await createRouterHarness(
			{
				deep: { tier: "limited", rank: 20, candidates: [{ model: "provider/limited", metered: false, thinking: "xhigh" }] },
				upgrade: { tier: "capable", rank: 40, effort: "high", candidates: [{ model: "provider/capable", metered: false, thinking: "low" }] },
			},
			{ clampThinking: (requested, modelId) => modelId === "limited" && requested === "xhigh" ? "high" : requested },
		);
		await harness.invokeSkill("deep");
		await harness.invokeCommand("model-tier", "status");
		assert.equal(statusLine(harness, "requested thinking: "), "requested thinking: xhigh");
		assert.equal(statusLine(harness, "active thinking: "), "active thinking: high");
		await harness.invokeSkill("upgrade");
		assert.deepEqual(harness.modelSelections, ["provider/limited", "provider/capable"]);
		assert.deepEqual(harness.thinkingSelections, ["high", "xhigh"]);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "upgrade");
		assert.equal(lastRouteDecision(harness).candidate?.thinking, "low");
		assert.equal(lastRouteDecision(harness).thinkingLevel, "xhigh");
	});

	it("lets a preference lower a first implicit downshift but keeps the first implicit upgrade floor", async () => {
		const downshift = await createRouterHarness(
			{
				scan: { tier: "economy", rank: 10, effort: "medium", candidates: [{ model: "provider/economy", metered: false, thinking: "minimal" }] },
				build: { tier: "standard", rank: 20 },
			},
			{ initialModel: model("provider", "standard"), initialThinking: "high" },
		);
		await downshift.loadSkillsForTurn("scan");
		await downshift.readSkill("scan");
		assert.deepEqual(downshift.modelSelections, ["provider/economy"]);
		assert.deepEqual(downshift.thinkingSelections, ["minimal"]);

		const upgrade = await createRouterHarness(
			{ build: { tier: "standard", rank: 20, candidates: [{ model: "provider/standard", metered: false, thinking: "low" }] } },
			{ initialThinking: "medium" },
		);
		await upgrade.loadSkillsForTurn("build");
		await upgrade.readSkill("build");
		assert.deepEqual(upgrade.modelSelections, ["provider/standard"]);
		assert.deepEqual(upgrade.thinkingSelections, ["medium"]);
	});

	it("retains an equal-rank baseline without applying its candidate preference", async () => {
		const harness = await createRouterHarness(
			{ build: { tier: "standard", rank: 20, candidates: [{ model: "provider/standard", metered: false, thinking: "minimal" }] } },
			{ initialModel: model("provider", "standard"), initialThinking: "high" },
		);
		await harness.loadSkillsForTurn("build");
		await harness.readSkill("build");
		assert.deepEqual(harness.modelSelectionAttempts, []);
		assert.deepEqual(harness.thinkingSelections, []);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(lastRouteDecision(harness).reason, "baseline-retain-equal");
	});

	it("never applies a declined or failed target's preference to the active model", async () => {
		const preferred = [{ model: "provider/premium", metered: false, thinking: "max" }];
		const declined = await createRouterHarness(
			{
				build: { tier: "standard", rank: 20, effort: "medium" },
				audit: { tier: "premium", rank: 40, candidates: [{ model: "provider/premium", metered: true, thinking: "max" }] },
			},
			{ confirm: false },
		);
		await declined.invokeSkill("build");
		await declined.invokeSkill("audit");
		assert.equal(declined.confirmations.length, 1);
		assert.deepEqual(declined.thinkingSelections, ["medium", "high"]);

		const failed = await createRouterHarness(
			{ build: { tier: "standard", rank: 20, effort: "medium" }, audit: { tier: "premium", rank: 40, candidates: preferred } },
			{ setModelResults: { "provider/premium": [false] } },
		);
		await failed.invokeSkill("build");
		await failed.invokeSkill("audit");
		assert.equal(failed.ctx.model.id, "standard");
		assert.deepEqual(failed.thinkingSelections, ["medium", "high"]);

		const initialFailure = await createRouterHarness(
			{ audit: { tier: "premium", rank: 40, candidates: preferred } },
			{ setModelResults: { "provider/premium": [false] } },
		);
		await initialFailure.invokeSkill("audit");
		assert.deepEqual(initialFailure.thinkingSelections, []);
	});

	it("raises retained nested routes from the requested tier, not unselected candidate preferences", async () => {
		const harness = await createRouterHarness({
			build: { tier: "standard", rank: 20, candidates: [{ model: "provider/standard", metered: false, thinking: "minimal" }] },
			quick: { tier: "economy", rank: 10, candidates: [{ model: "provider/economy", metered: false, thinking: "max" }] },
			missing: { tier: "unavailable", rank: 50, available: false, candidates: [{ model: "provider/unavailable", metered: false, thinking: "max" }] },
		});
		await harness.invokeSkill("build");
		await harness.invokeSkill("quick");
		await harness.invokeSkill("missing");
		assert.deepEqual(harness.modelSelections, ["provider/standard"]);
		assert.deepEqual(harness.thinkingSelections, ["minimal", "high"]);
		await harness.invokeCommand("model-tier", "status");
		assert.equal(statusLine(harness, "requested thinking: "), "requested thinking: high");
	});
});


describe("skill aliases", () => {
	function aliasRoot(config: unknown, project?: unknown) {
		const root = mkdtempSync(join(tmpdir(), "model-tier-router-aliases-"));
		const cwd = join(root, "project");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(root, "model-tier-router.json"), JSON.stringify(config));
		if (project !== undefined) writeFileSync(join(cwd, ".pi", "model-tier-router.json"), JSON.stringify(project));
		return loadRouterConfig({ agentDir: root, cwd, projectTrusted: true });
	}

	it("defaults to no aliases and keeps only valid global entries", () => {
		assert.deepEqual({ ...aliasRoot({}).config.skillAliases }, {});
		const result = aliasRoot({ skillAliases: { next: "next", ship: "release-manager", "skill:x": "x", Next: "next", bad: "Bad Skill", num: 1 } });
		assert.deepEqual({ ...result.config.skillAliases }, { next: "next", ship: "release-manager" });
		assert.equal(result.warnings.filter((warning) => /skillAliases\./.test(warning)).length, 4);
		for (const invalid of [null, [], "next"]) {
			const rejected = aliasRoot({ skillAliases: invalid });
			assert.deepEqual({ ...rejected.config.skillAliases }, {});
			assert.match(rejected.warnings.join("\n"), /skillAliases must be an object/);
		}
	});

	it("ignores project aliases so a project cannot rewrite user commands", () => {
		const result = aliasRoot({ skillAliases: { next: "next" } }, { skillAliases: { next: "other", go: "other" } });
		assert.deepEqual({ ...result.config.skillAliases }, { next: "next" });
		assert.match(result.warnings.join("\n"), /skillAliases is global-only and was ignored/);
	});

	const nextSkill = { next: { tier: "economy", rank: 10 } };
	const expanded = (harness: RouterHarness, args: string) => {
		const path = join(harness.cwd, "..", "skills", "next.md");
		return `<skill name="next" location="${path}">\nReferences are relative to ${join(harness.cwd, "..", "skills")}.\n\nRun next.\n</skill>\n\n${args}`;
	};

	it("normalizes a configured alias and routes before the first response, even with the skill in context", async () => {
		const harness = await createRouterHarness(nextSkill, { skillAliases: { next: "next" } });
		await harness.loadSkillsForTurn("next");
		await harness.emit("agent_settled");
		const [result] = await harness.emit("input", { text: "/next list", source: "interactive" });
		assert.deepEqual(result, { action: "transform", text: "/skill:next list" });
		assert.deepEqual(harness.modelSelections, []);
		await harness.emit("before_agent_start", {
			messageType: "user", prompt: expanded(harness, "list"), systemPromptOptions: { skills: [] },
		});
		assert.deepEqual(harness.modelSelections, ["provider/economy"]);
		await harness.emit("agent_settled");
		assert.equal(harness.ctx.model.id, "original");
	});

	it("preserves arguments exactly", async () => {
		const harness = await createRouterHarness(nextSkill, { skillAliases: { next: "next" } });
		for (const [text, rewritten] of [
			["/next", "/skill:next"],
			["/next  list --backlog", "/skill:next  list --backlog"],
			["/next safe\nsecond line", "/skill:next safe\nsecond line"],
		]) {
			assert.deepEqual(await harness.emit("input", { text, source: "interactive" }), [{ action: "transform", text: rewritten }]);
		}
	});

	it("leaves unrelated, unconfigured, missing and conflicting input untouched", async () => {
		const harness = await createRouterHarness(nextSkill, {
			skillAliases: { next: "next", gone: "absent", plain: "next", tool: "next" },
			extraCommands: [
				{ name: "plain", source: "prompt", sourceInfo: { path: "/prompts/plain.md", source: "prompt" } },
				{ name: "tool", source: "extension", sourceInfo: { path: "/extensions/tool.ts", source: "extension" } },
			],
		});
		for (const text of ["next list", "/nextish list", "/next:list", "/other list", "please /next list", "/gone list", "/plain topic", "/tool run"]) {
			assert.deepEqual(await harness.emit("input", { text, source: "interactive" }), [{ action: "continue" }], text);
		}
		assert.deepEqual(await harness.emit("input", { text: "/next list", source: "extension" }), [{ action: "continue" }]);
		await harness.emit("before_agent_start", { messageType: "user", prompt: "/gone list", systemPromptOptions: { skills: [] } });
		assert.deepEqual(harness.modelSelectionAttempts, []);
		const warnings = harness.notifications.join("\n");
		assert.match(warnings, /alias \/gone.*skill:absent.*not loaded/);
		assert.match(warnings, /alias \/plain conflicts/);
		assert.match(warnings, /alias \/tool conflicts/);
	});

	it("keeps explicit commands, streaming, consent and routing switches unchanged", async () => {
		const skills = { next: { tier: "economy", rank: 10 }, audit: { tier: "premium", rank: 40, metered: true } };
		const harness = await createRouterHarness(skills, {
			skillAliases: { next: "next", audit: "audit" },
			modelPolicies: { "provider/premium": { metered: true, consent: "ask" } },
		});
		assert.deepEqual(await harness.emit("input", { text: "/skill:next list", source: "interactive" }), [{ action: "continue" }]);
		await harness.emit("before_agent_start", { messageType: "user", prompt: expanded(harness, "list"), systemPromptOptions: { skills: [] } });
		assert.deepEqual(harness.modelSelections, ["provider/economy"]);

		assert.deepEqual(await harness.emit("input", { text: "/audit", source: "interactive", streamingBehavior: "followUp" }),
			[{ action: "transform", text: "/skill:audit" }]);
		assert.match(harness.notifications.join("\n"), /skipped routing queued \/skill:audit/);
		assert.deepEqual(harness.modelSelections, ["provider/economy"]);
		await harness.emit("agent_settled");
		assert.equal(harness.ctx.model.id, "original");

		await harness.emit("input", { text: "/audit", source: "interactive" });
		await harness.startSkill("audit");
		assert.equal(harness.confirmations.length, 1);
		assert.equal(harness.ctx.model.id, "premium");
		await harness.emit("agent_settled");

		await harness.invokeCommand("model-tier", "off");
		assert.deepEqual(await harness.emit("input", { text: "/next list", source: "interactive" }), [{ action: "transform", text: "/skill:next list" }]);
		await harness.emit("before_agent_start", { messageType: "user", prompt: expanded(harness, "list"), systemPromptOptions: { skills: [] } });
		assert.deepEqual(harness.modelSelections, ["provider/economy", "provider/original", "provider/premium", "provider/original"]);
		await harness.invokeCommand("model-tier", "status");
		assert.match(harness.notifications.at(-1)!, /skill aliases: \/audit -> audit, \/next -> next/);
	});
});
