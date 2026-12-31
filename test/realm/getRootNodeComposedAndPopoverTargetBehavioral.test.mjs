import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualEvent,
			} from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, VirtualEvent } = mod;

describe('src/vdom/VirtualDOM.ts getRootNode composed and popovertarget with _exposedDocument behavioral', () => {
	test('getRootNode respects composed across nested shadow roots and returns _exposedDocument', () => {
		const doc = new VirtualDocument();
		const exposedDoc = { isExposedWrapper: true };
		doc._exposedDocument = exposedDoc;

		const host = doc.createElement('div');
		const outerSr = host.attachShadow({ mode: 'open' });
		const innerHost = doc.createElement('section');
		outerSr.appendChild(innerHost);
		const innerSr = innerHost.attachShadow({ mode: 'closed' });
		const leaf = doc.createElement('span');
		innerSr.appendChild(leaf);
		doc.appendChild(host);

		assert.equal(doc.getRootNode(), exposedDoc);
		assert.equal(host.getRootNode(), exposedDoc);
		assert.equal(outerSr.getRootNode(), outerSr);
		assert.equal(outerSr.getRootNode({ composed: true }), exposedDoc);
		assert.equal(leaf.getRootNode(), innerSr);
		assert.equal(leaf.getRootNode({ composed: true }), exposedDoc);

		const detached = doc.createElement('p');
		assert.equal(detached.getRootNode(), detached);
	});

	test('popovertarget click resolves target ID even when _exposedDocument is set', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const pop = doc.createElement('div');
		pop.id = 'my-pop';
		pop.setAttribute('popover', 'auto');
		const btn = doc.createElement('button');
		btn.setAttribute('popovertarget', 'my-pop');
		body.append(pop, btn);
		html.appendChild(body);
		doc.appendChild(html);

		doc._exposedDocument = { isExposedWrapper: true };

		btn.dispatchEvent(
			new VirtualEvent('click', { bubbles: true, cancelable: true }),
		);
		assert.equal(pop.matches(':popover-open'), true);
	});
});
