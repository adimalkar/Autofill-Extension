/**
 * Confidence Scorer for Resume Parsing
 * 
 * Assigns confidence scores to extracted data based on:
 * - Pattern match quality
 * - Context validation
 * - Multiple confirmations
 * 
 * Scores range from 0.0 (no confidence) to 1.0 (high confidence)
 */

/**
 * Confidence thresholds
 */
export const THRESHOLDS = {
    HIGH: 0.85,      // Auto-accept, no review needed
    MEDIUM: 0.60,    // Likely correct, quick review
    LOW: 0.40,       // Needs verification
    VERY_LOW: 0.20   // Likely incorrect, manual entry preferred
};

/**
 * Check if a value is empty (null, undefined, blank string, or empty array)
 * @param {*} value
 * @returns {boolean}
 */
function isEmptyValue(value) {
    if (value === null || value === undefined) return true;
    if (typeof value === 'string') return value.trim().length === 0;
    if (Array.isArray(value)) return value.length === 0;
    return false;
}

/**
 * Parse an HTTP(S) URL string safely
 * @param {string} value
 * @param {object} options
 * @param {boolean} options.requireProtocol - Require explicit http:// or https://
 * @returns {URL|null}
 */
function parseHttpUrl(value, { requireProtocol = true } = {}) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;

    const hasProtocol = /^https?:\/\//i.test(trimmed);
    if (requireProtocol && !hasProtocol) return null;

    try {
        const parsed = new URL(hasProtocol ? trimmed : `https://${trimmed}`);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        if (!parsed.hostname || !parsed.hostname.includes('.')) return null;
        return parsed;
    } catch {
        return null;
    }
}

/**
 * Check whether a hostname matches a base domain (exact or subdomain)
 * @param {string} hostname
 * @param {string} baseHost
 * @returns {boolean}
 */
function matchesHost(hostname, baseHost) {
    const normalized = hostname.toLowerCase().replace(/^www\./, '');
    return normalized === baseHost || normalized.endsWith(`.${baseHost}`);
}

/**
 * Validate proper-cased person name (supports O'Connor, McDonald, Mary-Jane, etc.)
 * @param {string} value
 * @param {object} options
 * @param {boolean} options.allowSpaces
 * @returns {boolean}
 */
function isProperName(value, { allowSpaces = false } = {}) {
    const parts = allowSpaces ? value.split(/\s+/) : [value];
    if (parts.length === 0 || parts.length > 4) return false;

    const segmentRegex = /^(?:[A-Z]|(?:Ma?c|De|La|Le)[A-Z][a-z]+|[A-Z][a-z]+)$/;
    return parts.every((part) => {
        if (!/[a-z]/.test(part)) return false;
        const subSegments = part.split(/[-']/);
        return subSegments.every(seg => seg.length > 0 && segmentRegex.test(seg));
    });
}

/**
 * Validate city format (supports St. Louis, Winston-Salem, Coeur d'Alene, etc.)
 * @param {string} value
 * @returns {boolean}
 */
function isValidCityFormat(value) {
    const connectors = new Set(['of', 'de', 'la', 'le', 'del', 'and', 'the', 'on', 'in', 'at', 'upon']);
    const words = value.split(/\s+/);
    if (words.length === 0 || words.length > 5) return false;

    let hasCapitalizedWord = false;
    for (const word of words) {
        const subWords = word.split('-');
        for (const sub of subWords) {
            if (!sub) return false;
            const lower = sub.toLowerCase();
            if (connectors.has(lower) || /^d'[A-Z][a-z]+$/.test(sub)) {
                continue;
            }
            if (/^[A-Z][a-z'.]{1,30}$/.test(sub) || /^[A-Z]\.$/.test(sub) || /^(?:[A-Z]\.){2,}$/.test(sub)) {
                hasCapitalizedWord = true;
                continue;
            }
            return false;
        }
    }

    return hasCapitalizedWord;
}

const COMMON_EMAIL_DOMAINS = new Set([
    'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com',
    'icloud.com', 'protonmail.com', 'proton.me', 'live.com', 'me.com'
]);

const FAKE_EMAIL_TOKENS = new Set([
    'example', 'test', 'fake', 'sample', 'your', 'yourname', 'youremail', 'email', 'placeholder'
]);

const GITHUB_NON_USERNAMES = new Set([
    'about', 'features', 'pricing', 'enterprise', 'login', 'signup',
    'topics', 'explore', 'marketplace', 'orgs', 'settings'
]);

const EXCLUDED_PORTFOLIO_HOSTS = ['linkedin.com', 'github.com', 'google.com', 'facebook.com'];

/**
 * Field-specific validation rules and scoring weights
 */
const FIELD_VALIDATORS = {
    email: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };

            // Basic email format
            const basicMatch = /^[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}$/.test(trimmed);
            if (!basicMatch) return { valid: false, score: 0.1 };

            const parts = trimmed.split('@');
            const localPart = parts[0]?.toLowerCase() || '';
            const domain = parts[1]?.toLowerCase() || '';

            // Penalize placeholder/fake emails by token or domain label rather than arbitrary substrings
            const localTokens = localPart.split(/[._+-]+/).filter(Boolean);
            const domainLabels = domain.split('.').filter(Boolean);
            const isFakeDomain = domainLabels.some(label => ['example', 'test', 'fake', 'sample', 'placeholder'].includes(label));
            const isFakeLocal =
                localTokens.some(token => FAKE_EMAIL_TOKENS.has(token)) ||
                /^(?:your.?name|your.?email|test\d+|fake\d+|sample\d+|example\d+)$/.test(localPart);

            if (isFakeDomain || isFakeLocal) {
                return { valid: false, score: 0.15 };
            }

            // Check for common providers or academic/org domains
            const hasCommonProvider =
                COMMON_EMAIL_DOMAINS.has(domain) ||
                domain.endsWith('.edu') ||
                domain.endsWith('.org');

            return {
                valid: true,
                score: hasCommonProvider ? 0.95 : 0.80
            };
        },
        weight: 1.0
    },
    
    phone: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // Remove all non-numeric characters
            const digits = trimmed.replace(/\D/g, '');
            
            // US phone numbers: 10 or 11 digits
            if (digits.length === 10) {
                return { valid: true, score: 0.90 };
            }
            if (digits.length === 11 && digits.startsWith('1')) {
                return { valid: true, score: 0.90 };
            }
            
            // International: 7-15 digits
            if (digits.length >= 7 && digits.length <= 15) {
                return { valid: true, score: 0.75 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.9
    },
    
    linkedinUrl: {
        validate: (value) => {
            if (typeof value !== 'string' || !value.trim()) return { valid: false, score: 0 };

            const parsed = parseHttpUrl(value, { requireProtocol: false });
            if (!parsed || !matchesHost(parsed.hostname, 'linkedin.com')) {
                return { valid: false, score: 0.1 };
            }

            const pathname = parsed.pathname.toLowerCase();
            if (!pathname.startsWith('/in/')) {
                return { valid: false, score: 0.1 };
            }

            // Check for valid username format
            const username = parsed.pathname.slice(4).split('/')[0] || '';
            if (/^[\w-]+$/.test(username) && username.length >= 3) {
                return { valid: true, score: 0.95 };
            }

            if (username.length > 0) {
                return { valid: true, score: 0.70 };
            }

            return { valid: false, score: 0.1 };
        },
        weight: 0.8
    },
    
    githubUrl: {
        validate: (value) => {
            if (typeof value !== 'string' || !value.trim()) return { valid: false, score: 0 };

            const parsed = parseHttpUrl(value, { requireProtocol: false });
            if (!parsed || !matchesHost(parsed.hostname, 'github.com')) {
                return { valid: false, score: 0.1 };
            }

            // Check for valid username format
            const username = parsed.pathname.replace(/^\/+/, '').split('/')[0] || '';
            if (!username || GITHUB_NON_USERNAMES.has(username.toLowerCase())) {
                return { valid: false, score: 0.1 };
            }

            if (/^[\w-]+$/i.test(username)) {
                return { valid: true, score: 0.95 };
            }

            return { valid: true, score: 0.70 };
        },
        weight: 0.8
    },
    
    portfolioWebsite: {
        validate: (value) => {
            if (typeof value !== 'string' || !value.trim()) return { valid: false, score: 0 };

            const parsed = parseHttpUrl(value, { requireProtocol: true });
            if (!parsed) {
                return { valid: false, score: 0.2 };
            }

            // Exclude known non-portfolio sites by hostname
            if (EXCLUDED_PORTFOLIO_HOSTS.some(host => matchesHost(parsed.hostname, host))) {
                return { valid: false, score: 0.1 };
            }

            return { valid: true, score: 0.75 };
        },
        weight: 0.6
    },
    
    firstName: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };

            // Single capitalized word
            if (/^[A-Z][a-z]{1,20}$/.test(trimmed)) {
                return { valid: true, score: 0.85 };
            }

            // Accept names with hyphens, apostrophes, or mixed-case prefixes (e.g. O'Connor, Mary-Jane, McDonald)
            if (trimmed.length <= 30 && isProperName(trimmed)) {
                return { valid: true, score: 0.80 };
            }

            // Fallback for other formats
            if (trimmed.length >= 2 && trimmed.length <= 30) {
                return { valid: true, score: 0.50 };
            }

            return { valid: false, score: 0.2 };
        },
        weight: 0.9
    },
    
    lastName: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };

            // Single capitalized word
            if (/^[A-Z][a-z]{1,30}$/.test(trimmed)) {
                return { valid: true, score: 0.85 };
            }

            // Accept compound or multi-part last names (e.g. O'Connor, McDonald, Van Der Berg)
            if (trimmed.length <= 40 && isProperName(trimmed, { allowSpaces: true })) {
                return { valid: true, score: 0.80 };
            }

            if (trimmed.length >= 2 && trimmed.length <= 40) {
                return { valid: true, score: 0.50 };
            }

            return { valid: false, score: 0.2 };
        },
        weight: 0.9
    },
    
    gpa: {
        validate: (value) => {
            if (typeof value !== 'string' && typeof value !== 'number') return { valid: false, score: 0 };
            if (typeof value === 'number' && !Number.isFinite(value)) return { valid: false, score: 0 };

            const trimmed = String(value).trim();
            if (!trimmed) return { valid: false, score: 0 };

            // Parse GPA format like "3.8", "3.8/4.0", "4/4.0", "9.2/10.0"
            const match = trimmed.match(/^(\d{1,2}(?:\.\d{1,2})?)(?:\s*\/\s*(\d{1,2}(?:\.\d{1,2})?))?$/);
            if (!match || (!match[2] && !match[1].includes('.'))) {
                return { valid: false, score: 0.2 };
            }

            const gpa = parseFloat(match[1]);
            const scale = parseFloat(match[2] || '4.0');

            // Validate GPA is within reasonable range
            if (gpa > 0 && gpa <= scale && scale <= 10) {
                // Common 4.0 scale
                if (scale === 4.0 && gpa <= 4.0) {
                    return { valid: true, score: 0.90 };
                }
                // Other scales (e.g., 5.0 or 10.0)
                return { valid: true, score: 0.75 };
            }

            return { valid: false, score: 0.3 };
        },
        weight: 0.7
    },
    
    currentCity: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };

            // Should be capitalized words (supports St. Louis, Winston-Salem, Coeur d'Alene)
            if (trimmed.length >= 2 && trimmed.length <= 50 && isValidCityFormat(trimmed)) {
                return { valid: true, score: 0.75 };
            }

            // Accept any reasonable string
            if (trimmed.length >= 2 && trimmed.length <= 50) {
                return { valid: true, score: 0.50 };
            }

            return { valid: false, score: 0.2 };
        },
        weight: 0.6
    },
    
    currentState: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // US state abbreviation
            const stateAbbrevs = ['AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA',
                                  'HI','ID','IL','IN','IA','KS','KY','LA','ME','MD',
                                  'MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ',
                                  'NM','NY','NC','ND','OH','OK','OR','PA','RI','SC',
                                  'SD','TN','TX','UT','VT','VA','WA','WV','WI','WY'];
            
            if (stateAbbrevs.includes(trimmed.toUpperCase())) {
                return { valid: true, score: 0.95 };
            }
            
            // Full state name
            if (trimmed.length >= 4 && trimmed.length <= 20) {
                return { valid: true, score: 0.70 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.6
    },
    
    zipCode: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // US ZIP code format
            const isValidZip = /^\d{5}(-\d{4})?$/.test(trimmed);
            if (isValidZip) {
                return { valid: true, score: 0.95 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.5
    },
    
    skills: {
        validate: (value) => {
            let items = [];
            if (Array.isArray(value)) {
                items = value
                    .filter(item => typeof item === 'string' || typeof item === 'number')
                    .map(item => String(item).trim())
                    .filter(Boolean);
            } else if (typeof value === 'string') {
                items = value
                    .split(/[,;|\n]+/)
                    .map(s => s.trim())
                    .filter(Boolean);
            } else {
                return { valid: false, score: 0 };
            }

            if (items.length >= 3) {
                return { valid: true, score: 0.85 };
            }
            if (items.length >= 1) {
                return { valid: true, score: 0.60 };
            }

            return { valid: false, score: 0.2 };
        },
        weight: 0.7
    },
    
    middleName: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // Middle name can be a single letter or full name
            if (/^[A-Z][a-z'-]*$/.test(trimmed) || /^[A-Z]\.?$/.test(trimmed) || isProperName(trimmed)) {
                return { valid: true, score: 0.85 };
            }
            
            if (trimmed.length >= 1 && trimmed.length <= 30) {
                return { valid: true, score: 0.60 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.6
    },
    
    schoolName: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // Should contain "University", "College", "Institute", or "School"
            const hasInstitutionWord = /University|College|Institute|School|Academy/i.test(trimmed);
            
            if (hasInstitutionWord && trimmed.length >= 10 && trimmed.length <= 100) {
                return { valid: true, score: 0.90 };
            }
            
            if (trimmed.length >= 5 && trimmed.length <= 100) {
                return { valid: true, score: 0.60 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.8
    },
    
    degreeType: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // Check for common degree types
            const degreePatterns = /Bachelor|Master|Ph\.?D|MBA|B\.?S\.?|B\.?A\.?|M\.?S\.?|M\.?A\.?|B\.?E\.?|M\.?E\.?|Associate|Doctorate/i;
            
            if (degreePatterns.test(trimmed)) {
                return { valid: true, score: 0.90 };
            }
            
            if (trimmed.length >= 2 && trimmed.length <= 50) {
                return { valid: true, score: 0.50 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.8
    },
    
    major: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // Common majors/fields
            const commonFields = /Computer|Science|Engineering|Business|Data|Information|Technology|Mathematics|Physics|Chemistry|Biology|Psychology|Economics|Finance|Marketing|Design|Art|Music|Communication/i;
            
            if (commonFields.test(trimmed) && trimmed.length >= 3 && trimmed.length <= 60) {
                return { valid: true, score: 0.85 };
            }
            
            if (trimmed.length >= 3 && trimmed.length <= 60) {
                return { valid: true, score: 0.65 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.7
    },
    
    currentJobTitle: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // Common job title words
            const jobTitlePatterns = /Engineer|Developer|Manager|Analyst|Designer|Architect|Consultant|Specialist|Lead|Director|Associate|Intern|Scientist|Administrator|Coordinator/i;
            
            if (jobTitlePatterns.test(trimmed) && trimmed.length >= 3 && trimmed.length <= 80) {
                return { valid: true, score: 0.85 };
            }
            
            if (trimmed.length >= 3 && trimmed.length <= 80) {
                return { valid: true, score: 0.55 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.7
    },
    
    currentEmployer: {
        validate: (value) => {
            if (typeof value !== 'string') return { valid: false, score: 0 };
            const trimmed = value.trim();
            if (!trimmed) return { valid: false, score: 0 };
            
            // Company names are harder to validate, just check length
            if (trimmed.length >= 2 && trimmed.length <= 80) {
                return { valid: true, score: 0.70 };
            }
            
            return { valid: false, score: 0.2 };
        },
        weight: 0.6
    }
};

/**
 * Calculate confidence score for a single field
 * @param {string} fieldName - Name of the field
 * @param {*} value - Extracted value
 * @param {Object} context - Additional context (full text, other extracted fields)
 * @returns {{score: number, valid: boolean, confidence: string, needsReview: boolean}}
 */
export function scoreField(fieldName, value, context = {}) {
    if (isEmptyValue(value)) {
        return {
            score: 0,
            valid: false,
            confidence: 'none',
            needsReview: false
        };
    }

    // Get field-specific validator
    const validator = FIELD_VALIDATORS[fieldName];
    
    if (!validator) {
        // Unknown field - return medium confidence if value exists
        if (typeof value === 'string' && value.trim().length > 0) {
            return {
                score: 0.50,
                valid: true,
                confidence: 'medium',
                needsReview: true
            };
        }
        return {
            score: 0,
            valid: false,
            confidence: 'none',
            needsReview: false
        };
    }
    
    // Validate the field
    const result = validator.validate(value);
    
    // Apply context-based adjustments
    let adjustedScore = result.score;
    const safeContext = context && typeof context === 'object' ? context : {};
    
    // Boost score if valid value appears multiple times in text
    if (result.valid && typeof safeContext.fullText === 'string' && typeof value === 'string') {
        const needle = value.trim();
        if (needle.length > 0) {
            const occurrences = (safeContext.fullText.match(new RegExp(escapeRegex(needle), 'gi')) || []).length;
            if (occurrences > 1) {
                adjustedScore = Math.min(1.0, adjustedScore + 0.05);
            }
        }
    }
    
    // Determine confidence level
    let confidence;
    if (adjustedScore >= THRESHOLDS.HIGH) {
        confidence = 'high';
    } else if (adjustedScore >= THRESHOLDS.MEDIUM) {
        confidence = 'medium';
    } else if (adjustedScore >= THRESHOLDS.LOW) {
        confidence = 'low';
    } else {
        confidence = 'very_low';
    }
    
    return {
        score: adjustedScore,
        valid: result.valid,
        confidence,
        needsReview: adjustedScore < THRESHOLDS.HIGH
    };
}

/**
 * Escape special regex characters
 * @param {string} str - String to escape
 * @returns {string} Escaped string
 */
function escapeRegex(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Score all extracted fields
 * @param {Object} extractedData - Object containing extracted fields
 * @param {string} fullText - Original resume text
 * @returns {Object} Object with scores for each field
 */
export function scoreAll(extractedData, fullText) {
    if (!extractedData || typeof extractedData !== 'object') {
        return {};
    }

    const scores = {};
    const context = { fullText };
    
    for (const [fieldName, value] of Object.entries(extractedData)) {
        // Skip internal/raw fields
        if (fieldName.startsWith('_') || fieldName === 'sections' || 
            fieldName === 'skillsDetailed' || fieldName === 'dates' || 
            fieldName === 'dateRanges' || fieldName === 'degrees') {
            continue;
        }
        
        scores[fieldName] = scoreField(fieldName, value, context);
    }
    
    return scores;
}

/**
 * Get overall parsing confidence
 * @param {Object} scores - Field scores from scoreAll
 * @returns {{overall: number, fieldsFound: number, highConfidence: number, needsReview: number}}
 */
export function getOverallConfidence(scores) {
    if (!scores || typeof scores !== 'object') {
        return {
            overall: 0,
            fieldsFound: 0,
            highConfidence: 0,
            needsReview: 0,
            confidence: 'none'
        };
    }

    const fields = Object.values(scores);
    const validFields = fields.filter(f => f && f.valid);
    
    if (validFields.length === 0) {
        return {
            overall: 0,
            fieldsFound: 0,
            highConfidence: 0,
            needsReview: 0,
            confidence: 'none'
        };
    }
    
    const totalScore = validFields.reduce((sum, f) => sum + f.score, 0);
    const avgScore = totalScore / validFields.length;
    
    const highConfidenceCount = validFields.filter(f => f.confidence === 'high').length;
    const needsReviewCount = validFields.filter(f => f.needsReview).length;
    
    let confidence;
    if (avgScore >= THRESHOLDS.HIGH) {
        confidence = 'high';
    } else if (avgScore >= THRESHOLDS.MEDIUM) {
        confidence = 'medium';
    } else if (avgScore >= THRESHOLDS.LOW) {
        confidence = 'low';
    } else {
        confidence = 'very_low';
    }
    
    return {
        overall: avgScore,
        fieldsFound: validFields.length,
        highConfidence: highConfidenceCount,
        needsReview: needsReviewCount,
        confidence
    };
}

/**
 * Get fields that need human review
 * @param {Object} extractedData - Extracted data
 * @param {Object} scores - Field scores
 * @returns {Array} Array of fields needing review with their data and scores
 */
export function getFieldsForReview(extractedData, scores) {
    if (!extractedData || !scores || typeof extractedData !== 'object' || typeof scores !== 'object') {
        return [];
    }

    const forReview = [];
    
    for (const [fieldName, scoreData] of Object.entries(scores)) {
        if (scoreData?.needsReview && !isEmptyValue(extractedData[fieldName])) {
            forReview.push({
                field: fieldName,
                value: extractedData[fieldName],
                score: scoreData.score,
                confidence: scoreData.confidence
            });
        }
    }
    
    // Sort by score (lowest first - needs most attention)
    return forReview.sort((a, b) => a.score - b.score);
}

/**
 * Get fields that were extracted with high confidence
 * @param {Object} extractedData - Extracted data
 * @param {Object} scores - Field scores
 * @returns {Array} Array of high-confidence fields
 */
export function getHighConfidenceFields(extractedData, scores) {
    if (!extractedData || !scores || typeof extractedData !== 'object' || typeof scores !== 'object') {
        return [];
    }

    const highConf = [];
    
    for (const [fieldName, scoreData] of Object.entries(scores)) {
        if (scoreData?.confidence === 'high' && !isEmptyValue(extractedData[fieldName])) {
            highConf.push({
                field: fieldName,
                value: extractedData[fieldName],
                score: scoreData.score
            });
        }
    }
    
    return highConf;
}

/**
 * Generate a summary of parsing results
 * @param {Object} extractedData - Extracted data
 * @param {Object} scores - Field scores
 * @returns {Object} Summary object
 */
export function generateSummary(extractedData, scores) {
    const safeData = extractedData && typeof extractedData === 'object' ? extractedData : {};
    const safeScores = scores && typeof scores === 'object' ? scores : {};

    const overall = getOverallConfidence(safeScores);
    const forReview = getFieldsForReview(safeData, safeScores);
    const highConf = getHighConfidenceFields(safeData, safeScores);
    
    // Identify missing critical fields
    const criticalFields = ['firstName', 'lastName', 'email', 'phone'];
    const missingCritical = criticalFields.filter(f => isEmptyValue(safeData[f]) || !safeScores[f]?.valid);
    
    return {
        ...overall,
        highConfidenceFields: highConf,
        fieldsForReview: forReview,
        missingCriticalFields: missingCritical,
        recommendation: missingCritical.length > 0 
            ? 'Manual entry needed for some critical fields'
            : forReview.length > 3
            ? 'Review recommended before saving'
            : 'Parsing looks good, quick review suggested'
    };
}
