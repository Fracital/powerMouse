import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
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

test('event handler return false prevents default while addEventListener does not', async () => {
	const { VirtualDocument, VirtualEvent } = await loadModule();
	const doc = new VirtualDocument();

	const el1 = doc.createElement('a');
	el1.onclick = () => false;
	const ev1 = new VirtualEvent('click', { cancelable: true });
	assert.equal(el1.dispatchEvent(ev1), false);
	assert.equal(ev1.defaultPrevented, true);

	const el2 = doc.createElement('a');
	el2.addEventListener('click', () => false);
	const ev2 = new VirtualEvent('click', { cancelable: true });
	assert.equal(el2.dispatchEvent(ev2), true);
	assert.equal(ev2.defaultPrevented, false);
});

test('listener list mutation during dispatch skips removed and defers added listeners', async () => {
	const { VirtualDocument, VirtualEvent } = await loadModule();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	const log = [];

	const l2 = () => log.push('l2');
	const l3 = () => log.push('l3');
	const l1 = () => {
		log.push('l1');
		el.removeEventListener('click', l2);
		el.addEventListener('click', l3);
	};

	el.addEventListener('click', l1);
	el.addEventListener('click', l2);

	el.dispatchEvent(new VirtualEvent('click'));
	assert.deepEqual(log, ['l1']);

	log.length = 0;
	el.dispatchEvent(new VirtualEvent('click'));
	assert.deepEqual(log, ['l1', 'l3']);
});

test('addEventListener { signal } removes listener on abort and skips already-aborted signal', async () => {
	const { VirtualDocument, VirtualEvent } = await loadModule();
	const doc = new VirtualDocument();
	const el = doc.createElement('button');
	let count = 0;

	const ac = new AbortController();
	el.addEventListener('click', () => count++, { signal: ac.signal });
	el.dispatchEvent(new VirtualEvent('click'));
	assert.equal(count, 1);

	ac.abort();
	el.dispatchEvent(new VirtualEvent('click'));
	assert.equal(count, 1);

	const already = new AbortController();
	already.abort();
	el.addEventListener('click', () => count++, { signal: already.signal });
	el.dispatchEvent(new VirtualEvent('click'));
	assert.equal(count, 1);
});
