import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/filterHeaders.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('browserBytes Content-Disposition fast exit preserves ASCII, navigation fallback, and non-ASCII filename* rewrites', async () => {
	const { browserBytes } = await loadModule();
	const url = new URL('https://example.com/files/report%20v2.pdf');

	const run = (value, navigation = false) => {
		const headers = new Headers({ 'content-disposition': value });
		browserBytes(headers, url, navigation);
		return headers.get('content-disposition');
	};

	// Pure ASCII values with non-navigation pass through unchanged
	assert.equal(
		run('attachment; filename="report.pdf"'),
		'attachment; filename="report.pdf"',
	);
	assert.equal(
		run("attachment; filename*=UTF-8''report.pdf"),
		"attachment; filename*=UTF-8''report.pdf",
	);
	assert.equal(run('attachment'), 'attachment');

	// Navigation with no filename still receives URL-derived filename*
	assert.equal(
		run('attachment', true),
		"attachment; filename*=UTF-8''report%20v2.pdf",
	);

	// Non-ASCII raw UTF-8 byte sequence in filename rewrites to filename*
	const utf8Latin1 = String.fromCharCode(
		...new TextEncoder().encode('café.pdf'),
	);
	assert.equal(
		run(`attachment; filename="${utf8Latin1}"`),
		"attachment; filename*=UTF-8''caf%C3%A9.pdf",
	);

	// filename* present alongside non-ASCII filename drops the raw filename
	assert.equal(
		run(`attachment; filename="${utf8Latin1}"; filename*=UTF-8''ok.pdf`),
		"attachment; filename*=UTF-8''ok.pdf",
	);
});
