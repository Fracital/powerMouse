import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadWave3() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualCompressionStream,
					VirtualDecompressionStream,
					VirtualFileReader,
					VirtualCustomElementRegistry,
					VirtualDataTransfer,
					VirtualSelection,
				} from './src/realm/mdnWave3Platform.ts';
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
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('mdnWave3Platform classes expose spec Symbol.toStringTag values', async () => {
	const {
		VirtualCompressionStream,
		VirtualDecompressionStream,
		VirtualFileReader,
		VirtualCustomElementRegistry,
		VirtualDataTransfer,
		VirtualSelection,
	} = await loadWave3();

	const tag = (value) => Object.prototype.toString.call(value);
	assert.equal(
		tag(new VirtualCompressionStream('gzip')),
		'[object CompressionStream]',
	);
	assert.equal(
		tag(new VirtualDecompressionStream('gzip')),
		'[object DecompressionStream]',
	);
	assert.equal(tag(new VirtualFileReader()), '[object FileReader]');
	assert.equal(
		tag(new VirtualCustomElementRegistry()),
		'[object CustomElementRegistry]',
	);
	assert.equal(tag(new VirtualDataTransfer()), '[object DataTransfer]');
	assert.equal(tag(new VirtualSelection()), '[object Selection]');
});
