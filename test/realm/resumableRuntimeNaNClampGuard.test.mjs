import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

const source = fs.readFileSync('src/vdom/ResumableRuntime.ts', 'utf8');

function extractSlice(startMarker, endMarker) {
	const start = source.indexOf(startMarker);
	assert.ok(start !== -1, `missing marker: ${startMarker}`);
	const end = source.indexOf(endMarker, start);
	assert.ok(end !== -1, `missing end marker: ${endMarker}`);
	return source.slice(start, end);
}

test('buildViewportRequestHeaders guards NaN and non-finite viewport values', async () => {
	const defaultVp = extractSlice(
		'export const DEFAULT_SSR_VIEWPORT',
		'export interface ServerSubresourceRecord',
	);
	const fnSource = extractSlice(
		'export function buildViewportRequestHeaders(',
		'function parseDprValue(',
	);
	const { code } = await esbuild.transform(`${defaultVp}\n${fnSource}`, {
		loader: 'ts',
		format: 'esm',
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);

	const headers = Object.fromEntries(
		mod.buildViewportRequestHeaders({
			width: Number.NaN,
			height: Number.POSITIVE_INFINITY,
			dpr: Number.NaN,
			screenWidth: Number.NaN,
			screenHeight: 900,
		}),
	);
	assert.equal(headers['Sec-CH-Viewport-Width'], '1280');
	assert.equal(headers['Sec-CH-Viewport-Height'], '720');
	assert.equal(headers['Sec-CH-DPR'], '1');
	assert.equal(headers['x-stomp-viewport'], '1280x720;dpr=1');
	assert.ok(!headers['x-stomp-viewport'].includes('NaN'));

	const validScreenHeaders = Object.fromEntries(
		mod.buildViewportRequestHeaders({
			width: 800,
			height: 600,
			dpr: -2,
			screenWidth: 1920,
			screenHeight: 1080,
		}),
	);
	assert.equal(validScreenHeaders['Sec-CH-DPR'], '1');
	assert.equal(
		validScreenHeaders['x-stomp-viewport'],
		'800x600;dpr=1;sw=1920;sh=1080',
	);
});

test('renderPageServerSide and fetchSubresourcesFast guard NaN numeric options', () => {
	const renderSlice = extractSlice(
		'export async function renderPageServerSide(',
		'const maxHtmlBytes =',
	);
	assert.ok(
		renderSlice.includes(
			'Number.isFinite(rawSsrBudgetMs) ? rawSsrBudgetMs : DEFAULT_SSR_BUDGET_MS',
		),
		'expected ssrBudgetMs finite guard',
	);

	const fetchSlice = extractSlice(
		'export async function fetchSubresourcesFast',
		'const deadlineAt =',
	);
	assert.ok(
		fetchSlice.includes(
			'Number.isFinite(rawMaxWorkers)\n\t\t\t\t? rawMaxWorkers\n\t\t\t\t: DEFAULT_SUBRESOURCE_MAX_WORKERS',
		),
		'expected maxWorkers finite guard',
	);
	assert.ok(
		fetchSlice.includes(
			'Number.isFinite(rawPerAssetTimeoutMs) ? rawPerAssetTimeoutMs : 400',
		),
		'expected perAssetTimeoutMs finite guard',
	);
	assert.ok(
		fetchSlice.includes(
			'Number.isFinite(rawTotalDeadlineMs) ? rawTotalDeadlineMs : 1200',
		),
		'expected totalDeadlineMs finite guard',
	);
});
