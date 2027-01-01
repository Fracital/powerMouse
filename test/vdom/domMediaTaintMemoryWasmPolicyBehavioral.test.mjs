import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import ts from 'typescript';

let tmpDir;

const virtualStompPlugin = {
	name: 'stub-virtual-stomp',
	setup(build) {
		build.onResolve({ filter: /^stomp:/ }, (args) => ({
			path: args.path,
			namespace: 'stub-stomp',
		}));
		build.onLoad({ filter: /.*/, namespace: 'stub-stomp' }, () => ({
			contents: 'export default {}; export const markNative = (fn) => fn;',
			loader: 'js',
		}));
	},
};

before(() => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-e1210-'));
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('MediaTaint.ts, Memory.ts, and WebAssemblyPolicy.ts bundle cleanly via esbuild', async () => {
	for (const entry of [
		'src/inject/dom/modules/MediaTaint.ts',
		'src/inject/dom/modules/Memory.ts',
		'src/inject/dom/modules/WebAssemblyPolicy.ts',
	]) {
		const out = join(
			tmpDir,
			`${entry.split('/').pop().replace(/\.ts$/, '')}.mjs`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: out,
			plugins: [virtualStompPlugin],
		});
		const code = readFileSync(out, 'utf8');
		assert.ok(code.length > 0, `${entry} produced empty bundle`);
	}
});

it('Memory.ts baselineFor produces deterministic per-site baselines in [700000, 1800000)', () => {
	const src = readFileSync('src/inject/dom/modules/Memory.ts', 'utf8');
	const start = src.indexOf('function baselineFor(');
	const end = src.indexOf('/** how long a figure is reused', start);
	assert.ok(start !== -1 && end > start, 'baselineFor not found');
	const js = ts.transpileModule(src.slice(start, end), {
		compilerOptions: {
			module: ts.ModuleKind.ESNext,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const baselineFor = new Function(`${js}\nreturn baselineFor;`)();

	const a1 = baselineFor('https://alpha.example');
	const a2 = baselineFor('https://alpha.example');
	const b = baselineFor('https://beta.example');
	assert.equal(a1, a2);
	assert.notEqual(a1, b);
	assert.ok(a1 >= 700000 && a1 < 1800000);
	assert.ok(b >= 700000 && b < 1800000);
});

it('WebAssemblyPolicyModule gates WebAssembly.compile and WebAssembly.Module via client.codeEval', async () => {
	const out = join(tmpDir, 'WebAssemblyPolicy-run.mjs');
	await esbuild.build({
		entryPoints: ['src/inject/dom/modules/WebAssemblyPolicy.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		outfile: out,
		plugins: [virtualStompPlugin],
	});
	const { default: WebAssemblyPolicyModule } = await import(
		pathToFileURL(out).href
	);

	let refusal = null;
	const calls = [];
	const origCompile = async () => 'compiled';
	function FakeModule(bytes) {
		this.bytes = bytes;
	}
	const fakeWasm = { compile: origCompile, Module: FakeModule };
	const fakeClient = {
		global: { WebAssembly: fakeWasm, Promise },
		getModule: () => ({
			wrapFunction: (fn, handler) =>
				function (...args) {
					return handler(fn, this, args, new.target);
				},
		}),
		codeEval: (kind) => {
			calls.push(kind);
			return refusal;
		},
	};

	const mod = new WebAssemblyPolicyModule(fakeClient);
	mod.apply();

	// Allowed path passes through.
	assert.equal(await fakeWasm.compile(new Uint8Array()), 'compiled');
	const instance = new fakeWasm.Module(new Uint8Array([0, 97, 115, 109]));
	assert.ok(instance instanceof fakeWasm.Module);
	assert.deepEqual(Array.from(instance.bytes), [0, 97, 115, 109]);
	assert.deepEqual(calls, ['wasm-compile', 'wasm-module']);

	// Blocked path rejects compile and throws from Module constructor.
	const err = new Error('blocked by csp');
	refusal = { error: err };
	await assert.rejects(
		() => fakeWasm.compile(new Uint8Array()),
		/blocked by csp/,
	);
	assert.throws(() => new fakeWasm.Module(new Uint8Array()), /blocked by csp/);
});
