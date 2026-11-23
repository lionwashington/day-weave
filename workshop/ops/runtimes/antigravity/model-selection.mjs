// Model selection belongs to the ACP session, not the platform's message route.
// Only account-advertised Gemini IDs are usable; never substitute another model.
const geminiId = value => typeof value === 'string' && /^gemini[-.][a-z0-9._-]+$/i.test(value)
const failure = code => Object.assign(new Error(code), { code })

export function geminiSelection(options) {
  const candidates = (Array.isArray(options) ? options : []).filter(o =>
    o?.category === 'model' && o.type === 'select')
  if (candidates.length !== 1 || typeof candidates[0].id !== 'string' || !candidates[0].id)
    throw failure('model_selector_unavailable')
  const opt = candidates[0]
  const choices = [...new Set((Array.isArray(opt.options) ? opt.options : [])
    .flatMap(entry => Array.isArray(entry?.options) ? entry.options : [entry])
    .map(entry => entry?.value).filter(geminiId))]
  return { configId: opt.id, choices, current: choices.includes(opt.currentValue) ? opt.currentValue : null }
}

// setOption is the bound ACP session's setSessionConfigOption operation.
// Not specifying a model means inherit the *confirmed* current value, not the first item.
export async function selectGeminiModel(options, requested, setOption) {
  const initial = geminiSelection(options)
  const value = requested === undefined ? initial.current : requested
  if (!geminiId(value) || !initial.choices.includes(value)) throw failure('unsupported_gemini_model')
  if (initial.current === value) return { model: value, options }
  const changed = await setOption({ configId: initial.configId, value })
  const updated = geminiSelection(changed?.configOptions)
  if (updated.configId !== initial.configId || updated.current !== value) throw failure('model_not_confirmed')
  return { model: value, options: changed.configOptions }
}
