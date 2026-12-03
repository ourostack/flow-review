// Timer callbacks and promise reactions can run out of order; elapsed time decides at each event.
export function setCellDeadline(ms, decide, { now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout } = {}) {
  const started = now();
  let timer;
  let stopped = false;
  const settle = (result) => {
    stopped = true;
    cancel(timer);
    decide(result);
  };
  const check = () => {
    if (stopped) return;
    const elapsed = now() - started;
    if (elapsed < ms) timer = schedule(check, Math.ceil(ms - elapsed));
    else settle(Math.round(elapsed));
  };
  timer = schedule(check, ms);
  return {
    finish() {
      if (stopped) return;
      const elapsed = now() - started;
      settle(elapsed >= ms ? Math.round(elapsed) : 'done');
    },
    cancel() { stopped = true; cancel(timer); },
  };
}
