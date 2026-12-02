import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceRoom } from './VoiceRoom'
import { submitInterviewAnswer, transcribeInterviewAudio } from '../../services/interviewService'

vi.mock('../../services/interviewService', () => ({
  submitInterviewAnswer: vi.fn(),
  transcribeInterviewAudio: vi.fn(),
}))

const stream = {
  getTracks: () => [{ stop: vi.fn() }],
  getAudioTracks: () => [{ stop: vi.fn() }],
} as unknown as MediaStream

function installMediaDevices(
  getUserMedia = vi.fn().mockResolvedValue(stream),
  enumerateDevices = vi.fn().mockResolvedValue([]),
) {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  })
  return getUserMedia
}

function VoiceHarness() {
  const [answer, setAnswer] = useState('')
  const [durationToken, setDurationToken] = useState<string | null>(null)
  return (
    <>
      <VoiceRoom
        sessionId={17}
        questionId={22}
        questionText="Describe a project you worked on."
        answer={answer}
        disabled={false}
        onAnswerChange={setAnswer}
        onDurationTokenChange={setDurationToken}
        onBusyChange={() => undefined}
      />
      <button onClick={() => void submitInterviewAnswer(17, 22, answer, durationToken)}>
        Submit confirmed answer
      </button>
    </>
  )
}

class MockMediaRecorder {
  static isTypeSupported = vi.fn(() => true)
  state = 'inactive'
  mimeType: string
  timeslice: number | undefined
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onpause: (() => void) | null = null
  onresume: (() => void) | null = null
  onstop: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(_stream: MediaStream, options?: { mimeType?: string }) {
    this.mimeType = options?.mimeType ?? 'audio/webm'
  }

  start(timeslice?: number) {
    this.timeslice = timeslice
    this.state = 'recording'
    this.ondataavailable?.({ data: new Blob([new Uint8Array(1024)], { type: this.mimeType }) })
  }

  pause() {
    this.state = 'paused'
    this.onpause?.()
  }

  resume() {
    this.state = 'recording'
    this.onresume?.()
  }

  stop() {
    this.state = 'inactive'
    this.ondataavailable?.({ data: new Blob([new Uint8Array(1024)], { type: this.mimeType }) })
    this.onstop?.()
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('VoiceRoom', () => {
  beforeEach(() => {
    vi.stubGlobal('isSecureContext', true)
  })

  it('explains microphone permission denial and keeps text entry available', async () => {
    installMediaDevices(vi.fn().mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' })))
    render(<VoiceRoom
      sessionId={17}
      questionId={22}
      questionText="Describe a project."
      answer=""
      disabled={false}
      onAnswerChange={() => undefined}
      onDurationTokenChange={() => undefined}
      onBusyChange={() => undefined}
    />)

    fireEvent.click(screen.getByLabelText(/I consent to microphone capture/))
    fireEvent.click(screen.getByRole('button', { name: /Test microphone/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Microphone access was denied/)
    expect(screen.getByLabelText('Transcript / your answer')).toBeInTheDocument()
  })

  it('shows typed fallback when MediaRecorder and speech synthesis are unsupported', async () => {
    installMediaDevices()
    vi.stubGlobal('MediaRecorder', undefined)
    vi.stubGlobal('SpeechSynthesisUtterance', undefined)
    render(<VoiceRoom
      sessionId={17}
      questionId={22}
      questionText="Describe a project."
      answer=""
      disabled={false}
      onAnswerChange={() => undefined}
      onDurationTokenChange={() => undefined}
      onBusyChange={() => undefined}
    />)

    fireEvent.click(screen.getByLabelText(/I consent to microphone capture/))
    fireEvent.click(screen.getByRole('button', { name: /Record answer/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Audio recording is not supported/)
    fireEvent.click(screen.getByRole('button', { name: /Replay question/ }))
    expect(await screen.findByText(/Question audio is not supported/)).toBeInTheDocument()
    expect(screen.getByLabelText('Transcript / your answer')).toBeInTheDocument()
  })

  it('blocks recording while question speech is active and stops it when muted', async () => {
    installMediaDevices()
    class MockUtterance {
      onstart: (() => void) | null = null
      onend: (() => void) | null = null
      onerror: (() => void) | null = null

      constructor(_text: string) {}
    }
    const cancel = vi.fn()
    const speak = vi.fn((utterance: MockUtterance) => utterance.onstart?.())
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance)
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: { speak, cancel },
    })
    render(<VoiceHarness />)

    fireEvent.click(screen.getByLabelText(/I consent to microphone capture/))
    const recordButton = screen.getByRole('button', { name: /Record answer/ })
    await waitFor(() => expect(recordButton).toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: /Mute question audio/ }))

    await waitFor(() => expect(recordButton).toBeEnabled())
    expect(cancel).toHaveBeenCalled()
  })

  it('keeps video interview answers local when speech recognition is unsupported', () => {
    const onAnswerChange = vi.fn()
    render(<VoiceRoom
      sessionId={17}
      questionId={22}
      questionText="Describe a project."
      answer=""
      disabled={false}
      allowAudioTranscription={false}
      onAnswerChange={onAnswerChange}
      onDurationTokenChange={() => undefined}
      onBusyChange={() => undefined}
    />)

    expect(screen.getByText(/Speech recognition is not supported/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Record answer/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText(/I consent to microphone capture/))
    fireEvent.click(screen.getByRole('button', { name: /Speak answer/ }))
    expect(screen.getAllByText(/Speech recognition is not supported/)).toHaveLength(2)
    fireEvent.change(screen.getByLabelText('Transcript / your answer'), { target: { value: 'Typed answer.' } })
    expect(onAnswerChange).toHaveBeenCalledWith('Typed answer.')
  })

  it('lets the student edit the transcript before submitting it with verified duration', async () => {
    let now = Date.now()
    const getUserMedia = installMediaDevices(
      vi.fn().mockResolvedValue(stream),
      vi.fn().mockResolvedValue([
        { kind: 'audioinput', deviceId: 'usb-mic', label: 'USB microphone' },
      ]),
    )
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    vi.stubGlobal('MediaRecorder', MockMediaRecorder)
    vi.mocked(transcribeInterviewAudio).mockResolvedValue({
      transcript: 'Recognized words.',
      raw_transcript: 'Recognized words.',
      duration_seconds: 4.5,
      duration_token: 'signed-duration',
    })
    vi.mocked(submitInterviewAnswer).mockResolvedValue({
      answer_id: 93,
      evaluation_status: 'COMPLETED',
      failure_code: null,
      evaluation: null,
    })
    render(<VoiceHarness />)

    fireEvent.click(screen.getByLabelText(/I consent to microphone capture/))
    fireEvent.change(screen.getByLabelText('Transcript / your answer'), {
      target: { value: 'Existing answer.' },
    })
    await screen.findByRole('option', { name: 'USB microphone' })
    fireEvent.change(screen.getByRole('combobox', { name: 'Microphone input device' }), {
      target: { value: 'usb-mic' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Record answer/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Stop and transcribe/ })).toBeEnabled())
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        deviceId: { exact: 'usb-mic' },
      },
    })
    now += 1200
    fireEvent.click(screen.getByRole('button', { name: /Stop and transcribe/ }))
    await screen.findByText(/Transcript ready for review/)
    expect(screen.getByLabelText('Transcript / your answer')).toHaveValue('Existing answer. Recognized words.')
    const uploadedAudio = vi.mocked(transcribeInterviewAudio).mock.calls[0][2]
    expect(uploadedAudio.type).toBe('audio/webm;codecs=opus')
    expect(uploadedAudio.size).toBe(2048)

    fireEvent.change(screen.getByLabelText('Transcript / your answer'), {
      target: { value: 'Edited answer with um one useful detail.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Submit confirmed answer' }))
    await waitFor(() => expect(submitInterviewAnswer).toHaveBeenCalledWith(
      17,
      22,
      'Edited answer with um one useful detail.',
      'signed-duration',
    ))
  })

  it('rejects clips shorter than one second before uploading', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    installMediaDevices()
    vi.stubGlobal('MediaRecorder', MockMediaRecorder)
    render(<VoiceHarness />)

    fireEvent.click(screen.getByLabelText(/I consent to microphone capture/))
    fireEvent.click(screen.getByRole('button', { name: /Record answer/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Stop and transcribe/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /Stop and transcribe/ }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/at least one second/)
    expect(transcribeInterviewAudio).not.toHaveBeenCalled()
  })

  it('keeps the existing answer and shows an error when transcription is empty', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    installMediaDevices()
    vi.stubGlobal('MediaRecorder', MockMediaRecorder)
    vi.mocked(transcribeInterviewAudio).mockResolvedValue({
      transcript: '  ',
      raw_transcript: '  ',
      duration_seconds: 2,
      duration_token: 'signed-duration',
    })
    render(<VoiceHarness />)

    fireEvent.click(screen.getByLabelText(/I consent to microphone capture/))
    fireEvent.change(screen.getByLabelText('Transcript / your answer'), {
      target: { value: 'Keep this answer.' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Record answer/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Stop and transcribe/ })).toBeEnabled())
    now += 1200
    fireEvent.click(screen.getByRole('button', { name: /Stop and transcribe/ }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/No speech was recognized/)
    expect(screen.getByLabelText('Transcript / your answer')).toHaveValue('Keep this answer.')
  })
})
