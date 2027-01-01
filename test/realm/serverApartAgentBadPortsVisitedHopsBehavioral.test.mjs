import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-srv-helpers-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { badPort } from './src/server/badPorts.ts';
					export {
						rememberVisitedHop,
						visitedArrived,
						takeVisitedHop,
					} from './src/server/visitedHops.ts';
					export {
						allowApartAgent,
						apartAgentResponse,
						APART_AGENT_PATH,
						rememberApartClient,
						anyApartClient,
						apartClient,
					} from './src/server/apartAgent.ts';
					export { APART_ROUTE } from './src/isolation.ts';
					export { formFields, insecureFormPage } from './src/server/insecureForm.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('badPort blocks Fetch spec bad ports and allows default or safe ports', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.badPort(new URL('https://example.com/path')), false);
		assert.equal(mod.badPort(new URL('http://example.com:80/')), false);
		assert.equal(mod.badPort(new URL('https://example.com:443/')), false);
		assert.equal(mod.badPort(new URL('http://example.com:8080/')), false);
		assert.equal(mod.badPort(new URL('https://example.com:8443/')), false);

		for (const port of [0, 1, 21, 22, 25, 53, 110, 465, 587, 6667, 10080]) {
			assert.equal(
				mod.badPort(new URL(`http://example.com:${port}/`)),
				true,
				`port ${port}`,
			);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('visitedHops strips hashes, validates arrivals, caps at 256, and expires after TTL', async () => {
	const { mod, dir } = await loadModules();
	const realNow = performance.now.bind(performance);
	let fakeNow = 1000;
	performance.now = () => fakeNow;
	try {
		assert.equal(mod.takeVisitedHop('https://example.com/missing'), null);

		mod.rememberVisitedHop('https://example.com/a#frag', {
			context: { frame: 'f1', top: 't1' },
			directory: '/stomp/abc/',
			nested: false,
			hops: 2,
			crossed: true,
		});
		const taken = mod.takeVisitedHop('https://example.com/a#other');
		assert.deepEqual(taken, {
			context: { frame: 'f1', top: 't1' },
			directory: '/stomp/abc/',
			nested: false,
			hops: 2,
			crossed: true,
			at: 1000,
		});
		assert.equal(mod.takeVisitedHop('https://example.com/a'), null);

		// Invalid visitedArrived payloads are ignored.
		mod.visitedArrived('https://example.com/bad', null);
		mod.visitedArrived('https://example.com/bad', {
			hop: { context: { frame: 'f1', top: 't1' }, hops: -1 },
		});
		mod.visitedArrived('https://example.com/bad', {
			hop: { context: { frame: 'f1', top: 't1' }, hops: 1.5 },
		});
		assert.equal(mod.takeVisitedHop('https://example.com/bad'), null);

		mod.visitedArrived('https://example.com/arr', {
			hop: {
				context: { frame: 'f2', top: 't2' },
				directory: '/stomp/d/',
				nested: '1',
				hops: 0,
				crossed: true,
			},
		});
		const arr = mod.takeVisitedHop('https://example.com/arr');
		assert.equal(arr.context.frame, 'f2');
		assert.equal(arr.nested, '1');
		assert.equal(arr.crossed, true);

		// TTL expiry.
		mod.rememberVisitedHop('https://example.com/exp', {
			context: { frame: 'f3', top: 't3' },
			hops: 1,
		});
		fakeNow += 10001;
		assert.equal(mod.takeVisitedHop('https://example.com/exp'), null);

		// Cap eviction at 256.
		for (let i = 0; i < 260; i++) {
			mod.rememberVisitedHop(`https://example.com/k/${i}`, {
				context: { frame: 'f', top: 't' },
				hops: i,
			});
		}
		assert.equal(mod.takeVisitedHop('https://example.com/k/0'), null);
		assert.equal(mod.takeVisitedHop('https://example.com/k/3'), null);
		assert.equal(mod.takeVisitedHop('https://example.com/k/4')?.hops, 4);
		assert.equal(mod.takeVisitedHop('https://example.com/k/259')?.hops, 259);
	} finally {
		performance.now = realNow;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('apartAgent validates tokens and origin, serves one-shot escaped HTML, and caps clients', async () => {
	const { mod, dir } = await loadModules();
	const hadLocation = Object.prototype.hasOwnProperty.call(
		globalThis,
		'location',
	);
	const prevLocation = globalThis.location;
	globalThis.location = { origin: 'https://proxy.example' };
	try {
		const validTok = 'abcd_1234-EFGH_5678';
		assert.equal(
			mod.APART_AGENT_PATH.test(`/${mod.APART_ROUTE}/${validTok}`),
			true,
		);

		// Reject short, invalid-char, and cross-origin tokens.
		mod.allowApartAgent('short', 'https://proxy.example/a.js');
		assert.equal(mod.apartAgentResponse('short'), null);
		mod.allowApartAgent('bad!token!12345678', 'https://proxy.example/a.js');
		assert.equal(mod.apartAgentResponse('bad!token!12345678'), null);
		mod.allowApartAgent(validTok, 'https://evil.example/a.js');
		assert.equal(mod.apartAgentResponse(validTok), null);

		// One-shot response with escaped query characters.
		mod.allowApartAgent(validTok, 'https://proxy.example/a.js?x=1&y="2"<3>');
		const res = mod.apartAgentResponse(validTok);
		assert.ok(res);
		assert.equal(
			res.headers.get('document-isolation-policy'),
			'isolate-and-credentialless',
		);
		const body = await res.text();
		assert.ok(
			body.includes(
				'src="https://proxy.example/a.js?x=1&#38;y=&#34;2&#34;&#60;3&#62;"',
			),
		);
		assert.equal(mod.apartAgentResponse(validTok), null);

		// Token cap (8).
		for (let i = 0; i < 10; i++) {
			const tok = `token_0000000000_${i}`;
			mod.allowApartAgent(tok, 'https://proxy.example/a.js');
		}
		assert.equal(mod.apartAgentResponse('token_0000000000_0'), null);
		assert.equal(mod.apartAgentResponse('token_0000000000_1'), null);
		assert.ok(mod.apartAgentResponse('token_0000000000_2'));

		// Client tracking and 512 cap.
		assert.equal(mod.anyApartClient(), false);
		assert.equal(mod.apartClient('c0'), false);
		for (let i = 0; i < 515; i++) mod.rememberApartClient(`c${i}`);
		assert.equal(mod.anyApartClient(), true);
		assert.equal(mod.apartClient('c0'), false);
		assert.equal(mod.apartClient('c2'), false);
		assert.equal(mod.apartClient('c3'), true);
		assert.equal(mod.apartClient('c514'), true);
	} finally {
		if (hadLocation) globalThis.location = prevLocation;
		else delete globalThis.location;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('insecureForm extracts form fields safely and escapes interstitial HTML', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.deepEqual(
			await mod.formFields(new Request('https://example.com/f')),
			[],
		);
		assert.equal(
			await mod.formFields(
				new Request('https://example.com/f', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{}',
				}),
			),
			null,
		);
		assert.deepEqual(
			await mod.formFields(
				new Request('https://example.com/f', {
					method: 'POST',
					headers: {
						'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
					},
					body: 'a=1&b=hello+world',
				}),
			),
			[
				['a', '1'],
				['b', 'hello world'],
			],
		);

		const res = mod.insecureFormPage(
			'/stomp/x?a=1&b="2"',
			'post',
			[['k<1>', "v'2"]],
			'application/x-www-form-urlencoded',
		);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		const html = await res.text();
		assert.ok(html.includes('action="/stomp/x?a=1&amp;b=&quot;2&quot;"'));
		assert.ok(html.includes('name="k&lt;1&gt;" value="v&#39;2"'));

		const noForm = await mod
			.insecureFormPage('/stomp/x', 'post', null, 'multipart/form-data')
			.text();
		assert.equal(noForm.includes('<form'), false);
		assert.ok(noForm.includes('Go back'));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
