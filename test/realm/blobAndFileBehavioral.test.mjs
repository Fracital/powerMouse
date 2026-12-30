import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualBlob,
				VirtualFile,
			} from './src/realm/mdnWebPlatform.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebPlatform.ts VirtualBlob and VirtualFile behavioral', () => {
	test('VirtualBlob combines parts, normalizes endings/type, slices, and reads via arrayBuffer/bytes/text/stream', async () => {
		const { VirtualBlob } = await loadWebPlatform();

		assert.throws(
			() => new VirtualBlob(['x'], { endings: 'invalid' }),
			/Invalid endings value/,
		);

		const b = new VirtualBlob(
			['hi\r\n', new Uint8Array([65, 66]), new ArrayBuffer(1)],
			{ type: 'TEXT/PLAIN', endings: 'native' },
		);
		assert.equal(b.type, 'text/plain');
		assert.equal(b.size, 6);
		assert.equal(await b.text(), 'hi\nAB\0');

		const buf = await b.arrayBuffer();
		assert.equal(buf.byteLength, 6);
		const bytes = await b.bytes();
		bytes[0] = 0x7a;
		assert.equal(await b.text(), 'hi\nAB\0');

		const reader = b.stream().getReader();
		const { value, done } = await reader.read();
		assert.equal(done, false);
		assert.equal(value.byteLength, 6);
		assert.equal((await reader.read()).done, true);

		assert.equal(await b.slice(-3, -1, 'text/custom').text(), 'AB');
		assert.equal(b.slice(-3, -1, 'text/custom').type, 'text/custom');
		assert.equal(b.slice(NaN, 2).size, 2);
		assert.equal(b.slice(0, -Infinity).size, 0);
		assert.equal(b.slice(0, Infinity).size, 6);
	});

	test('VirtualFile stores name, lastModified, webkitRelativePath, and inherits VirtualBlob', async () => {
		const { VirtualBlob, VirtualFile } = await loadWebPlatform();

		const f = new VirtualFile(['data'], 'report.txt', {
			type: 'text/plain',
			lastModified: 1700000000.9,
			webkitRelativePath: 'dir/report.txt',
		});
		assert.equal(f instanceof VirtualBlob, true);
		assert.equal(f.name, 'report.txt');
		assert.equal(f.type, 'text/plain');
		assert.equal(f.lastModified, 1700000000);
		assert.equal(f.webkitRelativePath, 'dir/report.txt');
		assert.equal(await f.text(), 'data');

		const nonFinite = new VirtualFile([], 'x', { lastModified: NaN });
		assert.equal(nonFinite.lastModified, 0);
		assert.equal(nonFinite.webkitRelativePath, '');
	});
});
