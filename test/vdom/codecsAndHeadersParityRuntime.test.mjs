import assert from 'node:assert/strict';
import test from 'node:test';
import {
	capitalizeHeader,
	isStandardHeader,
	rewriteLinkHeader,
} from '../../src/headers.ts';
import { orbByHeaders, orbMedia } from '../../src/server/orb.ts';

test('headers rewriteLinkHeader handles empty params, quotes, and throws in route', () => {
	const seen = [];
	const out = rewriteLinkHeader(
		'<https://cdn.example.com/a.css>; rel="preload"; as=style; ; integrity="sha256-AbC="',
		(target, params, raw) => {
			seen.push({ target, params, raw });
			return { href: `https://proxy.test/${target}`, rewritten: true };
		},
	);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].target, 'https://cdn.example.com/a.css');
	assert.equal(seen[0].params.rel, 'preload');
	assert.equal(seen[0].params.as, 'style');
	assert.equal(seen[0].raw.integrity, 'sha256-AbC=');
	assert.equal(seen[0].params.integrity, 'sha256-abc=');
	assert.ok(
		out.startsWith('<https://proxy.test/https://cdn.example.com/a.css>'),
	);
	assert.ok(!out.includes('integrity='));

	const preserved = rewriteLinkHeader(
		'<https://bad.example.com/x>; rel=preload, <https://ok.example.com/y>; rel=stylesheet',
		(target) => {
			if (target.includes('bad')) throw new TypeError('bad url');
			return { href: `https://proxy.test/${target}`, rewritten: false };
		},
	);
	assert.equal(
		preserved,
		'<https://bad.example.com/x>; rel=preload,<https://proxy.test/https://ok.example.com/y>; rel=stylesheet',
	);
});

test('headers rewriteLinkHeader leaves malformed and empty entries untouched', () => {
	const input = 'not-a-link-header; rel=preload';
	assert.equal(
		rewriteLinkHeader(input, () => ({
			href: 'https://proxy.test/nope',
			rewritten: true,
		})),
		input,
	);
	assert.equal(
		rewriteLinkHeader('', () => ({
			href: 'https://proxy.test/nope',
			rewritten: true,
		})),
		'',
	);
});

test('headers capitalizeHeader and isStandardHeader handle casing', () => {
	assert.equal(capitalizeHeader('content-type'), 'Content-Type');
	assert.equal(capitalizeHeader('x-custom'), 'x-custom');
	assert.equal(isStandardHeader('Content-Type'), true);
	assert.equal(isStandardHeader('X-Custom'), false);
});

test('orb orbByHeaders and orbMedia handle short slices and nosniff', () => {
	assert.equal(orbMedia(new Uint8Array(0)), false);
	assert.equal(orbMedia(new Uint8Array([0x89])), false);
	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x00, 0x00])), false);

	const htmlNosniff = new Headers({
		'content-type': 'text/html; charset=utf-8',
		'x-content-type-options': 'nosniff, other',
	});
	assert.equal(orbByHeaders(htmlNosniff, 200), 'block');
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
});
