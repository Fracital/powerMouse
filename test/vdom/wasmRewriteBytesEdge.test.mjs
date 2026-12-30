import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wasm-rewrite-bytes-edge-bundle.mjs`;

const mockPlugin = {
	name: 'mock-rewrite-bytes-deps',
	setup(build) {
		build.onResolve(
			{
				filter:
					/^(\.\/thread|\.\/rewriter|\.\.\/functionSource|\.\.\/scriptLead)$/,
			},
			(args) => {
				if (args.importer.endsWith('src/wasm/rewriteBytes.ts')) {
					return { path: args.path, namespace: 'mock-rb' };
				}
				return null;
			},
		);
		build.onResolve({ filter: /^\.\/mock-rb$/ }, () => ({
			path: 'mock-state',
			namespace: 'mock-rb',
		}));
		build.onLoad({ filter: /.*/, namespace: 'mock-rb' }, (args) => {
			if (args.path === './thread') {
				return {
					loader: 'js',
					contents: `export * from './mock-rb';`,
				};
			}
			if (args.path === 'mock-state') {
				return {
					loader: 'js',
					contents: `
						export const __state = {
							hasMod: true,
							keepSources: false,
							sameRev: true,
							instance: null,
							answered: 0,
						};
						export function hasModule() { return __state.hasMod; }
						export function withInstance(_name, work) {
							if (!__state.instance) return null;
							return work(__state.instance);
						}
					`,
				};
			}
			if (args.path === '../scriptLead') {
				return {
					loader: 'js',
					contents: `
						export function scriptLead(_url, _config, _type, preamble = '') {
							return preamble;
						}
					`,
				};
			}
			if (args.path === '../functionSource') {
				return {
					loader: 'js',
					contents: `
						import { __state } from './mock-rb';
						export function keepsSourcesHere() { return __state.keepSources; }
					`,
				};
			}
			return {
				loader: 'js',
				contents: `
					import { __state } from './mock-rb';
					export const counts = {
						get answered() { return __state.answered; },
						set answered(v) { __state.answered = v; },
					};
					export const FLAG_HOLDER = 1;
					export const FLAG_META = 2;
					export const FLAG_MODULE = 4;
					export const FLAG_PARAMS = 8;
					export const FLAG_POSITIONS = 16;
					export const REWRITER = 'rewriter';
					export function rewriterConfig() { return '{}'; }
					export function rewriterRoute() { return () => null; }
					export function sameRevision() { return __state.sameRev; }
				`,
			};
		});
	},
};

await esbuild.build({
	stdin: {
		contents: `
			export { rewriteBytesInWasm } from './src/wasm/rewriteBytes.ts';
			export { __state } from './mock-rb';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	plugins: [mockPlugin],
	outfile: bundlePath,
	logLevel: 'silent',
});

const { rewriteBytesInWasm, __state } = await import(
	pathToFileURL(bundlePath).href
);

const url = new URL('https://example.test/app.js');
const config = { directory: '/stomp/' };
const enc = new TextEncoder();

describe('wasm/rewriteBytes.ts edge cases', () => {
	test('returns null when module is missing, sources are kept, or revision mismatches', () => {
		__state.instance = {
			configure() {},
			call() {
				return { output: '' };
			},
			callBytes() {
				return { bytes: enc.encode('ok') };
			},
		};
		__state.hasMod = false;
		assert.equal(
			rewriteBytesInWasm(enc.encode('x'), url, config, 'generic'),
			null,
		);

		__state.hasMod = true;
		__state.keepSources = true;
		assert.equal(
			rewriteBytesInWasm(enc.encode('x'), url, config, 'generic'),
			null,
		);

		__state.keepSources = false;
		__state.sameRev = false;
		assert.equal(
			rewriteBytesInWasm(enc.encode('x'), url, config, 'generic'),
			null,
		);
		__state.sameRev = true;
	});

	test('returns null on lone-surrogate params or non-zero module decline', () => {
		__state.hasMod = true;
		__state.keepSources = false;
		__state.sameRev = true;
		__state.instance = {
			configure() {},
			call() {
				return { output: '' };
			},
			callBytes() {
				return { status: 3 };
			},
		};
		assert.equal(
			rewriteBytesInWasm(enc.encode('x'), url, config, 'generic', '\ud800'),
			null,
		);
		assert.equal(
			rewriteBytesInWasm(enc.encode('x'), url, config, 'generic'),
			null,
		);
	});

	test('strips leading UTF-8 BOM on input and output, handles empty input, and reads omitHolder meta', async () => {
		let seenBytes = null;
		let seenFlags = 0;
		const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
		const inWithBom = new Uint8Array([...bom, ...enc.encode('const a=1;')]);
		const outWithBom = new Uint8Array([...bom, ...enc.encode('const b=2;')]);

		__state.answered = 0;
		__state.instance = {
			configure() {},
			call(_input, flags) {
				if (flags === 2) return { output: '3\tmetaKey1' };
				return { output: '' };
			},
			callBytes(bytes, flags) {
				seenBytes = bytes.slice();
				seenFlags = flags;
				return { bytes: outWithBom };
			},
		};

		const meta = {};
		const blob = rewriteBytesInWasm(
			inWithBom,
			url,
			config,
			'genericModule',
			'',
			true,
			meta,
		);
		assert.ok(blob instanceof Blob);
		assert.deepEqual(seenBytes, enc.encode('const a=1;'));
		assert.equal(seenFlags & 4, 4); // FLAG_MODULE
		assert.equal(seenFlags & 1, 0); // omitHolder omits FLAG_HOLDER
		assert.equal(await blob.text(), 'const b=2;');
		assert.equal(meta.key, 'metaKey1');
		assert.equal(__state.answered, 1);

		const emptyBlob = rewriteBytesInWasm(
			new Uint8Array(0),
			url,
			config,
			'generic',
		);
		assert.ok(emptyBlob instanceof Blob);
		assert.equal(seenBytes.byteLength, 0);
	});
});
