import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { workflowGuide } from '../workshop/ops/runtimes/antigravity/workflow-guides.mjs'

async function skill(name) {
  const text = await readFile(new URL('../kb/skills/' + name + '.md', import.meta.url), 'utf8')
  return text.replace(/\s+/g, ' ')
}

test('mail distinguishes drafting from sending and checks the scope of replies', async () => {
  const doc = await skill('mail')
  assert.match(doc, /draft or review request, return the text without sending/i)
  assert.match(doc, /already authorized.+recipients.+attachments.+send once/i)
  assert.match(doc, /not been authorized, obtain permission/i)
  assert.match(doc, /do not expand a reply to reply all without authority/i)
  assert.doesNotMatch(doc, /always confirm|confirm before sending|confirm, then send/i)
})

test('calendar distinguishes authorized changes from proposals and ambiguous series', async () => {
  const doc = await skill('calendar')
  assert.match(doc, /clear and authorized, proceed without asking again/i)
  assert.match(doc, /single occurrence versus recurring series/i)
  assert.match(doc, /propose a time does not authorize a write/i)
  assert.match(doc, /authorization for any change outside the approved scope/i)
  assert.doesNotMatch(doc, /always confirm|confirm before (?:creating|updating|deleting)/i)
})

test('daily brief follows the designated rule source and the active board, read-only', async () => {
  const doc = await skill('daily-brief')
  assert.doesNotMatch(doc, /and .rules. through KB|topics\/rules\.md/i)
  assert.match(doc, /workspace designates a root .RULES\.md./)
  assert.match(doc, /active board determines open tasks/i)
  assert.match(doc, /do not contact external parties, submit, pay or book/i)
})

test('workspace authorization does not remove gateway approval requirements', () => {
  for (const name of ['mail', 'calendar']) {
    const context = {hasTool: () => true}
    assert.match(workflowGuide(name, context), /separate local approval/i)
    assert.match(workflowGuide(name, {...context, permissions: 'codex'}), /specifically instructed/i)
  }
})
