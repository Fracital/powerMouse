import { FORM_QUERY_NAME } from '../../../routeURL';
import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import DocumentClient, { addDocumentOpenListener } from '../Client';
import { deferred } from '../deferred';


/**
 * A GET form's fields go after its action's route as the browser writes
 * them, in clear, in the request and in the frame's address. So the entry
 * list of a GET submission, once the page's own formdata listeners have
 * seen it, is replaced by one unnamed entry holding the query sealed
 * (`?=<sealed>`, src/routeURL.ts formQuery): the request names no field, and
 * the worker reads the query out of it. The page's own `new FormData(form)`
 * fires formdata too; that one is the page's and left as it is.
 */
export default class FormQueryModule extends Module<DocumentClient> {
	apply() {
		const client = this.client;
		const global = client.global;
		const proxyModule = client.getModule(ProxyModule)!;
		const codec = client.codec;
		const NativeFormData = global.FormData;
		const formDataProto = NativeFormData.prototype;
		const entries = formDataProto.entries;
		const deleteEntry = formDataProto.delete;
		const appendEntry = formDataProto.append;
		const nativeSubmit = global.HTMLFormElement.prototype.submit;
		const getAttribute = global.Element.prototype.getAttribute;
		const File = global.File;

		// the page's own FormData objects being made (they fire formdata)
		let making = 0;
		const Wrapped = proxyModule.wrapFunction(
			NativeFormData,
			(target, that, args, newTarget) => {
				if (!newTarget) return Reflect.apply(target, that, args);
				making++;
				try {
					return Reflect.construct(target, args, newTarget);
				} finally {
					making--;
				}
			},
			true,
		);
		const descriptor = Reflect.getOwnPropertyDescriptor(global, 'FormData');
		if (descriptor?.value === NativeFormData)
			Reflect.defineProperty(global, 'FormData', {
				...descriptor,
				value: Wrapped,
			});

		/** the method the submission of `form` by `submitter` uses, as the page set it */
		const methodOf = (
			form: HTMLFormElement,
			submitter: Element | null,
		): string => {
			const own =
				submitter && Reflect.apply(getAttribute, submitter, ['formmethod']);
			const raw =
				own || Reflect.apply(getAttribute, form, ['method']) || 'get';
			if (raw === 'get' || raw === 'post' || raw === 'dialog') return raw;
			const len = raw.length;
			if (
				len === 4 &&
				(raw.charCodeAt(0) | 32) === 112 &&
				(raw.charCodeAt(1) | 32) === 111 &&
				(raw.charCodeAt(2) | 32) === 115 &&
				(raw.charCodeAt(3) | 32) === 116
			) {
				return 'post';
			}
			if (
				len === 6 &&
				(raw.charCodeAt(0) | 32) === 100 &&
				(raw.charCodeAt(1) | 32) === 105 &&
				(raw.charCodeAt(2) | 32) === 97 &&
				(raw.charCodeAt(3) | 32) === 108 &&
				(raw.charCodeAt(4) | 32) === 111 &&
				(raw.charCodeAt(5) | 32) === 103
			) {
				return 'dialog';
			}
			return 'get';
		};

		// The submission's formdata comes after every page listener of the
		// submit event (one that cancels it has none): the module listens for
		// it from then on, on the window, after the page's own listeners
		let armedForm: HTMLFormElement | null = null;
		let armedSubmitter: Element | null = null;
		const onFormData = (event: Event) => {
			const form = event.target;
			if (making || !armedForm || form !== armedForm) return;
			const submitter = armedSubmitter;
			armedForm = null;
			armedSubmitter = null;
			global.removeEventListener('formdata', onFormData);
			if (methodOf(form as HTMLFormElement, submitter) !== 'get') return;
			const acceptCharset = Reflect.apply(getAttribute, form, [
				'accept-charset',
			]) as string | null;
			// a legacy encoding the form names that is not its document's has no
			// encoder but the browser's own submission, which writes the fields
			// after the route as they are (the worker takes them so)
			const encoding = client.formEncoding(acceptCharset);
			if (encoding === 'other') return;
			const data = (event as FormDataEvent).formData;
			const iter = Reflect.apply(entries, data, []) as IterableIterator<
				[string, FormDataEntryValue]
			>;
			// the application/x-www-form-urlencoded serializer: a file is its name
			const names: string[] = [];
			let serialized: string;
			if (encoding === 'document') {
				const pairs: [string, string][] = [];
				for (const [name, value] of iter) {
					names.push(name);
					pairs.push([name, value instanceof File ? value.name : value]);
				}
				serialized = deferred('legacyFormQuery')(
					pairs,
					client.legacyEncoder()!,
				);
			} else {
				const query = new global.URLSearchParams();
				for (const [name, value] of iter) {
					names.push(name);
					query.append(name, value instanceof File ? value.name : value);
				}
				serialized = query.toString();
			}
			for (const name of names) Reflect.apply(deleteEntry, data, [name]);
			Reflect.apply(appendEntry, data, [
				FORM_QUERY_NAME,
				codec.encode(serialized),
			]);
		};
		const arm = (form: HTMLFormElement, submitter: Element | null) => {
			armedForm = form;
			armedSubmitter = submitter;
			global.removeEventListener('formdata', onFormData);
			global.addEventListener('formdata', onFormData);
			// a cancelled submission has no formdata
			const channel = new global.MessageChannel();
			channel.port1.onmessage = () => {
				channel.port1.close();
				if (armedForm === form) {
					armedForm = null;
					armedSubmitter = null;
					global.removeEventListener('formdata', onFormData);
				}
			};
			channel.port2.postMessage(null);
		};
		const onSubmit = (event: Event) => {
			if (event.target instanceof global.HTMLFormElement)
				arm(event.target, (event as SubmitEvent).submitter);
		};
		const listen = () => global.addEventListener('submit', onSubmit, true);
		listen();
		addDocumentOpenListener(global, listen);

		// submit() fires no submit event
		global.HTMLFormElement.prototype.submit = proxyModule.wrapFunction(
			nativeSubmit,
			(target, that, args) => {
				if (
					that instanceof global.HTMLFormElement &&
					methodOf(that, null) === 'get'
				)
					arm(that, null);
				return Reflect.apply(target, that, args);
			},
		);
	}
}
