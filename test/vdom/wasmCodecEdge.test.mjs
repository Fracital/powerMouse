import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wasm-codec-edge-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { codecInstance } from './src/wasm/codecInstance.ts';
			export {
				codecInModule,
				forbidCodecModule,
				openText,
				sealText,
				shareCodec,
			} from './src/wasm/codec.ts';
			export { bytesOf, open, seal, textOf } from './src/xorWire.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	codecInstance,
	codecInModule,
	forbidCodecModule,
	openText,
	sealText,
	shareCodec,
	bytesOf,
	open,
	seal,
	textOf,
} = await import(pathToFileURL(bundlePath).href);

const codecWasmB64Url = readFileSync(`${root}assets/codec.wasm`).toString(
	'base64url',
);
const exportsOf = Object.getOwnPropertyDescriptor(
	WebAssembly.Instance.prototype,
	'exports',
).get;
const bufferOf = Object.getOwnPropertyDescriptor(
	WebAssembly.Memory.prototype,
	'buffer',
).get;

function makeRealBackend() {
	return codecInstance(
		codecWasmB64Url,
		'test-build',
		WebAssembly.Module,
		WebAssembly.Instance,
		exportsOf,
		bufferOf,
		Uint8Array,
	);
}

describe('wasm/codecInstance.ts parity and edge cases', () => {
	test('returns null on invalid base64url input', () => {
		const res = codecInstance(
			'!!!not-base64!!!',
			'test-build',
			WebAssembly.Module,
			WebAssembly.Instance,
			exportsOf,
			bufferOf,
			Uint8Array,
		);
		assert.equal(res, null);
	});

	test('matches JS xorWire on empty, ASCII, UTF-8/emoji, and multi-chunk (>16KB) inputs', () => {
		const backend = makeRealBackend();
		assert.ok(backend);
		assert.equal(backend.build, 'test-build');

		const samples = [
			'',
			'https://example.test/path?q=1&b=2#frag',
			'https://example.test/🎉/中文/naïve?k=λ',
			'a'.repeat(20_000),
			'🎉'.repeat(5_000),
		];
		const a = 0x1357;
		const b = 0x2468;

		for (const s of samples) {
			const wasmSealed = backend.seal(s, a, b);
			const jsSealed = seal(bytesOf(s), a, b);
			assert.equal(wasmSealed, jsSealed);

			const wasmOpened = backend.open(wasmSealed, a, b);
			const jsOpened = open(jsSealed, a, b);
			assert.equal(wasmOpened, s);
			assert.equal(wasmOpened, jsOpened ? textOf(jsOpened) : null);
		}

		// Non-ASCII and invalid seal text return null cleanly.
		assert.equal(backend.open('🎉', a, b), null);
		assert.equal(backend.open('!!!', a, b), null);
	});
});

describe('wasm/codec.ts sharing and trap fallback', () => {
	test('forbidCodecModule disables own module, shareCodec registers once, and trapped backend falls back to JS', () => {
		forbidCodecModule();
		assert.equal(codecInModule(), false);

		let calls = 0;
		const poisonBackend = {
			build: 'poison',
			seal() {
				calls++;
				throw new WebAssembly.RuntimeError('simulated seal trap');
			},
			open() {
				calls++;
				throw new WebAssembly.RuntimeError('simulated open trap');
			},
		};

		assert.equal(
			shareCodec(() => poisonBackend),
			true,
		);
		assert.equal(
			shareCodec(() => null),
			false,
		);
		assert.equal(codecInModule(), true);

		// First seal hits poisonBackend, catches trap, drops shared, and returns JS result.
		const a = 0x33;
		const b = 0x77;
		const input = 'https://example.test/fallback';
		const sealed = sealText(input, a, b);
		assert.equal(calls, 1);
		assert.equal(codecInModule(), false);
		assert.equal(openText(sealed, a, b), input);
		// Trapped backend is never called again.
		assert.equal(calls, 1);
	});
});
