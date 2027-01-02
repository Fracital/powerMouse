// Where a violation of the page's own policy goes besides the page: the
// policy's report-uri endpoints, as Chrome sends to them (measured, Chrome
// 157): one POST of application/csp-report to each as the violation is
// made, no-cors, with Sec-Fetch-Dest: report, the cookies of an endpoint of
// the document's own origin only, its Referer by the document's policy,
// and none for a report that reads as one the document sent already. The
// browser never gets the page's report-uri (src/csp.ts browserPolicy: it
// would post the proxy's URLs), so the inject sends them, for the
// violations it makes (./policyChecks.ts makeReport) and for the browser's
// the page sees (./violations.ts violationShows). A policy with report-to
// sends to no report-uri: its report goes to the endpoint the document's
// Reporting-Endpoints names (the shell gives the client them as
// `reportTo`), handed to the service worker as a `reports` load, which
// delivers it as Chrome's Reporting API does (src/server/reportUploads.ts).
// The same report is sent once either way (measured). A deferred part
// (./deferred.ts): only a page whose policy reports reaches it.
import type { Policy } from '../../csp';
import { routeXHR } from '../../routeURL';
import StompURL from '../../StompURL';
import { LazySet, LazyWeakMap } from '../ownCollections';
import type { ViolationReportBody } from '../reportsSeen';
import type DocumentClient from './Client';
import { loadFetch } from './loadGrants';
const HAS_OWN = Object.prototype.hasOwnProperty;

/** each document's reports sent, as their bodies read */
const sentReports = new LazyWeakMap<object, LazySet<string>>();

const ignore = () => {};
const JSON_HEADERS = { 'content-type': 'application/json' } as const;
const CSP_REPORT_HEADERS = {
	'content-type': 'application/csp-report',
} as const;

function sentFor(client: object): LazySet<string> {
	let sent = sentReports.get(client);
	if (!sent) sentReports.set(client, (sent = new LazySet()));
	return sent;
}

/**
 * Send the report of a violation of `policy` (`body`, as a
 * ReportingObserver reads it) to the policy's report-uri endpoints
 */
export function deliverReport(
	client: DocumentClient,
	policy: Policy,
	body: ViolationReportBody,
) {
	const to = policy.directives.get('report-to');
	if (to) {
		// (its first token names the endpoint)
		const endpoints = (client as { reportTo?: Record<string, string> })
			.reportTo;
		const name = to[0];
		if (!endpoints || name === undefined || !HAS_OWN.call(endpoints, name))
			return;
		const sent = sentFor(client);
		const key = JSON.stringify(body);
		if (sent.has(key)) return;
		sent.add(key);
		// the body's members as the Reporting API writes them: the place only
		// where there is one
		const members = body.sourceFile
			? body
			: {
					documentURL: body.documentURL,
					referrer: body.referrer,
					blockedURL: body.blockedURL,
					effectiveDirective: body.effectiveDirective,
					originalPolicy: body.originalPolicy,
					sample: body.sample,
					disposition: body.disposition,
					statusCode: body.statusCode,
				};
		try {
			loadFetch(
				client,
				routeXHR(StompURL.from(new URL(endpoints[name]!), client.url)),
				'reports cors',
				{
					method: 'POST',
					body: JSON.stringify({
						type: 'csp-violation',
						url: body.documentURL,
						body: members,
					}),
					credentials: 'omit',
					keepalive: true,
					headers: JSON_HEADERS,
				},
			).catch(ignore);
		} catch (error) {
			// a document being torn down
		}
		return;
	}
	const endpoints = policy.directives.get('report-uri');
	if (!endpoints?.length) return;
	// Chrome's members, in its order: the place only where there is one
	const report: Record<string, unknown> = {
		'document-uri': body.documentURL,
		referrer: body.referrer,
		'violated-directive': body.effectiveDirective,
		'effective-directive': body.effectiveDirective,
		'original-policy': body.originalPolicy,
		disposition: body.disposition,
		'blocked-uri': body.blockedURL,
	};
	if (body.sourceFile) {
		report['line-number'] = body.lineNumber;
		report['column-number'] = body.columnNumber;
		report['source-file'] = body.sourceFile;
	}
	report['status-code'] = body.statusCode;
	report['script-sample'] = body.sample;
	const text = JSON.stringify({ 'csp-report': report });
	const sent = sentFor(client);
	if (sent.has(text)) return;
	sent.add(text);
	for (const endpoint of endpoints) {
		let url: URL;
		try {
			url = new URL(endpoint, client.url.url);
		} catch (error) {
			continue;
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
		try {
			loadFetch(
				client,
				routeXHR(StompURL.from(url, client.url)),
				'report no-cors',
				{
					method: 'POST',
					body: text,
					credentials: 'same-origin',
					keepalive: true,
					headers: CSP_REPORT_HEADERS,
				},
			).catch(ignore);
		} catch (error) {
			// a document being torn down
		}
	}
}
