import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let transformReactTsx;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-jsx-entity-guard-'));
	const out = join(tempDir, 'reactTsxRuntime.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/reactTsxRuntime.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	({ transformReactTsx } = await import(pathToFileURL(out).href));
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('transformReactTsx does not resolve Object.prototype keys as JSX named entities', () => {
	const protoEntities = [
		'&toString;',
		'&constructor;',
		'&valueOf;',
		'&hasOwnProperty;',
	];
	for (const entity of protoEntities) {
		const out = transformReactTsx(`<div>${entity}</div>`, {
			filename: 'test.jsx',
		}).code;
		assert.equal(out.includes('native code'), false, out);
		assert.equal(out.includes(entity), true, out);
	}

	const known = transformReactTsx(
		'<div>&amp;&lt;&gt;&quot;&apos;&nbsp;&copy;&reg;&trade;</div>',
		{ filename: 'test.jsx' },
	).code;
	assert.equal(known.includes('&<>\\"\'\u00a0\u00a9\u00ae\u2122'), true, known);
});
