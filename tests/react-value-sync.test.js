import test from 'node:test';
import assert from 'node:assert/strict';

import { ShadowDomEngine } from '../extension/lib/shadow_dom_utils.js';
import {
    setReactInputValue,
    setReactTextAreaValue,
    setReactSelectValue,
    setFieldValue,
    detectFramework,
    isReactControlled,
    getReactFiber,
    getReactProps
} from '../extension/lib/react-bridge.js';

/**
 * Create a lightweight simulated browser realm + React 16+ controlled element harness.
 * Mimics React's instance property hijacking and _valueTracker delta check:
 * - Direct assignment (`el.value = x`) hits React's instance setter and updates _valueTracker.
 * - Native prototype descriptor (`Object.getOwnPropertyDescriptor(proto, 'value').set`)
 *   updates backing storage WITHOUT updating _valueTracker.
 * - On `input` / `change`, React only invokes `onReactChange` if
 *   `_valueTracker.getValue() !== currentDomValue` at event dispatch time.
 */
function createReactRealm() {
    const nativeValueBacking = new WeakMap();
    const nativeCheckedBacking = new WeakMap();

    class HTMLInputElement {}
    class HTMLTextAreaElement {}
    class HTMLSelectElement {}

    for (const Ctor of [HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement]) {
        Object.defineProperty(Ctor.prototype, 'value', {
            configurable: true,
            get() {
                return nativeValueBacking.get(this) ?? '';
            },
            set(v) {
                nativeValueBacking.set(this, v === null || v === undefined ? '' : String(v));
            }
        });
    }

    Object.defineProperty(HTMLInputElement.prototype, 'checked', {
        configurable: true,
        get() {
            return nativeCheckedBacking.get(this) ?? false;
        },
        set(v) {
            nativeCheckedBacking.set(this, Boolean(v));
        }
    });

    const view = {
        HTMLInputElement,
        HTMLTextAreaElement,
        HTMLSelectElement,
        Event
    };

    const doc = {
        defaultView: view,
        activeElement: null
    };

    function createControlledElement({
        tagName = 'INPUT',
        type = 'text',
        initialValue = '',
        initialChecked = false,
        name = '',
        options = [],
        toggleCheckedOnClick = false
    } = {}) {
        const Ctor =
            tagName === 'TEXTAREA'
                ? HTMLTextAreaElement
                : tagName === 'SELECT'
                  ? HTMLSelectElement
                  : HTMLInputElement;

        const el = Object.create(Ctor.prototype);
        const listeners = new Map();
        const dispatchedEvents = [];
        const onChangeCalls = [];

        const isCheckable = type === 'checkbox' || type === 'radio';
        let trackedValue = isCheckable ? String(Boolean(initialChecked)) : String(initialValue);

        nativeValueBacking.set(el, String(initialValue));
        nativeCheckedBacking.set(el, Boolean(initialChecked));

        el.tagName = tagName;
        el.type = type;
        el.name = name;
        el.options = options.map((opt) => ({
            value: opt.value,
            text: opt.text,
            selected: Boolean(opt.selected)
        }));
        el.ownerDocument = doc;
        el.focus = () => {
            doc.activeElement = el;
        };

        el._valueTracker = {
            getValue: () => trackedValue,
            setValue: (v) => {
                trackedValue = String(v);
            },
            stopTracking: () => {}
        };

        // React installs an instance descriptor that updates _valueTracker on direct assignment
        if (isCheckable) {
            const nativeDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
            Object.defineProperty(el, 'checked', {
                configurable: true,
                get() {
                    return nativeDesc.get.call(this);
                },
                set(v) {
                    nativeDesc.set.call(this, v);
                    trackedValue = String(Boolean(v));
                }
            });
        } else {
            const nativeDesc = Object.getOwnPropertyDescriptor(Ctor.prototype, 'value');
            Object.defineProperty(el, 'value', {
                configurable: true,
                get() {
                    return nativeDesc.get.call(this);
                },
                set(v) {
                    nativeDesc.set.call(this, v);
                    trackedValue = nativeDesc.get.call(this);
                }
            });
        }

        el.addEventListener = (typeName, fn) => {
            if (!listeners.has(typeName)) listeners.set(typeName, []);
            listeners.get(typeName).push(fn);
        };

        el.dispatchEvent = (event) => {
            dispatchedEvents.push(event.type);

            if (event.type === 'click' && isCheckable && toggleCheckedOnClick) {
                const nativeDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
                nativeDesc.set.call(el, !nativeDesc.get.call(el));
            }

            if (event.type === 'input' || event.type === 'change') {
                const current = isCheckable ? String(Boolean(el.checked)) : String(el.value);
                if (trackedValue !== current) {
                    trackedValue = current;
                    onChangeCalls.push({
                        eventType: event.type,
                        value: isCheckable ? el.checked : el.value
                    });
                }
            }

            for (const fn of listeners.get(event.type) || []) {
                fn(event);
            }
            return true;
        };

        return {
            el,
            dispatchedEvents,
            onChangeCalls,
            getTrackedValue: () => trackedValue
        };
    }

    return { view, doc, createControlledElement };
}

test('ShadowDomEngine.injectValueSecurely triggers React onChange for input, textarea, and select', () => {
    const { createControlledElement } = createReactRealm();

    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
        const { el, dispatchedEvents, onChangeCalls } = createControlledElement({
            tagName,
            type: tagName === 'INPUT' ? 'text' : tagName.toLowerCase(),
            initialValue: ''
        });

        ShadowDomEngine.injectValueSecurely(el, 'Ada Lovelace');

        assert.equal(el.value, 'Ada Lovelace', `${tagName} should update value`);
        assert.deepEqual(dispatchedEvents, ['focus', 'input', 'change', 'blur']);
        assert.equal(onChangeCalls.length, 1, `${tagName} must trigger React onChange`);
        assert.equal(onChangeCalls[0].value, 'Ada Lovelace');
    }
});

test('ShadowDomEngine.injectValueSecurely triggers React onChange when clearing a field to empty string', () => {
    const { createControlledElement } = createReactRealm();
    const { el, onChangeCalls } = createControlledElement({
        tagName: 'INPUT',
        initialValue: 'Existing Text'
    });

    ShadowDomEngine.injectValueSecurely(el, '');

    assert.equal(el.value, '');
    assert.equal(onChangeCalls.length, 1);
    assert.equal(onChangeCalls[0].value, '');
});

test('ShadowDomEngine.injectValueSecurely handles checkbox without flipping state via click', () => {
    const { createControlledElement } = createReactRealm();
    const { el, dispatchedEvents, onChangeCalls } = createControlledElement({
        tagName: 'INPUT',
        type: 'checkbox',
        initialChecked: false,
        toggleCheckedOnClick: true
    });

    ShadowDomEngine.injectValueSecurely(el, true);

    assert.equal(el.checked, true, 'checkbox must remain checked (not toggled back by synthetic click)');
    assert.equal(dispatchedEvents.includes('click'), false);
    assert.deepEqual(dispatchedEvents, ['input', 'change']);
    assert.equal(onChangeCalls.length, 1);
    assert.equal(onChangeCalls[0].value, true);
});

test('ShadowDomEngine.extractAllInputs and querySelectorDeep traverse nested shadow roots', () => {
    const shadowInput = { id: 'nested-email', tagName: 'INPUT' };
    const lightInput = { id: 'light-name', tagName: 'INPUT' };

    const deepShadowRoot = {
        querySelector: (sel) => (sel === '#nested-email' ? shadowInput : null),
        querySelectorAll: (sel) => (sel === 'input, textarea, select' ? [shadowInput] : [])
    };
    const hostElement = { shadowRoot: deepShadowRoot };
    const rootNode = {
        querySelector: (sel) => (sel === '#nested-email' ? null : sel === '#light-name' ? lightInput : null),
        querySelectorAll: (sel) => {
            if (sel === 'input, textarea, select') return [lightInput];
            if (sel === '*') return [lightInput, hostElement];
            return [];
        }
    };

    const allInputs = ShadowDomEngine.extractAllInputs(rootNode);
    assert.deepEqual(allInputs, [lightInput, shadowInput]);
    assert.equal(ShadowDomEngine.querySelectorDeep('#nested-email', rootNode), shadowInput);
    assert.equal(ShadowDomEngine.querySelectorDeep('#missing', rootNode), null);
});

test('react-bridge setReactInputValue and setReactTextAreaValue reset _valueTracker before dispatching events', () => {
    const { createControlledElement } = createReactRealm();

    const inputHarness = createControlledElement({ tagName: 'INPUT', initialValue: '' });
    assert.equal(setReactInputValue(inputHarness.el, 'alice@example.com'), true);
    assert.equal(inputHarness.el.value, 'alice@example.com');
    assert.deepEqual(inputHarness.dispatchedEvents, ['input', 'change', 'blur']);
    assert.equal(inputHarness.onChangeCalls.length, 1);
    assert.equal(inputHarness.onChangeCalls[0].value, 'alice@example.com');

    // Clearing to empty string must also fire React onChange
    assert.equal(setReactInputValue(inputHarness.el, ''), true);
    assert.equal(inputHarness.el.value, '');
    assert.equal(inputHarness.onChangeCalls.length, 2);
    assert.equal(inputHarness.onChangeCalls[1].value, '');

    // Textarea support
    const taHarness = createControlledElement({ tagName: 'TEXTAREA', initialValue: 'old' });
    assert.equal(setReactTextAreaValue(taHarness.el, 'new cover letter'), true);
    assert.equal(taHarness.el.value, 'new cover letter');
    assert.equal(taHarness.onChangeCalls.length, 1);
    assert.equal(taHarness.onChangeCalls[0].value, 'new cover letter');
});

test('react-bridge setReactSelectValue avoids empty placeholder options and triggers React onChange', () => {
    const { createControlledElement } = createReactRealm();
    const { el, onChangeCalls } = createControlledElement({
        tagName: 'SELECT',
        type: 'select-one',
        initialValue: '',
        options: [
            { value: '', text: '' },
            { value: '', text: '-- Select --' },
            { value: '2025', text: '2025' },
            { value: 'US', text: 'United States' }
        ]
    });

    // Numeric value and partial text match should ignore empty placeholder options
    assert.equal(setReactSelectValue(el, 'United States of America'), true);
    assert.equal(el.value, 'US');
    assert.equal(onChangeCalls.length, 1);
    assert.equal(onChangeCalls[0].value, 'US');

    assert.equal(setReactSelectValue(el, 2025), true);
    assert.equal(el.value, '2025');
    assert.equal(onChangeCalls.length, 2);
    assert.equal(onChangeCalls[1].value, '2025');

    // Empty string targets empty value option directly, whereas unmatched non-empty returns false
    assert.equal(setReactSelectValue(el, 'Nonexistent Country'), false);
});

test('react-bridge setFieldValue handles checkbox, shadow-root radio group, file, and null guards', () => {
    const { createControlledElement } = createReactRealm();

    // Checkbox
    const cb = createControlledElement({ tagName: 'INPUT', type: 'checkbox', initialChecked: false });
    assert.equal(setFieldValue(cb.el, 'yes'), true);
    assert.equal(cb.el.checked, true);
    assert.equal(cb.onChangeCalls.length, 1);
    assert.equal(cb.onChangeCalls[0].value, true);

    // Radio group inside a ShadowRoot (using getRootNode)
    const rYes = createControlledElement({ tagName: 'INPUT', type: 'radio', name: 'auth', initialChecked: false });
    const rNo = createControlledElement({ tagName: 'INPUT', type: 'radio', name: 'auth', initialChecked: false });
    rYes.el.value = 'yes';
    rNo.el.value = 'no';
    const shadowRoot = {
        querySelectorAll: () => [rYes.el, rNo.el]
    };
    rYes.el.getRootNode = () => shadowRoot;
    rNo.el.getRootNode = () => shadowRoot;

    assert.equal(setFieldValue(rYes.el, 'NO'), true);
    assert.equal(rNo.el.checked, true);
    assert.equal(rNo.onChangeCalls.length, 1);

    // File input and null guards
    const fileInput = createControlledElement({ tagName: 'INPUT', type: 'file' });
    assert.equal(setFieldValue(fileInput.el, 'resume.pdf'), false);
    assert.equal(setFieldValue(null, 'anything'), false);
    assert.equal(setReactInputValue(cb.el, null), false);
});

test('ShadowDomEngine handles invalid selectors, direct shadow hosts, cycles, and null/undefined values', () => {
    const { createControlledElement } = createReactRealm();

    // Non-DOM call without arguments returns safe defaults instead of throwing ReferenceError
    assert.deepEqual(ShadowDomEngine.extractAllInputs(), []);
    assert.equal(ShadowDomEngine.querySelectorDeep('#x'), null);
    assert.equal(ShadowDomEngine.querySelectorDeep('', {}), null);
    assert.equal(ShadowDomEngine.querySelectorDeep(null, {}), null);

    // Direct shadow host passed as rootNode + cyclic shadow graph guard
    const nestedInput = { id: 'deep-input', tagName: 'INPUT' };
    const hostNode = {
        querySelector: (sel) => {
            if (sel === '#[bad') throw new SyntaxError('Invalid selector');
            return null;
        },
        querySelectorAll: () => []
    };
    const shadowRoot = {
        querySelector: (sel) => (sel === '#deep-input' ? nestedInput : null),
        querySelectorAll: (sel) => {
            if (sel === 'input, textarea, select') return [nestedInput];
            if (sel === '*') return [hostNode]; // cycle back to hostNode
            return [];
        }
    };
    hostNode.shadowRoot = shadowRoot;

    assert.deepEqual(ShadowDomEngine.extractAllInputs(hostNode), [nestedInput]);
    assert.equal(ShadowDomEngine.querySelectorDeep('#deep-input', hostNode), nestedInput);
    assert.equal(ShadowDomEngine.querySelectorDeep('#[bad', hostNode), null);

    // injectValueSecurely normalizes null/undefined to '' instead of stringifying 'undefined'
    const textHarness = createControlledElement({ tagName: 'INPUT', initialValue: 'initial' });
    ShadowDomEngine.injectValueSecurely(textHarness.el, undefined);
    assert.equal(textHarness.el.value, '');
    assert.equal(textHarness.onChangeCalls.length, 1);

    ShadowDomEngine.injectValueSecurely(textHarness.el, null);
    assert.equal(textHarness.el.value, '');

    // injectValueSecurely handles trimmed/case-insensitive truthy/falsy checkbox strings
    const cbHarness = createControlledElement({ tagName: 'INPUT', type: 'checkbox', initialChecked: false });
    ShadowDomEngine.injectValueSecurely(cbHarness.el, ' YES ');
    assert.equal(cbHarness.el.checked, true);
    ShadowDomEngine.injectValueSecurely(cbHarness.el, 'false');
    assert.equal(cbHarness.el.checked, false);
    ShadowDomEngine.injectValueSecurely(cbHarness.el, ' True ');
    assert.equal(cbHarness.el.checked, true);
    ShadowDomEngine.injectValueSecurely(cbHarness.el, undefined);
    assert.equal(cbHarness.el.checked, false);

    // Non-string tagName and missing dispatchEvent do not throw
    const partialEl = { value: '', tagName: 123 };
    assert.doesNotThrow(() => ShadowDomEngine.injectValueSecurely(partialEl, 'ok'));
    assert.equal(partialEl.value, 'ok');
});

test('react-bridge setCheckboxValue handles case/whitespace, falsey strings, empty value, and null/undefined', () => {
    const { createControlledElement } = createReactRealm();

    const cb = createControlledElement({ tagName: 'INPUT', type: 'checkbox', initialChecked: false });
    cb.el.value = '';

    // Empty, null, and undefined must NOT check a checkbox whose value is ''
    assert.equal(setFieldValue(cb.el, null), false);
    assert.equal(setFieldValue(cb.el, undefined), false);
    assert.equal(setFieldValue(cb.el, ''), true);
    assert.equal(cb.el.checked, false);

    // Case-insensitive and trimmed truthy strings check it
    assert.equal(setFieldValue(cb.el, ' YES '), true);
    assert.equal(cb.el.checked, true);
    assert.equal(setFieldValue(cb.el, 'False'), true);
    assert.equal(cb.el.checked, false);
    assert.equal(setFieldValue(cb.el, ' TRUE '), true);
    assert.equal(cb.el.checked, true);
    assert.equal(setFieldValue(cb.el, '0'), true);
    assert.equal(cb.el.checked, false);

    // Non-boolean custom checkbox value matches explicitly, while 'no' does not check value="no"
    cb.el.value = 'agree';
    assert.equal(setFieldValue(cb.el, 'agree'), true);
    assert.equal(cb.el.checked, true);
    cb.el.checked = false;
    cb.el.value = 'no';
    assert.equal(setFieldValue(cb.el, 'no'), true);
    assert.equal(cb.el.checked, false);

    // Missing/non-string tagName falls through cleanly
    assert.equal(setFieldValue({ tagName: null }, 'x'), false);
});

test('react-bridge setRadioValue escapes special names, skips disabled/null, and trims values', () => {
    const { createControlledElement } = createReactRealm();

    const rDisabled = createControlledElement({ tagName: 'INPUT', type: 'radio', name: 'work"Auth[0]', initialChecked: false });
    const rActive = createControlledElement({ tagName: 'INPUT', type: 'radio', name: 'work"Auth[0]', initialChecked: false });
    rDisabled.el.value = 'yes';
    rDisabled.el.disabled = true;
    rActive.el.value = ' yes ';

    const capturedSelectors = [];
    const root = {
        querySelectorAll: (sel) => {
            capturedSelectors.push(sel);
            return [rDisabled.el, rActive.el];
        }
    };
    rDisabled.el.getRootNode = () => root;
    rActive.el.getRootNode = () => root;

    // Null/undefined never coerce to 'null'/'undefined'
    assert.equal(setFieldValue(rActive.el, null), false);
    assert.equal(setFieldValue(rActive.el, undefined), false);

    assert.equal(setFieldValue(rDisabled.el, 'YES'), true);
    assert.equal(capturedSelectors[0], 'input[type="radio"][name="work\\"Auth[0]"]');
    assert.equal(rDisabled.el.checked, false);
    assert.equal(rActive.el.checked, true);

    // Selector error falls back to [radio] without throwing
    const rSingle = createControlledElement({ tagName: 'INPUT', type: 'radio', name: 'weird[name]', initialChecked: false });
    rSingle.el.value = 'opt1';
    rSingle.el.getRootNode = () => ({
        querySelectorAll: () => {
            throw new SyntaxError('Bad selector');
        }
    });
    assert.equal(setFieldValue(rSingle.el, 'opt1'), true);
    assert.equal(rSingle.el.checked, true);
});

test('react-bridge setReactSelectValue skips disabled options and avoids matching empty on whitespace target', () => {
    const { createControlledElement } = createReactRealm();
    const { el, onChangeCalls } = createControlledElement({
        tagName: 'SELECT',
        type: 'select-one',
        initialValue: '',
        options: [
            { value: '', text: '-- Select --' },
            { value: 'US', text: 'United States', disabled: true },
            { value: 'CA', text: 'Canada' }
        ]
    });
    el.options[1].disabled = true;

    // Whitespace-only target should not match empty placeholder option
    assert.equal(setReactSelectValue(el, '   '), false);

    // Disabled option must be skipped
    assert.equal(setReactSelectValue(el, 'US'), false);

    // Exact empty string still clears to empty value option
    assert.equal(setReactSelectValue(el, ''), true);
    assert.equal(el.value, '');
    assert.equal(onChangeCalls.length, 1);

    // Enabled option with surrounding whitespace matches case-insensitively
    el.options[2].value = ' CA ';
    assert.equal(setReactSelectValue(el, 'ca'), true);
    assert.equal(el.value, ' CA ');
    assert.equal(onChangeCalls.length, 2);
    assert.equal(onChangeCalls[1].value, ' CA ');
});

test('react-bridge detectFramework and React inspection helpers handle missing globals, null body, and Vue 3/Angular attrs', () => {
    // React helpers guard null/undefined/primitives
    assert.equal(isReactControlled(null), false);
    assert.equal(isReactControlled(undefined), false);
    assert.equal(isReactControlled('str'), false);
    assert.equal(getReactFiber(null), null);
    assert.equal(getReactProps(undefined), null);

    const fiber = { tag: 5 };
    const props = { onChange() {} };
    const reactEl = { __reactFiber$abc: fiber, __reactProps$abc: props };
    assert.equal(isReactControlled(reactEl), true);
    assert.equal(getReactFiber(reactEl), fiber);
    assert.equal(getReactProps(reactEl), props);

    // Safe when window/document are undefined
    assert.equal(detectFramework(), 'unknown');

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    try {
        // Safe when document.body is null
        globalThis.window = {};
        globalThis.document = { body: null, querySelector: () => null, querySelectorAll: () => [] };
        assert.equal(detectFramework(), 'unknown');

        // Vue 3 __vue_app__ and data-v-* attribute prefix detection
        globalThis.document = { body: { __vue_app__: {} }, querySelector: () => null, querySelectorAll: () => [] };
        assert.equal(detectFramework(), 'vue');

        globalThis.document = {
            body: {},
            querySelector: () => null,
            querySelectorAll: () => [{ attributes: [{ name: 'data-v-7a7a37b1' }] }]
        };
        assert.equal(detectFramework(), 'vue');

        // Angular _ngcontent-* attribute prefix detection
        globalThis.document = {
            body: {},
            querySelector: () => null,
            querySelectorAll: () => [{ attributes: [{ name: '_ngcontent-ng-c12345' }] }]
        };
        assert.equal(detectFramework(), 'angular');

        // React body key detection
        globalThis.document = {
            body: { __reactContainer$123: {} },
            querySelector: () => null,
            querySelectorAll: () => []
        };
        assert.equal(detectFramework(), 'react');
    } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
    }
});
