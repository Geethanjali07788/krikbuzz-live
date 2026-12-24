import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const API_URL = (process.env.API_URL || 'http://localhost:4000').replace(/\/+$/, '');
const WS_URL = (process.env.WS_URL || API_URL.replace(/^http/, 'ws')).replace(/\/+$/, '');
const CONCURRENT_CLIENTS = 50;
const LIVE_FANOUT_TIMEOUT_MS = 1000;
const FIRST_BALL_WAIT_MS = 10000;
const SIMULATOR_FALLBACK_MS = 4500;

interface Ball {
  seq: number;
  innings?: number;
  over_num?: number;
  commentary?: string | null;
}

interface Match {
  id: string;
  innings: number;
  legal_balls: number;
}

interface WsMessage {
  type: string;
  ball?: Ball;
  message?: string;
}

interface AuthResponse {
  token: string;
}

async function postJson<T>(path: string, body: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`POST ${path} failed with ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function getDemoMatch(): Promise<Match> {
  const response = await fetch(`${API_URL}/api/matches`);
  if (!response.ok) {
    throw new Error(`GET /api/matches failed with ${response.status}: ${await response.text()}`);
  }
  const body = (await response.json()) as { matches: Match[] };
  const match = body.matches.find((item) => item.id === 'demo');
  assert.ok(match, 'Expected demo match to exist');
  return match;
}

function waitForMessage(
  ws: WebSocket,
  predicate: (message: WsMessage) => boolean,
  timeoutMs: number,
  label: string,
): Promise<WsMessage> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
      ws.off('close', onClose);
    };
    const onMessage = (data: WebSocket.RawData) => {
      let message: WsMessage;
      try {
        message = JSON.parse(data.toString()) as WsMessage;
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      if (predicate(message)) {
        cleanup();
        resolve(message);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`WebSocket closed before ${label}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);

    ws.on('message', onMessage);
    ws.once('error', onError);
    ws.once('close', onClose);
  });
}

async function createDemoBall(token: string, commentary: string): Promise<Ball> {
  const match = await getDemoMatch();
  const created = await postJson<{ ball: Ball }>(
    '/api/matches/demo/balls',
    {
      innings: Number(match.innings) || 1,
      over_num: Math.floor((Number(match.legal_balls) || 0) / 6) + 1,
      batter: 'Load Test Batter',
      bowler: 'Load Test Bowler',
      runs: 0,
      extra_type: 'wide',
      is_wicket: false,
      commentary,
    },
    token,
  );
  return created.ball;
}

async function closeSockets(sockets: WebSocket[]): Promise<void> {
  await Promise.all(
    sockets.map(
      (ws) =>
        new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 1000);
          ws.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
          ws.close();
        }),
    ),
  );
}

async function run(): Promise<void> {
  const runId = randomUUID();
  const auth = await postJson<AuthResponse>('/api/auth/signup', {
    name: 'Load Test Admin',
    email: `load-admin-${runId}@example.test`,
    password: `load-${runId}`,
  });

  const sockets: WebSocket[] = [];
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    console.log(`Opening ${CONCURRENT_CLIENTS} concurrent WebSocket clients to ${WS_URL}/ws?matchId=demo&since=0`);
    let maxSeenSeq = 0;
    const replayListeners: Array<(data: WebSocket.RawData) => void> = [];
    const replayPromises: Promise<WsMessage>[] = [];

    for (let i = 0; i < CONCURRENT_CLIENTS; i += 1) {
      const ws = new WebSocket(`${WS_URL}/ws?matchId=demo&since=0`);
      sockets.push(ws);

      const onReplayBall = (data: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(data.toString()) as WsMessage;
          if (msg.type === 'ball' && msg.ball && msg.ball.seq > maxSeenSeq) {
            maxSeenSeq = msg.ball.seq;
          }
        } catch {
          // Ignore malformed messages during replay tracking
        }
      };
      replayListeners.push(onReplayBall);
      ws.on('message', onReplayBall);

      replayPromises.push(
        waitForMessage(ws, (msg) => msg.type === 'replay_complete', 15000, `client ${i} replay_complete`),
      );
    }

    await Promise.all(replayPromises);
    for (let i = 0; i < sockets.length; i += 1) {
      sockets[i]!.off('message', replayListeners[i]!);
    }

    const baselineSeq = maxSeenSeq;
    console.log(
      `All ${CONCURRENT_CLIENTS} clients connected and completed initial replay (baselineSeq=${baselineSeq}).`,
    );

    let targetSeq: number | null = null;
    let firstArrivalTime: number | null = null;

    const deliveryPromises = sockets.map((ws, index) =>
      waitForMessage(
        ws,
        (msg) => {
          if (msg.type !== 'ball' || !msg.ball) return false;
          if (targetSeq === null) {
            if (msg.ball.seq <= baselineSeq) return false;
            targetSeq = msg.ball.seq;
            firstArrivalTime = Date.now();
            if (fallbackTimer) {
              clearTimeout(fallbackTimer);
              fallbackTimer = undefined;
            }
            return true;
          }
          return msg.ball.seq === targetSeq;
        },
        FIRST_BALL_WAIT_MS,
        `client ${index} live ball (seq > ${baselineSeq})`,
      ).then((msg) => ({
        index,
        seq: msg.ball!.seq,
        arrivedAt: Date.now(),
      })),
    );

    // If the 3s demo simulator is paused, trigger a delivery so the test still completes cleanly.
    fallbackTimer = setTimeout(() => {
      if (firstArrivalTime === null) {
        void createDemoBall(auth.token, `load-live-fallback-${runId}`).catch((error) => {
          console.error('Fallback ball creation failed:', error);
        });
      }
    }, SIMULATOR_FALLBACK_MS);

    const deliveries = await Promise.all(deliveryPromises);
    assert.ok(targetSeq !== null && firstArrivalTime !== null, 'Expected a live ball to arrive');
    const resolvedTargetSeq: number = targetSeq;
    const resolvedFirstArrivalTime: number = firstArrivalTime;

    assert.equal(deliveries.length, CONCURRENT_CLIENTS);
    const spreadsMs: number[] = [];
    for (const delivery of deliveries) {
      assert.equal(
        delivery.seq,
        resolvedTargetSeq,
        `Client ${delivery.index} received seq ${delivery.seq}, expected ${resolvedTargetSeq}`,
      );
      const spreadMs = delivery.arrivedAt - resolvedFirstArrivalTime;
      spreadsMs.push(spreadMs);
      assert.ok(
        spreadMs <= LIVE_FANOUT_TIMEOUT_MS,
        `Client ${delivery.index} received seq=${resolvedTargetSeq} ${spreadMs}ms after first arrival (limit ${LIVE_FANOUT_TIMEOUT_MS}ms)`,
      );
    }

    const maxSpreadMs = Math.max(...spreadsMs);
    console.log(
      `PASS: All ${CONCURRENT_CLIENTS} clients received live ball seq=${resolvedTargetSeq} (max fan-out spread=${maxSpreadMs}ms <= ${LIVE_FANOUT_TIMEOUT_MS}ms).`,
    );

    // Emit 3 missed deliveries before reconnecting with ?since=<targetSeq>
    const missedBalls: Ball[] = [];
    for (let i = 1; i <= 3; i += 1) {
      missedBalls.push(await createDemoBall(auth.token, `load-missed-${i}-${runId}`));
    }

    const reconnectWs = new WebSocket(`${WS_URL}/ws?matchId=demo&since=${resolvedTargetSeq}`);
    sockets.push(reconnectWs);
    const replayed: Ball[] = [];
    const onMessage = (data: WebSocket.RawData) => {
      const msg = JSON.parse(data.toString()) as WsMessage;
      if (msg.type === 'ball' && msg.ball) {
        replayed.push(msg.ball);
      }
    };
    reconnectWs.on('message', onMessage);

    await waitForMessage(reconnectWs, (msg) => msg.type === 'replay_complete', 15000, 'reconnect replay_complete');
    reconnectWs.off('message', onMessage);

    assert.ok(
      replayed.length >= missedBalls.length,
      `Expected at least ${missedBalls.length} replayed balls, got ${replayed.length}`,
    );
    for (let i = 0; i < replayed.length; i += 1) {
      const current = replayed[i]!;
      assert.ok(
        current.seq > resolvedTargetSeq,
        `Replayed ball seq ${current.seq} should be > ${resolvedTargetSeq}`,
      );
      if (i > 0) {
        const previous = replayed[i - 1]!;
        assert.ok(
          current.seq > previous.seq,
          `Replayed balls out of order: ${previous.seq} followed by ${current.seq}`,
        );
      }
    }

    const replayedSeqs = new Set(replayed.map((ball) => ball.seq));
    for (const missed of missedBalls) {
      assert.ok(replayedSeqs.has(missed.seq), `Missing replayed ball seq ${missed.seq}`);
    }

    console.log(
      `PASS: Reconnecting client (?since=${resolvedTargetSeq}) received ${replayed.length} missed balls in strictly ascending seq order.`,
    );
  } finally {
    if (fallbackTimer) clearTimeout(fallbackTimer);
    await closeSockets(sockets);
  }
}

run().catch((error) => {
  console.error('LOAD TEST FAILED:', error);
  process.exitCode = 1;
});
