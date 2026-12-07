import test from 'node:test';
import assert from 'node:assert/strict';

import {
    THRESHOLDS,
    scoreField,
    scoreAll,
    getOverallConfidence,
    getFieldsForReview,
    getHighConfidenceFields,
    generateSummary
} from '../extension/lib/resume-parser/confidence-scorer.js';

test('email validator avoids substring false positives on real names and checks domain/TLD accurately', () => {
    const validEmails = [
        'contest@gmail.com',
        'attest@acme.io',
        'seymour@outlook.com',
        'sampley@icloud.com',
        'freemail@gmail.com',
        'ada+jobs@gmail.com'
    ];

    for (const email of validEmails) {
        const res = scoreField('email', email);
        assert.equal(res.valid, true, `${email} should be valid`);
        assert.ok(res.score >= 0.80, `${email} should score >= 0.80, got ${res.score}`);
    }

    // Domain/TLD check: substring 'edu'/'org'/'gmail.com' in wrong place must not get provider boost
    assert.equal(scoreField('email', 'eduardo@random.biz').score, 0.80);
    assert.equal(scoreField('email', 'george@random.biz').score, 0.80);
    assert.equal(scoreField('email', 'attacker@evil-gmail.com.biz').score, 0.80);
    assert.equal(scoreField('email', 'ada@mit.edu').score, 0.95);
    assert.equal(scoreField('email', 'ada@linux.org').score, 0.95);

    // Placeholder/fake emails remain invalid
    const fakeEmails = [
        'ada@example.com',
        'test.user@gmail.com',
        'your.name@company.com',
        'email@company.com',
        'user@test.org'
    ];
    for (const email of fakeEmails) {
        const res = scoreField('email', email);
        assert.equal(res.valid, false, `${email} should be invalid`);
        assert.equal(res.score, 0.15);
    }
});

test('URL validators validate parsed hostnames instead of substring matching', () => {
    // Portfolio URLs mentioning excluded names in query/domain prefix should pass
    const refPortfolio = scoreField('portfolioWebsite', 'https://adalovelace.dev/?ref=linkedin.com');
    assert.equal(refPortfolio.valid, true);
    assert.equal(refPortfolio.score, 0.75);

    const blogPortfolio = scoreField('portfolioWebsite', 'https://my-github-notes.dev');
    assert.equal(blogPortfolio.valid, true);
    assert.equal(blogPortfolio.score, 0.75);

    // Actual excluded hosts must fail portfolio validation
    assert.equal(scoreField('portfolioWebsite', 'https://www.linkedin.com/in/ada').valid, false);
    assert.equal(scoreField('portfolioWebsite', 'https://github.com/ada').valid, false);

    // Spoofed hosts must fail LinkedIn / GitHub validation
    assert.equal(scoreField('linkedinUrl', 'https://evil.com/?next=linkedin.com/in/adalovelace').valid, false);
    assert.equal(scoreField('githubUrl', 'https://evil.com/github.com/ada').valid, false);
    assert.equal(scoreField('githubUrl', 'https://github.com/explore').valid, false);

    // Legitimate LinkedIn / GitHub URLs pass with high confidence
    assert.equal(scoreField('linkedinUrl', 'https://www.linkedin.com/in/ada-lovelace').score, 0.95);
    assert.equal(scoreField('githubUrl', 'https://github.com/adalovelace').score, 0.95);
});

test('skills and scoreField handle arrays, delimited strings, and non-string values safely', () => {
    // Array skills (e.g. from LLM or normalized profile) must not throw
    const arraySkills = scoreField('skills', ['Python', 'TypeScript', 'Docker'], {
        fullText: 'Skills: Python, TypeScript, Docker'
    });
    assert.equal(arraySkills.valid, true);
    assert.equal(arraySkills.score, 0.85);
    assert.equal(arraySkills.confidence, 'high');

    // Trailing delimiters / empty entries must not inflate skill count
    const oneSkillTrailing = scoreField('skills', 'Python, ');
    assert.equal(oneSkillTrailing.valid, true);
    assert.equal(oneSkillTrailing.score, 0.60);

    const emptyDelimiters = scoreField('skills', ' , ; | ');
    assert.equal(emptyDelimiters.valid, false);

    // Non-string values for string-validated fields must not crash
    assert.doesNotThrow(() => scoreField('email', 12345, { fullText: '12345 12345' }));
    assert.equal(scoreField('email', 12345, { fullText: '12345 12345' }).valid, false);
    assert.equal(scoreField('firstName', ['Ada'], { fullText: 'Ada Ada' }).valid, false);

    // Repeated valid values boost score; invalid values are not boosted
    const boosted = scoreField('currentCity', 'San Francisco', {
        fullText: 'San Francisco, CA\nWorked in San Francisco'
    });
    assert.equal(boosted.score, 0.80);

    const unboostedInvalid = scoreField('email', 'ada@example.com', {
        fullText: 'ada@example.com\nada@example.com'
    });
    assert.equal(unboostedInvalid.valid, false);
    assert.equal(unboostedInvalid.score, 0.15);
});

test('gpa, person names, and city validators handle common real-world formats', () => {
    assert.equal(scoreField('gpa', '4/4.0').valid, true);
    assert.equal(scoreField('gpa', '3.85/4').score, 0.90);
    assert.equal(scoreField('gpa', '9.2/10.0').valid, true);
    assert.equal(scoreField('gpa', '9.2/10.0').score, 0.75);
    assert.equal(scoreField('gpa', 3.9).score, 0.90);
    assert.equal(scoreField('gpa', '4.5/4.0').valid, false);
    assert.equal(scoreField('gpa', '3').valid, false);

    for (const first of ['Mary-Jane', 'McDonald', "O'Connor", "D'Angelo"]) {
        const res = scoreField('firstName', first);
        assert.equal(res.valid, true, `${first} should be valid`);
        assert.ok(res.score >= 0.80, `${first} should score >= 0.80, got ${res.score}`);
    }

    for (const last of ["O'Connor", 'McDonald', 'DeVito', 'Van Der Berg']) {
        const res = scoreField('lastName', last);
        assert.equal(res.valid, true, `${last} should be valid`);
        assert.ok(res.score >= 0.80, `${last} should score >= 0.80, got ${res.score}`);
    }

    // All-caps name should remain lower-confidence than proper case
    assert.equal(scoreField('firstName', 'JOHN').score, 0.50);

    for (const city of ['St. Louis', 'Winston-Salem', "Coeur d'Alene", 'Salt Lake City']) {
        const res = scoreField('currentCity', city);
        assert.equal(res.valid, true, `${city} should be valid`);
        assert.equal(res.score, 0.75, `${city} should score 0.75`);
    }
});

test('scoreAll, getOverallConfidence, and generateSummary guard null/empty inputs cleanly', () => {
    assert.deepEqual(scoreAll(null, 'text'), {});
    assert.deepEqual(getOverallConfidence(null), {
        overall: 0,
        fieldsFound: 0,
        highConfidence: 0,
        needsReview: 0,
        confidence: 'none'
    });
    assert.deepEqual(getFieldsForReview(null, null), []);
    assert.deepEqual(getHighConfidenceFields(null, null), []);

    // Empty optional field should not be marked needsReview
    assert.deepEqual(scoreField('middleName', ''), {
        score: 0,
        valid: false,
        confidence: 'none',
        needsReview: false
    });

    const data = {
        firstName: 'Ada',
        lastName: "O'Connor",
        email: 'ada.oconnor@gmail.com',
        phone: '(415) 555-0142',
        portfolioWebsite: 'https://adalovelace.dev/?ref=linkedin.com',
        skills: ['Python', 'Rust', 'SQL'],
        certifications: ['AWS Solutions Architect'],
        middleName: ''
    };
    const scores = scoreAll(data, 'Ada O\'Connor ada.oconnor@gmail.com');
    const summary = generateSummary(data, scores);

    assert.deepEqual(summary.missingCriticalFields, []);
    assert.ok(summary.fieldsFound >= 6);
    assert.ok(summary.overall >= THRESHOLDS.MEDIUM);
    assert.ok(summary.fieldsForReview.some(f => f.field === 'portfolioWebsite'));
    assert.equal(summary.fieldsForReview.some(f => f.field === 'middleName'), false);
});
