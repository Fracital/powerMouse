import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/controller/history.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('tellAcross clamps non-finite and negative across counts to 0', async () => {
	const { tellAcross } = await loadModule();
	const client = { historyAcross: 9 };
	const win = { __client: client };

	for (const bad of [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		-3,
		0,
	]) {
		tellAcross(win, '__client', bad);
		assert.equal(client.historyAcross, 0);
	}

	tellAcross(win, '__client', 5.9);
	assert.equal(client.historyAcross, 5);
});
