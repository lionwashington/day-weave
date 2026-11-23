import test from 'node:test'
import assert from 'node:assert/strict'
import { geminiSelection, selectGeminiModel } from '../workshop/ops/runtimes/antigravity/model-selection.mjs'

const opts = currentValue => [{ id: 'selector', type: 'select', category: 'model', currentValue,
  options: [{ value: 'other-agent' }, { group: 'available', options: [
    { value: 'gemini-fixture-a' }, { value: 'gemini-fixture-b' }, { value: 'gemini-fixture-a' },
  ] }] }]
const never = () => assert.fail('must not send an ACP settings request')
test('native choices only; preserve order, remove duplicates, inherit without RPC', async () => {
  const options = opts('gemini-fixture-b')
  assert.deepEqual(geminiSelection(options).choices, ['gemini-fixture-a', 'gemini-fixture-b'])
  assert.equal((await selectGeminiModel(options, undefined, never)).model, 'gemini-fixture-b')
})
test('explicit model updates the session once and requires matching readback', async () => {
  let calls = 0
  const changed = await selectGeminiModel(opts('gemini-fixture-a'), 'gemini-fixture-b', async req => {
    assert.deepEqual(req, { configId: 'selector', value: 'gemini-fixture-b' }); calls++
    return { configOptions: opts(req.value) }
  })
  assert.equal(changed.model, 'gemini-fixture-b'); assert.equal(calls, 1)
  await assert.rejects(selectGeminiModel(opts('gemini-fixture-a'), 'gemini-fixture-b',
    () => ({ configOptions: opts('gemini-fixture-a') })), { code: 'model_not_confirmed' })
})
test('never substitutes for an unknown, non-Gemini or missing current model', async () => {
  for (const desired of [undefined, null, '', 'other-agent', 'gemini-not-advertised'])
    await assert.rejects(selectGeminiModel(opts('other-agent'), desired, never), { code: 'unsupported_gemini_model' })
})
test('ambiguous or missing model selector is an explicit error', () => {
  for (const spec of [[], [...opts('a'), ...opts('b')], undefined])
    assert.throws(() => geminiSelection(spec), { code: 'model_selector_unavailable' })
})
