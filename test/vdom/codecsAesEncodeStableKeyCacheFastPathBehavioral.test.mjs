import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadCodecs() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				import AES from 'crypto-js/aes';
				import MD5 from 'crypto-js/md5';
				export { AESCodec, encodeCodecURI } from './src/Codecs.ts';
				export function referenceEncodeStable(key, input) {
					const salt = MD5(key + '\\n' + input);
					salt.sigBytes = 8;
					salt.clamp();
					return AES.encrypt(input, key, { salt }).toString();
				}
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('AESCodec.encodeStable matches reference OpenSSL ciphertext byte-for-byte and decodes cleanly', async () => {
	const { AESCodec, encodeCodecURI, referenceEncodeStable } =
		await loadCodecs();
	const key = 'w1106-secret-key';
	const codec = new AESCodec(key);
	const samples = [
		'',
		'https://example.com/path?a=1&b=2#frag',
		'hello world',
		'unicode-\u00e9-\u2603',
	];
	for (const input of samples) {
		const expected = encodeCodecURI(referenceEncodeStable(key, input));
		const first = codec.encodeStable(input);
		const second = codec.encodeStable(input);
		assert.equal(first, expected, `first mismatch for ${input}`);
		assert.equal(second, expected, `cached mismatch for ${input}`);
		assert.equal(codec.decode(first), input, `decode mismatch for ${input}`);
	}
});

test('cached AESCodec.encodeStable beats uncached EvpKDF reference', async () => {
	const { AESCodec, encodeCodecURI, referenceEncodeStable } =
		await loadCodecs();
	const key = 'w1106-bench-key';
	const codec = new AESCodec(key);
	const input = 'https://example.com/assets/app.bundle.js?v=12345';

	// Warm cache for input.
	assert.equal(
		codec.encodeStable(input),
		encodeCodecURI(referenceEncodeStable(key, input)),
	);

	let sink = 0;
	for (let i = 0; i < 40; i++) {
		sink +=
			codec.encodeStable(input).length +
			encodeCodecURI(referenceEncodeStable(key, input)).length;
	}
	const tRef = [];
	const tOpt = [];
	const iters = 150;
	for (let r = 0; r < 15; r++) {
		const mr = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				sink += encodeCodecURI(referenceEncodeStable(key, input)).length;
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		const mo = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				sink += codec.encodeStable(input).length;
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			tRef.push(mr());
			tOpt.push(mo());
		} else {
			tOpt.push(mo());
			tRef.push(mr());
		}
	}
	tRef.sort((a, b) => a - b);
	tOpt.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tOpt[7] < tRef[7],
		`expected cached encodeStable p50 (${tOpt[7].toFixed(2)}us) < ref p50 (${tRef[7].toFixed(2)}us)`,
	);
});
