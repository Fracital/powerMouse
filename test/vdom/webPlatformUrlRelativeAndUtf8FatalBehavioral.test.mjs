import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualURL,
					VirtualTextDecoder,
				} from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualURL resolves relative URLs identically to native URL', async () => {
	const { VirtualURL } = await loadWebPlatform();
	const base = 'https://example.test/dir/sub/page.html?old=1#frag';
	const cases = [
		'',
		'?new=2',
		'#section',
		'//cdn.example.test/asset.js',
		'../../../../a',
	];
	for (const input of cases) {
		assert.equal(
			new VirtualURL(input, base).href,
			new URL(input, base).href,
			JSON.stringify(input),
		);
	}
});

test('VirtualTextDecoder rejects malformed UTF-8 in fatal mode and matches native U+FFFD replacement counts', async () => {
	const { VirtualTextDecoder } = await loadWebPlatform();

	// E255: fatal: true rejects overlong, surrogate, and >U+10FFFF sequences.
	const fatalSamples = [
		new Uint8Array([0xc0, 0xaf]), // overlong 2-byte
		new Uint8Array([0xe0, 0x80, 0xaf]), // overlong 3-byte
		new Uint8Array([0xf0, 0x80, 0x80, 0xaf]), // overlong 4-byte
		new Uint8Array([0xed, 0xa0, 0x80]), // UTF-16 surrogate
		new Uint8Array([0xf4, 0x90, 0x80, 0x80]), // above U+10FFFF
	];
	const vFatal = new VirtualTextDecoder('utf-8', { fatal: true });
	for (const bytes of fatalSamples) {
		assert.throws(() => vFatal.decode(bytes), TypeError);
	}

	// E256: non-fatal mode matches native U+FFFD replacement counts.
	const replaceSamples = [
		new Uint8Array([0xc0, 0xaf]),
		new Uint8Array([0xe0, 0x80, 0xaf]),
		new Uint8Array([0xf0, 0x80, 0x80, 0xaf]),
		new Uint8Array([0xc3, 0x28]),
		new Uint8Array([0xe2, 0x82, 0x61]),
	];
	const vDec = new VirtualTextDecoder('utf-8');
	const nDec = new TextDecoder('utf-8');
	for (const bytes of replaceSamples) {
		assert.equal(vDec.decode(bytes), nDec.decode(bytes));
	}
});
