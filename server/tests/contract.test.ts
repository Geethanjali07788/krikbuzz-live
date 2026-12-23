import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import WebSocket from 'ws';

const API_URL = 'http://localhost:4000';
const WS_URL = 'ws://localhost:4000';

interface ApiUser {
  id: number;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

interface AuthResponse {
  token: string;
  user: ApiUser;
}

interface Ball {
  seq: number;
  commentary?: string;
}

interface WsMessage {
  type: string;
  ball?: Ball;
}

function assertAuthResponse(body: AuthResponse, email: string, name: string, role: ApiUser['role']): void {
  assert.equal(typeof body.token, 'string');
  assert.ok(body.token.length > 0);
  assert.equal(typeof body.user.id, 'number');
  assert.equal(body.user.email, email);
  assert.equal(body.user.name, name);
  assert.equal(body.user.role, role);
}

async function postJson(path: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function createUser(
  email: string,
  name: string,
  password: string,
  role: ApiUser['role'],
): Promise<AuthResponse> {
  const response = await postJson('/api/auth/signup', {
    email,
    name,
    password,
  });
  assert.equal(response.status, 201);
  const body = (await response.json()) as AuthResponse;
  assertAuthResponse(body, email, name, role);
  return body;
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (message: WsMessage) => boolean,
  timeoutMs = 10000,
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
      reject(new Error('WebSocket closed before the expected message arrived'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    ws.on('message', onMessage);
    ws.once('error', onError);
    ws.once('close', onClose);
  });
}

test('HTTP and WebSocket API contracts', { timeout: 120000 }, async (t) => {
  const suffix = randomUUID();
  const fanEmail = `contract-fan-${suffix}@example.test`;
  const adminEmail = `contract-admin-${suffix}@example.test`;
  const fanPassword = `contract-${randomUUID()}`;
  const adminPassword = `contract-${randomUUID()}`;
  const fan = await createUser(fanEmail, 'Contract Fan', fanPassword, 'fan');
  const admin = await createUser(adminEmail, 'Contract Admin', adminPassword, 'admin');

  await t.test('health returns an ok status', async () => {
    const response = await fetch(`${API_URL}/api/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  });

  await t.test('signup and login return tokens and the expected roles', async () => {
    assert.equal(fan.user.role, 'fan');
    assert.equal(admin.user.role, 'admin');

    const fanLogin = await postJson('/api/auth/login', {
      email: fanEmail,
      password: fanPassword,
    });
    assert.equal(fanLogin.status, 200);
    const fanLoginBody = (await fanLogin.json()) as AuthResponse;
    assertAuthResponse(fanLoginBody, fanEmail, 'Contract Fan', 'fan');

    const adminLogin = await postJson('/api/auth/login', {
      email: adminEmail,
      password: adminPassword,
    });
    assert.equal(adminLogin.status, 200);
    const adminLoginBody = (await adminLogin.json()) as AuthResponse;
    assertAuthResponse(adminLoginBody, adminEmail, 'Contract Admin', 'admin');
  });

  await t.test('matches include demo and balls are ordered by seq', async () => {
    const matchesResponse = await fetch(`${API_URL}/api/matches`);
    assert.equal(matchesResponse.status, 200);
    const matchesBody = (await matchesResponse.json()) as { matches: Array<{ id: string }> };
    assert.ok(
      matchesBody.matches.some((match) => match.id === 'demo'),
      'expected the demo match to be present',
    );

    const ballsResponse = await fetch(`${API_URL}/api/matches/demo/balls?since=0`);
    assert.equal(ballsResponse.status, 200);
    const ballsBody = (await ballsResponse.json()) as { balls: Ball[] };
    assert.ok(Array.isArray(ballsBody.balls));
    for (let index = 1; index < ballsBody.balls.length; index += 1) {
      assert.ok(
        ballsBody.balls[index]!.seq > ballsBody.balls[index - 1]!.seq,
        'balls should be returned in ascending seq order',
      );
    }
  });

  await t.test('WebSocket replays balls in order and receives a live ball', async () => {
    const ws = new WebSocket(`${WS_URL}/ws?matchId=demo&since=0`);
    const received: WsMessage[] = [];
    const collect = (data: WebSocket.RawData) => {
      received.push(JSON.parse(data.toString()) as WsMessage);
    };
    ws.on('message', collect);

    try {
      await waitForWsMessage(ws, (message) => message.type === 'replay_complete');
      const replayedBalls = received
        .filter((message) => message.type === 'ball')
        .map((message) => message.ball!);
      for (let index = 1; index < replayedBalls.length; index += 1) {
        assert.ok(replayedBalls[index]!.seq > replayedBalls[index - 1]!.seq);
      }

      const liveBallPromise = waitForWsMessage(
        ws,
        (message) => message.type === 'ball' && message.ball?.commentary === 'Contract live delivery',
      );
      const matchResponse = await fetch(`${API_URL}/api/matches`);
      const currentMatches = (await matchResponse.json()) as {
        matches: Array<{ id: string; innings: number; legal_balls: number }>;
      };
      const match = currentMatches.matches.find((item) => item.id === 'demo');
      assert.ok(match);

      const ballResponse = await postJson('/api/matches/demo/balls', {
        innings: match.innings,
        over_num: Math.floor(match.legal_balls / 6) + 1,
        batter: 'Contract Batter',
        bowler: 'Contract Bowler',
        runs: 0,
        commentary: 'Contract live delivery',
      }, admin.token);
      assert.equal(ballResponse.status, 201);
      const liveBall = await liveBallPromise;
      const created = (await ballResponse.json()) as { ball: Ball };
      assert.equal(liveBall.ball?.seq, created.ball.seq);
    } finally {
      ws.close();
    }
  });

  await t.test('predictions reject duplicates and current or past overs', async () => {
    const currentMatchResponse = await fetch(`${API_URL}/api/matches`);
    const currentMatches = (await currentMatchResponse.json()) as {
      matches: Array<{ id: string; innings: number; legal_balls: number }>;
    };
    const match = currentMatches.matches.find((item) => item.id === 'demo');
    assert.ok(match);
    const currentOver = Math.floor(match.legal_balls / 6) + 1;
    const futurePrediction = {
      innings: match.innings,
      over: currentOver + 100,
      bucket: '0-5',
    };

    const first = await postJson('/api/matches/demo/predictions', futurePrediction, fan.token);
    assert.equal(first.status, 201);
    const duplicate = await postJson('/api/matches/demo/predictions', futurePrediction, fan.token);
    assert.equal(duplicate.status, 409);

    const locked = await postJson('/api/matches/demo/predictions', {
      innings: match.innings,
      over: 1,
      bucket: '0-5',
    }, fan.token);
    assert.equal(locked.status, 400);
  });

  await t.test('chat moderation blocks abusive text and limits message rate', async () => {
    const keywordTestUser = await createUser(
      `contract-keyword-${randomUUID()}@example.test`,
      'Contract Keyword Fan',
      `contract-${randomUUID()}`,
      'fan',
    );
    const benign = await postJson('/api/matches/demo/chat', {
      text: 'The McLaren team reviewed the ABCD scorecard.',
    }, keywordTestUser.token);
    assert.equal(benign.status, 201);

    const abusive = await postJson('/api/matches/demo/chat', { text: 'fuck' }, fan.token);
    assert.equal(abusive.status, 422);

    for (let index = 0; index < 5; index += 1) {
      const response = await postJson('/api/matches/demo/chat', {
        text: `Contract rate test message ${index} ${randomUUID()}`,
      }, fan.token);
      assert.equal(response.status, 201);
    }

    const limited = await postJson('/api/matches/demo/chat', {
      text: `Contract rate limit message ${randomUUID()}`,
    }, fan.token);
    assert.equal(limited.status, 429);
  });

  await t.test('ask returns a non-empty grounded answer', async () => {
    const response = await postJson('/api/matches/demo/ask', {
      question: 'Who is the top scorer?',
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { answer: unknown };
    assert.equal(typeof body.answer, 'string');
    assert.ok(typeof body.answer === 'string' && body.answer.trim().length > 0);
  });

  await t.test('simulate is forbidden to fans and available to admins', async () => {
    const fanResponse = await postJson('/api/matches/demo/simulate', {}, fan.token);
    assert.equal(fanResponse.status, 403);

    const adminResponse = await postJson('/api/matches/demo/simulate', {}, admin.token);
    assert.equal(adminResponse.status, 200);
    const adminBody = (await adminResponse.json()) as { status: string; paused: unknown };
    assert.equal(adminBody.status, 'ok');
    assert.equal(typeof adminBody.paused, 'boolean');

    const restoreResponse = await postJson('/api/matches/demo/simulate', {}, admin.token);
    assert.equal(restoreResponse.status, 200);
    const restoredBody = (await restoreResponse.json()) as { paused: unknown };
    assert.equal(restoredBody.paused, !adminBody.paused);
  });
});
