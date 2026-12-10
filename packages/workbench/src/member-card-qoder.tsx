import { useId, useMemo, type SVGProps } from 'react';
import type { MemberCardSlotContext, MemberCardSlots } from './member-card-theme.ts';
import './styles-member-card-qoder.css';

/*
 * Qoder's "rubber duck edition" card: the duck floats on dark water (assets/qoder/collectible-card.webp),
 * the floating seal is a yellow roundel with the duck's face, and the back carries the duck's
 * silhouette. Original artwork, drawn on the character renderer's own 64-unit grid; no Qoder
 * official art is reproduced, so the house mark is the duck instead of a brand logo.
 */

const EDITION = 'Rubber duck edition';
const TAGLINE = 'A patient debugger that thinks out loud before it types.';
const LINE = 'thinks out loud · asks before it types';

/* ---------- Glyphs ---------- */

/** The duck's face on the character grid, for the seal: tuft, eyebrows, eyes and beak. */
function DuckFace(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="14 2 34 34" aria-hidden="true" {...props}>
      <g fill="currentColor">
        <ellipse cx="31" cy="7.4" rx="2" ry="3.6" />
        <ellipse cx="27" cy="8.8" rx="1.8" ry="3.2" transform="rotate(-28 27 8.8)" />
        <ellipse cx="35" cy="8.8" rx="1.8" ry="3.2" transform="rotate(28 35 8.8)" />
        <ellipse cx="26.4" cy="23" rx="2.5" ry="3.2" />
        <ellipse cx="35.6" cy="23" rx="2.5" ry="3.2" />
      </g>
      <g stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" fill="none">
        <path d="M22.8 16.4q3.8 1.1 6.8 3" />
        <path d="M39.2 16.4q-3.8 1.1-6.8 3" />
      </g>
      <path d="M24.4 29c0-2.2 2.9-3.6 6.6-3.6s6.6 1.4 6.6 3.6-2.9 3.9-6.6 3.9-6.6-1.7-6.6-3.9Z" fill="#F2701E" />
    </svg>
  );
}

/** The whole duck as a one-colour silhouette with the eyes and eyebrows cut out. */
function DuckSilhouette(props: SVGProps<SVGSVGElement>) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  return (
    <svg viewBox="6 2 52 54" aria-hidden="true" {...props}>
      <defs>
        <mask id={'qd-sil-' + uid}>
          <rect width="64" height="64" fill="#000" />
          <g fill="#fff">
            <rect x="19" y="50" width="9" height="7" rx="3.5" />
            <rect x="36" y="50" width="9" height="7" rx="3.5" />
            <path d="M32 24c11.6 0 19 6.4 19 15.2S43.4 54 32 54 13 47.9 13 39.2 20.4 24 32 24Z" />
            <ellipse cx="15.6" cy="41" rx="4.4" ry="6.4" transform="rotate(16 15.6 41)" />
            <ellipse cx="48.4" cy="41" rx="4.4" ry="6.4" transform="rotate(-16 48.4 41)" />
            <circle cx="31" cy="21" r="12.5" />
            <ellipse cx="31" cy="7.4" rx="2" ry="3.6" />
            <ellipse cx="27" cy="8.8" rx="1.8" ry="3.2" transform="rotate(-28 27 8.8)" />
            <ellipse cx="35" cy="8.8" rx="1.8" ry="3.2" transform="rotate(28 35 8.8)" />
          </g>
          <g fill="#000">
            <ellipse cx="26.4" cy="23" rx="2.5" ry="3.2" />
            <ellipse cx="35.6" cy="23" rx="2.5" ry="3.2" />
          </g>
          <g stroke="#000" strokeWidth="2.4" strokeLinecap="round" fill="none">
            <path d="M22.8 16.4q3.8 1.1 6.8 3" />
            <path d="M39.2 16.4q-3.8 1.1-6.8 3" />
          </g>
        </mask>
      </defs>
      <rect width="64" height="64" fill="currentColor" mask={`url(#qd-sil-${uid})`} />
    </svg>
  );
}

/* ---------- Painted sparkle (seeded, so every card prints the same) ---------- */

function seeded(seed: number) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

let painted: string | null = null;
/** Warm foil flakes for the illustration: butter yellow to ivory, a few larger squares. */
function paintSparkle(): string {
  if (painted !== null) return painted;
  const rnd = seeded(2026);
  const W = 600;
  const H = 840;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext('2d');
  if (!g) return (painted = '');
  for (let i = 0; i < 900; i++) {
    const size = rnd() < 0.06 ? 3 : 0.8 + rnd() * 1.3;
    g.save();
    g.translate(rnd() * W, rnd() * H);
    g.rotate(rnd() * Math.PI);
    g.globalAlpha = 0.25 + rnd() * 0.6;
    g.fillStyle = rnd() < 0.7
      ? `hsl(48,${(70 + rnd() * 20).toFixed(0)}%,${(72 + rnd() * 20).toFixed(0)}%)`
      : '#faf9f5';
    g.fillRect(-size / 2, -size / 2, size, size);
    g.restore();
  }
  return (painted = canvas.toDataURL());
}

export function useQoderCard({ art, number3 }: MemberCardSlotContext): MemberCardSlots {
  const sparkle = useMemo(paintSparkle, []);
  return {
    sparkle,
    mark: <DuckSilhouette />,
    corner: `No. ${number3}`,
    tagline: TAGLINE,
    startLead: (
      <span className="mcard-qd-lead" aria-hidden="true">
        <DuckSilhouette />
      </span>
    ),
    sendIcon: <svg viewBox="0 0 24 24"><path d="M5 12h14M13 5.5 19.5 12 13 18.5" /></svg>,
    emblem: (
      <div className="mcard-float mcard-qd-seal" aria-hidden="true">
        <DuckFace />
      </div>
    ),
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
    backEmblem: (
      <div className="mcard-float mcard-qd-back-glyph" aria-hidden="true">
        <DuckSilhouette />
      </div>
    ),
  };
}
