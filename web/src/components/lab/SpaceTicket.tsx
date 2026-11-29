import type { SpaceState } from '../../api/schemas'

interface SpaceTicketProps {
  lotName: string
  label: string
  state: SpaceState
  stateLabel: string
  /** The full sentence about the space (state, age, closure or admin note). */
  details: string
  layoutVersion?: number
  onClose: () => void
}

const TONE: Record<string, string> = { FREE: 'free', OCCUPIED: 'occupied', UNKNOWN: 'unknown', CLOSED: 'closed' }

/** Lab "Ticket": the selected space's details, in the space's state colour, with a perforated stub. */
export function SpaceTicket({ lotName, label, state, stateLabel, details, layoutVersion, onClose }: SpaceTicketProps) {
  return (
    <div className={`ticket ticket--${TONE[state] ?? 'unknown'}`} role="status" aria-live="polite" data-testid="space-popover">
      <div className="ticket__row" aria-hidden="true">
        <span>{lotName}</span>
        <span>Space</span>
      </div>
      <div className="ticket__label" aria-hidden="true">
        {label}
      </div>
      <div className="ticket__state" aria-hidden="true">
        {stateLabel}
      </div>
      <p className="ticket__details">{details}</p>
      <div className="ticket__perf" aria-hidden="true" />
      <div className="ticket__row ticket__stub" aria-hidden="true">
        <span>{layoutVersion != null ? `Layout v${layoutVersion}` : 'Layout'}</span>
        <span>{label}</span>
      </div>
      <button type="button" className="ticket__close" aria-label="Close details" onClick={onClose}>
        ×
      </button>
    </div>
  )
}
