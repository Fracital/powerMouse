import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, VirtualEvent } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('VirtualDOM _getEventHandler, dispatchEvent, and isEqualNode preserve exact semantics with single Map.get', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVdom();
	const doc = new VirtualDocument({ url: 'https://example.com/' });

	const el = doc.createElement('div');
	assert.equal(el._getEventHandler('click'), null);

	let calls = 0;
	const fn = () => {
		calls++;
	};
	el._setEventHandler('click', fn);
	assert.equal(el._getEventHandler('click'), fn);
	el.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(calls, 1);

	el._setEventHandler('click', null);
	assert.equal(el._getEventHandler('click'), null);
	el.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(calls, 1);

	const a = doc.createElement('div');
	const b = doc.createElement('div');
	a.setAttribute('id', 'x');
	a.setAttribute('data-k', '1');
	b.setAttribute('id', 'x');
	b.setAttribute('data-k', '1');
	assert.equal(a.isEqualNode(b), true);
	b.setAttribute('data-k', '2');
	assert.equal(a.isEqualNode(b), false);
});

test('single Map.get beats Map.has + Map.get double lookup', () => {
	const map = new Map();
	for (let i = 0; i < 16; i++) {
		map.set(`k${i}`, `v${i}`);
	}
	const doubleLookup = (k) => (map.has(k) ? map.get(k) : undefined);
	const singleLookup = (k) => map.get(k);

	let sink = 0;
	for (let i = 0; i < 2000; i++) {
		const k = `k${i & 15}`;
		sink += doubleLookup(k).length + singleLookup(k).length;
	}
	const td = [];
	const ts = [];
	const iters = 10000;
	for (let r = 0; r < 15; r++) {
		const md = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				const v = doubleLookup(`k${i & 15}`);
				if (v !== undefined) sink += v.length;
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				const v = singleLookup(`k${i & 15}`);
				if (v !== undefined) sink += v.length;
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			td.push(md());
			ts.push(ms());
		} else {
			ts.push(ms());
			td.push(md());
		}
	}
	td.sort((a, b) => a - b);
	ts.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		ts[7] <= td[7],
		`expected single get p50 (${ts[7].toFixed(4)}us) <= has+get p50 (${td[7].toFixed(4)}us)`,
	);
});
