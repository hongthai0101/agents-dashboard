/**
 * The kind of an agent's question, which decides who may answer it (AI-DLC.md, "Questions"). The agent writes it into its
 * agent-question comment as a hidden line, with its options, so the orchestrator and Slack don't have to guess them:
 *
 *   <!-- mc-question {"kind":"scope","options":["Keep export out","Add CSV export"],"recommended":0} -->
 *
 * The agent has a reason to call a question routine (it wants to carry on), so the text is checked as well and the
 * stricter answer wins.
 */
export const QUESTION_KINDS = ['routine', 'scope', 'access'] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

export interface AgentQuestion {
  /** null: the agent named no kind and the text doesn't show one. */
  kind: QuestionKind | null;
  options: string[];
  /** Index into options, or null. */
  recommended: number | null;
  /** The question without the hidden line. */
  text: string;
}

const HIDDEN = /<!--\s*mc-question\s+(\{[\s\S]*?\})\s*-->/;
/** Text that talks about changing what the issue asks for, whatever kind the agent gave. */
const SCOPE_TEXT = /\b(?:out[- ]of[- ]scope|(?:chang|add|drop|remov|relax|skip|amend|extend|expand|reduc|narrow|widen|rewrit|loosen|weaken)\w*\s+(?:[\w'’-]+\s+){0,4}(?:acceptance criteri\w+|scope))\b/i;

export function parseQuestion(body: string): AgentQuestion {
  const text = body.replace(new RegExp(HIDDEN, 'g'), '').trim();
  let kind: QuestionKind | null = null; let options: string[] = []; let recommended: number | null = null;
  try {
    const j = JSON.parse(body.match(HIDDEN)?.[1] ?? '{}') as { kind?: unknown; options?: unknown; recommended?: unknown };
    if ((QUESTION_KINDS as readonly unknown[]).includes(j.kind)) kind = j.kind as QuestionKind;
    if (Array.isArray(j.options)) options = j.options.filter((o): o is string => typeof o === 'string' && !!o.trim()).map((o) => o.trim()).slice(0, 5);
    if (Number.isInteger(j.recommended) && options[j.recommended as number]) recommended = j.recommended as number;
  } catch { /* a broken line is no line */ }
  if (kind !== 'access' && SCOPE_TEXT.test(text)) kind = 'scope';
  return { kind, options, recommended, text };
}

/** Whether only the owner may settle it: the orchestrator never lets an agent go ahead on these, whatever the settings. */
export const ownerOnly = (kind: QuestionKind | null): boolean => kind === 'scope' || kind === 'access';
