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

const { rememberEmbedderPolicy, embedderPolicyOf } = await loadModule(
	'src/server/embedderPolicies.ts',
);
const { formFields, insecureFormPage } = await loadModule(
	'src/server/insecureForm.ts',
);

describe('src/server/embedderPolicies', () => {
	test('remembers policies by routed URL and client id, strips fragments, and clears on null', () => {
		const url = 'https://proxy.example/stomp/k/html/https://a.example/page';
		assert.equal(embedderPolicyOf('c-1', url), null);

		const policy = { policy: 'require-corp' };
		rememberEmbedderPolicy(`${url}#frag`, 'c-1', policy);
		assert.deepEqual(embedderPolicyOf('c-1'), policy);
		assert.deepEqual(embedderPolicyOf(undefined, url), policy);
		assert.deepEqual(embedderPolicyOf('c-2', url), policy);
		assert.deepEqual(embedderPolicyOf('c-2'), policy);

		rememberEmbedderPolicy(url, 'c-1', null);
		assert.equal(embedderPolicyOf('c-1'), null);
		assert.equal(embedderPolicyOf(undefined, url), null);
	});
});

describe('src/server/insecureForm', () => {
	test('extracts urlencoded form fields, skips GET/JSON/file bodies, and escapes interstitial HTML', async () => {
		assert.deepEqual(
			await formFields(new Request('https://a.example/submit')),
			[],
		);
		assert.equal(
			await formFields(
				new Request('https://a.example/submit', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ a: 1 }),
				}),
			),
			null,
		);
		assert.deepEqual(
			await formFields(
				new Request('https://a.example/submit', {
					method: 'POST',
					headers: {
						'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
					},
					body: 'user=alice&note=a%26b',
				}),
			),
			[
				['user', 'alice'],
				['note', 'a&b'],
			],
		);

		const res = insecureFormPage(
			'/stomp/k/html/http://a.example/?x=1&y=2',
			'POST',
			[['k"<>&\'', 'val<script>']],
			'application/x-www-form-urlencoded',
		);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		const html = await res.text();
		assert.ok(html.includes('name="k&quot;&lt;&gt;&amp;&#39;"'));
		assert.ok(html.includes('value="val&lt;script&gt;"'));
		assert.ok(html.includes('id="proceed-button"'));

		const noSend = await insecureFormPage(
			'/stomp/k/html/http://a.example/',
			'POST',
			null,
			'multipart/form-data',
		).text();
		assert.equal(noSend.includes('id="proceed-button"'), false);
		assert.ok(noSend.includes('id="primary-button"'));
	});
});
