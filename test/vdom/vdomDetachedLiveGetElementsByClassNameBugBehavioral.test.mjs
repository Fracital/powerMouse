import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-detached-class-live.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('detached live getElementsByClassName tracks className, setAttribute, and removeAttribute mutations', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const live = root.getElementsByClassName('hit');

	assert.equal(live.length, 0);

	// Append child without class, then add class via className
	const sp = doc.createElement('span');
	root.appendChild(sp);
	assert.equal(live.length, 0);

	const connectedVersionBefore = doc._classCacheVersion;
	sp.className = 'hit';
	assert.equal(live.length, 1);
	assert.equal(live[0], sp);
	// Connected class cache version is NOT bumped by detached mutation
	assert.equal(doc._classCacheVersion, connectedVersionBefore);

	// Mutate class away via className
	sp.className = 'miss';
	assert.equal(live.length, 0);

	// Add via setAttribute("class") and remove via removeAttribute("class")
	sp.setAttribute('class', 'other hit');
	assert.equal(live.length, 1);

	sp.removeAttribute('class');
	assert.equal(live.length, 0);

	// Connected live collection still tracks normally
	const htmlEl = doc.createElement('html');
	doc.appendChild(htmlEl);
	const connectedRoot = doc.createElement('div');
	htmlEl.appendChild(connectedRoot);
	const liveConnected = connectedRoot.getElementsByClassName('hit');
	const sp2 = doc.createElement('span');
	sp2.className = 'hit';
	connectedRoot.appendChild(sp2);
	assert.equal(liveConnected.length, 1);
	sp2.className = 'miss';
	assert.equal(liveConnected.length, 0);
});
