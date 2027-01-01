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

const { StompRealm } = await loadStompRealm();

describe('realm/StompRealm error conversion and prototype isolation', () => {
	test('converts thrown guest errors to host TypeError, preserves SecurityError code 18, and isolates Object.prototype', () => {
		const realm = new StompRealm();
		try {
			assert.throws(
				() => realm.evaluate('throw new Error("boom")'),
				(err) => err instanceof TypeError && /boom/.test(err.message),
			);

			assert.throws(
				() =>
					realm.evaluate('throw new DOMException("blocked", "SecurityError")'),
				(err) => err.name === 'SecurityError' && err.code === 18,
			);

			realm.evaluate('Object.prototype.stompRealmPolluted = "yes"');
			assert.equal({}.stompRealmPolluted, undefined);
			assert.equal(realm.evaluate('({}).stompRealmPolluted'), 'yes');
		} finally {
			realm.dispose();
		}
	});
});
