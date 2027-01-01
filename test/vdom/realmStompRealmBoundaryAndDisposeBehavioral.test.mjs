import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadStompRealm() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/StompRealm.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { StompRealm, hashContent } = await loadStompRealm();

describe('realm/StompRealm boundary, eval, and dispose guards', () => {
	test('handles hashContent, primitive eval, callable boundary, raw object rejection, and post-dispose rejection', () => {
		assert.equal(hashContent('hello'), hashContent('hello'));
		assert.notEqual(hashContent('hello'), hashContent('world'));

		const realm = new StompRealm();
		assert.equal(realm.evaluate('2 + 3 * 4'), 14);
		assert.equal(realm.evaluate('"ok"'), 'ok');

		const add = realm.evaluate('(a, b) => a + b');
		assert.equal(typeof add, 'function');
		assert.equal(add(3, 4), 7);

		assert.throws(() => realm.evaluate('({ a: 1 })'), TypeError);

		realm.dispose();
		assert.throws(() => realm.evaluate('1 + 1'), TypeError);
	});
});
