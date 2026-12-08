import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export interface QuizQuestion {
  id: string;
  categoryId: string;
  categoryLabel: string;
  prompt: string;
  correct: string;
  distractors: [string, string, string];
}

export interface DrawnQuizQuestion {
  prompt: string;
  categoryLabel: string;
  choices: string[];
  correctIndex: number;
  correctAnswer: string;
}

const PREFIX_MAP: Array<[string, { id: string; label: string }]> = [
  ['01_', { id: 'drawings', label: 'DRAWINGS' }],
  ['02_', { id: 'interface', label: 'INTERFACE' }],
  ['03_', { id: 'modeling', label: 'MODELING' }],
  ['04_', { id: 'sketches', label: 'SKETCHES' }],
  ['05_', { id: 'printing', label: '3D PRINT' }],
];

function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function resolveQuestionsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cand1 = path.resolve(here, '../shared/questions');
  if (fs.existsSync(cand1)) return cand1;
  return path.resolve(process.cwd(), 'shared/questions');
}

const ALL_QUESTIONS: QuizQuestion[] = [];
const QUESTION_BY_ID = new Map<string, QuizQuestion>();
const QUESTIONS_BY_CAT = new Map<string, QuizQuestion[]>();
const playerDecks = new Map<string, string[]>();

function loadQuizBank() {
  const dir = resolveQuestionsDir();
  if (!fs.existsSync(dir)) {
    console.warn(`[quizBank] Questions directory missing: ${dir}`);
    return;
  }

  const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.txt')).sort();
  for (const file of files) {
    const match = PREFIX_MAP.find(([prefix]) => file.startsWith(prefix));
    const cat = match ? match[1] : { id: 'mixed', label: 'WILD MIX' };
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    const lines = raw.split(/\r?\n/);

    let lineNum = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      lineNum++;
      const parts = trimmed.split(';').map((s) => s.trim());
      if (parts.length < 5) continue;

      const q: QuizQuestion = {
        id: `${cat.id}_${lineNum}_${file}`,
        categoryId: cat.id,
        categoryLabel: cat.label,
        prompt: parts[0],
        correct: parts[1],
        distractors: [parts[2], parts[3], parts[4]],
      };
      ALL_QUESTIONS.push(q);
      QUESTION_BY_ID.set(q.id, q);
      const list = QUESTIONS_BY_CAT.get(cat.id) || [];
      list.push(q);
      QUESTIONS_BY_CAT.set(cat.id, list);
    }
  }

  console.log(`[quizBank] Loaded ${ALL_QUESTIONS.length} quiz questions across ${QUESTIONS_BY_CAT.size} categories`);
}

loadQuizBank();

export function getQuestionCount(): number {
  return ALL_QUESTIONS.length;
}

export function drawQuestionForPlayer(playerId: string, categoryId: string): DrawnQuizQuestion {
  const catPool = categoryId !== 'mixed' ? QUESTIONS_BY_CAT.get(categoryId) : undefined;
  const pool = catPool && catPool.length > 0 ? catPool : ALL_QUESTIONS;
  const deckKey = `${playerId}:${catPool && catPool.length > 0 ? categoryId : 'mixed'}`;

  let deck = playerDecks.get(deckKey);
  if (!deck || deck.length === 0) {
    deck = shuffleInPlace(pool.map((q) => q.id));
    playerDecks.set(deckKey, deck);
  }

  const qId = deck.pop()!;
  const q = QUESTION_BY_ID.get(qId) || ALL_QUESTIONS[0];
  const choices = shuffleInPlace([q.correct, ...q.distractors]);
  const correctIndex = choices.indexOf(q.correct);

  return {
    prompt: q.prompt,
    categoryLabel: categoryId === 'mixed' ? `WILD · ${q.categoryLabel}` : q.categoryLabel,
    choices,
    correctIndex,
    correctAnswer: q.correct,
  };
}

export function clearPlayerQuizDecks(playerId: string) {
  for (const key of playerDecks.keys()) {
    if (key.startsWith(`${playerId}:`)) {
      playerDecks.delete(key);
    }
  }
}
