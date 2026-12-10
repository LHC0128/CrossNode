import type { PortraitSource } from './ui-daily-avatar.tsx';
import codex80 from './assets/codex/small/portrait-80.mp4';
import codex80Poster from './assets/codex/small/portrait-80.webp';
import codex192 from './assets/codex/small/portrait-192.mp4';
import codex192Poster from './assets/codex/small/portrait-192.webp';
import claude80 from './assets/claude/small/portrait-80.mp4';
import claude80Poster from './assets/claude/small/portrait-80.webp';
import claude192 from './assets/claude/small/portrait-192.mp4';
import claude192Poster from './assets/claude/small/portrait-192.webp';
import deepseek80 from './assets/deepseek/small/portrait-80.mp4';
import deepseek80Poster from './assets/deepseek/small/portrait-80.webp';
import deepseek192 from './assets/deepseek/small/portrait-192.mp4';
import deepseek192Poster from './assets/deepseek/small/portrait-192.webp';
import antigravityA80 from './assets/antigravity/small/daily-a-80.mp4';
import antigravityA80Poster from './assets/antigravity/small/daily-a-80.webp';
import antigravityA192 from './assets/antigravity/small/daily-a-192.mp4';
import antigravityA192Poster from './assets/antigravity/small/daily-a-192.webp';
import minimax80 from './assets/minimax/small/portrait-80.mp4';
import minimax80Poster from './assets/minimax/small/portrait-80.webp';
import minimax192 from './assets/minimax/small/portrait-192.mp4';
import minimax192Poster from './assets/minimax/small/portrait-192.webp';
import grok80 from './assets/grok/small/portrait-80.mp4';
import grok80Poster from './assets/grok/small/portrait-80.webp';
import grok192 from './assets/grok/small/portrait-192.mp4';
import grok192Poster from './assets/grok/small/portrait-192.webp';
import qoder80 from './assets/qoder/small/portrait-80.mp4';
import qoder80Poster from './assets/qoder/small/portrait-80.webp';
import qoder192 from './assets/qoder/small/portrait-192.mp4';
import qoder192Poster from './assets/qoder/small/portrait-192.webp';

/**
 * Two-tier compact portraits (80px standard, 192px HiDPI).
 *
 * Keys are character packs, not providers. A provider without its own pack has no entry here:
 * ui-avatar.tsx renders the neutral inline default character for it instead of borrowing
 * another member's portrait.
 */
export const smallAvatarSources: Record<'codex' | 'claude' | 'deepseek' | 'antigravityA' | 'minimax' | 'grok' | 'qoder', readonly PortraitSource[]> = {
  codex: [
    { width: 80, src: codex80, poster: codex80Poster },
    { width: 192, src: codex192, poster: codex192Poster },
  ],
  claude: [
    { width: 80, src: claude80, poster: claude80Poster },
    { width: 192, src: claude192, poster: claude192Poster },
  ],
  deepseek: [
    { width: 80, src: deepseek80, poster: deepseek80Poster },
    { width: 192, src: deepseek192, poster: deepseek192Poster },
  ],
  antigravityA: [
    { width: 80, src: antigravityA80, poster: antigravityA80Poster },
    { width: 192, src: antigravityA192, poster: antigravityA192Poster },
  ],
  minimax: [
    { width: 80, src: minimax80, poster: minimax80Poster },
    { width: 192, src: minimax192, poster: minimax192Poster },
  ],
  grok: [
    { width: 80, src: grok80, poster: grok80Poster },
    { width: 192, src: grok192, poster: grok192Poster },
  ],
  qoder: [
    { width: 80, src: qoder80, poster: qoder80Poster },
    { width: 192, src: qoder192, poster: qoder192Poster },
  ],
};
