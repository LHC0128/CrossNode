import type { SVGProps } from 'react';
import type { MemberCardSlotContext, MemberCardSlots } from './member-card-theme.ts';
import './styles-member-card-qoder.css';

/*
 * Qoder's "blank plate": a slate card printed without an illustration, because there is no
 * Qoder artwork yet. It deliberately borrows no other member's character art; the open art
 * window shows a terminal prompt instead, so the card reads as printed rather than broken.
 */

const EDITION = 'Blank plate edition';
const TAGLINE = 'No artwork yet. The default character stands in.';
const LINE = 'artwork pending · the default character stands in';

/** A terminal prompt: generic CLI iconography, not a brand mark. */
function PromptGlyph(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...props}>
      <path
        d="M5 7.5 10 12l-5 4.5M12.5 17H19"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function useQoderCard({ art, number3 }: MemberCardSlotContext): MemberCardSlots {
  return {
    sparkle: '',
    mark: <PromptGlyph />,
    corner: `No. ${number3}`,
    tagline: TAGLINE,
    startLead: <span className="mcard-qd-prompt" aria-hidden="true">&gt;_</span>,
    sendIcon: <svg viewBox="0 0 24 24"><path d="M5 12h14M13 5.5 19.5 12 13 18.5" /></svg>,
    emblem: <div className="mcard-float mcard-qd-seal" aria-hidden="true"><PromptGlyph /></div>,
    back: (
      <>
        <div className="mcard-layer mcard-back-grain" />
        <div className="mcard-layer mcard-back-rings" />
        <div className="mcard-layer mcard-back-rule" />
        <div className="mcard-back-top">Crossnode member &middot; {EDITION}</div>
        <div className="mcard-back-name">{art.title}</div>
        <div className="mcard-back-line">{LINE}</div>
        <div className="mcard-back-bottom">Crossnode</div>
      </>
    ),
    backEmblem: <div className="mcard-float mcard-qd-back-glyph" aria-hidden="true"><PromptGlyph /></div>,
  };
}
