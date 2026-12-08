import { t as agentT, useLocale } from './lib-i18n.ts';
export type AgentCharacter = 'deepseek' | 'codex' | 'claude' | 'antigravity' | 'minimax' | 'grok' | 'qoder';

/** The registered CLI type owns the character, independently of its ID, model or appearance. */
export function characterRefForProvider(provider?: string): AgentCharacter | undefined {
  switch (provider) {
    case 'dsh': return 'deepseek';
    case 'codex': return 'codex';
    case 'claude': return 'claude';
    case 'antigravity': return 'antigravity';
    case 'minimax': return 'minimax';
    case 'grok': return 'grok';
    // Qoder ships no character pack of its own: the key keeps its own identity so an imported
    // pack can be bound to it later, while ui-avatar.tsx renders the neutral built-in default.
    case 'qoder': return 'qoder';
    default: return undefined;
  }
}

export function characterLabelForProvider(provider?: string): string {
  switch (characterRefForProvider(provider)) {
    case 'deepseek': return agentT("小肥鱼", "Little Whale");
    case 'codex': return agentT("龙娘", "Dragon Girl");
    case 'claude': return agentT("Claude 娘", "Claude Girl");
    case 'antigravity': return agentT("Antigravity 娘", "Antigravity Girl");
    case 'minimax': return agentT("MiniMax 娘", "MiniMax Girl");
    case 'grok': return agentT("Grok 娘", "Grok Girl");
    // Qoder has no artwork yet, so its character is the same neutral default every other
    // unbound CLI type gets.
    case 'qoder': return agentT("默认小人", "Default character");
    default: return agentT("默认小人", "Default character");
  }
}
