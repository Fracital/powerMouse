import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('rewrites.ts catches cancel rejections and releases keepRepeat reader lock', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/server/rewrites.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'else if (upstream.body && storable(upstream.status, upstream.headers)) await cache!.put(cacheKey!, requestHeaders, upstream, upstream.body); else await upstream.body?.cancel().catch(() => {});',
		),
		'revalidateOnce callback must catch rejections when cancelling unstorable upstream body',
	);
	assert.ok(
		src.includes(
			'if (size > REPEAT_BYTES) { await reader.cancel().catch(() => {}); return null; } chunks.push(value); } } catch (error) { return null; } finally { reader.releaseLock(); }',
		),
		'keepRepeat must release reader lock in finally',
	);
	assert.ok(
		src.includes(
			"if ( response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400) ) { await response.body?.cancel().catch(() => {}); return Response.error(); }",
		),
		'importScripts redirect guard must catch rejections when cancelling response body',
	);
});
