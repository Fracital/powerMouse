import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadDnrMatching() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					domainIs,
					longestMatchingSubdomain,
					hostMatchesLists,
					sortedDomains,
				} from './src/extensions/dnr/domains.ts';
				export {
					ANCHOR_NONE,
					ANCHOR_BOUNDARY,
					ANCHOR_SUBDOMAIN,
					urlInfo,
					parseUrlFilter,
					preparePattern,
					matchPattern,
				} from './src/extensions/dnr/urlFilter.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('domainIs, longestMatchingSubdomain, and hostMatchesLists cover short and binary-search paths', async () => {
	const {
		domainIs,
		longestMatchingSubdomain,
		hostMatchesLists,
		sortedDomains,
	} = await loadDnrMatching();

	assert.equal(domainIs('', 'example.com'), false);
	assert.equal(domainIs('example.com', ''), false);
	assert.equal(domainIs('sub.example.com', 'example.com'), true);
	assert.equal(domainIs('sub.example.com.', 'example.com'), true);
	assert.equal(domainIs('notexample.com', 'example.com'), false);
	assert.equal(domainIs('sub.example.com', '.example.com'), true);

	// Short list (<= 5) uses domainIs, matching leading-dot entries.
	const shortList = sortedDomains(['.example.com', 'other.test']);
	assert.equal(
		longestMatchingSubdomain('sub.example.com.', shortList),
		'.example.com'.length,
	);

	// Long list (> 5) uses binary search over exact subdomain suffixes.
	const longList = sortedDomains([
		'.example.com',
		'alpha.test',
		'beta.test',
		'gamma.test',
		'delta.test',
		'epsilon.test',
	]);
	assert.equal(longestMatchingSubdomain('sub.example.com', longList), 0);
	assert.equal(
		longestMatchingSubdomain('alpha.test', longList),
		'alpha.test'.length,
	);
	assert.equal(
		longestMatchingSubdomain('x.beta.test.', longList),
		'beta.test'.length,
	);

	// Excluded wins when equal or longer than included.
	assert.equal(
		hostMatchesLists(
			'a.b.example.com',
			sortedDomains(['example.com']),
			sortedDomains(['example.com']),
		),
		false,
	);
	assert.equal(
		hostMatchesLists(
			'a.b.example.com',
			sortedDomains(['b.example.com']),
			sortedDomains(['example.com']),
		),
		true,
	);
});

test('parseUrlFilter, preparePattern, and matchPattern handle anchors, trailing slash, and userinfo', async () => {
	const {
		ANCHOR_NONE,
		ANCHOR_BOUNDARY,
		ANCHOR_SUBDOMAIN,
		urlInfo,
		parseUrlFilter,
		preparePattern,
		matchPattern,
	} = await loadDnrMatching();

	const matches = (filter, rawUrl) => {
		const parsed = parseUrlFilter(filter);
		const pat = preparePattern(parsed.pattern, parsed.left, parsed.right);
		const info = urlInfo(new URL(rawUrl));
		return matchPattern(pat, info.lower, info.hostBegin, info.hostEnd);
	};

	assert.deepEqual(parseUrlFilter('|'), {
		pattern: '',
		left: ANCHOR_BOUNDARY,
		right: ANCHOR_NONE,
	});
	assert.deepEqual(parseUrlFilter('||example.com|'), {
		pattern: 'example.com',
		left: ANCHOR_SUBDOMAIN,
		right: ANCHOR_BOUNDARY,
	});

	// Wildcard next to anchor drops the anchor.
	assert.equal(
		preparePattern('*abc', ANCHOR_BOUNDARY, ANCHOR_NONE).left,
		ANCHOR_NONE,
	);
	assert.equal(
		preparePattern('abc*', ANCHOR_NONE, ANCHOR_BOUNDARY).right,
		ANCHOR_NONE,
	);

	// WHATWG URL adds a trailing slash to bare origins.
	assert.equal(matches('||a.com|', 'https://a.com/'), false);
	assert.equal(matches('||a.com/|', 'https://a.com/'), true);
	assert.equal(matches('||a.com^', 'https://sub.a.com/'), true);
	assert.equal(matches('||a.com^', 'https://a.com'), true);
	assert.equal(matches('||a.com^', 'https://nota.com/'), false);

	// Multi-subpattern fuzzy match with userinfo in URL.
	assert.equal(
		matches('||a.com^*token=^', 'https://user:pass@sub.a.com/api?x=1&token=&'),
		true,
	);
	assert.equal(
		matches('||a.com/path^', 'https://user:pass@sub.a.com/path'),
		true,
	);
});
