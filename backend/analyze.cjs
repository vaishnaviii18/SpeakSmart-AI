'use strict'

// SpeakSmart AI: deeper speech analysis.
// Works on top of the existing feedback.js. Everything here is optional:
// if there are no word timings, pauses are skipped; if there is no AI key,
// grammar is skipped and topic match uses a simple keyword comparison.

const STOPWORDS = new Set((
  'a an the and or but if then else of to in on at by for with from as is are was were be been being ' +
  'this that these those it its i you he she we they them his her our your their my me us do does did ' +
  'have has had not no yes so than too very can could should would will just about into over under also ' +
  'there here what which who whom when where why how all any each more most other some such only own same'
).split(' '))

function tokenize(text) {
  return (String(text || '').toLowerCase().match(/[a-z']+/g) || []).map((w) =>
    w.replace(/^'+|'+$/g, '')
  ).filter(Boolean)
}

function stem(word) {
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y'
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

// Repeated words and phrases. Uses the timed words when available so each
// repeat can show where it happened; otherwise falls back to the transcript.
function findRepetitions(transcript, words) {
  const timed =
    Array.isArray(words) && words.length > 1 && words.length >= tokenize(transcript).length * 0.8
  const items = timed
    ? words
        .map((w) => ({ t: tokenize(w.word)[0], at: Number(w.start) }))
        .filter((w) => w.t)
    : tokenize(transcript).map((t) => ({ t, at: null }))
  const tokens = items.map((i) => i.t)
  const found = []
  const used = new Set()
  const stamp = (i) => (items[i].at !== null && Number.isFinite(items[i].at) ? Math.round(items[i].at * 10) / 10 : null)

  // Phrases of 3, then 2 words repeated back to back ("I think I think")
  for (const size of [3, 2]) {
    for (let i = 0; i + size * 2 <= tokens.length; i++) {
      if ([...Array(size * 2).keys()].some((k) => used.has(i + k))) continue
      let same = true
      for (let k = 0; k < size; k++) if (tokens[i + k] !== tokens[i + size + k]) same = false
      const allSame = tokens.slice(i, i + size).every((t) => t === tokens[i])
      if (same && !allSame) {
        found.push({ type: 'phrase', text: tokens.slice(i, i + size).join(' '), at: stamp(i) })
        for (let k = 0; k < size * 2; k++) used.add(i + k)
        i += size * 2 - 1
      }
    }
  }

  // The same word twice in a row ("the the"), including one word in between ("we, um, we")
  for (let i = 1; i < tokens.length; i++) {
    if (used.has(i) || used.has(i - 1)) continue
    if (tokens[i] === tokens[i - 1] && tokens[i].length > 1) {
      found.push({ type: 'word', text: tokens[i], at: stamp(i - 1) })
      used.add(i); used.add(i - 1)
    }
  }
  for (let i = 2; i < tokens.length; i++) {
    if (used.has(i) || used.has(i - 2)) continue
    if (tokens[i] === tokens[i - 2] && tokens[i].length > 1 && STOPWORDS.has(tokens[i]) &&
        tokens[i - 1] !== tokens[i] && ['um', 'uh', 'umm', 'like', 'so', 'okay'].includes(tokens[i - 1])) {
      found.push({ type: 'word', text: tokens[i], at: stamp(i - 2) })
      used.add(i); used.add(i - 2)
    }
  }

  // A meaningful word used too often (4+ times and 4+ letters, not a common word)
  const counts = {}
  tokens.forEach((t) => {
    if (t.length >= 5 && !STOPWORDS.has(t)) counts[stem(t)] = (counts[stem(t)] || 0) + 1
  })
  const limit = Math.max(4, Math.ceil(tokens.length / 40))
  Object.entries(counts)
    .filter(([, n]) => n >= limit)
    .sort((x, y) => y[1] - x[1])
    .slice(0, 2)
    .forEach(([w, n]) => found.push({ type: 'overused', text: w + ' (said ' + n + ' times)', at: null }))

  return found.sort((x, y) => (x.at === null) - (y.at === null) || x.at - y.at)
}

// words: [{ word, start, end }] in seconds, from the transcription API.
// A gap of 0.6s or more between two words counts as a pause. Gaps that fall at
// the end of a sentence are marked "natural" because those are good pauses.
function findPauses(words, minGap = 0.6) {
  if (!Array.isArray(words) || words.length < 2) return []
  const pauses = []

  for (let i = 1; i < words.length; i++) {
    const gap = Number(words[i].start) - Number(words[i - 1].end)
    if (!Number.isFinite(gap) || gap < minGap) continue
    const before = String(words[i - 1].word || '').trim()
    const after = String(words[i].word || '').trim()
    const endsSentence = /[.!?]$/.test(before)
    pauses.push({
      afterWord: before.replace(/[.,!?;:]+$/, ''),
      beforeWord: after.replace(/^[.,!?;:]+/, ''),
      atSecond: Math.round(Number(words[i - 1].end) * 10) / 10,
      seconds: Math.round(gap * 10) / 10,
      kind: endsSentence ? 'natural' : 'mid-sentence',
      severity: gap >= 2 ? 'long' : gap >= 1 ? 'medium' : 'short',
    })
  }

  return pauses.sort((a, b) => b.seconds - a.seconds)
}

function paceInfo(wordCount, durationSeconds) {
  if (!durationSeconds || durationSeconds < 5) return null
  const wpm = Math.round(wordCount / (durationSeconds / 60))
  let label = 'good'
  if (wpm < 100) label = 'slow'
  else if (wpm > 170) label = 'fast'
  return { wordsPerMinute: wpm, label }
}

// Simple, no-AI comparison: how many of the document's key terms were spoken.
function localTopicMatch(documentText, transcript) {
  const docTokens = tokenize(documentText)
    .filter((w) => w.length > 3 && !STOPWORDS.has(w))
    .map(stem)

  if (docTokens.length < 10) return null

  const freq = new Map()
  docTokens.forEach((w) => freq.set(w, (freq.get(w) || 0) + 1))

  const keywords = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(([w]) => w)

  const spoken = new Set(tokenize(transcript).map(stem))
  const covered = keywords.filter((k) => spoken.has(k))
  const missed = keywords.filter((k) => !spoken.has(k))

  return {
    score: Math.round((covered.length / keywords.length) * 100),
    covered: covered.slice(0, 8),
    missed: missed.slice(0, 8),
    method: 'keywords',
  }
}

function clip(text, max) {
  const s = String(text || '')
  return s.length > max ? s.slice(0, max) : s
}

function normalizeText(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim()
}

async function aiGrammar(askAI, transcript) {
  const result = await askAI(
    'You are a strict but fair English grammar checker for SPOKEN English. Reply with JSON only.',
    'Check the transcript below for real grammar mistakes only: wrong verb tense, subject-verb ' +
      'agreement, wrong or missing articles (a/an/the), wrong prepositions, wrong word forms, plural errors, ' +
      'and broken sentence structure. Do NOT report: filler words, repeated words, missing punctuation or ' +
      'capital letters, contractions, casual spoken style, or style preferences. ' +
      'Rules: "original" must be copied EXACTLY, word for word, from the transcript (the shortest ' +
      'phrase that contains the mistake, 2 to 8 words). "suggestion" is the corrected version of that same phrase. ' +
      '"reason" is one short plain sentence. Only report mistakes you are sure about. ' +
      'Return JSON: {"issues":[{"original":"...","suggestion":"...","reason":"..."}]} ' +
      'with at most 8 issues, or {"issues":[]} if there are none.\n\nTranscript:\n' +
      clip(transcript, 6000)
  )
  const issues = Array.isArray(result && result.issues) ? result.issues : []
  const flat = normalizeText(transcript)
  const seen = new Set()
  return issues
    .filter((i) => i && i.original && i.suggestion)
    .filter((i) => normalizeText(i.original) !== normalizeText(i.suggestion))
    // Keep only quotes that really appear in what she said (drops invented mistakes).
    .filter((i) => flat.includes(normalizeText(i.original)))
    .filter((i) => {
      const key = normalizeText(i.original)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 8)
    .map((i) => ({
      original: String(i.original).trim(),
      suggestion: String(i.suggestion).trim(),
      reason: String(i.reason || '').trim(),
    }))
}

async function aiTopic(askAI, documentText, transcript) {
  const result = await askAI(
    'You compare a speech with its source document. Reply with JSON only.',
    'Score from 0 to 100 how well the spoken transcript covers the main points of the document. ' +
      'Return JSON: {"score":number,"covered":["short point"],"missed":["short point"]} ' +
      'with at most 5 items in each list.\n\nDocument:\n' +
      clip(documentText, 6000) +
      '\n\nTranscript:\n' +
      clip(transcript, 6000)
  )
  const score = Number(result && result.score)
  if (!Number.isFinite(score)) return null
  return {
    score: Math.max(0, Math.min(100, Math.round(score))),
    covered: (Array.isArray(result.covered) ? result.covered : []).slice(0, 5).map(String),
    missed: (Array.isArray(result.missed) ? result.missed : []).slice(0, 5).map(String),
    method: 'ai',
  }
}

async function analyzeSpeech({
  documentText = '',
  transcript = '',
  words = [],
  durationSeconds = 0,
  fillerCount = 0,
  askAI = null,
} = {}) {
  const wordCount = tokenize(transcript).length
  const notes = []

  // Repetition
  const repetitions = findRepetitions(transcript, words)

  // Pauses
  const hasTimings = Array.isArray(words) && words.length > 1
  const allPauses = hasTimings ? findPauses(words, 0.6) : []
  // Pauses at the end of a sentence are good delivery, so only mid-sentence ones count against the score.
  const pauses = allPauses.filter((p) => p.kind === 'mid-sentence')
  const naturalPauses = allPauses.length - pauses.length
  const timedDuration =
    durationSeconds || (hasTimings ? Number(words[words.length - 1].end) : 0)

  // Pace
  const pace = paceInfo(wordCount, timedDuration)

  // Grammar (AI only)
  let grammar = null
  if (askAI && wordCount >= 15) {
    try {
      grammar = await aiGrammar(askAI, transcript)
    } catch (error) {
      notes.push('Grammar check was unavailable this time.')
    }
  }

  // Topic match
  let topicMatch = null
  if (documentText && documentText.trim()) {
    if (askAI) {
      try {
        topicMatch = await aiTopic(askAI, documentText, transcript)
      } catch (error) {
        notes.push('AI topic check was unavailable, so a simple keyword check was used.')
      }
    }
    if (!topicMatch) topicMatch = localTopicMatch(documentText, transcript)
  }

  let topicWarning = null
  if (topicMatch) {
    if (topicMatch.score < 40) topicWarning = 'off-topic'
    else if (topicMatch.score < 70) topicWarning = 'partial'
  }

  // Score (starts at 100, each area can only take away its own maximum)
  let score = 100
  const penalties = {}

  const fillerPer100 = wordCount ? (fillerCount / wordCount) * 100 : 0
  penalties.fillers = Math.min(15, Math.round(fillerPer100 * 2))

  penalties.pace = 0
  if (pace) {
    if (pace.wordsPerMinute < 100) penalties.pace = Math.min(10, Math.round((100 - pace.wordsPerMinute) / 4))
    else if (pace.wordsPerMinute > 170) penalties.pace = Math.min(10, Math.round((pace.wordsPerMinute - 170) / 4))
  }

  const minutes = timedDuration ? timedDuration / 60 : 0
  penalties.pauses = minutes
    ? Math.min(10, Math.round((pauses.reduce((sum, p) => sum + (p.severity === 'long' ? 2 : p.severity === 'medium' ? 1 : 0.5), 0) / minutes) * 1.5))
    : 0
  penalties.repetition = Math.min(10, repetitions.length * 2)
  penalties.grammar = grammar ? Math.min(15, grammar.length * 3) : 0
  penalties.topic = topicMatch && topicMatch.score < 70
    ? Math.round(((70 - topicMatch.score) / 70) * 40)
    : 0

  Object.values(penalties).forEach((p) => { score -= p })
  score = Math.max(0, Math.min(100, score))

  // Plain-language tips
  const tips = []
  if (topicWarning === 'off-topic') tips.push('Your speech covered very little of your document. Practise sticking to its main points.')
  else if (topicWarning === 'partial') tips.push('You covered some of your document but missed key points. Check the list of missed points below.')
  if (pace && pace.label === 'fast') tips.push('You spoke quickly. Slow down a little so the audience can follow.')
  if (pace && pace.label === 'slow') tips.push('Your pace was slow. Try to keep a steadier, more energetic flow.')
  if (pauses.length > 0) tips.push('You had ' + pauses.length + ' pause' + (pauses.length > 1 ? 's' : '') + ' in the middle of sentences (0.6 seconds or more). Pausing between sentences is good; stopping mid-sentence can sound unsure.')
  if (repetitions.length > 0) tips.push('You repeated words or phrases ' + repetitions.length + ' time' + (repetitions.length > 1 ? 's' : '') + '. Slow down to avoid stumbling.')
  if (grammar && grammar.length > 0) tips.push('Review the grammar suggestions below to polish your sentences.')
  if (tips.length === 0) tips.push('Nice work. No major issues found in this practice.')

  return {
    score,
    penalties,
    wordCount,
    pace,
    pauses: { count: pauses.length, naturalCount: naturalPauses, longest: pauses.slice(0, 5), available: hasTimings },
    repetitions: { count: repetitions.length, examples: repetitions.slice(0, 5) },
    grammar: grammar === null ? { available: false, issues: [] } : { available: true, issues: grammar },
    topicMatch: topicMatch ? { ...topicMatch, warning: topicWarning } : null,
    tips,
    notes,
  }
}

// Builds the AI helper used for grammar and topic checks (Groq, same key as transcription).
function makeGroqAsk(apiKey) {
  if (!apiKey) return null
  const OpenAIModule = require('openai')
  const OpenAI = OpenAIModule.default || OpenAIModule
  const client = new OpenAI({
    apiKey,
    baseURL: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
  })

  return async function askAI(system, user) {
    const response = await client.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    })
    return JSON.parse(response.choices[0].message.content)
  }
}

module.exports = {
  analyzeSpeech,
  normalizeText,
  makeGroqAsk,
  tokenize,
  findRepetitions,
  findPauses,
  paceInfo,
  localTopicMatch,
}
