import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				default as Router,
				json,
				jsonAPI,
			} from './src/server/Router.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { Router, json, jsonAPI } = mod;

describe('src/server/Router.ts json, jsonAPI, and willRoute', () => {
	test('json serializes payloads with status and application/json header', async () => {
		const res = json(201, { ok: true, count: 3 });
		assert.equal(res.status, 201);
		assert.equal(res.headers.get('content-type'), 'application/json');
		assert.deepEqual(await res.json(), { ok: true, count: 3 });

		const empty = json(200, undefined);
		assert.equal(empty.status, 200);
		assert.equal(await empty.json(), null);
	});

	test('jsonAPI parses JSON arg array, rejects malformed input, and wraps errors', async () => {
		const addHandler = jsonAPI(async (a, b) => a + b);
		const okRes = await addHandler(
			new Request('https://example.com/api/add', {
				method: 'POST',
				body: JSON.stringify([2, 5]),
			}),
		);
		assert.equal(okRes.status, 200);
		assert.equal(await okRes.json(), 7);

		const badJsonRes = await addHandler(
			new Request('https://example.com/api/add', {
				method: 'POST',
				body: '{bad',
			}),
		);
		assert.equal(badJsonRes.status, 400);

		const nonArrayRes = await addHandler(
			new Request('https://example.com/api/add', {
				method: 'POST',
				body: JSON.stringify({ a: 1 }),
			}),
		);
		assert.equal(nonArrayRes.status, 400);

		const failHandler = jsonAPI(async () => {
			throw new Error('boom');
		});
		const failRes = await failHandler(
			new Request('https://example.com/api/fail', {
				method: 'POST',
				body: '[]',
			}),
		);
		assert.equal(failRes.status, 500);
	});

	test('willRoute matches registered routes inside the router directory', () => {
		const router = new Router('/stomp/abc123/');
		router.routes.set(/^\/html\//, async () => new Response('ok'));

		assert.equal(
			router.willRoute('https://proxy.example/stomp/abc123/html/foo'),
			true,
		);
		assert.equal(
			router.willRoute('https://proxy.example/stomp/abc123/html;m=1/foo'),
			true,
		);
		assert.equal(
			router.willRoute('https://proxy.example/stomp/abc123/other/foo'),
			false,
		);
	});
});
