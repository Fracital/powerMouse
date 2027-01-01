import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('classList indexed access and RadioNodeList reject leading-zero, negative, and non-digit keys', async () => {
	const { VirtualDocument, VirtualRadioNodeList } = await loadVDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	el.setAttribute('class', 'alpha beta gamma');

	assert.equal(el.classList[0], 'alpha');
	assert.equal(el.classList[1], 'beta');
	assert.equal(el.classList[2], 'gamma');
	assert.equal(el.classList[3], undefined);
	assert.equal(el.classList['01'], undefined);
	assert.equal(el.classList['-1'], undefined);
	assert.equal(el.classList['length'], 3);
	assert.equal(0 in el.classList, true);
	assert.equal('00' in el.classList, false);

	const a = doc.createElement('input');
	const b = doc.createElement('input');
	const list = new VirtualRadioNodeList([a, b]);
	assert.equal(list[0], a);
	assert.equal(list[1], b);
	assert.equal(list[2], undefined);
	assert.equal(list['01'], undefined);
});
