export type PromptMessageRole = 'system' | 'developer' | 'user' | 'assistant';

export interface PromptMessage {
  role: PromptMessageRole;
  content: string;
}

export interface FormattedPrompt {
  prompt: string;
  promptChars: number;
}

const MULTI_TURN_FOOTER =
  'Respond concisely to the latest user turn as the assistant. Do not inspect files or run tools.';

export function formatPromptForStdin(messages: readonly PromptMessage[]): FormattedPrompt {
  if (messages.length === 1) {
    const only = messages[0];
    if (only && only.role === 'user') {
      return {
        prompt: only.content,
        promptChars: only.content.length,
      };
    }
  }

  const systemParts: string[] = [];
  const turns: Array<{ role: 'user' | 'assistant'; content: string }> = [];

  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      if (message.content.length > 0) {
        systemParts.push(message.content);
      }
      continue;
    }
    turns.push({ role: message.role, content: message.content });
  }

  const sections: string[] = [];
  if (systemParts.length > 0) {
    sections.push(`<system>\n${systemParts.join('\n\n')}\n</system>`);
  }

  if (turns.length > 0) {
    const turnBlocks = turns.map((turn) => `<turn role="${turn.role}">\n${turn.content}\n</turn>`);
    sections.push(`<conversation>\n${turnBlocks.join('\n')}\n</conversation>`);
  }

  sections.push(MULTI_TURN_FOOTER);

  const prompt = sections.join('\n\n');
  return {
    prompt,
    promptChars: prompt.length,
  };
}
