import { CaretDownIcon as ChevronDown } from '@phosphor-icons/react/dist/icons/CaretDown';
import { CaretUpIcon as ChevronUp } from '@phosphor-icons/react/dist/icons/CaretUp';
import { TrashIcon as Trash2 } from '@phosphor-icons/react/dist/icons/Trash';
import { XIcon as X } from '@phosphor-icons/react/dist/icons/X';
import { WarningCircleIcon as AlertCircle } from '@phosphor-icons/react/dist/icons/WarningCircle';
import { SegmentedControl } from './SegmentedControl';
import { JsonEditor } from './JsonEditor';
import { Reveal } from './Reveal';
import {
  type QuestionCard,
  type QuestionIssue,
  type QuestionType,
  uid,
} from './questions';

// A plain, defined plus: two clean strokes, no duotone fill or decoration.
export function CleanPlus({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 2.75v10.5M2.75 8h10.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
    </svg>
  );
}

type Props = {
  cards: QuestionCard[];
  issues: QuestionIssue[];
  onChange: (next: QuestionCard[]) => void;
  onAddQuestion: () => void;
};

const QUESTION_TYPES: Array<{ value: QuestionType; label: string }> = [
  { value: 'choice', label: 'Choice' },
  { value: 'noul', label: 'Yes / No' },
  { value: 'score', label: 'Score' },
];

export function EasyQuestions({ cards, issues, onChange, onAddQuestion }: Props) {
  function updateCard(id: string, patch: Partial<QuestionCard> | ((c: QuestionCard) => QuestionCard)) {
    onChange(
      cards.map(c => {
        if (c.id !== id) return c;
        return typeof patch === 'function' ? patch(c) : { ...c, ...patch };
      })
    );
  }

  function removeCard(id: string) {
    onChange(cards.filter(c => c.id !== id));
  }

  function switchInstructionsMode(card: QuestionCard, mode: 'text' | 'json') {
    if (card.instructionsMode === mode) return;
    if (mode === 'json') {
      updateCard(card.id, {
        instructionsMode: 'json',
        instructionsJson: JSON.stringify(card.instructionsText, null, 2),
      });
    } else {
      try {
        const parsed = JSON.parse(card.instructionsJson);
        if (typeof parsed === 'string') {
          updateCard(card.id, {
            instructionsMode: 'text',
            instructionsText: parsed,
            instructionsJsonLocked: false,
          });
        }
      } catch {
        // Stay on JSON if invalid
      }
    }
  }

  if (cards.length === 0) {
    return (
      <div className="easy-questions-empty">
        <p>No questions yet.</p>
        <button type="button" className="secondary compact" onClick={onAddQuestion}>
          <CleanPlus size={14}/> Add question
        </button>
      </div>
    );
  }

  return (
    <div className="easy-questions" aria-label="Questions form" onKeyDown={event => {
      // Single-line fields: Enter must not submit or advance focus in the webview.
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
    }}>
      {cards.map((card, index) => {
        const cardIssues = issues.filter(i => i.cardId === card.id);
        const nameInvalid = cardIssues.some(i => i.field === 'name' && i.hard);
        const instructionsInvalid = cardIssues.some(i => i.field === 'instructions' && i.hard);
        const firstCardIssue = cardIssues.find(i => i.hard)?.message ?? null;

        // Unsupported entries render as a normal but disabled card: every
        // field is shown grayed out, editable only in the JSON view.
        const unsupported = card.raw !== undefined;
        const rawObject = unsupported && card.raw !== null && typeof card.raw === 'object' && !Array.isArray(card.raw)
          ? card.raw as Record<string, unknown>
          : null;
        const knownType = !!rawObject && QUESTION_TYPES.some(t => t.value === rawObject.type);
        const rawTypeLabel = !rawObject
          ? 'Not an object'
          : typeof rawObject.type === 'string'
            ? rawObject.type
            : rawObject.type === undefined ? 'No type' : 'Invalid type';

        return (
          <div className={`question-card${unsupported ? ' question-card-unsupported' : ''}`} key={card.id} id={`question-card-${card.id}`} aria-disabled={unsupported || undefined}>
            <div className="question-card-header">
              <div className="question-name-field">
                <span className="question-badge">Q{index + 1}</span>
                <input
                  aria-label={`Question ${index + 1} name`}
                  aria-invalid={nameInvalid || undefined}
                  placeholder="question_name"
                  value={card.name}
                  spellCheck={false}
                  disabled={unsupported}
                  onChange={e => updateCard(card.id, { name: e.target.value })}
                />
              </div>
              {unsupported && !knownType ? (
                <span className="question-unsupported-type" aria-label={`Question ${index + 1} type: ${rawTypeLabel}`}>{rawTypeLabel}</span>
              ) : (
                <SegmentedControl label={`Question ${index + 1} type`}>
                  {QUESTION_TYPES.map(t => (
                    <button
                      key={t.value}
                      type="button"
                      className={card.type === t.value ? 'on' : ''}
                      aria-pressed={card.type === t.value}
                      disabled={unsupported}
                      onClick={() => updateCard(card.id, { type: t.value })}
                    >
                      {t.label}
                    </button>
                  ))}
                </SegmentedControl>
              )}
              <button
                type="button"
                className="icon-button question-remove"
                aria-label={`Remove question ${card.name || index + 1}`}
                title="Remove question"
                onClick={() => removeCard(card.id)}
              >
                <Trash2 size={15}/>
              </button>
            </div>

            {unsupported && (
              <p className="question-unsupported-text">
                <strong>Not editable in Easy view.</strong> {card.unsupportedReason ?? 'This question\'s format is not supported here'} — so this card is shown read-only and kept exactly as written. Switch to the JSON view to edit it; removing it here deletes it for good.
              </p>
            )}

            <div className="question-field">
              <div className="question-field-header">
                <label className="question-field-label" htmlFor={`q-inst-${card.id}`}>
                  Question prompt
                </label>
                {(card.instructionsMode === 'json' || card.instructionsJsonLocked) && (
                  <SegmentedControl label={`Question ${index + 1} instructions format`}>
                    <button
                      type="button"
                      className={card.instructionsMode === 'text' ? 'on' : ''}
                      aria-pressed={card.instructionsMode === 'text'}
                      disabled={card.instructionsJsonLocked || unsupported}
                      title={card.instructionsJsonLocked ? 'Structured JSON instructions must be edited as JSON' : undefined}
                      onClick={() => switchInstructionsMode(card, 'text')}
                    >
                      Text
                    </button>
                    <button
                      type="button"
                      className={card.instructionsMode === 'json' ? 'on' : ''}
                      aria-pressed={card.instructionsMode === 'json'}
                      disabled={unsupported}
                      onClick={() => switchInstructionsMode(card, 'json')}
                    >
                      JSON
                    </button>
                  </SegmentedControl>
                )}
              </div>
              {card.instructionsMode === 'json' ? (
                <div className="question-instructions-json">
                  <JsonEditor
                    label={`Question ${index + 1} structured instructions JSON`}
                    value={card.instructionsJson}
                    readOnly={unsupported}
                    onChange={val => {
                      let locked = true;
                      try {
                        locked = typeof JSON.parse(val) !== 'string';
                      } catch {
                        locked = true;
                      }
                      updateCard(card.id, { instructionsJson: val, instructionsJsonLocked: locked });
                    }}
                  />
                </div>
              ) : (
                <textarea
                  id={`q-inst-${card.id}`}
                  className="question-textarea"
                  aria-label={`Question ${index + 1} instructions`}
                  aria-invalid={instructionsInvalid || undefined}
                  disabled={unsupported}
                  rows={2}
                  placeholder="What should the model decide about the state?"
                  value={card.instructionsText}
                  onChange={e => updateCard(card.id, { instructionsText: e.target.value })}
                />
              )}
            </div>

            {card.type === 'choice' && (
              <div className="question-criteria">
                <div className="question-criteria-header">
                  <span className="question-field-label">Choices</span>
                  <span className="question-criteria-meta">{card.choiceOptions.length} options</span>
                </div>
                <div className="choice-option-list">
                  {card.choiceOptions.map((opt, optIndex) => {
                    const optInvalid = cardIssues.some(i => i.optionId === opt.id && i.hard);
                    return (
                      <div className="choice-option-row" key={opt.id}>
                        <input
                          className="choice-key-input"
                          aria-label={`Question ${index + 1} option ${optIndex + 1} name`}
                          aria-invalid={optInvalid || undefined}
                          disabled={unsupported}
                          placeholder="option_key"
                          value={opt.key}
                          spellCheck={false}
                          onChange={e =>
                            updateCard(card.id, c => ({
                              ...c,
                              choiceOptions: c.choiceOptions.map(o =>
                                o.id === opt.id ? { ...o, key: e.target.value } : o
                              ),
                            }))
                          }
                        />
                        <input
                          className="choice-desc-input"
                          aria-label={`Question ${index + 1} option ${optIndex + 1} description`}
                          placeholder="When to pick this option (optional)"
                          disabled={unsupported}
                          value={opt.description}
                          onChange={e =>
                            updateCard(card.id, c => ({
                              ...c,
                              choiceOptions: c.choiceOptions.map(o =>
                                o.id === opt.id ? { ...o, description: e.target.value } : o
                              ),
                            }))
                          }
                        />
                        <button
                          type="button"
                          className="icon-button small choice-remove"
                          aria-label={`Remove option ${opt.key || optIndex + 1}`}
                          title={card.choiceOptions.length <= 2 ? 'Choice requires at least 2 options' : 'Remove option'}
                          disabled={card.choiceOptions.length <= 2 || unsupported}
                          onClick={() =>
                            updateCard(card.id, c => ({
                              ...c,
                              choiceOptions: c.choiceOptions.filter(o => o.id !== opt.id),
                            }))
                          }
                        >
                          <X size={13}/>
                        </button>
                      </div>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className="ghost compact question-add-sub"
                  disabled={unsupported}
                  onClick={() =>
                    updateCard(card.id, c => {
                      const used = new Set(c.choiceOptions.map(o => o.key.trim()));
                      let n = c.choiceOptions.length + 1;
                      let key = `option_${n}`;
                      while (used.has(key)) {
                        n++;
                        key = `option_${n}`;
                      }
                      return {
                        ...c,
                        choiceOptions: [...c.choiceOptions, { id: uid('opt'), key, description: '' }],
                      };
                    })
                  }
                >
                  <CleanPlus size={13}/> Add option
                </button>
              </div>
            )}

            {card.type === 'score' && (
              <div className="question-criteria">
                <div className="question-criteria-header">
                  <span className="question-field-label">Score scale (lowest to highest)</span>
                  <span className="question-criteria-meta">{card.scoreLevels.length} / 10 levels</span>
                </div>
                <div className="score-level-list">
                  {card.scoreLevels.map((lvl, lvlIndex) => {
                    return (
                      <div className="score-level-row" key={lvl.id}>
                        <span className="score-level-badge" title={`Level ${lvlIndex + 1} of ${card.scoreLevels.length}`}>
                          {lvlIndex + 1}
                        </span>
                        <input
                          className="score-desc-input"
                          aria-label={`Question ${index + 1} level ${lvlIndex + 1} description`}
                          placeholder={lvlIndex === 0 ? 'Lowest level description…' : lvlIndex === card.scoreLevels.length - 1 ? 'Highest level description…' : `Level ${lvlIndex + 1} description…`}
                          disabled={unsupported}
                          value={lvl.description}
                          onChange={e =>
                            updateCard(card.id, c => ({
                              ...c,
                              scoreLevels: c.scoreLevels.map(l =>
                                l.id === lvl.id ? { ...l, description: e.target.value } : l
                              ),
                            }))
                          }
                        />
                        <div className="score-level-actions">
                          <button
                            type="button"
                            className="icon-button small"
                            aria-label={`Move level ${lvlIndex + 1} up`}
                            title="Move up"
                            disabled={lvlIndex === 0 || unsupported}
                            onClick={() =>
                              updateCard(card.id, c => {
                                const next = [...c.scoreLevels];
                                [next[lvlIndex - 1], next[lvlIndex]] = [next[lvlIndex], next[lvlIndex - 1]];
                                return { ...c, scoreLevels: next };
                              })
                            }
                          >
                            <ChevronUp size={13}/>
                          </button>
                          <button
                            type="button"
                            className="icon-button small"
                            aria-label={`Move level ${lvlIndex + 1} down`}
                            title="Move down"
                            disabled={lvlIndex === card.scoreLevels.length - 1 || unsupported}
                            onClick={() =>
                              updateCard(card.id, c => {
                                const next = [...c.scoreLevels];
                                [next[lvlIndex], next[lvlIndex + 1]] = [next[lvlIndex + 1], next[lvlIndex]];
                                return { ...c, scoreLevels: next };
                              })
                            }
                          >
                            <ChevronDown size={13}/>
                          </button>
                          <button
                            type="button"
                            className="icon-button small"
                            aria-label={`Remove level ${lvlIndex + 1}`}
                            title={card.scoreLevels.length <= 2 ? 'Score requires at least 2 levels' : 'Remove level'}
                            disabled={card.scoreLevels.length <= 2 || unsupported}
                            onClick={() =>
                              updateCard(card.id, c => ({
                                ...c,
                                scoreLevels: c.scoreLevels.filter(l => l.id !== lvl.id),
                              }))
                            }
                          >
                            <X size={13}/>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className="ghost compact question-add-sub"
                  disabled={card.scoreLevels.length >= 10 || unsupported}
                  onClick={() =>
                    updateCard(card.id, c => ({
                      ...c,
                      scoreLevels: [...c.scoreLevels, { id: uid('lvl'), description: '' }],
                    }))
                  }
                >
                  <CleanPlus size={13}/> Add level
                </button>
              </div>
            )}

            {card.type === 'noul' && (
              <div className="question-criteria noul-criteria">
                <div className="noul-row">
                  <span className="noul-pill yes">Yes</span>
                  <input
                    aria-label={`Question ${index + 1} yes description`}
                    placeholder="What counts as Yes (optional)"
                    disabled={unsupported}
                    value={card.yesMeans}
                    onChange={e => updateCard(card.id, { yesMeans: e.target.value })}
                  />
                </div>
                <div className="noul-row">
                  <span className="noul-pill no">No</span>
                  <input
                    aria-label={`Question ${index + 1} no description`}
                    placeholder="What counts as No (optional)"
                    disabled={unsupported}
                    value={card.noMeans}
                    onChange={e => updateCard(card.id, { noMeans: e.target.value })}
                  />
                </div>
              </div>
            )}

            <Reveal open={!!firstCardIssue}>
              {firstCardIssue && (
                <p className="question-card-issue">
                  <AlertCircle size={14}/>
                  <span>{firstCardIssue}</span>
                </p>
              )}
            </Reveal>
          </div>
        );
      })}
    </div>
  );
}
