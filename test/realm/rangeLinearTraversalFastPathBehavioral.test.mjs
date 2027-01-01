import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadDomCore() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1024-beh-'));
	const out = path.join(dir, 'mdnDomCore.mjs');
	await build({
		entryPoints: ['src/vdom/mdnDomCore.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
}

test('VirtualRange toString, cloneContents, and extractContents avoid comparePoints loops', () => {
	const src = readFileSync('src/vdom/mdnDomCore.ts', 'utf8');
	assert.equal(src.includes('comparePoints(common, i'), false);
	assert.equal(src.includes('common.childNodes.slice()'), false);
	const toStringStart = src.indexOf('\ttoString(): string {');
	const toStringEnd = src.indexOf('\tgetClientRects():', toStringStart);
	assert.ok(toStringStart !== -1 && toStringEnd > toStringStart);
	assert.equal(
		src.slice(toStringStart, toStringEnd).includes('comparePoints('),
		false,
	);
});

test('VirtualRange toString, cloneContents, and extractContents match exact boundaries', async () => {
	const { dir, mod } = await loadDomCore();
	try {
		const html = `<div id="root">${Array.from(
			{ length: 80 },
			(_, i) => `<p>item-${i}</p>`,
		).join('')}<!--cmt--><span id="tail">end</span></div>`;

		const buildRange = (fn) => {
			const doc = new mod.VirtualDOMParser().parseFromString(html, 'text/html');
			const root = doc.getElementById('root');
			const range = new mod.VirtualRange(doc);
			fn(doc, root, range);
			return { doc, root, range };
		};

		const fullText =
			Array.from({ length: 80 }, (_, i) => `item-${i}`).join('') + 'end';

		const rangeSlice = (lo, hi) =>
			Array.from({ length: hi - lo }, (_, i) => `item-${lo + i}`).join('');

		const cases = [
			{
				name: 'collapsed',
				setup: (_d, root, r) => {
					const t = root.children[0].firstChild;
					r.setStart(t, 2);
					r.setEnd(t, 2);
				},
				expected: '',
				remaining: fullText,
			},
			{
				name: 'same-text',
				setup: (_d, root, r) => {
					const t = root.children[0].firstChild;
					r.setStart(t, 1);
					r.setEnd(t, 5);
				},
				expected: 'tem-',
				remaining: fullText.replace('item-0', 'i0'),
			},
			{
				name: 'cross-text-50p',
				setup: (_d, root, r) => {
					r.setStart(root.children[5].firstChild, 2);
					r.setEnd(root.children[55].firstChild, 4);
				},
				expected: `em-5${rangeSlice(6, 55)}item`,
				remaining: `${rangeSlice(0, 5)}it-55${rangeSlice(56, 80)}end`,
			},
			{
				name: 'element-start-eq-end',
				setup: (_d, root, r) => {
					r.setStart(root, 10);
					r.setEnd(root, 13);
				},
				expected: rangeSlice(10, 13),
				remaining: `${rangeSlice(0, 10)}${rangeSlice(13, 80)}end`,
			},
			{
				name: 'start-eq-common',
				setup: (_d, root, r) => {
					r.setStart(root, 2);
					r.setEnd(root.children[6].firstChild, 3);
				},
				expected: `${rangeSlice(2, 6)}ite`,
				remaining: `${rangeSlice(0, 2)}m-6${rangeSlice(7, 80)}end`,
			},
			{
				name: 'end-eq-common',
				setup: (_d, root, r) => {
					r.setStart(root.children[70].firstChild, 2);
					r.setEnd(root, 75);
				},
				expected: `em-70${rangeSlice(71, 75)}`,
				remaining: `${rangeSlice(0, 70)}it${rangeSlice(75, 80)}end`,
			},
		];

		for (const c of cases) {
			const { root, range } = buildRange(c.setup);
			assert.equal(range.toString(), c.expected, `${c.name} toString`);
			assert.equal(
				range.cloneContents().textContent,
				c.expected,
				`${c.name} cloneContents`,
			);
			const extracted = range.extractContents();
			assert.equal(
				extracted.textContent,
				c.expected,
				`${c.name} extractContents`,
			);
			assert.equal(root.textContent, c.remaining, `${c.name} remaining`);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
