import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('attachShadow accepts default/named/manual slotAssignment and throws TypeError on invalid enum values', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();

	const dDefault = doc.createElement('div');
	assert.equal(dDefault.attachShadow({ mode: 'open' }).slotAssignment, 'named');

	const dNamed = doc.createElement('div');
	assert.equal(
		dNamed.attachShadow({ mode: 'open', slotAssignment: 'named' })
			.slotAssignment,
		'named',
	);

	const dManual = doc.createElement('div');
	assert.equal(
		dManual.attachShadow({ mode: 'open', slotAssignment: 'manual' })
			.slotAssignment,
		'manual',
	);

	for (const bad of ['invalid', 'MANUAL', '', null, 123]) {
		const host = doc.createElement('div');
		assert.throws(
			() => host.attachShadow({ mode: 'open', slotAssignment: bad }),
			TypeError,
		);
		assert.equal(host.shadowRoot, null);
	}
});
