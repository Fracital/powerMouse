import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('composed events cross open and closed detached ShadowRoot boundaries', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVirtualDOM();
	for (const mode of ['open', 'closed']) {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode });
		const inner = doc.createElement('span');
		sr.appendChild(inner);

		assert.equal(doc._shadowRoots.size, 0);

		const log = [];
		host.addEventListener('ping', () => log.push('host'));
		sr.addEventListener('ping', () => log.push('sr'));
		inner.addEventListener('ping', () => log.push('inner'));

		inner.dispatchEvent(
			new VirtualEvent('ping', { bubbles: true, composed: true }),
		);
		assert.deepEqual(log, ['inner', 'sr', 'host'], `${mode} composed`);

		const nonComposedLog = [];
		host.addEventListener('pong', () => nonComposedLog.push('host'));
		sr.addEventListener('pong', () => nonComposedLog.push('sr'));
		inner.addEventListener('pong', () => nonComposedLog.push('inner'));

		inner.dispatchEvent(
			new VirtualEvent('pong', { bubbles: true, composed: false }),
		);
		assert.deepEqual(
			nonComposedLog,
			['inner', 'sr'],
			`${mode} non-composed stops at shadow root`,
		);
	}
});

test('slotted light-DOM events inside a detached shadow host traverse slot', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const host = doc.createElement('div');
	const sr = host.attachShadow({ mode: 'open' });
	const slot = doc.createElement('slot');
	sr.appendChild(slot);
	const child = doc.createElement('p');
	host.appendChild(child);

	assert.equal(doc._shadowRoots.size, 0);

	const log = [];
	child.addEventListener('tap', () => log.push('child'));
	slot.addEventListener('tap', () => log.push('slot'));
	sr.addEventListener('tap', () => log.push('sr'));
	host.addEventListener('tap', () => log.push('host'));

	child.dispatchEvent(
		new VirtualEvent('tap', { bubbles: true, composed: true }),
	);
	assert.deepEqual(log, ['child', 'slot', 'sr', 'host']);
});
