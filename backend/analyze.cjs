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

// Words said twice in a row ("the the") and short phrases repeated back to back.
function findRepetitions(transcript) {
  const tokens = tokenize(transcript)
  const found = []

  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i] === tokens[i - 1] && tokens[i].length > 1) {
      found.push({ type: 'word', text: tokens[i] })
    }
  }

  for (let i = 0; i + 3 < tokens.length; i++) {
    const a = tokens[i] + ' ' + tokens[i + 1]
    const b = tokens[i + 2] + ' ' + tokens[i + 3]
    if (a === b && tokens[i] !== tokens[i + 1]) {
      found.push({ type: 'phrase', text: a })
      i += 3
    }
  }

  return found
}

// words: [{ word, start, end }] in seconds, from the transcription API.
function findPauses(words, minGap = 1) {
  if (!Array.isArray(words) || words.length < 2) return []
  const pauses = []

  for (let i = 1; i < words.length; i++) {
    const gap = Number(words[i].start) - Number(words[i - 1].end)
    if (Number.isFinite(gap) && gap >= minGap) {
      pauses.push({
        afterWord: String(words[i - 1].word || '').trim(),
        atSecond: Math.round(Number(words[i - 1].end) * 10) / 10,
        seconds: Math.round(gap * 10) / 10,
      })
    }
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

async function aiGrammar(askAI, transcript) {
  const result = await askAI(
    'You are a kind English tutor. Reply with JSON only.',
    'Find real grammar mistakes in this spoken transcript. Ignore filler words, punctuation, ' +
      'and normal spoken-language style. Return JSON: {"issues":[{"original":"...","suggestion":"...","reason":"..."}]} ' +
      'with at most 6 issues, or {"issues":[]} if there are none.\n\nTranscript:\n' +
      clip(transcript, 6000)
  )
  const issues = Array.isArray(result && result.issues) ? result.issues : []
  return issues
    .filter((i) => i && i.original && i.suggestion)
    .slice(0, 6)
    .map((i) => ({
      original: String(i.original),
      suggestion: String(i.suggestion),
      reason: String(i.reason || ''),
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
  const repetitions = findRepetitions(transcript)

  // Pauses
  const hasTimings = Array.isArray(words) && words.length > 1
  const pauses = hasTimings ? findPauses(words, 1) : []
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
  penalties.pauses = minutes ? Math.min(10, Math.round((pauses.length / minutes) * 1.5)) : 0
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
  if (pauses.length > 0) tips.push('You had ' + pauses.length + ' long pause' + (pauses.length > 1 ? 's' : '') + ' (1 second or more). Short pauses are fine; long ones can lose the audience.')
  if (repetitions.length > 0) tips.push('You repeated words or phrases ' + repetitions.length + ' time' + (repetitions.length > 1 ? 's' : '') + '. Slow down to avoid stumbling.')
  if (grammar && grammar.length > 0) tips.push('Review the grammar suggestions below to polish your sentences.')
  if (tips.length === 0) tips.push('Nice work. No major issues found in this practice.')

  return {
    score,
    penalties,
    wordCount,
    pace,
    pauses: { count: pauses.length, longest: pauses.slice(0, 5), available: hasTimings },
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
      temperature: 0.2,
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
  makeGroqAsk,
  tokenize,
  findRepetitions,
  findPauses,
  paceInfo,
  localTopicMatch,
}
