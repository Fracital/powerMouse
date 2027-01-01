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
		`stomp-wasm-suffix-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

test('wasm/suffix: handles non-string, missing instance, memoization, multi-round re-asks, and invalid outputs', async () => {
	const { thread, mod, cleanup } = await loadSuffixWithThreadStub();
	try {
		// Non-string inputs and missing instance return undefined.
		assert.equal(mod.domainOf(null, true), undefined);
		assert.equal(mod.publicSuffixOf(42, false), undefined);
		assert.equal(mod.domainOf('a.example.com', true), undefined);
		assert.equal(mod.suffixListPin(), null);

		const calls = [];
		let responder = () => ({ output: '2 13' });
		const inst1 = {
			call(text, flags) {
				calls.push({ text, flags });
				return responder(text, flags);
			},
		};
		thread.state.instance = inst1;

		// Direct slice + memo hit.
		assert.equal(mod.domainOf('a.example.com', false), 'example.com');
		assert.equal(mod.domainOf('a.example.com', false), 'example.com');
		assert.equal(calls.length, 1);
		assert.equal(calls[0].flags, 0);

		// Empty output caches and returns null.
		responder = () => ({ output: '' });
		assert.equal(mod.publicSuffixOf('localhost', true), null);
		assert.equal(mod.publicSuffixOf('localhost', true), null);
		assert.equal(calls.length, 2);
		assert.equal(calls[1].flags, 3); // PUBLIC_SUFFIX | PRIVATE

		// then=1 lowercases the slice.
		responder = () => ({ output: '2 13 1' });
		assert.equal(mod.domainOf('A.EXAMPLE.COM', true), 'example.com');

		// then=2 lowercases and re-asks with HOST (4).
		let step = 0;
		responder = () =>
			step++ === 0 ? { output: '0 13 2' } : { output: '2 13' };
		assert.equal(mod.domainOf('X.EXAMPLE.COM', false), 'example.com');
		assert.equal(calls.at(-1).text, 'x.example.com');
		assert.equal(calls.at(-1).flags, 4);

		// then=3 lowercases and re-asks with HOST | VALID (12).
		step = 0;
		responder = () =>
			step++ === 0 ? { output: '0 13 3' } : { output: '2 13' };
		assert.equal(mod.domainOf('Y.EXAMPLE.COM', false), 'example.com');
		assert.equal(calls.at(-1).flags, 12);

		// then=4 strips \t, \n, \r and re-asks.
		step = 0;
		responder = () => (step++ === 0 ? { output: '0 1 4' } : { output: '2 13' });
		assert.equal(mod.domainOf('a.\texample\n.com', false), 'example.com');
		assert.equal(calls.at(-1).text, 'a.example.com');

		// Invalid outputs, unknown then, missing output, and >3 rounds return undefined.
		for (const bad of [
			{ error: 'trap' },
			{ output: '-1 2' },
			{ output: '5 2' },
			{ output: '0 99' },
			{ output: '0 1 9' },
			{ output: 'NaN 1' },
		]) {
			responder = () => bad;
			assert.equal(
				mod.domainOf(`bad-${Math.random()}.example`, false),
				undefined,
			);
		}
		responder = () => ({ output: '0 1 4' });
		assert.equal(mod.domainOf('loop.example', false), undefined);

		// Long input (>255) is not memoized.
		const longHost = `${'a'.repeat(260)}.example.com`;
		responder = () => ({
			output: `${longHost.length - 11} ${longHost.length}`,
		});
		const beforeLong = calls.length;
		assert.equal(mod.domainOf(longHost, false), 'example.com');
		assert.equal(mod.domainOf(longHost, false), 'example.com');
		assert.equal(calls.length, beforeLong + 2);

		// Switching instance resets memo cache.
		let inst2Calls = 0;
		thread.state.instance = {
			call(text, flags) {
				inst2Calls++;
				if (flags === 16) return { output: 'abc1234 2026-12-01' };
				return { output: '2 13' };
			},
		};
		assert.equal(mod.domainOf('a.example.com', false), 'example.com');
		assert.equal(inst2Calls, 1);

		// suffixListPin parses commit and date.
		assert.deepEqual(mod.suffixListPin(), {
			commit: 'abc1234',
			date: '2026-12-01',
		});

		// Malformed pin returns null.
		thread.state.instance = {
			call: () => ({ output: 'only-commit' }),
		};
		assert.equal(mod.suffixListPin(), null);
	} finally {
		cleanup();
	}
});
