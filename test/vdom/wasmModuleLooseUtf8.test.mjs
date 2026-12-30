import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wasm-module-loose-utf8-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/wasm/module.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { BufferInstance } = await import(pathToFileURL(bundlePath).href);

function makeEchoExports(opts = {}) {
	const memory = new WebAssembly.Memory({ initial: 2 });
	const INPUT_PTR = 1024;
	const SCRATCH_PTR = 65536;
	let outPtr = INPUT_PTR;
	let outLen = 0;
	let configCalls = 0;
	let lastConfig = '';
	let self;

	const exports = {
		memory,
		a(_len) {
			return INPUT_PTR;
		},
		r(ptr, len) {
			outPtr = ptr;
			outLen = len;
			return 0;
		},
		p() {
			return outPtr;
		},
		n() {
			return outLen;
		},
		i() {
			return INPUT_PTR;
		},
		x(len) {
			if (opts.onRun) {
				const routed = opts.onRun(self, len, INPUT_PTR);
				if (routed) {
					outPtr = routed.ptr;
					outLen = routed.len;
					return 0;
				}
			}
			outPtr = INPUT_PTR;
			outLen = len;
			return 0;
		},
		s() {
			return SCRATCH_PTR;
		},
		c(ptr, len) {
			configCalls++;
			lastConfig = new TextDecoder().decode(
				new Uint8Array(memory.buffer, ptr, len),
			);
			return opts.configStatus ?? 0;
		},
	};
	if (opts.noExchange) {
		delete exports.i;
		delete exports.x;
	}
	if (opts.noConfigure) {
		delete exports.c;
	}
	return {
		exports,
		bind(inst) {
			self = inst;
		},
		getConfigCalls() {
			return configCalls;
		},
		getLastConfig() {
			return lastConfig;
		},
		SCRATCH_PTR,
	};
}

describe('BufferInstance.exchange() and WTF-8 loose surrogate handling', () => {
	test('preserves BOM, BMP 0xED chars, emoji, and lone surrogates unit-for-unit', () => {
		const { exports, bind } = makeEchoExports();
		const inst = new BufferInstance(exports, () => null);
		bind(inst);

		const samples = [
			'',
			'\ufeffhello',
			'\ud7ff-\ud800-\udc00-\udc00\ud800-\udfff',
			'a🎉b\ud800c中文\udc00d',
			'\ufeff\ud7ff🎉\ud83d',
		];
		for (const s of samples) {
			const res = inst.exchange(s, 0);
			assert.ok('output' in res);
			assert.equal(res.output, s);
		}
	});

	test('upgrades crossing mode when answerRoute returns a lone surrogate', () => {
		const { exports, bind, SCRATCH_PTR } = makeEchoExports({
			onRun(inst, len, ptr) {
				const written = inst.answerRoute(1, ptr, len);
				assert.ok(written > 0);
				return { ptr: SCRATCH_PTR, len: written };
			},
		});
		const inst = new BufferInstance(exports, (_kind, text) => {
			assert.equal(text, 'plain-input');
			return 'route:\ud800:end';
		});
		bind(inst);

		const res = inst.exchange('plain-input', 0);
		assert.ok('output' in res);
		assert.equal(res.output, 'route:\ud800:end');
	});

	test('handles missing exchange buffer, duplicate configure, and configure errors', () => {
		const noEx = makeEchoExports({ noExchange: true });
		const inst1 = new BufferInstance(noEx.exports, () => null);
		assert.deepEqual(inst1.exchange('abc', 0), { status: -1 });

		inst1.configure('{"a":1}');
		inst1.configure('{"a":1}');
		assert.equal(noEx.getConfigCalls(), 1);
		assert.equal(noEx.getLastConfig(), '{"a":1}');

		const noCfg = makeEchoExports({ noConfigure: true });
		const inst2 = new BufferInstance(noCfg.exports, () => null);
		assert.throws(() => inst2.configure('x'), /takes none/);

		const badCfg = makeEchoExports({ configStatus: 7 });
		const inst3 = new BufferInstance(badCfg.exports, () => null);
		assert.throws(() => inst3.configure('x'), /failed: 7/);
	});
});
