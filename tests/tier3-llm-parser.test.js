import test from 'node:test';
import assert from 'node:assert/strict';

import {
    parseWithLLM,
    estimateCost,
    hasApiKey,
    getConfiguredProvider
} from '../extension/lib/resume-parser/tier3-llm-parser.js';

function withMockedGlobals(mocks, fn) {
    const originals = new Map();
    for (const [key, value] of Object.entries(mocks)) {
        originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        if (value === undefined) {
            delete globalThis[key];
        } else {
            Object.defineProperty(globalThis, key, {
                value,
                configurable: true,
                writable: true
            });
        }
    }
    const restore = () => {
        for (const [key, desc] of originals.entries()) {
            if (desc) {
                Object.defineProperty(globalThis, key, desc);
            } else {
                delete globalThis[key];
            }
        }
    };
    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            return result.finally(restore);
        }
        restore();
        return result;
    } catch (err) {
        restore();
        throw err;
    }
}

test('parseWithLLM validates options, apiKey, resumeText, and prototype-safe provider/quality', async () => {
    await assert.rejects(() => parseWithLLM('Ada Lovelace', null), /API key is required/);
    await assert.rejects(() => parseWithLLM('Ada Lovelace', { apiKey: '   ' }), /API key is required/);
    await assert.rejects(() => parseWithLLM('', { apiKey: 'sk-test' }), /Resume text must be a non-empty string/);
    await assert.rejects(() => parseWithLLM(null, { apiKey: 'sk-test' }), /Resume text must be a non-empty string/);
    await assert.rejects(() => parseWithLLM('Ada Lovelace', { provider: 'toString', apiKey: 'sk-test' }), /Unknown provider/);
    await assert.rejects(() => parseWithLLM('Ada Lovelace', { provider: 'constructor', apiKey: 'sk-test' }), /Unknown provider/);

    let capturedBody = null;
    await withMockedGlobals({
        chrome: undefined,
        fetch: async (_url, init) => {
            capturedBody = JSON.parse(init.body);
            return {
                ok: true,
                json: async () => ({
                    choices: [{ message: { content: '{"firstName":"Ada"}' } }],
                    usage: { total_tokens: 42 }
                })
            };
        }
    }, async () => {
        const res = await parseWithLLM('Ada Lovelace resume', {
            provider: 'openrouter',
            apiKey: '  sk-or-test  ',
            quality: 'constructor'
        });
        assert.equal(res.success, true);
        assert.equal(res.model, 'deepseek/deepseek-chat');
        assert.equal(res.tokensUsed, 42);
        assert.equal(capturedBody.model, 'deepseek/deepseek-chat');
    });
});

test('parseWithLLM handles OpenRouter without chrome global and URL-encodes Gemini params', async () => {
    let seenUrl = '';
    let seenHeaders = null;

    await withMockedGlobals({
        chrome: undefined,
        fetch: async (url, init) => {
            seenUrl = url;
            seenHeaders = init.headers;
            return {
                ok: true,
                json: async () => ({
                    choices: [{ message: { content: '{"firstName":"Grace","lastName":"Hopper"}' } }]
                })
            };
        }
    }, async () => {
        const res = await parseWithLLM('Grace Hopper', {
            provider: 'openrouter',
            apiKey: '  sk-or-123  ',
            quality: 'balanced'
        });
        assert.equal(res.success, true);
        assert.equal(res.data.firstName, 'Grace');
        assert.equal(seenHeaders.Authorization, 'Bearer sk-or-123');
        assert.equal('HTTP-Referer' in seenHeaders, false);
    });

    await withMockedGlobals({
        fetch: async (url) => {
            seenUrl = url;
            return {
                ok: true,
                json: async () => ({
                    candidates: [{ content: { parts: [{ text: '{"firstName":"Alan"}' }] } }]
                })
            };
        }
    }, async () => {
        const res = await parseWithLLM('Alan Turing', {
            provider: 'gemini',
            apiKey: 'key+with&special=chars',
            quality: 'best'
        });
        assert.equal(res.success, true);
        assert.equal(res.data.firstName, 'Alan');
        assert.equal(res.model, 'gemini-1.5-pro-latest');
        assert.ok(seenUrl.includes('key=key%2Bwith%26special%3Dchars'));
    });
});

test('parseWithLLM parses fenced JSON with prose and rejects malformed or non-object JSON payloads', async () => {
    const cases = [
        {
            name: 'prose around fenced JSON',
            payload: {
                choices: [{
                    message: {
                        content: 'Here is the extracted data:\n```JSON\n{"firstName":"Ada","email":"ada@lovelace.dev"}\n```\nHope this helps!'
                    }
                }]
            },
            expectSuccess: true,
            check: (res) => {
                assert.equal(res.data.firstName, 'Ada');
                assert.equal(res.data.email, 'ada@lovelace.dev');
                assert.equal(res.scores.firstName.confidence, 'high');
            }
        },
        {
            name: 'missing choices array',
            payload: {},
            expectSuccess: false,
            errorMatch: /Failed to parse LLM response as JSON/
        },
        {
            name: 'null content',
            payload: { choices: [{ message: { content: null } }] },
            expectSuccess: false,
            errorMatch: /Failed to parse LLM response as JSON/
        },
        {
            name: 'JSON array instead of object',
            payload: { choices: [{ message: { content: '["a", "b"]' } }] },
            expectSuccess: false,
            errorMatch: /must be an object/
        },
        {
            name: 'JSON primitive instead of object',
            payload: { choices: [{ message: { content: '"hello"' } }] },
            expectSuccess: false,
            errorMatch: /must be an object/
        }
    ];

    for (const tc of cases) {
        await withMockedGlobals({
            fetch: async () => ({ ok: true, json: async () => tc.payload })
        }, async () => {
            const res = await parseWithLLM('Sample resume', {
                provider: 'openai',
                apiKey: 'sk-test'
            });
            assert.equal(res.success, tc.expectSuccess, tc.name);
            if (tc.expectSuccess) {
                tc.check(res);
            } else {
                assert.match(res.error, tc.errorMatch, tc.name);
            }
        });
    }
});

test('parseWithLLM sanitizes URLs strictly by protocol/hostname and guards non-string fields', async () => {
    const llmPayload = {
        firstName: 'Ada',
        phone: 15552345678,
        zipCode: '23456',
        linkedinUrl: 'javascript:alert(1)//linkedin.com/in/ada',
        githubUrl: 'https://evil.com/?redirect=github.com/adalovelace',
        portfolioWebsite: 'https://contest.com',
        extraNull: '  NULL  ',
        extraNA: 'N/A',
        extraUndef: 'undefined'
    };

    await withMockedGlobals({
        fetch: async () => ({
            ok: true,
            json: async () => ({
                choices: [{ message: { content: JSON.stringify(llmPayload) } }]
            })
        })
    }, async () => {
        const res = await parseWithLLM('Ada resume', { provider: 'openai', apiKey: 'sk-test' });
        assert.equal(res.success, true);
        // Phone number digits were coerced safely; ZIP derived from phone is filtered out
        assert.equal(res.data.zipCode, null);
        // Malicious / spoofed URLs must be rejected
        assert.equal(res.data.linkedinUrl, null);
        assert.equal(res.data.githubUrl, null);
        // Domain containing 'test.com' as a substring ('contest.com') must NOT be false-positived
        assert.equal(res.data.portfolioWebsite, 'https://contest.com');
        // Null-like strings normalized to null and omitted from scores
        assert.equal(res.data.extraNull, null);
        assert.equal(res.data.extraNA, null);
        assert.equal(res.data.extraUndef, null);
        assert.equal(res.scores.linkedinUrl, undefined);
        assert.equal(res.scores.githubUrl, undefined);
        assert.equal(res.scores.portfolioWebsite.score, 0.90);
    });

    const validAndEdgeUrls = {
        linkedinUrl: 'HTTPS://www.linkedin.com/in/ada-lovelace/',
        githubUrl: 'https://github.com/adalovelace',
        portfolioWebsite: 'https://sub.example.com',
        zipCode: ' 94107 '
    };

    await withMockedGlobals({
        fetch: async () => ({
            ok: true,
            json: async () => ({
                choices: [{ message: { content: JSON.stringify(validAndEdgeUrls) } }]
            })
        })
    }, async () => {
        const res = await parseWithLLM('Ada resume', { provider: 'openai', apiKey: 'sk-test' });
        assert.equal(res.data.linkedinUrl, 'HTTPS://www.linkedin.com/in/ada-lovelace/');
        assert.equal(res.data.githubUrl, 'https://github.com/adalovelace');
        // Subdomain of example.com is still a fake placeholder domain
        assert.equal(res.data.portfolioWebsite, null);
        assert.equal(res.data.zipCode, '94107');
    });

    const badShapeUrls = {
        linkedinUrl: ['https://linkedin.com/in/ada'],
        githubUrl: 'https://github.com/',
        portfolioWebsite: 'https://localhost'
    };

    await withMockedGlobals({
        fetch: async () => ({
            ok: true,
            json: async () => ({
                choices: [{ message: { content: JSON.stringify(badShapeUrls) } }]
            })
        })
    }, async () => {
        const res = await parseWithLLM('Ada resume', { provider: 'openai', apiKey: 'sk-test' });
        assert.equal(res.data.linkedinUrl, null);
        assert.equal(res.data.githubUrl, null);
        assert.equal(res.data.portfolioWebsite, null);
    });
});

test('estimateCost supports gemini pricing and guards invalid lengths/prototype keys', () => {
    const geminiCheap = estimateCost(4000, 'gemini', 'cheap');
    assert.equal(geminiCheap.estimatedTokens, 1500);
    assert.equal(geminiCheap.costCurrency, 'USD');
    // (1000 * 0.075 + 500 * 0.30) / 1e6 = 0.000225
    assert.equal(geminiCheap.estimatedCost, '0.000225');

    const geminiBest = estimateCost(4000, 'gemini', 'best');
    // (1000 * 1.25 + 500 * 5.00) / 1e6 = 0.003750
    assert.equal(geminiBest.estimatedCost, '0.003750');

    const negative = estimateCost(-100, 'openrouter', 'cheap');
    assert.equal(negative.estimatedTokens, 500);

    const invalidNum = estimateCost(NaN, 'toString', 'constructor');
    assert.equal(invalidNum.estimatedTokens, 500);
    // Falls back to openrouter.cheap: (0 + 500 * 0.28) / 1e6 = 0.000140
    assert.equal(invalidNum.estimatedCost, '0.000140');
});

test('hasApiKey and getConfiguredProvider ignore whitespace keys and prototype names', async () => {
    await withMockedGlobals({
        chrome: {
            storage: {
                sync: {
                    get: async () => ({
                        apiKeys: { openrouter: '   ', openai: '', gemini: '  gem-key  ' },
                        settings: { preferredProvider: 'toString' }
                    })
                }
            }
        }
    }, async () => {
        assert.equal(await hasApiKey(), true);
        const provider = await getConfiguredProvider();
        assert.deepEqual(provider, { provider: 'gemini', apiKey: 'gem-key' });
    });

    await withMockedGlobals({
        chrome: {
            storage: {
                sync: {
                    get: async () => ({
                        apiKeys: { openrouter: '   ', openai: null, gemini: '' },
                        settings: { preferredProvider: 'openai' }
                    })
                }
            }
        }
    }, async () => {
        assert.equal(await hasApiKey(), false);
        assert.equal(await getConfiguredProvider(), null);
    });
});
