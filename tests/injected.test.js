import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INJECTED_JS_PATH = path.resolve(__dirname, '../extension/injected.js');
const INJECTED_JS_SOURCE = fs.readFileSync(INJECTED_JS_PATH, 'utf8');

function createInjectedHarness({ react = false, vue = false, angular = false, body = null } = {}) {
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

    const elements = new Map();
    const shadowHosts = [];
    const messageListeners = [];
    const postedMessages = [];

    function makeElement(Ctor, tagName, attrs = {}, opts = {}) {
        const el = Object.create(Ctor.prototype);
        const listeners = new Map();
        const dispatched = [];
        let trackerVal = opts.initialValue ?? '';
        if (tagName === 'INPUT' && (opts.type === 'checkbox' || opts.type === 'radio')) {
            checkedBacking.set(el, Boolean(opts.initialChecked));
            trackerVal = String(Boolean(opts.initialChecked));
        } else {
            valueBacking.set(el, opts.initialValue ?? '');
        }

        el.tagName = tagName;
        el.type = opts.type || '';
        el.id = attrs.id || '';
        el.name = attrs.name || '';
        el.ownerDocument = doc;
        el.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null);
        el.addEventListener = (type, fn) => {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        };
        el.dispatchEvent = (evt) => {
            dispatched.push({
                type: evt.type,
                trackerValueAtDispatch: trackerVal,
                valueAtDispatch: el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value
            });
            for (const fn of listeners.get(evt.type) || []) fn(evt);
            return true;
        };
        el._valueTracker = {
            getValue: () => trackerVal,
            setValue: (v) => { trackerVal = String(v); }
        };
        el._dispatched = dispatched;
        if (opts.reactProps) {
            el.__reactProps$test = opts.reactProps;
        }
        if (opts.vueInstance) {
            el.__vue__ = opts.vueInstance;
        }
        return el;
    }

    const doc = {
        body,
        defaultView: null,
        querySelector(selector) {
            if (typeof selector === 'string' && selector.includes('[invalid')) {
                throw new SyntaxError(`Invalid selector: ${selector}`);
            }
            if (selector === '[data-reactroot]') return react ? {} : null;
            if (selector === '[data-v-]') return vue ? {} : null;
            if (selector === '[ng-version]') return angular ? {} : null;
            return elements.get(selector) || null;
        },
        querySelectorAll(selector) {
            if (selector === '*') return shadowHosts;
            return [];
        }
    };

    const windowObj = {
        HTMLInputElement,
        HTMLTextAreaElement,
        HTMLSelectElement,
        Event: MockEvent,
        React: react ? { version: '18.2.0' } : undefined,
        Vue: vue ? {} : undefined,
        angular: angular ? { element: () => ({ scope: () => ({}) }) } : undefined,
        addEventListener(type, fn) {
            if (type === 'message') messageListeners.push(fn);
        },
        postMessage(msg) {
            postedMessages.push(msg);
        }
    };
    doc.defaultView = windowObj;

    const context = {
        window: windowObj,
        document: doc,
        Event: MockEvent,
        console: {
            log() {},
            warn() {},
            error() {}
        },
        Date,
        Object,
        Symbol
    };

    vm.runInNewContext(INJECTED_JS_SOURCE, context, { filename: 'injected.js' });
    postedMessages.length = 0; // clear AUTOFILL_PRO_INJECTED_READY

    function send(type, payload) {
        messageListeners[0]({ source: windowObj, data: { type, payload } });
        const last = postedMessages.at(-1);
        return last === undefined ? undefined : structuredClone(last);
    }

    return {
        elements,
        shadowHosts,
        postedMessages,
        makeElement,
        HTMLInputElement,
        HTMLTextAreaElement,
        HTMLSelectElement,
        send
    };
}

test('injected.js updates React input preserving DOM prototype properties and resetting _valueTracker', () => {
    const h = createInjectedHarness({ react: true });
    let observedEvent = null;
    const input = h.makeElement(
        h.HTMLInputElement,
        'INPUT',
        { id: 'email', name: 'email', 'data-testid': 'email-input' },
        {
            type: 'email',
            initialValue: 'old@example.com',
            reactProps: {
                onChange(e) {
                    observedEvent = {
                        value: e.target.value,
                        name: e.target.name,
                        type: e.target.type,
                        attr: e.target.getAttribute('data-testid'),
                        isRealElement: e.target === input,
                        trackerValue: input._valueTracker.getValue()
                    };
                }
            }
        }
    );
    h.elements.set('#email', input);

    const res = h.send('AUTOFILL_PRO_SET_VALUE', {
        id: '1',
        selector: '#email',
        value: 'ada@example.com'
    });
    assert.deepEqual(res, {
        type: 'AUTOFILL_PRO_SET_VALUE_RESULT',
        payload: { id: '1', success: true, framework: 'react', method: 'react-onChange' }
    });
    assert.equal(input.value, 'ada@example.com');
    assert.deepEqual(observedEvent, {
        value: 'ada@example.com',
        name: 'email',
        type: 'email',
        attr: 'email-input',
        isRealElement: true,
        trackerValue: 'old@example.com'
    });
});

test('injected.js uses matching native prototype setters for textarea, select, and checkbox without Illegal invocation', () => {
    const h = createInjectedHarness({ react: true });
    const textarea = h.makeElement(h.HTMLTextAreaElement, 'TEXTAREA', { id: 'bio' }, { initialValue: 'old' });
    const select = h.makeElement(h.HTMLSelectElement, 'SELECT', { id: 'country' }, { initialValue: 'CA' });
    const checkbox = h.makeElement(h.HTMLInputElement, 'INPUT', { id: 'agree' }, { type: 'checkbox', initialChecked: false });

    h.elements.set('#bio', textarea);
    h.elements.set('#country', select);
    h.elements.set('#agree', checkbox);

    const bioRes = h.send('AUTOFILL_PRO_SET_VALUE', { id: 't', selector: '#bio', value: 'Hello world' });
    assert.equal(bioRes.payload.success, true);
    assert.equal(bioRes.payload.method, 'native-setter');
    assert.equal(textarea.value, 'Hello world');
    assert.equal(textarea._dispatched[0].trackerValueAtDispatch, 'old');

    const selRes = h.send('AUTOFILL_PRO_SET_VALUE', { id: 's', selector: '#country', value: 'US' });
    assert.equal(selRes.payload.success, true);
    assert.equal(select.value, 'US');
    assert.equal(select._dispatched[0].trackerValueAtDispatch, 'CA');

    const chkRes = h.send('AUTOFILL_PRO_SET_VALUE', { id: 'c', selector: '#agree', value: true });
    assert.equal(chkRes.payload.success, true);
    assert.equal(checkbox.checked, true);
    assert.equal(checkbox._dispatched[0].trackerValueAtDispatch, 'false');
    assert.deepEqual(checkbox._dispatched.map((d) => d.type), ['input', 'change']);
});

test('injected.js penetrates Shadow DOM, handles invalid selectors/missing payloads, and survives null document.body', () => {
    const h = createInjectedHarness({ react: false, vue: true, body: null });

    const shadowInput = h.makeElement(
        h.HTMLInputElement,
        'INPUT',
        { id: 'shadow-name' },
        {
            type: 'text',
            vueInstance: {
                emitted: [],
                $emit(evt, val) {
                    this.emitted.push([evt, val]);
                }
            }
        }
    );

    h.shadowHosts.push({
        shadowRoot: {
            querySelector: (sel) => (sel === '#shadow-name' ? shadowInput : null),
            querySelectorAll: () => []
        }
    });

    const shadowRes = h.send('AUTOFILL_PRO_SET_VALUE', {
        id: 'sh',
        selector: '#shadow-name',
        value: 'Grace Hopper'
    });
    assert.equal(shadowRes.payload.success, true);
    assert.equal(shadowRes.payload.framework, 'vue');
    assert.equal(shadowRes.payload.method, 'vue-model');
    assert.equal(shadowInput.value, 'Grace Hopper');
    assert.deepEqual(shadowInput.__vue__.emitted, [
        ['input', 'Grace Hopper'],
        ['update:modelValue', 'Grace Hopper']
    ]);

    // Invalid selector and null payload return clean failure messages instead of throwing
    const badSel = h.send('AUTOFILL_PRO_SET_VALUE', { id: 'bad', selector: '#[invalid', value: 'x' });
    assert.deepEqual(badSel, {
        type: 'AUTOFILL_PRO_SET_VALUE_RESULT',
        payload: { id: 'bad', success: false, error: 'Element not found' }
    });

    const nullPayload = h.send('AUTOFILL_PRO_SET_VALUE', null);
    assert.equal(nullPayload.payload.success, false);

    // AUTOFILL_PRO_TRIGGER_REACT_CHANGE replies even when element is missing
    const trigMissing = h.send('AUTOFILL_PRO_TRIGGER_REACT_CHANGE', { id: 'm', selector: '#missing', value: 'x' });
    assert.deepEqual(trigMissing, {
        type: 'AUTOFILL_PRO_TRIGGER_RESULT',
        payload: { id: 'm', success: false, error: 'Element not found' }
    });

    // Works when document.body is null
    const info = h.send('AUTOFILL_PRO_GET_FRAMEWORK_INFO', {});
    assert.deepEqual(info, {
        type: 'AUTOFILL_PRO_FRAMEWORK_INFO',
        payload: { react: false, reactVersion: null, vue: true, angular: false }
    });
});
