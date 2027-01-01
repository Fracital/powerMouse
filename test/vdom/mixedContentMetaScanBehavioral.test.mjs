import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/mixedContent.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { metaUpgradesInsecureRequests } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#mixed-content-meta-w765`
);

test('metaUpgradesInsecureRequests detects real head CSP meta tags and ignores comments, rawtext, and body', () => {
	const meta =
		'<meta http-equiv="Content-Security-Policy" content="upgrade-insecure-requests">';

	assert.equal(metaUpgradesInsecureRequests(`<head>${meta}</head>`), true);
	assert.equal(
		metaUpgradesInsecureRequests(
			`<head><!-- ${meta} --><title>ok</title></head>`,
		),
		false,
	);
	assert.equal(
		metaUpgradesInsecureRequests(
			`<head><script>var s = '${meta}';</script></head>`,
		),
		false,
	);
	assert.equal(
		metaUpgradesInsecureRequests(`<head><style>/* ${meta} */</style></head>`),
		false,
	);
	assert.equal(
		metaUpgradesInsecureRequests(`<head><title>${meta}</title></head>`),
		false,
	);
	assert.equal(
		metaUpgradesInsecureRequests(`<head><textarea>${meta}</textarea></head>`),
		false,
	);
	assert.equal(
		metaUpgradesInsecureRequests(`<head></head><body>${meta}</body>`),
		false,
	);
	assert.equal(
		metaUpgradesInsecureRequests(
			`<head><script>const x = '<body>';</script>${meta}</head>`,
		),
		true,
	);
});
