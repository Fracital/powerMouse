import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadSuffixWithThreadStub() {
	const outDir = join(
		tmpdir(),
		`stomp-wasm-suffix-parse-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const stubPath = join(outDir, 'thread.mjs');
	const outFile = join(outDir, 'suffix.mjs');
	writeFileSync(
		stubPath,
		`
export const state = { instance: null };
export function withInstance(_member, fn) {
	if (!state.instance) return null;
	return fn(state.instance);
}
`,
		'utf8',
	);
	await esbuild.build({
		entryPoints: ['src/wasm/suffix.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
		plugins: [
			{
				name: 'stub-thread',
				setup(build) {
					build.onResolve({ filter: /^\.\/thread$/ }, () => ({
						path: pathToFileURL(stubPath).href,
						external: true,
					}));
				},
			},
		],
	});
	return {
		thread: await import(pathToFileURL(stubPath).href),
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('wasm/suffix indexOf parser preserves parity for 1-, 2-, 3-, and 4-field outputs', async () => {
	const { thread, mod, cleanup } = await loadSuffixWithThreadStub();
	try {
		let responder = () => ({ output: '2 13' });
		thread.state.instance = {
			call: (text, flags) => responder(text, flags),
		};

		// Two-field output (no `then`).
		assert.equal(mod.domainOf('a.example.com', false), 'example.com');

		// Single field without space returns undefined.
		responder = () => ({ output: '2' });
		assert.equal(mod.domainOf('single.example', false), undefined);

		// Three-field output with then=1 (lowercase).
		responder = () => ({ output: '2 13 1' });
		assert.equal(mod.domainOf('A.EXAMPLE.COM', true), 'example.com');

		// Four-field output ignores trailing tokens past the third field (matching destructuring).
		responder = () => ({ output: '2 13 1 999' });
		assert.equal(mod.domainOf('B.EXAMPLE.COM', true), 'example.com');

		// Non-integer or invalid bounds return undefined.
		for (const output of [
			'abc 5',
			'0 xyz',
			'0 5 bad',
			'-1 5',
			'5 2',
			'0 100',
			'1.5 5',
		]) {
			responder = () => ({ output });
			assert.equal(
				mod.domainOf(`bad-${Math.random()}.example`, false),
				undefined,
				`output=${output}`,
			);
		}
	} finally {
		cleanup();
	}
});
