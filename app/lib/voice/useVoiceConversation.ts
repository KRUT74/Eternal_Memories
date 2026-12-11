"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { CommitStrategy, RealtimeEvents, Scribe, type RealtimeConnection } from "@elevenlabs/client"
import { LimitReachedError, SpeechQueue } from "./speechQueue"
import type { SendOptions } from "../useChat"

export type VoiceStatus = "idle" | "connecting" | "listening" | "thinking" | "speaking"

/** How long a pause it waits through before replying. */
export type Patience = "quick" | "relaxed" | "patient"

// silenceSecs: the pause after which Scribe treats a stretch of speech as ended.
// holdMs: a further wait before replying, in case they carry on; longer when the
// words so far sound unfinished ("…and", "um"). Speech in that time joins the same message.
export const PATIENCE: Record<Patience, { label: string; silenceSecs: number; holdMs: number; unfinishedHoldMs: number }> = {
  quick: { label: "Quick", silenceSecs: 1.0, holdMs: 300, unfinishedHoldMs: 1500 },
  relaxed: { label: "Relaxed", silenceSecs: 1.6, holdMs: 800, unfinishedHoldMs: 2500 },
  patient: { label: "Patient", silenceSecs: 2.4, holdMs: 1200, unfinishedHoldMs: 3500 },
}
const PATIENCE_KEY = "em_voice_patience"

function storedPatience(): Patience {
  try {
    const value = localStorage.getItem(PATIENCE_KEY)
    if (value === "quick" || value === "relaxed" || value === "patient") return value
  } catch {
    // Storage blocked: use the default.
  }
  return "relaxed"
}

/** Words that usually mean more is coming: "and…", "because…", "um…". */
const UNFINISHED = /(\b(and|but|so|because|or|then|um+|uh+|erm*|like|i mean|you know)|[,…:]|\.\.\.)$/i
const soundsUnfinished = (text: string) => UNFINISHED.test(text.trim().replace(/(?<!\.)[.!]+$/, "").trim())

interface VoiceOptions {
  send: (text: string, options: SendOptions) => Promise<string | null>
}

// Words heard while the companion is preparing or speaking a reply before it stops to listen.
const BARGE_IN_WORDS = 2
// Voice mode switches itself off after this long with nothing said.
const IDLE_TIMEOUT_MS = 60_000

// If no words have been heard this long after listening starts, explain why.
const NOTHING_HEARD_HINT_MS = 8_000
// Below this RMS level the microphone is delivering silence, not a quiet room. A
// "dead" input (e.g. after the computer slept or the audio device changed)
// produces exact zeros; even a quiet room with noise suppression is well above this.
const SILENT_INPUT_RMS = 0.0005

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length

const NO_SIGNAL =
  "No sound is reaching your microphone. Reload this page (this often fixes it after your computer has slept or your headphones changed), and check which microphone your browser is using (site settings → Microphone)."
const NO_WORDS = "I can hear sound but no words yet. Go ahead and speak, a little closer to the microphone if you can."

/** Turns a getUserMedia failure into a message that says what to do about it. */
function microphoneErrorMessage(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ""
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "Microphone access is blocked for this site. Click the icon to the left of the address bar, set Microphone to Allow, and try again. On a Mac, also allow your browser under System Settings → Privacy & Security → Microphone."
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return "No microphone was found. Connect one or check your computer's sound input settings, then try again."
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "Your microphone couldn't start. It may be in use by another app such as Zoom or Teams. Close it and try again."
    default:
      return "Couldn't start the microphone. You can keep typing instead."
  }
}

/**
 * Hands-free voice conversation: ElevenLabs Scribe listens and decides when you've
 * finished speaking, the text goes through the normal chat pipeline, and the reply
 * is spoken back sentence by sentence. Talking over the reply interrupts it.
 */
export function useVoiceConversation({ send }: VoiceOptions) {
  const [status, setStatusState] = useState<VoiceStatus>("idle")
  const [partial, setPartial] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [hint, setHint] = useState<string | null>(null)
  /** Microphone input level, 0 to 1, for the meter in the voice bar. */
  const [level, setLevel] = useState(0)
  const [patience, setPatienceState] = useState<Patience>("relaxed")
  /** They paused: waiting a moment in case they carry on before replying. */
  const [holding, setHolding] = useState(false)

  const statusRef = useRef<VoiceStatus>("idle")
  const connectionRef = useRef<RealtimeConnection | null>(null)
  const queueRef = useRef<SpeechQueue | null>(null)
  const turnRef = useRef(0)
  const tokenExpiresAtRef = useRef(0)
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const heardAnythingRef = useRef(false)
  // Our own tap on the microphone, separate from Scribe's, to measure input level.
  const meterRef = useRef<{ stream: MediaStream; context: AudioContext; timer: ReturnType<typeof setInterval> } | null>(null)
  const peakRmsRef = useRef(0)
  const patienceRef = useRef<Patience>("relaxed")
  // What they've said so far this turn, across pauses, and the timer that sends it.
  const pendingRef = useRef("")
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sendRef = useRef(send)
  useEffect(() => {
    sendRef.current = send
  })

  const setStatus = (next: VoiceStatus) => {
    statusRef.current = next
    setStatusState(next)
  }

  const clearIdleTimer = () => {
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current)
    idleTimerRef.current = null
  }

  const clearHold = () => {
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current)
    holdTimerRef.current = null
    setHolding(false)
  }

  const clearHint = () => {
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    hintTimerRef.current = null
    setHint(null)
  }

  const startMeter = (stream: MediaStream, context: AudioContext) => {
    const analyser = context.createAnalyser()
    analyser.fftSize = 1024
    context.createMediaStreamSource(stream).connect(analyser)
    const samples = new Float32Array(analyser.fftSize)
    peakRmsRef.current = 0
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (const sample of samples) sum += sample * sample
      const rms = Math.sqrt(sum / samples.length)
      peakRmsRef.current = Math.max(peakRmsRef.current, rms)
      setLevel(Math.min(1, rms * 8))
    }, 100)
    meterRef.current = { stream, context, timer }
  }

  const stopMeter = () => {
    const meter = meterRef.current
    meterRef.current = null
    if (!meter) return
    clearInterval(meter.timer)
    meter.stream.getTracks().forEach((track) => track.stop())
    void meter.context.close().catch(() => {})
    setLevel(0)
  }

  /** What to say when no words have arrived: a dead microphone, or just no speech yet. */
  const silenceAdvice = () => (peakRmsRef.current < SILENT_INPUT_RMS ? NO_SIGNAL : NO_WORDS)

  const stop = useCallback((reason?: string) => {
    turnRef.current++
    clearIdleTimer()
    clearHint()
    clearHold()
    pendingRef.current = ""
    stopMeter()
    const connection = connectionRef.current
    connectionRef.current = null
    connection?.close()
    queueRef.current?.stop()
    setPartial("")
    setStatus("idle")
    if (reason) setError(reason)
  }, [])

  const armIdleTimer = useCallback(() => {
    clearIdleTimer()
    idleTimerRef.current = setTimeout(() => {
      if (statusRef.current !== "listening") return
      stop(
        heardAnythingRef.current
          ? "Voice mode ended after a minute of quiet."
          : peakRmsRef.current < SILENT_INPUT_RMS
            ? `Voice mode ended because no sound reached your microphone. ${NO_SIGNAL}`
            : "Voice mode ended because I couldn't make out any words.",
      )
    }, IDLE_TIMEOUT_MS)
  }, [stop])

  // Defined below; referenced by listen() for token renewal.
  const connectRef = useRef<() => Promise<boolean>>(async () => false)

  const listen = useCallback(() => {
    pendingRef.current = ""
    clearHold()
    setPartial("")
    setStatus("listening")
    armIdleTimer()
    // Listening tokens are paid for in blocks; reconnect between turns when one runs out.
    if (Date.now() > tokenExpiresAtRef.current) void connectRef.current()
  }, [armIdleTimer])

  const handleUtterance = useCallback(
    async (text: string) => {
      if (statusRef.current === "thinking" || statusRef.current === "idle") return
      queueRef.current?.stop()
      const turn = ++turnRef.current
      clearIdleTimer()
      setPartial(text)
      setStatus("thinking")

      const reply = await sendRef.current(text, {
        mode: "voice",
        onTextDelta: (delta) => {
          if (turn === turnRef.current) queueRef.current?.push(delta)
        },
      })
      if (turn !== turnRef.current) return
      if (reply === null) {
        // The chat shows the error; keep listening so the user can try again.
        listen()
        return
      }
      queueRef.current?.flush()
    },
    [listen],
  )

  /** Sends everything said this turn as one message. */
  const sendPending = () => {
    holdTimerRef.current = null
    setHolding(false)
    const text = pendingRef.current.trim()
    pendingRef.current = ""
    if (text && statusRef.current === "listening") void handleUtteranceRef.current(text)
  }
  const handleUtteranceRef = useRef(handleUtterance)
  useEffect(() => {
    handleUtteranceRef.current = handleUtterance
  }, [handleUtterance])

  const connect = useCallback(async (): Promise<boolean> => {
    const res = await fetch("/api/voice/token", { cache: "no-store" })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      stop(data.error || "Voice is unavailable right now. You can keep typing.")
      return false
    }
    if (statusRef.current === "idle") return false

    connectionRef.current?.close()
    const connection = Scribe.connect({
      token: data.token,
      modelId: data.modelId,
      commitStrategy: CommitStrategy.VAD,
      vadSilenceThresholdSecs: PATIENCE[patienceRef.current].silenceSecs,
      microphone: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    connectionRef.current = connection
    tokenExpiresAtRef.current = Date.now() + data.validForSeconds * 1000

    connection.on(RealtimeEvents.SESSION_STARTED, () => {
      if (statusRef.current === "connecting") listen()
    })
    connection.on(RealtimeEvents.PARTIAL_TRANSCRIPT, (message) => {
      if (connectionRef.current !== connection) return
      const text = message.text ?? ""
      if (text.trim() && !heardAnythingRef.current) {
        heardAnythingRef.current = true
        clearHint()
      }
      if ((statusRef.current === "speaking" || statusRef.current === "thinking") && wordCount(text) >= BARGE_IN_WORDS) {
        // They're still talking: drop the reply that's on its way or playing, and listen.
        // A reply already written stays in the chat; it just isn't spoken.
        turnRef.current++
        queueRef.current?.stop()
        setStatus("listening")
      }
      if (statusRef.current === "listening") {
        if (text.trim() && holdTimerRef.current) {
          // They carried on after a pause: keep the turn open, with a safety net in
          // case Scribe never closes this stretch (e.g. it was only a noise).
          clearHold()
          const { silenceSecs, unfinishedHoldMs } = PATIENCE[patienceRef.current]
          holdTimerRef.current = setTimeout(sendPending, silenceSecs * 1000 + unfinishedHoldMs)
        }
        setPartial([pendingRef.current, text].filter((t) => t.trim()).join(" "))
        armIdleTimer()
      }
    })
    connection.on(RealtimeEvents.COMMITTED_TRANSCRIPT, (message) => {
      if (connectionRef.current !== connection) return
      const text = (message.text ?? "").trim()
      if (!text || statusRef.current !== "listening") return
      // A pause ended this stretch of speech. Wait a moment before replying, longer
      // if it sounds unfinished; speaking again in that time keeps the turn going.
      pendingRef.current = [pendingRef.current, text].filter(Boolean).join(" ")
      setPartial(pendingRef.current)
      clearHold()
      const { holdMs, unfinishedHoldMs } = PATIENCE[patienceRef.current]
      setHolding(true)
      holdTimerRef.current = setTimeout(sendPending, soundsUnfinished(pendingRef.current) ? unfinishedHoldMs : holdMs)
    })
    connection.on(RealtimeEvents.AUTH_ERROR, () => stop("Voice session expired. Tap the microphone to start again."))
    connection.on(RealtimeEvents.QUOTA_EXCEEDED, () => stop("Voice is unavailable right now. You can keep typing."))
    connection.on(RealtimeEvents.ERROR, (message) => {
      console.error("Voice error", message)
      if (connectionRef.current === connection) stop("Voice connection had a problem. Tap the microphone to try again.")
    })
    connection.on(RealtimeEvents.CLOSE, () => {
      if (connectionRef.current === connection && statusRef.current !== "idle") {
        stop("Voice connection closed. Tap the microphone to start again.")
      }
    })
    return true
  }, [listen, armIdleTimer, stop])

  useEffect(() => {
    connectRef.current = connect
  }, [connect])

  /** Call from a click: asks for the microphone, unlocks audio, and starts listening. */
  const start = useCallback(async () => {
    if (statusRef.current !== "idle") return
    setError(null)

    if (!window.isSecureContext) {
      setError("Voice needs a secure connection. Open this page over https, or at localhost when running it locally.")
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof WebSocket === "undefined" || typeof AudioWorkletNode === "undefined") {
      setError("This browser doesn't support voice conversations. Try a recent Chrome, Edge, Safari or Firefox.")
      return
    }

    // Created inside the click, before any await, so the browser lets it run.
    const meterContext = new AudioContext()
    void meterContext.resume().catch(() => {})

    const saved = storedPatience()
    patienceRef.current = saved
    setPatienceState(saved)
    setStatus("connecting")
    heardAnythingRef.current = false
    clearHint()
    hintTimerRef.current = setTimeout(() => {
      if (!heardAnythingRef.current && statusRef.current === "listening") setHint(silenceAdvice())
    }, NOTHING_HEARD_HINT_MS)

    queueRef.current ??= new SpeechQueue({
      onSpeakingStart: () => {
        if (statusRef.current === "thinking") {
          setPartial("")
          setStatus("speaking")
        }
      },
      onIdle: () => {
        if (statusRef.current === "speaking" || statusRef.current === "thinking") listen()
      },
      onError: (err) => {
        if (err instanceof LimitReachedError) stop(err.message)
        else {
          setError(err.message)
          listen()
        }
      },
    })
    queueRef.current.unlock()

    // Ask for the microphone ourselves first, so a refusal gets a clear message,
    // and keep the stream to drive the input level meter.
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
      })
      startMeter(stream, meterContext)
    } catch (err) {
      void meterContext.close().catch(() => {})
      stop(microphoneErrorMessage(err))
      return
    }
    if (statusRef.current === "idle") {
      stopMeter()
      return
    }

    try {
      await connect()
    } catch (err) {
      console.error("Voice connect failed", err)
      stop("Couldn't start voice. You can keep typing.")
    }
  }, [connect, listen, stop])

  // End voice mode with Esc, or when the tab is hidden.
  useEffect(() => {
    if (status === "idle") return
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && stop()
    const onVisibility = () => document.hidden && stop()
    window.addEventListener("keydown", onKey)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.removeEventListener("keydown", onKey)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [status, stop])

  // Release the microphone if the component goes away mid-conversation.
  useEffect(() => () => stop(), [stop])

  /** Changes how long it waits; mid-conversation it reconnects so Scribe uses the new pause. */
  const setPatience = useCallback((next: Patience) => {
    patienceRef.current = next
    setPatienceState(next)
    try {
      localStorage.setItem(PATIENCE_KEY, next)
    } catch {
      // Storage blocked: the choice lasts until the page is closed.
    }
    if (statusRef.current === "listening" && !pendingRef.current) void connectRef.current()
  }, [])

  return { status, partial, hint, level, error, clearError: () => setError(null), start, stop, patience, setPatience, holding }
}
