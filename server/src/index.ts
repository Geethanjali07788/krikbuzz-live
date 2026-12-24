import express, { Request, Response, NextFunction } from 'express';
import http from 'http';
import path from 'path';
import { WebSocketServer, WebSocket } from 'ws';
import { Pool } from 'pg';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { GoogleGenerativeAI } from '@google/generative-ai';
import Redis from 'ioredis';

dotenv.config();

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const JWT_SECRET = process.env.JWT_SECRET || 'krikbuzz_secret_2026';
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');
const geminiModel = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

// --- Types ---
interface AuthUser {
  id: number;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

interface AuthRequest extends Request {
  user?: AuthUser;
}

interface TrackedSocket extends WebSocket {
  matchId?: string;
  replaying?: boolean;
  liveBuffer?: any[];
}

// --- Auth Middleware ---
const authenticate = (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const token = authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Invalid token' });
    const payload = jwt.verify(token, JWT_SECRET);
    if (
      typeof payload !== 'object' ||
      payload === null ||
      typeof payload.id !== 'number' ||
      typeof payload.email !== 'string' ||
      typeof payload.name !== 'string' ||
      (payload.role !== 'fan' && payload.role !== 'admin')
    ) {
      return res.status(401).json({ error: 'Invalid token' });
    }
    req.user = {
      id: payload.id,
      email: payload.email,
      name: payload.name,
      role: payload.role,
    };
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
};

const requireAdmin = (req: AuthRequest, res: Response, next: NextFunction) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin role required' });
  }
  next();
};

// --- Helper: Bucket & Scorecard ---
const getBucketIndex = (runs: number): number => {
  if (runs <= 5) return 0;
  if (runs <= 10) return 1;
  return 2;
};

const bucketNames = ['0-5', '6-10', '11+'];

const formatOvers = (legalBalls: number): string => {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
};

interface DemoDelivery {
  batter: string;
  bowler: string;
  runs: number;
  extra_type: string | null;
  is_wicket: boolean;
  wicket_type: string | null;
  commentary: string;
}

const demoDeliveries: DemoDelivery[] = [
  { batter: 'A. Sharma', bowler: 'J. Hazlewood', runs: 1, extra_type: null, is_wicket: false, wicket_type: null, commentary: 'Worked into the leg side for a quick single.' },
  { batter: 'R. Gaikwad', bowler: 'J. Hazlewood', runs: 0, extra_type: null, is_wicket: false, wicket_type: null, commentary: 'A good length delivery, defended back to the bowler.' },
  { batter: 'R. Gaikwad', bowler: 'J. Hazlewood', runs: 4, extra_type: null, is_wicket: false, wicket_type: null, commentary: 'Cracked through the covers for four!' },
  { batter: 'A. Sharma', bowler: 'P. Cummins', runs: 1, extra_type: null, is_wicket: false, wicket_type: null, commentary: 'Dropped into the gap and they hurry through for one.' },
  { batter: 'A. Sharma', bowler: 'P. Cummins', runs: 1, extra_type: 'wide', is_wicket: false, wicket_type: null, commentary: 'A little too wide outside off; called wide.' },
  { batter: 'R. Gaikwad', bowler: 'P. Cummins', runs: 6, extra_type: null, is_wicket: false, wicket_type: null, commentary: 'Picked up over deep midwicket for six!' },
  { batter: 'A. Sharma', bowler: 'A. Zampa', runs: 0, extra_type: null, is_wicket: true, wicket_type: 'bowled', commentary: 'Bowled him! The stumps are disturbed.' },
];

const toMatchPayload = (row: Record<string, unknown>) => {
  const runs = Number(row.runs) || 0;
  const wickets = Number(row.wickets) || 0;
  const legalBalls = Number(row.legal_balls) || 0;

  return {
    ...row,
    id: String(row.id),
    team_a: String(row.team_a ?? row.team1 ?? 'Home'),
    team_b: String(row.team_b ?? row.team2 ?? 'Away'),
    runs,
    wickets,
    legal_balls: legalBalls,
    overs: formatOvers(legalBalls),
    runRate: legalBalls > 0 ? Number(((runs / legalBalls) * 6).toFixed(2)) : 0,
    target: row.target ?? null,
  };
};

// --- 1. Health Endpoint ---
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/auth/signup', async (req, res) => {
  const { email, password, name } = req.body;
  if (!email || !password || !name) {
    return res.status(400).json({ error: 'email, password, and name required' });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    const role = email.toLowerCase().includes('admin') ? 'admin' : 'fan';
    const result = await pool.query(
      'INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id, email, name, role',
      [name, email.toLowerCase(), hash, role]
    );
    const user = result.rows[0];
    const token = jwt.sign(user, JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ token, user });
  } catch (err: any) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Email already exists' });
    }
    res.status(500).json({ error: 'Signup failed' });
  }
  });

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password required' });
  }
  try {
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
    const dbUser = result.rows[0];
    if (!dbUser || !(await bcrypt.compare(password, dbUser.password_hash))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const user: AuthUser = { id: dbUser.id, email: dbUser.email, name: dbUser.name, role: dbUser.role };
    const token = jwt.sign(user, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user });
  } catch {
    res.status(500).json({ error: 'Login failed' });
  }
});

// --- 3. Matches & Balls Endpoints ---
app.get('/api/matches', async (_req, res) => {
  const result = await pool.query('SELECT * FROM matches ORDER BY id ASC');
  const matches = result.rows.map((match) => toMatchPayload(match));
  res.json({ matches });
});
app.get('/api/matches/:id/balls', async (req, res) => {
  const { id } = req.params;
  const since = parseInt((req.query.since as string) || '0', 10) || 0;
  const result = await pool.query(
    'SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC',
    [id, since]
  );
  res.json({ balls: result.rows });
});
app.post('/api/matches/:id/predictions', authenticate, async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const { innings, over, bucket } = req.body;
  if (!['0-5', '6-10', '11+'].includes(bucket) || typeof innings !== 'number' || typeof over !== 'number') {
    return res.status(400).json({ error: 'Valid innings, over, and bucket (0-5, 6-10, 11+) required' });
  }
  const matchRes = await pool.query('SELECT * FROM matches WHERE id = $1', [id]);
  const match = matchRes.rows[0];
  if (!match) return res.status(404).json({ error: 'Match not found' });

  const currentOverStarted = Math.floor(match.legal_balls / 6) + 1;
  if (match.innings > innings || (match.innings === innings && over <= currentOverStarted)) {
    return res.status(400).json({ error: 'Predictions locked for current or past overs' });
  }

  try {
    const ins = await pool.query(
      'INSERT INTO predictions (user_id, match_id, innings, over_num, bucket) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [req.user!.id, id, innings, over, bucket]
    );
    res.status(201).json({ prediction: ins.rows[0] });
  } catch (err: any) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Already predicted for this over' });
    }
    res.status(500).json({ error: 'Prediction failed' });
  }
});

app.get('/api/matches/:id/leaderboard', async (req, res) => {
  const { id } = req.params;
  const result = await pool.query(
    `SELECT u.id, u.name, COALESCE(SUM(p.points), 0)::int AS points, COUNT(p.id)::int AS predictions_count
     FROM users u
     LEFT JOIN predictions p ON u.id = p.user_id AND p.match_id = $1
     GROUP BY u.id, u.name
     ORDER BY points DESC, u.id ASC
     LIMIT 25`,
    [id]
  );
  res.json({ leaderboard: result.rows });
});

// --- 5. Fan Chat (Rate Limit + AI Moderation) ---
const chatTimestamps = new Map<number, number[]>();
const bannedWords = ['fuck', 'shit', 'bitch', 'asshole', 'bastard', 'idiot', 'stupid', 'mc', 'bc', 'chutiya', 'madarchod', 'behenchod'];

app.get('/api/matches/:id/chat', async (req, res) => {
  const result = await pool.query(
    'SELECT * FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT 50',
    [req.params.id]
  );
  res.json({ messages: result.rows.reverse() });
});

app.post('/api/matches/:id/chat', authenticate, async (req: AuthRequest, res: Response) => {
  const id = req.params.id;
  if (typeof id !== 'string') return res.status(400).json({ error: 'Invalid match id' });
  const { text } = req.body;
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Message text required' });
  }
  const now = Date.now();
  const userId = req.user!.id;
  const recent = (chatTimestamps.get(userId) || []).filter((t) => now - t < 10000);
  if (recent.length >= 5) {
    return res.status(429).json({ error: 'Rate limit exceeded: max 5 messages per 10 seconds' });
  }

  // Fast keyword check + AI moderation
  if (bannedWords.some((word) => new RegExp('\\b' + word + '\\b', 'i').test(text))) {
    return res.status(422).json({ error: 'Message blocked by moderation policy' });
  }

  try {
    const modPrompt = `You are a strict sports chat moderator. Reply ONLY with "SAFE" or "UNSAFE". Mark UNSAFE if the message contains hate speech, slurs, harassment, threats, profanity, or spam.\nMessage: "${text.replace(/"/g, "'")}"`;
    const modRes = await geminiModel.generateContent(modPrompt);
    if (modRes.response.text().trim().toUpperCase().includes('UNSAFE')) {
      return res.status(422).json({ error: 'Message blocked by AI moderation' });
    }
  } catch {
    // Fallback to keyword filter if Gemini rate-limited
  }
  recent.push(now);
  chatTimestamps.set(userId, recent);

  const saved = await pool.query(
    'INSERT INTO chat_messages (match_id, user_id, user_name, text) VALUES ($1, $2, $3, $4) RETURNING *',
    [id, userId, req.user!.name, text.trim()]
  );
  const msg = saved.rows[0];
  broadcastToMatch(id, { type: 'chat', message: msg });
  res.status(201).json({ message: msg });
});

// --- 6. Grounded "Ask the Match" ---
app.post('/api/matches/:id/ask', async (req, res) => {
  const { id } = req.params;
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (!question) return res.status(400).json({ error: 'question required' });

  const matchRes = await pool.query('SELECT * FROM matches WHERE id = $1', [id]);
  const match = matchRes.rows[0];
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const ballsRes = await pool.query(
    'SELECT seq, innings, over_num, ball_in_over, batter, bowler, runs, extra_type, is_wicket, wicket_type, commentary FROM balls WHERE match_id = $1 ORDER BY seq ASC',
    [id]
  );
  const balls = ballsRes.rows;

  // Deterministic aggregation so LLM never hallucinates stats
  const batterStats: Record<string, { runs: number; balls: number; fours: number; sixes: number; out: boolean }> = {};
  const bowlerStats: Record<string, { runs: number; balls: number; wickets: number }> = {};

  for (const b of balls) {
    const batter = batterStats[b.batter] ?? (batterStats[b.batter] = { runs: 0, balls: 0, fours: 0, sixes: 0, out: false });
    const bowler = bowlerStats[b.bowler] ?? (bowlerStats[b.bowler] = { runs: 0, balls: 0, wickets: 0 });

    const isLegal = !b.extra_type || (b.extra_type !== 'wide' && b.extra_type !== 'noball');
    if (b.extra_type !== 'wide') {
      batter.runs += b.runs;
      if (isLegal) batter.balls += 1;
      if (b.runs === 4) batter.fours += 1;
      if (b.runs === 6) batter.sixes += 1;
    }
    if (b.is_wicket) batter.out = true;

    bowler.runs += b.runs;
    if (isLegal) bowler.balls += 1;
    if (b.is_wicket && b.wicket_type !== 'run out') bowler.wickets += 1;
  }

  const fallbackAnswer = (): string => {
    const unavailable = "I don't have enough match data to answer that.";
    const normalizedQuestion = question.toLowerCase();
    const matchRuns = Number(match.runs) || 0;
    const matchWickets = Number(match.wickets) || 0;
    const legalBalls = Math.max(0, Math.floor(Number(match.legal_balls) || 0));
    const overs = formatOvers(legalBalls);
    const runRate = legalBalls > 0 ? (matchRuns * 6) / legalBalls : null;

    const leadingBatter = Object.entries(batterStats)
      .sort((a, b) => b[1].runs - a[1].runs || a[0].localeCompare(b[0]))[0];
    const leadingBowler = Object.entries(bowlerStats)
      .sort((a, b) => b[1].wickets - a[1].wickets || a[0].localeCompare(b[0]))[0];
    const asksTopScorer = /\b(?:top|leading|highest)\s+scorer\b|\bmost runs\b|\bwho scored (?:the )?most\b|\bwho(?:'s| is) leading the scor(?:e|ing)\b/.test(normalizedQuestion);
    const asksTopWicketTaker = /\b(?:top|leading|highest|most)\s+(?:wicket[- ]?)?taker\b|\bmost wickets?\b|\bwho(?:'s| is) taking (?:the )?most wickets?\b|\bbest bowler\b/.test(normalizedQuestion);

    if (asksTopScorer) {
      return leadingBatter
        ? `${leadingBatter[0]} is the top scorer with ${leadingBatter[1].runs} runs.`
        : unavailable;
    }

    if (asksTopWicketTaker) {
      return leadingBowler
        ? `${leadingBowler[0]} is the leading wicket-taker with ${leadingBowler[1].wickets} wickets.`
        : unavailable;
    }

    const matchingBatter = Object.entries(batterStats)
      .find(([name]) => normalizedQuestion.includes(name.toLowerCase()));
    const matchingBowler = Object.entries(bowlerStats)
      .find(([name]) => normalizedQuestion.includes(name.toLowerCase()));
    const asksBowling = /\b(?:bowler|bowling|wickets?|economy|conceded)\b/.test(normalizedQuestion);
    const asksBatting = /\b(?:batter|batsman|batting|runs?|strike rate|fours|sixes)\b/.test(normalizedQuestion);

    const describeBatter = ([name, stats]: [string, typeof batterStats[string]]) => {
      const strikeRate = stats.balls > 0 ? `, strike rate ${(stats.runs * 100 / stats.balls).toFixed(2)}` : '';
      return `${name} has scored ${stats.runs} runs from ${stats.balls} balls${strikeRate}, with ${stats.fours} fours and ${stats.sixes} sixes.`;
    };
    const describeBowler = ([name, stats]: [string, typeof bowlerStats[string]]) => {
      const economy = stats.balls > 0 ? `, economy ${(stats.runs * 6 / stats.balls).toFixed(2)}` : '';
      return `${name} has taken ${stats.wickets} wickets and conceded ${stats.runs} runs in ${formatOvers(stats.balls)} overs${economy}.`;
    };

    if (matchingBatter || matchingBowler) {
      if (asksBowling && matchingBowler) return describeBowler(matchingBowler);
      if (asksBatting && matchingBatter) return describeBatter(matchingBatter);
      if (matchingBatter && matchingBowler) {
        return `${describeBatter(matchingBatter)} ${describeBowler(matchingBowler)}`;
      }
      if (matchingBatter) return describeBatter(matchingBatter);
      if (matchingBowler) return describeBowler(matchingBowler);
    }

    const rateTarget = normalizedQuestion.match(/\b([a-z][\w.'-]*)['’]s\s+(?:run[\s-]?rate|scoring rate)\b|\b(?:run[\s-]?rate|scoring rate)\s+(?:of|for)\s+(?:the\s+)?([a-z][\w.'-]*)/);
    if (/\brun[\s-]?rate\b|\bscoring rate\b/.test(normalizedQuestion)) {
      const target = rateTarget?.[1] || rateTarget?.[2];
      const teamNames = [match.team_a, match.team_b, match.team1, match.team2]
        .filter((name): name is string => typeof name === 'string')
        .map((name) => name.toLowerCase());
      if (target && !['match', 'team', 'innings'].includes(target) && !teamNames.includes(target)) {
        return unavailable;
      }
      return runRate === null ? unavailable : `The current run rate is ${runRate.toFixed(2)} runs per over.`;
    }

    if (/\b(current|team|match)\s+(?:score|total)\b|\bwhat(?:'s| is)\s+(?:the\s+)?(?:score|total)\b|\bscore\s+(?:right now|now|currently)\b|^(?:score|scoreboard)[?.!]*$/.test(normalizedQuestion)) {
      const rateText = runRate === null ? '' : ` The run rate is ${runRate.toFixed(2)} runs per over.`
      return `The current score is ${matchRuns}/${matchWickets} in ${overs} overs.${rateText}`
    }

    if (/\bhow (?:is|are) (?:the )?bowler\b|\b(?:bowler|bowling) stats\b|\bbowling performance\b/.test(normalizedQuestion) && leadingBowler) {
      return describeBowler(leadingBowler);
    }
    if (/\bhow (?:is|are) (?:the )?(?:batter|batsman)\b|\b(?:batter|batsman|batting) stats\b|\bbatting performance\b/.test(normalizedQuestion) && leadingBatter) {
      return describeBatter(leadingBatter);
    }

    return unavailable;
  };

  const prompt = [
    'Answer the fan question using only the verified match data below.',
    'If the data does not contain the answer, say that it is unavailable.',
    `Match: ${match.team1} vs ${match.team2}; innings ${match.innings}; score ${match.runs}/${match.wickets ?? 'unknown'} in ${formatOvers(match.legal_balls)} overs.`,
    `Batter statistics: ${JSON.stringify(batterStats)}`,
    `Bowler statistics: ${JSON.stringify(bowlerStats)}`,
    `Question: ${question}`,
  ].join('\n');

  try {
    const answerRes = await geminiModel.generateContent(prompt);
    const answer = answerRes.response.text().trim();
    res.json({ answer: answer || fallbackAnswer() });
  } catch {
    res.json({ answer: fallbackAnswer() });
  }
});

// --- 7. Admin ball entry ---
app.post('/api/matches/:id/balls', authenticate, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = req.params.id;
  if (typeof id !== 'string') return res.status(400).json({ error: 'Invalid match id' });
  const { innings, over_num, batter, bowler, runs, extra_type, is_wicket, wicket_type, commentary } = req.body;

  if (
    typeof innings !== 'number' ||
    typeof over_num !== 'number' ||
    typeof batter !== 'string' ||
    typeof bowler !== 'string' ||
    typeof runs !== 'number' ||
    !Number.isInteger(innings) ||
    !Number.isInteger(over_num) ||
    !Number.isInteger(runs) ||
    runs < 0 ||
    (extra_type !== undefined && extra_type !== null && typeof extra_type !== 'string') ||
    (is_wicket !== undefined && typeof is_wicket !== 'boolean')
  ) {
    return res.status(400).json({ error: 'Invalid ball details' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const matchRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [id]);
    const match = matchRes.rows[0];
    if (!match) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Match not found' });
    }

    const seqRes = await client.query<{ max_seq: number }>(
      'SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM balls WHERE match_id = $1',
      [id]
    );
    const seqRow = seqRes.rows[0];
    if (!seqRow) throw new Error('Sequence query returned no result');

    const overBalls = await client.query<{ total: number }>(
      'SELECT COUNT(*)::int AS total FROM balls WHERE match_id = $1 AND innings = $2 AND over_num = $3',
      [id, innings, over_num]
    );
    const overRow = overBalls.rows[0];
    if (!overRow) throw new Error('Over ball count query returned no result');

    const ballInOver = overRow.total + 1;
    const legalBall = !extra_type || (extra_type !== 'wide' && extra_type !== 'noball');
    const savedBall = await client.query(
      `INSERT INTO balls
        (match_id, seq, innings, over_num, ball_in_over, batter, bowler, runs, extra_type, is_wicket, wicket_type, commentary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        id,
        seqRow.max_seq + 1,
        innings,
        over_num,
        ballInOver,
        batter,
        bowler,
        runs,
        extra_type || null,
        is_wicket || false,
        wicket_type || null,
        commentary || null,
      ]
    );
    const ball = savedBall.rows[0];
    if (!ball) throw new Error('Ball insert returned no row');

    const updatedMatch = await client.query(
      'UPDATE matches SET runs = runs + $2, wickets = wickets + $3, legal_balls = legal_balls + $4, innings = $5 WHERE id = $1 RETURNING *',
      [id, runs, is_wicket ? 1 : 0, legalBall ? 1 : 0, innings]
    );
    const matchRow = updatedMatch.rows[0];
    if (!matchRow) throw new Error('Match update returned no row');
    await client.query('COMMIT');

    broadcastToMatch(id, { type: 'ball', ball });
    broadcastToMatch(id, { type: 'score', match: toMatchPayload(matchRow) });
    res.status(201).json({ ball });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to save ball', error);
    res.status(500).json({ error: 'Ball could not be saved' });
  } finally {
    client.release();
  }
});

// --- 8. Live match updates ---
const port = Number(process.env.PORT) || 4000;
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const REDIS_CHANNEL_PREFIX = 'krikbuzz:match:';
const redisUrl = process.env.REDIS_URL?.trim();
let redisPub: Redis | null = null;
let redisSub: Redis | null = null;

const emitLocalToMatch = (matchId: string, message: Record<string, unknown>) => {
  const payload = JSON.stringify(message);
  for (const socket of wss.clients) {
    const ws = socket as TrackedSocket;
    if (ws.readyState !== WebSocket.OPEN || ws.matchId !== matchId) continue;
    if (ws.replaying) {
      ws.liveBuffer?.push(message);
    } else {
      ws.send(payload);
    }
  }
};

const setupRedisPubSub = async () => {
  if (!redisUrl) return;
  try {
    const pub = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
    const sub = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
    pub.on('error', (error) => console.error('Redis publisher error', error));
    sub.on('error', (error) => console.error('Redis subscriber error', error));

    await Promise.all([pub.connect(), sub.connect()]);
    await sub.psubscribe(`${REDIS_CHANNEL_PREFIX}*`);
    sub.on('pmessage', (_pattern, channel, rawMessage) => {
      const matchId = channel.slice(REDIS_CHANNEL_PREFIX.length);
      if (!matchId) return;
      try {
        const parsed = JSON.parse(rawMessage) as Record<string, unknown>;
        emitLocalToMatch(matchId, parsed);
      } catch (error) {
        console.error('Failed to parse Redis pub/sub message', error);
      }
    });

    redisPub = pub;
    redisSub = sub;
    console.log('Redis Pub/Sub enabled for multi-instance fan-out');
  } catch (error) {
    console.error('Redis unavailable; falling back to local WebSocket broadcast', error);
    redisPub = null;
    redisSub = null;
  }
};

const closeRedisPubSub = () => {
  redisPub?.disconnect();
  redisSub?.disconnect();
  redisPub = null;
  redisSub = null;
};

process.once('SIGINT', () => {
  closeRedisPubSub();
  process.exit(0);
});
process.once('SIGTERM', () => {
  closeRedisPubSub();
  process.exit(0);
});

const broadcastToMatch = (matchId: string, message: Record<string, unknown>) => {
  if (redisPub && redisPub.status === 'ready') {
    void redisPub
      .publish(`${REDIS_CHANNEL_PREFIX}${matchId}`, JSON.stringify(message))
      .catch((error) => {
        console.error('Redis publish failed; falling back to local broadcast', error);
        emitLocalToMatch(matchId, message);
      });
    return;
  }
  emitLocalToMatch(matchId, message);
};

wss.on('connection', (socket, request) => {
  const ws = socket as TrackedSocket;
  const requestUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  const matchId = requestUrl.searchParams.get('matchId');
  const sinceValue = Number(requestUrl.searchParams.get('since') || 0);
  const since = Number.isInteger(sinceValue) && sinceValue >= 0 ? sinceValue : 0;
  if (!matchId) {
    ws.close(1008, 'matchId is required');
    return;
  }

  ws.matchId = matchId;
  ws.replaying = true;
  ws.liveBuffer = [];

  void (async () => {
    try {
      const replay = await pool.query(
        'SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC',
        [matchId, since]
      );
      for (const ball of replay.rows) {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ type: 'ball', ball }));
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'replay_complete' }));
      ws.replaying = false;
      for (const message of ws.liveBuffer || []) {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify(message));
      }
      ws.liveBuffer = [];

      const matchResult = await pool.query('SELECT * FROM matches WHERE id = $1', [matchId]);
      const match = matchResult.rows[0];
      if (match && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'score', match: toMatchPayload(match) }));
      }
    } catch (error) {
      console.error('Failed to replay match updates', error);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'error', message: 'Could not load match updates' }));
        ws.close(1011, 'Could not load match updates');
      }
    }
  })();
});

interface BallRow {
  batter: string;
  bowler: string;
  runs: number;
  extra_type: string | null;
  is_wicket: boolean;
  wicket_type: string | null;
  commentary: string | null;
}

const generateInningsSummary = async (
  match: Record<string, unknown>,
  inningsBalls: BallRow[]
): Promise<string> => {
  const innings = Number(match.innings) || 1;
  const runs = Number(match.runs) || 0;
  const wickets = Number(match.wickets) || 0;
  const legalBalls = Math.max(0, Math.floor(Number(match.legal_balls) || 0));
  const overs = formatOvers(legalBalls);
  const target = match.target === null || match.target === undefined ? null : Number(match.target);

  const batterRuns = new Map<string, number>();
  const bowlerWickets = new Map<string, number>();
  let fours = 0;
  let sixes = 0;

  for (const b of inningsBalls) {
    const ballRuns = Number(b.runs) || 0;
    if (b.extra_type !== 'wide') {
      batterRuns.set(b.batter, (batterRuns.get(b.batter) || 0) + ballRuns);
      if (ballRuns === 4) fours += 1;
      if (ballRuns === 6) sixes += 1;
    }
    if (b.is_wicket && b.wicket_type !== 'run out') {
      bowlerWickets.set(b.bowler, (bowlerWickets.get(b.bowler) || 0) + 1);
    }
  }

  const topBatter = [...batterRuns.entries()].sort((a, b) => b[1] - a[1])[0];
  const topBowler = [...bowlerWickets.entries()].sort((a, b) => b[1] - a[1])[0];

  const fallbackBullets = [
    innings === 1
      ? `• Innings 1 finished at ${runs}/${wickets} in ${overs} overs, setting a target of ${runs + 1}.`
      : target !== null && runs >= target
        ? `• Innings 2 chased down the target of ${target} with ${runs}/${wickets} in ${overs} overs.`
        : `• Innings 2 ended at ${runs}/${wickets} in ${overs} overs${target !== null ? ` (target ${target})` : ''}.`,
    topBatter
      ? `• Top scorer: ${topBatter[0]} with ${topBatter[1]} runs (${fours} fours, ${sixes} sixes in the innings).`
      : `• Boundaries hit in the innings: ${fours} fours and ${sixes} sixes.`,
    topBowler
      ? `• Best bowler: ${topBowler[0]} with ${topBowler[1]} wicket${topBowler[1] === 1 ? '' : 's'}.`
      : `• Wickets taken: ${wickets} across ${overs} overs.`,
  ].join('\n');

  const prompt = [
    'Write a concise 3-bullet cricket innings summary using only the verified stats below.',
    'Each bullet must start with "• ". Reply with only the 3 bullet lines.',
    `Innings: ${innings}`,
    `Score: ${runs}/${wickets} in ${overs} overs`,
    target !== null ? `Target: ${target}` : `Target set: ${runs + 1}`,
    `Boundaries: ${fours} fours, ${sixes} sixes`,
    topBatter ? `Top batter: ${topBatter[0]} (${topBatter[1]} runs)` : 'Top batter: unavailable',
    topBowler ? `Top bowler: ${topBowler[0]} (${topBowler[1]} wickets)` : 'Top bowler: unavailable',
  ].join('\n');

  try {
    const result = await geminiModel.generateContent(prompt);
    const text = result.response.text().trim();
    if (text) return text;
  } catch {
    // Fall back to deterministic 3-bullet summary if Gemini is unavailable
  }

  return fallbackBullets;
};

const isInningsComplete = (match: Record<string, unknown>): boolean => {
  const innings = Number(match.innings) || 1;
  const runs = Number(match.runs) || 0;
  const wickets = Number(match.wickets) || 0;
  const legalBalls = Number(match.legal_balls) || 0;
  const target = match.target === null || match.target === undefined ? null : Number(match.target);

  return (
    wickets >= 10 ||
    legalBalls >= 30 ||
    (innings === 2 && target !== null && runs >= target)
  );
};

const appendDemoDelivery = async () => {
  const precheckRes = await pool.query('SELECT * FROM matches WHERE id = $1', ['demo']);
  const currentMatch = precheckRes.rows[0] as Record<string, unknown> | undefined;
  if (!currentMatch) throw new Error('Demo match was not initialized');

  if (isInningsComplete(currentMatch)) {
    const currentInnings = Number(currentMatch.innings) || 1;
    const inningsBallsRes = await pool.query<BallRow>(
      `SELECT batter, bowler, runs, extra_type, is_wicket, wicket_type, commentary
       FROM balls
       WHERE match_id = $1 AND innings = $2
       ORDER BY seq ASC`,
      ['demo', currentInnings]
    );
    const summary = await generateInningsSummary(currentMatch, inningsBallsRes.rows);

    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query('BEGIN');
      transactionOpen = true;
      const lockedRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', ['demo']);
      const lockedMatch = lockedRes.rows[0] as Record<string, unknown> | undefined;
      if (!lockedMatch) throw new Error('Demo match was not initialized');
      if (!isInningsComplete(lockedMatch)) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return;
      }

      const lockedInnings = Number(lockedMatch.innings) || 1;
      const lockedRuns = Number(lockedMatch.runs) || 0;
      let resetRow: Record<string, unknown> | undefined;
      let nextTarget: number | null = null;

      if (lockedInnings === 1) {
        nextTarget = lockedRuns + 1;
        const updated = await client.query(
          `UPDATE matches
           SET target = $2, innings = 2, runs = 0, wickets = 0, legal_balls = 0
           WHERE id = $1
           RETURNING *`,
          ['demo', nextTarget]
        );
        resetRow = updated.rows[0] as Record<string, unknown> | undefined;
      } else {
        await client.query('DELETE FROM predictions WHERE match_id = $1', ['demo']);
        await client.query('DELETE FROM balls WHERE match_id = $1', ['demo']);
        const updated = await client.query(
          `UPDATE matches
           SET innings = 1, runs = 0, wickets = 0, legal_balls = 0, target = NULL
           WHERE id = $1
           RETURNING *`,
          ['demo']
        );
        resetRow = updated.rows[0] as Record<string, unknown> | undefined;
      }

      if (!resetRow) throw new Error('Demo match reset returned no row');
      await client.query('COMMIT');
      transactionOpen = false;

      const resetPayload = toMatchPayload(resetRow);
      broadcastToMatch('demo', {
        type: 'innings_summary',
        innings: lockedInnings,
        summary,
        target: nextTarget,
        match: resetPayload,
      });
      if (lockedInnings === 2) {
        broadcastToMatch('demo', { type: 'match_reset', match: resetPayload });
      }
      broadcastToMatch('demo', { type: 'score', match: resetPayload });
      return;
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('Failed to roll back demo innings transition', rollbackError);
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const matchRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', ['demo']);
    const match = matchRes.rows[0] as Record<string, unknown> | undefined;
    if (!match) throw new Error('Demo match was not initialized');
    if (isInningsComplete(match)) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return;
    }

    const seqRes = await client.query(
      'SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM balls WHERE match_id = $1',
      ['demo']
    );
    const seqRow = seqRes.rows[0];
    if (!seqRow) throw new Error('Demo sequence query returned no result');

    const delivery = demoDeliveries[seqRow.max_seq % demoDeliveries.length];
    if (!delivery) throw new Error('No demo delivery is configured');
    const legalBalls = Number(match.legal_balls) || 0;
    const legalBall = !delivery.extra_type || (delivery.extra_type !== 'wide' && delivery.extra_type !== 'noball');
    const savedBall = await client.query(
      `INSERT INTO balls
        (match_id, seq, innings, over_num, ball_in_over, batter, bowler, runs, extra_type, is_wicket, wicket_type, commentary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        'demo',
        seqRow.max_seq + 1,
        Number(match.innings) || 1,
        Math.floor(legalBalls / 6) + 1,
        (legalBalls % 6) + 1,
        delivery.batter,
        delivery.bowler,
        delivery.runs,
        delivery.extra_type,
        delivery.is_wicket,
        delivery.wicket_type,
        delivery.commentary,
      ]
    );
    const ball = savedBall.rows[0];
    if (!ball) throw new Error('Demo ball insert returned no row');

    const updatedMatch = await client.query(
      'UPDATE matches SET runs = runs + $2, wickets = wickets + $3, legal_balls = legal_balls + $4 WHERE id = $1 RETURNING *',
      ['demo', delivery.runs, delivery.is_wicket ? 1 : 0, legalBall ? 1 : 0]
    );
    const matchRow = updatedMatch.rows[0];
    if (!matchRow) throw new Error('Demo match update returned no row');

    await client.query('COMMIT');
    transactionOpen = false;
    broadcastToMatch('demo', { type: 'ball', ball });
    broadcastToMatch('demo', { type: 'score', match: toMatchPayload(matchRow) });
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Failed to roll back demo delivery', rollbackError);
      }
    }
    throw error;
  } finally {
    client.release();
  }
};

const ensureDemoMatch = async () => {
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status, innings, runs, wickets, legal_balls, target)
     VALUES ('demo', 'India vs Australia - Live T20', 'IND', 'AUS', 'live', 1, 0, 0, 0, NULL)
     ON CONFLICT (id) DO NOTHING`
  );
};

let demoTickInProgress = false;
let demoPaused = false;

app.post('/api/matches/:id/simulate', authenticate, requireAdmin, (_req: AuthRequest, res: Response) => {
  demoPaused = !demoPaused;
  res.json({ status: 'ok', paused: demoPaused });
});

const clientDistPath = path.resolve(__dirname, '../../client/dist');
app.use(express.static(clientDistPath));
app.get('/{*splat}', (req, res, next) => {
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    next();
    return;
  }
  res.sendFile(path.join(clientDistPath, 'index.html'));
});

const startDemoTicker = () => {
  const timer = setInterval(() => {
    if (demoPaused || demoTickInProgress) return;
    demoTickInProgress = true;
    void appendDemoDelivery()
      .catch((error) => console.error('Demo delivery failed', error))
      .finally(() => {
        demoTickInProgress = false;
      });
  }, 3000);
  timer.unref();
};

void ensureDemoMatch()
  .then(async () => {
    await setupRedisPubSub();
    server.listen(port, () => {
      console.log(`Krikbuzz server listening on port ${port}`);
      startDemoTicker();
    });
  })
  .catch((error) => {
    console.error('Failed to initialize the demo match', error);
    process.exitCode = 1;
  });