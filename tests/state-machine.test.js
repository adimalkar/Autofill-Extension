import test from 'node:test';
import assert from 'node:assert/strict';

import { STATES, StateMachine, getStateMachine, withState } from '../extension/lib/state-machine.js';

function installMockChromeStorage(initialData = {}) {
    const store = { ...initialData };
    const originalChrome = globalThis.chrome;

    globalThis.chrome = {
        storage: {
            session: {
                async get(key) {
                    return { [key]: store[key] };
                },
                async set(items) {
                    Object.assign(store, items);
                }
            }
        }
    };

    return {
        store,
        restore() {
            globalThis.chrome = originalChrome;
        }
    };
}

test('StateMachine transitions, isolates getState() snapshots, and resets context on new IDLE -> DETECTING session', async () => {
    const mockChrome = installMockChromeStorage();
    try {
        const sm = new StateMachine();
        await sm.initialize();

        assert.equal(sm.getStatus(), STATES.IDLE);
        assert.equal(await sm.transition(STATES.COMPLETE), false);

        assert.equal(await sm.transition(STATES.DETECTING, { siteType: 'workday', currentPage: 1 }), true);
        assert.equal(await sm.transition(STATES.FILLING), true);

        await sm.recordFilledField('first_name', 'firstName', 'Ada');
        await sm.recordFilledField('has_auth', 'workAuthorization', true);
        await sm.recordFilledField('grad_year', 'graduationDate', 2025);

        // Mutating snapshot returned by getState() must not mutate internal state
        const snapshot = sm.getState();
        snapshot.filledFields.push({ fieldId: 'injected' });
        assert.equal(sm.getState().filledFields.length, 3);
        assert.equal(sm.getState().filledFields[1].value, 'true');
        assert.equal(sm.getState().filledFields[2].value, '2025');

        assert.equal(await sm.transition(STATES.VALIDATING), true);
        assert.equal(await sm.transition(STATES.COMPLETE), true);
        assert.equal(sm.getSummary().duration, null);

        // Starting a fresh session from IDLE must clear previous session fields/errors
        assert.equal(await sm.transition(STATES.IDLE), true);
        assert.equal(await sm.transition(STATES.DETECTING, { siteType: 'greenhouse' }), true);

        const nextState = sm.getState();
        assert.equal(nextState.siteType, 'greenhouse');
        assert.deepEqual(nextState.filledFields, []);
        assert.deepEqual(nextState.errors, []);
        assert.equal(nextState.currentPage, 0);
        assert.ok(typeof nextState.startTime === 'number');
    } finally {
        mockChrome.restore();
    }
});

test('StateMachine preserves filledFields across multi-step WAITING_NEXT -> DETECTING transitions', async () => {
    const mockChrome = installMockChromeStorage();
    try {
        const sm = new StateMachine();
        await sm.initialize();

        await sm.transition(STATES.DETECTING, { currentPage: 1, totalPages: 3 });
        await sm.transition(STATES.FILLING);
        await sm.recordFilledField('email', 'email', 'ada@analytical.org');
        await sm.transition(STATES.VALIDATING);
        await sm.transition(STATES.WAITING_NEXT);
        await sm.transition(STATES.DETECTING, { currentPage: 2 });

        const state = sm.getState();
        assert.equal(state.currentPage, 2);
        assert.equal(state.totalPages, 3);
        assert.equal(state.filledFields.length, 1);
        assert.equal(state.filledFields[0].fieldId, 'email');
    } finally {
        mockChrome.restore();
    }
});

test('StateMachine initialize() normalizes partial stored context and rejects expired/invalid stored states', async () => {
    const partialMock = installMockChromeStorage({
        autofill_state: {
            status: STATES.FILLING,
            lastUpdate: Date.now() - 1000
            // missing filledFields, pendingFields, errors arrays
        }
    });

    try {
        const sm = new StateMachine();
        await sm.initialize();
        assert.equal(sm.getStatus(), STATES.FILLING);
        await sm.recordFilledField('phone', 'phone', '4155550142');
        assert.equal(sm.getSummary().fieldsFilledCount, 1);
    } finally {
        partialMock.restore();
    }

    const expiredMock = installMockChromeStorage({
        autofill_state: {
            status: STATES.FILLING,
            lastUpdate: Date.now() - 10 * 60 * 1000
        }
    });
    try {
        const sm = new StateMachine();
        await sm.initialize();
        assert.equal(sm.getStatus(), STATES.IDLE);
        assert.equal(sm.isStateValid({ status: 'bogus', lastUpdate: Date.now() }), false);
        assert.equal(sm.isStateValid({ status: STATES.FILLING, lastUpdate: Number.NaN }), false);
    } finally {
        expiredMock.restore();
    }
});

test('StateMachine works cleanly without chrome.storage and caps stored errors at 10', async () => {
    const originalChrome = globalThis.chrome;
    globalThis.chrome = undefined;

    try {
        const sm = new StateMachine();
        await sm.initialize();
        assert.equal(sm.getStatus(), STATES.IDLE);

        await sm.updateContext({ pendingFields: [{ fieldId: 'city' }, 'state'] });
        await sm.recordFilledField('city', 'currentCity', 'San Francisco');
        assert.deepEqual(sm.getState().pendingFields, ['state']);

        for (let i = 0; i < 15; i++) {
            await sm.recordError(`err-${i}`);
        }
        assert.equal(sm.getState().errors.length, 10);
        assert.equal(sm.getState().errors[0].message, 'err-5');
        assert.equal(sm.getState().errors[9].message, 'err-14');

        const events = [];
        const unsubscribe = sm.subscribe((oldS, newS) => events.push([oldS, newS]));
        await sm.reset();
        unsubscribe();
        assert.deepEqual(events, [[null, STATES.IDLE]]);
    } finally {
        globalThis.chrome = originalChrome;
    }
});

test('withState transitions to target state and records errors cleanly on action failure', async () => {
    const mockChrome = installMockChromeStorage();
    try {
        const sm = getStateMachine();
        await sm.reset();

        await assert.rejects(
            withState(STATES.DETECTING, async () => {
                throw new Error('DOM scan failed');
            }),
            /DOM scan failed/
        );

        assert.equal(sm.getStatus(), STATES.ERROR);
        assert.equal(sm.getState().errors.at(-1).message, 'DOM scan failed');

        await sm.reset();
    } finally {
        mockChrome.restore();
    }
});
