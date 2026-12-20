import React, { useEffect, useMemo, useRef, useState } from 'react';
import SessionBuilderComposer from './SessionBuilderComposer';
import {
  DEFAULT_POMODORO_PRESET,
  POMODORO_PRESETS,
  normalizePomodoroConfig,
} from '../utils/focusRhythm';

const QUICK_MINUTES = [15, 25, 45];
const NOTES_HELPER_COPY = 'Enter your immediate next steps and/or any notes, links, or resources that will help you get started when you return.';

function clampMinutes(rawValue) {
  const parsed = Number.parseInt(String(rawValue || '').trim(), 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(Math.max(parsed, 1), 240);
}

function combineNotes(nextSteps = '', recap = '') {
  const pieces = [nextSteps, recap]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean);
  return Array.from(new Set(pieces)).join('\n\n');
}

export default function ReentryPrompt({
  isOpen = false,
  surface = 'full',
  promptKind = 'resume-choice',
  stage = 'resume-choice',
  strongActive = false,
  taskText = '',
  project = '',
  minutes = '25',
  resumeTaskName = '',
  resumeRecap = '',
  resumeNextSteps = '',
  taskPlan = null,
  onMinutesChange,
  onTaskPlanChange,
  onLayoutChange,
  onStageChange,
  onStartSession,
  onSaveForLaterFromResume,
  onCompleteFromResume,
  onSnooze,
  breakModeAvailable = false,
  onBackToBreakMode,
  onInteraction,
}) {
  const minutesInputRef = useRef(null);
  const notesRef = useRef(null);
  const previousStageRef = useRef('resume-choice');
  const resumeDraftSignatureRef = useRef('');
  const [resumeNotesDraft, setResumeNotesDraft] = useState('');
  const [pomodoroPresetId, setPomodoroPresetId] = useState(DEFAULT_POMODORO_PRESET.id);
  const [pomodoroWorkMinutes, setPomodoroWorkMinutes] = useState(String(DEFAULT_POMODORO_PRESET.workMinutes));
  const [pomodoroBreakMinutes, setPomodoroBreakMinutes] = useState(String(DEFAULT_POMODORO_PRESET.breakMinutes));

  const safeTaskText = typeof taskText === 'string' ? taskText : '';
  const safeProject = typeof project === 'string' ? project : '';
  const trimmedTaskText = safeTaskText.trim();
  const safeMinutes = useMemo(() => clampMinutes(minutes), [minutes]);
  const safeResumeTaskName = typeof resumeTaskName === 'string' ? resumeTaskName.trim() : '';
  const safeResumeRecap = typeof resumeRecap === 'string' ? resumeRecap : '';
  const safeResumeNextSteps = typeof resumeNextSteps === 'string' ? resumeNextSteps : '';
  const effectiveTaskName = (promptKind === 'resume-choice' ? safeResumeTaskName : trimmedTaskText) || 'Untitled task';
  const showBack = stage === 'start-chooser' || stage === 'save-for-later' || stage === 'snooze-options';
  const showCompleteFromResume = stage === 'save-for-later' && promptKind === 'resume-choice';
  const showDismiss = stage !== 'snooze-options' && !showCompleteFromResume;
  const showSnoozeAction = showDismiss && stage !== 'start-chooser';
  const showBackToBreakMode = breakModeAvailable && promptKind === 'resume-choice' && stage === 'resume-choice';
  const noteInteraction = () => {
    onInteraction?.();
  };

  useEffect(() => {
    if (!isOpen) {
      resumeDraftSignatureRef.current = '';
      return;
    }
    const signature = `${promptKind}:${safeResumeTaskName || 'this-task'}`;
    if (resumeDraftSignatureRef.current === signature) return;
    resumeDraftSignatureRef.current = signature;
    setResumeNotesDraft(combineNotes(safeResumeNextSteps, safeResumeRecap));
  }, [isOpen, promptKind, safeResumeNextSteps, safeResumeRecap, safeResumeTaskName]);

  useEffect(() => {
    if (stage !== 'snooze-options') {
      previousStageRef.current = stage;
    }
  }, [stage]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const timer = window.setTimeout(() => {
      if (stage === 'start-chooser') {
        const input = minutesInputRef.current;
        if (!input) return;
        input.focus();
        input.select();
        return;
      }

      if (stage === 'save-for-later') {
        const input = notesRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }, 30);

    return () => window.clearTimeout(timer);
  }, [isOpen, stage]);

  useEffect(() => {
    if (!isOpen) return undefined;

    const handleKeyDown = (event) => {
      const primaryHeld = /Mac/i.test(navigator.platform || '') ? event.metaKey : event.ctrlKey;
      const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
      if (!primaryHeld || !event.shiftKey || event.altKey || key !== 's') return;
      event.preventDefault();
      onSnooze?.('10m');
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onSnooze]);

  if (!isOpen) return null;

  const handleBack = () => {
    noteInteraction();
    if (stage === 'start-chooser') {
      onStageChange?.('resume-choice');
      return;
    }

    if (stage === 'save-for-later') {
      onStageChange?.('resume-choice');
      return;
    }

    if (stage === 'snooze-options') {
      const fallbackStage = 'resume-choice';
      const restoreStage = previousStageRef.current === 'snooze-options'
        ? fallbackStage
        : previousStageRef.current;
      onStageChange?.(restoreStage || fallbackStage);
    }
  };

  const handleStartTimed = () => {
    if (!safeMinutes) return;
    noteInteraction();
    onStartSession?.({
      promptKind,
      mode: 'timed',
      minutes: safeMinutes,
      taskText: effectiveTaskName,
      project: safeProject,
      taskPlan,
    });
  };

  const handleStartFreeflow = () => {
    noteInteraction();
    onStartSession?.({
      promptKind,
      mode: 'freeflow',
      minutes: 0,
      taskText: effectiveTaskName,
      project: safeProject,
      taskPlan,
    });
  };

  const handleStartPomodoro = () => {
    const config = normalizePomodoroConfig({
      workMinutes: pomodoroWorkMinutes,
      breakMinutes: pomodoroBreakMinutes,
    });
    noteInteraction();
    onStartSession?.({
      promptKind,
      mode: 'pomodoro',
      minutes: config.workMinutes,
      pomodoroWorkMinutes: config.workMinutes,
      pomodoroBreakMinutes: config.breakMinutes,
      taskText: effectiveTaskName,
      project: safeProject,
      taskPlan,
    });
  };

  return (
    <div className={`reentry-prompt reentry-prompt--${surface}${strongActive ? ' reentry-prompt--attention' : ''}`}>
      <div className="reentry-prompt__header electron-no-drag">
          {showBack ? (
            <button type="button" className="reentry-prompt__header-btn" onClick={handleBack}>
              Back
            </button>
          ) : (
            <span className="reentry-prompt__header-spacer" aria-hidden="true" />
          )}
          {showSnoozeAction ? (
            <button
              type="button"
              className="reentry-prompt__header-btn"
              data-testid={showBackToBreakMode ? 'reentry-back-to-break-mode' : 'reentry-snooze'}
              onClick={() => {
                noteInteraction();
                if (showBackToBreakMode) {
                  onBackToBreakMode?.();
                  return;
                }
                onStageChange?.('snooze-options');
              }}
            >
              {showBackToBreakMode ? 'Back to Break Mode' : 'Snooze'}
            </button>
          ) : showCompleteFromResume ? (
            <button
              type="button"
              className="reentry-prompt__header-btn reentry-prompt__header-btn--complete"
              data-testid="reentry-mark-complete"
              onClick={() => {
                noteInteraction();
                onCompleteFromResume?.({
                  recap: resumeNotesDraft.trim(),
                  nextSteps: '',
                });
              }}
            >
              Mark complete
            </button>
          ) : (
            <span className="reentry-prompt__header-spacer" aria-hidden="true" />
          )}
      </div>

      <div className="reentry-prompt__body electron-no-drag">
        {stage === 'resume-choice' ? (
          <section className="reentry-prompt__step reentry-prompt__step--resume-choice">
            <h2 className="reentry-prompt__title">Ready to resume?</h2>
            <p className="reentry-prompt__copy">
              Pick up <span className="reentry-prompt__task-name">{safeResumeTaskName || 'this task'}</span>,
              {' '}or wrap it up first and start something new.
            </p>
            <div className="reentry-prompt__actions reentry-prompt__actions--column">
              <button
                type="button"
                className="reentry-prompt__btn reentry-prompt__btn--primary"
                onClick={() => {
                  noteInteraction();
                  onStageChange?.('start-chooser');
                }}
              >
                Resume Previous Task
              </button>
              <button
                type="button"
                className="reentry-prompt__btn reentry-prompt__btn--ghost"
                onClick={() => {
                  noteInteraction();
                  onStageChange?.('save-for-later');
                }}
              >
                Start Something New
              </button>
            </div>
          </section>
        ) : null}

        {stage === 'save-for-later' ? (
          <section className="reentry-prompt__step reentry-prompt__step--save-for-later">
            <h2 className="reentry-prompt__title">Save “{safeResumeTaskName || 'this task'}” for later</h2>
            <p className="reentry-prompt__copy">Where did you leave off?</p>

            <label className="reentry-prompt__field">
              <span className="reentry-prompt__field-label">Notes</span>
              <span className="reentry-prompt__field-hint">{NOTES_HELPER_COPY}</span>
              <textarea
                ref={notesRef}
                className="reentry-prompt__textarea reentry-prompt__textarea--notes"
                rows={7}
                maxLength={900}
                name="notes"
                value={resumeNotesDraft}
                onFocus={noteInteraction}
                onChange={(event) => {
                  noteInteraction();
                  setResumeNotesDraft(event.target.value);
                }}
                placeholder="Next steps, links, resources, or reminders..."
              />
            </label>

            <div className="reentry-prompt__actions">
              <button
                type="button"
                className="reentry-prompt__btn reentry-prompt__btn--primary"
                onClick={() => {
                  noteInteraction();
                  onSaveForLaterFromResume?.({
                    recap: resumeNotesDraft.trim(),
                    nextSteps: '',
                  });
                }}
              >
                Save and continue
              </button>
            </div>
          </section>
        ) : null}

        {stage === 'start-chooser' ? (
          <section className="reentry-prompt__step reentry-prompt__step--chooser">
            {surface !== 'full' ? (
              <div className="reentry-prompt__task-card">
                <span className="reentry-prompt__task-label">Focusing on:</span>
                <span className="reentry-prompt__task-value">{effectiveTaskName}</span>
              </div>
            ) : null}

            {surface === 'full' ? (
              <div className="reentry-prompt__builder">
                <SessionBuilderComposer
                  taskPlan={taskPlan}
                  primaryTask={effectiveTaskName}
                  showPrimaryTask
                  onTaskPlanChange={onTaskPlanChange}
                  onLayoutChange={onLayoutChange}
                />
              </div>
            ) : null}

            <div className="reentry-prompt__chip-row">
              {QUICK_MINUTES.map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`reentry-prompt__chip${safeMinutes === value ? ' is-active' : ''}`}
                  onClick={() => {
                    noteInteraction();
                    onMinutesChange?.(String(value));
                  }}
                >
                  {value}m
                </button>
              ))}
              <button
                type="button"
                className={`reentry-prompt__chip${safeMinutes !== 15 && safeMinutes !== 25 && safeMinutes !== 45 ? ' is-active' : ''}`}
                onClick={() => {
                  noteInteraction();
                  minutesInputRef.current?.focus();
                }}
              >
                Custom
              </button>
            </div>

            <div className="reentry-prompt__inline-row">
              <input
                ref={minutesInputRef}
                className="reentry-prompt__minutes-input"
                type="number"
                min="1"
                max="240"
                step="1"
                value={minutes}
                onFocus={noteInteraction}
                onChange={(event) => {
                  noteInteraction();
                  onMinutesChange?.(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  handleStartTimed();
                }}
              />
              <button
                type="button"
                className="reentry-prompt__btn reentry-prompt__btn--primary"
                onClick={handleStartTimed}
                disabled={!safeMinutes}
              >
                Start Timer
              </button>
            </div>

            <div className="reentry-prompt__actions">
              <button
                type="button"
                className="reentry-prompt__btn reentry-prompt__btn--ghost"
                onClick={handleStartFreeflow}
              >
                Freeflow
              </button>
            </div>

            <div className="reentry-prompt__pomodoro">
              <div className="reentry-prompt__pomodoro-header">
                <span>Pomodoro</span>
                <span>work / break</span>
              </div>
              <div className="reentry-prompt__pomodoro-presets">
                {POMODORO_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`reentry-prompt__chip${pomodoroPresetId === preset.id ? ' is-active' : ''}`}
                    onClick={() => {
                      noteInteraction();
                      setPomodoroPresetId(preset.id);
                      setPomodoroWorkMinutes(String(preset.workMinutes));
                      setPomodoroBreakMinutes(String(preset.breakMinutes));
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
                <button
                  type="button"
                  className={`reentry-prompt__chip${pomodoroPresetId === 'custom' ? ' is-active' : ''}`}
                  onClick={() => {
                    noteInteraction();
                    setPomodoroPresetId('custom');
                  }}
                >
                  Custom
                </button>
              </div>
              <div className="reentry-prompt__pomodoro-custom">
                <input
                  className="reentry-prompt__minutes-input"
                  type="number"
                  min="1"
                  max="240"
                  step="1"
                  value={pomodoroWorkMinutes}
                  onFocus={noteInteraction}
                  onChange={(event) => {
                    noteInteraction();
                    setPomodoroPresetId('custom');
                    setPomodoroWorkMinutes(event.target.value);
                  }}
                  aria-label="Pomodoro work minutes"
                />
                <span>/</span>
                <input
                  className="reentry-prompt__minutes-input"
                  type="number"
                  min="1"
                  max="120"
                  step="1"
                  value={pomodoroBreakMinutes}
                  onFocus={noteInteraction}
                  onChange={(event) => {
                    noteInteraction();
                    setPomodoroPresetId('custom');
                    setPomodoroBreakMinutes(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    handleStartPomodoro();
                  }}
                  aria-label="Pomodoro break minutes"
                />
                <button
                  type="button"
                  className="reentry-prompt__btn reentry-prompt__btn--primary"
                  onClick={handleStartPomodoro}
                >
                  Start Pomodoro
                </button>
              </div>
            </div>
          </section>
        ) : null}

        {stage === 'snooze-options' ? (
          <section className="reentry-prompt__step reentry-prompt__step--snooze">
            <h2 className="reentry-prompt__title">Snooze reminder</h2>
            <p className="reentry-prompt__copy">Pick when this should come back.</p>
            <div className="reentry-prompt__actions reentry-prompt__actions--column">
              <button type="button" className="reentry-prompt__btn reentry-prompt__btn--soft" onClick={() => {
                noteInteraction();
                onSnooze?.('10m');
              }}>
                10 minutes
              </button>
              <button type="button" className="reentry-prompt__btn reentry-prompt__btn--soft" onClick={() => {
                noteInteraction();
                onSnooze?.('30m');
              }}>
                30 minutes
              </button>
              <button type="button" className="reentry-prompt__btn reentry-prompt__btn--soft" onClick={() => {
                noteInteraction();
                onSnooze?.('60m');
              }}>
                1 hour
              </button>
              <button type="button" className="reentry-prompt__btn reentry-prompt__btn--soft" onClick={() => {
                noteInteraction();
                onSnooze?.('120m');
              }}>
                2 hours
              </button>
              <button type="button" className="reentry-prompt__btn reentry-prompt__btn--ghost" onClick={() => {
                noteInteraction();
                onSnooze?.('reopen');
              }}>
                Until I reopen
              </button>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
