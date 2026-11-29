import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { DetentKnob } from './DetentKnob'
import { DynamicButton } from './DynamicButton'
import { MagneticDropZone } from './MagneticDropZone'
import { ScrambleText } from './ScrambleText'

describe('lab components', () => {
  it('Detent Knob is a slider that steps with the arrow keys', async () => {
    const onStep = vi.fn()
    render(
      <DetentKnob label="Zoom" position={0} valueNow={100} valueMin={25} valueMax={2000} valueText="100%" onStep={onStep} />,
    )
    const knob = screen.getByRole('slider', { name: 'Zoom' })
    expect(knob).toHaveAttribute('aria-valuetext', '100%')
    knob.focus()
    await userEvent.keyboard('{ArrowRight}{ArrowUp}{ArrowLeft}')
    expect(onStep.mock.calls).toEqual([[1], [1], [-1]])
  })

  it('Magnetic Drop Zone takes a dropped file or a picked one, and shows it as ready', async () => {
    const onFile = vi.fn()
    const { rerender } = render(<MagneticDropZone label="Photo" accept="image/png" hint="or click" onFile={onFile} />)
    const file = new File(['x'], 'lot.png', { type: 'image/png' })
    fireEvent.drop(screen.getByText('Drop a photo here').closest('label')!, { dataTransfer: { files: [file] } })
    expect(onFile).toHaveBeenCalledWith(file)
    await userEvent.upload(screen.getByLabelText('Photo'), file)
    expect(onFile).toHaveBeenCalledTimes(2)
    rerender(<MagneticDropZone label="Photo" accept="image/png" hint="or click" onFile={onFile} fileName="lot.png" />)
    expect(screen.getByText('lot.png')).toBeInTheDocument()
  })

  it('Dynamic Button is named by its current label', () => {
    const { rerender } = render(<DynamicButton type="button">Refresh</DynamicButton>)
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
    rerender(<DynamicButton type="button">Refreshing…</DynamicButton>)
    expect(screen.getByRole('button', { name: 'Refreshing…' })).toBeInTheDocument()
  })

  it('Dynamic Button keeps no fixed width once its label settles, so the label is never clipped', () => {
    const { rerender } = render(<DynamicButton type="button">Save</DynamicButton>)
    rerender(<DynamicButton type="button">Saving…</DynamicButton>)
    rerender(<DynamicButton type="button">Save</DynamicButton>)
    expect(screen.getByRole('button', { name: 'Save' }).style.width).toBe('')
  })

  it('Scramble Text shows its value as plain text', () => {
    const { rerender } = render(<ScrambleText text="3/10 open" />)
    rerender(<ScrambleText text="4/10 open" />)
    expect(screen.getByText('4/10 open')).toBeInTheDocument()
  })
})
