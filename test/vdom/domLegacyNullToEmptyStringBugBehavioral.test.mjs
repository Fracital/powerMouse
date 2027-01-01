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

test('CharacterData.data, Node.textContent, and innerHTML treat null as empty string', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();

	const t = doc.createTextNode('hi');
	t.data = null;
	assert.equal(t.data, '');
	t.data = 'back';
	t.data = undefined;
	assert.equal(t.data, '');

	const c = doc.createComment('note');
	c.data = null;
	assert.equal(c.data, '');
	c.data = 'again';
	c.data = undefined;
	assert.equal(c.data, '');

	const el = doc.createElement('div');
	el.textContent = 'hello';
	el.textContent = null;
	assert.equal(el.textContent, '');
	el.textContent = 'world';
	el.textContent = undefined;
	assert.equal(el.textContent, '');

	el.innerHTML = '<span>x</span>';
	el.innerHTML = null;
	assert.equal(el.innerHTML, '');

	const host = doc.createElement('div');
	const sr = host.attachShadow({ mode: 'open' });
	sr.innerHTML = '<p>y</p>';
	sr.innerHTML = null;
	assert.equal(sr.innerHTML, '');
});
