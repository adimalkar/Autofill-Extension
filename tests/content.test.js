import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_JS_PATH = path.resolve(__dirname, '../extension/content.js');
const CONTENT_JS_SOURCE = fs.readFileSync(CONTENT_JS_PATH, 'utf8');

function createContentHarness({
    hostname = 'jobs.lever.co',
    profile = {},
    fields = [],
    documentHead = true
} = {}) {
    const valueBacking = new WeakMap();
    const checkedBacking = new WeakMap();

    class HTMLInputElement {}
    class HTMLTextAreaElement {}
    class HTMLSelectElement {}

    for (const Ctor of [HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement]) {
        Object.defineProperty(Ctor.prototype, 'value', {
            configurable: true,
            get() {
                if (!(this instanceof Ctor)) {
                    throw new TypeError(`Illegal invocation on ${this.tagName}`);
                }
                return valueBacking.get(this) ?? '';
            },
            set(v) {
                if (!(this instanceof Ctor)) {
                    throw new TypeError(`Illegal invocation on ${this.tagName}`);
                }
                valueBacking.set(this, v === null || v === undefined ? '' : String(v));
            }
        });
    }

    Object.defineProperty(HTMLInputElement.prototype, 'checked', {
        configurable: true,
        get() {
            if (!(this instanceof HTMLInputElement)) {
                throw new TypeError('Illegal invocation');
            }
            return checkedBacking.get(this) ?? false;
        },
        set(v) {
            if (!(this instanceof HTMLInputElement)) {
                throw new TypeError('Illegal invocation');
            }
            checkedBacking.set(this, Boolean(v));
        }
    });

    class MockEvent {
        constructor(type, init = {}) {
            this.type = type;
            this.bubbles = Boolean(init.bubbles);
            this.cancelable = Boolean(init.cancelable);
        }
    }

    const messageListeners = [];
    const appendedStyles = [];
    const notifications = [];

    function makeField(tagName, attrs = {}, opts = {}) {
        const Ctor = tagName === 'TEXTAREA'
            ? HTMLTextAreaElement
            : tagName === 'SELECT'
                ? HTMLSelectElement
                : HTMLInputElement;
        const el = Object.create(Ctor.prototype);
        const dispatched = [];
        let trackerVal = opts.initialValue ?? '';

        if (tagName === 'INPUT' && (opts.type === 'checkbox' || opts.type === 'radio')) {
            checkedBacking.set(el, Boolean(opts.initialChecked));
            trackerVal = String(Boolean(opts.initialChecked));
        } else {
            valueBacking.set(el, opts.initialValue ?? '');
        }

        el.tagName = tagName;
        el.type = opts.type ?? (tagName === 'TEXTAREA' ? 'textarea' : tagName === 'SELECT' ? 'select-one' : 'text');
        el.id = attrs.id || '';
        el.name = attrs.name || '';
        el.placeholder = attrs.placeholder || '';
        el.disabled = Boolean(opts.disabled);
        el.readOnly = Boolean(opts.readOnly);
        el.isConnected = opts.isConnected !== false;
        el.ownerDocument = doc;
        el.parentElement = null;
        el.style = {};
        el.options = opts.options || [];
        el.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null);
        el.getRootNode = () => doc;
        el.getBoundingClientRect = () => opts.rect || { top: 10, bottom: 40, left: 10, right: 200, width: 190, height: 30 };
        el.scrollIntoView = () => {};
        el.focus = () => {};
        el.select = () => {
            if (el.type === 'email') {
                throw new Error('InvalidStateError');
            }
        };
        el.dispatchEvent = (evt) => {
            dispatched.push({
                type: evt.type,
                trackerValueAtDispatch: trackerVal,
                valueAtDispatch: el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value
            });
            return true;
        };
        el._valueTracker = {
            getValue: () => trackerVal,
            setValue: (v) => { trackerVal = String(v); }
        };
        el._dispatched = dispatched;
        return el;
    }

    const windowObj = {
        HTMLInputElement,
        HTMLTextAreaElement,
        HTMLSelectElement,
        Event: MockEvent,
        location: { hostname },
        innerHeight: 800,
        getComputedStyle: (el) => el._computedStyle || { display: 'block', visibility: 'visible', opacity: '1' }
    };
    windowObj.self = windowObj;
    windowObj.top = windowObj;

    const doc = {
        readyState: 'complete',
        defaultView: windowObj,
        head: documentHead ? { appendChild: (node) => appendedStyles.push(node) } : null,
        body: {
            appendChild: (node) => notifications.push(node)
        },
        createElement: (tag) => ({
            tagName: tag.toUpperCase(),
            id: '',
            textContent: '',
            style: {},
            remove() {}
        }),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: (sel) => {
            if (sel === 'input, textarea, select') return fields;
            return [];
        },
        addEventListener() {}
    };

    const chrome = {
        storage: {
            sync: {
                get(_keys, cb) {
                    cb({ userProfile: profile });
                }
            }
        },
        runtime: {
            onMessage: {
                addListener(fn) {
                    messageListeners.push(fn);
                }
            }
        }
    };

    const context = {
        window: windowObj,
        document: doc,
        chrome,
        Event: MockEvent,
        setTimeout: (fn) => {
            fn();
            return 0;
        },
        clearTimeout() {},
        console: {
            log() {},
            warn() {},
            error() {}
        },
        Date,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Set,
        Map,
        Math,
        Promise,
        Error
    };

    vm.runInNewContext(CONTENT_JS_SOURCE, context, { filename: 'content.js' });

    function sendMessage(request, sender = {}) {
        return new Promise((resolve) => {
            messageListeners[0](request, sender, (res) => resolve(structuredClone(res)));
        });
    }

    return {
        fields,
        makeField,
        appendedStyles,
        sendMessage
    };
}

test('content.js matches schoolName and companyName without fullName stealing them, and maps profile aliases', async () => {
    const school = createContentHarness().makeField('INPUT', { id: 'schoolName', name: 'schoolName' });
    const company = createContentHarness().makeField('INPUT', { id: 'company_name', name: 'company_name' });
    const fullName = createContentHarness().makeField('INPUT', { id: 'full_name', name: 'full_name' });
    const sponsorship = createContentHarness().makeField('SELECT', { id: 'sponsorship', name: 'sponsorship' }, {
        options: [
            { value: '', text: 'Select...', selected: false },
            { value: 'No', text: 'No', selected: false },
            { value: 'Yes', text: 'Yes', selected: false }
        ]
    });
    const coverLetter = createContentHarness().makeField('TEXTAREA', { id: 'coverLetter', name: 'coverLetter' });
    const fileInput = createContentHarness().makeField('INPUT', { id: 'portfolio', name: 'portfolio' }, { type: 'file' });

    const h = createContentHarness({
        fields: [school, company, fullName, sponsorship, coverLetter, fileInput],
        profile: {
            firstName: 'Ada',
            lastName: 'Lovelace',
            schoolName: 'University of London',
            currentEmployer: 'Analytical Engine Lab',
            sponsorshipRequired: 'No',
            coverLetterTemplate: 'Excited to apply.'
        }
    });

    const res = await h.sendMessage({ action: 'autofill', options: { useHumanEmulation: false } });
    assert.equal(res.success, true);
    assert.equal(res.filled, 5);
    assert.equal(school.value, 'University of London');
    assert.equal(company.value, 'Analytical Engine Lab');
    assert.equal(fullName.value, 'Ada Lovelace');
    assert.equal(sponsorship.value, 'No');
    assert.equal(sponsorship.options[1].selected, true);
    assert.equal(coverLetter.value, 'Excited to apply.');
    assert.equal(fileInput.value, '');
});

test('content.js setSelectValue skips empty placeholders and handles non-matching values cleanly', async () => {
    const base = createContentHarness();
    const degree = base.makeField('SELECT', { id: 'degree', name: 'degree' }, {
        options: [
            { value: '', text: 'Select...', selected: false },
            { value: 'BS', text: 'Bachelor of Science', selected: false }
        ]
    });

    const h = createContentHarness({
        fields: [degree],
        profile: { degreeType: 'Juris Doctor' }
    });

    const res = await h.sendMessage({ action: 'autofill', options: { useHumanEmulation: false } });
    assert.equal(res.success, false);
    assert.equal(res.filled, 0);
    assert.equal(degree.value, '');
    assert.equal(degree.options[0].selected, false);
});

test('content.js humanType handles non-string values, avoids mid-typing blur, and handles missing document.head and malformed messages', async () => {
    const base = createContentHarness();
    const zip = base.makeField('INPUT', { id: 'zipCode', name: 'zipCode' });
    const h = createContentHarness({
        documentHead: false,
        fields: [zip],
        profile: { zipCode: 94107 }
    });

    assert.equal(h.appendedStyles.length, 0);

    const res = await h.sendMessage({ action: 'autofill', options: { useHumanEmulation: true } });
    assert.equal(res.success, true);
    assert.equal(zip.value, '94107');

    // Should only blur once at the end, not after every character
    const blurs = zip._dispatched.filter((d) => d.type === 'blur');
    const changes = zip._dispatched.filter((d) => d.type === 'change');
    assert.equal(blurs.length, 1);
    assert.equal(changes.length, 1);

    // Malformed messages return error instead of throwing
    assert.deepEqual(await h.sendMessage(null), { error: 'Invalid request' });
    assert.deepEqual(await h.sendMessage({}), { error: 'Invalid request' });
    assert.deepEqual(await h.sendMessage({ action: 'ping' }), {
        status: 'ok',
        site: 'lever',
        inIframe: false
    });
});
