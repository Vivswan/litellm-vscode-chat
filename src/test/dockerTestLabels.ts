/**
 * The docker-stack orchestrator's suite labels in canonical execution order, shared by the orchestrator and the drift
 * guards that pin the CI shard lists to this set. The order is load-bearing: docker-monkey stays last because its walks
 * deliberately dirty host state no later suite should inherit, so any --only selection replays this order rather than
 * the flag's.
 */
export const DOCKER_TEST_LABELS = [
	"docker",
	"docker-usage",
	"docker-transport",
	"docker-serversync",
	"docker-resolution",
	"docker-fuzz",
	"docker-conversation",
	"docker-responses-native",
	"docker-group-path",
	"host-fidelity",
	"host-fidelity-groups",
	"docker-monkey",
] as const;

export type DockerTestLabel = (typeof DOCKER_TEST_LABELS)[number];

/**
 * The orchestrator's --skip-* flag per skippable label, shared by the orchestrator and the nightly-fuzz drift guard.
 * The base `docker` label has no skip flag on purpose: the default full run always includes it.
 */
export const DOCKER_SKIP_FLAGS: Readonly<Partial<Record<DockerTestLabel, string>>> = {
	"docker-usage": "--skip-usage",
	"docker-transport": "--skip-transport",
	"docker-serversync": "--skip-serversync",
	"docker-resolution": "--skip-resolution",
	"docker-fuzz": "--skip-fuzz",
	"docker-conversation": "--skip-conversation",
	"docker-responses-native": "--skip-responses-native",
	"docker-group-path": "--skip-group-path",
	"host-fidelity": "--skip-host-fidelity",
	"host-fidelity-groups": "--skip-host-fidelity-groups",
	"docker-monkey": "--skip-monkey",
};

/**
 * The labels nightly-fuzz.yml's seeded docker legs run under one explicit seed; its unseeded leg runs the complement
 * through these labels' skip flags (scripts/ci/nightly-fuzz-leg.ts), and checks.yml's fuzz-docker shards restate
 * them, which stackDrift.test.ts pins.
 */
export const SEEDED_FUZZ_LABELS = [
	"docker-fuzz",
	"docker-conversation",
	"docker-monkey",
] as const satisfies readonly DockerTestLabel[];

/**
 * The `test:docker` arguments of a nightly docker leg (scripts/ci/nightly-fuzz-leg.ts). The unseeded leg excludes
 * the seeded labels rather than naming the rest, so a label added to DOCKER_TEST_LABELS runs at night automatically
 * instead of silently never running; dockerTestLabels.test.ts pins both lists.
 */
export function nightlyDockerArgs(seeded: boolean): string[] {
	if (seeded) {
		return ["--only", SEEDED_FUZZ_LABELS.join(",")];
	}
	return SEEDED_FUZZ_LABELS.map((label) => {
		const flag = DOCKER_SKIP_FLAGS[label];
		if (flag === undefined) {
			throw new Error(`seeded label "${label}" has no --skip flag, so the unseeded leg cannot exclude it`);
		}
		return flag;
	});
}

/**
 * Unknown and empty labels throw with the known set spelled out: a renamed label must break a CI shard loudly, never
 * degrade it into running nothing.
 */
export function parseOnlyLabels(value: string): DockerTestLabel[] {
	const known: ReadonlySet<string> = new Set(DOCKER_TEST_LABELS);
	const requested = new Set<string>();
	for (const entry of value.split(",")) {
		const label = entry.trim();
		if (label === "" || !known.has(label)) {
			const problem = label === "" ? "empty label" : `unknown label "${label}"`;
			throw new Error(`${problem} in --only "${value}"; known labels: ${DOCKER_TEST_LABELS.join(", ")}`);
		}
		requested.add(label);
	}
	return DOCKER_TEST_LABELS.filter((label) => requested.has(label));
}
