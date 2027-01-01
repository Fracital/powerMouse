import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadBlocker() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { Blocker } from './src/server/blocker.ts';`,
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
	const mod = await import(url);
	return mod.Blocker;
}

test('Blocker.cosmeticResources and classIds degrade cleanly when engine is not ready', async () => {
	const Blocker = await loadBlocker();
	const blocker = new Blocker({ lists: [] });

	assert.equal(blocker.cosmeticResources('https://example.com/page'), null);
	assert.equal(blocker.cosmeticResources('not-a-url'), null);
	assert.deepEqual(blocker.classIds(['ad-box'], ['banner'], []), []);

	const disabled = new Blocker({ lists: [], cosmetic: false });
	assert.deepEqual(disabled.classIds(['ad-box'], ['banner'], []), []);
});
