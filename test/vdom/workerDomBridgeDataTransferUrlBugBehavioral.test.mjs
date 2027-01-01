import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadBridge() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { BridgeDataTransfer } from './src/vdom/WorkerDomBridge.ts';`,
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

test('BridgeDataTransfer.getData("url") skips uri-list comments and blank lines per HTML 6.7.6', async () => {
	const { BridgeDataTransfer } = await loadBridge();
	const dt = new BridgeDataTransfer();
	const raw =
		'  # comment line\r\n   \r\n  https://first.example/a?x=1  \r\nhttps://second.example/b\r\n';
	dt.setData('text/uri-list', raw);

	assert.equal(dt.getData('url'), 'https://first.example/a?x=1');
	assert.equal(dt.getData('URL'), 'https://first.example/a?x=1');
	assert.equal(dt.getData('text/uri-list'), raw);

	dt.setData('text/uri-list', '# only comment\r\n   \n# another');
	assert.equal(dt.getData('url'), '');
	assert.equal(dt.getData('text/uri-list'), '# only comment\r\n   \n# another');
});
