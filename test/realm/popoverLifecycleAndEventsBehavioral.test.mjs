import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				setDocumentPopoverHook,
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

const { VirtualDocument, setDocumentPopoverHook } = mod;

describe('src/vdom/VirtualDOM.ts popover lifecycle and events behavioral', () => {
	test('throws NotSupportedError without popover attr and InvalidStateError when disconnected', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');

		assert.throws(
			() => el.showPopover(),
			(err) => err?.name === 'NotSupportedError',
		);
		assert.throws(
			() => el.hidePopover(),
			(err) => err?.name === 'NotSupportedError',
		);
		assert.throws(
			() => el.togglePopover(),
			(err) => err?.name === 'NotSupportedError',
		);

		el.setAttribute('popover', 'auto');
		assert.throws(
			() => el.showPopover(),
			(err) => err?.name === 'InvalidStateError',
		);
	});

	test('cancels open via beforetoggle, tracks toggle events, hook calls, and nested close order', () => {
		const doc = new VirtualDocument();
		const hookLog = [];
		setDocumentPopoverHook(doc, (el, open) => hookLog.push([el.id, open]));

		const parent = doc.createElement('div');
		parent.id = 'parent';
		parent.setAttribute('popover', 'auto');
		const child = doc.createElement('div');
		child.id = 'child';
		child.setAttribute('popover', 'auto');
		parent.appendChild(child);
		doc.appendChild(parent);

		const blockOnce = (ev) => {
			ev.preventDefault();
			parent.removeEventListener('beforetoggle', blockOnce);
		};
		parent.addEventListener('beforetoggle', blockOnce);
		parent.showPopover();
		assert.equal(parent.matches(':popover-open'), false);
		assert.deepEqual(hookLog, []);

		const events = [];
		for (const [label, node] of [
			['p', parent],
			['c', child],
		]) {
			node.addEventListener('beforetoggle', (ev) =>
				events.push(`${label}:before:${ev.oldState}->${ev.newState}`),
			);
			node.addEventListener('toggle', (ev) =>
				events.push(`${label}:toggle:${ev.oldState}->${ev.newState}`),
			);
		}

		assert.equal(parent.togglePopover(true), true);
		assert.equal(child.togglePopover({ force: true }), true);
		assert.equal(parent.matches(':popover-open'), true);
		assert.equal(child.matches(':popover-open'), true);

		// Hiding parent closes nested child first.
		assert.equal(parent.togglePopover(), false);
		assert.equal(child.matches(':popover-open'), false);
		assert.equal(parent.matches(':popover-open'), false);
		assert.deepEqual(hookLog, [
			['parent', true],
			['child', true],
			['child', false],
			['parent', false],
		]);
		assert.deepEqual(events, [
			'p:before:closed->open',
			'p:toggle:closed->open',
			'c:before:closed->open',
			'c:toggle:closed->open',
			'c:before:open->closed',
			'c:toggle:open->closed',
			'p:before:open->closed',
			'p:toggle:open->closed',
		]);
	});
});
