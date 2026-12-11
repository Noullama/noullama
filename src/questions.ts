export type QuestionType = 'choice' | 'noul' | 'score';

export type ChoiceOption = {
  id: string;
  key: string;
  description: string;
};

export type ScoreLevel = {
  id: string;
  description: string;
};

export type QuestionCard = {
  id: string;
  name: string;
  type: QuestionType;
  instructionsText: string;
  instructionsMode: 'text' | 'json';
  instructionsJson: string;
  instructionsJsonLocked: boolean;
  choiceOptions: ChoiceOption[];
  scoreLevels: ScoreLevel[];
  yesMeans: string;
  noMeans: string;
  extraFields: Record<string, unknown>;
};

export type QuestionIssue = {
  cardId?: string;
  optionId?: string;
  field?: 'name' | 'instructions' | 'options' | 'levels';
  message: string;
  blockingSerialize: boolean;
  // Hard issues (duplicates, malformed JSON) get a red field by default; soft
  // issues (still-empty fields) only surface in prose so a fresh card doesn't
  // paint every box red.
  hard?: boolean;
};

let nextId = 1;
export function uid(prefix = 'q'): string {
  return `${prefix}-${nextId++}`;
}

export function defaultChoiceOptions(): ChoiceOption[] {
  return [
    { id: uid('opt'), key: 'option_a', description: 'Describe the first option' },
    { id: uid('opt'), key: 'option_b', description: 'Describe the second option' },
  ];
}

export function defaultScoreLevels(): ScoreLevel[] {
  return [
    { id: uid('lvl'), description: 'Low' },
    { id: uid('lvl'), description: 'Medium' },
    { id: uid('lvl'), description: 'High' },
  ];
}

export function createQuestionCard(existingNames: string[]): QuestionCard {
  let idx = existingNames.length + 1;
  let candidate = idx === 1 ? 'decision' : `question_${idx}`;
  while (existingNames.includes(candidate)) {
    idx++;
    candidate = `question_${idx}`;
  }
  return {
    id: uid('q'),
    name: candidate,
    type: 'choice',
    instructionsText: 'Which option best describes the state?',
    instructionsMode: 'text',
    instructionsJson: JSON.stringify('Which option best describes the state?', null, 2),
    instructionsJsonLocked: false,
    choiceOptions: defaultChoiceOptions(),
    scoreLevels: defaultScoreLevels(),
    yesMeans: '',
    noMeans: '',
    extraFields: {},
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Why an entry cannot be represented by a card losslessly, or null when it can.
function unsupportedReason(rawQuestion: unknown): string | null {
  if (!isPlainObject(rawQuestion)) return 'Not a question object';
  const type = rawQuestion.type;
  if (type !== 'choice' && type !== 'noul' && type !== 'score') {
    if (typeof type === 'string') return `Unknown type "${type.length > 32 ? `${type.slice(0, 32)}…` : type}"`;
    return type === undefined ? 'Question type is missing' : 'Question type must be text';
  }
  const criteria = rawQuestion.criteria;
  if (type === 'choice') {
    if (!isPlainObject(criteria)) return 'Choice criteria must be an options object';
    if (!Object.values(criteria).every(value => typeof value === 'string' || value === null)) return 'Choice criteria values must be text';
  } else if (type === 'score') {
    if (!Array.isArray(criteria)) return 'Score criteria must be a list';
    if (!criteria.every(value => typeof value === 'string')) return 'Score levels must be text';
  } else if (criteria !== undefined) {
    if (!isPlainObject(criteria)) return 'Yes/no criteria must be an object';
    if (Object.keys(criteria).some(key => key !== 'true' && key !== 'false')) return 'Yes/no criteria has extra keys';
    if (['true', 'false'].some(key => criteria[key] !== undefined && typeof criteria[key] !== 'string')) return 'Yes/no criteria must be text';
  }
  return null;
}

export function parseQuestionsJson(jsonText: string): QuestionCard[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Questions JSON is invalid. Fix it before switching to Easy view.');
  }
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('Questions JSON must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  const cards: QuestionCard[] = [];

  for (const [name, rawQuestion] of Object.entries(obj)) {
    const reason = unsupportedReason(rawQuestion);
    if (reason !== null) {
      // Easy view cannot represent this entry losslessly, so switching to it
      // is refused (callers show the error and stay in JSON) rather than
      // silently rewriting the question into a fabricated card.
      throw new Error(`Question "${name}" can't be shown in Easy view: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}. Fix it in JSON first.`);
    }

    const q = rawQuestion as Record<string, unknown>;
    const type = q.type as QuestionType;

    const rawInstructions = q.instructions;
    const isStringInstructions = typeof rawInstructions === 'string' || rawInstructions === undefined;
    const instructionsText = typeof rawInstructions === 'string' ? rawInstructions : '';
    const instructionsJson = rawInstructions === undefined
      ? '""'
      : JSON.stringify(rawInstructions, null, 2);

    let choiceOptions = defaultChoiceOptions();
    let scoreLevels = defaultScoreLevels();
    let yesMeans = '';
    let noMeans = '';

    const rawCriteria = q.criteria;
    if (type === 'choice' && rawCriteria && typeof rawCriteria === 'object' && !Array.isArray(rawCriteria)) {
      const entries = Object.entries(rawCriteria as Record<string, unknown>);
      choiceOptions = entries.map(([k, v]) => ({
        id: uid('opt'),
        key: k,
        description: typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v),
      }));
    } else if (type === 'score' && Array.isArray(rawCriteria)) {
      scoreLevels = rawCriteria.map(item => ({
        id: uid('lvl'),
        description: typeof item === 'string' ? item : item == null ? '' : JSON.stringify(item),
      }));
    } else if (type === 'noul' && rawCriteria && typeof rawCriteria === 'object' && !Array.isArray(rawCriteria)) {
      const crit = rawCriteria as Record<string, unknown>;
      if (typeof crit.true === 'string') yesMeans = crit.true;
      if (typeof crit.false === 'string') noMeans = crit.false;
    }

    const extraFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(q)) {
      if (k !== 'type' && k !== 'instructions' && k !== 'criteria') {
        extraFields[k] = v;
      }
    }

    cards.push({
      id: uid('q'),
      name,
      type,
      instructionsText,
      instructionsMode: isStringInstructions ? 'text' : 'json',
      instructionsJson,
      instructionsJsonLocked: !isStringInstructions,
      choiceOptions,
      scoreLevels,
      yesMeans,
      noMeans,
      extraFields,
    });
  }

  return cards;
}

export function validateQuestionCards(cards: QuestionCard[]): QuestionIssue[] {
  const issues: QuestionIssue[] = [];
  if (cards.length === 0) {
    issues.push({
      message: 'Add at least one question.',
      blockingSerialize: false,
    });
    return issues;
  }

  const seenNames = new Map<string, string>();
  for (const card of cards) {
    const trimmedName = card.name.trim();
    if (!trimmedName) {
      issues.push({
        cardId: card.id,
        field: 'name',
        message: 'Question name cannot be empty.',
        blockingSerialize: true,
      });
    } else if (seenNames.has(trimmedName)) {
      issues.push({
        cardId: card.id,
        field: 'name',
        message: `Duplicate question name "${trimmedName}".`,
        blockingSerialize: true,
        hard: true,
      });
    } else {
      seenNames.set(trimmedName, card.id);
    }

    const label = trimmedName || 'Question';

    if (card.instructionsMode === 'json') {
      try {
        const parsed = JSON.parse(card.instructionsJson);
        if (
          parsed === null ||
          (typeof parsed !== 'string' && typeof parsed !== 'object') ||
          (typeof parsed === 'string' && !parsed.trim())
        ) {
          issues.push({
            cardId: card.id,
            field: 'instructions',
            message: `${label}: instructions must contain the question.`,
            blockingSerialize: false,
          });
        }
      } catch {
        issues.push({
          cardId: card.id,
          field: 'instructions',
          message: `${label}: instructions JSON is invalid.`,
          blockingSerialize: true,
          hard: true,
        });
      }
    } else if (!card.instructionsText.trim()) {
      issues.push({
        cardId: card.id,
        field: 'instructions',
        message: `${label}: instructions must contain the question.`,
        blockingSerialize: false,
      });
    }

    if (card.type === 'choice') {
      if (card.choiceOptions.length < 2) {
        issues.push({
          cardId: card.id,
          field: 'options',
          message: `${label}: choice needs at least two options.`,
          blockingSerialize: false,
        });
      }
      const seenOptions = new Set<string>();
      for (const opt of card.choiceOptions) {
        const optKey = opt.key.trim();
        if (!optKey) {
          issues.push({
            cardId: card.id,
            optionId: opt.id,
            field: 'options',
            message: `${label}: option name cannot be empty.`,
            blockingSerialize: true,
          });
        } else if (seenOptions.has(optKey)) {
          issues.push({
            cardId: card.id,
            optionId: opt.id,
            field: 'options',
            message: `${label}: duplicate option "${optKey}".`,
            blockingSerialize: true,
            hard: true,
          });
        } else {
          seenOptions.add(optKey);
        }
      }
    } else if (card.type === 'score') {
      if (card.scoreLevels.length < 2 || card.scoreLevels.length > 10) {
        issues.push({
          cardId: card.id,
          field: 'levels',
          message: `${label}: score needs 2–10 levels, ordered lowest first.`,
          blockingSerialize: false,
        });
      }
      // An empty level description serializes as "" and the backend accepts
      // any string, so it is not flagged here.
    }
  }

  return issues;
}

export function serializeQuestionCards(cards: QuestionCard[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const card of cards) {
    const key = card.name.trim();
    if (!key) continue;

    let instructions: unknown = card.instructionsText;
    if (card.instructionsMode === 'json') {
      instructions = JSON.parse(card.instructionsJson);
    }

    const q: Record<string, unknown> = {
      ...card.extraFields,
      type: card.type,
    };

    q.instructions = instructions;

    if (card.type === 'choice') {
      const criteria: Record<string, string | null> = {};
      for (const opt of card.choiceOptions) {
        const optKey = opt.key.trim();
        if (!optKey) continue;
        const desc = opt.description.trim();
        criteria[optKey] = desc ? opt.description : null;
      }
      q.criteria = criteria;
    } else if (card.type === 'score') {
      q.criteria = card.scoreLevels.map(lvl => lvl.description);
    } else if (card.type === 'noul') {
      const yes = card.yesMeans.trim();
      const no = card.noMeans.trim();
      if (yes || no) {
        const criteria: Record<string, string> = {};
        if (yes) criteria.true = card.yesMeans;
        if (no) criteria.false = card.noMeans;
        q.criteria = criteria;
      }
    }

    out[key] = q;
  }
  return out;
}
