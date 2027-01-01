import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMixedContent() {
	const result = await esbuild.build({
		entryPoints: ['src/mixedContent.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { metaUpgradesInsecureRequests } = await loadMixedContent();

describe('mixedContent metaUpgradesInsecureRequests head-bounded scan', () => {
	test('detects valid head CSP meta and ignores comments, rawtext, and body occurrences', () => {
		const meta =
			'<meta http-equiv="Content-Security-Policy" content="upgrade-insecure-requests">';
		assert.equal(
			metaUpgradesInsecureRequests(
				`<!doctype html><html><head>${meta}</head><body></body></html>`,
			),
			true,
		);
		assert.equal(
			metaUpgradesInsecureRequests(
				`<html><head><!-- ${meta} --></head><body></body></html>`,
			),
			false,
		);
		assert.equal(
			metaUpgradesInsecureRequests(
				`<html><head><script>const s = '${meta}';</script></head><body></body></html>`,
			),
			false,
		);
		assert.equal(
			metaUpgradesInsecureRequests(
				`<html><head><title>${meta}</title></head><body></body></html>`,
			),
			false,
		);
		assert.equal(
			metaUpgradesInsecureRequests(
				`<html><head></head><body>${meta}</body></html>`,
			),
			false,
		);
	});
});
