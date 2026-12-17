import test from 'node:test';
import assert from 'node:assert/strict';

import {
    humanType,
    humanMouseMove,
    humanClick,
    humanFocus,
    humanFillField,
    humanFillMultipleFields,
    quickFillField
} from '../extension/lib/human-emulator.js';

/**
 * Create a simulated browser realm enforcing strict prototype receiver checks
 * (matching real DOM Illegal invocation errors when calling HTMLInputElement
 * value setter on TEXTAREA or SELECT) and InvalidStateError on selectionStart
 * for non-selectable input types like email/number.
 */
function createDomRealm() {
    const valueBacking = new WeakMap();
    const checkedBacking = new WeakMap();

    class HTMLInputElement {}
    class HTMLTextAreaElement {}
    class HTMLSelectElement {}

    Object.defineProperty(HTMLInputElement.prototype, 'value', {
        configurable: true,
        get() {
            if (!(this instanceof HTMLInputElement)) {
                throw new TypeError('Illegal invocation');
            }
            return valueBacking.get(this) ?? '';
        },
        set(v) {
            if (!(this instanceof HTMLInputElement)) {
                throw new TypeError('Illegal invocation');
            }
            valueBacking.set(this, v === null || v === undefined ? '' : String(v));
        }
    });

    Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
        configurable: true,
        get() {
            if (!(this instanceof HTMLTextAreaElement)) {
                throw new TypeError('Illegal invocation');
            }
            return valueBacking.get(this) ?? '';
        },
        set(v) {
            if (!(this instanceof HTMLTextAreaElement)) {
                throw new TypeError('Illegal invocation');
            }
            valueBacking.set(this, v === null || v === undefined ? '' : String(v));
        }
    });

    Object.defineProperty(HTMLSelectElement.prototype, 'value', {
        configurable: true,
        get() {
            if (!(this instanceof HTMLSelectElement)) {
                throw new TypeError('Illegal invocation');
            }
            return valueBacking.get(this) ?? '';
        },
        set(v) {
            if (!(this instanceof HTMLSelectElement)) {
                throw new TypeError('Illegal invocation');
            }
            valueBacking.set(this, v === null || v === undefined ? '' : String(v));
        }
    });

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
            Object.assign(this, init);
        }
    }

    const docEvents = [];
    const view = {
        innerWidth: 1280,
        innerHeight: 800,
        HTMLInputElement,
        HTMLTextAreaElement,
        HTMLSelectElement,
        Event: MockEvent,
        KeyboardEvent: MockEvent,
        InputEvent: MockEvent,
        MouseEvent: MockEvent
    };

    const doc = {
        defaultView: view,
        activeElement: null,
        dispatchEvent(ev) {
            docEvents.push(ev);
            return true;
        }
    };

    function createField({
        tagName = 'INPUT',
        type = 'text',
        initialValue = '',
        initialChecked = false,
        options = [],
        selectionSupported = null,
        rect = { left: 10, top: 20, width: 100, height: 30, bottom: 50 }
    } = {}) {
        const Ctor =
            tagName === 'TEXTAREA'
                ? HTMLTextAreaElement
                : tagName === 'SELECT'
                  ? HTMLSelectElement
                  : HTMLInputElement;

        const el = Object.create(Ctor.prototype);
        const dispatchedEvents = [];
        const onChangeCalls = [];
        const isCheckable = type === 'checkbox' || type === 'radio';
        const supportsSelection =
            selectionSupported !== null
                ? selectionSupported
                : tagName === 'TEXTAREA' || (tagName === 'INPUT' && ['text', 'search', 'url', 'tel', 'password'].includes(type));

        let trackedValue = isCheckable ? String(Boolean(initialChecked)) : String(initialValue);
        let selStart = String(initialValue).length;
        let selEnd = String(initialValue).length;

        valueBacking.set(el, String(initialValue));
        checkedBacking.set(el, Boolean(initialChecked));

        el.tagName = tagName;
        el.type = type;
        el.options = options.map((opt) => ({
            value: opt.value,
            text: opt.text,
            selected: Boolean(opt.selected)
        }));
        el.ownerDocument = doc;
        el.getBoundingClientRect = () => rect;
        el.scrollIntoView = () => {};
        el.focus = () => {
            doc.activeElement = el;
        };
        el.select = () => {
            if (!supportsSelection) {
                throw new Error('InvalidStateError');
            }
            selStart = 0;
            selEnd = el.value.length;
        };

        Object.defineProperty(el, 'selectionStart', {
            configurable: true,
            get() {
                if (!supportsSelection) {
                    throw new Error("Failed to read the 'selectionStart' property: type does not support selection.");
                }
                return selStart;
            },
            set(pos) {
                if (!supportsSelection) {
                    throw new Error("Failed to set the 'selectionStart' property: type does not support selection.");
                }
                selStart = pos;
            }
        });

        Object.defineProperty(el, 'selectionEnd', {
            configurable: true,
            get() {
                if (!supportsSelection) {
                    throw new Error("Failed to read the 'selectionEnd' property: type does not support selection.");
                }
                return selEnd;
            },
            set(pos) {
                if (!supportsSelection) {
                    throw new Error("Failed to set the 'selectionEnd' property: type does not support selection.");
                }
                selEnd = pos;
            }
        });

        el._valueTracker = {
            getValue: () => trackedValue,
            setValue: (v) => {
                trackedValue = String(v);
            }
        };

        if (isCheckable) {
            const protoDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
            Object.defineProperty(el, 'checked', {
                configurable: true,
                get() {
                    return protoDesc.get.call(this);
                },
                set(v) {
                    protoDesc.set.call(this, v);
                    trackedValue = String(Boolean(v));
                }
            });
        } else {
            const protoDesc = Object.getOwnPropertyDescriptor(Ctor.prototype, 'value');
            Object.defineProperty(el, 'value', {
                configurable: true,
                get() {
                    return protoDesc.get.call(this);
                },
                set(v) {
                    protoDesc.set.call(this, v);
                    trackedValue = protoDesc.get.call(this);
                }
            });
        }

        el.dispatchEvent = (event) => {
            dispatchedEvents.push(event);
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
            return true;
        };

        return { el, dispatchedEvents, onChangeCalls };
    }

    return { view, doc, docEvents, createField };
}

async function runWithMockTimers(t, promise) {
    let settled = false;
    const wrapped = promise.finally(() => {
        settled = true;
    });
    while (!settled) {
        t.mock.timers.runAll();
        await new Promise((resolve) => setImmediate(resolve));
    }
    return wrapped;
}

test('humanType triggers React onChange and inserts at selectionStart === 0', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { createField } = createDomRealm();

    const { el, dispatchedEvents, onChangeCalls } = createField({
        tagName: 'INPUT',
        type: 'text',
        initialValue: 'World'
    });
    el.selectionStart = 0;
    el.selectionEnd = 0;

    await runWithMockTimers(t, humanType(el, 'Hi ', { clearFirst: false }));

    assert.equal(el.value, 'Hi World');
    assert.ok(onChangeCalls.length >= 3, 'React onChange must fire while typing');
    assert.equal(onChangeCalls.at(-1).value, 'Hi World');

    const keydowns = dispatchedEvents.filter((e) => e.type === 'keydown');
    assert.ok(keydowns.some((e) => e.code === 'Space'));
    assert.ok(keydowns.some((e) => e.code === 'KeyH'));
    assert.equal(dispatchedEvents.at(-2).type, 'change');
    assert.equal(dispatchedEvents.at(-1).type, 'blur');
});

test('humanType handles email inputs without throwing InvalidStateError on selectionStart', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { createField } = createDomRealm();

    const { el, onChangeCalls } = createField({
        tagName: 'INPUT',
        type: 'email',
        initialValue: 'old@example.com'
    });

    await runWithMockTimers(t, humanType(el, 'ada@analytical.org', { clearFirst: true }));

    assert.equal(el.value, 'ada@analytical.org');
    assert.equal(onChangeCalls.at(-1).value, 'ada@analytical.org');
});

test('humanType and humanFillField work on TEXTAREA without Illegal invocation', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { createField } = createDomRealm();

    const { el, onChangeCalls } = createField({
        tagName: 'TEXTAREA',
        type: 'textarea',
        initialValue: ''
    });

    const success = await runWithMockTimers(
        t,
        humanFillField(el, 'Built compiler.', { useTyping: true })
    );

    assert.equal(success, true);
    assert.equal(el.value, 'Built compiler.');
    assert.equal(onChangeCalls.at(-1).value, 'Built compiler.');
});

test('humanFillField handles SELECT, checkbox, radio, file, and invalid inputs cleanly', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { createField } = createDomRealm();

    const selectField = createField({
        tagName: 'SELECT',
        type: 'select-one',
        options: [
            { value: '', text: '-- Select --' },
            { value: 'US', text: 'United States' }
        ]
    });

    assert.equal(
        await runWithMockTimers(t, humanFillField(selectField.el, 'United States of America')),
        true
    );
    assert.equal(selectField.el.value, 'US');
    assert.equal(selectField.el.options[1].selected, true);
    assert.equal(selectField.onChangeCalls.at(-1).value, 'US');

    assert.equal(
        await runWithMockTimers(t, humanFillField(selectField.el, 'Atlantis')),
        false
    );

    const checkboxField = createField({
        tagName: 'INPUT',
        type: 'checkbox',
        initialChecked: false
    });
    assert.equal(
        await runWithMockTimers(t, humanFillField(checkboxField.el, 'yes')),
        true
    );
    assert.equal(checkboxField.el.checked, true);
    assert.equal(checkboxField.onChangeCalls.at(-1).value, true);

    const fileField = createField({ tagName: 'INPUT', type: 'file' });
    assert.equal(
        await runWithMockTimers(t, humanFillField(fileField.el, 'resume.pdf')),
        false
    );
    assert.equal(await humanFillField(null, 'value'), false);
    assert.equal(await humanFillField(checkboxField.el, null), false);
});

test('quickFillField syncs React _valueTracker across input, textarea, select, and checkbox', () => {
    const { createField } = createDomRealm();

    const textInput = createField({ tagName: 'INPUT', type: 'text', initialValue: 'Ada' });
    assert.equal(quickFillField(textInput.el, 'Ada'), true);
    assert.equal(textInput.el.value, 'Ada');
    assert.equal(textInput.onChangeCalls.length, 1);

    const textarea = createField({ tagName: 'TEXTAREA', type: 'textarea', initialValue: '' });
    assert.equal(quickFillField(textarea.el, 'Cover letter text'), true);
    assert.equal(textarea.el.value, 'Cover letter text');
    assert.equal(textarea.onChangeCalls.length, 1);

    const select = createField({
        tagName: 'SELECT',
        type: 'select-one',
        options: [
            { value: '', text: '' },
            { value: 'CA', text: 'Canada' }
        ]
    });
    assert.equal(quickFillField(select.el, 'Canada'), true);
    assert.equal(select.el.value, 'CA');
    assert.equal(select.onChangeCalls.length, 1);
    assert.equal(quickFillField(select.el, 'Unknown'), false);

    const checkbox = createField({ tagName: 'INPUT', type: 'checkbox', initialChecked: false });
    assert.equal(quickFillField(checkbox.el, true), true);
    assert.equal(checkbox.el.checked, true);
    assert.equal(checkbox.onChangeCalls.length, 1);

    assert.equal(quickFillField(null, 'x'), false);
});

test('humanMouseMove, humanClick, humanFocus, and humanFillMultipleFields work without global window/document', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { doc, docEvents, createField } = createDomRealm();
    let scrolled = false;

    const btn = createField({
        tagName: 'INPUT',
        type: 'text',
        rect: { left: 20, top: -10, width: 120, height: 32, bottom: 22 }
    });
    btn.el.scrollIntoView = () => {
        scrolled = true;
    };

    await runWithMockTimers(t, humanMouseMove(0, 0, 100, 100, doc));
    assert.ok(docEvents.length >= 16);
    assert.equal(docEvents[0].type, 'mousemove');

    await runWithMockTimers(t, humanClick(btn.el));
    const clickTypes = btn.dispatchedEvents.map((e) => e.type);
    assert.deepEqual(clickTypes, ['mouseover', 'mouseenter', 'mousedown', 'mouseup', 'click']);

    await runWithMockTimers(t, humanFocus(btn.el));
    assert.equal(doc.activeElement, btn.el);

    const filledCount = await runWithMockTimers(
        t,
        humanFillMultipleFields([{ field: btn.el, value: 'Grace' }], { useTyping: false })
    );
    assert.equal(filledCount, 1);
    assert.equal(scrolled, true);
    assert.equal(btn.el.value, 'Grace');
    assert.equal(await humanFillMultipleFields(null), 0);
});
