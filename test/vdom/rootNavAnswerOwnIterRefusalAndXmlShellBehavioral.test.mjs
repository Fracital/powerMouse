import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-root-nori-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outNav = join(outDir, 'navigationAnswer.mjs');
	const outIter = join(outDir, 'ownIterable.mjs');
	const outRef = join(outDir, 'refusalName.mjs');
	const outXml = join(outDir, 'xmlShell.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/navigationAnswer.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outNav,
		}),
		esbuild.build({
			entryPoints: ['src/ownIterable.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outIter,
		}),
		esbuild.build({
			entryPoints: ['src/refusalName.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outRef,
		}),
		esbuild.build({
			entryPoints: ['src/xmlShell.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outXml,
		}),
	]);
	const [nav, iter, ref, xml] = await Promise.all([
		import(pathToFileURL(outNav).href),
		import(pathToFileURL(outIter).href),
		import(pathToFileURL(outRef).href),
		import(pathToFileURL(outXml).href),
	]);
	return {
		nav,
		iter,
		ref,
		xml,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('root navigationAnswer, ownIterable, refusalName, and xmlShell behavioral', async () => {
	const { nav, iter, ref, xml, cleanup } = await loadModules();
	try {
		// navigationAnswer
		assert.equal(nav.navigationAnswer(204, 'text/html', null), 'nothing');
		assert.equal(nav.navigationAnswer(205, null, null), 'nothing');
		assert.equal(
			nav.navigationAnswer(302, 'application/octet-stream', 'attachment'),
			null,
		);
		assert.equal(
			nav.navigationAnswer(200, 'text/html', 'attachment; filename="a.html"'),
			'download',
		);
		assert.equal(nav.navigationAnswer(200, null, null), null);
		assert.equal(
			nav.navigationAnswer(200, 'text/html; charset=utf-8', null),
			null,
		);
		assert.equal(nav.navigationAnswer(200, 'text/csv', null), 'download');
		assert.equal(nav.navigationAnswer(200, 'image/png', null), null);
		assert.equal(nav.navigationAnswer(200, 'application/json', null), null);
		assert.equal(
			nav.navigationAnswer(200, 'application/vnd.api+json', null),
			null,
		);
		assert.equal(
			nav.navigationAnswer(200, 'application/octet-stream', null),
			'download',
		);

		// ownIterable & ownItems
		assert.deepEqual(iter.ownIterable([1, 2, 3], 1), [1, 2, 3]);
		const items = [];
		for (const x of iter.ownItems('a', 'b')) items.push(x);
		assert.deepEqual(items, ['a', 'b']);
		const setVals = iter.ownIterable(new Set([10, 20]), 1);
		assert.deepEqual(setVals, [10, 20]);
		const mapPairs = [];
		for (const pair of iter.ownIterable(new Map([['k', 'v']]), 2)) {
			mapPairs.push(Array.from(pair));
		}
		assert.deepEqual(mapPairs, [['k', 'v']]);

		// namedRefusal strips fragment, chunks labels <= 60 chars, falls back to origin if long
		const shortRef = ref.namedRefusal('https://blocked.example/path#frag');
		assert.ok(shortRef.startsWith('https://'));
		assert.ok(shortRef.endsWith(':1/'));
		const longRef = ref.namedRefusal(
			`https://blocked.example/${'a'.repeat(300)}`,
		);
		const originRef = ref.namedRefusal('https://blocked.example');
		assert.equal(longRef, originRef);

		// xmlShellEncoding
		assert.equal(xml.xmlShellEncoding('<r\u00e9ot/>', 'utf-8'), 'utf-8');
		assert.equal(
			xml.xmlShellEncoding('<root title="caf\u00e9"/>', 'windows-1252'),
			'windows-1252',
		);
		assert.equal(
			xml.xmlShellEncoding('<root t\u00e9st="1"/>', 'windows-1252'),
			'utf-8',
		);
		assert.equal(
			xml.xmlShellEncoding('<?xml version="1.0"?><svg/>', 'shift_jis'),
			'shift_jis',
		);
	} finally {
		cleanup();
	}
});
