/** VOLATILE — antigravity log wording, isolated here on purpose.
 *
 *  agy's --output-format stream-json names no model, so its
 *  own `--log-file` is the ONLY channel that names a model. The line is a Go log
 *  statement:
 *
 *    model_config_manager.go:311] Propagating selected model override to backend: label="Gemini 3.7 Flash (High)"
 *
 *  That is ephemeral by the forward-compatibility rule — upstream can reword it in
 *  any release. It is matched anyway because the alternative is no model at all
 *  for this provider, and there is precedent: classifyAntigravityDiagnostic already
 *  reads this same log for fatal-error classification.
 *
 *  Contained accordingly: ONE constant, matched loosely (the file/line prefix and
 *  the sentence's leading words are NOT part of the pattern), and a miss returns
 *  null so the caller records "no served model" — the same honest outcome as codex.
 *  It never throws and never fails a run. Note the captured value is a human LABEL
 *  ("Gemini 3.7 Flash (High)"), not a model id, so it will not string-equal a
 *  configured model without a measured provider-scoped label binding. */
export const AGY_MODEL_LABEL_RE = /selected model override to backend:\s*label="([^"]+)"/i;
