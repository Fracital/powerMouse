import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadEncodeCookie() {
	const outDir = join(
		tmpdir(),
		`stomp-encode-prefix-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'encodeCookie.mjs');
	await esbuild.build({
		entryPoints: ['src/encodeCookie.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('encodedDoubleJsonLengthPrefix matches encodeCookie(JSON.stringify(JSON.stringify(...))).length across all BMP code units and surrogate pairs (P870)', async () => {
	const { mod, cleanup } = await loadEncodeCookie();
	try {
		const { encodeCookie, encodedDoubleJsonLengthPrefix } = mod;
		const exactCost = (s) =>
			encodeCookie(JSON.stringify(JSON.stringify(s))).length;

		// Exhaustive single code unit parity across 0x0000..0xffff
		for (let cp = 0; cp <= 0xffff; cp++) {
			const s = String.fromCharCode(cp);
			const want = exactCost(s);
			assert.equal(
				encodedDoubleJsonLengthPrefix(s, 0, want),
				1,
				`should fit at exact cost ${want} for 0x${cp.toString(16)}`,
			);
			assert.equal(
				encodedDoubleJsonLengthPrefix(s, 0, want - 1),
				0,
				`should not fit at cost ${want - 1} for 0x${cp.toString(16)}`,
			);
		}

		// Valid surrogate pair never splits
		const pair = 'a😀b';
		const pairCost = exactCost('a😀');
		assert.equal(encodedDoubleJsonLengthPrefix(pair, 0, pairCost), 3);
		assert.equal(encodedDoubleJsonLengthPrefix(pair, 0, pairCost - 1), 1);

		// Mixed large string fills maxBytes exactly
		const mixed = 'hello "world" \\ \t\n\x1c cow % 你好 😀 \ud8cc'.repeat(500);
		const maxBytes = 4096;
		const end = encodedDoubleJsonLengthPrefix(mixed, 0, maxBytes);
		assert.ok(exactCost(mixed.slice(0, end)) <= maxBytes);
		if (end < mixed.length) {
			const nextStep =
				mixed.charCodeAt(end) >= 0xd800 &&
				mixed.charCodeAt(end) <= 0xdbff &&
				end + 1 < mixed.length &&
				mixed.charCodeAt(end + 1) >= 0xdc00 &&
				mixed.charCodeAt(end + 1) <= 0xdfff
					? 2
					: 1;
			assert.ok(exactCost(mixed.slice(0, end + nextStep)) > maxBytes);
		}
	} finally {
		cleanup();
	}
});
