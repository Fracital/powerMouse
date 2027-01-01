import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { navigationAnswer } = await loadModule('src/navigationAnswer.ts');
const { slotLibraryName } = await loadModule('src/slotShare.ts');

describe('src/navigationAnswer', () => {
	test('classifies 204/205, redirects, attachment disposition, and MIME types', () => {
		assert.equal(navigationAnswer(204, 'text/html', null), 'nothing');
		assert.equal(navigationAnswer(205, null, 'attachment'), 'nothing');
		assert.equal(
			navigationAnswer(302, 'application/octet-stream', 'attachment'),
			null,
		);
		assert.equal(
			navigationAnswer(200, 'text/html', 'attachment; filename="a.html"'),
			'download',
		);
		assert.equal(navigationAnswer(200, null, null), null);
		assert.equal(
			navigationAnswer(200, 'text/plain; charset=utf-8', null),
			null,
		);
		assert.equal(navigationAnswer(200, 'text/csv', null), 'download');
		assert.equal(navigationAnswer(200, 'application/json', null), null);
		assert.equal(
			navigationAnswer(200, 'application/vnd.custom+json', null),
			null,
		);
		assert.equal(navigationAnswer(200, 'application/pdf', null), null);
		assert.equal(
			navigationAnswer(200, 'application/octet-stream', null),
			'download',
		);
		assert.equal(navigationAnswer(200, 'image/png', null), null);
		assert.equal(
			navigationAnswer(200, 'multipart/x-mixed-replace; boundary=x', null),
			null,
		);
	});
});

describe('src/slotShare', () => {
	test('slotLibraryName suffixes the client identifier with $slot', () => {
		assert.equal(slotLibraryName('$s$c'), '$s$c$slot');
	});
});
