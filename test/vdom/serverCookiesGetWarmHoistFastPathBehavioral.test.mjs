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

const { default: Cookies } = await loadModule('src/server/Cookies.ts');

function makeMemoryDb() {
	const rows = new Map();
	return {
		async get(_store, id) {
			return rows.get(id);
		},
		async getAllFromIndex(_store, _idx, key) {
			return [...rows.values()].filter((r) => r.domain === key);
		},
		async getAll() {
			return [...rows.values()];
		},
		async put(_store, value) {
			rows.set(value.id, value);
		},
		async delete(_store, id) {
			rows.delete(id);
		},
		async clear() {
			rows.clear();
		},
	};
}

describe('src/server/Cookies.get warm-cache hoisted fast path', () => {
	test('preserves RFC 6265 matching, SameSite, partitioning, expiry, and warm cache parity', async () => {
		const db = makeMemoryDb();
		const jar = new Cookies(db, (host) => {
			const dot = host.lastIndexOf('.');
			return dot === -1 ? null : host.slice(dot + 1);
		});

		const baseUrl = new URL('https://sub.example.com/app/page');
		await jar.set('host=1; Path=/app', baseUrl);
		await jar.set('dom=2; Domain=example.com; Path=/; Secure', baseUrl);
		await jar.set('strict=3; SameSite=Strict; Path=/', baseUrl);
		await jar.set('none=4; SameSite=None; Secure; Path=/', baseUrl);
		await jar.set(
			'part=5; Partitioned; Secure; SameSite=None; Path=/',
			baseUrl,
			'http',
			'https://top.example',
		);
		await jar.set('exp=6; Max-Age=1; Path=/', baseUrl);

		// Cold read populates #domainCache; warm read hits the zero-Promise.all path.
		const cold = await jar.get(baseUrl, null);
		const warm = await jar.get('https://sub.example.com/app/page', null);
		assert.deepEqual(
			Array.from(cold, (c) => c.name),
			['host', 'dom', 'strict', 'none', 'exp'],
		);
		assert.deepEqual(
			Array.from(warm, (c) => c.name),
			['host', 'dom', 'strict', 'none', 'exp'],
		);

		// Cross-site non-navigation omits strict/lax cookies.
		const cross = await jar.get(baseUrl, { site: 'cross-site' });
		assert.deepEqual(
			Array.from(cross, (c) => c.name),
			['none'],
		);

		// Partitioned cookie is returned only in its partition.
		const parted = await jar.get(baseUrl, {
			site: 'cross-site',
			partitionKey: 'https://top.example',
		});
		assert.deepEqual(
			Array.from(parted, (c) => c.name),
			['none', 'part'],
		);

		// Insecure HTTP URL omits Secure cookies.
		const http = await jar.get('http://sub.example.com/app/page', null);
		assert.deepEqual(
			Array.from(http, (c) => c.name),
			['host', 'strict', 'exp'],
		);
	});
});
