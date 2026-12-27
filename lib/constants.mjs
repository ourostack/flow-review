export const CHECKS = Object.freeze({
  ui: ['axe', 'keyboard', 'focusVisible', 'contrast', 'targetSize', 'paneSeparator', 'sampling', 'overflow', 'deadSpace', 'repetition', 'cls', 'jank', 'filmstrip', 'designSystem', 'proofNotice', 'states', 'errors', 'duoOverlap', 'duoReducedMotion', 'duoBytes', 'celebrationCap', 'quietMode', 'unusedRoute'],
  agent: ['exit', 'status', 'jsonShape', 'fields', 'stdoutRules', 'stderrRules', 'text', 'maxMs', 'maxBytes', 'readOnly', 'listed', 'known'],
});

/** Focus guards: the hidden, focusable sentinels focus-trap libraries put at a trap's edges (Base UI, Floating UI, Radix). */
export const FOCUS_GUARDS = Object.freeze(['[data-base-ui-focus-guard]', '[data-floating-ui-focus-guard]', '[data-radix-focus-guard]', '[data-focus-guard]']);

/** Open popup layers (menus, listboxes, dialogs, tooltips, popovers) and the portal roots libraries render them into,
 * outside the page's landmarks on purpose; axe's region rule leaves content inside them out. */
export const POPUP_LAYERS = Object.freeze(['[role="menu"]', '[role="listbox"]', '[role="dialog"]', '[role="alertdialog"]', '[role="tooltip"]', '[popover]', '[data-base-ui-portal]', '[data-radix-popper-content-wrapper]', '[data-radix-portal]']);

export const DEFAULT_THRESHOLDS = Object.freeze({
  axeImpact: 'minor',
  contrastText: 4.5,
  contrastUi: 3,
  targetPx: 24,
  deadSpace: 0.25,
  deadSpaceMinSectionPx: 120,
  repetitionMinChars: 40,
  repetitionMax: 2,
  clsMax: 0.1,
  longTaskMs: 200,
  frameMs: 33,
  slowFrameShare: 0.1,
  filmstripIntervalMs: 100,
  filmstripObservationMs: 1000,
  filmstripMaxWindowMs: 3000,
  overflowPx: 1,
  allowTruncation: false,
  truncationMinShown: 0.5,
  stateMinChars: 20,
  contrastLarge: 3,
  duoBytes: 150 * 1024,
  celebrationMax: 1,
});

/** A long press's default, in ms. */
export const LONGPRESS_MS = 500;
/** How long an act waits on its own: a hold's ms, or a long press's (LONGPRESS_MS by default). */
export const actMs = (a) => (a?.verb === 'hold' ? a.ms ?? 0 : a?.verb === 'longpress' ? a.ms ?? LONGPRESS_MS : 0);
