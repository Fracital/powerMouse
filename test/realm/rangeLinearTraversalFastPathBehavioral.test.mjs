import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1024-beh-'));
	const outNew = path.join(dir, 'new.mjs');
	const outOld = path.join(dir, 'old.mjs');
	const oldSrc = execSync('git show HEAD:src/vdom/mdnDomCore.ts', {
		encoding: 'utf8',
	});
	await Promise.all([
		build({
			entryPoints: ['src/vdom/mdnDomCore.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outNew,
			logLevel: 'silent',
		}),
		build({
			stdin: {
				contents: oldSrc,
				resolveDir: path.resolve('src/vdom'),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outOld,
			logLevel: 'silent',
		}),
	]);
	const [cur, prev] = await Promise.all([
		import(pathToFileURL(outNew).href),
		import(pathToFileURL(outOld).href),
	]);
	return { dir, cur, prev };
}

test('VirtualRange toString, cloneContents, and extractContents match baseline across all boundaries', async () => {
	const { dir, cur, prev } = await loadModules();
	try {
		const html = `<div id="root">${Array.from(
			{ length: 80 },
			(_, i) => `<p>item-${i}</p>`,
		).join('')}<!--cmt--><span id="tail">end</span></div>`;

		const buildRange = (mod, fn) => {
			const doc = new mod.VirtualDOMParser().parseFromString(html, 'text/html');
			const root = doc.getElementById('root');
			const range = new mod.VirtualRange(doc);
			fn(doc, root, range);
			return { doc, root, range };
		};

		const cases = [
			// Same text node slice
			(_d, root, r) => {
				const t = root.children[0].firstChild;
				r.setStart(t, 1);
				r.setEnd(t, 5);
			},
			// Cross-text partial slice spanning 50 <p> elements
			(_d, root, r) => {
				r.setStart(root.children[5].firstChild, 2);
				r.setEnd(root.children[55].firstChild, 4);
			},
			// Element boundary startNode === endNode
			(_d, root, r) => {
				r.setStart(root, 10);
				r.setEnd(root, 13);
			},
			// startNode === common (element), endNode deep text
			(_d, root, r) => {
				r.setStart(root, 2);
				r.setEnd(root.children[6].firstChild, 3);
			},
			// startNode deep text, endNode === common (element)
			(_d, root, r) => {
				r.setStart(root.children[70].firstChild, 2);
				r.setEnd(root, 75);
			},
		];

		for (const setup of cases) {
			const a = buildRange(prev, setup);
			const b = buildRange(cur, setup);
			assert.equal(b.range.toString(), a.range.toString());
			assert.equal(
				b.range.cloneContents().textContent,
				a.range.cloneContents().textContent,
			);
			const exA = a.range.extractContents();
			const exB = b.range.extractContents();
			assert.equal(exB.textContent, exA.textContent);
			assert.equal(b.root.textContent, a.root.textContent);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
