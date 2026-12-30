import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRules() {
	const result = await esbuild.build({
		entryPoints: ['src/server/rules.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('applyHeaderRule skips invalid header names and non-ByteString values without throwing', async () => {
	const { applyHeaderRule } = await loadRules();
	const headers = new Headers({ 'x-ok': '1' });
	applyHeaderRule(headers, {
		'bad header\r\n': 'x',
		'x-emoji': 'hello \u{1f600}',
		'x-good': '2',
		'x-ok': null,
	});
	assert.equal(headers.get('x-ok'), null);
	assert.equal(headers.get('x-good'), '2');
});

test('serviceWorkers guards emulated SW response status against non-integer values', () => {
	const src = fs.readFileSync('src/server/serviceWorkers.ts', 'utf8');
	assert.match(
		src,
		/!Number\.isInteger\(wire\.status\) \|\|\s*wire\.status < 200 \|\|\s*wire\.status > 599/,
	);
});
