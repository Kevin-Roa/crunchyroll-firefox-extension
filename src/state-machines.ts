// Shared transition models and lifecycle owners. DOM, storage and network effects live at the call sites.
'use strict';
var CRR_STATE_MACHINES = (() => {
  type EpisodeState = { phase: 'armed' | 'fired'; suppressUntil: number };
  type EpisodeEvent =
    | { type: 'source-reset' }
    | { type: 'restore'; fired: boolean; now: number; suppressMs: number }
    | { type: 'suppress'; now: number; durationMs: number }
    | { type: 'seeked'; percent: number; threshold: number }
    | { type: 'finish'; duration: number; now: number; stable: boolean; percent: number };

  function episodeInitial(): EpisodeState { return { phase: 'armed', suppressUntil: 0 }; }
  function episodeTransition(state: EpisodeState, event: EpisodeEvent): EpisodeState {
    switch (event.type) {
      case 'source-reset': return { ...state, phase: 'armed' };
      case 'restore': return { phase: event.fired ? 'fired' : state.phase, suppressUntil: event.now + event.suppressMs };
      case 'suppress': return { ...state, suppressUntil: event.now + event.durationMs };
      case 'seeked': return state.phase === 'fired' && event.percent < event.threshold - 10 ? { ...state, phase: 'armed' } : state;
      case 'finish':
        return state.phase === 'armed' && event.duration > 120 && event.now >= state.suppressUntil && event.stable && event.percent >= 50
          ? { ...state, phase: 'fired' } : state;
      default: return state;
    }
  }
  // Cached data stays visible when revalidation fails.
  type RequestPhase = 'checking-cache' | 'refreshing' | 'loading' | 'ready' | 'failed';
  type RequestEvent = 'cache-hit' | 'cache-miss' | 'success' | 'failure';
  function requestInitial(): { phase: RequestPhase } { return { phase: 'checking-cache' }; }
  function requestTransition(state: { phase: RequestPhase }, event: { type: RequestEvent }): { phase: RequestPhase } {
    switch (event.type) {
      case 'cache-hit': return { phase: 'refreshing' };
      case 'cache-miss': return { phase: 'loading' };
      case 'success': return { phase: 'ready' };
      case 'failure': return { phase: state.phase === 'refreshing' ? 'ready' : 'failed' };
      default: return state;
    }
  }
  // Page ownership is identified by the exact instance, not just the URL.
  type PageState<T> = { phase: 'absent'; page: null } | { phase: 'detecting' | 'active'; page: T };
  function pageTransition<T>(state: PageState<T>, event: { type: 'start' | 'ready'; page: T } | { type: 'stop' }): PageState<T> {
    switch (event.type) {
      case 'start': return { phase: 'detecting', page: event.page };
      case 'ready': return state.page === event.page ? { phase: 'active', page: event.page } : state;
      case 'stop': return { phase: 'absent', page: null };
      default: return state;
    }
  }
  function resetTransition(phase: 'idle' | 'armed', event: 'click' | 'timeout') {
    if (event === 'click') return phase === 'armed' ? 'idle' : 'armed';
    if (event === 'timeout') return 'idle';
    return phase;
  }
  function pickerTransition(state: { phase: 'idle' | 'searching' | 'results' | 'error' | 'saving'; generation: number },
    event: { type: 'search' } | { type: 'results' | 'error'; generation: number }): typeof state {
    switch (event.type) {
      case 'search': return { phase: 'searching', generation: state.generation + 1 };
      case 'results': return event.generation === state.generation ? { ...state, phase: 'results' } : state;
      case 'error': return event.generation === state.generation ? { ...state, phase: 'error' } : state;
      default: return state;
    }
  }
  function menuTransition<T extends string>(current: T | null, event: { type: 'toggle'; kind: T }): T | null {
    if (event.type === 'toggle') return current === event.kind ? null : event.kind;
    return current;
  }
  // Owns the identity of an async operation. A superseded result cannot settle its replacement.
  function latestOperation() {
    let current = { phase: 'idle' };
    return {
      begin(phase = 'loading') {
        current = { phase };
        return current;
      },
      isCurrent: (operation: object) => current === operation,
      settle(operation: object, phase: string) {
        if (current !== operation) return false;
        current = { phase };
        return true;
      },
      cancel() { current = { phase: 'idle' }; },
      get phase() { return current.phase; },
    };
  }

  // Serialize effects without letting one rejection poison later entries.
  function serialQueue() {
    let tail: Promise<unknown> = Promise.resolve();
    let pending = 0;
    return {
      get phase() { return pending ? 'busy' : 'idle'; },
      enqueue<T>(effect: () => T | PromiseLike<T>) {
        pending++;
        const result = tail.then(effect).finally(() => { pending--; });
        tail = result.catch(() => {});
        return result;
      },
    };
  }

  function timedDisplay() {
    let current: { phase: 'hidden' } | { phase: 'visible'; hide: () => void; timer: number } = { phase: 'hidden' };
    function dismiss() {
      if (current.phase !== 'visible') return;
      const { timer, hide } = current;
      current = { phase: 'hidden' };
      clearTimeout(timer);
      hide();
    }
    return {
      dismiss,
      show(hide: () => void, duration: number) {
        dismiss();
        current = { phase: 'visible', hide, timer: setTimeout(dismiss, duration) };
      },
    };
  }

  function episodeUpdate(
    info: { episode: number },
    match: { mapping: { offset?: number; numEpisodes?: number; confirmed?: boolean }; score: number },
    auto: boolean,
    { finished, progress, planned }: { finished?: boolean; progress?: number; planned?: boolean },
  ): { phase: 'lowconfidence' | 'skipped' | 'uptodate' } | { phase: 'save'; episode: number; total: number; completed: boolean } {
    if (auto && !match.mapping.confirmed && match.score < 0.75) return { phase: 'lowconfidence' };
    const target = info.episode + (match.mapping.offset || 0);
    if (target < 1) return { phase: 'skipped' };
    const total = match.mapping.numEpisodes || 0;
    const episode = total > 0 ? Math.min(target, total) : target;
    if (finished || (progress !== undefined && progress >= episode && !planned)) return { phase: 'uptodate' };
    return { phase: 'save', episode, total, completed: total > 0 && episode >= total };
  }

  return { episodeInitial, episodeTransition, requestInitial, requestTransition, pageTransition, resetTransition, menuTransition, pickerTransition, latestOperation, serialQueue, timedDisplay, episodeUpdate };
})();
