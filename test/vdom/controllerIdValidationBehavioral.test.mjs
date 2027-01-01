import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadControllerId() {
	const result = await esbuild.build({
		entryPoints: ['src/controller/id.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { ID_PATTERN, controllerId } = await loadControllerId();

describe('src/controller/id controllerId validation', () => {
	test('accepts valid [A-Za-z0-9_-]{1,32} ids and rejects invalid values with TypeError', () => {
		assert.equal(ID_PATTERN.test('abc_123-XYZ'), true);
		assert.equal(controllerId('a'), 'a');
		assert.equal(controllerId('a'.repeat(32)), 'a'.repeat(32));
		assert.equal(controllerId('tab_01-ok'), 'tab_01-ok');

		for (const bad of ['', 'a'.repeat(33), 'a/b', 'a.b', 'a b', null, 123]) {
			assert.throws(
				() => controllerId(bad),
				(err) => err instanceof TypeError,
				`expected TypeError for ${JSON.stringify(bad)}`,
			);
		}
	});
});
