// A form's submission as the NavigationHint module judges it and tells the
// worker of it (./modules/NavigationHint.ts), a deferred part of the
// document bundle (./deferredParts.ts) made at a document's first
// submission: most documents of a page submit no form, and its frames
// fewer, so the 1.1 KB are in no document until one does.
import type { NavigationHintMessage } from '../../transport/messages';
import { withQuery } from '../../urlShape';
import type DocumentClient from './Client';
import { deferred } from './deferred';
import { baseTarget } from './links';
import { nativeElement } from './modules/DOMHooks';
import { hookWrite } from './modules/MutationObserver';

/** how the module tells the worker of a navigation (NavigationHintModule hint) */
export type SendHint = (
	url: string,
	allow?: string,
	csp?: NavigationHintMessage['csp'],
	opens?: true | [string | null, boolean],
) => void;

/**
 * A form's submission is about to be made: the worker is told where it
 * goes (`send`), and the page's form-action judges it (src/csp.ts). One it
 * refuses goes to a refusal URL (its element's action, put back in a
 * moment): the browser refuses it there and reports it as natively,
 * nothing is sent and no window opens. The action is put back in the next
 * task (a submit event's submission reads it once the event is done), or
 * by the returned function (at the end of submit()). `event`: the submit
 * event, which the page may still cancel
 */
export function formSubmitted(
	client: DocumentClient,
	send: SendHint,
	form: HTMLFormElement,
	submitter: HTMLButtonElement | HTMLInputElement | null,
	event?: Event,
): (() => void) | null {
	const global = client.global;
	const readFormProp = (
		prop: 'action' | 'method',
		raw: unknown,
	): string | null => {
		if (typeof raw === 'string') return raw;
		const proto = (global as { HTMLFormElement?: { prototype?: object } })
			.HTMLFormElement?.prototype;
		const getter = proto
			? Reflect.getOwnPropertyDescriptor(proto, prop)?.get
			: undefined;
		if (typeof getter === 'function') {
			try {
				const value = Reflect.apply(getter, form, []);
				if (typeof value === 'string') return value;
			} catch (error) {
				// fall through to getAttribute
			}
		}
		return nativeElement.getAttribute.call(form, prop);
	};
	const hasFormAction = !!submitter?.hasAttribute('formaction');
	const action = hasFormAction
		? submitter!.formAction
		: (readFormProp('action', form.action) ?? '');
	const method = (
		(submitter?.hasAttribute('formmethod')
			? submitter.formMethod
			: readFormProp('method', form.method)) || 'get'
	).toLowerCase();
	if (method === 'dialog') return null;
	const actionOwner: Element = hasFormAction ? submitter! : form;
	const target = submitter?.hasAttribute('formtarget')
		? submitter.getAttribute('formtarget')
		: form.getAttribute('target');
	// a javascript: action, judged as its submission starts
	// (DocumentClient jsStarts)
	client.jsStarts(
		target || baseTarget(global.document),
		action,
		event,
		actionOwner,
	);
	try {
		let url = new URL(action);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		// a form without fields submits to `action?` (src/urlShape.ts)
		if (method === 'get')
			url = withQuery(
				url,
				`?${new URLSearchParams(
					new global.FormData(
						form,
						submitter ?? undefined,
					) as unknown as Record<string, string>,
				).toString()}`,
			);
		const policies = client.hopPolicies('form-action');
		// where the page's code submitted it, which a violation of it
		// names, a redirect's too (a new window's navigation names
		// none, as natively)
		if (policies)
			try {
				deferred('noteFormSite')(client, url.href, target);
			} catch (error) {
				// the part cannot be had: the violation names no place
			}
		let enforced = false;
		if (policies) {
			const refusals = client.pageRefusals('form-action', url);
			for (let i = 0; i < refusals.length; i++) {
				if (refusals[i].policy.disposition === 'enforce') {
					enforced = true;
					break;
				}
			}
		}
		if (enforced) {
			const name = hasFormAction ? 'formaction' : 'action';
			const written = nativeElement.getAttribute.call(actionOwner, name);
			const hash = url.href.indexOf('#');
			const refusal = client.refusalURL(
				'https',
				url.href,
				hash === -1 ? url.href : url.href.slice(0, hash),
			);
			const write = (value: string | null) =>
				hookWrite(
					actionOwner,
					() => [name],
					() =>
						value === null
							? nativeElement.removeAttribute.call(actionOwner, name)
							: nativeElement.setAttribute.call(actionOwner, name, value),
				);
			write(refusal);
			const restore = () => {
				if (nativeElement.getAttribute.call(actionOwner, name) === refusal)
					write(written);
			};
			Reflect.apply(setTimeout, global, [restore, 0]);
			return restore;
		}
		// (a report-only one's refusal is reported a task later, as the
		// browser would, unless the page cancelled the submission)
		if (policies)
			Reflect.apply(setTimeout, global, [
				() => {
					if (!event?.defaultPrevented)
						client.reportRefusal('form-action', url);
				},
				0,
			]);
		send(url.href, undefined, policies ? { policies } : undefined, [
			target,
			false,
		]);
	} catch (error) {
		// an action that is no URL submits nowhere
	}
	return null;
}
