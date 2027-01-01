import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadErrorPage() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					isDocumentDestination,
					errorReportScript,
				} from './src/server/errorPage.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('isDocumentDestination matches document, iframe, and frame only', async () => {
	const { isDocumentDestination } = await loadErrorPage();

	assert.equal(isDocumentDestination('document'), true);
	assert.equal(isDocumentDestination('iframe'), true);
	assert.equal(isDocumentDestination('frame'), true);

	assert.equal(isDocumentDestination('script'), false);
	assert.equal(isDocumentDestination('style'), false);
	assert.equal(isDocumentDestination('image'), false);
	assert.equal(isDocumentDestination(''), false);
	assert.equal(isDocumentDestination('DOCUMENT'), false);
});

test('errorReportScript escapes script-closing XSS payloads and embeds optional clientId', async () => {
	const { errorReportScript } = await loadErrorPage();

	const withClient = errorReportScript(
		'https://example.com/</script><img src=x>&\u2028\u2029',
		'client-42',
	);
	assert.ok(withClient.startsWith('<script>'));
	assert.ok(withClient.endsWith('</script>'));
	assert.equal(withClient.slice(8, -9).includes('</script'), false);
	assert.equal(withClient.slice(8, -9).includes('<img'), false);
	assert.match(withClient, /\\u003c\/script\\u003e/);
	assert.match(withClient, /\\u0026/);
	assert.match(withClient, /client-42/);

	const withoutClient = errorReportScript('https://example.com/ok');
	assert.equal(withoutClient.includes('client-42'), false);
	assert.match(withoutClient, /https:\/\/example\.com\/ok/);
});
