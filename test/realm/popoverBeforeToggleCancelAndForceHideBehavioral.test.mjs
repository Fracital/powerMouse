import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts popover beforetoggle cancellation and force hide behavioral', () => {
	test('canceling beforetoggle or disconnecting/removing popover inside listener aborts showPopover', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const pop = doc.createElement('div');
		pop.setAttribute('popover', 'auto');
		body.appendChild(pop);
		html.appendChild(body);
		doc.appendChild(html);

		const toggleEvents = [];
		pop.addEventListener('toggle', (e) => toggleEvents.push(e.newState));

		const cancelOnce = (e) => {
			e.preventDefault();
			pop.removeEventListener('beforetoggle', cancelOnce);
		};
		pop.addEventListener('beforetoggle', cancelOnce);
		pop.showPopover();
		assert.equal(pop.matches(':popover-open'), false);
		assert.equal(toggleEvents.length, 0);

		// Removing the popover attribute during beforetoggle aborts opening.
		const stripAttr = () => {
			pop.removeAttribute('popover');
			pop.removeEventListener('beforetoggle', stripAttr);
		};
		pop.addEventListener('beforetoggle', stripAttr);
		pop.showPopover();
		assert.equal(pop.matches(':popover-open'), false);
		assert.equal(toggleEvents.length, 0);

		// Disconnecting during beforetoggle aborts opening.
		pop.setAttribute('popover', 'auto');
		const detach = () => {
			pop.remove();
			pop.removeEventListener('beforetoggle', detach);
		};
		pop.addEventListener('beforetoggle', detach);
		pop.showPopover();
		assert.equal(pop.matches(':popover-open'), false);
		assert.equal(toggleEvents.length, 0);
	});

	test('hidePopover guards non-popovers and _forceHidePopover(false) closes nested stack silently', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const plain = doc.createElement('div');
		body.appendChild(plain);
		html.appendChild(body);
		doc.appendChild(html);

		assert.throws(
			() => plain.hidePopover(),
			(err) => err?.name === 'NotSupportedError',
		);

		const outer = doc.createElement('div');
		outer.setAttribute('popover', 'auto');
		const inner = doc.createElement('div');
		inner.setAttribute('popover', 'auto');
		outer.appendChild(inner);
		body.appendChild(outer);

		outer.hidePopover(); // No-op when closed.
		outer.showPopover();
		inner.showPopover();
		assert.equal(outer.matches(':popover-open'), true);
		assert.equal(inner.matches(':popover-open'), true);

		const events = [];
		for (const el of [outer, inner]) {
			el.addEventListener('beforetoggle', (e) =>
				events.push(`${el === outer ? 'outer' : 'inner'}:before:${e.newState}`),
			);
			el.addEventListener('toggle', (e) =>
				events.push(`${el === outer ? 'outer' : 'inner'}:toggle:${e.newState}`),
			);
		}

		outer._forceHidePopover(false);
		assert.equal(outer.matches(':popover-open'), false);
		assert.equal(inner.matches(':popover-open'), false);
		assert.deepEqual(events, []);
	});
});
