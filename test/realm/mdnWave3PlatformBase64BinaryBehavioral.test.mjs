import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualFileReader } from './src/realm/mdnWave3Platform';
				export { VirtualBlob } from './src/realm/mdnWebPlatform';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

function readAll(reader, blob, method) {
	return new Promise((resolve, reject) => {
		reader.addEventListener('load', () => resolve(reader.result));
		reader.addEventListener('error', () => reject(reader.error));
		reader[method](blob);
	});
}

test('VirtualFileReader readAsDataURL and readAsBinaryString match byte-for-byte across chunk boundaries', async () => {
	const { VirtualFileReader, VirtualBlob } = await loadPlatform();

	// Empty payload
	{
		const blob = new VirtualBlob([], { type: 'application/octet-stream' });
		assert.equal(
			await readAll(new VirtualFileReader(), blob, 'readAsDataURL'),
			'data:application/octet-stream;base64,',
		);
		assert.equal(
			await readAll(new VirtualFileReader(), blob, 'readAsBinaryString'),
			'',
		);
	}

	// Short payloads covering base64 rem 0, 1, 2
	for (const len of [1, 2, 3, 47, 48, 49, 8191, 8192, 8193, 20000]) {
		const bytes = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			bytes[i] = (i * 37 + 13) & 0xff;
		}
		const blob = new VirtualBlob([bytes], { type: 'image/png' });
		const dataUrl = await readAll(
			new VirtualFileReader(),
			blob,
			'readAsDataURL',
		);
		assert.equal(
			dataUrl,
			`data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
			`dataURL mismatch for length ${len}`,
		);

		const bin = await readAll(
			new VirtualFileReader(),
			blob,
			'readAsBinaryString',
		);
		assert.equal(bin.length, len, `binary length mismatch for ${len}`);
		for (let i = 0; i < len; i++) {
			assert.equal(
				bin.charCodeAt(i),
				bytes[i],
				`byte mismatch at ${i} (${len})`,
			);
		}
	}
});
