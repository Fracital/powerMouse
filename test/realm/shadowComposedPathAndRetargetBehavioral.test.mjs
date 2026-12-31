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

describe('src/vdom/VirtualDOM.ts nested shadow composedPath and retargeting behavioral', () => {
	test('composedPath filters closed shadow trees while keeping open ancestors and retargeting target', () => {
		const doc = new VirtualDocument();
		const outerHost = doc.createElement('div');
		const openShadow = outerHost.attachShadow({ mode: 'open' });
		const innerHost = doc.createElement('section');
		openShadow.appendChild(innerHost);
		const closedShadow = innerHost.attachShadow({ mode: 'closed' });
		const leaf = doc.createElement('button');
		closedShadow.appendChild(leaf);
		doc.appendChild(outerHost);

		const seen = {};
		const record = (name) => (e) => {
			seen[name] = {
				target: e.target,
				path: e.composedPath(),
			};
		};

		leaf.addEventListener('ping', record('leaf'));
		closedShadow.addEventListener('ping', record('closedShadow'));
		innerHost.addEventListener('ping', record('innerHost'));
		openShadow.addEventListener('ping', record('openShadow'));
		outerHost.addEventListener('ping', record('outerHost'));

		leaf.dispatchEvent(
			new VirtualEvent('ping', { bubbles: true, composed: true }),
		);

		// Inside the closed shadow root, listeners see the real leaf and full path.
		assert.equal(seen.leaf.target, leaf);
		assert.deepEqual(seen.leaf.path, [
			leaf,
			closedShadow,
			innerHost,
			openShadow,
			outerHost,
			doc,
		]);
		assert.equal(seen.closedShadow.target, leaf);

		// Outside the closed shadow root, target retargets to innerHost and closed nodes disappear.
		assert.equal(seen.innerHost.target, innerHost);
		assert.deepEqual(seen.innerHost.path, [
			innerHost,
			openShadow,
			outerHost,
			doc,
		]);
		assert.equal(seen.openShadow.target, innerHost);
		assert.deepEqual(seen.openShadow.path, [
			innerHost,
			openShadow,
			outerHost,
			doc,
		]);

		// Outside the open shadow root, target retargets to outerHost and open shadow nodes disappear.
		assert.equal(seen.outerHost.target, outerHost);
		assert.deepEqual(seen.outerHost.path, [
			innerHost,
			openShadow,
			outerHost,
			doc,
		]);
	});

	test('retargetForCurrentTarget maps document target to _exposedDocument when set', () => {
		const doc = new VirtualDocument();
		const exposed = { isExposedDoc: true };
		doc._exposedDocument = exposed;
		const host = doc.createElement('div');
		doc.appendChild(host);

		let observedTarget = null;
		doc.addEventListener('docping', (e) => {
			observedTarget = e.target;
		});
		const ev = new VirtualEvent('docping', { bubbles: false });
		doc.dispatchEvent(ev);
		assert.equal(observedTarget, doc);
		assert.equal(ev.target, exposed);
	});
});
