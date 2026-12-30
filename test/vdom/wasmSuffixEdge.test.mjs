import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wasm-suffix-edge-bundle.mjs`;

// Build a tiny mock of ./thread so suffix.ts protocol parsing, memoization,
// and malformed-answer guards are exercised deterministically without core.wasm.
const mockThreadPlugin = {
	name: 'mock-thread',
	setup(build) {
		build.onResolve({ filter: /^\.\/thread$/ }, (args) => {
			if (
				args.importer.endsWith('src/wasm/suffix.ts') ||
				args.importer === '<stdin>'
			) {
				return { path: 'mock-thread', namespace: 'mock-thread' };
			}
			return null;
		});
		build.onLoad({ filter: /.*/, namespace: 'mock-thread' }, () => ({
			loader: 'js',
			contents: `
				let active = null;
				export function __setMockInstance(inst) { active = inst; }
				export function hasModule() { return active !== null; }
				export function withInstance(_name, work) {
					if (!active) return null;
					return work(active);
				}
			`,
		}));
	},
};

await esbuild.build({
	stdin: {
		contents: `
			export { domainOf, publicSuffixOf, suffixListPin } from './src/wasm/suffix.ts';
			export { __setMockInstance } from './thread';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	plugins: [mockThreadPlugin],
	outfile: bundlePath,
	logLevel: 'silent',
});

const { domainOf, publicSuffixOf, suffixListPin, __setMockInstance } =
	await import(pathToFileURL(bundlePath).href);

describe('wasm/suffix.ts protocol and edge-case handling', () => {
	test('returns undefined / null when no module is loaded or input is not a string', () => {
		__setMockInstance(null);
		assert.equal(domainOf('example.com', true), undefined);
		assert.equal(publicSuffixOf('example.com', false), undefined);
		assert.equal(suffixListPin(), null);
		assert.equal(domainOf(123, true), undefined);
		assert.equal(publicSuffixOf(null, false), undefined);
	});

	test('decodes slice, lowercase, control-strip, and empty responses accurately', () => {
		const calls = [];
		const inst = {
			call(text, flags) {
				calls.push([text, flags]);
				if (text === 'https://SUB.Example.COM/p') {
					return { output: '8 23 2' };
				}
				if (text === 'sub.example.com') {
					return { output: '4 15' };
				}
				if (text === 'a\tb.com') {
					return { output: '0 0 4' };
				}
				if (text === 'ab.com') {
					return { output: '0 6 1' };
				}
				if (text === 'localhost') {
					return { output: '' };
				}
				if (text === '' && flags === 16) {
					return { output: 'abc1234 2026-12-01' };
				}
				return { status: 1 };
			},
		};
		__setMockInstance(inst);

		assert.equal(domainOf('https://SUB.Example.COM/p', false), 'example.com');
		// Second call hits memo cache without calling into the instance again.
		const afterFirst = calls.length;
		assert.equal(domainOf('https://SUB.Example.COM/p', false), 'example.com');
		assert.equal(calls.length, afterFirst);

		assert.equal(domainOf('a\tb.com', false), 'ab.com');
		assert.equal(domainOf('localhost', true), null);
		assert.deepEqual(suffixListPin(), {
			commit: 'abc1234',
			date: '2026-12-01',
		});
	});

	test('rejects malformed offsets, unknown continuation codes, and infinite loops', () => {
		const badInst = {
			call(text) {
				if (text === 'oob.com') return { output: '0 99' };
				if (text === 'neg.com') return { output: '-1 3' };
				if (text === 'rev.com') return { output: '4 2' };
				if (text === 'badthen.com') return { output: '0 3 9' };
				if (text === 'loop.com') return { output: '0 0 4' };
				return { output: '0 3' };
			},
		};
		__setMockInstance(badInst);

		assert.equal(domainOf('oob.com', false), undefined);
		assert.equal(domainOf('neg.com', false), undefined);
		assert.equal(domainOf('rev.com', false), undefined);
		assert.equal(domainOf('badthen.com', false), undefined);
		assert.equal(domainOf('loop.com', false), undefined);
		// Switching instance invalidates the memo cache.
		assert.equal(domainOf('https://SUB.Example.COM/p', false), 'htt');
	});
});
