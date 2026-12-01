import test from 'node:test';
import assert from 'node:assert/strict';

import { extractAll } from '../extension/lib/resume-parser/tier1-regex.js';
import { scoreAll, generateSummary } from '../extension/lib/resume-parser/confidence-scorer.js';
import {
    parseResume,
    mergeExtractions,
    convertToProfile,
    parseEducationSection,
    parseExperienceSection,
    parseProjectsSection,
    getFieldsForReview,
    applyCorrections,
    exportAsJson
} from '../extension/lib/resume-parser/parser-core.js';

test('parseExperienceSection preserves multiple jobs, uses schema keys, and avoids bullet/date pollution', () => {
    const experienceText = [
        'Senior Software Engineer | Jan 2022 - Present',
        'Acme Cloud Corp',
        '• Led migration of microservices alongside Principal Engineer',
        '• Reduced API p99 latency by 40%',
        'Software Developer',
        'Beta Systems',
        'May 2019 - Dec 2021',
        '- Built TypeScript billing pipelines',
        'Software Engineering Intern',
        'Gamma Labs',
        'Jun 2018 - Aug 2018',
        '- Automated CI test suites'
    ].join('\n');

    const entries = parseExperienceSection(experienceText, {
        dateRanges: [{ start: 'Sep 2015', end: 'May 2019' }]
    });

    assert.equal(entries.length, 3);

    assert.equal(entries[0].jobTitle, 'Senior Software Engineer');
    assert.equal(entries[0].employer, 'Acme Cloud Corp');
    assert.equal(entries[0].startDate, 'Jan 2022');
    assert.equal(entries[0].endDate, 'Present');
    assert.match(entries[0].jobDescription, /Principal Engineer/);
    assert.equal('currentJobTitle' in entries[0], false);
    assert.equal('currentEmployer' in entries[0], false);

    assert.equal(entries[1].jobTitle, 'Software Developer');
    assert.equal(entries[1].employer, 'Beta Systems');
    assert.equal(entries[1].startDate, 'May 2019');
    assert.equal(entries[1].endDate, 'Dec 2021');
    assert.doesNotMatch(entries[1].jobDescription, /May 2019/);

    assert.equal(entries[2].jobTitle, 'Software Engineering Intern');
    assert.equal(entries[2].employer, 'Gamma Labs');
    assert.equal(entries[2].startDate, 'Jun 2018');
    assert.equal(entries[2].endDate, 'Aug 2018');
});

test('parseEducationSection isolates education dates from global dateRanges', () => {
    const educationText = [
        'Massachusetts Institute of Technology',
        'Bachelor of Science in Computer Science',
        'Sep 2016 - May 2020'
    ].join('\n');

    const entry = parseEducationSection(educationText, {
        gpa: '3.9/4.0',
        dateRanges: [
            { start: 'Jan 2022', end: 'Present' },
            { start: 'Sep 2016', end: 'May 2020' }
        ]
    });

    assert.equal(entry.schoolName, 'Massachusetts Institute of Technology');
    assert.equal(entry.major, 'Computer Science');
    assert.equal(entry.startDate, 'Sep 2016');
    assert.equal(entry.graduationDate, 'May 2020');
    assert.equal(entry.gpa, '3.9/4.0');
});

test('convertToProfile falls back to skillsDetailed.technical and deduplicates overlapping section entries', () => {
    const resumeText = [
        'ADA LOVELACE',
        'ada@analytical.org | (415) 555-0142',
        'San Francisco, CA 94105',
        '',
        'EDUCATION',
        'Stanford University',
        'Master of Science in Computer Science',
        'Sep 2019 - Jun 2021',
        '',
        'EXPERIENCE',
        'Senior Software Engineer',
        'Analytical Corp',
        'Jul 2021 - Present',
        '- Designed distributed schedulers',
        'Software Engineer',
        'Babbage Labs',
        'Jun 2018 - Aug 2019',
        '- Built web applications',
        '',
        'PROJECTS',
        'Engine Optimizer',
        '- Compiler pass in Rust https://github.com/ada/optimizer'
    ].join('\n');

    const tier1Data = extractAll(resumeText);
    const mergedData = mergeExtractions(tier1Data, {
        skills: '',
        skillsDetailed: {
            technical: ['Python', 'Rust'],
            frameworks: ['React'],
            tools: ['Docker'],
            databases: ['PostgreSQL']
        },
        schoolName: 'Stanford University',
        degreeType: 'Master of Science',
        major: 'Computer Science',
        currentJobTitle: 'Senior Software Engineer',
        currentEmployer: 'Analytical Corp',
        jobStartDate: 'Jul 2021',
        jobEndDate: 'Present'
    });

    const profile = convertToProfile({ data: mergedData });

    // Tier 1 found 'Rust' in projects; blank Tier 3 skills must not clobber it
    assert.deepEqual(profile.skills.technical, ['Rust']);
    assert.deepEqual(profile.skills.frameworks, ['React']);

    // Dead-code fallback fix: empty/missing data.skills falls back to skillsDetailed.technical
    const fallbackProfile = convertToProfile({
        data: {
            skills: '',
            skillsDetailed: {
                technical: ['Python', 'Rust'],
                frameworks: ['React']
            }
        }
    });
    assert.deepEqual(fallbackProfile.skills.technical, ['Python', 'Rust']);

    // Education should not be duplicated when top-level and section represent Stanford University
    assert.equal(profile.education.length, 1);
    assert.equal(profile.education[0].schoolName, 'Stanford University');

    // Work experience should preserve both jobs without duplicating Senior Software Engineer
    assert.equal(profile.workExperience.length, 2);
    assert.equal(profile.workExperience[0].jobTitle, 'Senior Software Engineer');
    assert.equal(profile.workExperience[0].employer, 'Analytical Corp');
    assert.equal(profile.workExperience[1].jobTitle, 'Software Engineer');
    assert.equal(profile.workExperience[1].employer, 'Babbage Labs');

    // Projects parsed cleanly
    assert.equal(profile.projects.length, 1);
    assert.equal(profile.projects[0].url, 'https://github.com/ada/optimizer');

    // Guard null input
    assert.equal(convertToProfile(null), null);
    assert.equal(exportAsJson(null), null);
});

test('mergeExtractions ignores blank strings, null, undefined, and empty arrays', () => {
    const base = {
        firstName: 'Ada',
        email: 'ada@analytical.org',
        certifications: ['AWS Solutions Architect']
    };
    const update = {
        firstName: '   ',
        lastName: 'Lovelace',
        email: null,
        phone: undefined,
        certifications: []
    };

    assert.deepEqual(mergeExtractions(base, update), {
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@analytical.org',
        certifications: ['AWS Solutions Architect']
    });
    assert.deepEqual(mergeExtractions(base, null), base);
});

test('applyCorrections recalculates field scores and summary and guards invalid corrections', () => {
    const rawText = 'Ada Lovelace\nada@example.com\n';
    const initialData = {
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
        phone: ''
    };
    const scores = scoreAll(initialData, rawText);
    const parsed = {
        success: true,
        data: initialData,
        scores,
        summary: generateSummary(initialData, scores),
        rawText
    };

    // Before correction, example.com email is flagged invalid / needsReview
    assert.ok(getFieldsForReview(parsed).some(item => item.field === 'email'));
    assert.ok(parsed.summary.missingCriticalFields.includes('email'));
    assert.ok(parsed.summary.missingCriticalFields.includes('phone'));

    const corrected = applyCorrections(parsed, {
        email: 'ada.lovelace@gmail.com',
        phone: '(415) 555-0142'
    });

    assert.equal(corrected.corrected, true);
    assert.equal(corrected.scores.email.valid, true);
    assert.equal(corrected.scores.email.confidence, 'high');
    assert.equal(corrected.scores.phone.valid, true);
    assert.equal(getFieldsForReview(corrected).some(item => item.field === 'email'), false);
    assert.deepEqual(corrected.summary.missingCriticalFields, []);

    // Null/non-object corrections should return original object safely
    assert.equal(applyCorrections(parsed, null), parsed);
});

test('parseResume handles invalid files and parses valid TXT resumes end-to-end', async () => {
    const invalidResult = await parseResume(null);
    assert.equal(invalidResult.success, false);
    assert.match(invalidResult.errors[0], /No file provided/i);

    const resumeBody = [
        'Grace Hopper',
        'grace.hopper@gmail.com | (212) 555-0199',
        'New York, NY 10001',
        '',
        'EXPERIENCE',
        'Principal Compiler Engineer',
        'Eckert-Mauchly Computer Corp',
        'Jan 1949 - Dec 1955',
        '- Built the first compiler and COBOL tooling',
        'Skills: Python, SQL, Git, Docker'
    ].join('\n');

    const originalFileReader = globalThis.FileReader;
    globalThis.FileReader = class MockFileReader {
        readAsText(file) {
            queueMicrotask(() => {
                if (typeof this.onload === 'function') {
                    this.onload({ target: { result: file._content } });
                }
            });
        }
    };

    try {
        const mockFile = {
            name: 'grace-hopper-resume.txt',
            size: resumeBody.length,
            _content: resumeBody
        };
        const result = await parseResume(mockFile, { enableTier3: false });
        assert.equal(result.success, true);
        assert.equal(result.data.firstName, 'Grace');
        assert.equal(result.data.lastName, 'Hopper');
        assert.equal(result.data.email, 'grace.hopper@gmail.com');

        const profile = convertToProfile(result);
        assert.equal(profile.personalInfo.firstName, 'Grace');
        assert.equal(profile.workExperience.length, 1);
        assert.equal(profile.workExperience[0].jobTitle, 'Principal Compiler Engineer');
        assert.equal(profile.workExperience[0].employer, 'Eckert-Mauchly Computer Corp');
    } finally {
        globalThis.FileReader = originalFileReader;
    }
});

test('parseProjectsSection returns empty array for short/blank input', () => {
    assert.deepEqual(parseProjectsSection(''), []);
    assert.deepEqual(parseProjectsSection('Short'), []);
});
