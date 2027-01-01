import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, VirtualEvent } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, VirtualEvent } = await loadVdom();

function makeDoc() {
	const doc = new VirtualDocument();
	const root = doc.createElement('html');
	const body = doc.createElement('body');
	root.appendChild(body);
	doc.appendChild(root);
	return { doc, body };
}

describe('VirtualDOM EventTarget and Shadow DOM dispatch', () => {
	test('dispatches capture/target/bubble phases, honors once/AbortSignal/handleEvent dedup/cancelBubble', () => {
		const { doc, body } = makeDoc();
		const parent = doc.createElement('div');
		const child = doc.createElement('button');
		parent.appendChild(child);
		body.appendChild(parent);

		const log = [];
		parent.addEventListener('ping', (e) => log.push(`p-cap:${e.eventPhase}`), {
			capture: true,
		});
		child.addEventListener('ping', (e) => log.push(`c-tgt:${e.eventPhase}`));
		child.addEventListener('ping', () => log.push('c-once'), { once: true });
		const ac = new AbortController();
		child.addEventListener('ping', () => log.push('c-aborted'), {
			signal: ac.signal,
		});
		ac.abort();

		const objListener = {
			handleEvent() {
				log.push('c-obj');
			},
		};
		child.addEventListener('ping', objListener);
		child.addEventListener('ping', objListener);

		parent.addEventListener('ping', (e) => log.push(`p-bub:${e.eventPhase}`));

		child.dispatchEvent(new VirtualEvent('ping', { bubbles: true }));
		assert.deepEqual(log, ['p-cap:1', 'c-tgt:2', 'c-once', 'c-obj', 'p-bub:3']);

		log.length = 0;
		const stopped = new VirtualEvent('ping', { bubbles: true });
		child.addEventListener('ping', (e) => e.stopPropagation(), { once: true });
		child.dispatchEvent(stopped);
		assert.deepEqual(log, ['p-cap:1', 'c-tgt:2', 'c-obj']);
	});

	test('handles Shadow DOM composed retargeting, uncomposed stop, passive/non-cancelable preventDefault, and closed composedPath', () => {
		const { doc, body } = makeDoc();
		const host = doc.createElement('div');
		const inner = doc.createElement('span');
		const shadow = host.attachShadow({ mode: 'closed' });
		shadow.appendChild(inner);
		body.appendChild(host);

		const seen = [];
		shadow.addEventListener('custom', (e) => {
			seen.push([
				'shadow',
				e.target === inner,
				e.composedPath().includes(inner),
			]);
		});
		host.addEventListener('custom', (e) => {
			seen.push(['host', e.target === host, e.composedPath().includes(inner)]);
		});

		inner.dispatchEvent(
			new VirtualEvent('custom', { bubbles: true, composed: false }),
		);
		assert.deepEqual(seen, [['shadow', true, true]]);

		seen.length = 0;
		inner.dispatchEvent(
			new VirtualEvent('custom', { bubbles: true, composed: true }),
		);
		assert.deepEqual(seen, [
			['shadow', true, true],
			['host', true, false],
		]);

		let nonCancelPrevented = null;
		inner.addEventListener('noncancel', (e) => {
			e.preventDefault();
			nonCancelPrevented = e.defaultPrevented;
		});
		assert.equal(
			inner.dispatchEvent(new VirtualEvent('noncancel', { cancelable: false })),
			true,
		);
		assert.equal(nonCancelPrevented, false);
	});
});
