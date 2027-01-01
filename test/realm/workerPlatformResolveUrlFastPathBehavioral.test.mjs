import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function resolveFast(rawUrl, rawOrigin) {
	const trimmedUrl = String(rawUrl || '').trim();
	const trimmedOrigin = String(rawOrigin || '').trim();
	let parsedUrl = null;
	if (trimmedUrl) {
		if (HAS_SCHEME_RE.test(trimmedUrl)) {
			try {
				parsedUrl = new URL(trimmedUrl);
			} catch {
				if (trimmedOrigin) {
					try {
						parsedUrl = new URL(trimmedUrl, trimmedOrigin);
					} catch {
						parsedUrl = null;
					}
				}
			}
		} else if (trimmedOrigin) {
			try {
				parsedUrl = new URL(trimmedUrl, trimmedOrigin);
			} catch {
				parsedUrl = null;
			}
		}
	}
	if (!parsedUrl && trimmedOrigin) {
		try {
			parsedUrl = new URL(trimmedOrigin);
		} catch {
			parsedUrl = null;
		}
	}
	const url = parsedUrl ? parsedUrl.href : 'https://example.invalid/';
	let origin = trimmedOrigin;
	if (!origin) {
		origin = parsedUrl ? parsedUrl.origin : 'https://example.invalid';
	}
	return { url, origin };
}

function resolveOld(rawUrl, rawOrigin) {
	const trimmedUrl = String(rawUrl || '').trim();
	const trimmedOrigin = String(rawOrigin || '').trim();
	let parsedUrl = null;
	if (trimmedUrl) {
		try {
			parsedUrl = new URL(trimmedUrl);
		} catch {
			if (trimmedOrigin) {
				try {
					parsedUrl = new URL(trimmedUrl, trimmedOrigin);
				} catch {
					parsedUrl = null;
				}
			}
		}
	}
	if (!parsedUrl && trimmedOrigin) {
		try {
			parsedUrl = new URL(trimmedOrigin);
		} catch {
			parsedUrl = null;
		}
	}
	const url = parsedUrl ? parsedUrl.href : 'https://example.invalid/';
	let origin = trimmedOrigin;
	if (!origin) {
		origin = parsedUrl ? parsedUrl.origin : 'https://example.invalid';
	}
	return { url, origin };
}

test('WorkerPlatformApis resolveSafeUrlAndOrigin guards relative URLs with HAS_SCHEME_RE', () => {
	const src = readFileSync('src/vdom/WorkerPlatformApis.ts', 'utf8');
	assert.ok(src.includes('const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;'));
	assert.ok(src.includes('if (HAS_SCHEME_RE.test(trimmedUrl)) {'));
});

test('scheme-checked URL resolution matches try/catch fallback across all URL forms', () => {
	const cases = [
		['https://cdn.example.com/app.js', 'https://example.com'],
		['http://example.com:8080/a?b=1#c', 'https://example.com'],
		['../api/v2/items?sort=asc#top', 'https://example.com/app/page'],
		['/assets/hero.webp', 'https://example.com'],
		['//cdn.example.com/x.js', 'https://example.com'],
		['?q=1', 'https://example.com/search'],
		['#section', 'https://example.com/doc'],
		['', 'https://example.com'],
		['invalid-no-origin', ''],
		['foo:bar', 'https://example.com'],
		['', ''],
	];
	for (const [u, o] of cases) {
		assert.deepEqual(resolveFast(u, o), resolveOld(u, o), `${u} | ${o}`);
	}
});
