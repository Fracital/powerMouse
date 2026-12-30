import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}rewriter-light-edges-bundle.mjs`;

const mockPlugin = {
	name: 'mock-rewriter-light-deps',
	setup(build) {
		const map = new Map([
			['./wasm/rewriter', 'rw'],
			['./wasm/thread', 'th'],
			['./rewriterContext', 'ctx'],
			['./rewriteJS', 'rjs'],
			['./scriptLead', 'lead'],
			['./libGlobals', 'glob'],
			['./functionSource', 'fs'],
			['./mock-rl-state', 'state'],
		]);
		build.onResolve({ filter: /^\.\// }, (args) => {
			if (
				args.importer.endsWith('src/rewriterLight.ts') ||
				args.importer === '<stdin>'
			) {
				const kind = map.get(args.path);
				if (kind) return { path: kind, namespace: 'mock-rl' };
			}
			return null;
		});
		build.onResolve({ filter: /^\.\/mock-rl-state$/ }, () => ({
			path: 'state',
			namespace: 'mock-rl',
		}));
		build.onLoad({ filter: /.*/, namespace: 'mock-rl' }, (args) => {
			if (args.path === 'state') {
				return {
					loader: 'js',
					contents: `
						export const __rl = {
							hasRw: false,
							rwResult: null,
							parsesResult: null,
							printResult: null,
							apart: '',
							evicted: 2,
							modules: new Set(),
							messages: [],
							onKeep: null,
						};
					`,
				};
			}
			if (args.path === 'glob') {
				return {
					loader: 'js',
					contents: `
						import { __rl } from './mock-rl-state';
						export const messages = __rl.messages;
					`,
				};
			}
			if (args.path === 'fs') {
				return {
					loader: 'js',
					contents: `
						import { __rl } from './mock-rl-state';
						export function reportKeptSources(fn) { __rl.onKeep = fn; }
					`,
				};
			}
			if (args.path === 'ctx') {
				return {
					loader: 'js',
					contents: `
						export function enter(json) {
							const parsed = JSON.parse(json);
							return { url: new URL(parsed.url), config: parsed.config ?? {} };
						}
					`,
				};
			}
			if (args.path === 'rjs') {
				return {
					loader: 'js',
					contents: `
						export function cannotRewrite(_s, _u, _c, _t, msg) {
							return '/*CANNOT:' + msg + '*/';
						}
					`,
				};
			}
			if (args.path === 'lead') {
				return {
					loader: 'js',
					contents: `export function scriptLead() { return ''; }`,
				};
			}
			if (args.path === 'th') {
				return {
					loader: 'js',
					contents: `
						import { __rl } from './mock-rl-state';
						export function adoptModule(name) { __rl.modules.add(name); }
						export function hasModule(name) { return __rl.modules.has(name); }
						export function evictIdleInstances() { return __rl.evicted; }
					`,
				};
			}
			return {
				loader: 'js',
				contents: `
					import { __rl } from './mock-rl-state';
					export const counts = { answered: 0, declined: 0, early: 0 };
					export function hasRewriter() { return __rl.hasRw; }
					export function parsesInWasm() { return __rl.parsesResult; }
					export function printInWasm() { return __rl.printResult; }
					export function rewriteInWasm() {
						if (__rl.rwResult !== null) {
							counts.answered++;
							return __rl.rwResult;
						}
						if (__rl.hasRw) counts.declined++;
						return null;
					}
					export function takeApart() { return __rl.apart; }
				`,
			};
		});
	},
};

await esbuild.build({
	stdin: {
		contents: `
			export { library, run, stopped } from './src/rewriterLight.ts';
			export { __rl } from './mock-rl-state';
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

const { library, run, stopped, __rl } = await import(
	pathToFileURL(bundlePath).href
);

const ctxJson = JSON.stringify({ url: 'https://example.test/a.js' });

describe('rewriterLight.ts detached-realm helpers', () => {
	test('run() resets error/messages/kept/needs and captures Error and non-Error throws', () => {
		const lib = library({});
		__rl.hasRw = false;
		const r1 = run(() => {
			stopped();
			__rl.onKeep?.('k1', 'v1');
			__rl.messages.push('warn1');
			throw new TypeError('boom');
		}, 'fallback');
		assert.equal(r1, 'fallback');
		assert.equal(lib.error(), 'boom');
		assert.equal(lib.needs(), true);
		assert.equal(lib.keptCount(), 1);
		assert.equal(lib.keptKey(0), 'k1');
		assert.equal(lib.keptText(0), 'v1');
		assert.equal(lib.keptKey(9), '');
		assert.equal(lib.messages(), '["warn1"]');

		const r2 = run(() => {
			throw 'plain-str';
		}, null);
		assert.equal(r2, null);
		assert.equal(lib.error(), 'plain-str');
		assert.equal(lib.needs(), false);
		assert.equal(lib.keptCount(), 0);
		assert.equal(lib.messages(), '');
	});

	test('reports needs() when no module is held and falls back to cannotRewrite when declined', () => {
		const lib = library({});
		__rl.hasRw = false;
		__rl.rwResult = null;
		__rl.parsesResult = null;
		__rl.printResult = null;

		assert.equal(lib.js(ctxJson, '1', 'generic', '', ''), null);
		assert.equal(lib.needs(), true);
		assert.equal(lib.css(ctxJson, 'a{}', 'stylesheet'), null);
		assert.equal(lib.needs(), true);
		assert.equal(lib.singleExpression('1'), false);
		assert.equal(lib.needs(), true);
		assert.equal(lib.parsesAsScript('1'), false);
		assert.equal(lib.needs(), true);
		assert.equal(lib.print('1', 'a'), null);
		assert.equal(lib.needs(), true);
		assert.equal(lib.domain('example.test'), null);
		assert.equal(lib.needs(), true);
		assert.equal(lib.publicSuffix('example.test'), null);
		assert.equal(lib.needs(), true);

		__rl.hasRw = true;
		assert.match(lib.js(ctxJson, 'bad', 'generic', '', ''), /CANNOT/);
		assert.equal(lib.needs(), false);

		__rl.rwResult = 'rewritten();';
		__rl.apart = '0,1';
		assert.equal(lib.js(ctxJson, 'ok()', 'generic', '', ''), 'rewritten();');
		assert.equal(lib.positions(), '0,1');
		assert.equal(lib.adopt('core', {}), true);
		assert.equal(lib.holds('core'), true);
		assert.equal(lib.evictIdle(), 2);
		assert.equal(lib.count(4), 1);
		assert.equal(lib.count(5), 0);
		assert.equal(lib.count(6), 0);
		assert.equal(lib.count(99), 0);
	});
});
