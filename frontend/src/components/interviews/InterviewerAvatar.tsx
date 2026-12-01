import avatarUrl from './priya-avatar.svg'

export type InterviewerAvatarState = 'idle' | 'speaking' | 'listening'

interface InterviewerAvatarProps {
  state: InterviewerAvatarState
  size?: number
  className?: string
}

const stateLabels: Record<InterviewerAvatarState, string> = {
  idle: 'idle',
  speaking: 'speaking',
  listening: 'listening',
}

const ringClasses: Record<InterviewerAvatarState, string> = {
  idle: 'border-slate-300 dark:border-slate-600',
  speaking: 'motion-safe:animate-pulse border-indigo-500 dark:border-indigo-400',
  listening: 'border-emerald-500 dark:border-emerald-400',
}

export function InterviewerAvatar({
  state,
  size = 96,
  className = '',
}: InterviewerAvatarProps) {
  return (
    <div
      className={`box-border rounded-full border-4 p-1 ${ringClasses[state]} ${className}`}
      style={{ height: size, width: size }}
    >
      <img
        src={avatarUrl}
        alt="Priya, your AI interviewer"
        className="block h-full w-full rounded-full object-cover"
      />
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        Priya is {stateLabels[state]}
      </span>
    </div>
  )
}
