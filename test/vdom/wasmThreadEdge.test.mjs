import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wasm-thread-edge-bundle.mjs`;

const mockModulePlugin = {
	name: 'mock-module',
	setup(build) {
		build.onResolve({ filter: /^(\.\/module|\.\/mock-module)$/ }, (args) => {
			if (
				args.importer.endsWith('src/wasm/thread.ts') ||
				args.importer === '<stdin>'
			) {
				return { path: 'mock-module', namespace: 'mock-module' };
			}
			return null;
		});
		build.onLoad({ filter: /.*/, namespace: 'mock-module' }, () => ({
			loader: 'js',
			contents: `
				export const MEMBERS = { rewriter: {}, scanner: {}, suffix: {} };
				export let __nextId = 1;
				export let __nextMem = 64 * 1024;
				export function __setNextMem(bytes) { __nextMem = bytes; }
				export function compileModuleSync() { return {}; }
				export class CoreInstance {
					constructor(module, route) {
						this.id = __nextId++;
						this.module = module;
						this.memoryBytes = __nextMem;
						this.members = {
							rewriter: { id: this.id, route, owner: this },
							scanner: { id: this.id, route, owner: this },
							suffix: { id: this.id, route, owner: this },
						};
					}
				}
			`,
		}));
	},
};

await esbuild.build({
	stdin: {
		contents: `
			export {
				adoptModule,
				evictIdleInstances,
				heldModules,
				INSTANCES,
				modulesComing,
				setMemoryLimit,
				withInstance,
			} from './src/wasm/thread.ts';
			export { __setNextMem } from './mock-module';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	plugins: [mockModulePlugin],
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	adoptModule,
	evictIdleInstances,
	heldModules,
	INSTANCES,
	modulesComing,
	setMemoryLimit,
	withInstance,
	__setNextMem,
} = await import(pathToFileURL(bundlePath).href);

describe('wasm/thread.ts lifecycle and trap recovery', () => {
	test('supports re-entrant calls up to INSTANCES and caps deeper nesting at null', () => {
		adoptModule('core', {});
		const seen = [];
		function dive(remaining) {
			return withInstance('rewriter', (inst) => {
				seen.push(inst.id);
				if (remaining > 1) return dive(remaining - 1);
				return dive(0);
			});
		}
		assert.equal(dive(INSTANCES), null);
		assert.equal(seen.length, INSTANCES);
		assert.equal(new Set(seen).size, INSTANCES);
		assert.equal(evictIdleInstances(), INSTANCES);
	});

	test('drops trapped instances and recovers cleanly on the next call', () => {
		adoptModule('core', {});
		const origWarn = console.warn;
		console.warn = () => {};
		let firstId = 0;
		let secondId = 0;
		try {
			const res = withInstance('rewriter', (inst) => {
				firstId = inst.id;
				throw new WebAssembly.RuntimeError('simulated trap');
			});
			assert.equal(res, null);
			assert.equal(evictIdleInstances(), 0);

			withInstance('rewriter', (inst) => {
				secondId = inst.id;
				return 'ok';
			});
			assert.notEqual(secondId, firstId);
		} finally {
			console.warn = origWarn;
		}
	});

	test('evicts instances exceeding memoryLimit and discards stale module instances', () => {
		const modA = { tag: 'A' };
		const modB = { tag: 'B' };
		adoptModule('core', modA);
		setMemoryLimit(128 * 1024);
		__setNextMem(64 * 1024);

		const id1 = withInstance('suffix', (inst) => {
			inst.owner.memoryBytes = 256 * 1024;
			return inst.id;
		});
		assert.equal(evictIdleInstances(), 0);

		const id2 = withInstance('suffix', (inst) => {
			assert.notEqual(inst.id, id1);
			// Replacing module while in flight keeps this call working, then discards instance.
			adoptModule('core', modB);
			return inst.id;
		});
		assert.ok(id2 > 0);
		assert.equal(evictIdleInstances(), 0);
	});

	test('heldModules waits for modulesComing and clears rejected entries', async () => {
		let rejectComing;
		const coming = new Promise((_res, rej) => {
			rejectComing = rej;
		});
		// Swallow the unhandled rejection on the raw promise while heldModules awaits it.
		coming.catch(() => {});
		modulesComing(coming);
		const waiting = heldModules().catch((err) => err);
		rejectComing(new Error('load failed'));
		const result = await waiting;
		assert.ok(result instanceof Error);
		assert.equal(result.message, 'load failed');

		const settled = await heldModules();
		assert.ok(settled.includes('core'));
	});
});
