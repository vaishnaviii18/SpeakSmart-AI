const assert = require('assert')
const a = require('./analyze.cjs')

;(async () => {
  // tokenize / repetition
  assert.deepStrictEqual(a.tokenize("Hello, it's me!"), ['hello', "it's", 'me'])
  const reps = a.findRepetitions('I think the the plan is good and we go we go home')
  assert.ok(reps.some((r) => r.text === 'the'))
  assert.ok(reps.some((r) => r.type === 'phrase' && r.text === 'we go'))
  assert.strictEqual(a.findRepetitions('a clean sentence with no repeats').length, 0)

  // pauses
  const words = [
    { word: 'Hello', start: 0, end: 0.5 },
    { word: 'everyone', start: 0.6, end: 1.2 },
    { word: 'today', start: 3.0, end: 3.4 }, // 1.8s gap
    { word: 'we', start: 3.5, end: 3.7 },
  ]
  const p = a.findPauses(words)
  assert.strictEqual(p.length, 1)
  assert.strictEqual(p[0].seconds, 1.8)
  assert.strictEqual(p[0].afterWord, 'everyone')
  assert.deepStrictEqual(a.findPauses([]), [])
  assert.deepStrictEqual(a.findPauses(undefined), [])

  // pace
  assert.strictEqual(a.paceInfo(150, 60).label, 'good')
  assert.strictEqual(a.paceInfo(60, 60).label, 'slow')
  assert.strictEqual(a.paceInfo(220, 60).label, 'fast')
  assert.strictEqual(a.paceInfo(10, 2), null)

  // local topic match
  const doc = 'Solar energy panels convert sunlight into electricity. Solar panels reduce carbon emissions and electricity costs. Wind turbines and batteries store renewable energy for homes and industry. Renewable energy lowers emissions across industry.'
  const good = a.localTopicMatch(doc, 'Today I explain how solar panels convert sunlight into electricity and how batteries store renewable energy, reducing emissions and costs for industry and homes.')
  const bad = a.localTopicMatch(doc, 'My favourite dish is pasta with cheese and tomatoes, and I cook it every weekend.')
  assert.ok(good.score > bad.score, `good ${good.score} bad ${bad.score}`)
  assert.ok(bad.score < 40)
  assert.strictEqual(a.localTopicMatch('too short', 'x'), null)

  // analyzeSpeech: no AI, no timings, no document
  const r1 = await a.analyzeSpeech({ transcript: 'This is a short speech about nothing in particular and it has enough words to count properly.' })
  assert.ok(r1.score <= 100 && r1.score >= 0)
  assert.strictEqual(r1.grammar.available, false)
  assert.strictEqual(r1.topicMatch, null)
  assert.strictEqual(r1.pauses.available, false)

  // analyzeSpeech: full with mock AI
  let calls = 0
  const askAI = async (system, user) => {
    calls++
    if (user.includes('grammar')) return { issues: [{ original: 'He go', suggestion: 'He goes', reason: 'subject-verb agreement' }] }
    return { score: 30, covered: ['solar panels'], missed: ['wind', 'batteries'] }
  }
  const r2 = await a.analyzeSpeech({
    documentText: doc,
    transcript: 'He go to the the market and we talk about food and many other things for a while today okay.',
    words,
    durationSeconds: 30,
    fillerCount: 3,
    askAI,
  })
  assert.strictEqual(calls, 2)
  assert.strictEqual(r2.grammar.issues.length, 1)
  assert.strictEqual(r2.topicMatch.warning, 'off-topic')
  assert.ok(r2.penalties.topic > 0 && r2.penalties.grammar === 3)
  assert.ok(r2.pauses.count === 1)
  assert.ok(r2.score < r1.score)

  // AI failure falls back safely
  const r3 = await a.analyzeSpeech({
    documentText: doc,
    transcript: 'Solar panels convert sunlight into electricity and batteries store renewable energy for industry and homes every day.',
    askAI: async () => { throw new Error('boom') },
  })
  assert.strictEqual(r3.topicMatch.method, 'keywords')
  assert.strictEqual(r3.grammar.available, false)
  assert.ok(r3.notes.length >= 1)

  // makeGroqAsk without key
  assert.strictEqual(a.makeGroqAsk(''), null)

  console.log('all tests passed, scores:', r1.score, r2.score, r3.score)
})().catch((e) => { console.error('FAIL', e); process.exit(1) })
