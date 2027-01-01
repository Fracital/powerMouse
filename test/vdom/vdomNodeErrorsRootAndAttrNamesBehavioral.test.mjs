import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualDocument } = await loadVdom();

describe('VirtualDOM validation errors, connectedness, getRootNode, and DOM hierarchy', () => {
	test('createElement and setAttribute throw InvalidCharacterError on invalid names and getAttributeNames lists attrs', () => {
		const doc = new VirtualDocument();
		for (const bad of ['', '1div', 'div span', '<div']) {
			assert.throws(
				() => doc.createElement(bad),
				(err) => err.name === 'InvalidCharacterError',
				bad,
			);
		}
		const el = doc.createElement('div');
		for (const bad of ['', 'a b', 'a=b', 'a"b', 'a<b']) {
			assert.throws(
				() => el.setAttribute(bad, '1'),
				(err) => err.name === 'InvalidCharacterError',
				bad,
			);
		}
		el.setAttribute('id', 'x');
		el.setAttribute('data-k', 'v');
		assert.deepEqual(el.getAttributeNames(), ['id', 'data-k']);
	});

	test('isConnected and getRootNode track document and ShadowRoot boundaries', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('html');
		const body = doc.createElement('body');
		const host = doc.createElement('div');
		const orphan = doc.createElement('span');

		assert.equal(orphan.isConnected, false);
		assert.equal(orphan.getRootNode(), orphan);

		root.appendChild(body);
		body.appendChild(host);
		doc.appendChild(root);

		const shadow = host.attachShadow({ mode: 'open' });
		const inner = doc.createElement('p');
		shadow.appendChild(inner);

		assert.equal(host.isConnected, true);
		assert.equal(inner.isConnected, true);
		assert.equal(inner.getRootNode(), shadow);
		assert.equal(inner.getRootNode({ composed: false }), shadow);
		assert.equal(inner.getRootNode({ composed: true }), doc);

		body.removeChild(host);
		assert.equal(host.isConnected, false);
		assert.equal(inner.isConnected, false);
	});

	test('removeChild, insertBefore, replaceChild, and appendChild enforce NotFoundError and HierarchyRequestError', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('html');
		const body = doc.createElement('body');
		root.appendChild(body);
		doc.appendChild(root);

		const a = doc.createElement('div');
		const b = doc.createElement('span');
		const other = doc.createElement('em');
		a.appendChild(b);
		body.appendChild(a);

		const isDomErr = (name) => (err) =>
			err.name === name || String(err.message).startsWith(`${name}:`);
		assert.throws(() => a.removeChild(other), isDomErr('NotFoundError'));
		assert.throws(
			() => a.insertBefore(other, other),
			isDomErr('NotFoundError'),
		);
		assert.throws(
			() => a.replaceChild(doc.createElement('p'), other),
			isDomErr('NotFoundError'),
		);
		assert.throws(() => a.appendChild(a), isDomErr('HierarchyRequestError'));
		assert.throws(() => b.appendChild(a), isDomErr('HierarchyRequestError'));

		// Self-referential insertBefore/replaceChild on an existing child are no-ops
		a.insertBefore(b, b);
		assert.equal(a.firstChild, b);
		a.replaceChild(b, b);
		assert.equal(a.firstChild, b);

		// Document accepts Comment; text/comment parents and Document/ShadowRoot children reject
		doc.appendChild(doc.createComment('ok'));
		const txt = doc.createTextNode('txt');
		assert.throws(
			() => txt.appendChild(doc.createElement('div')),
			isDomErr('HierarchyRequestError'),
		);
		assert.throws(() => a.appendChild(doc), isDomErr('HierarchyRequestError'));
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		assert.throws(() => a.appendChild(sr), isDomErr('HierarchyRequestError'));
	});
});
