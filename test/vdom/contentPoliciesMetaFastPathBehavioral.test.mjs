import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadPolicies() {
	const result = await esbuild.build({
		entryPoints: ['src/server/contentPolicies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('metaPolicies preserves exact CSP parsing across non-CSP metas, entities, and body cutoff', async () => {
	const { metaPolicies } = await loadPolicies();
	const head = [
		'<meta charset="utf-8">',
		'<meta http-equiv="X-UA-Compatible" content="IE=edge">',
		'<meta name="description" content="content-security-policy mentioned here">',
		'<meta http-equiv="Content-Security-Policy" content="default-src &#39;self&#39; https://a.example; script-src &quot;none&quot;">',
		'<meta http-equiv="content-security-policy" content="img-src https://img.example">',
	].join('');
	const html = `<head>${head}</head><body><meta http-equiv="Content-Security-Policy" content="default-src 'none'"></body>`;
	const policies = metaPolicies(html);
	assert.equal(policies.length, 2);
	assert.equal(policies[0].source, 'meta');
	assert.equal(policies[0].disposition, 'enforce');
	assert.deepEqual(policies[0].directives.get('default-src'), [
		"'self'",
		'https://a.example',
	]);
	assert.deepEqual(policies[1].directives.get('img-src'), [
		'https://img.example',
	]);
	assert.deepEqual(metaPolicies('<head><meta charset="utf-8"></head>'), []);
});
