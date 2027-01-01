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

test('insertAdjacentHTML converts null and undefined as plain DOMString', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const host = doc.createElement('div');
	const target = doc.createElement('span');
	host.appendChild(target);

	target.insertAdjacentHTML('afterbegin', null);
	assert.equal(target.innerHTML, 'null');

	target.insertAdjacentHTML('beforeend', undefined);
	assert.equal(target.innerHTML, 'nullundefined');

	target.insertAdjacentHTML('beforebegin', null);
	target.insertAdjacentHTML('afterend', undefined);
	assert.equal(host.innerHTML, 'null<span>nullundefined</span>undefined');

	// Empty string remains a no-op for valid positions.
	target.insertAdjacentHTML('afterbegin', '');
	assert.equal(target.innerHTML, 'nullundefined');

	// Invalid position still throws SyntaxError even for null/empty text.
	assert.throws(
		() => target.insertAdjacentHTML('invalid', ''),
		(err) => err.name === 'SyntaxError',
	);
});
