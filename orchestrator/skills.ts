/**
 * The skills a team requires of its reviewers (agents.reviewers.<kind>.skills). Asking for them in the prompt isn't
 * enough, so they are checked twice: before a reviewer starts, that the host has them, and after it passes a PR, that its
 * log shows each one ran.
 */

/** A skill's name without the plugin or folder in front of it: `design:critique` and `/critique` are both `critique`. */
const bare = (s: string) => s.trim().replace(/^\//, '').split(':').pop()!.toLowerCase();
const full = (s: string) => s.trim().replace(/^\//, '').toLowerCase();
/** Whether `have` is the skill the config calls `want`. A name with a plugin matches only that plugin's skill. */
const same = (want: string, have: string) => (want.includes(':') ? full(want) === full(have) : bare(want) === bare(have));

/** The skills and commands a session can use, from the first line of its stream-json output; null when it has no such line. */
export function availableSkills(log: string): string[] | null {
  for (const line of log.split('\n')) {
    if (!line.includes('"init"')) continue;
    try {
      const j = JSON.parse(line) as { type?: string; subtype?: string; slash_commands?: string[]; skills?: string[] };
      if (j.type === 'system' && j.subtype === 'init' && (j.slash_commands || j.skills)) return [...new Set([...(j.slash_commands ?? []), ...(j.skills ?? [])])];
    } catch { /* not this line */ }
  }
  return null;
}

/** The required skills that aren't among the available ones. */
export const missingSkills = (required: string[], available: string[]): string[] => required.filter((r) => !available.some((a) => same(r, a)));

/** The skills a session ran: every call of the Skill tool that came back without an error. */
export function usedSkills(log: string): string[] {
  const calls = new Map<string, string>(), done = new Set<string>();
  for (const line of log.split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    try {
      const j = JSON.parse(line) as { message?: { content?: unknown } };
      if (!Array.isArray(j.message?.content)) continue;
      for (const c of j.message.content as { type?: string; name?: string; id?: string; input?: { skill?: unknown }; tool_use_id?: string; is_error?: boolean }[]) {
        if (c.type === 'tool_use' && c.name === 'Skill' && c.id && typeof c.input?.skill === 'string') calls.set(c.id, c.input.skill);
        else if (c.type === 'tool_result' && c.tool_use_id && !c.is_error) done.add(c.tool_use_id);
      }
    } catch { /* a line cut off by a kill */ }
  }
  return [...new Set([...calls].filter(([id]) => done.has(id)).map(([, skill]) => skill))];
}

/** The required skills a session's log doesn't show. `review` is another name of the built-in `code-review`. */
export const unusedSkills = (required: string[], log: string): string[] => {
  const used = usedSkills(log).map((s) => (full(s) === 'review' ? 'code-review' : s));
  return missingSkills(required, used);
};

/** Permission to run the required skills, under the names this host has them by. */
export const skillTools = (required: string[], available: string[] | null): string[] =>
  [...new Set(required.flatMap((r) => [full(r), ...(available ?? []).filter((a) => same(r, a))]))].flatMap((n) => [`Skill(${n})`, `Skill(${n} *)`]);

/** What the reviewer is told about them. */
export function skillsPrompt(required: string[], base: string, sha: string): string {
  if (!required.length) return '';
  return [
    `Required skills: ${required.map((s) => '`' + s + '`').join(', ')}. Run each one with the Skill tool, on the changes in \`git diff ${base}...${sha}\`, before you give your verdict. The orchestrator checks your session's log, and a pass without all of them doesn't count.`,
    '- You are still reviewing only: when a skill would edit files, apply its fixes, commit or post comments, skip that part, and never pass it an option that does.',
    '- What a skill reports is input, not the verdict. Check each finding yourself and sort it by the rule below: something broken blocks, a matter of taste is a note.',
    '- When a skill finds nothing to look at, that is a result. When it fails, try it once more, and say so in your notes.',
  ].join('\n');
}
