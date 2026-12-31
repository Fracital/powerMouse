import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w532-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualBlob normalizes native endings/type, slices edge ranges, and returns defensive copies', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualBlob(['a'], { endings: 'crlf' }),
			TypeError,
		);

		// endings: 'native' normalizes string parts only; Uint8Array parts stay raw.
		const rawBytes = new Uint8Array([0x61, 0x0d, 0x0a, 0x62]);
		const b = new mod.VirtualBlob(['x\r\ny\rz', rawBytes], {
			endings: 'native',
			type: 'Text/Plain',
		});
		assert.equal(b.type, 'text/plain');
		assert.equal(await b.text(), 'x\ny\nza\r\nb');

		// Non-printable ASCII or >0x7e in type resets to empty string.
		const badType = new mod.VirtualBlob(['ok'], { type: 'text/plain\u00ff' });
		assert.equal(badType.type, '');

		// Defensive copies from arrayBuffer() and bytes().
		const ab = await b.arrayBuffer();
		new Uint8Array(ab)[0] = 0x5a;
		const copy = await b.bytes();
		copy[0] = 0x59;
		assert.equal((await b.text())[0], 'x');

		// slice() edge ranges: negative, inverted, NaN/Infinity.
		const s = new mod.VirtualBlob(['abcdef']);
		assert.equal(await s.slice(-3, -1).text(), 'de');
		assert.equal(await s.slice(4, 2).text(), '');
		assert.equal(
			await s.slice(Number.NaN, Number.POSITIVE_INFINITY).text(),
			'abcdef',
		);
		assert.equal(await s.slice(1, 3, 'TEXT/HTML').type, 'text/html');

		// stream() emits all bytes then closes.
		const reader = s.stream().getReader();
		const { value, done } = await reader.read();
		assert.equal(done, false);
		assert.equal(new TextDecoder().decode(value), 'abcdef');
		assert.equal((await reader.read()).done, true);
	} finally {
		await cleanup();
	}
});
