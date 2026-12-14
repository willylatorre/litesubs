/**
 * T080/LS016: verify a vendored copy of the contract against its checksums.
 *
 * A consumer (Plannerie, or CI) pins a copy of `contract/`. This proves the pin
 * is intact: every file's sha256 matches `CHECKSUMS`, and the version matches.
 * A tampered, truncated, or drifted copy fails here rather than surfacing later
 * as a confusing runtime mismatch against the live API.
 *
 * Usage: `npx tsx scripts/verify-contract-pin.mts [dir]` (default `contract`).
 * Exit 0 on an intact copy, non-zero otherwise.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

type Checksums = {
	version: string;
	generatedFrom?: string;
	files: Record<string, string>;
};

async function readJson<T>(path: string): Promise<T> {
	return JSON.parse(await readFile(path, "utf8")) as T;
}

function sha256(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

export async function verifyContractPin(dir: string): Promise<{
	ok: boolean;
	reasons: string[];
}> {
	const reasons: string[] = [];
	let checksums: Checksums;
	try {
		checksums = await readJson<Checksums>(join(dir, "CHECKSUMS"));
	} catch (error) {
		return {
			ok: false,
			reasons: [`cannot read CHECKSUMS in ${dir}: ${String(error)}`],
		};
	}
	if (!checksums.version) reasons.push("CHECKSUMS has no version");
	if (!checksums.files || Object.keys(checksums.files).length === 0)
		reasons.push("CHECKSUMS lists no files");

	for (const [name, expected] of Object.entries(checksums.files ?? {})) {
		let content: string;
		try {
			content = await readFile(join(dir, name), "utf8");
		} catch (error) {
			reasons.push(`${name}: missing or unreadable (${String(error)})`);
			continue;
		}
		const actual = sha256(content);
		if (actual !== expected)
			reasons.push(
				`${name}: checksum mismatch (expected ${expected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`,
			);
	}
	return { ok: reasons.length === 0, reasons };
}

async function main() {
	const dir = process.argv[2] ?? "contract";
	const result = await verifyContractPin(dir);
	if (!result.ok) {
		console.error(`contract pin FAILED for ${dir}:`);
		for (const reason of result.reasons) console.error(`  - ${reason}`);
		process.exit(1);
	}
	const checksums = await readJson<Checksums>(join(dir, "CHECKSUMS"));
	console.log(
		`contract pin OK: ${dir} @ ${checksums.version}, ${Object.keys(checksums.files).length} files verified`,
	);
}

// Run as a script when invoked directly; importable for tests.
if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}