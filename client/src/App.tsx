import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Activity,
  ArrowUpRight,
  AudioLines,
  Bell,
  BellOff,
  Check,
  ChevronRight,
  CircleHelp,
  Clock3,
  Crown,
  LockKeyhole,
  LogIn,
  MessageCircle,
  Mic,
  MicOff,
  Radio,
  Send,
  ShieldCheck,
  Sparkles,
  Target,
  Trophy,
  UserPlus,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react'

const MATCH_ID = 'demo'
const CACHE_KEY = `krikbuzz:${MATCH_ID}:cache-v1`
const AUTH_KEY = 'krikbuzz:auth-v1'
const API_BASE = 'https://krikbuzz-live-f1g1.onrender.com';
const WS_BASE = 'wss://krikbuzz-live-f1g1.onrender.com';

type TabId = 'live' | 'predict' | 'chat' | 'ask'
type ConnectionState = 'connecting' | 'live' | 'offline' | 'disconnected'
type Bucket = '0-5' | '6-10' | '11+'

interface Match {
  id: string | number
  team_a?: string
  team_b?: string
  team1?: string
  team2?: string
  runs?: number
  wickets?: number
  legal_balls?: number
  innings?: number
  target?: number | null
  runRate?: number
  overs?: string
  status?: string
  ai_summary?: string
  innings_summary?: string
  [key: string]: unknown
}

interface Ball {
  id?: string | number
  seq: number
  innings?: number
  over_num?: number
  ball_in_over?: number
  batter?: string
  bowler?: string
  runs?: number
  extra_type?: string | null
  is_wicket?: boolean
  wicket_type?: string | null
  commentary?: string | null
  created_at?: string
  [key: string]: unknown
}

interface ChatMessage {
  id?: string | number
  user_name?: string
  text: string
  created_at?: string
}

interface LeaderboardEntry {
  id?: string | number
  name: string
  points: number
  predictions_count?: number
}

interface AuthUser {
  id: number
  email: string
  name: string
  role: 'fan' | 'admin'
}

interface CacheState {
  match: Match | null
  balls: Ball[]
  savedAt: number
}

interface StartupState {
  match: Match | null
  balls: Ball[]
  user: AuthUser | null
  token: string
  notificationEnabled: boolean
  warning: string
}

interface ApiErrorShape {
  error?: string
  message?: string
}

class ApiError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

type SpeechResultEvent = {
  results: ArrayLike<ArrayLike<{ transcript: string }>>
}

function playBallSound(context: AudioContext, isWicket: boolean) {
  const notes = isWicket ? [740, 494, 294] : [523, 659, 784]
  const now = context.currentTime

  notes.forEach((frequency, index) => {
    const start = now + index * 0.13
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    oscillator.type = isWicket ? 'triangle' : 'sine'
    oscillator.frequency.setValueAtTime(frequency, start)
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.exponentialRampToValueAtTime(0.12, start + 0.025)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.32)
    oscillator.connect(gain)
    gain.connect(context.destination)
    oscillator.start(start)
    oscillator.stop(start + 0.33)
  })
}

type SpeechRecognitionLike = {
  lang: string
  interimResults: boolean
  onresult: ((event: SpeechResultEvent) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}

type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionLike
  webkitSpeechRecognition?: new () => SpeechRecognitionLike
}

const tabs: { id: TabId; label: string; icon: typeof Radio }[] = [
  { id: 'live', label: 'Live Feed', icon: Radio },
  { id: 'predict', label: 'Predict & Rank', icon: Trophy },
  { id: 'chat', label: 'Fan Chat', icon: MessageCircle },
  { id: 'ask', label: 'Ask AI', icon: Sparkles },
]

const buckets: Bucket[] = ['0-5', '6-10', '11+']
const suggestedQuestions = [
  'Who is leading the scoring?',
  'How is the bowler doing?',
  'What has happened this innings?',
]

async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  token?: string,
): Promise<T> {
  const headers = new Headers(options.headers)
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const response = await fetch(`${API_BASE}${path}`, { ...options, headers })
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    if (response.ok) throw new Error('The server returned an unreadable response.')
    payload = null
  }

  if (!response.ok) {
    const body = payload as ApiErrorShape | null
    throw new ApiError(body?.error || body?.message || `Request failed (${response.status})`, response.status)
  }
  return payload as T
}

function formatOvers(legalBalls = 0): string {
  const safeBalls = Math.max(0, Math.floor(Number(legalBalls) || 0))
  return `${Math.floor(safeBalls / 6)}.${safeBalls % 6}`
}

function numberValue(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function legalBallsFromOvers(value: unknown): number {
  const match = String(value ?? '').match(/^(\d+)\.(\d+)$/)
  if (!match) return 0
  const ballsInOver = Number(match[2])
  if (ballsInOver < 0 || ballsInOver > 5) return 0
  return Number(match[1]) * 6 + ballsInOver
}

function normalizeMatch(value: unknown): Match | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  if (row.id === undefined || row.id === null) return null
  const teamA = String(row.team_a ?? row.team1 ?? 'Home')
  const teamB = String(row.team_b ?? row.team2 ?? 'Away')
  const legalBalls = row.legal_balls === undefined
    ? legalBallsFromOvers(row.overs)
    : numberValue(row.legal_balls)
  const runs = numberValue(row.runs)
  const runRate = row.runRate === undefined
    ? (legalBalls > 0 ? Number(((runs / legalBalls) * 6).toFixed(2)) : 0)
    : numberValue(row.runRate)

  return {
    ...row,
    id: String(row.id),
    team_a: teamA,
    team_b: teamB,
    team1: teamA,
    team2: teamB,
    runs,
    wickets: numberValue(row.wickets),
    legal_balls: legalBalls,
    overs: typeof row.overs === 'string' ? row.overs : formatOvers(legalBalls),
    runRate,
  }
}

function normalizeBall(value: unknown): Ball | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const seq = Number(row.seq)
  if (!Number.isFinite(seq)) return null
  return {
    ...row,
    seq,
    runs: numberValue(row.runs),
    over_num: row.over_num === undefined ? undefined : numberValue(row.over_num),
    ball_in_over: row.ball_in_over === undefined ? undefined : numberValue(row.ball_in_over),
    is_wicket: row.is_wicket === true || row.is_wicket === 'true',
    extra_type: typeof row.extra_type === 'string' ? row.extra_type : null,
    commentary: typeof row.commentary === 'string' ? row.commentary : null,
  }
}

function formatTime(value?: string): string {
  if (!value) return 'Just now'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Just now'
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date)
}

function mergeBalls(current: Ball[], incoming: Ball[]): Ball[] {
  const bySequence = new Map<number, Ball>()
  for (const ball of current) bySequence.set(Number(ball.seq), ball)
  for (const ball of incoming) bySequence.set(Number(ball.seq), { ...bySequence.get(Number(ball.seq)), ...ball })
  return [...bySequence.values()].filter((ball) => Number.isFinite(Number(ball.seq))).sort((a, b) => a.seq - b.seq)
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.'
}

function initials(name?: string): string {
  return (name || 'Fan')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || '')
    .join('')
}

function readStartupState(): StartupState {
  let match: Match | null = null
  let balls: Ball[] = []
  let user: AuthUser | null = null
  let token = ''
  let notificationEnabled = false
  const warnings: string[] = []

  try {
    const savedAuth = localStorage.getItem(AUTH_KEY)
    if (savedAuth) {
      const parsed = JSON.parse(savedAuth) as { token?: string; user?: AuthUser }
      if (parsed.token && parsed.user) {
        token = parsed.token
        user = parsed.user
      }
    }
  } catch {
    warnings.push('Saved sign-in details could not be read. Please sign in again.')
  }

  try {
    const savedCache = localStorage.getItem(CACHE_KEY)
    if (savedCache) {
      const cached = JSON.parse(savedCache) as CacheState
      if (cached.match && Array.isArray(cached.balls)) {
        match = cached.match
        balls = cached.balls
      }
    }
  } catch {
    warnings.push('Offline match data could not be read. It will refresh when online.')
  }

  try {
    notificationEnabled = typeof Notification !== 'undefined' &&
      Notification.permission === 'granted' &&
      localStorage.getItem('krikbuzz:wicket-notifications') === 'true'
  } catch {
    warnings.push('Wicket notification settings could not be loaded.')
  }

  return { match, balls, user, token, notificationEnabled, warning: warnings.join(' ') }
}

function App() {
  const [startup] = useState(readStartupState)
  const [activeTab, setActiveTab] = useState<TabId>('live')
  const [match, setMatch] = useState<Match | null>(startup.match)
  const [balls, setBalls] = useState<Ball[]>(startup.balls)
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([])
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([])
  const [loading, setLoading] = useState(() => navigator.onLine)
  const [feedError, setFeedError] = useState('')
  const [loadError, setLoadError] = useState(() => !navigator.onLine && !startup.match ? 'You are offline and no saved match is available yet.' : '')
  const [chatError, setChatError] = useState('')
  const [chatLoadError, setChatLoadError] = useState('')
  const [leaderboardError, setLeaderboardError] = useState('')
  const [predictionError, setPredictionError] = useState('')
  const [predictionNotice, setPredictionNotice] = useState('')
  const [askError, setAskError] = useState('')
  const [askLoading, setAskLoading] = useState(false)
  const [askAnswer, setAskAnswer] = useState('')
  const [askQuestion, setAskQuestion] = useState('')
  const [chatText, setChatText] = useState('')
  const [chatSending, setChatSending] = useState(false)
  const [predictionBucket, setPredictionBucket] = useState<Bucket | null>(null)
  const [predictionSending, setPredictionSending] = useState(false)
  const [connection, setConnection] = useState<ConnectionState>('connecting')
  const [isOnline, setIsOnline] = useState(() => navigator.onLine)
  const [cacheWarning, setCacheWarning] = useState(startup.warning)
  const [offlineCacheAvailable, setOfflineCacheAvailable] = useState(Boolean(startup.match))
  const [initialDataReady, setInitialDataReady] = useState(false)
  const [latestSummary, setLatestSummary] = useState(() => {
    const summary = startup.match?.ai_summary || startup.match?.innings_summary
    return typeof summary === 'string' ? summary : ''
  })
  const [notificationEnabled, setNotificationEnabled] = useState(startup.notificationEnabled)
  const [notificationError, setNotificationError] = useState('')
  const [authMode, setAuthMode] = useState<'login' | 'signup' | null>(null)
  const [user, setUser] = useState<AuthUser | null>(startup.user)
  const [token, setToken] = useState(startup.token)
  const [authError, setAuthError] = useState('')
  const [authLoading, setAuthLoading] = useState(false)
  const [authName, setAuthName] = useState('')
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [voiceListening, setVoiceListening] = useState(false)
  const [voiceError, setVoiceError] = useState('')
  const [adminBusy, setAdminBusy] = useState(false)
  const [adminMessage, setAdminMessage] = useState('')

  const lastSequence = useRef(startup.balls.reduce((max, ball) => Math.max(max, Number(ball.seq) || 0), 0))
  const hasCachedMatch = useRef(Boolean(startup.match))
  const notificationState = useRef(false)
  const audioContextRef = useRef<AudioContext | null>(null)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const chatEndRef = useRef<HTMLDivElement | null>(null)

  const getAudioContext = useCallback(() => {
    if (typeof window.AudioContext === 'undefined') {
      setNotificationError('Sound effects are not supported by this browser.')
      return null
    }
    if (!audioContextRef.current) audioContextRef.current = new AudioContext()
    return audioContextRef.current
  }, [])

  const playSoundForBall = useCallback((ball: Ball) => {
    const context = getAudioContext()
    if (!context) return
    const play = () => playBallSound(context, ball.is_wicket === true)
    if (context.state === 'suspended') {
      void context.resume().then(play).catch(() => {
        setNotificationError('Sound could not play. Interact with the page to enable audio.')
      })
    } else {
      play()
    }
  }, [getAudioContext])

  useEffect(() => {
    notificationState.current = notificationEnabled
  }, [notificationEnabled])

  useEffect(() => {
    const updateOnlineState = () => setIsOnline(navigator.onLine)
    window.addEventListener('online', updateOnlineState)
    window.addEventListener('offline', updateOnlineState)
    return () => {
      window.removeEventListener('online', updateOnlineState)
      window.removeEventListener('offline', updateOnlineState)
    }
  }, [])

  useEffect(() => {
    if (!isOnline) return
    let active = true
    const bootstrap = async () => {
      try {
        const response = await apiRequest<unknown>('/api/matches')
        const matchRows = Array.isArray(response)
          ? response
          : response && typeof response === 'object' && Array.isArray((response as { matches?: unknown }).matches)
            ? (response as { matches: unknown[] }).matches
            : []
        const matches = matchRows.map(normalizeMatch).filter((item): item is Match => item !== null)
        const selected = matches.find((item) => String(item.id) === MATCH_ID)
        if (!selected) {
          if (active) setLoadError('No match is available right now.')
          return
        }
        if (active) {
          hasCachedMatch.current = true
          setMatch(selected)
          setLoadError('')
          const summary = selected.ai_summary || selected.innings_summary
          if (typeof summary === 'string') setLatestSummary(summary)
        }

        try {
          const ballsResponse = await apiRequest<unknown>(`/api/matches/${MATCH_ID}/balls`)
          const ballRows = Array.isArray(ballsResponse)
            ? ballsResponse
            : ballsResponse && typeof ballsResponse === 'object' && Array.isArray((ballsResponse as { balls?: unknown }).balls)
              ? (ballsResponse as { balls: unknown[] }).balls
              : []
          const nextBalls = ballRows.map(normalizeBall).filter((ball): ball is Ball => ball !== null)
          if (active) {
            setBalls((current) => mergeBalls(current, nextBalls))
            lastSequence.current = Math.max(
              lastSequence.current,
              nextBalls.reduce((max, ball) => Math.max(max, Number(ball.seq) || 0), 0),
            )
            setFeedError('')
          }
        } catch (error) {
          if (active) setFeedError(`Ball-by-ball feed could not refresh: ${getErrorMessage(error)}`)
        }
      } catch (error) {
        if (active) {
          setLoadError(hasCachedMatch.current ? `Showing saved match data. ${getErrorMessage(error)}` : getErrorMessage(error))
        }
      } finally {
        if (active) {
          setLoading(false)
          setInitialDataReady(true)
        }
      }
    }

    void bootstrap()
    return () => {
      active = false
    }
    // The initial cached snapshot is intentionally read once before the API refresh.
  }, [isOnline])

  useEffect(() => {
    if (match || balls.length > 0) {
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ match, balls, savedAt: Date.now() } satisfies CacheState))
        hasCachedMatch.current = true
        // This effect mirrors successful localStorage writes in the offline badge.
        // oxlint-disable-next-line react/set-state-in-effect
        setOfflineCacheAvailable(true)
      } catch {
        // oxlint-disable-next-line react/set-state-in-effect
        setOfflineCacheAvailable(false)
        setCacheWarning('Match data is live, but could not be saved for offline use.')
      }
    }
  }, [match, balls])

  useEffect(() => {
    if (activeTab === 'chat') chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [activeTab, chatMessages.length])

  useEffect(() => {
    if (!initialDataReady || !isOnline) {
      return
    }

    let stopped = false
    let reconnectTimer: number | undefined
    let socket: WebSocket | null = null

    const connect = () => {
      if (stopped || !navigator.onLine) {
        return
      }
      socket = new WebSocket(`${WS_BASE}/ws?matchId=${MATCH_ID}&since=${lastSequence.current}`)

      socket.onopen = () => {
        setConnection('live')
      }

      socket.onmessage = (event) => {
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(String(event.data)) as Record<string, unknown>
        } catch {
          setFeedError('A live update could not be read.')
          return
        }

        if (payload.type === 'ball') {
          const incoming = normalizeBall(payload.ball ?? payload.data ?? payload)
          if (!incoming) {
            setFeedError('A live ball update was missing its sequence number.')
            return
          }
          const sequence = Number(incoming.seq) || 0
          const isNewBall = sequence > lastSequence.current
          setBalls((current) => mergeBalls(current, [incoming]))
          lastSequence.current = Math.max(lastSequence.current, sequence)
          if (isNewBall) {
            setMatch((current) => {
              if (!current) return current
              const legal = !incoming.extra_type || (incoming.extra_type !== 'wide' && incoming.extra_type !== 'noball')
              const nextRuns = Number(current.runs || 0) + Number(incoming.runs || 0)
              const nextWickets = Number(current.wickets || 0) + (incoming.is_wicket ? 1 : 0)
              const nextLegalBalls = Number(current.legal_balls || 0) + (legal ? 1 : 0)
              return {
                ...current,
                runs: nextRuns,
                wickets: nextWickets,
                legal_balls: nextLegalBalls,
                overs: formatOvers(nextLegalBalls),
                runRate: nextLegalBalls > 0 ? Number(((nextRuns / nextLegalBalls) * 6).toFixed(2)) : 0,
              }
            })
          }

          if (isNewBall && incoming.is_wicket && notificationState.current && 'Notification' in window && Notification.permission === 'granted') {
            new Notification('Wicket!', {
              body: `${incoming.batter || 'A batter'} is out${incoming.wicket_type ? ` · ${incoming.wicket_type}` : ''}`,
              icon: '/favicon.ico',
            })
          }
          if (isNewBall && notificationState.current && (incoming.is_wicket || Number(incoming.runs) === 4 || Number(incoming.runs) === 6)) {
            playSoundForBall(incoming)
          }
        } else if (payload.type === 'score' || payload.type === 'match') {
          const score = normalizeMatch(payload.match ?? payload.data ?? payload)
          if (score && String(score.id) === MATCH_ID) {
            setMatch((current) => ({ ...current, ...score }))
          }
        } else if (payload.type === 'commentary') {
          const ball = payload.ball && typeof payload.ball === 'object' ? payload.ball as Ball : undefined
          const commentaryValue = payload.commentary || payload.text || ball?.commentary
          const commentary = typeof commentaryValue === 'string' ? commentaryValue : ''
          const seq = Number(payload.seq || ball?.seq)
          if (commentary) {
            setBalls((current) => current.map((ball) => Number(ball.seq) === seq ? { ...ball, commentary } : ball))
          }
          const summary = payload.summary
          if (typeof summary === 'string' && summary.trim()) setLatestSummary(summary)
        } else if (payload.type === 'chat' && payload.message && typeof payload.message === 'object') {
          const message = payload.message as ChatMessage
          setChatMessages((current) => {
            if (message.id !== undefined && current.some((item) => item.id === message.id)) return current
            return [...current, message].slice(-100)
          })
        } else if (payload.type === 'error') {
          setFeedError(typeof payload.message === 'string' ? payload.message : 'Live updates are temporarily unavailable.')
        }
      }

      socket.onerror = () => {
        setConnection('disconnected')
      }

      socket.onclose = () => {
        if (stopped) return
        setConnection(navigator.onLine ? 'disconnected' : 'offline')
        reconnectTimer = window.setTimeout(() => {
          setConnection('connecting')
          connect()
        }, 2500)
      }
    }

    connect()
    return () => {
      stopped = true
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
      socket?.close()
    }
  }, [initialDataReady, isOnline, playSoundForBall])

  useEffect(() => {
    if (!isOnline) return
    let active = true
    const refresh = async () => {
      try {
        const [leaderboardResponse, chatResponse] = await Promise.all([
          apiRequest<{ leaderboard?: LeaderboardEntry[] }>(`/api/matches/${MATCH_ID}/leaderboard`),
          apiRequest<{ messages?: ChatMessage[] }>(`/api/matches/${MATCH_ID}/chat`),
        ])
        if (!active) return
        setLeaderboard(Array.isArray(leaderboardResponse.leaderboard) ? leaderboardResponse.leaderboard : [])
        setChatMessages(Array.isArray(chatResponse.messages) ? chatResponse.messages : [])
        setLeaderboardError('')
        setChatLoadError('')
      } catch (error) {
        if (!active) return
        setLeaderboardError(getErrorMessage(error))
        setChatLoadError(getErrorMessage(error))
      }
    }

    void refresh()
    const timer = window.setInterval(() => void refresh(), 30000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [isOnline])

  const matchRuns = Number(match?.runs || 0)
  const matchWickets = Number(match?.wickets || 0)
  const legalBalls = Number(match?.legal_balls || 0)
  const overs = formatOvers(legalBalls)
  const runRate = legalBalls > 0 ? (matchRuns * 6) / legalBalls : 0
  const nextOver = Math.floor(legalBalls / 6) + 2
  const activeConnection = !isOnline ? 'offline' : connection

  const toggleNotifications = useCallback(async () => {
    setNotificationError('')
    if (!('Notification' in window)) {
      setNotificationError('This browser does not support wicket notifications.')
      return
    }
    if (notificationEnabled) {
      setNotificationEnabled(false)
      localStorage.setItem('krikbuzz:wicket-notifications', 'false')
      return
    }
    const audioContext = getAudioContext()
    if (audioContext?.state === 'suspended') {
      void audioContext.resume().catch(() => {
        setNotificationError('Sound could not play. Interact with the page to enable audio.')
      })
    }
    const permission = Notification.permission === 'default'
      ? await Notification.requestPermission()
      : Notification.permission
    if (permission !== 'granted') {
      setNotificationError('Notifications are blocked. Allow them in your browser settings to enable wicket alerts.')
      return
    }
    setNotificationEnabled(true)
    localStorage.setItem('krikbuzz:wicket-notifications', 'true')
  }, [getAudioContext, notificationEnabled])

  const openAuth = (mode: 'login' | 'signup') => {
    setAuthError('')
    setAuthMode(mode)
  }

  const submitAuth = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAuthError('')
    setAuthLoading(true)
    try {
      const endpoint = authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login'
      const body = authMode === 'signup'
        ? { name: authName, email: authEmail, password: authPassword }
        : { email: authEmail, password: authPassword }
      const response = await apiRequest<{ token: string; user: AuthUser }>(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      setToken(response.token)
      setUser(response.user)
      setAuthMode(null)
      setAuthPassword('')
      try {
        localStorage.setItem(AUTH_KEY, JSON.stringify({ token: response.token, user: response.user }))
      } catch {
        setCacheWarning('You are signed in, but this browser could not save your session.')
      }
    } catch (error) {
      setAuthError(getErrorMessage(error))
    } finally {
      setAuthLoading(false)
    }
  }

  const signOut = () => {
    setToken('')
    setUser(null)
    try {
      localStorage.removeItem(AUTH_KEY)
    } catch {
      setCacheWarning('Could not clear the saved sign-in session from this browser.')
    }
  }

  const submitPrediction = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setPredictionError('')
    setPredictionNotice('')
    if (!user || !token) {
      openAuth('login')
      setPredictionError('Sign in to submit a prediction.')
      return
    }
    if (!predictionBucket) {
      setPredictionError('Choose a run range before locking in your prediction.')
      return
    }

    setPredictionSending(true)
    try {
      await apiRequest(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        body: JSON.stringify({ innings: Number(match?.innings || 1), over: nextOver, bucket: predictionBucket }),
      }, token)
      setPredictionNotice(`Prediction locked for over ${nextOver}. Good luck!`)
      setPredictionBucket(null)
    } catch (error) {
      setPredictionError(getErrorMessage(error))
    } finally {
      setPredictionSending(false)
    }
  }

  const submitChat = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setChatError('')
    const text = chatText.trim()
    if (!text) return
    if (!user || !token) {
      openAuth('login')
      setChatError('Sign in to join the conversation.')
      return
    }

    setChatSending(true)
    try {
      const response = await apiRequest<{ message?: ChatMessage }>(`/api/matches/${MATCH_ID}/chat`, {
        method: 'POST',
        body: JSON.stringify({ text }),
      }, token)
      if (response.message) {
        setChatMessages((current) => {
          if (response.message?.id !== undefined && current.some((item) => item.id === response.message?.id)) return current
          return [...current, response.message as ChatMessage].slice(-100)
        })
      }
      setChatText('')
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        setChatError('You’re sending messages too quickly. Please wait a moment and try again.')
      } else if (error instanceof ApiError && error.status === 422) {
        setChatError('That message was blocked by chat moderation. Please revise it and try again.')
      } else {
        setChatError(getErrorMessage(error))
      }
    } finally {
      setChatSending(false)
    }
  }

  const submitQuestion = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const question = askQuestion.trim()
    if (!question) return
    setAskError('')
    setAskAnswer('')
    setAskLoading(true)
    try {
      const response = await apiRequest<{ answer: string }>(`/api/matches/${MATCH_ID}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question }),
      })
      setAskAnswer(response.answer)
    } catch (error) {
      setAskError(getErrorMessage(error))
    } finally {
      setAskLoading(false)
    }
  }

  const startVoiceInput = () => {
    setVoiceError('')
    const speechWindow = window as SpeechWindow
    const Recognition = speechWindow.SpeechRecognition || speechWindow.webkitSpeechRecognition
    if (!Recognition) {
      setVoiceError('Voice input is not supported in this browser. You can type your question instead.')
      return
    }

    recognitionRef.current?.stop()
    const recognition = new Recognition()
    recognition.lang = navigator.language || 'en-US'
    recognition.interimResults = false
    recognition.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript
      if (transcript) setAskQuestion((current) => `${current}${current ? ' ' : ''}${transcript}`.trim())
    }
    recognition.onerror = () => {
      setVoiceError('Voice input could not start. Check microphone permissions and try again.')
      setVoiceListening(false)
    }
    recognition.onend = () => {
      setVoiceListening(false)
      recognitionRef.current = null
    }
    recognitionRef.current = recognition
    setVoiceListening(true)
    try {
      recognition.start()
    } catch {
      setVoiceListening(false)
      setVoiceError('Voice input could not start. Please try again.')
    }
  }

  const simulateBall = async (kind: 'four' | 'wicket') => {
    if (!token) {
      openAuth('login')
      setAdminMessage('Sign in with an admin account to simulate a delivery.')
      return
    }
    setAdminBusy(true)
    setAdminMessage('')
    try {
      await apiRequest(`/api/matches/${MATCH_ID}/balls`, {
        method: 'POST',
        body: JSON.stringify({
          innings: Number(match?.innings || 1),
          over_num: Math.floor(legalBalls / 6) + 1,
          batter: 'Demo Batter',
          bowler: 'Demo Bowler',
          runs: kind === 'four' ? 4 : 0,
          is_wicket: kind === 'wicket',
          wicket_type: kind === 'wicket' ? 'bowled' : null,
          commentary: kind === 'four' ? 'Driven through the covers for four!' : 'Clean bowled! The stumps are rattled.',
        }),
      }, token)
      setAdminMessage(kind === 'four' ? 'A boundary was added to the live feed.' : 'A wicket was added to the live feed.')
    } catch (error) {
      setAdminMessage(getErrorMessage(error))
    } finally {
      setAdminBusy(false)
    }
  }

  const latestBall = balls[balls.length - 1]
  const summaryText = latestSummary || (latestBall?.commentary
    ? `Latest moment: ${latestBall.commentary}`
    : 'The AI innings read will appear here as match context becomes available.')

  return (
    <div className="min-h-screen bg-[#f4f4ee] pb-24 font-sans text-[#18271f] md:pb-10">
      <header className="sticky top-0 z-20 border-b border-[#e1e4dc] bg-[#f4f4ee]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <a href="#main" className="flex min-w-0 items-center gap-2.5 rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-emerald-700" aria-label="Krikbuzz Live home">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#123d2c] text-white shadow-sm">
              <Zap size={21} fill="currentColor" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block truncate text-base font-black tracking-tight sm:text-lg">Krikbuzz <span className="text-emerald-700">Live</span></span>
              <span className="hidden text-[10px] font-semibold uppercase tracking-[0.18em] text-[#7d887f] sm:block">Every ball. Every moment.</span>
            </span>
          </a>

          <div className="flex shrink-0 items-center gap-2">
            <div
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs font-bold ${
                activeConnection === 'live'
                  ? 'bg-emerald-100 text-emerald-800'
                  : activeConnection === 'offline'
                    ? 'bg-amber-100 text-amber-900'
                    : activeConnection === 'connecting'
                      ? 'bg-slate-100 text-slate-700'
                      : 'bg-rose-100 text-rose-800'
              }`}
              role="status"
              aria-live="polite"
              aria-label={`Live connection ${activeConnection}`}
            >
              {activeConnection === 'live' ? <Radio size={14} aria-hidden="true" /> : activeConnection === 'offline' ? <WifiOff size={14} aria-hidden="true" /> : <Wifi size={14} aria-hidden="true" />}
              <span className="hidden sm:inline">{activeConnection === 'live' ? 'Live' : activeConnection === 'offline' ? 'Offline' : activeConnection === 'connecting' ? 'Connecting' : 'Reconnecting'}</span>
              <span className="sm:hidden">{activeConnection === 'live' ? 'Live' : activeConnection === 'offline' ? 'Offline' : '…'}</span>
            </div>

            {!isOnline && offlineCacheAvailable && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#fff4d8] px-2 py-1.5 text-[10px] font-bold text-amber-900 sm:px-2.5 sm:text-[11px]" aria-label="Offline cached match data">
                <Check size={13} aria-hidden="true" /> Cached
              </span>
            )}

            <button
              type="button"
              onClick={() => void toggleNotifications()}
              className={`grid size-9 place-items-center rounded-xl border transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 ${
                notificationEnabled ? 'border-emerald-700 bg-emerald-700 text-white' : 'border-[#dfe4dc] bg-white text-[#526157] hover:bg-[#eff5ed]'
              }`}
              aria-label={notificationEnabled ? 'Turn off wicket push notifications' : 'Turn on wicket push notifications'}
              aria-pressed={notificationEnabled}
              title={notificationEnabled ? 'Wicket alerts on' : 'Enable wicket alerts'}
            >
              {notificationEnabled ? <Bell size={17} aria-hidden="true" /> : <BellOff size={17} aria-hidden="true" />}
            </button>

            {user ? (
              <div className="group relative">
                <button
                  type="button"
                  className="flex max-w-32 items-center gap-2 rounded-xl border border-[#dfe4dc] bg-white px-2 py-1.5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-700"
                  aria-label={`Signed in as ${user.name}. Open account options`}
                  aria-haspopup="true"
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-[#dceee0] text-[10px] font-black text-[#175539]" aria-hidden="true">{initials(user.name)}</span>
                  <span className="hidden truncate text-xs font-bold sm:block">{user.name}</span>
                </button>
                <div className="invisible absolute right-0 top-full z-30 mt-2 w-40 rounded-xl border border-[#e2e7df] bg-white p-2 opacity-0 shadow-xl transition group-focus-within:visible group-focus-within:opacity-100 group-hover:visible group-hover:opacity-100">
                  <p className="truncate px-2 py-1 text-[11px] text-[#7a857d]">{user.role === 'admin' ? 'Administrator' : user.email}</p>
                  <button type="button" onClick={signOut} className="w-full rounded-lg px-2 py-2 text-left text-sm font-semibold hover:bg-[#f4f4ee]">Sign out</button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => openAuth('login')}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#173f2f] px-3 py-2 text-xs font-bold text-white transition hover:bg-[#0f3023] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700"
                aria-label="Open login and signup"
              >
                <LogIn size={15} aria-hidden="true" /><span className="hidden sm:inline">Sign in</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {!isOnline && (
        <div
          className="border-b border-amber-300 bg-amber-100 px-4 py-2 text-center text-sm font-bold text-amber-950"
          role="status"
          aria-live="polite"
        >
          Offline Mode — showing saved match data when available.
        </div>
      )}

      <main id="main" className="mx-auto max-w-6xl px-4 pb-8 pt-5 sm:px-6 sm:pt-8 lg:px-8">
        {(notificationError || cacheWarning || loadError) && (
          <div className="mb-4 space-y-2" aria-live="polite">
            {notificationError && <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950" role="status">{notificationError}</p>}
            {cacheWarning && <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950" role="status">{cacheWarning}</p>}
            {loadError && <p className={`rounded-xl border px-4 py-3 text-sm ${match ? 'border-amber-200 bg-amber-50 text-amber-950' : 'border-rose-200 bg-rose-50 text-rose-900'}`} role="alert">{loadError}</p>}
          </div>
        )}

        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="mb-1 flex items-center gap-2 text-[11px] font-black uppercase tracking-[0.18em] text-emerald-800">
              <span className="relative flex size-2">
                <span className={`absolute inline-flex size-full rounded-full opacity-75 ${activeConnection === 'live' ? 'animate-ping bg-rose-500' : 'bg-slate-400'}`} />
                <span className={`relative inline-flex size-2 rounded-full ${activeConnection === 'live' ? 'bg-rose-600' : 'bg-slate-500'}`} />
              </span>
              Match centre
            </div>
            <h1 className="text-2xl font-black tracking-tight sm:text-3xl">{match?.team1 || 'Home'} <span className="font-medium text-[#879188]">vs</span> {match?.team2 || 'Away'}</h1>
          </div>
          <div className="flex items-center gap-2">
            {match?.status && <span className="rounded-full border border-[#d9e3da] bg-white px-3 py-1.5 text-xs font-semibold text-[#526157]">{String(match.status)}</span>}
            <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-100 px-3 py-1.5 text-xs font-black uppercase tracking-wide text-rose-800">
              <span className="size-1.5 rounded-full bg-rose-600" /> Live
            </span>
          </div>
        </div>

        <section className="overflow-hidden rounded-[26px] border border-[#dfe5dc] bg-white shadow-[0_12px_42px_rgba(27,54,38,0.07)]" aria-label="Live scoreboard">
          <div className="relative overflow-hidden bg-[#123d2c] px-5 py-6 text-white sm:px-8 sm:py-8">
            <div className="pointer-events-none absolute -right-10 -top-20 size-60 rounded-full border-[34px] border-white/[0.04]" />
            <div className="pointer-events-none absolute -bottom-28 right-28 size-60 rounded-full border-[24px] border-white/[0.035]" />
            <div className="relative grid gap-6 md:grid-cols-[1fr_auto] md:items-end">
              <div>
                <p className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.17em] text-emerald-200">
                  <Activity size={14} aria-hidden="true" /> Innings {Number(match?.innings || 1)}
                </p>
                {loading && !match ? (
                  <div className="h-14 w-52 animate-pulse rounded-xl bg-white/10" aria-label="Loading scoreboard" />
                ) : (
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="text-5xl font-black tracking-[-0.06em] sm:text-6xl" aria-label={`${matchRuns} runs, ${matchWickets} wickets`}>{matchRuns}<span className="mx-1 text-emerald-300">/</span>{matchWickets}</span>
                    <span className="text-lg font-semibold text-emerald-100 sm:text-xl">({overs} ov)</span>
                  </div>
                )}
                <p className="mt-2 text-sm font-medium text-emerald-100/80">{match?.team1 || 'Home'} batting</p>
              </div>

              <div className="grid grid-cols-2 gap-2 md:min-w-64">
                <div className="rounded-2xl border border-white/10 bg-white/[0.07] p-3.5">
                  <p className="text-[10px] font-bold uppercase tracking-[0.15em] text-emerald-200">Run rate</p>
                  <p className="mt-1 text-2xl font-black">{runRate.toFixed(2)}</p>
                </div>
                <div className="rounded-2xl border border-white/10 bg-white/[0.07] p-3.5">
                  <p className="text-[10px] font-bold uppercase tracking-[0.15em] text-emerald-200">Target</p>
                  <p className="mt-1 text-2xl font-black">{match?.target ? String(match.target) : '—'}</p>
                </div>
              </div>
            </div>
          </div>

          <div className="grid gap-3 p-4 sm:grid-cols-[1fr_auto] sm:items-center sm:px-6 sm:py-4">
            <div className="flex gap-3 rounded-2xl bg-[#f1f7f0] p-3.5 sm:p-4">
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-white text-emerald-800 shadow-sm">
                <Sparkles size={18} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="mb-0.5 text-[10px] font-black uppercase tracking-[0.16em] text-emerald-800">AI innings read</p>
                <p className="text-sm leading-5 text-[#405548]" aria-live="polite">{summaryText}</p>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 text-xs text-[#78847b] sm:justify-end">
              <span className="inline-flex items-center gap-1.5"><Clock3 size={14} aria-hidden="true" /> {balls.length ? `${balls.length} deliveries tracked` : 'Waiting for first ball'}</span>
              {!isOnline && offlineCacheAvailable && <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-1 font-bold text-amber-900"><WifiOff size={12} aria-hidden="true" /> Offline cached</span>}
            </div>
          </div>
        </section>

        {user?.role === 'admin' && (
          <section className="mt-4 flex flex-wrap items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3" aria-label="Admin simulate controls">
            <span className="mr-auto inline-flex items-center gap-2 text-xs font-black uppercase tracking-wider text-emerald-900"><ShieldCheck size={16} aria-hidden="true" /> Admin simulate</span>
            <button type="button" disabled={adminBusy} onClick={() => void simulateBall('four')} className="rounded-xl bg-white px-3 py-2 text-xs font-bold text-emerald-900 shadow-sm hover:bg-emerald-100 disabled:opacity-50">Simulate 4</button>
            <button type="button" disabled={adminBusy} onClick={() => void simulateBall('wicket')} className="rounded-xl bg-white px-3 py-2 text-xs font-bold text-rose-800 shadow-sm hover:bg-rose-50 disabled:opacity-50">Simulate wicket</button>
            {adminMessage && <span className="w-full text-xs text-emerald-900 sm:w-auto" role="status">{adminMessage}</span>}
          </section>
        )}

        <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-[#dfe5dc] bg-white/95 px-2 pb-[max(env(safe-area-inset-bottom),0.5rem)] pt-2 shadow-[0_-8px_24px_rgba(23,47,33,0.08)] backdrop-blur md:static md:mt-6 md:rounded-2xl md:border md:p-1.5 md:shadow-none" aria-label="Match sections">
          <div className="mx-auto grid max-w-6xl grid-cols-4 gap-1">
            {tabs.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                id={`tab-${id}`}
                type="button"
                role="tab"
                aria-selected={activeTab === id}
                aria-controls={`panel-${id}`}
                onClick={() => setActiveTab(id)}
                className={`flex min-h-12 flex-col items-center justify-center gap-1 rounded-xl px-1 text-[10px] font-bold transition sm:flex-row sm:gap-2 sm:text-sm md:min-h-11 ${
                  activeTab === id ? 'bg-[#e6f2e7] text-[#145333]' : 'text-[#7a867d] hover:bg-[#f4f6f1] hover:text-[#314b3b]'
                }`}
              >
                <Icon size={17} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </nav>

        <div className="mt-5 min-h-[360px]" role="tabpanel" id={`panel-${activeTab}`} aria-labelledby={`tab-${activeTab}`}>
          {activeTab === 'live' && (
            <section aria-label="Live ball-by-ball feed">
              <div className="mb-4 flex items-end justify-between gap-3">
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.18em] text-emerald-800">The action</p>
                  <h2 className="mt-1 text-xl font-black tracking-tight sm:text-2xl">Live ball-by-ball</h2>
                </div>
                <span className="rounded-full bg-white px-3 py-1.5 text-xs font-bold text-[#6e7c72] shadow-sm">{balls.length} balls</span>
              </div>
              {feedError && <p className="mb-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900" role="alert">{feedError}</p>}
              {loading && !match ? (
                <div className="rounded-2xl border border-[#e2e6df] bg-white p-6 text-sm text-[#68766c]" role="status">Loading the live feed…</div>
              ) : balls.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[#cbd6cc] bg-white px-5 py-12 text-center">
                  <span className="mx-auto mb-3 grid size-12 place-items-center rounded-2xl bg-[#edf5eb] text-emerald-800"><Radio size={22} aria-hidden="true" /></span>
                  <h3 className="font-bold">The first ball is yet to be bowled</h3>
                  <p className="mt-1 text-sm text-[#78847b]">Live commentary will appear here as the match unfolds.</p>
                </div>
              ) : (
                <ol className="space-y-2.5" aria-label="Ball-by-ball commentary">
                  {[...balls].reverse().map((ball) => (
                    <li key={`${ball.seq}-${ball.id || ''}`} className="flex gap-3 rounded-2xl border border-[#e4e8e1] bg-white p-3.5 shadow-[0_3px_12px_rgba(20,50,31,0.025)] sm:items-center sm:p-4">
                      <span className="grid size-12 shrink-0 place-items-center rounded-xl bg-[#f1f5ef] text-center text-xs font-black leading-tight text-[#3d5745]" aria-label={`Over ${ball.over_num ?? '?'}, ball ${ball.ball_in_over ?? '?'}`}>
                        <span>{ball.over_num ?? '—'}.{ball.ball_in_over ?? '—'}</span>
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex flex-wrap items-center gap-1.5">
                          {ball.is_wicket && <span className="rounded-md bg-rose-100 px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-rose-800">Wicket</span>}
                          {!ball.is_wicket && Number(ball.runs) === 4 && <span className="rounded-md bg-emerald-100 px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-emerald-800">4 · FOUR</span>}
                          {!ball.is_wicket && Number(ball.runs) === 6 && <span className="rounded-md bg-amber-100 px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-amber-900">6 · SIX</span>}
                          {ball.extra_type && <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-bold uppercase text-slate-700">{ball.extra_type}</span>}
                          <span className="text-[11px] font-semibold text-[#859087]">{ball.batter || 'Batter'}{ball.bowler ? ` · ${ball.bowler}` : ''}</span>
                        </div>
                        <p className="text-sm leading-5 text-[#3f5044]">{ball.commentary || (ball.is_wicket ? `${ball.batter || 'Batter'} is out.` : `${Number(ball.runs || 0)} run${Number(ball.runs || 0) === 1 ? '' : 's'} from the delivery.`)}</p>
                      </div>
                      <span className={`hidden min-w-9 rounded-lg px-2 py-1 text-center text-sm font-black sm:inline-block ${ball.is_wicket ? 'bg-rose-100 text-rose-800' : Number(ball.runs) >= 4 ? 'bg-emerald-100 text-emerald-800' : 'bg-[#f3f5f0] text-[#405548]'}`}>
                        {ball.is_wicket ? 'W' : Number(ball.runs || 0)}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          )}

          {activeTab === 'predict' && (
            <section className="grid gap-5 lg:grid-cols-[0.9fr_1.1fr]" aria-label="Predictions and leaderboard">
              <div className="rounded-2xl border border-[#e1e6de] bg-white p-5 shadow-sm sm:p-6">
                <div className="mb-5 flex items-start justify-between gap-3">
                  <div>
                    <p className="text-[10px] font-black uppercase tracking-[0.18em] text-emerald-800">Read the game</p>
                    <h2 className="mt-1 text-xl font-black tracking-tight">Predict the over</h2>
                    <p className="mt-1 text-sm text-[#7b867d]">Pick the total runs for over {nextOver}.</p>
                  </div>
                  <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#f0f7ec] text-emerald-800"><Target size={20} aria-hidden="true" /></span>
                </div>
                <form onSubmit={(event) => void submitPrediction(event)}>
                  <fieldset>
                    <legend className="mb-2 text-xs font-bold text-[#536157]">Runs in over {nextOver}</legend>
                    <div className="grid grid-cols-3 gap-2">
                      {buckets.map((bucket) => (
                        <button
                          key={bucket}
                          type="button"
                          aria-pressed={predictionBucket === bucket}
                          onClick={() => { setPredictionBucket(bucket); setPredictionError(''); setPredictionNotice('') }}
                          className={`rounded-xl border px-2 py-3 text-sm font-black transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 ${
                            predictionBucket === bucket ? 'border-emerald-700 bg-emerald-700 text-white' : 'border-[#dfe5dc] bg-white text-[#3c5143] hover:border-emerald-500 hover:bg-[#f4f8f2]'
                          }`}
                        >
                          {bucket}
                        </button>
                      ))}
                    </div>
                  </fieldset>
                  {predictionError && <p className="mt-3 rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-900" role="alert">{predictionError}</p>}
                  {predictionNotice && <p className="mt-3 rounded-xl bg-emerald-50 px-3 py-2.5 text-sm text-emerald-900" role="status">{predictionNotice}</p>}
                  <button type="submit" disabled={predictionSending} className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-[#173f2f] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#0f3023] disabled:cursor-wait disabled:opacity-60">
                    {predictionSending ? <span className="animate-pulse">Locking in…</span> : <>Lock my prediction <ChevronRight size={17} aria-hidden="true" /></>}
                  </button>
                </form>
                <p className="mt-3 flex items-start gap-2 text-xs leading-5 text-[#829087]"><LockKeyhole size={13} className="mt-0.5 shrink-0" aria-hidden="true" />One prediction per over. Picks lock once the over begins.</p>
              </div>

              <div className="rounded-2xl border border-[#e1e6de] bg-white p-5 shadow-sm sm:p-6">
                <div className="mb-5 flex items-center justify-between gap-3">
                  <div>
                    <p className="text-[10px] font-black uppercase tracking-[0.18em] text-emerald-800">The crowd</p>
                    <h2 className="mt-1 text-xl font-black tracking-tight">Live leaderboard</h2>
                  </div>
                  <span className="grid size-10 place-items-center rounded-xl bg-amber-50 text-amber-700"><Trophy size={20} aria-hidden="true" /></span>
                </div>
                {leaderboardError && <p className="mb-3 rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-900" role="alert">{leaderboardError}</p>}
                {leaderboard.length === 0 ? (
                  <div className="rounded-xl bg-[#f7f8f4] px-4 py-9 text-center">
                    <Crown size={24} className="mx-auto mb-2 text-[#9ba79d]" aria-hidden="true" />
                    <p className="text-sm font-bold text-[#59685d]">{isOnline ? 'No predictions yet' : 'Leaderboard unavailable offline'}</p>
                    <p className="mt-1 text-xs text-[#8a958c]">Make the first call and claim the top spot.</p>
                  </div>
                ) : (
                  <ol className="space-y-2" aria-label="Top predictors">
                    {leaderboard.map((entry, index) => (
                      <li key={entry.id ?? `${entry.name}-${index}`} className="flex items-center gap-3 rounded-xl bg-[#f7f8f4] px-3 py-2.5">
                        <span className={`grid size-8 shrink-0 place-items-center rounded-lg text-xs font-black ${index === 0 ? 'bg-amber-100 text-amber-800' : 'bg-white text-[#68766c]'}`}>{index + 1}</span>
                        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[#e1efe2] text-[10px] font-black text-emerald-900" aria-hidden="true">{initials(entry.name)}</span>
                        <span className="min-w-0 flex-1 truncate text-sm font-bold">{entry.name}</span>
                        <span className="text-right">
                          <span className="block text-sm font-black text-[#1f4933]">{Number(entry.points) || 0} pts</span>
                          <span className="text-[10px] text-[#869187]">{Number(entry.predictions_count) || 0} picks</span>
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
                {!isOnline && offlineCacheAvailable && <p className="mt-3 text-xs text-amber-900" role="status">Leaderboard updates when you’re back online.</p>}
              </div>
            </section>
          )}

          {activeTab === 'chat' && (
            <section className="mx-auto max-w-3xl" aria-label="Fan chat">
              <div className="mb-4 flex items-end justify-between gap-3">
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.18em] text-emerald-800">The stands</p>
                  <h2 className="mt-1 text-xl font-black tracking-tight sm:text-2xl">Fan Chat</h2>
                </div>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-xs font-bold text-[#68766c] shadow-sm"><span className={`size-1.5 rounded-full ${activeConnection === 'live' ? 'bg-emerald-500' : 'bg-slate-400'}`} />{activeConnection === 'live' ? 'Live chat' : 'Chat reconnecting'}</span>
              </div>
              <div className="flex min-h-[360px] flex-col overflow-hidden rounded-2xl border border-[#e1e6de] bg-white shadow-sm">
                <div className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-5" aria-live="polite" aria-label="Chat messages">
                  {chatLoadError && chatMessages.length === 0 && <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">{chatLoadError}</p>}
                  {chatMessages.length === 0 ? (
                    <div className="grid min-h-[260px] place-content-center text-center">
                      <span className="mx-auto mb-3 grid size-12 place-items-center rounded-2xl bg-[#edf5eb] text-emerald-800"><MessageCircle size={22} aria-hidden="true" /></span>
                      <p className="font-bold">The chat is warming up</p>
                      <p className="mt-1 text-sm text-[#818c83]">Be the first to share your match moment.</p>
                    </div>
                  ) : chatMessages.map((message, index) => (
                    <article key={message.id ?? `${message.user_name}-${index}-${message.text}`} className="flex items-start gap-2.5">
                      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[#e2f0e2] text-[10px] font-black text-emerald-900" aria-hidden="true">{initials(message.user_name)}</span>
                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex items-baseline gap-2">
                          <span className="truncate text-xs font-black">{message.user_name || 'Fan'}</span>
                          <time className="text-[10px] text-[#939d94]">{formatTime(message.created_at)}</time>
                        </div>
                        <p className="w-fit max-w-full rounded-2xl rounded-tl-md bg-[#f3f6f1] px-3 py-2 text-sm leading-5 text-[#435348]">{message.text}</p>
                      </div>
                    </article>
                  ))}
                  <div ref={chatEndRef} />
                </div>
                <form onSubmit={(event) => void submitChat(event)} className="border-t border-[#edf0eb] bg-[#fbfcfa] p-3 sm:p-4">
                  {chatError && <p className="mb-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-900" role="alert">{chatError}</p>}
                  <div className="flex items-center gap-2">
                    <label className="sr-only" htmlFor="chat-message">Write a message</label>
                    <input
                      id="chat-message"
                      value={chatText}
                      onChange={(event) => setChatText(event.target.value)}
                      maxLength={500}
                      placeholder={user ? 'Share your match take…' : 'Sign in to join the chat'}
                      className="min-w-0 flex-1 rounded-xl border border-[#dfe5dc] bg-white px-3.5 py-3 text-sm outline-none placeholder:text-[#a0aaa1] focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
                    />
                    <button type="submit" disabled={chatSending || !chatText.trim()} className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#173f2f] text-white transition hover:bg-[#0f3023] disabled:cursor-not-allowed disabled:opacity-50" aria-label="Send chat message">
                      <Send size={17} aria-hidden="true" />
                    </button>
                  </div>
                  <p className="mt-2 text-[10px] text-[#929c93]">Keep it kind. Messages are moderated.</p>
                </form>
              </div>
            </section>
          )}

          {activeTab === 'ask' && (
            <section className="mx-auto max-w-3xl" aria-label="Ask the match AI">
              <div className="mb-5">
                <p className="text-[10px] font-black uppercase tracking-[0.18em] text-emerald-800">Powered by match facts</p>
                <h2 className="mt-1 text-xl font-black tracking-tight sm:text-2xl">Ask the match</h2>
                <p className="mt-1 max-w-xl text-sm leading-6 text-[#758178]">Get grounded answers about this innings, based on the ball-by-ball data.</p>
              </div>
              <div className="rounded-2xl border border-[#e1e6de] bg-white p-4 shadow-sm sm:p-6">
                <div className="mb-5 flex items-center gap-3 rounded-xl bg-[#f1f7f0] p-3.5">
                  <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-white text-emerald-800"><Sparkles size={19} aria-hidden="true" /></span>
                  <p className="text-sm leading-5 text-[#526257]">Ask about players, overs, or key moments. The answer stays grounded in the match feed.</p>
                </div>
                <div className="mb-4 flex flex-wrap gap-2" aria-label="Suggested questions">
                  {suggestedQuestions.map((question) => (
                    <button key={question} type="button" onClick={() => setAskQuestion(question)} className="rounded-full border border-[#dfe6dc] bg-white px-3 py-2 text-xs font-semibold text-[#526157] transition hover:border-emerald-600 hover:bg-[#f2f8f1] hover:text-emerald-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-700">
                      {question}
                    </button>
                  ))}
                </div>
                <form onSubmit={(event) => void submitQuestion(event)}>
                  <label htmlFor="ask-question" className="sr-only">Ask a question about the match</label>
                  <div className="flex items-center gap-2 rounded-2xl border border-[#dfe5dc] bg-[#fbfcfa] p-2 focus-within:border-emerald-600 focus-within:ring-2 focus-within:ring-emerald-100">
                    <input
                      id="ask-question"
                      value={askQuestion}
                      onChange={(event) => setAskQuestion(event.target.value)}
                      placeholder="Ask anything about this innings…"
                      className="min-w-0 flex-1 bg-transparent px-2 py-2 text-sm outline-none placeholder:text-[#a0aaa1]"
                    />
                    <button
                      type="button"
                      onClick={voiceListening ? () => recognitionRef.current?.stop() : startVoiceInput}
                      aria-label={voiceListening ? 'Stop voice input' : 'Start voice input'}
                      aria-pressed={voiceListening}
                      className={`grid size-10 shrink-0 place-items-center rounded-xl transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 ${voiceListening ? 'bg-rose-100 text-rose-800' : 'bg-white text-[#596a5e] hover:bg-[#eaf3e9]'}`}
                    >
                      {voiceListening ? <MicOff size={17} aria-hidden="true" /> : <Mic size={17} aria-hidden="true" />}
                    </button>
                    <button type="submit" disabled={askLoading || !askQuestion.trim()} className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#173f2f] text-white transition hover:bg-[#0f3023] disabled:cursor-not-allowed disabled:opacity-50" aria-label="Ask AI">
                      {askLoading ? <span className="size-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-label="Loading answer" /> : <ArrowUpRight size={19} aria-hidden="true" />}
                    </button>
                  </div>
                </form>
                {voiceListening && <p className="mt-2 inline-flex items-center gap-1.5 text-xs font-semibold text-rose-700" role="status"><AudioLines size={14} aria-hidden="true" /> Listening… speak your question.</p>}
                {voiceError && <p className="mt-2 text-sm text-amber-900" role="status">{voiceError}</p>}
                {askError && <p className="mt-3 rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-900" role="alert">{askError}</p>}
                {askAnswer && (
                  <article className="mt-5 rounded-2xl border border-emerald-100 bg-[#f5faf3] p-4 sm:p-5" aria-live="polite">
                    <p className="mb-2 flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.16em] text-emerald-800"><Sparkles size={13} aria-hidden="true" /> Match answer</p>
                    <p className="text-sm leading-6 text-[#394d3e]">{askAnswer}</p>
                  </article>
                )}
                {!askAnswer && !askError && (
                  <p className="mt-4 flex items-center gap-1.5 text-xs text-[#8b968d]"><CircleHelp size={13} aria-hidden="true" /> Answers may be unavailable when match data is limited.</p>
                )}
              </div>
            </section>
          )}
        </div>
      </main>

      <footer className="hidden border-t border-[#e0e5dd] px-6 py-5 text-center text-xs text-[#88938a] md:block">
        Krikbuzz Live <span className="mx-1">·</span> Follow every delivery together.
      </footer>

      {authMode && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-[#14251b]/55 p-0 backdrop-blur-sm sm:items-center sm:p-4" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setAuthMode(null) }}>
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="auth-title"
            className="w-full max-w-md rounded-t-[26px] bg-white p-5 shadow-2xl sm:rounded-[26px] sm:p-7"
          >
            <div className="mb-5 flex items-start justify-between gap-4">
              <div>
                <span className="mb-3 grid size-11 place-items-center rounded-xl bg-[#e8f3e7] text-emerald-800">{authMode === 'signup' ? <UserPlus size={20} aria-hidden="true" /> : <LogIn size={20} aria-hidden="true" />}</span>
                <h2 id="auth-title" className="text-xl font-black tracking-tight">{authMode === 'signup' ? 'Join the crowd' : 'Welcome back'}</h2>
                <p className="mt-1 text-sm text-[#78847b]">{authMode === 'signup' ? 'Create an account to predict and chat.' : 'Sign in to make predictions and chat.'}</p>
              </div>
              <button type="button" onClick={() => setAuthMode(null)} className="grid size-9 place-items-center rounded-xl text-[#7a867d] hover:bg-[#f2f5f0] focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-700" aria-label="Close sign in dialog"><X size={18} aria-hidden="true" /></button>
            </div>
            <div className="mb-5 grid grid-cols-2 rounded-xl bg-[#f3f5f1] p-1" role="tablist" aria-label="Choose sign in or signup">
              <button type="button" role="tab" aria-selected={authMode === 'login'} onClick={() => { setAuthMode('login'); setAuthError('') }} className={`rounded-lg py-2 text-sm font-bold ${authMode === 'login' ? 'bg-white text-[#173f2f] shadow-sm' : 'text-[#7d887f]'}`}>Sign in</button>
              <button type="button" role="tab" aria-selected={authMode === 'signup'} onClick={() => { setAuthMode('signup'); setAuthError('') }} className={`rounded-lg py-2 text-sm font-bold ${authMode === 'signup' ? 'bg-white text-[#173f2f] shadow-sm' : 'text-[#7d887f]'}`}>Create account</button>
            </div>
            <form onSubmit={(event) => void submitAuth(event)} className="space-y-3">
              {authMode === 'signup' && (
                <div>
                  <label htmlFor="auth-name" className="mb-1.5 block text-xs font-bold text-[#536157]">Name</label>
                  <input id="auth-name" required value={authName} onChange={(event) => setAuthName(event.target.value)} autoComplete="name" className="w-full rounded-xl border border-[#dfe5dc] px-3.5 py-3 text-sm outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" placeholder="Your name" />
                </div>
              )}
              <div>
                <label htmlFor="auth-email" className="mb-1.5 block text-xs font-bold text-[#536157]">Email</label>
                <input id="auth-email" required type="email" value={authEmail} onChange={(event) => setAuthEmail(event.target.value)} autoComplete="email" className="w-full rounded-xl border border-[#dfe5dc] px-3.5 py-3 text-sm outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" placeholder="you@example.com" />
              </div>
              <div>
                <label htmlFor="auth-password" className="mb-1.5 block text-xs font-bold text-[#536157]">Password</label>
                <input id="auth-password" required type="password" minLength={6} value={authPassword} onChange={(event) => setAuthPassword(event.target.value)} autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'} className="w-full rounded-xl border border-[#dfe5dc] px-3.5 py-3 text-sm outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" placeholder="At least 6 characters" />
              </div>
              {authError && <p className="rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-900" role="alert">{authError}</p>}
              <button type="submit" disabled={authLoading} className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-[#173f2f] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#0f3023] disabled:opacity-60">
                {authLoading ? 'Please wait…' : authMode === 'signup' ? 'Create account' : 'Sign in'} <ChevronRight size={16} aria-hidden="true" />
              </button>
            </form>
            <p className="mt-4 text-center text-[11px] text-[#89948b]">Your account keeps predictions and chat linked to you.</p>
          </section>
        </div>
      )}
    </div>
  )
}

export default App
